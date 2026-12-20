import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BeaverDB } from '../../../src/services/database';
import { MockDBConnection } from '../../mocks/mockDBConnection';

const mocks = vi.hoisted(() => ({
    resolve: vi.fn(), stat: vi.fn(), invalidate: vi.fn(), relocate: vi.fn(), extract: vi.fn(),
    kind: 'snapshot', backgroundEnabled: true,
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/prefs', () => ({ getPref: (key: string) =>
    (key === 'backgroundProcessingEnabled' || key === 'backgroundExtractorEnabled')
    && mocks.backgroundEnabled }));
vi.mock('../../../src/utils/idleService', () => ({ getSystemIdleTimeMs: () => 60_000 }));
vi.mock('../../../src/utils/zoteroItemUtils', () => ({ safeIsInTrash: (item: any) => item.isInTrash?.() ?? item.deleted === true }));
vi.mock('../../../src/services/documentExtraction/attachmentResolution', () => ({
    getReadableContentKind: (item: any) => item.isRegularItem?.() ? null : mocks.kind, liveAttachmentContentKind: () => mocks.kind,
}));
vi.mock('../../../src/services/documentExtraction/attachmentSource', () => ({
    resolveAttachmentFileSource: mocks.resolve, loadAttachmentData: vi.fn(), forgetRemoteFileMissing: vi.fn(),
}));
vi.mock('../../../src/services/documentExtractionCore', () => ({
    extractAndCacheDocument: mocks.extract, extractAndCacheEpubDocument: mocks.extract,
    extractAndCacheSnapshotDocument: mocks.extract,
}));
vi.mock('../../../src/services/ocr/enqueueOcr', () => ({ maybeEnqueueOcrJob: vi.fn(), enqueueOcrJob: vi.fn() }));

import { ReconcilerService } from '../../../src/services/backgroundProcessing/reconciler';
import { NewItemWatcher } from '../../../src/services/backgroundProcessing/newItemWatcher';
import { observeAttachmentSource } from '../../../src/services/documentExtraction/sourceObservation';
import { DocumentExtractExecutor } from '../../../src/services/backgroundQueue/documentExtractExecutor';
import { BackgroundExtractor } from '../../../src/services/backgroundExtractor';
import { maybeEnqueueOcrJob } from '../../../src/services/ocr/enqueueOcr';
import { expectedExtractionSchemaVersion } from '../../../src/services/documentExtraction/shared/extractionSchemaVersions';
import { OCR_ENGINE_VERSION } from '../../../src/services/ocr/constants';

const entitlements = { hasOcrAccess: true, hasSearchIndexAccess: true };

describe('attachment change reconciliation', () => {
    let connection: MockDBConnection;
    let db: BeaverDB;
    let reconciler: ReconcilerService;
    let watcher: NewItemWatcher;
    let observer: any;
    let item: any;

    beforeEach(async () => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        mocks.kind = 'snapshot';
        mocks.backgroundEnabled = true;
        mocks.stat.mockResolvedValue({ lastModified: 10, size: 20 });
        mocks.resolve.mockResolvedValue({ kind: 'ok', source: { kind: 'local', filePath: '/a.html', isRemoteOnly: false } });
        mocks.extract.mockResolvedValue({ kind: 'response_error', code: 'no_text_layer', message: 'No text' });
        connection = new MockDBConnection();
        db = new BeaverDB(connection);
        await db.initDatabase('0.99.0');
        await connection.queryAsync('CREATE TABLE items (itemID INTEGER, libraryID INTEGER, key TEXT)');
        await connection.queryAsync("INSERT INTO items VALUES (7, 1, 'SNAPSHOT')");
        item = { id: 7, libraryID: 1, key: 'SNAPSHOT', getFilePathAsync: async () => '/a.html',
            loadAllData: async () => {}, isRegularItem: () => false, attachmentContentType: 'text/html',
            isAttachment: () => true, isTopLevelItem: () => !item.parentID };
        reconciler = new ReconcilerService();
        watcher = new NewItemWatcher();
        vi.stubGlobal('IOUtils', { stat: mocks.stat });
        vi.stubGlobal('Zotero', { ...Zotero,
            __beaverShuttingDown: false,
            DB: { queryAsync: connection.queryAsync.bind(connection) },
            Items: { getAsync: vi.fn(async () => item), getByLibraryAndKeyAsync: vi.fn(async () => item), loadDataTypes: vi.fn(async () => {}) },
            Libraries: { getAll: () => [] },
            Notifier: { registerObserver: vi.fn((value) => { observer = value; return 'watch'; }), unregisterObserver: vi.fn() },
            Beaver: { db, processingReconciler: reconciler, libraryScopeInitialized: true,
                searchableLibraryIds: [1], ...entitlements, documentCache: { invalidate: mocks.invalidate, relocateSource: mocks.relocate, getStats: vi.fn(async () => undefined) },
                backgroundExtractor: { notify: vi.fn() } },
        });
        reconciler.start();
        watcher.start();
    });

    afterEach(async () => {
        watcher.stop();
        reconciler.stop();
        vi.useRealTimers();
        vi.unstubAllGlobals();
        await connection.closeDatabase();
    });

    async function seed(failed = true, observed = true) {
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: item.key, itemId: 7, contentKind: mocks.kind as any });
        const extractionSource = observed ? (await observeAttachmentSource(item, mocks.kind as any))!.identity : null;
        if (failed) {
            await db.markAttachmentExtractFailure({ libraryId: 1, zoteroKey: item.key, status: 'failed', error: 'no_text_layer', attemptedAt: 100, extractionSource });
        } else {
            await connection.queryAsync(`UPDATE attachment_processing_state SET extract_status='done',
                extract_schema_version=?, ocr_status='na', upsert_status='done', upsert_index_version='3',
                upsert_remote_identity='{"index_account_id":"account-a","index_scope_ref":"lLOCAL123","index_local_id":"LOCAL123"}', structured_document_hash='indexed', file_mtime_ms=10, file_size_bytes=20, extraction_source=?`,
                [expectedExtractionSchemaVersion(mocks.kind as any), extractionSource]);
        }
    }

    async function notify(event = 'modify') {
        observer.notify(event, 'item', [7], { 7: { libraryID: 1, key: item.key } });
        await (watcher as any).flush();
        await (reconciler as any).run(false);
    }

    async function deepCheck() {
        const jobs: any[] = [];
        await (reconciler as any).reconcileAttachment(db, item, mocks.kind, true, jobs,
            await db.getAttachmentProcessingState(1, item.key));
        await db.enqueueBackgroundJobs(jobs);
    }

    async function parentFixture() {
        const parent = { id: 20, libraryID: 1, key: 'PARENT00', deleted: false, isRegularItem: () => true };
        const second = { ...item, id: 8, key: 'CHILD002', deleted: false, parentID: parent.id,
            isInTrash: () => second.deleted || parent.deleted };
        item.parentID = parent.id;
        item.isInTrash = () => item.deleted === true || parent.deleted;
        await connection.queryAsync('CREATE TABLE itemAttachments (itemID INTEGER, parentItemID INTEGER)');
        await connection.queryAsync("INSERT INTO items VALUES (20, 1, 'PARENT00'), (8, 1, 'CHILD002')");
        await connection.queryAsync('INSERT INTO itemAttachments VALUES (7, 20), (8, 20)');
        vi.mocked(Zotero.Items.getAsync).mockImplementation(async (id: any) =>
            id === 20 ? parent : id === 8 ? second : item);
        // Keep all assertions inside the targeted path, before the periodic scan.
        (reconciler as any).nextScanAt = Date.now() + 300_000;
        const change = async (event = 'modify') => {
            observer.notify(event, 'item', [parent.id]);
            await vi.advanceTimersByTimeAsync(501);
        };
        return { parent, second, change };
    }

    it('cleans both children on parent-only trash and rediscovers them on restore without a sweep', async () => {
        const { parent, change } = await parentFixture();
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'CHILD002', itemId: 8, contentKind: 'snapshot' });
        await seed(false);
        parent.deleted = true;
        await change('trash');
        expect(item.deleted).not.toBe(true);
        expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
        expect(await db.getAttachmentProcessingState(1, 'CHILD002')).toBeNull();
        expect((await db.peekBackgroundJobs()).filter(job => job.jobType === 'fulltext_untag')).toHaveLength(2);
        expect(mocks.invalidate).toHaveBeenCalledWith(1, item.key);
        parent.deleted = false;
        await change();
        expect(await db.getAttachmentProcessingState(1, item.key)).not.toBeNull();
        expect(await db.getAttachmentProcessingState(1, 'CHILD002')).not.toBeNull();
        const extracts = (await db.peekBackgroundJobs()).filter(job => job.jobType === 'document_extract');
        expect(extracts).toHaveLength(2);
        expect(extracts.every(job => job.payload?.request_context === 'backfill')).toBe(true);
    });

    it('keeps independently trashed children excluded when their parent is restored', async () => {
        const { second, change } = await parentFixture();
        second.deleted = true;
        await change();
        expect(await db.getAttachmentProcessingState(1, item.key)).not.toBeNull();
        expect(await db.getAttachmentProcessingState(1, second.key)).toBeNull();
    });

    it('deduplicates parent and child notifications and preserves unchanged indexed content', async () => {
        const { change } = await parentFixture();
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'CHILD002', itemId: 8, contentKind: 'snapshot' });
        await seed(false);
        observer.notify('modify', 'item', [7, 8]);
        await change();
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(mocks.invalidate).not.toHaveBeenCalled();
    });

    it('uses current state after parent trash and restore coalesce', async () => {
        const { parent, change } = await parentFixture();
        await seed(false);
        parent.deleted = true;
        observer.notify('trash', 'item', [parent.id]);
        parent.deleted = false;
        await change();
        expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({ upsertStatus: 'done' });
        expect((await db.peekBackgroundJobs()).some(job => job.jobType === 'fulltext_untag')).toBe(false);
    });

    it('counts five unchanged missing files again only when a deep recheck explicitly retries them', async () => {
        mocks.resolve.mockResolvedValue({ kind: 'error', code: 'file_missing' });
        const missing = Array.from({ length: 5 }, (_, index) => ({ ...item, id: 20 + index, key: `MISSING${index}` }));
        for (const attachment of missing) {
            await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: attachment.key,
                itemId: attachment.id, contentKind: 'snapshot' });
            await db.markAttachmentExtractFailure({ libraryId: 1, zoteroKey: attachment.key,
                status: 'skipped', error: 'file_missing', attemptedAt: 100,
                extractionSource: (await observeAttachmentSource(attachment, 'snapshot'))?.identity ?? null });
        }
        await db.configureProcessingProgress({ accountId: 'account', libraryIds: [1], ...entitlements });
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'NEWFILE1', contentKind: 'snapshot' });
        expect(await db.getProcessingProgress(false, 0)).toMatchObject({ total: 1, pending: 1 });
        const check = async (deep: boolean) => {
            for (const attachment of missing) {
                const jobs: any[] = [];
                await (reconciler as any).reconcileAttachment(db, attachment, 'snapshot', deep, jobs,
                    await db.getAttachmentProcessingState(1, attachment.key));
                await db.enqueueBackgroundJobs(jobs);
            }
        };
        await check(false);
        expect(await db.getProcessingProgress(false, 0)).toMatchObject({ total: 1, pending: 1 });
        // A forced check admits each failure even though it immediately finds
        // the source still missing. This is why Start now must not force one.
        await check(true);
        expect(await db.getProcessingProgress(false, 0)).toMatchObject({ total: 6, pending: 1, problems: 5 });
        expect(await db.peekBackgroundJobs()).toHaveLength(0);
    });

    it('preserves a single import through metadata notifications and persists interactive extraction intent', async () => {
        mocks.kind = 'pdf';
        observer.notify('add', 'item', [7]);
        observer.notify('modify', 'item', [7]);
        await (watcher as any).flush();
        await (reconciler as any).run(false);
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({
            jobType: 'document_extract', priority: 90,
            payload: expect.objectContaining({ request_context: 'interactive' }),
        })]);
    });

    it('leaves OCR parked by a closed admission gate to the admission probe, except on user request', async () => {
        mocks.kind = 'pdf';
        item.attachmentContentType = 'application/pdf';
        await db.ensureAttachmentProcessingState({
            libraryId: 1, zoteroKey: item.key, itemId: item.id, contentKind: 'pdf',
        });
        await connection.queryAsync(`UPDATE attachment_processing_state SET
            extract_status = 'done', extract_schema_version = ?, ocr_status = 'needed', file_hash = 'hash',
            last_error = 'ocr_service_unavailable' WHERE zotero_key = ?`,
            [expectedExtractionSchemaVersion('pdf'), item.key]);

        await (reconciler as any).reconcileAttachment(
            db, item, 'pdf', false, [], await db.getAttachmentProcessingState(1, item.key), false, 'backfill',
        );
        expect(maybeEnqueueOcrJob).not.toHaveBeenCalled();

        await (reconciler as any).reconcileAttachment(
            db, item, 'pdf', false, [], await db.getAttachmentProcessingState(1, item.key), false, 'interactive',
        );
        expect(maybeEnqueueOcrJob).toHaveBeenCalledWith(expect.objectContaining({
            zoteroKey: item.key,
            requestContext: 'interactive',
        }));
    });

    it.each([
        [false, false, 'interactive'],
        [true, false, 'backfill'],
        [false, true, 'backfill'],
    ] as const)('merges watcher batches during reconciliation (add sync=%s, modify sync=%s)', async (addSync, modifySync, context) => {
        mocks.kind = 'pdf';
        await seed();
        await connection.queryAsync("INSERT INTO items VALUES (8, 1, 'SECOND00')");
        vi.mocked(Zotero.Items.getAsync).mockImplementation(async (id: any) =>
            ({ ...item, id, key: id === 7 ? 'SNAPSHOT' : 'SECOND00' }));
        let release!: () => void;
        let entered!: () => void;
        const startedStat = new Promise<void>((resolve) => { entered = resolve; });
        const pendingStat = new Promise<void>((resolve) => { release = resolve; });
        mocks.stat.mockImplementationOnce(async () => {
            entered();
            await pendingStat;
            return { lastModified: 10, size: 20 };
        });
        reconciler.notifyAttachments([{ event: 'modify', id: 7 }]);
        const active = (reconciler as any).run(false);
        await startedStat;
        try {
            (Zotero as any).Sync = { Runner: { syncInProgress: addSync } };
            observer.notify('add', 'item', [8]);
            await (watcher as any).flush();
            (Zotero as any).Sync.Runner.syncInProgress = modifySync;
            observer.notify('modify', 'item', [8]);
            await (watcher as any).flush();
            expect(await db.peekBackgroundJobs()).toEqual([]);
        } finally {
            release();
            await active;
        }
        await (reconciler as any).run(false);
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({
            zoteroKey: 'SECOND00', jobType: 'document_extract',
            payload: expect.objectContaining({ request_context: context }),
        })]);
    });

    it('lets deletion supersede an add from an earlier pending batch', async () => {
        await seed(false);
        reconciler.notifyAttachments([{ event: 'add', id: 7 }]);
        reconciler.notifyAttachments([{ event: 'delete', id: 7, extra: { libraryID: 1, key: item.key } }]);
        await (reconciler as any).run(false);
        expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'fulltext_untag' })]);
    });

    it('keeps a sync-origin single attachment in backfill after sync finishes', async () => {
        mocks.kind = 'pdf';
        (Zotero as any).Sync = { Runner: { syncInProgress: true } };
        observer.notify('add', 'item', [7]);
        (Zotero as any).Sync.Runner.syncInProgress = false;
        observer.notify('modify', 'item', [7]);
        await (watcher as any).flush();
        await (reconciler as any).run(false);
        expect((await db.peekBackgroundJobs())[0].payload?.request_context).toBe('backfill');
    });

    it.each([
        [true, 'interactive'],
        [false, 'backfill'],
    ])('treats an attachment added during a sync that waits for Beaver\'s hold (%s) as %s', async (waiting, context) => {
        mocks.kind = 'pdf';
        (Zotero as any).Sync = { Runner: { syncInProgress: true } };
        (Zotero.Beaver as any).syncPause = { isSyncWaitingOnHold: () => waiting };
        observer.notify('add', 'item', [7]);
        await (watcher as any).flush();
        await (reconciler as any).run(false);
        expect((await db.peekBackgroundJobs())[0].payload?.request_context).toBe(context);
    });

    it('groups separately emitted attachment adds as backfill before processing the batch', async () => {
        mocks.kind = 'pdf';
        await connection.queryAsync("INSERT INTO items VALUES (8, 1, 'SECOND00')");
        vi.mocked(Zotero.Items.getAsync).mockImplementation(async (id: any) =>
            ({ ...item, id, key: id === 7 ? 'SNAPSHOT' : 'SECOND00' }));
        observer.notify('add', 'item', [7]);
        observer.notify('add', 'item', [8]);
        await (watcher as any).flush();
        await (reconciler as any).run(false);
        const jobs = await db.peekBackgroundJobs();
        expect(jobs).toHaveLength(2);
        for (const job of jobs) {
            expect(job.priority).toBeGreaterThanOrEqual(100);
            expect(job.payload?.request_context).toBe('backfill');
        }
    });

    it('keeps an empty snapshot listed and does no extraction work on open, page change, or close', async () => {
        await seed();
        const before = await db.getAttachmentProcessingState(1, item.key);
        for (const readTime of [100, 400, 800]) {
            item.attachmentLastRead = readTime;
            await notify();
        }
        expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(before);
        expect(await db.getProcessingIssueCounts(entitlements)).toEqual([{ reason: 'no_text', count: 1 }]);
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(mocks.invalidate).not.toHaveBeenCalled();
    });

    it('keeps an indexed PDF and its cache intact after metadata and reading updates', async () => {
        mocks.kind = 'pdf';
        await seed(false);
        const before = await db.getAttachmentProcessingState(1, item.key);
        item.attachmentLastRead = 200;
        item.title = 'New title';
        await notify();
        expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(before);
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(mocks.invalidate).not.toHaveBeenCalled();
    });

    it.each(['attachment', 'parent'] as const)(
        'preserves an unchanged text reading failure after %s metadata changes',
        async (target) => {
            mocks.kind = 'text';
            const { change } = await parentFixture();
            await db.recordAttachmentReadingOutcome({
                libraryId: 1, zoteroKey: item.key, contentKind: 'text',
                errorCode: 'read_failed', attemptedAt: 100,
            });
            const issues = await db.getProcessingIssueCounts(entitlements);
            expect(issues).not.toEqual([]);

            if (target === 'parent') await change();
            else await notify();

            expect(await db.getAttachmentReadingError(1, item.key)).toBe('read_failed');
            expect(await db.getProcessingIssueCounts(entitlements)).toEqual(issues);
            expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
            expect(await db.peekBackgroundJobs()).toEqual([]);
            expect(mocks.invalidate).not.toHaveBeenCalled();
        },
    );

    it.each(['text', 'image', null] as const)(
        'removes an indexed PDF immediately when a notification changes it to %s',
        async (kind) => {
            mocks.kind = 'pdf';
            await seed(false);
            mocks.kind = kind as any;

            await notify();

            expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
            expect(await db.peekBackgroundJobs()).toEqual([
                expect.objectContaining({ jobType: 'fulltext_untag' }),
            ]);
            expect(mocks.invalidate).toHaveBeenCalledWith(1, item.key);
        },
    );

    it('starts fresh processing when a plain-text replacement changes back to PDF', async () => {
        mocks.kind = 'pdf';
        await seed(false);
        mocks.kind = 'text';
        await notify();
        expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();

        mocks.kind = 'pdf';
        await notify();

        expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({
            contentKind: 'pdf',
            extractStatus: null,
        });
        expect(await db.peekBackgroundJobs()).toEqual(expect.arrayContaining([
            expect.objectContaining({ jobType: 'fulltext_untag' }),
            expect.objectContaining({ jobType: 'document_extract' }),
        ]));
    });

    it('preserves PDF geometry cache through repeated annotation parent modifications', async () => {
        mocks.kind = 'pdf';
        await seed(false);
        const before = await db.getAttachmentProcessingState(1, item.key);
        for (let count = 1; count <= 3; count++) {
            item.numAnnotations = count;
            item.version = count;
            observer.notify('modify', 'item', [7], { 7: { libraryID: 1, key: item.key } });
            await vi.advanceTimersByTimeAsync(500);
            await (reconciler as any).run(false);
        }
        expect(mocks.invalidate).not.toHaveBeenCalled();
        expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(before);
        expect(await db.peekBackgroundJobs()).toEqual([]);
    });

    describe('path- or mtime-only changes', () => {
        const renamedPath = '/renamed.pdf';

        async function seedHashedPdf(ocr = false) {
            mocks.kind = 'pdf';
            item.attachmentHash = 'md5-original';
            await seed(false);
            await connection.queryAsync('UPDATE attachment_processing_state SET file_hash = ?', ['md5-original']);
            if (ocr) {
                await connection.queryAsync(`UPDATE attachment_processing_state
                    SET ocr_status = 'done', ocr_engine_version = ?`, [OCR_ENGINE_VERSION]);
            }
            return (await db.getAttachmentProcessingState(1, item.key))!;
        }

        function move(change: 'path' | 'mtime' | 'both') {
            if (change !== 'mtime') {
                mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: renamedPath, isRemoteOnly: false } });
            }
            if (change !== 'path') mocks.stat.mockResolvedValue({ lastModified: 11, size: 20 });
            return { filePath: change === 'mtime' ? '/a.html' : renamedPath, mtimeMs: change === 'path' ? 10 : 11, sizeBytes: 20 };
        }

        it.each(['path', 'mtime', 'both'] as const)(
            'keeps an indexed PDF and moves its cache when the %s changes and the bytes do not',
            async (change) => {
                const before = await seedHashedPdf();
                const to = move(change);

                await notify();

                const observed = (await observeAttachmentSource(item, 'pdf'))!.identity;
                expect(await db.getAttachmentProcessingState(1, item.key)).toEqual({
                    ...before, extractionSource: observed, fileMtimeMs: to.mtimeMs,
                });
                expect(await db.peekBackgroundJobs()).toEqual([]);
                expect(mocks.invalidate).not.toHaveBeenCalled();
                expect(mocks.relocate).toHaveBeenCalledWith({ libraryId: 1, zoteroKey: item.key },
                    { filePath: '/a.html', mtimeMs: 10, sizeBytes: 20 }, to);

                // The adopted identity is the new baseline, not a pending change.
                await notify();
                expect(await db.peekBackgroundJobs()).toEqual([]);
                expect(mocks.relocate).toHaveBeenCalledTimes(1);
            },
        );

        it('keeps a renamed OCR scan prepared and indexed without untagging it', async () => {
            const before = await seedHashedPdf(true);
            move('path');

            await notify();

            expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({
                ocrStatus: 'done', structuredDocumentHash: before.structuredDocumentHash,
                upsertStatus: 'done', upsertRemoteIdentity: before.upsertRemoteIdentity,
            });
            expect(await db.peekBackgroundJobs()).toEqual([]);
            expect(maybeEnqueueOcrJob).not.toHaveBeenCalled();
        });

        it('is a no-op when a read already moved the cache and the ledger', async () => {
            await seedHashedPdf(true);
            const to = move('both');
            const observed = (await observeAttachmentSource(item, 'pdf'))!.identity;
            await connection.queryAsync('UPDATE attachment_processing_state SET extraction_source = ?, file_mtime_ms = ?',
                [observed, to.mtimeMs]);
            const moved = await db.getAttachmentProcessingState(1, item.key);

            await notify();

            expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(moved);
            expect(await db.peekBackgroundJobs()).toEqual([]);
            expect(mocks.relocate).not.toHaveBeenCalled();
            expect(mocks.invalidate).not.toHaveBeenCalled();
        });

        it('does not queue cache preparation when a read moves the ledger during its own relocation', async () => {
            const before = await seedHashedPdf(true);
            const to = move('both');
            const observed = (await observeAttachmentSource(item, 'pdf'))!.identity;
            // The read relocates both while the reconciler holds the pre-move row.
            mocks.relocate.mockImplementation(async () => {
                await connection.queryAsync('UPDATE attachment_processing_state SET extraction_source = ?, file_mtime_ms = ?',
                    [observed, to.mtimeMs]);
                return 'current';
            });
            const jobs: any[] = [];

            await (reconciler as any).reconcileAttachment(db, item, 'pdf', true, jobs, before);

            expect(jobs).toEqual([]);
            expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({
                extractStatus: 'done', ocrStatus: 'done', extractionSource: observed, fileMtimeMs: to.mtimeMs,
            });
            expect(mocks.invalidate).not.toHaveBeenCalled();
        });

        it('queues cache preparation when a read after the move already discarded the cache', async () => {
            const before = await seedHashedPdf();
            move('path');
            mocks.relocate.mockResolvedValue('missing');

            await notify();

            expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({
                extractStatus: 'done', structuredDocumentHash: before.structuredDocumentHash, upsertStatus: 'done',
            });
            expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({
                jobType: 'document_extract', payload: expect.objectContaining({ prepare_cache: true }),
            })]);
            expect(mocks.invalidate).not.toHaveBeenCalled();
        });

        it('does not queue cache preparation when a read after the move already rebuilt it', async () => {
            await seedHashedPdf();
            move('path');
            mocks.relocate.mockResolvedValue('current');

            await notify();

            expect(await db.peekBackgroundJobs()).toEqual([]);
        });

        it('rebuilds a discarded OCR preparation without untagging the renamed scan', async () => {
            item.attachmentContentType = 'application/pdf';
            mocks.extract.mockResolvedValue({ kind: 'cached_error', code: 'no_text_layer', message: 'No text' });
            const before = await seedHashedPdf(true);
            move('both');
            mocks.relocate.mockResolvedValue('missing');
            await notify();

            const job = await db.claimNextBackgroundJob(Date.now(), 60_000);
            expect(job?.payload).toMatchObject({ prepare_cache: true });
            const outcome = await new DocumentExtractExecutor().execute(job!, {
                db: db as any, runOnMuPDFWorker: async (fn) => fn(), externalAbortSignal: new AbortController().signal,
                shouldSkipDbWrites: () => false, enqueue: async () => {},
            });

            expect(outcome).toMatchObject({ kind: 'complete', reason: 'needs_ocr' });
            expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({
                extractStatus: 'done', ocrStatus: 'done', structuredDocumentHash: before.structuredDocumentHash,
                upsertStatus: 'done', upsertRemoteIdentity: before.upsertRemoteIdentity,
            });
            expect((await db.peekBackgroundJobs()).some(queued => queued.jobType === 'fulltext_untag')).toBe(false);
        });

        it.each([
            ['different bytes of the same size', () => { item.attachmentHash = 'md5-replaced'; }],
            ['an unreadable hash', () => {
                Object.defineProperty(item, 'attachmentHash', { configurable: true,
                    get: () => Promise.reject(new Error('locked')) });
            }],
            ['bytes replaced while hashing', () => {
                Object.defineProperty(item, 'attachmentHash', { configurable: true, get: () => {
                    mocks.stat.mockResolvedValue({ lastModified: 12, size: 20 });
                    return Promise.resolve('md5-original');
                } });
            }],
        ])('re-extracts a renamed file with %s', async (_label, arrange) => {
            await seedHashedPdf();
            move('both');
            arrange();

            await notify();

            expect((await db.getAttachmentProcessingState(1, item.key))?.extractStatus).toBeNull();
            expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'document_extract' })]);
            expect(mocks.invalidate).toHaveBeenCalledWith(1, item.key);
            expect(mocks.relocate).not.toHaveBeenCalled();
        });

        it('does not hash the file when its size changed', async () => {
            await seedHashedPdf();
            const hash = vi.fn(async () => 'md5-original');
            Object.defineProperty(item, 'attachmentHash', { configurable: true, get: hash });
            mocks.stat.mockResolvedValue({ lastModified: 11, size: 21 });

            await notify();

            expect(hash).not.toHaveBeenCalled();
            expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'document_extract' })]);
        });
    });

    it.each(['mtime', 'size', 'path', 'kind'])('rechecks changed %s while preserving the last failure until a new read', async (change) => {
        await seed();
        if (change === 'mtime') mocks.stat.mockResolvedValue({ lastModified: 11, size: 20 });
        if (change === 'size') mocks.stat.mockResolvedValue({ lastModified: 10, size: 21 });
        if (change === 'path') mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: '/replacement.html', isRemoteOnly: false } });
        if (change === 'kind') mocks.kind = 'epub';
        await notify();
        expect((await db.getAttachmentProcessingState(1, item.key))?.extractStatus).toBeNull();
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'document_extract' })]);
        expect(mocks.invalidate).toHaveBeenCalledWith(1, item.key);
        expect(await db.getProcessingIssueCounts(entitlements)).toEqual([{ reason: 'no_text', count: 1 }]);
        await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: item.key, contentKind: mocks.kind, errorCode: null, attemptedAt: 200 });
        expect(await db.getProcessingIssueCounts(entitlements)).toEqual([]);
    });

    it('records the attempted source even when extraction finds no text', async () => {
        await notify('add');
        const job = await db.claimNextBackgroundJob(Date.now(), 60_000);
        const outcome = await new DocumentExtractExecutor().execute(job!, {
            db: db as any, runOnMuPDFWorker: async (fn) => fn(), externalAbortSignal: new AbortController().signal,
            shouldSkipDbWrites: () => false, enqueue: async () => {},
        });
        expect(outcome.kind).toBe('complete');
        expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({ extractStatus: 'failed',
            extractionSource: (await observeAttachmentSource(item, 'snapshot'))!.identity });
        // Retire the job as the dispatcher would, then deliver another read notification.
        await connection.queryAsync('DELETE FROM background_jobs');
        await notify();
        expect(await db.peekBackgroundJobs()).toEqual([]);
    });

    it('preserves a permanent EPUB extraction failure as a distinct terminal reason', async () => {
        mocks.kind = 'epub';
        item.attachmentContentType = 'application/epub+zip';
        mocks.extract.mockResolvedValue({
            kind: 'response_error', code: 'extraction_failed',
            message: 'Missing container', permanent: true,
        });
        await notify('add');
        const job = await db.claimNextBackgroundJob(Date.now(), 60_000);
        const outcome = await new DocumentExtractExecutor().execute(job!, {
            db: db as any, runOnMuPDFWorker: async (fn) => fn(), externalAbortSignal: new AbortController().signal,
            shouldSkipDbWrites: () => false, enqueue: async () => {},
        });
        expect(outcome).toMatchObject({ kind: 'complete', reason: 'terminal:extraction_failed' });
        expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({
            extractStatus: 'failed', lastError: 'permanent_epub:extraction_failed',
        });
    });

    it('revives a dead extraction only when an ordinary notification sees replacement bytes', async () => {
        mocks.extract.mockResolvedValue({
            kind: 'response_error', code: 'extraction_failed', message: 'Unreadable archive',
        });
        await db.enqueueBackgroundJob({
            jobType: 'document_extract', libraryId: 1, zoteroKey: item.key,
            itemId: item.id, contentKind: 'snapshot', payloadKind: 'structured',
            payload: { content_kind: 'snapshot' }, now: 0,
        });
        await connection.queryAsync(`UPDATE background_jobs
            SET attempt_count = 2, available_at = 0`);
        const processor = new BackgroundExtractor();
        expect(await processor.processOnce({ awaitLaunchedJobs: true })).toMatchObject({ processed: true });

        const failed = await db.getAttachmentProcessingState(1, item.key);
        expect(failed).toMatchObject({
            extractStatus: 'failed',
            extractionSource: (await observeAttachmentSource(item, 'snapshot'))!.identity,
        });
        expect(await db.getBackgroundDeadLetters()).toHaveLength(1);

        await notify();
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(await db.getBackgroundDeadLetters()).toHaveLength(1);

        mocks.stat.mockResolvedValue({ lastModified: 11, size: 20 });
        await notify();
        expect(await db.getBackgroundDeadLetters()).toEqual([]);
        expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({
            extractStatus: null, lastError: 'source_recheck',
        });
        expect(await db.peekBackgroundJobs()).toEqual([
            expect.objectContaining({ jobType: 'document_extract' }),
        ]);
    });

    it.each([['cache preparation', 'done'], ['re-extraction', null]] as const)(
        'lists a previously read attachment whose %s is denied until the job dies', async (_, extractStatus) => {
        await seed(false);
        await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: item.key,
            contentKind: 'snapshot', errorCode: null, attemptedAt: 100 });
        if (extractStatus === null) await db.resetAttachmentExtraction(1, item.key, 'source_recheck');
        mocks.resolve.mockResolvedValue({ kind: 'error', code: 'file_permission_denied' });
        await db.enqueueBackgroundJob({ jobType: 'document_extract', libraryId: 1, zoteroKey: item.key,
            itemId: item.id, contentKind: 'snapshot', payloadKind: 'structured', priority: 110,
            payload: { content_kind: 'snapshot', prepare_cache: extractStatus === 'done' }, now: 0 });
        await connection.queryAsync('UPDATE background_jobs SET attempt_count = 1, available_at = 0');
        const processor = new BackgroundExtractor();

        expect(await processor.processOnce({ awaitLaunchedJobs: true })).toMatchObject({ processed: true });
        // A queued retry is pending work, not an issue.
        expect(await db.getProcessingIssueCounts(entitlements)).toEqual([]);

        await connection.queryAsync('UPDATE background_jobs SET available_at = 0');
        expect(await processor.processOnce({ awaitLaunchedJobs: true })).toMatchObject({ processed: true });
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(await db.getAttachmentProcessingState(1, item.key))
            .toMatchObject({ extractStatus: extractStatus ?? 'failed' });
        expect(await db.getProcessingIssueCounts(entitlements)).toEqual([{ reason: 'permission_denied', count: 1 }]);
        expect((await db.getProcessingIssuePage(entitlements, 'permission_denied')).map((issue) => issue.zoteroKey))
            .toEqual([item.key]);
    });

    it.each([
        ['missing', 'notification'], ['invalid', 'notification'],
        ['missing', 'deep'], ['invalid', 'deep'],
        ['retry', 'notification'], ['abort', 'notification'], ['cached_pdf', 'notification'],
    ])('keeps a %s replacement discoverable after cache preparation (%s reconciliation)', async (failure, check) => {
        if (failure === 'cached_pdf') {
            mocks.kind = 'pdf';
            item.attachmentContentType = 'application/pdf';
        }
        await seed(false);
        const before = await db.getAttachmentProcessingState(1, item.key);
        if (failure === 'missing') {
            mocks.resolve.mockResolvedValue({ kind: 'error', code: 'file_missing' });
        } else {
            mocks.stat.mockResolvedValue({ lastModified: 11, size: 20 });
            mocks.extract.mockResolvedValue({ kind: failure === 'cached_pdf' ? 'cached_error' : 'response_error',
                code: failure === 'retry' ? 'extraction_failed' : failure === 'abort' ? 'timeout' : 'invalid_pdf',
                message: 'Replacement could not be read' });
        }
        await db.enqueueBackgroundJob({ jobType: 'document_extract', libraryId: 1, zoteroKey: item.key,
            itemId: item.id, contentKind: mocks.kind as 'snapshot' | 'pdf', payloadKind: 'structured', priority: 110,
            payload: { content_kind: mocks.kind as 'snapshot' | 'pdf', prepare_cache: true }, now: Date.now() });
        const job = await db.claimNextBackgroundJob(Date.now(), 60_000);
        const outcome = await new DocumentExtractExecutor().execute(job!, {
            db: db as any, runOnMuPDFWorker: async (fn) => fn(), externalAbortSignal: new AbortController().signal,
            shouldSkipDbWrites: () => false, enqueue: async () => {},
        });
        expect(outcome.kind).toBe(failure === 'retry' ? 'retry' : failure === 'abort' ? 'release' : 'complete');
        // A rejected verdict or unfinished attempt cannot relabel the existing successful result.
        expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(before);
        await connection.queryAsync('DELETE FROM background_jobs');
        if (check === 'deep') await deepCheck();
        else await notify();
        const row = await db.getAttachmentProcessingState(1, item.key);
        expect(mocks.invalidate).toHaveBeenCalledWith(1, item.key);
        if (failure === 'missing') {
            expect(row).toMatchObject({ extractStatus: 'skipped', lastError: 'file_missing',
                extractionSource: (await observeAttachmentSource(item, 'snapshot'))!.identity });
        } else {
            expect(row?.extractStatus).toBeNull();
            expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'document_extract' })]);
        }
    });

    it('leaves legacy failures alone on reading activity, then performs a bounded deep recheck', async () => {
        await seed(true, false);
        await notify();
        expect(await db.peekBackgroundJobs()).toEqual([]);
        await deepCheck();
        expect(await db.peekBackgroundJobs()).toHaveLength(1);
        expect(await db.getProcessingIssueCounts(entitlements)).toEqual([{ reason: 'no_text', count: 1 }]);
    });

    it('adopts a matching legacy successful signature without extracting again', async () => {
        await seed(false, false);
        await deepCheck();
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect((await db.getAttachmentProcessingState(1, item.key))?.extractionSource).not.toBeNull();
        expect(mocks.invalidate).not.toHaveBeenCalled();
    });

    describe('files skipped as too large', () => {
        const MB = 1024 * 1024;

        async function seedTooLarge(kind: 'pdf' | 'snapshot', sizeBytes: number) {
            mocks.kind = kind;
            mocks.stat.mockResolvedValue({ lastModified: 10, size: sizeBytes });
            await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: item.key, itemId: 7, contentKind: kind });
            await db.markAttachmentExtractFailure({ libraryId: 1, zoteroKey: item.key, status: 'skipped',
                error: 'file_too_large', attemptedAt: 100,
                extractionSource: (await observeAttachmentSource(item, kind))!.identity });
        }

        it('queues a file skipped under a lower ceiling once a deep check finds it fits, but not on item activity', async () => {
            await seedTooLarge('pdf', 150 * MB);
            await notify();
            expect(await db.peekBackgroundJobs()).toEqual([]);
            expect(await db.getAttachmentProcessingState(1, item.key))
                .toMatchObject({ extractStatus: 'skipped', lastError: 'file_too_large' });

            await deepCheck();
            expect(await db.peekBackgroundJobs()).toHaveLength(1);
            expect(await db.getAttachmentProcessingState(1, item.key))
                .toMatchObject({ extractStatus: null, lastError: 'source_recheck' });
            expect(mocks.invalidate).toHaveBeenCalledWith(1, item.key);
        });

        it('leaves a file that still exceeds the ceiling skipped without resetting it', async () => {
            await seedTooLarge('pdf', 250 * MB);
            mocks.resolve.mockResolvedValue({ kind: 'error', code: 'file_too_large', sizeMB: 250, maxMB: 200 });
            const before = await db.getAttachmentProcessingState(1, item.key);
            await deepCheck();
            expect(await db.peekBackgroundJobs()).toEqual([]);
            expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(before);
            expect(mocks.invalidate).not.toHaveBeenCalled();
        });

        it('keeps a snapshot over the snapshot ceiling skipped although it fits the file ceiling', async () => {
            await seedTooLarge('snapshot', 60 * MB);
            const before = await db.getAttachmentProcessingState(1, item.key);
            await deepCheck();
            expect(await db.peekBackgroundJobs()).toEqual([]);
            expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(before);
        });
    });

    it('retries a missing file when it becomes available, but not on repeated reads while missing', async () => {
        mocks.resolve.mockResolvedValue({ kind: 'error', code: 'file_missing' });
        await notify('add');
        const before = await db.getAttachmentProcessingState(1, item.key);
        await notify();
        expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(before);
        expect(await db.peekBackgroundJobs()).toEqual([]);
        mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: '/a.html', isRemoteOnly: false } });
        await notify();
        expect(await db.peekBackgroundJobs()).toHaveLength(1);
        expect(await db.getProcessingIssueCounts(entitlements)).toEqual([{ reason: 'file_unavailable', count: 1 }]);
    });

    it('records a stat-time permission denial as a recoverable permission issue', async () => {
        mocks.resolve.mockResolvedValue({ kind: 'error', code: 'file_permission_denied' });
        await notify('add');

        expect(await db.getAttachmentProcessingState(1, item.key))
            .toMatchObject({ extractStatus: 'skipped', lastError: 'file_permission_denied' });
        expect(await db.getProcessingIssueCounts(entitlements)).toEqual([{ reason: 'permission_denied', count: 1 }]);
    });

    it('retries a document job whose file the OS refuses to stat, without recording a failure', async () => {
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: item.key, itemId: 7, contentKind: 'snapshot' });
        await db.enqueueBackgroundJobs([{ jobType: 'document_extract', libraryId: 1, itemId: 7, zoteroKey: item.key,
            contentKind: 'snapshot', payloadKind: 'structured', payload: { content_kind: 'snapshot' }, now: Date.now() }]);
        mocks.resolve.mockResolvedValue({ kind: 'error', code: 'file_permission_denied' });
        const job = await db.claimNextBackgroundJob(Date.now(), 60_000);

        const outcome = await new DocumentExtractExecutor().execute(job!, {
            db: db as any, runOnMuPDFWorker: async (fn) => fn(), externalAbortSignal: new AbortController().signal,
            shouldSkipDbWrites: () => false, enqueue: async () => {},
        });

        expect(outcome).toMatchObject({ kind: 'retry', error: 'file_permission_denied' });
        expect(await db.getAttachmentProcessingState(1, item.key)).toMatchObject({ extractStatus: null });
        expect(mocks.extract).not.toHaveBeenCalled();
    });

    async function download() {
        // Zotero emits file/download with item IDs and no item extraData.
        observer.notify('download', 'file', [7]);
        await (watcher as any).flush();
        await (reconciler as any).run(false);
    }

    it('subscribes to item and file notifications', () => {
        expect(Zotero.Notifier.registerObserver).toHaveBeenCalledWith(observer, ['item', 'file'], 'beaver-background-processing');
    });

    it('processes a downloaded attachment without requiring an item modification', async () => {
        mocks.resolve.mockResolvedValue({ kind: 'error', code: 'file_missing' });
        await notify('add');
        mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: '/a.html', isRemoteOnly: false } });
        await download();
        expect((await db.getAttachmentProcessingState(1, item.key))?.extractStatus).toBeNull();
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'document_extract' })]);
    });

    it('processes new attachments discovered through a download notification', async () => {
        await download();
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'document_extract' })]);
    });

    it.each([true, false])('does no extraction work for an unchanged download (failed=%s)', async (failed) => {
        await seed(failed);
        const before = await db.getAttachmentProcessingState(1, item.key);
        await download();
        expect(await db.getAttachmentProcessingState(1, item.key)).toEqual(before);
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(mocks.invalidate).not.toHaveBeenCalled();
    });

    it('reprocesses changed bytes on download and coalesces the accompanying item event', async () => {
        await seed(false);
        mocks.stat.mockResolvedValue({ lastModified: 11, size: 20 });
        const checks = vi.spyOn(reconciler as any, 'reconcileAttachment');
        observer.notify('modify', 'item', [7]);
        await download();
        expect(checks).toHaveBeenCalledTimes(1);
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'document_extract' })]);
    });

    it('ignores file open, close, and page-change notifications', async () => {
        const handoff = vi.spyOn(reconciler, 'notifyAttachments');
        for (const event of ['open', 'close', 'pageChange']) observer.notify(event, 'file', [7]);
        await vi.advanceTimersByTimeAsync(500);
        expect(handoff).not.toHaveBeenCalled();
        expect(mocks.resolve).not.toHaveBeenCalled();
    });

    it('preserves pending deletion cleanup when a late download notification arrives', async () => {
        await seed(false);
        observer.notify('delete', 'item', [7], { 7: { libraryID: 1, key: item.key } });
        await download();
        expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'fulltext_untag' })]);
    });

    it('does not inspect a downloaded file from an excluded library', async () => {
        (Zotero.Beaver as any).searchableLibraryIds = [];
        await download();
        expect(mocks.resolve).not.toHaveBeenCalled();
        expect(await db.peekBackgroundJobs()).toEqual([]);
    });

    it('uses remote file identity instead of metadata sync versions', async () => {
        mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: 'remote:k:1-SNAPSHOT-v1', isRemoteOnly: true } });
        item.attachmentSyncedHash = 'hash1';
        await seed(false);
        mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: 'remote:k:1-SNAPSHOT-v2', isRemoteOnly: true } });
        await notify();
        expect(await db.peekBackgroundJobs()).toEqual([]);
        item.attachmentSyncedHash = 'hash2';
        await notify();
        expect(await db.peekBackgroundJobs()).toHaveLength(1);
    });

    it('detects a server content replacement for a file this device never downloaded', async () => {
        const cache = { version: 3, md5: 'b3cac481', mtime: 100 };
        (Zotero as any).Sync = { Data: { Local: {
            getLatestCacheObjectVersion: async () => cache.version,
            getCacheObject: async () => ({ data: { md5: cache.md5, mtime: cache.mtime } }),
        } } };
        mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: 'remote:k:1-SNAPSHOT-v3', isRemoteOnly: true } });
        item.attachmentSyncedHash = null;
        await seed(false);
        await notify();
        expect(await db.peekBackgroundJobs()).toEqual([]);

        Object.assign(cache, { version: 4, md5: 'b4119f76', mtime: 200 });
        mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: 'remote:k:1-SNAPSHOT-v4', isRemoteOnly: true } });
        await notify();
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'document_extract' })]);
    });

    it('adopts a remote identity recorded without the server md5 instead of re-extracting', async () => {
        (Zotero as any).Sync = { Data: { Local: {
            getLatestCacheObjectVersion: async () => 3,
            getCacheObject: async () => ({ data: { md5: 'b3cac481', mtime: 100 } }),
        } } };
        mocks.resolve.mockResolvedValue({ kind: 'ok', source: { filePath: 'remote:k:1-SNAPSHOT-v3', isRemoteOnly: true } });
        item.attachmentSyncedHash = null;
        await seed(false);
        const schema = expectedExtractionSchemaVersion(mocks.kind as any);
        await connection.queryAsync('UPDATE attachment_processing_state SET extraction_source = ?',
            [JSON.stringify([mocks.kind, schema, 'remote', null, null])]);

        await notify();

        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect((await db.getAttachmentProcessingState(1, item.key))?.extractionSource)
            .toBe(JSON.stringify([mocks.kind, schema, 'remote', 'b3cac481', 100]));
    });

    it('does not interpret a failed stat as changed content', async () => {
        await seed();
        mocks.stat.mockRejectedValue(new Error('temporarily inaccessible'));
        await notify();
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(mocks.invalidate).not.toHaveBeenCalled();
    });

    it('does not invent remote ownership for content that was never uploaded', async () => {
        await seed(false);
        await connection.queryAsync("UPDATE attachment_processing_state SET upsert_status = NULL, upsert_remote_identity = NULL");
        await notify('delete');
        expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
        expect(await db.peekBackgroundJobs()).toEqual([]);
    });

    it('durably schedules index cleanup before removing deleted attachments', async () => {
        await seed(false);
        await notify('delete');
        expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'fulltext_untag' })]);
    });

    it('retires the state of a changed attachment that Zotero no longer returns', async () => {
        await seed(false);
        // Zotero answers `false`, not null, for an item id it does not know.
        vi.mocked(Zotero.Items.getAsync).mockResolvedValue(false as any);
        await notify('modify');
        expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
        expect(mocks.invalidate).toHaveBeenCalledWith(1, item.key);
        expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'fulltext_untag' })]);
    });

    describe('Beaver tables', () => {
        function makeTable() {
            Object.assign(item, {
                isAttachment: () => true,
                isTopLevelItem: () => true,
                attachmentLinkMode: Zotero.Attachments.LINK_MODE_IMPORTED_URL,
                getField: (field: string) => (field === 'url' ? 'beaver://table/my-table' : ''),
            });
        }

        it('never queues processing for a table write and retires state recorded before', async () => {
            await seed(false);
            makeTable();
            await notify('modify');
            expect(Zotero.Items.loadDataTypes).toHaveBeenCalledWith([item], ['itemData']);
            expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
            expect(mocks.invalidate).toHaveBeenCalledWith(1, item.key);
            // The only job is the cleanup of the table's earlier index membership.
            expect(await db.peekBackgroundJobs()).toEqual([expect.objectContaining({ jobType: 'fulltext_untag' })]);

            await connection.queryAsync('DELETE FROM background_jobs');
            await notify('add');
            await notify('modify');
            expect(await db.peekBackgroundJobs()).toEqual([]);
            expect(await db.getAttachmentProcessingState(1, item.key)).toBeNull();
        });

        it('completes a job queued for a table before the exclusion without extracting it', async () => {
            await notify('add');
            makeTable();
            const job = await db.claimNextBackgroundJob(Date.now(), 60_000);
            const outcome = await new DocumentExtractExecutor().execute(job!, {
                db: db as any, runOnMuPDFWorker: async (fn) => fn(), externalAbortSignal: new AbortController().signal,
                shouldSkipDbWrites: () => false, enqueue: async () => {},
            });
            expect(outcome).toEqual({ kind: 'complete', reason: 'beaver_table' });
            expect(mocks.extract).not.toHaveBeenCalled();
        });
    });

    it('coalesces notifications arriving during an attachment check without overlapping producers', async () => {
        await seed();
        let release!: () => void;
        let entered!: () => void;
        const startedStat = new Promise<void>((resolve) => { entered = resolve; });
        const pendingStat = new Promise<void>((resolve) => { release = resolve; });
        mocks.stat.mockImplementationOnce(async () => { entered(); await pendingStat; return { lastModified: 10, size: 20 }; });
        reconciler.notifyAttachments([{ event: 'modify', id: 7 }]);
        const active = (reconciler as any).run(false);
        await startedStat;
        const statCalls = mocks.stat.mock.calls.length;
        reconciler.notifyAttachments([{ event: 'modify', id: 7 }, { event: 'modify', id: 7 }]);
        await (reconciler as any).run(false);
        expect(mocks.stat).toHaveBeenCalledTimes(statCalls);
        release();
        await active;
        await (reconciler as any).run(false);
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(mocks.invalidate).not.toHaveBeenCalled();
        expect((reconciler as any).pendingAttachments.size).toBe(0);
    });

    it('does not rescan the library or postpone the periodic deadline on repeated reads', async () => {
        await seed();
        const enumerate = vi.spyOn(Zotero.Libraries, 'getAll');
        await notify();
        const deadline = (reconciler as any).nextScanAt;
        expect(enumerate).toHaveBeenCalledTimes(1);
        await notify();
        await notify();
        expect(enumerate).toHaveBeenCalledTimes(1);
        expect((reconciler as any).nextScanAt).toBe(deadline);
        vi.setSystemTime(deadline);
        await notify();
        expect(enumerate).toHaveBeenCalledTimes(2);
    });

    it.each([true, false])('upgrades the source identity column without losing processing history (failed=%s)', async (failed) => {
        await seed(failed);
        const before = await db.getAttachmentProcessingState(1, item.key);
        await connection.queryAsync('ALTER TABLE attachment_processing_state DROP COLUMN extraction_source');
        await db.initDatabase('0.99.0');
        expect(await db.getAttachmentProcessingState(1, item.key)).toEqual({ ...before, extractionSource: null });
        await db.initDatabase('0.99.0');
        expect(await db.getAttachmentProcessingState(1, item.key)).toEqual({ ...before, extractionSource: null });
    });

    it('does not inspect files from excluded libraries', async () => {
        await seed();
        (Zotero.Beaver as any).searchableLibraryIds = [];
        mocks.resolve.mockClear();
        await notify();
        expect(mocks.resolve).not.toHaveBeenCalled();
        expect(await db.peekBackgroundJobs()).toEqual([]);
    });
});
