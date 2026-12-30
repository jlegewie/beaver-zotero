import { atom } from "jotai/vanilla";
import type { Atom } from "jotai/vanilla";
import { logger } from "../platform/logger";
import {
    AgentRun,
    ModelMessage,
    ModelRequest,
    ToolReturnPart,
    ToolCallPart,
    TextPart,
    ThinkingPart,
    RetryPromptPart,
    AgentRunStatus,
    PromptOrigin,
    RunUsage,
    isRunActive,
    isFirstRunOrigin,
    isUnsuccessfulToolReturn,
} from "../agents/types";
import {
    ContinuationOffer,
    WSPartEvent,
    WSPartDeltaEvent,
    WSToolReturnEvent,
    WSRunCompleteEvent,
    WSToolCallProgressEvent,
    WSToolCallArgsStreamEvent,
    WSToolCallArgsDeltaEvent,
} from "../protocol/agentProtocol";
import { MessageAttachment, isViewAttachment, messageAttachmentKey, messageAttachmentsHaveSameIdentity } from "../types/attachments/apiTypes";
import { isTableToolName, tableResultBody } from './tableResults';
import { collectResumeChain, continuationOfferFor, shouldOfferResume } from "./runResumeHelpers";

// =============================================================================
// Core Atoms
// =============================================================================

/** All completed runs for the thread (loaded from DB or finished streaming) */
export const threadRunsAtom = atom<AgentRun[]>([]);

/** The currently streaming run (null when not streaming) */
export const activeRunAtom = atom<AgentRun | null>(null);

/**
 * ID of the thread the runs above belong to (null before a thread is opened).
 * Lives here with the run state so run-state code has no dependency on the
 * thread module; a client may re-export it from its own thread module.
 */
export const currentThreadIdAtom = atom<string | null>(null);

/** Display name of the open thread (null when it has none yet). */
export const currentThreadNameAtom = atom<string | null>(null);

/** True while a thread's history is being loaded. */
export const isLoadingThreadAtom = atom<boolean>(false);

// =============================================================================
// Derived Atoms
// =============================================================================

/** Combined view for rendering - use this in components */
export const allRunsAtom = atom((get) => {
    const completed = get(threadRunsAtom);
    const active = get(activeRunAtom);
    return active ? [...completed, active] : completed;
});

/**
 * Set of run IDs that were resumed (for hiding error runs that were resumed).
 *
 * Returns the previous Set when the membership is unchanged. Every component
 * subscribed to this atom re-renders when its value changes identity, and this
 * atom is recomputed on every streamed update to the active run — a fresh Set
 * each time would re-render every run in the thread per streamed frame.
 */
let lastResumedRunIds = new Set<string>();
export const resumedRunIdsAtom = atom((get) => {
    const runs = get(allRunsAtom);
    const resumedIds = new Set<string>();

    for (const run of runs) {
        if (run.user_prompt.resumes_run_id) {
            resumedIds.add(run.user_prompt.resumes_run_id);
        }
    }

    if (setsAreEqual(resumedIds, lastResumedRunIds)) return lastResumedRunIds;
    lastResumedRunIds = resumedIds;
    return resumedIds;
});

function setsAreEqual(a: Set<string>, b: Set<string>): boolean {
    if (a.size !== b.size) return false;
    for (const value of a) {
        if (!b.has(value)) return false;
    }
    return true;
}

/** Total number of runs in the thread */
export const runsCountAtom = atom((get) => get(allRunsAtom).length);

/**
 * Whether the thread was opened from a first-run surface.
 *
 * A boolean rather than the runs it is derived from: a component that only
 * needs this must not re-render on every streamed update to the active run.
 */
export const isFirstRunThreadAtom = atom((get) =>
    get(allRunsAtom).some((run) => isFirstRunOrigin(run.user_prompt?.origin)),
);

/** Whether any run in the thread came from the first-action launcher. */
export const hasWhereToStartRunAtom = atom((get) =>
    get(allRunsAtom).some((run) => run.user_prompt?.origin?.kind === 'where_to_start'),
);

/**
 * Ids of the thread's runs, holding their array while the set of runs is
 * unchanged — which it is for the whole of a response, however much of it has
 * streamed in.
 */
let lastRunIds: string[] = [];
export const threadRunIdsAtom = atom((get) => {
    const ids = get(allRunsAtom).map((run) => run.id);
    if (ids.length === lastRunIds.length && ids.every((id, index) => id === lastRunIds[index])) {
        return lastRunIds;
    }
    lastRunIds = ids;
    return ids;
});

/**
 * What the newest run is, for a component that renders from its identity or
 * outcome rather than its contents — the composer, above all, which would
 * otherwise re-render on every streamed frame of the run it sits under.
 *
 * Holds its previous object while these fields are unchanged. Streaming text
 * into the run changes none of them.
 */
export interface LastRunSummary {
    id: string;
    threadId: string | null;
    status: AgentRunStatus;
    /** The question that started this answer, including after a resume or approval. */
    origin: PromptOrigin | undefined;
    totalUsage: RunUsage | undefined;
}

let lastRunSummary: LastRunSummary | null = null;
export const lastRunSummaryAtom = atom((get) => {
    const runs = get(allRunsAtom);
    const run = runs.length > 0 ? runs[runs.length - 1] : null;
    if (!run) {
        lastRunSummary = null;
        return null;
    }

    const summary: LastRunSummary = {
        id: run.id,
        threadId: run.thread_id,
        status: run.status,
        origin: run.user_prompt?.origin ?? (run.user_prompt?.resumes_run_id
            ? get(resumeChainAtom(run.id))[0]?.user_prompt?.origin
            : undefined),
        totalUsage: run.total_usage,
    };

    const previous = lastRunSummary;
    if (previous
        && previous.id === summary.id
        && previous.threadId === summary.threadId
        && previous.status === summary.status
        && previous.origin === summary.origin
        && previous.totalUsage === summary.totalUsage) {
        return previous;
    }
    lastRunSummary = summary;
    return summary;
});

/**
 * The standing offer to carry on from the newest run, or null when there is
 * none. Only the newest run can carry one (see `shouldOfferResume`), and a run
 * that a later run already continued no longer does.
 *
 * Derived here rather than read off the run by the composer, which must not
 * subscribe to the runs themselves: this recomputes on every streamed frame,
 * but a run that is still streaming carries no offer, so the value it hands
 * back is unchanged for the whole of a response and nothing re-renders.
 */
export interface RunContinuationOffer {
    runId: string;
    offer: ContinuationOffer;
}

/**
 * Offers of the same run compare equal by their fields, not by identity: the
 * legacy fallback in `continuationOfferFor` composes a fresh object per call,
 * which would otherwise hand out a new value on every recomputation.
 */
function offersAreEqual(a: ContinuationOffer, b: ContinuationOffer): boolean {
    return a === b || (
        a.kind === b.kind
        && a.mode === b.mode
        && a.title === b.title
        && a.message === b.message
        && a.continue_label === b.continue_label
        && a.allow_message === b.allow_message
        && a.instructions_placeholder === b.instructions_placeholder
        && a.prompt === b.prompt
    );
}

let lastContinuationOffer: RunContinuationOffer | null = null;
export const continuationOfferAtom = atom<RunContinuationOffer | null>((get) => {
    const runs = get(allRunsAtom);
    const run = runs.length > 0 ? runs[runs.length - 1] : null;
    const offer = run && shouldOfferResume(run, {
        isLastRun: true,
        resumedRunIds: get(resumedRunIdsAtom),
    })
        ? continuationOfferFor(run)
        : null;

    if (!run || !offer) {
        lastContinuationOffer = null;
        return null;
    }

    const previous = lastContinuationOffer;
    if (previous && previous.runId === run.id && offersAreEqual(previous.offer, offer)) {
        return previous;
    }
    lastContinuationOffer = { runId: run.id, offer };
    return lastContinuationOffer;
});

/**
 * Runs of the thread by id. Built once per change so the scoped selectors below
 * cost a lookup each rather than a scan of the thread.
 */
const runsByIdAtom = atom((get) => {
    const map = new Map<string, AgentRun>();
    for (const run of get(allRunsAtom)) map.set(run.id, run);
    return map;
});

/**
 * Whether Beaver is still generating in the open thread.
 *
 * A failed or canceled run can sit in `activeRunAtom` (no terminal `done`
 * archives it), so presence of an active run is not the same as streaming.
 * See `isRunActive`.
 */
export const isStreamingAtom = atom((get) => isRunActive(get(activeRunAtom)));

export type ToolResult = ToolReturnPart | RetryPromptPart;

const EMPTY_TOOL_RESULTS: ReadonlyMap<string, ToolResult> = new Map();
/**
 * The one array handed to every caller asking for the chain of a run the thread
 * no longer holds, so an absent run does not re-render its caller each time.
 * Shared, so never mutated or handed anywhere that would.
 */
const EMPTY_RUNS: AgentRun[] = [];

/**
 * Tool results of a single run, keyed by tool_call_id.
 *
 * Cached on the identity of the run's `model_messages` array, which every run
 * update replaces, so a run that has not changed returns the same Map. That
 * stable identity is what keeps a finished run's cards from re-rendering while
 * a later run streams.
 */
const runToolResultsCache = new WeakMap<ModelMessage[], Map<string, ToolResult>>();

export function getRunToolResults(run: AgentRun): Map<string, ToolResult> {
    const cached = runToolResultsCache.get(run.model_messages);
    if (cached) return cached;

    const map = new Map<string, ToolResult>();
    for (const msg of run.model_messages) {
        if (msg.kind !== 'request') continue;
        for (const part of msg.parts) {
            // Allowlist, not a filter: request messages also carry
            // model-facing user-prompt parts that must not reach the UI
            // (see `isRenderableMessage`). Only add a part kind here
            // after deciding it is displayable.
            if (part.part_kind === 'tool-return' || part.part_kind === 'retry-prompt') {
                map.set(part.tool_call_id, part as ToolResult);
            }
        }
    }

    runToolResultsCache.set(run.model_messages, map);
    return map;
}

/** Merge the tool results of several runs into one lookup. */
export function mergeRunToolResults(runs: AgentRun[]): Map<string, ToolResult> {
    const map = new Map<string, ToolResult>();
    for (const run of runs) {
        for (const [toolCallId, result] of getRunToolResults(run)) {
            map.set(toolCallId, result);
        }
    }
    return map;
}

/**
 * Quick lookup of tool results by tool_call_id, across the whole thread.
 *
 * Prefer a scoped selector in a component that renders during streaming:
 * `toolResultAtom` for a single call, `runToolResultsAtom` for one run's calls.
 * This atom's Map is rebuilt — and so changes identity — on every streamed
 * update to the active run, which re-renders every subscriber with it.
 */
export const toolResultsMapAtom = atom((get) => mergeRunToolResults(get(allRunsAtom)));

// =============================================================================
// Scoped run selectors
// =============================================================================
//
// Streaming replaces the active run object on every update, which cascades
// through the atoms derived from it. A component that subscribes to one of
// those derived atoms re-renders on every streamed frame even when nothing it
// displays has changed — and `React.memo` cannot prevent it, because the
// subscription re-renders the component regardless of its props.
//
// The selectors below narrow a subscription to the part of the run state a
// component actually renders, and hold their previous value when that part is
// unchanged so jotai can skip the update. They are cached per key; the cache is
// dropped when the thread changes (`resetRunSelectorCaches`).
//
// Holding a previous value is only correct while the comparator that decides to
// hold it is total — every field the value exposes has to be compared. A
// comparator that misses one returns a silently stale value rather than a
// visibly wrong one, and does so only for whichever store recomputed last. Add
// a field to one of these projections and the comparison beneath it has to grow
// with it; where a field is compared by reference, that field must never be
// mutated in place.

const toolResultAtomCache = new Map<string, Atom<ToolResult | undefined>>();
const toolResultsForCallsAtomCache = new Map<string, Atom<ReadonlyMap<string, ToolResult>>>();
const runToolResultsAtomCache = new Map<string, Atom<ReadonlyMap<string, ToolResult>>>();
const resumeChainAtomCache = new Map<string, Atom<AgentRun[]>>();
const resumeChainValueCache = new Map<string, AgentRun[]>();

/** The result of one tool call, or undefined while it is still running. */
export function toolResultAtom(toolCallId: string): Atom<ToolResult | undefined> {
    let cached = toolResultAtomCache.get(toolCallId);
    if (!cached) {
        cached = atom((get) => get(toolResultsMapAtom).get(toolCallId));
        toolResultAtomCache.set(toolCallId, cached);
    }
    return cached;
}

/**
 * Results of the given tool calls, found anywhere in the thread: a call a
 * parked run made returns in the later run that answered it. Holds its
 * previous Map while none of these results changed.
 */
export function toolResultsForCallsAtom(toolCallIds: readonly string[]): Atom<ReadonlyMap<string, ToolResult>> {
    const key = toolCallIds.join('\u0000');
    let cached = toolResultsForCallsAtomCache.get(key);
    if (!cached) {
        let previous: ReadonlyMap<string, ToolResult> = EMPTY_TOOL_RESULTS;
        cached = atom((get) => {
            const next = new Map<string, ToolResult>();
            for (const toolCallId of toolCallIds) {
                const result = get(toolResultAtom(toolCallId));
                if (result) next.set(toolCallId, result);
            }
            const unchanged = next.size === previous.size
                && [...next].every(([toolCallId, result]) => previous.get(toolCallId) === result);
            if (!unchanged) previous = next;
            return previous;
        });
        toolResultsForCallsAtomCache.set(key, cached);
    }
    return cached;
}

/** Tool results of one run, keyed by tool_call_id. */
export function runToolResultsAtom(runId: string): Atom<ReadonlyMap<string, ToolResult>> {
    let cached = runToolResultsAtomCache.get(runId);
    if (!cached) {
        cached = atom((get) => {
            const run = get(runsByIdAtom).get(runId);
            return run ? getRunToolResults(run) : EMPTY_TOOL_RESULTS;
        });
        runToolResultsAtomCache.set(runId, cached);
    }
    return cached;
}

/**
 * The resume chain ending at this run, oldest run first — see
 * `collectResumeChain`. An ordinary run is a chain of one.
 *
 * Holds its previous array while the chain's runs are unchanged, so a run
 * elsewhere in the thread streaming does not re-render this run's footer.
 *
 * Empty when the thread holds no run with this id. A caller rendering a run it
 * already has should fall back to that run: `collectResumeChain` always returns
 * a chain of at least the run itself, and callers rely on a non-empty chain.
 */
export function resumeChainAtom(runId: string): Atom<AgentRun[]> {
    let cached = resumeChainAtomCache.get(runId);
    if (!cached) {
        cached = atom((get) => {
            const run = get(runsByIdAtom).get(runId);
            if (!run) {
                // The run has left the thread — a retry truncated it, or the
                // thread changed. Drop its cached chain rather than holding its
                // runs until the next thread switch.
                resumeChainValueCache.delete(runId);
                return EMPTY_RUNS;
            }

            const chain = collectResumeChain(run, get(allRunsAtom));
            const previous = resumeChainValueCache.get(runId);
            if (previous && previous.length === chain.length
                && previous.every((entry, index) => entry === chain[index])) {
                return previous;
            }
            resumeChainValueCache.set(runId, chain);
            return chain;
        });
        resumeChainAtomCache.set(runId, cached);
    }
    return cached;
}

/**
 * Drop the scoped selector caches. Call when the open thread changes: the
 * cached atoms are keyed by ids of that thread's runs and tool calls, and the
 * resume-chain cache holds its run objects.
 */
export function resetRunSelectorCaches(): void {
    toolResultAtomCache.clear();
    toolResultsForCallsAtomCache.clear();
    runToolResultsAtomCache.clear();
    resumeChainAtomCache.clear();
    resumeChainValueCache.clear();
    lastResumedRunIds = new Set<string>();
    lastRunIds = [];
    lastRunSummary = null;
}

/**
 * Map of the Zotero objects and files attached to all runs, keyed by the
 * canonical messageAttachmentKey. Saved searches and views are left out. Identity comparison falls back to numeric IDs when a
 * pre-library_ref record is involved, while distinct portable refs stay apart.
 */
export const allUserAttachmentsAtom = atom((get) => userAttachmentsOf(get(allRunsAtom)));

/** The attachments of `runs`, as `allUserAttachmentsAtom` collects them. */
export function userAttachmentsOf(runs: readonly AgentRun[]): Map<string, MessageAttachment> {
    const attachmentsMap = new Map<string, MessageAttachment>();

    for (const run of runs) {
        const runAttachments = run.user_prompt.attachments || [];
        for (const attachment of runAttachments) {
            // Saved searches and views are not items, and a saved-search key
            // shares the item key format: keep them out of item identity.
            if (isViewAttachment(attachment)) continue;
            const matchingEntry = Array.from(attachmentsMap.entries()).find(
                ([, existing]) =>
                    messageAttachmentsHaveSameIdentity(existing, attachment)
            );
            if (matchingEntry) {
                const [existingKey, existing] = matchingEntry;
                const existingHasPortableRef =
                    'library_ref' in existing && Boolean(existing.library_ref);
                const attachmentHasPortableRef =
                    'library_ref' in attachment && Boolean(attachment.library_ref);

                // A legacy record may appear first in persisted history. Replace
                // it with the portable representative so thread-level identity
                // remains stable when local library IDs differ across devices.
                if (!existingHasPortableRef && attachmentHasPortableRef) {
                    attachmentsMap.delete(existingKey);
                    attachmentsMap.set(messageAttachmentKey(attachment), attachment);
                }
                continue;
            }
            attachmentsMap.set(messageAttachmentKey(attachment), attachment);
        }
    }

    return attachmentsMap;
}

/** The canonical identity keys of attachments collected by `userAttachmentsOf`. */
export function userAttachmentKeysOf(attachments: ReadonlyMap<string, MessageAttachment>): Set<string> {
    return new Set(Array.from(attachments.values()).map(messageAttachmentKey));
}

/** Set of canonical identity keys for all deduplicated thread attachments. */
export const allUserAttachmentKeysAtom = atom((get) => userAttachmentKeysOf(get(allUserAttachmentsAtom)));


// =============================================================================
// Retry and Reconnect State
// =============================================================================

/*
 * Two unrelated things can be happening while a run is in trouble, and a third
 * thing shares their name:
 *
 * - `wsReconnectingAtom` — *this client* is quietly retrying a connect attempt
 *   that failed before the run started, or picking up a running run whose
 *   connection was lost. Nothing has been reported to the reader, and if the
 *   next attempt succeeds nothing ever will be.
 * - `wsRetryAtom` — the *backend* is retrying a failed model request and keeping
 *   the run alive. The connection is fine; the run is waiting on the server.
 * - The Retry button a reader presses on a run that already failed is neither of
 *   these: it starts a new run and writes nothing here.
 */

/**
 * The backend is retrying a failed model request while keeping the run alive.
 *
 * Written from the `retry` wire event, so it describes work happening on the
 * server rather than anything this client is doing: the run has not ended and no
 * error is being reported.
 *
 * It is not self-clearing: a client owes it a clear when the run it names ends.
 * It also has to make sure the state cannot outlive that run, because the
 * backend can emit a retry for a run the client has already stopped waiting on —
 * either by matching `runId` before showing it, which is what a per-run
 * indicator does, or by refusing the write for a run that is over, which is
 * enough for a client that renders one line for whatever run is in flight.
 */
export interface RetryState {
    /** The run being retried. A renderer must match on this before showing it. */
    runId: string;
    attempt: number;
    maxAttempts: number;
    /** Why the previous attempt failed, as the backend describes it. */
    reason: string;
    /** How long the backend waits before the next attempt, when it says. */
    waitSeconds?: number | null;
}

/** The backend retry in progress, or null when the backend is not retrying. */
export const wsRetryAtom = atom<RetryState | null>(null);

/**
 * This client is retrying its own failed connect attempt, before the run has
 * started and before anything reaches the reader as an error — or reattaching
 * a run whose connection was lost mid-run, which the server keeps going.
 *
 * Written from the shared connect-retry loop's `onRetrying` callback, which
 * reports every attempt it is about to make and then clears the state as it
 * exits; a reattach sets it when the connection is lost and clears it when the
 * reattach succeeds or fails.
 *
 * One loop can outlive its own run by a backoff while another is already
 * running, and this state describes the connection rather than any one run — so
 * a client has to let only its newest loop write here, and clear the state
 * itself when a run ends, rather than relying on a loop it has moved past.
 */
export interface ReconnectState {
    /** The attempt about to be made, out of `maxAttempts`. */
    attempt: number;
    maxAttempts: number;
    /**
     * For a reattach: when the connection was lost (epoch ms). A reattach
     * stays out of sight for a brief blip and escalates its copy over time,
     * measured from here (see `reconnectPhase`). Absent for a connect retry.
     */
    since?: number;
    /** For a reattach: how long the server holds the run after the loss, in ms. */
    graceMs?: number;
}

/** The connect attempt about to be retried, or null when none is. */
export const wsReconnectingAtom = atom<ReconnectState | null>(null);


// =============================================================================
// Helper Functions
// =============================================================================

export type ToolCallStatus = 'in_progress' | 'completed' | 'error';

/** Get the status of a tool call based on its result */
export function getToolCallStatus(
    toolCallId: string,
    resultsMap: ReadonlyMap<string, ToolResult>,
    runStatus?: AgentRunStatus
): ToolCallStatus {
    return getToolCallStatusFromResult(resultsMap.get(toolCallId), runStatus);
}

/**
 * The same rule as `getToolCallStatus`, for a caller that already holds the
 * call's result — a component subscribed to `toolResultAtom` rather than to the
 * whole thread's lookup.
 */
export function getToolCallStatusFromResult(
    result: ToolResult | undefined,
    runStatus?: AgentRunStatus
): ToolCallStatus {
    if (!result && runStatus && runStatus === 'in_progress') return 'in_progress';
    // A parked run's open calls wait on the user; their results arrive with
    // the run that answers them, which `toolResultAtom` finds thread-wide.
    if (!result && runStatus === 'parked') return 'in_progress';
    if (!result) return 'error';

    // Two shapes reach here: a retry request (the model was asked to fix its
    // call) and a tool-return whose outcome is anything but success. Both mean
    // the call produced no usable result, which is what the user sees as an error.
    if (result.part_kind === 'retry-prompt' || isUnsuccessfulToolReturn(result)) {
        return 'error';
    }
    if (isTableToolName(result.tool_name) && tableResultBody(result.content).ok === false) return 'error';

    return 'completed';
}


// =============================================================================
// Run Update Helpers
// =============================================================================

/**
 * Ensure model_messages array has a ModelResponse at the given index.
 * Creates empty ModelResponse objects for any missing indices.
 */
function ensureModelResponse(messages: ModelMessage[], messageIndex: number, runId: string): ModelMessage[] {
    const result = [...messages];

    // Fill in any missing indices with empty ModelResponse
    while (result.length <= messageIndex) {
        result.push({
            kind: 'response',
            run_id: runId,
            parts: [],
        });
    }

    return result;
}

/**
 * Ensure model_messages array has a ModelRequest at the given index.
 * Creates empty ModelRequest objects for any missing indices.
 */
function ensureModelRequest(messages: ModelMessage[], messageIndex: number, runId: string): ModelMessage[] {
    const result = [...messages];

    // Fill in any missing indices
    while (result.length <= messageIndex) {
        result.push({
            kind: 'request',
            run_id: runId,
            parts: [],
            instructions: '',
        });
    }

    // Ensure the target index is a ModelRequest
    if (result[messageIndex].kind !== 'request') {
        result[messageIndex] = {
            kind: 'request',
            run_id: runId,
            parts: [],
            instructions: '',
        };
    }

    return result;
}

/**
 * Update an AgentRun with a part event.
 * Parts are accumulated content (not deltas), so we replace the part at the given index.
 */
export function updateRunWithPart(run: AgentRun, event: WSPartEvent): AgentRun {
    // Ensure we have a ModelResponse at message_index
    const messages = ensureModelResponse(run.model_messages, event.message_index, event.run_id);

    // Get the message and ensure it's a ModelResponse
    const message = messages[event.message_index];
    if (message.kind !== 'response') {
        // This shouldn't happen for part events, but handle gracefully
        logger('Part event received for non-response message', 1);
        return run;
    }

    // Update the part at part_index, preserving client-side streaming_args
    const parts = [...message.parts];
    let newPart = event.part as TextPart | ThinkingPart | ToolCallPart;
    const existingPart = parts[event.part_index];
    if (
        newPart.part_kind === 'tool-call' &&
        existingPart?.part_kind === 'tool-call' &&
        existingPart.streaming_args
    ) {
        newPart = { ...newPart, streaming_args: existingPart.streaming_args };
    }
    parts[event.part_index] = newPart;

    // Update the message
    messages[event.message_index] = {
        ...message,
        parts,
    };

    return {
        ...run,
        model_messages: messages,
    };
}

/**
 * Apply an incremental text or thinking delta to an existing part.
 * Creates the part defensively if a delta arrives before an initial snapshot.
 */
export function updateRunWithPartDelta(run: AgentRun, event: WSPartDeltaEvent): AgentRun {
    if (!event.content_delta) return run;

    const messages = ensureModelResponse(run.model_messages, event.message_index, event.run_id);
    const message = messages[event.message_index];
    if (message.kind !== 'response') {
        logger('Part delta event received for non-response message', 1);
        return run;
    }

    const parts = [...message.parts];
    const existingPart = parts[event.part_index];
    if (existingPart && existingPart.part_kind === event.part_kind) {
        parts[event.part_index] = {
            ...existingPart,
            content: existingPart.content + event.content_delta,
        };
    } else if (event.part_kind === 'text') {
        parts[event.part_index] = {
            part_kind: 'text',
            content: event.content_delta,
        };
    } else {
        parts[event.part_index] = {
            part_kind: 'thinking',
            content: event.content_delta,
        };
    }

    messages[event.message_index] = {
        ...message,
        parts,
    };

    return {
        ...run,
        model_messages: messages,
    };
}

/**
 * Update an AgentRun with a tool return event.
 * Tool returns go into a ModelRequest message.
 */
export function updateRunWithToolReturn(run: AgentRun, event: WSToolReturnEvent): AgentRun {
    // Ensure we have a ModelRequest at message_index
    const messages = ensureModelRequest(run.model_messages, event.message_index, event.run_id);

    // Get the message (should be a ModelRequest now)
    const message = messages[event.message_index] as ModelRequest;

    // Add the tool return part
    // Multiple tool returns can go into the same message (parallel tool calls)
    const parts = [...message.parts, event.part];

    messages[event.message_index] = {
        ...message,
        parts,
    };

    return {
        ...run,
        model_messages: messages,
    };
}

/**
 * A tool call part with a progress event applied. A backend that sends
 * `ocr_scans` keeps the OCR wait out of the message; the run shows it once,
 * on its status line.
 */
function withToolCallProgress(part: ToolCallPart, event: WSToolCallProgressEvent): ToolCallPart {
    if (event.ocr_scans === undefined) return { ...part, progress: event.progress };
    return { ...part, progress: event.message ?? '', ocr_scans: event.ocr_scans };
}

/**
 * Update an AgentRun with a tool call progress event.
 * Tool call progress goes into a ToolCallPart.
 */
export function updateRunWithToolCallProgress(run: AgentRun, event: WSToolCallProgressEvent): AgentRun {
    // Find the response message containing this tool call
    for (let i = 0; i < run.model_messages.length; i++) {
        const message = run.model_messages[i];
        if (message.kind === 'response') {
            const toolCallPart = message.parts.find(
                part => part.part_kind === 'tool-call' && part.tool_call_id === event.tool_call_id
            ) as ToolCallPart | undefined;
            
            if (toolCallPart) {                
                // Create new parts array with updated tool call
                const newParts = message.parts.map(part => 
                    part.part_kind === 'tool-call' && part.tool_call_id === event.tool_call_id
                        ? withToolCallProgress(part, event)
                        : part
                );
                
                // Create new messages array with updated message
                const newMessages = [...run.model_messages];
                newMessages[i] = { ...message, parts: newParts };
                
                return { ...run, model_messages: newMessages };
            }
        }
    }
    
    logger(`updateRunWithToolCallProgress: tool call ${event.tool_call_id} not found in any message`, 1);
    return run;
}

/**
 * Update an AgentRun with streaming tool call arguments.
 * Adds parsed partial args to the ToolCallPart for live preview.
 */
export function updateRunWithToolCallArgsStream(run: AgentRun, event: WSToolCallArgsStreamEvent): AgentRun {
    for (let i = 0; i < run.model_messages.length; i++) {
        const message = run.model_messages[i];
        if (message.kind === 'response') {
            const hasToolCall = message.parts.some(
                part => part.part_kind === 'tool-call' && part.tool_call_id === event.tool_call_id
            );
            if (hasToolCall) {
                const newParts = message.parts.map(part =>
                    part.part_kind === 'tool-call' && part.tool_call_id === event.tool_call_id
                        ? { ...part, streaming_args: event.args }
                        : part
                );
                const newMessages = [...run.model_messages];
                newMessages[i] = { ...message, parts: newParts };
                return { ...run, model_messages: newMessages };
            }
        }
    }
    return run;
}

/**
 * Apply an incremental delta (`set` / `append`) to a tool call's streaming args.
 */
export function updateRunWithToolCallArgsDelta(run: AgentRun, event: WSToolCallArgsDeltaEvent): AgentRun {
    const hasSet = event.set && Object.keys(event.set).length > 0;
    const hasAppend = event.append && Object.keys(event.append).length > 0;
    if (!hasSet && !hasAppend) return run;

    for (let i = 0; i < run.model_messages.length; i++) {
        const message = run.model_messages[i];
        if (message.kind === 'response') {
            const hasToolCall = message.parts.some(
                part => part.part_kind === 'tool-call' && part.tool_call_id === event.tool_call_id
            );
            if (hasToolCall) {
                const newParts = message.parts.map(part => {
                    if (part.part_kind !== 'tool-call' || part.tool_call_id !== event.tool_call_id) {
                        return part;
                    }
                    const nextArgs: Record<string, any> = { ...(part.streaming_args ?? {}) };
                    if (event.set) {
                        for (const [key, value] of Object.entries(event.set)) {
                            nextArgs[key] = value;
                        }
                    }
                    if (event.append) {
                        for (const [key, suffix] of Object.entries(event.append)) {
                            const current = typeof nextArgs[key] === 'string' ? nextArgs[key] : '';
                            nextArgs[key] = current + suffix;
                        }
                    }
                    return { ...part, streaming_args: nextArgs };
                });
                const newMessages = [...run.model_messages];
                newMessages[i] = { ...message, parts: newParts };
                return { ...run, model_messages: newMessages };
            }
        }
    }
    return run;
}

/**
 * Update an AgentRun when the run completes.
 */
export function updateRunComplete(run: AgentRun, event: WSRunCompleteEvent): AgentRun {
    return {
        ...run,
        status: event.parked ? 'parked' : 'completed',
        // The cards this run left open, when it ended waiting on the user.
        parked: event.parked ?? null,
        total_usage: event.usage ?? undefined,
        total_cost: event.cost ?? undefined,
        completed_at: new Date().toISOString(),
        // What this run left undone, when it left anything. The same offer is
        // on the row, so reopening the thread shows the same card; this is
        // only what saves the live client a refetch. Taken verbatim, an
        // explicit null included, so the run carries what the wire said rather
        // than this function's reading of it.
        continuation: event.continuation,
    };
}

/**
 * Reset run messages to initial state.
 * Used when a retry event requests a reset of streamed content.
 */
export function resetRunMessages(run: AgentRun): AgentRun {
    return {
        ...run,
        model_messages: [],
    };
}
