/**
 * OCR on read: a read that finds a scan without a text layer starts OCR and
 * waits for it within a budget.
 *
 * It reuses the queue's OCR ticket and executor. The read queues (or joins) the
 * attachment's on-demand ticket and awaits the attachment's completion signal,
 * holding no MuPDF worker, MuPDF lane or queue slot while it waits. When the
 * budget runs out or the caller stops waiting, the job keeps running and a later
 * read finds the text in the cache or joins the same wait.
 *
 * Bundle-neutral: reaches the queue and the signals through `Zotero.Beaver`.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { JobOutcome } from '../backgroundQueue/jobExecutor';
import { createAbortController } from '../../utils/abortController';
import {
    OCR_READ_RESPONSE_RESERVE_MS,
    OCR_READ_WAIT_BUDGET_MS,
    OCR_SERVICE_UNAVAILABLE,
} from './constants';
import { hasOcrAccessFor, requestOcrTicket, type OcrTicketResult } from './enqueueOcr';
import type { OcrJobSettlement, OcrWaitResult } from './ocrCompletion';

/** What a read should do after asking for OCR of a scan. */
export interface ScanReadPreparation {
    /**
     * The OCR job settled: read the attachment again, which serves the OCR text
     * when it was prepared. `message` describes the scan if it is still unreadable.
     */
    reread: boolean;
    /**
     * Agent-facing OCR status of the scan when the read cannot return its
     * text, written to follow a sentence saying the file is a scan.
     */
    message: string;
    /**
     * OCR ran or is running for this scan, so `message` says more than the
     * reader's generic scan guidance. False when OCR could not start.
     */
    started: boolean;
}

const NO_ACCESS_MESSAGE = 'OCR is not available on this account, so its text cannot be read.';
const OUT_OF_SCOPE_MESSAGE = 'OCR is not available for this library.';

/** Status reason for a scan, for attachment listings that do not start OCR. */
export function scanStatusReason(): string {
    return `This PDF is a scan without a text layer. ${
        hasOcrAccessFor(true) ? 'Reading it starts OCR, which prepares its text.' : NO_ACCESS_MESSAGE}`;
}

/** Copy for a read whose OCR is running past the wait. */
export const SCAN_PREPARING_MESSAGE = 'OCR has started and is preparing its text; read it again in a minute.';

/** Copy for a read whose OCR job failed transiently. */
const SCAN_TEMPORARY_FAILURE_MESSAGE = 'OCR hit a temporary error; read it again later.';

/** Copy for a read that requested OCR without time to see the request accepted. */
export const SCAN_REQUESTED_MESSAGE =
    'OCR was requested for it; read it again in a minute for its text or the OCR result.';

const FAILURE_DESCRIPTIONS: [RegExp, string][] = [
    [/page_cap|page_limit|exceeds OCR limit/i, 'it has more pages than OCR accepts'],
    [/low_confidence/i, 'the recognized text was too unreliable to use'],
    [/encrypted/i, 'the PDF is encrypted'],
    [/not_pdf|invalid_pdf/i, 'the file is not a valid PDF'],
    [/ocr_no_text|no usable text/i, 'OCR found no text in it'],
    [/geometry/i, 'the recognized pages did not match the original'],
];

/** Agent-facing description of a recorded permanent OCR failure. */
export function describeOcrFailure(reason: string): string {
    const code = /^([a-z_]+):/.exec(reason)?.[1];
    for (const [pattern, description] of FAILURE_DESCRIPTIONS) {
        if (pattern.test(reason)) return code ? `${description} (${code})` : description;
    }
    return reason.length > 200 ? `${reason.slice(0, 200)}…` : reason;
}

function failedMessage(reason: string): string {
    return `OCR could not read it: ${describeOcrFailure(reason)}.`;
}

function endedMessage(reason: string): string {
    if (reason === 'ocr_disabled' || reason === OCR_SERVICE_UNAVAILABLE) {
        return 'OCR is temporarily unavailable; read it again later.';
    }
    return `OCR did not prepare its text (${reason}).`;
}

/** The completion a dispatcher outcome means for reads waiting on the job. */
export function ocrJobSettlement(outcome: JobOutcome): OcrJobSettlement | null {
    switch (outcome.kind) {
        case 'complete':
            if (outcome.reason === 'ocr_ok') return { kind: 'ready' };
            // A budget-limited preparation promoted by a read stays queued.
            if (outcome.reason === 'cache_budget_reached') return null;
            return { kind: 'ended', reason: outcome.reason ?? 'complete' };
        case 'failPermanent':
            return { kind: 'failed', reason: outcome.failure.error };
        case 'retry':
            // A retry backs off for at least a minute, longer than a read waits.
            return { kind: 'transient', reason: outcome.reason ?? outcome.error };
        default:
            return null;
    }
}

/**
 * Remaining OCR wait for a read with a request deadline: the budget, cut so the
 * read can still answer before its deadline.
 */
export function ocrReadWaitMs(deadline?: { startedAt: number; timeoutSeconds: number }): number {
    let waitMs = OCR_READ_WAIT_BUDGET_MS;
    if (deadline) {
        const remaining = deadline.startedAt + deadline.timeoutSeconds * 1000 - Date.now();
        waitMs = Math.min(waitMs, remaining - OCR_READ_RESPONSE_RESERVE_MS);
    }
    return Math.max(0, waitMs);
}

/** What a read learns from how its wait ended. */
function preparationFor(result: OcrWaitResult): ScanReadPreparation {
    switch (result.kind) {
        case 'ready':
            return { reread: true, message: SCAN_PREPARING_MESSAGE, started: true };
        case 'failed':
            return { reread: false, message: failedMessage(result.reason), started: true };
        case 'ended':
            // An excluded library is not read again.
            return result.reason === 'library_excluded'
                ? { reread: false, message: OUT_OF_SCOPE_MESSAGE, started: true }
                : { reread: true, message: endedMessage(result.reason), started: true };
        case 'transient':
            return { reread: false, message: SCAN_TEMPORARY_FAILURE_MESSAGE, started: true };
        default:
            return { reread: false, message: SCAN_PREPARING_MESSAGE, started: true };
    }
}

function ticketFailure(ticket: Exclude<OcrTicketResult, { status: 'queued' }>): ScanReadPreparation {
    if (ticket.status === 'failed') return { reread: false, message: failedMessage(ticket.reason), started: true };
    return {
        reread: false,
        started: false,
        message: ticket.reason === 'no_access'
            ? NO_ACCESS_MESSAGE
            : ticket.reason === 'out_of_scope'
                ? OUT_OF_SCOPE_MESSAGE
                : 'OCR could not be started for it.',
    };
}

/**
 * Start OCR of a scan for a read and wait up to `waitMs` for it. Never throws.
 * Gated by the OCR entitlement and the library scope; any of `signals`
 * aborting ends the wait but not the OCR job.
 */
export async function prepareScanForRead(args: {
    item: Zotero.Item;
    pageCount: number | null;
    waitMs: number;
    signals?: (AbortSignal | undefined)[];
}): Promise<ScanReadPreparation> {
    const { item } = args;
    const ref = `${item.libraryID}-${item.key}`;
    const startedAt = Date.now();
    const completions = Zotero.Beaver?.ocrCompletions;

    const stop = createAbortController();
    const onAbort = () => stop.abort();
    const linked = (args.signals ?? []).filter((signal): signal is AbortSignal => !!signal);
    for (const signal of linked) {
        if (signal.aborted) stop.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
        if (!hasOcrAccessFor(true)) return ticketFailure({ status: 'skipped', reason: 'no_access' });
        // The last attempt failed transiently and its retry is backing off for
        // longer than a read waits: say so at once.
        const failedTransiently = completions?.failedTransiently(item.libraryID, item.key) === true;
        // Join the wait before queueing, so a job that settles quickly is observed.
        const waiting = completions && args.waitMs > 0 && !failedTransiently
            ? completions.wait(item.libraryID, item.key, { timeoutMs: args.waitMs, signal: stop.signal })
            : null;
        const ticketing = requestOcrTicket({
            item,
            libraryId: item.libraryID,
            zoteroKey: item.key,
            itemId: item.id,
            pageCount: args.pageCount,
            onRead: true,
        }).catch((error): OcrTicketResult => {
            logger(`prepareScanForRead: ${ref} OCR request failed: ${error}`, 2);
            return { status: 'skipped', reason: 'unavailable' };
        });
        // Without a wait, queueing (which may hash the file) finishes on its
        // own, and the read answers now without knowing its outcome.
        if (failedTransiently) return { reread: false, message: SCAN_TEMPORARY_FAILURE_MESSAGE, started: true };
        if (!waiting) return { reread: false, message: SCAN_REQUESTED_MESSAGE, started: true };

        // Queueing hashes a new scan's file; a slow hash must not hold the read
        // past its wait, so the wait can end first and queueing continues.
        const first = await Promise.race([
            ticketing.then((ticket) => ({ ticket })),
            waiting.then((result) => ({ result })),
        ]);
        let result: OcrWaitResult;
        if ('ticket' in first) {
            if (first.ticket.status !== 'queued') {
                stop.abort();
                return ticketFailure(first.ticket);
            }
            logger(`prepareScanForRead: ${ref} waiting up to ${args.waitMs}ms for OCR`, 3);
            result = await waiting;
        } else if (first.result.kind === 'timeout' || first.result.kind === 'aborted') {
            // The wait ended before queueing confirmed a ticket.
            return { reread: false, message: SCAN_REQUESTED_MESSAGE, started: true };
        } else {
            result = first.result;
        }
        logger(`prepareScanForRead: ${ref} OCR wait ended (${result.kind}) after ${Date.now() - startedAt}ms`, 3);
        return preparationFor(result);
    } finally {
        for (const signal of linked) signal.removeEventListener('abort', onAbort);
    }
}
