import { serverThreadBlockedAtom, threadConflictAtom, viewedHistoryRevisionAtom } from "../../src/services/agentRuns/threadAdmission";
import { getSessionPort } from "../../src/services/agentRuns/runSession";
import { claimHolderOf } from "../../src/services/agentRuns/threadWriter";
import { atom } from "jotai";
import {
    currentThreadIdAtom,
    currentThreadNameAtom,
} from "@beaver/agent-core/run-state/atoms";
import type { WindowRuntime } from "../../src/runtime/instance";
import type { ThreadPresenceSnapshot } from "../../src/services/threads/threadPresence";
import { store } from "../store";
import { newThreadAtom, recentThreadsAtom, shownThreadLoadFailureAtom } from "../atoms/threads";
import { THREAD_DELETED_EVENT } from "../../src/services/threads/threadRepository";
import { currentMessageContentAtom } from "../atoms/messageComposition";
import { addPopupMessageAtom, closeOtherChatNoticesAtom } from "../utils/popupMessageUtils";
import { MESSAGE_BACK_NOTICE_ID, messageBackNotice, takeUnsentMessageAtom } from "../atoms/unsentMessages";
import { threadNavigationSeqAtom } from "../atoms/threadNavigation";

/** Shown when the window's message box moves to a new chat because another device deleted the chat it was in. */
export const DELETED_ELSEWHERE_NOTICE = "This chat was deleted on another device. Your message is in a new chat.";
/** Why a message on its way into a chat deleted in this Zotero is in a new chat's message box instead. */
export const DELETED_HERE_REASON = "This chat was deleted.";
import { runSessionStore } from './runSessionStore';
import {
    threadEntitiesAtom,
    threadViewsAtom,
    pinsPendingAtom,
    sortThreadsByUpdatedAt,
} from "../atoms/threadList";
export const threadPresenceAtom = atom<ThreadPresenceSnapshot>({
    revision: 0,
    claims: [],
    viewers: [],
    history: {},
    deleted: [],
});
export const threadDeletedAtom = atom((get) => {
    const id = get(currentThreadIdAtom);
    return !!id && get(threadPresenceAtom).deleted.includes(id);
});
/**
 * The open chat's history changed in this instance since the window loaded
 * it, by something other than the session it shows (a deletion, a write
 * this window's session did not make).
 */
export const threadHistoryStaleAtom = atom((get) => {
    const id = get(currentThreadIdAtom);
    const presence = get(threadPresenceAtom);
    // Writes of the session shown keep its history current.
    const ownsThread = presence.claims.some(
        (claim) => claim.threadId === id && claim.ownerId === shownSessionClaimHolder(),
    );
    return (
        !!id &&
        !ownsThread &&
        (presence.history[id] ?? 0) !==
            get(viewedHistoryRevisionAtom)
    );
});
/** Who the presence claims of the session this window shows are held by. */
function shownSessionClaimHolder(): string | null {
    try {
        return claimHolderOf(getSessionPort().sessionId);
    } catch {
        return null;
    }
}

export function attachThreadProjection(runtime: WindowRuntime): void {
    const instance = Zotero.Beaver;
    const removeCache = instance.threads.subscribe((snapshot) => {
        if (runtime.status === "closing") return;
        store.set(threadEntitiesAtom, snapshot.entities);
        store.set(threadViewsAtom, snapshot.views);
        store.set(pinsPendingAtom, snapshot.pins);
        store.set(
            recentThreadsAtom,
            sortThreadsByUpdatedAt([...snapshot.entities.values()]).slice(0, 6),
        );
        const id = store.get(currentThreadIdAtom);
        const entity = id ? snapshot.entities.get(id) : undefined;
        if (entity) runSessionStore().set(currentThreadNameAtom, entity.name);
    });
    const removePresence = instance.presence.subscribe((snapshot) => {
        if (runtime.status !== "closing")
            store.set(threadPresenceAtom, snapshot);
    });
    const view = () => {
        const id = store.get(currentThreadIdAtom);
        store.set(closeOtherChatNoticesAtom, id);
        instance.presence.view(runtime.id, id);
        runSessionStore().set(
            viewedHistoryRevisionAtom,
            id ? (instance.presence.getSnapshot().history[id] ?? 0) : 0,
        );
    };
    const removeView = store.sub(currentThreadIdAtom, view);
    view();
    // A chat deleted in this Zotero, from any window, or found deleted on
    // the server: this window leaves it for a new chat, keeping what its
    // message box holds. A message on its way into the chat, or kept for it,
    // is kept for a new chat by the instance (`InstanceAgentRuns.chatDeleted`):
    // the new chat takes it. When text moved to the new chat, the window
    // says so; typing in a chat the user deleted here needs no word.
    instance.runtime.subscribeWindow(runtime, THREAD_DELETED_EVENT, (detail: { threadId?: string; deletedHere?: boolean } | undefined) => {
        if (!detail?.threadId || store.get(currentThreadIdAtom) !== detail.threadId) return;
        const typed = store.get(currentMessageContentAtom).trim().length > 0;
        void Promise.resolve(store.set(newThreadAtom, { window: runtime.hostWindow, preserveDraft: true, leaveUnsent: true })).then(async (navigation) => {
            // Only once the new chat is shown: a navigation that overtook it decides what the window shows.
            if (typeof navigation !== 'number') return;
            // Only a message of the deleted chat is news here, not one the
            // window kept for a new chat before (which it takes all the same).
            const moved = !!instance.agentRuns?.peekUnsentMessage(runtime.id, null)?.fromDeletedChat;
            const taken = await store.set(takeUnsentMessageAtom, null) && moved;
            if (runtime.status === 'closing' || store.get(threadNavigationSeqAtom) !== navigation) return;
            // One notice, in place of the one a joined message shows.
            if (!detail.deletedHere && (typed || taken)) {
                store.set(addPopupMessageAtom, { id: MESSAGE_BACK_NOTICE_ID, type: 'warning', title: 'Chat deleted', text: DELETED_ELSEWHERE_NOTICE, expire: true });
            } else if (detail.deletedHere && taken) {
                store.set(addPopupMessageAtom, messageBackNotice(`${DELETED_HERE_REASON} `));
            }
        });
    });
    instance.runtime.addWindowCleanup(runtime, () => {
        removeCache();
        removePresence();
        removeView();
    });
}

export const threadReadOnlyAtom = atom(
    (get) =>
        get(serverThreadBlockedAtom) ||
        !!get(threadConflictAtom) ||
        get(threadDeletedAtom) ||
        get(threadHistoryStaleAtom) ||
        !!get(shownThreadLoadFailureAtom),
);
