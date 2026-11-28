import { ZOTERO_AGENT_NAME } from "@beaver/agent-core/protocol/agentProtocol";
import {
    threadService,
    setThreadAgentName,
    isThreadAgentMismatch,
    PIN_RECONCILE_TIMEOUT_MS,
} from "@beaver/agent-core/transport/threadService";
import type { ZoteroInstanceRef } from "@beaver/agent-core/transport/threadService";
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
    key: string;
    query: string;
    scope?: ZoteroInstanceRef;
    includeOtherCount: boolean;
    force?: boolean;
}
export interface ThreadRepositorySnapshot {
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
export function sortThreadsByUpdatedAt(threads: ThreadData[]): ThreadData[] {
    return [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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
/** Published to every window when a chat was deleted in this instance: `{ threadId }`. */
export const THREAD_DELETED_EVENT = "threads:deleted";

/**
 * How long a delete waits for a response it stopped to end: for the stopped
 * session to give up its claim on the chat (a retry may still be committing),
 * then for the server to end the response.
 */
const DELETE_STOP_WAIT_MS = 30_000;
const DELETE_RETRY_MIN_MS = 250;
const DELETE_RETRY_MAX_MS = 3_000;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * How long a chat's parked cards set by this instance (`setAwaitingInput`)
 * hold against a list load that reports none: a run stopped while it waited
 * on cards parks on the server only after its socket closed, and a list
 * loaded in between reads the chat as waiting on nothing.
 */
const AWAITING_HOLD_MS = 15_000;

/**
 * Delete the chat on the server. While a response stopped for it is still
 * ending there, the server refuses with `thread_busy`; ask again until it has
 * ended or `until` passed (ms since epoch; 0 asks once), while `current()`
 * holds. A chat the server no longer has is deleted already.
 */
/** Resolves `"deleted"`, or `"gone"` when the server no longer had the chat (another device deleted it). */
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
    private revision = 0;
    private invalidationSeq = 0;
    private accountGeneration: number | undefined;
    private tombstones = new Set<string>();
    private changedAt = new Map<string, number>();
    private mutationTails = new Map<string, Promise<unknown>>();
    private disposeSubscription?: () => void;
    /** The account generation and user the default list was loaded for at sign-in. */
    private preloadedFor: string | null = null;
    /**
     * New chats this instance listed itself (`rememberNewChat`). Every
     * unfiltered list (no search, no item filter) contains them, whatever a
     * page load answers and in whatever order the answers come: a load never
     * removes one. Only the chat's deletion (here, or found on the server)
     * and an account change drop it. Rows are ordered by their own update
     * time, so the server's copy of the chat takes its usual place.
     */
    private listedHere = new Set<string>();
    /** Chats whose parked cards this instance set, until when they hold (`AWAITING_HOLD_MS`). */
    private awaitingSetHere = new Map<string, number>();
    private entities = new Map<string, ThreadData>();
    private views = new Map<string, ThreadListViewState>();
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
     * may still change the repository: the account is the same, and the
     * instance has not begun to shut down. An update replaces the instance,
     * whose disposal starts a new generation, so a late answer to the old
     * one changes nothing either.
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
            if (!entry.awaitingInput && (this.awaitingSetHere.get(thread.id) ?? 0) > Date.now()) {
                entry.awaitingInput = entities.get(thread.id)?.awaitingInput ?? null;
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
        this.awaitingSetHere.delete(id);
        this.changedAt.set(id, ++this.revision);
        const entities = this.entities;
        if (!entities.has(id)) return;
        const next = new Map(entities);
        next.delete(id);
        this.change({ entities: next });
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
        }
    }
    async loadThreadPage({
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
                      );
                const rows = response.data.map(threadModelToThreadData);
                this.upsertThreads({ threads: rows, stamp });
                const ids = rows.map((t) => t.id);
                return (v) => ({
                    ...v,
                    ids: query ? ids : mergeIds(ids, [...this.listedHere]),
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
    async loadMoreThreads({
        key,
        query,
        scope,
    }: {
        key: string;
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
                      );
                const rows = response.data.map(threadModelToThreadData);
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
            if (stillOwnsLock()) {
                const next = new Map(this.pins);
                next.delete(threadId);
                this.change({ pins: next });
            }
        }
    }
    resetThreadStore() {
        this.metadataLoads.clear();
        this.listedHere.clear();
        this.awaitingSetHere.clear();
        this.revision++;
        this.tombstones.clear();
        this.changedAt.clear();
        this.mutationTails.clear();
        this.change({ generation: this.generation + 1, entities: new Map(), views: new Map(), pins: new Map() });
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
     * Load the list every history surface starts from (this profile's chats,
     * and the pinned ones), once per sign-in, so what the chat-history button
     * shows about parked chats is known before any list opens.
     */
    private preloadDefaultView(userId: string): void {
        const scope = currentZoteroInstanceRef() ?? undefined;
        const key = threadViewKey({ userId, showAll: false, scope });
        void this.loadThreadPage({ key, query: "", scope, includeOtherCount: scope !== undefined });
        void this.loadPinnedThreads({ key, scope });
    }
    /**
     * A new chat this instance started was named by the server: list it now,
     * from what the instance knows, in the entities and in every unfiltered
     * list (no search, no item filter), so every window finds it while it
     * responds and after, whether or not a list load has brought it yet. The
     * next load of a list replaces the entry with the server's.
     */
    rememberNewChat(id: string, name: string | null): void {
        if (this.tombstones.has(id)) return;
        this.listedHere.add(id);
        const now = new Date().toISOString();
        const instance = currentZoteroInstanceRef();
        // A list load may have brought the server's entry already.
        if (!this.entities.has(id)) this.upsertThreads({
            threads: [{
                id,
                name: name ?? "",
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
            // `threadViewKey` of a list with no search and no item filter.
            const [, filter, query, scope] = key.split("|");
            if (filter === "" && query === "" && scope !== undefined) views.set(key, { ...view, ids: mergeIds(view.ids, [id]) });
        }
        this.change({ views });
    }
    /**
     * What a chat's run waits on now that it ended in this instance: the open
     * cards of the run it parked, or nothing. Saves waiting for the next list
     * load to learn it from the server.
     */
    setAwaitingInput(id: string, awaitingInput: Readonly<Record<string, number>> | null): void {
        const current = this.entities.get(id);
        if (!current) return;
        if (awaitingInput) this.awaitingSetHere.set(id, Date.now() + AWAITING_HOLD_MS);
        else this.awaitingSetHere.delete(id);
        if (JSON.stringify(current.awaitingInput ?? null) === JSON.stringify(awaitingInput)) return;
        this.patchThread(id, { awaitingInput });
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
     * The chat no longer exists on the backend: deleted here, or found
     * deleted on the server (a request about it came back 404 after another
     * device deleted it). One path for both, safe to take again: the chat
     * leaves the cache and every list, presence flags it so every viewer in
     * this instance blocks further operations on it, the run registry drops
     * what it kept of it (`InstanceAgentRuns.chatDeleted`), and every window
     * that shows it opens a new chat (`THREAD_DELETED_EVENT`). Done once per
     * chat: a deletion already recorded is not recorded again. `deletedHere`
     * for a delete made in this Zotero; otherwise another device deleted it.
     */
    markThreadDeleted(id: string, { deletedHere = false }: { deletedHere?: boolean } = {}): void {
        if (Zotero.Beaver.presence.isDeleted(id)) return;
        const name = this.entities.get(id)?.name || null;
        this.removeThread(id);
        Zotero.Beaver.presence.invalidate(id, true);
        Zotero.Beaver.agentRuns?.chatDeleted(id, { deletedHere, name });
        this.invalidateViews();
        Zotero.Beaver.runtime?.publish(THREAD_DELETED_EVENT, { threadId: id, deletedHere });
    }
    /**
     * A request about chat `id`, sent under the repository's generation
     * `generation` (`stamp()`), failed with `error`: a 404 or `thread_not_found`
     * under the same account means the chat is gone (`markThreadDeleted`).
     * Returns `error`, to throw on.
     */
    recordNotFound(id: string, generation: number, error: unknown): unknown {
        if (this.owns(generation) && isThreadNotFound(error)) this.markThreadDeleted(id);
        return error;
    }
    /**
     * Delete a chat, for window `windowId`. The chat is reserved first, so no
     * one starts writing to it meanwhile, and the deletion goes on when that
     * window closes. A chat with a response going is stopped, as Stop stops
     * it, and so are the fills it waits on: the server deletes a chat only once
     * no response runs in it. Once deleted, every window that shows the chat
     * opens a new one (`THREAD_DELETED_EVENT`).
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
            // Nothing more is sent into it: once its response is stopped, its
            // messages are kept for a new chat, whatever the delete's outcome.
            Zotero.Beaver.agentRuns?.giveUpMessages(id, { name: this.entities.get(id)?.name || null });
            // A response stopped for it (here, or by a Stop just before, in
            // any window) may still be ending: its session gives up its claim
            // once it settles (a retry may be committing its removal), then
            // the server ends the response. The delete waits for both.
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
                // A fetch found the chat gone meanwhile (deleted on another
                // device), and recorded the deletion: it is deleted all the same.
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
