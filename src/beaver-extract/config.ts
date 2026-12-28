/**
 * PDF package configuration.
 *
 * Module-scope config that lets the package run without referencing the
 * host application or its runtime globals. The host calls `configurePDF()`
 * once during startup with all the URLs, accessors, and sinks the package
 * needs.
 *
 * If the host loads this package into more than one bundle (e.g. a separate
 * main-thread bundle and UI bundle), each bundle has its own copy of this
 * module and must be configured independently. The cross-bundle
 * `MuPDFWorkerClient` instances are shared via the per-name slots in
 * `workerClientSlots` (which the host implements over shared globals).
 */

import { setPDFLogger } from "./logging";

/** Logger sink shape — `(msg, level)` where `level` follows the
 * 1=error / 2=warn / 3=info convention this package emits. */
export type PDFLogSink = (msg: string, level: number) => void;

/**
 * Cross-bundle slot accessor for a `MuPDFWorkerClient` instance. The
 * package never sees the underlying storage (typically a property on a
 * shared global like `Zotero`).
 */
export interface PDFWorkerClientSlot {
    get(): unknown | undefined;
    set(client: unknown | undefined): void;
}

/** Logical name for a worker slot. */
export type PDFWorkerSlotName = "hot" | "background";

/**
 * Timer functions used for the package's internal watchdogs (idle reap,
 * busy-age lease, configure-handshake timeout, recycle scheduling).
 *
 * When the host embeds this package in a window-scoped bundle, bare
 * `setTimeout` binds timers to that window's lifetime. A shared client
 * instance can outlive its creating window (the cross-bundle slots live on
 * a host global), and timers armed via a closed window's `setTimeout`
 * silently never fire — leaving every watchdog inert while the client
 * otherwise keeps working. Hosts should supply timer functions whose
 * lifetime matches the application, not a window (in Firefox-based hosts:
 * `resource://gre/modules/Timer.sys.mjs`).
 */
export interface PDFTimerFunctions {
    /**
     * Must return a handle other than `undefined` (the package reserves
     * `undefined` as its "not armed" sentinel; an `undefined` return is
     * normalized to `null`).
     */
    setTimeout: (callback: () => void, delayMs: number) => unknown;
    clearTimeout: (id: unknown) => void;
}

/**
 * Per-name slots — separate WASM heaps so user-facing agent work
 * (`hot`) is not contended by long-running background extraction
 * (`background`).
 */
export interface PDFWorkerClientSlots {
    hot: PDFWorkerClientSlot;
    background: PDFWorkerClientSlot;
}

/**
 * Context for a worker start-phase failure (see `PDFConfig.onWorkerStartFailure`).
 * `consecutiveFailures` counts start failures since the last successful worker
 * handshake for this slot — the host thresholds/debounces on it.
 */
export interface WorkerStartFailureInfo {
    slotName: PDFWorkerSlotName;
    consecutiveFailures: number;
    reason: string;
}

/** Worker-side URLs sent to the worker as the first message after spawn. */
export interface PDFWorkerUrls {
    mupdfWasmFactoryUrl: string;
    mupdfWasmBinaryUrl: string;
    sentencexWasmFactoryUrl: string;
    sentencexWasmBinaryUrl: string;
}

/**
 * WASM modules compiled once by the host and shared with every worker it
 * spawns. A worker instantiates these instead of loading and compiling the
 * binaries itself; the compiled code is shared, not copied.
 */
export interface PDFCompiledWasm {
    mupdf: WebAssembly.Module;
    sentencex?: WebAssembly.Module;
}

export interface PDFConfig {
    /** URL passed to `new Worker(url, { type: "module" })`. */
    workerUrl: string;
    /** Returns the host window from which the Worker is constructed. */
    getWorkerHost: () => Window | null;
    /** Optional instance-owned worker and client factories. */
    /** Enable bounded serial admission for this host. */
    maxQueuedOperations?: number;
    createWorker?: (url: string) => Worker;
    createClient?: (name: PDFWorkerSlotName) => unknown;
    /** Per-name cross-bundle slot accessors. */
    workerClientSlots: PDFWorkerClientSlots;
    /** Logger sink (see `PDFLogSink`). */
    log: PDFLogSink;

    /** Returns whether a restart notice was enqueued, when known. */
    onWorkerStartFailure?: (info: WorkerStartFailureInfo) => boolean | void;

    /**
     * Optional realm-independent timers for internal watchdogs (see
     * `PDFTimerFunctions`). Defaults to the module realm's globals, which
     * is only safe when the module realm cannot outlive its timers (Node,
     * tests).
     */
    timers?: PDFTimerFunctions;

    /** URLs forwarded to the worker via the configure message. */
    worker: PDFWorkerUrls;

    /**
     * Optional source of precompiled WASM modules (see `PDFCompiledWasm`),
     * asked on every spawn, so it should cache. Return null (or resolve to
     * null) when unavailable: the worker then loads the binaries from
     * `worker` itself.
     */
    getCompiledWasm?: (
        urls: PDFWorkerUrls,
    ) => PDFCompiledWasm | null | Promise<PDFCompiledWasm | null>;
}

let _config: PDFConfig | null = null;

/**
 * Install the package configuration. Idempotent — a later call replaces
 * the prior config. Hosts may call this more than once (e.g. on app
 * startup and again on window reload) without ill effect.
 *
 * Also installs the analyzer-module log sink (see `./logging.ts`) so
 * opt-in analyzer logs land in the host-configured destination.
 */
export function configurePDF(cfg: PDFConfig): void {
    _config = cfg;
    setPDFLogger((msg, level) => cfg.log(msg, level));
}

/**
 * Read the current config. Throws if `configurePDF()` has not run — the
 * package is unusable without it.
 */
export function getConfig(): PDFConfig {
    if (!_config) {
        throw new Error(
            "PDF package not configured: call configurePDF() before any PDF op.",
        );
    }
    return _config;
}

/**
 * Whether `configurePDF()` has been called. Disposal paths use this to
 * silently skip work when the package was never configured (e.g. error
 * paths during shutdown).
 */
export function isConfigured(): boolean {
    return _config !== null;
}
