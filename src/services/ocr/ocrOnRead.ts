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
 * A read that still has no text reports why as an {@link OcrReason}; the
 * backend writes the model-facing sentence for it.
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
} from './constants';
import type { AttachmentInfo, OcrReason } from '@beaver/agent-core/extract/document/shared/contentKinds';
import { isLibraryInScope } from '../libraryScope';
import { requestOcrTicket, type OcrTicketResult } from './enqueueOcr';
import type { OcrJobSettlement, OcrWaitResult } from './ocrCompletion';

/** What a read should do after asking for OCR of a scan. */
export interface ScanReadPreparation {
    /**
     * The OCR job settled: read the attachment again, which serves the OCR text
     * when it was prepared.
     */
    reread: boolean;
    /** Why the scan has no text if the read still finds none. */
    ocrReason: OcrReason;
    /** OCR started and the reader waits elsewhere (`ocr_wait: 'handoff'`). */
    pendingJobId?: string;
}

export type ScanOcrEligibility =
    | { eligible: true }
    | { eligible: false; reason: Exclude<OcrReason, 'failed'> };

/**
 * Whether OCR may read this scan: the one rule attachment status and reads
 * share. Checks that Beaver offers OCR and the library scope, then the page
 * limit, the entitlement and the OCR upload consent. The limit comes before
 * the entitlement and the consent, so `not_available` and `off` name only
 * scans a plan or turning OCR on would let Beaver read. `pageCount` is the
 * scan's page count when known.
 */
export function scanOcrEligibility(libraryId: number, pageCount: number | null): ScanOcrEligibility {
    const beaver = Zotero.Beaver;
    const maxPages = beaver?.ocrMaxPages ?? null;
    if (maxPages === null || !isLibraryInScope(libraryId)) return { eligible: false, reason: 'not_available' };
    if (pageCount !== null && pageCount > maxPages) return { eligible: false, reason: 'too_many_pages' };
    if (beaver?.hasOcrEntitlement !== true) return { eligible: false, reason: 'not_available' };
    if (beaver.ocrConsented !== true) return { eligible: false, reason: 'off' };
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
): Promise<Pick<AttachmentInfo, 'status' | 'status_code' | 'ocr_reason' | 'page_count'>> {
    const eligibility = scanOcrEligibility(libraryId, pageCount);
    const reason: OcrReason | null = eligibility.eligible
        ? (await hasRecordedOcrFailure(libraryId, zoteroKey) ? 'failed' : null)
        : eligibility.reason;
    if (!reason) return { page_count: pageCount, status: 'readable' };
    return { page_count: pageCount, status: 'unreadable', status_code: 'pdf_needs_ocr', ocr_reason: reason };
}

/** Whether OCR failed permanently for the attachment's current file. */
async function hasRecordedOcrFailure(libraryId: number, zoteroKey: string): Promise<boolean> {
    const db = Zotero.Beaver?.db;
    if (!db) return false;
    try {
        const state = await db.getAttachmentProcessingState(libraryId, zoteroKey);
        if (state?.ocrStatus !== 'failed' || !state.fileHash) return false;
        return await db.isDocumentProcessingPermanentlyFailed(state.fileHash, 'ocr', OCR_ENGINE_VERSION);
    } catch (error) {
        logger(`scanAttachmentStatus: OCR failure lookup failed for ${libraryId}-${zoteroKey}: ${error}`, 2);
        return false;
    }
}

/**
 * Why a scan without a text layer is unreadable, as one or two sentences, for
 * the surfaces the backend does not render: the local MCP server and the
 * attachment chip. Without a reason it only says the file is a scan.
 */
export function scanReasonText(
    reason: OcrReason | null | undefined,
    pageCount: number | null | undefined,
    maxPages: number | null = Zotero.Beaver?.ocrMaxPages ?? null,
): string {
    const scan = 'This PDF is a scan without a text layer';
    switch (reason) {
        case 'off':
            return `${scan}. Reading scanned PDFs with OCR is turned off; it can be turned on in Beaver Settings → Libraries & Files.`;
        case 'not_available':
            return `${scan}, and OCR is not available for it.`;
        case 'too_many_pages': {
            const limit = maxPages != null ? `the ${maxPages} pages OCR accepts` : 'OCR accepts';
            return pageCount != null && maxPages != null
                ? `${scan}, and OCR is not available for it: it has ${pageCount} pages, more than ${limit}.`
                : `${scan}, and OCR is not available for it: it has more pages than ${limit}.`;
        }
        case 'failed':
            return `${scan}, and OCR could not provide its text.`;
        default:
            return `${scan}.`;
    }
}

/**
 * `scanReasonText` for a model, with the fix only the user can make outside
 * Beaver: a text layer, for a scan OCR won't read (too long, not in the
 * plan, or OCR failed). OCR that is turned off is fixed by turning it on.
 */
export function scanReasonForModel(
    reason: OcrReason | null | undefined,
    pageCount: number | null | undefined,
): string {
    const text = scanReasonText(reason, pageCount);
    return reason === 'too_many_pages' || reason === 'not_available' || reason === 'failed'
        ? `${text} To let Beaver read its full text, the user can add a text layer to the PDF with an OCR app.`
        : text;
}

/** How long after a job ended without text a read reports that outcome. */
const RECENT_SETTLEMENT_MS = 2 * 60_000;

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
            return { reread: true, ocrReason: 'failed' };
        case 'ended':
            // An excluded library is not read again; that is not a failed attempt.
            return result.reason === 'library_excluded'
                ? { reread: false, ocrReason: 'not_available' }
                : { reread: true, ocrReason: 'failed' };
        default:
            // Failed, failed transiently, or still running after the wait.
            return { reread: false, ocrReason: 'failed' };
    }
}

function ticketFailure(ticket: Exclude<OcrTicketResult, { status: 'queued' }>): ScanReadPreparation {
    const refused = ticket.status === 'skipped' && (ticket.reason === 'no_access' || ticket.reason === 'out_of_scope');
    return { reread: false, ocrReason: refused ? 'not_available' : 'failed' };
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
            return { reread: false, ocrReason: eligibility.reason };
        }
        // A hand-off's follow-up read, after its wait saw the job end without
        // text (failed, refused, file gone, …): report that outcome rather
        // than queueing again.
        const recent = args.afterHandoff
            ? completions?.recentSettlement(item.libraryID, item.key, RECENT_SETTLEMENT_MS)
            : null;
        if (recent?.kind === 'ended' || recent?.kind === 'failed') {
            logger(`prepareScanForRead: ${ref} handed-off OCR ended (${recent.kind}: ${recent.reason})`, 3);
            return { ...preparationFor(recent), reread: false };
        }
        // The last attempt failed transiently and its retry is backing off for
        // longer than a read waits: answer at once.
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
        if (failedTransiently) return { reread: false, ocrReason: 'failed' };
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
            if (ticket === null) return { reread: false, ocrReason: 'failed' };
            if (ticket.status !== 'queued') return ticketFailure(ticket);
            return {
                reread: false,
                ocrReason: 'failed',
                pendingJobId: ocrWaitJobId(item, handedOffAt),
            };
        }
        // Without a wait, queueing (which may hash the file) finishes on its
        // own, and the read answers now without knowing its outcome.
        if (!waiting) return { reread: false, ocrReason: 'failed' };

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
            return { reread: false, ocrReason: 'failed' };
        } else {
            result = first.result;
        }
        const detail = 'reason' in result ? `: ${result.reason}` : '';
        logger(`prepareScanForRead: ${ref} OCR wait ended (${result.kind}${detail}) after ${Date.now() - startedAt}ms`, 3);
        return preparationFor(result);
    } finally {
        stop.release();
    }
}
