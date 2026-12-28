/**
 * Window side of unsent messages: puts a message the instance kept
 * (`src/services/agentRuns/unsentMessages.ts`) back into this window's message
 * box when the window shows its chat.
 */

import { atom } from 'jotai';
import { lookupItem, lookupFile } from '../utils/draftSources';
import type { CollectionReference } from '@beaver/agent-core/types/zotero';
import { logger } from '@beaver/agent-core/platform/logger';
import { getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { activeRunAtom, currentThreadIdAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { messagesOnTheirWayAtom } from './messagesOnTheirWay';
import type { SlashCommandDescriptor } from '@beaver/agent-ui/composer/slashCommands';
import type { ExternalFileRecord } from '../../src/services/database';
import { mergeDraftText, restoredNotice, type UnsentDraft, type UnsentItemRef } from '../../src/services/agentRuns/unsentMessages';
import type { SessionPort } from '../../src/services/agentRuns/sessionPort';
import { getSessionPort } from '../../src/services/agentRuns/runSession';
import { tryGetWindowRuntime } from '../runtime/windowRuntime';
import { addPopupMessageAtom, removePopupMessageAtom } from '../utils/popupMessageUtils';
import { store } from '../store';
import { threadNavigationSeqAtom, threadNavigationSettledAtom } from './threadNavigation';
import {
    automaticMessageCollectionsAtom,
    automaticMessageItemKeysAtom,
    composerResetTokenAtom,
    currentMessageCollectionsAtom,
    currentMessageContentAtom,
    currentMessageExternalFilesAtom,
    currentMessageItemsAtom,
    currentMessagePillsAtom,
    currentMessageViewsAtom,
    currentMessageQuotesAtom,
    samePassage,
    draftProjectIdAtom,
    readComposerDraft,
    readerActionContextAtom,
} from './messageComposition';

type ComposerDraft = ReturnType<typeof readComposerDraft>;

const itemRef = (item: Zotero.Item): UnsentItemRef => ({ libraryId: item.libraryID, key: item.key });
const itemKey = (ref: UnsentItemRef): string => `${ref.libraryId}-${ref.key}`;

/** The message box content as plain data the instance can keep. */
export function toUnsentDraft(draft: ComposerDraft): UnsentDraft {
    const readerAction = draft.readerAction;
    return {
        projectId: draft.projectId,
        content: draft.content,
        pills: [...draft.pills],
        items: draft.items.map(itemRef),
        automaticItemKeys: [...draft.automaticItemKeys],
        collections: [...draft.collections],
        automaticCollections: [...draft.automaticCollections],
        views: [...draft.views],
        quotes: draft.quotes,
        files: [...draft.files],
        readerAction: readerAction
            ? { item: itemRef(readerAction.item), quoteId: readerAction.quoteId, location: readerAction.location }
            : null,
    };
}

export const UNSENT_NOTICE_PREFIX = 'unsent-message:';

/** Id of the "Message not sent" notice for a chat's kept message (null: a new chat). */
export function unsentNoticeId(threadId: string | null): string {
    return `${UNSENT_NOTICE_PREFIX}${threadId ?? 'new'}`;
}

/**
 * Whether notice `noticeId` of window `windowId` is about kept message
 * `kept`: for a new chat, only the window's own or one whose window closed
 * (the ones this window would take).
 */
export function isUnsentNoticeOf(noticeId: string, kept: { threadId: string | null; windowId: string | null }, windowId: string): boolean {
    if (noticeId !== unsentNoticeId(kept.threadId)) return false;
    return kept.threadId !== null || kept.windowId === null || kept.windowId === windowId;
}

/** A draft with its Zotero items and external files resolved; deleted ones are left out. */
export interface HydratedDraft {
    draft: UnsentDraft;
    items: Zotero.Item[];
    readerItem: Zotero.Item | null;
}

export async function hydrateDraft(draft: UnsentDraft): Promise<HydratedDraft> {
    const sources = draft.items.map(lookupItem);
    const reader = draft.readerAction?.item;
    const index = reader ? draft.items.findIndex(ref => itemKey(ref) === itemKey(reader)) : -1;
    const [items, readerItem, files] = await Promise.all([
        Promise.all(sources),
        reader ? sources[index] ?? lookupItem(reader) : null,
        Promise.all((draft.fileKeys ?? []).map(lookupFile)),
    ]);
    const found = files.filter((file): file is ExternalFileRecord => !!file);
    return {
        draft: found.length ? { ...draft, files: [...draft.files, ...found] } : draft,
        items: items.filter((item): item is Zotero.Item => !!item),
        readerItem,
    };
}

/** Shared by all draft recovery notices. */
export const MESSAGE_BACK_NOTICE_ID = 'message-back-in-box';

/**
 * Append an unsent draft to the message box: its text after the box's (unless
 * identical), its attachments beside the box's. Every restore path goes
 * through here, and this is where the user is told: when the draft carries a
 * notice (`UnsentDraft.notice`), or when the box now combines several
 * messages' text. Returns the merge warning for the deletion notice.
 */
export const restoreUnsentDraftAtom = atom(null, (get, set, { draft, items: found, readerItem }: HydratedDraft): string | null => {
    const content = get(currentMessageContentAtom);
    if (!get(currentThreadIdAtom) && !get(draftProjectIdAtom) && !content.trim()) {
        set(draftProjectIdAtom, draft.projectId ?? null);
    }
    const different = content.trim() !== draft.content.trim();
    const mergeNotice = draft.merged
        ? 'Your unsent messages were combined. Review your draft before sending.'
        : different && content.trim() && draft.content.trim()
            ? 'Your unsent message was added to your draft. Review it before sending.'
            : null;
    if (different) {
        const merged = mergeDraftText({ content, pills: get(currentMessagePillsAtom) }, draft);
        set(currentMessageContentAtom, merged.content);
        set(currentMessagePillsAtom, merged.pills as SlashCommandDescriptor[]);
    }
    const notice = restoredNotice(draft);
    if (mergeNotice || notice !== undefined) {
        const text = mergeNotice ?? 'Your draft has been restored.';
        set(addPopupMessageAtom, { id: MESSAGE_BACK_NOTICE_ID, type: 'warning', title: 'Message not sent', text: (notice ?? '') + text, expire: true });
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
        // The composer recognizes automatic collections by identity.
        const automatic = JSON.stringify(draft.collections) === JSON.stringify(draft.automaticCollections);
        set(currentMessageCollectionsAtom, draft.collections as CollectionReference[]);
        set(automaticMessageCollectionsAtom, automatic ? draft.collections : draft.automaticCollections);
    } else if (draft.collections.length) {
        const keys = new Set(collections.map((collection) => JSON.stringify(collection)));
        set(currentMessageCollectionsAtom, [...collections, ...draft.collections.filter((collection) => !keys.has(JSON.stringify(collection)))]);
    }

    if (draft.quotes?.length) {
        const quotes = [...get(currentMessageQuotesAtom)];
        for (const quote of draft.quotes) {
            if (!quotes.some(q => samePassage(q, quote))) quotes.push(quote);
        }
        set(currentMessageQuotesAtom, quotes);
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
            quoteId: readerAction.quoteId,
            ...(readerAction.location ? { location: readerAction.location as never } : {}),
        });
    }
    return mergeNotice;
});

/**
 * Restore the message kept for `threadId` (null: a new chat) into this
 * window's message box. Its items are resolved first, and it is taken only if
 * the window still shows the chat afterwards. A new-chat message goes only
 * into the unnamed chat it was typed in (`UnsentDraft.sessionId`) or into an
 * empty new chat with nothing in flight; a deleted chat's message only into
 * the latter. Returns the details needed for the deletion notice, or null if nothing was restored.
 */
export const takeUnsentMessageAtom = atom(null, async (get, set, threadId: string | null) => {
    const runtime = tryGetWindowRuntime();
    const registry = Zotero.Beaver?.agentRuns;
    if (!runtime || !registry) return null;
    const navigation = get(threadNavigationSeqAtom);
    // A chat still opening clears its box when it lands, and takes the message then.
    if (navigation !== get(threadNavigationSettledAtom) || get(currentThreadIdAtom) !== threadId) return null;
    // Retry if another message was kept during the lookup.
    for (let attempt = 0; attempt < 3; attempt++) {
        const draft = registry.peekUnsentMessage(runtime.id, threadId);
        if (!draft) return null;
        const hydrated = await hydrateDraft(draft);
        // Leave it kept if the window is closing or now shows another chat (a
        // new chat named by a later message changes id without a navigation).
        if (runtime.status === 'closing' || get(threadNavigationSeqAtom) !== navigation) return null;
        if (get(currentThreadIdAtom) !== threadId) return null;
        if (!threadId) {
            const shown = getSessionPort().sessionId;
            const ownChat = !draft.fromDeletedChat && draft.sessionId === shown;
            const emptyNewChat = !get(activeRunAtom) && get(threadRunsAtom).length === 0 && !get(messagesOnTheirWayAtom).has(shown);
            if (!ownChat && !emptyNewChat) return null;
        }
        if (registry.peekUnsentMessage(runtime.id, threadId) !== draft) continue;
        registry.takeUnsentMessage(runtime.id, threadId);
        logger(`unsentMessages: restoring a message that was not sent in ${threadId ?? 'a new chat'}`, 1);
        const mergeNotice = set(restoreUnsentDraftAtom, hydrated);
        set(removePopupMessageAtom, unsentNoticeId(threadId));
        followMessageBox(getSessionPort(), getCredentialGeneration());
        return { mergeNotice, fromDeletedChat: draft.fromDeletedChat };
    }
    return null;
});

/** The message box text currently followed (`followMessageBox`). */
let followed: { stop: () => void; keep: () => void } | null = null;

export function isFollowingMessageBox(): boolean {
    return followed !== null;
}

/** Stop following the message box (the user sends what it holds). */
export function stopFollowingMessageBox(): void {
    followed?.stop();
}

/** The window closes: keep the followed text for its chat if it is unchanged. */
export function keepFollowedMessageBox(): void {
    followed?.keep();
}

/**
 * Follow text just restored to the message box. If the box drops it before the
 * user sends or edits it (a navigation empties the box, or the window
 * closes), keep it silently for its chat via `port`. A navigation that keeps
 * the text in the box (a refresh) continues following; one that carries it to
 * another chat stops. One text at a time, and only for the account that gave
 * it back (`generation`).
 */
export function followMessageBox(port: SessionPort, generation: number): void {
    followed?.stop();
    const content = store.get(currentMessageContentAtom);
    let resetToken = store.get(composerResetTokenAtom);
    if (!content.trim()) return;
    const inBox = () => store.get(currentMessageContentAtom) === content && store.get(composerResetTokenAtom) === resetToken;
    /** The box as it was when a navigation began, until that navigation settles. */
    let leaving: UnsentDraft | null = null;
    const subscriptions: Array<() => void> = [];
    const stop = () => {
        subscriptions.splice(0).forEach((unsubscribe) => unsubscribe());
        if (followed === record) followed = null;
    };
    const keepFor = (draft: UnsentDraft) => {
        stop();
        if (generation === getCredentialGeneration()) port.keepUnsentMessage(draft, null, { silent: true });
    };
    /** A navigation settled: keep the text if the box dropped it, else go on following. */
    const settle = () => {
        if (!leaving || store.get(threadNavigationSettledAtom) !== store.get(threadNavigationSeqAtom)) return;
        const draft = leaving;
        leaving = null;
        if (store.get(currentMessageContentAtom) !== content) return keepFor(draft);
        if (getSessionPort().sessionId !== port.sessionId) return stop();
        resetToken = store.get(composerResetTokenAtom);
    };
    const record = {
        stop,
        keep: () => {
            if (leaving) keepFor(leaving);
            else if (inBox()) keepFor(toUnsentDraft(readComposerDraft(store.get)));
            else stop();
        },
    };
    followed = record;
    subscriptions.push(
        // A navigation moves its counter before it touches the message box.
        store.sub(threadNavigationSeqAtom, () => {
            if (!leaving) {
                if (!inBox()) return stop();
                leaving = toUnsentDraft(readComposerDraft(store.get));
            }
            settle();
        }),
        store.sub(threadNavigationSettledAtom, settle),
        // The user edited or sent it: stop. A navigation in progress empties
        // the box itself, which is handled on settle.
        store.sub(currentMessageContentAtom, () => { if (!leaving && !inBox()) stop(); }),
        store.sub(composerResetTokenAtom, () => { if (!leaving) stop(); }),
    );
}
