import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockDBConnection } from '../../mocks/mockDBConnection';
import { TABLE_SPEC_VERSION, type Row, type TableSpec } from '@beaver/agent-core/layouts/table';
import {
    TableLibrary,
    tableListSql,
    tableRowItemKeys,
} from '../../../src/services/artifacts/tableLibrary';
import { TABLE_TAG, TABLE_UPDATED_EVENT, TABLE_URL_PREFIX } from '../../../src/services/artifacts/tableItemIdentity';
import { TABLE_LIST_CHANGED_EVENT } from '../../../src/services/artifacts/tablesApi';

const USER = 1;
const GROUP = 5;
const EXCLUDED = 9;
/** Group id 77 is the group library {@link GROUP} on this device. */
const GROUP_ID = 77;

interface SeededTable {
    itemID: number;
    libraryID?: number;
    key: string;
    title?: string;
    dateModified?: string;
    url?: string;
    tagged?: boolean;
    deleted?: boolean;
    parentItemID?: number | null;
    linkMode?: number;
    contentType?: string;
}

let db: MockDBConnection;
let nextValueID = 1;

async function createSchema(): Promise<void> {
    await db.queryAsync('CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INT, key TEXT, dateModified TEXT)');
    await db.queryAsync(`CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY,
        parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT)`);
    await db.queryAsync('CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT)');
    await db.queryAsync('CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value)');
    await db.queryAsync('CREATE TABLE itemData (itemID INT, fieldID INT, valueID, PRIMARY KEY (itemID, fieldID))');
    await db.queryAsync('CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT)');
    await db.queryAsync('CREATE TABLE itemTags (itemID INT, tagID INT, type INT)');
    await db.queryAsync('CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)');
    await db.queryAsync("INSERT INTO fields VALUES (1, 'url'), (2, 'title')");
    await db.queryAsync('INSERT INTO tags VALUES (1, ?), (2, ?)', [TABLE_TAG, 'other']);
}

async function setField(itemID: number, fieldID: number, value: string): Promise<void> {
    const valueID = nextValueID++;
    await db.queryAsync('INSERT INTO itemDataValues VALUES (?, ?)', [valueID, value]);
    await db.queryAsync('INSERT INTO itemData VALUES (?, ?, ?)', [itemID, fieldID, valueID]);
}

async function seed(table: SeededTable): Promise<void> {
    await db.queryAsync('INSERT INTO items VALUES (?, ?, ?, ?)', [
        table.itemID, table.libraryID ?? USER, table.key, table.dateModified ?? '2026-12-01 10:00:00',
    ]);
    await db.queryAsync('INSERT INTO itemAttachments VALUES (?, ?, ?, ?, ?)', [
        table.itemID, table.parentItemID ?? null, table.linkMode ?? 1, table.contentType ?? 'text/html', 'storage:t.html',
    ]);
    await setField(table.itemID, 1, table.url ?? `${TABLE_URL_PREFIX}t`);
    if (table.title !== undefined) await setField(table.itemID, 2, table.title);
    await db.queryAsync('INSERT INTO itemTags VALUES (?, ?, 0)', [table.itemID, table.tagged === false ? 2 : 1]);
    if (table.deleted) await db.queryAsync('INSERT INTO deletedItems VALUES (?)', [table.itemID]);
}

// ---------------------------------------------------------------------------
// A storage directory per table: `table.json` text and its modification time.
// ---------------------------------------------------------------------------

const files = new Map<string, { text: string; mtime: number }>();
const storagePath = (libraryID: number, key: string) => `/storage/${libraryID}/${key}`;
const tablePath = (libraryID: number, key: string) => `${storagePath(libraryID, key)}/table.json`;

function row(id: string, ref?: Row['ref'], documents?: string[]): Row {
    return { id, cells: {}, ...(ref ? { ref } : {}), ...(documents ? { documents } : {}) };
}

function spec(key: string, rows: Row[], extra: Partial<TableSpec> = {}): TableSpec {
    return {
        id: key,
        spec_version: TABLE_SPEC_VERSION,
        key,
        version: 1,
        title: key,
        columns: [
            { id: 'paper', header: 'Paper', type: 'text', system: true },
            { id: 'note', header: 'Note', type: 'text' },
        ],
        rows,
        ...extra,
    } as TableSpec;
}

function writeTable(libraryID: number, key: string, tableSpec: TableSpec, mtime: number, creation?: unknown): void {
    files.set(tablePath(libraryID, key), {
        text: JSON.stringify({ spec: tableSpec, ...(creation ? { creation } : {}) }),
        mtime,
    });
}

const notifierObservers: Array<{ notify: (event: string, type: string, ids: (number | string)[]) => void }> = [];
const runtimeListeners = new Map<string, Set<(detail: unknown) => void>>();
const publish = vi.fn();
const itemsByID = new Map<number, unknown>();

beforeEach(async () => {
    vi.clearAllMocks();
    files.clear();
    notifierObservers.length = 0;
    runtimeListeners.clear();
    itemsByID.clear();
    nextValueID = 1;
    db = new MockDBConnection();
    await createSchema();

    const ioUtils = (globalThis as any).IOUtils;
    ioUtils.stat.mockImplementation(async (path: string) => {
        const file = files.get(path);
        if (!file) throw new Error(`NotFoundError: ${path}`);
        return { type: 'regular', lastModified: file.mtime, size: file.text.length };
    });
    ioUtils.readUTF8.mockImplementation(async (path: string) => {
        const file = files.get(path);
        if (!file) throw new Error(`NotFoundError: ${path}`);
        return file.text;
    });
    ioUtils.exists.mockImplementation(async (path: string) => files.has(path));

    Object.assign(Zotero as any, {
        DB: { queryAsync: (sql: string, params: unknown[], options: unknown) => db.queryAsync(sql, params, options) },
        Date: { sqlToDate: (value: string) => new Date(`${value.replace(' ', 'T')}Z`) },
        Attachments: {
            LINK_MODE_IMPORTED_URL: 1,
            getStorageDirectoryByLibraryAndKey: (libraryID: number, key: string) => ({ path: storagePath(libraryID, key) }),
            getStorageDirectory: (item: { libraryID: number; key: string }) => ({ path: storagePath(item.libraryID, item.key) }),
        },
        Items: {
            getAsync: vi.fn(async (itemID: number) => itemsByID.get(itemID) ?? { itemID, key: keyOf(itemID), libraryID: USER }),
            get: (itemID: number) => itemsByID.get(itemID) ?? false,
        },
        Libraries: { userLibraryID: USER },
        Groups: { getLibraryIDFromGroupID: (groupID: number) => (groupID === GROUP_ID ? GROUP : false) },
        Notifier: {
            registerObserver: vi.fn((observer) => { notifierObservers.push(observer); return 'observer'; }),
            unregisterObserver: vi.fn(),
        },
        Beaver: {
            libraryScopeInitialized: true,
            searchableLibraryIds: [USER, GROUP],
            runtime: {
                publish,
                subscribe: (name: string, callback: (detail: unknown) => void) => {
                    if (!runtimeListeners.has(name)) runtimeListeners.set(name, new Set());
                    runtimeListeners.get(name)!.add(callback);
                    return () => runtimeListeners.get(name)?.delete(callback);
                },
            },
        },
    });
});

afterEach(async () => {
    await db.closeDatabase();
});

const keys = new Map<number, string>();
function keyOf(itemID: number): string {
    return keys.get(itemID) ?? `K${itemID}`;
}

async function readListing(libraryIDs: number[]): Promise<Array<{ itemID: number; title: string | null }>> {
    const rows: Array<{ itemID: number; title: string | null }> = [];
    await db.queryAsync(tableListSql(libraryIDs.length), [...libraryIDs, TABLE_TAG], {
        onRow: (r: any) => rows.push({ itemID: r.getResultByIndex(0), title: r.getResultByIndex(4) }),
    });
    return rows;
}

describe('tableListSql', () => {
    it('lists tagged, top-level table snapshots in the given libraries, out of the trash, newest first', async () => {
        await seed({ itemID: 1, key: 'OLD', title: 'Old', dateModified: '2026-11-01 10:00:00' });
        await seed({ itemID: 2, key: 'NEW', title: 'New', dateModified: '2026-12-05 10:00:00' });
        await seed({ itemID: 3, key: 'GRP', title: 'Group', libraryID: GROUP, dateModified: '2026-12-03 10:00:00' });
        // Not listed:
        await seed({ itemID: 4, key: 'EXC', title: 'Excluded', libraryID: EXCLUDED });
        await seed({ itemID: 5, key: 'TRASH', title: 'Trashed', deleted: true });
        await seed({ itemID: 6, key: 'UNTAG', title: 'Untagged', tagged: false });
        await seed({ itemID: 7, key: 'SNAP', title: 'A web page', url: 'https://example.org/page' });
        await seed({ itemID: 8, key: 'CHILD', title: 'Child', parentItemID: 100 });
        await seed({ itemID: 9, key: 'LINK', title: 'Linked', linkMode: 2 });
        await seed({ itemID: 10, key: 'PDF', title: 'Pdf', contentType: 'application/pdf' });

        expect(await readListing([USER, GROUP])).toEqual([
            { itemID: 2, title: 'New' },
            { itemID: 3, title: 'Group' },
            { itemID: 1, title: 'Old' },
        ]);
    });

    it('answers a table without a title row with a null title', async () => {
        await seed({ itemID: 1, key: 'NOTITLE' });
        expect(await readListing([USER])).toEqual([{ itemID: 1, title: null }]);
    });
});

describe('tableRowItemKeys', () => {
    it('collects each row’s library item and its documents, resolving portable refs', () => {
        const keysOf = tableRowItemKeys(spec('T', [
            row('r1', { kind: 'item', library_ref: 'u', zotero_key: 'PARENT1' }, ['u-ATTACH1']),
            row('r2', { kind: 'item', library_ref: `g${GROUP_ID}`, zotero_key: 'GPAPER' }, [`g${GROUP_ID}-GATTACH`]),
            // A group this device does not have.
            row('r3', { kind: 'item', library_ref: 'g999', zotero_key: 'GONE' }, ['g999-GONEDOC']),
            // Found outside the library: no item.
            row('r4', { kind: 'external', source: 'openalex', source_id: 'W1' } as Row['ref']),
            // The same paper twice.
            row('r5', { kind: 'item', library_ref: 'u', zotero_key: 'PARENT1' }),
        ]));
        expect(keysOf.sort()).toEqual(['1/ATTACH1', '1/PARENT1', '5/GATTACH', '5/GPAPER']);
    });
});

describe('TableLibrary', () => {
    async function seedTables(): Promise<void> {
        await seed({ itemID: 1, key: 'TA', title: 'Knee OA', dateModified: '2026-12-01 10:00:00' });
        await seed({ itemID: 2, key: 'TB', title: 'Biochar', dateModified: '2026-12-04 10:00:00' });
        await seed({ itemID: 3, key: 'TC', title: 'Excluded table', libraryID: EXCLUDED });
        await seed({ itemID: 4, key: 'TD', title: 'Not here yet', dateModified: '2026-11-20 10:00:00' });
        for (const [id, key] of [[1, 'TA'], [2, 'TB'], [3, 'TC'], [4, 'TD']] as const) keys.set(id, key);
        // TA was edited after its item was last saved; TB was not.
        writeTable(USER, 'TA', spec('TA', [
            row('r1', { kind: 'item', library_ref: 'u', zotero_key: 'PAPER1' }, ['u-PDF1']),
            row('r2', { kind: 'item', library_ref: 'u', zotero_key: 'PAPER2' }),
        ]), Date.parse('2026-12-06T09:00:00Z'), {
            operation_id: 'op', request_sha256: 'x', complete: true,
            meta: { actor: 'agent', run_id: 'run-1', thread_id: 'thread-1' },
        });
        writeTable(USER, 'TB', spec('TB', [
            row('r1', { kind: 'item', library_ref: 'u', zotero_key: 'PAPER2' }),
        ]), Date.parse('2026-12-02T09:00:00Z'));
        writeTable(EXCLUDED, 'TC', spec('TC', [
            row('r1', { kind: 'item', library_ref: 'u', zotero_key: 'PAPER1' }),
        ]), Date.parse('2026-12-07T09:00:00Z'));
        // TD's files have not arrived on this device.
    }

    it('lists searchable tables by their last change, the later of the item save and the file write', async () => {
        await seedTables();
        const library = new TableLibrary();
        const list = await library.list();
        expect(list.map(entry => [entry.key, entry.title, entry.fileModified === null])).toEqual([
            ['TA', 'Knee OA', false],
            ['TB', 'Biochar', false],
            ['TD', 'Not here yet', true],
        ]);
        expect(list[0].modified).toBe(Date.parse('2026-12-06T09:00:00Z'));
        expect(list[1].modified).toBe(Date.parse('2026-12-04T10:00:00Z'));
    });

    it('lists nothing before the library scope has loaded', async () => {
        await seedTables();
        (Zotero as any).Beaver.libraryScopeInitialized = false;
        expect(await new TableLibrary().list()).toEqual([]);
    });

    it('does not answer a newer file version with a read of an older one still running', async () => {
        await seedTables();
        const library = new TableLibrary();
        const [ta] = await library.list();
        const first = library.details(ta);
        writeTable(USER, 'TA', spec('TA', [row('r1')]), Date.parse('2026-12-07T09:00:00Z'));
        const [changed] = await library.list();
        const second = library.details(changed);
        expect(await second).toMatchObject({ rows: 1 });
        await first;
    });

    it('reads details once per file version and never reads a missing file', async () => {
        await seedTables();
        const library = new TableLibrary();
        const [ta, , td] = await library.list();
        const readUTF8 = (globalThis as any).IOUtils.readUTF8;

        expect(await library.details(ta)).toEqual({
            available: true, rows: 2, threadId: 'thread-1',
        });
        await library.details(ta);
        expect(readUTF8).toHaveBeenCalledTimes(1);

        expect(await library.details(td)).toEqual({ available: false });
        expect(readUTF8).toHaveBeenCalledTimes(1);

        // A write changes the file's modification time: read again.
        writeTable(USER, 'TA', spec('TA', [row('r1')]), Date.parse('2026-12-07T09:00:00Z'));
        const [changed] = await library.list();
        expect(await library.details(changed)).toMatchObject({ rows: 1, threadId: null });
        expect(readUTF8).toHaveBeenCalledTimes(2);
    });

    it('takes the creating chat from the version log when the table has no creation marker', async () => {
        await seedTables();
        files.set('/storage/1/TB/beaver/history.json', {
            text: JSON.stringify({
                tip: 2,
                versions: [
                    { version: 1, actor: 'agent', thread_id: 'thread-made', creation: true, at: '', sha256: '', summary: {} },
                    { version: 2, actor: 'agent', thread_id: 'thread-later', at: '', sha256: '', summary: {} },
                ],
            }),
            mtime: 0,
        });
        itemsByID.set(2, { itemID: 2, key: 'TB', libraryID: USER });
        const library = new TableLibrary();
        const tb = (await library.list()).find(entry => entry.key === 'TB')!;
        expect(await library.details(tb)).toMatchObject({ available: true, threadId: 'thread-made' });
    });

    it('finds the tables a paper or its attachment is a row in, reading each table once', async () => {
        await seedTables();
        const library = new TableLibrary();
        const readUTF8 = (globalThis as any).IOUtils.readUTF8;
        let list = await library.list();
        const find = async (keysOf: string[]) => (await library.tablesForItem(USER, keysOf, list)).map(entry => entry.key);

        expect(await find(['PAPER2'])).toEqual(['TA', 'TB']);
        // By the attachment of a row: only TA reads from PDF1. The excluded TC is never read.
        expect(await find(['PDF1', 'PAPER9'])).toEqual(['TA']);
        expect(await find(['NOPE'])).toEqual([]);
        expect(readUTF8).toHaveBeenCalledTimes(2);
        expect(readUTF8).not.toHaveBeenCalledWith(tablePath(EXCLUDED, 'TC'));

        // Only the table that changed is read again.
        writeTable(USER, 'TB', spec('TB', [row('r1', { kind: 'item', library_ref: 'u', zotero_key: 'PAPER3' })]), Date.parse('2026-12-07T10:00:00Z'));
        list = await library.list();
        expect(await find(['PAPER2'])).toEqual(['TA']);
        expect(await find(['PAPER3'])).toEqual(['TB']);
        expect(readUTF8).toHaveBeenCalledTimes(3);
    });

    it('skips listed tables whose library left the scope since the listing', async () => {
        await seedTables();
        const library = new TableLibrary();
        const list = await library.list();
        (Zotero as any).Beaver.searchableLibraryIds = [USER];
        await seed({ itemID: 20, key: 'TG', title: 'Group table', libraryID: GROUP });
        const stale = [...list, { ...list[0], itemID: 20, key: 'TG', libraryID: GROUP }];
        expect((await library.tablesForItem(USER, ['PAPER2'], stale)).map(entry => entry.key)).toEqual(['TA', 'TB']);
    });

    it('looks up nothing for a paper in a library that is not searchable', async () => {
        await seedTables();
        const library = new TableLibrary();
        expect(await library.tablesForItem(EXCLUDED, ['PAPER1'], await library.list())).toEqual([]);
        expect((globalThis as any).IOUtils.readUTF8).not.toHaveBeenCalled();
    });

    it('announces changes to tables once per burst, and stops when disposed', async () => {
        vi.useFakeTimers();
        try {
            await seedTables();
            const library = new TableLibrary();
            library.start();
            await library.list();
            const [observer] = notifierObservers;

            // An unrelated regular item: nothing.
            itemsByID.set(50, { isAttachment: () => false });
            observer.notify('modify', 'item', [50]);
            vi.advanceTimersByTime(2000);
            expect(publish).not.toHaveBeenCalled();

            // A listed table trashed, a store write, and a new table-shaped item: one announcement.
            observer.notify('trash', 'item', [1]);
            runtimeListeners.get(TABLE_UPDATED_EVENT)!.forEach(listener => listener({}));
            itemsByID.set(60, {
                isAttachment: () => true, isTopLevelItem: () => true,
                attachmentContentType: 'text/html', attachmentLinkMode: 1,
            });
            observer.notify('add', 'item', [60]);
            vi.advanceTimersByTime(2000);
            expect(publish).toHaveBeenCalledTimes(1);
            expect(publish).toHaveBeenCalledWith(TABLE_LIST_CHANGED_EVENT, {});

            // A deletion of a listed table is recognised by its id alone.
            observer.notify('delete', 'item', [2]);
            vi.advanceTimersByTime(2000);
            expect(publish).toHaveBeenCalledTimes(2);

            // A listed table's files arriving by sync: a file event only.
            expect((Zotero as any).Notifier.registerObserver.mock.calls[0][1]).toContain('file');
            observer.notify('download', 'file', [4]);
            vi.advanceTimersByTime(2000);
            expect(publish).toHaveBeenCalledTimes(3);

            library.dispose();
            expect((Zotero as any).Notifier.unregisterObserver).toHaveBeenCalledWith('observer');
            expect(runtimeListeners.get(TABLE_UPDATED_EVENT)?.size ?? 0).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});
