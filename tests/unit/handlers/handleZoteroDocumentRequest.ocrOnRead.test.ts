import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ prepareScanForRead: vi.fn() }));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: { auth: { getSession: vi.fn() } },
}));
vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    isLibrarySearchable: vi.fn(() => true),
    notifyRemoteDownloadFailure: vi.fn(),
    notifyRemoteFileNotSynced: vi.fn(),
    preflightZoteroAttachmentRequest: vi.fn((attachment: any) => ({
        ok: true,
        responseAttachment: attachment,
        requestKey: `${attachment.library_id}-${attachment.zotero_key}`,
        resolvedLibraryId: attachment.library_id,
    })),
    validateZoteroItemReference: vi.fn(() => null),
}));
vi.mock('../../../src/services/documentExtraction', () => ({
    extractTextDocument: vi.fn(),
    loadAttachmentData: vi.fn(),
    resolveAttachmentFileSource: vi.fn(),
    resolveToReadableAttachment: vi.fn(),
}));
vi.mock('../../../src/services/documentExtractionCore', () => ({
    extractAndCacheEpubDocument: vi.fn(),
    extractAndCacheResolvedPdfDocument: vi.fn(),
    extractAndCacheSnapshotDocument: vi.fn(),
}));
vi.mock('../../../src/services/ocr/ocrOnRead', async (importActual) => ({
    ...(await importActual<typeof import('../../../src/services/ocr/ocrOnRead')>()),
    prepareScanForRead: mocks.prepareScanForRead,
}));
vi.mock('../../../src/services/externalFiles', () => ({
    EXTERNAL_LIBRARY_ID: -1,
    resolveExternalFile: vi.fn(),
}));
vi.mock('../../../src/utils/zoteroSerializers', () => ({
    serializeAttachmentStub: vi.fn(() => ({ zotero_key: 'SCAN1234' })),
    serializeItemStub: vi.fn(),
}));
vi.mock('../../../src/utils/libraryIdentity', () => ({
    libraryRefForLibraryID: vi.fn(() => 'u'),
    modelObjectId: vi.fn((libraryID: number, key: string) => `${libraryID}-${key}`),
    modelObjectIdFromReference: vi.fn((ref: any) => `${ref.library_id}-${ref.zotero_key}`),
}));

import { handleZoteroDocumentRequest, readBackendDocument } from '../../../src/services/agentDataProvider/handleZoteroDocumentRequest';
import { resolveToReadableAttachment } from '../../../src/services/documentExtraction';
import { extractAndCacheResolvedPdfDocument } from '../../../src/services/documentExtractionCore';
import { OCR_READ_RESPONSE_RESERVE_MS } from '../../../src/services/ocr/constants';

const resolvedItem = { id: 42, key: 'SCAN1234', libraryID: 1, isAttachment: vi.fn(() => true) };
const scan = {
    kind: 'cached_error' as const,
    code: 'no_text_layer' as const,
    message: 'The PDF file for 1-SCAN1234 is a scan without a text layer',
    pageCount: 4,
    resolvedAttachment: { libraryId: 1, zoteroKey: 'SCAN1234' },
};
const ocrText = {
    kind: 'ok' as const,
    cached: true,
    result: {
        schemaVersion: '5',
        mode: 'structured' as const,
        document: { pageCount: 4, bboxOrigin: 'top-left', bboxPrecision: 1, pages: [] },
    },
    totalPages: 4,
    resolvedAttachment: { libraryId: 1, zoteroKey: 'SCAN1234' },
    contentType: 'application/pdf',
};

const read = (overrides: Record<string, unknown> = {}, options: Parameters<typeof handleZoteroDocumentRequest>[1] = {}) =>
    handleZoteroDocumentRequest({
        event: 'zotero_document_request',
        request_id: 'req',
        attachment: { library_id: 1, zotero_key: 'SCAN1234' },
        mode: 'structured',
        timeout_seconds: 40,
        ...overrides,
    } as any, options as any);

describe('handleZoteroDocumentRequest OCR on read', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).Zotero.Items = {
            getByLibraryAndKeyAsync: vi.fn().mockResolvedValue({ loadAllData: vi.fn().mockResolvedValue(undefined) }),
        };
        (globalThis as any).Zotero.Beaver = {};
        vi.mocked(resolveToReadableAttachment).mockResolvedValue({
            resolved: true, item: resolvedItem, key: '1-SCAN1234', contentKind: 'pdf', contentType: 'application/pdf',
        } as any);
    });

    it('starts OCR for a scan, waits within the request deadline, and serves the OCR text', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument)
            .mockResolvedValueOnce(scan)
            .mockResolvedValueOnce(ocrText as any);
        mocks.prepareScanForRead.mockResolvedValue({ reread: true, ocrReason: 'failed' });

        const response = await read();

        expect(response).toMatchObject({ content_kind: 'pdf', result: expect.objectContaining({ content_kind: 'pdf' }) });
        expect(response).not.toHaveProperty('error');
        expect(extractAndCacheResolvedPdfDocument).toHaveBeenCalledTimes(2);
        const [{ item, pageCount, waitMs }] = mocks.prepareScanForRead.mock.calls[0];
        expect(item).toBe(resolvedItem);
        expect(pageCount).toBe(4);
        expect(waitMs).toBeGreaterThan(0);
        expect(waitMs).toBeLessThanOrEqual(40_000 - OCR_READ_RESPONSE_RESERVE_MS);
    });

    it.each(['off', 'not_available', 'too_many_pages', 'failed'] as const)(
        'answers a scan OCR gave no text with the generic message and ocr_reason %s', async (ocrReason) => {
            vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue(scan);
            mocks.prepareScanForRead.mockResolvedValue({ reread: false, ocrReason });

            const response = await read();

            // The backend writes the model-facing sentence from the reason.
            expect(response).toMatchObject({
                error_code: 'no_text_layer', total_pages: 4, content_kind: 'pdf', error: scan.message, ocr_reason: ocrReason,
            });
            expect(extractAndCacheResolvedPdfDocument).toHaveBeenCalledTimes(1);
        },
    );

    it('gives a table fill the reason with the failed read', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue(scan);
        mocks.prepareScanForRead.mockResolvedValue({ reread: false, ocrReason: 'off' });

        const response = await readBackendDocument({
            event: 'zotero_document_request',
            request_id: 'req',
            attachment: { library_id: 1, zotero_key: 'SCAN1234' },
            mode: 'structured',
        } as any);

        expect(response).toEqual({
            ok: false, code: 'no_text_layer', message: scan.message, contentKind: 'pdf', ocrReason: 'off',
        });
    });

    it('reports failed when the scan is still unreadable after the job settled', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue(scan);
        mocks.prepareScanForRead.mockResolvedValue({ reread: true, ocrReason: 'failed' });

        const response = await read();

        expect(response).toMatchObject({ error_code: 'no_text_layer', error: scan.message, ocr_reason: 'failed' });
        expect(extractAndCacheResolvedPdfDocument).toHaveBeenCalledTimes(2);
    });

    it('does not carry a reason onto another error the reread found', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument)
            .mockResolvedValueOnce(scan)
            .mockResolvedValueOnce({ ...scan, code: 'encrypted', message: 'locked' });
        mocks.prepareScanForRead.mockResolvedValue({ reread: true, ocrReason: 'failed' });

        const response = await read();

        expect(response).toMatchObject({ error_code: 'encrypted' });
        expect(response).not.toHaveProperty('ocr_reason');
    });

    it('ends the wait with the run or the request', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue(scan);
        mocks.prepareScanForRead.mockResolvedValue({ reread: false, ocrReason: 'failed' });
        const runStopped = new AbortController();
        await read({}, { waitSignals: [undefined, runStopped.signal] });
        const [{ signals }] = mocks.prepareScanForRead.mock.calls[0];
        expect(signals).toHaveLength(3);
        expect(signals[0]).toBeInstanceOf(AbortSignal);
        expect(signals.slice(1)).toEqual([undefined, runStopped.signal]);
    });

    it('starts OCR without waiting for a non-current schema version', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue(scan);
        mocks.prepareScanForRead.mockResolvedValue({ reread: false, ocrReason: 'failed' });

        await read({ schema_version: '4' });

        expect(mocks.prepareScanForRead).toHaveBeenCalledWith(expect.objectContaining({ waitMs: 0 }));
    });

    it('hands the wait to the backend with ocr_pending when asked to', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue(scan);
        mocks.prepareScanForRead.mockResolvedValue({ reread: false, ocrReason: 'failed', pendingJobId: '1:SCAN1234@123' });

        const response = await read({ ocr_wait: 'handoff' });

        const [{ handoff, waitMs }] = mocks.prepareScanForRead.mock.calls[0];
        expect(handoff).toBe(true);
        // Bounded by the request deadline, to confirm the ticket.
        expect(waitMs).toBeGreaterThan(0);
        expect(waitMs).toBeLessThanOrEqual(40_000 - OCR_READ_RESPONSE_RESERVE_MS);
        expect(response).toMatchObject({
            error_code: 'ocr_pending',
            ocr_job_id: '1:SCAN1234@123',
            total_pages: 4,
            content_kind: 'pdf',
            error: scan.message,
        });
        expect(response).not.toHaveProperty('ocr_reason');
        expect(extractAndCacheResolvedPdfDocument).toHaveBeenCalledTimes(1);
    });

    it('never waits for ocr_wait none, and waits in the request for an older backend', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue(scan);
        mocks.prepareScanForRead.mockResolvedValue({ reread: false, ocrReason: 'failed' });

        const none = await read({ ocr_wait: 'none' });
        expect(mocks.prepareScanForRead).toHaveBeenLastCalledWith(expect.objectContaining({ handoff: false, waitMs: 0, afterHandoff: true }));
        expect(none).toMatchObject({ error_code: 'no_text_layer', ocr_reason: 'failed' });

        await read();
        const legacy = mocks.prepareScanForRead.mock.calls.at(-1)![0];
        expect(legacy.handoff).toBe(false);
        expect(legacy.waitMs).toBeGreaterThan(0);
    });

    it('does not start OCR for a readable PDF or another error', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValueOnce(ocrText as any);
        await read();
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValueOnce({ ...scan, code: 'encrypted', message: 'locked' });
        await read();
        expect(mocks.prepareScanForRead).not.toHaveBeenCalled();
    });
});
