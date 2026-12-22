/**
 * The user's stored tables as a list: what the home footer, the history list
 * and the separate window's sidebar show, and which tables a paper is a row in.
 *
 * Owned by the plugin realm and published on `Zotero.__beaverTables.library`,
 * so every window shares one cache and one Notifier observer. Compiled into
 * the esbuild bundle: it imports `tableItemIdentity`, never `tableItem` or
 * `tableStore` (see the header of `tableItemIdentity.ts`).
 *
 * ## Cost
 *
 * - **Listing** is one SQL query (no item is loaded) plus one `stat` of each
 *   table's `table.json`. A table write that leaves the attachment's sync
 *   state as it was does not save the item, so `dateModified` alone would
 *   miss most edits; the file's modification time catches them.
 * - **Details** (item count, the chat that made it) read
 *   `table.json`, so callers ask only for the tables they show. A read is
 *   cached by the file's modification time.
 * - **Paper → tables** reads every table once, through the same cache, and
 *   after that only the tables whose file changed. Nothing here starts a
 *   download: a table whose files are not on this device has no details and
 *   no rows.
 *
 * Only tables in searchable libraries are listed: excluded libraries are left
 * out, and nothing is listed before the library scope has loaded.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { TableSpec } from '@beaver/agent-core/layouts/table';
import { resolveLibraryRef, resolveObjectId } from '../../utils/libraryIdentity';
import { getSystemTimers } from '../../utils/systemTimers';
import {
    TABLE_FILE_NAME,
    TABLE_TAG,
    TABLE_UPDATED_EVENT,
    hasTableShape,
    parseTableFile,
    readTableHistory,
    tableAttachmentSql,
} from './tableItemIdentity';
import { TABLE_LIST_CHANGED_EVENT } from './tablesApi';

/** How long a burst of changes (a fill's commits, a sync) waits before one announcement. */
const CHANGE_DEBOUNCE_MS = 800;

/** How many `stat` calls a listing runs at once. */
const STAT_BATCH = 32;

/** One table in the list. */
export interface TableListEntry {
    libraryID: number;
    key: string;
    itemID: number;
    title: string;
    /** Last change, in ms: the later of the item's `dateModified` and `table.json`'s modification time. */
    modified: number;
    /** `table.json`'s modification time, or null when the file is not on this device. */
    fileModified: number | null;
}

/** What a row shows beside the title; read from `table.json`. */
export type TableListDetails =
    | {
          available: true;
          /** Rows: one per paper. */
          rows: number;
          /** The chat that created the table, when one did. */
          threadId: string | null;
      }
    /** `table.json` is not on this device, or cannot be read. */
    | { available: false };

/** The list API the renderers reach through `getTablesApi().library`. */
export interface TableLibraryApi {
    /** Tables in searchable libraries, most recently changed first. */
    list(): Promise<TableListEntry[]>;
    /** A listed table's item count and creating chat. */
    details(entry: TableListEntry): Promise<TableListDetails>;
    /**
     * The tables of `tables` (a listing) with a row about one of `keys` (an
     * item or its attachment) in `libraryID`, in the listing's order. Empty
     * when the library is not searchable.
     */
    tablesForItem(libraryID: number, keys: readonly string[], tables: readonly TableListEntry[]): Promise<TableListEntry[]>;
}

// ---------------------------------------------------------------------------
// Pure parts
// ---------------------------------------------------------------------------

/**
 * The listing query for `libraryCount` libraries: top-level table snapshots
 * carrying the table tag, out of the trash. Parameters: the library ids,
 * then the tag. Columns: itemID, libraryID, key, dateModified, title.
 */
export function tableListSql(libraryCount: number): string {
    const placeholders = new Array(libraryCount).fill('?').join(', ');
    return `SELECT I.itemID, I.libraryID, I.key, I.dateModified,
            (SELECT V.value FROM itemData D
                JOIN fields F ON F.fieldID = D.fieldID
                JOIN itemDataValues V ON V.valueID = D.valueID
                WHERE D.itemID = I.itemID AND F.fieldName = 'title') AS title
        FROM items I
        JOIN itemAttachments IA ON IA.itemID = I.itemID
        WHERE I.libraryID IN (${placeholders})
            AND NOT EXISTS (SELECT 1 FROM deletedItems DI WHERE DI.itemID = I.itemID)
            AND EXISTS (SELECT 1 FROM itemTags IT JOIN tags T ON T.tagID = IT.tagID
                WHERE IT.itemID = I.itemID AND T.name = ?)
            AND ${tableAttachmentSql('IA')}
        ORDER BY I.dateModified DESC`;
}

/** `<libraryID>/<key>`: how the index names an item. */
export function itemIndexKey(libraryID: number, key: string): string {
    return `${libraryID}/${key}`;
}

/**
 * The items a table's rows are about, as {@link itemIndexKey}s: each row's
 * library item and the documents it is filled from. External rows have no
 * library item; a reference to a library not on this device is skipped.
 */
export function tableRowItemKeys(spec: TableSpec): string[] {
    const keys = new Set<string>();
    for (const row of spec.rows) {
        if (row.ref?.kind === 'item') {
            const libraryID = resolveLibraryRef(row.ref);
            if (libraryID && libraryID > 0) keys.add(itemIndexKey(libraryID, row.ref.zotero_key));
        }
        for (const document of row.documents ?? []) {
            const ref = resolveObjectId(document);
            if (ref && ref.library_id > 0) keys.add(itemIndexKey(ref.library_id, ref.zotero_key));
        }
    }
    return [...keys];
}

/** Newest first; ties by title, so the order is stable. */
export function compareTableEntries(a: TableListEntry, b: TableListEntry): number {
    return b.modified - a.modified || a.title.localeCompare(b.title);
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

interface TableRead {
    details: TableListDetails;
    items: string[];
}

interface CachedTable {
    /** The `fileModified` the read is of. */
    stamp: number;
    /** The read, shared by every caller that asks while it runs. */
    read: Promise<TableRead>;
}

const UNAVAILABLE: TableRead = { details: { available: false }, items: [] };

/** `Zotero.Date.sqlToDate` for a stored UTC timestamp, in ms; 0 when unreadable. */
function sqlDateMs(value: unknown): number {
    if (typeof value !== 'string' || !value) return 0;
    const date = Zotero.Date.sqlToDate(value, true);
    return date ? date.getTime() : 0;
}

function storageFilePath(libraryID: number, key: string): string | null {
    try {
        return PathUtils.join(Zotero.Attachments.getStorageDirectoryByLibraryAndKey(libraryID, key).path, TABLE_FILE_NAME);
    } catch {
        return null;
    }
}

async function fileModified(libraryID: number, key: string): Promise<number | null> {
    const path = storageFilePath(libraryID, key);
    if (!path) return null;
    try {
        const info = await IOUtils.stat(path);
        return info.type === 'regular' && typeof info.lastModified === 'number' ? info.lastModified : null;
    } catch {
        // NotFoundError: the files have not arrived on this device.
        return null;
    }
}

/** Libraries whose tables may be listed: none before the scope has loaded. */
function searchableLibraryIds(): number[] {
    const beaver = Zotero.Beaver;
    if (!beaver?.libraryScopeInitialized) return [];
    return [...(beaver.searchableLibraryIds ?? [])];
}

/**
 * Whether a Notifier event on these items could change the list: one of them
 * was listed, or has a table's shape (checked on primary data only, which
 * Zotero keeps loaded, so a sync's burst of events costs a lookup each).
 */
function touchesTables(event: string, ids: readonly (number | string)[], known: ReadonlySet<number>): boolean {
    for (const id of ids) {
        if (typeof id !== 'number') continue;
        if (known.has(id)) return true;
        if (event === 'delete') continue;
        try {
            const item = Zotero.Items.get(id) as Zotero.Item | false;
            if (item && hasTableShape(item)) return true;
        } catch {
            // Not loaded: not one this device listed.
        }
    }
    return false;
}

export class TableLibrary implements TableLibraryApi {
    private cache = new Map<string, CachedTable>();
    /** Item ids of the last listing, so a deletion of one is noticed. */
    private known = new Set<number>();
    private observerID: string | null = null;
    private unsubscribeUpdates: (() => void) | null = null;
    private timer: ReturnType<typeof setTimeout> | null = null;
    private disposed = false;

    /** Watches for changes to tables and announces them, debounced. */
    start(): void {
        if (this.observerID || this.disposed) return;
        this.observerID = Zotero.Notifier.registerObserver(
            {
                notify: (event: string, _type: string, ids: (number | string)[]) => {
                    if (touchesTables(event, ids, this.known)) this.changed();
                },
            },
            // A file download (a table's files arriving by sync) is a `file`
            // event; Zotero sends no item event for it.
            ['item', 'file'],
            'beaver-table-library',
        );
        // A store write that did not save the item (see the header) still announces itself.
        this.unsubscribeUpdates = Zotero.Beaver?.runtime?.subscribe(TABLE_UPDATED_EVENT, () => this.changed()) ?? null;
    }

    dispose(): void {
        this.disposed = true;
        if (this.observerID) Zotero.Notifier.unregisterObserver(this.observerID);
        this.observerID = null;
        this.unsubscribeUpdates?.();
        this.unsubscribeUpdates = null;
        if (this.timer) getSystemTimers().clearTimeout(this.timer);
        this.timer = null;
        this.cache.clear();
        this.known.clear();
    }

    private changed(): void {
        if (this.disposed || this.timer) return;
        this.timer = getSystemTimers().setTimeout(() => {
            this.timer = null;
            if (!this.disposed) Zotero.Beaver?.runtime?.publish(TABLE_LIST_CHANGED_EVENT, {});
        }, CHANGE_DEBOUNCE_MS);
    }

    async list(): Promise<TableListEntry[]> {
        const libraryIDs = searchableLibraryIds();
        if (!libraryIDs.length) return [];
        const rows: Array<Omit<TableListEntry, 'fileModified'>> = [];
        await Zotero.DB.queryAsync(tableListSql(libraryIDs.length), [...libraryIDs, TABLE_TAG], {
            onRow: (row: any) => {
                rows.push({
                    itemID: row.getResultByIndex(0),
                    libraryID: row.getResultByIndex(1),
                    key: row.getResultByIndex(2),
                    // The item's save; the file's write is folded in below.
                    modified: sqlDateMs(row.getResultByIndex(3)),
                    title: String(row.getResultByIndex(4) || '') || 'Untitled table',
                });
            },
        });
        const entries: TableListEntry[] = [];
        for (let start = 0; start < rows.length; start += STAT_BATCH) {
            entries.push(...await Promise.all(rows.slice(start, start + STAT_BATCH).map(async (row) => {
                const stamp = await fileModified(row.libraryID, row.key);
                return { ...row, fileModified: stamp, modified: Math.max(row.modified, stamp ?? 0) };
            })));
        }
        this.known = new Set(entries.map((entry) => entry.itemID));
        // Tables no longer listed leave the cache.
        const listed = new Set(entries.map((entry) => itemIndexKey(entry.libraryID, entry.key)));
        for (const key of this.cache.keys()) if (!listed.has(key)) this.cache.delete(key);
        return entries.sort(compareTableEntries);
    }

    async details(entry: TableListEntry): Promise<TableListDetails> {
        return (await this.read(entry)).details;
    }

    async tablesForItem(libraryID: number, keys: readonly string[], tables: readonly TableListEntry[]): Promise<TableListEntry[]> {
        const searchable = new Set(searchableLibraryIds());
        if (!keys.length || !searchable.has(libraryID)) return [];
        const wanted = new Set(keys.map((key) => itemIndexKey(libraryID, key)));
        const matches: TableListEntry[] = [];
        // One table at a time: a first build reads every table, and a parse
        // of a large one is main-thread work that should not pile up. The
        // scope is checked again, as it may have narrowed since the listing.
        for (const entry of tables) {
            if (this.disposed) return [];
            if (!searchable.has(entry.libraryID)) continue;
            const { items } = await this.read(entry);
            if (items.some((key) => wanted.has(key))) matches.push(entry);
        }
        return matches;
    }

    /** The read of a table at its listed file version, made once per version. */
    private read(entry: TableListEntry): Promise<TableRead> {
        const id = itemIndexKey(entry.libraryID, entry.key);
        const stamp = entry.fileModified ?? -1;
        const cached = this.cache.get(id);
        if (cached?.stamp === stamp) return cached.read;
        // Nothing is read for a table whose file is not on this device.
        const read = entry.fileModified === null ? Promise.resolve(UNAVAILABLE) : readTableEntry(entry);
        if (!this.disposed) this.cache.set(id, { stamp, read });
        return read;
    }
}

/** Reads one table's details and row items from `table.json` (and, for an older table, its log). */
async function readTableEntry(entry: TableListEntry): Promise<TableRead> {
    const path = storageFilePath(entry.libraryID, entry.key);
    if (!path) return UNAVAILABLE;
    try {
        const item = await Zotero.Items.getAsync(entry.itemID) as Zotero.Item | false;
        if (!item) return UNAVAILABLE;
        const read = parseTableFile(item, await IOUtils.readUTF8(path));
        if (!read.ok) return UNAVAILABLE;
        const { spec, file } = read;
        let threadId = file.creation?.meta?.thread_id ?? null;
        // A table made without a creation marker records its chat in the version log.
        if (!threadId && !file.creation) {
            threadId = (await readTableHistory(item)).versions.find((version) => version.creation)?.thread_id ?? null;
        }
        return {
            details: {
                available: true,
                rows: spec.rows.length,
                threadId,
            },
            items: tableRowItemKeys(spec),
        };
    } catch (error) {
        logger(`tableLibrary: could not read ${entry.key}: ${String(error)}`, 2);
        return UNAVAILABLE;
    }
}
