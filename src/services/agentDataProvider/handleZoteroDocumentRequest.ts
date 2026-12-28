import { recordReadingOutcome } from '../documentExtraction/readingOutcome';
/**
 * Whole-document extraction handler for zotero_document_request.
 *
 * Resolves the request to a readable attachment, then dispatches by content
 * kind. Plain text is read directly (no document cache). PDFs and EPUBs use
 * shared extraction helpers. On a hot-path PDF timeout it enqueues a
 * `document_extract` background job; EPUB timeouts are returned directly.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import {
    WSZoteroDocumentRequest,
    WSZoteroDocumentResponse,
} from '@beaver/agent-core/protocol/agentProtocol';
import type { ServedAttachmentDiagnostics, WSDocumentTimings, WSFileDownloadReport, ZoteroDocumentErrorCode } from '@beaver/agent-core/protocol/agentProtocol';
import type { AttachmentStub, ItemStub } from '@beaver/agent-core/types/zotero';
import {
    extractAndCacheEpubDocument,
    extractAndCacheResolvedPdfDocument,
    extractAndCacheSnapshotDocument,
    readCachedRemoteDocument,
    type ExtractAndCacheResult,
    type PdfDocumentTimings,
} from '../documentExtractionCore';
import { ocrReadWaitMs, prepareScanForRead } from '../ocr/ocrOnRead';
import {
    extractTextDocument,
    fileAccessDeniedMessage,
    loadAttachmentData,
    remoteFileMissingMessage,
    resolveToReadableAttachment,
    resolveAttachmentFileSource,
} from '../documentExtraction';
import { readableToExtractKind, type ExtractContentKind, type ReadableContentKind, type OcrReason } from '@beaver/agent-core/extract/document/shared/contentKinds';
import type { DocumentExtractResult } from '@beaver/agent-core/extract/document/shared/documentExtractResult';
import { toBackendDocumentPayload } from '../documentExtraction/backendDocumentPayload';
import {
    isCurrentExtractionSchemaVersion,
    unsupportedSchemaVersionMessage,
} from '../documentExtraction/shared/extractionSchemaVersions';
import {
    DEFAULT_PAGES_TIMEOUT_SECONDS,
    MAX_PDF_TIMEOUT_SECONDS,
    TimeoutError,
    awaitWithRequestAbort,
    createTimeoutController,
} from './timeout';
// Hot-path handler keeps the remote-download-failed popup behavior by
// passing the popup notifier through `onRemoteDownloadFailure`. The
// background extractor deliberately omits it.
import {
    notifyRemoteDownloadFailure,
    notifyRemoteFileNotSynced,
    preflightZoteroAttachmentRequest,
    isLibrarySearchable,
    validateZoteroItemReference,
} from './utils';
import { EXTERNAL_LIBRARY_ID, resolveExternalFile } from '../externalFiles';
// Identification only — `tableItemIdentity` is the esbuild-safe half of the
// stored-table subsystem (see its module comment); `tableItem`/`tableStore`
// must never be imported from here.
import { isTableAttachment } from '../artifacts/tableItemIdentity';
import {
    fileLabelForKind,
    prepareFileForRead,
    readDownloadOptions,
    type AgentReadOptions,
    type FileReadPreparation,
} from '../documentExtraction/fileDownload';
import { effectiveMaxFileSizeMB } from '@beaver/agent-core/transport/attachmentLimits';
import { withWorkerDiagnostics } from './workerDiagnostics';
import type { ExternalFileRecord } from '../database';
import { serializeAttachmentStub, serializeItemStub } from '../../utils/zoteroSerializers';
import { getBestAttachmentBatch } from '../documentExtraction/attachmentInfoBatch';
import { libraryRefForLibraryID, modelObjectId } from '../../utils/libraryIdentity';
import {
    createPreparedJsonMessage,
    isPreparedJsonMessage,
    preparedJsonEnvelope,
    type PreparedJsonMessage,
} from '@beaver/agent-core/transport/preparedJsonMessage';

export interface ZoteroDocumentRequestOptions extends AgentReadOptions {
    responseMode?: 'object' | 'websocket';
    /** Strip backend-derivable fields from structured documents (when backend advertises support). */
    compact?: boolean;
    /**
     * Signals that end a wait for OCR of a scan (the request's cancellation,
     * a stopped run). They stop the wait, not the OCR job.
     */
    waitSignals?: (AbortSignal | undefined)[];
}

type DocumentErrorResponse = (
    error: string,
    error_code: ZoteroDocumentErrorCode,
    total_pages?: number | null,
    content_kind?: ExtractContentKind,
) => WSZoteroDocumentResponse;

/** A PDF read that found a scan without a text layer. */
function isScanResult(result: ExtractAndCacheResult): result is Extract<ExtractAndCacheResult, { kind: 'cached_error' | 'response_error' }> {
    return (result.kind === 'cached_error' || result.kind === 'response_error')
        && result.code === 'no_text_layer'
        && result.resolvedAttachment !== null;
}

const PDF_CONTENT_KIND_INSERT = '"content_kind":"pdf",';

function serializedPdfWireResultBytes(rawResultBytes: number): number {
    return rawResultBytes + PDF_CONTENT_KIND_INSERT.length;
}

function serializedPdfResultToWireJson(jsonBytes: Uint8Array): string {
    if (jsonBytes.byteLength < 2 || jsonBytes[0] !== 0x7b) {
        throw new Error('Serialized PDF result must be a JSON object');
    }
    const raw = new TextDecoder().decode(jsonBytes);
    if (raw === '{}') {
        return '{"content_kind":"pdf"}';
    }
    if (raw[0] !== '{' || raw[raw.length - 1] !== '}') {
        throw new Error('Serialized PDF result must be a JSON object');
    }
    return `{"content_kind":"pdf",${raw.slice(1)}`;
}

/**
 * Success response for a pre-serialized PDF result. The cached serialization
 * is already in the form the backend consumes, so its bytes are spliced into
 * the envelope without parsing them.
 */
function buildSerializedPdfSuccessResponse(
    request: WSZoteroDocumentRequest,
    envelope: Omit<WSZoteroDocumentResponse, 'result'>,
    jsonBytes: Uint8Array,
    totalPages: number | null,
    errorResponse: DocumentErrorResponse,
): WSZoteroDocumentResponse | PreparedJsonMessage {
    const oversized = guardSerializedPayloadSize(
        request,
        serializedPdfWireResultBytes(jsonBytes.byteLength),
        totalPages,
        'pdf',
        errorResponse,
    );
    if (oversized) return oversized;
    return createPreparedJsonMessage(envelope, { result: serializedPdfResultToWireJson(jsonBytes) });
}

const WIRE_TIMING_KEYS: readonly [keyof PdfDocumentTimings, keyof WSDocumentTimings][] = [
    ['resolveMs', 'resolve_ms'],
    ['cacheLookupMs', 'cache_lookup_ms'],
    ['fileReadMs', 'file_read_ms'],
    ['pageCountMs', 'page_count_ms'],
    ['extractMs', 'extract_ms'],
    ['clientQueueMs', 'client_queue_ms'],
    ['routeWaitMs', 'route_wait_ms'],
    ['workerStartMs', 'worker_start_ms'],
    ['workerQueueMs', 'worker_queue_ms'],
    ['workerOpMs', 'worker_op_ms'],
    ['cacheWriteMs', 'cache_write_ms'],
    ['workerHeapMb', 'worker_heap_mb'],
    ['workerPeakHeapMb', 'worker_peak_heap_mb'],
];

/** Keep diagnostics on the envelope, separate from the extracted document. */
function documentTimingsField(
    timings: PdfDocumentTimings | undefined,
    startedAt: number,
    diagnosticsWaitMs: number | undefined,
): Pick<WSZoteroDocumentResponse, 'timings' | 'source_size_bytes'> {
    if (!timings) return {};
    const wire: WSDocumentTimings = { total_ms: Math.max(0, Date.now() - startedAt) };
    if (timings.source) wire.source = timings.source;
    if (timings.timeoutPhase) wire.timeout_phase = timings.timeoutPhase;
    if (timings.residentDocument) wire.resident_document = timings.residentDocument;
    for (const [from, to] of WIRE_TIMING_KEYS) {
        const ms = timings[from];
        if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) {
            (wire as unknown as Record<string, number>)[to] = Math.round(ms);
        }
    }
    if (timings.workerState) wire.worker_state = timings.workerState;
    if (timings.workerSlot) wire.worker_slot = timings.workerSlot;
    if (timings.overflowSkip) wire.overflow_skip = timings.overflowSkip;
    if (diagnosticsWaitMs !== undefined) wire.diagnostics_wait_ms = Math.max(0, diagnosticsWaitMs);
    const size = timings.sourceSizeBytes;
    return {
        timings: wire,
        ...(size !== undefined && Number.isSafeInteger(size) && size >= 0 ? { source_size_bytes: size } : {}),
    };
}

/**
 * Success response carrying an extracted document object.
 *
 * WebSocket responses go to the backend, so the document is sent in its
 * backend projection, serialized once, and spliced into the envelope as a
 * prepared field. Local callers (`responseMode: 'object'`) get the document
 * as extracted.
 */
function buildDocumentSuccessResponse(
    request: WSZoteroDocumentRequest,
    options: ZoteroDocumentRequestOptions,
    envelope: Omit<WSZoteroDocumentResponse, 'result'>,
    document: DocumentExtractResult,
    totalPages: number | null,
    contentKind: ExtractContentKind,
    errorResponse: DocumentErrorResponse,
): WSZoteroDocumentResponse | PreparedJsonMessage {
    if (options.responseMode !== 'websocket') {
        return guardPayloadSize(request, { ...envelope, result: document }, totalPages, contentKind, errorResponse);
    }
    const resultJson = JSON.stringify(toBackendDocumentPayload(document, { compact: options.compact === true }));
    const oversized = guardSerializedPayloadSize(
        request,
        new TextEncoder().encode(resultJson).byteLength,
        totalPages,
        contentKind,
        errorResponse,
    );
    if (oversized) return oversized;
    return createPreparedJsonMessage(envelope, { result: resultJson });
}

function buildPayloadTooLargeResponse(
    payloadBytes: number,
    limit: number,
    totalPages: number | null,
    contentKind: ExtractContentKind,
    errorResponse: (
        error: string,
        error_code: ZoteroDocumentErrorCode,
        total_pages?: number | null,
        content_kind?: ExtractContentKind,
    ) => WSZoteroDocumentResponse,
): WSZoteroDocumentResponse {
    const mb = (n: number) => (n / (1024 * 1024)).toFixed(1);
    logger(
        `handleZoteroDocumentRequest: payload too large ` +
        `(${payloadBytes} bytes > ${limit} byte limit, content_kind=${contentKind})`,
        1,
    );
    return errorResponse(
        `This attachment is too large for Beaver to handle. ` +
        `${mb(payloadBytes)}MB of extracted text` +
        `${totalPages != null ? ` across ${totalPages} pages` : ''}, ` +
        `limit ${mb(limit)}MB. Do not try again with extract, ` +
        `find_in_attachments, read, or read_pages for this attachment.`,
        'document_too_large',
        totalPages,
        contentKind,
    );
}

/**
 * Reject success responses whose serialized payload would exceed the
 * WebSocket message budget (`request.max_payload_bytes`).
 */
export function guardPayloadSize(
    request: WSZoteroDocumentRequest,
    response: WSZoteroDocumentResponse,
    totalPages: number | null,
    contentKind: ExtractContentKind,
    errorResponse: (
        error: string,
        error_code: ZoteroDocumentErrorCode,
        total_pages?: number | null,
        content_kind?: ExtractContentKind,
    ) => WSZoteroDocumentResponse,
): WSZoteroDocumentResponse {
    const limit = request.max_payload_bytes;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
        return response;
    }

    const payloadBytes = new TextEncoder().encode(JSON.stringify(response.result)).byteLength;
    if (payloadBytes <= limit) {
        return response;
    }

    return buildPayloadTooLargeResponse(
        payloadBytes,
        limit,
        totalPages,
        contentKind,
        errorResponse,
    );
}

export function guardSerializedPayloadSize(
    request: WSZoteroDocumentRequest,
    payloadBytes: number,
    totalPages: number | null,
    contentKind: ExtractContentKind,
    errorResponse: (
        error: string,
        error_code: ZoteroDocumentErrorCode,
        total_pages?: number | null,
        content_kind?: ExtractContentKind,
    ) => WSZoteroDocumentResponse,
): WSZoteroDocumentResponse | null {
    const limit = request.max_payload_bytes;
    if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) {
        return null;
    }

    if (payloadBytes <= limit) {
        return null;
    }

    return buildPayloadTooLargeResponse(
        payloadBytes,
        limit,
        totalPages,
        contentKind,
        errorResponse,
    );
}

export async function getResolvedAttachmentParentStub(
    attachment: Zotero.Item,
): Promise<ItemStub | null> {
    if (!attachment.isAttachment?.() || !attachment.parentItemID) {
        return null;
    }

    const parent = await Zotero.Items.getAsync(attachment.parentItemID);
    if (!parent || !parent.isRegularItem?.()) {
        return null;
    }

    await Zotero.Items.loadDataTypes([parent], ['itemData', 'creators']);
    return serializeItemStub(parent);
}

/**
 * Display-only `AttachmentStub` for the served Zotero attachment, for the
 * backend tool-result view row (the file's own title/filename + content_kind).
 * Built inline rather than via `getAttachmentInfo` to avoid re-running the
 * expensive availability/OCR analysis on the hot read path — the document was
 * just read, so it is readable by construction, and the view row needs only the
 * file's identity, not its readability status.
 *
 * Precondition: `attachment` must have `itemData` loaded — `getField`/
 * `attachmentFilename` are read directly here without a defensive load.
 */
export function buildServedAttachmentStub(
    attachment: Zotero.Item,
    contentKind: ReadableContentKind,
): AttachmentStub {
    return serializeAttachmentStub(attachment, contentKind);
}

/**
 * Budget for the database reads behind `attachment_diagnostics` once the
 * document itself is ready. The reads start when the attachment resolves and
 * normally finish while extraction runs; this bounds the wait when Zotero's
 * DB queue is busy. A read that outlives the budget keeps running in that
 * queue but no longer delays the response.
 */
const SERVED_ATTACHMENT_DIAGNOSTICS_BUDGET_MS = 1500;

/**
 * Primary flag and annotation count for the served attachment. Never throws:
 * any failure resolves to `null`, and the response simply omits the field.
 */
export async function resolveServedAttachmentDiagnostics(
    attachment: Zotero.Item,
): Promise<ServedAttachmentDiagnostics | null> {
    try {
        const parentID = attachment.parentItemID || null;
        // Both reads become promises before either is awaited, so a failure in
        // one never leaves the other's rejection unobserved.
        const bestAttachments = parentID
            ? getBestAttachmentBatch([parentID])
            : Promise.resolve(new Map<number, number>());
        const childItems = Promise.resolve().then(() => attachment.loadDataType('childItems'));
        const [bestAttachmentByParent] = await Promise.all([bestAttachments, childItems]);
        return {
            is_primary: parentID !== null && bestAttachmentByParent.get(parentID) === attachment.id,
            annotations_count: attachment.numAnnotations(),
        };
    } catch (error) {
        logger(`handleZoteroDocumentRequest: attachment diagnostics failed for ${attachment.libraryID}-${attachment.key}: ${error}`, 1);
        return null;
    }
}

/**
 * Wait for `pending` at most `budgetMs`; `null` when it has not settled by then.
 */
async function settleWithinBudget<T>(pending: Promise<T | null>, budgetMs: number): Promise<T | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), budgetMs);
    });
    try {
        return await Promise.race([pending, deadline]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

/**
 * Handle zotero_document_request event.
 */
export function handleZoteroDocumentRequest(
    request: WSZoteroDocumentRequest,
    options?: ZoteroDocumentRequestOptions & { responseMode?: 'object' },
): Promise<WSZoteroDocumentResponse>;
export function handleZoteroDocumentRequest(
    request: WSZoteroDocumentRequest,
    options: ZoteroDocumentRequestOptions & { responseMode: 'websocket' },
): Promise<WSZoteroDocumentResponse | PreparedJsonMessage>;
export async function handleZoteroDocumentRequest(
    request: WSZoteroDocumentRequest,
    options: ZoteroDocumentRequestOptions = {},
): Promise<WSZoteroDocumentResponse | PreparedJsonMessage> {
    // `max_file_size_mb` on the request is deliberately ignored: the file-size
    // ceiling is a client-side preference (see attachmentLimits.ts).
    const { attachment, external_file_key, mode, max_pages, request_id, timeout_seconds } = request;
    const requestStartedAt = Date.now();

    // Populated once the attachment resolves so post-resolution error responses
    // carry the same view-row metadata as success responses (best-effort:
    // pre-resolution errors leave these null and omit them).
    let parentItem: ItemStub | null = null;
    let servedAttachment: AttachmentStub | null = null;
    // Started once the attachment resolves so the DB reads overlap extraction;
    // success responses collect it under a short budget.
    let pendingDiagnostics: Promise<ServedAttachmentDiagnostics | null> | null = null;
    // Time spent waiting for them, reported in the response's `timings`.
    let diagnosticsWaitMs: number | undefined;
    let pdfTimings: PdfDocumentTimings | undefined;
    const diagnosticsField = async (): Promise<{ attachment_diagnostics?: ServedAttachmentDiagnostics }> => {
        if (!pendingDiagnostics) return {};
        const waitStartedAt = Date.now();
        const diagnostics = await settleWithinBudget(pendingDiagnostics, SERVED_ATTACHMENT_DIAGNOSTICS_BUDGET_MS);
        diagnosticsWaitMs = Date.now() - waitStartedAt;
        return diagnostics ? { attachment_diagnostics: diagnostics } : {};
    };

    // Set when the read downloaded (or tried to download) a missing file.
    let fileDownload: WSFileDownloadReport | undefined;
    const fileDownloadField = (): { file_download?: WSFileDownloadReport } =>
        (fileDownload ? { file_download: fileDownload } : {});

    const errorResponse = (
        error: string,
        error_code: ZoteroDocumentErrorCode,
        total_pages: number | null = null,
        content_kind?: ExtractContentKind,
    ): WSZoteroDocumentResponse => ({
        type: 'zotero_document',
        request_id,
        ...(external_file_key ? { external_file_key } : {}),
        ...(content_kind ? { content_kind } : {}),
        ...(parentItem ? { parent_item: parentItem } : {}),
        ...(servedAttachment ? { served_attachment: servedAttachment } : {}),
        ...fileDownloadField(),
        ...documentTimingsField(pdfTimings, requestStartedAt, diagnosticsWaitMs),
        total_pages,
        error,
        error_code,
    });

    // External files are handled before any Zotero item resolution: the
    // request carries an external file key instead of an attachment reference.
    if (external_file_key) {
        return handleExternalFileDocumentRequest(request, external_file_key, errorResponse, options);
    }

    if (!attachment) {
        return errorResponse(
            'Document request carries neither an attachment reference nor an external file key.',
            'invalid_format',
        );
    }
    const preflight = preflightZoteroAttachmentRequest(attachment, validateZoteroItemReference);
    const { requestKey } = preflight;
    if (!preflight.ok) {
        return errorResponse(preflight.error, preflight.errorCode);
    }
    const { resolvedLibraryId } = preflight;

    const timeout = createTimeoutController(
        timeout_seconds,
        DEFAULT_PAGES_TIMEOUT_SECONDS,
    );
    const withRequestDeadline = async <T>(promise: Promise<T>, phase: string): Promise<T> =>
        awaitWithRequestAbort(
            promise,
            timeout.signal,
            timeout.throwIfTimedOut,
            phase,
        );
    let timeoutContentKind: ExtractContentKind | undefined;

    try {
        const item = await withRequestDeadline(
            Zotero.Items.getByLibraryAndKeyAsync(
                resolvedLibraryId,
                attachment.zotero_key,
            ),
            'zotero_item_lookup',
        );
        if (!item || item.deleted) {
            return errorResponse(
                `Attachment does not exist in user's library: ${requestKey}`,
                'not_found',
            );
        }

        await withRequestDeadline(item.loadAllData(), 'zotero_item_load');

        const resolved = await withRequestDeadline(
            resolveToReadableAttachment(item, requestKey),
            'readable_attachment_resolution',
        );
        if (!resolved.resolved) {
            const code = resolved.error_code === 'not_readable'
                ? 'unsupported_type'
                : resolved.error_code;
            return errorResponse(resolved.error, code);
        }

        const { item: resolvedItem, key: resolvedKey, contentKind, contentType } = resolved;

        // A Beaver table is a snapshot attachment, so search surfaces it and the
        // model reads it like any other document. Extracting it would hand back
        // the rendered HTML instead of the table, so answer with the table's
        // handle and let the backend point at `read_table`. The check is the one
        // `read_table` resolves a table with, so a table whose cosmetic tag was
        // removed is still never extracted. A table is always a top-level
        // attachment, so it is the requested item and `loadAllData` above has
        // loaded the `itemData` that `isTableAttachment` reads.
        if (contentKind === 'snapshot' && isTableAttachment(resolvedItem)) {
            const handle = modelObjectId(resolvedItem.libraryID, resolvedItem.key);
            return errorResponse(
                `Attachment '${handle}' is a Beaver table, not a readable document.`,
                'beaver_table',
            );
        }

        timeoutContentKind = readableToExtractKind(contentKind);
        if (contentKind === 'pdf') pdfTimings = {};
        if (timeoutContentKind) {
            const unsupportedVersion = unsupportedSchemaVersionMessage(timeoutContentKind, request.schema_version, mode);
            if (unsupportedVersion) {
                return errorResponse(unsupportedVersion, 'unsupported_schema_version', null, timeoutContentKind);
            }
        }
        // View-row metadata for the backend tool-result view (parent-centric
        // display + the served file's own name/content_kind). Both are optional;
        // a failure here must never fail document delivery, and both ride on
        // post-resolution error responses too. Build the served-file stub first
        // (synchronous, no file analysis) so it is present even if the parent
        // lookup throws.
        try {
            servedAttachment = buildServedAttachmentStub(resolvedItem, contentKind);
        } catch (error) {
            logger(`handleZoteroDocumentRequest: served attachment stub failed for ${resolvedKey}: ${error}`, 1);
        }
        pendingDiagnostics = resolveServedAttachmentDiagnostics(resolvedItem);
        try {
            parentItem = await getResolvedAttachmentParentStub(resolvedItem);
        } catch (error) {
            logger(`handleZoteroDocumentRequest: parent stub failed for ${resolvedKey}: ${error}`, 1);
        }

        // An EPUB that is not on this computer is served from the extraction
        // cached for its remote copy, without downloading the file. Snapshots
        // are not: remote storage keeps a snapshot as a ZIP archive, which the
        // in-memory download does not unpack, so that extraction is not the page.
        const cachedRemote = contentKind === 'epub'
            ? await withRequestDeadline(
                readCachedRemoteDocument({
                    source: { kind: 'zotero', item: resolvedItem },
                    contentKind,
                    resolvedKey,
                    contentType,
                    maxPages: max_pages ?? null,
                    externalAbortSignal: timeout.signal,
                }),
                'remote_cache_lookup',
            )
            : null;

        // Otherwise a file that is not on this computer is downloaded into
        // Zotero's storage when the read needs it there and may download it;
        // failing that, the read reports why the file is missing.
        const extractKind = readableToExtractKind(contentKind);
        const preparation: FileReadPreparation = !extractKind || cachedRemote ? { kind: 'ready' } : await withRequestDeadline(
            prepareFileForRead(resolvedItem, {
                contentKind,
                fileLabel: fileLabelForKind(contentKind),
                requestKey: resolvedKey,
                download: readDownloadOptions(options, timeout.signal),
            }),
            'file_download',
        );
        fileDownload = preparation.fileDownload;
        if (preparation.kind === 'error') {
            // A download still running or refused by the run's cap says nothing about the file.
            const outcome = preparation.fileDownload?.outcome;
            if (pdfTimings && fileDownload) pdfTimings.fileReadMs = fileDownload.duration_ms;
            if (outcome !== 'timed_out' && outcome !== 'limit_reached') {
                await recordReadingOutcome(resolvedItem, contentKind, { kind: 'response_error', code: preparation.code }, Date.now());
            }
            return errorResponse(preparation.message, preparation.code, null, extractKind);
        }

        if (contentKind === 'text') {
            const attemptedAt = Date.now();
            const source = await resolveAttachmentFileSource({
                item: resolvedItem,
                localSizeStrategy: 'stat',
                signal: timeout.signal,
                throwIfTimedOut: timeout.throwIfTimedOut,
            });
            if (source.kind === 'error') {
                await recordReadingOutcome(resolvedItem, 'text', { kind: 'response_error', code: source.code }, attemptedAt);
                if (source.code === 'file_missing') {
                    const detail = source.remoteAvailable
                        ? 'The file is available remotely, but remote file access is disabled.'
                        : 'The file is not available locally.';
                    return errorResponse(
                        `Attachment ${resolvedKey} file is missing. ${detail}`,
                        'file_missing',
                        null,
                        'text',
                    );
                }
                if (source.code === 'file_permission_denied') {
                    return errorResponse(
                        fileAccessDeniedMessage('text', resolvedKey),
                        'file_permission_denied',
                        null,
                        'text',
                    );
                }
                return errorResponse(
                    `Attachment ${resolvedKey} file is too large (${(source.sizeMB ?? 0).toFixed(1)}MB > ${source.maxMB}MB).`,
                    'file_too_large',
                    null,
                    'text',
                );
            }

            const data = await loadAttachmentData({
                item: resolvedItem,
                source: source.source,
                onRemoteDownloadFailure: notifyRemoteDownloadFailure,
                signal: timeout.signal,
                throwIfTimedOut: timeout.throwIfTimedOut,
            });
            if (data.kind === 'error') {
                await recordReadingOutcome(resolvedItem, 'text', { kind: 'response_error', code: data.code }, attemptedAt);
                if (data.code === 'file_too_large') {
                    return errorResponse(
                        `Attachment ${resolvedKey} file is too large (${(data.sizeMB ?? 0).toFixed(1)}MB > ${data.maxMB}MB).`,
                        'file_too_large',
                        null,
                        'text',
                    );
                }
                if (data.code === 'download_failed' && data.permanent) {
                    return errorResponse(
                        remoteFileMissingMessage('text', resolvedKey),
                        'file_missing',
                        null,
                        'text',
                    );
                }
                if (data.code === 'download_failed') {
                    return errorResponse(
                        `Failed to download attachment ${resolvedKey} from remote storage.`,
                        'download_failed',
                        null,
                        'text',
                    );
                }
                if (data.code === 'file_permission_denied') {
                    return errorResponse(
                        `Zotero does not have permission to read text attachment ${resolvedKey}. `
                            + 'The user needs to grant Zotero access to the folder containing the file.',
                        'file_permission_denied',
                        null,
                        'text',
                    );
                }
                return errorResponse(
                    `Failed to read text attachment ${resolvedKey}.`,
                    'extraction_failed',
                    null,
                    'text',
                );
            }

            const result = extractTextDocument({
                data: data.data,
                contentType,
            });

            await recordReadingOutcome(resolvedItem, 'text', { kind: 'ok' }, attemptedAt);
            return guardPayloadSize(request, {
                type: 'zotero_document',
                request_id,
                resolved_attachment: {
                    library_id: resolvedItem.libraryID,
                    zotero_key: resolvedItem.key,
                    library_ref: libraryRefForLibraryID(resolvedItem.libraryID) ?? undefined,
                },
                content_type: contentType,
                content_kind: 'text',
                result,
                ...(parentItem ? { parent_item: parentItem } : {}),
                ...(servedAttachment ? { served_attachment: servedAttachment } : {}),
                ...fileDownloadField(),
                ...(await diagnosticsField()),
            }, null, 'text', errorResponse);
        }

        if (contentKind === 'epub') {
            const result = cachedRemote?.contentKind === 'epub' ? cachedRemote.result : await withRequestDeadline(
                extractAndCacheEpubDocument({
                    source: { kind: 'zotero', item: resolvedItem },
                    resolvedKey,
                    contentType,
                    maxPages: max_pages ?? null,
                    externalAbortSignal: timeout.signal,
                    onFileNotSyncedLocally: notifyRemoteFileNotSynced,
                }),
                'epub_extraction',
            );

            if (result.kind === 'ok') {
                if (result.cached) {
                    const { libraryId, zoteroKey } = result.resolvedAttachment;
                    logger(`handleZoteroDocumentRequest: document cache hit for ${libraryId}-${zoteroKey} content_kind=epub`, 3);
                }
                return buildDocumentSuccessResponse(request, options, {
                    type: 'zotero_document',
                    request_id,
                    resolved_attachment: {
                        library_id: result.resolvedAttachment.libraryId,
                        zotero_key: result.resolvedAttachment.zoteroKey,
                        library_ref: libraryRefForLibraryID(result.resolvedAttachment.libraryId) ?? undefined,
                    },
                    content_type: result.contentType,
                    content_kind: 'epub',
                    ...(parentItem ? { parent_item: parentItem } : {}),
                    ...(servedAttachment ? { served_attachment: servedAttachment } : {}),
                    ...fileDownloadField(),
                    ...(await diagnosticsField()),
                }, result.document, null, 'epub', errorResponse);
            }

            return errorResponse(result.message, result.code, result.pageCount ?? null, 'epub');
        }

        if (contentKind === 'snapshot') {
            const result = await withRequestDeadline(
                extractAndCacheSnapshotDocument({
                    source: { kind: 'zotero', item: resolvedItem },
                    resolvedKey,
                    contentType,
                    maxPages: max_pages ?? null,
                    externalAbortSignal: timeout.signal,
                    onFileNotSyncedLocally: notifyRemoteFileNotSynced,
                }),
                'snapshot_extraction',
            );

            if (result.kind === 'ok') {
                if (result.cached) {
                    const { libraryId, zoteroKey } = result.resolvedAttachment;
                    logger(`handleZoteroDocumentRequest: document cache hit for ${libraryId}-${zoteroKey} content_kind=snapshot`, 3);
                }
                return buildDocumentSuccessResponse(request, options, {
                    type: 'zotero_document',
                    request_id,
                    resolved_attachment: {
                        library_id: result.resolvedAttachment.libraryId,
                        zotero_key: result.resolvedAttachment.zoteroKey,
                        library_ref: libraryRefForLibraryID(result.resolvedAttachment.libraryId) ?? undefined,
                    },
                    content_type: result.contentType,
                    content_kind: 'snapshot',
                    ...(parentItem ? { parent_item: parentItem } : {}),
                    ...(servedAttachment ? { served_attachment: servedAttachment } : {}),
                    ...fileDownloadField(),
                    ...(await diagnosticsField()),
                }, result.document, null, 'snapshot', errorResponse);
            }

            return errorResponse(result.message, result.code, result.pageCount ?? null, 'snapshot');
        }

        if (contentKind !== 'pdf') {
            const extractKind = readableToExtractKind(contentKind);
            return errorResponse(
                `Attachment ${resolvedKey} is a ${contentKind} document, but document extraction currently supports PDF, EPUB, snapshots, and plain text only.`,
                'unsupported_type',
                null,
                extractKind,
            );
        }

        const extractPdf = () => extractAndCacheResolvedPdfDocument({
            source: { kind: 'zotero', item: resolvedItem },
            resolvedKey,
            contentType,
            mode,
            maxPages: max_pages ?? null,
            timeoutSeconds: timeout_seconds ?? 0,
            workerName: 'hot',
            externalAbortSignal: timeout.signal,
            onRemoteDownloadFailure: notifyRemoteDownloadFailure,
            serializedResult: options.responseMode === 'websocket' && !(options.compact && mode === 'structured'),
            schemaVersion: request.schema_version,
        });
        let result = await extractPdf();
        pdfTimings = result.timings;

        // A scan: start OCR and wait for it, holding no worker while waiting,
        // then serve the prepared text. With `ocr_wait: 'handoff'` the backend
        // waits outside this request instead; with `none` nobody waits; an
        // older backend (no `ocr_wait`) waits here, within the deadline.
        let ocrReason: OcrReason | null = null;
        if (isScanResult(result)) {
            // The OCR text is cached at the current schema version only.
            const currentVersion = isCurrentExtractionSchemaVersion('pdf', request.schema_version);
            const handoff = request.ocr_wait === 'handoff' && currentVersion;
            const preparation = await prepareScanForRead({
                item: resolvedItem,
                pageCount: result.pageCount,
                // In-request wait, or the bound on confirming a hand-off.
                waitMs: currentVersion && (!request.ocr_wait || handoff)
                    ? ocrReadWaitMs({ startedAt: requestStartedAt, timeoutSeconds: timeout.timeoutSeconds })
                    : 0,
                signals: [timeout.signal, ...(options.waitSignals ?? [])],
                handoff,
                afterHandoff: request.ocr_wait === 'none',
            });
            if (preparation.pendingJobId) {
                return {
                    ...errorResponse(result.message, 'ocr_pending', result.pageCount, 'pdf'),
                    ocr_job_id: preparation.pendingJobId,
                };
            }
            ocrReason = preparation.ocrReason;
            if (preparation.reread) {
                result = await extractPdf();
                pdfTimings = result.timings;
            }
        }

        if (result.kind === 'ok') {
            if (result.cached) {
                const { libraryId, zoteroKey } = result.resolvedAttachment;
                logger(`handleZoteroDocumentRequest: document cache hit for ${libraryId}-${zoteroKey} mode=${mode}`, 3);
            }
            const diagnostics = await diagnosticsField();
            const envelope: Omit<WSZoteroDocumentResponse, 'result'> = {
                type: 'zotero_document',
                request_id,
                resolved_attachment: {
                    library_id: result.resolvedAttachment.libraryId,
                    zotero_key: result.resolvedAttachment.zoteroKey,
                    library_ref: libraryRefForLibraryID(result.resolvedAttachment.libraryId) ?? undefined,
                },
                content_type: result.contentType,
                content_kind: 'pdf',
                ...(parentItem ? { parent_item: parentItem } : {}),
                ...(servedAttachment ? { served_attachment: servedAttachment } : {}),
                ...fileDownloadField(),
                ...diagnostics,
                ...documentTimingsField(result.timings, requestStartedAt, diagnosticsWaitMs),
            };
            if (result.serializedResult) {
                return buildSerializedPdfSuccessResponse(
                    request, envelope, result.serializedResult.jsonBytes, result.totalPages ?? null, errorResponse,
                );
            }
            return buildDocumentSuccessResponse(
                request, options, envelope, { ...result.result, content_kind: 'pdf' as const },
                result.totalPages ?? null, 'pdf', errorResponse,
            );
        }

        if (result.kind === 'timeout' || (result.kind === 'external_abort' && timeout.signal.aborted)) {
            const target = result.resolvedAttachment ?? {
                libraryId: resolvedLibraryId,
                zoteroKey: attachment.zotero_key,
            };
            try {
                // Exclusions can change while the foreground extraction is in
                // flight. Recheck the live boundary before staging follow-up
                // work so an excluded library never reaches the queue. A
                // non-current schema version is on-demand only: the background
                // queue produces and caches the current version.
                if (isCurrentExtractionSchemaVersion('pdf', request.schema_version)
                    && isLibrarySearchable(target.libraryId)) {
                    await Zotero.Beaver?.db?.enqueueBackgroundJob({
                        jobType: 'document_extract',
                        libraryId: target.libraryId,
                        zoteroKey: target.zoteroKey,
                        contentKind: 'pdf',
                        payloadKind: mode,
                        priority: 50,
                        payload: {
                            content_kind: 'pdf',
                            maxPages: max_pages ?? null,
                            timeoutSeconds: MAX_PDF_TIMEOUT_SECONDS,
                        },
                        now: Date.now(),
                    });
                    Zotero.Beaver?.backgroundExtractor?.notify();
                }
            } catch (e) {
                logger(`handleZoteroDocumentRequest: background enqueue failed: ${e}`, 1);
            }
            return withWorkerDiagnostics(
                errorResponse(
                    `PDF extraction timed out after ${
                        result.kind === 'timeout' ? result.timeoutSeconds : timeout.timeoutSeconds
                    } seconds`,
                    'timeout',
                    result.pageCount,
                    'pdf',
                ),
                {
                    workerDispatched: result.workerDispatched === true,
                    leaseReaped: result.kind === 'timeout' && result.leaseReaped === true,
                    slot: result.workerSlot,
                },
            );
        }

        if (result.kind === 'external_abort') {
            return errorResponse(
                `PDF extraction interrupted`,
                'timeout',
                result.pageCount,
                result.resolvedAttachment ? 'pdf' : undefined,
            );
        }

        const contentKindOnError = result.contentKind
            ?? (result.resolvedAttachment && result.code !== 'unsupported_type' ? 'pdf' : undefined);
        if (result.code === 'download_failed' && result.permanent) {
            // The extraction core keeps `download_failed` for background
            // processing; for the agent, a 404 means the file is missing.
            return errorResponse(
                remoteFileMissingMessage('PDF', resolvedKey),
                'file_missing',
                result.pageCount,
                contentKindOnError,
            );
        }
        const response = errorResponse(result.message, result.code, result.pageCount, contentKindOnError);
        if (result.code === 'worker_unavailable' && result.workerDiagnostics) {
            response.worker_diagnostics = result.workerDiagnostics;
        }
        // The backend renders why a scan has no text from its reason.
        return ocrReason && isScanResult(result) ? { ...response, ocr_reason: ocrReason } : response;
    } catch (error) {
        // No worker snapshot here: this catch also covers non-PDF document
        // paths (EPUB, snapshot, text) and pre-dispatch phases, where worker
        // state would describe unrelated concurrent activity.
        if (error instanceof TimeoutError) {
            if (timeoutContentKind === 'pdf' || !timeoutContentKind) {
                pdfTimings = {
                    ...pdfTimings,
                    timeoutPhase: error.phase === 'file_download' ? 'file_read' : 'resolve',
                };
            }
            return errorResponse(
                `Document request timed out after ${error.timeoutSeconds} seconds`,
                'timeout',
                null,
                timeoutContentKind,
            );
        }
        throw error;
    } finally {
        timeout.dispose();
    }
}

/** A document in the form the backend reads, or why it could not be read. */
export type BackendDocumentRead =
    | {
          ok: true;
          /** The backend-bound extraction, serialized once, ready to splice into a body. */
          json: string;
          contentKind: ExtractContentKind;
          totalPages: number | null;
      }
    | {
          ok: false;
          code: ZoteroDocumentErrorCode;
          message: string;
          contentKind?: ExtractContentKind;
          /** Why a scan has no text (`no_text_layer`). */
          ocrReason?: OcrReason;
      };

/**
 * Extracts a document for the backend using the same resolution, cache,
 * citation level, page and size limits as `zotero_document_request`, returned
 * as serialized JSON rather than wrapped in a socket message. Callers that
 * post a document over HTTP (such as table fills) use this shared extraction
 * path and may opt into compact structured encoding when the backend
 * advertises support. A read downloads a missing file only with
 * `fileDownloadRunId`, as an agent read does.
 */
export async function readBackendDocument(
    request: WSZoteroDocumentRequest,
    options: Omit<ZoteroDocumentRequestOptions, 'responseMode'> = {},
): Promise<BackendDocumentRead> {
    const response = await handleZoteroDocumentRequest(request, { ...options, responseMode: 'websocket' });
    if (isPreparedJsonMessage(response)) {
        const envelope = preparedJsonEnvelope(response) as Omit<WSZoteroDocumentResponse, 'result'>;
        const json = response.rawFields.result;
        if (!json || !envelope.content_kind) {
            return { ok: false, code: 'extraction_failed', message: 'The document response carried no result.' };
        }
        return { ok: true, json, contentKind: envelope.content_kind, totalPages: envelope.total_pages ?? null };
    }
    if (response.error || response.result == null || !response.content_kind) {
        return {
            ok: false,
            code: response.error_code ?? 'extraction_failed',
            message: response.error ?? 'The document response carried no result.',
            ...(response.content_kind ? { contentKind: response.content_kind } : {}),
            ...(response.ocr_reason ? { ocrReason: response.ocr_reason } : {}),
        };
    }
    return {
        ok: true,
        json: JSON.stringify(response.result),
        contentKind: response.content_kind,
        totalPages: response.total_pages ?? null,
    };
}

/** Model-facing message for an external file whose managed copy is unavailable. */
export function externalFileMissingMessage(extKey: string, record: ExternalFileRecord | null): string {
    const label = record ? `'ext-${extKey}' ('${record.filename}')` : `'ext-${extKey}'`;
    return (
        `External file ${label} is not available on this device — it was attached ` +
        `on a different computer or its copy was removed. Ask the user to re-attach ` +
        `the file on this device.`
    );
}

/**
 * Serve a document request for a user-attached external file. The registry
 * resolves the key to the managed copy; extraction then reuses the shared
 * pipeline with an external source (no Zotero item, no remote fallback).
 */
async function handleExternalFileDocumentRequest(
    request: WSZoteroDocumentRequest,
    extKey: string,
    baseErrorResponse: (
        error: string,
        error_code: ZoteroDocumentErrorCode,
        total_pages?: number | null,
        content_kind?: ExtractContentKind,
    ) => WSZoteroDocumentResponse,
    options: ZoteroDocumentRequestOptions = {},
): Promise<WSZoteroDocumentResponse | PreparedJsonMessage> {
    const { mode, max_pages, request_id, timeout_seconds } = request;
    const requestKey = `ext-${extKey}`;
    const requestStartedAt = Date.now();

    // Attach the served-file stub to post-resolution error responses too (it is
    // null until the registry resolves the key, so the early file_missing error
    // omits it). External files carry no Zotero parent.
    let servedExternal: AttachmentStub | null = null;
    let pdfTimings: PdfDocumentTimings | undefined;
    const errorResponse = (
        error: string,
        error_code: ZoteroDocumentErrorCode,
        total_pages?: number | null,
        content_kind?: ExtractContentKind,
    ): WSZoteroDocumentResponse => ({
        ...baseErrorResponse(error, error_code, total_pages, content_kind),
        ...(servedExternal ? { served_attachment: servedExternal } : {}),
        ...documentTimingsField(pdfTimings, requestStartedAt, undefined),
    });

    const resolved = await resolveExternalFile(extKey);
    if (!resolved.ok) {
        return errorResponse(externalFileMissingMessage(extKey, resolved.record), 'file_missing');
    }
    const record = resolved.record;
    if (record.contentKind === 'pdf') pdfTimings = {};
    const itemRef = { id: 0, libraryID: EXTERNAL_LIBRARY_ID, key: extKey };
    // The served external file's own display metadata, for the backend
    // tool-result view row (mirrors the Zotero `served_attachment`). Uses the
    // model-facing `ext-<key>` id; external files carry no Zotero parent.
    servedExternal = {
        attachment_id: `ext-${extKey}`,
        parent_item_id: null,
        title: null,
        filename: record.filename,
        content_kind: record.contentKind,
    };

    const timeout = createTimeoutController(
        timeout_seconds,
        DEFAULT_PAGES_TIMEOUT_SECONDS,
    );

    try {
        if (record.contentKind === 'image') {
            return errorResponse(
                `External file '${requestKey}' ('${record.filename}') is an image. Use the view tool to look at it.`,
                'unsupported_type',
            );
        }

        const unsupportedVersion = unsupportedSchemaVersionMessage(record.contentKind, request.schema_version, mode);
        if (unsupportedVersion) {
            return errorResponse(unsupportedVersion, 'unsupported_schema_version', null, record.contentKind);
        }

        if (record.contentKind === 'text') {
            let data: Uint8Array;
            try {
                data = await awaitWithRequestAbort(
                    IOUtils.read(record.storedPath),
                    timeout.signal,
                    timeout.throwIfTimedOut,
                    'external_file_read',
                );
            } catch (error) {
                if (error instanceof TimeoutError) throw error;
                return errorResponse(externalFileMissingMessage(extKey, record), 'file_missing', null, 'text');
            }
            const maxMB = effectiveMaxFileSizeMB();
            if (data.byteLength > maxMB * 1024 * 1024) {
                return errorResponse(
                    `External file '${requestKey}' is too large (${(data.byteLength / 1024 / 1024).toFixed(1)}MB > ${maxMB}MB).`,
                    'file_too_large',
                    null,
                    'text',
                );
            }
            const result = extractTextDocument({
                data,
                contentType: record.mimeType,
            });
            return guardPayloadSize(request, {
                type: 'zotero_document',
                request_id,
                external_file_key: extKey,
                content_type: record.mimeType,
                content_kind: 'text',
                result,
                served_attachment: servedExternal,
            }, null, 'text', errorResponse);
        }

        if (record.contentKind === 'epub') {
            const result = await awaitWithRequestAbort(
                extractAndCacheEpubDocument({
                    source: { kind: 'external', filePath: record.storedPath, itemRef },
                    resolvedKey: requestKey,
                    contentType: record.mimeType,
                    maxPages: max_pages ?? null,
                    externalAbortSignal: timeout.signal,
                }),
                timeout.signal,
                timeout.throwIfTimedOut,
                'epub_extraction',
            );
            if (result.kind === 'ok') {
                if (result.cached) {
                    logger(`handleZoteroDocumentRequest: document cache hit for ${requestKey} content_kind=epub`, 3);
                }
                return buildDocumentSuccessResponse(request, options, {
                    type: 'zotero_document',
                    request_id,
                    external_file_key: extKey,
                    content_type: result.contentType,
                    content_kind: 'epub',
                    served_attachment: servedExternal,
                }, result.document, null, 'epub', errorResponse);
            }
            if (result.code === 'file_missing') {
                return errorResponse(externalFileMissingMessage(extKey, record), 'file_missing', null, 'epub');
            }
            return errorResponse(result.message, result.code, result.pageCount ?? null, 'epub');
        }

        // PDF
        const result = await extractAndCacheResolvedPdfDocument({
            source: { kind: 'external', filePath: record.storedPath, itemRef },
            resolvedKey: requestKey,
            contentType: record.mimeType,
            mode,
            maxPages: max_pages ?? null,
            timeoutSeconds: timeout_seconds ?? 0,
            workerName: 'hot',
            externalAbortSignal: timeout.signal,
            serializedResult: options.responseMode === 'websocket' && !(options.compact && mode === 'structured'),
            schemaVersion: request.schema_version,
        });
        pdfTimings = result.timings;

        if (result.kind === 'ok') {
            if (result.cached) {
                logger(`handleZoteroDocumentRequest: document cache hit for ${requestKey} mode=${mode}`, 3);
            }
            const envelope: Omit<WSZoteroDocumentResponse, 'result'> = {
                type: 'zotero_document',
                request_id,
                external_file_key: extKey,
                content_type: result.contentType,
                content_kind: 'pdf',
                served_attachment: servedExternal,
                ...documentTimingsField(result.timings, requestStartedAt, undefined),
            };
            if (result.serializedResult) {
                return buildSerializedPdfSuccessResponse(
                    request, envelope, result.serializedResult.jsonBytes, result.totalPages ?? null, errorResponse,
                );
            }
            return buildDocumentSuccessResponse(
                request, options, envelope, { ...result.result, content_kind: 'pdf' as const },
                result.totalPages ?? null, 'pdf', errorResponse,
            );
        }

        if (result.kind === 'timeout' || result.kind === 'external_abort') {
            // No background retry for external files: the background extractor
            // resolves Zotero items and cannot serve the external-files store.
            return withWorkerDiagnostics(
                errorResponse(
                    result.kind === 'timeout'
                        ? `PDF extraction timed out after ${result.timeoutSeconds} seconds`
                        : 'PDF extraction interrupted',
                    'timeout',
                    result.pageCount,
                    'pdf',
                ),
                {
                    workerDispatched: result.workerDispatched === true,
                    leaseReaped: result.kind === 'timeout' && result.leaseReaped === true,
                    slot: result.workerSlot,
                },
            );
        }

        if (result.code === 'file_missing') {
            return errorResponse(externalFileMissingMessage(extKey, record), 'file_missing', result.pageCount, 'pdf');
        }
        const contentKindOnError = result.contentKind ?? (result.code !== 'unsupported_type' ? 'pdf' : undefined);
        const response = errorResponse(result.message, result.code, result.pageCount, contentKindOnError);
        if (result.code === 'worker_unavailable' && result.workerDiagnostics) {
            response.worker_diagnostics = result.workerDiagnostics;
        }
        return response;
    } catch (error) {
        if (error instanceof TimeoutError) {
            return errorResponse(
                `Document request timed out after ${error.timeoutSeconds} seconds`,
                'timeout',
                null,
                readableToExtractKind(record.contentKind === 'image' ? 'image' : record.contentKind),
            );
        }
        throw error;
    } finally {
        timeout.dispose();
    }
}
