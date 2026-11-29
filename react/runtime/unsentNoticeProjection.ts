import { logger } from '@beaver/agent-core/platform/logger';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { UNSENT_MESSAGES_EVENT, type KeptUnsentMessage } from '../../src/services/agentRuns/unsentMessages';
import type { WindowRuntime } from '../../src/runtime/instance';
import { popupMessagesAtom } from '../atoms/ui';
import { removePopupMessageAtom } from '../utils/popupMessageUtils';
import { isUnsentNoticeOf, takeUnsentMessageAtom, UNSENT_NOTICE_PREFIX } from '../atoms/unsentMessages';
import { store } from '../store';

/**
 * Close this window's "Message not sent" notices whose message is no longer
 * kept: a window took it back into its message box (this one or another), or
 * it was dropped (its chat deleted, the account changed).
 */
function closeTakenNotices(kept: readonly KeptUnsentMessage[], windowId: string): void {
    for (const popup of store.get(popupMessagesAtom)) {
        if (!popup.id.startsWith(UNSENT_NOTICE_PREFIX) || kept.some((message) => isUnsentNoticeOf(popup.id, message, windowId))) continue;
        store.set(removePopupMessageAtom, popup.id);
    }
}

/**
 * Take a message kept for the chat this window shows back into its message
 * box: one of that chat, or, while it shows a chat the server has not named,
 * one for a new chat that is the window's own or whose window closed. The
 * take checks again once the message's items are looked up, and only one
 * window gets it; the window that sent it tries first. After the current
 * task: the window may be switching chats right now.
 */
function takeShownMessages(kept: readonly KeptUnsentMessage[], windowId: string): void {
    const shown = store.get(currentThreadIdAtom);
    for (const { threadId, windowId: sender } of kept) {
        if (threadId ? threadId !== shown : shown || (sender !== null && sender !== windowId)) continue;
        const take = () => {
            void Promise.resolve(store.set(takeUnsentMessageAtom, threadId))
                .catch((error) => logger(`unsentMessages: putting a message back failed: ${error}`, 1));
        };
        if (sender === windowId) void Promise.resolve().then(take);
        else setTimeout(take, 0);
    }
}

/** Where the instance keeps unsent messages now (`UNSENT_MESSAGES_EVENT`), as window `windowId` follows it. */
export function followUnsentMessages(detail: unknown, windowId: string): void {
    const kept = Array.isArray(detail) ? (detail as KeptUnsentMessage[]) : [];
    closeTakenNotices(kept, windowId);
    takeShownMessages(kept, windowId);
}

/**
 * Follow where the instance keeps unsent messages, which it publishes
 * whenever that changes; the subscription ends with the window.
 */
export function attachUnsentNoticeProjection(runtime: WindowRuntime): void {
    if (!Zotero.Beaver?.agentRuns) return;
    Zotero.Beaver.runtime.subscribeWindow(runtime, UNSENT_MESSAGES_EVENT, (detail: unknown) => followUnsentMessages(detail, runtime.id));
}
