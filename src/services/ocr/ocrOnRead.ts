/**
 * OCR on read: a read that finds a scan without a text layer starts OCR and
 * waits for it within a budget.
 *
 * {@link scanOcrEligibility} is the one rule for which scans OCR may read:
 * the account's OCR entitlement and page limit (set by the backend), the OCR
 * upload consent (stored on the backend), and the library scope. Attachment
 * status and reads both follow it, so an eligible scan reads like any file.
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
    OCR_ENGINE_VERSION,
    OCR_READ_RESPONSE_RESERVE_MS,
    OCR_READ_WAIT_BUDGET_MS,
    OCR_SERVICE_UNAVAILABLE,
} from './constants';
import type { AttachmentInfo } from '@beaver/agent-core/extract/document/shared/contentKinds';
import { isLibraryInScope } from '../libraryScope';
import { requestOcrTicket, type OcrTicketResult } from './enqueueOcr';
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
     * `message` says more than the reader's generic scan guidance: OCR ran or
     * is running, or the scan is ineligible for a reason the user can act on.
     */
    detailed: boolean;
    /** OCR started and the reader waits elsewhere (`ocr_wait: 'handoff'`). */
    pendingJobId?: string;
}

const NO_ACCESS_MESSAGE = 'OCR is not available on this account, so its text cannot be read.';
const OUT_OF_SCOPE_MESSAGE = 'OCR is not available for this library.';
const NO_CONSENT_MESSAGE =
    'Reading scanned PDFs with OCR is turned off. The user can turn it on in Beaver Settings → Search & Files.';

export type ScanOcrEligibility =
    | { eligible: true }
    | { eligible: false; reason: string; detailed: boolean };

/**
 * Whether OCR may read this scan: the one rule attachment status and reads
 * share. `pageCount` is the scan's page count when known.
 */
export function scanOcrEligibility(libraryId: number, pageCount: number | null): ScanOcrEligibility {
    const beaver = Zotero.Beaver;
    const maxPages = beaver?.ocrMaxPages ?? null;
    if (beaver?.hasOcrEntitlement !== true || maxPages === null) {
        return { eligible: false, reason: NO_ACCESS_MESSAGE, detailed: false };
    }
    if (!isLibraryInScope(libraryId)) return { eligible: false, reason: OUT_OF_SCOPE_MESSAGE, detailed: false };
    if (beaver.ocrConsented !== true) return { eligible: false, reason: NO_CONSENT_MESSAGE, detailed: true };
    if (pageCount !== null && pageCount > maxPages) {
        return {
            eligible: false,
            reason: `It has ${pageCount} pages, more than the ${maxPages} pages OCR accepts.`,
            detailed: true,
        };
    }
    return { eligible: true };
}

/**
 * Status of a scan for attachment listings: readable when OCR may read it
 * (reading it then runs OCR), otherwise unreadable with the reason, including
 * a permanent OCR failure recorded for the attachment's current file.
 */
export async function scanAttachmentStatus(
    libraryId: number,
    zoteroKey: string,
    pageCount: number | null,
): Promise<Pick<AttachmentInfo, 'status' | 'status_code' | 'status_reason' | 'page_count'>> {
    const eligibility = scanOcrEligibility(libraryId, pageCount);
    const reason = eligibility.eligible
        ? await recordedOcrFailure(libraryId, zoteroKey).then((failure) => failure && failedMessage(failure))
        : eligibility.reason;
    if (!reason) return { page_count: pageCount, status: 'readable' };
    return {
        page_count: pageCount,
        status: 'unreadable',
        status_code: 'pdf_needs_ocr',
        status_reason: `This PDF is a scan without a text layer. ${reason}`,
    };
}

/** The permanent OCR failure recorded for the attachment's file, if any. */
async function recordedOcrFailure(libraryId: number, zoteroKey: string): Promise<string | null> {
    const db = Zotero.Beaver?.db;
    if (!db) return null;
    try {
        const state = await db.getAttachmentProcessingState(libraryId, zoteroKey);
        if (state?.ocrStatus !== 'failed' || !state.fileHash) return null;
        if (!await db.isDocumentProcessingPermanentlyFailed(state.fileHash, 'ocr', OCR_ENGINE_VERSION)) return null;
        const failure = await db.getDocumentProcessingFailure(state.fileHash, 'ocr', OCR_ENGINE_VERSION);
        return failure?.lastError ?? failure?.terminalCode ?? 'OCR failed';
    } catch (error) {
        logger(`scanAttachmentStatus: OCR failure lookup failed for ${libraryId}-${zoteroKey}: ${error}`, 2);
        return null;
    }
}

/** Copy for a read whose OCR is running past the wait. */
export const SCAN_PREPARING_MESSAGE = 'OCR has started and is preparing its text; read it again in a minute.';

/** How long after a job ended without text a read reports that outcome. */
const RECENT_SETTLEMENT_MS = 2 * 60_000;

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
    // Repeated temporary errors count as a failure for this file too.
    [/ocr_backend_failed|ocr_unexpected|temporar/i, 'it failed repeatedly with temporary errors'],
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
            return { reread: true, message: SCAN_PREPARING_MESSAGE, detailed: true };
        case 'failed':
            return { reread: false, message: failedMessage(result.reason), detailed: true };
        case 'ended':
            // An excluded library is not read again.
            return result.reason === 'library_excluded'
                ? { reread: false, message: OUT_OF_SCOPE_MESSAGE, detailed: true }
                : { reread: true, message: endedMessage(result.reason), detailed: true };
        case 'transient':
            return { reread: false, message: SCAN_TEMPORARY_FAILURE_MESSAGE, detailed: true };
        default:
            return { reread: false, message: SCAN_PREPARING_MESSAGE, detailed: true };
    }
}

function ticketFailure(ticket: Exclude<OcrTicketResult, { status: 'queued' }>): ScanReadPreparation {
    if (ticket.status === 'failed') return { reread: false, message: failedMessage(ticket.reason), detailed: true };
    return {
        reread: false,
        detailed: false,
        message: ticket.reason === 'no_access'
            ? NO_ACCESS_MESSAGE
            : ticket.reason === 'out_of_scope'
                ? OUT_OF_SCOPE_MESSAGE
                : 'OCR could not be started for it.',
    };
}

/**
 * A controller that aborts when any of `signals` does; `release` detaches it
 * so long-lived signals (a run's stop) do not keep it.
 */
function linkAbortSignals(signals: (AbortSignal | undefined)[]): AbortController & { release: () => void } {
    const controller = createAbortController();
    const onAbort = () => controller.abort();
    const linked = signals.filter((signal): signal is AbortSignal => !!signal);
    for (const signal of linked) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener('abort', onAbort, { once: true });
    }
    return Object.assign(controller, {
        release: () => { for (const signal of linked) signal.removeEventListener('abort', onAbort); },
    });
}

/** Separates an attachment's `libraryId:zoteroKey` from the hand-off time in an OCR wait id. */
const OCR_WAIT_ID_SEPARATOR = '@';

function ocrWaitJobId(item: Zotero.Item, handedOffAt: number): string {
    return `${item.libraryID}:${item.key}${OCR_WAIT_ID_SEPARATOR}${handedOffAt}`;
}

/**
 * Wait for the OCR job a read handed off (`ocr_wait_request`). `done` once the
 * attachment's OCR job settled after the hand-off (also when it settled before
 * this wait began), `running` at the deadline or on abort, `not_found` for an
 * id this plugin did not issue.
 */
export async function waitForHandedOffOcr(
    ocrJobId: string,
    timeoutMs: number,
    signals: (AbortSignal | undefined)[] = [],
): Promise<'done' | 'running' | 'not_found'> {
    const match = /^(\d+):([A-Z0-9]+)@(\d+)$/.exec(ocrJobId);
    const completions = Zotero.Beaver?.ocrCompletions;
    if (!match || !completions) return 'not_found';
    const libraryId = Number(match[1]);
    const zoteroKey = match[2];
    if (completions.settledSince(libraryId, zoteroKey, Number(match[3]))) return 'done';
    const stop = linkAbortSignals(signals);
    try {
        const result = await completions.wait(libraryId, zoteroKey, { timeoutMs, signal: stop.signal });
        return result.kind === 'timeout' || result.kind === 'aborted' ? 'running' : 'done';
    } finally {
        stop.release();
    }
}

/**
 * Start OCR of a scan for a read and wait up to `waitMs` for it. Never throws.
 * Only scans {@link scanOcrEligibility} allows are sent; any of `signals`
 * aborting ends the wait but not the OCR job. With `handoff`, the read does
 * not wait: once OCR is queued (within `waitMs`) it answers with a
 * `pendingJobId` to wait on.
 */
export async function prepareScanForRead(args: {
    item: Zotero.Item;
    pageCount: number | null;
    waitMs: number;
    signals?: (AbortSignal | undefined)[];
    handoff?: boolean;
    /** The read follows a hand-off's wait (`ocr_wait: 'none'`). */
    afterHandoff?: boolean;
}): Promise<ScanReadPreparation> {
    const { item } = args;
    const ref = `${item.libraryID}-${item.key}`;
    const startedAt = Date.now();
    const completions = Zotero.Beaver?.ocrCompletions;

    const stop = linkAbortSignals(args.signals ?? []);

    try {
        const eligibility = scanOcrEligibility(item.libraryID, args.pageCount);
        if (!eligibility.eligible) {
            return { reread: false, message: eligibility.reason, detailed: eligibility.detailed };
        }
        // A hand-off's follow-up read, after its wait saw the job end without
        // text (failed, refused, file gone, …): report that outcome rather
        // than queueing again.
        const recent = args.afterHandoff
            ? completions?.recentSettlement(item.libraryID, item.key, RECENT_SETTLEMENT_MS)
            : null;
        if (recent?.kind === 'ended' || recent?.kind === 'failed') return { ...preparationFor(recent), reread: false };
        // The last attempt failed transiently and its retry is backing off for
        // longer than a read waits: say so at once.
        const failedTransiently = completions?.failedTransiently(item.libraryID, item.key) === true;
        // Join the wait before queueing, so a job that settles quickly is observed.
        const waiting = completions && args.waitMs > 0 && !failedTransiently && !args.handoff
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
        if (failedTransiently) {
            // Repeated transient failures can block the file for good; report
            // that as attachment status does.
            const failure = await recordedOcrFailure(item.libraryID, item.key);
            return { reread: false, message: failure ? failedMessage(failure) : SCAN_TEMPORARY_FAILURE_MESSAGE, detailed: true };
        }
        if (args.handoff) {
            // The reader waits outside this request, so the hand-off is only
            // given once a ticket is queued, within `waitMs`: queueing may hash
            // the file, and the request must still answer before its deadline.
            const handedOffAt = Date.now();
            let timer: ReturnType<typeof setTimeout> | undefined;
            const ticket = await Promise.race([
                ticketing,
                new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, args.waitMs)); }),
            ]);
            clearTimeout(timer);
            if (ticket === null) return { reread: false, message: SCAN_REQUESTED_MESSAGE, detailed: true };
            if (ticket.status !== 'queued') return ticketFailure(ticket);
            return {
                reread: false,
                message: SCAN_PREPARING_MESSAGE,
                detailed: true,
                pendingJobId: ocrWaitJobId(item, handedOffAt),
            };
        }
        // Without a wait, queueing (which may hash the file) finishes on its
        // own, and the read answers now without knowing its outcome.
        if (!waiting) return { reread: false, message: SCAN_REQUESTED_MESSAGE, detailed: true };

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
            return { reread: false, message: SCAN_REQUESTED_MESSAGE, detailed: true };
        } else {
            result = first.result;
        }
        logger(`prepareScanForRead: ${ref} OCR wait ended (${result.kind}) after ${Date.now() - startedAt}ms`, 3);
        return preparationFor(result);
    } finally {
        stop.release();
    }
}
