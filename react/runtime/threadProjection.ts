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
import { addPopupMessageAtom } from "../utils/popupMessageUtils";

/** Shown when the window's message box moves to a new chat because another device deleted the chat it was in. */
export const DELETED_ELSEWHERE_NOTICE = "This chat was deleted on another device. Your message is in a new chat.";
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
    // message box holds. Text the user was about to send into a chat another
    // device deleted moves with it, and the window says so.
    instance.runtime.subscribeWindow(runtime, THREAD_DELETED_EVENT, (detail: { threadId?: string; deletedHere?: boolean } | undefined) => {
        if (!detail?.threadId || store.get(currentThreadIdAtom) !== detail.threadId) return;
        const keptText = !detail.deletedHere && store.get(currentMessageContentAtom).trim().length > 0;
        void Promise.resolve(store.set(newThreadAtom, { window: runtime.hostWindow, preserveDraft: true })).then((navigation) => {
            // Only once the new chat is shown: a navigation that overtook it decides what the window shows.
            if (keptText && typeof navigation === 'number') store.set(addPopupMessageAtom, { type: 'warning', text: DELETED_ELSEWHERE_NOTICE, expire: true });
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
