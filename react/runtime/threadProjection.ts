import { serverThreadBlockedAtom, threadConflictAtom, viewedHistoryRevisionAtom } from "../../src/services/agentRuns/threadAdmission";
import { claimHolderOf } from "../../src/services/agentRuns/threadWriter";
import { atom } from "jotai";
import { currentThreadIdAtom } from "@beaver/agent-core/run-state/atoms";
import type { WindowRuntime } from "../../src/runtime/instance";
import type { ThreadPresenceSnapshot } from "../../src/services/threads/threadPresence";
import { store } from "../store";
import { newThreadAtom, recentThreadsAtom, shownThreadLoadFailureAtom } from "../atoms/threads";
import { THREAD_DELETED_EVENT } from "../../src/services/threads/threadRepository";
import { currentMessageContentAtom, draftProjectIdAtom } from "../atoms/messageComposition";
import { addPopupMessageAtom, closeOtherChatNoticesAtom } from "../utils/popupMessageUtils";
import { MESSAGE_BACK_NOTICE_ID, takeUnsentMessageAtom } from "../atoms/unsentMessages";
import { userIdAtom } from "../atoms/auth";
import { DRAFTS_CHANGED } from "../../src/services/threads/chatDrafts";
import { threadNavigationSeqAtom } from "../atoms/threadNavigation";
import { shownSessionIdAtom } from "../atoms/runActivity";
import {
    draftStorageErrorAtom,
    storedChatDraftsAtom,
    projectsAtom,
    projectsFailedAtom,
    threadEntitiesAtom,
    threadViewsAtom,
    pinsPendingAtom,
    sortThreadsByUpdatedAt,
} from "../atoms/threadList";

/** Shown when another device deleted the chat and the window's message moved to a new chat. */
export const DELETED_ELSEWHERE_NOTICE = "This chat was deleted on another device. Your draft is in a new chat.";

export const threadPresenceAtom = atom<ThreadPresenceSnapshot>({
    claims: [],
    history: {},
    deleted: [],
});
export const threadDeletedAtom = atom((get) => {
    const id = get(currentThreadIdAtom);
    return !!id && get(threadPresenceAtom).deleted.includes(id);
});
/**
 * The open chat's history revision in this instance moved since the window
 * loaded it, while the session the window shows holds no claim on the chat.
 * A deletion moves it, and so does releasing any claim on the chat, even one
 * whose writer changed nothing; changes on other devices do not.
 */
export const threadHistoryStaleAtom = atom((get) => {
    const id = get(currentThreadIdAtom);
    if (!id) return false;
    const presence = get(threadPresenceAtom);
    const shown = get(shownSessionIdAtom);
    const ownsThread = !!shown && presence.claims.some(
        (claim) => claim.threadId === id && claim.ownerId === claimHolderOf(shown),
    );
    return !ownsThread && (presence.history[id] ?? 0) !== get(viewedHistoryRevisionAtom);
});

export function attachThreadProjection(runtime: WindowRuntime): void {
    const instance = Zotero.Beaver;
    const refreshDrafts = () => {
        store.set(storedChatDraftsAtom, instance.db?.chatDrafts?.list(store.get(userIdAtom)) ?? []);
        store.set(draftStorageErrorAtom, instance.db?.chatDrafts?.storageError ?? null);
    };
    instance.runtime.subscribeWindow(runtime, DRAFTS_CHANGED, refreshDrafts);
    const removeDrafts = store.sub(userIdAtom, refreshDrafts);
    refreshDrafts();
    let generation: number | undefined;
    const removeCache = instance.threads.subscribe((snapshot) => {
        if (runtime.status === "closing") return;
        const selected = store.get(draftProjectIdAtom);
        // Account reset empties the list before the outgoing draft is parked.
        if (generation === snapshot.generation && selected && store.get(projectsAtom).some(p => p.id === selected) && !snapshot.projects.some(p => p.id === selected)) {
            store.set(draftProjectIdAtom, null);
        }
        generation = snapshot.generation;
        store.set(projectsAtom, snapshot.projects);
        store.set(projectsFailedAtom, snapshot.projectsFailed);
        store.set(threadEntitiesAtom, snapshot.entities);
        store.set(threadViewsAtom, snapshot.views);
        store.set(pinsPendingAtom, snapshot.pins);
        store.set(
            recentThreadsAtom,
            sortThreadsByUpdatedAt([...snapshot.entities.values()]).slice(0, 6),
        );
    });
    const removePresence = instance.presence.subscribe((snapshot) => {
        if (runtime.status !== "closing")
            store.set(threadPresenceAtom, snapshot);
    });
    // Opening a window does not refresh the session's saved history.
    const view = () => store.set(closeOtherChatNoticesAtom, store.get(currentThreadIdAtom));
    const removeView = store.sub(currentThreadIdAtom, view);
    view();
    // When the shown chat is deleted (here or on another device), move the
    // window to a new chat, keeping its message box. Messages that were on
    // their way into the chat are kept by `InstanceAgentRuns.chatDeleted` and
    // taken by the new chat. Only a deletion on another device that moved a
    // message gets a notice.
    instance.runtime.subscribeWindow(runtime, THREAD_DELETED_EVENT, (detail: { threadId?: string; deletedHere?: boolean } | undefined) => {
        if (!detail?.threadId || store.get(currentThreadIdAtom) !== detail.threadId) return;
        const typed = store.get(currentMessageContentAtom).trim().length > 0;
        void Promise.resolve(store.set(newThreadAtom, { window: runtime.hostWindow, preserveDraft: true, leaveUnsent: true })).then(async (navigation) => {
            // A navigation that overtook this one decides what the window shows.
            if (typeof navigation !== 'number') return;
            // Only a message from the deleted chat is news, not one already
            // kept for a new chat (which is taken all the same).
            const restored = await store.set(takeUnsentMessageAtom, null);
            if (detail.deletedHere || runtime.status === 'closing' || store.get(threadNavigationSeqAtom) !== navigation) return;
            // Replaces the notice the restore shows.
            if (typed || restored?.fromDeletedChat) {
                const text = restored?.mergeNotice
                    ? `This chat was deleted on another device. ${restored.mergeNotice}`
                    : DELETED_ELSEWHERE_NOTICE;
                store.set(addPopupMessageAtom, { id: MESSAGE_BACK_NOTICE_ID, type: 'warning', title: 'Chat deleted', text, expire: true });
            }
        });
    });
    instance.runtime.addWindowCleanup(runtime, () => {
        removeDrafts();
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
