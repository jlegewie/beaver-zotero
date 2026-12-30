/**
 * OCR background lane for scanned PDFs without a text layer.
 *
 * This is a network/IO job: request OCR, upload the source PDF, wait for a
 * searchable PDF, re-extract it, and cache it against the original attachment.
 *
 * Backend waits are slot-free: queued OCR jobs are tracked by the shared poller,
 * and the queue row is woken later for download + re-extraction. Final
 * re-extraction still uses the serialized background MuPDF lane via
 * `ctx.runOnMuPDFWorker`.
 *
 * Registered once by the plugin-owned background runtime using instance credentials.
 */

import type {
    AttachmentProcessingStateRecord,
    BackgroundJobRecord,
    DocumentProcessingFailureInput,
} from '../database';
import {
    isFileAccessDeniedError,
    isRemoteAccessAvailable,
    loadAttachmentData,
    resolveAttachmentFileSource,
    type AttachmentDataResult,
    type AttachmentFileSource,
} from '../documentExtraction/attachmentSource';
import { captureAccountGuard } from '../accountGuard';
import { logOcrTiming } from '../ocr/ocrTimings';
import { isLibraryInScope } from '../libraryScope';
import { ExternalAbortError } from '../agentDataProvider/timeout';
import { extractPdfBytesAndCacheAsOriginalAttachment } from '../documentExtraction/ocrReextract';
import { computeStructuredDocumentHash } from '../documentExtraction/structuredDocumentHash';
import { getRemoteFileHash } from '../documentFileIdentity';
import type { ProtectedRepreparation } from '../documentCache';
import {
    backgroundProcessingEnabled,
    buildIndexJobPayload,
} from '../backgroundProcessing/utils';
import { BACKGROUND_UPSERT_PRIORITY } from '../backgroundProcessing/constants';
import { shouldStopCachePreparation } from '../backgroundProcessing/cachePreparationBudget';
import {
    ocrApiClient,
    type OcrError,
    type OcrRequestResponse,
    type OcrStatusResponse,
} from '../ocr/ocrApiClient';
import {
    getBytesFromSignedUrl,
    putBytesToSignedUrl,
} from '../ocr/gcsTransfer';
import {
    OcrAbort,
    type OcrPollResult,
    OcrStatusPoller,
    ocrStatusPoller,
} from '../ocr/ocrStatusPoller';
import {
    OCR_ENGINE_VERSION,
    OCR_OUTCOME_DETAIL_MAX,
    OCR_SERVICE_UNAVAILABLE,
    OCR_TRACK_BUDGET_MS,
    OCR_TERMINAL_FAILED,
    OCR_TERMINAL_GEOMETRY,
    OCR_TERMINAL_NO_TEXT,
} from '../ocr/constants';
import { hasOcrAccessFor } from '../ocr/enqueueOcr';
import { logger } from '@beaver/agent-core/platform/logger';
import { UNRESOLVED_LIBRARY_ID } from '../../utils/libraryIdentity';
import { safeIsInTrash } from '../../utils/zoteroItemUtils';
import { isApiError } from '@beaver/agent-core/types/apiErrors';
import type {
    JobExecutionContext,
    JobExecutor,
    JobOutcome,
} from './jobExecutor';
import { DocumentExtractExecutor } from './documentExtractExecutor';

const RESULT_URL_TTL_MS = 30_000;

interface ResumeHint {
    jobId: string;
    fileHash: string;
    requestContext: 'interactive' | 'backfill';
    recordId: number;
    onRead: boolean;
    accountIsCurrent: () => boolean;
    settledAt?: number;
    getUrl?: string;
    expiry?: ReturnType<typeof setTimeout>;
}

function matchesTicket(hint: ResumeHint, job: ResolvedJob, recordId: number): boolean {
    return hint.recordId === recordId && hint.fileHash === job.fileHash
        && hint.requestContext === job.requestContext && hint.onRead === job.onRead;
}

/** Drop the signed result URL and its expiry timer. */
function clearResultUrl(hint: ResumeHint): void {
    if (hint.expiry !== undefined) clearTimeout(hint.expiry);
    delete hint.expiry;
    delete hint.getUrl;
}

function rememberResultUrl(hint: ResumeHint, url: string): void {
    hint.getUrl = url;
    // Purge the credential even if the row is never resumed. Also check
    // its age on use in case the host delayed the timer.
    hint.expiry = setTimeout(() => clearResultUrl(hint), RESULT_URL_TTL_MS);
}

type AttemptTimings = Record<string, number | boolean>;

interface ResolvedJob {
    timings: AttemptTimings;
    onRead: boolean;
    downloadMs?: number;
    publicationStartedAt?: number;
    requestContext: 'interactive' | 'backfill';
    item: Zotero.Item;
    /** Local path or supported remote source for the original scan. */
    source: AttachmentFileSource;
    /** Convenience alias of `source.filePath` (synthetic `remote:` path for remote). */
    filePath: string;
    fileHash: string;
    pageCount: number;
    /** Original byte length for a remote source (keys the cache); `0` for local. */
    sourceSizeBytes: number;
    sourceKey: string;
    /**
     * The ledger row was parked by a closed OCR admission gate when the job
     * started. A recovery extraction clears that marker before the request, so
     * admission is reported from this snapshot.
     */
    parkedForAdmission: boolean;
    /** Lazily reads/downloads the original scan bytes once, memoized per job. */
    loadOriginalBytes: () => Promise<Uint8Array>;
}

/** Sentinel raised when the OS refuses to read the local scan for upload. */
class OcrFileAccessDeniedError extends Error {
    constructor() {
        super('ocr_local_read_failed: file_permission_denied');
        this.name = 'OcrFileAccessDeniedError';
    }
}

/** Sentinel raised when the original remote scan cannot be loaded for upload. */
class OcrRemoteLoadError extends Error {
    constructor(
        public readonly code: Extract<AttachmentDataResult, { kind: 'error' }>['code'],
        /** The server answered definitively; retrying cannot change the result. */
        public readonly permanent: boolean = false,
    ) {
        super(`ocr_remote_load_failed: ${code}`);
        this.name = 'OcrRemoteLoadError';
    }
}

export class OcrExecutor implements JobExecutor {
    readonly jobType = 'document_ocr' as const;

    /**
     * Resume hints keyed by source item. The file hash keeps each hint scoped to
     * the attachment content that created the backend job.
     */
    private readonly resumeHints = new Map<string, ResumeHint>();

    /**
     * Slot-free background polls keyed by source item. At most one live track
     * polls and wakes the parked row for each source attachment.
     */
    private readonly tracks = new Map<string, { promise: Promise<void>; abort: AbortController }>();

    /**
     * Read tickets require both OCR entitlement and upload consent.
     */
    private readonly onReadJobs = new WeakSet<JobExecutionContext>();

    /** The poller is injectable so callers can provide scoped instances. */
    constructor(private readonly poller: OcrStatusPoller = ocrStatusPoller) {}

    private abortTracks(): Promise<void>[] {
        const promises = [...this.tracks.values()].map((track) => track.promise);
        for (const track of this.tracks.values()) {
            try {
                track.abort.abort();
            } catch {
                // best-effort
            }
        }
        this.tracks.clear();
        for (const hint of this.resumeHints.values()) clearResultUrl(hint);
        this.resumeHints.clear();
        return promises;
    }

    /** Abort and settle slot-free polls before local storage maintenance. */
    async suspend(): Promise<void> {
        await Promise.allSettled(this.abortTracks());
    }

    /**
     * Abort background tracks when the dispatcher shuts down or replaces this
     * executor.
     */
    dispose(): void {
        this.abortTracks();
    }

    getRemoteWaitingCount(): number {
        return this.tracks.size;
    }

    /** Await all in-flight background tracks to settle before shutdown completes. */
    async drainTracks(): Promise<void> {
        await Promise.allSettled([...this.tracks.values()].map((t) => t.promise));
    }

    async execute(
        record: BackgroundJobRecord,
        ctx: JobExecutionContext,
    ): Promise<JobOutcome> {
        const startedAt = Date.now();
        const timings: AttemptTimings = {};
        if (record.payload?.on_read === true) this.onReadJobs.add(ctx);
        try {
            return await this.run(record, ctx, timings);
        } catch (error) {
            if (error instanceof OcrAbort || ctx.externalAbortSignal.aborted) {
                return { kind: 'release', reason: 'aborted' };
            }
            if (error instanceof OcrFileAccessDeniedError) {
                // Retried like any read failure; if it dead-letters, the ledger
                // keeps the code so the issues list can explain the remedy.
                return { kind: 'retry', error: error.message, reason: 'ocr_local_read_failed' };
            }
            if (error instanceof OcrRemoteLoadError) {
                // Oversized scans are terminal-for-now (recoverable if limits change);
                // a failed/partial download is transient, so let the queue retry.
                if (error.code === 'file_too_large') {
                    return { kind: 'complete', reason: 'file_too_large' };
                }
                if (error.permanent) {
                    // The scan is not on the server. Retrying would burn the full
                    // budget on the largest files Beaver ever downloads, so retire
                    // the job now — but stamp the ledger first, or the reconciler
                    // sees `ocr_status='needed'` and re-enqueues it every pass.
                    await this.markOcrLoadFailure(record, ctx, error.code);
                    return { kind: 'complete', reason: `terminal:${error.code}` };
                }
                return { kind: 'retry', error: `ocr_remote_download_failed: ${error.code}`, reason: 'ocr_remote_download_failed' };
            }
            const message = error instanceof Error ? error.message : String(error);
            logger(`OcrExecutor: job ${record.libraryId}-${record.zoteroKey} error: ${message}`, 1);
            return { kind: 'retry', error: `ocr_unexpected: ${message}`, reason: 'ocr_unexpected' };
        } finally {
            logOcrTiming('attempt', { row: record.id, ...timings, totalMs: Date.now() - startedAt });
        }
    }

    /**
     * Stamp `ocr_status='failed'` so a retired OCR job is not re-enqueued.
     * Mirrors what the queue does when a job dead-letters; without the file
     * hash there is no row to stamp, and the job simply retires.
     */
    private async markOcrLoadFailure(
        record: BackgroundJobRecord,
        ctx: JobExecutionContext,
        code: string,
    ): Promise<void> {
        const ledger = await ctx.db.getAttachmentProcessingState(
            record.libraryId,
            record.zoteroKey,
        );
        if (!ledger?.fileHash) return;
        await ctx.db.markAttachmentOcrFailed(
            record.libraryId,
            record.zoteroKey,
            ledger.fileHash,
            `ocr_remote_download_failed: ${code}`,
        );
    }

    /** Transient dead-letters are tracked by the queue; no content row needed. */
    describeFailure(): DocumentProcessingFailureInput | null {
        return null;
    }

    private async run(
        record: BackgroundJobRecord,
        ctx: JobExecutionContext,
        timings: AttemptTimings,
    ): Promise<JobOutcome> {
        if (await shouldStopCachePreparation(record)) {
            return { kind: 'complete', reason: 'cache_budget_reached' };
        }
        const resolved = await this.resolveJob(record, ctx, timings);
        if ('outcome' in resolved) return resolved.outcome;
        const job = resolved.job;
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        await ctx.db.ensureAttachmentProcessingState({
            libraryId: job.item.libraryID,
            zoteroKey: job.item.key,
            itemId: job.item.id,
            contentKind: 'pdf',
        });
        await ctx.db.ensureAttachmentFileHash(
            job.item.libraryID,
            job.item.key,
            job.fileHash,
        );
        const ledgerGuard = await ctx.db.getAttachmentProcessingState(
            job.item.libraryID,
            job.item.key,
        );

        // Loop guard: skip scans this OCR engine has already marked terminal.
        if (
            await ctx.db.isDocumentProcessingPermanentlyFailed(
                job.fileHash,
                'ocr',
                OCR_ENGINE_VERSION,
            )
        ) {
            const failure = await ctx.db.getDocumentProcessingFailure(
                job.fileHash,
                'ocr',
                OCR_ENGINE_VERSION,
            );
            this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
            // The content failure can outlive an attachment's processing ledger.
            await ctx.db.markAttachmentOcrFailed(
                job.item.libraryID,
                job.item.key,
                job.fileHash,
                failure?.lastError ?? failure?.terminalCode ?? 'OCR previously failed permanently',
            );
            logger(`OcrExecutor: ${job.sourceKey} skipped, terminal OCR failure already recorded`, 3);
            return { kind: 'complete', reason: 'ocr_perm_failed' };
        }
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);

        let ocrBytes = await this.tryBatchResult(job, ctx, record.id);
        if (!ocrBytes) {
            const ready = await this.resolveReady(job, ctx, record.id);
            if ('outcome' in ready) {
                await this.persistFailedOutcome(job, ready.outcome, ctx);
                return ready.outcome;
            }
            if (await shouldStopCachePreparation(record)) {
                return { kind: 'complete', reason: 'cache_budget_reached' };
            }
            ocrBytes = await this.download(ready.getUrl, job, ctx);
        }
        job.publicationStartedAt = Date.now();
        const outcome = await this.reextractAndCache(job, ocrBytes, ctx, ledgerGuard, record);
        timings.publicationMs = Date.now() - job.publicationStartedAt;
        await this.persistFailedOutcome(job, outcome, ctx);
        return outcome;
    }

    /** Consume a single, freshly authenticated batch result after resolving the source again. */
    private async tryBatchResult(job: ResolvedJob, ctx: JobExecutionContext, recordId: number): Promise<Uint8Array | null> {
        const hint = this.resumeHints.get(job.sourceKey);
        if (!hint) return null;
        const url = hint.getUrl;
        clearResultUrl(hint);
        if (!hint.accountIsCurrent()) {
            this.resumeHints.delete(job.sourceKey);
            throw new OcrAbort();
        }
        const age = hint.settledAt === undefined ? undefined : Date.now() - hint.settledAt;
        if (age !== undefined) job.timings.pollToResumeMs = age;
        if (!url || !job.onRead || !matchesTicket(hint, job, recordId)
            || age === undefined || age < 0 || age >= RESULT_URL_TTL_MS) return null;
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        try {
            const bytes = await this.download(url, job, ctx, true);
            if (!hint.accountIsCurrent()) throw new OcrAbort();
            job.timings.reused = true;
            this.resumeHints.delete(job.sourceKey);
            return bytes;
        } catch (error) {
            if (error instanceof OcrAbort || !hint.accountIsCurrent()) throw new OcrAbort();
            this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
            // Refresh via authenticated status once. The normal path handles
            // deleted jobs, queued jobs and transport retries.
            job.timings.refresh = true;
            return null;
        }
    }

    /** Resolve a ready GET URL, reusing a valid resume hint when available. */
    private async resolveReady(
        job: ResolvedJob,
        ctx: JobExecutionContext,
        recordId: number,
    ): Promise<{ getUrl: string } | { outcome: JobOutcome }> {
        const { requestContext } = job;
        const hint = this.resumeHints.get(job.sourceKey);
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        if (hint?.fileHash === job.fileHash && !(requestContext === 'interactive' && hint.requestContext !== 'interactive')) {
            logger(`OcrExecutor: ${job.sourceKey} resuming OCR backend job ${hint.jobId}`, 3);
            const resumed = await this.resumeByJobId(hint.jobId, job, ctx, recordId);
            if (!('fallback' in resumed)) {
                // Keep hints only for outcomes that are resumed on a later claim.
                const willResume =
                    'outcome' in resumed
                    && (resumed.outcome.kind === 'defer' || resumed.outcome.kind === 'release');
                if (!willResume) this.resumeHints.delete(job.sourceKey);
                return resumed;
            }
            // This backend job cannot be resumed, so request again.
            logger(`OcrExecutor: ${job.sourceKey} resume unavailable for ${hint.jobId}; requesting OCR again`, 3);
            this.resumeHints.delete(job.sourceKey);
        } else if (hint) {
            // Attachment content changed since the hint was recorded.
            logger(`OcrExecutor: ${job.sourceKey} discarded stale OCR resume hint for changed file hash`, 3);
            this.resumeHints.delete(job.sourceKey);
        }

        logger(`OcrExecutor: ${job.sourceKey} requesting OCR (pages=${job.pageCount})`, 3);
        const startedAt = Date.now();
        const requestResult = await ocrApiClient.requestOcr(
            job.fileHash, job.pageCount, requestContext, job.onRead,
            () => this.throwIfLibraryUnavailable(job.item.libraryID, ctx),
        );
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        job.timings.requestMs = Date.now() - startedAt;
        return this.resolveToReadyGetUrl(requestResult, job, ctx, recordId);
    }

    /**
     * Check an existing backend job once. Completed jobs finish in this slot;
     * queued jobs park again, and non-resumable states fall back to /ocr/request.
     */
    private async resumeByJobId(
        jobId: string,
        job: ResolvedJob,
        ctx: JobExecutionContext,
        recordId: number,
    ): Promise<{ getUrl: string } | { outcome: JobOutcome } | { fallback: true }> {
        const startedAt = Date.now();
        let status: OcrStatusResponse;
        try {
            status = await ocrApiClient.status(jobId, () => this.throwIfLibraryUnavailable(job.item.libraryID, ctx));
        } catch (error) {
            if (isApiError(error) && error.status === 404) {
                // Missing rows are re-created or rejoined through /ocr/request.
                logger(`OcrExecutor: ${job.sourceKey} OCR backend job ${jobId} was not found`, 3);
                return { fallback: true };
            }
            throw error;
        }
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        job.timings.statusMs = Date.now() - startedAt;
        logger(`OcrExecutor: ${job.sourceKey} resumed OCR backend job ${jobId}: ${status.status}`, 3);

        switch (status.status) {
            case 'completed':
                if (status.get_url) return { getUrl: status.get_url };
                return { outcome: { kind: 'retry', error: 'ocr_completed_without_url', reason: 'ocr_completed_without_url' } };
            case 'failed':
                return { outcome: this.failureOutcome(job, status.error) };
            case 'queued':
                return this.defer(jobId, job, recordId);
            case 'pending':
                // /ocr/status cannot provide upload URLs.
                return { fallback: true };
        }
    }

    // ----------------------------------------------------------------------
    // Resolve attachment, file, hash, and page count.
    // ----------------------------------------------------------------------

    private async resolveJob(
        record: BackgroundJobRecord,
        ctx: JobExecutionContext,
        timings: AttemptTimings,
    ): Promise<{ job: ResolvedJob } | { outcome: JobOutcome }> {
        let item: Zotero.Item | null = null;
        if (!Zotero.Beaver.libraryScopeInitialized) {
            // Normally the lane is unregistered while scope is unknown. Release
            // defensively in case readiness changes after the row is claimed.
            return { outcome: { kind: 'release', reason: 'library_scope_uninitialized' } };
        } else if (record.libraryId === UNRESOLVED_LIBRARY_ID) {
            logger(
                `OcrExecutor: library not available on this device for ${record.libraryId}-${record.zoteroKey}`,
                1,
            );
        } else if (!(Zotero.Beaver.searchableLibraryIds ?? []).includes(record.libraryId)) {
            logger(
                `OcrExecutor: ${record.libraryId}-${record.zoteroKey} skipped (library_excluded)`,
                2,
            );
            return { outcome: { kind: 'complete', reason: 'library_excluded' } };
        } else {
            try {
                item = (await Zotero.Items.getByLibraryAndKeyAsync(
                    record.libraryId,
                    record.zoteroKey,
                )) || null;
            } catch (e) {
                logger(`OcrExecutor: getByLibraryAndKeyAsync failed for ${record.libraryId}-${record.zoteroKey}: ${e}`, 1);
            }
            this.throwIfLibraryUnavailable(record.libraryId, ctx);
        }
        if (item?.parentID) await Zotero.Items.getAsync(item.parentID);
        this.throwIfLibraryUnavailable(record.libraryId, ctx);
        const trashState = item ? safeIsInTrash(item) : null;
        if (item && trashState === null) {
            return { outcome: { kind: 'retry', error: 'trash_state_unavailable' } };
        }
        if (!item || trashState === true) {
            return { outcome: { kind: 'complete', reason: !item ? 'item_missing' : 'in_trash' } };
        }
        const resolvedItem = item;

        // Resolve a local path or a supported remote source. OCR needs the scan
        // bytes (to upload) and a stable identity (to key the cache). Remote-only
        // sources are downloaded in-memory like every other extraction path; the
        // `accessRemoteFiles` gate is already enforced by resolveAttachmentFileSource,
        // and it is the only download permission — a backfill ticket is the same
        // access as an on-demand one, just at library scale.
        const sourceAt = Date.now();
        const source = await resolveAttachmentFileSource({
            item: resolvedItem,
            localSizeStrategy: 'zotero-total',
        });
        this.throwIfLibraryUnavailable(record.libraryId, ctx);
        timings.sourceMs = Date.now() - sourceAt;
        if (source.kind === 'error' && source.code === 'file_permission_denied') {
            throw new OcrFileAccessDeniedError();
        }
        if (source.kind === 'error') {
            await ctx.db.recordAttachmentReadingOutcome({
                libraryId: record.libraryId, zoteroKey: record.zoteroKey,
                contentKind: 'pdf', errorCode: source.code, attemptedAt: Date.now(),
            });
            if (source.code === 'file_too_large') {
                return { outcome: { kind: 'complete', reason: 'file_too_large' } };
            }
            // Not available locally. Distinguish "on server but remote access is
            // disabled" from "not retrievable" so the skip is observable. Recorded
            // as `complete` (no permanent-failure row), so detection re-enqueues
            // once the file becomes local.
            const reason = source.remoteAvailable ? 'file_not_local_remote' : 'file_not_local';
            logger(`OcrExecutor: ${record.libraryId}-${record.zoteroKey} skipped (${reason})`, 2);
            return { outcome: { kind: 'complete', reason } };
        }

        const fileSource = source.source;
        const isRemoteOnly = fileSource.isRemoteOnly;
        const filePath = fileSource.filePath;

        // attachmentHash hashes the local file and is undefined for remote-only
        // items; the server MD5 is the same content hash, so backend OCR
        // dedup stays consistent across machines.
        const hashAt = Date.now();
        let fileHash: string | undefined;
        if (isRemoteOnly) {
            fileHash = (await getRemoteFileHash(resolvedItem)) || undefined;
        } else {
            try {
                fileHash = await resolvedItem.attachmentHash;
            } catch (e) {
                logger(`OcrExecutor: attachmentHash failed for ${record.libraryId}-${record.zoteroKey}: ${e}`, 1);
            }
            this.throwIfLibraryUnavailable(record.libraryId, ctx);
        }
        timings.hashMs = Date.now() - hashAt;
        timings.remote = isRemoteOnly;
        if (!fileHash) {
            return { outcome: { kind: 'complete', reason: 'no_file_hash' } };
        }

        // A page count alone does not establish that OCR is still needed: a
        // replacement PDF with native text has one too. The cache validates the
        // current source identity, and its no-text verdict must agree with the
        // processing ledger for the file hash we are about to send to OCR.
        // A retained OCR preparation of this exact source that an extraction
        // update made unservable is the same evidence: the source is a scan,
        // and a processed scan (`done`) is prepared again from its artifact.
        let meta = await this.resolveSourceMetadata(resolvedItem, filePath);
        this.throwIfLibraryUnavailable(record.libraryId, ctx);
        let repreparation = await this.resolveProtectedRepreparation(resolvedItem, filePath);
        this.throwIfLibraryUnavailable(record.libraryId, ctx);
        let state = await ctx.db.getAttachmentProcessingState(record.libraryId, record.zoteroKey);
        this.throwIfLibraryUnavailable(record.libraryId, ctx);
        const parkedForAdmission = state?.lastError === OCR_SERVICE_UNAVAILABLE;
        const currentDetection = () => state?.fileHash === fileHash
            && state.extractStatus === 'done';
        const detectedScan = () => meta?.errorCode === 'no_text_layer' || repreparation !== null;
        const needsOcr = () => detectedScan()
            && currentDetection()
            && (state?.ocrStatus === 'needed'
                || ((record.payload?.prepare_cache === true || repreparation !== null)
                    && state?.ocrStatus === 'done'));
        const detectedPageCount = () => meta?.pageCount ?? repreparation?.pageCount ?? null;
        const hasDetectionMetadata = () => needsOcr()
            && Number.isInteger(detectedPageCount()) && (detectedPageCount() ?? 0) >= 1;

        if (!hasDetectionMetadata()) {
            if (currentDetection() && state?.ocrStatus === 'na' && meta && meta.errorCode === null) {
                return { outcome: { kind: 'complete', reason: 'ocr_not_needed' } };
            }
            // Missing or conflicting evidence needs normal detection. It can
            // recognize a new scan as well as a native-text replacement.
            const recoveryAt = Date.now();
            const recovery = await new DocumentExtractExecutor().execute({
                ...record, jobType: 'document_extract', contentKind: 'pdf', payloadKind: 'structured',
                payload: { ...record.payload, content_kind: 'pdf', maxPages: null, timeoutSeconds: 120 },
            }, ctx);
            this.throwIfLibraryUnavailable(record.libraryId, ctx);
            timings.recoveryMs = Date.now() - recoveryAt;
            if (recovery.kind !== 'complete') return { outcome: recovery };
            state = await ctx.db.getAttachmentProcessingState(record.libraryId, record.zoteroKey);
            this.throwIfLibraryUnavailable(record.libraryId, ctx);
            meta = await this.resolveSourceMetadata(resolvedItem, filePath);
            this.throwIfLibraryUnavailable(record.libraryId, ctx);
            repreparation = await this.resolveProtectedRepreparation(resolvedItem, filePath);
            this.throwIfLibraryUnavailable(record.libraryId, ctx);
            if (recovery.reason !== 'needs_ocr' || !currentDetection()
                || (state?.ocrStatus !== 'needed'
                    && !((record.payload?.prepare_cache === true || repreparation !== null)
                        && state?.ocrStatus === 'done'))
                || (meta !== null && !detectedScan())) {
                return { outcome: recovery };
            }
        }
        const pageCount = detectedPageCount();
        if (!Number.isInteger(pageCount) || pageCount == null || pageCount < 1) {
            await ctx.db.markAttachmentOcrFailed(record.libraryId, record.zoteroKey, fileHash,
                'ocr_metadata_unavailable: Detection could not recover a page count');
            return { outcome: { kind: 'complete', reason: 'ocr_metadata_unavailable' } };
        }
        const sourceSizeBytes = isRemoteOnly
            ? (meta?.sourceSizeBytes ?? repreparation?.sourceSizeBytes ?? 0) : 0;

        // Lazy, memoized: only the first-time `pending` upload path reads/downloads
        // bytes; a cache hit (`ready`) or rejoin (`queued`) never loads the original.
        let bytesPromise: Promise<Uint8Array> | undefined;
        const loadOriginalBytes = () =>
            (bytesPromise ??= this.loadOriginalBytes(resolvedItem, fileSource, ctx));

        logger(`OcrExecutor: ${record.libraryId}-${record.zoteroKey} resolved OCR source (pages=${pageCount}${isRemoteOnly ? '; remote' : ''})`, 3);
        return {
            job: {
                timings,
                onRead: this.onReadJobs.has(ctx),
                requestContext: record.payload?.request_context ?? 'backfill',
                item: resolvedItem,
                source: fileSource,
                filePath,
                fileHash,
                pageCount,
                sourceSizeBytes,
                sourceKey: `${record.libraryId}-${record.zoteroKey}`,
                parkedForAdmission,
                loadOriginalBytes,
            },
        };
    }

    /** Detection verdict, page count, and byte length for the current source. */
    private async resolveSourceMetadata(
        item: Zotero.Item,
        filePath: string,
    ): Promise<{ pageCount: number | null; sourceSizeBytes: number; errorCode: string | null } | null> {
        const cache = Zotero.Beaver?.documentCache;
        if (!cache) return null;
        const meta = await cache
            .getMetadata({ libraryId: item.libraryID, zoteroKey: item.key }, filePath)
            .catch(() => null);
        if (!meta) return null;
        return {
            pageCount: meta.pageCount ?? null,
            sourceSizeBytes: meta.sourceSizeBytes ?? 0,
            errorCode: meta.errorCode ?? null,
        };
    }

    /** Retained OCR preparation of the current source that must be prepared again. */
    private async resolveProtectedRepreparation(
        item: Zotero.Item,
        filePath: string,
    ): Promise<ProtectedRepreparation | null> {
        const cache = Zotero.Beaver?.documentCache;
        if (!cache) return null;
        return cache
            .getProtectedRepreparation({ libraryId: item.libraryID, zoteroKey: item.key }, filePath)
            .catch(() => null);
    }

    /**
     * Read (local) or download (remote, in-memory) the original scan bytes. Remote
     * downloads honor the abort signal only when a `throwIfTimedOut` callback is
     * also passed; the underlying HTTP is otherwise bounded by the download timeout.
     */
    private async loadOriginalBytes(
        item: Zotero.Item,
        source: AttachmentFileSource,
        ctx: JobExecutionContext,
    ): Promise<Uint8Array> {
        this.throwIfLibraryUnavailable(item.libraryID, ctx);
        if (source.kind === 'local') {
            let data: Uint8Array;
            try {
                data = await IOUtils.read(source.filePath);
            } catch (error) {
                if (isFileAccessDeniedError(error)) throw new OcrFileAccessDeniedError();
                throw error;
            }
            this.throwIfLibraryUnavailable(item.libraryID, ctx);
            return data;
        }
        // Re-read the download permission instead of trusting the resolve that
        // produced this source. A whole backend round trip sits between the two
        // (this load runs lazily, only once `/ocr/request` has asked for an
        // upload), which is ample time for the user to turn remote file access
        // off — and `loadAttachmentData` would honour the resolved source
        // regardless. Releasing rather than failing keeps the row intact: the
        // next claim re-resolves, gets a local-only answer and retires the job.
        if (!isRemoteAccessAvailable(item)) {
            logger(`OcrExecutor: ${item.libraryID}-${item.key} remote file access withdrawn before download`, 2);
            throw new OcrAbort();
        }
        const result = await loadAttachmentData({
            item,
            source,
            signal: ctx.externalAbortSignal,
            throwIfTimedOut: (phase) => {
                if (ctx.externalAbortSignal.aborted) throw new ExternalAbortError(phase);
            },
        });
        if (result.kind === 'error') {
            throw new OcrRemoteLoadError(result.code, result.permanent === true);
        }
        this.throwIfLibraryUnavailable(item.libraryID, ctx);
        return result.data;
    }

    // ----------------------------------------------------------------------
    // Request OCR, then park the job for slot-free backend polling.
    // ----------------------------------------------------------------------

    private async resolveToReadyGetUrl(
        request: OcrRequestResponse,
        job: ResolvedJob,
        ctx: JobExecutionContext,
        recordId: number,
    ): Promise<{ getUrl: string } | { outcome: JobOutcome }> {
        logger(`OcrExecutor: ${job.sourceKey} OCR request response: ${request.status}`, 3);
        switch (request.status) {
            case 'disabled':
                // Keep the stage retryable, but record why it is not active work.
                // The reconciler's periodic admission probe requests OCR again.
                await ctx.db.markAttachmentOcrUnavailable(
                    job.item.libraryID,
                    job.item.key,
                    job.fileHash,
                    OCR_SERVICE_UNAVAILABLE,
                );
                logger(`OcrExecutor: ${job.sourceKey} OCR service is temporarily unavailable`, 3);
                return { outcome: { kind: 'complete', reason: 'ocr_disabled' } };
            case 'rejected':
                logger(`OcrExecutor: ${job.sourceKey} rejected (${request.reason}; ${request.page_count}/${request.limit})`, 2);
                return { outcome: this.terminal(job, `ocr_${request.reason ?? 'rejected'}`,
                    `ocr_${request.reason ?? 'rejected'}: ${request.page_count} pages exceeds OCR limit ${request.limit}`) };
            case 'failed':
                return { outcome: this.failureOutcome(job, request.error) };
            case 'ready':
                await this.markAdmitted(job, ctx);
                logger(`OcrExecutor: ${job.sourceKey} OCR cache hit; downloading searchable PDF`, 3);
                if (request.get_url) return { getUrl: request.get_url };
                return { outcome: { kind: 'retry', error: 'ocr_ready_without_url', reason: 'ocr_ready_without_url' } };
            case 'pending': {
                if (!request.job_id || !request.put_url) {
                    return { outcome: { kind: 'retry', error: 'ocr_pending_without_put_url', reason: 'ocr_pending_without_put_url' } };
                }
                await this.markAdmitted(job, ctx);
                await this.upload(request.put_url, job, ctx);
                logger(`OcrExecutor: ${job.sourceKey} marking OCR upload complete for backend job ${request.job_id}`, 3);
                const confirmAt = Date.now();
                await ocrApiClient.markUploaded(request.job_id,
                    () => this.throwIfLibraryUnavailable(job.item.libraryID, ctx));
                this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
                job.timings.confirmMs = Date.now() - confirmAt;
                return this.defer(request.job_id, job, recordId);
            }
            case 'queued':
                if (!request.job_id) {
                    return { outcome: { kind: 'retry', error: 'ocr_queued_without_job_id', reason: 'ocr_queued_without_job_id' } };
                }
                await this.markAdmitted(job, ctx);
                logger(`OcrExecutor: ${job.sourceKey} joined queued OCR backend job ${request.job_id}`, 3);
                return this.defer(request.job_id, job, recordId);
        }
    }

    /** Clear this attachment's unavailable marker and resume the others it was parked with. */
    private async markAdmitted(job: ResolvedJob, ctx: JobExecutionContext): Promise<void> {
        const cleared = await ctx.db.clearAttachmentOcrUnavailable(job.item.libraryID, job.item.key, job.fileHash);
        if (cleared || job.parkedForAdmission) {
            Zotero.Beaver?.processingReconciler?.notifyOcrAdmissionReopened();
        }
    }

    private async upload(
        putUrl: string,
        job: ResolvedJob,
        ctx: JobExecutionContext,
    ): Promise<void> {
        // Read (local) or download (remote, in-memory) the scan bytes lazily, only
        // on the pending path where an upload is actually needed — a cache hit
        // (`ready`) or rejoin (`queued`) never loads the file. `loadOriginalBytes`
        // memoizes so the bytes are loaded at most once per job.
        const readAt = Date.now();
        const bytes = await job.loadOriginalBytes();
        job.timings.readMs = Date.now() - readAt;
        job.timings.uploadBytes = bytes.length;
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        logger(`OcrExecutor: ${job.sourceKey} uploading source PDF for OCR (${(bytes.length / 1024 / 1024).toFixed(2)}MB)`, 3);
        const putAt = Date.now();
        await putBytesToSignedUrl(putUrl, bytes, {
            contentType: 'application/pdf',
            signal: ctx.externalAbortSignal,
        });
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        job.timings.putMs = Date.now() - putAt;
        logger(`OcrExecutor: ${job.sourceKey} uploaded source PDF for OCR`, 3);
    }

    // ----------------------------------------------------------------------
    // Park the job: free the slot, let the shared poller track the backend job.
    // ----------------------------------------------------------------------

    /**
     * Park the queue row and track the backend job without holding a lane slot.
     * The resume hint lets the next claim continue this backend job.
     */
    private defer(
        jobId: string,
        job: ResolvedJob,
        recordId: number,
    ): { outcome: JobOutcome } {
        // A re-claim can overlap an active poll. Preserve its hint only for
        // the same job, ticket and account so its result still reaches resume.
        const current = this.resumeHints.get(job.sourceKey);
        if (!this.tracks.has(job.sourceKey) || current?.jobId !== jobId
            || !matchesTicket(current, job, recordId) || !current.accountIsCurrent()) {
            const hint: ResumeHint = {
                jobId, recordId, fileHash: job.fileHash, requestContext: job.requestContext,
                onRead: job.onRead, accountIsCurrent: captureAccountGuard(),
            };
            this.resumeHints.set(job.sourceKey, hint);
            this.startTracking(hint, job.sourceKey, job.item.libraryID);
        }
        logger(`OcrExecutor: ${job.sourceKey} parked queue row while backend job ${jobId} runs`, 3);
        return { outcome: { kind: 'defer', reason: 'ocr_polling' } };
    }

    /**
     * Start the single slot-free poll for this attachment. Terminal states wake
     * the parked row; timeouts let the visibility window re-surface it.
     * Keep the resolved job and its scan bytes out of the poll closures.
     */
    private startTracking(hint: ResumeHint, sourceKey: string, libraryId: number): void {
        const { jobId, recordId } = hint;
        // One live track per attachment. If a slow backend job outlives the
        // visibility window and the row re-surfaces, the re-claim defers again
        // without starting a second poll for the same source.
        if (this.tracks.has(sourceKey)) {
            logger(`OcrExecutor: ${sourceKey} OCR backend job ${jobId} already being tracked`, 4);
            return;
        }

        const abort = new AbortController();
        const startedAt = Date.now();
        const deadline = startedAt + OCR_TRACK_BUDGET_MS;
        const inScope = () => hint.accountIsCurrent() && isLibraryInScope(libraryId) && hasOcrAccessFor(hint.onRead);
        logger(`OcrExecutor: ${sourceKey} tracking OCR backend job ${jobId}`, 3);
        const promise = this.poller
            .poll(jobId, { deadline, signal: abort.signal, inScope })
            .then((result) => {
                if (abort.signal.aborted || !hint.accountIsCurrent() || Zotero.__beaverShuttingDown) return;
                hint.settledAt = Date.now();
                logOcrTiming('poll', { row: recordId, elapsedMs: hint.settledAt - startedAt, completed: result.kind === 'completed' });
                if (result.kind === 'completed' && result.getUrl && hint.onRead && inScope()
                    && this.resumeHints.get(sourceKey) === hint && Zotero.Beaver.account?.getSnapshot().session) {
                    rememberResultUrl(hint, result.getUrl);
                }
                return this.wakeOnSettle(sourceKey, hint, result);
            })
            // Dispose/shutdown aborts the poll; there is no row to wake.
            .catch(() => undefined)
            .finally(() => {
                const current = this.tracks.get(sourceKey);
                if (current && current.abort === abort) {
                    this.tracks.delete(sourceKey);
                }
            });
        this.tracks.set(sourceKey, { promise, abort });
    }

    /**
     * Re-arm the parked queue row after a terminal backend status.
     */
    private async wakeOnSettle(
        sourceKey: string,
        hint: ResumeHint,
        result: OcrPollResult,
    ): Promise<void> {
        // Timeout: leave the row parked; its visibility window re-surfaces it
        // and the next claim resumes via the stored hint.
        if (result.kind === 'timeout') {
            logger(`OcrExecutor: ${sourceKey} OCR backend tracking timed out; queue visibility will resume it`, 3);
            return;
        }
        if (Zotero.__beaverShuttingDown === true) return;
        logger(`OcrExecutor: ${sourceKey} OCR backend settled (${result.kind}); waking queue row`, 3);

        const db = Zotero.Beaver?.db;
        if (!db) return;
        try {
            // Make the parked row claimable; the next claim resumes the backend
            // job (resume hint) and runs the download + re-extract. Claims order
            // by priority, then `available_at`, so 0 puts a finished result ahead
            // of same-priority scans that still wait for their upload.
            await db.releaseBackgroundJob(hint.recordId, 0);
        } catch (error) {
            logger(`OcrExecutor: ${sourceKey} wake release failed: ${error}`, 2);
            return;
        }
        Zotero.Beaver?.backgroundExtractor?.notify(hint.onRead ? 'ocr' : undefined);
    }

    // ----------------------------------------------------------------------
    // Download, re-extract, and cache.
    // ----------------------------------------------------------------------

    private async download(
        getUrl: string,
        job: ResolvedJob,
        ctx: JobExecutionContext,
        fromBatch = false,
    ): Promise<Uint8Array> {
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        logger(`OcrExecutor: ${job.sourceKey} downloading OCR searchable PDF`, 3);
        const startedAt = Date.now();
        const bytes = await getBytesFromSignedUrl(getUrl, {
            signal: ctx.externalAbortSignal, retries: fromBatch ? 0 : undefined,
        });
        job.downloadMs = Date.now() - startedAt;
        job.timings.downloadMs = job.downloadMs;
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        logger(`OcrExecutor: ${job.sourceKey} downloaded OCR searchable PDF (${(bytes.length / 1024 / 1024).toFixed(2)}MB)`, 3);
        return bytes;
    }

    private async reextractAndCache(
        job: ResolvedJob,
        ocrBytes: Uint8Array,
        ctx: JobExecutionContext,
        ledgerGuard: AttachmentProcessingStateRecord | null,
        record: BackgroundJobRecord,
    ): Promise<JobOutcome> {
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
        // Hand the MuPDF extraction to the serialized background lane.
        logger(`OcrExecutor: ${job.sourceKey} re-extracting OCR searchable PDF`, 3);
        const attemptedAt = Date.now();
        const result = await ctx.runOnMuPDFWorker(async () => {
            if (await shouldStopCachePreparation(record)) return null;
            this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
            return extractPdfBytesAndCacheAsOriginalAttachment({
                item: job.item,
                filePath: job.filePath,
                ocrBytes,
                expectedPageCount: job.pageCount,
                expectedFileHash: job.fileHash,
                isRemoteOnly: job.source.isRemoteOnly,
                sourceSizeBytes: job.sourceSizeBytes,
                workerName: 'background',
                abortSignal: ctx.externalAbortSignal,
            });
        });
        if (!result) return { kind: 'complete', reason: 'cache_budget_reached' };
        this.throwIfLibraryUnavailable(job.item.libraryID, ctx);

        switch (result.kind) {
            case 'ok':
                // Re-extraction succeeded; clear any stale OCR failure backoff.
                await ctx.db
                    .clearDocumentProcessingFailure(job.fileHash, 'ocr', OCR_ENGINE_VERSION)
                    .catch(() => undefined);
                {
                    const cache = Zotero.Beaver?.documentCache;
                    const document = await cache?.getResult(
                        { libraryId: job.item.libraryID, zoteroKey: job.item.key },
                        'structured',
                        job.filePath,
                    );
                    if (!document) {
                        return { kind: 'retry', error: 'ocr_cache_missing_after_reextract' };
                    }
                    const previous = await ctx.db.getAttachmentProcessingState(
                        job.item.libraryID,
                        job.item.key,
                    );
                    const structuredDocumentHash = await computeStructuredDocumentHash(
                        'pdf',
                        document as any,
                    );
                    const verifyAt = Date.now();
                    const currentHash = job.source.isRemoteOnly
                        ? await getRemoteFileHash(job.item) : await job.item.attachmentHash;
                    this.throwIfLibraryUnavailable(job.item.libraryID, ctx);
                    job.timings.verifyMs = Date.now() - verifyAt;
                    if (currentHash !== job.fileHash) {
                        return { kind: 'retry', error: 'ocr_source_changed', reason: 'source_changed' };
                    }
                    const applied = await ctx.db.markAttachmentOcrDone({
                        attemptedAt,
                        libraryId: job.item.libraryID,
                        zoteroKey: job.item.key,
                        fileHash: job.fileHash,
                        ocrEngineVersion: OCR_ENGINE_VERSION,
                        structuredDocumentHash,
                        expectedOcrStatus: ledgerGuard?.ocrStatus ?? null,
                        expectedOcrEngineVersion: ledgerGuard?.ocrEngineVersion ?? null,
                        expectedExtractStatus: ledgerGuard?.extractStatus ?? null,
                    });
                    if (!applied) return { kind: 'complete', reason: 'stale_completion_ignored' };
                    this.reportTerminalOutcome(job, ctx, 'ocr_extracted');
                    if (
                        applied
                        && previous?.structuredDocumentHash !== structuredDocumentHash
                        && Zotero.Beaver?.hasSearchIndexAccess === true
                        && backgroundProcessingEnabled()
                    ) {
                        await ctx.enqueue({
                            jobType: 'fulltext_upsert',
                            libraryId: job.item.libraryID,
                            itemId: job.item.id,
                            zoteroKey: job.item.key,
                            contentKind: 'pdf',
                            payloadKind: 'structured',
                            priority: BACKGROUND_UPSERT_PRIORITY,
                            payload: buildIndexJobPayload('pdf', {
                                docHash: structuredDocumentHash,
                            }),
                            now: Date.now(),
                        });
                    }
                }
                logger(`OcrExecutor: ${job.sourceKey} OCR'd + cached (pages=${result.pageCount})`, 3);
                return { kind: 'complete', reason: 'ocr_ok' };
            case 'no_text':
                // OCR ran but produced no usable text; terminal for this engine.
                logger(`OcrExecutor: ${job.sourceKey} OCR re-extract found no usable text`, 2);
                this.reportTerminalOutcome(job, ctx, OCR_TERMINAL_NO_TEXT);
                return this.terminal(job, OCR_TERMINAL_NO_TEXT, 'OCR produced no usable text layer');
            case 'geometry_mismatch':
                // Geometry mismatches would misplace coordinate-based highlights.
                logger(`OcrExecutor: ${job.sourceKey} geometry mismatch: ${result.detail}`, 1);
                this.reportTerminalOutcome(job, ctx, OCR_TERMINAL_GEOMETRY, result.detail);
                return this.terminal(job, OCR_TERMINAL_GEOMETRY, `OCR geometry mismatch: ${result.detail}`);
            case 'aborted':
                return { kind: 'release', reason: 'aborted' };
            case 'source_changed':
                return { kind: 'retry', error: 'ocr_source_changed', reason: 'source_changed' };
            case 'unavailable':
                logger(`OcrExecutor: ${job.sourceKey} OCR re-extract unavailable (${result.reason})`, 2);
                return { kind: 'complete', reason: `ocr_${result.reason}` };
            case 'error':
                logger(`OcrExecutor: ${job.sourceKey} OCR re-extract failed: ${result.message}`, 2);
                return { kind: 'retry', error: `ocr_reextract: ${result.message}`, reason: 'ocr_reextract_failed' };
        }
    }

    // ----------------------------------------------------------------------
    // Shared helpers
    // ----------------------------------------------------------------------

    /** Map a backend failure to retry (transient) or terminal (permanent). */
    private failureOutcome(job: ResolvedJob, error: OcrError | null | undefined): JobOutcome {
        if (error?.kind === 'permanent') {
            logger(`OcrExecutor: ${job.sourceKey} OCR backend permanent failure: ${error.code}: ${error.message}`, 2);
            return this.terminal(job, OCR_TERMINAL_FAILED, `${error.code}: ${error.message}`);
        }
        const detail = error ? `${error.code}: ${error.message}` : 'unknown';
        logger(`OcrExecutor: ${job.sourceKey} OCR backend transient failure: ${detail}`, 2);
        return { kind: 'retry', error: `ocr_backend_failed: ${detail}`, reason: 'ocr_backend_failed' };
    }

    private terminal(job: ResolvedJob, terminalCode: string, message: string): JobOutcome {
        return {
            kind: 'failPermanent',
            failure: {
                fileHash: job.fileHash,
                task: 'ocr',
                engineVersion: OCR_ENGINE_VERSION,
                sourceType: 'zotero',
                sourceKey: job.sourceKey,
                error: message,
                terminalCode,
            },
            reason: `terminal:${terminalCode}`,
        };
    }

    private async persistFailedOutcome(
        job: ResolvedJob,
        outcome: JobOutcome,
        ctx: JobExecutionContext,
    ): Promise<void> {
        if (outcome.kind !== 'failPermanent') return;
        await ctx.db.markAttachmentOcrFailed(
            job.item.libraryID,
            job.item.key,
            job.fileHash,
            outcome.failure.terminalCode === OCR_TERMINAL_NO_TEXT
                ? `${OCR_TERMINAL_NO_TEXT}: ${outcome.failure.error}`
                : outcome.failure.error,
        );
    }

    /** Best-effort telemetry after local validation and ledger publication. */
    private reportTerminalOutcome(job: ResolvedJob, ctx: JobExecutionContext, outcomeCode: string, detail?: string): void {
        void ocrApiClient
            .reportOutcome({
                file_hash: job.fileHash,
                source_ref: job.sourceKey,
                download_ms: job.downloadMs,
                publication_ms: job.publicationStartedAt == null ? undefined : Date.now() - job.publicationStartedAt,
                quality_result: outcomeCode === 'ocr_extracted' ? 'text_and_geometry_passed' : outcomeCode,
                outcome_code: outcomeCode,
                engine_version: OCR_ENGINE_VERSION,
                page_count: job.pageCount,
                detail: detail?.slice(0, OCR_OUTCOME_DETAIL_MAX),
            }, () => this.throwIfLibraryUnavailable(job.item.libraryID, ctx))
            .catch((error) => {
                logger(`OcrExecutor: failed to report ${outcomeCode} for ${job.sourceKey}: ${error}`, 2);
            });
    }

    private throwIfAborted(ctx: JobExecutionContext): void {
        if (ctx.externalAbortSignal.aborted) throw new OcrAbort();
    }

    private throwIfLibraryUnavailable(libraryId: number, ctx: JobExecutionContext): void {
        this.throwIfAborted(ctx);
        if (
            !hasOcrAccessFor(this.onReadJobs.has(ctx))
            || !Zotero.Beaver.libraryScopeInitialized
            || !(Zotero.Beaver.searchableLibraryIds ?? []).includes(libraryId)
        ) {
            throw new OcrAbort();
        }
    }
}
