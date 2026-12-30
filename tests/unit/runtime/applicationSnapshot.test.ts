import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
const mocks = vi.hoisted(() => ({ win: undefined as any, reader: undefined as any, counts: vi.fn(), specialCounts: vi.fn(), summaries: vi.fn().mockResolvedValue([]), diffCheck: vi.fn() }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ getContextWindow: () => mocks.win }));
vi.mock('../../../react/utils/readerUtils', () => ({ getCurrentReader: () => mocks.reader, getCurrentPage: () => null, getEpubReaderPage: () => null }));
vi.mock('../../../react/atoms/messageComposition', async () => {
    const { atom } = await import('jotai');
    const readerActionContextAtom = atom<any>(null);
    const currentMessageItemsAtom = atom<any[]>([]);
    return { currentReaderAttachmentAtom: atom(null), readerTextSelectionAtom: atom(null), readerActionContextAtom, currentMessageItemsAtom,
        stagedReaderActionContextAtom: atom(get => {
            const context = get(readerActionContextAtom);
            return context && get(currentMessageItemsAtom).some(item => item.id === context.item.id) ? context : null;
        }),
    };
});
vi.mock('../../../react/atoms/zoteroContext', async () => ({ currentNoteItemAtom: (await import('jotai')).atom(null) }));
vi.mock('../../../react/atoms/ui', async () => ({ isLibraryTabAtom: (await import('jotai')).atom(true) }));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    const { ProcessingMode } = await import('@beaver/agent-core/types/profile');
    return { libraryScopeInitializedAtom: atom(true), searchableLibraryIdsAtom: atom([1, 3]), excludedLibraryIdsAtom: atom([2]), processingModeAtom: atom(ProcessingMode.BACKEND) };
});
vi.mock('../../../react/atoms/embeddingIndex', async () => ({ embeddingIndexStateAtom: (await import('jotai')).atom({}) }));
vi.mock('../../../src/services/documentExtraction/attachmentSource', () => ({ isRemoteAccessAvailable: () => false }));
vi.mock('../../../src/services/database', () => ({ BeaverDB: class {} }));
vi.mock('../../../src/services/embeddingIndexer', () => ({ EmbeddingIndexer: class { shouldRunFullDiff = mocks.diffCheck; } }));
vi.mock('../../../src/services/agentDataProvider/libraryCounts', () => ({ getLibrarySummaries: mocks.summaries }));
vi.mock('../../../src/services/agentDataProvider/collectionCounts', () => ({
    getCollectionItemCounts: mocks.counts, getSubcollectionCounts: async () => new Map(),
    countsFor: () => ({ itemCount: 1, standaloneAttachmentCount: 0, standaloneNoteCount: 0 }),
}));
vi.mock('../../../src/services/agentDataProvider/specialCollectionCounts', () => ({
    getSpecialCollectionItemCounts: mocks.specialCounts,
}));
vi.mock('../../../src/utils/libraryIdentity', () => ({ libraryRefForLibraryID: () => 'u' }));
vi.mock('../../../src/services/artifacts/tableItemIdentity', () => ({ isTableAttachment: (item: any) => item?.isTable === true, tableAttachmentSql: () => '0' }));
import { buildZoteroApplicationState, buildZoteroPromptContext } from '../../../react/atoms/applicationState';

/** A main window whose selected tab is a Beaver tab on `itemID`. */
function tableTabWindow(itemID: number) {
    return { Zotero_Tabs: { selectedID: 'beaver-1', _tabs: [{ id: 'beaver-1', type: 'beaver-table', data: { itemID } }] } };
}

it('captures items, searches and collections before database awaits or a focus change', async () => {
    const originalItem = { libraryID: 1, key: 'ORIGINAL' };
    let selection = [originalItem];
    let searches = [{ libraryID: 1, key: 'SEARCH_A', name: 'A' }];
    let collections = [{ id: 1, libraryID: 1, key: 'COLL_A', name: 'A' }];
    mocks.win = { ZoteroPane: {
        getSelectedItems: () => selection,
        getSelectedLibraryID: () => 1,
        getSelectedCollections: () => collections,
        getSelectedSavedSearches: () => searches,
    } };
    vi.stubGlobal('Zotero', { Libraries: { get: () => ({ libraryID: 1, name: 'Library', editable: true }) }, getMainWindow: () => ({ ZoteroPane: {} }) });
    let finish!: (value: Map<number, any>) => void;
    mocks.counts.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const pending = buildZoteroApplicationState(createStore().get);
    selection = [{ libraryID: 1, key: 'LATER' }];
    searches = [{ libraryID: 1, key: 'SEARCH_B', name: 'B' }];
    collections = [{ id: 2, libraryID: 1, key: 'COLL_B', name: 'B' }];
    finish(new Map());
    const state = await pending;
    expect(state.library_selection?.map(item => item.zotero_key)).toEqual(['ORIGINAL']);
    expect(state.current_collections?.map(collection => collection.collection_key)).toEqual(['COLL_A']);
    expect(state.current_searches?.map(search => search.search_key)).toEqual(['SEARCH_A']);
    // Saved searches are reported by portable library only.
    expect(state.current_searches?.[0]).not.toHaveProperty('library_id');
    expect(state.current_searches?.[0].library_ref).toEqual(expect.any(String));
});

it('uses a staged annotation-action paper instead of the destination reader context', async () => {
    const { getReaderState } = await import('../../../react/atoms/applicationState');
    const { readerActionContextAtom, currentMessageItemsAtom, currentReaderAttachmentAtom } = await import('../../../react/atoms/messageComposition');
    const store = createStore();
    const source = { id: 42, libraryID: 1, key: 'SOURCE' } as any;
    store.set(currentReaderAttachmentAtom, { id: 99, libraryID: 1, key: 'DESTINATION' } as any);
    store.set(currentMessageItemsAtom, [source]);
    store.set(readerActionContextAtom, { item: source });
    expect(getReaderState(store.get, new Set([1]))).toMatchObject({ zotero_key: 'SOURCE', current_page: null });
    expect(getReaderState(store.get, new Set([2]))).toBeNull();
});

it.each(['epub', 'snapshot'] as const)('preserves staged %s reader metadata after leaving its source reader', async (contentKind) => {
    const { getReaderState } = await import('../../../react/atoms/applicationState');
    const { readerActionContextAtom, currentMessageItemsAtom } = await import('../../../react/atoms/messageComposition');
    const store = createStore();
    const source = { id: 42, libraryID: 1, key: 'SOURCE' } as any;
    mocks.reader = { itemID: 42, type: 'pdf' }; // A different live instance must not supply metadata.
    store.set(currentMessageItemsAtom, [source]);
    store.set(readerActionContextAtom, {
        item: source,
        location: { contentKind, currentPage: contentKind === 'epub' ? 8 : null },
    });
    expect(getReaderState(store.get, new Set([1]))).toMatchObject({
        zotero_key: 'SOURCE', content_kind: contentKind,
        current_page: contentKind === 'epub' ? 8 : null,
    });
});

it('keeps the viewport page without duplicating quote text in application state', async () => {
    const { getReaderState } = await import('../../../react/atoms/applicationState');
    const { readerActionContextAtom, currentMessageItemsAtom } = await import('../../../react/atoms/messageComposition');
    const store = createStore();
    const source = { id: 42, libraryID: 1, key: 'SOURCE' } as any;
    store.set(currentMessageItemsAtom, [source]);
    store.set(readerActionContextAtom, {
        item: source,
        location: { contentKind: 'pdf', currentPage: 5 },
    });
    const state = getReaderState(store.get, new Set([1]));
    expect(state?.current_page).toBe(5);
    const labelsFor = vi.fn().mockResolvedValue({ 4: 'v' });
    const app = await buildZoteroApplicationState(store.get, labelsFor);
    expect(app.reader_state).toMatchObject({ current_page: 5, printed_page_label: 'v' });
    expect(labelsFor).toHaveBeenCalledOnce();
    expect(app.reader_state).not.toHaveProperty('text_selection');
    labelsFor.mockResolvedValue(null);
    expect((await buildZoteroApplicationState(store.get, labelsFor)).reader_state).not.toHaveProperty('printed_page_label');
    expect(state).not.toHaveProperty('text_selection');
});

it('suppresses destination library and note state for a staged reader action', async () => {
    const { readerActionContextAtom, currentMessageItemsAtom } = await import('../../../react/atoms/messageComposition');
    const { currentNoteItemAtom } = await import('../../../react/atoms/zoteroContext');
    const store = createStore();
    const source = { id: 42, libraryID: 1, key: 'SOURCE' } as any;
    store.set(currentMessageItemsAtom, [source]);
    store.set(readerActionContextAtom, { item: source });
    store.set(currentNoteItemAtom, { libraryID: 1, key: 'DESTINATION', getNoteTitle: () => 'Other note' } as any);
    const state = await buildZoteroApplicationState(store.get);
    expect(state.current_view).toBe('file_reader');
    expect(state.reader_state?.zotero_key).toBe('SOURCE');
    expect(state.note_state).toBeUndefined();
    expect(state.library_selection).toBeUndefined();
    expect(state.current_collections ?? []).toEqual([]);
});

it('separates the UI, searchable library summaries and index progress from client settings', async () => {
    const { processingModeAtom } = await import('../../../react/atoms/profile');
    const { ProcessingMode } = await import('@beaver/agent-core/types/profile');
    const { embeddingIndexStateAtom } = await import('../../../react/atoms/embeddingIndex');
    mocks.win = undefined;
    vi.stubGlobal('Zotero', { locale: 'de' });
    const store = createStore();
    store.set(processingModeAtom as any, ProcessingMode.FRONTEND);
    store.set(embeddingIndexStateAtom as any, { totalItems: 4, indexedItems: 3, failedItems: 1 });
    const libraries = [{ library_id: 1 }, { library_id: 3 }];
    mocks.summaries.mockResolvedValueOnce(libraries);
    const context = await buildZoteroPromptContext(store.get);
    expect(mocks.summaries).toHaveBeenCalledWith([1, 3]);
    expect(context.application_state).toEqual({ kind: 'zotero', current_view: 'library' });
    expect(context.library_context).toEqual({
        libraries,
        indexing_status: { is_complete: false, percent_complete: 75, total_items: 4, items_pending: 1, items_failed: 1 },
    });
    expect(context.client_context.interface_language).toBe('de');
});

it('distinguishes known empty scope from loading or incomplete library snapshots', async () => {
    const { searchableLibraryIdsAtom, libraryScopeInitializedAtom } = await import('../../../react/atoms/profile');
    mocks.win = undefined;
    vi.stubGlobal('Zotero', {});
    const store = createStore();
    mocks.summaries.mockClear();
    store.set(searchableLibraryIdsAtom as any, []);
    store.set(libraryScopeInitializedAtom as any, false);
    expect((await buildZoteroPromptContext(store.get)).library_context).not.toHaveProperty('libraries');
    store.set(libraryScopeInitializedAtom as any, true);
    expect((await buildZoteroPromptContext(store.get)).library_context).toEqual({ libraries: [] });
    expect(mocks.summaries).not.toHaveBeenCalled();
    store.set(searchableLibraryIdsAtom as any, [1, 3]);
    mocks.summaries.mockResolvedValueOnce(undefined);
    expect((await buildZoteroPromptContext(store.get)).library_context).not.toHaveProperty('libraries');
});

it('uses the remaining permitted libraries for prompt context after a group disappears', async () => {
    const { processingModeAtom } = await import('../../../react/atoms/profile');
    const { ProcessingMode } = await import('@beaver/agent-core/types/profile');
    const { embeddingIndexStateAtom } = await import('../../../react/atoms/embeddingIndex');
    mocks.win = undefined;
    const store = createStore();
    store.set(processingModeAtom as any, ProcessingMode.FRONTEND);
    store.set(embeddingIndexStateAtom as any, { phase: 'incremental' });
    const { getLibrarySummaries } = await vi.importActual<typeof import('../../../src/services/agentDataProvider/libraryCounts')>(
        '../../../src/services/agentDataProvider/libraryCounts',
    );
    const allowed = { libraryID: 1, name: 'Library' };
    const excluded = { libraryID: 2, name: 'Excluded' };
    const getAll = vi.fn().mockReturnValue([allowed, excluded]);
    const queryAsync = vi.fn(async (_sql, _params, options) => options.onRow({ getResultByIndex: () => 0 }));
    vi.stubGlobal('Zotero', { Libraries: { getAll }, DB: { queryAsync } });
    mocks.summaries.mockImplementationOnce(getLibrarySummaries);
    const context = await buildZoteroPromptContext(store.get);
    expect(context.library_context).toEqual({
        libraries: [expect.objectContaining({ library_id: 1, name: 'Library' })],
        indexing_status: { is_complete: true },
    });
    expect(getAll).toHaveBeenCalledOnce();

    getAll.mockReturnValue([excluded]);
    mocks.summaries.mockImplementationOnce(getLibrarySummaries);
    expect((await buildZoteroPromptContext(store.get)).library_context).toEqual({ libraries: [] });

    getAll.mockReturnValue([allowed, { libraryID: 3, get name() { throw new Error('unavailable'); } }]);
    mocks.summaries.mockImplementationOnce(getLibrarySummaries);
    expect((await buildZoteroPromptContext(store.get)).library_context).toEqual({ indexing_status: { is_complete: true } });
});

it('skips index probes on a failed count and probes only live libraries after recovery', async () => {
    const { processingModeAtom } = await import('../../../react/atoms/profile');
    const { ProcessingMode } = await import('@beaver/agent-core/types/profile');
    const { embeddingIndexStateAtom } = await import('../../../react/atoms/embeddingIndex');
    const { getLibrarySummaries } = await vi.importActual<typeof import('../../../src/services/agentDataProvider/libraryCounts')>(
        '../../../src/services/agentDataProvider/libraryCounts',
    );
    mocks.win = undefined;
    mocks.diffCheck.mockReset().mockResolvedValue({ needsDiff: false });
    const store = createStore();
    store.set(processingModeAtom as any, ProcessingMode.FRONTEND);
    store.set(embeddingIndexStateAtom as any, { phase: 'initial', indexedItems: 0, totalItems: 0 });
    const getAll = vi.fn(() => [{ libraryID: 1, name: 'Library' }]);
    const queryAsync = vi.fn(async (_sql, _params, options) => options.onRow({ getResultByIndex: () => 0 }));
    vi.stubGlobal('Zotero', { Libraries: { getAll }, DB: { queryAsync }, Beaver: { db: {} } });
    const capture = async () => {
        mocks.summaries.mockImplementationOnce(getLibrarySummaries);
        return (await buildZoteroPromptContext(store.get)).library_context;
    };

    queryAsync.mockRejectedValueOnce(new Error('count failed'));
    expect(await capture()).toEqual({});
    expect(getAll).toHaveBeenCalledOnce();
    expect(mocks.diffCheck).not.toHaveBeenCalled();

    store.set(embeddingIndexStateAtom as any, { phase: 'initial', indexedItems: 3, totalItems: 4 });
    queryAsync.mockRejectedValueOnce(new Error('count failed'));
    expect(await capture()).toEqual({
        indexing_status: { is_complete: false, total_items: 4, items_pending: 1, percent_complete: 75 },
    });
    expect(getAll).toHaveBeenCalledTimes(2);
    expect(mocks.diffCheck).not.toHaveBeenCalled();

    expect(await capture()).toMatchObject({ libraries: [{ library_id: 1 }], indexing_status: { is_complete: true } });
    expect(getAll).toHaveBeenCalledTimes(3);
    expect(mocks.diffCheck).toHaveBeenCalledExactlyOnceWith(1);
});

it('reports the Zotero interface language when the host exposes one', async () => {
    mocks.win = undefined;
    vi.stubGlobal('Zotero', { locale: 'de', Libraries: { get: () => null } });
    expect((await buildZoteroPromptContext(createStore().get)).client_context.interface_language).toBe('de');

    vi.stubGlobal('Zotero', { Libraries: { get: () => null } });
    expect((await buildZoteroPromptContext(createStore().get)).client_context).not.toHaveProperty('interface_language');
});

it('reports the system time zone, and omits it when none can be resolved', async () => {
    mocks.win = undefined;
    vi.stubGlobal('Zotero', { Libraries: { get: () => null } });
    const spy = vi.spyOn(Intl, 'DateTimeFormat');
    const withTimeZone = (resolve: () => string | undefined) =>
        spy.mockImplementation((() => ({ resolvedOptions: () => ({ timeZone: resolve() }) })) as any);
    try {
        withTimeZone(() => 'America/New_York');
        expect((await buildZoteroPromptContext(createStore().get)).client_context.time_zone).toBe('America/New_York');

        withTimeZone(() => '');
        expect((await buildZoteroPromptContext(createStore().get)).client_context).not.toHaveProperty('time_zone');

        withTimeZone(() => { throw new RangeError('no time zone'); });
        expect((await buildZoteroPromptContext(createStore().get)).client_context).not.toHaveProperty('time_zone');
    } finally {
        spy.mockRestore();
    }
});

it('reports selected special collection rows with counts, skipping unknown views and excluded libraries', async () => {
    const row = (type: string, libraryID: number) => ({ type, ref: { libraryID } });
    mocks.specialCounts.mockImplementation(async (type: string) => (type === 'duplicates'
        ? null
        : { itemCount: type === 'trash' ? 4 : 2, standaloneAttachmentCount: 1, standaloneNoteCount: 0 }));
    mocks.win = { ZoteroPane: {
        getSelectedItems: () => [],
        getSelectedLibraryID: () => 1,
        getSelectedCollections: () => [],
        getSelectedSavedSearches: () => [],
        getCollectionTreeRows: () => [
            row('duplicates', 1),
            row('unfiled', 1),
            row('publications', 1),
            row('retracted', 1),
            row('trash', 1),
            row('recentlyRead', 1),
            row('unfiled', 2),
        ],
    } };
    vi.stubGlobal('Zotero', { Libraries: { get: () => ({ libraryID: 1, name: 'Library', editable: true }) } });
    mocks.counts.mockResolvedValue(new Map());
    const state = await buildZoteroApplicationState(createStore().get);
    const counted = (itemCount: number) => ({ item_count: itemCount, standalone_attachment_count: 1, note_count: 0 });
    expect(state.current_special_collections).toEqual([
        { type: 'duplicates', library_id: 1, library_ref: 'u' },
        { type: 'unfiled', library_id: 1, library_ref: 'u', ...counted(2) },
        { type: 'publications', library_id: 1, library_ref: 'u', ...counted(2) },
        { type: 'retracted', library_id: 1, library_ref: 'u', ...counted(2) },
        { type: 'trash', library_id: 1, library_ref: 'u', ...counted(4) },
    ]);
    expect(mocks.specialCounts).not.toHaveBeenCalledWith('unfiled', 2);
});

it('omits special collections when only regular rows are selected', async () => {
    mocks.win = { ZoteroPane: {
        getSelectedItems: () => [],
        getSelectedLibraryID: () => 1,
        getSelectedCollections: () => [],
        getSelectedSavedSearches: () => [],
        getCollectionTreeRows: () => [{ type: 'library', ref: { libraryID: 1 } }],
    } };
    vi.stubGlobal('Zotero', { Libraries: { get: () => ({ libraryID: 1, name: 'Library', editable: true }) } });
    mocks.counts.mockResolvedValue(new Map());
    expect(await buildZoteroApplicationState(createStore().get)).not.toHaveProperty('current_special_collections');
});

describe('excluded libraries', () => {
    const pane = (libraryID: number, rows: any[] = [], items: any[] = []) => ({ ZoteroPane: {
        getSelectedItems: () => items,
        getSelectedLibraryID: () => libraryID,
        getSelectedCollections: () => [],
        getSelectedSavedSearches: () => [],
        getCollectionTreeRows: () => rows,
    } });

    beforeEach(() => {
        mocks.specialCounts.mockResolvedValue({ itemCount: 2, standaloneAttachmentCount: 0, standaloneNoteCount: 0 });
        mocks.counts.mockResolvedValue(new Map());
        vi.stubGlobal('Zotero', { Libraries: { get: (id: number) => ({ libraryID: id, name: `Library ${id}`, editable: true }) } });
    });

    it('flags an excluded library in the library tab without identifying it', async () => {
        mocks.win = pane(2, [{ type: 'unfiled', ref: { libraryID: 2 } }], [{ libraryID: 2, key: 'HIDDEN01' }]);
        const state = await buildZoteroApplicationState(createStore().get);
        expect(state.current_library_excluded).toBe(true);
        expect(state).not.toHaveProperty('selection_partially_excluded');
        expect(state).not.toHaveProperty('current_library');
        expect(state).not.toHaveProperty('current_special_collections');
        expect(state).not.toHaveProperty('library_selection');
        expect(JSON.stringify(state)).not.toContain('Library 2');
    });

    it('flags a selection that reaches into an excluded library', async () => {
        mocks.win = pane(1, [{ type: 'unfiled', ref: { libraryID: 1 } }, { type: 'unfiled', ref: { libraryID: 2 } }]);
        const state = await buildZoteroApplicationState(createStore().get);
        expect(state.selection_partially_excluded).toBe(true);
        expect(state).not.toHaveProperty('current_library_excluded');
        expect(state.current_library?.library_id).toBe(1);
        expect(state.current_special_collections?.map(entry => entry.library_id)).toEqual([1]);
    });

    it('reports the allowed library when an excluded library is selected first', async () => {
        mocks.win = pane(2, [{ type: 'group', ref: { libraryID: 2 } }, { type: 'group', ref: { libraryID: 3 } }]);
        const state = await buildZoteroApplicationState(createStore().get);
        expect(state).not.toHaveProperty('current_library_excluded');
        expect(state.selection_partially_excluded).toBe(true);
        expect(state.current_library?.library_id).toBe(3);
        expect(state.current_libraries?.map(library => library.library_id)).toEqual([3]);
        expect(JSON.stringify(state)).not.toContain('Library 2');
    });

    it('lists every selected library row', async () => {
        mocks.win = pane(1, [{ type: 'library', ref: { libraryID: 1 } }, { type: 'group', ref: { libraryID: 3 } }, { type: 'unfiled', ref: { libraryID: 3 } }]);
        const state = await buildZoteroApplicationState(createStore().get);
        expect(state.current_library?.library_id).toBe(1);
        expect(state.current_libraries?.map(library => library.name)).toEqual(['Library 1', 'Library 3']);
    });

    it('flags selected items from an excluded library', async () => {
        mocks.win = pane(1, [{ type: 'library', ref: { libraryID: 1 } }], [{ libraryID: 1, key: 'SHOWN001' }, { libraryID: 2, key: 'HIDDEN01' }]);
        const state = await buildZoteroApplicationState(createStore().get);
        expect(state.selection_partially_excluded).toBe(true);
        expect(state.library_selection?.map(item => item.zotero_key)).toEqual(['SHOWN001']);
    });

    it('reports no flags for a fully accessible selection', async () => {
        mocks.win = pane(1, [{ type: 'library', ref: { libraryID: 1 } }]);
        const state = await buildZoteroApplicationState(createStore().get);
        expect(state).not.toHaveProperty('current_library_excluded');
        expect(state).not.toHaveProperty('selection_partially_excluded');
    });

    it('flags a reader tab open on an attachment in an excluded library', async () => {
        // The reader attachment atom stays empty for excluded libraries; only
        // the open reader itself identifies the attachment.
        const { isLibraryTabAtom } = await import('../../../react/atoms/ui');
        const store = createStore();
        store.set(isLibraryTabAtom as any, false);
        mocks.reader = { itemID: 7, type: 'pdf' };
        vi.stubGlobal('Zotero', {
            Libraries: { get: () => null },
            Items: { getLibraryAndKeyFromID: (id: number) => (id === 7 ? { libraryID: 2, key: 'HIDDEN01' } : false) },
        });
        const state = await buildZoteroApplicationState(store.get);
        mocks.reader = undefined;
        expect(state.current_view).toBe('file_reader');
        expect(state.current_library_excluded).toBe(true);
        expect(state).not.toHaveProperty('reader_state');
        expect(state).not.toHaveProperty('current_library');
    });

    it('flags a note tab open on a note in an excluded library', async () => {
        const { currentNoteItemAtom } = await import('../../../react/atoms/zoteroContext');
        const { isLibraryTabAtom } = await import('../../../react/atoms/ui');
        const store = createStore();
        store.set(isLibraryTabAtom as any, false);
        store.set(currentNoteItemAtom, { libraryID: 2, key: 'HIDDEN01', getNoteTitle: () => 'Secret' } as any);
        const state = await buildZoteroApplicationState(store.get);
        expect(state.current_view).toBe('note_editor');
        expect(state.current_library_excluded).toBe(true);
        expect(state).not.toHaveProperty('note_state');
        expect(JSON.stringify(state)).not.toContain('Secret');
    });
});

it('reports a table open in its Beaver tab as the open table, not a reader', async () => {
    const { currentReaderAttachmentAtom } = await import('../../../react/atoms/messageComposition');
    const { isLibraryTabAtom } = await import('../../../react/atoms/ui');
    mocks.win = tableTabWindow(7);
    mocks.reader = undefined;
    vi.stubGlobal('Zotero', {
        Libraries: { get: () => ({ libraryID: 1, name: 'My Library', editable: true, isGroup: false }) },
        Items: { getLibraryAndKeyFromID: () => ({ libraryID: 1, key: 'TABLE222' }) },
    });
    const store = createStore();
    store.set(isLibraryTabAtom, false);
    store.set(currentReaderAttachmentAtom, {
        id: 7, libraryID: 1, key: 'TABLE222', isTable: true, getField: () => 'Comparison',
    } as any);
    const state = await buildZoteroApplicationState(store.get);
    expect(state.current_view).toBe('table');
    expect(state.table_state).toEqual({ library_id: 1, zotero_key: 'TABLE222', library_ref: 'u', title: 'Comparison' });
    expect(state.reader_state).toBeUndefined();
    expect(state.current_library).toMatchObject({ library_id: 1, name: 'My Library' });
    expect(state).not.toHaveProperty('current_library_excluded');
});

it('flags a Beaver tab open on a table in an excluded library without identifying it', async () => {
    // The context atom stays empty for excluded libraries; only the selected
    // tab identifies the table.
    const { currentReaderAttachmentAtom } = await import('../../../react/atoms/messageComposition');
    const { isLibraryTabAtom } = await import('../../../react/atoms/ui');
    mocks.win = tableTabWindow(9);
    mocks.reader = undefined;
    vi.stubGlobal('Zotero', {
        Libraries: { get: () => null },
        Items: { getLibraryAndKeyFromID: (id: number) => (id === 9 ? { libraryID: 2, key: 'HIDDEN01' } : false) },
    });
    const store = createStore();
    store.set(isLibraryTabAtom, false);
    store.set(currentReaderAttachmentAtom, null);
    const state = await buildZoteroApplicationState(store.get);
    expect(state.current_view).toBe('table');
    expect(state.current_library_excluded).toBe(true);
    expect(state).not.toHaveProperty('table_state');
    expect(state).not.toHaveProperty('current_library');
    expect(JSON.stringify(state)).not.toContain('HIDDEN01');
});

it('does not report a table left in the context atom once its tab is no longer selected', async () => {
    const { currentReaderAttachmentAtom } = await import('../../../react/atoms/messageComposition');
    const { isLibraryTabAtom } = await import('../../../react/atoms/ui');
    mocks.win = tableTabWindow(11);
    mocks.reader = undefined;
    vi.stubGlobal('Zotero', {
        Libraries: { get: () => ({ libraryID: 1, name: 'My Library', editable: true, isGroup: false }) },
        Items: { getLibraryAndKeyFromID: () => ({ libraryID: 1, key: 'TABLE333' }) },
    });
    const store = createStore();
    store.set(isLibraryTabAtom, false);
    store.set(currentReaderAttachmentAtom, {
        id: 7, libraryID: 1, key: 'TABLE222', isTable: true, getField: () => 'Comparison',
    } as any);
    const state = await buildZoteroApplicationState(store.get);
    expect(state.current_view).toBe('table');
    expect(state).not.toHaveProperty('table_state');
});

