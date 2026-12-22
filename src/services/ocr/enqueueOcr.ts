/**
 * Enqueues OCR work when a PDF is detected without a text layer.
 *
 * The enqueue path is gated by the searchable-library scope, the OCR access
 * mirror, and the terminal failure table, so an excluded library is never read
 * or processed and unsupported scans do not keep requeueing work. Tickets for a
 * read (`onRead`) need the OCR entitlement and upload consent; other tickets
 * are background OCR, which is off.
 *
 * Bundle-neutral (no Supabase / React imports): reaches the queue and the
 * entitlement mirror through `Zotero.Beaver`, so it runs on both the hot
 * readability path and the esbuild background extract lane.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { logOcrTiming } from './ocrTimings';
import { isLibraryInScope } from '../libraryScope';
import { OCR_ENGINE_VERSION, OCR_PRIORITY_ON_DEMAND } from './constants';

/**
 * Fixed dedup discriminator for OCR tickets. The background queue's dedup key is
 * `UNIQUE(job_type, library_id, zotero_key, payload_kind)`; OCR has one logical
 * ticket per attachment, so it pins a single payload kind. (The re-extraction
 * itself populates both `structured` and `markdown` document-cache modes.)
 */
const OCR_JOB_PAYLOAD_KIND = 'structured' as const;

export interface MaybeEnqueueOcrArgs {
    item: Zotero.Item;
    libraryId: number;
    zoteroKey: string;
    itemId?: number | null;
    /** Page count from no-text-layer detection. */
    pageCount: number | null;
    /**
     * Local queue priority. Explicit preparation can run ahead of waiting backfill.
     * This does not determine server priority; requestContext carries that intent. The whole-library backfill
     * reconciler passes `OCR_PRIORITY_BACKFILL`, which stays behind the idle
     * and master-toggle gate and yields to on-demand work.
     */
    priority?: number;
    requestContext?: 'interactive' | 'backfill';
    /** Keep OCR continuations within the explicit preparation storage limit. */
    prepareCache?: boolean;
    /**
     * The ticket serves a read of this attachment. It is gated by the OCR
     * entitlement and upload consent, and is always on-demand, interactive
     * work (`priority` and `requestContext` are ignored).
     */
    onRead?: boolean;
}

/** Result of {@link requestOcrTicket}. */
export type OcrTicketResult =
    /** An OCR ticket for the attachment is queued (new, promoted or existing). */
    | { status: 'queued' }
    /** OCR already failed permanently for this content with the current engine. */
    | { status: 'failed'; reason: string }
    /** No ticket: OCR access, the library scope or the file hash is missing. */
    | { status: 'skipped'; reason: 'no_access' | 'out_of_scope' | 'unavailable' };

/**
 * Whether OCR may run for a ticket of this kind right now. A read's ticket
 * needs the OCR entitlement and the OCR upload consent; background OCR is off
 * (`hasOcrAccess` stays false).
 */
export function hasOcrAccessFor(onRead: boolean): boolean {
    return onRead
        ? Zotero.Beaver?.hasOcrEntitlement === true && Zotero.Beaver?.ocrConsented === true
        : Zotero.Beaver?.hasOcrAccess === true;
}

/**
 * Fire-and-forget OCR enqueue. Never throws and never blocks the caller's
 * return; detection paths call this and continue.
 */
export function maybeEnqueueOcrJob(args: MaybeEnqueueOcrArgs): void {
    void enqueueOcrJob(args).catch((error) => {
        logger(`maybeEnqueueOcrJob: ${args.libraryId}-${args.zoteroKey} failed: ${error}`, 2);
    });
}

/**
 * Awaitable form of {@link maybeEnqueueOcrJob}, for callers that must know the
 * ticket exists before acting on it (the extract executor before it retires
 * its own job, the retry path before it requests an immediate drain). Still
 * subject to every gate above; rejects only on unexpected errors. Resolves
 * `true` when an OCR ticket for the attachment is queued.
 */
export async function enqueueOcrJob(args: MaybeEnqueueOcrArgs): Promise<boolean> {
    return (await requestOcrTicket(args)).status === 'queued';
}

/**
 * Queue an OCR ticket for the attachment and report why when none is queued.
 * Same gates as {@link enqueueOcrJob}.
 */
export async function requestOcrTicket(args: MaybeEnqueueOcrArgs): Promise<OcrTicketResult> {
    const startedAt = Date.now();
    const onRead = args.onRead === true;
    // Library exclusion is an access boundary, so it gates the enqueue as well
    // as the executor: an excluded scan must not be hashed or ticketed at all.
    // Fails closed while the scope is unknown; detection re-fires on later
    // reads, so nothing is permanently lost by skipping here.
    //
    // Re-asserted after every await below rather than only on entry: the
    // searchable-library mirror is published in the same turn as the exclusion,
    // so the scope can change under any suspension point in this function.
    // The entitlement gate is a fast local check; the backend re-checks it on
    // `/ocr/request`.
    const denial = (): OcrTicketResult | null => {
        if (!hasOcrAccessFor(onRead)) {
            logger(`maybeEnqueueOcrJob: ${args.libraryId}-${args.zoteroKey} skipped, OCR access is disabled`, 4);
            return { status: 'skipped', reason: 'no_access' };
        }
        if (!isLibraryInScope(args.libraryId)) {
            logger(`maybeEnqueueOcrJob: ${args.libraryId}-${args.zoteroKey} skipped, library is not searchable`, 4);
            return { status: 'skipped', reason: 'out_of_scope' };
        }
        return null;
    };
    const inScope = (): boolean => denial() === null;

    const denied = denial();
    if (denied) return denied;
    const unavailable: OcrTicketResult = { status: 'skipped', reason: 'unavailable' };

    const db = Zotero.Beaver?.db;
    if (!db) {
        logger(`maybeEnqueueOcrJob: ${args.libraryId}-${args.zoteroKey} skipped, database unavailable`, 4);
        return unavailable;
    }

    const priority = onRead ? OCR_PRIORITY_ON_DEMAND : args.priority ?? OCR_PRIORITY_ON_DEMAND;
    const payload = {
        content_kind: 'pdf' as const, maxPages: null, timeoutSeconds: 120,
        request_context: onRead ? 'interactive' as const : args.requestContext ?? 'backfill',
        ...(onRead ? { on_read: true } : {}),
        ...(args.prepareCache && priority >= 100 ? { prepare_cache: true } : {}),
    };

    // Hash-free fast path: if a ticket is already queued for this attachment,
    // the work is already tracked — return before reading + MD5-hashing the
    // file. Detection re-fires on every readability/validation pass for an
    // un-OCR'd scan, so this keeps the common in-flight case off the IO path.
    // A duplicate that wants the scan sooner (on-demand over a queued backfill
    // ticket) still promotes the existing ticket's priority; we wake the
    // dispatcher only when a promotion actually happened.
    const pending = await db.promotePendingBackgroundJob(
        'document_ocr', args.libraryId, args.zoteroKey, OCR_JOB_PAYLOAD_KIND, priority,
        payload ?? undefined,
    );
    if (pending.exists) {
        // An exclusion during the probe cannot un-promote the row, but it must
        // not wake the dispatcher for it; the claim-time gate retires it.
        if (!inScope()) return denial() ?? unavailable;
        if (pending.promoted) {
            logger(`maybeEnqueueOcrJob: ${args.libraryId}-${args.zoteroKey} promoted existing OCR job (priority=${priority})`, 3);
            Zotero.Beaver?.backgroundExtractor?.notify(onRead ? 'ocr' : undefined);
        } else {
            logger(`maybeEnqueueOcrJob: ${args.libraryId}-${args.zoteroKey} OCR job already queued`, 4);
        }
        logOcrTiming('ticket', { joined: true, promoted: pending.promoted, ticketMs: Date.now() - startedAt });
        return { status: 'queued' };
    }

    // Re-check before touching the file. `attachmentHash` cannot be cancelled
    // once started, so this is the last point at which the read can be avoided;
    // an exclusion landing mid-hash is caught by the check before the enqueue.
    if (!inScope()) return denial() ?? unavailable;

    const hashStartedAt = Date.now();
    let fileHash: string | undefined;
    try {
        fileHash = await args.item.attachmentHash;
    } catch (error) {
        logger(`maybeEnqueueOcrJob: attachmentHash failed for ${args.libraryId}-${args.zoteroKey}: ${error}`, 2);
        // Fall through to the synced-hash fallback rather than returning.
    }
    // Remote-only attachments have no local file, so attachmentHash (which hashes
    // the local file) is undefined. Fall back to the synced server MD5 — the same
    // content hash a local machine's attachmentHash produces — so a remote scan is
    // enqueued and its loop guard stays consistent with the OCR executor.
    if (!fileHash) fileHash = (inScope() && args.item.attachmentSyncedHash) || undefined;
    const hashMs = Date.now() - hashStartedAt;
    // Truly hashless (rare not-yet-synced item): the backend OCR dedup needs a
    // content hash, so there is nothing actionable to enqueue.
    if (!fileHash) return unavailable;

    // Loop guard: skip scans this engine has already marked terminal.
    if (await db.isDocumentProcessingPermanentlyFailed(fileHash, 'ocr', OCR_ENGINE_VERSION)) {
        const failure = await db.getDocumentProcessingFailure(fileHash, 'ocr', OCR_ENGINE_VERSION);
        if (!inScope()) return denial() ?? unavailable;
        const reason = failure?.lastError ?? failure?.terminalCode ?? 'OCR previously failed permanently';
        // Recreated attachment ledgers must reflect the retained content failure.
        await db.markAttachmentOcrFailed(args.libraryId, args.zoteroKey, fileHash, reason);
        logger(`maybeEnqueueOcrJob: ${args.libraryId}-${args.zoteroKey} skipped, terminal OCR failure already recorded`, 3);
        return { status: 'failed', reason };
    }

    // Final assertion before the queue write: everything above yielded at least
    // once, so this is what keeps a mid-flight exclusion from being ticketed.
    if (!inScope()) return denial() ?? unavailable;

    logger(`maybeEnqueueOcrJob: ${args.libraryId}-${args.zoteroKey} enqueueing OCR job (pages=${args.pageCount ?? 'unknown'}, priority=${priority})`, 3);
    await db.enqueueBackgroundJob({
        jobType: 'document_ocr',
        libraryId: args.libraryId,
        itemId: args.itemId ?? args.item.id ?? null,
        zoteroKey: args.zoteroKey,
        contentKind: 'pdf',
        payloadKind: OCR_JOB_PAYLOAD_KIND,
        priority,
        payload,
        now: Date.now(),
    });
    // An exclusion landing inside the insert leaves an inert row that the
    // claim-time gate retires; don't wake the dispatcher for it.
    if (!inScope()) return denial() ?? unavailable;
    Zotero.Beaver?.backgroundExtractor?.notify(onRead ? 'ocr' : undefined);
    logOcrTiming('ticket', { joined: false, hashMs, ticketMs: Date.now() - startedAt });
    return { status: 'queued' };
}
