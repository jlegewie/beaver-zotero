import { StaleWorkerError, WorkerSpawnError, type StaleReason } from "./workerFailure";
export { StaleWorkerError, WorkerSpawnError } from "./workerFailure";
import { DocumentWorkQueue } from "./DocumentWorkQueue";
/**
 * MuPDFWorkerClient — main-thread client for the MuPDF WASM worker.
 *
 * Cross-bundle per-name singletons: each client lives in the slot
 * supplied by `getConfig().workerClientSlots[name]` — the host wires
 * those slots to shared globals so every bundle that imports this file
 * (transitively or directly) sees the same client per name. Module-scope
 * state would otherwise create one worker per bundle and shutdown would
 * only dispose one of them.
 *
 * Two names are defined: `"hot"` (user-facing agent work) and
 * `"background"` (long-running background extraction). They run as
 * independent workers with independent WASM heaps so a leak or long
 * extract in one slot does not block the other.
 */
import {
    getConfig,
    isConfigured,
    type PDFCompiledWasm,
    type PDFTimerFunctions,
    type PDFWorkerSlotName,
    type PDFWorkerUrls,
} from "./config";
import {
    ExtractionError,
    ExtractionErrorCode,
    type RawPageDataDetailed,
    type PageImageOptions,
    type PageImageResult,
    type PDFMetadata,
    type ExtractionSettings,
    type LayoutAnalysisResult,
    type OCRDetectionOptions,
    type OCRDetectionResult,
    type PDFSearchOptions,
    type PDFSearchResult,
    type DocumentNotResidentErrorName,
} from "@beaver/agent-core/extract/types";
import type {
    BeaverExtractResult,
    SerializedBeaverExtractResult,
    StructuredExtractWithDebugResult,
} from "./schema";
import type { SentenceSplitterConfig } from "./sentenceTypes";
import type { ParagraphDetectionSettings } from "./ParagraphDetector";

const DEFAULT_IDLE_TIMEOUT_MS_HOT = 10 * 60 * 1000;
const DEFAULT_IDLE_TIMEOUT_MS_BACKGROUND = 60 * 1000;
// Last-resort backstops: a lease must stay a few seconds ABOVE the longest
// deadline after which callers legitimately reclaim a slot operation
// themselves (per-request timeouts — including backend-provided
// timeout_seconds — plus any shared-extraction grace), so the lease only
// fires when those reclaim paths failed. A lease at or below such a deadline
// would reap in-budget work instead. Interactive hot-slot request timeouts
// are clamped to MAX_INTERACTIVE_PDF_TIMEOUT_SECONDS (agentDataProvider
// timeout module) to keep the hot invariant enforced; raise the lease
// alongside any increase to those budgets (hot:
// MAX_INTERACTIVE_PDF_TIMEOUT_SECONDS plus the shared-extraction grace;
// background: MAX_PDF_TIMEOUT_SECONDS).
export const DEFAULT_BUSY_LEASE_MS_HOT = 65_000;
export const DEFAULT_BUSY_LEASE_MS_BACKGROUND = 240_000;
const BUSY_LEASE_WATCHDOG_SLACK_MS = 1_000;
const DEFAULT_RECYCLE_HEAP_BYTES = 512 * 1024 * 1024;
const DEFAULT_RECYCLE_AFTER_DATA_OPERATIONS_HOT = 64;
const DEFAULT_RECYCLE_WHEN_IDLE_AFTER_DATA_OPERATIONS_HOT = 32;
const DEFAULT_RECYCLE_AFTER_DATA_OPERATIONS_BACKGROUND = 64;
const DEFAULT_RECYCLE_IDLE_DELAY_MS = 1_000;
const PROACTIVE_RECYCLE_FOLLOWUP_DATA_OPERATIONS = 1;
/** Longest a spawn waits for the host's compiled WASM before configuring without it. */
const COMPILED_WASM_WAIT_MS = 5_000;
/**
 * Longest an operation waits for a running warm-up before it is sent anyway
 * (it then queues behind the warm-up in the worker). A warm-up takes about a
 * second; the bound only matters if one stalls.
 */
const WARMUP_WAIT_MS = 10_000;
const SPAWN_RETRY_DELAY_MS = 100;

export type ProactiveRecycleReason = "heap_limit" | "data_operation_limit";

/**
 * Buffers whose owners promised not to overwrite them (`markPdfBytesFixed`).
 * Only these are referred to by a worker's resident key; any other buffer is
 * sent whole on every op. Each bundle has its own copy of this set, so a mark
 * made through another bundle's copy only means the bytes are sent whole.
 */
const fixedPdfBuffers = new WeakSet<object>();

/**
 * Declare that the buffer behind `bytes` will not be modified while the
 * caller holds it, so later worker ops on it can refer to the document the
 * worker already holds open instead of receiving the bytes again. The mark
 * covers every view of that buffer. Mark it before its first worker op, and
 * only for a buffer you created (for example an `IOUtils.read` result) and
 * never write to.
 */
export function markPdfBytesFixed<T extends Uint8Array | ArrayBuffer>(bytes: T): T {
    fixedPdfBuffers.add(ArrayBuffer.isView(bytes) ? bytes.buffer : bytes);
    return bytes;
}

function defaultIdleTimeoutForSlot(name: PDFWorkerSlotName): number {
    return name === "background"
        ? DEFAULT_IDLE_TIMEOUT_MS_BACKGROUND
        : DEFAULT_IDLE_TIMEOUT_MS_HOT;
}

function defaultBusyLeaseForSlot(name: PDFWorkerSlotName): number {
    return name === "background"
        ? DEFAULT_BUSY_LEASE_MS_BACKGROUND
        : DEFAULT_BUSY_LEASE_MS_HOT;
}

function defaultRecycleHeapBytesForSlot(
    _name: PDFWorkerSlotName,
): number | null {
    return DEFAULT_RECYCLE_HEAP_BYTES;
}

/**
 * Both slots retire the worker after a fixed number of completed data
 * operations (the forced limit). The WASM heap does not grow per extraction:
 * it rises to the largest document seen so far and stays there, and the heap
 * guard retires a worker an outlier pushes past it. A replacement worker
 * starts with cold JIT code, so its first extractions are slower; the limit
 * is high enough to keep that cost small.
 */
function defaultRecycleDataOperationsForSlot(
    name: PDFWorkerSlotName,
): number | null {
    return name === "background"
        ? DEFAULT_RECYCLE_AFTER_DATA_OPERATIONS_BACKGROUND
        : DEFAULT_RECYCLE_AFTER_DATA_OPERATIONS_HOT;
}

/**
 * The hot slot retires its worker earlier, after half the forced limit, but
 * only once the client has been idle for `DEFAULT_RECYCLE_IDLE_DELAY_MS`, so
 * the replacement starts between interactive requests rather than during one.
 */
function defaultRecycleWhenIdleDataOperationsForSlot(
    name: PDFWorkerSlotName,
): number | null {
    return name === "background"
        ? null
        : DEFAULT_RECYCLE_WHEN_IDLE_AFTER_DATA_OPERATIONS_HOT;
}

function normalizePositiveThreshold(value: number | null): number | null {
    return value !== null && Number.isFinite(value) && value > 0
        ? Math.floor(value)
        : null;
}

/** Worker control/introspection operations use the `__` prefix. */
function isDataOperation(op: string): boolean {
    return !op.startsWith("__");
}

/**
 * Test-time idle timeout overrides keyed by slot name. New `MuPDFWorkerClient`
 * instances pick these up at construction so tests can shorten timeouts
 * before triggering a spawn.
 */
const testIdleTimeoutOverrides: Partial<Record<PDFWorkerSlotName, number>> = {};

/**
 * Test-only override of the idle timeout. Accepts either the historical
 * single-arg `(ms)` form (defaults to the `"hot"` slot) or the new
 * `(name, ms)` form for per-slot overrides.
 */
export function __setIdleTimeoutForTest(
    arg1: number | PDFWorkerSlotName,
    arg2?: number,
): void {
    const name: PDFWorkerSlotName =
        typeof arg1 === "string" ? arg1 : "hot";
    const ms = typeof arg1 === "number" ? arg1 : arg2!;
    testIdleTimeoutOverrides[name] = ms;
    const slot = isConfigured() ? getConfig().workerClientSlots[name] : null;
    const existing = slot?.get() as MuPDFWorkerClient | undefined;
    if (existing) {
        existing.setIdleTimeoutForTest(ms);
    }
}

/** Test-only: restore the production idle timeout for a slot (default hot). */
export function __resetIdleTimeoutForTest(
    name: PDFWorkerSlotName = "hot",
): void {
    delete testIdleTimeoutOverrides[name];
    const slot = isConfigured() ? getConfig().workerClientSlots[name] : null;
    const existing = slot?.get() as MuPDFWorkerClient | undefined;
    if (existing) {
        existing.setIdleTimeoutForTest(defaultIdleTimeoutForSlot(name));
    }
}

/**
 * Test-time busy-lease overrides keyed by slot name. New `MuPDFWorkerClient`
 * instances pick these up at construction, mirroring the idle-timeout hook.
 */
const testBusyLeaseOverrides: Partial<Record<PDFWorkerSlotName, number>> = {};

/**
 * Test-only override of the busy-age lease. Production leases sit ABOVE every
 * caller-side reclaim deadline (see `DEFAULT_BUSY_LEASE_MS_HOT`), so the reap
 * path is otherwise unreachable in a live process without wedging a worker for
 * over a minute. Shortening the lease lets a test drive a real reap against a
 * genuinely long operation.
 */
export function __setBusyLeaseForTest(
    name: PDFWorkerSlotName,
    ms: number,
): void {
    testBusyLeaseOverrides[name] = ms;
    const slot = isConfigured() ? getConfig().workerClientSlots[name] : null;
    const existing = slot?.get() as MuPDFWorkerClient | undefined;
    if (existing) {
        existing.setBusyLeaseForTest(ms);
    }
}

/** Test-only: restore the production busy lease for a slot (default hot). */
export function __resetBusyLeaseForTest(
    name: PDFWorkerSlotName = "hot",
): void {
    delete testBusyLeaseOverrides[name];
    const slot = isConfigured() ? getConfig().workerClientSlots[name] : null;
    const existing = slot?.get() as MuPDFWorkerClient | undefined;
    if (existing) {
        existing.setBusyLeaseForTest(defaultBusyLeaseForSlot(name));
    }
}

/**
 * The window whose bundle loaded this module, or null outside a window
 * realm (Node, workers). Captured so a client stored in a cross-bundle
 * slot can detect that its creating realm is gone: the shared instance
 * survives on a host global across a window close/reopen, but timers and
 * closures created in the dead realm are inert.
 */
// eslint-disable-next-line no-restricted-globals -- deliberately this bundle's window, not the host's current main window
let moduleWindow: Window | null = typeof window !== "undefined" ? window : null;
const realModuleWindow = moduleWindow;

/** Test-only: simulate the module having been loaded by a given window. */
export function __setModuleWindowForTest(win: Window | null): void {
    moduleWindow = win;
}

/** Test-only: restore the real module window. */
export function __resetModuleWindowForTest(): void {
    moduleWindow = realModuleWindow;
}

/**
 * Resolve the timer functions for a new client: host-injected
 * realm-independent timers when configured, else the module realm's
 * globals (safe in Node/tests, where the realm cannot outlive the
 * process). Snapshotted per instance so schedule and cancel always go
 * through the same implementation.
 */
function resolveTimerFunctions(injected?: PDFTimerFunctions): PDFTimerFunctions {
    if (injected) return injected;
    return {
        setTimeout: (callback, delayMs) => {
            const id = setTimeout(callback, delayMs);
            // Node returns a Timeout handle that would otherwise hold the
            // process open (CLI paths); window/system timer ids are numbers.
            (id as any)?.unref?.();
            return id;
        },
        clearTimeout: (id) => clearTimeout(id as any),
    };
}

interface PendingEntry {
    resolve: (value: any) => void;
    reject: (reason: any) => void;
    op: string;
    fatalCandidate?: FatalOperationCandidate;
    /** Filled in from the reply (`WorkerCallTiming`). */
    timing?: WorkerCallTiming;
    /** When the op message was posted to the worker, epoch ms (timed ops only). */
    postedAt?: number;
    /** Epoch-ms when the client accepted this operation. */
    startedAt: number;
    /** Args with the bytes, kept while a resident reference stood in for them. */
    argsWithBytes?: Record<string, unknown>;
}

interface StartupEntry {
    worker: Worker;
    urls: PDFWorkerUrls;
    promise: Promise<void>;
    resolve: () => void;
    reject: (reason: any) => void;
    configured: boolean;
    timeoutId: unknown | undefined;
    /** Host-compiled WASM sent with the configure frame, if any. */
    compiledWasm: PDFCompiledWasm | null;
    /** False while waiting for the host's compiled WASM; configure is held until then. */
    payloadReady: boolean;
    payloadTimeoutId: unknown | undefined;
}

interface FatalOperationCandidate {
    op: string;
    bytes: Uint8Array;
    argsSignature: string;
    prefix: string;
}

/**
 * Optional payload carried by ExtractionError envelopes. Populated by the
 * worker when an error needs to convey additional context (e.g. NO_TEXT_LAYER
 * carries `ocrAnalysis`, `pageLabels`, `pageCount`). The wire field name
 * `ocrAnalysis` is preserved for self-documenting JSON; the rehydrated
 * ExtractionError instance stores it on `error.details` (per types.ts:599).
 */
interface WorkerExtractionErrorPayload {
    ocrAnalysis?: unknown;
    pageLabels?: Record<number, string>;
    pageCount?: number;
}

interface WorkerErrorPayload {
    name?: string;
    code?: string;
    message?: string;
    payload?: WorkerExtractionErrorPayload;
}

interface WorkerSuccessReply {
    id: number;
    ok: true;
    result: any;
    heapBytes?: number | null;
    /** When the worker started the op, epoch ms. */
    startedAt?: number;
    /** Time the worker spent on the op, ms. */
    opMs?: number;
    /** Key the worker holds the op's PDF open under, if it does. */
    residentKey?: string;
}

interface WorkerFailureReply {
    id: number;
    ok: false;
    error: WorkerErrorPayload;
    heapBytes?: number | null;
    startedAt?: number;
    opMs?: number;
    residentKey?: string;
}

/**
 * Where one operation's time went, filled in by the client for a caller that
 * passes it to an op (`getPageCount`, `extract`, `extractSerialized`), in ms.
 * The caller measures the round trip itself; what remains after these parts is
 * transfer and reply handling.
 */
export interface WorkerCallTiming {
    /** In-progress stage, for callers whose deadline precedes the reply. */
    active?: { phase: "client_queue" | "worker_start" | "worker_queue" | "running"; since: number };
    residentDocument?: "reused" | "miss" | "unused";
    /**
     * The worker when the op was dispatched: `starting` (the op waited for the
     * worker to spawn and load), `first_extract` (no extraction has run on this
     * worker yet, so its code is not yet optimised by the engine), `warmed` (no
     * extraction has run yet, but the worker ran its warm-up extraction), or
     * `warm`.
     */
    workerState?: WorkerState;
    /** Waiting in the client's work queue behind this client's earlier ops. */
    clientQueueMs?: number;
    /** After admission, waiting for the worker to start (spawn, MuPDF load, recycle). */
    startMs?: number;
    /**
     * Sent to the worker, waiting there until it started the op (the worker
     * runs one op at a time; a message waits while an earlier op runs).
     */
    queueMs?: number;
    /** The worker running the op. */
    opMs?: number;
    /** The worker's WASM heap after the op, bytes. */
    heapBytes?: number;
    /** The largest WASM heap any of this client's workers has reported, bytes. */
    peakHeapBytes?: number;
}

export type WorkerState = "starting" | "first_extract" | "warmed" | "warm";

/** When the work queue admitted each timed op (for `WorkerCallTiming.startMs`). */
const admittedAt = new WeakMap<WorkerCallTiming, number>();

const DOCUMENT_NOT_RESIDENT_ERROR_NAME: DocumentNotResidentErrorName = "DocumentNotResidentError";
/** Ops that run a document extraction (for `WorkerCallTiming.workerState`). */
const EXTRACTION_OPS: ReadonlySet<string> = new Set(["extract", "extractSerialized", "structuredExtractWithDebug"]);

interface WorkerLogMessage {
    kind: "log";
    level: "warn" | "info" | "error";
    msg: string;
}

interface WorkerLifecycleMessage {
    kind: "ready" | "configured" | "messageerror";
    /** On `configured`: whether the worker kept usable compiled modules. */
    compiledWasm?: boolean;
}

type WorkerReply =
    | { kind: "opStarted"; id: number; startedAt: number; resident: boolean }
    | WorkerSuccessReply
    | WorkerFailureReply
    | WorkerLogMessage
    | WorkerLifecycleMessage;

/**
 * Snapshot of the worker-side document cache. Mirrors the `CacheStats` type
 * declared inside `src/beaver-extract/worker/docCache.ts` so the wire shape
 * stays explicit on both sides.
 */
export interface MuPDFWorkerCacheStats {
    entries: number;
    totalBytes: number;
    hits: number;
    misses: number;
    evictions: number;
    discards: number;
    ttlMs: number;
    maxEntries: number;
    maxBytes: number;
    /** null until the worker has run a cache lookup (lazy feature-detect). */
    cryptoUsable: boolean | null;
}

export interface MuPDFWorkerStats {
    hasWorker: boolean;
    disposed: boolean;
    spawnCount: number;
    retryCount: number;
    spawnRetryCount: number;
    /** Warm-up of the current or last worker. A normal teardown interrupts a pending warm-up. */
    prewarmStatus: "not_attempted" | "pending" | "succeeded" | "failed" | "interrupted";
    /** Ops sent with a resident reference in place of the PDF bytes. */
    residentRefCount: number;
    /** Resident references the worker no longer held (the bytes were resent). */
    residentRefMissCount: number;
    consecutiveStartFailures: number;
    pendingCount: number;
    queuedCount: number;
    nextId: number;
    dispatchCounts: Record<string, number>;
    lastSpawnTime: number | null;
    idleTimerArmed: boolean;
    workerHeapBytes: number | null;
    peakWorkerHeapBytes: number | null;
    completedDataOperationsSinceSpawn: number;
    recycleHeapThresholdBytes: number | null;
    /** Completed data operations after which a recycle is due (idle limit if set, else forced). */
    recycleDataOperationThreshold: number | null;
    /** Completed data operations after which the worker is retired even while busy. */
    recycleDataOperationHardLimit: number | null;
    /** Idle time before a due recycle runs; null when recycles are not deferred. */
    recycleIdleDelayMs: number | null;
    proactiveRecyclePending: boolean;
    proactiveRecycleCount: number;
    lastProactiveRecycleReason: ProactiveRecycleReason | null;
    lastProactiveRecycleTime: number | null;
    lastProactiveRecycleHeapBytes: number | null;
    lastProactiveRecycleDataOperations: number | null;
    /** Recycles that ran after the idle delay (a subset of `proactiveRecycleCount`). */
    idleRecycleCount: number;
    /** Replacement workers started right after an idle recycle, before any call needed them. */
    standbySpawnCount: number;
    /** Whether the most recently configured worker received the host's compiled WASM. */
    compiledWasmShared: boolean | null;
    /** Warm-ups sent to workers (`__warmup`; at most one per worker). */
    warmupCount: number;
    /** Whether the current worker finished its warm-up. */
    warmedUp: boolean;
    /** Whether the current worker's warm-up is still running. */
    warmupInFlight: boolean;
    leaseReapCount: number;
    lastLeaseReapTime: number | null;
    lastLeaseReapOp: string | null;
    lastLeaseReapAgeMs: number | null;
}

/**
 * Sentinel rejection for caller-initiated cancellation. Unlike stale-worker
 * failures, aborted operations are not retried by `call()`.
 */
export class WorkerAbortError extends Error {
    constructor(message = "worker operation aborted by caller") {
        super(message);
        this.name = "WorkerAbortError";
    }
}

/**
 * Sentinel rejection for worker-level policy expiration. Unlike
 * `WorkerAbortError`, this is not caller-initiated cancellation, and unlike
 * `StaleWorkerError`, the operation whose lease expired must not be retried.
 */
export class WorkerDeadlineError extends Error {
    constructor(message = "worker busy-age lease exceeded") {
        super(message);
        this.name = "WorkerDeadlineError";
    }
}

/** Worker cancellation crosses the host's bundle boundary. */
export function isWorkerAbortError(error: unknown): error is WorkerAbortError {
    return (error as { name?: unknown } | null)?.name === 'WorkerAbortError';
}

/** Cross-bundle-safe classification for worker-level deadline expiration. */
export function isWorkerDeadlineError(error: unknown): boolean {
    return error instanceof WorkerDeadlineError
        || (error as { name?: unknown } | null | undefined)?.name
            === "WorkerDeadlineError";
}

export class MuPDFWorkerClient {
    private readonly workQueue: DocumentWorkQueue | null;
    /** Extraction ops dispatched to each worker (`WorkerCallTiming.workerState`). */
    private readonly extractionDispatches = new WeakMap<Worker, number>();
    /** Workers that were sent a warm-up; each gets at most one. */
    private readonly warmupStarted = new WeakSet<Worker>();
    /** Workers whose warm-up succeeded (`WorkerCallTiming.workerState`). */
    private readonly warmedUp = new WeakSet<Worker>();
    /** The running warm-up; operations for its worker wait for it (`dispatch`). */
    private warmup: { worker: Worker; promise: Promise<void> } | null = null;
    private warmupCount = 0;
    private readonly slotName: PDFWorkerSlotName;
    private idleTimeoutMs: number;
    private busyLeaseMs: number | null;
    private readonly recycleHeapThresholdBytes: number | null;
    private readonly recycleDataOperationThreshold: number | null;
    private readonly recycleIdleDataOperationThreshold: number | null;
    private readonly recycleIdleDelayMs: number | null;
    private worker: Worker | null = null;
    private spawnedFromWindowInternal: Window | null = null;
    private startup: StartupEntry | null = null;
    private nextId = 1;
    private pending = new Map<number, PendingEntry>();
    /** Cached for O(1) busy-context reads on every backend request. */
    private oldestPendingStartedAt: number | null = null;
    private nextStartupWaiterId = 1;
    private startupWaiters = new Map<number, number>();
    /** Cached so startup-wait age is also an O(1) property read. */
    private oldestStartupWaitStartedAt: number | null = null;
    /**
     * Once true, the client refuses to spawn a new worker. Set by `dispose()`.
     * Distinguishes a stale-but-recoverable worker (transparent retry OK) from
     * an explicit teardown (no respawn; the new worker would be detached from
     * shutdown cleanup and tie it to a closing window realm).
     */
    private disposed = false;

    /**
     * Cumulative counters surfaced via `getStats()` so a host can verify
     * dispatch fan-out without log grepping. Incremented in `call()`
     * (per-op) and `ensureWorker()` (spawn).
     */
    private spawnCount = 0;
    private retryCount = 0;
    private spawnRetryCount = 0;
    private prewarmStatus: MuPDFWorkerStats["prewarmStatus"] = "not_attempted";
    private readonly spawnRetryWaiters = new Set<() => void>();
    // A worker can fail synchronously during configure or while a caller waits
    // for its warm-up. Retain the cause only for callers holding that worker.
    private readonly retiredFailures = new WeakMap<Worker, StaleWorkerError>();
    private residentRefCount = 0;
    private residentRefMissCount = 0;
    /**
     * Consecutive worker start-phase failures (module load / configure
     * handshake) since the last successful handshake.
     */
    private consecutiveStartFailures = 0;
    private dispatchCounts: Record<string, number> = {};
    private lastSpawnTime: number | null = null;
    private fatalOperationKeys = new Set<string>();
    private fatalOperationEntries: Array<{ key: string; prefix: string }> = [];
    private fatalOperationPrefixCounts = new Map<string, number>();
    private idleTimerId: unknown | undefined;
    private idleRecycleTimerId: unknown | undefined;
    private busyLeaseWatchdogTimerId: unknown | undefined;
    private proactiveRecycleTimerId: unknown | undefined;
    private proactiveRecycleReason: ProactiveRecycleReason | null = null;
    private proactiveRecycleFollowupDataOperationsRemaining = 0;
    private proactiveRecycleBarrierPromise: Promise<void> | null = null;
    private resolveProactiveRecycleBarrier: (() => void) | null = null;
    private workerHeapBytes: number | null = null;
    private peakWorkerHeapBytes: number | null = null;
    private completedDataOperationsSinceSpawn = 0;
    private proactiveRecycleCount = 0;
    private lastProactiveRecycleReason: ProactiveRecycleReason | null = null;
    private lastProactiveRecycleTime: number | null = null;
    private lastProactiveRecycleHeapBytes: number | null = null;
    private lastProactiveRecycleDataOperations: number | null = null;
    private idleRecycleCount = 0;
    private standbySpawnCount = 0;
    private compiledWasmShared: boolean | null = null;
    /** Set when a worker could not receive compiled WASM; later spawns load the binaries. */
    private compiledWasmUnusable = false;
    private leaseReapCount = 0;
    private lastLeaseReapTime: number | null = null;
    private lastLeaseReapOp: string | null = null;
    private lastLeaseReapAgeMs: number | null = null;
    // Populated only after a fatal reply so healthy dispatch never walks a
    // whole PDF on the UI thread before posting work to the worker.
    private pdfDigestCache = new WeakMap<object, Map<string, string>>();
    /**
     * PDFs each worker holds open: worker → caller's buffer → view
     * (`getPdfViewKey`) → the worker's key. Each byte copy sent to the worker
     * costs as much memory as the file (the message clone, then the worker's
     * digest input), so an op on bytes the worker already holds sends the
     * key instead. Holds only buffers marked with `markPdfBytesFixed`.
     * Keying by worker makes a recycled or respawned worker get the bytes
     * again.
     */
    private residentPdfs = new WeakMap<Worker, WeakMap<object, Map<string, string>>>();

    /**
     * Timer implementation snapshotted at construction (host-injected
     * realm-independent timers, or the module realm's globals). All
     * internal watchdogs schedule and cancel through this one pair.
     */
    private readonly timers: PDFTimerFunctions;

    /**
     * The window whose bundle constructed this client, or null outside a
     * window realm. Used to detect a client that outlived its creating
     * realm (see `isCreatorRealmDead`).
     */
    private readonly createdFromWindowInternal: Window | null;

    constructor(
        opts: {
            slotName?: PDFWorkerSlotName;
            idleTimeoutMs?: number;
            busyLeaseMs?: number | null;
            recycleHeapBytes?: number | null;
            /** Forced limit: retire after this many data operations, even mid-burst. */
            recycleAfterDataOperations?: number | null;
            /**
             * Idle limit: once reached, retire after `recycleIdleDelayMs` without
             * work. Ignored unless it is below the forced limit.
             */
            recycleWhenIdleAfterDataOperations?: number | null;
            recycleIdleDelayMs?: number | null;
        } = {},
    ) {
        const config = isConfigured() ? getConfig() : null;
        this.workQueue = config?.maxQueuedOperations === undefined
            ? null : new DocumentWorkQueue(config.maxQueuedOperations);
        this.slotName = opts.slotName ?? "hot";
        this.timers = resolveTimerFunctions(config?.timers);
        this.createdFromWindowInternal = moduleWindow;
        const override = testIdleTimeoutOverrides[this.slotName];
        this.idleTimeoutMs =
            opts.idleTimeoutMs
            ?? override
            ?? defaultIdleTimeoutForSlot(this.slotName);
        const leaseOverride = testBusyLeaseOverrides[this.slotName];
        this.busyLeaseMs = normalizePositiveThreshold(
            opts.busyLeaseMs === undefined
                ? (leaseOverride ?? defaultBusyLeaseForSlot(this.slotName))
                : opts.busyLeaseMs,
        );
        this.recycleHeapThresholdBytes = normalizePositiveThreshold(
            opts.recycleHeapBytes === undefined
                ? defaultRecycleHeapBytesForSlot(this.slotName)
                : opts.recycleHeapBytes,
        );
        this.recycleDataOperationThreshold = normalizePositiveThreshold(
            opts.recycleAfterDataOperations === undefined
                ? defaultRecycleDataOperationsForSlot(this.slotName)
                : opts.recycleAfterDataOperations,
        );
        const idleThreshold = normalizePositiveThreshold(
            opts.recycleWhenIdleAfterDataOperations === undefined
                ? defaultRecycleWhenIdleDataOperationsForSlot(this.slotName)
                : opts.recycleWhenIdleAfterDataOperations,
        );
        const idleDelayMs = opts.recycleIdleDelayMs === undefined
            ? DEFAULT_RECYCLE_IDLE_DELAY_MS
            : opts.recycleIdleDelayMs;
        const idleRecycleEnabled = idleThreshold !== null
            && this.recycleDataOperationThreshold !== null
            && idleThreshold < this.recycleDataOperationThreshold
            && idleDelayMs !== null
            && Number.isFinite(idleDelayMs)
            && idleDelayMs >= 0;
        this.recycleIdleDataOperationThreshold = idleRecycleEnabled ? idleThreshold : null;
        this.recycleIdleDelayMs = idleRecycleEnabled ? idleDelayMs : null;
    }

    /**
     * Schedule through the snapshotted timer implementation. Normalizes an
     * `undefined` return to `null` (the fields reserve `undefined` as the
     * "not armed" sentinel) and tolerates a throwing host implementation —
     * a lost watchdog degrades the safety net but must never break
     * dispatch or spawn.
     */
    private scheduleTimer(
        callback: () => void,
        delayMs: number,
    ): unknown | undefined {
        try {
            const id = this.timers.setTimeout(callback, delayMs);
            return id === undefined ? null : id;
        } catch (e) {
            if (isConfigured()) {
                getConfig().log(
                    `[MuPDFWorkerClient ${this.slotName}] host timer setTimeout threw: ${e instanceof Error ? e.message : String(e)}`,
                    1,
                );
            }
            return undefined;
        }
    }

    /**
     * Cancel through the snapshotted timer implementation. Cancellation
     * runs inside teardown paths (markStale / dispose) that must complete
     * even if the host canceller throws.
     */
    private cancelTimer(id: unknown): void {
        try {
            this.timers.clearTimeout(id);
        } catch {
            // best-effort — teardown continues regardless
        }
    }

    /** The window that spawned the current worker. Used for stale detection. */
    get spawnedFromWindow(): Window | null {
        return this.spawnedFromWindowInternal;
    }

    /** The window whose bundle constructed this client, or null. */
    get createdFromWindow(): Window | null {
        return this.createdFromWindowInternal;
    }

    /**
     * True when the window realm that constructed this client is gone.
     * Such a client can still drive workers (they respawn from the current
     * host window), but timers and closures created in the dead realm may
     * be inert — callers should dispose it and create a fresh instance.
     */
    get isCreatorRealmDead(): boolean {
        const win = this.createdFromWindowInternal;
        if (!win) return false;
        try {
            return win.closed === true;
        } catch {
            // Accessing a nuked window proxy throws — realm is gone.
            return true;
        }
    }

    /** The logical slot name this client owns. */
    get name(): PDFWorkerSlotName {
        return this.slotName;
    }

    /**
     * Number of accepted worker operations, including calls waiting for the
     * configure handshake; 0 = idle.
     * Read cross-bundle via the `Zotero.__beaverMuPDFWorkerClient_*` globals to
     * feed `busy_extracting` in busy-context diagnostics.
     */
    get inFlight(): number {
        return this.pending.size + this.startupWaiters.size;
    }

    /**
     * Calls waiting in the work queue for earlier calls to finish; they are
     * not yet part of `inFlight`. O(1) read for busy-context snapshots.
     */
    get queued(): number {
        return this.workQueue?.queued ?? 0;
    }

    /** The current worker's WASM heap from its latest reply, bytes; null when unknown. O(1) read. */
    get heapBytes(): number | null {
        return this.workerHeapBytes;
    }

    /**
     * Whether a live worker is currently attached to this slot. Like
     * `inFlight`, an O(1) read for busy-context snapshots (accessed
     * cross-bundle via the `Zotero.__beaverMuPDFWorkerClient_*` globals):
     * distinguishes a wedged-but-live worker from a slot stuck respawning.
     */
    get hasWorker(): boolean {
        return this.worker !== null;
    }

    /**
     * Whether the next extraction would run on a live, started worker that is
     * `warm` or `warmed` (see `WorkerState`): configured, not warming up,
     * already warmed up or extracted, and not due for a recycle that would
     * replace it with a cold worker. Says nothing about whether it is busy.
     */
    isWarm(): boolean {
        const worker = this.worker;
        if (this.disposed || !worker) return false;
        const startup = this.startup;
        if (startup && startup.worker === worker && !startup.configured) return false;
        if (this.warmup?.worker === worker) return false;
        if (this.proactiveRecycleReason !== null) return false;
        return this.warmedUp.has(worker) || (this.extractionDispatches.get(worker) ?? 0) > 0;
    }

    /** Cumulative worker spawns since this client was created. O(1) read. */
    get totalSpawnCount(): number {
        return this.spawnCount;
    }

    /** Cumulative busy-age lease reaps since this client was created. O(1) read. */
    get totalLeaseReapCount(): number {
        return this.leaseReapCount;
    }

    /** Epoch-ms for the oldest in-flight operation, or 0 while idle. */
    get oldestInFlightStartedAt(): number {
        if (this.oldestPendingStartedAt === null) {
            return this.oldestStartupWaitStartedAt ?? 0;
        }
        if (this.oldestStartupWaitStartedAt === null) {
            return this.oldestPendingStartedAt;
        }
        return Math.min(
            this.oldestPendingStartedAt,
            this.oldestStartupWaitStartedAt,
        );
    }

    /** Track a call only while it waits for the worker configure handshake. */
    private addStartupWaiter(): number {
        const id = this.nextStartupWaiterId++;
        const startedAt = Date.now();
        this.startupWaiters.set(id, startedAt);
        this.oldestStartupWaitStartedAt = this.oldestStartupWaitStartedAt === null
            ? startedAt
            : Math.min(this.oldestStartupWaitStartedAt, startedAt);
        this.syncBusyLeaseWatchdog();
        return id;
    }

    /** Remove a configure waiter and refresh its cached oldest timestamp. */
    private deleteStartupWaiter(id: number): number | null {
        const removedStartedAt = this.startupWaiters.get(id);
        if (removedStartedAt === undefined || !this.startupWaiters.delete(id)) {
            return null;
        }
        if (this.startupWaiters.size === 0) {
            this.oldestStartupWaitStartedAt = null;
        } else if (removedStartedAt === this.oldestStartupWaitStartedAt) {
            let oldest = Infinity;
            for (const startedAt of this.startupWaiters.values()) {
                oldest = Math.min(oldest, startedAt);
            }
            this.oldestStartupWaitStartedAt = oldest;
        }
        this.syncBusyLeaseWatchdog();
        return removedStartedAt;
    }

    /** Add an operation and update the cached oldest timestamp. */
    private addPending(
        id: number,
        entry: Omit<PendingEntry, "startedAt">,
        startedAt: number = Date.now(),
    ): void {
        this.pending.set(id, { ...entry, startedAt });
        this.oldestPendingStartedAt = this.oldestPendingStartedAt === null
            ? startedAt
            : Math.min(this.oldestPendingStartedAt, startedAt);
        this.syncBusyLeaseWatchdog();
    }

    /** Remove an operation and refresh age tracking outside the stats hot path. */
    private deletePending(id: number): boolean {
        const removed = this.pending.get(id);
        if (!removed || !this.pending.delete(id)) return false;

        if (this.pending.size === 0) {
            this.oldestPendingStartedAt = null;
        } else if (removed.startedAt === this.oldestPendingStartedAt) {
            let oldest = Infinity;
            for (const entry of this.pending.values()) {
                oldest = Math.min(oldest, entry.startedAt);
            }
            this.oldestPendingStartedAt = oldest;
        }
        this.syncBusyLeaseWatchdog();
        return true;
    }

    /** Clear all operations and reset the cached oldest timestamp. */
    private clearPending(): PendingEntry[] {
        const entries = Array.from(this.pending.values());
        this.pending.clear();
        this.oldestPendingStartedAt = null;
        return entries;
    }

    private clearBusyLeaseWatchdog(): void {
        if (this.busyLeaseWatchdogTimerId === undefined) return;
        this.cancelTimer(this.busyLeaseWatchdogTimerId);
        this.busyLeaseWatchdogTimerId = undefined;
    }

    /** Keep one worker-level watchdog aligned with the oldest accepted work. */
    private syncBusyLeaseWatchdog(): void {
        this.clearBusyLeaseWatchdog();
        const leaseMs = this.busyLeaseMs;
        const worker = this.worker;
        const oldestStartedAt = this.oldestInFlightStartedAt;
        if (
            this.disposed
            || leaseMs === null
            || !worker
            || this.inFlight === 0
            || oldestStartedAt === 0
        ) {
            return;
        }

        const delayMs = Math.max(
            0,
            oldestStartedAt + leaseMs + BUSY_LEASE_WATCHDOG_SLACK_MS - Date.now(),
        );
        this.busyLeaseWatchdogTimerId = this.scheduleTimer(() => {
            this.busyLeaseWatchdogTimerId = undefined;
            if (
                this.disposed
                || this.worker !== worker
                || this.inFlight === 0
                || this.busyLeaseMs === null
            ) {
                return;
            }
            const ageMs = Date.now() - this.oldestInFlightStartedAt;
            if (ageMs >= this.busyLeaseMs) {
                this.reapOverdueWorker();
            } else {
                this.syncBusyLeaseWatchdog();
            }
        }, delayMs);
    }

    /**
     * Reap a continuously busy worker whose oldest accepted operation has
     * exhausted the slot lease. When the oldest in-flight item is a posted
     * operation, it receives a non-retriable deadline error while innocent
     * siblings retry through the normal stale-worker path. When the oldest
     * item is a startup waiter (the worker is wedged in the configure
     * handshake), no posted operation caused it, so no deadline error is
     * issued: markStale rejects the startup waiters with a retriable stale
     * error instead. Either way the reap counters record the event.
     */
    private reapOverdueWorker(): void {
        const leaseMs = this.busyLeaseMs;
        const oldestStartedAt = this.oldestInFlightStartedAt;
        if (
            leaseMs === null
            || !this.worker
            || this.inFlight === 0
            || oldestStartedAt === 0
        ) {
            return;
        }

        const ageMs = Date.now() - oldestStartedAt;
        if (ageMs < leaseMs) {
            this.syncBusyLeaseWatchdog();
            return;
        }

        let reapedOp = "startup";
        let oldestPendingId: number | null = null;
        let oldestPending: PendingEntry | null = null;
        // pending iterates in dispatch order (monotonic ids), so the first
        // entry matching the oldest start time is the oldest posted operation.
        for (const [id, entry] of this.pending) {
            if (entry.startedAt === oldestStartedAt) {
                oldestPendingId = id;
                oldestPending = entry;
                break;
            }
        }

        if (oldestPendingId !== null && oldestPending) {
            reapedOp = oldestPending.op;
            this.deletePending(oldestPendingId);
            oldestPending.reject(
                new WorkerDeadlineError(
                    `worker busy-age lease exceeded (op=${reapedOp}, age=${ageMs}ms)`,
                ),
            );
        }

        this.leaseReapCount += 1;
        this.lastLeaseReapTime = Date.now();
        this.lastLeaseReapOp = reapedOp;
        this.lastLeaseReapAgeMs = ageMs;
        this.markStale(
            `busy-age lease exceeded (op=${reapedOp}, age=${ageMs}ms)`,
            { failure: "unknown" },
        );
    }

    /** Test-only: change the idle timeout on a live instance. */
    setIdleTimeoutForTest(ms: number): void {
        this.idleTimeoutMs = ms;
    }

    /**
     * Test-only: change the busy-age lease on a live instance. Re-arms the
     * watchdog so a lease shortened while work is already in flight still
     * reaps against the currently oldest operation.
     */
    setBusyLeaseForTest(ms: number | null): void {
        this.busyLeaseMs = normalizePositiveThreshold(ms);
        this.syncBusyLeaseWatchdog();
    }

    /** Cancel both idle-state timers (idle reap and idle recycle); new work calls this. */
    private clearIdleTimer(): void {
        if (this.idleTimerId !== undefined) {
            this.cancelTimer(this.idleTimerId);
            this.idleTimerId = undefined;
        }
        if (this.idleRecycleTimerId !== undefined) {
            this.cancelTimer(this.idleRecycleTimerId);
            this.idleRecycleTimerId = undefined;
        }
    }

    private armIdleTimer(): void {
        this.clearIdleTimer();
        if (this.disposed || !this.worker || this.pending.size !== 0) return;

        this.armIdleRecycleTimer(this.worker);
        this.idleTimerId = this.scheduleTimer(() => {
            this.idleTimerId = undefined;
            if (this.disposed || !this.worker || this.pending.size !== 0) return;
            this.markStale("idle timeout");
        }, this.idleTimeoutMs);
    }

    /** The idle limit is reached and no forced recycle is already pending. */
    private isIdleRecycleDue(): boolean {
        return this.recycleIdleDataOperationThreshold !== null
            && this.proactiveRecycleReason === null
            && this.completedDataOperationsSinceSpawn
                >= this.recycleIdleDataOperationThreshold;
    }

    /**
     * Retire a worker past the idle limit once the client has had no work for
     * `recycleIdleDelayMs`, and start its replacement. New work cancels the
     * timer (`clearIdleTimer`) and re-arms it when it drains; the forced limit
     * and the heap guard still apply while busy.
     */
    private armIdleRecycleTimer(worker: Worker): void {
        if (
            this.recycleIdleDelayMs === null
            || this.startupWaiters.size !== 0
            || !this.isIdleRecycleDue()
        ) {
            return;
        }
        this.idleRecycleTimerId = this.scheduleTimer(() => {
            this.idleRecycleTimerId = undefined;
            if (
                this.disposed
                || this.worker !== worker
                || this.pending.size !== 0
                || this.startupWaiters.size !== 0
                || !this.isIdleRecycleDue()
            ) {
                return;
            }
            this.proactiveRecycleReason = "data_operation_limit";
            if (this.performProactiveRecycle(worker)) {
                this.idleRecycleCount += 1;
                this.spawnStandby();
            } else {
                this.proactiveRecycleReason = null;
            }
        }, this.recycleIdleDelayMs);
    }

    /**
     * Start the replacement for a worker retired by the idle recycle, and load
     * its WASM, so the next call does not wait for either. Forced retirements
     * (heap guard, forced limit) leave the slot empty until a call needs it.
     * Failures are left to the next call, which spawns and retries as usual.
     */
    private spawnStandby(): void {
        if (this.disposed || this.worker) return;
        let worker: Worker;
        try {
            worker = this.ensureWorkerForWarmup();
        } catch {
            getConfig().log(
                `[MuPDFWorkerClient ${this.slotName}] standby spawn failed`,
                2,
            );
            return;
        }
        this.standbySpawnCount += 1;
        void this.warmUpWorker(worker);
    }

    /**
     * Start a worker for the next call if none is running, and warm it up
     * (`warmUpWorker`). Called when an agent run starts, so a cold worker is
     * ready by the time the model asks for a document. Resolves when the
     * warm-up settles; never rejects for a failed warm-up.
     */
    async prewarm(): Promise<void> {
        if (this.disposed) return;
        // A worker due for retirement would skip its warm-up and then be
        // replaced by a cold one. Retire it now if it is idle, so the
        // replacement is the worker that gets warmed.
        if (this.worker && this.proactiveRecycleReason !== null) {
            this.clearProactiveRecycleTimer();
            this.performProactiveRecycle(this.worker);
        }
        const worker = this.ensureWorkerForWarmup();
        const warmup = this.warmUpWorker(worker);
        // An idle worker that needs no warm-up restarts its idle timeout, so a
        // worker stays up while the user keeps starting runs.
        if (this.warmup?.worker !== worker && this.inFlight === 0) this.armIdleTimer();
        await warmup;
    }

    /** Prewarm and standby have no retry, so a spawn failure is final. */
    private ensureWorkerForWarmup(): Worker {
        try {
            return this.ensureWorker();
        } catch (error) {
            this.warmup = null;
            this.prewarmStatus = error instanceof WorkerAbortError ? "interrupted" : "failed";
            if (error instanceof WorkerSpawnError) this.recordStartFailure(error, error.phase);
            throw error;
        }
    }

    /**
     * Load MuPDF and sentencex in `worker` and run one extraction of a small
     * generated document (`__warmup`), so its first real extraction runs
     * closer to warm speed. At most once per worker, and only while the worker is idle
     * and has not extracted yet: once real work runs, it warms the worker
     * itself. Calls that arrive meanwhile wait for the warm-up (`dispatch`).
     *
     * The warm-up is not a data operation (it never counts toward recycling)
     * and not an extraction (`workerState` of the first real one is
     * `warmed`). It has no abort signal: callers that give up waiting leave it
     * running, so it never terminates the worker. A failure is logged.
     */
    private warmUpWorker(worker: Worker): Promise<void> {
        if (this.warmup?.worker === worker) return this.warmup.promise;
        if (
            this.disposed
            || this.worker !== worker
            || this.warmupStarted.has(worker)
            || (this.extractionDispatches.get(worker) ?? 0) > 0
            || this.inFlight !== 0
            || this.proactiveRecycleReason !== null
        ) {
            return Promise.resolve();
        }
        this.prewarmStatus = "pending";
        this.warmupStarted.add(worker);
        this.warmupCount += 1;
        const startedAt = Date.now();
        const entry: { worker: Worker; promise: Promise<void> } = {
            worker,
            promise: this.callUncounted<{ mupdfMs: number; sentencexMs: number | null; extractMs: number }>(
                worker,
                "__warmup",
                {},
            ).then(
                (result) => {
                    if (this.warmup === entry) this.prewarmStatus = "succeeded";
                    this.warmedUp.add(worker);
                    if (!isConfigured()) return;
                    getConfig().log(
                        `[MuPDFWorkerClient ${this.slotName}] warm-up done in ${Date.now() - startedAt}ms`
                            + ` (mupdf=${Math.round(result.mupdfMs)}ms sentencex=${result.sentencexMs === null ? "failed" : `${Math.round(result.sentencexMs)}ms`}`
                            + ` extract=${Math.round(result.extractMs)}ms)`,
                        3,
                    );
                },
                (e) => {
                    const interrupted = e instanceof StaleWorkerError && e.reason === "worker_changed";
                    if (this.warmup === entry) this.prewarmStatus = interrupted ? "interrupted" : "failed";
                    if (interrupted || !isConfigured()) return;
                    getConfig().log(
                        `[MuPDFWorkerClient ${this.slotName}] warm-up failed: ${e instanceof Error ? e.message : String(e)}`,
                        e instanceof StaleWorkerError ? 3 : 2,
                    );
                },
            ).finally(() => {
                if (this.warmup === entry) this.warmup = null;
            }),
        };
        this.warmup = entry;
        return entry.promise;
    }

    /**
     * Wait for `worker`'s running warm-up, if any, for at most
     * `WARMUP_WAIT_MS`. Aborting rejects this call only; the warm-up keeps
     * running and the worker survives.
     */
    private waitForWarmup(worker: Worker, signal?: AbortSignal): Promise<void> {
        const warmup = this.warmup;
        if (!warmup || warmup.worker !== worker) return Promise.resolve();
        if (signal?.aborted) return Promise.reject(new WorkerAbortError());
        return new Promise<void>((resolve, reject) => {
            // Every path into `settle` runs asynchronously, after `timerId` is set.
            let settled = false;
            const onAbort = () => settle(new WorkerAbortError());
            const settle = (error?: Error) => {
                if (settled) return;
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                if (timerId !== undefined) this.cancelTimer(timerId);
                if (error) reject(error);
                else resolve();
            };
            const timerId = this.scheduleTimer(() => settle(), WARMUP_WAIT_MS);
            signal?.addEventListener("abort", onAbort, { once: true });
            void warmup.promise.then(() => settle());
        });
    }

    private clearProactiveRecycleTimer(): void {
        if (this.proactiveRecycleTimerId === undefined) return;
        this.cancelTimer(this.proactiveRecycleTimerId);
        this.proactiveRecycleTimerId = undefined;
    }

    private releaseProactiveRecycleBarrier(): void {
        const resolve = this.resolveProactiveRecycleBarrier;
        this.proactiveRecycleBarrierPromise = null;
        this.resolveProactiveRecycleBarrier = null;
        resolve?.();
    }

    private resetCurrentWorkerRecycleState(): void {
        this.clearProactiveRecycleTimer();
        this.proactiveRecycleReason = null;
        this.proactiveRecycleFollowupDataOperationsRemaining = 0;
        this.workerHeapBytes = null;
        this.completedDataOperationsSinceSpawn = 0;
        this.releaseProactiveRecycleBarrier();
    }

    /**
     * Record a completed worker reply and decide whether this worker has
     * crossed a proactive-retirement threshold. The completed-data-operation
     * limit controls steady-state accumulation; heap size catches outlier ops.
     */
    private recordCompletedOperation(
        worker: Worker,
        entry: PendingEntry,
        heapBytes: number | null | undefined,
    ): ProactiveRecycleReason | null {
        if (this.worker !== worker) return null;

        if (
            typeof heapBytes === "number"
            && Number.isFinite(heapBytes)
            && heapBytes >= 0
        ) {
            this.workerHeapBytes = heapBytes;
            this.peakWorkerHeapBytes = this.peakWorkerHeapBytes === null
                ? heapBytes
                : Math.max(this.peakWorkerHeapBytes, heapBytes);
        }

        if (isDataOperation(entry.op)) {
            this.completedDataOperationsSinceSpawn += 1;
        }

        if (
            this.recycleHeapThresholdBytes !== null
            && this.workerHeapBytes !== null
            && this.workerHeapBytes >= this.recycleHeapThresholdBytes
        ) {
            return "heap_limit";
        }
        if (
            this.recycleDataOperationThreshold !== null
            && this.completedDataOperationsSinceSpawn
                >= this.recycleDataOperationThreshold
        ) {
            return "data_operation_limit";
        }
        return null;
    }

    /**
     * Request a recycle without interrupting accepted work. The zero-delay
     * timer gives a promise continuation one related follow-up operation
     * (for example getPageCount -> extract); the dispatch gate below bounds
     * that grace and holds later calls until retirement completes.
     */
    private requestProactiveRecycle(
        worker: Worker,
        reason: ProactiveRecycleReason,
    ): void {
        if (this.disposed || this.worker !== worker) return;
        // Heap pressure is the more informative reason when both thresholds
        // are crossed by the same worker.
        if (this.proactiveRecycleReason === null) {
            this.proactiveRecycleReason = reason;
            this.proactiveRecycleFollowupDataOperationsRemaining =
                PROACTIVE_RECYCLE_FOLLOWUP_DATA_OPERATIONS;
        } else if (reason === "heap_limit") {
            this.proactiveRecycleReason = reason;
        }
        if (
            this.pending.size !== 0
            || this.startupWaiters.size !== 0
        ) {
            return;
        }
        if (this.proactiveRecycleBarrierPromise) {
            this.clearProactiveRecycleTimer();
            this.performProactiveRecycle(worker);
            return;
        }
        if (this.proactiveRecycleTimerId !== undefined) return;

        this.proactiveRecycleTimerId = this.scheduleTimer(() => {
            this.proactiveRecycleTimerId = undefined;
            if (
                this.disposed
                || this.worker !== worker
                || this.proactiveRecycleReason === null
                || this.pending.size !== 0
                || this.startupWaiters.size !== 0
            ) {
                return;
            }

            this.performProactiveRecycle(worker);
        }, 0);
    }

    /** Retire the current worker after all accepted work has drained. */
    private performProactiveRecycle(worker: Worker): boolean {
        if (
            this.disposed
            || this.worker !== worker
            || this.proactiveRecycleReason === null
            || this.pending.size !== 0
            || this.startupWaiters.size !== 0
        ) {
            return false;
        }

        const recycleReason = this.proactiveRecycleReason;
        const heapAtRecycle = this.workerHeapBytes;
        const dataOpsAtRecycle = this.completedDataOperationsSinceSpawn;
        this.proactiveRecycleCount += 1;
        this.lastProactiveRecycleReason = recycleReason;
        this.lastProactiveRecycleTime = Date.now();
        this.lastProactiveRecycleHeapBytes = heapAtRecycle;
        this.lastProactiveRecycleDataOperations = dataOpsAtRecycle;
        getConfig().log(
            `[MuPDFWorkerClient ${this.slotName}] proactive recycle reason=${recycleReason} heapBytes=${heapAtRecycle ?? "unknown"} completedDataOperations=${dataOpsAtRecycle}`,
            3,
        );
        this.markStale(`proactive ${recycleReason}`, { proactive: true });
        return true;
    }

    private getProactiveRecycleBarrier(): Promise<void> {
        if (!this.proactiveRecycleBarrierPromise) {
            this.proactiveRecycleBarrierPromise = new Promise<void>((resolve) => {
                this.resolveProactiveRecycleBarrier = resolve;
            });
        }
        return this.proactiveRecycleBarrierPromise;
    }

    private waitForProactiveRecycle(
        barrier: Promise<void>,
        signal?: AbortSignal,
    ): Promise<void> {
        if (signal?.aborted) {
            return Promise.reject(new WorkerAbortError());
        }
        if (!signal) return barrier;

        return new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                signal.removeEventListener("abort", onAbort);
            };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(new WorkerAbortError());
            };
            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) {
                onAbort();
                return;
            }
            barrier.then(() => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve();
            });
        });
    }

    /**
     * Allow one related data operation after a threshold crossing, then put
     * later data calls behind a drain barrier so a microtask chain cannot keep
     * the retiring worker alive indefinitely.
     */
    private prepareForDataOperationDispatch(
        op: string,
        signal?: AbortSignal,
    ): Promise<void> | null {
        const worker = this.worker;
        const recycleReason = this.proactiveRecycleReason;
        if (!isDataOperation(op) || !worker || recycleReason === null) {
            return null;
        }

        if (this.proactiveRecycleFollowupDataOperationsRemaining > 0) {
            this.proactiveRecycleFollowupDataOperationsRemaining -= 1;
            return null;
        }

        if (this.performProactiveRecycle(worker)) {
            return null;
        }

        const barrier = this.getProactiveRecycleBarrier();
        this.requestProactiveRecycle(worker, recycleReason);
        return this.waitForProactiveRecycle(barrier, signal);
    }

    private ensureWorker(): Worker {
        if (this.disposed) {
            throw new Error("MuPDFWorkerClient: client has been disposed");
        }
        const cfg = getConfig();
        const mainWindow = cfg.createWorker ? null : cfg.getWorkerHost();
        if (!mainWindow && !cfg.createWorker) {
            throw new WorkerSpawnError("MuPDFWorkerClient: no main window available to spawn worker");
        }

        // If the worker was spawned from a different window, treat it as stale.
        if (
            this.worker &&
            this.spawnedFromWindowInternal &&
            this.spawnedFromWindowInternal !== mainWindow
        ) {
            this.markStale("spawning window changed");
        }

        if (this.worker) return this.worker;

        const WorkerCtor = (mainWindow as any)?.Worker as typeof Worker;
        if (!WorkerCtor && !cfg.createWorker) {
            throw new WorkerSpawnError("MuPDFWorkerClient: main window has no Worker constructor");
        }

        let worker: Worker;
        try {
            worker = cfg.createWorker ? cfg.createWorker(cfg.workerUrl) : new WorkerCtor(cfg.workerUrl, { type: "module" });
        } catch (e) {
            if (e instanceof WorkerAbortError) throw e;
            const error = e instanceof WorkerSpawnError
                ? e
                : new WorkerSpawnError("Worker construction failed", "construction", e);
            cfg.log(
                `[MuPDFWorkerClient ${this.slotName}] spawn failed (${error.phase}, ${error.exceptionName ?? "unknown"})`,
                2,
            );
            throw error;
        }
        // Detach any retiring warm-up before its promise settles. Its result
        // cannot describe a fresh worker, even when this one starts cold.
        this.warmup = null;
        this.prewarmStatus = "not_attempted";
        this.spawnCount++;
        this.lastSpawnTime = Date.now();
        cfg.log(`[MuPDFWorkerClient ${this.slotName}] spawned new worker`, 3);
        worker.onmessage = (event) => {
            if (this.worker === worker) this.onWorkerMessage(worker, event as MessageEvent);
        };
        worker.onerror = (event) => {
            if (this.worker !== worker) return;
            this.markStale("worker.onerror", { startError: true, failure: "worker_error", cause: event?.error });
        };
        worker.onmessageerror = () => {
            if (this.worker !== worker) return;
            this.markStale("worker.onmessageerror", { startError: true, failure: "message_error" });
        };

        this.worker = worker;
        this.spawnedFromWindowInternal = mainWindow;
        this.resetCurrentWorkerRecycleState();
        const startup = this.createStartupEntry(worker, cfg.worker);
        this.startup = startup;
        // Send one configure frame as soon as its payload is ready (at once
        // unless the host is still compiling the WASM). The worker also emits
        // `ready` after installing its message handler; if this early frame is
        // lost during startup, the ready handler sends a second configure
        // before any op is allowed through.
        this.resolveConfigurePayload(worker, startup);
        if (this.worker !== worker) throw this.workerChanged(worker);
        return worker;
    }

    /**
     * Attach the host's compiled WASM to the configure frame, then post it. A
     * host that compiles asynchronously delays configure (the worker evaluates
     * its bundle meanwhile), for at most `COMPILED_WASM_WAIT_MS`; any failure
     * configures the worker without shared modules.
     */
    private resolveConfigurePayload(worker: Worker, startup: StartupEntry): void {
        const cfg = getConfig();
        let compiled: PDFCompiledWasm | null | Promise<PDFCompiledWasm | null> = null;
        if (cfg.getCompiledWasm && !this.compiledWasmUnusable) {
            try {
                compiled = cfg.getCompiledWasm(startup.urls);
            } catch (e) {
                cfg.log(
                    `[MuPDFWorkerClient ${this.slotName}] getCompiledWasm threw: ${e instanceof Error ? e.message : String(e)}`,
                    2,
                );
            }
        }
        const settle = (value: PDFCompiledWasm | null) => {
            if (startup.payloadReady) return;
            if (startup.payloadTimeoutId !== undefined) {
                this.cancelTimer(startup.payloadTimeoutId);
                startup.payloadTimeoutId = undefined;
            }
            startup.compiledWasm = this.compiledWasmUnusable ? null : value;
            startup.payloadReady = true;
            this.postConfigure(worker, "spawn");
        };
        if (compiled && typeof (compiled as Promise<unknown>).then === "function") {
            startup.payloadTimeoutId = this.scheduleTimer(() => {
                startup.payloadTimeoutId = undefined;
                if (startup.payloadReady) return;
                cfg.log(
                    `[MuPDFWorkerClient ${this.slotName}] compiled WASM not ready after ${COMPILED_WASM_WAIT_MS}ms; configuring without it`,
                    2,
                );
                settle(null);
            }, COMPILED_WASM_WAIT_MS);
            (compiled as Promise<PDFCompiledWasm | null>).then(
                (value) => settle(value ?? null),
                (e) => {
                    cfg.log(
                        `[MuPDFWorkerClient ${this.slotName}] compiled WASM unavailable: ${e instanceof Error ? e.message : String(e)}`,
                        2,
                    );
                    settle(null);
                },
            );
            return;
        }
        settle(compiled as PDFCompiledWasm | null);
    }

    /** Stop offering compiled WASM to this client's workers; they load the binaries. */
    private disableCompiledWasm(reason: string): void {
        if (!this.compiledWasmUnusable) {
            getConfig().log(
                `[MuPDFWorkerClient ${this.slotName}] not sharing compiled WASM: ${reason}`,
                2,
            );
        }
        this.compiledWasmUnusable = true;
    }

    private createStartupEntry(worker: Worker, urls: PDFWorkerUrls): StartupEntry {
        let resolve!: () => void;
        let reject!: (reason: any) => void;
        const promise = new Promise<void>((res, rej) => {
            resolve = res;
            reject = rej;
        });
        promise.catch(() => {
            // Startup failures are surfaced through the op waiting on this
            // promise; this handler prevents a standalone unhandled rejection
            // if the worker dies before dispatch attaches its continuation.
        });
        const entry: StartupEntry = {
            worker,
            urls,
            promise,
            resolve: () => {
                if (entry.configured) return;
                entry.configured = true;
                if (entry.timeoutId !== undefined) {
                    this.cancelTimer(entry.timeoutId);
                    entry.timeoutId = undefined;
                }
                resolve();
            },
            reject: (reason: any) => {
                if (entry.configured) return;
                if (entry.timeoutId !== undefined) {
                    this.cancelTimer(entry.timeoutId);
                    entry.timeoutId = undefined;
                }
                if (entry.payloadTimeoutId !== undefined) {
                    this.cancelTimer(entry.payloadTimeoutId);
                    entry.payloadTimeoutId = undefined;
                }
                reject(reason);
            },
            configured: false,
            timeoutId: undefined,
            compiledWasm: null,
            payloadReady: false,
            payloadTimeoutId: undefined,
        };
        entry.timeoutId = this.scheduleTimer(() => {
            if (this.startup !== entry || entry.configured) return;
            if (entry.compiledWasm) {
                // The modules may be what kept configure from arriving; the
                // retry spawn loads the binaries instead.
                this.disableCompiledWasm("configure handshake timed out");
            }
            this.markStale("configure handshake timed out", { startError: true, failure: "configure_timeout" });
        }, 15000);
        return entry;
    }

    private postConfigure(worker: Worker, reason: string): void {
        const startup = this.startup;
        if (
            !startup
            || startup.worker !== worker
            || startup.configured
            || !startup.payloadReady
        ) {
            return;
        }
        try {
            worker.postMessage(
                startup.compiledWasm
                    ? { kind: "configure", urls: startup.urls, compiledWasm: startup.compiledWasm }
                    : { kind: "configure", urls: startup.urls },
            );
        } catch (e) {
            if (startup.compiledWasm) {
                // e.g. a DataCloneError: this platform cannot post compiled modules.
                this.disableCompiledWasm(
                    `configure postMessage threw: ${e instanceof Error ? e.message : String(e)}`,
                );
                startup.compiledWasm = null;
                this.postConfigure(worker, reason);
                return;
            }
            this.markStale(
                `configure postMessage threw during ${reason}`,
                { startError: true, failure: "post_failed", cause: e },
            );
        }
    }

    private onWorkerMessage(worker: Worker, event: MessageEvent): void {
        const data = event.data as WorkerReply | undefined;
        if (!data || typeof data !== "object") return;
        if ("kind" in data && data.kind === "opStarted") {
            const entry = this.pending.get(data.id);
            if (entry?.timing && entry.postedAt !== undefined) {
                entry.timing.queueMs = (entry.timing.queueMs ?? 0) + Math.max(0, data.startedAt - entry.postedAt);
                entry.timing.active = { phase: "running", since: data.startedAt };
                if (entry.argsWithBytes && data.resident) entry.timing.residentDocument = "reused";
            }
            return;
        }

        // Log messages are out-of-band — branch first, do not consume `pending`.
        if ((data as WorkerLogMessage).kind === "log") {
            const log = data as WorkerLogMessage;
            const level = log.level === "error" ? 1 : log.level === "warn" ? 2 : 3;
            getConfig().log(log.msg, level);
            return;
        }

        const lifecycle = data as WorkerLifecycleMessage;
        if (lifecycle.kind === "ready") {
            this.postConfigure(worker, "worker ready");
            return;
        }
        if (lifecycle.kind === "messageerror") {
            // The worker could not deserialize a message. Before configure,
            // that is the compiled WASM: resend configure without it.
            const startup = this.startup;
            if (startup?.worker === worker && !startup.configured && startup.compiledWasm) {
                this.disableCompiledWasm("worker could not receive the compiled modules");
                startup.compiledWasm = null;
                this.postConfigure(worker, "worker messageerror");
            } else {
                getConfig().log(
                    `[MuPDFWorkerClient ${this.slotName}] worker could not deserialize a message`,
                    2,
                );
            }
            return;
        }
        if (lifecycle.kind === "configured") {
            const startup = this.startup;
            if (startup?.worker === worker) {
                // A worker can ack twice (early frame and the `ready` resend);
                // only the first ack decides the stat.
                if (!startup.configured) {
                    this.compiledWasmShared = startup.compiledWasm !== null
                        && lifecycle.compiledWasm === true;
                }
                // Nothing reads the modules after configure; drop this
                // reference so a long-lived worker does not pin them here.
                startup.compiledWasm = null;
                startup.resolve();
                // The worker completed its handshake — the slot is healthy
                // again, so clear the consecutive start-failure streak.
                this.consecutiveStartFailures = 0;
            }
            return;
        }

        const reply = data as WorkerSuccessReply | WorkerFailureReply;
        const entry = this.pending.get(reply.id);
        if (!entry) {
            getConfig().log(
                `[MuPDFWorkerClient ${this.slotName}] received reply for unknown id ${reply.id}`,
                2,
            );
            return;
        }
        const pdfBytes = entry.fatalCandidate?.bytes;
        if (pdfBytes && fixedPdfBuffers.has(pdfBytes.buffer)) {
            this.recordResidentPdf(worker, pdfBytes, reply.residentKey);
        }
        if (
            !reply.ok
            && reply.error?.name === DOCUMENT_NOT_RESIDENT_ERROR_NAME
            && entry.argsWithBytes
        ) {
            // The worker dropped the document since it last reported it
            // (TTL, eviction): resend the same op with its bytes. The entry
            // stays pending, so its lease, abort and accounting carry over.
            this.residentRefMissCount++;
            const args = entry.argsWithBytes;
            entry.argsWithBytes = undefined;
            if (entry.timing) {
                // Keep the first queue wait, excluding the miss and round trip
                // from the wait for the retry.
                entry.postedAt = Date.now();
                entry.timing.residentDocument = "miss";
                entry.timing.active = { phase: "worker_queue", since: entry.postedAt };
            }
            this.postOp(worker, { id: reply.id, op: entry.op, args, reportStart: !!entry.timing }, entry.reject);
            return;
        }
        this.deletePending(reply.id);
        if (entry.timing) {
            if (entry.argsWithBytes && reply.ok) entry.timing.residentDocument = "reused";
            // Older workers only report the start in their final reply.
            if (entry.timing.active?.phase !== "running" && typeof reply.startedAt === "number" && entry.postedAt !== undefined) {
                entry.timing.queueMs = Math.max(0, reply.startedAt - entry.postedAt);
            }
            delete entry.timing.active;
            if (typeof reply.opMs === "number") entry.timing.opMs = reply.opMs;
        }
        const proactiveRecycleReason = this.recordCompletedOperation(
            worker,
            entry,
            reply.heapBytes,
        );
        if (entry.timing && typeof reply.heapBytes === "number" && Number.isFinite(reply.heapBytes)) {
            entry.timing.heapBytes = reply.heapBytes;
            if (this.peakWorkerHeapBytes !== null) entry.timing.peakHeapBytes = this.peakWorkerHeapBytes;
        }

        if (reply.ok) {
            entry.resolve(reply.result);
        } else {
            const error = rehydrateError(reply.error);
            if (isUnconfiguredWorkerError(reply.error)) {
                entry.reject(this.markStale("worker received op before configure", { failure: "not_configured" }));
            } else if (isFatalWorkerError(reply.error)) {
                if (entry.fatalCandidate) {
                    this.rememberFatalOperation(
                        this.computeFatalOperationKey(entry.fatalCandidate),
                    );
                }
                this.markStale("fatal WASM error from worker", { failure: "worker_error" });
            } else if (isHeapExhaustionWorkerError(reply.error)) {
                this.markStale("MuPDF WASM heap exhaustion from worker", { failure: "worker_error" });
            }
            entry.reject(error);
        }

        if (proactiveRecycleReason && this.worker === worker) {
            this.requestProactiveRecycle(worker, proactiveRecycleReason);
        }
        this.armIdleTimer();
    }

    private pendingStartupFor(worker: Worker): Promise<void> | null {
        const startup = this.startup;
        if (!startup || startup.worker !== worker || startup.configured) {
            return null;
        }
        return startup.promise.then(() => {
            if (this.worker !== worker) {
                throw this.workerChanged(worker);
            }
        });
    }

    private workerChanged(worker: Worker): StaleWorkerError {
        return this.retiredFailures.get(worker) ?? new StaleWorkerError("configured worker changed");
    }

    /** Count failed starts and ask the host to prompt after repeated failures. */
    private recordStartFailure(error: WorkerSpawnError | StaleWorkerError, reason: string): void {
        if (this.disposed) return;
        this.consecutiveStartFailures++;
        if (!isConfigured()) return;
        try {
            const shown = getConfig().onWorkerStartFailure?.({
                slotName: this.slotName,
                consecutiveFailures: this.consecutiveStartFailures,
                reason,
            });
            if (typeof shown === "boolean") error.restartPromptShown ||= shown;
        } catch (e) {
            getConfig().log(
                `[MuPDFWorkerClient ${this.slotName}] onWorkerStartFailure hook threw: ${e}`,
                2,
            );
        }
    }

    /**
     * Mark the worker as stale: terminate it, reject all pending entries,
     * clear singleton state. Idempotent.
     */
    private markStale(
        reason: string,
        opts?: { startError?: boolean; proactive?: boolean; failure?: StaleReason; cause?: unknown },
    ): StaleWorkerError {
        this.clearIdleTimer();
        this.clearBusyLeaseWatchdog();
        this.clearProactiveRecycleTimer();
        const w = this.worker;
        this.worker = null;
        this.spawnedFromWindowInternal = null;
        const startup = this.startup;
        this.startup = null;

        // A "start-phase" failure is a worker that died before it ever completed
        // its configure handshake
        const startPhaseFailure =
            !!opts?.startError && !this.disposed && !!startup && !startup.configured;

        if (w) {
            try {
                w.terminate();
            } catch (_) {
                // best-effort
            }
        }

        const stale = new StaleWorkerError(
            `stale worker: ${reason}`,
            startup && !startup.configured ? "configure" : "operation",
            opts?.failure ?? "worker_changed",
            opts?.cause,
        );
        const pendingCount = this.pending.size;
        if (pendingCount > 0 || w) {
            // Log only when configured. markStale can be reached during
            // shutdown teardown after configure has been wiped. Proactive
            // retirement already emitted a detailed policy log above.
            if (isConfigured() && !opts?.proactive) {
                const cause = stale.exceptionName ? `, ${stale.exceptionName}` : "";
                getConfig().log(
                    `[MuPDFWorkerClient ${this.slotName}] markStale (${reason}${cause}); rejecting ${pendingCount} pending`,
                    2,
                );
            }
        }

        if (w) this.retiredFailures.set(w, stale);
        if (startup && startup.worker === w) {
            startup.reject(stale);
        }
        const pending = this.clearPending();
        for (const entry of pending) {
            entry.reject(stale);
        }
        this.resetCurrentWorkerRecycleState();

        // Surface a repeated inability to start the worker to the host (e.g. to
        // prompt the user to restart). Fired after state is cleared and pending
        // is rejected.
        if (startPhaseFailure) {
            this.recordStartFailure(stale, reason);
        }
        return stale;
    }

    /**
     * Send an RPC with a single recovery attempt for transient worker failures.
     */
    async call<T>(
        op: string,
        args: Record<string, unknown> = {},
        opts: { signal?: AbortSignal; timing?: WorkerCallTiming } = {},
    ): Promise<T> {
        const { timing } = opts;
        const calledAt = Date.now();
        if (timing) timing.active = { phase: "client_queue", since: calledAt };
        const admitted = () => {
            if (timing) {
                const now = Date.now();
                timing.clientQueueMs = now - calledAt;
                timing.active = { phase: "worker_start", since: now };
                admittedAt.set(timing, now);
            }
            return this.callAdmitted<T>(op, args, opts);
        };
        try {
            return await (this.workQueue ? this.workQueue.run(admitted, opts.signal) : admitted());
        } catch (error) {
            // A speculative spawn failure that recovers must never trigger a
            // restart prompt. Count only the final failure after recovery.
            if (error instanceof WorkerSpawnError) this.recordStartFailure(error, error.phase);
            // Shared extraction waiters may have used a different slot for page count.
            if (error instanceof StaleWorkerError || error instanceof WorkerSpawnError
                || (error instanceof Error && error.name === "WorkerQueueFullError")) {
                Object.assign(error, { slotName: this.slotName });
            }
            throw error;
        }
    }

    private async callAdmitted<T>(
        op: string,
        args: Record<string, unknown>,
        opts: { signal?: AbortSignal; timing?: WorkerCallTiming },
    ): Promise<T> {
        if (opts.signal?.aborted) {
            throw new WorkerAbortError();
        }
        this.dispatchCounts[op] = (this.dispatchCounts[op] ?? 0) + 1;
        getConfig().log(`[MuPDFWorkerClient ${this.slotName}] dispatch op=${op}`, 3);
        try {
            return await this.dispatch<T>(op, args, opts.signal, opts.timing);
        } catch (e) {
            if (this.disposed || !(e instanceof StaleWorkerError || (e instanceof WorkerSpawnError && e.retryable))) {
                throw e;
            }
            if (opts.signal?.aborted) throw new WorkerAbortError();
            if (e instanceof WorkerSpawnError) {
                await this.waitForSpawnRetry(opts.signal);
                if (opts.signal?.aborted) throw new WorkerAbortError();
                if (this.disposed) throw e;
                this.spawnRetryCount++;
            } else {
                this.retryCount++;
            }
            if (opts.timing) {
                opts.timing.active = { phase: "worker_start", since: Date.now() };
                delete opts.timing.queueMs;
                delete opts.timing.opMs;
                delete opts.timing.residentDocument;
            }
            getConfig().log(`[MuPDFWorkerClient ${this.slotName}] retry op=${op} after ${e.name}`, 2);
            try {
                return await this.dispatch<T>(op, args, opts.signal, opts.timing);
            } catch (last) {
                // The first attempt may have enqueued the prompt and the retry
                // been debounced. Never mutate a sibling's shared stale error.
                if (e.restartPromptShown && (last instanceof StaleWorkerError || last instanceof WorkerSpawnError)) {
                    const copy = last instanceof StaleWorkerError
                        ? new StaleWorkerError(last.message)
                        : new WorkerSpawnError(last.message);
                    throw Object.assign(copy, last, { restartPromptShown: true });
                }
                throw last;
            }
        }
    }

    private waitForSpawnRetry(signal?: AbortSignal): Promise<void> {
        return new Promise((resolve) => {
            const finish = () => {
                this.spawnRetryWaiters.delete(finish);
                signal?.removeEventListener("abort", finish);
                if (timer !== undefined) this.cancelTimer(timer);
                resolve();
            };
            this.spawnRetryWaiters.add(finish);
            signal?.addEventListener("abort", finish, { once: true });
            const timer = this.scheduleTimer(finish, SPAWN_RETRY_DELAY_MS);
            if (timer === undefined) finish();
        });
    }

    private dispatch<T>(
        op: string,
        args: Record<string, unknown>,
        signal?: AbortSignal,
        timing?: WorkerCallTiming,
    ): Promise<T> {
        this.reapOverdueWorker();
        if (signal?.aborted) {
            return Promise.reject(new WorkerAbortError());
        }
        const fatalCandidate = getFatalOperationCandidate(op, args);
        const fatalKey = fatalCandidate
            ? this.getCachedFatalOperationKey(fatalCandidate)
            : null;
        if (fatalKey && this.fatalOperationKeys.has(fatalKey)) {
            return Promise.reject(createKnownFatalWasmError());
        }
        const recycleBarrier = this.prepareForDataOperationDispatch(op, signal);
        if (recycleBarrier) {
            return recycleBarrier.then(() => this.dispatch<T>(op, args, signal, timing));
        }
        const worker = this.ensureWorker();
        const startup = this.pendingStartupFor(worker);
        if (startup || this.warmup?.worker === worker) {
            // Counted as a startup waiter while it waits for the configure
            // handshake and then for a running warm-up, so busy snapshots and
            // the busy lease see it.
            const waiterId = this.addStartupWaiter();
            const started = startup
                ? this.waitForStartup(worker, startup, signal)
                : Promise.resolve();
            return started.then(() => this.waitForWarmup(worker, signal)).then(
                () => {
                    const startedAt = this.deleteStartupWaiter(waiterId);
                    return this.dispatchConfigured<T>(
                        worker,
                        op,
                        args,
                        signal,
                        fatalCandidate,
                        startedAt ?? undefined,
                        timing,
                        startup !== null,
                    );
                },
                (error) => {
                    this.deleteStartupWaiter(waiterId);
                    throw error;
                },
            );
        }
        return this.dispatchConfigured<T>(
            worker,
            op,
            args,
            signal,
            fatalCandidate,
            undefined,
            timing,
            false,
        );
    }

    private waitForStartup(
        worker: Worker,
        startup: Promise<void>,
        signal?: AbortSignal,
    ): Promise<void> {
        if (signal?.aborted) {
            if (this.worker === worker) this.markStale("startup aborted by caller");
            return Promise.reject(new WorkerAbortError());
        }
        if (!signal) return startup;

        return new Promise<void>((resolve, reject) => {
            let settled = false;
            const cleanup = () => {
                signal.removeEventListener("abort", onAbort);
            };
            const settleResolve = () => {
                if (settled) return;
                settled = true;
                cleanup();
                if (signal.aborted) {
                    if (this.worker === worker) this.markStale("startup aborted by caller");
                    reject(new WorkerAbortError());
                    return;
                }
                resolve();
            };
            const settleReject = (reason: any) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(reason);
            };
            const onAbort = () => {
                if (settled) return;
                settled = true;
                cleanup();
                if (this.worker === worker) this.markStale("startup aborted by caller");
                reject(new WorkerAbortError());
            };

            signal.addEventListener("abort", onAbort, { once: true });
            if (signal.aborted) {
                onAbort();
                return;
            }
            startup.then(settleResolve, settleReject);
        });
    }

    private dispatchConfigured<T>(
        worker: Worker,
        op: string,
        args: Record<string, unknown>,
        signal: AbortSignal | undefined,
        fatalCandidate: FatalOperationCandidate | null,
        startedAt?: number,
        timing?: WorkerCallTiming,
        waitedForStartup = false,
    ): Promise<T> {
        if (signal?.aborted) {
            return Promise.reject(new WorkerAbortError());
        }
        if (this.worker !== worker) {
            return Promise.reject(this.workerChanged(worker));
        }
        const extractions = this.extractionDispatches.get(worker) ?? 0;
        if (timing) {
            timing.workerState = waitedForStartup
                ? "starting"
                : extractions > 0
                    ? "warm"
                    : this.warmedUp.has(worker) ? "warmed" : "first_extract";
        }
        if (EXTRACTION_OPS.has(op)) this.extractionDispatches.set(worker, extractions + 1);
        const id = this.nextId++;
        const pdfBytes = fatalCandidate?.bytes;
        const residentKey = pdfBytes ? this.residentKeyFor(worker, pdfBytes) : undefined;
        const sentArgs = residentKey ? { ...args, pdfData: { residentKey } } : args;
        if (residentKey) this.residentRefCount++;

        return new Promise<T>((resolve, reject) => {
            let settled = false;
            let onAbort: (() => void) | null = null;
            const cleanup = () => {
                if (onAbort && signal) {
                    signal.removeEventListener("abort", onAbort);
                    onAbort = null;
                }
            };
            const resolveWithCleanup = (value: T) => {
                if (settled) return;
                settled = true;
                cleanup();
                resolve(value);
            };
            const rejectWithCleanup = (reason: any) => {
                if (settled) return;
                settled = true;
                cleanup();
                reject(reason);
            };
            if (signal) {
                onAbort = () => {
                    if (!this.pending.has(id)) return;
                    this.deletePending(id);
                    rejectWithCleanup(new WorkerAbortError());
                    this.markStale("op aborted by caller");
                };
                signal.addEventListener("abort", onAbort, { once: true });
            }
            this.addPending(
                id,
                {
                    resolve: resolveWithCleanup,
                    reject: rejectWithCleanup,
                    op,
                    fatalCandidate: fatalCandidate ?? undefined,
                    timing,
                    argsWithBytes: residentKey ? args : undefined,
                },
                startedAt,
            );
            if (signal?.aborted) {
                this.deletePending(id);
                rejectWithCleanup(new WorkerAbortError());
                return;
            }
            this.clearIdleTimer();
            if (timing) {
                const postedAt = Date.now();
                const entry = this.pending.get(id);
                if (entry) entry.postedAt = postedAt;
                timing.startMs = postedAt - (admittedAt.get(timing) ?? postedAt);
                timing.active = { phase: "worker_queue", since: postedAt };
                if (!residentKey && EXTRACTION_OPS.has(op)) timing.residentDocument = "unused";
            }
            this.postOp(worker, { id, op, args: sentArgs, reportStart: !!timing }, rejectWithCleanup);
        });
    }

    /** Post a pending op; a failed post retires the worker and rejects the op. */
    private postOp(
        worker: Worker,
        message: { id: number; op: string; args: Record<string, unknown>; reportStart: boolean },
        reject: (reason: unknown) => void,
    ): void {
        try {
            worker.postMessage(message);
        } catch (e) {
            this.deletePending(message.id);
            reject(this.markStale("postMessage threw", { failure: "post_failed", cause: e }));
        }
    }

    /** The key `worker` holds `bytes` open under, if it reported one. */
    private residentKeyFor(worker: Worker, bytes: Uint8Array): string | undefined {
        return this.residentPdfs.get(worker)?.get(bytes.buffer)?.get(getPdfViewKey(bytes));
    }

    /** Record whether `worker` still holds `bytes` open after a reply. */
    private recordResidentPdf(
        worker: Worker,
        bytes: Uint8Array,
        key: string | undefined,
    ): void {
        const viewKey = getPdfViewKey(bytes);
        let buffers = this.residentPdfs.get(worker);
        if (key === undefined) {
            buffers?.get(bytes.buffer)?.delete(viewKey);
            return;
        }
        if (!buffers) {
            buffers = new WeakMap();
            this.residentPdfs.set(worker, buffers);
        }
        let views = buffers.get(bytes.buffer);
        if (!views) {
            views = new Map();
            buffers.set(bytes.buffer, views);
        }
        views.set(viewKey, key);
    }

    private getCachedFatalOperationKey(
        candidate: FatalOperationCandidate,
    ): string | null {
        let digest = getCachedPdfDigest(this.pdfDigestCache, candidate.bytes);
        if (!digest && this.fatalOperationPrefixCounts.has(candidate.prefix)) {
            digest = getOrComputePdfDigest(this.pdfDigestCache, candidate.bytes);
        }
        if (!digest) return null;
        return makeFatalOperationKey(candidate, digest);
    }

    private computeFatalOperationKey(
        candidate: FatalOperationCandidate,
    ): string {
        const digest = getOrComputePdfDigest(this.pdfDigestCache, candidate.bytes);
        return makeFatalOperationKey(candidate, digest);
    }

    /**
     * Get the page count of a PDF.
     *
     * Posts by copy (no transfer list) — current callers reuse `pdfData`
     * across multiple `BeaverExtractor` calls, so transferring would detach the
     * caller's buffer.
     */
    async getPageCount(
        pdfData: Uint8Array | ArrayBuffer,
        signal?: AbortSignal,
        timing?: WorkerCallTiming,
    ): Promise<number> {
        const bytes = toPdfBytes(pdfData);
        const result = await this.call<{ count: number }>("getPageCount", {
            pdfData: bytes,
        }, { signal, timing });
        return result.count;
    }

    /**
     * Get document-level metadata in a single doc-open.
     *
     * Returns page count, page labels, and cheap info-dict fields
     * (title, author, format, etc.). Page-label collection requires a
     * per-page load; the info-dict reads are essentially free.
     */
    async getMetadata(
        pdfData: Uint8Array | ArrayBuffer,
        signal?: AbortSignal,
    ): Promise<PDFMetadata> {
        const bytes = toPdfBytes(pdfData);
        return this.call<PDFMetadata>("getMetadata", { pdfData: bytes }, { signal });
    }

    /**
     * Extract one page with full per-character detail (quad + bbox).
     *
     * Single-page op — out-of-range `pageIndex` throws
     * `ExtractionError(PAGE_OUT_OF_RANGE)` (rehydrated by `rehydrateError`).
     */
    async extractRawPageDetailed(
        pdfData: Uint8Array | ArrayBuffer,
        pageIndex: number,
        options?: { includeImages?: boolean },
    ): Promise<RawPageDataDetailed> {
        const bytes = toPdfBytes(pdfData);
        return this.call<RawPageDataDetailed>("extractRawPageDetailed", {
            pdfData: bytes,
            pageIndex,
            includeImages: options?.includeImages,
        });
    }

    /**
     * Strict, fused render-pages variant for the agent images handler.
     *
     * Fuses page-count + page-labels + render in a single doc-open. Uses
     * the worker's strict resolvers — explicit-but-all-invalid `pageIndices`
     * (or out-of-range `pageRange`) throws `ExtractionError(PAGE_OUT_OF_RANGE)`
     * with the worker's known `pageCount` in the error payload.
     *
     * Image buffers are transferred from the worker.
     */
    async renderPages(
        pdfData: Uint8Array | ArrayBuffer,
        args?: {
            pageIndices?: number[];
            pageRange?: { startIndex: number; endIndex?: number; maxPages?: number };
            options?: PageImageOptions;
        },
        signal?: AbortSignal,
    ): Promise<{ pageCount: number; pageLabels: Record<number, string>; pages: PageImageResult[] }> {
        const bytes = toPdfBytes(pdfData);
        return this.call<{ pageCount: number; pageLabels: Record<number, string>; pages: PageImageResult[] }>(
            "renderPages",
            {
                pdfData: bytes,
                pageIndices: args?.pageIndices,
                pageRange: args?.pageRange,
                options: args?.options,
            },
            { signal },
        );
    }

    /**
     * Strict, fused extract variant for the agent pages handler.
     *
     * Combines page-count + page-labels + OCR check + extract in a single
     * doc-open. Uses the worker's strict resolvers — explicit-but-all-invalid
     * `pageIndices` (or out-of-range `pageRange`) throws
     * `ExtractionError(PAGE_OUT_OF_RANGE)` with the worker's known `pageCount`
     * in the error payload (rehydrated by `rehydrateError`).
     *
     * `mode === "structured"` enables sentence-level extraction. The result
     * is the same `InternalExtractionResult` shape; per-page sentence /
     * paragraph / column / line data lives on `InternalProcessedPage`. Pass the
     * splitter as a serializable `structured.splitterConfig` (the
     * facade does the `splitter`/`language` translation before crossing
     * the worker boundary).
     */
    async extract(
        pdfData: Uint8Array | ArrayBuffer,
        args?: {
            mode?: "markdown" | "structured";
            markdown?: { engine?: "block" | "paragraph" };
            structured?: {
                splitterConfig?: SentenceSplitterConfig;
                bboxPrecision?: number;
            };
            settings?: ExtractionSettings;
            paragraphSettings?: ParagraphDetectionSettings;
            pageIndices?: number[];
            pageRange?: { startIndex: number; endIndex?: number; maxPages?: number };
            /**
             * Cross-page analysis window for margin smart-removal and
             * the document-wide style profile. `0` (default) analyzes
             * only the requested target pages; `N>0` adds ±N neighbors
             * around each target; `Infinity` covers the whole doc.
             */
            analysisWindow?: number;
            /**
             * Attach the opt-in `diagnostics` block (settings, engine,
             * per-page timings) to the result. Default false.
             */
            includeDiagnostics?: boolean;
            /** PDF schema version to produce. Default: the current version. */
            schemaVersion?: string;
        },
        signal?: AbortSignal,
        timing?: WorkerCallTiming,
    ): Promise<BeaverExtractResult> {
        const bytes = toPdfBytes(pdfData);
        return this.call<BeaverExtractResult>("extract", {
            pdfData: bytes,
            mode: args?.mode,
            markdown: args?.markdown,
            structured: args?.structured,
            settings: args?.settings,
            paragraphSettings: args?.paragraphSettings,
            pageIndices: args?.pageIndices,
            pageRange: args?.pageRange,
            analysisWindow: args?.analysisWindow,
            includeDiagnostics: args?.includeDiagnostics,
            schemaVersion: args?.schemaVersion,
        }, { signal, timing });
    }

    async extractSerialized(
        pdfData: Uint8Array | ArrayBuffer,
        args?: Parameters<MuPDFWorkerClient["extract"]>[1],
        signal?: AbortSignal,
        timing?: WorkerCallTiming,
    ): Promise<SerializedBeaverExtractResult> {
        const bytes = toPdfBytes(pdfData);
        return this.call<SerializedBeaverExtractResult>("extractSerialized", {
            pdfData: bytes,
            mode: args?.mode,
            markdown: args?.markdown,
            structured: args?.structured,
            settings: args?.settings,
            paragraphSettings: args?.paragraphSettings,
            pageIndices: args?.pageIndices,
            pageRange: args?.pageRange,
            analysisWindow: args?.analysisWindow,
            includeDiagnostics: args?.includeDiagnostics,
            schemaVersion: args?.schemaVersion,
        }, { signal, timing });
    }

    async structuredExtractWithDebug(
        pdfData: Uint8Array | ArrayBuffer,
        args: {
            structured?: {
                splitterConfig?: SentenceSplitterConfig;
                bboxPrecision?: number;
            };
            settings?: ExtractionSettings;
            paragraphSettings?: ParagraphDetectionSettings;
            analysisWindow?: number;
            capturePages: number[];
            debugMode?: "triage" | "full";
            /** PDF schema version to produce. Default: the current version. */
            schemaVersion?: string;
        },
        signal?: AbortSignal,
    ): Promise<StructuredExtractWithDebugResult> {
        const bytes = toPdfBytes(pdfData);
        return this.call<StructuredExtractWithDebugResult>(
            "structuredExtractWithDebug",
            {
                pdfData: bytes,
                mode: "structured",
                structured: args.structured,
                settings: args.settings,
                paragraphSettings: args.paragraphSettings,
                analysisWindow: args.analysisWindow,
                capturePages: args.capturePages,
                debugMode: args.debugMode,
                schemaVersion: args.schemaVersion,
            },
            { signal },
        );
    }

    /**
     * Document-wide style + margin analysis without per-page extraction.
     *
     * Runs the EXACT shared analysis prefix `extract` runs (page count,
     * page labels, optional OCR check, JSON walk over the analysis
     * window, `buildPageAnalysisContext`). Returns the analysis context
     * extract would have passed to per-page processing
     * (`styleProfile`, `marginAnalysis`, `marginRemoval`) plus the
     * JSON-walked target pages.
     *
     * Output is byte-identical to the analysis context built by
     * `extract({ mode: "structured" })` for the same `settings` /
     * `pageIndices` / `analysisWindow`. Use this to inspect what the
     * production extract pipeline saw before per-page processing.
     *
     * **Map/Set boundary.** `result.analysis.styleProfile.styleCounts`,
     * `result.analysis.marginAnalysis.elements`,
     * `result.analysis.marginRemoval.removalsByPage`, and
     * `result.analysis.marginRemoval.textsToRemove` carry `Map`/`Set`
     * fields. `postMessage` preserves them via structured clone, but
     * `JSON.stringify` does NOT — flatten before writing HTTP responses.
     */
    async analyzeLayout(
        pdfData: Uint8Array | ArrayBuffer,
        args?: {
            settings?: ExtractionSettings;
            pageIndices?: number[];
            pageRange?: { startIndex: number; endIndex?: number; maxPages?: number };
            /** Same semantics as `extract({ analysisWindow })`. */
            analysisWindow?: number;
        },
    ): Promise<LayoutAnalysisResult> {
        const bytes = toPdfBytes(pdfData);
        return this.call<LayoutAnalysisResult>("analyzeLayout", {
            pdfData: bytes,
            settings: args?.settings,
            pageIndices: args?.pageIndices,
            pageRange: args?.pageRange,
            analysisWindow: args?.analysisWindow,
        });
    }

    /** Detailed OCR analysis. */
    async analyzeOCRNeeds(
        pdfData: Uint8Array | ArrayBuffer,
        options?: OCRDetectionOptions,
        signal?: AbortSignal,
    ): Promise<OCRDetectionResult> {
        const bytes = toPdfBytes(pdfData);
        return this.call<OCRDetectionResult>("analyzeOCRNeeds", {
            pdfData: bytes,
            options,
        }, { signal });
    }

    /**
     * Search + score within one round-trip.
     *
     * `args.maxPageCount` is a pre-flight gate, not a search option — it lives
     * outside `options` so the worker can short-circuit before running the
     * search. When provided and exceeded, the worker returns a flagged result
     * (`exceedsPageCountLimit: true`) the handler maps to `too_many_pages`.
     */
    async search(
        pdfData: Uint8Array | ArrayBuffer,
        query: string,
        options?: PDFSearchOptions,
        args?: { maxPageCount?: number },
        signal?: AbortSignal,
    ): Promise<PDFSearchResult> {
        const bytes = toPdfBytes(pdfData);
        return this.call<PDFSearchResult>("search", {
            pdfData: bytes,
            query,
            options,
            maxPageCount: args?.maxPageCount,
        }, { signal });
    }

    /** Force WASM init in the worker. Useful for tests and pre-warm. */
    async ping(): Promise<void> {
        await this.call<void>("__init", {});
    }

    /**
     * Test-only: snapshot of dispatch / spawn counters. Hosts can expose
     * this through a debug endpoint so manual-test runners can verify
     * fan-out without grepping logs.
     */
    getStats(): MuPDFWorkerStats {
        return {
            hasWorker: this.worker !== null,
            disposed: this.disposed,
            spawnCount: this.spawnCount,
            retryCount: this.retryCount,
            spawnRetryCount: this.spawnRetryCount,
            prewarmStatus: this.prewarmStatus,
            residentRefCount: this.residentRefCount,
            residentRefMissCount: this.residentRefMissCount,
            consecutiveStartFailures: this.consecutiveStartFailures,
            pendingCount: this.pending.size,
            queuedCount: this.workQueue?.queued ?? 0,
            nextId: this.nextId,
            dispatchCounts: { ...this.dispatchCounts },
            lastSpawnTime: this.lastSpawnTime,
            idleTimerArmed: this.idleTimerId !== undefined,
            workerHeapBytes: this.workerHeapBytes,
            peakWorkerHeapBytes: this.peakWorkerHeapBytes,
            completedDataOperationsSinceSpawn:
                this.completedDataOperationsSinceSpawn,
            recycleHeapThresholdBytes: this.recycleHeapThresholdBytes,
            recycleDataOperationThreshold:
                this.recycleIdleDataOperationThreshold
                ?? this.recycleDataOperationThreshold,
            recycleDataOperationHardLimit: this.recycleDataOperationThreshold,
            recycleIdleDelayMs: this.recycleIdleDelayMs,
            proactiveRecyclePending: this.proactiveRecycleReason !== null,
            proactiveRecycleCount: this.proactiveRecycleCount,
            lastProactiveRecycleReason: this.lastProactiveRecycleReason,
            lastProactiveRecycleTime: this.lastProactiveRecycleTime,
            lastProactiveRecycleHeapBytes: this.lastProactiveRecycleHeapBytes,
            lastProactiveRecycleDataOperations:
                this.lastProactiveRecycleDataOperations,
            idleRecycleCount: this.idleRecycleCount,
            standbySpawnCount: this.standbySpawnCount,
            compiledWasmShared: this.compiledWasmShared,
            warmupCount: this.warmupCount,
            warmedUp: this.worker !== null && this.warmedUp.has(this.worker),
            warmupInFlight: this.warmup !== null && this.warmup.worker === this.worker,
            leaseReapCount: this.leaseReapCount,
            lastLeaseReapTime: this.lastLeaseReapTime,
            lastLeaseReapOp: this.lastLeaseReapOp,
            lastLeaseReapAgeMs: this.lastLeaseReapAgeMs,
        };
    }

    /** Test-only: zero out cumulative counters. Does not touch the worker. */
    resetStats(): void {
        this.spawnCount = 0;
        this.retryCount = 0;
        this.spawnRetryCount = 0;
        this.residentRefCount = 0;
        this.residentRefMissCount = 0;
        this.consecutiveStartFailures = 0;
        this.dispatchCounts = {};
        this.lastSpawnTime = null;
        this.peakWorkerHeapBytes = this.workerHeapBytes;
        this.proactiveRecycleCount = 0;
        this.lastProactiveRecycleReason = null;
        this.lastProactiveRecycleTime = null;
        this.lastProactiveRecycleHeapBytes = null;
        this.lastProactiveRecycleDataOperations = null;
        this.idleRecycleCount = 0;
        this.standbySpawnCount = 0;
        this.warmupCount = 0;
        this.leaseReapCount = 0;
        this.lastLeaseReapTime = null;
        this.lastLeaseReapOp = null;
        this.lastLeaseReapAgeMs = null;
    }

    /**
     * Test-only: terminate the current worker as if it had died mid-flight.
     * Drives the same code path as a real stale-worker event so the next
     * `call()` either retries (live in-flight) or respawns on the next
     * dispatch.
     */
    markStaleForTest(reason = "test"): void {
        this.markStale(reason);
    }

    /**
     * Snapshot of the worker-side document cache. Returns null when there is
     * no live worker — this method NEVER spawns one, so reading stats from a
     * fresh client (or after `markStale`/`dispose`) is non-mutating.
     *
     * Stale-window detection: if the existing worker was spawned for a
     * different main window, mark it stale (so the next real op respawns
     * cleanly) and return null without RPCing into a doomed worker.
     *
     * Uses the uncounted dispatch path so introspection ops do not pollute
     * `dispatchCounts` (manual-test baselines depend on that).
     */
    async getCacheStats(): Promise<MuPDFWorkerCacheStats | null> {
        const worker = this.probeLiveWorker();
        if (!worker) return null;
        try {
            return await this.callUncounted<MuPDFWorkerCacheStats>(
                worker,
                "__cacheStats",
                {},
            );
        } catch (e) {
            getConfig().log(`[MuPDFWorkerClient ${this.slotName}] getCacheStats failed: ${e}`, 2);
            return null;
        }
    }

    /**
     * Test-only: clear the worker-side document cache. No-op when there is
     * no live worker. By default also resets the cache hit/miss/eviction
     * counters so live tests can assert exact values.
     *
     * Pass `{ resetCounters: false }` to keep counter history (useful when
     * the caller wants to inspect the running totals).
     */
    async clearWorkerCacheForTest(
        opts: { resetCounters?: boolean } = {},
    ): Promise<MuPDFWorkerCacheStats | null> {
        const worker = this.probeLiveWorker();
        if (!worker) return null;
        try {
            return await this.callUncounted<MuPDFWorkerCacheStats>(
                worker,
                "__cacheClear",
                { resetCounters: opts.resetCounters !== false },
            );
        } catch (e) {
            getConfig().log(
                `[MuPDFWorkerClient ${this.slotName}] clearWorkerCacheForTest failed: ${e}`,
                2,
            );
            return null;
        }
    }

    /**
     * Probe `this.worker` without spawning one. If the existing worker was
     * spawned for a different main window, mark it stale (so the next real
     * op respawns cleanly) and return null. Otherwise return the live
     * worker, or null when none exists.
     */
    private probeLiveWorker(): Worker | null {
        if (this.disposed) return null;
        const w = this.worker;
        if (!w) return null;
        const mainWindow = isConfigured() ? getConfig().getWorkerHost() : null;
        if (
            mainWindow &&
            this.spawnedFromWindowInternal &&
            this.spawnedFromWindowInternal !== mainWindow
        ) {
            this.markStale("stale window during introspection RPC");
            return null;
        }
        return w;
    }

    /**
     * Dispatch an introspection op against an already-validated worker
     * without incrementing `dispatchCounts` and without the stale-worker
     * retry that `call()` performs. Returns the worker's `result` payload.
     */
    private callUncounted<T>(
        worker: Worker,
        op: string,
        args: Record<string, unknown>,
    ): Promise<T> {
        const startup = this.pendingStartupFor(worker);
        if (startup) {
            return startup.then(() => this.callUncountedConfigured<T>(worker, op, args));
        }
        return this.callUncountedConfigured<T>(worker, op, args);
    }

    private callUncountedConfigured<T>(
        worker: Worker,
        op: string,
        args: Record<string, unknown>,
    ): Promise<T> {
        if (this.worker !== worker) {
            return Promise.reject(this.workerChanged(worker));
        }
        const id = this.nextId++;
        return new Promise<T>((resolve, reject) => {
            this.addPending(id, { resolve, reject, op });
            try {
                this.clearIdleTimer();
                worker.postMessage({ id, op, args });
            } catch (e) {
                this.deletePending(id);
                this.armIdleTimer();
                reject(
                    new Error(
                        `postMessage threw: ${e instanceof Error ? e.message : String(e)}`,
                    ),
                );
            }
        });
    }

    private rememberFatalOperation(key: string): void {
        if (this.fatalOperationKeys.has(key)) return;
        const prefix = getFatalOperationPrefixFromKey(key);
        this.fatalOperationKeys.add(key);
        this.fatalOperationEntries.push({ key, prefix });
        this.fatalOperationPrefixCounts.set(
            prefix,
            (this.fatalOperationPrefixCounts.get(prefix) ?? 0) + 1,
        );
        if (this.fatalOperationEntries.length > 128) {
            const oldest = this.fatalOperationEntries.shift();
            if (oldest) {
                this.fatalOperationKeys.delete(oldest.key);
                const count = this.fatalOperationPrefixCounts.get(oldest.prefix) ?? 0;
                if (count <= 1) {
                    this.fatalOperationPrefixCounts.delete(oldest.prefix);
                } else {
                    this.fatalOperationPrefixCounts.set(oldest.prefix, count - 1);
                }
            }
        }
    }

    dispose(): void {
        this.workQueue?.close();
        // Set BEFORE markStale so that any rejection that races with this
        // call (or runs synchronously inside it) sees the disposed flag and
        // refuses to retry / respawn.
        this.disposed = true;
        for (const finish of this.spawnRetryWaiters) finish();
        this.markStale("dispose");
        if (isConfigured()) {
            const slot = getConfig().workerClientSlots[this.slotName];
            if (slot.get() === this) {
                slot.set(undefined);
            }
        }
    }
}

function rehydrateError(payload: WorkerErrorPayload | undefined): Error {
    if (!payload) return new Error("Unknown worker error");
    if (payload.name === "ExtractionError" && payload.code) {
        // Worker replies keep optional extraction details in a JSON-friendly
        // payload shape; missing fields are valid for errors without details.
        const p = payload.payload;
        return new ExtractionError(
            payload.code as ExtractionErrorCode,
            payload.message ?? "",
            p?.ocrAnalysis,
            p?.pageLabels,
            p?.pageCount,
        );
    }
    return new Error(payload.message ?? "Unknown worker error");
}

/**
 * Return true for worker lifecycle or runtime-pressure failures that are worth
 * retrying. Document verdicts and caller cancellation are not transient.
 *
 * String checks complement `instanceof` because this module can be loaded by
 * more than one bundle, which gives exported classes distinct identities.
 */
export function isTransientWorkerError(error: unknown): boolean {
    if (error instanceof StaleWorkerError || error instanceof WorkerSpawnError) {
        return true;
    }
    if (
        error instanceof ExtractionError
        && error.code === ExtractionErrorCode.HEAP_EXHAUSTION
    ) {
        return true;
    }
    const name = (error as { name?: unknown } | null | undefined)?.name;
    if (name === "StaleWorkerError" || name === "WorkerSpawnError" || name === "WorkerQueueFullError") {
        return true;
    }
    const code = (error as { code?: unknown } | null | undefined)?.code;
    return name === "ExtractionError" && code === ExtractionErrorCode.HEAP_EXHAUSTION;
}

function isFatalWorkerError(payload: WorkerErrorPayload | undefined): boolean {
    return payload?.name === "ExtractionError"
        && payload.code === ExtractionErrorCode.WASM_ERROR;
}

function isHeapExhaustionWorkerError(payload: WorkerErrorPayload | undefined): boolean {
    return payload?.name === "ExtractionError"
        && payload.code === ExtractionErrorCode.HEAP_EXHAUSTION;
}

function isUnconfiguredWorkerError(payload: WorkerErrorPayload | undefined): boolean {
    return payload?.name === "Error"
        && payload.message === "MuPDF worker received op before configure message";
}

function createKnownFatalWasmError(): ExtractionError {
    return new ExtractionError(
        ExtractionErrorCode.WASM_ERROR,
        "This PDF previously crashed the MuPDF WASM parser and cannot be processed.",
    );
}

function getFatalOperationCandidate(
    op: string,
    args: Record<string, unknown>,
): FatalOperationCandidate | null {
    const bytes = getPdfBytes(args.pdfData);
    if (!bytes) return null;
    const argsSignature = stableStringifyWithoutPdfData(args);
    return {
        op,
        bytes,
        argsSignature,
        prefix: makeFatalOperationPrefix(op, bytes.byteLength, argsSignature),
    };
}

function makeFatalOperationPrefix(
    op: string,
    byteLength: number,
    argsSignature: string,
): string {
    return `${op}:${byteLength}:${argsSignature}`;
}

function makeFatalOperationKey(
    candidate: FatalOperationCandidate,
    digest: string,
): string {
    return `${candidate.prefix}:${digest}`;
}

function getFatalOperationPrefixFromKey(key: string): string {
    const idx = key.lastIndexOf(":");
    return idx >= 0 ? key.slice(0, idx) : key;
}

/**
 * View `pdfData` as bytes without copying. Callers' arrays often come from
 * another realm (e.g. `IOUtils.read` results), where `instanceof Uint8Array`
 * is false and `new Uint8Array(typedArray)` would copy the whole file.
 */
function toPdfBytes(pdfData: Uint8Array | ArrayBuffer): Uint8Array {
    return ArrayBuffer.isView(pdfData) ? pdfData : new Uint8Array(pdfData);
}

function getPdfBytes(value: unknown): Uint8Array | null {
    if (value instanceof Uint8Array) return value;
    if (ArrayBuffer.isView(value)) {
        return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    }
    if (Object.prototype.toString.call(value) === "[object ArrayBuffer]") {
        return new Uint8Array(value as ArrayBuffer);
    }
    return null;
}

function getCachedPdfDigest(
    cache: WeakMap<object, Map<string, string>>,
    bytes: Uint8Array,
): string | null {
    const bufferKey = bytes.buffer as object;
    const viewKey = getPdfViewKey(bytes);
    return cache.get(bufferKey)?.get(viewKey) ?? null;
}

function getOrComputePdfDigest(
    cache: WeakMap<object, Map<string, string>>,
    bytes: Uint8Array,
): string {
    const bufferKey = bytes.buffer as object;
    const viewKey = getPdfViewKey(bytes);
    let digests = cache.get(bufferKey);
    if (!digests) {
        digests = new Map();
        cache.set(bufferKey, digests);
    }
    const cached = digests.get(viewKey);
    if (cached) return cached;
    const digest = hashBytes(bytes);
    digests.set(viewKey, digest);
    return digest;
}

function getPdfViewKey(bytes: Uint8Array): string {
    return `${bytes.byteOffset}:${bytes.byteLength}`;
}

function hashBytes(bytes: Uint8Array): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) {
        hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
    }
    const hex = hash.toString(16);
    return "00000000".slice(hex.length) + hex;
}

function stableStringifyWithoutPdfData(args: Record<string, unknown>): string {
    const filtered: Record<string, unknown> = {};
    for (const key of Object.keys(args)) {
        if (key !== "pdfData") {
            filtered[key] = args[key];
        }
    }
    return stableStringify(filtered);
}

function stableStringify(value: unknown): string {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    if (typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) {
        return `[${value.map((v) => stableStringify(v)).join(",")}]`;
    }
    if (ArrayBuffer.isView(value)) {
        return `"${value.constructor.name}:${value.byteLength}"`;
    }
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
    return `{${entries.join(",")}}`;
}

/**
 * Get (or lazily spawn) the cross-bundle MuPDFWorkerClient for `name`. The
 * actual storage location lives in `getConfig().workerClientSlots[name]` —
 * the host wires each slot to a shared global so every bundle resolves to
 * the same client instance per name. Defaults to `"hot"` so existing call
 * sites stay valid.
 */
export function getMuPDFWorkerClient(
    name: PDFWorkerSlotName = "hot",
): MuPDFWorkerClient {
    const slot = getConfig().workerClientSlots[name];
    const existing = slot.get() as MuPDFWorkerClient | undefined;
    if (existing) {
        // Self-heal: a client whose creating window is gone (close-then-
        // reopen keeps the shared slot alive) still drives workers, but its
        // dead-realm timers make every watchdog inert. Replace it. An
        // instance from a build without creator-realm tracking cannot
        // prove its realm is alive, so it is replaced once too; a nuked
        // proxy (property access throws) counts as dead.
        if (isLiveTrackedWorkerClient(existing)) return existing;
        getConfig().log(
            `[MuPDFWorkerClient ${name}] creating window is gone; replacing stale client`,
            2,
        );
        try {
            existing.dispose();
        } catch {
            // best-effort — never let a dead-realm client block replacement
        }
        slot.set(undefined);
    }
    const client = (getConfig().createClient?.(name) ?? new MuPDFWorkerClient({ slotName: name })) as MuPDFWorkerClient;
    slot.set(client);
    return client;
}

/**
 * Read the existing live, creator-realm-tracked client in `name`'s slot
 * without spawning. Returns `null` when the slot is empty, stale, untracked,
 * or the package isn't configured. Used by introspection paths (dev stats,
 * cooperative throttle) that must not pollute the slot just to peek.
 */
export function getExistingMuPDFWorkerClient(
    name: PDFWorkerSlotName = "hot",
): MuPDFWorkerClient | null {
    if (!isConfigured()) return null;
    const slot = getConfig().workerClientSlots[name];
    const existing = slot.get() as MuPDFWorkerClient | undefined;
    return isLiveTrackedWorkerClient(existing) ? existing! : null;
}

/**
 * A shared slot may outlive the window/bundle that populated it. Only expose
 * clients that support creator-realm tracking and can prove that realm is
 * still alive. Keep every cross-bundle property access inside the guard: a
 * nuked wrapper can throw even for feature detection.
 */
function isLiveTrackedWorkerClient(
    existing: MuPDFWorkerClient | undefined,
): boolean {
    if (!existing) return false;
    try {
        return (
            "isCreatorRealmDead" in (existing as object)
            && existing.isCreatorRealmDead === false
        );
    } catch {
        return false;
    }
}

/**
 * Dispose the MuPDFWorkerClient for the given slot, or both when `name`
 * is omitted. Safe to call multiple times.
 *
 * Early-returns when the package was never configured (e.g. error paths
 * during shutdown that run before `configurePDF` ever fired). The async
 * signature lets callers `await` it uniformly with other shutdown steps,
 * even though the underlying `worker.terminate()` is synchronous.
 */
export async function disposeMuPDFWorker(
    name?: PDFWorkerSlotName,
    options?: { force?: boolean },
): Promise<void> {
    if (!isConfigured()) return;
    const slots = getConfig().workerClientSlots;
    const targets: PDFWorkerSlotName[] =
        name === undefined ? ["hot", "background"] : [name];
    for (const slotName of targets) {
        const existing = slots[slotName].get() as
            | MuPDFWorkerClient
            | undefined;
        if (existing) existing.dispose();
        // dispose() only nulls the slot when it still holds *this* client;
        // force-clear ignores that guard for the no-respawn shutdown case.
        if (options?.force) slots[slotName].set(undefined);
    }
}
