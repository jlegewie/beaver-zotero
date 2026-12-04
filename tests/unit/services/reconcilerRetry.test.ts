import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BeaverDB } from '../../../src/services/database';
import { MockDBConnection } from '../../mocks/mockDBConnection';
import { expectedExtractionSchemaVersion } from '../../../src/services/documentExtraction/shared/extractionSchemaVersions';

const mocks = vi.hoisted(() => ({
    backgroundEnabled: true,
    resolveAttachmentFileSource: vi.fn(),
    maybeEnqueueOcrJob: vi.fn(),
    enqueueOcrJob: vi.fn(async () => undefined),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => key === 'backgroundProcessingEnabled' && mocks.backgroundEnabled,
}));
vi.mock('../../../src/utils/idleService', () => ({ getSystemIdleTimeMs: () => 0 }));
vi.mock('../../../src/utils/zoteroItemUtils', () => ({ safeIsInTrash: () => false }));
vi.mock('../../../src/services/documentExtraction/attachmentResolution', () => ({
    getReadableContentKind: () => 'pdf',
}));
vi.mock('../../../src/services/documentExtraction/attachmentSource', () => ({
    resolveAttachmentFileSource: mocks.resolveAttachmentFileSource,
    forgetRemoteFileMissing: vi.fn(),
}));
vi.mock('../../../src/services/documentFileIdentity', () => ({
    getFileSignature: vi.fn(),
    isRemoteFilePath: () => false,
}));
vi.mock('../../../src/services/ocr/enqueueOcr', () => ({
    maybeEnqueueOcrJob: mocks.maybeEnqueueOcrJob,
    enqueueOcrJob: mocks.enqueueOcrJob,
}));

import { ReconcilerService } from '../../../src/services/backgroundProcessing/reconciler';
import { forgetRemoteFileMissing } from '../../../src/services/documentExtraction/attachmentSource';
import { OCR_ENGINE_VERSION, OCR_PRIORITY_ON_DEMAND } from '../../../src/services/ocr/constants';

const ENTITLED = { hasOcrAccess: true, hasSearchIndexAccess: true };


/** Zotero's field tables, which the processable-attachment SQL reads to leave Beaver tables out. */
async function createItemDataTables(db: MockDBConnection): Promise<void> {
    await db.queryAsync('CREATE TABLE itemData (itemID INT, fieldID INT, valueID)');
    await db.queryAsync('CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT)');
    await db.queryAsync('CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value)');
}

describe('ReconcilerService.retryAttachments', () => {
    let connection: MockDBConnection;
    let db: BeaverDB;
    let reconciler: ReconcilerService;
    const items = new Map<string, { id: number; libraryID: number; key: string }>();
    const requestImmediateDrain = vi.fn();
    const notify = vi.fn();
    const invalidate = vi.fn(async () => undefined);
    const getMetadata = vi.fn(async () => ({ pageCount: 5 }));
    const getProtectedRepreparationKeys = vi.fn(async (): Promise<string[]> => []);

    beforeEach(async () => {
        vi.clearAllMocks();
        mocks.backgroundEnabled = true;
        connection = new MockDBConnection();
        db = new BeaverDB(connection);
        await db.initDatabase('0.99.0');
        reconciler = new ReconcilerService();
        items.clear();
        items.set('1-MISSING1', { id: 11, libraryID: 1, key: 'MISSING1' });
        items.set('1-CRASHED1', { id: 12, libraryID: 1, key: 'CRASHED1' });
        items.set('1-INDEXED1', { id: 13, libraryID: 1, key: 'INDEXED1' });
        items.set('9-EXCLUDED', { id: 14, libraryID: 9, key: 'EXCLUDED' });
        (globalThis as any).Zotero.Items = {
            getByLibraryAndKeyAsync: vi.fn(async (libraryID: number, key: string) =>
                items.get(`${libraryID}-${key}`) ?? false),
        };
        (globalThis as any).Zotero.Beaver = {
            db,
            libraryScopeInitialized: true,
            searchableLibraryIds: [1],
            hasOcrAccess: true,
            hasSearchIndexAccess: true,
            backgroundExtractor: { requestImmediateDrain, notify },
            documentCache: { invalidate, getMetadata, getProtectedRepreparationKeys },
        };
        mocks.resolveAttachmentFileSource.mockResolvedValue({
            kind: 'ok', source: { kind: 'local', filePath: '/tmp/a.pdf', isRemoteOnly: false },
        });
    });

    afterEach(async () => {
        reconciler.stop();
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
        await connection.closeDatabase();
        delete (globalThis as any).Zotero.Beaver;
    });

    async function failedExtraction(key: string, error: string, status: 'failed' | 'skipped' = 'failed') {
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: key, itemId: items.get(`1-${key}`)?.id, contentKind: 'pdf' });
        await db.markAttachmentExtractFailure({ attemptedAt: Date.now(), libraryId: 1, zoteroKey: key, status, error });
    }

    it.each([true, false])('heals missed deletions and trashed parents with background processing enabled=%s', async (enabled) => {
        mocks.backgroundEnabled = enabled;
        await connection.queryAsync('CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INTEGER, key TEXT)');
        await connection.queryAsync('CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, contentType TEXT, parentItemID INTEGER, linkMode INTEGER DEFAULT 0)');
        await createItemDataTables(connection);
        await connection.queryAsync('CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)');
        await connection.queryAsync("INSERT INTO items VALUES (10, 1, 'LIVEPARN'), (11, 1, 'TRASHPAR')");
        await connection.queryAsync('INSERT INTO deletedItems VALUES (11)');
        for (const [id, key, contentKind, deleted, parentItemID] of [
            [1, 'LIVEPDF1', 'pdf', false, 10],
            [2, 'LIVETEXT', 'text', false, null],
            [3, 'TRASHED1', 'text', true, null],
            [4, 'DELETED1', 'pdf', false, null],
            [5, 'CHILDPDF', 'pdf', false, 11],
            [6, 'CHILDTXT', 'text', false, 11],
        ] as const) {
            await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: key,
                contentKind, errorCode: 'file_missing', attemptedAt: 100 });
            if (key === 'DELETED1') continue;
            await connection.queryAsync('INSERT INTO items VALUES (?, 1, ?)', [id, key]);
            await connection.queryAsync('INSERT INTO itemAttachments (itemID, contentType, parentItemID) VALUES (?, ?, ?)', [id, contentKind === 'text' ? 'text/plain' : 'application/pdf', parentItemID]);
            if (deleted) await connection.queryAsync('INSERT INTO deletedItems VALUES (?)', [id]);
        }
        await db.recordAttachmentReadingOutcome({ libraryId: 9, zoteroKey: 'EXCLUDED',
            contentKind: 'pdf', errorCode: 'file_missing', attemptedAt: 100 });
        for (const key of ['DELETED1', 'CHILDPDF']) {
            await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: key, contentKind: 'pdf' });
            await connection.queryAsync(`UPDATE attachment_processing_state
                SET extract_status = 'failed', last_error = 'file_missing'
                WHERE zotero_key = ?`, [key]);
        }
        await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: 'DELETED1',
            contentKind: 'pdf', errorCode: null, attemptedAt: 200 });
        await connection.queryAsync(`UPDATE attachment_processing_state
            SET upsert_status = 'done', upsert_remote_identity='{"index_account_id":"account-a","index_scope_ref":"lLOCAL123","index_local_id":"LOCAL123"}', structured_document_hash = ? WHERE zotero_key = 'CHILDPDF'`, ['a'.repeat(64)]);
        vi.stubGlobal('Zotero', { ...Zotero,
            DB: { queryAsync: connection.queryAsync.bind(connection) },
            Libraries: { getAll: () => [{ libraryID: 1, libraryType: 'user' }, { libraryID: 9, libraryType: 'group' }] },
        });
        // An unchanged index cursor must not hide deletions outside the index inventory.
        vi.spyOn(reconciler as any, 'readLibraryCursor').mockResolvedValue({ maxClientDateModified: null, attachmentCount: 0 });
        await db.upsertProcessingIndexState({ libraryId: 1, maxClientDateModified: null,
            attachmentCount: 0, ledgerRowCount: 0, lastScanTimestamp: Date.now() });
        reconciler.start();
        await (reconciler as any).run(false);

        expect((await db.getAttachmentReadingKeysByLibrary(1)).sort()).toEqual(['LIVEPDF1', 'LIVETEXT']);
        expect(await db.getAttachmentReadingKeysByLibrary(9)).toEqual(['EXCLUDED']);
        expect(await db.getProcessingIssueRefs(ENTITLED, 'file_unavailable')).toEqual([
            { libraryId: 1, zoteroKey: 'LIVEPDF1' }, { libraryId: 1, zoteroKey: 'LIVETEXT' },
            { libraryId: 9, zoteroKey: 'EXCLUDED' },
        ]);
        expect(await db.getAttachmentProcessingStatesByLibrary(1)).toEqual([]);
        expect(await db.peekBackgroundJobs()).toEqual([
            expect.objectContaining({ jobType: 'fulltext_untag', zoteroKey: 'CHILDPDF',
                payload: expect.objectContaining({ doc_hash: 'a'.repeat(64) }) }),
        ]);
        expect(invalidate).toHaveBeenCalledWith(1, 'DELETED1');
        expect(invalidate).toHaveBeenCalledWith(1, 'CHILDPDF');
    });

    it('excludes trashed parents from enumeration and cursor counts even when item trash checks cannot load parents', async () => {
        await connection.queryAsync('CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INTEGER, key TEXT, clientDateModified TEXT)');
        await connection.queryAsync('CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT)');
        await createItemDataTables(connection);
        await connection.queryAsync('CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)');
        await connection.queryAsync("INSERT INTO items VALUES (10,1,'PARENT01','2026'), (11,1,'CHILD001','2026'), (12,1,'LIVE0001','2026')");
        await connection.queryAsync("INSERT INTO itemAttachments VALUES (11,10,0,'application/pdf','storage:a.pdf'), (12,NULL,0,'application/pdf','storage:b.pdf')");
        await connection.queryAsync('INSERT INTO deletedItems VALUES (10)');
        const getAsync = vi.fn(async (ids: number[]) => ids.map(id => ({ id, isInTrash() { throw new Error('parent unloaded'); } })));
        vi.stubGlobal('Zotero', { ...Zotero, DB: { queryAsync: connection.queryAsync.bind(connection) },
            Attachments: { LINK_MODE_LINKED_URL: 3 }, Items: { getAsync } });
        expect(await (reconciler as any).readLibraryCursor(1)).toMatchObject({ attachmentCount: 1 });
        expect(await (reconciler as any).listProcessableAttachments(1)).toHaveLength(1);
        expect(getAsync).toHaveBeenCalledWith([12]);
    });

    it('enumerates and counts mislabelled PDFs and EPUBs that item classification admits', async () => {
        await connection.queryAsync('CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INTEGER, key TEXT, clientDateModified TEXT)');
        await connection.queryAsync('CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT)');
        await createItemDataTables(connection);
        await connection.queryAsync('CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)');
        for (const [id, contentType, path] of [
            [1, 'application/octet-stream', 'storage:paper.pdf'],
            [2, '', 'storage:Book.EPUB'],
            [3, 'application/x-pdf', 'storage:download'],
            [4, 'application/octet-stream', 'storage:data.bin'],
            [5, 'application/msword', 'storage:report.pdf'],
        ] as const) {
            await connection.queryAsync('INSERT INTO items VALUES (?, 1, ?, ?)', [id, `ITEM000${id}`, '2026']);
            await connection.queryAsync('INSERT INTO itemAttachments VALUES (?, NULL, 0, ?, ?)', [id, contentType, path]);
        }
        const getAsync = vi.fn(async (ids: number[]) => ids.map(id => ({ id, isInTrash: () => false })));
        vi.stubGlobal('Zotero', { ...Zotero, DB: { queryAsync: connection.queryAsync.bind(connection) },
            Attachments: { LINK_MODE_LINKED_URL: 3 }, Items: { getAsync } });
        expect(await (reconciler as any).readLibraryCursor(1)).toMatchObject({ attachmentCount: 3 });
        expect(await (reconciler as any).listProcessableAttachments(1)).toHaveLength(3);
        expect(getAsync).toHaveBeenCalledWith([1, 2, 3]);
    });

    it('retires a Beaver table processed before tables were excluded, with its index membership and cache', async () => {
        await connection.queryAsync('CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INTEGER, key TEXT, clientDateModified TEXT)');
        await connection.queryAsync('CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT)');
        await createItemDataTables(connection);
        await connection.queryAsync('CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)');
        await connection.queryAsync("INSERT INTO items VALUES (1, 1, 'TABLE001', '2026'), (2, 1, 'PAPER001', '2026')");
        await connection.queryAsync(`INSERT INTO itemAttachments VALUES (1, NULL, 1, 'text/html', 'storage:my-table.html'),
            (2, NULL, 0, 'application/pdf', 'storage:a.pdf')`);
        await connection.queryAsync("INSERT INTO fields VALUES (1, 'url')");
        await connection.queryAsync("INSERT INTO itemDataValues VALUES (1, 'beaver://table/my-table')");
        await connection.queryAsync('INSERT INTO itemData VALUES (1, 1, 1)');
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'TABLE001', itemId: 1, contentKind: 'snapshot' });
        await connection.queryAsync(`UPDATE attachment_processing_state SET extract_status = 'done', upsert_status = 'done',
            upsert_remote_identity = '{"index_account_id":"account-a","index_scope_ref":"lLOCAL123","index_local_id":"LOCAL123"}',
            structured_document_hash = ?`, ['b'.repeat(64)]);
        const getAsync = vi.fn(async (ids: number[]) => ids.map(id => ({ id, key: 'PAPER001', isInTrash: () => false })));
        vi.stubGlobal('Zotero', { ...Zotero, DB: { queryAsync: connection.queryAsync.bind(connection) },
            Attachments: { LINK_MODE_LINKED_URL: 3 }, Items: { getAsync } });
        vi.spyOn(reconciler as any, 'reconcileReadingState').mockResolvedValue(undefined);
        const reconcileAttachment = vi.spyOn(reconciler as any, 'reconcileAttachment').mockResolvedValue(undefined);
        reconciler.start();

        expect(await (reconciler as any).readLibraryCursor(1)).toMatchObject({ attachmentCount: 1 });
        await (reconciler as any).reconcileLibrary(db, 1, false, (reconciler as any).generation);

        expect(getAsync).toHaveBeenCalledWith([2]);
        expect(reconcileAttachment).toHaveBeenCalledTimes(1);
        expect(await db.getAttachmentProcessingState(1, 'TABLE001')).toBeNull();
        expect(await db.peekBackgroundJobs()).toEqual([
            expect.objectContaining({ jobType: 'fulltext_untag', zoteroKey: 'TABLE001' }),
        ]);
        expect(invalidate).toHaveBeenCalledWith(1, 'TABLE001');
    });

    it('drops a Beaver table recorded before tables were excluded even while processing is paused', async () => {
        mocks.backgroundEnabled = false;
        await connection.queryAsync('CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INTEGER, key TEXT)');
        await connection.queryAsync('CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT)');
        await createItemDataTables(connection);
        await connection.queryAsync('CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)');
        await connection.queryAsync("INSERT INTO items VALUES (1, 1, 'TABLE001'), (2, 1, 'PAGE0001')");
        await connection.queryAsync(`INSERT INTO itemAttachments VALUES (1, NULL, 1, 'text/html', 'storage:my-table.html'),
            (2, NULL, 1, 'text/html', 'storage:page.html')`);
        await connection.queryAsync("INSERT INTO fields VALUES (1, 'url')");
        await connection.queryAsync("INSERT INTO itemDataValues VALUES (1, 'beaver://table/my-table'), (2, 'https://example.org/')");
        await connection.queryAsync('INSERT INTO itemData VALUES (1, 1, 1), (2, 1, 2)');
        for (const key of ['TABLE001', 'PAGE0001']) {
            await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: key, contentKind: 'snapshot', errorCode: null, attemptedAt: 100 });
        }
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'TABLE001', itemId: 1, contentKind: 'snapshot' });
        await connection.queryAsync(`UPDATE attachment_processing_state SET extract_status = 'done', upsert_status = 'done',
            upsert_remote_identity = '{"index_account_id":"account-a","index_scope_ref":"lLOCAL123","index_local_id":"LOCAL123"}',
            structured_document_hash = ?`, ['b'.repeat(64)]);
        vi.stubGlobal('Zotero', { ...Zotero, DB: { queryAsync: connection.queryAsync.bind(connection) } });
        reconciler.start();

        await (reconciler as any).reconcileLibrary(db, 1, false, (reconciler as any).generation);

        expect(await db.getAttachmentReadingKeysByLibrary(1)).toEqual(['PAGE0001']);
        expect(await db.getAttachmentProcessingState(1, 'TABLE001')).toBeNull();
        expect(await db.peekBackgroundJobs()).toEqual([
            expect.objectContaining({ jobType: 'fulltext_untag', zoteroKey: 'TABLE001' }),
        ]);
        expect(invalidate).toHaveBeenCalledWith(1, 'TABLE001');
        expect(invalidate).not.toHaveBeenCalledWith(1, 'PAGE0001');
    });

    it('revisits unchanged libraries once when OCR access changes without replaying native successes', async () => {
        const scan = items.get('1-MISSING1')!;
        const native = items.get('1-INDEXED1')!;
        for (const item of [scan, native]) {
            await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: item.key, itemId: item.id, contentKind: 'pdf' });
        }
        await connection.queryAsync("UPDATE attachment_processing_state SET extract_status='done', extract_schema_version=?, ocr_status='na'", [expectedExtractionSchemaVersion('pdf')]);
        await connection.queryAsync("UPDATE attachment_processing_state SET ocr_status='needed' WHERE zotero_key='MISSING1'");
        vi.spyOn(reconciler as any, 'reconcileReadingState').mockResolvedValue(undefined);
        vi.spyOn(reconciler as any, 'readLibraryCursor').mockResolvedValue({ maxClientDateModified: 'same', attachmentCount: 2 });
        vi.spyOn(reconciler as any, 'listProcessableAttachments').mockResolvedValue([scan, native]);
        Zotero.Beaver.hasOcrAccess = false;
        reconciler.start();
        const run = () => (reconciler as any).reconcileLibrary(db, 1, false, (reconciler as any).generation);
        await run();
        expect(mocks.maybeEnqueueOcrJob).not.toHaveBeenCalled();
        Zotero.Beaver.hasOcrAccess = true;
        await run();
        await run();
        expect(mocks.maybeEnqueueOcrJob).toHaveBeenCalledTimes(1);
        expect(mocks.maybeEnqueueOcrJob).toHaveBeenCalledWith(expect.objectContaining({ zoteroKey: scan.key }));
        expect(await db.peekBackgroundJobs()).toEqual([]);
        expect(invalidate).not.toHaveBeenCalled();
    });

    it('tickets OCR for processed scans whose retained preparation became incompatible', async () => {
        const scan = items.get('1-MISSING1')!;
        const native = items.get('1-INDEXED1')!;
        const reset = items.get('1-CRASHED1')!;
        for (const item of [scan, native, reset]) {
            await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: item.key, itemId: item.id, contentKind: 'pdf' });
        }
        await connection.queryAsync(`UPDATE attachment_processing_state SET extract_status='done', extract_schema_version=?,
            ocr_status='done', ocr_engine_version=?, upsert_status='done', upsert_index_version='99', structured_document_hash='indexed'`,
        [expectedExtractionSchemaVersion('pdf'), OCR_ENGINE_VERSION]);
        await connection.queryAsync("UPDATE attachment_processing_state SET ocr_status='na' WHERE zotero_key='INDEXED1'");
        // An extraction reset is re-detected by its extract job, which tickets OCR itself.
        await connection.queryAsync("UPDATE attachment_processing_state SET extract_schema_version='old' WHERE zotero_key='CRASHED1'");
        getProtectedRepreparationKeys.mockResolvedValue(['CRASHED1', 'INDEXED1', 'MISSING1', 'REMOVED1']);
        vi.spyOn(reconciler as any, 'reconcileReadingState').mockResolvedValue(undefined);
        vi.spyOn(reconciler as any, 'readLibraryCursor').mockResolvedValue({ maxClientDateModified: 'same', attachmentCount: 3 });
        vi.spyOn(reconciler as any, 'listProcessableAttachments').mockResolvedValue([scan, native, reset]);
        mocks.resolveAttachmentFileSource.mockResolvedValue({
            kind: 'ok', source: { kind: 'local', filePath: '/tmp/a.pdf', isRemoteOnly: false },
        });
        reconciler.start();

        await (reconciler as any).reconcileLibrary(db, 1, false, (reconciler as any).generation);

        expect(mocks.enqueueOcrJob).toHaveBeenCalledOnce();
        expect(mocks.enqueueOcrJob).toHaveBeenCalledWith(expect.objectContaining({
            libraryId: 1, zoteroKey: scan.key, itemId: scan.id, requestContext: 'backfill',
        }));
        expect(await db.getAttachmentProcessingState(1, scan.key)).toMatchObject({
            ocrStatus: 'done', structuredDocumentHash: 'indexed', upsertStatus: 'done',
        });
        expect(await db.peekBackgroundJobs()).toEqual([
            expect.objectContaining({ jobType: 'document_extract', zoteroKey: reset.key }),
        ]);
    });

    it('does not ticket re-preparation without OCR access', async () => {
        const scan = items.get('1-MISSING1')!;
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: scan.key, itemId: scan.id, contentKind: 'pdf' });
        await connection.queryAsync(`UPDATE attachment_processing_state SET extract_status='done', extract_schema_version=?,
            ocr_status='done', ocr_engine_version=?`, [expectedExtractionSchemaVersion('pdf'), OCR_ENGINE_VERSION]);
        getProtectedRepreparationKeys.mockResolvedValue([scan.key]);
        vi.spyOn(reconciler as any, 'reconcileReadingState').mockResolvedValue(undefined);
        vi.spyOn(reconciler as any, 'readLibraryCursor').mockResolvedValue({ maxClientDateModified: 'same', attachmentCount: 1 });
        vi.spyOn(reconciler as any, 'listProcessableAttachments').mockResolvedValue([scan]);
        Zotero.Beaver.hasOcrAccess = false;
        reconciler.start();

        await (reconciler as any).reconcileLibrary(db, 1, false, (reconciler as any).generation);

        expect(mocks.enqueueOcrJob).not.toHaveBeenCalled();
        expect(getProtectedRepreparationKeys).not.toHaveBeenCalled();
    });

    it('retains both records when persisting deletion cleanup fails while paused', async () => {
        mocks.backgroundEnabled = false;
        await failedExtraction('INDEXED1', 'file_missing');
        await connection.queryAsync(`UPDATE attachment_processing_state
            SET upsert_status = 'done', upsert_remote_identity='{"index_account_id":"account-a","index_scope_ref":"lLOCAL123","index_local_id":"LOCAL123"}', structured_document_hash = ?`, ['a'.repeat(64)]);
        vi.stubGlobal('Zotero', { ...Zotero, DB: { queryAsync: vi.fn(async () => undefined) } });
        vi.spyOn(db as any, 'enqueueBackgroundJobInTransaction').mockRejectedValueOnce(new Error('disk full'));

        reconciler.start();
        await expect((reconciler as any).reconcileReadingState(db, 1, (reconciler as any).generation))
            .rejects.toThrow('disk full');
        expect(await db.getAttachmentReadingError(1, 'INDEXED1')).toBe('file_missing');
        expect(await db.getAttachmentProcessingState(1, 'INDEXED1')).not.toBeNull();
        expect(invalidate).not.toHaveBeenCalled();
    });

    it('retries an on-demand-only failure with background processing off, without enabling a library sweep', async () => {
        mocks.backgroundEnabled = false;
        await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: 'MISSING1',
            contentKind: 'pdf', errorCode: 'file_missing', attemptedAt: 1 });
        expect(await db.getAttachmentProcessingState(1, 'MISSING1')).toBeNull();
        expect(await reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'MISSING1' }])).toBe(1);
        const job = await db.claimNextBackgroundJob(Date.now(), 60_000);
        expect(job).toMatchObject({ zoteroKey: 'MISSING1', jobType: 'document_extract', priority: OCR_PRIORITY_ON_DEMAND });
        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([{ reason: 'file_unavailable', count: 1 }]);
        expect(mocks.backgroundEnabled).toBe(false);
    });

    it('retains an on-demand reading problem if queuing its retry fails', async () => {
        mocks.backgroundEnabled = false;
        await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: 'MISSING1',
            contentKind: 'pdf', errorCode: 'file_missing', attemptedAt: 1 });
        vi.spyOn(db, 'enqueueBackgroundJobs').mockRejectedValueOnce(new Error('queue unavailable'));
        await expect(reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'MISSING1' }])).rejects.toThrow('queue unavailable');
        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([{ reason: 'file_unavailable', count: 1 }]);
    });

    it('requeues a failed extraction, clears its dead letter and drains immediately', async () => {
        await failedExtraction('CRASHED1', 'worker_crashed');
        await connection.queryAsync(`INSERT INTO background_jobs_dead
            (job_type, library_id, zotero_key, content_kind, payload_kind, enqueued_at, died_at, attempt_count)
            VALUES ('document_extract', 1, 'CRASHED1', 'pdf', 'structured', 0, 1, 3)`);
        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([{ reason: 'extract_failed', count: 1 }]);

        expect(await reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'CRASHED1' }])).toBe(1);

        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([{ reason: 'extract_failed', count: 1 }]);
        expect(await db.getBackgroundDeadLetters()).toEqual([]);
        // The cache remembers terminal verdicts; a retry must not re-read one.
        expect(invalidate).toHaveBeenCalledWith(1, 'CRASHED1');
        // Nor may it reuse a remembered 404 without asking the server again.
        expect(forgetRemoteFileMissing).toHaveBeenCalledWith(1, 'CRASHED1');
        const row = await db.getAttachmentProcessingState(1, 'CRASHED1');
        expect(row).toMatchObject({ extractStatus: null, lastError: 'user_retry' });
        expect((await db.getBackgroundQueueStats(Date.now())).byJobType.document_extract ?? 0).toBe(1);
        expect(requestImmediateDrain).toHaveBeenCalledOnce();
        expect(notify).toHaveBeenCalledOnce();
    });

    it('re-fails a still-missing file on the spot so it stays listed as unavailable', async () => {
        await failedExtraction('MISSING1', 'file_missing', 'skipped');
        mocks.resolveAttachmentFileSource.mockResolvedValue({ kind: 'error', code: 'file_missing', message: 'gone' });

        expect(await reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'MISSING1' }])).toBe(1);

        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([{ reason: 'file_unavailable', count: 1 }]);
        expect((await db.getBackgroundQueueStats(Date.now())).pending).toBe(0);
    });

    it('tickets OCR directly for a failed OCR stage instead of re-running extraction', async () => {
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'INDEXED1', itemId: 13, contentKind: 'pdf' });
        await connection.queryAsync(
            `UPDATE attachment_processing_state
             SET extract_status = 'done', extract_schema_version = ?, ocr_status = 'failed',
                 ocr_engine_version = ?, file_hash = ?, last_error = 'ocr_unexpected: boom'
             WHERE zotero_key = 'INDEXED1'`,
            [expectedExtractionSchemaVersion('pdf'), OCR_ENGINE_VERSION, 'f'.repeat(32)],
        );
        await db.recordDocumentProcessingFailure({
            fileHash: 'f'.repeat(32), task: 'ocr', engineVersion: OCR_ENGINE_VERSION, error: 'boom', terminalCode: 'boom',
        });
        await connection.queryAsync(`INSERT INTO background_jobs_dead
            (job_type, library_id, zotero_key, content_kind, payload_kind, enqueued_at, died_at, attempt_count)
            VALUES ('document_ocr', 1, 'INDEXED1', 'pdf', 'structured', 0, 1, 3)`);
        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([{ reason: 'ocr_failed', count: 1 }]);

        expect(await reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'INDEXED1' }])).toBe(1);

        expect(await db.getAttachmentProcessingState(1, 'INDEXED1')).toMatchObject({
            extractStatus: 'done', ocrStatus: 'needed', lastError: 'user_retry',
        });
        expect(await db.getDocumentProcessingFailure('f'.repeat(32), 'ocr', OCR_ENGINE_VERSION)).toBeNull();
        expect(await db.getBackgroundDeadLetters()).toEqual([]);
        expect(mocks.enqueueOcrJob).toHaveBeenCalledWith(expect.objectContaining({
            libraryId: 1, zoteroKey: 'INDEXED1', priority: OCR_PRIORITY_ON_DEMAND,
        }));
        // The shortcut is only valid while the OCR executor can read a page count.
        expect(getMetadata).toHaveBeenCalledWith({ libraryId: 1, zoteroKey: 'INDEXED1' }, '/tmp/a.pdf');
        expect(invalidate).not.toHaveBeenCalled();
        expect((await db.getBackgroundQueueStats(Date.now())).byJobType.document_extract ?? 0).toBe(0);
        expect(requestImmediateDrain).toHaveBeenCalledOnce();
        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([]);
    });

    it.each([
        ['is missing', null],
        ['has no page count', { pageCount: null }],
    ])('restarts extraction for a failed OCR stage when the cached detection metadata %s', async (_label, meta) => {
        getMetadata.mockResolvedValueOnce(meta as any);
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'INDEXED1', itemId: 13, contentKind: 'pdf' });
        await connection.queryAsync(
            `UPDATE attachment_processing_state
             SET extract_status = 'done', extract_schema_version = ?, ocr_status = 'failed',
                 file_hash = ?, last_error = 'ocr_unexpected: boom'
             WHERE zotero_key = 'INDEXED1'`,
            [expectedExtractionSchemaVersion('pdf'), 'f'.repeat(32)],
        );

        expect(await reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'INDEXED1' }])).toBe(1);

        expect(await db.getAttachmentProcessingState(1, 'INDEXED1')).toMatchObject({
            extractStatus: null, ocrStatus: null, lastError: 'user_retry',
        });
        expect(invalidate).toHaveBeenCalledWith(1, 'INDEXED1');
        expect(mocks.enqueueOcrJob).not.toHaveBeenCalled();
        expect((await db.getBackgroundQueueStats(Date.now())).byJobType.document_extract ?? 0).toBe(1);
        expect(requestImmediateDrain).toHaveBeenCalledOnce();
    });

    it('restarts extraction when OCR failed because the file was unreachable', async () => {
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'INDEXED1', itemId: 13, contentKind: 'pdf' });
        await connection.queryAsync(
            `UPDATE attachment_processing_state
             SET extract_status = 'done', extract_schema_version = ?, ocr_status = 'failed',
                 last_error = 'ocr_remote_download_failed: download_failed'
             WHERE zotero_key = 'INDEXED1'`,
            [expectedExtractionSchemaVersion('pdf')],
        );

        expect(await reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'INDEXED1' }])).toBe(1);

        expect(await db.getAttachmentProcessingState(1, 'INDEXED1')).toMatchObject({ extractStatus: null, ocrStatus: null });
        expect(invalidate).toHaveBeenCalledWith(1, 'INDEXED1');
        expect(mocks.enqueueOcrJob).not.toHaveBeenCalled();
        expect((await db.getBackgroundQueueStats(Date.now())).byJobType.document_extract ?? 0).toBe(1);
    });

    it.each(['na', 'done'] as const)('requeues only the index stage after upload failure with OCR status %s', async (ocrStatus) => {
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'INDEXED1', itemId: 13, contentKind: 'pdf' });
        await connection.queryAsync(
            `UPDATE attachment_processing_state
             SET extract_status = 'done', extract_schema_version = ?, ocr_status = ?, ocr_engine_version = ?,
                 upsert_status = 'failed', structured_document_hash = ?, last_error = 'index_unreachable'
             WHERE zotero_key = 'INDEXED1'`,
            [expectedExtractionSchemaVersion('pdf'), ocrStatus, OCR_ENGINE_VERSION, 'c'.repeat(64)],
        );
        if (ocrStatus === 'done') {
            await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: 'INDEXED1',
                contentKind: 'pdf', errorCode: 'ocr_required', attemptedAt: 1 });
        }
        await db.recordDocumentProcessingFailure({ fileHash: 'c'.repeat(64), task: 'fulltext_upsert', error: 'index_unreachable' });
        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([{ reason: 'index_failed', count: 1 }]);

        expect(await reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'INDEXED1' }])).toBe(1);

        expect(await db.getAttachmentProcessingState(1, 'INDEXED1')).toMatchObject({
            extractStatus: 'done', ocrStatus, upsertStatus: null, lastError: 'user_retry',
            structuredDocumentHash: 'c'.repeat(64),
        });
        expect(await db.getAttachmentReadingError(1, 'INDEXED1')).toBe(ocrStatus === 'done' ? 'ocr_required' : null);
        expect(await db.getProcessingIssueCounts(ENTITLED)).toEqual([]);
        expect(await db.getDocumentProcessingFailure('c'.repeat(64), 'fulltext_upsert')).toBeNull();
        expect(invalidate).not.toHaveBeenCalled();
        const stats = await db.getBackgroundQueueStats(Date.now());
        expect(stats.byJobType.fulltext_upsert ?? 0).toBe(1);
        expect(stats.byJobType.document_extract ?? 0).toBe(0);
        expect(mocks.enqueueOcrJob).not.toHaveBeenCalled();
        expect(mocks.maybeEnqueueOcrJob).not.toHaveBeenCalled();
    });

    it('still restarts extraction for a new reading failure after completed OCR', async () => {
        await db.ensureAttachmentProcessingState({ libraryId: 1, zoteroKey: 'INDEXED1', itemId: 13, contentKind: 'pdf' });
        await connection.queryAsync(
            `UPDATE attachment_processing_state SET extract_status='done', extract_schema_version=?,
                ocr_status='done', ocr_engine_version=?, upsert_status='failed'
             WHERE zotero_key='INDEXED1'`,
            [expectedExtractionSchemaVersion('pdf'), OCR_ENGINE_VERSION],
        );
        await db.recordAttachmentReadingOutcome({ libraryId: 1, zoteroKey: 'INDEXED1',
            contentKind: 'pdf', errorCode: 'invalid_pdf', attemptedAt: 1 });

        expect(await reconciler.retryAttachments([{ libraryId: 1, zoteroKey: 'INDEXED1' }])).toBe(1);

        expect(invalidate).toHaveBeenCalledWith(1, 'INDEXED1');
        expect(await db.getAttachmentReadingError(1, 'INDEXED1')).toBe('invalid_pdf');
        const stats = await db.getBackgroundQueueStats(Date.now());
        expect(stats.byJobType.document_extract ?? 0).toBe(1);
        expect(stats.byJobType.fulltext_upsert ?? 0).toBe(0);
    });

    it('skips excluded libraries, missing items and unknown ledger rows without draining', async () => {
        await db.ensureAttachmentProcessingState({ libraryId: 9, zoteroKey: 'EXCLUDED', itemId: 14, contentKind: 'pdf' });
        await db.markAttachmentExtractFailure({ attemptedAt: Date.now(), libraryId: 9, zoteroKey: 'EXCLUDED', status: 'failed', error: 'boom' });

        expect(await reconciler.retryAttachments([
            { libraryId: 9, zoteroKey: 'EXCLUDED' },
            { libraryId: 1, zoteroKey: 'NOSUCHIT' },
            { libraryId: 1, zoteroKey: 'CRASHED1' },
        ])).toBe(0);

        expect(await db.getAttachmentProcessingState(9, 'EXCLUDED')).toMatchObject({ extractStatus: 'failed' });
        expect((await db.getBackgroundQueueStats(Date.now())).pending).toBe(0);
        expect(requestImmediateDrain).not.toHaveBeenCalled();
    });
});
