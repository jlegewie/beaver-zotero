/**
 * Busy-context snapshot for backend WS diagnostics.
 *
 * Captures very cheap signals about what Zotero / Beaver are doing right now,
 * attached to `request_received` acks and to response `timing` metadata so the
 * backend can attribute slow or timed-out WS requests to a busy client
 * (Zotero sync, an open DB transaction, full-text indexing, Beaver's own PDF
 * extraction, a starved event loop) instead of guessing.
 *
 * `getBusyContext()` must stay O(1) property reads — it runs on the hot path of
 * every backend request. Anything that needs watching over time (full-text
 * indexing) is tracked out-of-band via a Notifier observer that only stamps a
 * timestamp; the hot path just compares it.
 *
 * Registers itself as the default snapshot provider via
 * `registerZoteroBusyContext()` (see `busyContextProvider.ts`), so the
 * transport layer (`agentService.ts`, `providerConnection.ts`) never imports
 * this module directly.
 */

import { setBusyContextProvider } from '@beaver/agent-core/transport/busyContextProvider';

/**
 * Numeric-only snapshot (booleans encoded as 0/1) so the fields can be merged
 * into `FrontendTimingMetadata` as timing values.
 *
 * A type alias rather than an interface: only an alias picks up an implicit
 * index signature, which is what lets this satisfy the provider seam's
 * `Record<string, number>` without a cast.
 */
export type BusyContext = {
    /**
     * 1 if a Zotero sync is currently running (Zotero's own sync, not Beaver's).
     * A sync that only waits for Beaver's sync hold is not running: see
     * `sync_waiting_on_hold`.
     */
    busy_sync: number;
    /** 1 if a Zotero DB transaction is open right now (queries queue behind it) */
    busy_db_tx: number;
    /**
     * Age in ms of the open Zotero DB transaction, or 0 when none is open. Tells
     * a write stalled behind another one (Zotero, another plugin, a bulk edit)
     * from one that is slow itself.
     */
    busy_db_tx_ms: number;
    /** 1 if Zotero holds its global data lock */
    busy_zotero_locked: number;
    /** 1 if Zotero full-text indexing fired recently (within `INDEXING_RECENCY_MS`) */
    busy_indexing: number;
    /** 1 if Beaver's MuPDF worker has in-flight operations */
    busy_extracting: number;
    /**
     * Operations the user-facing MuPDF worker client has accepted: sent to the
     * worker, or waiting for it to start or warm up
     */
    extracting_hot_pending: number;
    /** Calls waiting in the user-facing worker client's queue behind `extracting_hot_pending` */
    extracting_hot_queued: number;
    /** WASM heap of the user-facing worker after its latest operation, MB (0 when unknown) */
    extracting_hot_heap_mb: number;
    /** Number of operations running or queued on the background MuPDF worker */
    extracting_background_pending: number;
    /** Age in ms of the oldest hot-worker operation, or 0 while idle */
    extracting_hot_oldest_ms: number;
    /** Age in ms of the oldest background-worker operation, or 0 while idle */
    extracting_background_oldest_ms: number;
    /** 1 if the hot slot currently has a live worker attached */
    extracting_hot_has_worker: number;
    /** Cumulative hot-worker spawns since the client was created */
    extracting_hot_spawn_count: number;
    /** Cumulative hot-worker busy-lease reaps since the client was created */
    extracting_hot_lease_reap_count: number;
    /** 1 if the background slot currently has a live worker attached */
    extracting_background_has_worker: number;
    /** Cumulative background-worker spawns since the client was created */
    extracting_background_spawn_count: number;
    /** Cumulative background-worker busy-lease reaps since the client was created */
    extracting_background_lease_reap_count: number;
    /**
     * 1 if the window is hidden/occluded. The platform throttles timers in
     * hidden/occluded windows, which can inflate `event_loop_lag_ms`, so the
     * backend should discount that gauge when this reads 1.
     */
    window_hidden: number;
    /** How many ms the 1s heartbeat is currently overdue */
    event_loop_lag_ms: number;
    /** 1 if a library write holds Beaver's instance mutation queue */
    mutation_active: number;
    /** Age in ms of the write holding the mutation queue, or 0 while idle */
    mutation_active_ms: number;
    /** Number of library writes queued behind the active one */
    mutation_pending: number;
    /** 1 if Beaver currently holds its pause on Zotero sync */
    sync_paused: number;
    /** 1 if a Zotero sync has started and waits for Beaver's sync hold */
    sync_waiting_on_hold: number;
}

const HEARTBEAT_INTERVAL_MS = 1000;

/** Window after a full-text `index` Notifier event during which `busy_indexing` reads 1 */
const INDEXING_RECENCY_MS = 1500;

let lastTick = 0;
let heartbeatHandle: ReturnType<typeof setInterval> | null = null;

/** time.now() of the most recent Zotero full-text `index` Notifier event. */
let lastIndexActivityAt = 0;
/** Notifier observer id for the full-text `index` watcher, or null when unregistered. */
let indexObserverID: string | null = null;

/** The window that loaded this bundle (not `getMainWindow()`), used to register the heartbeat-stop hook so a plugin hot-reload clears the prior instance's interval instead of leaking a new one each reload */
// eslint-disable-next-line no-restricted-globals -- intentionally this script's window, not getMainWindow()
const currentWindow: Window | undefined = typeof window !== 'undefined' ? window : undefined;

// Stop monitors left running by a previous bundle instance (hot reload).
currentWindow?.__beaverStopBusyHeartbeat?.();

/**
 * Register the full-text `index` Notifier observer once. Cheap: the observer
 * only stamps a timestamp; the hot path compares it. Best-effort — never let a
 * diagnostics failure break request handling.
 */
function ensureIndexObserver(): void {
    if (indexObserverID !== null) return;
    try {
        const Z = Zotero as any;
        if (!Z.Notifier?.registerObserver) return;
        const observer = {
            notify: (event: string) => {
                if (event === 'index') {
                    lastIndexActivityAt = Date.now();
                }
            },
        };
        indexObserverID = Z.Notifier.registerObserver(observer, ['item'], 'beaver-busy-index');
    } catch {
        // Notifier may be unavailable during startup/shutdown
    }
}

/**
 * Lazily start a 1s heartbeat and the full-text index observer. When the main
 * thread is starved, the interval can't fire, so `now - lastTick - interval`
 * measures how long the event loop has been blocked once code finally runs.
 */
function ensureHeartbeat(): void {
    ensureIndexObserver();
    if (heartbeatHandle !== null) return;
    lastTick = Date.now();
    heartbeatHandle = setInterval(() => {
        lastTick = Date.now();
    }, HEARTBEAT_INTERVAL_MS);
    if (currentWindow) {
        currentWindow.__beaverStopBusyHeartbeat = stopBusyContextHeartbeat;
    }
}

/**
 * Stop the event-loop-lag heartbeat and unregister the full-text index
 * observer. Safe to call repeatedly. Wired into the window-unload cleanup (and
 * the hot-reload guard above) so neither outlives its window nor accumulates
 * across plugin reloads.
 */
export function stopBusyContextHeartbeat(): void {
    if (heartbeatHandle !== null) {
        clearInterval(heartbeatHandle);
        heartbeatHandle = null;
    }
    if (indexObserverID !== null) {
        try {
            (Zotero as any).Notifier?.unregisterObserver?.(indexObserverID);
        } catch {
            // best-effort
        }
        indexObserverID = null;
    }
    if (currentWindow?.__beaverStopBusyHeartbeat === stopBusyContextHeartbeat) {
        currentWindow.__beaverStopBusyHeartbeat = undefined;
    }
}

export function getBusyContext(): BusyContext {
    ensureHeartbeat();
    const now = Date.now();

    let busySync = 0;
    let busyDbTx = 0;
    let busyDbTxMs = 0;
    let busyLocked = 0;
    let busyExtracting = 0;
    let extractingHotPending = 0;
    let extractingHotQueued = 0;
    let extractingHotHeapMb = 0;
    let extractingBackgroundPending = 0;
    let extractingHotOldestMs = 0;
    let extractingBackgroundOldestMs = 0;
    let extractingHotHasWorker = 0;
    let extractingHotSpawnCount = 0;
    let extractingHotLeaseReapCount = 0;
    let extractingBackgroundHasWorker = 0;
    let extractingBackgroundSpawnCount = 0;
    let extractingBackgroundLeaseReapCount = 0;
    let windowHidden = 0;
    let mutationActive = 0;
    let mutationActiveMs = 0;
    let mutationPending = 0;
    let syncPaused = 0;
    let syncWaitingOnHold = 0;
    try {
        // `as any`: syncInProgress is a defineProperty getter and may be
        // missing from zotero-types
        const Z = Zotero as any;
        // A sync waiting for Beaver's hold does nothing yet (see `sync_paused`).
        busySync = Z.Sync?.Runner?.syncInProgress && Zotero.Beaver?.syncPause?.isSyncWaitingOnHold() !== true ? 1 : 0;
        busyDbTx = Z.DB?.inTransaction?.() ? 1 : 0;
        busyDbTxMs = Zotero.Beaver?.transactionWatch?.openAgeMs(now) ?? 0;
        busyLocked = Z.locked ? 1 : 0;
        // Beaver's own PDF extraction: in-flight ops on either MuPDF worker
        // slot (exposed cross-bundle via these globals).
        const hot = Z.__beaverMuPDFWorkerClient_hot;
        const background = Z.__beaverMuPDFWorkerClient_background;
        extractingHotPending = hot?.inFlight ?? 0;
        extractingHotQueued = hot?.queued ?? 0;
        const hotHeapBytes = hot?.heapBytes;
        extractingHotHeapMb = typeof hotHeapBytes === 'number' ? Math.round(hotHeapBytes / (1024 * 1024)) : 0;
        extractingBackgroundPending = background?.inFlight ?? 0;
        busyExtracting = extractingHotPending + extractingBackgroundPending > 0 ? 1 : 0;

        const hotStartedAt = hot?.oldestInFlightStartedAt ?? 0;
        const backgroundStartedAt = background?.oldestInFlightStartedAt ?? 0;
        extractingHotOldestMs = extractingHotPending > 0 && hotStartedAt > 0
            ? Math.max(0, now - hotStartedAt)
            : 0;
        extractingBackgroundOldestMs =
            extractingBackgroundPending > 0 && backgroundStartedAt > 0
                ? Math.max(0, now - backgroundStartedAt)
                : 0;

        // Worker-health counters: with these on every ack, backend traces can
        // tell a wedged-but-live worker (has_worker=1, oldest age growing,
        // reap count static) from spawn churn — even when the timed-out
        // request itself never reached the worker slot.
        extractingHotHasWorker = hot?.hasWorker ? 1 : 0;
        extractingHotSpawnCount = hot?.totalSpawnCount ?? 0;
        extractingHotLeaseReapCount = hot?.totalLeaseReapCount ?? 0;
        extractingBackgroundHasWorker = background?.hasWorker ? 1 : 0;
        extractingBackgroundSpawnCount = background?.totalSpawnCount ?? 0;
        extractingBackgroundLeaseReapCount = background?.totalLeaseReapCount ?? 0;
    } catch {
        // Never let diagnostics break request handling
    }
    try {
        // Lets the backend discount event_loop_lag_ms inflated by timer
        // throttling rather than genuine main-thread starvation.
        windowHidden = currentWindow?.document?.hidden ? 1 : 0;
    } catch {
        // Window/document may be unavailable during startup/shutdown
    }

    try {
        // Beaver's own write queue: a write stuck here blocks every later one.
        const queue = Zotero.Beaver?.mutations?.getSnapshot();
        if (queue) {
            mutationActive = queue.active !== null ? 1 : 0;
            mutationActiveMs = queue.activeStartedAt ? Math.max(0, now - queue.activeStartedAt) : 0;
            mutationPending = queue.pending;
        }
        syncPaused = Zotero.Beaver?.syncPause?.isSyncPaused() ? 1 : 0;
        syncWaitingOnHold = Zotero.Beaver?.syncPause?.getState?.().syncWaitingOnHold ? 1 : 0;
    } catch {
        // Plugin services may be unavailable during startup/shutdown
    }

    const busyIndexing = now - lastIndexActivityAt < INDEXING_RECENCY_MS ? 1 : 0;

    return {
        busy_sync: busySync,
        busy_db_tx: busyDbTx,
        busy_db_tx_ms: busyDbTxMs,
        busy_zotero_locked: busyLocked,
        busy_indexing: busyIndexing,
        busy_extracting: busyExtracting,
        extracting_hot_pending: extractingHotPending,
        extracting_hot_queued: extractingHotQueued,
        extracting_hot_heap_mb: extractingHotHeapMb,
        extracting_background_pending: extractingBackgroundPending,
        extracting_hot_oldest_ms: extractingHotOldestMs,
        extracting_background_oldest_ms: extractingBackgroundOldestMs,
        extracting_hot_has_worker: extractingHotHasWorker,
        extracting_hot_spawn_count: extractingHotSpawnCount,
        extracting_hot_lease_reap_count: extractingHotLeaseReapCount,
        extracting_background_has_worker: extractingBackgroundHasWorker,
        extracting_background_spawn_count: extractingBackgroundSpawnCount,
        extracting_background_lease_reap_count: extractingBackgroundLeaseReapCount,
        window_hidden: windowHidden,
        event_loop_lag_ms: Math.max(0, now - lastTick - HEARTBEAT_INTERVAL_MS),
        mutation_active: mutationActive,
        mutation_active_ms: mutationActiveMs,
        mutation_pending: mutationPending,
        sync_paused: syncPaused,
        sync_waiting_on_hold: syncWaitingOnHold,
    };
}

/**
 * Register this module's snapshot as the default busy-context provider. Call
 * once at webpack bundle init (from `react/index.tsx`), alongside the other
 * `register*` calls.
 */
export function registerZoteroBusyContext(): void {
    setBusyContextProvider(getBusyContext);
}
