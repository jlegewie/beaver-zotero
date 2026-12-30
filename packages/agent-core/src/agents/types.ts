import type { ApplicationStateInput, ClientExtension, ClientContextInput, ContinuationOffer, LibraryContextInput } from "../protocol/agentProtocol";
import { Citation } from "../types/citations";
import { MessageAttachment } from "../types/attachments/apiTypes";
import { ZoteroLibrary, ZoteroCollection, ZoteroTag } from "../types/zotero";
import type { CardKind } from "../types/librarySuggestions";
import type { ActionCategory, ActionTargetType } from "../types/actions";

/**
 * LLM usage associated with an agent run.
 */
export interface RunUsage {
    requests: number;
    /** Number of requests made to the LLM API. */

    tool_calls: number;
    /** Number of successful tool calls executed during the run. */

    input_tokens: number;
    /** Total number of input/prompt tokens. */

    cache_write_tokens: number;
    /** Total number of tokens written to the cache. */

    cache_read_tokens: number;
    /** Total number of tokens read from the cache. */

    input_audio_tokens: number;
    /** Total number of audio input tokens. */

    cache_audio_read_tokens: number;
    /** Total number of audio tokens read from the cache. */

    output_tokens: number;
    /** Total number of output/completion tokens. */

    /**
     * Optional per-model-request usage entries in chronological order.
     * When present, this can be used to inspect latest-request usage
     * instead of relying only on aggregate totals.
     */
    model_requests?: ModelRequestUsage[];

    details?: Record<string, number>;
}

/**
 * Token usage for a single model request within a run.
 */
export interface ModelRequestUsage {
    input_tokens: number;
    output_tokens?: number;
    cache_write_tokens?: number;
    cache_read_tokens?: number;
    details?: Record<string, number>;
}

/** Tool request interface for agent runs */
export interface ToolRequest {
    function: "rag_search" | "search_external_references";
    /** The function to call (rag_search or search_external_references) */
    parameters: Record<string, any>;
    /** The parameters to pass to the function */
}

/** Search filters interface for agent runs */
export interface MessageSearchFilters {
    /** The libraries to search in */
    libraries: ZoteroLibrary[] | null;
    /** The collections to search in */
    collections: ZoteroCollection[] | null;
    /** The tags to search in */
    tags: ZoteroTag[] | null;
}

/**
 * Discriminated origin describing why a prompt was sent. Matches `PromptOrigin` in `app/models/agent_run.py`.
 *
 * `topic_label` and `collection_name` ride along on first-run origins so the
 * NextStepsPanel follow-up templates can reference the originating card's
 * topic / collection without re-fetching the suggestions response.
 */
export type PromptOrigin =
    | {
        kind: 'first_run_card';
        card_kind: CardKind;
        topic_label?: string | null;
        collection_name?: string | null;
        /** Set when this run was launched from an empty library. */
        empty_library?: boolean;
    }
    | {
        kind: 'first_run_followup';
        card_kind: CardKind;
        followup_id: string;
        topic_label?: string | null;
        collection_name?: string | null;
        empty_library?: boolean;
    }
    | {
        /**
         * Run launched from the "Where should we start?" first-action launcher.
         */
        kind: 'where_to_start';
        action_id: string;
        requires_topic?: boolean;
        topic_label?: string | null;
    }
    | {
        kind: 'home_action';
        action_id: string;
    }
    | {
        /** The reader's "Explain" command, sent with its built-in prompt. */
        kind: 'reader_explain';
    };

/** Origins whose `content` the client wrote, not the user. */
export const CLIENT_AUTHORED_ORIGIN_KINDS: ReadonlySet<string> = new Set(['first_run_card', 'first_run_followup', 'reader_explain']);

/** True for any run launched from a first-run onboarding surface */
export function isFirstRunOrigin(origin: PromptOrigin | undefined | null): boolean {
    return (
        origin?.kind === 'first_run_card' ||
        origin?.kind === 'first_run_followup' ||
        origin?.kind === 'where_to_start'
    );
}

/**
 * A saved action the user invoked as a /command token in the message content.
 * Matches `PromptAction` in `app/models/agent_run.py`.
 *
 * The token stays verbatim in `BeaverAgentPrompt.content`; this object carries
 * the resolved prompt so the backend can tell the model what the command means.
 */
export interface PromptAction {
    /** Slash token as it appears in content, without the leading '/' */
    command: string;
    /** Client-side action id (builtin id or custom uuid) */
    action_id: string;
    /** Human-readable action title at send time */
    title?: string;
    /** Short human-facing description, shown in the /command chip hover card */
    description?: string;
    /** Resolved prompt text; null when the action definition no longer exists */
    prompt: string | null;
    /** Target-type group the action was invoked under */
    target_type?: ActionTargetType;
    /** Category the action belongs to */
    category?: ActionCategory;
}

/** Who initiated a resume request. */
export type ResumeTrigger = 'auto' | 'user';

/** Who initiated a retry request. */
export type RetryTrigger = 'auto' | 'user';

/**
 * Chat message content sent by the client.
 * Contains all user input for a chat completion request.
 */
export interface BeaverAgentPrompt {
    /** The message text content */
    content: string;
    /** Files, annotations, or sources attached to the message */
    attachments?: MessageAttachment[];
    /** Current application state (view, reader state, library selection) */
    application_state?: ApplicationStateInput;
    document?: ClientExtension<'document'>;
    library_context?: LibraryContextInput;
    client_context?: ClientContextInput;
    /** Search filters (libraries, collections, tags) */
    filters?: MessageSearchFilters;
    /** Explicit tool requests from the user (e.g., search_external_references) */
    tool_requests?: ToolRequest[];
    /** Whether this is a resume request */
    is_resume?: boolean;
    /** The run ID this request resumes (for resume requests) */
    resumes_run_id?: string;
    /** Who started the resume; only 'auto' reorders the backend model chain */
    resume_trigger?: ResumeTrigger;
    /**
     * The continuation offer this request acts on, echoed back from the run it
     * continues. Decides which preamble the backend leads the run with. Absent
     * on a plain resume, which is read as the interrupted-response case.
     */
    continuation?: ContinuationRef;
    /** Custom system instructions for this request */
    custom_instructions?: string;
    /**
     * Language for replies, notes and annotation comments when the user typed
     * no message of their own, as a BCP 47 tag (e.g. 'de', 'zh-CN').
     */
    action_language?: string;
    /** Where this prompt came from */
    origin?: PromptOrigin;
    /** Saved actions invoked as /command tokens in `content` */
    actions?: PromptAction[];
    /** Whether an action message includes non-whitespace text outside its pills, when known. */
    has_user_text?: boolean;
    /**
     * The feature-credit task this message was started for, from setup or onboarding.
     * Stored with the run so a retry sends it again. The server
     * grants the task's credits once, and only when `actions` include the
     * task's own action.
     */
    feature_task?: string;
    /**
     * Answers to cards of the thread's open parked run, keyed by tool call id.
     * Each value is the response the card sends live, `type` included. Its
     * presence makes the request a resume of the run named in
     * `resumes_run_id`, with empty `content`; it may answer any non-empty
     * subset of the open cards.
     */
    deferred_results?: Record<string, ParkedCardAnswer>;
}

/** The live response object of a card, as a parked resume carries it. */
export interface ParkedCardAnswer {
    type: string;
}

/** Whether a prompt continues an earlier run rather than starting a turn. */
export function isContinuationPrompt(prompt: BeaverAgentPrompt): boolean {
    return !!prompt.is_resume || !!prompt.deferred_results;
}

// ============================================================================
// Model Message Parts
// ============================================================================

export interface UserPromptPart {
    part_kind: 'user-prompt';
    content: string;
    metadata?: Record<string, unknown>;
}

/**
 * Outcome of a tool call, mirroring `ToolReturnPart.outcome`.
 *
 * - `success`: the tool returned a result payload.
 * - `failed`: the tool failed terminally; `content` is an error message.
 * - `denied`: the call was refused by an approval mechanism.
 * - `interrupted`: the run was cut off before the tool produced a result.
 *
 * Absent on older threads persisted before the field existed, so an absent
 * value must be read as `success` or handled by previous code paths.
 */
export type ToolReturnOutcome = 'success' | 'failed' | 'denied' | 'interrupted';

export interface ToolReturnPart {
    part_kind: 'tool-return';
    tool_name: string;
    content: any;
    tool_call_id: string;
    metadata?: Record<string, any>;
    outcome?: ToolReturnOutcome;
}

export interface RetryPromptPart{
    part_kind: 'retry-prompt';
    tool_name: string;
    content: any;
    tool_call_id: string;
}

/**
 * True when a tool return did not produce a usable result.
 *
 * Every non-success outcome carries an explanatory message as `content` instead
 * of a result payload, so none of them may reach the reference-extraction,
 * view-synthesis, or result-rendering paths that assume success-shaped content.
 * Treating the whole non-success set alike also keeps an outcome the backend
 * starts emitting later from silently rendering as a completed call.
 */
export function isUnsuccessfulToolReturn(
    part: ToolReturnPart | RetryPromptPart | null | undefined
): boolean {
    return (
        part?.part_kind === 'tool-return' &&
        part.outcome != null &&
        part.outcome !== 'success'
    );
}

/**
 * True when a successful write-tool return carries no result payload, because
 * the write turned out to be unnecessary.
 */
export function isEmptyWriteReturn(
    part: ToolReturnPart | RetryPromptPart | null | undefined
): boolean {
    if (part?.part_kind !== 'tool-return' || isUnsuccessfulToolReturn(part)) return false;
    if (typeof part.content === 'string') return true;
    if (!part.content || typeof part.content !== 'object') return false;
    // The tag already had the requested name, or no longer exists (usually
    // renamed by an earlier call or run).
    if (part.tool_name === 'manage_tags') {
        return part.content.status === 'unchanged' || part.content.status === 'not_found';
    }
    // Every item already held the requested tags or collections.
    if (part.tool_name === 'edit_item_tags' || part.tool_name === 'edit_item_collections') {
        return part.content.status === 'applied' && part.content.item_count === 0
            && !part.content.failed_items && !part.content.skipped_items;
    }
    if (part.tool_name !== 'create_items') return false;
    // v2 result: one outcome per input. Nothing to do only when every input was
    // already in the library (or repeated another input); a failure is news.
    if (Array.isArray(part.content.items)) {
        return part.content.items.length > 0 && part.content.items.every((entry: any) =>
            entry?.outcome === 'already_in_library' || entry?.outcome === 'duplicate_in_call');
    }
    return Object.keys(part.content.items_created ?? {}).length === 0;
}

/**
 * True when a write changed nothing because its target does not exist, so the
 * row must not claim the change was unnecessary.
 */
export function isNotFoundWriteReturn(
    part: ToolReturnPart | RetryPromptPart | null | undefined
): boolean {
    return part?.part_kind === 'tool-return'
        && part.tool_name === 'manage_tags'
        && isEmptyWriteReturn(part)
        && part.content.status === 'not_found';
}

export interface TextPart {
    part_kind: 'text';
    content: string;
}

export interface ThinkingPart {
    part_kind: 'thinking';
    content: string;
}

export interface ToolCallPart {
    part_kind: 'tool-call';
    tool_name: string;
    args: string | Record<string, any> | null;
    tool_call_id: string;
    tool_kind?: 'tool-search' | 'capability-load' | null;
    provider_details?: Record<string, any>;
    /** Optional progress message during tool execution (e.g., "Searching OpenAlex...") */
    progress?: string;
    /** Live only: attachments (`libraryId-key`) whose OCR the running call waits on. */
    ocr_scans?: string[];
    /** Partially-parsed tool call arguments for live streaming preview (set by WSToolCallArgsStreamEvent) */
    streaming_args?: Record<string, any>;
}

// ============================================================================
// Agent Run Types
// ============================================================================

export type AgentRunStatus = 'in_progress' | 'completed' | 'error' | 'canceled' | 'awaiting_deferred' | 'parked';

/**
 * Whether a run ended normally: it finished, or it parked on cards the user
 * has yet to answer. Either way the answer it wrote so far is complete.
 */
export function isRunFinished(run: { status: AgentRunStatus } | null | undefined): boolean {
    return run?.status === 'completed' || run?.status === 'parked';
}

/** The kinds of card a run can park on. */
export type ParkedCardKind = 'ask_user_question' | 'agent_action_approval' | 'batch_approval' | 'table_card';

/**
 * One open tool call of a parked run. `request` is the card's wire request,
 * exactly as it was (or would have been) sent live. Other stored fields are
 * the backend's and are not read here.
 */
export interface ParkedDeferral {
    kind: ParkedCardKind | string;
    tool_call_id: string;
    tool_name: string;
    /** question_id / action_id / approval_id / card_id */
    correlation_id: string;
    request: Record<string, any>;
}

/**
 * The open cards of a run that ended waiting on the user. Stored on the run
 * (`AgentRun.parked`) and sent on its `run_complete`. A run that answers some
 * of them and parks again lists only the rest.
 */
export interface ParkedRun {
    version: number;
    parked_at: string;
    reason: 'timeout' | 'client_left' | 'connection_lost' | string;
    requests: ParkedDeferral[];
}

/**
 * Whether a run is still live: streaming, or paused waiting on the user to
 * answer a deferred approval.
 *
 * A failed run stays in the active slot rather than moving to thread history —
 * a lost connection never delivers the terminal `done` event that archives it,
 * and the inline error card and its Retry button need the run to stay there.
 * So the presence of an active run does NOT mean the agent is still working;
 * anything asking "is Beaver still generating?" must go through this.
 */
export function isRunActive(run: { status: AgentRunStatus } | null | undefined): boolean {
    return run?.status === 'in_progress' || run?.status === 'awaiting_deferred';
}

interface AgentRunMetadata {
    citations: Citation[];
    /** Site icons (small image data URIs) by host, named by web page citations' `icon_host`. */
    site_icons?: Record<string, string> | null;
}

/**
 * Complete agent run from request to final output.
 * Stored in DB and used for rendering conversation history.
 */
/** A continuation offer echoed back by the request that acts on it. */
export interface ContinuationRef {
    kind: string;
    payload?: Record<string, unknown>;
}

export interface AgentRun {
    /** Client-generated agent run ID */
    id: string;
    user_id: string;
    /** The thread ID if the agent run is part of a thread (null for new threads until backend sends thread event) */
    thread_id: string | null;

    /** Agent type */
    agent_name: string;

    /** The user's message */
    user_prompt: BeaverAgentPrompt;

    /** Status */
    status: AgentRunStatus;
    /**
     * Error details when status is 'error', and the termination record the
     * backend writes on a run it stopped (status 'canceled').
     */
    error?: {
        type: string;
        message: string;
        /**
         * Why a 'canceled' run ended: the user's own stop ('client_cancel')
         * versus a run that was cut off ('client_closed', 'connection_lost',
         * 'server_shutdown'). See `isInterruptedRun`.
         */
        reason_code?: string;
        /** Client-generated, sanitized details that are safe to render to users. */
        user_facing_details?: string;
        /** Technical debugging information; never render directly. */
        details?: string;
        is_retryable?: boolean;
        retry_after?: number;
        is_resumable?: boolean;
        has_beaver_fallback?: boolean;
    };

    /**
     * Offer to carry on from this run, when it ended without being finished —
     * cut off mid-response, or stopped waiting on a decision that never came.
     * Composed by the backend and rendered verbatim. Absent on runs written
     * before the field existed; `continuationOfferFor` covers those.
     */
    continuation?: ContinuationOffer | null;

    /**
     * Set on a run that ended waiting on the user (status `parked`): its open
     * cards. The run stays answerable while it is the thread's last run with a
     * transcript.
     */
    parked?: ParkedRun | null;

    /** The model messages (built incrementally during streaming) */
    model_messages: ModelMessage[];

    /** Extracted/derived data */
    metadata?: AgentRunMetadata;

    /** Usage & cost */
    total_usage?: RunUsage;
    total_cost?: number;

    /** Model info */
    model_name: string;
    provider_name?: string;

    /** Timestamps */
    created_at: string;
    completed_at?: string;

    /** Data governance */
    consent_to_share: boolean;
}

export type ModelMessage = ModelRequest | ModelResponse;

export interface ModelRequest {
    kind: 'request';
    /* Message type identifier, this is available on all parts as a discriminator. */

    run_id: string;
    /* The unique identifier of the agent run in which this message originated. */

    parts: (UserPromptPart | ToolReturnPart | RetryPromptPart)[];
    /* The parts of the user message */

    instructions: string;
    /* The instructions for the model. Unused and should be empty. */

    metadata?: Record<string, any>;
    /* Metadata associated with the model request */
}

export interface ModelResponse {
    kind: 'response';
    /* Message type identifier */

    run_id: string;
    /* The unique identifier of the agent run in which this message originated. */

    model_name?: string;
    /* The name of the model used to generate this response. */

    provider_name?: string;
    /* The name of the provider used to generate this response. */

    finish_reason?: 'stop' | 'length' | 'content_filter' | 'tool_call' | 'error';
    /* Reason the model finished generating the response */

    parts: (TextPart | ThinkingPart | ToolCallPart)[];
    /* The parts of the model message */

    metadata?: Record<string, any>;
    /* Metadata associated with the model response */
}
