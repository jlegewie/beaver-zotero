import { UNSENT_MESSAGES_EVENT, type KeptUnsentMessage } from '../../src/services/agentRuns/unsentMessages';
import type { WindowRuntime } from '../../src/runtime/instance';
import { popupMessagesAtom } from '../atoms/ui';
import { removePopupMessageAtom } from '../utils/popupMessageUtils';
import { isUnsentNoticeOf, UNSENT_NOTICE_PREFIX } from '../atoms/unsentMessages';
import { store } from '../store';

/** Whether this window (`windowId`) still has a kept message to take for the notice `noticeId`. */
function noticeStillKept(noticeId: string, kept: readonly KeptUnsentMessage[], windowId: string): boolean {
    return kept.some((message) => isUnsentNoticeOf(noticeId, message, windowId));
}

/**
 * Close this window's "Message not sent" notices whose message is no longer
 * kept: a window took it back into its message box (this one or another), or
 * it was dropped (its chat deleted, the account changed). The instance
 * publishes where messages are kept whenever that changes.
 */
function closeTakenNotices(kept: unknown, windowId: string): void {
    const messages = Array.isArray(kept) ? (kept as KeptUnsentMessage[]) : [];
    for (const popup of store.get(popupMessagesAtom)) {
        if (!popup.id.startsWith(UNSENT_NOTICE_PREFIX) || noticeStillKept(popup.id, messages, windowId)) continue;
        store.set(removePopupMessageAtom, popup.id);
    }
}

/** Follow where the instance keeps unsent messages; the subscription ends with the window. */
export function attachUnsentNoticeProjection(runtime: WindowRuntime): void {
    if (!Zotero.Beaver?.agentRuns) return;
    Zotero.Beaver.runtime.subscribeWindow(runtime, UNSENT_MESSAGES_EVENT, (kept: unknown) => closeTakenNotices(kept, runtime.id));
}
