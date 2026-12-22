// @vitest-environment jsdom
/**
 * `updateReaderAttachmentAtom` is the choke point for the reader attachment
 * that Beaver treats as live chat context (input chip, prompt variables,
 * `application_state`). An attachment in a library the user excluded from
 * Beaver must never enter it — and must not even be read out of Zotero.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, atom, createStore } from 'jotai';

// The real module's import chain reaches Supabase and Zotero APIs at load
// time; stub those out.
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: { auth: { getSession: vi.fn() } },
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

vi.mock('../../../src/utils/zoteroUtils', () => ({
    getZoteroUserIdentifier: vi.fn(() => ({ userID: undefined, localUserKey: 'test' })),
}));

vi.mock('../../../src/utils/prefs', () => ({
    getPref: vi.fn(() => true),
    setPref: vi.fn(),
}));

// Spy on the excluded-library notice so tests can assert the user is told why
// the open file did not become context.
const { excludedLibraryPopupMock, removePopupMock, popupMock } = vi.hoisted(() => ({
    excludedLibraryPopupMock: vi.fn(),
    removePopupMock: vi.fn(),
    popupMock: vi.fn(),
}));

// The real module pulls in popup UI, validation, and reader utils. Mock the
// pieces the reader-attachment path touches; keep everything else real.
vi.mock('../../../react/utils/popupMessageUtils', async () => {
    const { atom: jotaiAtom } = await import('jotai');
    return {
        addPopupMessageAtom: jotaiAtom(null, (_get, _set, message) => popupMock(message)),
        addRegularItemPopupAtom: jotaiAtom(null, () => undefined),
        addRegularItemsSummaryPopupAtom: jotaiAtom(null, () => undefined),
        removePopupMessageAtom: jotaiAtom(null, (_get, _set, messageId: unknown) => {
            removePopupMock(messageId);
        }),
        addExcludedLibraryPopupAtom: jotaiAtom(null, (_get, _set, payload: unknown) => {
            excludedLibraryPopupMock(payload);
        }),
        EXCLUDED_LIBRARY_READER_POPUP_ID: 'library-excluded-reader',
        EXCLUDED_LIBRARY_SELECTION_POPUP_ID: 'library-excluded-selection',
        safeChildAttachments: vi.fn(() => []),
    };
});

// Spy on validation so tests can assert that an excluded item is never handed
// to it, not merely kept out of the atom.
const { validateItemsMock } = vi.hoisted(() => ({ validateItemsMock: vi.fn() }));

vi.mock('../../../react/atoms/itemValidation', async () => {
    const { atom: jotaiAtom } = await import('jotai');
    return {
        getItemValidationAtom: jotaiAtom(() => () => undefined),
        isHardBlockedValidation: vi.fn(() => false),
        isRejectedItemValidation: vi.fn(() => false),
        validateItemsAtom: jotaiAtom(null, (_get, _set, payload: unknown) => {
            validateItemsMock(payload);
            return Promise.resolve();
        }),
        validateRegularItemAtom: jotaiAtom(null, () => Promise.resolve()),
    };
});

vi.mock('../../../react/components/ui/popup/InvalidItemsMessageContent', () => ({
    InvalidItemsMessageContent: () => null,
}));

vi.mock('../../../react/utils/readerUtils', () => ({
    getCurrentReader: vi.fn(),
    getSelectedTextAsTextSelection: vi.fn(),
    addSelectionChangeListener: vi.fn(),
}));

// The selected Beaver tab's table, when a test selects one.
const { selectedTableTabItemIDMock } = vi.hoisted(() => ({
    selectedTableTabItemIDMock: vi.fn((): number | null => null),
}));
vi.mock('../../../src/ui/tableTabContextPane', () => ({
    selectedTableTabItemID: selectedTableTabItemIDMock,
}));
const { tableItemMock } = vi.hoisted(() => ({ tableItemMock: { isTable: false } }));
vi.mock('../../../src/services/artifacts/tableItemIdentity', async (importOriginal) => {
    const real = await importOriginal<typeof import('../../../src/services/artifacts/tableItemIdentity')>();
    return {
        ...real,
        loadTableItemFields: vi.fn(async () => undefined),
        isTableAttachment: vi.fn((item: any) => tableItemMock.isTable || real.isTableAttachment(item)),
    };
});

const SEARCHABLE_LIBRARY_ID = 1;
const EXCLUDED_LIBRARY_ID = 2;
// A library type Beaver never supports (e.g. a feed): unsearchable, but not
// something the user excluded and not something Preferences can change.
const UNSUPPORTED_LIBRARY_ID = 3;

// Stand in for the derived searchable-libraries atom so the test controls the
// exclusion scope directly.
const searchableLibraryIdsTestAtom = atom<number[]>([SEARCHABLE_LIBRARY_ID]);
// Only the libraries the user explicitly excluded — the narrower set that may
// be reported as an exclusion.
const excludedLibraryIdsTestAtom = atom<number[]>([EXCLUDED_LIBRARY_ID]);
vi.mock('../../../react/atoms/profile', () => ({
    hasAuthorizedAccessAtom: atom(true),
    isDeviceAuthorizedAtom: atom(true),
    isLibraryAccessReadyAtom: atom(true),
    searchableLibraryIdsAtom: searchableLibraryIdsTestAtom,
    excludedLibraryIdsAtom: excludedLibraryIdsTestAtom,
}));

vi.mock('../../../react/atoms/auth', () => ({ isAuthenticatedAtom: atom(true) }));
vi.mock('../../../react/atoms/ui', () => ({ isBeaverUIVisibleAtom: atom(true) }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ getContextWindow: () => window }));
vi.mock('../../../react/utils/windowNotifierObserver', () => ({ registerWindowNotifierObserver: () => vi.fn() }));
vi.mock('../../../react/utils/annotationUtils', () => ({ BeaverTemporaryAnnotations: { cleanupAll: async () => {} } }));
vi.mock('../../../react/agents/agentActions', () => ({}));
const readerStore = createStore();
vi.mock('../../../react/store', () => ({ store: readerStore }));

const {
    readerTextSelectionAtom,
    addItemToCurrentMessageItemsAtom,
    currentMessageItemsAtom,
    currentMessageCollectionsAtom,
    updateMessageCollectionsFromZoteroSelectionAtom,
    currentReaderAttachmentAtom,
    updateReaderAttachmentAtom,
    clearReaderAttachmentAtom,
} = await import('../../../react/atoms/messageComposition');

const READER_ITEM_ID = 55;

/** `loaded`: the item is already in Zotero's cache, as `Zotero.Items.get` returns it. */
function stubZotero(libraryID: number, { loaded = false }: { loaded?: boolean } = {}) {
    const item = {
        id: READER_ITEM_ID,
        key: 'ABCD1234',
        libraryID,
        isRegularItem: () => false,
        isAttachment: () => true,
        isNote: () => false,
        isAnnotation: () => false,
    };
    const getAsync = vi.fn(async () => item);
    vi.stubGlobal('Zotero', {
        Items: {
            getLibraryAndKeyFromID: vi.fn(() => ({ libraryID, key: 'ABCD1234' })),
            getAsync,
            get: vi.fn(() => (loaded ? item : false)),
        },
    });
    return { getAsync };
}

it('discards a pending reader selection on exclusion and reads fresh context when access returns', async () => {
    const { useReaderTabSelection } = await import('../../../react/hooks/useReaderTabSelection');
    const { getCurrentReader, getSelectedTextAsTextSelection, addSelectionChangeListener } = await import('../../../react/utils/readerUtils');
    const { getAsync } = stubZotero(SEARCHABLE_LIBRARY_ID);
    Zotero.Libraries = { userLibraryID: 1 } as any;
    const item = await getAsync();
    let finish!: () => void;
    getAsync.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(item); }));
    vi.mocked(getCurrentReader).mockReturnValue({
        itemID: READER_ITEM_ID, type: 'pdf', _internalReader: { _primaryView: { _iframeWindow: window } },
    } as any);
    vi.mocked(getSelectedTextAsTextSelection)
        .mockReturnValueOnce({ text: 'fresh', page: 3 });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.createElement('div'));
    function Harness() {
        useReaderTabSelection();
        return null;
    }
    try {
        await act(async () => root.render(createElement(Provider, { store: readerStore }, createElement(Harness))));
        expect(getSelectedTextAsTextSelection).not.toHaveBeenCalled();
        await act(async () => readerStore.set(searchableLibraryIdsTestAtom, []));
        await act(async () => finish());
        expect(readerStore.get(currentReaderAttachmentAtom)).toBeNull();
        expect(readerStore.get(readerTextSelectionAtom)).toBeNull();
        expect(addSelectionChangeListener).not.toHaveBeenCalled();

        await act(async () => readerStore.set(searchableLibraryIdsTestAtom, [SEARCHABLE_LIBRARY_ID]));
        expect(readerStore.get(currentReaderAttachmentAtom)).toBe(item);
        expect(getSelectedTextAsTextSelection).toHaveBeenCalledOnce();
        expect(readerStore.get(readerTextSelectionAtom)).toMatchObject({ text: 'fresh', page: 3 });
        expect(addSelectionChangeListener).toHaveBeenCalledOnce();
    } finally {
        act(() => root.unmount());
        vi.mocked(getCurrentReader).mockReset();
        vi.unstubAllGlobals();
    }
});

describe('updateReaderAttachmentAtom library exclusion', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.unstubAllGlobals();
    });

    it.each([
        ['text/html', 'Table Removed from Message'],
        ['application/pdf', 'File Removed'],
    ])('uses the correct removal label for a rejected %s attachment', async (contentType, label) => {
        stubZotero(SEARCHABLE_LIBRARY_ID);
        (Zotero as any).Attachments = { LINK_MODE_IMPORTED_URL: 1 };
        const { isRejectedItemValidation } = await import('../../../react/atoms/itemValidation');
        vi.mocked(isRejectedItemValidation).mockReturnValueOnce(true);
        const item = {
            id: 55, key: 'ABCDEFGH', libraryID: SEARCHABLE_LIBRARY_ID,
            attachmentContentType: contentType, attachmentLinkMode: 1,
            isAttachment: () => true, isTopLevelItem: () => true,
            isRegularItem: () => false, isAnnotation: () => false, isNote: () => false,
            getField: () => 'beaver://table/example', getDisplayTitle: () => 'Example',
        } as any;
        const store = createStore();
        store.set(addItemToCurrentMessageItemsAtom, item);
        await vi.waitFor(() => expect(popupMock).toHaveBeenCalledWith(expect.objectContaining({ title: `${label} "Example"` })));
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
    });

    it('stores the attachment when the reader library is searchable', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID);
        const store = createStore();

        await store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });

        expect(store.get(currentReaderAttachmentAtom)).toMatchObject({ key: 'ABCD1234' });
    });

    it('rejects the attachment without reading the item when the library is excluded', async () => {
        const { getAsync } = stubZotero(EXCLUDED_LIBRARY_ID);
        const store = createStore();
        store.set(currentReaderAttachmentAtom, { key: 'STALE123' } as any);

        await store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });

        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
        expect(getAsync).not.toHaveBeenCalled();
    });

    it('tells the user why the open file was not added when the library is excluded', async () => {
        stubZotero(EXCLUDED_LIBRARY_ID);
        const store = createStore();

        await store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });

        expect(excludedLibraryPopupMock).toHaveBeenCalledWith(
            expect.objectContaining({
                id: 'library-excluded-reader',
                libraryIDs: [EXCLUDED_LIBRARY_ID],
                expire: false,
            }),
        );
    });

    it('clears only the reader notice, leaving another funnel\'s notice alone', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID);
        const store = createStore();

        store.set(clearReaderAttachmentAtom);

        // Both funnels run as Beaver opens and share the popup list, so reader
        // teardown must not delete the selection funnel's notice.
        expect(removePopupMock).toHaveBeenCalledWith('library-excluded-reader');
        expect(removePopupMock).not.toHaveBeenCalledWith('library-excluded-selection');
    });

    it('does not warn about exclusion when the reader library is searchable', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID);
        const store = createStore();

        await store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });

        expect(excludedLibraryPopupMock).not.toHaveBeenCalled();
    });

    it('rejects the attachment from an unsupported library type', async () => {
        stubZotero(UNSUPPORTED_LIBRARY_ID);
        const store = createStore();

        await store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });

        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
    });

    it('does not blame an exclusion for an unsupported library type', async () => {
        stubZotero(UNSUPPORTED_LIBRARY_ID);
        const store = createStore();

        await store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });

        // Unsearchable but never excluded: pointing at Beaver Preferences would
        // send the user to a setting that cannot change the outcome.
        expect(excludedLibraryPopupMock).not.toHaveBeenCalled();
    });

    it('rejects the attachment while the searchable scope is still loading', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID);
        const store = createStore();
        // Fail closed: the derived atom is empty until the profile loads.
        store.set(searchableLibraryIdsTestAtom, []);

        await store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });

        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
    });

    it('does not blame an exclusion while the library-access snapshot is loading', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID);
        const store = createStore();
        // Same fail-closed empty scope, but nothing is known yet — reporting it
        // as the user's exclusion setting would be a false warning.
        store.set(searchableLibraryIdsTestAtom, []);
        store.set(excludedLibraryIdsTestAtom, []);

        await store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });

        expect(excludedLibraryPopupMock).not.toHaveBeenCalled();
    });
});

describe('updateReaderAttachmentAtom staleness', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.unstubAllGlobals();
    });

    /** Stub Zotero with an item lookup the test resolves by hand. */
    function stubZoteroWithPendingLookup(key: string) {
        let release: (() => void) | undefined;
        const pending = new Promise<void>((resolve) => { release = resolve; });
        vi.stubGlobal('Zotero', {
            Items: {
                getLibraryAndKeyFromID: vi.fn(() => ({
                    libraryID: SEARCHABLE_LIBRARY_ID,
                    key,
                })),
                getAsync: vi.fn(async () => {
                    await pending;
                    return {
                        id: READER_ITEM_ID,
                        key,
                        libraryID: SEARCHABLE_LIBRARY_ID,
                        isRegularItem: () => false,
                        isAttachment: () => true,
                        isNote: () => false,
                        isAnnotation: () => false,
                    };
                }),
            },
        });
        return { release: release! };
    }

    it('drops the attachment when the library is excluded during the lookup', async () => {
        const { release } = stubZoteroWithPendingLookup('EXCLUDEDMID');
        const store = createStore();

        const update = store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });
        // The user excludes the library in Preferences while the item loads.
        store.set(searchableLibraryIdsTestAtom, []);
        store.set(excludedLibraryIdsTestAtom, [SEARCHABLE_LIBRARY_ID]);
        release();
        await update;

        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
        expect(validateItemsMock).not.toHaveBeenCalled();
        expect(excludedLibraryPopupMock).toHaveBeenCalledWith(
            expect.objectContaining({ libraryIDs: [SEARCHABLE_LIBRARY_ID] }),
        );
    });

    it('does not repopulate the attachment after it was cleared', async () => {
        const { release } = stubZoteroWithPendingLookup('LEFTREADER');
        const store = createStore();

        const update = store.set(updateReaderAttachmentAtom, { itemID: READER_ITEM_ID });
        // The user leaves the reader while the item is still loading.
        store.set(clearReaderAttachmentAtom);
        release();
        await update;

        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
    });
});


describe('selected collection attachments', () => {
    it('uses the active pane and filters excluded and deleted collections', () => {
        const store = createStore();
        vi.stubGlobal('Zotero', {
            Libraries: { userLibraryID: 1 },
            getActiveZoteroPane: () => ({ getSelectedCollections: () => [
                { libraryID: 1, key: 'COLL0001', name: 'Selected', parentKey: 'PARENT01' },
                { libraryID: 2, key: 'COLL0002', name: 'Excluded' },
                { libraryID: 1, key: 'COLL0003', name: 'Deleted', deleted: true },
            ] }),
        });
        store.set(updateMessageCollectionsFromZoteroSelectionAtom);
        expect(store.get(currentMessageCollectionsAtom)).toEqual([{
            collection_id: 'u-COLL0001', parent_collection_id: 'u-PARENT01', library_id: 1, library_ref: 'u', zotero_key: 'COLL0001', name: 'Selected', parent_key: 'PARENT01',
        }]);
    });
    it('does not fail when the active pane is unavailable', () => {
        const store = createStore();
        vi.stubGlobal('Zotero', { getActiveZoteroPane: () => { throw new Error('No pane'); } });
        expect(() => store.set(updateMessageCollectionsFromZoteroSelectionAtom)).not.toThrow();
        expect(store.get(currentMessageCollectionsAtom)).toEqual([]);
    });
});

// Bind this suite's single-window fixture as the originating renderer.
vi.mock('../../../react/runtime/windowRuntime', async () => {
    const { singleWindowRuntimeMock } = await import('../../helpers/singleWindowRuntime');
    return singleWindowRuntimeMock();
});

const validateTableMock = vi.hoisted(() => vi.fn());
vi.mock('../../../react/types/attachments/converters', async importOriginal => ({
    ...await importOriginal<typeof import('../../../react/types/attachments/converters')>(),
    toValidatedMessageAttachment: validateTableMock,
}));

describe('updateReaderAttachmentAtom on a Beaver tab', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.unstubAllGlobals();
        selectedTableTabItemIDMock.mockReturnValue(null);
        tableItemMock.isTable = true;
        validateTableMock.mockResolvedValue({ type: 'table', reference: { kind: 'table', key: 'u-TABLE001', title: 'T' } });
    });
    afterEach(() => {
        tableItemMock.isTable = false;
    });

    it('keeps the open table as context when the context is refreshed (a new chat)', async () => {
        const { getAsync } = stubZotero(SEARCHABLE_LIBRARY_ID);
        selectedTableTabItemIDMock.mockReturnValue(READER_ITEM_ID);
        const store = createStore();

        await store.set(updateReaderAttachmentAtom);

        expect(getAsync).toHaveBeenCalledWith(READER_ITEM_ID);
        expect(store.get(currentReaderAttachmentAtom)?.id).toBe(READER_ITEM_ID);
    });

    it('does not make a table the context when it could not be sent', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID);
        selectedTableTabItemIDMock.mockReturnValue(READER_ITEM_ID);
        validateTableMock.mockRejectedValue(new Error('Table chat is not enabled in this build.'));
        const store = createStore();

        await store.set(updateReaderAttachmentAtom);

        expect(validateTableMock).toHaveBeenCalled();
        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
    });

    it('shows a loaded table at once, without waiting for its checks', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID, { loaded: true });
        selectedTableTabItemIDMock.mockReturnValue(READER_ITEM_ID);
        let finishCheck!: (value: unknown) => void;
        validateTableMock.mockReturnValue(new Promise(resolve => { finishCheck = resolve; }));
        const store = createStore();

        const update = store.set(updateReaderAttachmentAtom);
        // Set in the same update, so a tab switch never shows an empty composer.
        expect(store.get(currentReaderAttachmentAtom)?.id).toBe(READER_ITEM_ID);

        finishCheck({ type: 'table', reference: { kind: 'table', key: 'u-TABLE001', title: 'T' } });
        await update;
        expect(store.get(currentReaderAttachmentAtom)?.id).toBe(READER_ITEM_ID);
    });

    it('takes a loaded table back when it could not be sent', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID, { loaded: true });
        selectedTableTabItemIDMock.mockReturnValue(READER_ITEM_ID);
        validateTableMock.mockRejectedValue(new Error('Table chat is not enabled in this build.'));
        const store = createStore();

        await store.set(updateReaderAttachmentAtom);

        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
    });

    it('never shows a loaded table from an excluded library, even for a moment', async () => {
        stubZotero(EXCLUDED_LIBRARY_ID, { loaded: true });
        selectedTableTabItemIDMock.mockReturnValue(READER_ITEM_ID);
        const store = createStore();

        const update = store.set(updateReaderAttachmentAtom);
        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
        await update;
        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
    });

    it('clears the context when neither a reader nor a Beaver tab is selected', async () => {
        stubZotero(SEARCHABLE_LIBRARY_ID);
        const store = createStore();

        await store.set(updateReaderAttachmentAtom);

        expect(store.get(currentReaderAttachmentAtom)).toBeNull();
    });
});
