import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { logger } from '@beaver/agent-core/platform/logger';
import { getTablesApi, TABLE_LIST_CHANGED_EVENT } from '../../src/services/artifacts/tablesApi';
import type { TableListDetails, TableListEntry } from '../../src/services/artifacts/tableLibrary';
import { libraryScopeInitializedAtom, searchableLibraryIdsAtom } from '../atoms/profile';
import { tryGetWindowRuntime } from '../runtime/windowRuntime';
import { historyKindAtom, type HistoryKind } from '../atoms/historyKind';

/*
 * The table list is read in the plugin realm (`tableLibrary.ts`); this module
 * keeps this renderer's copy. One listing serves every surface of the window
 * (the home footer, the chat list, the window sidebar): it is read while at
 * least one of them is mounted and again whenever the plugin announces a
 * change. Module state is per renderer, since each window evaluates its own
 * bundle.
 */

let entries: TableListEntry[] | null = null;
let generation = 0;
const listeners = new Set<() => void>();
let unsubscribeChanges: (() => void) | null = null;

function emit(): void {
    for (const listener of [...listeners]) listener();
}

function refresh(): void {
    const api = getTablesApi();
    if (!api) return;
    const request = ++generation;
    api.library.list().then(
        (next) => {
            if (request !== generation) return;
            entries = next;
            emit();
        },
        (error: unknown) => logger(`useTableList: listing failed: ${String(error)}`, 2),
    );
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    if (listeners.size === 1) {
        const runtime = tryGetWindowRuntime();
        unsubscribeChanges = runtime
            ? Zotero.Beaver.runtime.subscribeWindow(runtime, TABLE_LIST_CHANGED_EVENT, refresh)
            : null;
        refresh();
    }
    return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        unsubscribeChanges?.();
        unsubscribeChanges = null;
        // The last listing stays as a placeholder, so a surface mounted again
        // (the home page after a chat) does not flash its no-tables header;
        // subscribing lists again at once.
        generation += 1;
    };
}

const getEntries = () => entries;

/**
 * The user's tables in searchable libraries, most recently changed first, or
 * null until the first listing arrives. Re-read when the library scope
 * changes, since excluded libraries are left out.
 */
export function useTableList(): TableListEntry[] | null {
    const list = useSyncExternalStore(subscribe, getEntries);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const scopeReady = useAtomValue(libraryScopeInitializedAtom);
    // Subscribing lists once; a later scope change lists again.
    const mounted = useRef(false);
    useEffect(() => {
        if (mounted.current) refresh();
        mounted.current = true;
    }, [searchableLibraryIds, scopeReady]);
    // An exclusion applies at once, before the new listing arrives.
    return useMemo(() => inScope(list, searchableLibraryIds), [list, searchableLibraryIds]);
}

/** The tables of searchable libraries; a listing may predate an exclusion. */
function inScope(tables: TableListEntry[] | null, searchableLibraryIds: readonly number[]): TableListEntry[] | null {
    if (!tables || tables.every(table => searchableLibraryIds.includes(table.libraryID))) return tables;
    return tables.filter(table => searchableLibraryIds.includes(table.libraryID));
}

/**
 * The listing, and which history kind a surface shows: the user's last choice,
 * but chats for a user without tables (and until the listing has loaded).
 */
export function useHistoryKind(): {
    tables: TableListEntry[] | null;
    hasTables: boolean;
    kind: HistoryKind;
    setKind: (kind: HistoryKind) => void;
} {
    const tables = useTableList();
    const hasTables = !!tables && tables.length > 0;
    const storedKind = useAtomValue(historyKindAtom);
    const setKind = useSetAtom(historyKindAtom);
    return { tables, hasTables, kind: hasTables ? storedKind : 'chats', setKind };
}

/**
 * The listed tables with a row about one of `keys` in `libraryId`, or null
 * while they are looked up. Pass null to look up nothing. The first lookup
 * reads every table once; later ones, on a new listing, re-read only tables
 * that changed. Until a new answer arrives the previous one for the same
 * lookup is kept.
 */
export function useTablesForItem(lookup: { libraryId: number; keys: readonly string[] } | null): TableListEntry[] | null {
    const list = useTableList();
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const lookupKey = lookup ? `${lookup.libraryId}:${lookup.keys.join(',')}` : null;
    const [result, setResult] = useState<{ key: string; tables: TableListEntry[] } | null>(null);
    useEffect(() => {
        const api = getTablesApi();
        if (!lookup || !lookupKey || !api || !list) return;
        let active = true;
        api.library.tablesForItem(lookup.libraryId, lookup.keys, list).then(
            (tables) => { if (active) setResult({ key: lookupKey, tables }); },
            (error: unknown) => {
                logger(`useTablesForItem: lookup failed: ${String(error)}`, 2);
                if (active) setResult({ key: lookupKey, tables: [] });
            },
        );
        return () => { active = false; };
        // `lookup` is identified by `lookupKey`; a new listing may change the answer.
    }, [lookupKey, list]);
    return lookupKey && result?.key === lookupKey ? inScope(result.tables, searchableLibraryIds) : null;
}

/**
 * A listed table's details, or null while they are read or while `enabled` is
 * false (a row not yet scrolled into view). Read again when the table's file
 * changes; a table whose file is not on this device is unavailable without a
 * read.
 */
export function useTableDetails(entry: TableListEntry, enabled = true): TableListDetails | null {
    const [details, setDetails] = useState<{ id: string; value: TableListDetails } | null>(null);
    const id = `${entry.libraryID}/${entry.key}`;
    useEffect(() => {
        const api = getTablesApi();
        if (!api || !enabled) return;
        let active = true;
        api.library.details(entry).then(
            (value) => { if (active) setDetails({ id, value }); },
            () => { if (active) setDetails({ id, value: { available: false } }); },
        );
        return () => { active = false; };
        // `entry` is identified by its table and file version.
    }, [id, entry.fileModified, enabled]);
    // The last details of this table stay while a changed file is read.
    return details?.id === id ? details.value : null;
}

/** Tables whose title contains the query, ignoring case. */
export function filterTablesByTitle(tables: TableListEntry[], query: string): TableListEntry[] {
    const needle = query.trim().toLocaleLowerCase();
    return needle ? tables.filter(table => table.title.toLocaleLowerCase().includes(needle)) : tables;
}

/**
 * What a history list (the chat list overlay, the window sidebar) shows.
 *
 * Browsing, it shows the kind the user chose. A search or an item filter
 * narrows the list, and then it shows both kinds with neither tab selected;
 * a tab narrows the results to its kind, and clicking it again shows both.
 * Narrowing results is not remembered: only a tab picked while browsing is.
 * Without tables there is only the chats list.
 *
 * `initialResultKind` narrows the first results to one kind, for a list
 * opened on one kind's results (the home footer's "View All" for a paper's
 * tables).
 */
export function useHistoryListMode(
    narrowed: boolean,
    { tables, hasTables, kind, setKind }: ReturnType<typeof useHistoryKind>,
    initialResultKind: HistoryKind | null = null,
) {
    const [resultKind, setResultKind] = useState<HistoryKind | null>(initialResultKind);
    // Each new search or filter starts on both kinds.
    useEffect(() => { if (!narrowed) setResultKind(null); }, [narrowed]);
    const combined = hasTables && narrowed;
    const tabKind: HistoryKind | null = combined ? resultKind : kind;
    const selectTab = (next: HistoryKind) => {
        if (combined) setResultKind(previous => (previous === next ? null : next));
        else setKind(next);
    };
    return {
        tables,
        hasTables,
        /** Browsing kind, for what loads while not narrowed. */
        kind,
        /** Whether chats and tables are listed together (a search or filter, with tables). */
        combined,
        tabKind,
        selectTab,
        showChats: combined ? resultKind !== 'tables' : kind === 'chats',
        showTables: combined ? resultKind !== 'chats' : kind === 'tables',
    };
}
