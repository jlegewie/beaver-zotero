/**
 * What the run engine needs from the client it runs in.
 *
 * The engine executes a chat run: transport, stream events, cards, retries,
 * resumes and settlement. Everything that belongs to a window rather than to
 * the run reaches it through this interface: what the user has selected, the
 * window's notices and dialogs, and the window-side work that follows stream
 * events (loading item data for display, opening a created table).
 *
 * The engine writes only its session's store. Methods that take a `Setter`
 * receive the run's guarded setter for that store and make their window write
 * through it with `runEffect`, so the write is dropped once the run no longer
 * owns the chat, exactly as for the run's own state.
 */

import { atom, type Setter } from 'jotai/vanilla';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ModelConfig } from '@beaver/agent-core/types/models';
import type { Citation } from '@beaver/agent-core/types/citations';
import type { AgentRun, ToolCallPart, ToolReturnPart } from '@beaver/agent-core/agents/types';
import type {
    WSAskUserQuestionRequest,
    WSBatchApprovalRequest,
    WSCreditConfirmationRequest,
    WSDeferredApprovalRequest,
    WSMissingZoteroDataEvent,
} from '@beaver/agent-core/protocol/agentProtocol';
import type { PendingApproval } from '@beaver/agent-core/run-state/pendingApprovals';
import type { MergeItemsChoices } from '@beaver/agent-core/protocol/duplicates';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import type { FeatureCreditGrant } from '@beaver/agent-core/protocol/agentProtocol';
import type { PageLabelsByAttachmentId } from '@beaver/agent-core/citations/atoms';
import type { WSUndeliveredActionsInfo } from '@beaver/agent-core/protocol/agentProtocol';
import type { RunScope } from './unrecordedResults';

const runEffectAtom = atom(null, (_get, _set, effect: () => void) => {
    effect();
});

/**
 * Run a window write through a run's guarded setter: it happens only if the
 * setter would still write the run's own state.
 */
export function runEffect(set: Setter, effect: () => void): void {
    set(runEffectAtom, effect);
}

/** A message for the user, shown by the window as a popup. */
export interface RunNotice {
    type: 'info' | 'warning' | 'error';
    title: string;
    text: string;
    expire: boolean;
    duration?: number;
    /** The chat it is about; the host fills it in with the session's chat. */
    threadId?: string | null;
}

/** A warning attached to a run. */
export interface RunWarningInput {
    run_id: string;
    type: string;
    message: string;
    data?: Record<string, unknown>;
}

/** `undo` to undo and retry, `skip` to retry without undoing, `cancel` to abort. */
export type UndoConfirmResult = 'undo' | 'skip' | 'cancel';

/**
 * What a command needs of the window that issued it, read when it is issued:
 * the command goes on in its chat when that window shows another chat by
 * the time it is used.
 */
export interface CommandInputs {
    /** The model selected in that window. */
    model: ModelConfig | null;
    userId: string | null;
    /**
     * Ask whether to undo the applied actions among `actions`, which belong
     * to the runs a retry removes: in a window that shows the chat, else in
     * the one that issued the retry while it is open; 'cancel' without one.
     * Returns 'skip' without asking when none was applied.
     */
    confirmUndo(actions: AgentAction[], removedRuns: readonly AgentRun[], win?: Window): UndoConfirmResult;
}

/**
 * What a window wrote in its PDF reader for annotations of the older
 * per-annotation types (`RunHost.writeAnnotations`), by action id.
 */
export interface ReaderAnnotationWrite {
    successes: Array<{ actionId: string; result: Record<string, any> }>;
    failures: Array<{ actionId: string; error: string; errorDetails?: Record<string, any> }>;
}

export interface RunHost {
    // --- Window inputs -----------------------------------------------------

    /** The signed-in user. */
    getUserId(): string | null;
    /** The inputs of the command being issued now, for use after it awaits (`CommandInputs`). */
    commandInputs(): CommandInputs;
    /** Choices the user made on a merge-items approval card. */
    actionChanges(actionId: string): MergeItemsChoices | undefined;
    /**
     * Ask, in window `windowId` while it is open, whether an undo may
     * overwrite the fields the user changed since the action was applied
     * (`modifiedFields`); false without that window.
     */
    confirmOverwrite(windowId: string | null, modifiedFields: string[]): boolean;

    // --- Notices and dialogs -----------------------------------------------

    /**
     * Show `notice` in every window that shows the chat; with `windowId`, only
     * in that window, while it is open: a notice about something that window
     * pressed (a refused message, Retry or edit), which only it holds.
     */
    notify(set: Setter, notice: RunNotice, windowId?: string): void;
    addWarning(set: Setter, warning: RunWarningInput): void;
    /** Explain why items the backend asked for are unavailable. */
    reportMissingZoteroData(set: Setter, event: WSMissingZoteroDataEvent): void;
    notifyRunComplete(): void;
    notifyCreditConfirmation(event: WSCreditConfirmationRequest): void;
    notifyBatchApproval(event: WSBatchApprovalRequest): void;
    notifyUserQuestion(event: WSAskUserQuestionRequest): void;

    // --- Window-side effects -----------------------------------------------

    /** A write now waits for approval; `silent` for a parked card restored on load. */
    approvalRequested(event: WSDeferredApprovalRequest, options: { silent: boolean }): void;
    /** These approvals no longer wait. */
    approvalsRemoved(removed: readonly PendingApproval[]): void;
    /** No approval waits any more. */
    approvalsCleared(): void;
    /**
     * A window that left the chat closed its note preview of the chat's
     * pending edits: another window that shows the chat may show it now.
     */
    notePreviewReleased(): void;
    /** Close the note diff previews; with `actionIds`, only one that shows an edit of them. */
    dismissDiffPreview(actionIds?: readonly string[]): void;
    /**
     * Create the annotations of `actions` (older per-annotation types) in the
     * PDF reader of window `windowId` (without one, a window that shows the
     * chat), which places them, opening their PDF there first. Null once that
     * window is gone: what it wrote is unknown.
     */
    writeAnnotations(windowId: string | null, actions: AgentAction[]): Promise<ReaderAnnotationWrite | null>;
    /** Reload the chat from the server; resolves once the load has finished. */
    reloadThread(threadId: string, userId: string): Promise<unknown>;
    /** Forget edits the user started on prompts of runs that were removed. */
    dropPromptEditDrafts(set: Setter, runIds: readonly string[]): void;
    /**
     * A run reached the backend, so it is reachable and the session is valid:
     * refresh what waited on that, such as unrecorded action results.
     */
    backendReachable(): void;
    recordFeatureCredit(set: Setter, grant: FeatureCreditGrant & { runId: string }): void;
    markHighTokenUsage(set: Setter, runId: string): void;
    /** Citations changed: the window may show its citation tip. */
    citationsChanged(set: Setter): void;
    /** Page labels for cited attachments, keyed by attachment id. */
    preloadPageLabels(citations: Citation[]): Promise<PageLabelsByAttachmentId>;
    /** Keep preloaded page labels for rendering. Render state, not chat history. */
    mergePageLabels(labels: PageLabelsByAttachmentId): void;
    markExternalReferenceImported(set: Setter, externalId: string, ref: ZoteroItemReference): void;
    /** An imported external reference was undone: it is no longer in the library. */
    markExternalReferenceDeleted(set: Setter, externalId: string): void;
    /** Undo applied actions, newest first. */
    undoAppliedActions(actions: AgentAction[]): Promise<void>;
    cleanupTemporaryAnnotations(logPrefix: string): Promise<void>;

    /** Applied in Zotero, but the result never reached the server: record it. */
    recordUndeliveredActions(info: WSUndeliveredActionsInfo, runScope: RunScope): void;

    // --- Display enrichment and once-only window effects --------------------

    /** Load what the window shows for a streamed tool call; undefined when there is nothing to load. */
    enrichToolCall(part: ToolCallPart): Promise<void> | undefined;
    /** Process a tool return for display before it is applied to the run. */
    processToolReturn(part: ToolReturnPart, set: Setter): Promise<void>;
    /**
     * A tool return without a valid view, with one built from its legacy
     * result; the same part when there is nothing to build. Never changes `part`.
     */
    upgradeToolReturn(part: ToolReturnPart, toolCallArgs: string | Record<string, any> | null): Promise<ToolReturnPart>;
    /** Load the item data of new agent actions. */
    prepareAgentActions(actions: AgentAction[]): Promise<void>;
    /** Open the tab of a table the run created. */
    openCreatedTable(tableKey: string, runId: string, toolCallId: string): void;
}
