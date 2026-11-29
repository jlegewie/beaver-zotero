import { logger } from '@beaver/agent-core/platform/logger';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { UNSENT_MESSAGES_EVENT, type KeptUnsentMessage } from '../../src/services/agentRuns/unsentMessages';
import type { WindowRuntime } from '../../src/runtime/instance';
import { popupMessagesAtom } from '../atoms/ui';
import { removePopupMessageAtom } from '../utils/popupMessageUtils';
import { isUnsentNoticeOf, takeUnsentMessageAtom, UNSENT_NOTICE_PREFIX } from '../atoms/unsentMessages';
import { store } from '../store';

/** Close this window's "Message not sent" notices whose message is no longer kept (taken by a window, or dropped). */
function closeTakenNotices(kept: readonly KeptUnsentMessage[], windowId: string): void {
    for (const popup of store.get(popupMessagesAtom)) {
        if (!popup.id.startsWith(UNSENT_NOTICE_PREFIX) || kept.some((message) => isUnsentNoticeOf(popup.id, message, windowId))) continue;
        store.set(removePopupMessageAtom, popup.id);
    }
}

/**
 * Restore kept messages for the chat this window shows: that chat's, or while
 * it shows an unnamed chat, a new-chat message of its own or of a closed
 * window. `takeUnsentMessageAtom` re-checks after resolving items, so only one
 * window gets it; the sending window tries first (microtask). Others wait a
 * task, since this window may be switching chats right now.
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

/** Handle an `UNSENT_MESSAGES_EVENT` for window `windowId`. */
export function followUnsentMessages(detail: unknown, windowId: string): void {
    const kept = Array.isArray(detail) ? (detail as KeptUnsentMessage[]) : [];
    closeTakenNotices(kept, windowId);
    takeShownMessages(kept, windowId);
}

/** Subscribe the window to `UNSENT_MESSAGES_EVENT`; the subscription ends with the window. */
export function attachUnsentNoticeProjection(runtime: WindowRuntime): void {
    if (!Zotero.Beaver?.agentRuns) return;
    Zotero.Beaver.runtime.subscribeWindow(runtime, UNSENT_MESSAGES_EVENT, (detail: unknown) => followUnsentMessages(detail, runtime.id));
}
