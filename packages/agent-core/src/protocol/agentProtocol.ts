export type { DuplicatesRequest, DuplicatesResponse } from './duplicates';
export { validateArtifactRequest } from './artifactProtocol';
import type { ArtifactRequest } from './artifactProtocol';
import { SubscriptionStatus, ProcessingMode, ChargeType } from '../types/profile';
import { TextPart, ThinkingPart, ToolCallPart, ToolReturnPart, RetryPromptPart, RunUsage } from '../agents/types';
import { ZoteroItemReference } from '../types/zotero';
import { ItemDataWithStatus, AttachmentDataWithStatus, ItemStub, ItemSummary, AttachmentInfo, AttachmentStub } from '../types/zotero';
import type { OcrReason } from '../types/zotero';
import { ReaderState, NoteState, TableState } from '../types/attachments/apiTypes';
import { BeaverAgentPrompt } from '../agents/types';
import type { RetryTrigger } from '../agents/types';
import type { CustomChatModel } from '../types/customChatModel';
import { AttachmentData, ItemData } from '../types/zotero';
import type { BeaverExtractResult } from '../extract/schema';
import type { ExtractContentKind } from '../extract/document/shared/contentKinds';
import type { DocumentExtractResult } from '../extract/document/shared/documentExtractResult';
import type { ConnectionFailureEvidence } from '../transport/connectionFailure';
import type { ItemEditsView } from '../run-state/toolResultViews';

export { isRenderableMessage } from '../agents/messageVisibility';

// =============================================================================
// WebSocket Event Types (matching backend ws_events.py)
// =============================================================================

/** Base interface for all WebSocket events from the server */
export interface WSBaseEvent {
    event: string;
    /**
     * Position of a run event in its run, on a backend that can reattach runs
     * (see `WSReadyEvent.supports_run_reattach`). Requests and prompts, which
     * are re-sent by id rather than replayed, carry none.
     */
    seq?: number;
}

/** Ready event sent after connection validation completes */
export interface WSReadyEvent extends WSBaseEvent {
    thread_admission_version?: number;
    event: 'ready';
    /** Reads library_context and client_context directly from the prompt. */
    supports_prompt_context?: boolean;
    subscription_status: SubscriptionStatus;
    processing_mode: ProcessingMode;
    indexing_complete: boolean;
    supports_request_acks?: boolean;
    /** Backend accepts `request_keepalive` messages for in-flight requests */
    supports_request_keepalive?: boolean;
    /** Backend answers the client's `ping` heartbeat with a `pong` */
    supports_heartbeat?: boolean;
    /**
     * A run whose socket is lost abnormally keeps going on the server for
     * `reattach_grace_s` seconds, and a client that declared
     * CLIENT_FEATURES.RUN_REATTACH can open a new socket and send
     * `WSReattachRequest` to pick it up.
     */
    supports_run_reattach?: boolean;
    reattach_grace_s?: number | null;
}

/**
 * Connection heartbeat sent periodically after `ready`. The backend replies
 * with a `pong`, so a silent socket means the connection is gone even when
 * the browser has not noticed. Gated on `WSReadyEvent.supports_heartbeat`.
 */
export interface WSPingMessage {
    type: 'ping';
    /**
     * Highest run-event `seq` this client has handled, sent to a backend that
     * reattaches runs so it can stop holding those events for replay.
     */
    last_seq?: number;
}

/**
 * Pick up a run that lost its socket, sent after `ready` instead of a chat
 * request. Answered with `reattached` (then the events after `last_seq`, then
 * every request still waiting on the client, with its original id) or with
 * `reattach_unavailable`.
 */
export interface WSReattachRequest {
    type: 'reattach';
    run_id: string;
    /** From the run's `request_ack`. */
    reattach_token: string;
    /** Highest `seq` handled for this run; 0 if none. */
    last_seq: number;
}

/** The first message a connection sends after `ready`. */
export type AgentConnectRequest = AgentRunRequest | WSReattachRequest;

/** Whether a connect request picks up an existing run rather than starting one. */
export function isReattachRequest(request: AgentConnectRequest): request is WSReattachRequest {
    return request.type === 'reattach';
}

/** A `reattach` succeeded: the run continues on this socket. */
export interface WSReattachedEvent extends WSBaseEvent {
    event: 'reattached';
    run_id: string;
    /** Highest `seq` the run has produced so far. */
    last_seq: number;
    /** Number of buffered events about to be replayed. */
    replayed: number;
}

/** Why the backend refused a `reattach`. */
export type WSReattachUnavailableReason =
    | 'not_found'
    | 'expired'
    | 'wrong_install'
    | 'bad_token'
    | 'unsupported';

/** A `reattach` was refused; the client falls back to its usual error handling. */
export interface WSReattachUnavailableEvent extends WSBaseEvent {
    event: 'reattach_unavailable';
    run_id: string;
    reason: WSReattachUnavailableReason;
}

/**
 * Per-request ack sent to the backend as soon as a backend→frontend request
 * arrives on the socket, before it enters the message queue.
 */
export interface WSRequestReceivedAck {
    type: 'request_received';
    request_id: string;
    /**
     * Busy-context snapshot plus transport state, all numeric (booleans as
     * 0/1): `dispatch_lag_ms` (time between socket receipt and the ack),
     * `queue_depth` (inbound messages ahead of this one, including the one
     * being handled) and `queue_oldest_ms` (age of the oldest of those).
     */
    busy: Record<string, number>;
}

/**
 * Periodic keepalive for a backend→frontend request that is still queued or
 * running. The backend keeps waiting while these arrive and treats silence
 * after the first one as a frozen client. Gated on
 * `WSReadyEvent.supports_request_keepalive`.
 */
export interface WSRequestKeepalive {
    type: 'request_keepalive';
    request_id: string;
    /** `queued` while waiting behind other work, `running` once the handler started, or a handler-reported phase */
    phase: string;
    /** Milliseconds since the request arrived on the socket */
    elapsed_ms: number;
    /** Same snapshot as the ack, so a keepalive can stand in for a lost ack */
    busy: Record<string, number>;
}

/** Request acknowledgment event sent after chat request is validated */
export interface WSRequestAckEvent extends WSBaseEvent {
    event: 'request_ack';
    run_id: string;
    model_id: string | null;
    model_name: string | null;
    charge_type: ChargeType;
    /**
     * Proof of ownership the client presents to reattach to this run after
     * losing its socket. Only for runs the backend lets outlive their socket.
     */
    reattach_token?: string;
    /**
     * Feature credits this request granted (see `BeaverAgentPrompt.feature_task`).
     * Present only on the request that earned them.
     */
    feature_credit?: FeatureCreditGrant;
}

/** Credits granted for starting a feature-credit task. */
export interface FeatureCreditGrant {
    /** The task key, e.g. `annotate`. */
    key: string;
    credits: number;
}

/** Part event for streaming content (text, thinking, tool calls) */
export interface WSPartEvent extends WSBaseEvent {
    event: 'part';
    run_id: string;
    message_index: number;
    part_index: number;
    part: TextPart | ThinkingPart | ToolCallPart;
}

/**
 * Incremental delta for a streaming text or thinking part.
 * Emitted instead of full accumulated `WSPartEvent` snapshots when the client
 * declares `CLIENT_FEATURES.STREAMING_DELTAS`.
 */
export interface WSPartDeltaEvent extends WSBaseEvent {
    event: 'part_delta';
    run_id: string;
    message_index: number;
    part_index: number;
    part_kind: 'text' | 'thinking';
    content_delta: string;
}

/** Tool return event for tool execution results */
export interface WSToolReturnEvent extends WSBaseEvent {
    event: 'tool_return';
    run_id: string;
    message_index: number;
    part: ToolReturnPart | RetryPromptPart;
}

/** Tool call progress event for tool execution progress */
export interface WSToolCallProgressEvent extends WSBaseEvent {
    event: 'tool_call_progress';
    run_id: string;
    tool_call_id: string;
    /** The tool's message and, on older backends only, the OCR note appended to it. */
    progress: string;
    /** The tool's own message, without the OCR note. Sent with `ocr_scans`. */
    message?: string | null;
    /**
     * Attachments (`libraryId-key`) whose OCR this call is waiting on; empty
     * when none. Absent from older backends, which put the OCR note in `progress`.
     */
    ocr_scans?: string[];
}

/** Streaming tool call arguments for live preview (e.g., create_note content) */
export interface WSToolCallArgsStreamEvent extends WSBaseEvent {
    event: 'tool_call_args_stream';
    run_id: string;
    tool_call_id: string;
    tool_name: string;
    args: Record<string, any>;
}

/**
 * Incremental delta for streaming tool call arguments.
 * `set` replaces keys; `append` appends string suffixes to existing string keys.
 */
export interface WSToolCallArgsDeltaEvent extends WSBaseEvent {
    event: 'tool_call_args_delta';
    run_id: string;
    tool_call_id: string;
    tool_name: string;
    set?: Record<string, any>;
    append?: Record<string, string>;
}

/**
 * Run complete event signaling the agent run finished.
 *
 * Since CLIENT_FEATURES.CITATIONS_EVENT, `citations` is null here and arrives
 * on `WSRunCitationsEvent` instead — which lets the backend send this frame as
 * soon as the run is durable rather than holding it through a Zotero lookup.
 * The field stays on the type for historical runs and for the un-split path.
 */
/**
 * An offer to carry on from a run that ended without being finished.
 *
 * Composed entirely by the backend and rendered verbatim; the client owns only
 * its own chrome (the instructions heading and the disclosure label). That is
 * what lets a new `kind` ship without a client release, so nothing here may be
 * switched on `kind` to compose different prose.
 *
 * Also stored on the run, which is where a client that reopens the thread
 * reads it. `payload` is opaque and is echoed back untouched on the request
 * that continues the run.
 */
export interface ContinuationOffer {
    /** Missing mode means resume for persisted offers from older builds. */
    mode?: string;
    /** Visible user message submitted through the normal send flow. */
    prompt?: string | null;
    /** Which case this covers, e.g. 'interrupted' or 'batch_approval'. */
    kind: string;
    title: string;
    message: string;
    continue_label: string;
    /** Whether the card offers to attach instructions to the continuation. */
    allow_message?: boolean;
    instructions_placeholder?: string;
    payload?: Record<string, unknown>;
}

export interface WSRunCompleteEvent extends WSBaseEvent {
    event: 'run_complete';
    run_id: string;
    /** Authenticated Beaver owner of the run, when supplied by the server. */
    user_id?: string;
    usage: RunUsage | null;
    cost: number | null;
    citations: import('../types/citations').Citation[] | null;
    /** Site icons by host, named by web page citations' `icon_host`. */
    site_icons?: Record<string, string> | null;
    agent_actions: import('../agents/agentActionTypes').AgentAction[] | null;
    /** Whether the run had high input token usage (backend-assessed). */
    high_token_usage?: boolean;
    /**
     * Offer to carry on from this run. Absent from a backend that predates the
     * field, and null on the ordinary run that finished what it set out to do.
     */
    continuation?: ContinuationOffer | null;
    /**
     * @deprecated Always false. Retained for clients that support a turn threshold.
     */
    soft_cap_triggered?: boolean;
    /**
     * Set when the run ended waiting on the user: its open cards, which stay
     * answerable. Each answer resumes the run. Absent otherwise.
     */
    parked?: import('../agents/types').ParkedRun | null;
}

/**
 * The backend refused a `park` frame: the run waits on something that cannot
 * park (a credit confirmation, say), so it keeps running. The client stops it
 * as it would without parking.
 */
export interface WSParkRefusedEvent extends WSBaseEvent {
    event: 'park_refused';
    run_id?: string | null;
    reason: 'not_parkable' | string;
}

/**
 * A run's resolved citations, sent after `run_complete`.
 *
 * Resolving citations means asking this plugin what each marker points at, so
 * it finishes well after the answer does. Current backends embed a run's own
 * citations in its `run_complete`: a completed run's frame is held until they
 * are resolved, and a run that did not finish (stopped or failed) gets a
 * partial `run_complete` carrying them, sent before its terminal `error`
 * frame. This event carries the citations of earlier runs that a resume
 * continues, under each run's own id. A client applies the citations of
 * either frame the same way.
 */
export interface WSRunCitationsEvent extends WSBaseEvent {
    event: 'run_citations';
    run_id: string;
    /** Authenticated Beaver owner of the run, when supplied by the server. */
    user_id?: string;
    citations: import('../types/citations').Citation[];
    /** Site icons by host, named by web page citations' `icon_host`. */
    site_icons?: Record<string, string> | null;
}

/** Done event signaling the request is fully complete (after persistence, usage logging, etc.) */
export interface WSDoneEvent extends WSBaseEvent {
    event: 'done';
}

/** Reply to a client `ping` (see WSPingMessage) */
export interface WSPongEvent extends WSBaseEvent {
    event: 'pong';
}

/** Streaming done event: all LLM tokens sent, post-processing (citations) still in progress */
export interface WSStreamingDoneEvent extends WSBaseEvent {
    event: 'streaming_done';
    run_id: string;
}

/**
 * What the server removed from the thread while reconciling it against a
 * legacy retry request (`retry_run_id` / `retry_keep_run_ids`).
 *
 * Kept for wire compatibility.
 */
export interface WSRetryTruncation {
    /** Runs deleted from the thread by this request, oldest first. */
    deleted_run_ids: string[];
    /** Which anchor the truncation used, or null when none ran. */
    anchored_by: 'thread_run_ids' | 'keep_set' | 'retry_run_id' | null;
}

/** Thread event sent when a thread is initialized or created */
export interface WSThreadEvent extends WSBaseEvent {
    event: 'thread';
    thread_id: string;
    /**
     * Present when the server reconciled this thread against a legacy retry
     * request. Never triggered by current clients, which ignore it.
     */
    retry_truncation?: WSRetryTruncation | null;
}

/** Thread name event sent after background thread name generation completes */
export interface WSThreadNameEvent extends WSBaseEvent {
    event: 'thread_name';
    thread_id: string;
    name: string;
}

/** Error event for communicating failures */
export interface WSErrorEvent extends WSBaseEvent {
    event: 'error';
    /** Error type identifier (e.g., 'llm_rate_limit', 'llm_auth_error') */
    type: string;
    /** User-friendly message (may contain HTML links for billing/settings) */
    message: string;
    /** The run ID this error relates to (if applicable) */
    run_id?: string;
    /** Technical details for debugging/logging */
    details?: string;
    /** Whether a retry button should be shown */
    is_retryable?: boolean;
    /** Seconds to wait before retrying (optional) */
    retry_after?: number;
    /** Whether the run can be resumed from the point of failure */
    is_resumable?: boolean;
    /** Whether the frontend should automatically resume by starting a new run */
    try_auto_resume?: boolean;
    /** show the beaver credits button */
    has_beaver_fallback?: boolean;
}

/** Warning event for non-fatal issues */
export interface WSWarningEvent extends WSBaseEvent {
    event: 'warning';
    run_id: string;
    type: string;
    message: string;
    data?: Record<string, any>;
}

/** Retry event sent when the backend is retrying a failed request */
export interface WSRetryEvent extends WSBaseEvent {
    event: 'retry';
    run_id: string;
    /** Current attempt number (1-indexed) */
    attempt: number;
    /** Maximum number of attempts */
    max_attempts: number;
    /** Brief explanation of why retry is needed */
    reason: string;
    /** How long we're waiting before retry (if known) */
    wait_seconds?: number | null;
    /** If true, frontend should clear any partial content streamed before this retry */
    reset: boolean;
}

/** Agent action event sent when an action is detected during streaming */
export interface WSAgentActionsEvent extends WSBaseEvent {
    event: 'agent_actions';
    run_id: string;
    actions: import('../agents/agentActionTypes').AgentAction[];
}

/** Missing Zotero data event sent when referenced items are not available in the backend */
export interface WSMissingZoteroDataEvent extends WSBaseEvent {
    event: 'missing_zotero_data';
    run_id: string;
    items: ZoteroItemReference[];
}

export interface WSDataError {
    reference: ZoteroItemReference;
    error: string;
    error_code?: string;
    /** Technical details for debugging/logging */
    details?: string;
}

export interface WSPageImage {
    /** 1-indexed physical page number */
    page_number: number;
    /** Printed page label for this physical page, when known. */
    page_label?: string;
    /** Base64-encoded image data */
    image_data: string;
    /** Image format (png or jpeg) */
    format: 'png' | 'jpeg';
    /** Image width in pixels */
    width: number;
    /** Image height in pixels */
    height: number;
}

/** Request from backend to fetch a whole-document Beaver Extract result */
export interface WSZoteroDocumentRequest extends WSBaseEvent {
    event: 'zotero_document_request';
    request_id: string;
    /**
     * May be a parent item; frontend resolves it to a PDF attachment.
     * Absent for external-file requests (exactly one of `attachment` or
     * `external_file_key` is set).
     */
    attachment?: ZoteroItemReference | null;
    /**
     * Key of a user-attached external file (the 8-character key from an
     * 'ext-<KEY>' id), served from the plugin's external-files store.
     */
    external_file_key?: string | null;
    mode: BeaverExtractResult['mode'];
    /** Reject threshold for total document page count; not a page clamp. */
    max_pages?: number | null;
    /**
     * Requested file size cap. Accepted for wire compatibility and ignored:
     * the frontend's file-size ceiling is a client-side preference.
     */
    max_file_size_mb?: number | null;
    /** Frontend-side extraction deadline in seconds. */
    timeout_seconds?: number;
    /** Maximum uncompressed serialized size of payload. */
    max_payload_bytes?: number | null;
    /**
     * Extraction schema version to produce for the resolved content kind.
     * Absent means the current version. A producible version that is not
     * current is extracted on demand without the document cache (structured
     * mode only); any other version fails with `unsupported_schema_version`.
     */
    schema_version?: string | null;
    /**
     * How a read of a scan that needs OCR waits. `handoff`: answer at once
     * with `ocr_pending` and its `ocr_job_id`; the backend then waits outside
     * this request with `ocr_wait_request` and fetches again. `none`: start
     * OCR if needed but never wait. Absent (older backends): wait inside this
     * request, within its deadline.
     */
    ocr_wait?: 'handoff' | 'none' | null;
}

/**
 * Request from backend to wait for the OCR of a scan that a document read
 * answered with `ocr_pending`. The plugin answers `running` at its deadline.
 */
export interface WSOcrWaitRequest extends WSBaseEvent {
    event: 'ocr_wait_request';
    request_id: string;
    /** The `ocr_job_id` of the `ocr_pending` document response. */
    ocr_job_id: string;
    timeout_seconds: number;
}

export interface WSOcrWaitResponse {
    type: 'ocr_wait';
    request_id: string;
    ocr_job_id: string;
    /**
     * `done`: the OCR job ended (text prepared, failed, or stopped), so the
     * document can be fetched again. `running`: still going at the deadline.
     * `not_found`: the id names no OCR job this plugin can wait on.
     */
    status: 'done' | 'running' | 'not_found';
}

/** Request from backend to render attachment pages as images */
export interface WSZoteroAttachmentPageImagesRequest extends WSBaseEvent {
    event: 'zotero_attachment_page_images_request';
    request_id: string;
    attachment: ZoteroItemReference;
    /**
     * 1-indexed page numbers to render (defaults to all pages if not specified).
     * Each entry is either a physical 1-based index (number) or a PDF page
     * label string (e.g. "iv"). Same resolution semantics as start_page.
     */
    pages?: (number | string)[];
    /** Scale factor (1.0 = 72 DPI, 2.0 = 144 DPI, etc.). Default: 1.0 */
    scale?: number;
    /** Target DPI (alternative to scale, takes precedence if provided) */
    dpi?: number;
    /** Output format. Default: "png" */
    format?: 'png' | 'jpeg';
    /** JPEG quality (1-100), only used for format="jpeg". Default: 85 */
    jpeg_quality?: number;
    /** Optional max width in pixels for rendered pages (clamped to hard cap). */
    max_width?: number;
    /** Optional max height in pixels for rendered pages (clamped to hard cap). */
    max_height?: number;
    /** Skip caller-specific soft limits. Beaver's hard caps still apply. Default: false */
    skip_local_limits?: boolean;
    /**
     * When true, resolve `pages` entries against PDF page labels first,
     * falling back to 1-based document index when no label matches.
     */
    prefer_page_labels?: boolean;
    /** Frontend-side rendering deadline in seconds. */
    timeout_seconds?: number;
}

/** Request from backend to fetch a Zotero image attachment as a vision-ready image */
export interface WSZoteroAttachmentImageRequest extends WSBaseEvent {
    event: 'zotero_attachment_image_request';
    request_id: string;
    /** May be a parent item; frontend resolves it to an image attachment. */
    attachment: ZoteroItemReference;
    /** Maximum output width in pixels. Default: 1568, hard-capped at 4096. Never upscales. */
    max_width?: number;
    /** Maximum output height in pixels. Default: 1568, hard-capped at 4096. Never upscales. */
    max_height?: number;
    /**
     * Output format. 'auto' (default) passes PNG/JPEG sources through
     * unchanged when no resize is needed; otherwise JPEG sources re-encode
     * as JPEG and everything else as PNG (falling back to JPEG when the
     * PNG exceeds the output byte budget).
     *
     * Animated sources (GIF/APNG/animated WebP) are decoded to their first
     * frame.
     */
    format?: 'png' | 'jpeg' | 'auto';
    /** JPEG quality (1-100), used when the output is JPEG. Default: 85 */
    jpeg_quality?: number;
    /** Frontend-side processing deadline in seconds. */
    timeout_seconds?: number;
}

/**
 * Request from backend to fetch rendered images from an attachment (unified
 * `view` tool). The frontend resolves the attachment and dispatches
 * internally: PDF attachments render the requested page range; image
 * attachments return a single (possibly downscaled/converted) image and
 * ignore the page range and dpi. The response always carries a list of
 * images (length 1 for image attachments).
 *
 * Supersedes WSZoteroAttachmentPageImagesRequest and
 * WSZoteroAttachmentImageRequest for backends that gate on the `view_tool`
 * client feature; the legacy messages remain for older backends.
 */
export interface WSZoteroViewImagesRequest extends WSBaseEvent {
    event: 'zotero_view_images_request';
    request_id: string;
    /**
     * May be a parent item; frontend resolves it to a PDF or image attachment.
     * Absent for external-file requests (exactly one of `attachment` or
     * `external_file_key` is set).
     */
    attachment?: ZoteroItemReference | null;
    /**
     * Key of a user-attached external file (the 8-character key from an
     * 'ext-<KEY>' id), served from the plugin's external-files store.
     */
    external_file_key?: string | null;
    /**
     * First page to render (1-indexed, contiguous range). Default: 1.
     * Ignored for image attachments. Inverted ranges (end_page < start_page)
     * and ranges spanning more than the frontend's hard per-request cap are
     * rejected with `invalid_page_value`, not clamped.
     */
    start_page?: number | null;
    /** Last page to render (inclusive). Default: start_page. Ignored for image attachments. */
    end_page?: number | null;
    /** Target DPI for PDF page rendering. Ignored for image attachments. */
    dpi?: number | null;
    /** Maximum output width in pixels for image attachments (never upscales). Ignored for PDFs. */
    max_width?: number | null;
    /** Maximum output height in pixels for image attachments (never upscales). Ignored for PDFs. */
    max_height?: number | null;
    /** Output format. Defaults: 'png' for PDF pages, 'auto' for image attachments. */
    format?: 'png' | 'jpeg' | 'auto' | null;
    /** JPEG quality (1-100), used when the output is JPEG. Default: 85 */
    jpeg_quality?: number | null;
    /** Skip caller-specific soft limits. Beaver's hard caps still apply. Default: false */
    skip_local_limits?: boolean;
    /** Frontend-side processing deadline in seconds. */
    timeout_seconds?: number;
}

/**
 * Data for a single reference to check if it exists in Zotero library.
 * Matches the fields needed by findExistingReference.
 */
export interface ExternalReferenceCheckItem {
    /** Identifier for this item in the request (e.g., source_id from the backend) */
    id: string;
    /** Item title for fuzzy matching */
    title?: string;
    /** Date string (any format, year is used for comparison) */
    date?: string;
    /** DOI for exact matching */
    doi?: string;
    /** ISBN for exact matching (books) */
    isbn?: string;
    /** Array of creator last names for fuzzy matching */
    creators?: string[];
    /** PubMed id, matched against a `PMID: <id>` line in Extra */
    pmid?: string | null;
    /** Record URL (e.g. a trial's registry page) */
    url?: string | null;
    /** Report number (e.g. a trial's NCT id) */
    report_number?: string | null;
}

/** Request from backend to check if references exist in Zotero library */
export interface WSExternalReferenceCheckRequest extends WSBaseEvent {
    event: 'external_reference_check_request';
    request_id: string;
    /**
     * Libraries to search in, as portable library tokens (`"u"` / `"g<groupID>"`),
     * library names, or legacy device-local numeric ids. If not provided, search
     * every library the user has not excluded from Beaver.
     */
    library_ids?: Array<number | string>;
    /** References to check */
    items: ExternalReferenceCheckItem[];
}

/** Result for a single external reference check */
export interface ExternalReferenceCheckResult {
    /** The id from the request */
    id: string;
    /** Whether a matching item was found */
    exists: boolean;
    /** Zotero item reference if found */
    item?: ZoteroItemReference;
}

/** Response to external reference check request */
export interface WSExternalReferenceCheckResponse {
    type: 'external_reference_check';
    request_id: string;
    results: ExternalReferenceCheckResult[];
    /** Optional timing breakdown for diagnostics */
    timing?: FrontendTimingMetadata;
}

/** Item search result with attachments (unified format) */
export interface ItemSearchFrontendResultItem {
    item: ItemData;
    attachments: AttachmentInfo[];
    /** Semantic similarity score (0-1) for topic searches, undefined for metadata searches */
    similarity?: number;
}

/**
 * Optional timing breakdown from frontend operations.
 * Used for backend diagnostics to understand where time is spent during search operations.
 */
export interface FrontendTimingMetadata {
    /** Allow additional timing keys from TimingAccumulator, plus string diagnostics such as `active_addons` */
    [key: string]: number | string | undefined;
    /** Total operation time in milliseconds */
    total_ms?: number;
    /** Time spent in search/query phase */
    search_ms?: number;
    /** Time spent serializing items */
    serialization_ms?: number;
    /** Number of items processed */
    item_count?: number;
    /** Number of attachments processed */
    attachment_count?: number;

    // Serialization breakdown (cumulative across parallel items)
    /** Time spent loading Zotero data types before serialization */
    data_loading_ms?: number;
    /** Cumulative time in serializeItem() across all items */
    item_serialization_ms?: number;
    /** Cumulative time in processAttachmentInfoBatch() across all items */
    attachment_processing_ms?: number;
    /** Cumulative time fetching attachment items + best attachment + sync dates */
    att_fetch_ms?: number;
    /** Cumulative time loading attachment data types */
    att_load_data_ms?: number;
    /** Cumulative time serializing individual attachments */
    att_serialize_ms?: number;
    /** Cumulative time computing item sync status */
    att_status_ms?: number;
    /** Cumulative time computing file status (page count, etc.) */
    att_file_status_ms?: number;

    // create_item action timings
    // NOTE: These buckets are nested, not disjoint. Summing them double-counts.
    // Hierarchy:
    //   total_ms
    //     └─ resolve_library_ms
    //     └─ apply_ms
    //          ├─ create_zotero_item_ms
    //          │    ├─ resolve_target_ms
    //          │    ├─ identifier_translation_ms | url_translation_ms | manual_creation_ms
    //          │    └─ add_to_collection_ms
    //          ├─ post_save_ms
    //          └─ pdf_check_ms
    /** Time resolving target library (name lookup, editability check) */
    resolve_library_ms?: number;
    /** Time spent in resolveImportTarget inside createZoteroItem */
    resolve_target_ms?: number;
    /** Time spent in Zotero identifier translation (DOI / ISBN / PMID / arXiv) */
    identifier_translation_ms?: number;
    /** Time spent in Zotero URL translation via HiddenBrowser (should be 0 on WS path) */
    url_translation_ms?: number;
    /** Time spent in manual (non-translator) item creation */
    manual_creation_ms?: number;
    /** Time adding the newly-created item to a collection */
    add_to_collection_ms?: number;
    /** Time spent in createZoteroItem (identifier + url + manual + collection) */
    create_zotero_item_ms?: number;
    /** Time saving post-creation field edits (extra, collections, tags) */
    post_save_ms?: number;
    /** Time checking for existing PDF attachments after creation */
    pdf_check_ms?: number;
    /** Total time inside applyCreateItemData (createZoteroItem + post-processing) */
    apply_ms?: number;

    // Committed-transaction timings (summed over an action's writes)
    /** Time from starting a write transaction to its commit */
    tx_commit_ms?: number;
    /** Time from the commit until the write returned (Notifier observers, capped by the grace period) */
    post_commit_ms?: number;
    /** Writes that returned while their Notifier observers were still running */
    observers_deferred?: number;
    /** Active non-system add-ons (`id@version`, comma separated), sent only when observers were slow */
    active_addons?: string;

    // Reference check specific timings
    /** Time spent in phase 1: identifier (DOI/ISBN) lookup */
    phase1_identifier_lookup_ms?: number;
    /** Time spent in phase 2: fetching title candidates */
    phase2_title_candidates_ms?: number;
    /** Time spent in phase 3: fuzzy matching */
    phase3_fuzzy_matching_ms?: number;
    /** Number of title candidates fetched from database */
    candidates_fetched?: number;
    /** Number of matches found by identifiers */
    matches_by_identifier?: number;
    /** Number of matches found by fuzzy matching */
    matches_by_fuzzy?: number;
}

/** Request from backend to search Zotero library by metadata */
export interface WSItemSearchByMetadataRequest extends WSBaseEvent {
    event: 'item_search_by_metadata_request';
    request_id: string;

    // Query parameters (at least one required, combined with AND)
    /** Keyword or phrase from the title (substring match) */
    title_query?: string;
    /** All terms in any order. Single letters and small Roman numerals match as labels, and numbers are never split. */
    title_terms?: string[];
    /** Each term must occur in a creator name, possibly on different creators. */
    creator_terms?: string[];
    /** Author name to search (substring match) */
    author_query?: string;
    /** Publication/journal name to search (substring match) */
    publication_query?: string;

    // Filters (optional, narrow results further)
    /** Minimum publication year (inclusive) */
    year_min?: number;
    /** Maximum publication year (inclusive) */
    year_max?: number;
    /** Filter by item type (e.g., "journalArticle") */
    item_type_filter?: string;
    /** Filter by library names or IDs (OR logic) */
    libraries_filter?: (string | number)[];
    /** Filter by tag names (OR logic) */
    tags_filter?: string[];
    /** Filter by collection names or keys (OR logic) */
    collections_filter?: (string | number)[];

    // Options
    limit: number;
    /** Number of results to skip for pagination. Default: 0. Optional for backward compatibility. */
    offset?: number;
}

/** Error codes for item search failures */
export type ItemSearchErrorCode =
    | 'ambiguous_collection'
    | 'internal_error'         // General internal error
    | 'database_error'         // Database/indexing error
    | 'invalid_request'        // Invalid request parameters
    | 'collection_not_found'   // collections_filter matched no collection the search covers
    | 'library_not_found'      // libraries_filter matched no library on this device
    | 'library_not_searchable' // a filter matched only in a library excluded from Beaver
    | 'tag_not_found'          // tags_filter matched no tag in the searched libraries
    | 'timeout'               // Operation timed out
    | 'library_unavailable'
    | 'library_collection_mismatch';

/** Response to item metadata search request */
export interface WSItemSearchByMetadataResponse {
    /** Part of the scope could not be searched, a match could not be read, or a cap may have hidden matches. */
    incomplete?: boolean;
    /** Absolute zero-based positions of items among eligible matches when serialization skipped rows. */
    item_offsets?: number[];
    /** Collection filters omitted from a partially successful discovery search. */
    unresolved_collections?: string[];
    type: 'item_search_by_metadata';
    request_id: string;
    items: ItemSearchFrontendResultItem[];
    /** Error message if search failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: ItemSearchErrorCode | null;
    /** Optional timing breakdown for diagnostics */
    timing?: FrontendTimingMetadata;
}

/** Request from backend to search Zotero library by topic using semantic search */
export interface WSItemSearchByTopicRequest extends WSBaseEvent {
    event: 'item_search_by_topic_request';
    request_id: string;

    // Query parameter (required)
    /** A concise topic phrase (2-8 words) for semantic search */
    topic_query: string;

    // Filters (optional, narrow results further)
    /** List of author last names to filter results (OR'd) */
    author_filter?: string[];
    /** Minimum publication year (inclusive) */
    year_min?: number;
    /** Maximum publication year (inclusive) */
    year_max?: number;
    /** Filter by library names or IDs (OR logic) */
    libraries_filter?: (string | number)[];
    /** Filter by tag names (OR logic) */
    tags_filter?: string[];
    /** Filter by collection names or keys (OR logic) */
    collections_filter?: (string | number)[];

    // Options
    limit: number;
    /** Number of results to skip for pagination. Default: 0. Optional for backward compatibility. */
    offset?: number;
}

/** Response to item topic search request */
export interface WSItemSearchByTopicResponse {
    /** Collection filters omitted from a partially successful discovery search. */
    unresolved_collections?: string[];
    type: 'item_search_by_topic';
    request_id: string;
    items: ItemSearchFrontendResultItem[];
    /** Error message if search failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: ItemSearchErrorCode | null;
    /** Optional timing breakdown for diagnostics */
    timing?: FrontendTimingMetadata;
}

/** Publication-year filter for resolve-search-filters requests. */
export interface ResolveSearchFiltersYear {
    /** Minimum publication year (inclusive) */
    min?: number;
    /** Maximum publication year (inclusive) */
    max?: number;
    /** Exact publication year to match (overrides min/max when set) */
    exact?: number;
}

/**
 * Request from backend to resolve structured filters into attachment references
 * for full-text search.
 *
 * Values are OR'd within a dimension and AND'd across dimensions. Each matched
 * item contributes all agent-supported attachments.
 */
export interface WSResolveSearchFiltersRequest extends WSBaseEvent {
    event: 'resolve_search_filters_request';
    request_id: string;
    /** Library names or ids, intersected with searchable libraries */
    libraries?: (string | number)[];
    /** Collection key, compound key, or name */
    collections?: (string | number)[];
    /** Tag names, resolved per library */
    tags?: string[];
    /** Creator-name substrings */
    authors?: string[];
    /** Publication-year filter */
    year?: ResolveSearchFiltersYear;
    /** Include items in subcollections of matched collections. Default: true. */
    recursive_collections?: boolean;
}

/** Filter values that matched nothing in any searched library. */
export interface ResolveSearchFiltersUnresolved {
    collections?: (string | number)[];
    tags?: string[];
    authors?: string[];
    libraries?: (string | number)[];
}

/** Response to a resolve-search-filters request. */
export interface WSResolveSearchFiltersResponse {
    type: 'resolve_search_filters';
    request_id: string;
    /** Deduped attachment references matched by the filters */
    attachments: ZoteroItemReference[];
    /** Filter values that matched nothing in any searched library */
    unresolved?: ResolveSearchFiltersUnresolved;
    /** Error message if resolution failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: ItemSearchErrorCode | null;
    /** Optional timing breakdown for diagnostics */
    timing?: FrontendTimingMetadata;
}

// =============================================================================
// Zotero Item Quick Search (one string, ORed across title / creators / year)
// =============================================================================

/**
 * How much an item row carries, for the ops that let the caller choose.
 *
 * - `compact`: a {@link QuickSearchHit} — what a chip, a menu row and a hover
 *   card need, and nothing else.
 * - `full`: the op's rich row (item metadata plus attachments for the searches,
 *   the whole `toJSON` payload for `get_metadata`).
 *
 * The projection is a parameter rather than a second op so a picker and the
 * agent cannot disagree about what an item is or what matched.
 */
export type ItemProjectionDetail = 'compact' | 'full';

/** How much each quick-search hit carries. See {@link ItemProjectionDetail}. */
export type QuickSearchDetail = ItemProjectionDetail;

/**
 * A single quick-search hit in the `compact` projection.
 *
 * `display_name` and `description` are computed by the Zotero client, so every
 * surface calls the same item the same thing. A client must render these
 * rather than rebuild a label from creators, or its chips drift from what
 * citations and tool-call headers show for the same item.
 *
 * The pair is designed as two lines: `display_name` is the headline
 * ("Smith 2014") and `description` the context under it.
 */
export interface QuickSearchHit {
    /** Device-local library id. Portable identity is `library_ref`. */
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). */
    library_ref?: string;
    zotero_key: string;
    /** Zotero item type, for the row's icon */
    item_type: string;
    /** Chip label, e.g. "Legewie and DiPrete 2014" */
    display_name: string;
    /**
     * Second line for the row: title and publication context, or the parent
     * relationship for a note or attachment. Shorter than `formatted_citation`.
     */
    description?: string;
    title?: string;
    year?: number;
    /** One-line bibliographic reference */
    formatted_citation?: string;
    /** Whether the item has at least one child attachment */
    has_attachment?: boolean;
    /** Ranking score; higher ranks first. Explains the result order. */
    score?: number;
}

/**
 * Request from backend to run a quick search over the user's Zotero library.
 *
 * Unlike `item_search_by_metadata`, which ANDs separate title/creator/
 * publication conditions, this takes one raw string and ORs it across
 * title-like fields, creator fields and the year — Zotero's own
 * `quicksearch-titleCreatorYear`. That is the shape a picker needs, which has
 * one string and no idea which field it belongs to.
 */
export interface WSItemQuickSearchRequest extends WSBaseEvent {
    event: 'item_quick_search_request';
    request_id: string;

    /** The user's raw string. ORed across title-like fields, creators and year. */
    query: string;

    // Filters (optional, narrow results further)
    /** Filter by item type (e.g., "journalArticle") */
    item_type_filter?: string;
    /** Filter by library names, refs or IDs (OR logic) */
    libraries_filter?: (string | number)[];
    /** Filter by tag names (OR logic) */
    tags_filter?: string[];
    /** Filter by collection names or keys (OR logic) */
    collections_filter?: (string | number)[];

    // Options
    /** What each hit carries. Default 'compact'. */
    detail?: QuickSearchDetail;
    /** Maximum number of results to return. Default 20. */
    limit?: number;
    /** Number of results to skip for pagination. Default 0. */
    offset?: number;
}

/** Response to a quick search request */
export interface WSItemQuickSearchResponse {
    /** Collection filters omitted from a partially successful discovery search. */
    unresolved_collections?: string[];
    type: 'item_quick_search';
    request_id: string;
    /**
     * Ranked hits, highest score first. `QuickSearchHit[]` when `detail` is
     * 'compact', `ItemSearchFrontendResultItem[]` when 'full' — branch on the
     * echoed `detail` rather than sniffing the rows.
     */
    items: QuickSearchHit[] | ItemSearchFrontendResultItem[];
    /** Projection the items are in; echoes the request's resolved `detail`. */
    detail: QuickSearchDetail;
    /**
     * Ranked matches before pagination — every one of them reachable with
     * `offset`, so a client can page the whole set.
     *
     * When `truncated` is true this is a floor, not the library's true match
     * count: ranking every match of a very common query is unbounded work, so
     * the provider ranks a bounded candidate set per library.
     */
    total_count: number;
    /**
     * True when a library held more matches than the provider's ranking budget,
     * so `total_count` undercounts and the ranking covers only part of the
     * matches. A client should treat it as "too many — keep typing" rather than
     * paging deeper. Omitted by older providers.
     */
    truncated?: boolean;
    /** Error message if search failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: ItemSearchErrorCode | null;
    /** Optional timing breakdown for diagnostics */
    timing?: FrontendTimingMetadata;
}

/** Level of file status analysis to perform for attachments */
export type FileStatusLevel = 'none' | 'lightweight' | 'full';

/** Request from backend to fetch Zotero item/attachment data */
export interface WSZoteroDataRequest extends WSBaseEvent {
    event: 'zotero_data_request';
    request_id: string;
    /** Whether to include attachments of the items */
    include_attachments: boolean;
    /** Whether to include parents of the items */
    include_parents: boolean;
    /**
     * Whether to include child notes of referenced regular items.
     * Optional; older backends may omit it. When undefined, default to true
     * to match the new backend default.
     */
    include_notes?: boolean;
    /** References to fetch data for */
    items: ZoteroItemReference[];
    /**
     * Level of file status analysis for attachments:
     * - 'none': Skip file_status entirely (fastest, for metadata-only lookups)
     * - 'lightweight': Fast checks without reading full PDF (default)
     * - 'full': Full analysis including OCR detection (slowest, reads full PDF)
     */
    file_status_level?: FileStatusLevel;
}

/** Response to zotero data request */
export interface WSZoteroDataResponse {
    type: 'zotero_data';
    request_id: string;
    /** Item metadata with status for successfully retrieved items */
    items: ItemDataWithStatus[];
    /** Attachment metadata with status for successfully retrieved attachments */
    attachments: AttachmentDataWithStatus[];
    /** Note metadata for successfully retrieved notes */
    notes?: NoteResultItem[];
    /** Annotation metadata for successfully retrieved annotations */
    annotations?: AnnotationResultItem[];
    /** Optional errors for references that couldn't be retrieved */
    errors?: WSDataError[];
}

/** Error codes for document extraction failures */
export type ZoteroDocumentErrorCode =
    | 'invalid_format'      // Invalid library_id or zotero_key format
    | 'not_found'           // Attachment not found in Zotero
    | 'not_attachment'      // Item is not an attachment
    | 'not_pdf'             // Attachment is not a PDF
    | 'unsupported_type'    // Attachment kind not supported for reading
    | 'is_linked_url'       // Attachment is a linked URL, not a stored file
    | 'file_missing'        // PDF file not available locally
    | 'file_too_large'      // PDF file exceeds size limit
    | 'file_permission_denied' // The OS refused Zotero access to the local file (folder permissions, file lock)
    | 'encrypted'           // PDF is password-protected
    | 'no_text_layer'       // PDF needs OCR
    | 'ocr_pending'         // OCR started for a scan; wait with `ocr_wait_request` (only for `ocr_wait: 'handoff'`)
    | 'invalid_pdf'         // Invalid/corrupted PDF
    | 'empty_document'      // PDF opened but has no readable pages
    | 'pdf_too_complex'     // PDF exhausted the parser's memory
    | 'pdf_parser_crash'    // PDF crashes the local PDF parser
    | 'too_many_pages'      // PDF exceeds page count limit
    | 'page_out_of_range'   // Requested pages are out of range
    | 'download_failed'     // Remote file download failed
    | 'timeout'             // Extraction timed out
    | 'worker_unavailable'  // The local PDF engine could not start / died and could not be respawned (transient, retryable)
    | 'extraction_failed'  // General extraction failure
    | 'recursion_limit'     // Extraction overflowed the JS stack ("too much recursion" / "Maximum call stack")
    | 'library_excluded'    // Attachment is in a library the user excluded from Beaver
    | 'library_unavailable' // Attachment is in a library unavailable on this computer
    | 'document_too_large'  // Serialized extraction result exceeds the WebSocket transfer budget
    | 'beaver_table'        // The item is a Beaver table; `error` names its portable id so the backend can redirect to read_table
    | 'schema_version_mismatch'
    | 'unsupported_schema_version' // Requested `schema_version` is not producible for this content kind and mode
    | 'mode_mismatch';

/**
 * Health of the PDF worker slot that failed or timed out. Counters are
 * cumulative for the session. Failure details describe this operation only.
 */
export interface WSWorkerDiagnostics {
    /** Worker slot that served the request. */
    slot: string;
    /** True when this failure was the busy-lease watchdog reaping the operation. */
    lease_reaped: boolean;
    /** Lease reaps this session. */
    lease_reap_count: number;
    /** Op name of the most recent lease reap. */
    last_lease_reap_op?: string | null;
    /** Busy age (ms) of the most recent lease reap. */
    last_lease_reap_age_ms?: number | null;
    /** Worker spawns this session (respawn-churn signal). */
    spawn_count: number;
    /** Stale-worker retries this session. */
    retry_count: number;
    /** Synchronous spawn retries, counted separately from stale-worker retries. */
    spawn_retry_count?: number;
    failure_kind?: 'spawn' | 'stale' | 'queue_full';
    failure_phase?: 'module_import' | 'construction' | 'configure' | 'operation' | 'queue' | 'unknown';
    failure_reason?: 'import_failed' | 'construction_failed' | 'worker_error' | 'message_error'
        | 'post_failed' | 'configure_timeout' | 'not_configured' | 'worker_changed' | 'queue_full' | 'unknown';
    exception_name?: string;
    /** Gecko failure code (nsresult) of the exception, e.g. 0x80520012 for a
     * missing file. */
    exception_result?: number;
    /** Current or last worker's warm-up. Normal teardown interrupts it.
     * A newly spawned worker starts at not_attempted. */
    prewarm_status?: 'not_attempted' | 'pending' | 'succeeded' | 'failed' | 'interrupted';
    /** Whether a renderer enqueued the restart prompt during this operation. */
    restart_prompt_shown?: boolean;
    /** Consecutive worker start failures. */
    consecutive_start_failures: number;
    /** Whether a live worker exists right now. */
    has_worker: boolean;
    /** Accepted operations currently in flight on the slot. */
    in_flight: number;
    /** Age (ms) of the oldest in-flight operation; null when idle. */
    oldest_in_flight_age_ms?: number | null;
}

/**
 * Facts about the served Zotero attachment that a successful read cannot
 * derive from the file itself. Gathered from the Zotero database within a
 * short budget and omitted when that budget runs out, so the backend only
 * refreshes its metadata cache from a complete picture.
 */
export interface ServedAttachmentDiagnostics {
    /** Whether the served file is its parent item's primary attachment. */
    is_primary: boolean;
    /** Number of annotations on the served attachment. */
    annotations_count: number;
}

/** PDF request timings in whole milliseconds. Failures carry only observed stages. */
export interface WSDocumentTimings {
    /** From receiving the request to building the response. */
    total_ms: number;
    /**
     * How the document was obtained: `cache` (the plugin's document cache had
     * it), `extracted` (this request ran the extraction), or `shared` (another
     * request's extraction of the same document, or a cache entry written
     * meanwhile).
     */
    source?: 'cache' | 'extracted' | 'shared';
    /** Stage active when the request deadline expired. */
    timeout_phase?: 'resolve' | 'cache_lookup' | 'file_read' | 'page_count' | 'worker_route'
        | 'client_queue' | 'worker_start' | 'worker_queue' | 'extract' | 'ocr_wait'
        | 'cache_write' | 'diagnostics_wait';
    /** Extraction used a resident PDF, resent bytes on a miss, or sent bytes directly. */
    resident_document?: 'reused' | 'miss' | 'unused';
    /** Portion of client_queue_ms spent acquiring a worker. */
    route_wait_ms?: number;
    /** Resolving the attachment's file (local path, size, remote availability). */
    resolve_ms?: number;
    /** Document-cache lookups before extracting. */
    cache_lookup_ms?: number;
    /** Reading (or downloading) the PDF bytes. */
    file_read_ms?: number;
    /** Page-count worker op, on a cache miss without stored metadata. */
    page_count_ms?: number;
    /** Extraction worker op, round trip as seen by the plugin. */
    extract_ms?: number;
    /**
     * Waiting for other work, summed over the request's worker ops (page count
     * and extraction, so part of `page_count_ms` and `extract_ms`): in the
     * plugin's worker queue behind other requests' operations.
     */
    client_queue_ms?: number;
    /** Likewise: waiting for the worker to start (spawn, MuPDF load, recycle). */
    worker_start_ms?: number;
    /** Likewise: sent to the worker, waiting while an earlier operation ran there. */
    worker_queue_ms?: number;
    /** Of `extract_ms`: the worker running the extraction. */
    worker_op_ms?: number;
    /**
     * The worker when this request used it: `starting` (it waited for the
     * worker to spawn and load), `first_extract` (no extraction had run on
     * this worker yet, so its code was not yet optimised), `warmed` (no
     * extraction had run yet, but the worker had run its warm-up extraction),
     * or `warm`.
     */
    worker_state?: 'starting' | 'first_extract' | 'warmed' | 'warm';
    /**
     * The worker slot the request's operations ran on: `hot`, or `background`
     * when the hot worker was busy and the request ran on the idle background
     * worker instead.
     */
    worker_slot?: 'hot' | 'background';
    /**
     * Set when the hot worker was busy but the request still queued on it:
     * `lane_busy` (the background worker was in use), `bg_not_warm` (it was
     * not started and warmed up yet), or `disabled`.
     */
    overflow_skip?: 'lane_busy' | 'bg_not_warm' | 'disabled';
    /** The worker's WASM heap after the request's last worker operation, MB. */
    worker_heap_mb?: number;
    /** The largest WASM heap a worker of this slot has reported so far, MB. */
    worker_peak_heap_mb?: number;
    /**
     * Writing the extracted result to the document cache. The plugin writes
     * after responding, so this is present only when the write had already
     * finished when the response was built; it is not part of `total_ms`.
     */
    cache_write_ms?: number;
    /** Waiting for `attachment_diagnostics` before responding. */
    diagnostics_wait_ms?: number;
}

/**
 * How a read fetched a file that was not on this computer by downloading it
 * into Zotero's storage first (Zotero's own on-demand download). Sent on the
 * read response, success or error, only when a download was attempted.
 */
export interface WSFileDownloadReport {
    /**
     * `downloaded`: the file is now on this computer. `not_on_server`: remote
     * storage has no copy. `failed`: the download failed. `timed_out`: still
     * downloading when the read stopped waiting. `unavailable`: Zotero could
     * not start a download (offline, not signed in, WebDAV not verified).
     * `limit_reached`: the run has no download slots available.
     */
    outcome: 'downloaded' | 'not_on_server' | 'failed' | 'timed_out' | 'unavailable' | 'limit_reached';
    /** Zotero had marked the file as available in remote storage before the attempt. */
    flagged: boolean;
    library_type: 'user' | 'group' | 'publications' | 'feed';
    storage_mode: 'zfs' | 'webdav';
    /** Time the read waited for the download. */
    duration_ms?: number;
}

export interface WSZoteroDocumentResponse {
    type: 'zotero_document';
    request_id: string;
    /** Reference for the served Zotero attachment (routing handle) */
    resolved_attachment?: ZoteroItemReference | null;
    /** Echo of the external file key for external-file requests. */
    external_file_key?: string | null;
    content_type?: string | null;
    content_kind?: ExtractContentKind | null;
    result?: DocumentExtractResult | null;
    /** Served attachment's parent regular item anchor, when it has one. */
    parent_item?: ItemStub | null;
    /** Display metadata for the served attachment.
     * 
     * `attachment_id` is the model-facing id of the same file
     * (`<library_id>-<zotero_key>` for Zotero attachments,
     * `ext-<key>` for external files).
     */
    served_attachment?: AttachmentStub | null;
    /** Primary flag and annotation count of the served Zotero attachment (success only, best effort). */
    attachment_diagnostics?: ServedAttachmentDiagnostics | null;
    /** Page count on error responses when available. */
    total_pages?: number | null;
    error?: string | null;
    error_code?: ZoteroDocumentErrorCode | null;
    /** The OCR job to wait for, on an `ocr_pending` response. */
    ocr_job_id?: string | null;
    /** Why a scan has no text, on a PDF's `no_text_layer` response; the backend renders the text. */
    ocr_reason?: OcrReason | null;
    /** Worker health snapshot on timeout or worker_unavailable. */
    worker_diagnostics?: WSWorkerDiagnostics | null;
    /** Original PDF length in bytes, when known. */
    source_size_bytes?: number;
    /** Where the PDF request spent its time, including partial failure timings. */
    timings?: WSDocumentTimings | null;
    file_download?: WSFileDownloadReport | null;
}

/** Error codes for attachment page image rendering failures */
export type AttachmentPageImagesErrorCode =
    | 'invalid_format'      // Invalid library_id or zotero_key format
    | 'not_found'           // Attachment not found in Zotero
    | 'not_attachment'      // Item is not an attachment
    | 'not_pdf'             // Attachment is not a PDF
    | 'is_linked_url'       // Attachment is a linked URL, not a stored file
    | 'file_missing'        // PDF file not available locally
    | 'file_too_large'      // PDF file exceeds size limit
    | 'file_permission_denied' // The OS refused Zotero access to the local file (folder permissions, file lock)
    | 'encrypted'           // PDF is password-protected
    | 'invalid_pdf'         // Invalid/corrupted PDF
    | 'empty_document'      // PDF opened but has no readable pages
    | 'pdf_too_complex'     // PDF exhausted the parser's memory
    | 'pdf_parser_crash'    // PDF crashes the local PDF parser
    | 'too_many_pages'      // PDF exceeds page count limit
    | 'page_out_of_range'   // Requested pages are out of range
    | 'download_failed'     // Remote file download failed
    | 'invalid_page_value'  // Non-parseable string or unresolved label
    | 'timeout'             // Rendering timed out
    | 'library_excluded'    // Attachment is in a library the user excluded from Beaver
    | 'library_unavailable' // Attachment is in a library unavailable on this computer
    | 'render_failed'; // General rendering failure

/** Response to zotero attachment page images request */
export interface WSZoteroAttachmentPageImagesResponse {
    type: 'zotero_attachment_page_images';
    request_id: string;
    attachment: ZoteroItemReference;
    /** Rendered page images (empty array if error) */
    pages: WSPageImage[];
    /** Total number of pages in the document */
    total_pages: number | null;
    /** Error message if rendering failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: AttachmentPageImagesErrorCode | null;
    /** Worker health snapshot, attached to timeout error responses. */
    worker_diagnostics?: WSWorkerDiagnostics | null;
    file_download?: WSFileDownloadReport | null;
}

/** Error codes for attachment image failures */
export type AttachmentImageErrorCode =
    | 'invalid_format'             // Invalid library_id, zotero_key, or request parameter format
    | 'not_found'                  // Attachment not found in Zotero
    | 'not_attachment'             // Item is not (resolvable to) an image attachment
    | 'not_image'                  // Attachment is not an image content type
    | 'is_linked_url'              // Attachment is a linked URL, not a stored file
    | 'unsupported_image_format'   // Image format the runtime cannot decode (TIFF, HEIC, SVG, ...)
    | 'file_missing'               // Image file not available locally
    | 'file_too_large'             // Image file exceeds size limit
    | 'file_permission_denied' // The OS refused Zotero access to the local file (folder permissions, file lock)
    | 'download_failed'            // Remote file download failed
    | 'decode_failed'              // Image could not be decoded (corrupt/truncated)
    | 'timeout'                    // Processing timed out
    | 'library_excluded'           // Attachment is in a library the user excluded from Beaver
    | 'library_unavailable'        // Attachment is in a library unavailable on this computer
    | 'image_processing_failed'; // General resize/encode failure

/** A processed attachment image. Field shapes align with WSPageImage. */
export interface WSAttachmentImage {
    /** Base64-encoded image data */
    image_data: string;
    /** Image format (png or jpeg) */
    format: 'png' | 'jpeg';
    /** Output image width in pixels */
    width: number;
    /** Output image height in pixels */
    height: number;
    /** Source image width in pixels (after EXIF orientation) */
    original_width: number;
    /** Source image height in pixels (after EXIF orientation) */
    original_height: number;
    /** Source MIME type, e.g. 'image/webp' */
    original_format: string;
    /** True when the output dimensions differ from the source */
    resized: boolean;
    /** True when the output MIME type differs from the source MIME type */
    converted: boolean;
}

/** Response to zotero attachment image request */
export interface WSZoteroAttachmentImageResponse {
    type: 'zotero_attachment_image';
    request_id: string;
    attachment: ZoteroItemReference;
    /** The attachment actually served when a parent item was auto-resolved. */
    resolved_attachment?: ZoteroItemReference | null;
    /** The processed image (null on error) */
    image: WSAttachmentImage | null;
    /** Error message if processing failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: AttachmentImageErrorCode | null;
    file_download?: WSFileDownloadReport | null;
}

/** Error codes for unified view-images failures */
export type ViewImagesErrorCode =
    | AttachmentPageImagesErrorCode
    | AttachmentImageErrorCode
    | 'unsupported_type'   // Attachment is neither a PDF nor an image
    | 'beaver_table'       // The item is a Beaver table; the backend redirects to read_table
    | 'view_failed'; // General dispatch-level failure

/** A single rendered image returned by a zotero_view_images request. */
export interface WSViewImage {
    /** Base64-encoded image data */
    image_data: string;
    /** Image format (png or jpeg) */
    format: 'png' | 'jpeg';
    /** Image width in pixels */
    width: number;
    /** Image height in pixels */
    height: number;
    /** 1-indexed physical page number for PDF pages. Absent for image attachments. */
    page_number?: number | null;
    /** Printed page label for this physical page, when known. */
    page_label?: string | null;
}

/** Response to zotero view images request */
export interface WSZoteroViewImagesResponse {
    type: 'zotero_view_images';
    request_id: string;
    /**
     * Echo of the requested attachment. Absent for external-file requests
     * (exactly one of `attachment` or `external_file_key` is set).
     */
    attachment?: ZoteroItemReference | null;
    /** Echo of the external file key for external-file requests. */
    external_file_key?: string | null;
    /** Reference for the served Zotero attachment (routing handle) */
    resolved_attachment?: ZoteroItemReference | null;
    /** Kind of the served attachment. Null on errors before resolution. */
    kind: 'pdf' | 'image' | null;
    /** Rendered images (empty on error; length 1 for image attachments) */
    images: WSViewImage[];
    /** Total number of pages in the document (PDFs only) */
    total_pages: number | null;
    /** Served attachment's parent regular item anchor, when it has one. */
    parent_item?: ItemStub | null;
    /** Display metadata for the served attachment.
     * 
     * `attachment_id` is the model-facing id of the same file
     * (`<library_id>-<zotero_key>` for Zotero attachments,
     * `ext-<key>` for external files).
     */
    served_attachment?: AttachmentStub | null;
    /** Error message if processing failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: ViewImagesErrorCode | null;
    /** Worker health snapshot, attached to timeout error responses. */
    worker_diagnostics?: WSWorkerDiagnostics | null;
    file_download?: WSFileDownloadReport | null;
}

/** Error codes for attachment search failures */
export type AttachmentSearchErrorCode =
    | 'invalid_format'      // Invalid library_id or zotero_key format
    | 'not_found'           // Attachment not found in Zotero
    | 'not_attachment'      // Item is not an attachment
    | 'not_pdf'             // Attachment is not a PDF
    | 'file_missing'        // PDF file not available locally
    | 'file_too_large'      // PDF file exceeds size limit
    | 'file_permission_denied' // The OS refused Zotero access to the local file (folder permissions, file lock)
    | 'encrypted'           // PDF is password-protected
    | 'invalid_pdf'         // Invalid/corrupted PDF
    | 'empty_document'      // PDF opened but has no readable pages
    | 'no_text_layer'       // PDF requires OCR — text search unavailable
    | 'too_many_pages'      // PDF exceeds page count limit
    | 'download_failed'     // Remote file download failed
    | 'timeout'             // Search timed out
    | 'library_excluded'    // Attachment is in a library the user excluded from Beaver
    | 'library_unavailable' // Attachment is in a library unavailable on this computer
    | 'search_failed'; // General search failure

/** Request from backend to search text within an attachment */
export interface WSZoteroAttachmentSearchRequest extends WSBaseEvent {
    event: 'zotero_attachment_search_request';
    request_id: string;
    attachment: ZoteroItemReference;
    /** Search query (literal phrase match, case-insensitive) */
    query: string;
    /** Maximum hits to return per page. Default: 100 */
    max_hits_per_page?: number;
    /** Skip caller-specific soft limits. Beaver's hard caps still apply. Default: false */
    skip_local_limits?: boolean;
    /** Frontend-side search deadline in seconds. */
    timeout_seconds?: number;
}

/** A single search hit within a page */
export interface WSSearchHit {
    /** Hit bounding box in source MuPDF top-left page coordinates. */
    bbox: { l: number; t: number; r: number; b: number; origin: "top-left" | "bottom-left" };
    /** Text role: heading, body, caption, footnote, unknown */
    role: string;
    /** Role weight applied to this hit */
    weight: number;
    /** Matched text content (if available) */
    matched_text?: string;
}

/** Search results for a single page */
export interface WSPageSearchResult {
    /** 0-indexed page number */
    page_index: number;
    /** Printed page label when known. */
    label?: string;
    /** Number of matches on this page */
    match_count: number;
    /** Computed relevance score for ranking */
    score: number;
    /** Total text length on the page (for context) */
    text_length: number;
    /** Individual search hits with positions */
    hits: WSSearchHit[];
}

/** Response to zotero attachment search request */
export interface WSZoteroAttachmentSearchResponse {
    type: 'zotero_attachment_search';
    request_id: string;
    attachment: ZoteroItemReference;
    /** Search query that was executed */
    query: string;
    /** Total number of matches across all pages */
    total_matches: number;
    /** Number of pages with at least one match */
    pages_with_matches: number;
    /** Total pages in the document */
    total_pages: number | null;
    /** Pages with matches, sorted by relevance score (highest first) */
    pages: WSPageSearchResult[];
    /** Error message if search failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: AttachmentSearchErrorCode | null;
    /** Worker health snapshot, attached to timeout error responses. */
    worker_diagnostics?: WSWorkerDiagnostics | null;
}

// =============================================================================
// Read Note Tool (Request/Response)
// =============================================================================

/** Request from backend to read a Zotero note's content */
export interface WSReadNoteRequest extends WSBaseEvent {
    event: 'read_note_request';
    request_id: string;
    /** Note identifier: "{libraryID}-{itemKey}" */
    note_id: string;
    /** Optional: start line (1-indexed). Omit to read from beginning. */
    offset?: number;
    /** Optional: max lines to return. Omit to read entire note. */
    limit?: number;
}

/** Response to read_note request */
export interface WSReadNoteResponse {
    type: 'read_note';
    request_id: string;
    success: boolean;
    /** Error message if success is false */
    error?: string;
    /** Note metadata */
    note_id?: string;
    /** Device-local Zotero library ID of the note. */
    library_id?: number;
    /** Zotero key of the note. */
    zotero_key?: string;
    /** Device-portable library identity ("u" | "g<groupID>") of the note. */
    library_ref?: string;
    title?: string;
    /** @deprecated Superseded by `parent_item`. Still emitted for clients/backends predating `parent_item`; remove once the backend reads `parent_item`. */
    parent_item_id?: string;
    /** @deprecated Superseded by `parent_item`. Still emitted for clients/backends predating `parent_item`; remove once the backend reads `parent_item`. */
    parent_title?: string;
    /** Bibliographic anchor for the parent item, when the note has one. */
    parent_item?: ItemStub | null;
    /** Total line count of the simplified HTML */
    total_lines?: number;
    /** The simplified HTML content */
    content?: string;
    /** Whether more lines exist beyond this page */
    has_more?: boolean;
    /** 1-indexed offset for the next page (undefined if no more lines) */
    next_offset?: number;
    /** Range of lines returned, e.g. '1-50' */
    lines_returned?: string;
    /** Items cited in the note content (resolved from citation tags) */
    cited_items?: ItemSummary[];
}

// =============================================================================
// Library Management Tools (Request/Response)
// =============================================================================

/** Search condition for zotero_search */
export interface ZoteroSearchCondition {
    /**
     * Zotero field to search, or `filename` for an attachment's file name (sent
     * only to clients that declare `zotero_search_filename`)
     */
    field: string;
    /** Comparison operator */
    operator: string;
    /** Value to compare against */
    value?: string | null;
}

/** Zotero item category */
export type ZoteroItemCategory = 'regular' | 'attachment' | 'note' | 'annotation' | 'all';

/**
 * `list_items` categories: the item categories, attachments with no parent
 * item, and Beaver tables. Both attachment categories leave tables out; `all`
 * keeps them, flagged `is_table`.
 */
export type ListItemsCategory = ZoteroItemCategory | 'standalone_attachment' | 'table';

/** Request from backend for zotero_search */
export interface WSZoteroSearchRequest extends WSBaseEvent {
    event: 'zotero_search_request';
    request_id: string;
    conditions: ZoteroSearchCondition[];
    join_mode: 'all' | 'any';
    library_id?: number | string | null;
    item_category?: ZoteroItemCategory | null;
    include_children: boolean;
    recursive: boolean;
    sort_by?: string | null;
    sort_order?: string | null;
    limit: number;
    offset: number;
    fields?: string[] | null;
    /** Post-filter: true = only items with attachments, false = only items without */
    has_attachments?: boolean | null;
}

/** Regular (non-note) result item from zotero_search */
export interface RegularSearchResultItem {
    result_type: 'regular';
    item_id: string;
    /** Device-portable library identity ("u" | "g<groupID>") of the item referenced by `item_id`. */
    library_ref?: string;
    item_type: string;
    title?: string | null;
    creators?: string | null;
    year?: number | null;
    extra_fields?: Record<string, any> | null;
}

/** Note result item from search/list results */
export interface NoteResultItem {
    result_type: 'note';
    item_id: string;
    /** Device-portable library identity ("u" | "g<groupID>") of the note referenced by `item_id`. */
    library_ref?: string;
    title?: string | null;
    /** @deprecated Superseded by `parent_item`. Still emitted for clients/backends predating `parent_item`; remove once the backend reads `parent_item`. */
    parent_item_id?: string | null;
    /** @deprecated Superseded by `parent_item`. Still emitted for clients/backends predating `parent_item`; remove once the backend reads `parent_item`. */
    parent_title?: string | null;
    /** Bibliographic anchor for the parent item, when the note has one. */
    parent_item?: ItemStub | null;
    date_modified?: string | null;
}

/** Attachment result item from search/list results */
export type AttachmentRowResult = AttachmentInfo & {
    result_type: 'attachment';
    /** @deprecated Superseded by `parent_item`. Still emitted for clients/backends predating `parent_item`; remove once the backend reads `parent_item`. */
    parent_title?: string | null;
    /** Bibliographic anchor for the parent item, when the attachment has one. */
    parent_item?: ItemStub | null;
    date_modified?: string | null;
};

/**
 * Annotation result item.
 *
 * Annotations are children of attachments, which are children of regular
 * items. The result surfaces both the parent attachment and the bibliographic
 * regular item so callers can:
 *  - render an annotation citation against the bibliographic parent.
 *  - power an LLM-facing tool (e.g. get_annotations) with clear identity
 *    names: `annotation_id` for the annotation itself, `attachment_id` for
 *    the PDF, `item_id` for the paper/book/record.
 */
export interface AnnotationResultItem {
    result_type: 'annotation';
    /** Annotation id, format "library_id-zotero_key". */
    annotation_id: string;
    /** Device-portable library identity ("u" | "g<groupID>") of the annotation referenced by `annotation_id`. */
    library_ref?: string;
    /** "highlight" | "underline" | "note" | "image" | "ink" | "text" */
    annotation_type?: string | null;
    /** Highlighted/selected text, when present. */
    text?: string | null;
    /** Comment attached to the annotation, when present. */
    comment?: string | null;
    /** Color hex (e.g. "#ffd400"). */
    color?: string | null;
    /** 1-based page number of the annotation's location. */
    page?: number | null;
    /** Non-PDF annotation label or legacy display text. */
    page_label?: string | null;
    /** Independently derived from the PDF margins when available. */
    printed_page_label?: string;
    /** Tag names attached to the annotation. */
    tags?: string[];
    /** Annotation author, when Zotero stores one. */
    author?: string | null;
    /**
     * Who made the annotation: `beaver` when its author marks it as Beaver's,
     * otherwise `user` (the user, a group member, or the file itself). The
     * author name is a preference and may be empty, so a Beaver annotation can
     * read as `user`, which errs toward leaving it alone.
     */
    created_by?: 'beaver' | 'user';
    /** Parent attachment id ("library_id-zotero_key"). */
    attachment_id?: string | null;
    /** Bibliographic regular item id ("library_id-zotero_key"). */
    item_id?: string | null;
    /** Zotero item type of the bibliographic regular item. */
    item_type?: string | null;
    /** Title of the bibliographic regular item. */
    item_title?: string | null;
    /** Formatted creators of the bibliographic regular item. */
    item_creators?: string | null;
    /** Publication year of the bibliographic regular item. */
    item_year?: number | null;
    date_added?: string | null;
    date_modified?: string | null;
}

/** Result item from zotero_search (regular, note, or attachment) */
export type ZoteroSearchResultItem = RegularSearchResultItem | NoteResultItem | AttachmentRowResult;

/** A Beaver table, from list_items with `item_category: 'table'`. */
export interface TableListResultItem {
    result_type: 'table';
    /** The table's item id, e.g. `u-KEY`. */
    item_id: string;
    /** Device-portable library identity ("u" | "g<groupID>") of the table. */
    library_ref?: string;
    title: string;
    date_added?: string | null;
    date_modified?: string | null;
}

/** Result item from list_items (regular, note, attachment, or table) */
export type ListItemsResultItem = RegularListResultItem | NoteResultItem | AttachmentRowResult | TableListResultItem;

/** Brief library info for error responses */
export interface AvailableLibraryInfo {
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    name: string;
}

/** Response to zotero_search request */
export interface WSZoteroSearchResponse {
    type: 'zotero_search';
    request_id: string;
    items: ZoteroSearchResultItem[];
    total_count: number;
    error?: string | null;
    error_code?: string | null;
    /** Available libraries (only included when error_code is 'library_not_found' or 'library_unavailable') */
    available_libraries?: AvailableLibraryInfo[] | null;
    /** Non-fatal warnings (e.g., conditions Zotero rejected). Search still executed. */
    warnings?: string[] | null;
}

/** Request from backend for list_items */
export interface WSListItemsRequest extends WSBaseEvent {
    event: 'list_items_request';
    request_id: string;
    library_id?: number | string | null;
    collection_key?: string | null;
    /**
     * Built-in view to list instead of a collection. Typed as a string because
     * the backend may send a view this client does not know; the handler
     * rejects anything outside `ListableSpecialCollectionType`.
     */
    special_collection?: string | null;
    tag?: string | null;
    /**
     * `standalone_attachment` is sent only to clients that declare
     * `list_items_standalone_attachments`, `table` only to clients that
     * declare `list_items_tables`.
     */
    item_category: ListItemsCategory;
    include_children?: boolean;
    /**
     * With `include_children`: sort and page top-level items only and nest each
     * item's children on its row (`attachments` / `notes`). Sent only to
     * clients that declare `list_items_nested_children`.
     */
    nest_children?: boolean;
    /** Add `abstract` to every regular row. */
    include_abstract?: boolean;
    recursive: boolean;
    sort_by: string;
    sort_order: string;
    limit: number;
    offset: number;
    /** Post-filter: true = only items with attachments, false = only items without */
    has_attachments?: boolean | null;
}

/** Regular (non-note) result item from list_items */
export interface RegularListResultItem {
    result_type: 'regular';
    item_id: string;
    /** Device-portable library identity ("u" | "g<groupID>") of the item referenced by `item_id`. */
    library_ref?: string;
    item_type: string;
    title?: string | null;
    creators?: string | null;
    year?: number | null;
    date_added?: string | null;
    date_modified?: string | null;
    /**
     * Set only for an `include_abstract` request: "" when the item has no
     * abstract. Left out when it could not be read, which tells the backend to
     * look it up another way.
     */
    abstract?: string;
    /**
     * Set only for a `nest_children` request: the item's attachments, primary
     * first, then by title. Left out when its children could not be read.
     */
    attachments?: AttachmentRowResult[];
    /** Set with `attachments`: the item's child notes, by title. */
    notes?: NoteResultItem[];
}

/** Response to list_items request */
export interface WSListItemsResponse {
    type: 'list_items';
    request_id: string;
    items: ListItemsResultItem[];
    total_count: number;
    library_name?: string | null;
    collection_name?: string | null;
    error?: string | null;
    error_code?: string | null;
    /** Available libraries (only included when error_code is 'library_not_found' or 'library_unavailable') */
    available_libraries?: AvailableLibraryInfo[] | null;
}

/**
 * Request from backend for resolve_population.
 *
 * Resolves the complete set of item ids matching a filter description in one
 * round trip, so a batch job never has to page through `list_items`.
 * Every filter is ANDed with every other one; `conditions_join_mode` sets how
 * the `conditions` list is joined among itself, and joins nothing else.
 * `any_conditions` is one more OR-group, ANDed with all of them.
 * Filters left unset do not constrain the result, so an otherwise empty
 * request selects the whole library.
 */
export interface WSResolvePopulationRequest extends WSBaseEvent {
    event: 'resolve_population_request';
    request_id: string;
    /** Library id or name. When absent, infer from collection references or use the user's default library. */
    library_id?: number | string | null;
    /**
     * Collection references, including legacy bare keys scoped to the library.
     * Qualified IDs must agree with an explicitly requested library. ORed: an item matches when it is in ANY of them.
     */
    collection_keys?: string[] | null;
    /** Include items from subcollections of every scoped collection. */
    recursive: boolean;
    /** Exact tag names. ORed: an item matches when it carries ANY of them. */
    tags?: string[] | null;
    /** Only items that belong to no collection. */
    unfiled: boolean;
    /** Only items that carry no tags. */
    untagged: boolean;
    /** Additional search conditions, joined per `conditions_join_mode` and ANDed with the other filters. */
    conditions: ZoteroSearchCondition[];
    /**
     * How the entries of `conditions` are joined with each other. 'all' ANDs
     * them; 'any' ORs them, so an item matches when it satisfies at least one.
     * Absent or unrecognized = 'all'.
     *
     * It joins the `conditions` list ALONE. `collection_keys`, `tags`,
     * `unfiled`, `untagged`, `has_attachments` and `item_category` stay ANDed
     * with the conditions group and with each other, so 'any' can only be used
     * to widen within `conditions`.
     *
     * Under 'any' the list may not contain a `unfiled`, `retracted`,
     * `publications` or `feed` condition: Zotero applies each of those as a
     * search-wide flag rather than as a matchable condition, so it would be
     * ANDed with the other entries instead of ORed with them. Such a request
     * is rejected with `invalid_request` rather than resolved to a population
     * narrower than described.
     */
    conditions_join_mode?: 'all' | 'any' | null;
    /**
     * A second condition list, ORed among itself and ANDed with `conditions`
     * and with every other filter.
     *
     * This is what expresses a filter that mixes the two joins — one condition
     * that must always hold AND several alternatives of which one must — which
     * `conditions_join_mode` cannot: it joins the whole `conditions` list one
     * way or the other.
     *
     * Subject to the same search-wide-flag restriction as an ORed `conditions`
     * list: a `unfiled`, `retracted`, `publications` or `feed` entry is
     * rejected with `invalid_request` rather than resolved as an ANDed one.
     *
     * A handler that applies this MUST set `any_conditions_applied` on the
     * response. Ignoring the field drops the group and resolves a population
     * WIDER than described, which the caller has to be able to detect.
     */
    any_conditions?: ZoteroSearchCondition[] | null;
    /** 'regular' = bibliographic items, 'attachment' = child attachments. */
    item_category: 'regular' | 'attachment';
    /** Include matching standalone attachments before exclusions and truncation. */
    include_standalone_attachments?: boolean;
    /**
     * Attachment populations only: leave out a web snapshot (`text/html`)
     * whose parent item also has a PDF or EPUB attachment in the population.
     * Applied before exclusions and truncation, so every tranche of a
     * continued job sees the same population.
     *
     * A handler that applies this MUST set `sibling_snapshots_skipped`.
     */
    skip_sibling_snapshots?: boolean;
    /** Filter regular items by attachment presence; null = no filter. */
    has_attachments?: boolean | null;
    /**
     * Maximum number of ids to return. Further matches are counted, not
     * returned. 0 returns no ids (total_count is still the true match count).
     */
    max_items: number;
    /**
     * Item ids to leave out of the result. Applied before truncation to
     * `max_items`, so a caller paging one tranche at a time can reach the
     * next — excluding after would return the same first `max_items` matches
     * every time. Entries may use any id grammar; resolve each to this
     * device's library before comparing, do not match on the raw string.
     *
     * A handler that applies this MUST set `excluded_count` (including 0)
     * so the caller can tell a build that honoured the field from one that
     * ignored it.
     */
    exclude_item_ids?: string[] | null;
    /**
     * 'newest_first' sorts matches by date added, most recent first, before
     * truncation to `max_items`. Omitted = oldest first. A handler that
     * applies it MUST echo it in `order_applied`.
     */
    order?: 'newest_first' | null;
}

/** Response to resolve_population request */
export interface WSResolvePopulationResponse {
    type: 'resolve_population';
    request_id: string;
    /**
     * Matching item ids in portable form (`u-<key>` for the personal library,
     * `g<groupID>-<key>` for groups — group id, not the device-local library
     * id), deterministic order, length <= max_items.
     */
    item_ids: string[];
    /**
     * True number of matches, counted after any `exclude_item_ids` were
     * removed but before truncation.
     */
    total_count: number;
    /**
     * How many matching items `exclude_item_ids` removed.
     *
     * Presence confirms this build applied the exclusion. Set on every
     * successful resolution (0 when nothing was excluded); absent from a
     * failure and from a build that predates the field. A shrinking
     * population and an ignored field both come back short, so the ids
     * alone cannot tell them apart.
     */
    excluded_count?: number | null;
    /**
     * Number of bibliographic items the filters matched, counted before any
     * attachment population is derived from them and before truncation.
     *
     * Under `item_category: 'regular'` it equals `total_count`. Under
     * `item_category: 'attachment'` the two answer different questions:
     * `total_count` counts the attachments hanging off the matched items, so it
     * can be larger than this one, and it is 0 whenever none of the matched
     * items has an attachment. This count is therefore what separates "the
     * filters matched nothing" from "the filters matched, but none of the
     * matches has an attachment" — two cases that call for opposite
     * corrections. It says nothing about whether an attachment's file is
     * present on disk: an attachment record is counted either way. Linked-URL
     * attachments are never part of an attachment population.
     *
     * Set on every successful resolution; absent from a failure and from a
     * provider that predates the field.
     */
    matched_item_count?: number | null;
    /** True when total_count exceeded max_items and item_ids was cut short. */
    truncated: boolean;
    /**
     * Display names of the library and collections the filters resolved
     * against. The approval card names the population's location from these
     * and says nothing about it when they are absent, so omitting them costs
     * the user the WHERE half of what they are approving.
     *
     * `collection_names` is in the order `collection_keys` named them, and is
     * answered in full or not at all — the card cannot state the place from a
     * partial list, because the collections it skipped are part of the
     * population too.
     */
    library_name?: string | null;
    collection_names?: string[] | null;
    /** Portable identities aligned with collection_names; legacy keys remain accepted. */
    collection_ids?: string[];
    /**
     * Display names of the saved searches named by `savedSearch` conditions,
     * keyed by the condition value as sent. The approval card names a saved
     * search from these and falls back to its key.
     */
    saved_search_names?: Record<string, string> | null;
    /**
     * The join mode actually applied to the request's `conditions`. Set on
     * every successful resolution, and absent from a failure.
     *
     * A caller that asked for 'any' must check it: a provider that predates the
     * field answers without it, having resolved the population under 'all' —
     * strictly narrower than what was asked for, and otherwise indistinguishable
     * from a correct answer.
     */
    conditions_join_mode?: 'all' | 'any' | null;
    /**
     * True when the request's `any_conditions` group was applied.
     *
     * Set on every successful resolution by a build that knows the field —
     * true even for an empty group — and absent from a failure and from a
     * build that predates it. A caller that sent a non-empty group must check
     * it: a build that does not know `any_conditions` drops the group and
     * resolves a WIDER population, which its ids alone cannot reveal.
     */
    any_conditions_applied?: boolean | null;
    /** Confirms standalone attachments were included in resolution. */
    standalone_attachments_included?: boolean | null;
    /**
     * How many web snapshots `skip_sibling_snapshots` left out, counted before
     * exclusions and truncation. Set (including 0) on every successful
     * resolution of a request that asked for it; absent otherwise.
     */
    sibling_snapshots_skipped?: number | null;
    /** Echoes the request's `order` when it was applied; absent otherwise. */
    order_applied?: 'newest_first' | null;
    error?: string | null;
    error_code?: string | null;
    /** Available libraries (only included when error_code is 'library_not_found' or 'library_unavailable') */
    available_libraries?: AvailableLibraryInfo[] | null;
    /**
     * Unused by this response: a condition Zotero refuses fails the whole
     * resolution with `error_code: 'invalid_condition'` instead. The population
     * is about to be mutated, so a filter that could not be applied as
     * described has to produce an answer that cannot be acted on — no ids —
     * rather than ids the caller is trusted to discard.
     *
     * Kept so a caller that also reads older answers can still see them.
     */
    warnings?: string[] | null;
}

/** Request from backend for get_metadata */
/**
 * Request from backend for item_display.
 *
 * The display fields of specific items, in one round trip: a name, a second
 * line and a type per item, nothing else. The lean counterpart of
 * `get_metadata`, for a list that has to be drawn without the library at hand.
 * Issued once when a batch job's population is minted, so the receipt in the
 * transcript can name the items a row stands for.
 */
export interface WSItemDisplayRequest extends WSBaseEvent {
    event: 'item_display_request';
    request_id: string;
    /**
     * Item ids in either grammar (`u-KEY` / `g<groupID>-KEY`, or the legacy
     * `<libraryID>-KEY`). Bounded by the caller: a batch population is at
     * most 1,000 items.
     */
    item_ids: string[];
    /**
     * Also report whether each regular item has a document a table row
     * reads — a PDF, EPUB or HTML snapshot outside the trash (`has_pdf`).
     * Attachment presence only; no file is opened. Asked by the table card's
     * local lookups; the backend does not send it.
     */
    include_pdf?: boolean;
}

/** One item as a list draws it, computed by the client that owns the library. */
export interface ItemDisplayRow {
    /** The item's id as this client spells it, portable where it can be. */
    item_id: string;
    /** Zotero item type, for the row's icon. */
    item_type?: string | null;
    /**
     * The row's headline: "Author Year" for a regular item, the title for a
     * note or standalone attachment — the same label every other surface
     * gives the item.
     */
    display_name: string;
    /** The quieter second line: title and context, or the parent for a child item. */
    subtitle?: string | null;
    /** Attachments only: the broad content kind, for the icon. */
    content_kind?: string | null;
    /** Regular items, when the request asked: whether a PDF, EPUB or snapshot attachment exists. */
    has_pdf?: boolean;
}

/**
 * Response to an item_display request.
 *
 * Rows come back for the ids this client could resolve, in any order. An id
 * that is missing, in a library this device does not have, or excluded from
 * Beaver has no row and is not an error.
 */
export interface WSItemDisplayResponse {
    type: 'item_display';
    request_id: string;
    items: ItemDisplayRow[];
    error?: string | null;
    error_code?: string | null;
}

export interface WSGetMetadataRequest extends WSBaseEvent {
    event: 'get_metadata_request';
    request_id: string;
    item_ids: string[];
    include_attachments: boolean;
    include_notes: boolean;
    /**
     * What each row carries. Default 'full' — the historical behavior.
     *
     * 'compact' returns a {@link QuickSearchHit} per item (plus its `item_id`),
     * which is what a chip needs to render a bare reference from thread
     * history. It ignores `include_attachments` / `include_notes`, whose
     * payloads have no place in that projection.
     */
    detail?: ItemProjectionDetail;
}

/** Response to get_metadata request */
export interface WSGetMetadataResponse {
    type: 'get_metadata';
    request_id: string;
    /**
     * One row per resolved item. `QuickSearchHit & {item_id}` when `detail` is
     * 'compact', the full `toJSON` payload otherwise — branch on the echoed
     * `detail` rather than sniffing the rows.
     */
    items: Record<string, any>[];
    /** Projection the items are in; echoes the request's resolved `detail`.
     * Omitted by older providers, which always serve 'full'. */
    detail?: ItemProjectionDetail;
    not_found: string[];
    error?: string | null;
    error_code?: string | null;
}

/** Request from backend for get_annotations */
export interface WSGetAnnotationsRequest extends WSBaseEvent {
    event: 'get_annotations_request';
    request_id: string;
    attachment_id: string;
    limit: number;
    offset: number;
}

/** Response to get_annotations request */
export interface WSGetAnnotationsResponse {
    type: 'get_annotations';
    request_id: string;
    annotations: AnnotationResultItem[];
    total_count: number;
    error?: string | null;
    error_code?: string | null;
}

/** Request from backend for library-wide annotation search */
export interface WSFindAnnotationsRequest extends WSBaseEvent {
    event: 'find_annotations_request';
    request_id: string;
    text_contains?: string | null;
    comment_contains?: string | null;
    tag?: string | null;
    color?: string | null;
    annotation_type?: string | null;
    author?: string | null;
    attachment_id?: string | null;
    collection?: string | null;
    recursive: boolean;
    library_id?: number | string | null;
    modified_in_last?: string | null;
    sort_by: 'date_modified' | 'date_added' | 'reading_order';
    sort_order: 'asc' | 'desc';
    limit: number;
    offset: number;
}

/** Response to find_annotations request */
export interface WSFindAnnotationsResponse {
    type: 'find_annotations';
    request_id: string;
    annotations: AnnotationResultItem[];
    total_count: number;
    note?: string | null;
    error?: string | null;
    error_code?: string | null;
    available_libraries?: AvailableLibraryInfo[] | null;
}

// =============================================================================
// Library Management: List Collections
// =============================================================================

/** Request to list collections in a library */
export interface WSListCollectionsRequest extends WSBaseEvent {
    event: 'list_collections_request';
    request_id: string;
    library_id?: number | string | null;
    parent_collection_key?: string | null;
    include_item_counts: boolean;
    /**
     * List every descendant of the scope rather than its direct children only,
     * so a whole library is one call. Each row still carries `parent_key`, so
     * the caller can rebuild the tree.
     *
     * Gated by the `list_collections_recursive` client feature: a client
     * without it silently returns direct children only.
     */
    recursive?: boolean | null;
    limit: number;
    offset: number;
}

/** Collection information */
export interface CollectionInfo {
    library_id?: number;
    /** Device-portable library identity ("u" | "g<groupID>"). */
    library_ref?: string;
    /** Additive portable identity; collection_key remains the native key. */
    collection_id?: string;
    parent_collection_id?: string;
    collection_key: string;
    name: string;
    parent_key?: string | null;
    parent_name?: string | null;
    /**
     * Top-level regular items directly in this collection, excluding
     * attachments, notes and annotations.
     */
    item_count?: number;
    /**
     * Attachments sitting directly in this collection rather than under a
     * parent item.
     */
    standalone_attachment_count?: number;
    /**
     * Notes sitting directly in this collection rather than under a parent
     * item.
     */
    standalone_note_count?: number;
    subcollection_count: number;
}

/** Response to list_collections request */
export interface WSListCollectionsResponse {
    type: 'list_collections';
    request_id: string;
    collections: CollectionInfo[];
    total_count: number;
    library_id?: number | null;
    /** Device-portable library identity ('u' / 'g<groupID>') of the listed library. */
    library_ref?: string;
    library_name?: string | null;
    error?: string | null;
    error_code?: string | null;
    /** Available libraries (only included when error_code is 'library_not_found' or 'library_unavailable') */
    available_libraries?: AvailableLibraryInfo[] | null;
}

// =============================================================================
// Library Management: List Tags
// =============================================================================

/** Request to list tags in a library */
export interface WSListTagsRequest extends WSBaseEvent {
    event: 'list_tags_request';
    request_id: string;
    library_id?: number | string | null;
    collection_key?: string | null;
    min_item_count: number;
    /**
     * Keep only tags whose name contains this substring, case-insensitively.
     * Pushed into SQL, so it reduces the provider's work as well as the wire —
     * the escape hatch for a library with too many tags to fetch and filter
     * locally.
     *
     * Gated by the `list_tags_name_query` client feature: a client without it
     * silently returns the unfiltered list.
     */
    name_query?: string | null;
    /**
     * Which tags to return: `manual` (the user added the tag to at least one
     * item), `automatic` (every occurrence was imported with an item's
     * metadata) or `all`. Defaults to `all` when absent.
     *
     * Gated by the `list_tags_types` client feature: a client without it
     * ignores the field and returns every tag.
     */
    tag_type?: 'manual' | 'automatic' | 'all' | null;
    limit: number;
    offset: number;
}

/** Tag information */
export interface TagInfo {
    name: string;
    /** Number of top-level regular items carrying this tag. */
    item_count: number;
    /** Number of attachments carrying this tag. Omitted by older frontends. */
    attachment_count?: number;
    /** Number of notes carrying this tag. Omitted by older frontends. */
    note_count?: number;
    /** Number of annotations carrying this tag. Omitted by older frontends. */
    annotation_count?: number;
    color?: string | null;
    /**
     * `manual` if any occurrence is user-added, `automatic` if every
     * occurrence was imported with an item's metadata. One name can be both
     * (`itemTags.type` is per pair); manual wins. Omitted by older clients.
     */
    tag_type?: 'manual' | 'automatic';
}

/** Response to list_tags request */
export interface WSListTagsResponse {
    type: 'list_tags';
    request_id: string;
    tags: TagInfo[];
    total_count: number;
    /**
     * Manual tags in scope after the other filters, whatever `tag_type` asked
     * for. Always 0 from clients that do not report types.
     */
    manual_count?: number;
    /**
     * Automatic tags in scope after the other filters, whatever `tag_type`
     * asked for. Always 0 from clients that do not report types.
     */
    automatic_count?: number;
    library_id?: number | null;
    /** Device-portable library identity ('u' / 'g<groupID>') of the listed library. */
    library_ref?: string;
    library_name?: string | null;
    error?: string | null;
    error_code?: string | null;
    /** Available libraries (only included when error_code is 'library_not_found' or 'library_unavailable') */
    available_libraries?: AvailableLibraryInfo[] | null;
}

// =============================================================================
// Library Management: List Libraries
// =============================================================================

/** Request to list all available libraries */
export interface WSListLibrariesRequest extends WSBaseEvent {
    event: 'list_libraries_request';
    request_id: string;
}

/** Per-library count snapshot */
export interface LibrarySummary {
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    name: string;
    is_group: boolean;
    read_only: boolean;
    /** Regular items, excluding attachments, notes and annotations. */
    item_count: number;
    /**
     * Attachments that sit at the top level of the library rather than under a
     * parent item.
     */
    standalone_attachment_count?: number;
    /**
     * All notes in the library, both standalone and attached to an item. This
     * is a library-wide total, unlike the per-collection note count, which
     * covers only notes that are collection members in their own right.
     */
    note_count: number;
    collection_count: number;
    tag_count: number;
    /**
     * Opaque per-scope change markers, for a client caching this library's
     * collections or tags. Compare for equality and re-fetch on a mismatch;
     * never parse one, and never order two of them — the provider is free to
     * change how it computes them without a wire change.
     *
     * Per scope rather than per library so an item edit does not invalidate a
     * collection cache. Absent when the provider cannot compute them, which a
     * client must read as "no freshness oracle" (do not cache) rather than
     * "unchanged".
     */
    versions?: LibraryScopeVersions;
}

/** Per-scope change markers for one library. See `LibrarySummary.versions`. */
export interface LibraryScopeVersions {
    /**
     * Changes when the library's collections change (added, renamed, moved,
     * deleted). Deliberately **not** when the items inside them change, so a
     * response cached against this marker must be one taken with
     * `include_item_counts: false` — the counts would go stale under it.
     */
    collections?: string;
    /**
     * Changes when the library's tag list, per-tag usage or tag colors change.
     *
     * Scoped to the **library-wide** `list_tags` response. A response taken
     * with `collection_key` must not be cached against it: moving an
     * already-tagged item into or out of a collection changes which tags that
     * collection shows without changing any tag row or count in the library,
     * so this marker stays put while the scoped listing has moved. Cache the
     * library-wide list and narrow it client-side, or re-fetch a scoped list
     * every time.
     */
    tags?: string;
    /** Reserved for a surface that needs to cache items. Not emitted today. */
    items?: string;
}

/** Response to list_libraries request */
export interface WSListLibrariesResponse {
    type: 'list_libraries';
    request_id: string;
    indexing_status?: IndexingStatus;
    libraries: LibrarySummary[];
    total_count: number;
    error?: string | null;
    error_code?: string | null;
}

// =============================================================================
// Deferred Tool Events (Agent Action Approval Workflow)
// =============================================================================

/** User preference for how deferred tools should behave */
export type DeferredToolPreference = 'always_ask' | 'always_apply' | 'continue_without_applying';

/** Agent action type for deferred tools */
export type AgentActionType = 'highlight_annotation' | 'note_annotation' | 'create_highlight_annotations' | 'create_note_annotations' | 'edit_annotations' | 'create_item' | 'import_item' | 'create_parent_item' | 'edit_metadata' | 'create_collection' | 'organize_items' | 'edit_item_tags' | 'edit_item_collections' | 'manage_tags' | 'merge_items' | 'manage_collections' | 'confirm_extraction' | 'confirm_external_search' | 'edit_note' | 'edit_note_batch' | 'create_note';

/** Request from backend to validate an agent action */
export interface WSAgentActionValidateRequest extends WSBaseEvent {
    event: 'agent_action_validate';
    request_id: string;
    action_type: AgentActionType;
    action_data: Record<string, any>;
}

/** Error information for a failed field validation */
export interface FieldValidationErrorInfo {
    field: string;
    error: string;
    error_code: 'field_restricted' | 'field_unknown' | 'field_invalid_for_type';
}

/**
 * Alternative snippet returned when an `old_string` lookup fails in a note
 * edit. The backend surfaces these to the model so it can pick a candidate or
 * rewrite `old_string` to match exactly. Snippets are pre-truncated on the
 * plugin side — the backend must not re-truncate them.
 */
export interface ErrorCandidate {
    snippet: string;
    truncated: boolean;
    via:
        | 'whitespace_relaxed'
        | 'word_overlap'
        | 'inline_tag_drift'
        | 'structural_anchor'
        | 'fuzzy_window'
        | 'ambiguous_occurrence';
    score: number;
}

/** Per-edit validation failure for batch actions (e.g. edit_note_batch). */
export interface EditValidationError {
    /** Position of the failing edit in the request's edits[] array */
    index: number;
    error: string;
    error_code?: string | null;
    error_candidates?: ErrorCandidate[];
    /** Diagnostic matcher strategy; see `WSAgentActionValidateResponse.match_strategy`. */
    match_strategy?: string;
}

/** Response to agent action validation request */
export interface WSAgentActionValidateResponse {
    type: 'agent_action_validate_response';
    request_id: string;
    valid: boolean;
    error?: string | null;
    error_code?: string | null;
    /** Detailed list of field validation errors (for batch validation) */
    errors?: FieldValidationErrorInfo[];
    /**
     * Ranked alternative snippets when an edit_note old_string lookup fails.
     * Present with `error_code === 'old_string_not_found'` or
     * `'ambiguous_match'`. Already truncated — do not re-truncate.
     */
    error_candidates?: ErrorCandidate[];
    /**
     * Diagnostic for edit_note match failures, for logging only. With
     * `ambiguous_match`, the matcher strategy whose needle matched several
     * times (`exact` when old_string itself did); with `old_string_not_found`,
     * a fallback that matched but was refused because it could not pick one
     * target.
     */
    match_strategy?: string;
    /**
     * Per-edit validation failures for batch actions (e.g. edit_note_batch).
     * Present only when validating a multi-edit payload and one or more edits
     * fail; the whole batch is rejected (fail-closed).
     */
    edit_errors?: EditValidationError[];
    /** Current value for before/after tracking. Shape depends on action_type. */
    current_value?: any;
    /**
     * Optional normalized action payload returned by validation.
     * When present, the backend should persist and later execute this data
     * instead of the original request action_data.
     */
    normalized_action_data?: Record<string, any>;
    /** Display names of the collections the action touches */
    collection_names?: Record<string, string>;
    /**
     * `edit_item_tags` / `edit_item_collections` only: the display data the
     * backend builds the approval card's view from.
     */
    item_edit_preview?: ItemEditPreview;
    preference: DeferredToolPreference;
    /** Optional warnings surfaced during validation */
    warnings?: string[];
    /**
     * Optional plugin-side timing breakdown in milliseconds. Free-form keys
     * scoped to action_type. Backend logs as-is — do not interpret.
     */
    timing?: Record<string, number>;
}

/** Bibliographic display of one item in an {@link ItemEditPreview}. Missing fields are omitted. */
export interface ItemEditPreviewDisplay {
    title?: string;
    /** Compact last names: "Smith", "Smith & Jones", "Smith et al." */
    creators?: string;
    year?: number;
}

/** One item of an {@link ItemEditPreview}; attachments and notes carry their parent. */
export interface ItemEditPreviewItem extends ItemEditPreviewDisplay {
    item_type?: string;
    parent?: ItemEditPreviewDisplay;
}

/** A tag an item-edit action adds to a library that does not have it yet. */
export interface ItemEditPreviewNewTag {
    tag: string;
    library_ref: string | null;
}

/** How an existing spelling reported next to a new tag is used in its library. */
export interface ExistingTagDetail {
    name: string;
    /** Distinct items in the library that carry the spelling, of any tag type. */
    items: number;
    /** True when no item has the spelling as a manual tag, only as an automatic (imported) one. */
    automatic: boolean;
}

/** A new tag that differs from an existing tag of its library only in form. */
export interface ItemEditPreviewSimilarTag extends ItemEditPreviewNewTag {
    existing: string[];
    /** One entry per name in `existing`, in the same order. Omitted if any reported name lacks usage data. */
    existing_details?: ExistingTagDetail[];
}

/**
 * Validate-time display data for `edit_item_tags` / `edit_item_collections`.
 * The backend builds the approval card's view from it; the plugin never
 * renders it directly.
 */
export interface ItemEditPreview {
    /** Keyed by the normalized portable item id; every validated item. */
    items: Record<string, ItemEditPreviewItem>;
    /** `edit_item_collections` only, keyed by portable collection id. `path` includes the name; absent for top-level collections. */
    collections?: Record<string, { name: string; path?: string }>;
    /** `edit_item_tags` only: added tags that do not exist yet in an item's library. */
    new_tags?: ItemEditPreviewNewTag[];
    /** `edit_item_tags` only: new tags next to existing spellings of nearly the same name. */
    similar_tags?: ItemEditPreviewSimilarTag[];
}

/** Request from backend to execute an agent action */
export interface WSAgentActionExecuteRequest extends WSBaseEvent {
    event: 'agent_action_execute';
    request_id: string;
    action_type: AgentActionType;
    action_data: Record<string, any>;
    /** Timeout in seconds for the frontend to complete execution (default: 25 seconds) */
    timeout_seconds?: number;
    /** Agent action ID */
    action_id?: string;
    /** Run ID */
    run_id?: string;
    /** Thread ID */
    thread_id?: string;
    /** Tool call the action belongs to; absent from older backends. */
    toolcall_id?: string;
}

/** Response to agent action execution request */
export interface WSAgentActionExecuteResponse {
    type: 'agent_action_execute_response';
    request_id: string;
    success: boolean;
    error?: string | null;
    error_code?: string | null;
    /**
     * Ranked alternative snippets when an edit_note old_string lookup fails
     * at execute time. Present only with `error_code === 'old_string_not_found'`.
     * Already truncated — do not re-truncate.
     */
    error_candidates?: ErrorCandidate[];
    result_data?: Record<string, any>;
    /** Optional timing breakdown for diagnostics (e.g. create_item latency) */
    timing?: FrontendTimingMetadata;
}

/** Request from backend for user approval of a deferred action */
export interface WSDeferredApprovalRequest extends WSBaseEvent {
    event: 'deferred_approval_request';
    /** The AgentAction ID awaiting approval */
    action_id: string;
    /** The tool call ID this action belongs to (for UI matching) */
    toolcall_id: string;
    action_type: AgentActionType;
    action_data: Record<string, any>;
    /** Current value before the change. Shape depends on action_type. */
    current_value?: any;
    /**
     * The card's view model (`edit_item_tags` / `edit_item_collections` only).
     * The approval card renders from it alone; it is persisted with a parked
     * card and sent again on resume and reattach.
     */
    view?: ItemEditsView;
}

/** Response to deferred approval request (user's decision) */
export interface WSDeferredApprovalResponse {
    action_changes?: import('./duplicates').MergeItemsChoices;
    type: 'deferred_approval_response';
    action_id: string;
    approved: boolean;
    /** Optional additional instructions from the user (e.g., 'Change title to X instead') */
    user_instructions?: string | null;
}

/**
 * The backend is no longer waiting on an approval we responded to.
 *
 * Sent when a `deferred_approval_response` arrives after the backend's wait
 * expired (the tool already returned `pending` and the run moved on). Without
 * it the client cannot tell a swallowed response from one still being
 * processed, and would show the card as "awaiting approval" indefinitely.
 *
 * The proposal itself is unaffected — it is still stored and still applicable —
 * so the client should restore the card's local apply/reject controls. For
 * reason `parking` it keeps the answer instead and resumes the parked run with
 * it once the run has parked.
 */
export interface WSDeferredApprovalStale extends WSBaseEvent {
    event: 'deferred_approval_stale';
    /** The AgentAction ID whose approval response was too late */
    action_id: string;
    /**
     * `timed_out`: the backend was waiting and gave up.
     * `parking`: the card parks with its run; the answer resumes the parked run.
     * `unknown`: no record of this action on this connection.
     */
    reason: 'timed_out' | 'parking' | 'unknown';
}

/**
 * Ask the user to confirm continuing a run that is projected to cost credits.
 *
 * Unlike a deferred approval this carries no `toolcall_id` and no agent action:
 * the decision covers the whole run, not one tool call, so it renders as a
 * run-level card rather than inline with a tool.
 *
 * `title`, `message`, `details` and the two button labels are composed by the
 * backend and must be rendered verbatim. The numeric fields (`pending_credits`,
 * `projected_total_credits`, `threshold`) are for client-side logging and
 * telemetry only — the client must never build its own prose from them, since
 * only the backend knows how the projection was formed.
 */
export interface WSCreditConfirmationRequest extends WSBaseEvent {
    event: 'credit_confirmation_request';
    /** Correlation id for the response */
    confirmation_id: string;
    /** The agent run awaiting confirmation */
    run_id: string;
    /** Thread the run belongs to */
    thread_id?: string | null;
    /** Card title, composed by the backend */
    title: string;
    /** Card body text, composed by the backend */
    message: string;
    /** Closing line about what continuing means */
    footer?: string;
    /** Backend-provided docs link text */
    learn_more_label?: string;
    /** Docs path resolved against the client's environment-specific docs URL */
    learn_more_path?: string;
    /** Label for the approve button */
    approve_label: string;
    /** Label for the decline button */
    decline_label: string;
    /** Extra credits this decision authorizes (logging/telemetry only) */
    pending_credits: number;
    /** Projected total credits for the run if it continues (logging only) */
    projected_total_credits: number;
    /** Credit threshold that triggered this confirmation (logging only) */
    threshold: number;
    /** How long the backend will wait for a response */
    timeout_seconds: number;
}

/** Response to a credit confirmation request (the user's decision) */
export interface WSCreditConfirmationResponse {
    type: 'credit_confirmation_response';
    confirmation_id: string;
    /** Whether the user let the run continue */
    approved: boolean;
    /**
     * Optional note from the user, passed to the model when the run continues
     * without the priced steps. Only meaningful alongside a declined decision:
     * an approval covers the rest of the run unconditionally, so it cannot
     * carry a condition.
     */
    user_instructions?: string | null;
}

/**
 * The backend is no longer waiting on a credit confirmation.
 *
 * Sent when a `credit_confirmation_response` arrives after the backend's wait
 * expired (the run already proceeded without the answer). Unlike a deferred
 * approval there is nothing to apply locally — the decision has no local
 * equivalent — so the client just retires the card.
 */
export interface WSCreditConfirmationStale extends WSBaseEvent {
    event: 'credit_confirmation_stale';
    /** The confirmation whose response was too late */
    confirmation_id: string;
    /**
     * `timed_out`: the backend was waiting and gave up.
     * `unknown`: no record of this confirmation on this connection.
     */
    reason: 'timed_out' | 'unknown';
}

/**
 * Coverage a batch approval grants.
 *
 * `full_access` lets the batch's library edits apply without asking again;
 * `ask_each_time` keeps every per-call prompt. Mirrors the backend's
 * `BatchApprovalMode`; the two must stay in step.
 */
export type BatchApprovalMode = 'full_access' | 'ask_each_time';

/**
 * Ask the user to approve a batch job before it starts mutating.
 *
 * One decision covers a whole batch rather than a single tool call, so this
 * renders as a run-level card. Unlike a credit confirmation it carries a
 * `toolcall_id` — the call that declared the batch — so the card can be
 * anchored to it.
 *
 * Every user-facing string here is composed by the backend and must be
 * rendered verbatim; the client contributes only its own chrome (the mode
 * labels and the instructions placeholder). `destructive_warning` is
 * model-authored prose about what the batch removes or overwrites and belongs
 * in its own visually distinct block; it is empty when the batch declared
 * nothing destructive, and the block is then hidden.
 */
export interface WSBatchApprovalRequest extends WSBaseEvent {
    event: 'batch_approval_request';
    /** Correlation id for the response */
    approval_id: string;
    /** The agent run awaiting approval */
    run_id: string;
    /** Thread the run belongs to */
    thread_id?: string | null;
    /** Tool call that declared the batch, so the client can anchor the card */
    toolcall_id: string;
    /** Id of the batch awaiting approval */
    batch_id: string;
    /** Card title, composed by the backend */
    title: string;
    /**
     * The population's size, e.g. "184 items" — the emphasised half of the
     * scope line, and always set.
     */
    scope_primary: string;
    /**
     * Where that population lives, e.g. "in Methods and its subcollections";
     * empty when it cannot be stated truthfully, and the card then shows the
     * count alone.
     */
    scope_secondary: string;
    /** The batch goal, composed by the backend */
    message: string;
    /**
     * What the batch removes or overwrites, rendered verbatim in its own
     * block; empty when the batch declared nothing destructive.
     */
    destructive_warning: string;
    /**
     * What the job costs the user directly, rendered verbatim in its own
     * block; set only for a run served by the user's own API key that is large
     * enough to warn about, and empty for everyone else. Distinct from
     * `credit_chip`, which quotes Beaver credits: a BYOK run's real cost is its
     * provider's bill, which no credit figure states. Absent from a backend
     * that predates the field.
     */
    cost_warning?: string;
    /** Server-provided maximum for the question, shown verbatim beside the batch title when present. */
    credit_chip: string;
    /** Explanation of what the maximum covers, shown on hover. */
    credit_tooltip: string;
    /** Coverage mode the card preselects */
    default_mode: BatchApprovalMode;
    /** Label for the approve button */
    approve_label: string;
    /** Label for the decline button */
    decline_label: string;
    /** Label the decline button takes once the user has typed instructions */
    decline_with_instructions_label?: string;
    /** Backend-provided docs link text; empty means no link */
    learn_more_label?: string;
    /** Docs path resolved against the client's environment-specific docs URL */
    learn_more_path?: string;
    /**
     * Initial contents of the instructions box; a non-empty value also
     * opens it. Set only for a continuation, from the instructions the
     * earlier batch was approved with. An editable default — whatever
     * the response carries is what binds.
     */
    user_instructions_prefill?: string;
    /**
     * Whether the batch changes nothing in the library. The card then offers
     * no coverage choice — there is nothing for full access to cover — and
     * answers with `default_mode`. Absent from a backend that predates the
     * field, which is the same thing as a batch that writes.
     */
    read_only?: boolean;
    /** How long the backend will wait for a response */
    timeout_seconds: number;
}

/**
 * Response to a batch approval request (the user's decision).
 *
 * Both outcomes may carry instructions: on an approval they constrain how the
 * batch runs, on a decline they say what to do instead.
 */
export interface WSBatchApprovalResponse {
    type: 'batch_approval_response';
    approval_id: string;
    /** Whether the user approved the batch */
    approved: boolean;
    /** Coverage the approval grants */
    mode: BatchApprovalMode;
    /**
     * Optional instructions from the user, kept in front of the model for the
     * life of the batch and taking precedence over the batch goal.
     */
    user_instructions?: string | null;
}

/**
 * The backend is no longer waiting on a batch approval.
 *
 * Sent when a `batch_approval_response` arrives after the backend's wait
 * expired. The batch then runs with no coverage and every mutating call keeps
 * its own prompt, so there is nothing to apply locally — the client just
 * retires the card.
 */
export interface WSBatchApprovalStale extends WSBaseEvent {
    event: 'batch_approval_stale';
    /** The approval whose response was too late */
    approval_id: string;
    /**
     * `timed_out`: the backend was waiting and gave up.
     * `parking`: the card parks with its run; the answer resumes the parked run.
     * `unknown`: no record of this approval on this connection.
     */
    reason: 'timed_out' | 'parking' | 'unknown';
}

/** One selectable option of an ask_user_question item (ids are server-assigned) */
export interface AskUserQuestionOption {
    /** Server-assigned option id (e.g. 'q0-o1') */
    id: string;
    /** Display text for the option */
    label: string;
    /** Optional one-line explanation or tradeoff */
    description?: string | null;
}

/** One question of an ask_user_question request */
export interface AskUserQuestionItem {
    /** Server-assigned question id (e.g. 'q0') */
    id: string;
    /** Very short chip label for the question (max ~12 chars) */
    header?: string | null;
    /** The complete question to show the user */
    question: string;
    /** Selectable options, recommended option first */
    options: AskUserQuestionOption[];
    /** Whether multiple options may be selected */
    allow_multiple?: boolean;
    /** Whether a free-text 'Other' answer is offered */
    allow_custom?: boolean;
}

/**
 * Request from backend to ask the user structured multiple-choice question(s).
 * The agent run blocks until the frontend sends a WSAskUserQuestionResponse
 * with the matching question_id (or the backend-side timeout elapses).
 *
 * Like deferred_approval_request, this event carries no request_id — the
 * response is correlated by question_id.
 */
export interface WSAskUserQuestionRequest extends WSBaseEvent {
    event: 'ask_user_question_request';
    /** Correlation id for the response */
    question_id: string;
    /** The tool call ID this question belongs to (for inline UI matching) */
    toolcall_id: string;
    /** Optional card title */
    title?: string | null;
    /** The questions to present (1-4) */
    questions: AskUserQuestionItem[];
}

/** The user's answer to a single question of an ask_user_question request */
export interface AskUserQuestionAnswer {
    /** Matches AskUserQuestionItem.id (e.g. 'q0') */
    item_id: string;
    /** Ids of the selected options */
    selected_option_ids: string[];
    /** Free-text 'Other' answer the user typed, if any */
    custom_text?: string | null;
}

/** Response to an ask_user_question request (user's answers, or a skip) */
export interface WSAskUserQuestionResponse {
    type: 'ask_user_question_response';
    question_id: string;
    answers: AskUserQuestionAnswer[];
    /** True when the user skipped the question(s) (or no handler is registered) */
    cancelled: boolean;
}

// The response objects below are what each card sends live. A parked card's
// answer is the same object, carried in `BeaverAgentPrompt.deferred_results`.

export function deferredApprovalResponse(
    actionId: string,
    approved: boolean,
    userInstructions?: string | null,
    actionChanges?: import('./duplicates').MergeItemsChoices,
): WSDeferredApprovalResponse {
    return {
        type: 'deferred_approval_response',
        action_changes: actionChanges,
        action_id: actionId,
        approved,
        user_instructions: userInstructions,
    };
}

export function batchApprovalResponse(
    approvalId: string,
    approved: boolean,
    mode: BatchApprovalMode,
    userInstructions?: string | null,
): WSBatchApprovalResponse {
    return {
        type: 'batch_approval_response',
        approval_id: approvalId,
        approved,
        mode,
        user_instructions: userInstructions,
    };
}

export function askUserQuestionResponse(
    questionId: string,
    answers: AskUserQuestionAnswer[],
    cancelled: boolean = false,
): WSAskUserQuestionResponse {
    return {
        type: 'ask_user_question_response',
        question_id: questionId,
        answers,
        cancelled,
    };
}

/** Union type for all WebSocket events */
export type WSEvent =
    | WSReadyEvent
    | WSRequestAckEvent
    | WSPartEvent
    | WSPartDeltaEvent
    | WSToolReturnEvent
    | WSToolCallProgressEvent
    | WSToolCallArgsStreamEvent
    | WSToolCallArgsDeltaEvent
    | WSRunCompleteEvent
    | WSRunCitationsEvent
    | WSStreamingDoneEvent
    | WSDoneEvent
    | WSPongEvent
    | WSReattachedEvent
    | WSReattachUnavailableEvent
    | WSThreadEvent
    | WSThreadNameEvent
    | WSErrorEvent
    | WSWarningEvent
    | WSRetryEvent
    | WSAgentActionsEvent
    | WSMissingZoteroDataEvent
    | WSZoteroDocumentRequest
    | WSZoteroAttachmentPageImagesRequest
    | WSZoteroAttachmentImageRequest
    | WSZoteroViewImagesRequest
    | WSZoteroAttachmentSearchRequest
    | WSExternalReferenceCheckRequest
    | ArtifactRequest
    | WSZoteroDataRequest
    | WSItemSearchByMetadataRequest
    | WSItemSearchByTopicRequest
    | WSResolveSearchFiltersRequest
    | WSItemQuickSearchRequest
    // Library management tools
    | WSZoteroSearchRequest
    | WSListItemsRequest
    | WSResolvePopulationRequest
    | WSItemDisplayRequest
    | WSListCollectionsRequest
    | WSListTagsRequest
    | WSGetMetadataRequest
    | WSGetAnnotationsRequest
    | import('./duplicates').DuplicatesRequest
    | WSFindAnnotationsRequest
    | WSListLibrariesRequest
    // Note tools
    | WSReadNoteRequest
    // Deferred tool events
    | WSAgentActionValidateRequest
    | WSAgentActionExecuteRequest
    | WSDeferredApprovalRequest
    | WSDeferredApprovalStale
    // Run-level credit confirmation
    | WSCreditConfirmationRequest
    | WSCreditConfirmationStale
    // Run-level batch approval
    | WSBatchApprovalRequest
    | WSBatchApprovalStale
    // Table card
    | import('./tableCardProtocol').WSTableCardRequest
    | import('./tableCardProtocol').WSTableCardStale
    // User interaction events
    | WSAskUserQuestionRequest
    | WSParkRefusedEvent;

// =============================================================================
// Client Message Types (sent from frontend to backend)
// =============================================================================

/**
 * Authentication message sent immediately after WebSocket connection opens.
 * Must be the first message sent by the client.
 */
export interface WSAuthMessage {
    type: 'auth';
    /** JWT authentication token */
    token: string;
    /** frontend version */
    frontend_version?: string;
    /** Client identifier (e.g. 'zotero-plugin'). Absent for older
     * clients; the backend treats a missing value as 'zotero-plugin'. */
    client_type?: string;
    /** Features this client supports. When provided, the backend gates tools on
     * this set instead of deriving it from `frontend_version`. */
    client_features?: string[];
    /** Identifies the specific Zotero install behind this connection. Lets the
     * backend tell apart multiple installs of one Beaver account (e.g. work +
     * home both open) and show the user a recognizable label. Absent for
     * non-Zotero clients. */
    zotero_instance?: ZoteroInstanceWire;
    /** Extraction schema versions this client serves document requests in.
     * Absent for clients that serve no documents; the backend treats a missing
     * PDF entry as current "4", producible ["4"]. */
    extract_schema_versions?: ExtractSchemaVersionsWire;
    /** Provider-mode handshakes only: echo of the `wake_id` from the
     * provider-wake broadcast that triggered this connection. Absent for chat
     * connections and for provider connections opened without a wake. */
    wake_id?: string;
    /** Provider-mode handshakes only: echo of the originating backend
     * `instance_id` from the wake broadcast (multi-instance routing seam). */
    wake_instance_id?: string;
    /**
     * Total connect attempts for this handshake including the successful one.
     * New clients always send this, including `1` on first-try success.
     */
    connect_attempts: number;
    /**
     * Milliseconds from the start of the initial connection attempt until auth
     * was sent on this socket. Includes failed attempts and retry backoff.
     */
    connect_latency_ms: number;
    /** Compact summary of the failed attempt that triggered auto-retry. */
    last_connect_failure?: {
        stage: string;
        close_code?: number | null;
        timed_out?: boolean;
    };
}

/** Extraction schema versions of one content kind a client can produce. */
export interface ExtractSchemaVersionDeclaration {
    /** Version served when a document request names none. */
    current: string;
    /** Every version a document request may name, including `current`. */
    producible: string[];
}

/** Per-content-kind extraction schema versions, declared at connect. */
export type ExtractSchemaVersionsWire = Partial<
    Record<Exclude<ExtractContentKind, 'text'>, ExtractSchemaVersionDeclaration>
>;

/**
 * Wire shape (snake_case) identifying a Zotero install. `local_user_key` is always
 * present and unique per install — the discriminator when one Beaver account has
 * several installs connected. The rest are best-effort context and labels.
 *
 * `index_scope_refs` carries the install's searchable index scope — search-
 * index scope refs for libraries not excluded in Beaver Preferences.
 */
export interface ZoteroInstanceWire {
    local_user_key: string;
    /** True only for a confirmed signed-in sync identity, independent of automatic syncing. */
    sync_enabled?: boolean;
    /** Stored Zotero user ID for canonical item URIs. May persist after logout.
     * Only use for citation provenance when `sync_enabled` is explicitly true. */
    user_id?: string;
    account_name?: string;
    device_name?: string;
    /** Search-index scope refs in scope: `l<localUserKey>` (personal, always) and
     * `g<groupID>` values for searchable libraries.
     */
    index_scope_refs?: string[];
}

/**
 * Client feature identifiers — the shared vocabulary a client declares in the
 * auth handshake (`WSAuthMessage.client_features`) so the backend gates tools on
 * declared support rather than inferring from `frontend_version`. The string
 * values MUST match the backend's `FEAT_*` constants exactly.
 */
export const CLIENT_FEATURES = {
    ZOTERO_DUPLICATES: 'zotero_duplicates',
    LIBRARY_MANAGEMENT: 'library_management',
    MANAGE_LIBRARY_STRUCTURE: 'manage_library_structure',
    NOTE_SUPPORT: 'note_support',
    NOTE_APPEND: 'note_append',
    ANNOTATION_SUPPORT: 'annotation_support',
    FIND_ANNOTATIONS: 'find_annotations',
    EXTRACT: 'extract',
    BEAVER_EXTRACT: 'beaver_extract',
    IMAGE_EXTRACTION: 'image_extraction',
    VIEW_PAGE_IMAGES: 'view_page_images',
    READ_TOOL: 'read_tool',
    VIEW_TOOL: 'view_tool',
    FIND_IN_ATTACHMENTS: 'find_in_attachments',
    DOCUMENT_PAYLOAD_BUDGET: 'document_payload_budget',
    FILTER_ONLY_SEARCH: 'filter_only_search',
    SENTENCE_LEVEL_CITATION: 'sentence_level_citation',
    UNIFIED_CITATION_FORMAT: 'unified_citation_format',
    CITATION_V2: 'citation_v2',
    TOOL_RESULT_VIEW: 'tool_result_view',
    EXTERNAL_SEARCH_SURCHARGE: 'external_search_surcharge',
    EDIT_METADATA_CREATORS: 'edit_metadata_creators',
    EXTERNAL_FILES: 'external_files',
    ASK_USER_QUESTION: 'ask_user_question',
    PORTABLE_IDS: 'portable_ids',
    /** Scoped collection resolution, stable mutation targets, and portable result readers. */
    COLLECTION_IDS: 'collection_ids',
    LIST_ITEMS_INCLUDE_CHILDREN: 'list_items_include_children',
    /**
     * `list_items` honors `nest_children`: an `include_children` listing pages
     * top-level items only and nests their children on each row. A client
     * without it returns children as rows of their own, sorted and paged with
     * their parents.
     */
    LIST_ITEMS_NESTED_CHILDREN: 'list_items_nested_children',
    /**
     * `list_items` honors `special_collection`, listing a built-in view
     * (Unfiled Items, My Publications, Retracted Items) instead of a
     * collection. A client without it drops the field and lists the whole
     * library, so the backend only sends it to declaring clients.
     */
    LIST_ITEMS_SPECIAL_COLLECTIONS: 'list_items_special_collections',
    /**
     * `list_items` honors `item_category: 'standalone_attachment'`, listing
     * only attachments with no parent item, Beaver tables left out. A client
     * without it does not know
     * the category and lists the whole library, so the backend only sends it
     * to declaring clients.
     */
    LIST_ITEMS_STANDALONE_ATTACHMENTS: 'list_items_standalone_attachments',
    /**
     * `zotero_search` accepts a `filename` condition, matching an attachment's
     * file name with `contains`, `doesNotContain`, `is` or `isNot`. A client
     * without it drops the condition with a warning and searches without it,
     * so the backend only sends it to declaring clients.
     */
    ZOTERO_SEARCH_FILENAME: 'zotero_search_filename',
    /** Search already prefers a copy with a file among matching records in the chosen library. */
    SEARCH_PREFERS_FILE: 'search_prefers_file',
    /** Metadata search accepts title_terms and creator_terms before deduplication and paging. */
    METADATA_SEARCH_TERMS: 'metadata_search_terms',
    /**
     * `list_items` honors `item_category: 'table'`, listing Beaver tables as
     * table rows. A client without it does not know the category and lists
     * the whole library, so the backend only sends it to declaring clients.
     */
    LIST_ITEMS_TABLES: 'list_items_tables',
    CREATE_NOTE_TAGS_COLLECTIONS: 'create_note_tags_collections',
    /** Batch multi-edit note editing (edit_note_batch action type). */
    EDIT_NOTE_BATCH: 'edit_note_batch',
    /** Atomic common-field editing for annotations returned by find_annotations. */
    EDIT_ANNOTATIONS: 'edit_annotations',
    /**
     * Citations arrive on their own `run_citations` event instead of inside
     * `run_complete`, so the run is reported finished as soon as it is durable
     * rather than after the backend has finished asking us about its citations.
     */
    CITATIONS_EVENT: 'citations_event',
    /**
     * `collections_filter` on the search tools matches items in the named
     * collections *and their subcollections*. Older clients matched direct
     * membership only, so the backend warns the model about that when this
     * feature is absent.
     */
    RECURSIVE_COLLECTIONS_FILTER: 'recursive_collections_filter',
    /**
     * `item_quick_search_request`: one-string search ORed across title-like
     * fields, creators and the year. A client asking for it without this
     * feature would get no handler and wait out the request timeout, so the
     * backend refuses the op up front instead.
     */
    ITEM_QUICK_SEARCH: 'item_quick_search',
    /**
     * `list_collections` honors `recursive`, listing every descendant of the
     * scope instead of its direct children. A client without it ignores the
     * flag and answers with direct children only, which reads as a complete
     * library that happens to be flat.
     */
    LIST_COLLECTIONS_RECURSIVE: 'list_collections_recursive',
    /**
     * `list_tags` honors `name_query`, filtering tag names in SQL. A client
     * without it ignores the parameter and returns the unfiltered list, which
     * reads as "these are the matches".
     */
    LIST_TAGS_NAME_QUERY: 'list_tags_name_query',
    /**
     * `list_tags` reports each tag as `manual` or `automatic`, honors
     * `tag_type` and returns both per-type counts. A client without it ignores
     * the field and returns every tag untyped, which must not be presented as
     * the user's vocabulary.
     */
    LIST_TAGS_TYPES: 'list_tags_types',
    /**
     * `credit_confirmation_request`: the run's credit cost is confirmed once per
     * run instead of per tool call. A client declaring it is asked at the
     * threshold its `ChargingPermissions` carry; a client without it keeps the
     * per-tool `confirm_extraction` / `confirm_external_search` approvals.
     */
    CREDIT_CONFIRMATION: 'credit_confirmation',
    /** `batch_jobs` capability (batch_start / batch_resolve). */
    BATCH_JOBS: 'batch_jobs',
    /**
     * A `ContinuationOffer` may carry `mode: 'new_run'` with a `prompt`: the
     * continue card submits that visible user message through the normal send
     * flow instead of resuming the previous run. A client without this feature
     * ignores both fields, so the backend composes only resume offers for it.
     */
    CONTINUATION_NEW_RUN: 'continuation_new_run',
    /** `citation_graph` capability (`find_related_works`). */
    CITATION_GRAPH: 'citation_graph',
    /**
     * External records from several sources (PubMed, ClinicalTrials.gov, ...):
     * the client renders `item_type` / `creators` / `details` / `is_retracted`
     * and `tool_info.info_type === 'search'`, combines per-source snapshots of
     * one id, prepares unresolved imports through the import-proposals
     * endpoint, applies the fill-only rules when resolving, and attaches a
     * proposal's `attachments` in order, and renders the OpenAlex tools and
     * their `openalex_names` view. Gates the `openalex`, `pubmed_search` and
     * `clinical_trials` capabilities; `openalex` replaces `external_sources`.
     */
    EXTERNAL_RECORDS: 'external_records',
    /**
     * Web pages from web search (`web-<KEY>` ids, `source: "exa"`): the client
     * opens `web-` links and citations at the page's URL (with a text fragment
     * for cited sentences), shows a web citation's cited sentences and
     * retrieval date, renders `web_search` results, converts web citations and
     * links in its own exports, matches library items by URL, and imports a
     * PDF link by downloading and recognizing the file. Gates `web_search`,
     * together with EXTERNAL_RECORDS.
     */
    WEB_PAGES: 'web_pages',
    /**
     * `resolve_population` honors `any_conditions`: a second condition list,
     * ORed among itself and ANDed with `conditions`. Without it the backend
     * must not send the group — a handler that predates it drops the field and
     * resolves a population WIDER than the one the batch described.
     */
    POPULATION_ANY_CONDITIONS: 'population_any_conditions',
    /**
     * `resolve_population` honors `order: 'newest_first'` and echoes it in
     * `order_applied`, so a batch can take the most recently added N items of
     * a larger population.
     */
    POPULATION_NEWEST: 'population_newest',
    /**
     * This client answers `item_display_request`: the display fields of a
     * batch population, asked once when the batch starts so the receipt can
     * name the items each row stands for. A client without a handler drops
     * the unknown event, so the backend must not send it.
     */
    BATCH_ITEM_DISPLAY: 'batch_item_display',
    /**
     * `create_item` actions carry `pdf_candidates`: a ranked list of places the
     * PDF might be downloaded from.
     */
    PDF_CANDIDATES: 'pdf_candidates',
    /**
     * `create_items` v2: items are created from identifiers, URLs, attached
     * files and model-written metadata. The client resolves every source to
     * Zotero item JSON while validating an `import_item` action, renders and
     * approves `import_item` actions, and writes the approved JSON on execute.
     * Citation "Import" proposals arrive as unresolved `import_item` actions.
     */
    ITEM_IMPORT_V2: 'item_import_v2',
    /**
     * `book_chapters` capability (`find_book_chapters`), offered together with
     * ITEM_IMPORT_V2. Declare it only while the import duplicate check matches
     * ISBNs book-to-book: a chapter resolved from its DOI carries its book's
     * ISBN.
     */
    BOOK_CHAPTERS: 'book_chapters',
    /**
     * Chat markdown follows `[label](u-KEY)` (and `zotero://select/...`) as a
     * link that reveals the named library object. Without it those hrefs render
     * as ordinary relative links, so the backend must not instruct the model to
     * write them.
     */
    ITEM_LINKS: 'item_links',
    /**
     * A PDF highlight covering two consecutive pages is one annotation with
     * `position.nextPageRects`, and `edit_annotations` can move a highlight to
     * such a destination. Without it the backend keeps rejecting two-page
     * relocation targets, which an older client refuses.
     */
    TWO_PAGE_HIGHLIGHTS: 'two_page_highlights',
    /**
     * `create_highlight_annotations` actions may carry `style: 'underline'`,
     * written as Zotero underline annotations. Without it the backend never
     * offers the style, since an older client would write highlights instead.
     */
    UNDERLINE_ANNOTATIONS: 'underline_annotations',
    /**
     * After an abnormal socket loss the client reconnects and sends
     * `WSReattachRequest` to pick its run back up, reports `last_seq` on
     * heartbeat pings, and ignores a run event whose `seq` it has handled.
     * Declaring it commits the client to answering a re-sent request or prompt
     * id from memory: a request whose reply was lost with the socket is sent
     * again on reattach, and an action may already have been applied.
     */
    RUN_REATTACH: 'run_reattach',
    /**
     * The client records an action it applied whose result was lost with its
     * connection (`/agent-actions/ack` with `only_undecided`), and renders an
     * unconfirmed action (see `isUnconfirmedAction`) without Apply or Retry.
     * With it, the backend stores each action as unconfirmed before sending
     * its execute, so a lost result leaves a record to complete.
     */
    UNDELIVERED_ACTION_ACK: 'undelivered_action_ack',
    /**
     * A run whose card goes unanswered parks instead of giving up: it ends
     * with its open cards stored (`run_complete.parked`, `AgentRun.parked`),
     * the client keeps them answerable, and each answer resumes the run
     * (`deferred_results` on the prompt). The client also sends a `park` frame
     * when it leaves a run that is waiting only on such cards.
     */
    PARKED_RUNS: 'parked_runs',
    /**
     * A table fill is a job call: a tool call that waits for the fill live
     * and parks when the wait ends first. The client starts the fill without
     * waiting, answers `job_wait_request`, and the window that waited resumes
     * the parked run once the fill ends, answering the call with the same
     * `job_wait_response`. Used only together with `parked_runs`.
     */
    BACKGROUND_JOBS: 'background_jobs',
    /**
     * Research tables: the client serves `artifact_request` for table
     * attachments, runs table fills and renders table tool results. Gates the
     * `tables` capability.
     */
    TABLES: 'tables',
    /**
     * The fill card shows the trial a request offers (`trial_rows`) and
     * answers it with `trial`, and `fill_plan` plans a kept plan's first rows
     * (`plan_id` with `limit`). Without it the backend offers no trial.
     */
    TABLE_FILL_TRIAL: 'table_fill_trial',
    /**
     * A resume of a parked run (`deferred_results`) that ends canceled always
     * closes the parked run, whenever the cancel lands, so the client closes
     * its cards on Stop (see `findOpenParkedRun`). Without it the backend
     * leaves the parked run open when the resume is stopped before it runs.
     */
    STOP_CLOSES_PARKED_RUN: 'stop_closes_parked_run',
    /**
     * The client offers to recover the PDFs of open-access imports a site's
     * human check stopped (`publisher_host`, `oa_status` on `import_item`),
     * in a card under the answer. With it, the `create_items` result tells the
     * model about that card instead of leaving the PDFs unexplained.
     */
    PDF_RECOVERY: 'pdf_recovery',
    /**
     * `edit_item_tags` and `edit_item_collections` replace `organize_items`:
     * one card per job, a per-item plan, `item_edit_preview` on validation and
     * a view model on the approval request and the tool return. A client
     * without it keeps `organize_items`.
     */
    ITEM_CHANGE_MAPS: 'item_change_maps',
    /**
     * Client handles `part_delta` and `tool_call_args_delta` incremental
     * WebSocket events instead of cumulative `part` / `tool_call_args_stream`
     * snapshots on every token.
     */
    STREAMING_DELTAS: 'streaming_deltas',
    /**
     * `create_items` takes a standalone attachment id (`u-KEY`) as an item's
     * `file` (`ImportFileRef.attachment`): the client recognizes the file or
     * uses the given id or metadata, moves the attachment under the new item,
     * and makes it standalone again on undo (`moved_attachment`).
     */
    IMPORT_STANDALONE_ATTACHMENTS: 'import_standalone_attachments',
    /**
     * Answers may contain `<figure id="fig-…"/>`: the client looks the id up in
     * the thread's `capture_figure` results (`FigureView`) and shows that part
     * of the PDF page, rendered from the user's copy of the file.
     */
    PAPER_FIGURES: 'paper_figures',
    /**
     * The client draws the `marks` of a `FigureView`: outlines, highlights,
     * arrows and labels over the figure. It also follows links from the answer
     * to them, `[the peak](fig-…#1)`, where the number is a mark's `number`,
     * and `[Figure 1](fig-…)` to the whole figure. Needs `paper_figures` too.
     */
    FIGURE_MARKS: 'figure_marks',
    /**
     * Saves figures in notes created by `create_note`: each `<figure id="fig-…"/>`
     * in the note's `content` becomes the image and its caption. The action data
     * carries their views in `figures`.
     */
    NOTE_FIGURES: 'note_figures',
} as const;

/** Client type identifier for the Zotero plugin. */
export const ZOTERO_PLUGIN_CLIENT_TYPE = 'zotero-plugin';

/** Wire identifier registered by the host. */
export type BeaverClientType = string;

/** Clients can augment this interface with their own document, applicationState and attachment types. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- declaration merging supplies the host types
export interface ClientExtensions {}
export type ClientExtension<K extends string> = K extends keyof ClientExtensions ? ClientExtensions[K] : never;

/**
 * Agent the backend runs for, and stamps on threads created by, the Zotero
 * plugin. Threads are listed per agent, so this is what scopes the plugin's
 * thread list to its own threads.
 */
export const ZOTERO_AGENT_NAME = 'beaver';

/**
 * Features the current Zotero plugin build always declares in the auth
 * handshake.
 */
export const ZOTERO_PLUGIN_FEATURES: string[] = Object.values(CLIENT_FEATURES);

/** Current library context for application state */
export interface CurrentLibrary {
    /** Library ID */
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    /** Library name (e.g., "My Library" or group name) */
    name: string;
    /** Whether this is a group library */
    is_group: boolean;
    /** Whether the library data is read-only (not editable) */
    read_only: boolean;
    /** Whether the library is synced with Beaver (Pro feature) */
    is_synced: boolean;
}

/** Current collection context for application state */
export interface CurrentCollection {
    collection_id?: string;
    parent_collection_id?: string;
    /** Collection key */
    collection_key: string;
    /** Collection name */
    name: string;
    /** Library ID this collection belongs to */
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    /** Parent collection key, if this is a subcollection */
    parent_key?: string | null;
    /**
     * Top-level regular items directly in this collection, excluding
     * attachments, notes, annotations and anything trashed. Counts are for
     * direct membership only — a subcollection's contents are not included.
     */
    item_count?: number;
    /**
     * Attachments sitting directly in this collection. Counted separately from
     * `item_count` so a collection of loose files is not reported as empty.
     */
    standalone_attachment_count?: number;
    /**
     * Notes sitting directly in this collection. Notes attached to an item are
     * reached through that item and are not collection members themselves, so
     * they are not counted here.
     */
    note_count?: number;
    /** Direct, non-trashed subcollections of this collection. */
    subcollection_count?: number;
}

/**
 * A saved search selected in the collections pane. Saved searches can be
 * selected alongside collections, so they are reported as their own list
 * rather than folded into `current_collections`.
 */
export interface CurrentSavedSearch {
    /** Saved search key */
    search_key: string;
    /** Saved search name */
    name: string;
    /**
     * Device-portable library identity ("u" | "g<groupID>"). See
     * `src/utils/libraryIdentity.ts`. Saved searches carry no device-local
     * library id.
     */
    library_ref: string;
}

/**
 * Zotero special collections Beaver reports in application state: built-in,
 * per-library views in the collections pane rather than user-created
 * collections. Values are Zotero's collection-tree row types.
 *
 * - `duplicates`: "Duplicate Items", Zotero's duplicate candidates.
 * - `unfiled`: "Unfiled Items", items that belong to no collection.
 * - `publications`: "My Publications", personal library only.
 * - `retracted`: "Retracted Items", items Zotero flagged as retracted.
 * - `trash`: "Trash". Reported so the agent can explain it cannot read it.
 */
export type SpecialCollectionType = 'duplicates' | 'unfiled' | 'publications' | 'retracted' | 'trash';

/** Special collections `list_items` can list via `special_collection`. */
export type ListableSpecialCollectionType = 'unfiled' | 'publications' | 'retracted';

/** Zotero's English names for the listable special collections. */
export const LISTABLE_SPECIAL_COLLECTION_NAMES: Readonly<Record<ListableSpecialCollectionType, string>> = {
    unfiled: 'Unfiled Items',
    publications: 'My Publications',
    retracted: 'Retracted Items',
};

/**
 * A special collection selected in the collections pane. Reported only for
 * kinds the agent knows how to handle; other special views are left out.
 */
export interface CurrentSpecialCollection {
    /** Which special collection is selected */
    type: SpecialCollectionType;
    /** Library ID the special collection belongs to */
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    /** Regular items in the view. Omitted for views that are not counted (Duplicate Items). */
    item_count?: number;
    /** Attachments in the view without a parent item. */
    standalone_attachment_count?: number;
    /** Notes in the view without a parent item. */
    note_count?: number;
}

export type ApplicationStateInput = ZoteroApplicationStateInput | ClientExtension<'applicationState'>;

/** Zotero UI state captured when the message was composed. */
export interface ZoteroApplicationStateInput {
    kind: 'zotero';
    /** Current application view ('library', 'file_reader', 'note_editor', or 'table') */
    current_view: 'library' | 'file_reader' | 'note_editor' | 'table';
    /** Reader state when in reader view */
    reader_state?: ReaderState;
    /** Note state when in note editor view */
    note_state?: NoteState;
    /** The stored table open in its Beaver tab (`current_view: 'table'`) */
    table_state?: TableState;
    /** Current library context */
    current_library?: CurrentLibrary;
    /**
     * True when the library behind the open tab (the selected collections-pane
     * row, or the open attachment or note) is one the user excluded from
     * Beaver. Nothing else about that library is sent.
     */
    current_library_excluded?: boolean;
    /**
     * True when some selected collections-pane rows or items were left out
     * because they belong to a library the user excluded from Beaver.
     */
    selection_partially_excluded?: boolean;
    /**
     * First selected collection.
     *
     * Superseded by `current_collections`, which carries the whole selection.
     * Still emitted alongside it so a client reporting a multi-row selection
     * stays understandable to a server that only reads the single-collection
     * field. Prefer `current_collections` when consuming.
     */
    current_collection?: CurrentCollection;
    /**
     * Every selected collection, in selection order. The collections pane
     * supports selecting several rows at once, and a selection can span
     * libraries — each entry carries its own `library_id`/`library_ref`.
     */
    current_collections?: CurrentCollection[];
    /**
     * Library rows (My Library, group libraries) in the current selection, in
     * collections-list order. `current_library` names only the first selected
     * library, so this list is what tells several selected libraries apart.
     */
    current_libraries?: CurrentLibrary[];
    /**
     * Saved searches in the current selection, in selection order. A selection
     * can mix collections and saved searches, so this list is independent of
     * `current_collections`.
     */
    current_searches?: CurrentSavedSearch[];
    /**
     * Special collections in the current selection, in collections-list order.
     * A selection can mix them with collections and saved searches, so this
     * list is independent of `current_collections` and `current_searches`.
     */
    current_special_collections?: CurrentSpecialCollection[];
    /**
     * Currently selected library items, truncated to a client-defined maximum.
     */
    library_selection?: ZoteroItemReference[];
    /** Number of items the user actually has selected, before truncation. */
    library_selection_total_count?: number;
}

/** Searchable library snapshot, independent of the current view and search filters. */
export interface LibraryContextInput {
    /** Empty when there are no searchable libraries, omitted when unknown. */
    libraries?: LibrarySummary[];
    indexing_status?: IndexingStatus;
}

export interface ClientContextInput {
    /**
     * Locale of the host application's user interface, as a BCP 47 tag
     * (e.g. 'en-US', 'de', 'zh-CN'). Omitted when the host does not report one.
     */
    interface_language?: string;
    /**
     * IANA time zone of the user's system (e.g. 'America/New_York'). The
     * backend dates the conversation in this zone, or in UTC when omitted.
     */
    time_zone?: string;
}

/** Frontend embedding index status reported with each agent run. */
export interface IndexingStatus {
    /** True when the initial indexing pass is complete (semantic search ready). */
    is_complete: boolean;
    /**
     * Percent of items indexed across the initial pass (0-100).
     * Omitted when complete or when total_items is 0 (no signal to report).
     */
    percent_complete?: number;
    /** Total items expected in the initial pass. Omitted when complete. */
    total_items?: number;
    /** Items still pending indexing. Omitted when zero or when complete. */
    items_pending?: number;
    /** Items permanently failed (cannot be retried). Omitted when zero. */
    items_failed?: number;
}

export interface ChargingPermissions {
    /**
     * Per-tool cost confirmations, read only by a backend that predates the
     * run-level credit confirmation. Omitted by this build: such a backend
     * defaults them to asking, which is the safe direction.
     */
    confirm_extraction_costs?: boolean;
    confirm_external_search_costs?: boolean;
    /**
     * Whether to ask the user to confirm a run projected to cost credits at all.
     * Read only for clients that declare CLIENT_FEATURES.CREDIT_CONFIRMATION,
     * for which it supersedes the two per-tool booleans above.
     */
    confirm_credits: boolean;
    /**
     * Total credits a single request may be projected to use before the user is
     * asked to confirm it — the whole run cost, not just the surcharges. `null`
     * uses the server default. Read only for clients that declare
     * CLIENT_FEATURES.CREDIT_CONFIRMATION.
     */
    credit_confirm_threshold: number | null;
    /**
     * Legacy turn threshold. Omitted so older servers keep their default pause.
     */
    pause_long_running_agent?: boolean;
}

/** Current attachment preparation counts; the server owns eligibility policy. */
export interface SearchIndexLibraryState {
    library_ref: string;
    total: number;
    indexed: number;
    /** Settled document limitations, disjoint from indexed attachments. */
    unavailable: number;
}

export interface SearchIndexState {
    version: 1;
    libraries: SearchIndexLibraryState[];
}

/**
 * Agent run request sent by the client after receiving the 'ready' event.
 * Model selection is included in this request (moved from auth message).
 */
export interface AgentRunRequest {
    /** Fresh local preparation snapshot, omitted without search access. */
    search_index_state?: SearchIndexState;
    /** Request type discriminator */
    type: 'chat';
    /** Client-generated run ID for this agent run */
    run_id: string;
    /** Thread ID (new UUID for new thread, existing UUID for continuation) */
    thread_id: string | null;
    /** Assign a new chat to this project at admission. */
    project_id?: string;
    /** Authoritative tail observed by the caller; null asserts an empty thread. */
    expected_tail_run_id?: string | null;
    /** The user's message */
    user_prompt: BeaverAgentPrompt;
    /** Permissions for the agent run */
    permissions: ChargingPermissions;
    /** When true and using your own API key, enables plus tools for a reduced credit cost */
    request_plus_tools?: boolean;
    /** UUID of model_configs entry (mutually exclusive with custom_model) */
    model_id?: string;
    /** User's API key for BYOK models */
    api_key?: string;
    /** Custom model configuration (mutually exclusive with model_id) */
    custom_model?: CustomChatModel;
    /**
     * Legacy, no longer sent by this client. Instructed the server to retry
     * from this run ID, deleting it and all subsequent runs. Retries now
     * commit their removal through `POST /threads/{id}/truncate` before the
     * run request is sent; the field stays documented because the backend
     * keeps accepting it from released clients.
     */
    retry_run_id?: string;
    /**
     * Legacy, no longer sent by this client (see `retry_run_id`). The run IDs
     * the client still held after dropping the ones it was regenerating.
     */
    retry_keep_run_ids?: string[];
    /**
     * Who started this retry. Set on the run request that follows a retry's
     * truncate call, which is the only thing marking that request as a retry.
     * Only `auto` reorders the backend's model chain, for the same reason an
     * automatic resume does — the provider that just aborted should not lead
     * the next attempt. Omitted on an ordinary message.
     */
    retry_trigger?: RetryTrigger;
    /** Pre-generated assistant message ID (optional) */
    assistant_message_id?: string;
}

// =============================================================================
// Callback Types
// =============================================================================

/** Data received in the ready event */
export interface WSReadyData {
    supportsPromptContext?: boolean;
    thread_admission_version?: number;
    subscriptionStatus: SubscriptionStatus;
    processingMode: ProcessingMode;
    indexingComplete: boolean;
}

/** Data received in the request_ack event */
export interface WSRequestAckData {
    runId: string;
    modelId: string | null;
    modelName: string | null;
    chargeType: ChargeType;
    /** Feature credits this request granted; absent otherwise. */
    featureCredit?: FeatureCreditGrant;
}

/** A run lost its socket and is waiting on the server to be reattached. */
export interface WSReattachingInfo {
    runId: string;
    /**
     * The user stopped the run while it was reattaching: the new socket only
     * delivers the cancel, so the server stops the run instead of waiting out
     * the grace period.
     */
    cancelRequested: boolean;
    /** When the connection was first lost (epoch ms); the same for every attempt. */
    detachedAt: number;
    /** How long the server holds the run after losing its connection, in ms. */
    graceMs: number;
}

/** A run was picked up on a new socket. */
export interface WSReattachedInfo {
    runId: string;
    /** How the socket was lost. */
    evidence: ConnectionFailureEvidence;
    /** Milliseconds between noticing the loss and the server confirming the reattach. */
    gapMs: number;
    /** Events the server is replaying. */
    replayed: number;
    /** Sockets opened to reattach the run since the loss. */
    attempts: number;
    /**
     * Sockets the run lost since it was last live, the first loss included.
     * More than one means a socket opened to reattach was lost as well.
     */
    losses: number;
}

/**
 * Why a run could not be reattached: a reason the server gave, or one of the
 * client's own — it ran out of time (`gave_up`), the new socket closed before
 * the server answered (`connection_closed`), or the server no longer offers
 * reattach (`unsupported`).
 */
export type ReattachFailureReason =
    | WSReattachUnavailableReason
    | 'gave_up'
    | 'connection_closed';

/** A run could not be reattached; it ends the way any lost connection does. */
export interface WSReattachFailedInfo {
    runId: string;
    reason: ReattachFailureReason;
    /** How the socket was lost. */
    evidence: ConnectionFailureEvidence;
    /** Milliseconds spent trying. */
    gapMs: number;
    /** Sockets opened to reattach the run since the loss. */
    attempts: number;
    /** Sockets the run lost since it was last live, the first loss included. */
    losses: number;
}

/** The action an `agent_action_execute` request applies, as the request describes it. */
export interface ExecutedAction {
    actionId: string;
    actionType: AgentActionType;
    actionData: Record<string, any>;
    /** Null when the backend does not name the tool call. */
    toolcallId: string | null;
}

/** An action a run applied whose result the server may not have received. */
export interface UndeliveredActionResult {
    actionId: string;
    resultData: Record<string, any>;
    /**
     * The request that applied it. An action applied without asking reaches
     * the client only with its result, so this is all the client has of one
     * whose result was lost.
     */
    executed?: ExecutedAction;
}

export interface WSUndeliveredActionsInfo {
    runId: string;
    actions: UndeliveredActionResult[];
}

export interface WSCallbacks {
    /**
     * Called when the server is ready to accept chat requests.
     * This is sent after connection authentication completes.
     * @param data Ready event data containing subscription info
     */
    onReady: (data: WSReadyData) => void;

    /**
     * Asked once the server is ready, immediately before the run request
     * leaves: whether the run is still wanted. When it answers anything but
     * `true`, nothing is sent and the socket is closed as the client closes
     * it on purpose. Left out, the request is always sent.
     */
    shouldSendRequest?: () => boolean | undefined;

    /**
     * Called when a chat request is acknowledged and model is validated.
     * This is sent after the chat request is received and validated.
     * @param data Request ack data containing model and charge info
     */
    onRequestAck?: (data: WSRequestAckData) => void;

    /**
     * Called when a part event is received (text, thinking, or tool_call).
     * May be async to pre-load item data before updating state.
     * @param event The part event with run_id, message_index, part_index, and part data
     */
    onPart: (event: WSPartEvent) => void | Promise<void>;

    /**
     * Called when an incremental text or thinking part delta is received.
     * Optional for clients that do not declare `CLIENT_FEATURES.STREAMING_DELTAS`.
     */
    onPartDelta?: (event: WSPartDeltaEvent) => void;

    /**
     * Called when a tool return event is received.
     * May be async to process tool return results.
     * @param event The tool return event with run_id, message_index, and part data
     */
    onToolReturn: (event: WSToolReturnEvent) => void | Promise<void>;

    /**
     * Called when a tool call progress event is received
     * @param event The tool call progress event with run_id, message_index, and part data
     */
    onToolCallProgress: (event: WSToolCallProgressEvent) => void;

    /**
     * Called when streaming tool call arguments are received for live preview.
     * @param event The tool call args stream event with partially-parsed arguments
     */
    onToolCallArgsStream: (event: WSToolCallArgsStreamEvent) => void;

    /**
     * Called when incremental streaming tool call argument deltas are received.
     * Optional for clients that do not declare `CLIENT_FEATURES.STREAMING_DELTAS`.
     */
    onToolCallArgsDelta?: (event: WSToolCallArgsDeltaEvent) => void;

    /**
     * Called when the agent run completes.
     * May be async to load item data for agent actions.
     * @param event The run complete event with usage and cost info
     */
    onRunComplete: (event: WSRunCompleteEvent) => void | Promise<void>;

    /**
     * Called when a run's citations have been resolved, after `onRunComplete`.
     * May be async to preload page labels for cited attachments.
     * @param event The citations event, possibly with an empty list
     */
    onRunCitations?: (event: WSRunCitationsEvent) => void | Promise<void>;

    /**
     * Called when LLM streaming ends but post-processing (citations) is still running.
     * Use to show footer with loading state before citations are resolved.
     */
    onStreamingDone?: (event: WSStreamingDoneEvent) => void;

    /**
     * Called when the full request is done (after persistence, usage logging, etc.)
     * Safe to close connection or send another request after this.
     */
    onDone: () => void;

    /**
     * Called when a thread is initialized or created
     * @param threadId The thread ID
     * @param truncation What the server removed reconciling the thread against
     *        the client's asserted state, when it removed anything. Absent from
     *        backends that predate the report.
     */
    onThread: (threadId: string, truncation?: WSRetryTruncation | null) => void;

    /**
     * Called when the backend generates a name for a new thread
     * @param event The thread name event with thread_id and name
     */
    onThreadName?: (event: WSThreadNameEvent) => void;

    /**
     * Called when an error occurs
     * @param event The error event
     */
    onError: (event: WSErrorEvent) => void;

    /**
     * Called when a warning occurs (non-fatal)
     * @param event The warning event
     */
    onWarning: (event: WSWarningEvent) => void;

    /**
     * Called when an agent action is detected during streaming.
     * May be async to load item data for agent actions.
     * @param event The agent action event with run_id and action data
     */
    onAgentActions?: (event: WSAgentActionsEvent) => void | Promise<void>;

    /**
     * Called when the backend is retrying a failed request
     * @param event The retry event with attempt info and reason
     */
    onRetry?: (event: WSRetryEvent) => void;

    /**
     * Called when referenced items are not available in the backend cache.
     * Frontend should determine the reason and display a warning.
     * @param event The missing zotero data event with item references
     */
    onMissingZoteroData?: (event: WSMissingZoteroDataEvent) => void;

    /**
     * Called when the backend requests user approval for a deferred action.
     * The frontend should show an approval UI and call the provided callback.
     * @param event The deferred approval request with action details
     */
    onDeferredApprovalRequest?: (event: WSDeferredApprovalRequest) => void;

    /**
     * Called when an approval response we sent arrived too late to be used.
     * The frontend should stop showing the action as awaiting a decision and
     * restore its local apply/reject controls.
     * @param event The stale-approval notice, keyed by action id
     */
    onDeferredApprovalStale?: (event: WSDeferredApprovalStale) => void;

    /**
     * Called when the backend asks the user to confirm the run's credit cost.
     * The frontend should render the backend-composed card verbatim and send a
     * WSCreditConfirmationResponse when the user decides.
     * @param event The confirmation request with copy and correlation id
     */
    onCreditConfirmationRequest?: (event: WSCreditConfirmationRequest) => void;

    /**
     * Called when a credit confirmation response we sent arrived too late to be
     * used. The frontend should retire the card; there is nothing to apply
     * locally.
     * @param event The stale-confirmation notice, keyed by confirmation id
     */
    onCreditConfirmationStale?: (event: WSCreditConfirmationStale) => void;

    /**
     * Called when the backend asks the user to approve a batch job before
     * it starts mutating. The frontend should render the backend-composed card
     * verbatim and send a WSBatchApprovalResponse when the user decides.
     * @param event The approval request with copy and correlation id
     */
    onBatchApprovalRequest?: (event: WSBatchApprovalRequest) => void;

    /**
     * Called when a batch approval response we sent arrived too late to be
     * used. The frontend should retire the card; there is nothing to apply
     * locally.
     * @param event The stale-approval notice, keyed by approval id
     */
    onBatchApprovalStale?: (event: WSBatchApprovalStale) => void;

    /**
     * Called when the backend shows the table card for a proposed table. The
     * frontend renders the card and sends one WSTableCardResponse with the
     * edited input or a decline.
     */
    onTableCardRequest?: (event: import('./tableCardProtocol').WSTableCardRequest) => void;

    /** Called when a table card answer arrived after the backend stopped waiting. */
    onTableCardStale?: (event: import('./tableCardProtocol').WSTableCardStale) => void;

    /**
     * Called when the backend asks the user structured multiple-choice
     * question(s). The frontend should render the question card and send a
     * WSAskUserQuestionResponse when the user submits or skips.
     * @param event The question request with questions and correlation id
     */
    onAskUserQuestionRequest?: (event: WSAskUserQuestionRequest) => void;

    /**
     * Called when the WebSocket connection is established
     */
    onOpen?: () => void;

    /**
     * Called when the WebSocket connection is closed
     * @param code Close code
     * @param reason Close reason
     * @param wasClean Whether the connection closed cleanly
     */
    onClose?: (
        code: number,
        reason: string,
        wasClean: boolean,
        evidence?: ConnectionFailureEvidence,
    ) => void;

    /**
     * Called instead of `onClose` when the socket was lost abnormally while
     * the run can still be picked up on a new one. The run keeps going on the
     * server; the client should keep its state, show that it is reconnecting
     * and start `reattachWithRetry`. Without this callback a lost socket ends
     * the run through `onClose`, as it always has.
     */
    onReattaching?: (info: WSReattachingInfo) => void;

    /** Called when the server confirms the run continues on the new socket. */
    onReattached?: (info: WSReattachedInfo) => void;

    /**
     * Called when a run that was being reattached cannot be. The client should
     * end the run as `onClose` would have for the original loss.
     */
    onReattachFailed?: (info: WSReattachFailedInfo) => void;

    /**
     * Called after a run ended before finishing, with the actions it applied
     * whose results the server may never have received. The server keeps
     * those actions pending, so the client records them as applied itself.
     * Called for a run the client has since left, too.
     */
    onUndeliveredActions?: (info: WSUndeliveredActionsInfo) => void;

    /**
     * Called on a new run's callbacks when it replaced a run the user stopped
     * while that run was reconnecting, before the stop could be confirmed:
     * the cancel was never sent and the server did not end the run, so it may
     * still finish there and be charged.
     */
    onPreviousRunNotStopped?: (runId: string) => void;
}
