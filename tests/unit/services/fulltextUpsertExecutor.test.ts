import { gunzipSync } from 'node:zlib';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BeaverDB, type BackgroundJobRecord } from '../../../src/services/database';
import { FulltextUpsertExecutor } from '../../../src/services/backgroundQueue/fulltextUpsertExecutor';
import type { JobExecutionContext } from '../../../src/services/backgroundQueue/jobExecutor';
import { ApiError, SessionRefreshError, SessionExpiredError, RequestTimeoutError, ServerError } from '@beaver/agent-core/types/apiErrors';
import { BackgroundExtractor } from '../../../src/services/backgroundExtractor';
import { collectProcessingStatus } from '../../../src/services/backgroundProcessing/statusSnapshot';
import { describeStatus } from '../../../react/components/preferences/processingStatusSentence';
import { MockDBConnection } from '../../mocks/mockDBConnection';
import { BACKGROUND_EXTRACT_PRIORITY, BACKGROUND_UPSERT_PRIORITY } from '../../../src/services/backgroundProcessing/constants';
import { OCR_PRIORITY_ON_DEMAND } from '../../../src/services/ocr/constants';
import { computeStructuredDocumentHash } from '../../../src/services/documentExtraction/structuredDocumentHash';
import { SCHEMA_VERSION } from '@beaver/agent-core/extract/schema';
import { buildUntagJobInput, isBackgroundProcessingLibraryEnabled } from '../../../src/services/backgroundProcessing/utils';

async function countCleanupIntents(connection: MockDBConnection, accountId: string): Promise<number> {
    const rows = await connection.queryAsync('SELECT COUNT(*) AS n FROM index_cleanup_outbox WHERE account_id = ?', [accountId]);
    return rows[0].n;
}

vi.mock('../../../src/services/backgroundQueue/documentExtractExecutor', () => ({
    DocumentExtractExecutor: class { jobType = 'document_extract'; },
}));
vi.mock('../../../src/beaver-extract', () => ({
    getExistingMuPDFWorkerClient: () => null, disposeMuPDFWorker: vi.fn(),
}));
vi.mock('../../../src/utils/idleService', () => ({
    getSystemIdleTimeMs: () => 60_000, registerIdleObserver: () => () => {},
}));
const prefs = vi.hoisted(() => ({ backgroundProcessingEnabled: true }));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => key === 'backgroundProcessingEnabled' ? prefs.backgroundProcessingEnabled : undefined,
}));

vi.mock('../../../src/services/searchIndex/searchIndexApiClient', () => ({
    searchIndexApiClient: {},
}));

vi.mock('../../../src/services/documentExtraction/attachmentSource', () => ({
    resolveAttachmentFileSource: vi.fn(async () => ({
        kind: 'ok',
        source: { kind: 'local', filePath: '/tmp/file.pdf', isRemoteOnly: false },
    })),
}));

vi.mock('../../../src/services/documentExtraction/structuredDocumentHash', () => ({
    computeStructuredDocumentHash: vi.fn(async () => 'a'.repeat(64)),
}));

vi.mock('../../../src/utils/zoteroUtils', () => ({
    getIndexScopeRef: vi.fn(() => 'lLOCAL123'),
    getZoteroUserIdentifier: vi.fn(() => ({ localUserKey: 'LOCAL123' })),
}));

vi.mock('../../../src/services/backgroundProcessing/utils', async (importOriginal) => {
    const actual = await importOriginal<any>();
    return {
        ...actual,
        isBackgroundProcessingLibraryEnabled: vi.fn(() => true),
    };
});

function response(status: 'completed' | 'tagged' = 'tagged', indexVersion = 3) {
    return {
        status,
        namespace_ready: true,
        chunks_total: 2,
        chunks_upserted: status === 'completed' ? 2 : 0,
        chunks_patched: 0,
        chunks_skipped: 0,
        chunks_deleted: 0,
        index_version: indexVersion,
        extract_schema_version: SCHEMA_VERSION,
        embed_tokens: status === 'completed' ? 10 : 0,
    };
}

describe('FulltextUpsertExecutor', () => {
    let storageDir: string | undefined;
    let connection: MockDBConnection;
    let db: BeaverDB;
    let api: {
        requirements: ReturnType<typeof vi.fn>;
        upsertHash: ReturnType<typeof vi.fn>;
        upsertPayload: ReturnType<typeof vi.fn>;
        untag: ReturnType<typeof vi.fn>;
    };
    let enqueue: ReturnType<typeof vi.fn>;
    let ctx: JobExecutionContext;
    let record: BackgroundJobRecord;

    beforeEach(async ({ task }) => {
        vi.clearAllMocks();
        prefs.backgroundProcessingEnabled = true;
        vi.mocked(isBackgroundProcessingLibraryEnabled).mockReturnValue(true);
        storageDir = task.name.startsWith('recovers a throttled backlog')
            ? mkdtempSync(join(tmpdir(), 'beaver-index-retry-')) : undefined;
        connection = new MockDBConnection(storageDir ? join(storageDir, 'queue.sqlite') : undefined);
        db = new BeaverDB(connection);
        await db.initDatabase('0.99.0');
        await db.ensureAttachmentProcessingState({
            libraryId: 1,
            zoteroKey: 'ABCDEFGH',
            itemId: 10,
            contentKind: 'pdf',
        });
        await db.markAttachmentExtracted({
            libraryId: 1,
            zoteroKey: 'ABCDEFGH',
            expectedFileMtimeMs: null,
            expectedFileSizeBytes: null,
            previousDocumentHash: null,
            expectedExtractStatus: null,
            fileMtimeMs: 1,
            fileSizeBytes: 2,
            fileHash: 'file-md5',
            structuredDocumentHash: 'a'.repeat(64),
            extractSchemaVersion: SCHEMA_VERSION,
            ocrStatus: 'na',
        });
        api = {
            requirements: vi.fn().mockResolvedValue({ index_version: 3, extract_schema_versions: { pdf: [SCHEMA_VERSION], epub: ['2'], snapshot: ['1'] } }),
            upsertHash: vi.fn().mockResolvedValue(response('tagged')),
            upsertPayload: vi.fn().mockResolvedValue(response('completed')),
            untag: vi.fn().mockResolvedValue({ results: [] }),
        };
        enqueue = vi.fn(async () => undefined);
        ctx = {
            db: db as any,
            runOnMuPDFWorker: vi.fn(async (fn) => fn()),
            externalAbortSignal: new AbortController().signal,
            shouldSkipDbWrites: () => false,
            enqueue,
        };
        record = {
            id: 1,
            jobType: 'fulltext_upsert',
            libraryId: 1,
            itemId: 10,
            zoteroKey: 'ABCDEFGH',
            contentKind: 'pdf',
            payloadKind: 'structured',
            priority: 115,
            payload: {
                content_kind: 'pdf',
                maxPages: null,
                timeoutSeconds: 120,
                index_action: 'upsert',
            },
            enqueuedAt: 0,
            availableAt: 0,
            attemptCount: 0,
            lastError: null,
        };
        const payload = {
            schemaVersion: SCHEMA_VERSION,
            mode: 'structured',
            document: { pageCount: 0, bboxOrigin: 'top-left', bboxPrecision: 1, pages: [], citationIndex: {} },
        };
        (globalThis as any).Zotero.Beaver = {
            db,
            data: { env: 'production' },
            hasSearchIndexAccess: true,
            libraryScopeInitialized: true,
            searchableLibraryIds: [1],
            documentCache: { getResult: vi.fn(async () => payload), getStats: vi.fn(async () => null), invalidate: vi.fn(async () => undefined) },
        };
        (globalThis as any).Zotero.Items = {
            getByLibraryAndKeyAsync: vi.fn(async () => ({
                libraryID: 1,
                key: 'ABCDEFGH',
                isAttachment: () => true,
                isInTrash: () => false,
            })),
        };
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        await connection.closeDatabase();
        if (storageDir) rmSync(storageDir, { recursive: true, force: true });
    });

    describe.each(['hash', 'gzip'] as const)('%s dispatch', (kind) => {
        it.each(['authentication', '401 refresh'] as const)('rechecks library scope after %s', async (wait) => {
            const { SearchIndexApiClient } = await vi.importActual<typeof import('../../../src/services/searchIndex/searchIndexApiClient')>(
                '../../../src/services/searchIndex/searchIndexApiClient',
            );
            const client = new SearchIndexApiClient('http://127.0.0.1:1');
            vi.spyOn(client, 'requirements').mockImplementation(api.requirements);
            const sent: any[] = [];
            const revoke = () => vi.mocked(isBackgroundProcessingLibraryEnabled).mockReturnValue(false);
            vi.spyOn(client, 'getAuthHeaders').mockImplementation(async () => {
                if (wait === 'authentication' && (kind === 'hash' || sent.length === 1)) revoke();
                return {};
            });
            const refresh = vi.spyOn(client as any, 'refreshAccessToken').mockImplementation(async () => {
                revoke();
                return 'synthetic';
            });
            vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
                const gzip = (init!.headers as Record<string, string>)['Content-Encoding'] === 'gzip';
                sent.push(JSON.parse(gzip ? gunzipSync(init!.body as Uint8Array).toString() : String(init!.body)));
                if (kind === 'gzip' && !gzip) {
                    return Response.json({ detail: { code: 'payload_required', message: 'payload required' } }, { status: 409 });
                }
                return new Response(null, { status: 401 });
            });
            const executor = new FulltextUpsertExecutor(client);
            expect(await executor.execute(record, ctx)).toEqual({ kind: 'release', reason: 'access_changed' });
            expect(refresh).toHaveBeenCalledTimes(wait === '401 refresh' ? 1 : 0);
            // Only attempts made before the revocation reached the recorder.
            expect(sent).toHaveLength(Number(kind === 'gzip') + Number(wait === '401 refresh'));
            if (sent.length) {
                expect(sent[0]).toMatchObject({ scope_ref: 'lLOCAL123', zotero_key: record.zoteroKey, doc_hash: 'a'.repeat(64) });
                expect(sent[0]).not.toHaveProperty('payload');
            }
            if (sent.length === 2) expect(sent[1].payload).toBeDefined();
            expect(await executor.execute(record, ctx)).toMatchObject({ reason: 'library_excluded' });
            expect(fetch).toHaveBeenCalledTimes(sent.length);
        });
    });

    function parentTrashFixture() {
        const parent = { deleted: false };
        let loaded = false;
        (Zotero.Items as any).getAsync = vi.fn(async () => { loaded = true; return parent; });
        vi.mocked(Zotero.Items.getByLibraryAndKeyAsync).mockResolvedValue({
            libraryID: 1, key: record.zoteroKey, parentID: 20,
            isInTrash: () => { if (!loaded) throw new Error('Parent not loaded'); return parent.deleted; },
        } as any);
        (Zotero.Beaver as any).account = { getGeneration: () => 1,
            getSnapshot: () => ({ session: { user: { id: 'account-a' } } }) };
        ctx.enqueue = async (job) => { await db.enqueueBackgroundJob(job); };
        return parent;
    }

    it('does not hash-upload a child of a trashed parent even while its ledger is current', async () => {
        const parent = parentTrashFixture();
        const executor = new FulltextUpsertExecutor(api as any);
        await executor.execute(record, ctx);
        api.upsertHash.mockClear();
        parent.deleted = true;
        expect(await executor.execute(record, ctx)).toMatchObject({ kind: 'complete', reason: 'in_trash' });
        expect(api.upsertHash).not.toHaveBeenCalled();
        expect(api.upsertPayload).not.toHaveBeenCalled();
        expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toBeNull();
        expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
    });

    it.each(['hash', 'payload'] as const)('preserves durable cleanup when parent trash happens during %s upload', async (stage) => {
        const parent = parentTrashFixture();
        if (stage === 'payload') {
            api.upsertHash.mockRejectedValueOnce(new ApiError(409, 'Conflict', 'payload needed', 'payload_required'));
            api.upsertPayload.mockImplementationOnce(async () => { parent.deleted = true; return response('completed'); });
        } else {
            api.upsertHash.mockImplementationOnce(async () => { parent.deleted = true; return response(); });
        }
        const executor = new FulltextUpsertExecutor(api as any);
        expect(await executor.execute(record, ctx)).toMatchObject({ kind: 'complete', reason: 'in_trash' });
        expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toBeNull();
        const cleanup = (await db.peekBackgroundJobs()).find(job => job.jobType === 'fulltext_untag')!;
        expect(cleanup).toBeDefined();
        expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        api.untag.mockResolvedValue({ results: [{ outcome: 'untagged' }] });
        expect(await executor.execute(cleanup, ctx)).toMatchObject({ reason: 'index_untagged' });
        expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
    });

    it('retries unknown parent trash state without uploading or deleting the ledger', async () => {
        parentTrashFixture();
        vi.mocked(Zotero.Items.getAsync).mockRejectedValue(new Error('parent load failed'));
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx)).toMatchObject({
            kind: 'retry', error: 'trash_state_unavailable',
        });
        expect(api.upsertHash).not.toHaveBeenCalled();
        expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).not.toBeNull();
    });

    it('serializes restored membership acquisition after cleanup already in flight', async () => {
        const parent = parentTrashFixture();
        const executor = new FulltextUpsertExecutor(api as any);
        await executor.execute(record, ctx);
        parent.deleted = true;
        await executor.execute(record, ctx);
        const cleanup = (await db.peekBackgroundJobs()).find(job => job.jobType === 'fulltext_untag')!;
        let release!: () => void;
        let entered!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        api.untag.mockImplementationOnce(async () => {
            entered();
            await new Promise<void>(resolve => { release = resolve; });
            return { results: [{ outcome: 'untagged' }] };
        });
        const deleting = new FulltextUpsertExecutor(api as any, 'fulltext_untag').execute(cleanup, ctx);
        await started;
        try {
            parent.deleted = false;
            expect(await executor.execute(record, ctx)).toMatchObject({ kind: 'retry', error: 'index_membership_busy', countsAsAttempt: false });
            expect(api.upsertHash).toHaveBeenCalledTimes(1);
        } finally {
            release();
            await deleting;
        }
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: record.zoteroKey, itemId: 10, contentKind: 'pdf' });
        await connection.queryAsync("UPDATE attachment_processing_state SET extract_status='done', structured_document_hash=?, extract_schema_version=?", ['a'.repeat(64), SCHEMA_VERSION]);
        expect(await executor.execute(record, ctx)).toMatchObject({ reason: 'index_tagged' });
        expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toMatchObject({ upsertStatus: 'done' });
    });

    it('cleans up without paid access using the frozen remote identity', async () => {
        (Zotero.Beaver as any).hasSearchIndexAccess = false;
        Zotero.Beaver.libraryScopeInitialized = true;
        (Zotero.Beaver as any).account = { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'account-a' } } }) };
        record.jobType = 'fulltext_untag';
        record.payload = { ...record.payload!, doc_hash: 'a'.repeat(64), index_account_id: 'account-a', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' };
        api.untag.mockResolvedValue({ results: [{ outcome: 'untagged' }] });
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx)).toEqual({ kind: 'complete', reason: 'index_untagged' });
        expect(api.untag).toHaveBeenCalledWith('OLDDEVICE', [{ scope_ref: 'g123', zotero_key: record.zoteroKey, doc_hash: 'a'.repeat(64) }], expect.any(Function));
    });

    it('restores cleanup for a departed group only when its stored scope is allowed', async () => {
        const { canSendIndexCleanup } = await import('../../../src/services/libraryScope');
        let excluded = true;
        Zotero.Beaver.account = { getGeneration: () => 1, getSnapshot: () => ({
            session: { user: { id: 'owner' } }, libraries: [],
            data: { profile: { excluded_libraries: excluded ? [{ type: 'group', group_id: 123 }] : [] } },
        }) } as any;
        Zotero.Beaver.searchableLibraryIds = [];
        vi.mocked(isBackgroundProcessingLibraryEnabled).mockReturnValue(false);
        await db.enqueueBackgroundJob({ ...record, now: 0, jobType: 'fulltext_untag', payload: {
            ...record.payload!, index_account_id: 'owner', index_scope_ref: 'g123',
            index_local_id: 'OLDDEVICE', doc_hash: 'a'.repeat(64),
        } });
        const proc = new BackgroundExtractor();
        proc.registerExecutor(new FulltextUpsertExecutor(api as any, 'fulltext_untag'), { maxInFlight: 1 });
        await proc.processOnce({ awaitLaunchedJobs: true });
        expect(api.untag).not.toHaveBeenCalled();
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(await db.restoreIndexCleanup('owner', canSendIndexCleanup)).toBe(0);
        excluded = false;
        expect(await db.restoreIndexCleanup('owner', canSendIndexCleanup)).toBe(1);
        api.untag.mockResolvedValue({ results: [{ outcome: 'untagged' }] });
        await proc.processOnce({ awaitLaunchedJobs: true });
        expect(api.untag).toHaveBeenCalledTimes(1);
        expect(await countCleanupIntents(connection, 'owner')).toBe(0);
    });

    it.each([1, 4])('blocks a rejoined fixture group under its old library id %s', async libraryId => {
        Zotero.Beaver.account = { getGeneration: () => 1, getSnapshot: () => ({
            session: { user: { id: 'owner' } },
            data: { profile: { excluded_libraries: [] } },
            libraries: [{ library_id: 2, is_group: true, group_id: 123 }],
            testExcludedLibraryIds: [2],
        }) } as any;
        const result = await new FulltextUpsertExecutor(api as any).execute({
            ...record, libraryId, jobType: 'fulltext_untag',
            payload: { ...record.payload!, doc_hash: 'a'.repeat(64),
                index_account_id: 'owner', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' },
        }, ctx);
        expect(result).toMatchObject({ reason: 'access_changed' });
        expect(api.untag).not.toHaveBeenCalled();
    });

    it('blocks a stored excluded group even when the local library id is searchable', async () => {
        Zotero.Beaver.account = { getGeneration: () => 1, getSnapshot: () => ({
            session: { user: { id: 'owner' } },
            data: { profile: { excluded_libraries: [{ type: 'group', group_id: 123 }] } },
        }) } as any;
        record.jobType = 'fulltext_untag';
        record.payload = { ...record.payload!, doc_hash: 'a'.repeat(64),
            index_account_id: 'owner', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' };
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx)).toMatchObject({ reason: 'access_changed' });
        expect(api.untag).not.toHaveBeenCalled();
    });

    describe('batched cleanup', () => {
        const cleanupJob = (id: number, zoteroKey: string, hash: string): BackgroundJobRecord => ({
            ...record, id, jobType: 'fulltext_untag', zoteroKey,
            payload: { ...record.payload!, doc_hash: hash, index_account_id: 'account-a',
                index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' },
        });
        const jobs = () => [cleanupJob(101, 'KEYAAAA1', 'b'.repeat(64)), cleanupJob(102, 'KEYBBBB2', 'c'.repeat(64))];

        beforeEach(() => {
            (Zotero.Beaver as any).account = { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'account-a' } } }) };
        });

        it('shares one delete request between concurrent cleanup jobs', async () => {
            api.untag.mockImplementation(async (_localId: string, refs: any[]) => ({
                results: refs.map((ref) => ({ ...ref, outcome: 'untagged' })),
            }));
            const executor = new FulltextUpsertExecutor(api as any, 'fulltext_untag');

            const outcomes = await Promise.all(jobs().map((job) => executor.execute(job, ctx)));

            expect(outcomes).toEqual([
                { kind: 'complete', reason: 'index_untagged' },
                { kind: 'complete', reason: 'index_untagged' },
            ]);
            expect(api.untag).toHaveBeenCalledTimes(1);
            expect(api.untag).toHaveBeenCalledWith('OLDDEVICE', [
                { scope_ref: 'g123', zotero_key: 'KEYAAAA1', doc_hash: 'b'.repeat(64) },
                { scope_ref: 'g123', zotero_key: 'KEYBBBB2', doc_hash: 'c'.repeat(64) },
            ], expect.any(Function));
        });

        it('pauses the lane for a failed ref only when its whole batch failed', async () => {
            api.untag.mockImplementationOnce(async (_localId: string, refs: any[]) => ({
                results: refs.map((ref, index) => ({ ...ref, outcome: index === 0 ? 'failed' : 'untagged' })),
            }));
            const executor = new FulltextUpsertExecutor(api as any, 'fulltext_untag');
            const [failed, untagged] = await Promise.all(jobs().map((job) => executor.execute(job, ctx)));
            expect(failed).toMatchObject({ kind: 'retry', error: 'index_untag_failed', countsAsAttempt: false });
            expect(failed).not.toHaveProperty('laneCooldownMs');
            expect(untagged).toEqual({ kind: 'complete', reason: 'index_untagged' });

            api.untag.mockImplementationOnce(async (_localId: string, refs: any[]) => ({
                results: refs.map((ref) => ({ ...ref, outcome: 'failed' })),
            }));
            const outcomes = await Promise.all(jobs().map((job) => executor.execute(job, ctx)));
            for (const outcome of outcomes) {
                expect(outcome).toMatchObject({ kind: 'retry', error: 'index_untag_failed', laneCooldownMs: expect.any(Number) });
            }
        });

        it('keeps valid cleanups when another ref in their batch is rejected', async () => {
            api.untag.mockImplementation(async (_localId: string, refs: any[]) => {
                if (refs.some((entry) => entry.zotero_key === 'KEYAAAA1')) {
                    throw new ApiError(400, 'invalid ref', 'invalid ref', 'invalid_scope_ref');
                }
                return { results: refs.map((entry) => ({ ...entry, outcome: 'untagged' })) };
            });
            const executor = new FulltextUpsertExecutor(api as any, 'fulltext_untag');

            const [rejected, valid] = await Promise.all(jobs().map((job) => executor.execute(job, ctx)));

            expect(rejected).toEqual({ kind: 'complete', reason: 'terminal:invalid_scope_ref' });
            expect(valid).toEqual({ kind: 'complete', reason: 'index_untagged' });
            expect(api.untag).toHaveBeenCalledTimes(3);
        });

        it('does not send the ref of a job aborted while it waited for its batch', async () => {
            api.untag.mockImplementation(async (_localId: string, refs: any[]) => ({
                results: refs.map((entry) => ({ ...entry, outcome: 'untagged' })),
            }));
            const executor = new FulltextUpsertExecutor(api as any, 'fulltext_untag');
            const abort = new AbortController();
            const [first, second] = jobs();

            const aborted = executor.execute(first, { ...ctx, externalAbortSignal: abort.signal });
            const kept = executor.execute(second, ctx);
            await new Promise((resolve) => setTimeout(resolve, 0));
            abort.abort();

            expect(await aborted).toEqual({ kind: 'release', reason: 'access_changed' });
            expect(await kept).toEqual({ kind: 'complete', reason: 'index_untagged' });
            expect(api.untag).toHaveBeenCalledTimes(1);
            expect(api.untag).toHaveBeenCalledWith('OLDDEVICE', [
                { scope_ref: 'g123', zotero_key: 'KEYBBBB2', doc_hash: 'c'.repeat(64) },
            ], expect.any(Function));
        });

        it('releases waiting cleanup jobs when the executor is disposed', async () => {
            const executor = new FulltextUpsertExecutor(api as any, 'fulltext_untag');
            const pending = executor.execute(jobs()[0], ctx);
            await new Promise((resolve) => setTimeout(resolve, 0));
            executor.dispose();
            expect(await pending).toEqual({ kind: 'release', reason: 'access_changed' });
            expect(api.untag).not.toHaveBeenCalled();
        });
    });

    it.each([false, true])('transfers unchanged content to another account after an ambiguous upload: %s', async (ambiguous) => {
        let accountId = 'account-a';
        Zotero.Beaver.account = { getGeneration: () => 1,
            getSnapshot: () => ({ session: { user: { id: accountId } } }) } as any;
        if (ambiguous) api.upsertHash.mockRejectedValueOnce(new Error('response lost after commit'));
        const executor = new FulltextUpsertExecutor(api as any);
        expect(await executor.execute(record, ctx)).toMatchObject({ kind: ambiguous ? 'retry' : 'complete' });
        const originalIdentity = (await db.getAttachmentProcessingState(1, record.zoteroKey))!.upsertRemoteIdentity;

        accountId = 'account-b';
        expect(await executor.execute(record, ctx)).toMatchObject({ kind: 'complete', reason: 'index_tagged' });
        expect(api.upsertHash).toHaveBeenCalledTimes(2);
        expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toMatchObject({
            upsertStatus: 'done', upsertRemoteIdentity: { index_account_id: 'account-b' },
        });
        expect(await db.markAttachmentUpsertDone({ libraryId: 1, zoteroKey: record.zoteroKey,
            structuredDocumentHash: 'a'.repeat(64), upsertIndexVersion: '3', remoteIdentity: originalIdentity })).toBe(false);
        expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        const cleanup = (await db.peekBackgroundJobs()).find((job) => job.jobType === 'fulltext_untag')!;
        expect(cleanup.payload).toMatchObject({ ...originalIdentity, doc_hash: 'a'.repeat(64) });
        expect(await executor.execute(cleanup, ctx)).toMatchObject({ kind: 'complete', reason: 'cleanup_account_unavailable' });
        expect(api.untag).not.toHaveBeenCalled();

        // Returning to A reacquires its retained membership instead of deleting it.
        accountId = 'account-a';
        expect(await executor.execute(cleanup, ctx)).toEqual({ kind: 'complete', reason: 'cleanup_reacquiring' });
        expect(api.untag).not.toHaveBeenCalled();
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
            jobType: 'fulltext_upsert', libraryId: 1, zoteroKey: record.zoteroKey,
            priority: BACKGROUND_UPSERT_PRIORITY, payload: expect.objectContaining({ doc_hash: 'a'.repeat(64) }),
        }));
        expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        await db.completeBackgroundJob(cleanup.id);
        expect(await executor.execute(record, ctx)).toMatchObject({ kind: 'complete', reason: 'index_tagged' });
        expect(api.upsertHash).toHaveBeenCalledTimes(3);
        expect(api.upsertPayload).not.toHaveBeenCalled();
        // The completed acquisition retires A's cleanup; B's stays durable.
        expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
        expect(await countCleanupIntents(connection, 'account-b')).toBe(1);
        expect(await db.restoreIndexCleanup('account-a')).toBe(0);
        expect(api.untag).not.toHaveBeenCalled();
        expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toMatchObject({
            upsertStatus: 'done', upsertRemoteIdentity: { index_account_id: 'account-a' },
        });
    });

    describe('upsert completion superseding cleanup intents', () => {
        const identityA = { index_account_id: 'account-a', index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' };
        const done = (overrides = {}) => db.markAttachmentUpsertDone({ libraryId: 1, zoteroKey: record.zoteroKey,
            structuredDocumentHash: 'a'.repeat(64), upsertIndexVersion: '3', remoteIdentity: identityA,
            supersedeIndexCleanup: true, ...overrides });

        it('keeps the intent of a cleanup queued before the ledger row is deleted', async () => {
            await db.recordAttachmentIndexIdentity(1, record.zoteroKey, 'a'.repeat(64), identityA);
            const row = (await db.getAttachmentProcessingState(1, record.zoteroKey))!;
            await db.enqueueBackgroundJob(buildUntagJobInput(row, Date.now()));
            expect(await done()).toBe(true);
            await db.deleteAttachmentProcessingState(1, record.zoteroKey);
            expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        });

        it('retires an intent with no queued cleanup once the membership is confirmed', async () => {
            await db.enqueueBackgroundJob(buildUntagJobInput({ ...record, structuredDocumentHash: 'a'.repeat(64),
                upsertRemoteIdentity: identityA }, Date.now()));
            const queued = (await db.peekBackgroundJobs()).find((job) => job.jobType === 'fulltext_untag')!;
            await db.completeBackgroundJob(queued.id);
            expect(await done()).toBe(true);
            expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
        });

        it('keeps intents when the ledger no longer matches', async () => {
            await db.enqueueBackgroundJob(buildUntagJobInput({ ...record, structuredDocumentHash: 'a'.repeat(64),
                upsertRemoteIdentity: identityA }, Date.now()));
            const queued = (await db.peekBackgroundJobs()).find((job) => job.jobType === 'fulltext_untag')!;
            await db.completeBackgroundJob(queued.id);
            expect(await done({ expectedUpsertStatus: 'failed' })).toBe(false);
            expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        });
    });

    describe('cleanup for an unchanged document another account owns', () => {
        const ownerB = { index_account_id: 'account-b', index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' };

        async function queueCleanupForA(overrides: Record<string, string> = {}, shared: Record<string, string> = {}) {
            Zotero.Beaver.account = { getGeneration: () => 1,
                getSnapshot: () => ({ session: { user: { id: 'account-a' } } }) } as any;
            await db.markAttachmentUpsertDone({ libraryId: 1, zoteroKey: record.zoteroKey,
                structuredDocumentHash: 'a'.repeat(64), upsertIndexVersion: '3', remoteIdentity: { ...ownerB, ...shared } });
            record.jobType = 'fulltext_untag';
            record.priority = 80;
            record.payload = { ...record.payload!, index_action: 'untag', index_cleanup_reason: 'replacement',
                doc_hash: 'a'.repeat(64), index_account_id: 'account-a', index_scope_ref: 'lLOCAL123',
                index_local_id: 'LOCAL123', ...shared, ...overrides };
            await db.enqueueBackgroundJob({ ...record, now: Date.now() });
            api.untag.mockResolvedValue({ results: [{ outcome: 'untagged' }] });
        }

        it('reacquires instead of deleting the retained membership', async () => {
            await queueCleanupForA();
            expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
                .toEqual({ kind: 'complete', reason: 'cleanup_reacquiring' });
            expect(api.untag).not.toHaveBeenCalled();
            expect(enqueue).toHaveBeenCalledTimes(1);
            expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ jobType: 'fulltext_upsert', itemId: 10 }));
            expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
            expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toMatchObject({
                upsertStatus: 'done', upsertRemoteIdentity: ownerB,
            });
        });

        it.each([
            ['changed content', () => queueCleanupForA({ doc_hash: 'b'.repeat(64) })],
            ['another device', () => queueCleanupForA({ index_local_id: 'OLDDEVICE' })],
            ['another scope', () => queueCleanupForA({ index_scope_ref: 'g123' })],
            ['a stale scope both identities share', () => queueCleanupForA({}, { index_scope_ref: 'g123' })],
            ['a stale device both identities share', () => queueCleanupForA({}, { index_local_id: 'OLDDEVICE' })],
            ['no search access', async () => {
                await queueCleanupForA();
                (Zotero.Beaver as any).hasSearchIndexAccess = false;
            }],
            ['background processing disabled', async () => {
                await queueCleanupForA();
                prefs.backgroundProcessingEnabled = false;
            }],
        ] as const)('untags when it cannot reacquire: %s', async (_case, arrange) => {
            await arrange();
            expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
                .toEqual({ kind: 'complete', reason: 'index_untagged' });
            expect(api.untag).toHaveBeenCalledTimes(1);
            expect(enqueue).not.toHaveBeenCalled();
            expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
        });

        it('keeps a membership its own failed acquisition still tracks', async () => {
            await queueCleanupForA();
            await db.recordAttachmentIndexIdentity(1, record.zoteroKey, 'a'.repeat(64),
                { ...ownerB, index_account_id: 'account-a' });
            await db.markAttachmentUpsertFailed(1, record.zoteroKey, 'a'.repeat(64), 'index_unexpected_error');
            expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
                .toEqual({ kind: 'complete', reason: 'cleanup_superseded' });
            expect(api.untag).not.toHaveBeenCalled();
            expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
        });

        it('does not reacquire for a cleanup without a durable identity', async () => {
            await queueCleanupForA();
            const { index_scope_ref: _scope, ...payload } = record.payload!;
            record.payload = payload;
            expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
                .toEqual({ kind: 'complete', reason: 'index_untagged' });
            expect(enqueue).not.toHaveBeenCalled();
        });

        /** Settle the queued cleanup like the dispatcher, then restore it from its durable intent. */
        async function restoredCleanup(): Promise<BackgroundJobRecord> {
            for (const job of await db.peekBackgroundJobs()) {
                if (job.jobType === 'fulltext_untag') await db.completeBackgroundJob(job.id);
            }
            expect(await db.restoreIndexCleanup('account-a')).toBe(1);
            return (await db.peekBackgroundJobs()).find((job) => job.jobType === 'fulltext_untag')!;
        }

        it('reacquires once after the other account’s own upload failed', async () => {
            await queueCleanupForA();
            await db.markAttachmentUpsertFailed(1, record.zoteroKey, 'a'.repeat(64), 'index_unexpected_error');
            const executor = new FulltextUpsertExecutor(api as any);
            expect(await executor.execute(record, ctx)).toEqual({ kind: 'complete', reason: 'cleanup_reacquiring' });
            expect(api.untag).not.toHaveBeenCalled();
            expect(enqueue).toHaveBeenCalledTimes(1);
            expect((await restoredCleanup()).payload).toMatchObject({ index_reacquire_attempted: true });
        });

        it('waits without re-queueing while its reacquisition is still pending', async () => {
            await queueCleanupForA();
            ctx.enqueue = async (job) => { await db.enqueueBackgroundJob(job); };
            const executor = new FulltextUpsertExecutor(api as any);
            expect(await executor.execute(record, ctx)).toEqual({ kind: 'complete', reason: 'cleanup_reacquiring' });
            await db.markAttachmentUpsertFailed(1, record.zoteroKey, 'a'.repeat(64), 'index_unexpected_error');
            const enqueueSpy = vi.spyOn(db, 'enqueueBackgroundJob');
            expect(await executor.execute(await restoredCleanup(), ctx))
                .toEqual({ kind: 'complete', reason: 'cleanup_reacquiring' });
            expect(enqueueSpy).not.toHaveBeenCalled();
            expect(api.untag).not.toHaveBeenCalled();
        });

        it('untags instead of retrying a reacquisition that failed before ownership moved', async () => {
            await queueCleanupForA();
            const executor = new FulltextUpsertExecutor(api as any);
            expect(await executor.execute(record, ctx)).toEqual({ kind: 'complete', reason: 'cleanup_reacquiring' });
            api.requirements.mockResolvedValue({ index_version: 3, extract_schema_versions: { pdf: ['4'] } });
            const upsert = enqueue.mock.calls[0][0];
            expect(await executor.execute({ ...record, ...upsert }, ctx))
                .toMatchObject({ kind: 'failPermanent', reason: 'terminal:unsupported_schema_version' });
            expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toMatchObject({
                upsertStatus: 'failed', upsertRemoteIdentity: ownerB,
            });
            expect(await executor.execute(await restoredCleanup(), ctx))
                .toEqual({ kind: 'complete', reason: 'index_untagged' });
            expect(enqueue).toHaveBeenCalledTimes(1);
            expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
        });

        it.each(['done', 'failed'] as const)('retains cleanup locally while its %s ledger row is excluded', async (status) => {
            await queueCleanupForA({ index_cleanup_reason: 'exclusion' });
            await db.recordAttachmentIndexIdentity(1, record.zoteroKey, 'a'.repeat(64),
                { ...ownerB, index_account_id: 'account-a' });
            if (status === 'done') {
                await db.markAttachmentUpsertDone({ libraryId: 1, zoteroKey: record.zoteroKey,
                    structuredDocumentHash: 'a'.repeat(64), upsertIndexVersion: '3' });
            } else {
                await db.markAttachmentUpsertFailed(1, record.zoteroKey, 'a'.repeat(64), 'index_unexpected_error');
            }
            Zotero.Beaver.searchableLibraryIds = [];
            vi.mocked(isBackgroundProcessingLibraryEnabled).mockReturnValue(false);
            const read = vi.spyOn(db, 'getAttachmentProcessingState');
            expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
                .toEqual({ kind: 'release', reason: 'access_changed' });
            expect(api.untag).not.toHaveBeenCalled();
            expect(read).not.toHaveBeenCalled();
            expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toMatchObject({ upsertStatus: status });
            expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        });

        it('untags a deleted attachment instead of trusting its failed acquisition', async () => {
            await queueCleanupForA();
            await db.recordAttachmentIndexIdentity(1, record.zoteroKey, 'a'.repeat(64),
                { ...ownerB, index_account_id: 'account-a' });
            await db.markAttachmentUpsertFailed(1, record.zoteroKey, 'a'.repeat(64), 'index_unexpected_error');
            await db.retireAttachmentProcessingStates(1, [record.zoteroKey]);
            expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toBeNull();
            const cleanup = (await db.peekBackgroundJobs()).find((job) => job.jobType === 'fulltext_untag'
                && job.payload?.index_account_id === 'account-a')!;
            expect(await new FulltextUpsertExecutor(api as any).execute(cleanup, ctx))
                .toEqual({ kind: 'complete', reason: 'index_untagged' });
            expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
        });

        it('queues a deletion cleanup for the owner that reacquired, not the previous one', async () => {
            await queueCleanupForA();
            await db.recordAttachmentIndexIdentity(1, record.zoteroKey, 'a'.repeat(64),
                { ...ownerB, index_account_id: 'account-a' });
            for (const job of await db.peekBackgroundJobs()) await db.completeBackgroundJob(job.id);
            expect(await db.markAttachmentUpsertDone({ libraryId: 1, zoteroKey: record.zoteroKey,
                structuredDocumentHash: 'a'.repeat(64), upsertIndexVersion: '3',
                remoteIdentity: { ...ownerB, index_account_id: 'account-a' }, supersedeIndexCleanup: true })).toBe(true);
            expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
            await db.retireAttachmentProcessingStates(1, [record.zoteroKey]);
            expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
            expect(await countCleanupIntents(connection, 'account-b')).toBe(1);
        });
    });

    it.each([undefined, 'exclusion', 'replacement', 'stale_completion'] as const)('defers %s cleanup while A reacquires ownership after A → B → A', async (reason) => {
        let accountId = 'account-a';
        Zotero.Beaver.account = { getGeneration: () => 1,
            getSnapshot: () => ({ session: { user: { id: accountId } } }) } as any;
        const executor = new FulltextUpsertExecutor(api as any);
        await executor.execute(record, ctx);
        accountId = 'account-b';
        await executor.execute(record, ctx);
        const cleanup = (await db.peekBackgroundJobs()).find((job) => job.payload?.index_account_id === 'account-a')!;
        cleanup.payload = { ...cleanup.payload!, index_cleanup_reason: reason };
        accountId = 'account-a';
        let remoteMembership = false;
        let committed!: () => void;
        const commit = new Promise<void>((resolve) => { committed = resolve; });
        let respond!: () => void;
        const responseGate = new Promise<void>((resolve) => { respond = resolve; });
        api.upsertHash.mockImplementationOnce(async () => {
            remoteMembership = true;
            committed();
            await responseGate;
            return response('tagged');
        });
        api.untag.mockImplementation(async () => {
            remoteMembership = false;
            return { results: [{ outcome: 'untagged' }] };
        });
        const upload = executor.execute(record, ctx);
        await commit;
        try {
            expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toMatchObject({
                upsertStatus: null, upsertRemoteIdentity: { index_account_id: 'account-a' },
            });
            expect(await executor.execute(cleanup, ctx)).toMatchObject({ kind: 'retry', error: 'index_membership_busy', countsAsAttempt: false });
            expect(api.untag).not.toHaveBeenCalled();
            expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        } finally {
            respond();
            await upload;
        }
        expect(await db.getAttachmentProcessingState(1, record.zoteroKey)).toMatchObject({ upsertStatus: 'done' });
        expect(await executor.execute(cleanup, ctx)).toEqual({ kind: 'complete', reason: 'cleanup_superseded' });
        expect(api.untag).not.toHaveBeenCalled();
        expect(remoteMembership).toBe(true);
        expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
    });

    it('does not dispatch with a different account after awaiting ownership transfer', async () => {
        let accountId = 'account-a';
        Zotero.Beaver.account = { getGeneration: () => 1,
            getSnapshot: () => ({ session: { user: { id: accountId } } }) } as any;
        const acquire = db.recordAttachmentIndexIdentity.bind(db);
        vi.spyOn(db, 'recordAttachmentIndexIdentity').mockImplementation(async (...args) => {
            const result = await acquire(...args);
            accountId = 'account-b';
            return result;
        });
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx)).toEqual({ kind: 'release', reason: 'access_changed' });
        expect(api.upsertHash).not.toHaveBeenCalled();
        expect(api.upsertPayload).not.toHaveBeenCalled();
    });

    it.each([
        [400, 'bad_request', true], [413, 'http_413', true],
        [422, 'invalid_payload', true],
        [401, 'unauthorized', false], [429, 'rate_limited', false], [503, 'unavailable', false],
    ] as const)('retires only terminal untag failures: %s %s', async (status, code, terminal) => {
        Zotero.Beaver.account = { getGeneration: () => 1, revokeSearchIndexAccess: vi.fn(),
            getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        const queued = await db.enqueueBackgroundJob({ ...record, jobType: 'fulltext_untag', now: Date.now(),
            payload: { ...record.payload!, doc_hash: 'b'.repeat(64), index_account_id: 'owner',
                index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' } });
        const job = (await db.peekBackgroundJobs()).find((entry) => entry.id === queued.id)!;
        api.untag.mockRejectedValue(new ApiError(status, 'request failed', 'request failed', code));
        const outcome = await new FulltextUpsertExecutor(api as any).execute(job, ctx);
        expect(outcome).toMatchObject(terminal ? { kind: 'complete', reason: `terminal:${code}` } : { kind: 'retry' });
        expect(await countCleanupIntents(connection, 'owner')).toBe(terminal ? 0 : 1);
        await db.completeBackgroundJob(job.id);
        expect(await db.restoreIndexCleanup('owner')).toBe(terminal ? 0 : 1);
        db = new BeaverDB(connection);
        await db.initDatabase('0.99.0');
        expect(await countCleanupIntents(connection, 'owner')).toBe(terminal ? 0 : 1);
    });

    it('retains cleanup if a terminal response arrives after account revocation', async () => {
        let generation = 1;
        Zotero.Beaver.account = { getGeneration: () => generation,
            getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        const queued = await db.enqueueBackgroundJob({ ...record, jobType: 'fulltext_untag', now: Date.now(),
            payload: { ...record.payload!, doc_hash: 'b'.repeat(64), index_account_id: 'owner',
                index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' } });
        const job = (await db.peekBackgroundJobs()).find((entry) => entry.id === queued.id)!;
        api.untag.mockImplementation(async () => {
            generation++;
            throw new ApiError(400, 'bad request', 'bad request', 'invalid_payload');
        });
        expect(await new FulltextUpsertExecutor(api as any).execute(job, ctx)).toEqual({ kind: 'release', reason: 'access_changed' });
        expect(await countCleanupIntents(connection, 'owner')).toBe(1);
    });

    it('retires a v0.25 unowned cleanup without guessing an account', async () => {
        Zotero.Beaver.account = { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        await db.markAttachmentUpsertDone({ libraryId: 1, zoteroKey: record.zoteroKey,
            structuredDocumentHash: 'a'.repeat(64), upsertIndexVersion: '2' });
        const queued = await db.enqueueBackgroundJob({ ...record, jobType: 'fulltext_untag', now: Date.now(),
            payload: { ...record.payload!, doc_hash: 'a'.repeat(64) } });
        const legacy = (await db.peekBackgroundJobs()).find((job) => job.id === queued.id)!;
        expect(await new FulltextUpsertExecutor(api as any).execute(legacy, ctx)).toEqual({ kind: 'complete', reason: 'legacy_unowned' });
        await db.completeBackgroundJob(legacy.id);
        expect(api.untag).not.toHaveBeenCalled();
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(await db.restoreIndexCleanup('owner')).toBe(0);
    });

    it('restores another account’s completed queue ticket only when its owner returns', async () => {
        let accountId = 'account-b';
        Zotero.Beaver.account = { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: accountId } } }) } as any;
        const queued = await db.enqueueBackgroundJob({ ...record, jobType: 'fulltext_untag', now: Date.now(),
            payload: { ...record.payload!, doc_hash: 'a'.repeat(64), index_account_id: 'account-a',
                index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' } });
        const job = (await db.peekBackgroundJobs()).find((entry) => entry.id === queued.id)!;
        const executor = new FulltextUpsertExecutor(api as any);
        expect(await executor.execute(job, ctx)).toEqual({ kind: 'complete', reason: 'cleanup_account_unavailable' });
        await db.completeBackgroundJob(job.id);
        expect(await db.restoreIndexCleanup('account-b')).toBe(0);
        expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        accountId = 'account-a';
        expect(await db.restoreIndexCleanup('account-a')).toBe(1);
        api.untag.mockResolvedValue({ results: [{ outcome: 'untagged' }] });
        expect(await executor.execute((await db.peekBackgroundJobs())[0], ctx)).toEqual({ kind: 'complete', reason: 'index_untagged' });
        expect(await countCleanupIntents(connection, 'account-a')).toBe(0);
    });

    it('retains cleanup for an account that is not signed in', async () => {
        record.jobType = 'fulltext_untag';
        record.payload = { ...record.payload!, doc_hash: 'a'.repeat(64), index_account_id: 'another-account' };
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx)).toEqual({ kind: 'complete', reason: 'cleanup_account_unavailable' });
        expect(api.untag).not.toHaveBeenCalled();
    });

    it.each(['exclusion', 'replacement', 'stale_completion'] as const)('defers %s cleanup until scope resolves, then cancels superseded work', async (reason) => {
        const identity = { index_account_id: 'owner', index_scope_ref: 'g123', index_local_id: 'DEVICE' };
        Zotero.Beaver.account = { getGeneration: () => 1,
            getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        record.jobType = 'fulltext_untag';
        record.payload = { ...record.payload!, ...identity, doc_hash: 'a'.repeat(64),
            index_action: 'untag', index_cleanup_reason: reason };
        await db.enqueueBackgroundJob({ ...record, now: Date.now() });
        await db.markAttachmentUpsertDone({ libraryId: 1, zoteroKey: record.zoteroKey,
            structuredDocumentHash: 'a'.repeat(64), upsertIndexVersion: '3', remoteIdentity: identity });
        const acknowledge = vi.spyOn(db, 'acknowledgeIndexCleanup');
        Zotero.Beaver.libraryScopeInitialized = false;
        const executor = new FulltextUpsertExecutor(api as any);
        expect(await executor.execute(record, ctx)).toEqual({ kind: 'release', reason: 'access_changed' });
        expect(api.untag).not.toHaveBeenCalled();
        expect(acknowledge).not.toHaveBeenCalled();
        expect(await countCleanupIntents(connection, 'owner')).toBe(1);

        Zotero.Beaver.libraryScopeInitialized = true;
        expect(await executor.execute(record, ctx)).toEqual({ kind: 'complete', reason: 'cleanup_superseded' });
        expect(api.untag).not.toHaveBeenCalled();
        expect(await countCleanupIntents(connection, 'owner')).toBe(0);
    });

    it.each(['replacement', 'stale_completion'] as const)('defers %s cleanup if scope becomes unknown during the ledger read', async (reason) => {
        Zotero.Beaver.account = { getGeneration: () => 1,
            getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        record.jobType = 'fulltext_untag';
        record.payload = { ...record.payload!, index_account_id: 'owner', index_scope_ref: 'g123',
            index_local_id: 'DEVICE', doc_hash: 'a'.repeat(64), index_cleanup_reason: reason };
        await db.enqueueBackgroundJob({ ...record, now: Date.now() });
        vi.spyOn(db, 'getAttachmentProcessingState').mockImplementationOnce(async () => {
            Zotero.Beaver.libraryScopeInitialized = false;
            return null;
        });
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
            .toEqual({ kind: 'release', reason: 'access_changed' });
        expect(api.untag).not.toHaveBeenCalled();
        expect(await countCleanupIntents(connection, 'owner')).toBe(1);
    });

    describe.each(['replacement', 'stale_completion'] as const)('%s cleanup fencing', (reason) => {
        it.each(['account', 'generation', 'abort'] as const)('retains cleanup when %s changes during the ledger read', async (change) => {
            let userId = 'account-a';
            let generation = 1;
            const abort = new AbortController();
            ctx.externalAbortSignal = abort.signal;
            Zotero.Beaver.account = {
                getGeneration: () => generation,
                getSnapshot: () => ({ session: { user: { id: userId } } }),
            } as any;
            record.jobType = 'fulltext_untag';
            record.payload = { ...record.payload!, index_action: 'untag',
                index_cleanup_reason: reason, doc_hash: 'a'.repeat(64),
                index_account_id: userId, index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' };
            await db.enqueueBackgroundJob({ ...record, now: Date.now() });
            const acknowledge = vi.spyOn(db, 'acknowledgeIndexCleanup');
            let resolveRead!: (value: null) => void;
            vi.spyOn(db, 'getAttachmentProcessingState').mockImplementationOnce(() =>
                new Promise((resolve) => { resolveRead = resolve; }));
            const executing = new FulltextUpsertExecutor(api as any).execute(record, ctx);

            if (change === 'account') userId = 'account-b';
            if (change === 'generation') generation++;
            if (change === 'abort') abort.abort();
            resolveRead(null);

            expect(await executing).toEqual({ kind: 'release', reason: 'access_changed' });
            expect(api.untag).not.toHaveBeenCalled();
            expect(acknowledge).not.toHaveBeenCalled();
            expect(await countCleanupIntents(connection, 'account-a')).toBe(1);
        });
    });

    describe.each([undefined, 'exclusion', 'replacement', 'stale_completion'] as const)('%s remote identity', (reason) => {
        it.each(['same', 'scope', 'device'] as const)('only cancels cleanup for the same complete identity: %s', async (difference) => {
            const identity = { index_account_id: 'owner', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' };
            Zotero.Beaver.account = { getGeneration: () => 1,
                getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
            await db.markAttachmentUpsertDone({ libraryId: 1, zoteroKey: record.zoteroKey,
                structuredDocumentHash: 'a'.repeat(64), upsertIndexVersion: '3',
                remoteIdentity: { ...identity,
                    index_scope_ref: difference === 'scope' ? 'g456' : identity.index_scope_ref,
                    index_local_id: difference === 'device' ? 'NEWDEVICE' : identity.index_local_id },
            });
            record.jobType = 'fulltext_untag';
            record.payload = { ...record.payload!, ...identity, doc_hash: 'a'.repeat(64),
                index_action: 'untag', index_cleanup_reason: reason };
            await db.enqueueBackgroundJob({ ...record, now: Date.now() });
            api.untag.mockResolvedValue({ results: [{ outcome: 'busy' }] });

            const result = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
            if (difference === 'same') {
                expect(result).toEqual({ kind: 'complete', reason: 'cleanup_superseded' });
                expect(api.untag).not.toHaveBeenCalled();
                expect(await countCleanupIntents(connection, 'owner')).toBe(0);
            } else {
                expect(result).toMatchObject({ kind: 'retry', error: 'index_untag_busy', countsAsAttempt: false });
                expect(result).not.toHaveProperty('laneCooldownMs');
                expect(api.untag).toHaveBeenCalledWith('OLDDEVICE', [{ scope_ref: 'g123',
                    zotero_key: record.zoteroKey, doc_hash: 'a'.repeat(64) }], expect.any(Function));
                expect(await countCleanupIntents(connection, 'owner')).toBe(1);
            }
        });
    });

    it('does not acknowledge superseded cleanup after the account changes during its ledger read', async () => {
        let generation = 1;
        Zotero.Beaver.account = {
            getGeneration: () => generation,
            getSnapshot: () => ({ session: { user: { id: 'account-a' } } }),
        } as any;
        record.jobType = 'fulltext_untag';
        record.payload = { ...record.payload!, index_cleanup_reason: 'replacement',
            doc_hash: 'a'.repeat(64), index_account_id: 'account-a' };
        const acknowledge = vi.spyOn(db, 'acknowledgeIndexCleanup');
        const current = (await db.getAttachmentProcessingState(1, 'ABCDEFGH'))!;
        vi.spyOn(db, 'getAttachmentProcessingState').mockImplementationOnce(async () => {
            generation++;
            return { ...current, upsertStatus: 'done', upsertRemoteIdentity: {
                index_account_id: 'account-a', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE',
            } };
        });
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
            .toEqual({ kind: 'release', reason: 'access_changed' });
        expect(api.untag).not.toHaveBeenCalled();
        expect(acknowledge).not.toHaveBeenCalled();
    });

    it('uses backend requirements when a later index generation is accepted', async () => {
        api.requirements.mockResolvedValue({ index_version: 4, extract_schema_versions: { pdf: [SCHEMA_VERSION] } });
        api.upsertHash.mockResolvedValue(response('tagged', 4));
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx)).toMatchObject({ reason: 'index_tagged' });
        expect(await db.getAttachmentProcessingState(1, 'ABCDEFGH')).toMatchObject({ upsertIndexVersion: '4' });
    });

    it('uses the hash-only tagged path and stamps stored versions', async () => {
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toEqual({ kind: 'complete', reason: 'index_tagged' });
        expect(api.upsertPayload).not.toHaveBeenCalled();
        expect(await db.getAttachmentProcessingState(1, 'ABCDEFGH')).toMatchObject({
            upsertStatus: 'done',
            upsertIndexVersion: '3',
        });
    });

    it('sends the payload when hash-only tagging finds an older index generation', async () => {
        api.upsertHash.mockResolvedValueOnce(response('tagged', 1));
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toEqual({ kind: 'complete', reason: 'index_completed' });
        expect(api.upsertPayload).toHaveBeenCalledTimes(1);
        expect(await db.getAttachmentProcessingState(1, 'ABCDEFGH')).toMatchObject({
            upsertStatus: 'done',
            upsertIndexVersion: '3',
        });
    });

    it('retries payload_required with the cached structured document', async () => {
        api.upsertHash.mockRejectedValueOnce(
            new ApiError(409, 'Conflict', 'payload needed', 'payload_required'),
        );
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toEqual({ kind: 'complete', reason: 'index_completed' });
        expect(api.upsertPayload).toHaveBeenCalledWith(expect.objectContaining({
            doc_hash: 'a'.repeat(64),
            payload: expect.objectContaining({ schemaVersion: SCHEMA_VERSION }),
        }), expect.any(Function), undefined);
    });

    describe('hash-only probe skipping', () => {
        const payloadRequired = () => new ApiError(409, 'Conflict', 'payload needed', 'payload_required');

        async function buildPayloadStreak(executor: FulltextUpsertExecutor): Promise<void> {
            for (let upload = 0; upload < 3; upload += 1) {
                expect(await executor.execute(record, ctx)).toMatchObject({ reason: 'index_completed' });
            }
            expect(api.upsertHash).toHaveBeenCalledTimes(3);
        }

        beforeEach(() => {
            api.upsertHash.mockRejectedValue(payloadRequired());
        });

        it('sends the payload directly after consecutive uploads that needed it', async () => {
            const executor = new FulltextUpsertExecutor(api as any);
            await buildPayloadStreak(executor);

            expect(await executor.execute(record, ctx)).toEqual({ kind: 'complete', reason: 'index_completed' });
            expect(api.upsertHash).toHaveBeenCalledTimes(3);
            expect(api.upsertPayload).toHaveBeenCalledTimes(4);
        });

        it('probes again once a payload upload finds the content already indexed', async () => {
            const executor = new FulltextUpsertExecutor(api as any);
            await buildPayloadStreak(executor);
            api.upsertPayload.mockResolvedValueOnce({ ...response('completed'), chunks_upserted: 0, embed_tokens: 0 });
            await executor.execute(record, ctx);
            expect(api.upsertHash).toHaveBeenCalledTimes(3);

            api.upsertHash.mockResolvedValueOnce(response('tagged'));
            expect(await executor.execute(record, ctx)).toEqual({ kind: 'complete', reason: 'index_tagged' });
            expect(api.upsertHash).toHaveBeenCalledTimes(4);
        });

        it('falls back to the probe instead of re-extracting when the payload is not cached', async () => {
            const executor = new FulltextUpsertExecutor(api as any);
            await buildPayloadStreak(executor);
            vi.mocked(Zotero.Beaver.documentCache!.getResult).mockResolvedValueOnce(null);
            api.upsertHash.mockResolvedValueOnce(response('tagged'));

            expect(await executor.execute(record, ctx)).toEqual({ kind: 'complete', reason: 'index_tagged' });
            expect(api.upsertHash).toHaveBeenCalledTimes(4);
            expect(enqueue).not.toHaveBeenCalled();
        });
    });

    it('reports each requirements response to the lane', async () => {
        const onRequirements = vi.fn();
        api.requirements.mockResolvedValue({
            index_version: 3, extract_schema_versions: { pdf: [SCHEMA_VERSION] }, upsert_max_in_flight: 8,
        });
        await new FulltextUpsertExecutor(api as any, 'fulltext_upsert', { onRequirements }).execute(record, ctx);
        expect(onRequirements).toHaveBeenCalledWith(expect.objectContaining({ upsert_max_in_flight: 8 }));
    });

    it('discards a rejected payload and parks the upsert until extraction rebuilds it', async () => {
        api.upsertHash.mockRejectedValueOnce(new ApiError(409, 'Conflict', 'payload needed', 'payload_required'));
        vi.mocked(computeStructuredDocumentHash).mockResolvedValueOnce('b'.repeat(64));
        (Zotero.Beaver.documentCache as any).discardRejectedStructuredPayload = vi.fn(async () => 'discarded');
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toEqual({ kind: 'defer', reason: 'payload_cache_miss' });
        expect(api.upsertPayload).not.toHaveBeenCalled();
        expect(Zotero.Beaver.documentCache?.discardRejectedStructuredPayload).toHaveBeenCalledWith(
            { libraryId: 1, zoteroKey: 'ABCDEFGH' }, 'pdf', '/tmp/file.pdf', 'b'.repeat(64));
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
            jobType: 'document_extract', zoteroKey: 'ABCDEFGH', payloadKind: 'structured',
        }));
        expect(await db.getAttachmentProcessingState(1, 'ABCDEFGH')).toMatchObject({ extractStatus: 'done' });
    });

    it('does not reset extraction or upload a protected OCR payload with a mismatched hash', async () => {
        api.upsertHash.mockRejectedValueOnce(new ApiError(409, 'Conflict', 'payload needed', 'payload_required'));
        vi.mocked(computeStructuredDocumentHash).mockResolvedValueOnce('b'.repeat(64));
        (Zotero.Beaver.documentCache as any).discardRejectedStructuredPayload = vi.fn(async () => 'protected');
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toMatchObject({ kind: 'failPermanent', reason: 'terminal:cached_payload_hash_mismatch' });
        expect(api.upsertPayload).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(await db.getAttachmentProcessingState(1, 'ABCDEFGH')).toMatchObject({ extractStatus: 'done' });
    });

    it.each([
        { priority: BACKGROUND_UPSERT_PRIORITY, extractionPriority: BACKGROUND_EXTRACT_PRIORITY },
        { priority: OCR_PRIORITY_ON_DEMAND, extractionPriority: OCR_PRIORITY_ON_DEMAND },
    ])('recovers a missing payload at priority $extractionPriority for an upsert at priority $priority', async ({ priority, extractionPriority }) => {
        record.priority = priority;
        enqueue.mockImplementation((job) => db.enqueueBackgroundJob(job));
        api.upsertHash.mockRejectedValueOnce(
            new ApiError(409, 'Conflict', 'payload needed', 'payload_required'),
        );
        (Zotero.Beaver.documentCache!.getResult as any).mockResolvedValueOnce(null);
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toEqual({ kind: 'defer', reason: 'payload_cache_miss' });
        expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
            jobType: 'document_extract',
            zoteroKey: 'ABCDEFGH',
            priority: extractionPriority,
        }));
        // Paused processing only claims jobs below the background priority ceiling.
        const recovery = await db.claimNextBackgroundJob(Date.now(), 60_000, 100, ['document_extract']);
        if (priority === OCR_PRIORITY_ON_DEMAND) {
            expect(recovery).toMatchObject({ jobType: 'document_extract', priority });
        } else {
            expect(recovery).toBeNull();
        }
    });

    it('keeps a paused index retry queued through OCR cache recovery and indexes after OCR completes', async () => {
        enqueue.mockImplementation((job) => db.enqueueBackgroundJob(job));
        const executor = new FulltextUpsertExecutor(api as any);
        const now = Date.now();
        await db.enqueueBackgroundJob({ ...record, priority: OCR_PRIORITY_ON_DEMAND, now });
        const claim = (time: number) => db.claimNextBackgroundJob(time, 60_000, 100, ['fulltext_upsert']);
        const first = (await claim(now))!;
        expect(first).toMatchObject({ priority: OCR_PRIORITY_ON_DEMAND });
        api.upsertHash.mockRejectedValueOnce(new ApiError(409, 'Conflict', 'payload needed', 'payload_required'));
        (Zotero.Beaver.documentCache!.getResult as any).mockResolvedValueOnce(null);
        expect(await executor.execute(first, ctx)).toEqual({ kind: 'defer', reason: 'payload_cache_miss' });

        // Extraction of the original scan needs OCR before it has an indexable hash.
        await connection.queryAsync(`UPDATE attachment_processing_state
            SET structured_document_hash = NULL, ocr_status = 'needed'`);
        const waiting = (await claim(now + 60_001))!;
        expect(await executor.execute(waiting, ctx)).toEqual({ kind: 'defer', reason: 'waiting_for_ocr' });
        expect(api.upsertHash).toHaveBeenCalledTimes(1);

        expect(await db.markAttachmentOcrDone({
            attemptedAt: 200,
            libraryId: 1, zoteroKey: 'ABCDEFGH', fileHash: 'file-md5',
            ocrEngineVersion: '1', structuredDocumentHash: 'a'.repeat(64),
            expectedOcrStatus: 'needed', expectedOcrEngineVersion: null, expectedExtractStatus: 'done',
        })).toBe(true);
        // No replacement upsert is produced: the original request survives at its priority.
        const ready = (await claim(now + 120_002))!;
        expect(ready).toMatchObject({ id: first.id, priority: OCR_PRIORITY_ON_DEMAND });
        expect(await executor.execute(ready, ctx)).toEqual({ kind: 'complete', reason: 'index_tagged' });
        expect(await db.getAttachmentProcessingState(1, 'ABCDEFGH')).toMatchObject({ upsertStatus: 'done' });
    });

    it('never indexes a row extracted under an earlier schema version', async () => {
        await connection.queryAsync("UPDATE attachment_processing_state SET extract_schema_version = '4'");
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
            .toEqual({ kind: 'complete', reason: 'extract_schema_changed' });
        expect(api.requirements).not.toHaveBeenCalled();
        expect(api.upsertHash).not.toHaveBeenCalled();
    });

    it.each(['failed', 'na'])('does not wait for OCR when its status is %s and no document hash exists', async (ocrStatus) => {
        await connection.queryAsync(`UPDATE attachment_processing_state
            SET structured_document_hash = NULL, ocr_status = ?`, [ocrStatus]);
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
            .toEqual({ kind: 'complete', reason: 'ledger_not_ready' });
    });

    it('executes a dedicated untag job without requiring an accessible local library', async () => {
        Zotero.Beaver.account = { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        record.payload = { ...record.payload!, index_account_id: 'owner', index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' };
        record.jobType = 'fulltext_untag';
        record.payload = {
            ...record.payload!,
            index_action: 'untag',
            doc_hash: 'b'.repeat(64),
        } as any;
        api.untag.mockResolvedValueOnce({
            results: [{
                scope_ref: 'lLOCAL123',
                zotero_key: 'ABCDEFGH',
                doc_hash: 'b'.repeat(64),
                outcome: 'untagged',
            }],
        });

        const outcome = await new FulltextUpsertExecutor(
            api as any,
            'fulltext_untag',
        ).execute(record, ctx);
        expect(outcome).toEqual({ kind: 'complete', reason: 'index_untagged' });
        expect(api.untag).toHaveBeenCalledWith('LOCAL123', [{
            scope_ref: 'lLOCAL123',
            zotero_key: 'ABCDEFGH',
            doc_hash: 'b'.repeat(64),
        }], expect.any(Function));
    });

    it.each(['deleted', 'replaced', 'restored', 'acquiring'] as const)('re-inclusion checks the exact exclusion reference: %s', async (state) => {
        const identity = { index_account_id: 'owner', index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' };
        Zotero.Beaver.account = { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        record.jobType = 'fulltext_untag';
        record.payload = { ...record.payload!, ...identity, index_action: 'untag',
            index_cleanup_reason: 'exclusion', doc_hash: 'a'.repeat(64) };
        await db.enqueueBackgroundJob({ ...record, now: Date.now() });
        // Exclusion purges the ledger; re-inclusion may discover nothing, a
        // replacement, or the exact content whose removal was queued.
        await db.deleteAttachmentProcessingStatesByLibrary(1);
        if (state !== 'deleted') {
            const hash = (state === 'replaced' ? 'b' : 'a').repeat(64);
            await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: record.zoteroKey, contentKind: 'pdf' });
            await db.markAttachmentExtracted({ libraryId: 1, zoteroKey: record.zoteroKey,
                expectedFileMtimeMs: null, expectedFileSizeBytes: null, previousDocumentHash: null,
                expectedExtractStatus: null, fileMtimeMs: 1, fileSizeBytes: 2,
                fileHash: 'file-md5', structuredDocumentHash: hash, extractSchemaVersion: SCHEMA_VERSION, ocrStatus: 'na' });
            await db.recordAttachmentIndexIdentity(1, record.zoteroKey, hash, identity);
            if (state !== 'acquiring') await db.markAttachmentUpsertDone({
                libraryId: 1, zoteroKey: record.zoteroKey, structuredDocumentHash: hash,
                upsertIndexVersion: '3', remoteIdentity: identity,
            });
        }
        api.untag.mockResolvedValue({ results: [{ outcome: 'untagged' }] });
        const outcome = await new FulltextUpsertExecutor(api as any, 'fulltext_untag').execute(record, ctx);
        if (state === 'deleted' || state === 'replaced') {
            expect(outcome).toEqual({ kind: 'complete', reason: 'index_untagged' });
            expect(api.untag).toHaveBeenCalledWith(identity.index_local_id, [{
                scope_ref: identity.index_scope_ref, zotero_key: record.zoteroKey, doc_hash: 'a'.repeat(64),
            }], expect.any(Function));
        } else {
            expect(outcome).toEqual(state === 'restored'
                ? { kind: 'complete', reason: 'cleanup_superseded' }
                : { kind: 'defer', reason: 'index_acquisition_pending' });
            expect(api.untag).not.toHaveBeenCalled();
        }
        expect(await countCleanupIntents(connection, 'owner')).toBe(state === 'acquiring' ? 1 : 0);
    });

    it('marks payload_too_large terminal and never retries it', async () => {
        api.upsertHash.mockRejectedValueOnce(
            new ApiError(413, 'Payload Too Large', 'too large', 'payload_too_large'),
        );
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome.kind).toBe('failPermanent');
        expect((await db.getAttachmentProcessingState(1, 'ABCDEFGH'))?.upsertStatus)
            .toBe('failed');
    });

    it('applies a server-side library exclusion by refreshing the account and retrying later', async () => {
        const refresh = vi.fn(async () => {});
        (Zotero.Beaver as any).account = { getGeneration: () => 1, refresh,
            getSnapshot: () => ({ session: { user: { id: 'account-a' } } }) };
        api.upsertHash.mockRejectedValueOnce(
            new ApiError(403, 'Forbidden', 'excluded', 'library_excluded'),
        );
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(refresh).toHaveBeenCalledWith(true);
        expect(outcome).toMatchObject({ kind: 'retry', countsAsAttempt: false, retryAfterMs: 60_000 });
        expect(outcome).not.toHaveProperty('laneCooldownMs');
        expect((await db.getAttachmentProcessingState(1, record.zoteroKey))?.upsertStatus).toBeNull();
    });

    it('honors a zero-second backend retry hint', async () => {
        api.upsertHash.mockRejectedValueOnce(
            new ApiError(429, 'Rate Limited', 'retry', 'claim_busy', {
                retry_after_seconds: 0,
            }),
        );
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toMatchObject({
            kind: 'retry',
            retryAfterMs: 1_000,
        });
    });

    it.each([
        new ApiError(429, 'busy', 'busy', 'too_many_requests', { retry_after_seconds: 7 }),
        ...[500, 502, 503, 504].map((status) => new ApiError(status, 'Unavailable')),
        new ApiError(503, 'Unavailable', 'ambiguous', 'index_write_ambiguous'),
        new SessionRefreshError('offline', 0), new RequestTimeoutError(), new ServerError(),
    ])('preserves transient remote failures without spending attempts: %s', async (error) => {
        api.upsertHash.mockRejectedValue(error);
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toMatchObject({ kind: 'retry', countsAsAttempt: false,
            laneCooldownMs: expect.any(Number), retryAfterMs: expect.any(Number) });
        if (outcome.kind === 'retry') {
            expect(outcome.laneCooldownMs).toBe(outcome.retryAfterMs);
            expect(outcome.retryAfterMs).toBeGreaterThanOrEqual(1_000);
            if (error instanceof ApiError && error.status === 429) expect(outcome.retryAfterMs).toBe(7_000);
        }
        expect((await db.getAttachmentProcessingState(1, record.zoteroKey))?.upsertStatus).toBeNull();
    });

    it.each([[409, 'claim_busy'], [503, 'lease_lost']])('keeps %s %s contention local to its job', async (status, code) => {
        api.upsertHash.mockRejectedValue(new ApiError(status as number, 'busy', 'busy', code as string));
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toMatchObject({ kind: 'retry', countsAsAttempt: false, retryAfterMs: 5_000 });
        expect(outcome).not.toHaveProperty('laneCooldownMs');
    });

    it.each([[330, 15_000], [3, 3_000]])('waits at most a short poll on a busy claim with a %is hint', async (hint, wait) => {
        api.upsertHash.mockRejectedValue(new ApiError(409, 'busy', 'busy', 'claim_busy', { retry_after_seconds: hint }));
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx))
            .toMatchObject({ kind: 'retry', countsAsAttempt: false, retryAfterMs: wait });
    });

    it.each([[5, false], [120, true]])('pauses the cleanup lane only for a long busy hint (%is)', async (hint, pausesLane) => {
        Zotero.Beaver.account = { getGeneration: () => 1,
            getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        record.jobType = 'fulltext_untag';
        record.payload = { ...record.payload!, index_action: 'untag', doc_hash: 'a'.repeat(64),
            index_account_id: 'owner', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' };
        api.untag.mockResolvedValue({ results: [{ outcome: 'busy', retry_after_seconds: hint }] });
        const outcome = await new FulltextUpsertExecutor(api as any, 'fulltext_untag').execute(record, ctx);
        expect(outcome).toMatchObject({ kind: 'retry', error: 'index_untag_busy', countsAsAttempt: false,
            retryAfterMs: hint * 1_000 });
        if (pausesLane) expect(outcome).toMatchObject({ laneCooldownMs: hint * 1_000 });
        else expect(outcome).not.toHaveProperty('laneCooldownMs');
    });

    describe('cleanup against a failing server', () => {
        beforeEach(() => {
            Zotero.Beaver.account = { getGeneration: () => 1,
                getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
            record.jobType = 'fulltext_untag';
            record.payload = { ...record.payload!, index_action: 'untag', doc_hash: 'a'.repeat(64),
                index_account_id: 'owner', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' };
        });

        it('retries a ref the server failed to process without spending attempts', async () => {
            api.untag.mockResolvedValue({ results: [{ outcome: 'failed' }] });
            expect(await new FulltextUpsertExecutor(api as any, 'fulltext_untag').execute(record, ctx))
                .toEqual({ kind: 'retry', error: 'index_untag_failed', countsAsAttempt: false,
                    retryAfterMs: 5_000, laneCooldownMs: 5_000 });
        });

        it.each([
            new ApiError(503, 'Unavailable', 'retry shortly', 'upstream_unavailable', { retry_after_seconds: 5 }),
            ...[500, 502, 504].map((status) => new ApiError(status, 'Unavailable')),
            new ApiError(429, 'busy', 'busy', 'too_many_requests'), new ServerError(),
        ])('pauses the cleanup lane without spending attempts on %s', async (error) => {
            api.untag.mockRejectedValue(error);
            const outcome = await new FulltextUpsertExecutor(api as any, 'fulltext_untag').execute(record, ctx);
            expect(outcome).toMatchObject({ kind: 'retry', countsAsAttempt: false, laneCooldownMs: expect.any(Number) });
            if (error instanceof ApiError && error.code === 'upstream_unavailable') {
                expect(outcome).toMatchObject({ retryAfterMs: 5_000, laneCooldownMs: 5_000 });
            }
        });
    });

    it('keeps a bounded number of probe hints', () => {
        const hints = (FulltextUpsertExecutor as any).probeFirstHashes as Set<string>;
        hints.clear();
        for (let i = 0; i <= 1_000; i += 1) (FulltextUpsertExecutor as any).markProbeFirst(`hash-${i}`);
        expect(hints.size).toBe(1_000);
        expect(hints.has('hash-0')).toBe(false);
        expect(hints.has('hash-1000')).toBe(true);
        hints.clear();
    });

    describe('attachments sharing one document hash', () => {
        const hash = 'a'.repeat(64);
        let twin: BackgroundJobRecord;

        /** Start `job` and hold it inside `call` until the returned release runs. */
        async function holdInFlight(
            call: ReturnType<typeof vi.fn>, job: BackgroundJobRecord, executor: FulltextUpsertExecutor, result: unknown,
        ): Promise<() => Promise<unknown>> {
            let release!: () => void;
            let entered!: () => void;
            const started = new Promise<void>(resolve => { entered = resolve; });
            call.mockImplementationOnce(async () => {
                entered();
                await new Promise<void>(resolve => { release = resolve; });
                return result;
            });
            const running = executor.execute(job, ctx);
            await started;
            return async () => { release(); return running; };
        }

        beforeEach(async () => {
            record.payload = { ...record.payload!, doc_hash: hash };
            twin = { ...record, id: 2, itemId: 11, zoteroKey: 'IJKLMNOP' };
            await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: twin.zoteroKey, itemId: 11, contentKind: 'pdf' });
            await db.markAttachmentExtracted({
                libraryId: 1, zoteroKey: twin.zoteroKey, expectedFileMtimeMs: null, expectedFileSizeBytes: null,
                previousDocumentHash: null, expectedExtractStatus: null, fileMtimeMs: 1, fileSizeBytes: 2,
                fileHash: 'file-md5', structuredDocumentHash: hash, extractSchemaVersion: SCHEMA_VERSION, ocrStatus: 'na',
            });
        });

        it('waits locally while another attachment uploads the content, then tags it with a probe', async () => {
            const executor = new FulltextUpsertExecutor(api as any);
            api.upsertHash.mockRejectedValue(new ApiError(409, 'Conflict', 'payload needed', 'payload_required'));
            for (let upload = 0; upload < 3; upload += 1) await executor.execute(record, ctx);
            const finish = await holdInFlight(api.upsertPayload, record, executor, response('completed'));

            expect(await executor.execute(twin, ctx)).toEqual({ kind: 'retry', error: 'index_document_busy',
                countsAsAttempt: false, retryAfterMs: 2_000 });
            expect(await finish()).toMatchObject({ reason: 'index_completed' });

            // The upload streak would otherwise skip the probe and send the payload again.
            api.upsertHash.mockResolvedValueOnce(response('tagged'));
            expect(await executor.execute(twin, ctx)).toEqual({ kind: 'complete', reason: 'index_tagged' });
            expect(api.upsertHash).toHaveBeenCalledTimes(4);
            expect(api.upsertPayload).toHaveBeenCalledTimes(4);
        });

        it('holds cleanup of the content while another attachment indexes it', async () => {
            const finish = await holdInFlight(api.upsertHash, record, new FulltextUpsertExecutor(api as any), response('tagged'));
            const cleanup: BackgroundJobRecord = { ...twin, jobType: 'fulltext_untag', payload: { ...twin.payload!,
                index_action: 'untag', index_account_id: 'owner', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' } };

            expect(await new FulltextUpsertExecutor(api as any, 'fulltext_untag').execute(cleanup, ctx))
                .toMatchObject({ kind: 'retry', error: 'index_document_busy', countsAsAttempt: false });
            expect(api.untag).not.toHaveBeenCalled();
            await finish();
        });
    });

    it.each(['accepted', 'requirements'])('waits without spending attempts for %s', async (kind) => {
        api.upsertHash.mockResolvedValue({ ...response('completed'),
            ...(kind === 'accepted' ? { status: 'accepted' } : { index_version: 99 }) });
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome).toMatchObject({ kind: 'retry', countsAsAttempt: false });
        expect(outcome).not.toHaveProperty('laneCooldownMs');
    });

    it.each([new Error('bug'), new TypeError('local processing bug')])('retains the finite budget for unexpected local errors: %s', async (error) => {
        api.upsertHash.mockRejectedValue(error);
        const outcome = await new FulltextUpsertExecutor(api as any).execute(record, ctx);
        expect(outcome.kind).toBe('retry');
        expect(outcome).not.toHaveProperty('countsAsAttempt', false);
        expect(outcome).not.toHaveProperty('laneCooldownMs');
    });

    it.each(['account', 'scope', 'abort', 'dispose', 'entitlement'])('ignores a late terminal response after %s invalidation', async (change) => {
        let generation = 1;
        Zotero.Beaver.account = { getGeneration: () => generation,
            getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        const controller = new AbortController();
        ctx.externalAbortSignal = controller.signal;
        const executor = new FulltextUpsertExecutor(api as any);
        api.upsertHash.mockImplementation(async () => {
            if (change === 'account') generation++;
            if (change === 'scope') Zotero.Beaver.libraryScopeInitialized = false;
            if (change === 'abort') controller.abort();
            if (change === 'dispose') executor.dispose();
            if (change === 'entitlement') (Zotero.Beaver as any).hasSearchIndexAccess = false;
            throw new ApiError(400, 'Bad request', 'invalid', 'invalid_payload');
        });
        expect(await executor.execute(record, ctx)).toEqual({ kind: 'release', reason: 'access_changed' });
        expect((await db.getAttachmentProcessingState(1, record.zoteroKey))?.upsertStatus).toBeNull();
    });

    it.each(['fulltext_upsert', 'fulltext_untag'] as const)(
        'processes queued %s work after maintenance resumes the same executor',
        async (jobType) => {
            Zotero.Beaver.account = { getGeneration: () => 1,
                getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
            api.untag.mockResolvedValue({ results: [{ outcome: 'untagged' }] });
            const payload = jobType === 'fulltext_untag'
                ? { ...record.payload!, doc_hash: 'b'.repeat(64), index_account_id: 'owner',
                    index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' }
                : record.payload;
            await db.enqueueBackgroundJob({ ...record, jobType, payload, now: 0 });
            const proc = new BackgroundExtractor();
            const executor = new FulltextUpsertExecutor(api as any, jobType);
            proc.registerExecutor(executor, {
                maxInFlight: 1,
            });
            proc.start();

            const resume = await proc.suspendForMaintenance();
            resume();
            expect(await proc.processOnce({ awaitLaunchedJobs: true }))
                .toMatchObject({ processed: true });
            expect(jobType === 'fulltext_upsert' ? api.upsertHash : api.untag)
                .toHaveBeenCalledTimes(1);
            expect(await db.peekBackgroundJobs()).toEqual([]);

            await proc.stop();
        },
    );

    it('checks ownership before rejecting a late requirements response', async () => {
        api.requirements.mockImplementation(async () => {
            Zotero.Beaver.libraryScopeInitialized = false;
            return { index_version: 3, extract_schema_versions: {} };
        });
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx)).toMatchObject({ kind: 'release' });
        expect((await db.getAttachmentProcessingState(1, record.zoteroKey))?.upsertStatus).toBeNull();
    });

    it.each([new SessionExpiredError(), Object.assign(new Error('changed'), { code: 'ACCOUNT_CHANGED' }),
        Object.assign(new Error('cancelled'), { name: 'AbortError' })])('parks or releases lifecycle errors: %s', async (error) => {
        api.upsertHash.mockRejectedValue(error);
        expect(await new FulltextUpsertExecutor(api as any).execute(record, ctx)).toMatchObject({
            kind: error instanceof SessionExpiredError ? 'defer' : 'release',
        });
    });

    it.each(['fulltext_upsert', 'fulltext_untag'] as const)('preserves %s work after entitlement rejection', async (jobType) => {
        const revokeSearchIndexAccess = vi.fn();
        Zotero.Beaver.account = { getGeneration: () => 1, revokeSearchIndexAccess,
            getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        record.jobType = jobType;
        record.payload = { ...record.payload!, doc_hash: 'b'.repeat(64), index_account_id: 'owner' };
        const error = new ApiError(403, 'Forbidden', 'no access', 'not_entitled');
        api.upsertHash.mockRejectedValue(error);
        api.untag.mockRejectedValue(error);
        const outcome = await new FulltextUpsertExecutor(api as any, jobType).execute(record, ctx);
        if (jobType === 'fulltext_upsert') {
            expect(outcome).toEqual({ kind: 'release', reason: 'not_entitled' });
            expect(revokeSearchIndexAccess).toHaveBeenCalledOnce();
        } else {
            expect(outcome).toMatchObject({ kind: 'retry', reason: 'not_entitled',
                countsAsAttempt: false, retryAfterMs: 30_000 });
            expect(outcome).not.toHaveProperty('laneCooldownMs');
            expect(revokeSearchIndexAccess).not.toHaveBeenCalled();
        }
        expect((await db.getAttachmentProcessingState(1, record.zoteroKey))?.upsertStatus).toBeNull();
    });

    it('delays repeated cleanup entitlement rejections without spending attempts or losing cleanup intent', async () => {
        let now = 1_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        (Zotero.Beaver as any).hasSearchIndexAccess = false;
        const revokeSearchIndexAccess = vi.fn();
        Zotero.Beaver.account = { getGeneration: () => 1, revokeSearchIndexAccess,
            getSnapshot: () => ({ session: { user: { id: 'owner' } } }) } as any;
        const proc = new BackgroundExtractor();
        Zotero.Beaver.backgroundExtractor = proc;
        proc.registerExecutor(new FulltextUpsertExecutor(api as any, 'fulltext_untag'),
            { maxInFlight: 1 });
        const queued = await db.enqueueBackgroundJob({ ...record, jobType: 'fulltext_untag', now,
            payload: { ...record.payload!, doc_hash: 'b'.repeat(64), index_account_id: 'owner',
                index_scope_ref: 'lLOCAL123', index_local_id: 'LOCAL123' } });
        for (let attempt = 0; attempt < 2; attempt++) {
            await db.failBackgroundJob(queued.id, 'previous failure', { maxAttempts: 3, backoffMs: () => 0, now });
        }
        api.untag.mockRejectedValue(new ApiError(403, 'Forbidden', 'no access', 'not_entitled'));
        for (let rejection = 1; rejection <= 4; rejection++) {
            await proc.processOnce({ awaitLaunchedJobs: true });
            expect(api.untag).toHaveBeenCalledTimes(rejection);
            expect((await db.peekBackgroundJobs())[0]).toMatchObject({
                id: queued.id, attemptCount: 2, availableAt: now + 30_000,
            });
            expect(await countCleanupIntents(connection, 'owner')).toBe(1);
            expect((await db.getBackgroundQueueStats(now)).dead).toBe(0);
            proc.requestImmediateDrain();
            for (let wake = 0; wake < 10; wake++) {
                proc.notify();
                await proc.processOnce({ awaitLaunchedJobs: true });
            }
            now += 29_999;
            await proc.processOnce({ awaitLaunchedJobs: true });
            expect(api.untag).toHaveBeenCalledTimes(rejection);
            now++;
        }
        api.untag.mockResolvedValue({ results: [{ outcome: 'untagged' }] });
        await proc.processOnce({ awaitLaunchedJobs: true });
        expect(api.untag).toHaveBeenCalledTimes(5);
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(await countCleanupIntents(connection, 'owner')).toBe(0);
        expect(revokeSearchIndexAccess).not.toHaveBeenCalled();
    });

    it('recovers a throttled backlog automatically without exhausting two-attempt documents', async () => {
        let now = 1_000_000;
        vi.spyOn(Date, 'now').mockImplementation(() => now);
        await connection.queryAsync('DELETE FROM attachment_processing_state WHERE zotero_key = ?', [record.zoteroKey]);
        const scope = { accountId: 'owner', libraryIds: [1], hasOcrAccess: true, hasSearchIndexAccess: true };
        await db.configureProcessingProgress(scope);
        const keys = Array.from({ length: 40 }, (_, i) => `RETRY${String(i).padStart(3, '0')}`);
        for (const key of keys) {
            // Distinct content, so jobs contend only for lane slots.
            const hash = key.toLowerCase().padEnd(64, '0');
            await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: key, contentKind: 'pdf' });
            await connection.queryAsync(`UPDATE attachment_processing_state SET extract_status = 'done',
                ocr_status = 'na', structured_document_hash = ?, extract_schema_version = ? WHERE zotero_key = ?`,
                [hash, SCHEMA_VERSION, key]);
            const queued = await db.enqueueBackgroundJob({ ...record, zoteroKey: key, now,
                payload: { ...record.payload!, doc_hash: hash } });
            for (let attempt = 0; attempt < 2; attempt++) {
                await db.failBackgroundJob(queued.id, 'earlier local failure', { maxAttempts: 3, backoffMs: () => 0, now });
            }
        }
        let proc = new BackgroundExtractor();
        Zotero.Beaver.backgroundExtractor = proc;
        proc.registerExecutor(new FulltextUpsertExecutor(api as any), { maxInFlight: 2 });
        for (const status of [429, 500, 502, 503, 504, 429]) {
            api.upsertHash.mockRejectedValue(new ApiError(status, 'Unavailable', 'temporary',
                status === 429 ? 'too_many_requests' : 'internal_error', { retry_after_seconds: 5 }));
            const before = api.upsertHash.mock.calls.length;
            await proc.processOnce({ awaitLaunchedJobs: true });
            expect(api.upsertHash.mock.calls.length - before).toBeGreaterThan(0);
            expect(api.upsertHash.mock.calls.length - before).toBeLessThanOrEqual(2);
            const queued = await db.peekBackgroundJobs();
            expect(queued).toHaveLength(40);
            expect(queued.every((job) => job.attemptCount === 2)).toBe(true);
            expect((await db.getBackgroundQueueStats(now)).dead).toBe(0);
            const delayed = queued.find((job) => job.availableAt > now)!;
            await db.enqueueBackgroundJob({ ...delayed, now });
            expect((await db.peekBackgroundJobs()).find((job) => job.id === delayed.id)?.availableAt).toBe(delayed.availableAt);
            proc.requestImmediateDrain();
            for (let wake = 0; wake < 10; wake++) {
                proc.notify();
                expect((await proc.processOnce({ awaitLaunchedJobs: true })).processed).toBe(false);
            }
            const snapshot = await collectProcessingStatus(scope, { includeFailures: true });
            expect(snapshot.worker).toMatchObject({ available: 0, deferred: 40, queuedFiles: 40 });
            expect(describeStatus({ ...snapshot, updatedAt: now, error: null } as any))
                .toMatchObject({ tone: 'waiting', headline: '40 files waiting' });
            const progress = await db.getProcessingProgress(false, 0, undefined, ['fulltext_upsert'], ['fulltext_upsert']);
            expect(progress).toMatchObject({ pending: 40, queue: { available: 0, deferred: 40, attachments: 40 } });
            now += 5_000;
        }
        // Reopen the SQLite file and dispatcher as after a process restart.
        api.upsertHash.mockRejectedValueOnce(new SessionRefreshError('offline', 0));
        await proc.processOnce({ awaitLaunchedJobs: true });
        const delayed = (await db.peekBackgroundJobs()).find((job) => job.availableAt > now)!;
        const availableAt = delayed.availableAt;
        await connection.closeDatabase();
        connection = new MockDBConnection(join(storageDir!, 'queue.sqlite'));
        db = new BeaverDB(connection);
        await db.initDatabase('0.99.0');
        await db.configureProcessingProgress(scope);
        Zotero.Beaver.db = db;
        proc = new BackgroundExtractor();
        Zotero.Beaver.backgroundExtractor = proc;
        proc.registerExecutor(new FulltextUpsertExecutor(api as any), { maxInFlight: 2 });
        expect((await db.peekBackgroundJobs()).find((job) => job.id === delayed.id))
            .toMatchObject({ attemptCount: 2, availableAt, lastError: delayed.lastError });
        expect(await db.claimNextBackgroundJob(now, 100, undefined, ['document_ocr'])).toBeNull();
        api.upsertHash.mockResolvedValue(response('completed'));
        now += 40_000;
        for (let pass = 0; pass < 25; pass++) await proc.processOnce({ awaitLaunchedJobs: true });
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect((await db.getBackgroundQueueStats(now)).dead).toBe(0);
        for (const key of keys) expect((await db.getAttachmentProcessingState(1, key))?.upsertStatus).toBe('done');
        const snapshot = await collectProcessingStatus(scope, { includeFailures: true });
        expect(describeStatus({ ...snapshot, updatedAt: now, error: null } as any).headline).toBe('Processing finished');
    });

});
