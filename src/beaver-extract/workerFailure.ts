import type { PDFWorkerSlotName } from "./config";

// Keep data from other realms (including DOMExceptions) out of diagnostics
// unless the name is a known constant. Never inspect exception messages.
const transientSpawnErrors = new Set([
    "Error", "NetworkError", "NotReadableError", "InvalidStateError",
    "OperationError", "TimeoutError", "UnknownError", "QuotaExceededError",
]);
const exceptionNames = new Set([
    ...transientSpawnErrors,
    "AbortError", "DataCloneError", "DataError", "DOMException", "EvalError",
    "InvalidAccessError", "InvalidCharacterError", "NotAllowedError", "NotFoundError",
    "NotSupportedError", "RangeError", "ReferenceError", "SecurityError",
    "SyntaxError", "TypeError", "URIError",
]);

export function isWorkerExceptionName(name: unknown): name is string {
    return typeof name === "string" && exceptionNames.has(name);
}

function workerExceptionName(error: unknown): string | undefined {
    try {
        const name = (error as { name?: unknown } | null)?.name;
        return isWorkerExceptionName(name) ? name : undefined;
    } catch {
        return undefined;
    }
}

/** Gecko failure codes (nsresult) are 32-bit integers with the high bit set. */
export function isGeckoErrorCode(code: unknown): code is number {
    return Number.isInteger(code) && (code as number) >= 0x80000000 && (code as number) <= 0xffffffff;
}

function geckoErrorCode(error: unknown): number | undefined {
    try {
        const code = (error as { result?: unknown } | null)?.result;
        return isGeckoErrorCode(code) ? code : undefined;
    } catch {
        return undefined;
    }
}

export type StaleReason = "worker_error" | "message_error" | "post_failed"
    | "configure_timeout" | "not_configured" | "worker_changed" | "unknown";

/** A worker died or was replaced while an operation was waiting for it. */
export class StaleWorkerError extends Error {
    restartPromptShown?: boolean;
    slotName?: PDFWorkerSlotName;
    readonly exceptionName?: string;
    readonly exceptionResult?: number;

    constructor(
        message: string,
        readonly phase: "configure" | "operation" = "operation",
        readonly reason: StaleReason = "worker_changed",
        cause?: unknown,
    ) {
        super(message);
        this.name = "StaleWorkerError";
        this.exceptionName = workerExceptionName(cause);
        this.exceptionResult = geckoErrorCode(cause);
    }
}

/** The host failed synchronously before a worker could start configuring. */
export class WorkerSpawnError extends Error {
    restartPromptShown?: boolean;
    slotName?: PDFWorkerSlotName;
    readonly exceptionName?: string;
    readonly exceptionResult?: number;
    readonly retryable: boolean;

    constructor(
        message: string,
        readonly phase: "module_import" | "construction" = "construction",
        cause?: unknown,
    ) {
        super(message);
        this.name = "WorkerSpawnError";
        this.exceptionName = workerExceptionName(cause);
        this.exceptionResult = geckoErrorCode(cause);
        this.retryable = !!this.exceptionName && transientSpawnErrors.has(this.exceptionName);
    }
}
