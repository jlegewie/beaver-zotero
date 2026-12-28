import type { ProjectSummary } from '@beaver/agent-core/transport/threadService';
import type { ChatDraft, ChatDraftStore } from "../../src/services/threads/chatDrafts";
import { atom } from "jotai";
import { runActivityAtom } from "./runActivity";
import { currentThreadIdAtom } from "@beaver/agent-core/run-state/atoms";
import type {
    ThreadData,
    ThreadListViewState,
    PinLock,
} from "../../src/services/threads/types";
import type { ThreadRepository } from "../../src/services/threads/threadRepository";
export {
    EMPTY_THREAD_VIEW,
    THREAD_PAGE_SIZE,
    MAX_PINNED,
    THREAD_VIEW_TTL,
    PIN_LOCK_TTL_MS,
    isPinPending,
    threadViewKey,
    sortThreadsByUpdatedAt,
    resolveThreadView,
    selectPinnedThreads,
} from "../../src/services/threads/threadRepository";
export type {
    ThreadWriteStamp,
    ThreadListViewState,
    PinLock,
} from "../../src/services/threads/types";

export const draftStorageErrorAtom = atom<ChatDraftStore['storageError']>(null);
export const deletedDraftsAtom = atom<ChatDraft[]>([]);
export const storedChatDraftsAtom = atom<ChatDraft[]>([]);
// A follow-up belongs to the pending first turn. If that turn ends without
// an id, the text becomes available again as a first message.
export const chatDraftsAtom = atom(get => {
    const drafts = get(storedChatDraftsAtom);
    return drafts.filter(({ threadId, sessionId }) => threadId || !sessionId ||
        !get(runActivityAtom).some(run => run.sessionId === sessionId));
});
export const draftThreadIdsAtom = atom(get => new Set(get(chatDraftsAtom).map(record => record.threadId)));

/** Keep the user's choices when they reopen history in this window. */
export const collapsedHistorySectionsAtom = atom({ Pinned: false, Projects: false, Recent: false });

/** Window-local projections; only the instance repository performs network/cache writes. */
export const projectsAtom = atom<readonly ProjectSummary[]>([]);
export const projectsFailedAtom = atom(false);
export type ProjectEditorState = { project?: ProjectSummary; moveThreadId?: string; select?: boolean };
export const projectEditorAtom = atom<ProjectEditorState | null>(null);
export const threadEntitiesAtom = atom<Map<string, ThreadData>>(new Map());
export const threadViewsAtom = atom<Map<string, ThreadListViewState>>(
    new Map(),
);
export const pinsPendingAtom = atom<Map<string, PinLock>>(new Map());
export const loadThreadPageAtom = atom(
    null,
    (_get, _set, request: Parameters<ThreadRepository["loadThreadPage"]>[0]) =>
        Zotero.Beaver.threads.loadThreadPage(request),
);
export const loadMoreThreadsAtom = atom(
    null,
    (_get, _set, request: Parameters<ThreadRepository["loadMoreThreads"]>[0]) =>
        Zotero.Beaver.threads.loadMoreThreads(request),
);
export const loadPinnedThreadsAtom = atom(
    null,
    (
        _get,
        _set,
        request: Parameters<ThreadRepository["loadPinnedThreads"]>[0],
    ) => Zotero.Beaver.threads.loadPinnedThreads(request),
);
export const loadThreadsByItemAtom = atom(
    null,
    (
        _get,
        _set,
        request: Parameters<ThreadRepository["loadThreadsByItem"]>[0],
    ) => Zotero.Beaver.threads.loadThreadsByItem(request),
);
export const setThreadPinnedAtom = atom(
    null,
    (_get, _set, request: Parameters<ThreadRepository["setThreadPinned"]>[0]) =>
        Zotero.Beaver.threads.setThreadPinned(request),
);
export const currentThreadPinnedAtom = atom<boolean | null>((get) => {
    const id = get(currentThreadIdAtom);
    return id ? (get(threadEntitiesAtom).get(id)?.isPinned ?? null) : null;
});
