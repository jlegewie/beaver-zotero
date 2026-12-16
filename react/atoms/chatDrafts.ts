import { atom, type Getter, type Setter } from 'jotai';
import { activeRunAtom, currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import type { ChatDraft } from '../../src/services/threads/chatDrafts';
import { tryGetWindowRuntime } from '../runtime/windowRuntime';
import { userIdAtom } from './auth';
import { currentReaderAttachmentAtom, readerTextSelectionAtom, hasComposerDraftAtom, readComposerDraft } from './messageComposition';
import { isFollowingMessageBox, toUnsentDraft, restoreUnsentDraftAtom, type HydratedDraft } from './unsentMessages';
import { sendingInShownChatAtom } from './messagesOnTheirWay';
import { shownSessionIdAtom } from './runActivity';
import { captureReaderActionLocation } from '../../src/runtime/readerActionLocation';
import { resolveLibraryRef } from '../../src/utils/libraryIdentity';
import { getCurrentReader } from '../utils/readerUtils';
import { addPopupMessageAtom } from '../utils/popupMessageUtils';
import { hasSeenFeatureTip, readFeatureTipState } from '../utils/featureTipPrefs';
import { showFeatureTipAtom } from './featureTips';
import { searchableLibraryIdsAtom } from './profile';
import { chatDraftsAtom } from './threadList';

export function replyDraft(get: Getter, threadId: string): ChatDraft | undefined {
    const replies = get(chatDraftsAtom).filter(record => record.threadId === threadId);
    const windowId = tryGetWindowRuntime()?.id;
    return replies.find(record => record.windowId === windowId) ?? replies[0];
}

/** A failed send still followed by the recovery system already has an owner. */
export function parkComposer(get: Getter, set?: Setter): void {
    const drafts = Zotero.Beaver?.drafts;
    if (!drafts) return;
    const runtime = tryGetWindowRuntime(true);
    if (!runtime || isFollowingMessageBox()) return;
    const userId = get(userIdAtom);
    const threadId = get(currentThreadIdAtom);
    if (!userId) return;
    const draft = readComposerDraft(get);
    if (!get(hasComposerDraftAtom) && !draft.readerAction) return;
    // Pending inserts and uploads have no restorable content yet.
    if (!draft.content.trim() && !draft.pills.length && !draft.readerAction &&
        !draft.items.length && !draft.collections.length && !draft.views.length && !draft.files.length) return;
    // Capture the visible passage only once the user has a draft of their own.
    // Stage it like an explicit reader action so a different tab cannot replace it.
    const item = get(currentReaderAttachmentAtom);
    const selection = get(readerTextSelectionAtom);
    if (!draft.readerAction && selection && item && get(searchableLibraryIdsAtom).includes(item.libraryID)) {
        const reader = runtime.contextWindow && getCurrentReader(runtime.contextWindow);
        draft.readerAction = {
            item, selection,
            location: reader?.itemID === item.id ? captureReaderActionLocation(reader) : undefined,
        };
        if (!draft.items.some(source => source.id === item.id)) draft.items = [...draft.items, item];
    }
    // A navigation can overtake the automatic move out of a deleted chat.
    const destination = threadId && Zotero.Beaver.presence.isDeleted(threadId) ? null : threadId;
    const record = drafts.save(userId, runtime.id, destination, {
        ...toUnsentDraft(draft),
        sessionId: !threadId && (get(activeRunAtom) || get(sendingInShownChatAtom))
            ? get(shownSessionIdAtom) ?? undefined : undefined,
        files: [],
        fileKeys: draft.files.map(file => file.extKey),
    });
    // Window close and sign-out have no remaining composer to show a hint in.
    if (!set || hasSeenFeatureTip(readFeatureTipState(), 'chat-drafts')) return;
    void drafts.flush().then(() => {
        if (drafts.storageError === 'write' || drafts.storageError === 'read' ||
            runtime.status === 'closing' || get(userIdAtom) !== userId ||
            !drafts.list(userId).some(d => d.id === record.id)) return;
        set(showFeatureTipAtom, 'chat-drafts');
    }).catch(error => Zotero.logError(error));
}

/** Check current access after lookup, just before putting sources back in the box. */
export const restoreChatDraftAtom = atom(null, (get, set, { draft, items, readerItem }: HydratedDraft) => {
    const allowed = new Set(get(searchableLibraryIdsAtom));
    const available = (item: Zotero.Item) => !item.deleted && allowed.has(item.libraryID);
    const accessible = (ref: { library_ref?: string; library_id?: number }) => allowed.has(resolveLibraryRef(ref) ?? -1);
    const sources = items.filter(available);
    const collections = draft.collections.filter(accessible);
    const views = draft.views.filter(accessible);
    const reader = readerItem && sources.includes(readerItem) ? readerItem : null;
    if (draft.readerAction && !reader) set(readerTextSelectionAtom, null);
    set(restoreUnsentDraftAtom, {
        draft: { ...draft, collections, views, automaticCollections: draft.automaticCollections.filter(accessible) },
        items: sources, readerItem: reader,
    });
    if (sources.length < draft.items.length || draft.files.length < (draft.fileKeys?.length ?? 0) ||
        collections.length < draft.collections.length || views.length < draft.views.length || (draft.readerAction && !reader)) {
        set(addPopupMessageAtom, {
            id: 'draft-sources', type: 'warning', title: 'Some sources couldn’t be restored',
            text: 'Before sending, add any missing sources again or reselect the passage.',
            expire: false,
        });
    }
});
