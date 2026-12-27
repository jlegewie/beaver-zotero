import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configurePDFForTests } from '../../helpers/configurePDFForTests';
import { configurePDF } from '../../../src/beaver-extract/config';
import { getMuPDFWorkerClient, disposeMuPDFWorker } from '../../../src/beaver-extract/MuPDFWorkerClient';
import { InstanceDocuments } from '../../../src/services/instanceDocuments';
import { handleZoteroDocumentRequest } from '../../../src/services/agentDataProvider/handleZoteroDocumentRequest';

vi.mock('../../../src/utils/prefs', () => ({ getPref: () => 100, setPref: vi.fn() }));
vi.mock('../../../src/utils/webAPI', () => ({ isAttachmentAvailableRemotely: () => false }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../../../src/services/externalFiles', () => ({
    EXTERNAL_LIBRARY_ID: -1,
    resolveExternalFile: async () => ({
        ok: true,
        record: { filename: 'paper.pdf', storedPath: '/mock/paper.pdf', contentKind: 'pdf', mimeType: 'application/pdf' },
    }),
}));
vi.mock('../../../src/services/documentExtraction', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../../src/services/documentExtraction')>(),
    validateZoteroItemReference: () => null,
    resolveToReadableAttachment: async () => ({
        resolved: true,
        key: '1-ABCD1234',
        contentKind: 'pdf',
        contentType: 'application/pdf',
        item: {
            id: 42, libraryID: 1, key: 'ABCD1234', attachmentContentType: 'application/pdf',
            getFilePathAsync: async () => '/mock/paper.pdf',
        },
    }),
    loadAttachmentData: async () => ({ kind: 'ok', data: new Uint8Array([1, 2, 3]) }),
}));

const request = {
    event: 'zotero_document_request' as const,
    request_id: 'synthetic-read',
    mode: 'structured' as const,
};

describe('worker failures on document responses', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).IOUtils.stat.mockResolvedValue({ lastModified: 0, size: 3 });
        (Zotero as any).Items = { getByLibraryAndKeyAsync: async () => ({ loadAllData: vi.fn() }) };
        (Zotero as any).Attachments = { getTotalFileSize: async () => 3 };
        (Zotero as any).Beaver = { data: { env: 'test' }, libraryScopeInitialized: true, searchableLibraryIds: [1] };
    });

    afterEach(async () => {
        await disposeMuPDFWorker();
        await disposeMuPDFWorker('background');
        vi.unstubAllGlobals();
        delete (Zotero as any).Beaver;
    });

    it('reports a failed module import and prewarm on the websocket envelope without exposing the exception', async () => {
        const documents = new InstanceDocuments();
        vi.stubGlobal('ChromeUtils', {
            importESModule: () => {
                throw Object.assign(new DOMException('/private/marker', 'NetworkError'), { result: 0x80520012 });
            },
        });
        const log = vi.fn();
        const { config } = configurePDFForTests({ log });
        configurePDF({
            ...config,
            createWorker: url => documents.createWorker(url),
            onWorkerStartFailure: info => info.consecutiveFailures === 3,
        });
        await expect(getMuPDFWorkerClient().prewarm()).rejects.toMatchObject({ name: 'WorkerSpawnError' });
        const response = await handleZoteroDocumentRequest({
            ...request, attachment: { library_id: 1, zotero_key: 'ABCD1234' },
        }, { responseMode: 'websocket' });
        expect(response).toMatchObject({
            type: 'zotero_document', error_code: 'worker_unavailable', content_kind: 'pdf',
            error: expect.stringContaining("Beaver's local PDF engine is temporarily unavailable"),
            worker_diagnostics: {
                slot: 'hot', failure_kind: 'spawn', failure_phase: 'module_import',
                failure_reason: 'import_failed', exception_name: 'NetworkError',
                exception_result: 0x80520012,
                prewarm_status: 'failed', restart_prompt_shown: false,
                spawn_count: 0, retry_count: 0, spawn_retry_count: 1,
                consecutive_start_failures: 2, lease_reaped: false, has_worker: false,
            },
        });
        expect(JSON.stringify(response)).not.toContain('/private/marker');
        expect(log).toHaveBeenCalledWith(expect.stringContaining('module_import, NetworkError'), 2);
        expect(JSON.stringify(log.mock.calls)).not.toContain('/private/marker');
    });

    it('reports external PDF configure errors on the overflow slot, omitting unknown names and popup state', async () => {
        const { config } = configurePDFForTests();
        configurePDF({
            ...config,
            createWorker: () => ({
                postMessage() { throw Object.assign(new Error('private'), { name: 'PrivateFileName' }); },
                terminate: vi.fn(),
            } as unknown as Worker),
        });
        (Zotero.Beaver as any).backgroundExtractor = {
            interactiveOverflow: { acquire: async () => ({ slot: 'background', release: vi.fn() }) },
        };
        const response = await handleZoteroDocumentRequest({ ...request, external_file_key: 'EXTKEY01' });
        expect(response).toMatchObject({
            error_code: 'worker_unavailable',
            worker_diagnostics: {
                slot: 'background', failure_kind: 'stale', failure_phase: 'configure',
                failure_reason: 'post_failed', prewarm_status: 'not_attempted',
                spawn_count: 2, retry_count: 1, spawn_retry_count: 0,
            },
        });
        expect(response.worker_diagnostics).not.toHaveProperty('restart_prompt_shown');
        expect(response.worker_diagnostics).not.toHaveProperty('exception_name');
        expect(JSON.stringify(response)).not.toMatch(/private/i);
    });

    it('reports a full queue without inheriting a previous spawn cause or retrying', async () => {
        const { config } = configurePDFForTests();
        const createWorker = vi.fn()
            .mockImplementationOnce(() => {
                throw Object.assign(new DOMException('private', 'SecurityError'), { result: 0x80530012 });
            })
            .mockReturnValue({ postMessage: vi.fn(), terminate: vi.fn() });
        configurePDF({ ...config, createWorker, maxQueuedOperations: 0 });
        const read = () => handleZoteroDocumentRequest({ ...request, external_file_key: 'EXTKEY01' });
        expect((await read()).worker_diagnostics).toMatchObject({
            failure_kind: 'spawn', failure_phase: 'construction', failure_reason: 'construction_failed',
            exception_name: 'SecurityError', exception_result: 0x80530012, spawn_retry_count: 0,
        });
        const held = getMuPDFWorkerClient().getPageCount(new Uint8Array([1])).catch(() => {});
        try {
            const response = await read();
            expect(response).toMatchObject({
                error_code: 'worker_unavailable',
                worker_diagnostics: {
                    slot: 'hot', failure_kind: 'queue_full', failure_phase: 'queue',
                    failure_reason: 'queue_full', in_flight: 1, has_worker: true,
                    retry_count: 0, spawn_retry_count: 0,
                },
            });
            expect(response.worker_diagnostics).not.toHaveProperty('exception_name');
            expect(response.worker_diagnostics).not.toHaveProperty('exception_result');
            expect(createWorker).toHaveBeenCalledTimes(2);
        } finally {
            await disposeMuPDFWorker();
            await held;
        }
    });
});
