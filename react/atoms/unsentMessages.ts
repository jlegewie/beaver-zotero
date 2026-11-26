/**
 * A message that was not sent, back in the message box of its chat.
 *
 * The instance keeps a message the server never took for the chat it was
 * typed in (`src/services/agentRuns/unsentMessages.ts`). The window that
 * shows that chat next puts it back in its message box: when it opens the
 * chat, starts a new chat (for a message typed in a new chat), or at once
 * when it already shows the chat.
 */

import { atom } from 'jotai';
import type { CollectionReference } from '@beaver/agent-core/types/zotero';
import { logger } from '@beaver/agent-core/platform/logger';
import type { SlashCommandDescriptor } from '@beaver/agent-ui/composer/slashCommands';
import type { ExternalFileRecord } from '../../src/services/database';
import type { UnsentDraft, UnsentItemRef } from '../../src/services/agentRuns/unsentMessages';
import { tryGetWindowRuntime } from '../runtime/windowRuntime';
import { removePopupMessageAtom } from '../utils/popupMessageUtils';
import { threadNavigationSeqAtom, threadNavigationSettledAtom } from './threadNavigation';
import {
    automaticMessageCollectionsAtom,
    automaticMessageItemKeysAtom,
    currentMessageCollectionsAtom,
    currentMessageContentAtom,
    currentMessageExternalFilesAtom,
    currentMessageItemsAtom,
    currentMessagePillsAtom,
    currentMessageViewsAtom,
    readComposerDraft,
    readerActionContextAtom,
} from './messageComposition';

type ComposerDraft = ReturnType<typeof readComposerDraft>;

const itemRef = (item: Zotero.Item): UnsentItemRef => ({ libraryId: item.libraryID, key: item.key });
const itemKey = (ref: UnsentItemRef): string => `${ref.libraryId}-${ref.key}`;

/** The message box's content as plain data, to keep where the window cannot. */
export function toUnsentDraft(draft: ComposerDraft): UnsentDraft {
    const readerAction = draft.readerAction;
    return {
        content: draft.content,
        pills: [...draft.pills],
        items: draft.items.map(itemRef),
        automaticItemKeys: [...draft.automaticItemKeys],
        collections: [...draft.collections],
        automaticCollections: [...draft.automaticCollections],
        views: [...draft.views],
        files: [...draft.files],
        readerAction: readerAction
            ? { item: itemRef(readerAction.item), selection: readerAction.selection, location: readerAction.location }
            : null,
    };
}

async function lookupItem(ref: UnsentItemRef): Promise<Zotero.Item | null> {
    try {
        return (await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.key)) || null;
    } catch {
        return null;
    }
}

/** The id of the "Message not sent" notice of a chat's kept message (null: a new chat's). */
export function unsentNoticeId(threadId: string | null): string {
    return `unsent-message:${threadId ?? 'new'}`;
}

/** A draft with its Zotero items looked up: items deleted meanwhile are left out. */
export interface HydratedDraft {
    draft: UnsentDraft;
    items: Zotero.Item[];
    readerItem: Zotero.Item | null;
}

export async function hydrateDraft(draft: UnsentDraft): Promise<HydratedDraft> {
    const [items, readerItem] = await Promise.all([
        Promise.all(draft.items.map(lookupItem)),
        draft.readerAction ? lookupItem(draft.readerAction.item) : Promise.resolve(null),
    ]);
    return { draft, items: items.filter((item): item is Zotero.Item => !!item), readerItem };
}

/**
 * Put a draft in the message box, after what it holds: text after its text
 * (unless the box holds that text already), attachments beside its own.
 */
export const restoreUnsentDraftAtom = atom(null, (get, set, { draft, items: found, readerItem }: HydratedDraft) => {
    const content = get(currentMessageContentAtom);
    if (content.trim() !== draft.content.trim()) {
        set(currentMessageContentAtom, [content, draft.content].filter((text) => text.trim()).join('\n\n'));
        set(currentMessagePillsAtom, [...get(currentMessagePillsAtom), ...(draft.pills as SlashCommandDescriptor[])]);
    }

    const items = get(currentMessageItemsAtom);
    const present = new Set(items.map((item) => itemKey(itemRef(item))));
    const added = found.filter((item) => !present.has(itemKey(itemRef(item))));
    if (added.length) {
        set(currentMessageItemsAtom, [...items, ...added]);
        const automatic = new Set(draft.automaticItemKeys);
        const addedAutomatic = added.map((item) => itemKey(itemRef(item))).filter((key) => automatic.has(key));
        if (addedAutomatic.length) set(automaticMessageItemKeysAtom, new Set([...get(automaticMessageItemKeysAtom), ...addedAutomatic]));
    }

    const collections = get(currentMessageCollectionsAtom);
    if (!collections.length && draft.collections.length) {
        // The composer tells collections it attached by itself by identity.
        const automatic = JSON.stringify(draft.collections) === JSON.stringify(draft.automaticCollections);
        set(currentMessageCollectionsAtom, draft.collections as CollectionReference[]);
        set(automaticMessageCollectionsAtom, automatic ? draft.collections : draft.automaticCollections);
    } else if (draft.collections.length) {
        const keys = new Set(collections.map((collection) => JSON.stringify(collection)));
        set(currentMessageCollectionsAtom, [...collections, ...draft.collections.filter((collection) => !keys.has(JSON.stringify(collection)))]);
    }

    const views = get(currentMessageViewsAtom);
    const viewKeys = new Set(views.map((view) => JSON.stringify(view)));
    const addedViews = draft.views.filter((view) => !viewKeys.has(JSON.stringify(view)));
    if (addedViews.length) set(currentMessageViewsAtom, [...views, ...addedViews]);

    const files = get(currentMessageExternalFilesAtom);
    const fileKeys = new Set(files.map((file) => file.extKey));
    const addedFiles = (draft.files as ExternalFileRecord[]).filter((file) => !fileKeys.has(file.extKey));
    if (addedFiles.length) set(currentMessageExternalFilesAtom, [...files, ...addedFiles]);

    const readerAction = draft.readerAction;
    if (readerAction && readerItem && !get(readerActionContextAtom)) {
        set(readerActionContextAtom, {
            item: readerItem,
            selection: readerAction.selection as never,
            ...(readerAction.location ? { location: readerAction.location as never } : {}),
        });
    }
});

/**
 * Put the message kept for `threadId` (null: a new chat) back in this
 * window's message box, as the window shows that chat. Its items are looked
 * up first; it is taken only if the window still shows the chat by then, and
 * stays kept otherwise. Resolves to whether one was put back.
 */
export const takeUnsentMessageAtom = atom(null, async (get, set, threadId: string | null): Promise<boolean> => {
    const runtime = tryGetWindowRuntime();
    const registry = Zotero.Beaver?.agentRuns;
    if (!runtime || !registry) return false;
    const navigation = get(threadNavigationSeqAtom);
    // A chat still being opened clears its message box once there, and takes the message then.
    if (navigation !== get(threadNavigationSettledAtom)) return false;
    // Looked up again if another message was kept meanwhile.
    for (let attempt = 0; attempt < 3; attempt++) {
        const draft = registry.peekUnsentMessage(runtime.id, threadId);
        if (!draft) return false;
        const hydrated = await hydrateDraft(draft);
        if (get(threadNavigationSeqAtom) !== navigation) return false;
        if (registry.peekUnsentMessage(runtime.id, threadId) !== draft) continue;
        registry.takeUnsentMessage(runtime.id, threadId);
        logger(`unsentMessages: restoring a message that was not sent in ${threadId ?? 'a new chat'}`, 1);
        set(restoreUnsentDraftAtom, hydrated);
        set(removePopupMessageAtom, unsentNoticeId(threadId));
        return true;
    }
    return false;
});
