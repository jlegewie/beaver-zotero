import { ZOTERO_AGENT_NAME } from "@beaver/agent-core/protocol/agentProtocol";
import {
    threadService,
    setThreadAgentName,
    isThreadAgentMismatch,
    PIN_RECONCILE_TIMEOUT_MS,
} from "@beaver/agent-core/transport/threadService";
import { copyIn } from "../agentRuns/copyIn";
import { assertProjectAccess } from "./projectAccess";
import type { Project, ProjectDataV1, ProjectPatch, ProjectSummary, ZoteroInstanceRef } from "@beaver/agent-core/transport/threadService";
import { logger } from "@beaver/agent-core/platform/logger";
import { isThreadNotFound } from "@beaver/agent-core/types/apiErrors";
import {
    deduplicateByThread,
    threadModelToThreadData,
    isThreadInstanceMismatch,
} from "./threadMatches";
import { isTransientNetworkError } from "./isTransientNetworkError";
import { classifyChatLoadError } from "./chatLoadError";
import { currentZoteroInstanceRef } from "../../utils/zoteroInstanceIdentity";
import type {
    ThreadData,
    ThreadItemFilter,
    ThreadWriteStamp,
    PinLock,
    ThreadListViewState,
} from "./types";
export type {
    ThreadData,
    ThreadWriteStamp,
    PinLock,
    ThreadListViewState,
} from "./types";
interface LoadPageParams {
    projectId?: string;
    key: string;
    query: string;
    scope?: ZoteroInstanceRef;
    includeOtherCount: boolean;
    force?: boolean;
}
export interface ThreadRepositorySnapshot {
    projects: readonly ProjectSummary[];
    projectsFailed: boolean;
    revision: number;
    entities: Map<string, ThreadData>;
    views: Map<string, ThreadListViewState>;
    generation: number;
    pinSeq: number;
    pins: Map<string, PinLock>;
}
export const PIN_LOCK_TTL_MS = 30000;
export function isPinPending(
    pins: Map<string, PinLock>,
    threadId: string,
): boolean {
    const lock = pins.get(threadId);
    return lock !== undefined && Date.now() - lock.claimedAt < PIN_LOCK_TTL_MS;
}
export const EMPTY_THREAD_VIEW: ThreadListViewState = {
    ids: [],
    cursor: null,
    hasMore: false,
    otherInstanceCount: null,
    pinnedLoadedAt: 0,
    status: "idle",
    error: null,
    loadedAt: 0,
};
export const THREAD_PAGE_SIZE = 15;
export const MAX_PINNED = 50;
export const THREAD_VIEW_TTL = 60000;
// Inactive search and item lists only. The plain history lists are shared
// by the home screen, history and the pin menu.
export const MAX_IDLE_THREAD_VIEWS = 32;
function isPlainView(key: string): boolean {
    return /^[^|]*\|\|\|(?:all|scoped:[^|]*)$/.test(key);
}
export function threadViewKey(params: {
    userId: string;
    query?: string;
    showAll: boolean;
    scope?: ZoteroInstanceRef | null;
    filter?: ThreadItemFilter | null;
}): string {
    const { userId, query = "", showAll, scope, filter } = params;
    if (filter) {
        return `${userId}|item:${filter.libraryId}:${filter.keys.join("+")}|${query}|unscoped`;
    }
    const scopePart = showAll
        ? "all"
        : `scoped:${scope?.zoteroUserId ?? ""}:${scope?.zoteroLocalId ?? ""}`;
    return `${userId}||${query}|${scopePart}`;
}
function mergeIds(existing: string[], incoming: string[]): string[] {
    if (incoming.length === 0) return existing;
    const seen = new Set(existing);
    const added = incoming.filter((id) => !seen.has(id));
    return added.length === 0 ? existing : [...existing, ...added];
}
const RETRY_BACKOFF_MS = 30000;
const pageRequestKey = (key: string) => `${key}|page`;
const isViewFresh = (view: ThreadListViewState) =>
    view.status === "ready" && Date.now() - view.loadedAt < THREAD_VIEW_TTL;
export function sortThreadsByUpdatedAt<T extends { updatedAt: string }>(threads: readonly T[]): T[] {
    // By time, not text: server and local timestamps differ in format.
    return [...threads].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
}
export function resolveThreadView(
    view: ThreadListViewState,
    entities: Map<string, ThreadData>,
): ThreadData[] {
    const rows: ThreadData[] = [];
    for (const id of view.ids) {
        const entity = entities.get(id);
        if (entity) rows.push(entity);
    }
    return sortThreadsByUpdatedAt(rows);
}
export function selectPinnedThreads(
    entities: Map<string, ThreadData>,
    scope: ZoteroInstanceRef | null | undefined,
): ThreadData[] {
    const pinned: ThreadData[] = [];
    for (const thread of entities.values()) {
        if (thread.isPinned && !isThreadInstanceMismatch(scope ?? null, thread))
            pinned.push(thread);
    }
    return sortThreadsByUpdatedAt(pinned);
}
/** Published to every window when a chat is deleted: `{ threadId, deletedHere }`. */
export const THREAD_DELETED_EVENT = "threads:deleted";

/**
 * How long a delete waits for a stopped response to end: first for its session
 * to release the claim (a retry may still be committing), then for the server.
 */
const DELETE_STOP_WAIT_MS = 30_000;
const DELETE_RETRY_MIN_MS = 250;
const DELETE_RETRY_MAX_MS = 3_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * How long parked cards set here (`setAwaitingInput`) override a list load
 * that reports none. The server parks a run only after its socket closes, so a
 * list loaded in between shows the chat waiting on nothing.
 */
const AWAITING_HOLD_MS = 15_000;

/**
 * Delete the chat on the server. The server answers `thread_busy` while a
 * stopped response is still ending; retry until `until` (ms since epoch; 0
 * tries once) while `current()` holds. Resolves `"gone"` when the server no
 * longer had the chat, else `"deleted"`.
 */
async function deleteOnServer(id: string, until: number, current: () => boolean): Promise<"deleted" | "gone"> {
    for (let wait = DELETE_RETRY_MIN_MS; ; wait = Math.min(wait * 2, DELETE_RETRY_MAX_MS)) {
        try {
            await threadService.deleteThread(id);
            return "deleted";
        } catch (error) {
            const code = (error as { code?: string } | null)?.code;
            if (code === "thread_not_found") return "gone";
            if (code !== "thread_busy" || Date.now() + wait > until) throw error;
        }
        await delay(wait);
        if (!current()) throw new Error("Chat is no longer available");
    }
}

/** Plugin-owned cache. Network continuations and locks outlive their requesting renderer. */
export class ThreadRepository {
    private metadataLoads = new Map<
        string,
        Promise<
            import("@beaver/agent-core/transport/threadService").ThreadModel
        >
    >();
    private projects: readonly ProjectSummary[] = [];
    private projectsFailed = false;
    private projectsLoadedAt = 0;
    private projectsVersion = 0;
    private loadingProjects = false;
    private revision = 0;
    private invalidationSeq = 0;
    private accountGeneration: number | undefined;
    private deletedProjects = new Set<string>();
    private tombstones = new Set<string>();
    private changedAt = new Map<string, number>();
    private mutationTails = new Map<string, Promise<unknown>>();
    private disposeSubscription?: () => void;
    /** `<generation>:<userId>` the default list was preloaded for. */
    private preloadedFor: string | null = null;
    /**
     * New chats listed by `rememberNewChat`. Every unfiltered list (no search,
     * no item filter) keeps them whatever a page load answers; only deletion
     * and an account change drop one.
     */
    private listedHere = new Set<string>();
    /** Chats of `listedHere` that a page load has returned: the server has them. */
    private listedByServer = new Set<string>();
    /** Chats whose parked cards were set here, with the time the hold expires (`AWAITING_HOLD_MS`). */
    private awaitingSetHere = new Map<string, number>();
    /**
     * When `touchThread` last dated each chat (`at`, ms): no page load dates it
     * earlier. `served` is the date the server last gave it, where its pages
     * rank it; a chat not touched shows the server's date itself.
     */
    private touchedAt = new Map<string, { at: number; served: number }>();
    private entities = new Map<string, ThreadData>();
    private views = new Map<string, ThreadListViewState>();
    private viewUsers = new Map<string, number>();
    private idleViews = new Set<string>();
    private generation = 0;
    private pinSeq = 0;
    private pins = new Map<string, PinLock>();
    private inFlight = new Set<string>();
    private retryAfter = new Map<string, number>();
    private pinLockSeq = 0;
    private listeners = new Set<(snapshot: ThreadRepositorySnapshot) => void>();
    stamp(): ThreadWriteStamp {
        return {
            generation: this.generation,
            pinSeq: this.pinSeq,
            revision: this.revision,
        };
    }
    getSnapshot(): ThreadRepositorySnapshot {
        return {
            revision: this.revision,
            projects: this.projects,
            projectsFailed: this.projectsFailed,
            entities: new Map(
                [...this.entities].map(([id, value]) => [id, { ...value }]),
            ),
            views: new Map(
                [...this.views].map(([id, value]) => [
                    id,
                    {
                        ...value,
                        ids: [...value.ids],
                        error: value.error ? { ...value.error } : null,
                    },
                ]),
            ),
            generation: this.generation,
            pinSeq: this.pinSeq,
            pins: new Map(
                [...this.pins].map(([id, value]) => [id, { ...value }]),
            ),
        };
    }
    subscribe(
        listener: (snapshot: ThreadRepositorySnapshot) => void,
    ): () => void {
        this.listeners.add(listener);
        listener(this.getSnapshot());
        return () => {
            this.listeners.delete(listener);
        };
    }
    /**
     * Whether a response to a request sent under `generation` (`stamp()`)
     * may still change the repository: the repository's generation is
     * unchanged (an account change or this repository's disposal starts a new
     * one), and the run registry is not shut down. Once shutdown has cleared
     * `addon.agentRuns`, only the generation guards, until disposal bumps it.
     */
    private owns(generation: number): boolean {
        return generation === this.generation && !Zotero.Beaver?.agentRuns?.isShutDown();
    }
    private change(patch: Partial<ThreadRepositorySnapshot>): void {
        Object.assign(this, patch);
        for (const listener of [...this.listeners]) {
            try {
                listener(this.getSnapshot());
            } catch (error) {
                logger(`Thread projection: ${error}`, 1);
            }
        }
    }
    upsertThreads({
        threads,
        stamp,
    }: {
        threads: ThreadData[];
        stamp: ThreadWriteStamp;
    }) {
        if (threads.length === 0) return;
        if (!this.owns(stamp.generation)) return;
        const pinsMovedSince = stamp.pinSeq !== this.pinSeq;
        const entities = this.entities;
        const next = new Map(entities);
        for (const thread of threads) {
            if (this.tombstones.has(thread.id)) continue;
            if (
                stamp.revision !== undefined &&
                (this.changedAt.get(thread.id) ?? 0) > stamp.revision
            )
                continue;
            const existing = pinsMovedSince
                ? entities.get(thread.id)
                : undefined;
            const entry = existing
                ? { ...thread, isPinned: existing.isPinned }
                : { ...thread };
            if (entry.projectId && this.deletedProjects.has(entry.projectId)) entry.projectId = null;
            if (!entry.awaitingInput && (this.awaitingSetHere.get(thread.id) ?? 0) > Date.now()) {
                entry.awaitingInput = entities.get(thread.id)?.awaitingInput ?? null;
            }
            // The server dates a chat by its runs, and may answer before it
            // has stored the run that `touchThread` dated, or have nothing to
            // store yet (a run waiting live on the user): never move it back.
            const touched = this.touchedAt.get(thread.id);
            if (touched) {
                const served = Date.parse(entry.updatedAt);
                this.touchedAt.set(thread.id, { at: touched.at, served });
                if (!(served >= touched.at)) entry.updatedAt = new Date(touched.at).toISOString();
            }
            next.set(thread.id, entry);
        }
        this.change({ entities: next });
    }
    private updateThread({
        id,
        update,
    }: {
        id: string;
        update: (thread: ThreadData) => ThreadData;
    }) {
        const entities = this.entities;
        const existing = entities.get(id);
        if (!existing) return;
        const next = new Map(entities);
        next.set(id, update(existing));
        this.changedAt.set(id, ++this.revision);
        this.change({ entities: next });
    }
    removeThread(id: string) {
        this.tombstones.add(id);
        this.listedHere.delete(id);
        this.listedByServer.delete(id);
        this.awaitingSetHere.delete(id);
        this.touchedAt.delete(id);
        this.changedAt.set(id, ++this.revision);
        const entities = this.entities;
        if (!entities.has(id)) return;
        const next = new Map(entities);
        next.delete(id);
        this.change({ entities: next });
    }
    /** A visible list, pending request or pin change keeps its view until
     * the last user releases it, even when another window searches. */
    retainView(key: string): () => void {
        if (isPlainView(key)) return () => {};
        this.idleViews.delete(key);
        this.viewUsers.set(key, (this.viewUsers.get(key) ?? 0) + 1);
        let released = false;
        return () => {
            if (released) return;
            released = true;
            const users = this.viewUsers.get(key);
            if (!users) return;
            if (users > 1) {
                this.viewUsers.set(key, users - 1);
                return;
            }
            this.viewUsers.delete(key);
            if (!this.views.has(key)) return;
            this.idleViews.add(key);
            if (this.idleViews.size <= MAX_IDLE_THREAD_VIEWS) return;
            const oldest = this.idleViews.values().next().value!;
            this.idleViews.delete(oldest);
            this.retryAfter.delete(pageRequestKey(oldest));
            this.retryAfter.delete(`${oldest}|by-item`);
            this.retryAfter.delete(`${oldest}|pinned`);
            const views = new Map(this.views);
            views.delete(oldest);
            this.change({ views });
        };
    }
    private patchView(
        key: string,
        generation: number,
        patch: (view: ThreadListViewState) => ThreadListViewState,
    ): void {
        if (!this.owns(generation)) return;
        const views = this.views;
        const next = new Map(views);
        next.set(key, patch(views.get(key) ?? EMPTY_THREAD_VIEW));
        this.change({ views: next });
    }
    private async runViewLoad(options: {
        label: string;
        key: string;
        requestKey: string;
        skip: (view: ThreadListViewState) => boolean;
        force?: boolean;
        tracksStatus?: boolean;
        run: (
            stamp: ThreadWriteStamp,
            view: ThreadListViewState,
        ) => Promise<(view: ThreadListViewState) => ThreadListViewState>;
    }): Promise<void> {
        const {
            label,
            key,
            requestKey,
            skip,
            force = false,
            tracksStatus = true,
            run,
        } = options;
        const stamp = this.stamp();
        const view = this.views.get(key) ?? EMPTY_THREAD_VIEW;
        if (skip(view)) return;
        if (!force) {
            const until = this.retryAfter.get(requestKey);
            if (until !== undefined && Date.now() < until) return;
        }
        if (this.inFlight.has(requestKey)) return;
        const release = this.retainView(key);
        this.inFlight.add(requestKey);
        const ownsStore = () => this.owns(stamp.generation);
        try {
            if (tracksStatus) {
                this.patchView(key, stamp.generation, (v) => ({
                    ...v,
                    status: "loading",
                }));
            }
            const patch = await run(stamp, view);
            this.patchView(key, stamp.generation, (v) => {
                const result = patch(v);
                return stamp.revision === this.revision
                    ? result
                    : {
                          ...result,
                          loadedAt: -++this.invalidationSeq,
                          pinnedLoadedAt: -this.invalidationSeq,
                      };
            });
            if (ownsStore()) this.retryAfter.delete(requestKey);
        } catch (error) {
            logger(`${label}: ${error}`, 1);
            if (ownsStore())
                this.retryAfter.set(requestKey, Date.now() + RETRY_BACKOFF_MS);
            if (tracksStatus) {
                this.patchView(key, stamp.generation, (v) => ({
                    ...v,
                    status: "error",
                    error: classifyChatLoadError(error),
                }));
            }
        } finally {
            if (ownsStore()) this.inFlight.delete(requestKey);
            release();
        }
    }
    async loadThreadPage({
        projectId,
        key,
        query,
        scope,
        includeOtherCount,
        force = false,
    }: LoadPageParams) {
        scope = scope ? { ...scope } : undefined;
        return this.runViewLoad({
            label: "loadThreadPageAtom",
            key,
            requestKey: pageRequestKey(key),
            skip: (view) => !force && isViewFresh(view),
            force,
            run: async (stamp) => {
                const response = query
                    ? await threadService.searchThreads(
                          query,
                          THREAD_PAGE_SIZE,
                          null,
                          scope,
                      )
                    : await threadService.getPaginatedThreads(
                          THREAD_PAGE_SIZE,
                          null,
                          scope,
                          includeOtherCount,
                          projectId,
                      );
                const rows = response.data.map(threadModelToThreadData);
                for (const row of rows) if (this.listedHere.has(row.id)) this.listedByServer.add(row.id);
                const gone = query || projectId ? [] : this.awaitingNotReturned(rows, response.has_more, scope);
                this.upsertThreads({ threads: [...rows, ...gone], stamp });
                const ids = rows.map((t) => t.id);
                return (v) => ({
                    ...v,
                    ids: query ? ids : mergeIds(ids, [...this.listedHere].filter(id =>
                        !projectId || this.entities.get(id)?.projectId === projectId)),
                    cursor: response.next_cursor,
                    hasMore: response.has_more,
                    otherInstanceCount:
                        response.other_instance_count ?? v.otherInstanceCount,
                    status: "ready",
                    error: null,
                    loadedAt: Date.now(),
                });
            },
        });
    }
    /**
     * A first page lists every chat of its scope updated since its oldest row
     * (every chat, with no more pages). A chat waiting for the user that
     * belongs in it but was not returned is gone from the server, e.g. deleted
     * on another device, so it no longer waits: returned here with no
     * `awaitingInput`, it leaves "Needs your input" and its count. The upsert
     * leaves alone chats changed here since the request began and parked cards
     * just set here; a chat listed here counts only once a page returned it.
     * A chat is placed by the date the server gave it, not one `touchThread`
     * moved ahead of the server's.
     */
    private awaitingNotReturned(
        rows: ThreadData[],
        hasMore: boolean,
        scope: ZoteroInstanceRef | undefined,
    ): ThreadData[] {
        const returned = new Set(rows.map((row) => row.id));
        const oldest = hasMore ? Date.parse(rows.at(-1)?.updatedAt ?? "") : -Infinity;
        if (Number.isNaN(oldest)) return [];
        const served = (thread: ThreadData) => this.touchedAt.get(thread.id)?.served ?? Date.parse(thread.updatedAt);
        return [...this.entities.values()]
            .filter((thread) =>
                !!thread.awaitingInput
                && !returned.has(thread.id)
                && (!this.listedHere.has(thread.id) || this.listedByServer.has(thread.id))
                && !isThreadInstanceMismatch(scope ?? null, { zoteroUserId: thread.zoteroUserId, zoteroLocalId: thread.zoteroLocalId })
                && !isThreadAgentMismatch({ agent_name: thread.agentName })
                && served(thread) > oldest)
            // With the server's date, which the upsert records again.
            .map((thread) => ({ ...thread, awaitingInput: null, updatedAt: new Date(served(thread)).toISOString() }));
    }
    async loadMoreThreads({
        projectId,
        key,
        query,
        scope,
    }: {
        key: string;
        projectId?: string;
        query: string;
        scope?: ZoteroInstanceRef;
    }) {
        scope = scope ? { ...scope } : undefined;
        return this.runViewLoad({
            label: "loadMoreThreadsAtom",
            key,
            requestKey: pageRequestKey(key),
            skip: (view) => !view.hasMore || !view.cursor,
            force: true,
            run: async (stamp, view) => {
                const response = query
                    ? await threadService.searchThreads(
                          query,
                          THREAD_PAGE_SIZE,
                          view.cursor,
                          scope,
                      )
                    : await threadService.getPaginatedThreads(
                          THREAD_PAGE_SIZE,
                          view.cursor,
                          scope,
                          false,
                          projectId,
                      );
                const rows = response.data.map(threadModelToThreadData);
                for (const row of rows) if (this.listedHere.has(row.id)) this.listedByServer.add(row.id);
                this.upsertThreads({ threads: rows, stamp });
                return (v) => ({
                    ...v,
                    ids: mergeIds(
                        v.ids,
                        rows.map((t) => t.id),
                    ),
                    cursor: response.next_cursor,
                    hasMore: response.has_more,
                    status: "ready",
                    error: null,
                    loadedAt: Date.now(),
                });
            },
        });
    }
    async loadPinnedThreads({
        key,
        scope,
        force = false,
    }: {
        key: string;
        scope?: ZoteroInstanceRef;
        force?: boolean;
    }) {
        scope = scope ? { ...scope } : undefined;
        return this.runViewLoad({
            label: "loadPinnedThreadsAtom",
            key,
            requestKey: `${key}|pinned`,
            tracksStatus: false,
            skip: (view) =>
                !force &&
                !!view.pinnedLoadedAt &&
                Date.now() - view.pinnedLoadedAt < THREAD_VIEW_TTL,
            force,
            run: async (stamp) => {
                const rows = (
                    await threadService.getStarredThreads(MAX_PINNED, scope)
                ).map(threadModelToThreadData);
                this.upsertThreads({ threads: rows, stamp });
                this.reconcilePinnedFlags({ rows, stamp, scope });
                return (v) => ({ ...v, pinnedLoadedAt: Date.now() });
            },
        });
    }
    private reconcilePinnedFlags({
        rows,
        stamp,
        scope,
    }: {
        rows: ThreadData[];
        stamp: ThreadWriteStamp;
        scope?: ZoteroInstanceRef;
    }): void {
        if (rows.length >= MAX_PINNED) return;
        if (!this.owns(stamp.generation)) return;
        if (stamp.revision !== this.revision || stamp.pinSeq !== this.pinSeq)
            return;
        const stillPinned = new Set(rows.map((t) => t.id));
        const entities = this.entities;
        const next = new Map(entities);
        let changed = false;
        for (const [id, thread] of entities) {
            if (!thread.isPinned || stillPinned.has(id)) continue;
            if (isThreadInstanceMismatch(scope ?? null, thread)) continue;
            if (isThreadAgentMismatch({ agent_name: thread.agentName }))
                continue;
            next.set(id, { ...thread, isPinned: false });
            changed = true;
        }
        if (changed) this.change({ entities: next });
    }
    async loadThreadsByItem({
        key,
        filter,
        force = false,
    }: {
        key: string;
        filter: ThreadItemFilter;
        force?: boolean;
    }) {
        filter = { ...filter, keys: [...filter.keys] };
        return this.runViewLoad({
            label: "loadThreadsByItemAtom",
            key,
            requestKey: `${key}|by-item`,
            skip: (view) => !force && isViewFresh(view),
            force,
            run: async (stamp) => {
                const matches = await threadService.findThreadsByItem(
                    {
                        libraryId: filter.libraryId,
                        libraryRef: filter.libraryRef,
                    },
                    filter.keys,
                    "both",
                    // The scope can change during authentication or a 401 refresh.
                    () => {
                        if (!Zotero.Beaver?.libraryScopeInitialized || !Zotero.Beaver.searchableLibraryIds?.includes(filter.libraryId)) {
                            throw new Error("Library no longer searchable");
                        }
                    },
                );
                const rows = deduplicateByThread(
                    matches.filter((m) => !isThreadAgentMismatch(m)),
                );
                this.upsertThreads({ threads: rows, stamp });
                return (v) => ({
                    ...v,
                    ids: rows.map((t) => t.id),
                    cursor: null,
                    hasMore: false,
                    status: "ready",
                    error: null,
                    loadedAt: Date.now(),
                });
            },
        });
    }
    async setThreadPinned({
        threadId,
        pinned,
        viewKey,
    }: {
        threadId: string;
        pinned: boolean;
        viewKey?: string;
    }): Promise<boolean> {
        const pins = this.pins;
        if (isPinPending(pins, threadId)) return false;
        const release = viewKey ? this.retainView(viewKey) : undefined;
        const claimed = new Map(
            [...pins].filter(
                ([id]) => id !== threadId && isPinPending(pins, id),
            ),
        );
        const lock: PinLock = {
            claimedAt: Date.now(),
            token: ++this.pinLockSeq,
        };
        claimed.set(threadId, lock);
        this.change({ pins: claimed });
        const stillOwnsLock = () =>
            this.pins.get(threadId)?.token === lock.token;
        const generation = this.generation;
        this.change({ pinSeq: this.pinSeq + 1 });
        const canApply = () =>
            stillOwnsLock() && this.owns(generation);
        const applyConfirmedState = (confirmedPinned: boolean) => {
            if (!canApply()) return;
            this.updateThread({
                id: threadId,
                update: (t) => ({ ...t, isPinned: confirmedPinned }),
            });
            if (!confirmedPinned && viewKey) {
                this.patchView(viewKey, generation, (v) => ({
                    ...v,
                    ids: mergeIds(v.ids, [threadId]),
                }));
            }
        };
        try {
            const thread = pinned
                ? await this.mutate(threadId, () =>
                      threadService.starThread(threadId),
                  )
                : await this.mutate(threadId, () =>
                      threadService.unstarThread(threadId),
                  );
            if (!canApply()) return false;
            const confirmedPinned = thread.starred ?? pinned;
            applyConfirmedState(confirmedPinned);
            return confirmedPinned === pinned;
        } catch (error) {
            logger(`setThreadPinnedAtom: ${error}`, 1);
            this.recordNotFound(threadId, generation, error);
            if (isTransientNetworkError(error) && canApply()) {
                try {
                    const thread = await threadService.getThread(threadId, {
                        timeoutMs: PIN_RECONCILE_TIMEOUT_MS,
                    });
                    if (typeof thread.starred !== "boolean") return false;
                    const confirmedPinned = thread.starred;
                    if (!canApply()) return false;
                    applyConfirmedState(confirmedPinned);
                    return confirmedPinned === pinned;
                } catch (reconcileError) {
                    this.recordNotFound(threadId, generation, reconcileError);
                    logger(
                        `setThreadPinnedAtom reconciliation: ${reconcileError}`,
                        1,
                    );
                }
            }
            return false;
        } finally {
            release?.();
            if (stillOwnsLock()) {
                const next = new Map(this.pins);
                next.delete(threadId);
                this.change({ pins: next });
            }
        }
    }
    resetThreadStore() {
        this.idleViews.clear();
        this.metadataLoads.clear();
        this.listedHere.clear();
        this.listedByServer.clear();
        this.awaitingSetHere.clear();
        this.touchedAt.clear();
        this.revision++;
        this.tombstones.clear();
        this.deletedProjects.clear();
        this.changedAt.clear();
        this.mutationTails.clear();
        this.projectsLoadedAt = 0;
        this.projectsVersion++;
        this.loadingProjects = false;
        this.change({ projects: [], projectsFailed: false, generation: this.generation + 1, entities: new Map(), views: new Map(), pins: new Map() });
        this.inFlight.clear();
        this.retryAfter.clear();
    }
    /**
     * Follow the instance account: an account replacement discards the cache
     * and presence so a new user never sees the previous user's chats.
     * Cross-window propagation needs no server push, since every window
     * mutates through this repository and presence; cross-device changes are
     * picked up by the view TTL and by 404s on stale fetches.
     */
    start(account: import("../instanceAccount").InstanceAccount): void {
        if (this.disposeSubscription) return;
        setThreadAgentName(ZOTERO_AGENT_NAME);
        this.disposeSubscription = account.subscribe((snapshot) => {
            if (snapshot.generation !== this.accountGeneration) {
                this.accountGeneration = snapshot.generation;
                this.resetThreadStore();
                Zotero.Beaver.presence.reset(snapshot.generation);
            }
            const userId = snapshot.session?.user?.id;
            const preload = userId ? `${snapshot.generation}:${userId}` : null;
            if (preload && preload !== this.preloadedFor) {
                this.preloadedFor = preload;
                this.preloadDefaultView(userId!);
            }
        });
    }
    /**
     * Load the default list (this profile's chats and the pinned ones) once per
     * sign-in, so the chat-history button knows about parked chats before any
     * list opens.
     */
    private preloadDefaultView(userId: string): void {
        const scope = currentZoteroInstanceRef() ?? undefined;
        const key = threadViewKey({ userId, showAll: false, scope });
        void this.loadThreadPage({ key, query: "", scope, includeOtherCount: scope !== undefined });
        void this.loadPinnedThreads({ key, scope });
    }
    /**
     * List a new chat started here once the server has named it: add it to the
     * entities and every unfiltered list (no search, no item filter), so every
     * window finds it before a list load brings it. The next load replaces the
     * entry with the server's.
     */
    rememberNewChat(id: string, name: string | null, projectId?: string | null): void {
        if (this.tombstones.has(id)) return;
        this.listedHere.add(id);
        const now = new Date().toISOString();
        const instance = currentZoteroInstanceRef();
        if (!this.entities.has(id)) this.upsertThreads({
            threads: [{
                id,
                name: name ?? "",
                projectId: projectId ?? null,
                createdAt: now,
                updatedAt: now,
                zoteroUserId: instance?.zoteroUserId ?? null,
                zoteroLocalId: instance?.zoteroLocalId ?? null,
                isPinned: false,
                agentName: ZOTERO_AGENT_NAME,
                awaitingInput: null,
            }],
            stamp: this.stamp(),
        });
        const views = new Map(this.views);
        for (const [key, view] of this.views) {
            if (isPlainView(key) || (projectId && key.endsWith(`|project:${projectId}`))) {
                views.set(key, { ...view, ids: mergeIds(view.ids, [id]) });
            }
        }
        this.change({ views });
    }
    /**
     * Set what a chat waits on after its run ended here: the open cards of the
     * parked run, or null. Spares waiting for the next list load.
     */
    setAwaitingInput(id: string, awaitingInput: Readonly<Record<string, number>> | null): void {
        const current = this.entities.get(id);
        if (!current) return;
        if (awaitingInput) this.awaitingSetHere.set(id, Date.now() + AWAITING_HOLD_MS);
        else this.awaitingSetHere.delete(id);
        if (JSON.stringify(current.awaitingInput ?? null) === JSON.stringify(awaitingInput)) return;
        this.patchThread(id, { awaitingInput });
    }
    /**
     * Date a known chat now: a response in it was admitted, ended or began
     * waiting on the user here. Its lists order it as the server will once it
     * has stored the run's start or new status, so a chat sent to, answered or
     * asking something sits at the top of its list right away.
     */
    touchThread(id: string): void {
        const entity = this.entities.get(id);
        if (!entity) return;
        const now = Date.now();
        this.touchedAt.set(id, { at: now, served: this.touchedAt.get(id)?.served ?? Date.parse(entity.updatedAt) });
        this.patchThread(id, { updatedAt: new Date(now).toISOString() });
    }
    invalidateViews(): void {
        this.revision++;
        const invalidatedAt = -++this.invalidationSeq;
        this.change({
            views: new Map(
                [...this.views].map(([key, view]) => [
                    key,
                    {
                        ...view,
                        loadedAt: invalidatedAt,
                        pinnedLoadedAt: invalidatedAt,
                    },
                ]),
            ),
        });
    }
    patchThread(id: string, patch: Partial<ThreadData>): void {
        this.updateThread({
            id,
            update: (value) => ({ ...value, ...patch, id }),
        });
    }
    /** Serialize metadata writes in this realm, including network settlement. */
    private mutate<T>(id: string, operation: () => Promise<T>): Promise<T> {
        const generation = this.generation;
        const previous = this.mutationTails.get(id);
        const invoke = async () => {
            if (!this.owns(generation) || this.tombstones.has(id))
                throw new Error("Chat is no longer available");
            this.changedAt.set(id, ++this.revision);
            return operation();
        };
        const result = previous
            ? previous.catch(() => {}).then(invoke)
            : invoke();
        this.mutationTails.set(id, result);
        void result
            .finally(() => {
                if (this.mutationTails.get(id) === result)
                    this.mutationTails.delete(id);
            })
            .catch(() => {});
        return result;
    }
    getThread(
        id: string,
    ): Promise<
        import("@beaver/agent-core/transport/threadService").ThreadModel
    > {
        const pending = this.metadataLoads.get(id);
        if (pending) return pending;
        const stamp = this.stamp();
        const request = threadService
            .getThread(id)
            .then((row) => {
                if (
                    !this.owns(stamp.generation) ||
                    this.tombstones.has(id)
                )
                    throw new Error("Chat is no longer available");
                this.upsertThreads({
                    threads: [threadModelToThreadData(row)],
                    stamp,
                });
                const current = this.entities.get(id);
                return {
                    ...row,
                    project_id: current ? current.projectId : row.project_id,
                    name: current?.name ?? row.name,
                    starred: current?.isPinned ?? row.starred,
                };
            })
            .catch((error) => {
                throw this.recordNotFound(id, stamp.generation, error);
            })
            .finally(() => {
                if (this.metadataLoads.get(id) === request)
                    this.metadataLoads.delete(id);
            });
        this.metadataLoads.set(id, request);
        return request;
    }
    async loadProjects(force = false): Promise<void> {
        if (this.loadingProjects || (!force && Date.now() - this.projectsLoadedAt < THREAD_VIEW_TTL)) return;
        const generation = this.generation;
        const version = this.projectsVersion;
        this.loadingProjects = true;
        try {
            const rows = await threadService.getProjects();
            if (!this.owns(generation) || version !== this.projectsVersion) return;
            this.projectsLoadedAt = Date.now();
            const projects = rows.filter(p => p.data.version === 1);
            projects.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
            this.change({ projects, projectsFailed: false });
        } catch {
            if (this.owns(generation) && version === this.projectsVersion) this.change({ projectsFailed: true });
        } finally {
            if (this.owns(generation)) {
                this.loadingProjects = false;
                if (version !== this.projectsVersion) void this.loadProjects(true);
            }
        }
    }

    /** Keep full instructions and sources local to the settings dialog. */
    async getProject(id: string): Promise<Project> {
        const generation = this.generation;
        const project = await threadService.getProject(id);
        if (!this.owns(generation) || this.deletedProjects.has(id)) throw new Error("Project is no longer available");
        return project;
    }

    async saveProject(...[id, input]: [null, ProjectDataV1] | [string, ProjectPatch]): Promise<Project> {
        const generation = this.generation;
        const data = copyIn(input);
        let saved: Project;
        try {
            saved = await threadService.saveProject(id, data, () => assertProjectAccess(data.attachments ?? []));
        } catch (error) {
            if (this.owns(generation)) void this.loadProjects(true);
            throw error;
        }
        if (!this.owns(generation)) throw new Error("Account changed");
        if (this.deletedProjects.has(saved.id)) throw new Error("Project was deleted");
        this.projectsVersion++;
        const { version, name } = saved.data;
        const summary: ProjectSummary = { ...saved, data: { version, name } };
        this.change({ projects: [summary, ...this.projects.filter(p => p.id !== saved.id)] });
        if (this.projectsFailed) void this.loadProjects(true);
        return saved;
    }

    async deleteProject(id: string): Promise<void> {
        const generation = this.generation;
        await threadService.deleteProject(id);
        if (!this.owns(generation)) return;
        this.projectsVersion++;
        this.deletedProjects.add(id);
        const entities = new Map(this.entities);
        for (const [key, chat] of entities) {
            if (chat.projectId !== id) continue;
            entities.set(key, { ...chat, projectId: null });
            this.changedAt.set(key, ++this.revision);
        }
        this.change({ entities, projects: this.projects.filter(p => p.id !== id) });
        this.invalidateViews();
    }

    moveThread(id: string, projectId: string | null): Promise<void> {
        return this.mutate(id, async () => {
            const stamp = this.stamp();
            const row = await threadService.moveThread(id, projectId);
            if (!this.owns(stamp.generation)) return;
            this.upsertThreads({ threads: [threadModelToThreadData(row)], stamp });
            if (!row.project_id || !this.deletedProjects.has(row.project_id)) {
                this.patchThread(id, { projectId: row.project_id ?? null });
            }
            this.invalidateViews();
        });
    }

    renameThread(id: string, name: string): Promise<void> {
        return this.mutate(id, async () => {
            const stamp = this.stamp();
            const row = await threadService.renameThread(id, name).catch((error) => {
                throw this.recordNotFound(id, stamp.generation, error);
            });
            if (!this.owns(stamp.generation)) return;
            this.upsertThreads({
                threads: [threadModelToThreadData(row)],
                stamp,
            });
            this.patchThread(id, { name });
            this.invalidateViews();
        });
    }
    /**
     * Record that a chat no longer exists on the backend, whether deleted here
     * (`deletedHere`) or found deleted by another device (a 404). Idempotent.
     * The chat leaves the cache and every list, presence blocks further
     * operations on it, the run registry drops its state
     * (`InstanceAgentRuns.chatDeleted`), and windows showing it open a new chat
     * (`THREAD_DELETED_EVENT`).
     */
    markThreadDeleted(id: string, { deletedHere = false }: { deletedHere?: boolean } = {}): void {
        if (Zotero.Beaver.presence.isDeleted(id)) return;
        const name = this.entities.get(id)?.name || null;
        this.removeThread(id);
        Zotero.Beaver.presence.invalidate(id, true);
        const account = Zotero.Beaver.account?.getSnapshot()?.session?.user.id;
        if (account) Zotero.Beaver.db?.chatDrafts?.chatDeleted(account, id, deletedHere);
        Zotero.Beaver.agentRuns?.chatDeleted(id, { deletedHere, name });
        this.invalidateViews();
        Zotero.Beaver.runtime?.publish(THREAD_DELETED_EVENT, { threadId: id, deletedHere });
    }
    /**
     * Handle a failed request about chat `id` sent under `generation`: a 404 or
     * `thread_not_found` for the same account marks the chat deleted. Returns
     * `error` for the caller to throw.
     */
    recordNotFound(id: string, generation: number, error: unknown): unknown {
        if (this.owns(generation) && isThreadNotFound(error)) this.markThreadDeleted(id);
        return error;
    }
    /**
     * Delete a chat for window `windowId`. The chat is reserved first, so no one
     * starts writing to it, and the deletion continues if the window closes. A
     * running response and the fills it waits on are stopped first: the server
     * deletes a chat only when no response runs in it.
     */
    async deleteThread(
        id: string,
        windowId: string,
        generation: number,
    ): Promise<void> {
        const presence = Zotero.Beaver.presence;
        const busy = (message: string) => Object.assign(new Error(message), { code: "thread_busy" });
        const reservation = presence.reserveDeletion(id, generation);
        if (!reservation) throw busy("This chat is being deleted already");
        logger(`threads: deleting chat ${id} for window ${windowId}`, 3);
        try {
            const stopped = (await Zotero.Beaver.agentRuns?.stopForDeletion(id)) ?? false;
            // Messages of the chat that no message box holds are kept for a
            // new chat, whatever the delete's outcome.
            Zotero.Beaver.agentRuns?.giveUpMessages(id, { name: this.entities.get(id)?.name || null });
            // A stopped response (here, or by an earlier Stop in any window)
            // may still be ending: wait for its session to release the claim
            // (a retry may be committing), then for the server to end it.
            const until = stopped ? Date.now() + DELETE_STOP_WAIT_MS : 0;
            while (stopped && presence.isClaimed(id) && Date.now() < until) {
                await delay(DELETE_RETRY_MIN_MS);
            }
            if (presence.isClaimed(id)) throw busy("This chat is still responding");
            try {
                await this.mutate(id, async () => {
                    if (!presence.holdsDeletion(reservation))
                        throw new Error("Chat operation was canceled");
                    const stamp = this.stamp();
                    const outcome = await deleteOnServer(id, until, () => stamp.generation === this.generation);
                    if (stamp.generation === this.generation) this.markThreadDeleted(id, { deletedHere: outcome === "deleted" });
                });
            } catch (error) {
                // Another device deleted the chat meanwhile and a fetch
                // recorded it: the chat is deleted all the same.
                if (!this.tombstones.has(id) || !presence.holdsDeletion(reservation)) throw error;
            }
        } finally {
            presence.endDeletion(reservation);
        }
    }
    dispose(): void {
        this.disposeSubscription?.();
        this.listeners.clear();
        this.resetThreadStore();
    }
}
