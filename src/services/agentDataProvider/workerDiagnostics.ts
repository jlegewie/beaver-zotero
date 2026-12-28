/**
 * Worker health snapshots for PDF timeouts and worker failures.
 *
 * The backend cannot see plugin logs in production; attaching a compact
 * snapshot of the serving worker slot to error responses lets a
 * backend trace distinguish a wedged worker (lease reap, respawn churn)
 * from a merely slow operation.
 */
import {
    getExistingMuPDFWorkerClient,
    type PDFWorkerSlotName,
} from '../../beaver-extract';
import { isGeckoErrorCode, isWorkerExceptionName } from '../../beaver-extract/workerFailure';
import type { WSWorkerDiagnostics } from '@beaver/agent-core/protocol/agentProtocol';

// The low-level RPC accepts arbitrary operation names. Only built-in names
// belong on the wire.
const workerOperations = new Set([
    'startup', '__warmup', '__init', '__cacheStats', '__cacheClear', 'getPageCount', 'getMetadata',
    'extractRawPageDetailed', 'renderPages', 'extract', 'extractSerialized', 'structuredExtractWithDebug',
    'analyzeLayout', 'analyzeOCRNeeds', 'search',
]);

/**
 * Collect a compact health snapshot of a PDF worker slot. Returns null when
 * the slot has never spawned a client. Never throws — diagnostics must not
 * break the error path they annotate.
 *
 * @param leaseReaped whether the failure being reported was produced by the
 *   busy-lease watchdog (callers classify via `isWorkerDeadlineError`).
 */
export function collectWorkerDiagnostics(
    slot: PDFWorkerSlotName,
    leaseReaped: boolean,
): WSWorkerDiagnostics | null {
    try {
        const client = getExistingMuPDFWorkerClient(slot);
        if (!client) return null;
        const stats = client.getStats();
        const oldestStartedAt = client.oldestInFlightStartedAt;
        const op = stats.lastLeaseReapOp;
        return {
            slot,
            lease_reaped: leaseReaped,
            lease_reap_count: stats.leaseReapCount,
            last_lease_reap_op: op && workerOperations.has(op) ? op : null,
            last_lease_reap_age_ms: stats.lastLeaseReapAgeMs,
            spawn_count: stats.spawnCount,
            retry_count: stats.retryCount,
            spawn_retry_count: stats.spawnRetryCount,
            prewarm_status: stats.prewarmStatus,
            consecutive_start_failures: stats.consecutiveStartFailures,
            has_worker: stats.hasWorker,
            in_flight: client.inFlight,
            oldest_in_flight_age_ms:
                oldestStartedAt === 0 ? null : Date.now() - oldestStartedAt,
        };
    } catch {
        return null;
    }
}

/** Snapshot only the failing operation, including when a cache waiter
 * received a failure from another request's extraction. */
export function collectWorkerFailureDiagnostics(
    error: unknown,
    routedSlot?: PDFWorkerSlotName,
): WSWorkerDiagnostics | undefined {
    try {
        const failure = error as {
            name: string;
            slotName?: string;
            phase?: string;
            reason?: string;
            exceptionName?: string;
            exceptionResult?: number;
            restartPromptShown?: boolean;
        };
        const slot = failure.slotName === 'hot' || failure.slotName === 'background'
            ? failure.slotName : routedSlot;
        if (!slot) return;
        const snapshot = collectWorkerDiagnostics(slot, false);
        if (!snapshot) return;
        if (failure.name === 'WorkerQueueFullError') {
            return { ...snapshot, failure_kind: 'queue_full', failure_phase: 'queue', failure_reason: 'queue_full' };
        }
        const { phase, reason } = failure;
        if (failure.name === 'WorkerSpawnError') {
            snapshot.failure_kind = 'spawn';
            snapshot.failure_phase = phase === 'module_import' || phase === 'construction' ? phase : 'unknown';
            snapshot.failure_reason = phase === 'module_import' ? 'import_failed'
                : phase === 'construction' ? 'construction_failed' : 'unknown';
        } else {
            snapshot.failure_kind = 'stale';
            snapshot.failure_phase = phase === 'configure' || phase === 'operation' ? phase : 'unknown';
            switch (reason) {
                case 'worker_error': case 'message_error': case 'post_failed': case 'configure_timeout':
                case 'not_configured': case 'worker_changed':
                    snapshot.failure_reason = reason;
                    break;
                default:
                    snapshot.failure_reason = 'unknown';
            }
        }
        const name = failure.exceptionName;
        if (isWorkerExceptionName(name)) snapshot.exception_name = name;
        if (isGeckoErrorCode(failure.exceptionResult)) snapshot.exception_result = failure.exceptionResult;
        if (typeof failure.restartPromptShown === 'boolean') snapshot.restart_prompt_shown = failure.restartPromptShown;
        return snapshot;
    } catch {
        return undefined;
    }
}

/**
 * Attach a snapshot of the worker slot the request ran on (default hot) to a
 * timeout error response.
 *
 * Attaches only when the request actually entered the worker slot
 * (`workerDispatched`): a timeout during item lookup, file download, or a
 * non-PDF document path must not be labeled with unrelated concurrent worker
 * activity. Returns the response unchanged when the request never reached
 * the worker or no client exists.
 */
export function withWorkerDiagnostics<
    T extends { worker_diagnostics?: WSWorkerDiagnostics | null },
>(
    response: T,
    opts: { workerDispatched: boolean; leaseReaped: boolean; slot?: PDFWorkerSlotName },
): T {
    if (!opts.workerDispatched) return response;
    const diagnostics = collectWorkerDiagnostics(opts.slot ?? 'hot', opts.leaseReaped);
    return diagnostics ? { ...response, worker_diagnostics: diagnostics } : response;
}

/**
 * Tracks whether a request has posted work to the PDF worker. Handlers create
 * one per request, call `mark()` immediately before each worker dispatch, and
 * pass `.value` into `withWorkerDiagnostics` so a timeout during item lookup
 * or file download is not labeled with unrelated worker activity.
 */
export function createWorkerDispatchFlag(): { mark: () => void; readonly value: boolean } {
    let dispatched = false;
    return {
        mark: () => {
            dispatched = true;
        },
        get value() {
            return dispatched;
        },
    };
}
