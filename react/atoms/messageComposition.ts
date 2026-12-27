import { quotePosition } from '../../src/runtime/readerSelection';
import type { ReaderActionLocation } from '../../src/runtime/readerActionLocation';
import { getContextWindow, tryGetWindowRuntime } from '../runtime/windowRuntime';
import { getSelectedCollections } from '../../src/utils/zoteroSelection';
import { collectionToReference } from '../utils/zoteroReferences';
import { atom, type Getter, type Setter } from "jotai";
import { isTableAttachment, loadTableItemFields } from '../../src/services/artifacts/tableItemIdentity';
import { selectedTableTabItemID } from '../../src/ui/tableTabContextPane';
import { toValidatedMessageAttachment } from '../types/attachments/converters';
import { truncateText } from "@beaver/agent-ui/utils/stringUtils";
import { allUserAttachmentKeysAtom, allRunsAtom } from "@beaver/agent-core/run-state/atoms";
import { createElement } from 'react';
import { logger } from "@beaver/agent-core/platform/logger";
import { addExcludedLibraryPopupAtom, addPopupMessageAtom, addRegularItemPopupAtom, addRegularItemsSummaryPopupAtom, EXCLUDED_LIBRARY_READER_POPUP_ID, EXCLUDED_LIBRARY_SELECTION_POPUP_ID, removePopupMessageAtom, safeChildAttachments } from "../utils/popupMessageUtils";
import { getItemValidationAtom, isHardBlockedValidation, isRejectedItemValidation, validateItemsAtom, validateRegularItemAtom } from './itemValidation';
import { excludedLibraryIdsAtom, searchableLibraryIdsAtom } from './profile';
import type { ItemValidationState } from './itemValidation';
import { toReadabilityInfo, summarizeRegularItemReadability, isPagesOnlyScan } from '../utils/attachmentReadabilityCopy';
import { InvalidItemsMessageContent } from '../components/ui/popup/InvalidItemsMessageContent';
import { agentItemFilter } from "../../src/utils/agentItemSupport";
import { getCurrentReader } from "../utils/readerUtils";
import { type QuoteAttachment, zoteroReferenceLookupKeys, messageAttachmentKey, type ViewAttachment } from "@beaver/agent-core/types/attachments/apiTypes";
import { ZoteroTag, CollectionReference, collectionReferenceKey } from "@beaver/agent-core/types/zotero";
import type { ExternalFileRecord } from "../../src/services/database";
import { currentNoteItemAtom } from "./zoteroContext";
import type { SlashCommandDescriptor } from "@beaver/agent-ui/composer/slashCommands";
import { libraryRefForLibraryID } from "../../src/utils/libraryIdentity";
import { hasUnloadedDisplayData, loadItemDisplayData } from "../../src/utils/zoteroDataLoading";


/**
* Current message filters
* Controls search scoping by library, collection, and tag selections.
* 
* Note: Filters are mutually exclusive - selecting a library clears collections/tags,
* selecting a collection clears libraries/tags, etc. This ensures clear, predictable
* search scoping behavior.
* 
* Empty arrays mean no filtering is applied for that dimension.
*/
export interface MessageFiltersState {
    libraryIds: number[];
    collectionIds: number[];
    tagSelections: ZoteroTag[];
}

/**
* Create default (empty) message filters
* Exported for use in tests and reset operations
*/
export const createDefaultMessageFilters = (): MessageFiltersState => ({
    libraryIds: [],
    collectionIds: [],
    tagSelections: []
});

export const currentMessageFiltersAtom = atom<MessageFiltersState>(createDefaultMessageFilters());

/**
* Reset message filters to default (empty) state
*/
export const resetMessageFiltersAtom = atom(
    null,
    (_, set) => {
        set(currentMessageFiltersAtom, createDefaultMessageFilters());
    }
);

/**
* Validate and clean up message filters
* Removes any library or collection references that no longer exist in Zotero
*/
export const validateFiltersAtom = atom((get) => {
    const filters = get(currentMessageFiltersAtom);
    
    // Validate library IDs
    const validLibraryIds = filters.libraryIds.filter(id => 
        Zotero.Libraries.exists(id)
    );
    
    // Validate collection IDs
    const validCollectionIds = filters.collectionIds.filter(id => {
        try {
            return !!Zotero.Collections.get(id);
        } catch {
            return false;
        }
    });
    
    // Tags don't need validation as they're stored as complete objects
    // If a tag is deleted, it won't match anything in searches but won't cause errors
    
    return {
        ...filters,
        libraryIds: validLibraryIds,
        collectionIds: validCollectionIds
    };
});

/**
* Current user message and sources
*/
export const draftProjectIdAtom = atom<string | null>(null);
export const currentMessageContentAtom = atom<string>('');

/**
 * The `@query` text the composer holds while its Add Sources menu searches
 * from it, or null. It is a search in progress, not part of the message: the
 * menu deletes it when an item is picked.
 */
export const composerSourceSearchTextAtom = atom<string | null>(null);

/**
* Current message items
* Items that are currently being added to the message
*/
export const automaticMessageItemKeysAtom = atom<Set<string>>(new Set<string>());
export const automaticMessageCollectionsAtom = atom<CollectionReference[]>([]);

const messageItemsAtom = atom<Zotero.Item[]>([]);

/** Drop these items from the attachments staged /commands own. */
function disownCommandItems(get: Getter, set: Setter, keys: ReadonlySet<string>) {
    if (keys.size === 0) return;
    const staged = get(stagedCommandAttachmentsAtom);
    if (!Object.values(staged).some(entry => entry.items.some(key => keys.has(key)))) return;
    set(stagedCommandAttachmentsAtom, Object.fromEntries(Object.entries(staged).map(([actionId, entry]) =>
        [actionId, { ...entry, items: entry.items.filter(key => !keys.has(key)) }])));
}

/**
 * Bumped when attached items finish loading data their labels read. Label
 * consumers subscribe to it to re-render; it is deliberately not part of the
 * draft (`readComposerDraft`), because loading data does not edit the draft.
 */
export const messageItemDataRevisionAtom = atom(0);
export const currentMessageItemsAtom = atom(
    get => get(messageItemsAtom),
    (get, set, update: Zotero.Item[] | ((previous: Zotero.Item[]) => Zotero.Item[])) => {
        const previous = get(messageItemsAtom);
        const items = typeof update === 'function' ? update(previous) : update;
        const retained = new Set(previous.filter(item => items.some(next => messageItemKey(next) === messageItemKey(item))).map(messageItemKey));
        const origins = get(automaticMessageItemKeysAtom);
        const nextOrigins = new Set([...origins].filter(key => retained.has(key)));
        if (nextOrigins.size !== origins.size) set(automaticMessageItemKeysAtom, nextOrigins);
        // An item that leaves the input is no longer a command's: attached
        // again later, it is the user's.
        disownCommandItems(get, set, new Set(previous.map(messageItemKey).filter(key => !retained.has(key))));
        set(messageItemsAtom, items);

        // Items from a library not opened this session carry only primary
        // data, so their labels render a placeholder until it is loaded.
        // Bump the revision (not the item list) once loaded so labels pick up
        // the real title without the draft reading as edited.
        const unloaded = items.filter(hasUnloadedDisplayData);
        if (unloaded.length > 0) {
            void loadItemDisplayData(unloaded).then(() => {
                const current = get(messageItemsAtom);
                if (unloaded.some(item => current.includes(item))) set(messageItemDataRevisionAtom, revision => revision + 1);
            });
        }
    },
);

/**
 * Current message collection attachments.
 * Set when a collection action is triggered (context menu, slash menu).
 * Cleared after the message is sent.
 */
/**
 * The names of the research tables the message carries: attached, or open in
 * the tab whose context it sends.
 */
export const messageTableNamesAtom = atom<string[]>((get) => {
    get(messageItemDataRevisionAtom);
    const reader = get(currentReaderAttachmentAtom);
    const candidates = reader ? [...get(currentMessageItemsAtom), reader] : get(currentMessageItemsAtom);
    const names: string[] = [];
    const seen = new Set<string>();
    for (const item of candidates) {
        const key = `${item.libraryID}-${item.key}`;
        if (seen.has(key) || !isTableAttachment(item)) continue;
        seen.add(key);
        let title = '';
        try {
            title = String(item.getField('title', false, true) || '');
        } catch {
            // Item data not loaded yet: the table reads as untitled.
        }
        names.push(title || 'Untitled');
    }
    return names;
});

export const currentMessageCollectionsAtom = atom<CollectionReference[]>([]);

/** Attach collections to the current message, keeping those it already carries. */
export const addCollectionsToCurrentMessageAtom = atom(null, (get, set, collections: CollectionReference[]) => {
    const current = get(currentMessageCollectionsAtom);
    const existingKeys = new Set(current.map(collectionReferenceKey));
    const added = collections.filter((collection) => !existingKeys.has(collectionReferenceKey(collection)));
    if (added.length > 0) set(currentMessageCollectionsAtom, [...current, ...added]);
});

/**
 * Saved searches and built-in views (Unfiled Items, …) attached to the current
 * message. Set when a collection action is picked over one, the way a selected
 * collection is attached; cleared after the message is sent.
 */
export const currentMessageViewsAtom = atom<ViewAttachment[]>([]);

/** Attach views to the current message, skipping ones it already carries. */
export const addViewsToCurrentMessageAtom = atom(null, (get, set, views: ViewAttachment[]) => {
    const current = get(currentMessageViewsAtom);
    const existing = new Set(current.map(messageAttachmentKey));
    const added = views.filter(view => !existing.has(messageAttachmentKey(view)));
    if (added.length > 0) set(currentMessageViewsAtom, [...current, ...added]);
});

/**
 * External files (files from disk, not Zotero items) attached to the current
 * message via drag-and-drop or the "Select File" menu. Kept separate from
 * currentMessageItemsAtom, which is deeply coupled to Zotero.Item. Records
 * point at copies in the Beaver-managed external-files folder; cleared after
 * the message is sent.
 */
export const currentMessageExternalFilesAtom = atom<ExternalFileRecord[]>([]);

/**
 * Add external file records to the current message (deduped by ext key).
 */
export const addExternalFilesToCurrentMessageAtom = atom(
    null,
    (get, set, records: ExternalFileRecord[]) => {
        const current = get(currentMessageExternalFilesAtom);
        const newRecords = records.filter(
            (record) => !current.some((existing) => existing.extKey === record.extKey)
        );
        if (newRecords.length === 0) return;
        set(currentMessageExternalFilesAtom, [...current, ...newRecords]);
    }
);

/**
 * Composer tokens of the attachments currently in flight, one entry per
 * operation (see `composerResetTokenAtom`). Copying and hashing a large file
 * takes long enough for the user to press Enter first, so the composer holds
 * sending while an entry matches its own token; work left over from a replaced
 * composition is discarded on completion and holds nothing meanwhile.
 */
export const pendingAttachmentTokensAtom = atom<number[]>([]);

/**
 * Remove one external file from the current message.
 */
export const removeExternalFileFromMessageAtom = atom(
    null,
    (_, set, extKey: string) => {
        set(currentMessageExternalFilesAtom, (prev) =>
            prev.filter((record) => record.extKey !== extKey)
        );
    }
);

export interface PendingPillInsert {
    descriptor: SlashCommandDescriptor;
    /** The surface where the user triggered the action, so that when several
     *  InputAreas are mounted (main-window sidebar + separate Beaver window)
     *  the pill deterministically lands in the right editor. */
    targetWindow?: Window;
    /** Text to set right after the pill, replacing anything already after it
     *  (see `stageActionPillAtom`). Absent → the pill is inserted as is. */
    argumentText?: string;
    /** Actions whose pills this one replaces: every pill of each is removed,
     *  with its text, before this pill is placed. */
    replaceActionIds?: string[];
    /** Actions whose pills this one takes the place of, keeping the text
     *  around them: the first such pill becomes this one and the others go.
     *  With none of them in the editor, the pill is inserted as usual. */
    swapActionIds?: string[];
}

/**
 * /command pills waiting to be inserted into the chat input, in the order the
 * user launched them. Written by `stageActionPillAtom` (home launcher, context
 * menu, reader toolbar) and consumed by InputArea, which owns the editor
 * handle: it inserts the head of the queue, focuses the editor, and drops that
 * entry.
 *
 * A queue rather than a single slot because an editor claims a pill on a timer:
 * a second action launched before that timer fires must not displace the first,
 * which the user has already seen take effect on their attachments.
 */
export const pendingPillInsertsAtom = atom<PendingPillInsert[]>([]);

/** Keys of the attachments one /command added to the chat input. */
export interface StagedCommandAttachments {
    items: string[];
    collections: string[];
    views: string[];
}

/**
 * What each /command staged in the chat input added to its attachments, by
 * action id: only what the input did not carry yet. When a pick takes the
 * place of earlier commands, what they added and it does not use is removed
 * (see `attachCommandTargetsAtom`). Cleared with the composer.
 */
export const stagedCommandAttachmentsAtom = atom<Record<string, StagedCommandAttachments>>({});

/**
 * The /command pills currently in the message, in document order — the shared
 * companion to `currentMessageContentAtom` (which only carries plain text).
 * The editor the user edits in pushes its pills here; other mounted editors
 * (main sidebar vs separate Beaver window) use it to rebuild real pill nodes
 * when they sync the shared content string, so pills render and submit
 * correctly from every surface.
 */
export const currentMessagePillsAtom = atom<SlashCommandDescriptor[]>([]);

/**
 * Bumped every time the composer is cleared programmatically (see
 * `clearComposerAtom`).
 *
 * A clear that lands on an already-empty composer writes the values the mounted
 * editors already hold, so nothing in their props changes and they cannot tell
 * it happened. That matters because an editor holds its text back while an IME
 * composes: without this signal, text composed just before the clear would be
 * published afterwards, restoring a draft into a thread the user has left.
 */
export const composerResetTokenAtom = atom<number>(0);

/** Capture the editable draft independently of an expanded submission prompt. */
export function readComposerDraft(get: Getter) {
    return {
        projectId: get(draftProjectIdAtom),
        content: get(currentMessageContentAtom),
        pills: get(currentMessagePillsAtom),
        readerAction: get(readerActionContextAtom),
        quotes: get(currentMessageQuotesAtom),
        items: get(currentMessageItemsAtom),
        collections: get(currentMessageCollectionsAtom),
        views: get(currentMessageViewsAtom),
        files: get(currentMessageExternalFilesAtom),
        automaticItemKeys: get(automaticMessageItemKeysAtom),
        automaticCollections: get(automaticMessageCollectionsAtom),
        pendingPills: get(pendingPillInsertsAtom),
        pendingAttachments: get(pendingAttachmentTokensAtom),
        resetToken: get(composerResetTokenAtom),
    };
}

export const composerDraftAtom = atom(readComposerDraft);

function hasPendingWork(draft: ReturnType<typeof readComposerDraft>) {
    return draft.pendingPills.length > 0 || draft.pendingAttachments.includes(draft.resetToken);
}

/** Unfinished attachments and insertions cannot yet be saved in a draft. */
export function canLeaveComposer(get: Getter, win: Window | null | undefined = tryGetWindowRuntime()?.hostWindow): boolean {
    if (!hasPendingWork(get(composerDraftAtom))) return true;
    win?.focus();
    win?.alert('Wait for the attachment or insertion to finish, then try again.');
    return false;
}

export const hasComposerDraftAtom = atom(get => {
    const draft = readComposerDraft(get);
    return !!(draft.content.trim() || draft.pills.length || hasPendingWork(draft) ||
        draft.items.some(item => !draft.automaticItemKeys.has(messageItemKey(item))) ||
        (draft.collections.length && draft.collections !== draft.automaticCollections) || draft.views.length ||
        draft.quotes.length || draft.files.length);
});

/**
 * Clear the composer's text and pills programmatically (new thread, thread
 * switch, after sending).
 *
 * Prefer this over resetting the atoms directly so mounted editors learn the
 * composer was reset even when the values themselves do not change (see
 * `composerResetTokenAtom`).
 */
export const clearComposerAtom = atom(
    null,
    (get, set) => {
        set(draftProjectIdAtom, null);
        set(removePopupMessageAtom, 'draft-sources');
        set(currentMessageContentAtom, '');
        set(currentMessageQuotesAtom, []);
        set(readerActionContextAtom, null);
        set(currentMessagePillsAtom, []);
        // Pills staged but not yet inserted belong to the draft being
        // discarded — their targets were attached to it and have just been
        // cleared, so letting an insert land would leave a /command in the next
        // draft with nothing behind it. Editors re-read this atom when their
        // claim timer fires, so emptying it cancels a claim already in flight.
        if (get(pendingPillInsertsAtom).length > 0) {
            set(pendingPillInsertsAtom, []);
        }
        set(stagedCommandAttachmentsAtom, {});
        set(composerResetTokenAtom, get(composerResetTokenAtom) + 1);
    }
);

/**
* Current reader attachment
*/
export const currentReaderAttachmentAtom = atom<Zotero.Item | null>(null);

/**
 * Check the staged items and the open reader file again. Turning OCR on or
 * off changes whether a scan is readable or pages only, and a chip shows the
 * stored result until it is checked again.
 */
export const revalidateStagedItemsAtom = atom(null, async (get, set) => {
    const reader = get(currentReaderAttachmentAtom);
    const items = get(currentMessageItemsAtom);
    const all = reader && !items.some((item) => item.id === reader.id) ? [...items, reader] : items;
    await Promise.all(all.map((item) => (item.isRegularItem()
        ? set(validateRegularItemAtom, item)
        : set(validateItemsAtom, { items: [item] })
    ).catch((error: any) => logger(`revalidateStagedItems: ${item.key}: ${error?.message ?? error}`, 2))));
    // The open file's "File Removed" notice does not expire; drop it once the file is usable.
    if (reader && !isRejectedItemValidation(reader, get(getItemValidationAtom)(reader))) {
        set(removePopupMessageAtom, reader.key);
    }
});

/*
* Current reader attachment key
*/
export const currentReaderAttachmentKeyAtom = atom<string | null>((get) => {
    const item = get(currentReaderAttachmentAtom);
    return item?.key || null;
});

/**
* Current note tab item key (note open in its own tab)
*/
export const currentNoteTabItemKeyAtom = atom<string | null>((get) => {
    const item = get(currentNoteItemAtom);
    return item?.key || null;
});

export const currentMessageQuotesAtom = atom<QuoteAttachment[]>([]);
export const readerTextSelectionAtom = atom<QuoteAttachment | null>(null);
const dismissedQuoteAtom = atom<QuoteAttachment | null>(null);

/** A routed action must not pick up a different window's existing tab context. */
export const readerActionContextAtom = atom<{
    item: Zotero.Item;
    location?: ReaderActionLocation;
    quoteId?: string;
} | null>(null);

export const stagedReaderActionContextAtom = atom((get) => {
    const context = get(readerActionContextAtom);
    if (!context) return null;
    if (context.quoteId) return get(currentMessageQuotesAtom).some(q => q.quote_id === context.quoteId) ? context : null;
    return get(currentMessageItemsAtom).some(item => item.id === context.item.id) ? context : null;
});

/** The same passage can have different whitespace in the popup, drag payload and live reader. */
export function samePassage(a: QuoteAttachment, b: QuoteAttachment): boolean {
    if (a.source.library_ref !== b.source.library_ref || a.source.zotero_key !== b.source.zotero_key
        || (a.page ?? null) !== (b.page ?? null) || a.text.trim().replace(/\s+/g, ' ') !== b.text.trim().replace(/\s+/g, ' ')) return false;
    // History may reorder JSON object keys. Compare the normalized native fields.
    return !a.position || !b.position || JSON.stringify(quotePosition(a.position)) === JSON.stringify(quotePosition(b.position));
}

export const liveQuoteAtom = atom(get => {
    const live = get(readerTextSelectionAtom);
    if (!live || get(stagedReaderActionContextAtom)) return null;
    const dismissed = get(dismissedQuoteAtom);
    if (dismissed && samePassage(live, dismissed)) return null;
    if (get(currentMessageQuotesAtom).some(q => samePassage(q, live))) return null;
    for (const run of get(allRunsAtom)) {
        // A failed or stopped local shell without model history may never
        // have reached the server. Offer the selection again in that case.
        if ((run.status === 'error' || run.status === 'canceled') && !run.model_messages?.length) continue;
        if (run.user_prompt.attachments?.some(att => att.type === 'quote' && samePassage(att, live))) return null;
    }
    return live;
});

export const dismissLiveQuoteAtom = atom(null, (get, set) => {
    set(dismissedQuoteAtom, get(readerTextSelectionAtom));
});

export const updateLiveQuoteAtom = atom(null, (get, set, quote: QuoteAttachment | null) => {
    const previous = get(readerTextSelectionAtom);
    if (previous && quote && samePassage(previous, quote)) return;
    set(dismissedQuoteAtom, null);
    set(readerTextSelectionAtom, quote);
});

export const attachQuoteAtom = atom(null, (get, set, quote: QuoteAttachment) => {
    const quotes = get(currentMessageQuotesAtom);
    const existing = quotes.find(q => samePassage(q, quote));
    if (existing) return existing;
    const attached = { ...quote, origin: 'manual' as const };
    set(currentMessageQuotesAtom, [...quotes, attached]);
    return attached;
});

export const removeQuoteAtom = atom(null, (get, set, quote: QuoteAttachment) => {
    const live = get(readerTextSelectionAtom);
    if (live && samePassage(quote, live)) set(dismissLiveQuoteAtom);
    set(currentMessageQuotesAtom, quotes => quotes.filter(q => q.quote_id !== quote.quote_id));
    if (get(readerActionContextAtom)?.quoteId === quote.quote_id) set(readerActionContextAtom, null);
});

/**
* Remove a library from the current selection
* Also removes any collections that belong to the removed library (cascading cleanup)
*/
export const removeLibraryIdAtom = atom(
    null,
    (get, set, libraryId: number) => {
        const filters = get(currentMessageFiltersAtom);
        const updatedLibraryIds = filters.libraryIds.filter(id => id !== libraryId);
        
        // Cascade: Remove collections that belong to the removed library
        const updatedCollectionIds = filters.collectionIds.filter((collectionId) => {
            try {
                const collection = Zotero.Collections.get(collectionId);
                return !collection || collection.libraryID !== libraryId;
            } catch {
                return true;
            }
        });

        set(currentMessageFiltersAtom, {
            ...filters,
            libraryIds: updatedLibraryIds,
            collectionIds: updatedCollectionIds
        });
    }
);

/**
* Remove a collection from the current selection
*/
export const removeCollectionIdAtom = atom(
    null,
    (get, set, collectionId: number) => {
        const filters = get(currentMessageFiltersAtom);
        set(currentMessageFiltersAtom, {
            ...filters,
            collectionIds: filters.collectionIds.filter(id => id !== collectionId)
        });
    }
);

/**
* Remove a tag from the current selection
*/
export const removeTagIdAtom = atom(
    null,
    (get, set, tagId: number) => {
        const filters = get(currentMessageFiltersAtom);
        set(currentMessageFiltersAtom, {
            ...filters,
            tagSelections: filters.tagSelections.filter(tag => tag.id !== tagId)
        });
    }
);

/** Identity of an attached item. A Zotero key is only unique within its
 *  library, so the library has to be part of it. */
const messageItemKey = (item: Zotero.Item): string => `${item.libraryID}-${item.key}`;

/**
* Remove item from currentMessageItemsAtom
*/
export const removeItemFromMessageAtom = atom(
    null,
    (get, set, item: Zotero.Item) => {
        const key = messageItemKey(item);
        const context = get(readerActionContextAtom);
        if (context && context.item.id === item.id && !context.quoteId) set(readerActionContextAtom, null);
        set(currentMessageItemsAtom, (prevItems) =>
            prevItems.filter((i) => messageItemKey(i) !== key)
        );
        set(removePopupMessageAtom, item.key);
    }
);

/**
 * Remove the items and collections the chat input took from the Zotero
 * selection, keeping those the user added.
 */
export const removeAutomaticAttachmentsAtom = atom(null, (get, set) => {
    const automaticItemKeys = get(automaticMessageItemKeysAtom);
    for (const item of get(currentMessageItemsAtom)) {
        if (automaticItemKeys.has(messageItemKey(item))) set(removeItemFromMessageAtom, item);
    }
    const automaticCollections = get(automaticMessageCollectionsAtom);
    if (automaticCollections.length > 0) {
        const keys = new Set(automaticCollections.map(collectionReferenceKey));
        set(currentMessageCollectionsAtom, (collections) => collections.filter((collection) => !keys.has(collectionReferenceKey(collection))));
        set(automaticMessageCollectionsAtom, []);
    }
});

/**
* Remove all editable context from the current message at once.
* Clears attached items (and their popup messages), message collections, and
* library/collection/tag filters as well as the reader text selection.
*
* Non-editable context (current reader attachment, current note tab) is left
* untouched since it is derived from the active Zotero state rather than the
* user's manual selection.
*/
export const clearMessageContextAtom = atom(
    null,
    (get, set) => {
        // Remove popup messages tied to attached items
        const items = get(currentMessageItemsAtom);
        for (const item of items) {
            set(removePopupMessageAtom, item.key);
        }
        set(currentMessageItemsAtom, []);
        set(currentMessageCollectionsAtom, []);
        set(currentMessageViewsAtom, []);
        set(currentMessageExternalFilesAtom, []);
        set(currentMessageFiltersAtom, createDefaultMessageFilters());
        set(currentMessageQuotesAtom, []);
        set(dismissLiveQuoteAtom);
        set(readerActionContextAtom, null);
    }
);

/**
* Add single item to currentMessageItemsAtom
* Validates in background and removes if rejected
*/
export const addItemToCurrentMessageItemsAtom = atom(
    null,
    async (get, set, item: Zotero.Item) => {
        set(automaticMessageItemKeysAtom, prev => new Set([...prev].filter(key => key !== messageItemKey(item))));
        disownCommandItems(get, set, new Set([messageItemKey(item)]));
        const currentItems = get(currentMessageItemsAtom);
        if(currentItems.some((i) => messageItemKey(i) === messageItemKey(item))) return;
        
        // Add immediately (optimistic)
        set(currentMessageItemsAtom, [...currentItems, item]);
        
        // Validate in background
        validateItemsInBackground(get, set, [item]);
    }
);

/**
* Add multiple items to currentMessageItemsAtom
* Validates in background and removes if rejected
*/
export const addItemsToCurrentMessageItemsAtom = atom(
    null,
    async (get, set, input: Zotero.Item[] | { items: Zotero.Item[]; automatic: true }) => {
        const items = Array.isArray(input) ? input : input.items;
        const automatic = !Array.isArray(input);
        const keys = new Set(items.map(messageItemKey));
        // An item the user attaches is theirs, even one already in the input.
        if (!automatic) {
            set(automaticMessageItemKeysAtom, previous => new Set([...previous].filter(key => !keys.has(key))));
            disownCommandItems(get, set, keys);
        }
        // Filter out already added items
        const currentItems = get(currentMessageItemsAtom);
        const currentKeys = new Set(currentItems.map(messageItemKey));
        const newItems = items.filter((i) => !currentKeys.has(messageItemKey(i)));
        
        if (newItems.length === 0) return;

        // Pre-filter items using sync filter to avoid unnecessary state change
        // (validation still runs to show error message)
        const preValidatedItems = newItems.filter((i) => agentItemFilter(i) || i.isAnnotation() || i.isNote());

        // Add items immediately (optimistic update)
        set(currentMessageItemsAtom, [...currentItems, ...preValidatedItems]);
        if (automatic) set(automaticMessageItemKeysAtom, previous => new Set([...previous, ...preValidatedItems.map(messageItemKey)]));

        // Validate items in background (non-blocking)
        // This will update itemValidationResultsAtom as validation progresses
        // SourceButton will show: spinner → checkmark/error
        validateItemsInBackground(get, set, newItems);
    }
);

/**
 * Attach the targets an action was staged with, and record what the chat input
 * did not carry yet as that action's (see `stagedCommandAttachmentsAtom`).
 *
 * With `replaces`, the action takes the place of those actions' commands: it
 * takes over what they added and it binds as well, and what they added that it
 * does not bind is removed, unless it now comes from the Zotero selection.
 * Anything else the user attached themselves stays.
 */
export const attachCommandTargetsAtom = atom(
    null,
    (get, set, payload: {
        actionId: string;
        items: Zotero.Item[];
        collections: CollectionReference[];
        views: ViewAttachment[];
        /** Attached items the action runs on without attaching them again. */
        using?: Zotero.Item[];
        replaces?: string[];
    }) => {
        const { actionId, items, collections, views, using = [], replaces = [] } = payload;
        const had = {
            items: new Set(get(currentMessageItemsAtom).map(messageItemKey)),
            collections: new Set(get(currentMessageCollectionsAtom).map(collectionReferenceKey)),
            views: new Set(get(currentMessageViewsAtom).map(messageAttachmentKey)),
        };
        const bound = {
            items: new Set([...items, ...using].map(messageItemKey)),
            collections: new Set(collections.map(collectionReferenceKey)),
            views: new Set(views.map(messageAttachmentKey)),
        };

        // Goes through the shared add path, so the targets are validated in
        // the background like any other attachment the user adds. Only new
        // items: that path makes the items it is given the user's.
        const newItems = items.filter(item => !had.items.has(messageItemKey(item)));
        if (newItems.length > 0) void set(addItemsToCurrentMessageItemsAtom, newItems);
        // Merged rather than replaced: the composer may already carry
        // collections the user attached.
        if (collections.length > 0) set(addCollectionsToCurrentMessageAtom, collections);
        if (views.length > 0) set(addViewsToCurrentMessageAtom, views);

        const staged = { ...get(stagedCommandAttachmentsAtom) };
        const replacedEntries = replaces.map(id => staged[id]).filter((entry): entry is StagedCommandAttachments => !!entry);
        for (const id of replaces) delete staged[id];
        // A second pill of the same action keeps what the first one added,
        // while that pill is still in the input: a deleted pill's record no
        // longer claims what it added.
        const staysStaged = get(currentMessagePillsAtom).some(pill => pill.actionId === actionId)
            || get(pendingPillInsertsAtom).some(insert => insert.descriptor.actionId === actionId);
        const kept = staysStaged ? staged[actionId] : undefined;
        const replaced = (kind: keyof StagedCommandAttachments) => new Set(replacedEntries.flatMap(entry => entry[kind]));
        const owned = (kind: keyof StagedCommandAttachments) => [...new Set([
            ...(kept?.[kind] ?? []),
            ...[...bound[kind]].filter(key => !had[kind].has(key)),
            ...[...replaced(kind)].filter(key => bound[kind].has(key)),
        ])];
        staged[actionId] = { items: owned('items'), collections: owned('collections'), views: owned('views') };
        set(stagedCommandAttachmentsAtom, staged);

        const dropped = (kind: keyof StagedCommandAttachments) =>
            [...replaced(kind)].filter(key => !bound[kind].has(key));
        set(removeCommandAttachmentsAtom, { items: dropped('items'), collections: dropped('collections'), views: dropped('views') });
    },
);

/**
 * Remove attachments a /command added (see `StagedCommandAttachments`), except
 * those that now come from the Zotero selection.
 */
const removeCommandAttachmentsAtom = atom(null, (get, set, keys: StagedCommandAttachments) => {
    const automatic = get(automaticMessageItemKeysAtom);
    const removedItems = new Set(keys.items.filter(key => !automatic.has(key)));
    if (removedItems.size > 0) {
        for (const item of get(currentMessageItemsAtom)) {
            if (removedItems.has(messageItemKey(item))) set(removeItemFromMessageAtom, item);
        }
    }
    const droppedCollections = new Set(keys.collections);
    if (droppedCollections.size > 0) {
        const automaticCollections = new Set(get(automaticMessageCollectionsAtom).map(collectionReferenceKey));
        set(currentMessageCollectionsAtom, current => current.filter(collection => {
            const key = collectionReferenceKey(collection);
            return !droppedCollections.has(key) || automaticCollections.has(key);
        }));
    }
    const droppedViews = new Set(keys.views);
    if (droppedViews.size > 0) {
        set(currentMessageViewsAtom, current => current.filter(view => !droppedViews.has(messageAttachmentKey(view))));
    }
});

/**
 * Take back what an action's /command added to the chat input's attachments,
 * for a command the user backs out of. Attachments the user added stay.
 */
export const detachCommandTargetsAtom = atom(null, (get, set, actionId: string) => {
    const staged = get(stagedCommandAttachmentsAtom);
    const entry = staged[actionId];
    if (!entry) return;
    const rest = { ...staged };
    delete rest[actionId];
    set(stagedCommandAttachmentsAtom, rest);
    set(removeCommandAttachmentsAtom, entry);
});

/**
 * Whether to warn that a freshly added regular item has unreadable attachments.
 *
 * The item itself remains usable when at least one attachment is readable, but
 * the popup still surfaces any completed attachment-level issue.
 */
function shouldShowRegularItemAddedPopup(
    item: Zotero.Item,
    getValidation: (item: Zotero.Item) => ItemValidationState | undefined,
): boolean {
    const attachments = safeChildAttachments(item);
    if (attachments.length === 0) return false;

    // A scan whose pages can still be viewed is not an issue worth a toast; its chip says why.
    const infos = attachments
        .map((attachment) => toReadabilityInfo(getValidation(attachment)))
        .filter((info) => !isPagesOnlyScan(info));
    const summary = summarizeRegularItemReadability(infos);
    return Boolean(summary.label);
}

/**
 * Validate items in background and remove rejected ones
 * This runs asynchronously without blocking the UI
 * 
 * Uses batch validation for regular items (validates item + all attachments together)
 * and individual validation for standalone attachments and annotations.
 * 
 * Uses the local validation path for all item types.
 */
async function validateItemsInBackground(
    get: any,
    set: any,
    items: Zotero.Item[],
    // Tab-context items (the open reader attachment / note tab) stay on screen
    // for as long as the tab is open, so their invalid popup should not auto-expire.
    isTabContext: boolean = false
) {
    // Read through the derived atom on every call. Capturing its returned
    // function here would capture the validation-results Map from before the
    // async work below and make the post-validation popup decision use stale
    // attachment states.
    const getValidation = (item: Zotero.Item): ItemValidationState | undefined =>
        get(getItemValidationAtom)(item);
    logger(`validateItemsInBackground: Validating ${items.length} items`, 3);
    
    try {
        // Separate regular items from standalone attachments, annotations, and notes
        const regularItems = items.filter((item) => item.isRegularItem());
        const attachments = items.filter((item) => item.isAttachment());
        const annotations = items.filter((item) => item.isAnnotation());
        const notes = items.filter((item) => item.isNote());
        
        // Validate regular items with their attachments.
        const regularItemValidationPromises = regularItems.map((item) => 
            set(validateRegularItemAtom, item).catch((error: any) => {
                logger(`Batch validation failed for regular item ${item.key}: ${error.message}`, 2);
                return null;
            })
        );
        
        // Validate standalone attachments individually.
        const attachmentValidationPromises = attachments.map((item) =>
            set(validateItemsAtom, {
                items: [item]
            }).catch((error: any) => {
                logger(`Validation failed for standalone attachment ${item.key}: ${error.message}`, 2);
                return null;
            })
        );
        
        // Validate annotations themselves first, then their parent attachments.
        const annotationValidationPromises = annotations.map((item) => {
            logger(`validateItemsInBackground: Validating annotation ${item.libraryID}-${item.key}`, 3);
            return set(validateItemsAtom, {
                items: [item]
            }).catch((error: any) => {
                logger(`Validation failed for annotation ${item.key}: ${error.message}`, 2);
                return null;
            });
        });

        const noteValidationPromises = notes.map((item) => {
            logger(`validateItemsInBackground: Validating note ${item.libraryID}-${item.key}`, 3);
            return set(validateItemsAtom, {
                items: [item]
            }).catch((error: any) => {
                logger(`Validation failed for note ${item.key}: ${error.message}`, 2);
                return null;
            });
        });

        // Validate parent items of annotations.
        const parentItems = annotations
            .map((item) => item.parentItem ?? null)
            .filter((item): item is Zotero.Item => item !== null);

        const parentItemValidationPromises = parentItems.map((item) =>
            set(validateItemsAtom, {
                items: [item]
            }).catch((error: any) => {
                logger(`Validation failed for parent item ${item.key}: ${error.message}`, 2);
                return null;
            })
        );

        // Wait for all validations to complete
        await Promise.all([
            ...regularItemValidationPromises,
            ...attachmentValidationPromises,
            ...annotationValidationPromises,
            ...noteValidationPromises,
            ...parentItemValidationPromises
        ]);
        
        // Remove rejected items from currentMessageItemsAtom.
        const rejectedItems = items
            .map(item => {
                const itemValidation = getValidation(item);
                const parentValidation = item.parentItem ? getValidation(item.parentItem) : undefined;
                
                logger(`validateItemsInBackground: Checking item ${item.libraryID}-${item.key}, isAnnotation: ${item.isAnnotation()}, itemValidation: ${itemValidation ? JSON.stringify(itemValidation) : 'undefined'}, parentValidation: ${parentValidation ? JSON.stringify(parentValidation) : 'undefined'}`, 3);
                
                const validation = item.isAnnotation() && item.parentItem && isHardBlockedValidation(parentValidation)
                    ? parentValidation
                    : itemValidation;
                
                logger(`validateItemsInBackground: Combined validation for ${item.libraryID}-${item.key}: ${validation ? JSON.stringify(validation) : 'undefined'}`, 3);
                
                return { item, validation };
            })
            .filter(({ item, validation }) => {
                const isRejected = isRejectedItemValidation(item, validation);
                if (isRejected) {
                    logger(`validateItemsInBackground: Filtering out rejected item ${item.libraryID}-${item.key}, reason: ${validation?.reason}`, 3);
                }
                return isRejected;
            });

        logger(`validateItemsInBackground: Found ${rejectedItems.length} rejected items to remove`, 3);

        if (rejectedItems.length > 0) {
            // Remove rejected items from currentMessageItemsAtom
            const currentItems = get(currentMessageItemsAtom);
            const invalidKeys = new Set(rejectedItems.map(({ item }) => item.key));
            const validItems = currentItems.filter((item: Zotero.Item) => !invalidKeys.has(item.key));
            set(currentMessageItemsAtom, validItems);
            const context = get(readerActionContextAtom);
            if (context && !context.quoteId && !validItems.some((item: Zotero.Item) => item.id === context.item.id)) set(readerActionContextAtom, null);

            // Show error message with custom content
            let title = `${rejectedItems.length} Items Removed`;
            if (rejectedItems.length === 1) {
                const label = isTableAttachment(rejectedItems[0].item)
                    ? 'Table Removed from Message'
                    : rejectedItems[0].item.isAttachment() ? 'File Removed' : 'Item Removed';
                const name = rejectedItems[0].item.isAnnotation()
                    ? 'Annotation'
                    : rejectedItems[0].item.isNote() ? 'Note' : `"${rejectedItems[0].item.getDisplayTitle()}"`
                title = `${label} ${truncateText(name, 60)}`
            }
            
            const invalidItemsData = rejectedItems.map(({ item, validation }) => ({
                item,
                reason: validation?.reason || 'Unknown error'
            }));
            
            const popupMessageId = items.map((item) => item.key).join(',');
            set(removePopupMessageAtom, popupMessageId);
            set(addPopupMessageAtom, {
                id: popupMessageId,
                type: 'error',
                title,
                customContent: createElement(InvalidItemsMessageContent, { 
                    invalidItems: invalidItemsData 
                }),
                expire: isTabContext ? false : true,
                duration: 5000
            });
        }

        const regularItemsNeedingPopup = regularItems.filter((item) => {
            const validation = getValidation(item);
            return validation
                && !isRejectedItemValidation(item, validation)
                && shouldShowRegularItemAddedPopup(item, getValidation);
        });
        
        // Show individual popup for single item, summary popup for multiple items
        if (regularItemsNeedingPopup.length === 1) {
            set(addRegularItemPopupAtom, { item: regularItemsNeedingPopup[0], getValidation });
        } else if (regularItemsNeedingPopup.length > 1) {
            set(addRegularItemsSummaryPopupAtom, { items: regularItemsNeedingPopup, getValidation });
        }

    } catch (error: any) {
        logger(`Background validation failed: ${error.message}`, 1);
    }
}

/** Attach the active pane's selected collections from searchable libraries. */
export const updateMessageCollectionsFromZoteroSelectionAtom = atom(null, (get, set) => {
    try {
        const searchableLibraryIds = get(searchableLibraryIdsAtom);
        const collections = getSelectedCollections(getContextWindow()?.ZoteroPane);
        const references = collections
            .filter(collection => !collection.deleted && searchableLibraryIds.includes(collection.libraryID))
            .map(collectionToReference);
        set(currentMessageCollectionsAtom, references);
        set(automaticMessageCollectionsAtom, references);
    } catch (error) {
        logger(`Could not attach selected collections: ${error}`, 1);
    }
});

/**
* Update sources based on Zotero selection
* Filters out items that are already in the thread (by zotero_key)
*/
export const updateMessageItemsFromZoteroSelectionAtom = atom(
    null,
    async (get, set, limit?: number) => {
        // Auto-population callbacks may arrive after their renderer starts teardown.
        const win = tryGetWindowRuntime()?.contextWindow;
        if (!win || win.closed) return;
        const items: Zotero.Item[] = win.ZoteroPane?.getSelectedItems() ?? [];
        // Never stage items from libraries the user excluded from Beaver.
        const searchableLibraryIds = get(searchableLibraryIdsAtom);
        const supportedItems = items.filter((item) =>
            item.isRegularItem() || item.isAttachment() || item.isNote()
        );
        const itemsFiltered = supportedItems.filter((item) =>
            searchableLibraryIds.includes(item.libraryID)
        );

        // The exclusion filter runs ahead of validation, so these items never
        // reach the "Item Removed" popup that explains every other rejection.
        // Say why they were skipped rather than dropping them silently.
        const excludedLibraryIds = get(excludedLibraryIdsAtom);
        const excludedItems = supportedItems.filter((item) =>
            excludedLibraryIds.includes(item.libraryID)
        );
        if (excludedItems.length > 0) {
            set(addExcludedLibraryPopupAtom, {
                id: EXCLUDED_LIBRARY_SELECTION_POPUP_ID,
                libraryIDs: excludedItems.map((item) => item.libraryID),
                title: excludedItems.length === 1
                    ? 'Item Not Added'
                    : `${excludedItems.length} Items Not Added`,
            });
        }

        // Filter out items already in the thread
        const existingKeys = get(allUserAttachmentKeysAtom);
        const newItems = itemsFiltered.filter((item) => !zoteroReferenceLookupKeys({
            library_id: item.libraryID,
            zotero_key: item.key,
            library_ref: libraryRefForLibraryID(item.libraryID),
        }).some(key => existingKeys.has(key)));
        
        if (!limit || newItems.length <= limit) {
            await set(addItemsToCurrentMessageItemsAtom, { items: newItems.slice(0, limit), automatic: true });
        }
    }
);


/**
 * Whether a reader's attachment may become Beaver context at all.
 *
 * Resolves the attachment's library from its item id (cheap in-memory
 * mapping) so an attachment in a library the user excluded from Beaver is
 * rejected before anything is read out of that library. This is the one
 * definition of the rule; callers that track readers use it to decide whether
 * to track at all.
 */
export function isReaderLibrarySearchable(searchableLibraryIds: number[], reader: any): boolean {
    if (!reader) return false;
    const libraryAndKey = Zotero.Items.getLibraryAndKeyFromID(reader.itemID);
    if (!libraryAndKey) return false;
    return searchableLibraryIds.includes(libraryAndKey.libraryID);
}

/**
 * Generation counter for reader-attachment updates.
 *
 * The update reads the item asynchronously, so a slower earlier update could
 * otherwise land after a newer one (or after the attachment was cleared) and
 * restore a reader the user already left. Every write bumps the counter and
 * stale writers drop their result.
 */
let readerAttachmentGeneration = 0;

/**
 * Tell the user why the file open in the reader never became Beaver context.
 *
 * The reader is gated on the library before anything is read, so the "File
 * Removed" popup that explains every other rejection never fires for an
 * excluded library.
 */
export const notifyReaderLibraryExcludedAtom = atom(
    null,
    (get, set, reader?: any) => {
        if (!reader) return;
        const libraryAndKey = Zotero.Items.getLibraryAndKeyFromID(reader.itemID);
        if (!libraryAndKey) return;
        // Tracking stops for anything unsearchable, but only a library the user
        // actually excluded may be reported as one — "absent from searchable"
        // also covers unsupported library types and the not-yet-loaded scope,
        // and pointing either at Beaver Preferences would be wrong.
        if (!get(excludedLibraryIdsAtom).includes(libraryAndKey.libraryID)) return;
        set(addExcludedLibraryPopupAtom, {
            id: EXCLUDED_LIBRARY_READER_POPUP_ID,
            libraryIDs: [libraryAndKey.libraryID],
            title: 'File Not Added',
            // The file stays open, so the notice stays until the user leaves
            // the tab or dismisses it, matching other reader-tab popups.
            expire: false,
        });
    }
);

/**
* Update current reader attachment
*
* The single choke point for the reader attachment: an attachment from a
* library the user excluded from Beaver never enters the atom, so it cannot
* reach display, prompt variables, or any other run context.
*/
export const updateReaderAttachmentAtom = atom(
    null,
    async (get, set, reader?: any) => {
        // also gets the current reader item (parent item)
        // getContextWindow()?.ZoteroPane.getSelectedItems()
        const generation = ++readerAttachmentGeneration;

        // Remove popup message for current reader attachment
        const currentReaderAttachmentKey = get(currentReaderAttachmentKeyAtom);
        if (currentReaderAttachmentKey) {
            set(removePopupMessageAtom, currentReaderAttachmentKey);
        }
        set(removePopupMessageAtom, EXCLUDED_LIBRARY_READER_POPUP_ID);

        // Get current reader
        reader = reader || getCurrentReader();
        if (!reader) {
            // A selected Beaver tab makes its table the context, as a reader's
            // file is (a new chat refreshes the context through here).
            const tableItemID = selectedTableTabItemID(getContextWindow());
            if (tableItemID) {
                await set(updateTableTabContextAtom, tableItemID);
                return;
            }
            set(currentReaderAttachmentAtom, null);
            return;
        }

        // Excluded libraries are never tracked
        if (!isReaderLibrarySearchable(get(searchableLibraryIdsAtom), reader)) {
            set(currentReaderAttachmentAtom, null);
            set(notifyReaderLibraryExcludedAtom, reader);
            return;
        }

        // Get reader item
        const item = await Zotero.Items.getAsync(reader.itemID);
        if (item) await loadItemDisplayData([item]);
        // A newer update (or a clear) ran while the item was loading
        if (generation !== readerAttachmentGeneration) return;
        // The user can exclude the library while the item loads. Re-check
        // rather than trust the decision made before the await: this atom is
        // the choke point, so nothing excluded may be stored here or handed to
        // background validation.
        if (!isReaderLibrarySearchable(get(searchableLibraryIdsAtom), reader)) {
            set(currentReaderAttachmentAtom, null);
            set(notifyReaderLibraryExcludedAtom, reader);
            return;
        }
        if (item) {
            set(currentReaderAttachmentAtom, item);
            validateItemsInBackground(get, set, [item], true);
        }
    }
);

/**
 * Make the table open in a Beaver tab the current context, the way a reader
 * tab makes its document the current context: it shows as the composer's
 * context chip, is attached to a message when the thread does not have it
 * yet, and is reported as the open table in application state. A table in a
 * library the user excluded is never tracked.
 */
export const updateTableTabContextAtom = atom(
    null,
    async (get, set, itemID: number) => {
        const generation = ++readerAttachmentGeneration;
        set(removePopupMessageAtom, EXCLUDED_LIBRARY_READER_POPUP_ID);
        // A table already loaded in a searchable library becomes the context
        // at once, in the same update as the previous tab's context is
        // cleared, so switching to it swaps the composer's chip instead of
        // emptying it while the checks below run. They take it back if the
        // table cannot be sent.
        const loaded = Zotero.Items.get(itemID) as Zotero.Item | false;
        if (loaded && get(searchableLibraryIdsAtom).includes(loaded.libraryID) && isTableAttachment(loaded)) {
            set(currentReaderAttachmentAtom, loaded);
        }
        const item = await Zotero.Items.getAsync(itemID);
        if (generation !== readerAttachmentGeneration) return;
        if (!item || !get(searchableLibraryIdsAtom).includes(item.libraryID)) {
            set(currentReaderAttachmentAtom, null);
            return;
        }
        await loadTableItemFields([item]);
        if (generation !== readerAttachmentGeneration) return;
        if (!isTableAttachment(item) || !get(searchableLibraryIdsAtom).includes(item.libraryID)) {
            set(currentReaderAttachmentAtom, null);
            return;
        }
        // Only a table that can be submitted becomes the context: the provider
        // refuses a table that is corrupt, pending a write, or cites an
        // excluded library.
        let sendable = false;
        try {
            sendable = (await toValidatedMessageAttachment(item)) !== null;
        } catch (error: any) {
            logger(`updateTableTabContextAtom: table ${item.key} is not sendable: ${error?.message ?? error}`, 2);
        }
        if (generation !== readerAttachmentGeneration) return;
        if (!sendable || !get(searchableLibraryIdsAtom).includes(item.libraryID)) {
            set(currentReaderAttachmentAtom, null);
            return;
        }
        set(currentReaderAttachmentAtom, item);
    }
);

/**
 * Clear the current reader attachment and cancel any in-flight update.
 *
 * Use this instead of writing `null` directly whenever reader tracking stops
 * (tab left, Beaver closed): a pending `updateReaderAttachmentAtom` would
 * otherwise repopulate the atom after the clear.
 */
export const clearReaderAttachmentAtom = atom(
    null,
    (get, set) => {
        readerAttachmentGeneration++;
        const currentReaderAttachmentKey = get(currentReaderAttachmentKeyAtom);
        if (currentReaderAttachmentKey) {
            set(removePopupMessageAtom, currentReaderAttachmentKey);
        }
        set(removePopupMessageAtom, EXCLUDED_LIBRARY_READER_POPUP_ID);
        set(currentReaderAttachmentAtom, null);
    }
);

/**
* Update the current note tab item and validate it in the background.
*/
export const updateNoteItemAtom = atom(
    null,
    (get, set, item: Zotero.Item | null) => {
        // Remove the previous note's invalid popup before switching
        const previousNoteKey = get(currentNoteTabItemKeyAtom);
        if (previousNoteKey) {
            set(removePopupMessageAtom, previousNoteKey);
        }

        set(currentNoteItemAtom, item);
        if (item) {
            // Fire-and-forget: the note tab stays open, so treat it as a
            // persistent tab context (isTabContext=true).
            void validateItemsInBackground(get, set, [item], true);
        }
    }
);
