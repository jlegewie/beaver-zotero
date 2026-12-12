import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { enqueueOcrJob, maybeEnqueueOcrJob, requestOcrTicket } from '../../../src/services/ocr/enqueueOcr';
import { BeaverDB } from '../../../src/services/database';
import { MockDBConnection } from '../../mocks/mockDBConnection';
import {
    OCR_ENGINE_VERSION,
    OCR_PRIORITY_BACKFILL,
    OCR_PRIORITY_ON_DEMAND,
} from '../../../src/services/ocr/constants';

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let enqueueBackgroundJob: ReturnType<typeof vi.fn>;
let isPermFailed: ReturnType<typeof vi.fn>;
let promote: ReturnType<typeof vi.fn>;
let notify: ReturnType<typeof vi.fn>;

function setupBeaver(hasOcrAccess: boolean) {
    enqueueBackgroundJob = vi.fn(async () => ({ enqueued: true, id: 1 }));
    isPermFailed = vi.fn(async () => false);
    promote = vi.fn(async () => ({ exists: false, promoted: false }));
    notify = vi.fn();
    (globalThis as any).Zotero.Beaver = {
        hasOcrAccess,
        libraryScopeInitialized: true,
        searchableLibraryIds: [1],
        db: {
            isDocumentProcessingPermanentlyFailed: isPermFailed,
            getDocumentProcessingFailure: vi.fn(async () => ({ lastError: 'OCR produced no usable text layer' })),
            markAttachmentOcrFailed: vi.fn(async () => undefined),
            promotePendingBackgroundJob: promote,
            enqueueBackgroundJob,
        },
        backgroundExtractor: { notify },
    };
}

function makeItem(hash: string | undefined = 'hash123') {
    return { libraryID: 1, key: 'AAAAAAAA', id: 42, attachmentHash: hash } as any;
}

const args = () => ({
    item: makeItem(),
    libraryId: 1,
    zoteroKey: 'AAAAAAAA',
    itemId: 42,
    pageCount: 7,
});

beforeEach(() => {
    vi.clearAllMocks();
});

afterEach(() => {
    (globalThis as any).Zotero.Beaver = undefined;
});

describe('maybeEnqueueOcrJob', () => {
    it('enqueues a document_ocr job when entitled and not loop-guarded', async () => {
        setupBeaver(true);

        maybeEnqueueOcrJob(args());
        await flush();

        expect(isPermFailed).toHaveBeenCalledWith('hash123', 'ocr', OCR_ENGINE_VERSION);
        expect(enqueueBackgroundJob).toHaveBeenCalledOnce();
        const input = enqueueBackgroundJob.mock.calls[0][0];
        expect(input).toMatchObject({
            jobType: 'document_ocr',
            libraryId: 1,
            zoteroKey: 'AAAAAAAA',
            contentKind: 'pdf',
            payloadKind: 'structured',
            payload: expect.objectContaining({ request_context: 'backfill' }),
            priority: OCR_PRIORITY_ON_DEMAND,
        });
        expect(notify).toHaveBeenCalledOnce();
    });

    it('defaults to on-demand priority and honors an explicit backfill priority', async () => {
        setupBeaver(true);

        maybeEnqueueOcrJob(args());
        await flush();
        expect(enqueueBackgroundJob.mock.calls[0][0].priority).toBe(OCR_PRIORITY_ON_DEMAND);

        enqueueBackgroundJob.mockClear();
        maybeEnqueueOcrJob({ ...args(), priority: OCR_PRIORITY_BACKFILL });
        await flush();
        expect(enqueueBackgroundJob.mock.calls[0][0].priority).toBe(OCR_PRIORITY_BACKFILL);
    });

    it('does not enqueue when the user lacks OCR entitlement', async () => {
        setupBeaver(false);

        maybeEnqueueOcrJob(args());
        await flush();

        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    });

    it('does not enqueue, promote, or hash a scan in an excluded library', async () => {
        setupBeaver(true);
        (globalThis as any).Zotero.Beaver.searchableLibraryIds = [2];
        const item = {
            libraryID: 1,
            key: 'AAAAAAAA',
            id: 42,
            get attachmentHash() {
                throw new Error('excluded library must not be hashed');
            },
        } as any;

        maybeEnqueueOcrJob({ ...args(), item });
        await flush();

        expect(promote).not.toHaveBeenCalled();
        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    });

    it('does not hash or enqueue when the library is excluded during the pending probe', async () => {
        setupBeaver(true);
        promote.mockImplementation(async () => {
            // The user excludes the library while this probe is pending.
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
            return { exists: false, promoted: false };
        });
        const item = {
            libraryID: 1,
            key: 'AAAAAAAA',
            id: 42,
            get attachmentHash() {
                throw new Error('excluded library must not be hashed');
            },
        } as any;

        maybeEnqueueOcrJob({ ...args(), item });
        await flush();

        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    });

    it('does not wake the dispatcher when the library is excluded during a promotion', async () => {
        setupBeaver(true);
        promote.mockImplementation(async () => {
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
            return { exists: true, promoted: true };
        });

        maybeEnqueueOcrJob(args());
        await flush();

        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    });

    it('does not enqueue when the library is excluded while hashing', async () => {
        setupBeaver(true);
        const item = {
            libraryID: 1,
            key: 'AAAAAAAA',
            id: 42,
            get attachmentHash() {
                return Promise.resolve('hash123').then((hash) => {
                    (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
                    return hash;
                });
            },
        } as any;

        maybeEnqueueOcrJob({ ...args(), item });
        await flush();

        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
        expect(notify).not.toHaveBeenCalled();
    });

    it('does not wake the dispatcher when the library is excluded during the insert', async () => {
        setupBeaver(true);
        enqueueBackgroundJob.mockImplementation(async () => {
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
            return { enqueued: true, id: 1 };
        });

        maybeEnqueueOcrJob(args());
        await flush();

        // The row lands (the insert was already in flight) but stays inert:
        // the dispatcher is not woken and its claim-time gate retires it.
        expect(enqueueBackgroundJob).toHaveBeenCalledOnce();
        expect(notify).not.toHaveBeenCalled();
    });

    it('does not enqueue while the library scope is unknown', async () => {
        setupBeaver(true);
        (globalThis as any).Zotero.Beaver.libraryScopeInitialized = false;

        maybeEnqueueOcrJob(args());
        await flush();

        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    });

    it('does not enqueue a loop-guarded (hopeless) scan', async () => {
        setupBeaver(true);
        isPermFailed.mockResolvedValue(true);

        maybeEnqueueOcrJob(args());
        await flush();

        expect(isPermFailed).toHaveBeenCalledOnce();
        expect(Zotero.Beaver.db.markAttachmentOcrFailed).toHaveBeenCalledWith(
            1, 'AAAAAAAA', 'hash123', 'OCR produced no usable text layer',
        );
        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    });

    it('does not restore a terminal ledger after scope is revoked during failure lookup', async () => {
        setupBeaver(true);
        isPermFailed.mockResolvedValue(true);
        vi.mocked(Zotero.Beaver.db.getDocumentProcessingFailure).mockImplementation(async () => {
            Zotero.Beaver.searchableLibraryIds = [];
            return null;
        });

        await enqueueOcrJob(args());

        expect(Zotero.Beaver.db.markAttachmentOcrFailed).not.toHaveBeenCalled();
        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    });

    // Spy the content-hash getter to prove it is never read on the fast path.
    function spyHashItem() {
        const hashAccessed = vi.fn(() => 'hash123');
        const item = {
            libraryID: 1,
            key: 'AAAAAAAA',
            id: 42,
            get attachmentHash() {
                return hashAccessed();
            },
        } as any;
        return { item, hashAccessed };
    }

    it('skips file hashing and enqueue when a same-priority ticket is already queued', async () => {
        setupBeaver(true);
        promote.mockResolvedValue({ exists: true, promoted: false });

        const { item, hashAccessed } = spyHashItem();
        maybeEnqueueOcrJob({ ...args(), item });
        await flush();

        expect(promote).toHaveBeenCalledWith(
            'document_ocr', 1, 'AAAAAAAA', 'structured', OCR_PRIORITY_ON_DEMAND, expect.objectContaining({ request_context: 'backfill' }),
        );
        expect(hashAccessed).not.toHaveBeenCalled();
        expect(isPermFailed).not.toHaveBeenCalled();
        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
        // No promotion happened, so the dispatcher is not woken.
        expect(notify).not.toHaveBeenCalled();
    });

    it('promotes (and wakes the dispatcher for) a queued lower-priority ticket without hashing', async () => {
        setupBeaver(true);
        promote.mockResolvedValue({ exists: true, promoted: true });

        const { item, hashAccessed } = spyHashItem();
        maybeEnqueueOcrJob({ ...args(), item });
        await flush();

        expect(promote).toHaveBeenCalledWith(
            'document_ocr', 1, 'AAAAAAAA', 'structured', OCR_PRIORITY_ON_DEMAND, expect.objectContaining({ request_context: 'backfill' }),
        );
        expect(hashAccessed).not.toHaveBeenCalled();
        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
        expect(notify).toHaveBeenCalledOnce();
    });

    it('does not enqueue when the attachment has no content hash', async () => {
        setupBeaver(true);

        maybeEnqueueOcrJob({ ...args(), item: makeItem('') });
        await flush();

        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    });

    it('falls back to the synced hash for a remote-only attachment and enqueues', async () => {
        setupBeaver(true);
        // Remote-only: attachmentHash (hashes the local file) is undefined.
        const item = {
            libraryID: 1,
            key: 'AAAAAAAA',
            id: 42,
            attachmentHash: undefined,
            attachmentSyncedHash: 'syncedABC',
        } as any;

        maybeEnqueueOcrJob({ ...args(), item });
        await flush();

        // Loop guard uses the synced hash, matching the executor.
        expect(isPermFailed).toHaveBeenCalledWith('syncedABC', 'ocr', OCR_ENGINE_VERSION);
        expect(enqueueBackgroundJob).toHaveBeenCalledOnce();
        expect(notify).toHaveBeenCalledOnce();
    });

    it('does not enqueue a remote-only attachment with no synced hash', async () => {
        setupBeaver(true);
        const item = {
            libraryID: 1,
            key: 'AAAAAAAA',
            id: 42,
            attachmentHash: undefined,
            attachmentSyncedHash: '',
        } as any;

        maybeEnqueueOcrJob({ ...args(), item });
        await flush();

        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    });
});

it.each(['new', 'existing', 'insert-race'])('persists the preparation marker on %s OCR tickets', async (scenario) => {
    setupBeaver(true);
    const connection = new MockDBConnection();
    const db = new BeaverDB(connection);
    try {
        await db.initDatabase('0.99.0');
        (Zotero.Beaver as any).db = db;
        const seed = () => db.enqueueBackgroundJob({
            jobType: 'document_ocr', libraryId: 1, zoteroKey: 'AAAAAAAA',
            contentKind: 'pdf', payloadKind: 'structured', priority: OCR_PRIORITY_BACKFILL,
            payload: null, now: Date.now(),
        });
        if (scenario === 'existing') await seed();
        if (scenario === 'insert-race') {
            vi.spyOn(db, 'promotePendingBackgroundJob').mockImplementationOnce(async () => {
                await seed();
                return { exists: false, promoted: false };
            });
        }
        await enqueueOcrJob({ ...args(), priority: OCR_PRIORITY_BACKFILL, prepareCache: true });
        const jobs = await db.peekBackgroundJobs();
        expect(jobs).toHaveLength(1);
        expect(jobs[0]).toMatchObject({ priority: OCR_PRIORITY_BACKFILL, payload: { content_kind: 'pdf', prepare_cache: true } });
        await enqueueOcrJob(args());
        expect((await db.peekBackgroundJobs())[0].priority).toBe(OCR_PRIORITY_ON_DEMAND);
    } finally {
        await connection.closeDatabase();
    }
});

it('does not apply preparation limits to an existing on-demand OCR ticket', async () => {
    setupBeaver(true);
    const connection = new MockDBConnection();
    const db = new BeaverDB(connection);
    try {
        await db.initDatabase('0.99.0');
        (Zotero.Beaver as any).db = db;
        await enqueueOcrJob(args());
        await enqueueOcrJob({ ...args(), priority: OCR_PRIORITY_BACKFILL, prepareCache: true });
        expect((await db.peekBackgroundJobs())[0]).toMatchObject({ priority: OCR_PRIORITY_ON_DEMAND, payload: expect.objectContaining({ request_context: 'backfill' }) });
    } finally {
        await connection.closeDatabase();
    }
});


it.each(['normal', 'same-priority', 'insert-race'])('persists semantic promotion across DB instances without resetting visibility: %s', async (scenario) => {
    setupBeaver(true);
    const connection = new MockDBConnection();
    const db = new BeaverDB(connection);
    try {
        await db.initDatabase('0.99.0');
        (Zotero.Beaver as any).db = db;
        await enqueueOcrJob({ ...args(), priority: scenario === 'normal' ? OCR_PRIORITY_BACKFILL : OCR_PRIORITY_ON_DEMAND });
        if (scenario === 'insert-race') {
            vi.spyOn(db, 'promotePendingBackgroundJob').mockResolvedValueOnce({ exists: false, promoted: false });
        }
        await connection.queryAsync("UPDATE background_jobs SET attempt_count = 2, available_at = 9999999999999");
        await enqueueOcrJob({ ...args(), requestContext: 'interactive' });
        const reopened = new BeaverDB(connection);
        const [job] = await reopened.peekBackgroundJobs();
        expect(job).toMatchObject({ priority: OCR_PRIORITY_ON_DEMAND, attemptCount: 2,
            availableAt: 9999999999999, payload: { request_context: 'interactive' } });
        await enqueueOcrJob({ ...args(), priority: OCR_PRIORITY_BACKFILL });
        expect((await reopened.peekBackgroundJobs())[0].payload?.request_context).toBe('interactive');
    } finally {
        await connection.closeDatabase();
    }
});

describe('OCR tickets for reads', () => {
    it('queues a read ticket on the entitlement and OCR upload consent, without the cloud-preparation consent', async () => {
        setupBeaver(false);
        (Zotero.Beaver as any).hasOcrEntitlement = true; (Zotero.Beaver as any).ocrConsented = true;
        expect(await requestOcrTicket({ ...args(), onRead: true, priority: OCR_PRIORITY_BACKFILL, requestContext: 'backfill' }))
            .toEqual({ status: 'queued' });
        expect(enqueueBackgroundJob).toHaveBeenCalledWith(expect.objectContaining({
            priority: OCR_PRIORITY_ON_DEMAND,
            payload: expect.objectContaining({ request_context: 'interactive', on_read: true }),
        }));
    });

    it('does not queue a read ticket without the OCR upload consent', async () => {
        setupBeaver(false);
        (Zotero.Beaver as any).hasOcrEntitlement = true;
        (Zotero.Beaver as any).ocrConsented = false;
        expect(await requestOcrTicket({ ...args(), onRead: true })).toEqual({ status: 'skipped', reason: 'no_access' });
        expect(promote).not.toHaveBeenCalled();
    });

    it('does not queue a background ticket without the consent', async () => {
        setupBeaver(false);
        (Zotero.Beaver as any).hasOcrEntitlement = true; (Zotero.Beaver as any).ocrConsented = true;
        expect(await requestOcrTicket(args())).toEqual({ status: 'skipped', reason: 'no_access' });
        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    });

    it('does not queue a read ticket without the entitlement', async () => {
        setupBeaver(true);
        (Zotero.Beaver as any).hasOcrEntitlement = false;
        expect(await requestOcrTicket({ ...args(), onRead: true })).toEqual({ status: 'skipped', reason: 'no_access' });
        expect(promote).not.toHaveBeenCalled();
    });

    it('keeps an excluded library out of read tickets', async () => {
        setupBeaver(false);
        (Zotero.Beaver as any).hasOcrEntitlement = true; (Zotero.Beaver as any).ocrConsented = true;
        (Zotero.Beaver as any).searchableLibraryIds = [2];
        const item = makeItem();
        let hashed = false;
        Object.defineProperty(item, 'attachmentHash', { get: () => { hashed = true; return 'hash123'; } });
        expect(await requestOcrTicket({ ...args(), item, onRead: true })).toEqual({ status: 'skipped', reason: 'out_of_scope' });
        expect(promote).not.toHaveBeenCalled();
        expect(hashed).toBe(false);
        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    });

    it('reports a recorded permanent failure with its reason', async () => {
        setupBeaver(false);
        (Zotero.Beaver as any).hasOcrEntitlement = true; (Zotero.Beaver as any).ocrConsented = true;
        isPermFailed.mockResolvedValue(true);
        expect(await requestOcrTicket({ ...args(), onRead: true }))
            .toEqual({ status: 'failed', reason: 'OCR produced no usable text layer' });
        expect(enqueueBackgroundJob).not.toHaveBeenCalled();
    });

    it.each(['existing', 'insert-race'])('marks an %s backfill ticket as a read ticket', async (scenario) => {
        setupBeaver(false);
        (Zotero.Beaver as any).hasOcrEntitlement = true; (Zotero.Beaver as any).ocrConsented = true;
        const connection = new MockDBConnection();
        const db = new BeaverDB(connection);
        try {
            await db.initDatabase('0.99.0');
            (Zotero.Beaver as any).db = db;
            const seed = () => db.enqueueBackgroundJob({
                jobType: 'document_ocr', libraryId: 1, zoteroKey: 'AAAAAAAA',
                contentKind: 'pdf', payloadKind: 'structured', priority: OCR_PRIORITY_BACKFILL,
                payload: { content_kind: 'pdf', maxPages: null, timeoutSeconds: 120, request_context: 'backfill' },
                now: Date.now(),
            });
            if (scenario === 'existing') await seed();
            else {
                vi.spyOn(db, 'promotePendingBackgroundJob').mockImplementationOnce(async () => {
                    await seed();
                    return { exists: false, promoted: false };
                });
            }
            expect(await requestOcrTicket({ ...args(), onRead: true })).toEqual({ status: 'queued' });
            const [job] = await db.peekBackgroundJobs();
            expect(job).toMatchObject({ priority: OCR_PRIORITY_ON_DEMAND,
                payload: { request_context: 'interactive', on_read: true } });
            // Promotion keeps the row's parked visibility.
            expect(job.availableAt).toBeLessThanOrEqual(Date.now());
            // A later background enqueue keeps the read's marker.
            setupBeaverDb(db);
            await enqueueOcrJob({ ...args(), priority: OCR_PRIORITY_BACKFILL });
            expect((await db.peekBackgroundJobs())[0].payload?.on_read).toBe(true);

            // Without the consent the dispatcher claims only read tickets.
            expect(await db.claimNextBackgroundJob(Date.now(), 1000, undefined, ['document_ocr'], { onReadOnly: true }))
                .toMatchObject({ zoteroKey: 'AAAAAAAA' });
        } finally {
            await connection.closeDatabase();
        }
    });

    it('leaves background tickets unclaimed when only read tickets may run', async () => {
        setupBeaver(true);
        const connection = new MockDBConnection();
        const db = new BeaverDB(connection);
        try {
            await db.initDatabase('0.99.0');
            (Zotero.Beaver as any).db = db;
            await enqueueOcrJob({ ...args(), priority: OCR_PRIORITY_ON_DEMAND, requestContext: 'interactive' });
            expect(await db.claimNextBackgroundJob(Date.now(), 1000, undefined, ['document_ocr'], { onReadOnly: true }))
                .toBeNull();
            expect(await db.claimNextBackgroundJob(Date.now(), 1000, undefined, ['document_ocr']))
                .toMatchObject({ zoteroKey: 'AAAAAAAA' });
        } finally {
            await connection.closeDatabase();
        }
    });
});

/** Give the background enqueue path consent while keeping the real database. */
function setupBeaverDb(db: BeaverDB) {
    (Zotero.Beaver as any).hasOcrAccess = true;
    (Zotero.Beaver as any).db = db;
}

it('enqueues a new ticket when the existing one retires during promotion', async () => {
    setupBeaver(false);
    (Zotero.Beaver as any).hasOcrEntitlement = true; (Zotero.Beaver as any).ocrConsented = true;
    const connection = new MockDBConnection();
    const db = new BeaverDB(connection);
    try {
        await db.initDatabase('0.99.0');
        (Zotero.Beaver as any).db = db;
        await db.enqueueBackgroundJob({
            jobType: 'document_ocr', libraryId: 1, zoteroKey: 'AAAAAAAA',
            contentKind: 'pdf', payloadKind: 'structured', priority: OCR_PRIORITY_BACKFILL,
            payload: { content_kind: 'pdf', maxPages: null, timeoutSeconds: 120, prepare_cache: true }, now: Date.now(),
        });
        // The budget-limited ticket retires between the read and the write.
        const queryAsync = connection.queryAsync.bind(connection);
        let retired = false;
        vi.spyOn(connection, 'queryAsync').mockImplementation(async (sql: string, ...rest: any[]) => {
            if (!retired && /UPDATE background_jobs SET priority = MIN/.test(sql)) {
                retired = true;
                await queryAsync('DELETE FROM background_jobs');
            }
            return (queryAsync as any)(sql, ...rest);
        });
        expect(await requestOcrTicket({ ...args(), onRead: true })).toEqual({ status: 'queued' });
        expect(retired).toBe(true);
        const [job] = await db.peekBackgroundJobs();
        expect(job).toMatchObject({ priority: OCR_PRIORITY_ON_DEMAND, payload: { on_read: true } });
    } finally {
        vi.restoreAllMocks();
        await connection.closeDatabase();
    }
});
