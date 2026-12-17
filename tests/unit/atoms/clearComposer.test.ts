/**
 * `clearComposerAtom` is the choke point for discarding a draft (new thread,
 * thread switch, after sending). Everything an action staged for that draft
 * must go with it: an action attaches its targets when the user picks it, so a
 * pill left waiting for insertion would surface in the next draft with nothing
 * behind it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { atom, createStore } from 'jotai';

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

vi.mock('../../../react/utils/popupMessageUtils', async () => {
    const { atom: jotaiAtom } = await import('jotai');
    return {
        addPopupMessageAtom: jotaiAtom(null, () => undefined),
        addRegularItemPopupAtom: jotaiAtom(null, () => undefined),
        addRegularItemsSummaryPopupAtom: jotaiAtom(null, () => undefined),
        removePopupMessageAtom: jotaiAtom(null, () => undefined),
        safeChildAttachments: vi.fn(() => []),
    };
});

vi.mock('../../../react/atoms/itemValidation', async () => {
    const { atom: jotaiAtom } = await import('jotai');
    return {
        getItemValidationAtom: jotaiAtom(() => () => undefined),
        isHardBlockedValidation: vi.fn(() => false),
        isRejectedItemValidation: vi.fn(() => false),
        validateItemsAtom: jotaiAtom(null, () => Promise.resolve()),
        validateRegularItemAtom: jotaiAtom(null, () => Promise.resolve()),
    };
});

vi.mock('../../../react/components/ui/popup/InvalidItemsMessageContent', () => ({
    InvalidItemsMessageContent: () => null,
}));

vi.mock('../../../react/utils/readerUtils', () => ({
    getCurrentReader: vi.fn(() => undefined),
}));

// The add path pre-filters with the real support check, which needs a fuller
// Zotero.Item than these tests build.
vi.mock('../../../src/utils/agentItemSupport', () => ({
    agentItemFilter: vi.fn(() => true),
}));

vi.mock('../../../react/atoms/profile', () => ({
    searchableLibraryIdsAtom: atom<number[]>([1]),
}));

const {
    addItemToCurrentMessageItemsAtom,
    addItemsToCurrentMessageItemsAtom,
    attachCommandTargetsAtom,
    automaticMessageCollectionsAtom,
    automaticMessageItemKeysAtom,
    clearComposerAtom,
    currentMessageCollectionsAtom,
    currentMessageViewsAtom,
    stagedCommandAttachmentsAtom,
    composerResetTokenAtom,
    currentMessageContentAtom,
    currentMessageItemsAtom,
    currentMessagePillsAtom,
    composerDraftAtom,
    messageItemDataRevisionAtom,
    pendingPillInsertsAtom,
    removeItemFromMessageAtom,
    readerActionContextAtom,
    stagedReaderActionContextAtom,
    liveQuoteAtom, attachQuoteAtom, updateLiveQuoteAtom, removeQuoteAtom,
    dismissLiveQuoteAtom, currentMessageQuotesAtom, hasComposerDraftAtom,
    readerTextSelectionAtom,
} = await import('../../../react/atoms/messageComposition');

const pill = { commandName: 'summarize', actionId: 'custom-1' };

function draftStore() {
    const store = createStore();
    store.set(currentMessageContentAtom, '/summarize draft text');
    store.set(currentMessagePillsAtom, [pill]);
    return store;
}

describe('clearComposerAtom', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('clears the text and the pills in it', () => {
        const store = draftStore();
        store.set(clearComposerAtom);
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(store.get(currentMessagePillsAtom)).toEqual([]);
    });

    it('cancels pills that were staged but not yet inserted', () => {
        // An editor claims a staged pill on a timer, so a thread switch can
        // land between staging and insertion. Their targets went with the
        // draft, so none of them may reach the next one.
        const store = draftStore();
        store.set(pendingPillInsertsAtom, [{ descriptor: pill }, { descriptor: pill }]);
        store.set(clearComposerAtom);
        expect(store.get(pendingPillInsertsAtom)).toEqual([]);
    });

    it('bumps the reset token so mounted editors learn about the clear', () => {
        const store = draftStore();
        const before = store.get(composerResetTokenAtom);
        store.set(clearComposerAtom);
        expect(store.get(composerResetTokenAtom)).toBe(before + 1);
    });

    it('bumps the reset token even when the composer is already empty', () => {
        const store = createStore();
        const before = store.get(composerResetTokenAtom);
        store.set(clearComposerAtom);
        expect(store.get(composerResetTokenAtom)).toBe(before + 1);
        expect(store.get(pendingPillInsertsAtom)).toEqual([]);
    });
});

// A Zotero key is only unique within its library, so two libraries can hold
// the same key. Attached items — including the targets an action binds — are
// identified by library and key together.
describe('attached item identity', () => {
    const item = (libraryID: number, key: string) => ({
        libraryID,
        key,
        isRegularItem: () => true,
        isAttachment: () => false,
        isNote: () => false,
        isAnnotation: () => false,
    }) as unknown as Zotero.Item;

    beforeEach(() => {
        vi.stubGlobal('Zotero', { Items: {} });
    });

    it('adds an item that shares a key with one from another library', async () => {
        const store = createStore();
        const mine = item(1, 'SAMEKEY');
        const group = item(2, 'SAMEKEY');
        await store.set(addItemsToCurrentMessageItemsAtom, [mine]);
        await store.set(addItemsToCurrentMessageItemsAtom, [group]);
        expect(store.get(currentMessageItemsAtom)).toEqual([mine, group]);
    });

    it('removes only the item from the library it was removed in', () => {
        const store = createStore();
        const mine = item(1, 'SAMEKEY');
        const group = item(2, 'SAMEKEY');
        store.set(currentMessageItemsAtom, [mine, group]);
        store.set(removeItemFromMessageAtom, group);
        expect(store.get(currentMessageItemsAtom)).toEqual([mine]);
    });
});


it('does not revive an old reader selection when its removed source is reattached', () => {
    const store = createStore();
    const source = { id: 42, libraryID: 1, key: 'SOURCE' } as any;
    store.set(currentMessageItemsAtom, [source]);
    store.set(readerActionContextAtom, { item: source });
    store.set(removeItemFromMessageAtom, source);
    store.set(currentMessageItemsAtom, [source]);
    expect(store.get(stagedReaderActionContextAtom)).toBeNull();
});


const passage = (text: string, page = 3) => ({
    type: 'quote' as const, quote_id: crypto.randomUUID(), origin: 'automatic' as const,
    text, page, content_kind: 'pdf' as const, source: { library_id: 1, library_ref: 'u', zotero_key: 'ITEMKEY1' },
});

it('pins several passages while live context follows the reader and dismisses only the current selection', () => {
    const store = createStore();
    const a = passage('same words');
    const b = passage('same words', 4);
    store.set(updateLiveQuoteAtom, a);
    expect(store.get(liveQuoteAtom)).toEqual(a);
    expect(store.get(hasComposerDraftAtom)).toBe(false);
    const manual = store.set(attachQuoteAtom, a);
    store.set(attachQuoteAtom, passage('same  words'));
    expect(store.get(hasComposerDraftAtom)).toBe(true);
    expect(store.get(liveQuoteAtom)).toBeNull();
    store.set(updateLiveQuoteAtom, b);
    expect(store.get(liveQuoteAtom)).toEqual(b);
    const second = store.set(attachQuoteAtom, b);
    expect(store.get(currentMessageQuotesAtom)).toEqual([manual, second]);
    store.set(removeQuoteAtom, second);
    store.set(updateLiveQuoteAtom, passage('same words', 4));
    expect(store.get(liveQuoteAtom)).toBeNull();
    store.set(updateLiveQuoteAtom, null);
    expect(store.get(currentMessageQuotesAtom)).toEqual([manual]);
    store.set(updateLiveQuoteAtom, b);
    expect(store.get(liveQuoteAtom)).toEqual(b);
    store.set(dismissLiveQuoteAtom);
    expect(store.get(liveQuoteAtom)).toBeNull();
    store.set(clearComposerAtom);
    expect(store.get(currentMessageQuotesAtom)).toEqual([]);
});

it('suppresses a matching passage from sent history without preventing a deliberate new quote', async () => {
    const { threadRunsAtom } = await import('@beaver/agent-core/run-state/atoms');
    const store = createStore();
    const prompt = { attachments: [passage('already sent')] };
    store.set(threadRunsAtom, [{ status: 'error', user_prompt: prompt }] as any);
    const live = passage('already sent');
    store.set(updateLiveQuoteAtom, live);
    expect(store.get(liveQuoteAtom)).toEqual(live);
    store.set(threadRunsAtom, [{ status: 'completed', user_prompt: prompt }] as any);
    expect(store.get(liveQuoteAtom)).toBeNull();
    store.set(attachQuoteAtom, live);
    expect(store.get(currentMessageQuotesAtom)).toHaveLength(1);
    store.set(updateLiveQuoteAtom, { ...live, source: { ...live.source, library_ref: 'g42' } });
    expect(store.get(liveQuoteAtom)?.text).toBe('already sent');
});

// An item from a library not opened this session carries only primary data;
// the composer loads the rest and bumps a label revision so labels pick up the
// title. Loading data is not a draft edit.
describe('attached items with unloaded data', () => {
    const loadedItems = new Set<unknown>();

    beforeEach(() => {
        loadedItems.clear();
        (globalThis as any).Zotero.Items = {
            ...(globalThis as any).Zotero.Items,
            loadDataTypes: vi.fn(async (items: unknown[]) => { items.forEach(item => loadedItems.add(item)); }),
        };
    });

    function unloadedItem(key: string) {
        const item = {
            id: 46,
            libraryID: 3,
            key,
            parentID: false,
            parentItem: null,
            getDisplayTitle: () => {
                if (loadedItems.has(item)) return 'Loaded title';
                const error = new Error("Item data not loaded and field 'title' not set");
                error.name = 'UnloadedDataException';
                throw error;
            },
        };
        return item as unknown as Zotero.Item;
    }

    it('loads the data and bumps the label revision without touching the draft', async () => {
        const store = createStore();
        const item = unloadedItem('46GA3WJK');
        store.set(currentMessageItemsAtom, [item]);
        const published = store.get(currentMessageItemsAtom);
        const draftChanged = vi.fn();
        const unsubscribe = store.sub(composerDraftAtom, draftChanged);

        await vi.waitFor(() => expect(store.get(messageItemDataRevisionAtom)).toBe(1));
        unsubscribe();

        expect(item.getDisplayTitle()).toBe('Loaded title');
        expect(store.get(currentMessageItemsAtom)).toBe(published);
        expect(draftChanged).not.toHaveBeenCalled();
    });

    it('does not bump the revision when the item was removed before loading finished', async () => {
        const store = createStore();
        const item = unloadedItem('46GA3WJK');
        store.set(currentMessageItemsAtom, [item]);
        store.set(currentMessageItemsAtom, []);

        await vi.waitFor(() => expect((globalThis as any).Zotero.Items.loadDataTypes).toHaveBeenCalled());
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(store.get(messageItemDataRevisionAtom)).toBe(0);
    });
});

// A picked action attaches what it binds and remembers what it added to the
// chat input. A pick that takes the place of earlier commands removes what
// they added and it does not use, so swapping one action for another never
// leaves the old one's targets attached, while anything the user attached, or
// the Zotero selection put there, stays.
const swapItem = (key: string) => ({
    libraryID: 1,
    key,
    isRegularItem: () => key.startsWith('PAPER'),
    isAttachment: () => !key.startsWith('PAPER'),
    isNote: () => false,
    isAnnotation: () => false,
}) as unknown as Zotero.Item;

const paper = swapItem('PAPER1');
const pdf = swapItem('PDF1');
const otherPdf = swapItem('PDF2');
const collection = (key: string) => ({ library_id: 1, zotero_key: key }) as any;
const view = (key: string) => ({ type: 'saved_search', library_ref: 'u', library_id: 1, zotero_key: key }) as any;

const keys = (items: Zotero.Item[]) => items.map(i => i.key);

/** The chat input with the paper the Zotero selection attached. */
async function selectionStore() {
    const store = createStore();
    await store.set(addItemsToCurrentMessageItemsAtom, { items: [paper], automatic: true });
    return store;
}

function pick(
    store: ReturnType<typeof createStore>,
    actionId: string,
    targets: { items?: Zotero.Item[]; collections?: any[]; views?: any[]; using?: Zotero.Item[] },
    replaces?: string[],
) {
    store.set(attachCommandTargetsAtom, {
        actionId,
        using: targets.using,
        items: targets.items ?? [],
        collections: targets.collections ?? [],
        views: targets.views ?? [],
        replaces,
    });
}

describe('attachCommandTargetsAtom', () => {
    beforeEach(() => {
        vi.stubGlobal('Zotero', { Items: {} });
    });

    it('records only what the input did not carry yet', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [paper, pdf] });
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1', 'PDF1']);
        expect(store.get(stagedCommandAttachmentsAtom).skim.items).toEqual(['1-PDF1']);
    });

    it('removes what the replaced command added and the new one does not bind', async () => {
        // A file action on a paper attaches its PDF; an items action that
        // takes its place binds the paper only.
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        pick(store, 'autotag', { items: [paper] }, ['skim']);

        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1']);
        expect(store.get(stagedCommandAttachmentsAtom)).toEqual({
            autotag: { items: [], collections: [], views: [] },
        });
    });

    it('keeps what the new command binds too, and takes it over', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        pick(store, 'skim', { items: [pdf] }, ['skim']);
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1', 'PDF1']);
        expect(store.get(stagedCommandAttachmentsAtom).skim.items).toEqual(['1-PDF1']);

        // So the next swap still removes it.
        pick(store, 'autotag', { items: [paper] }, ['skim']);
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1']);
    });

    it('keeps what the new command runs on without attaching it again', async () => {
        // Picked again from the attached items, the action binds the PDF it
        // already attached rather than attaching it a second time.
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        pick(store, 'skim', { using: [pdf] }, ['skim']);
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1', 'PDF1']);
        expect(store.get(stagedCommandAttachmentsAtom).skim.items).toEqual(['1-PDF1']);
    });

    it('keeps an item the user attached before the pick', async () => {
        const store = await selectionStore();
        await store.set(addItemsToCurrentMessageItemsAtom, [pdf]);
        pick(store, 'skim', { items: [pdf] });
        pick(store, 'autotag', { items: [paper] }, ['skim']);
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1', 'PDF1']);
    });

    it('swaps one file for another when the selection moved between picks', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        pick(store, 'skim', { items: [otherPdf] }, ['skim']);
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1', 'PDF2']);
    });

    it('keeps the selection\'s items when a pick replaces a command', async () => {
        // The chat opened with the paper selected; the user then picked an
        // action on another paper's file, and another in its place.
        const store = await selectionStore();
        pick(store, 'skim', { items: [otherPdf] });
        pick(store, 'autotag', { items: [] }, ['skim']);
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1']);
    });

    it('leaves an item the selection attached as the selection\'s when a command binds it too', async () => {
        const store = await selectionStore();
        pick(store, 'summarize', { items: [paper, otherPdf] });
        expect([...store.get(automaticMessageItemKeysAtom)]).toEqual(['1-PAPER1']);
        expect(store.get(stagedCommandAttachmentsAtom).summarize.items).toEqual(['1-PDF2']);
    });

    it('makes an item the user attaches theirs, even one a command attached first', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        await store.set(addItemsToCurrentMessageItemsAtom, [pdf]);
        expect(store.get(stagedCommandAttachmentsAtom).skim.items).toEqual([]);
    });

    it('removes nothing when it does not replace a command', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        pick(store, 'autotag', { items: [paper] });
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1', 'PDF1']);
        expect(Object.keys(store.get(stagedCommandAttachmentsAtom))).toEqual(['skim', 'autotag']);
    });

    it('removes collections and views the replaced command added', async () => {
        const store = createStore();
        pick(store, 'summarize-collection', { collections: [collection('COLL1')], views: [view('SEARCH1')] });
        pick(store, 'general', {}, ['summarize-collection']);
        expect(store.get(currentMessageCollectionsAtom)).toEqual([]);
        expect(store.get(currentMessageViewsAtom)).toEqual([]);
    });

    it('keeps a collection the Zotero selection now attaches', () => {
        const store = createStore();
        pick(store, 'summarize-collection', { collections: [collection('COLL1')] });
        store.set(automaticMessageCollectionsAtom, [collection('COLL1')]);
        pick(store, 'general', {}, ['summarize-collection']);
        expect(store.get(currentMessageCollectionsAtom)).toEqual([collection('COLL1')]);
    });

    it('is forgotten when the composer is cleared', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        store.set(clearComposerAtom);
        expect(store.get(stagedCommandAttachmentsAtom)).toEqual({});
    });

    it('keeps what a command added when the same command is added again', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        store.set(currentMessagePillsAtom, [{ commandName: 'skim', actionId: 'skim' } as any]);
        pick(store, 'skim', { items: [pdf] });
        pick(store, 'autotag', { items: [paper] }, ['skim']);
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1']);
    });

    it('does not reclaim what a deleted command added when its action is picked again', async () => {
        // The /skim pill was deleted (no pill in the input); its file stayed.
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        pick(store, 'skim', { using: [pdf] });
        expect(store.get(stagedCommandAttachmentsAtom).skim.items).toEqual([]);
    });

    it('makes an item the user adds on its own theirs, even one a command attached first', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        await store.set(addItemToCurrentMessageItemsAtom, pdf);
        expect(store.get(stagedCommandAttachmentsAtom).skim.items).toEqual([]);
    });

    it('keeps an item the user removed and attached again', async () => {
        const store = await selectionStore();
        pick(store, 'skim', { items: [pdf] });
        store.set(removeItemFromMessageAtom, pdf);
        await store.set(addItemsToCurrentMessageItemsAtom, [pdf]);
        pick(store, 'autotag', { items: [paper] }, ['skim']);
        expect(keys(store.get(currentMessageItemsAtom))).toEqual(['PAPER1', 'PDF1']);
    });
});
