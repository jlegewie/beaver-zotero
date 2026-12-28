/**
 * Claim order of the OCR lane once backend jobs settle, through the real queue
 * database, dispatcher and OCR executor. Only the network, the attachment
 * source and the MuPDF re-extraction are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/services/ocr/ocrApiClient', () => ({
    ocrApiClient: {
        requestOcr: vi.fn(),
        markUploaded: vi.fn(),
        status: vi.fn(),
        reportOutcome: vi.fn(async () => ({ success: true })),
    },
}));
vi.mock('../../../src/services/ocr/gcsTransfer', () => ({
    putBytesToSignedUrl: vi.fn(),
    getBytesFromSignedUrl: vi.fn(async () => new Uint8Array([1])),
}));
vi.mock('../../../src/services/documentExtraction/ocrReextract', () => ({
    extractPdfBytesAndCacheAsOriginalAttachment: vi.fn(async () => ({ kind: 'ok', pageCount: 5 })),
}));
vi.mock('../../../src/services/documentExtraction/attachmentSource', () => ({
    isFileAccessDeniedError: () => false,
    isRemoteAccessAvailable: () => true,
    loadAttachmentData: vi.fn(),
    resolveAttachmentFileSource: vi.fn(async () => ({
        kind: 'ok', source: { kind: 'local', filePath: '/scan.pdf', isRemoteOnly: false },
    })),
}));
vi.mock('../../../src/beaver-extract', () => ({
    disposeMuPDFWorker: vi.fn(),
    getExistingMuPDFWorkerClient: () => null,
    getMuPDFWorkerClient: vi.fn(),
}));
vi.mock('../../../src/utils/zoteroItemUtils', () => ({ safeIsInTrash: () => false }));
vi.mock('../../../src/utils/idleService', () => ({
    getSystemIdleTimeMs: () => Number.MAX_SAFE_INTEGER,
    registerIdleObserver: () => () => {},
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { BackgroundExtractor } from '../../../src/services/backgroundExtractor';
import { OcrExecutor } from '../../../src/services/backgroundQueue/ocrExecutor';
import { BeaverDB } from '../../../src/services/database';
import { OCR_PRIORITY_BACKFILL, OCR_PRIORITY_ON_DEMAND } from '../../../src/services/ocr/constants';
import { putBytesToSignedUrl } from '../../../src/services/ocr/gcsTransfer';
import { ocrApiClient } from '../../../src/services/ocr/ocrApiClient';
import type { OcrPollResult } from '../../../src/services/ocr/ocrStatusPoller';
import { MockDBConnection } from '../../mocks/mockDBConnection';

const SLOTS = 3;
const api = vi.mocked(ocrApiClient);

describe('OCR lane claim order after a backend job settles', () => {
    let conn: MockDBConnection;
    let db: BeaverDB;
    let proc: BackgroundExtractor;
    let executor: OcrExecutor;
    /** Attachment keys in the order the lane started them, uploads and resumes alike. */
    let claimed: string[];
    let settle: Map<string, (result: OcrPollResult) => void>;

    beforeEach(async () => {
        vi.clearAllMocks();
        conn = new MockDBConnection();
        db = new BeaverDB(conn);
        await db.initDatabase('0.99.0');

        const zotero = (globalThis as any).Zotero;
        zotero.__beaverShuttingDown = false;
        zotero.Prefs.get = vi.fn((pref: string) =>
            pref === 'extensions.zotero.beaver.backgroundProcessingEnabled' ? true : undefined);
        zotero.Items = {
            getByLibraryAndKeyAsync: vi.fn(async (libraryID: number, key: string) => ({
                libraryID, key, id: 1, attachmentHash: `hash-${key}`, attachmentContentType: 'application/pdf',
            })),
        };
        (globalThis as any).IOUtils.read = vi.fn(async () => new Uint8Array([9]));

        proc = new BackgroundExtractor();
        zotero.Beaver = {
            db,
            backgroundExtractor: proc,
            hasOcrAccess: true, hasOcrEntitlement: true, ocrConsented: true,
            libraryScopeInitialized: true, searchableLibraryIds: [1],
            documentCache: {
                getMetadata: vi.fn(async () => ({ pageCount: 5, errorCode: 'no_text_layer' })),
                getProtectedRepreparation: vi.fn(async () => null),
                getResult: vi.fn(async () => ({ pageCount: 5, pages: [] })),
            },
        };

        // The backend job id is the attachment key, so calls identify their scan.
        api.requestOcr.mockImplementation(async (fileHash) => {
            const key = fileHash.replace('hash-', '');
            return { status: 'pending', job_id: key, put_url: `https://storage.test/${key}` };
        });
        api.status.mockImplementation(async (key) => (
            { status: 'completed', get_url: `https://storage.test/${key}/result` }));

        settle = new Map();
        executor = new OcrExecutor({
            poll: (key: string) => new Promise<OcrPollResult>((resolve) => settle.set(key, resolve)),
        } as any);
        claimed = [];
        const execute = executor.execute.bind(executor);
        vi.spyOn(executor, 'execute').mockImplementation((record, ctx) => {
            claimed.push(record.zoteroKey);
            return execute(record, ctx);
        });
        proc.registerExecutor(executor, { maxInFlight: SLOTS });
    });

    afterEach(async () => {
        executor.dispose();
        await conn.closeDatabase();
    });

    async function enqueueScan(zoteroKey: string, options: { onRead: boolean; now: number }) {
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey, contentKind: 'pdf' });
        await db.markAttachmentExtracted({
            libraryId: 1, zoteroKey, expectedFileMtimeMs: null, expectedFileSizeBytes: null,
            previousDocumentHash: null, expectedExtractStatus: null, fileMtimeMs: 1, fileSizeBytes: 1,
            fileHash: `hash-${zoteroKey}`, structuredDocumentHash: null, extractSchemaVersion: '1',
            ocrStatus: 'needed',
        });
        await db.enqueueBackgroundJob({
            jobType: 'document_ocr', libraryId: 1, zoteroKey, contentKind: 'pdf', payloadKind: 'structured',
            priority: options.onRead ? OCR_PRIORITY_ON_DEMAND : OCR_PRIORITY_BACKFILL,
            payload: {
                content_kind: 'pdf', maxPages: null, timeoutSeconds: 120,
                ...(options.onRead ? { request_context: 'interactive', on_read: true } : {}),
            },
            now: options.now,
        });
    }

    /** Settle a parked scan's backend job and wait until its queue row is woken. */
    async function settleBackendJob(zoteroKey: string) {
        settle.get(zoteroKey)!({ kind: 'completed', getUrl: null });
        await vi.waitFor(async () => {
            const row = (await db.peekBackgroundJobs()).find((job) => job.zoteroKey === zoteroKey);
            expect(row!.availableAt).toBeLessThanOrEqual(Date.now());
        });
    }

    it('finishes a settled scan before uploading the scans still waiting for a slot', async () => {
        const start = Date.now() - 1_000;
        const keys = Array.from({ length: 8 }, (_, i) => `SCAN000${i}`);
        for (const [i, key] of keys.entries()) await enqueueScan(key, { onRead: true, now: start + i });

        await proc.processOnce({ awaitLaunchedJobs: true });
        expect(claimed).toEqual(keys.slice(0, SLOTS));
        expect(putBytesToSignedUrl).toHaveBeenCalledTimes(SLOTS);

        await settleBackendJob(keys[1]);
        await proc.processOnce({ awaitLaunchedJobs: true });

        expect(claimed.slice(SLOTS)).toEqual([keys[1], keys[3], keys[4]]);
        const remaining = (await db.peekBackgroundJobs()).map((job) => job.zoteroKey);
        expect(remaining).toHaveLength(keys.length - 1);
        expect(remaining).not.toContain(keys[1]);
    });

    it('keeps waiting reads ahead of a settled backfill scan', async () => {
        const start = Date.now() - 1_000;
        await enqueueScan('BACKFILL', { onRead: false, now: start });
        await proc.processOnce({ awaitLaunchedJobs: true });
        expect(claimed).toEqual(['BACKFILL']);

        const reads = Array.from({ length: SLOTS }, (_, i) => `READ000${i}`);
        for (const [i, key] of reads.entries()) await enqueueScan(key, { onRead: true, now: start + 1 + i });
        await settleBackendJob('BACKFILL');

        await proc.processOnce({ awaitLaunchedJobs: true });
        expect(claimed.slice(1)).toEqual(reads);
        await proc.processOnce({ awaitLaunchedJobs: true });
        expect(claimed.slice(1 + SLOTS)).toEqual(['BACKFILL']);
    });
});
