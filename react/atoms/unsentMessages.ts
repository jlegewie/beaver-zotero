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
import { getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { activeRunAtom, currentThreadIdAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { messagesOnTheirWayAtom } from './messagesOnTheirWay';
import { popupMessagesAtom } from './ui';
import type { SlashCommandDescriptor } from '@beaver/agent-ui/composer/slashCommands';
import type { ExternalFileRecord } from '../../src/services/database';
import type { UnsentDraft, UnsentItemRef } from '../../src/services/agentRuns/unsentMessages';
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

export const UNSENT_NOTICE_PREFIX = 'unsent-message:';

/** The id of the "Message not sent" notice of a chat's kept message (null: a new chat's). */
export function unsentNoticeId(threadId: string | null): string {
    return `${UNSENT_NOTICE_PREFIX}${threadId ?? 'new'}`;
}

/**
 * Whether the notice `noticeId` of window `windowId` is about the message
 * kept as `kept`: the message kept for its chat, or for a new chat the
 * window's own or one whose window has closed (which the window would take).
 */
export function isUnsentNoticeOf(noticeId: string, kept: { threadId: string | null; windowId: string | null }, windowId: string): boolean {
    if (noticeId !== unsentNoticeId(kept.threadId)) return false;
    return kept.threadId !== null || kept.windowId === null || kept.windowId === windowId;
}

async function lookupFile(extKey: string): Promise<ExternalFileRecord | null> {
    try {
        return (await Zotero.Beaver?.db?.getExternalFileByKey(extKey)) ?? null;
    } catch {
        return null;
    }
}

/** A draft with its Zotero items and external files looked up: those deleted meanwhile are left out. */
export interface HydratedDraft {
    draft: UnsentDraft;
    items: Zotero.Item[];
    readerItem: Zotero.Item | null;
}

export async function hydrateDraft(draft: UnsentDraft): Promise<HydratedDraft> {
    const [items, readerItem, files] = await Promise.all([
        Promise.all(draft.items.map(lookupItem)),
        draft.readerAction ? lookupItem(draft.readerAction.item) : Promise.resolve(null),
        Promise.all((draft.fileKeys ?? []).map(lookupFile)),
    ]);
    const found = files.filter((file): file is ExternalFileRecord => !!file);
    return {
        draft: found.length ? { ...draft, files: [...draft.files, ...found] } : draft,
        items: items.filter((item): item is Zotero.Item => !!item),
        readerItem,
    };
}

/**
 * The id of the notice that a message that was not sent is back in the
 * message box: one at a time, whichever path put it back.
 */
export const MESSAGE_BACK_NOTICE_ID = 'message-back-in-box';

/** The notice that a message that was not sent is back in the message box (`why`: its reason, if said). */
export function messageBackNotice(why = '') {
    return { id: MESSAGE_BACK_NOTICE_ID, type: 'warning' as const, title: 'Message not sent', text: `${why}Your message is back in the message box.`, expire: true };
}

/**
 * Put a draft that was not sent back in the message box, after what it
 * holds: text after its text (unless the box holds that text already),
 * attachments beside its own. Every path that gives a message back to a
 * message box comes through here. When the box then holds more than one
 * message's text (the draft joined text already there, or it was merged from
 * several while kept), the user is told, whatever the path; returns whether
 * it did.
 */
export const restoreUnsentDraftAtom = atom(null, (get, set, { draft, items: found, readerItem }: HydratedDraft): boolean => {
    const content = get(currentMessageContentAtom);
    const joined = !!draft.content.trim() && (!!draft.merged || (!!content.trim() && content.trim() !== draft.content.trim()));
    if (content.trim() !== draft.content.trim()) {
        set(currentMessageContentAtom, [content, draft.content].filter((text) => text.trim()).join('\n\n'));
        set(currentMessagePillsAtom, [...get(currentMessagePillsAtom), ...(draft.pills as SlashCommandDescriptor[])]);
    }
    if (joined) set(addPopupMessageAtom, messageBackNotice());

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
    return joined;
});

/**
 * Put the message kept for `threadId` (null: a new chat) back in this
 * window's message box, as the window shows that chat. Its items are looked
 * up first; it is taken only if the window still shows the chat by then, and
 * stays kept otherwise. A message of a deleted chat goes only into a new
 * chat with nothing in it and no message of its own on its way. Resolves to
 * whether one was put back.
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
        // A window closing meanwhile leaves it kept, for the next window that
        // opens the chat; so does a window that shows another chat by now (a
        // new chat a later message started is named without a navigation).
        if (runtime.status === 'closing' || get(threadNavigationSeqAtom) !== navigation) return false;
        if (get(currentThreadIdAtom) !== threadId) return false;
        if (draft.fromDeletedChat && (get(activeRunAtom) || get(threadRunsAtom).length > 0 || get(messagesOnTheirWayAtom).has(getSessionPort().sessionId))) return false;
        if (registry.peekUnsentMessage(runtime.id, threadId) !== draft) continue;
        // Read before the take, which closes the notice in every window.
        const noticeId = unsentNoticeId(threadId);
        const notice = get(popupMessagesAtom).find((popup) => popup.id === noticeId);
        registry.takeUnsentMessage(runtime.id, threadId);
        logger(`unsentMessages: restoring a message that was not sent in ${threadId ?? 'a new chat'}`, 1);
        set(restoreUnsentDraftAtom, hydrated);
        set(removePopupMessageAtom, noticeId);
        // Its notice said where the message waits, and may have shown only
        // for a moment (a load of the chat took it): say that it is back.
        if (notice) set(addPopupMessageAtom, messageBackNotice(notice.unsentReason ?? ''));
        followMessageBox(getSessionPort(), getCredentialGeneration());
        return true;
    }
    return false;
});

/** The text the message box is followed for (`followMessageBox`): stop following it, or keep it for its chat. */
let followed: { stop: () => void; keep: () => void } | null = null;

/** Stop following the message box: the user sends what it holds. */
export function stopFollowingMessageBox(): void {
    followed?.stop();
}

/** The window closes: the followed text, if still unchanged, is kept for its chat. */
export function keepFollowedMessageBox(): void {
    followed?.keep();
}

/**
 * Text that went back to the message box of the chat this window shows (a
 * message refused there, or one the instance kept and the window took back)
 * is the chat's. When the box lets it go before the user sends or edits it
 * (a navigation empties it, or the window closes), it is kept for that chat
 * (`port`), quietly, as a message refused after the window left its chat is.
 * A navigation that leaves it in the box (a refresh of the same chat) keeps
 * following it; one that takes it along to another chat leaves it there.
 * One such text at a time, of the account that gave it back (`generation`).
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
    /** A navigation settled: the box either let the text go, or still holds it. */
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
        // The user edits or sends it: it is theirs again. A navigation on its
        // way empties the box itself.
        store.sub(currentMessageContentAtom, () => { if (!leaving && !inBox()) stop(); }),
        store.sub(composerResetTokenAtom, () => { if (!leaving) stop(); }),
    );
}
