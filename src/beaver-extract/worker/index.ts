/**
 * MuPDF WASM module worker entry point.
 *
 * IMPORTANT: do NOT import from `../index` (the barrel). It re-exports
 * `MuPDFWorkerClient` (and the `BeaverExtractor` facade that wraps it), which
 * is the *main-thread* worker proxy: it calls `new Worker(...)` against
 * URLs supplied by `getConfig()` and would try to spawn a worker from
 * inside this worker. Worker code imports analyzers and types directly:
 *   import { StyleAnalyzer } from "../StyleAnalyzer";
 *   import type { RawPageData, InternalExtractionResult } from "@beaver/agent-core/extract/types";
 *
 * Built as a separate worker bundle by the host's build system.
 *
 * Configure handshake: an eager `configure` frame posted right after spawn
 * can be lost during module-worker startup, so this worker does not rely on
 * it alone. Once its `onmessage` handler is installed, the worker posts a
 * `ready` message; the main-thread client (`MuPDFWorkerClient`) responds with
 * a `configure` frame, and the worker acks it with `configured` after
 * `setWorkerUrls`. The client holds all ops until that `configured` ack, so
 * `getWorkerUrls()` is always populated by the time an op runs. The
 * `isWorkerConfigured()` guard below stays as a last-resort safety net — a
 * pre-configure op there yields a structured failure the client retries on a
 * fresh worker.
 */

import {
    clearAllCachedDocs,
    DocumentNotResidentError,
    getCacheStats,
    residentKeyOf,
    sweepExpiredEntries,
} from "./docCache";
import { enqueue } from "./opQueue";
import { ensureApi } from "./wasmInit";
import { getCachedLibMuPdf } from "./apiCache";
import {
    getWorkerCompiledWasm,
    isWorkerConfigured,
    setWorkerCompiledWasm,
    setWorkerUrls,
    type WorkerUrls,
} from "./config";
import { setPDFLogger } from "../logging";
import { ERROR_CODES, postLog } from "./errors";
import { isFatalWasmError, isHeapExhaustionError } from "../wasmFatal";

// Route analyzer-module logs through the existing `postLog` channel so the
// main-thread `MuPDFWorkerClient` forwards them to the host-configured
// `PDFConfig.log` sink. Installed eagerly at module load — the main-thread
// onmessage handler is the only thing in this file that depends on the
// worker `configure` frame; analyzer logs work as soon as ops start running.
setPDFLogger((msg, level) => {
    postLog(level === 1 ? "error" : level === 2 ? "warn" : "info", msg);
});
import {
    opAnalyzeLayout,
    opAnalyzeOCRNeeds,
    opExtract,
    opExtractSerialized,
    opExtractRawPageDetailed,
    opGetMetadata,
    opGetPageCount,
    opRenderPages,
    opSearch,
    opStructuredExtractWithDebug,
    opWarmup,
    type OpReply,
} from "./ops";
import { requireWorkerSelf } from "./workerScope";

// Worker-context guard: this file is the worker bundle entry, so `self`
// must exist. `requireWorkerSelf()` throws fast if it doesn't, surfacing
// any accidental Node-side import as a clear error rather than a silent
// `ReferenceError` later.
const workerSelf = requireWorkerSelf();

// ---------------------------------------------------------------------------
// Dispatcher — returns { result, transfer? }. The onmessage success branch
// pulls `transfer` out and forwards it to postMessage so per-op transfer
// lists are declared at the op site (not centrally).
// ---------------------------------------------------------------------------
async function dispatch(op: string, args: Record<string, unknown> | undefined): Promise<OpReply> {
    const a = args || {};
    // Sweep expired idle docs at the top of every queued turn (defense in
    // depth — the cache's TTL timer also enqueues a sweep, this just makes
    // sure no expired doc is ever reused even if a real op landed first).
    sweepExpiredEntries();
    switch (op) {
        case "__init":
            await ensureApi();
            return { result: {} };
        case "__warmup":
            return await opWarmup(a as Parameters<typeof opWarmup>[0]);
        case "__cacheStats":
            return { result: getCacheStats() };
        case "__cacheClear": {
            const resetCounters = a.resetCounters !== false;
            clearAllCachedDocs(resetCounters);
            return { result: getCacheStats() };
        }
        case "getPageCount":
            return await opGetPageCount(a as Parameters<typeof opGetPageCount>[0]);
        case "getMetadata":
            return await opGetMetadata(a as Parameters<typeof opGetMetadata>[0]);
        case "extractRawPageDetailed":
            return await opExtractRawPageDetailed(a as Parameters<typeof opExtractRawPageDetailed>[0]);
        case "renderPages":
            return await opRenderPages(a as Parameters<typeof opRenderPages>[0]);
        // orchestration ops
        case "extract":
            return await opExtract(a as Parameters<typeof opExtract>[0]);
        case "extractSerialized":
            return await opExtractSerialized(
                a as Parameters<typeof opExtractSerialized>[0],
            );
        case "structuredExtractWithDebug":
            return await opStructuredExtractWithDebug(
                a as Parameters<typeof opStructuredExtractWithDebug>[0],
            );
        case "analyzeOCRNeeds":
            return await opAnalyzeOCRNeeds(a as Parameters<typeof opAnalyzeOCRNeeds>[0]);
        case "search":
            return await opSearch(a as Parameters<typeof opSearch>[0]);
        case "analyzeLayout":
            return await opAnalyzeLayout(a as Parameters<typeof opAnalyzeLayout>[0]);
        default:
            throw new Error(`Unknown op: ${op}`);
    }
}

interface IncomingOpMessage {
    id?: number;
    op?: string;
    args?: Record<string, unknown>;
    reportStart?: boolean;
}

interface IncomingConfigureMessage {
    kind: "configure";
    urls: WorkerUrls;
    /** Precompiled WASM modules shared by the host (optional). */
    compiledWasm?: unknown;
}

type IncomingMessage = IncomingOpMessage | IncomingConfigureMessage;

/**
 * Current MuPDF linear-memory size after an operation. This is the WASM
 * high-water allocation (free-list capacity included), not live document
 * bytes. Reading the typed-array length is O(1) and does not initialize WASM.
 */
function currentHeapBytes(): number | null {
    return getCachedLibMuPdf()?.HEAPU8.byteLength ?? null;
}

interface ExtractionErrorLike {
    name?: string;
    code?: string;
    message?: string;
    payload?: unknown;
}

workerSelf.onmessage = (event: MessageEvent) => {
    const data = event.data as IncomingMessage | null;
    if (!data || typeof data !== "object") return;

    // Configure frame — first message posted by MuPDFWorkerClient.ensureWorker
    // immediately after spawn. No reply.
    if ((data as IncomingConfigureMessage).kind === "configure") {
        const cfg = data as IncomingConfigureMessage;
        if (cfg.urls && typeof cfg.urls === "object") {
            setWorkerUrls(cfg.urls);
            setWorkerCompiledWasm(cfg.compiledWasm);
            // Report whether usable modules arrived, so the client's stats
            // reflect what the worker will instantiate.
            workerSelf.postMessage({
                kind: "configured",
                compiledWasm: getWorkerCompiledWasm().mupdf !== undefined,
            });
        }
        return;
    }

    const { id, op, args, reportStart } = data as IncomingOpMessage;
    if (typeof id !== "number" || typeof op !== "string") {
        return;
    }

    // Fail-fast: every op (including the doc-cache RPCs `__cacheStats` /
    // `__cacheClear` which never touch WASM URLs) requires a prior
    // configure frame. Without this guard those two would silently run
    // pre-config, weakening the configure-before-op contract.
    if (!isWorkerConfigured()) {
        workerSelf.postMessage({
            id,
            ok: false,
            error: {
                name: "Error",
                message:
                    "MuPDF worker received op before configure message",
            },
        });
        return;
    }

    // Replies report when the op started (epoch ms, comparable with the
    // client's clock) and how long it ran, so the client can tell waiting from
    // work (`WorkerCallTiming`). Waiting is measured on the client: a message
    // reaches this handler only after the previous synchronous op returns.
    enqueue(async () => {
        const startedAtEpoch = Date.now();
        // A cancelled synchronous op never sends its final timing reply.
        if (reportStart) {
            workerSelf.postMessage({
                kind: "opStarted", id, startedAt: startedAtEpoch,
                resident: residentKeyOf(args?.pdfData) !== undefined,
            });
        }
        const startedAt = performance.now();
        const timing = () => ({ startedAt: startedAtEpoch, opMs: performance.now() - startedAt });
        // Reported on every reply so the client knows whether it may refer to
        // this op's PDF by key next time (see `residentKeyOf`).
        const resident = () => ({ residentKey: residentKeyOf(args?.pdfData) });
        try {
            const { result, transfer } = await dispatch(op, args);
            workerSelf.postMessage(
                { id, ok: true, result, heapBytes: currentHeapBytes(), ...timing(), ...resident() },
                transfer || [],
            );
        } catch (e: unknown) {
            let error;
            const err = e as ExtractionErrorLike;
            if (err && typeof err === "object" && err.name === "ExtractionError") {
                error = {
                    name: "ExtractionError",
                    code: err.code,
                    message: err.message,
                    payload: err.payload,
                };
            } else if (e instanceof DocumentNotResidentError) {
                error = { name: e.name, message: e.message };
            } else {
                const message = e instanceof Error ? e.message : String(e);
                error = { name: "Error", message };
            }
            if (isFatalWasmError(e)) {
                error = {
                    name: "ExtractionError",
                    code: ERROR_CODES.WASM_ERROR,
                    message:
                        "This PDF crashed the MuPDF WASM parser and cannot be processed.",
                };
            }
            if (isHeapExhaustionError(e)) {
                clearAllCachedDocs(false);
                error = {
                    name: "ExtractionError",
                    code: ERROR_CODES.HEAP_EXHAUSTION,
                    message:
                        "MuPDF exhausted its WASM heap while processing this PDF. The worker will be restarted before the next operation.",
                };
            }
            workerSelf.postMessage({
                id,
                ok: false,
                error,
                heapBytes: currentHeapBytes(),
                ...timing(),
                ...resident(),
            });
        }
    });
};

// A message that cannot be deserialized here (for example a configure frame
// whose compiled WASM modules this platform cannot receive) never reaches
// `onmessage`. Report it so the client can resend configure without them.
workerSelf.onmessageerror = () => {
    workerSelf.postMessage({ kind: "messageerror" });
};

workerSelf.postMessage({ kind: "ready" });
