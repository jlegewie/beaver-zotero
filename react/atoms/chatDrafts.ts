import type { Getter } from 'jotai';
import { activeRunAtom, currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import type { ChatDraft } from '../../src/services/threads/chatDrafts';
import { tryGetWindowRuntime } from '../runtime/windowRuntime';
import { userIdAtom } from './auth';
import { hasComposerDraftAtom, readComposerDraft } from './messageComposition';
import { isFollowingMessageBox, toUnsentDraft } from './unsentMessages';
import { sendingInShownChatAtom } from './messagesOnTheirWay';
import { shownSessionIdAtom } from './runActivity';
import { chatDraftsAtom } from './threadList';

export function replyDraft(get: Getter, threadId: string): ChatDraft | undefined {
    const replies = get(chatDraftsAtom).filter(record => record.threadId === threadId);
    const windowId = tryGetWindowRuntime()?.id;
    return replies.find(record => record.windowId === windowId) ?? replies[0];
}

/** A failed send still followed by the recovery system already has an owner. */
export function parkComposer(get: Getter): void {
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
    // A navigation can overtake the automatic move out of a deleted chat.
    const destination = threadId && Zotero.Beaver.presence.isDeleted(threadId) ? null : threadId;
    drafts.save(userId, runtime.id, destination, {
        ...toUnsentDraft(draft),
        sessionId: !threadId && (get(activeRunAtom) || get(sendingInShownChatAtom))
            ? get(shownSessionIdAtom) ?? undefined : undefined,
        files: [],
        fileKeys: draft.files.map(file => file.extKey),
    });
}
