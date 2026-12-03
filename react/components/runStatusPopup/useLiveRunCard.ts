/**
 * The status popup's card for a chat with a run going: what the run is
 * doing, or the decision it waits on, with the controls that answer it.
 *
 * The same card serves the chat this window shows and the other chats the
 * popup stacks. A `ChatCardSource` says where the chat's run state is read
 * (the window's own store, or a store projected from another chat's session)
 * and which session the card's controls answer.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAtomValue, type createStore } from 'jotai';
import type { AgentRun, ToolCallPart } from '@beaver/agent-core/agents/types';
import { isRunActive } from '@beaver/agent-core/agents/types';
import {
    activeRunAtom,
    allRunsAtom,
    currentThreadNameAtom,
    toolResultsMapAtom,
    wsRetryAtom,
    type ReconnectState,
} from '@beaver/agent-core/run-state/atoms';
import { getToolCallLabel, type ToolCallLabelEnrich } from '@beaver/agent-core/run-state/toolLabels';
import { runStatusText } from '@beaver/agent-core/run-state/runStatusCopy';
import { pendingBatchApprovalsAtom } from '@beaver/agent-core/run-state/pendingBatchApprovals';
import { pendingTableCardsAtom } from '@beaver/agent-core/run-state/pendingTableCards';
import {
    pendingCreditConfirmationsAtom,
    type PendingCreditConfirmation,
} from '@beaver/agent-core/run-state/pendingCreditConfirmations';
import { pendingQuestionsAtom, type PendingQuestion } from '@beaver/agent-core/run-state/pendingQuestions';
import type { AskUserQuestionAnswer } from '@beaver/agent-core/protocol/agentProtocol';
import { chatFillsAtom } from '@beaver/agent-core/run-state/tableChatFills';
import {
    fillStateFromSnapshot,
    jobCallFillState,
    openJobCallsAtom,
    tableCallLine,
    tableCallText,
} from '@beaver/agent-core/run-state/jobCalls';
import type { PendingApproval } from '@beaver/agent-ui/host';
import { pendingApprovalsAtom, pendingApprovalsCoveredByFullAccessCountAtom } from '../../agents/agentActions';
import {
    approvalVerdictInFlightAtom,
    autoReplacementPendingRunIdsAtom,
    findToolCallName,
    isRunReconnectingAtom,
} from '../../atoms/agentRunAtoms';
import { isFullAccessGrantedForRun, runApprovalPolicyAtom } from '../../../src/services/agentRuns/runApprovalPolicy';
import { jobWaitAtom, type JobWait } from '../../../src/services/agentRuns/jobWait';
import type { SessionPort } from '../../../src/services/agentRuns/sessionPort';
import { useVisibleReconnect } from '../../hooks/useVisibleReconnect';
import { useBatchApprovalSubmit } from '../input/BatchApprovalPanel';
import { resolveToolCallLabelEnrich } from '../../utils/toolCallLabelEnrich';
import { resolveItemReference } from '../../../src/utils/libraryIdentity';
import { shortItemTitle } from '../../../src/utils/zoteroUtils';
import { answerApprovalsAtClick, setPermissionModeAtClick } from '../../agents/approvalVerdict';
import { getActionTitle } from '../../host/zotero/components/agentActionViewHelpers';
import type { RunPermissionMode } from '../ui/buttons/RunPermissionButton';
import {
    deriveRunActivity,
    describePendingApprovals,
    threadDisplayName,
    type RunStatusPopupCard,
} from './runStatusPopupModel';

type Store = ReturnType<typeof createStore>;

/** Where a chat's card reads the chat's run state and sends its answers. */
export interface ChatCardSource {
    /** The store holding the chat's session state; absent for the chat the window shows (the window's own store). */
    store?: Store;
    /** The chat's session, taken at a click; null once it cannot be reached. */
    port(): SessionPort | null;
    /** Stop the chat's run `runId` (the batch card's way out while its decision is held back). */
    stop(runId: string): void;
}

/** What the card does besides answering: open its chat, close the card. */
export interface LiveRunCardBase {
    onOpen: () => void;
    /** Close the card; `signature` says what it was about (`LiveRunCard.signature`). */
    onDismiss: (signature: string) => void;
}

export interface LiveRunCard {
    card: RunStatusPopupCard;
    /**
     * What the card is about, so closing it hides exactly that: the working
     * state of this run, this set of approvals, this confirmation. Anything
     * else the run has to say afterwards gets a fresh card.
     */
    signature: string;
}

/** `useAtomValue`'s options for reading the chat's state from `source`. */
function storeOptions(source: ChatCardSource): { store: Store } | undefined {
    return source.store && { store: source.store };
}

/**
 * Host-resolved names for the running tool call's label, resolved the way the
 * in-stream tool-call row resolves them. Null until they arrive, or for a call
 * whose label needs none.
 */
function useToolCallLabelEnrich(part: ToolCallPart | null): ToolCallLabelEnrich | null {
    const [resolved, setResolved] = useState<{ id: string; enrich: ToolCallLabelEnrich | null }>({ id: '', enrich: null });
    const toolCallId = part?.tool_call_id ?? null;
    useEffect(() => {
        if (!part || !toolCallId) return;
        let cancelled = false;
        void resolveToolCallLabelEnrich(part, null).then((enrich) => {
            if (!cancelled) setResolved({ id: toolCallId, enrich });
        });
        return () => { cancelled = true; };
        // The args are settled once the call has been issued, so its id is
        // the whole identity.
    }, [toolCallId]);
    return toolCallId && resolved.id === toolCallId ? resolved.enrich : null;
}

/**
 * The running card's second line: what the run is doing, or the wait it is
 * in (`reconnect`: the chat's reconnect, once long enough to say so).
 */
function useRunStatusLine(source: ChatCardSource, run: AgentRun | null, reconnect: ReconnectState | null): string {
    const options = storeOptions(source);
    const toolResults = useAtomValue(toolResultsMapAtom, options);
    const retry = useAtomValue(wsRetryAtom, options);
    const activity = run ? deriveRunActivity(run, toolResults) : null;
    const toolPart = activity?.kind === 'tool' ? activity.part : null;
    const enrich = useToolCallLabelEnrich(toolPart);

    let idleLabel = 'Thinking';
    if (activity?.kind === 'generating') idleLabel = 'Generating';
    if (toolPart) idleLabel = getToolCallLabel(toolPart, 'in_progress', { enrich });
    // Live, but holding for a decision made on a card the popup does not draw.
    if (run?.status === 'awaiting_deferred') idleLabel = 'Waiting for your review';

    return runStatusText({
        reconnect,
        backendRetry: retry && run && retry.runId === run.id ? retry : null,
        idleLabel,
        compact: true,
    });
}

const ITEM_TITLE_ACTION_TYPES = new Set([
    'edit_metadata',
    'edit_item',
    'edit_note',
    'edit_note_batch',
    'create_highlight_annotations',
    'create_note_annotations',
]);

/**
 * The title of what a single pending approval touches — the item's short
 * bibliographic name for the tools that edit one, else whatever the action
 * data names (a note title, a collection). Null while the item resolves.
 */
function useSingleApprovalTitle(approval: PendingApproval | null): string | null {
    const [itemTitle, setItemTitle] = useState<{ actionId: string; title: string | null }>({ actionId: '', title: null });
    const actionId = approval?.actionId ?? null;
    const needsItem = !!approval && ITEM_TITLE_ACTION_TYPES.has(approval.actionType);

    useEffect(() => {
        if (!approval || !actionId || !needsItem) return;
        const data = approval.actionData ?? {};
        const zoteroKey: string | undefined = data.resolved_ref?.zotero_key ?? data.zotero_key;
        const libraryId: number | undefined = data.resolved_ref?.library_id ?? data.library_id;
        const libraryRef: string | undefined = data.resolved_ref?.library_ref ?? data.library_ref;
        if (!zoteroKey || (!libraryId && !libraryRef)) return;
        let cancelled = false;
        void (async () => {
            const resolved = await resolveItemReference({ library_ref: libraryRef, library_id: libraryId, zotero_key: zoteroKey });
            if (resolved.status !== 'found') return;
            const title = await shortItemTitle(resolved.item);
            if (!cancelled) setItemTitle({ actionId, title });
        })();
        return () => { cancelled = true; };
    }, [actionId, needsItem]);

    if (!approval) return null;
    const resolvedTitle = itemTitle.actionId === approval.actionId ? itemTitle.title : null;
    return getActionTitle(approval.actionType, approval.actionData, resolvedTitle, undefined);
}

interface ApprovalControls {
    mode: RunPermissionMode;
    pendingCoveredCount: number;
    onDecide: (approved: boolean) => void;
    onPermissionChange: (mode: RunPermissionMode) => void;
    decideDisabled: boolean;
}

/**
 * The approval card's controls, bound the way the composer binds its own
 * Approve All: one verdict in flight at a time, the note diff preview torn
 * down before the answer goes out, and a full-access grant that answers every
 * covered card at once.
 */
function useApprovalControls(
    source: ChatCardSource,
    runId: string | null,
    approvals: readonly PendingApproval[],
    isReconnecting: boolean,
): ApprovalControls {
    const options = storeOptions(source);
    const policy = useAtomValue(runApprovalPolicyAtom, options);
    const isVerdictInFlight = useAtomValue(approvalVerdictInFlightAtom, options);

    const pendingCoveredCount = useAtomValue(pendingApprovalsCoveredByFullAccessCountAtom, options);
    const mode: RunPermissionMode = isFullAccessGrantedForRun(policy, runId) ? 'full_access' : 'ask';

    const onDecide = useCallback((approved: boolean) => {
        const port = source.port();
        if (approvals.length === 0 || isReconnecting || !port) return;
        // Taken now: an approval arriving while the preview is torn down was
        // not on the card the user answered. Answered in the card's chat.
        answerApprovalsAtClick({ actionIds: approvals.map((approval) => approval.actionId), approved }, undefined, port);
    }, [source, approvals, isReconnecting]);

    const onPermissionChange = useCallback(async (next: RunPermissionMode) => {
        const port = source.port();
        if (!runId || !port) return;
        if (next !== 'full_access') {
            port.set('setRunPermissionMode', { runId, fullAccess: false });
            return;
        }
        // As on the in-stream card: applied once the note preview is gone.
        await setPermissionModeAtClick(runId, true, port);
    }, [source, runId]);

    return {
        mode,
        pendingCoveredCount,
        onDecide,
        onPermissionChange,
        // A verdict sent while the run reconnects would wait for the new socket.
        decideDisabled: isVerdictInFlight || isReconnecting,
    };
}

/** The question card's answers, sent the way the composer panel sends them. */
function useQuestionControls(source: ChatCardSource, question: PendingQuestion | null) {
    const questionId = question?.questionId ?? null;
    const toolcallId = question?.toolcallId ?? null;
    return useCallback((answers: AskUserQuestionAnswer[]) => {
        if (!questionId || !toolcallId) return;
        source.port()?.set('sendAskUserQuestionResponse', { questionId, toolcallId, answers, cancelled: false });
    }, [source, questionId, toolcallId]);
}

/** The credit card's decision, one-shot per confirmation like the composer panel's. */
function useCreditControls(source: ChatCardSource, confirmation: PendingCreditConfirmation | null, isReconnecting: boolean) {
    const [decidedId, setDecidedId] = useState<string | null>(null);
    const confirmationId = confirmation?.confirmationId ?? null;
    const onDecide = useCallback((approved: boolean) => {
        if (!confirmationId || decidedId === confirmationId || isReconnecting) return;
        setDecidedId(confirmationId);
        source.port()?.set('sendCreditConfirmationResponse', { confirmationId, approved });
    }, [source, confirmationId, decidedId, isReconnecting]);
    return { onDecide, decideDisabled: (confirmationId !== null && decidedId === confirmationId) || isReconnecting };
}

/**
 * The fill the chat waits on, as the popup shows it: the tool row's line
 * ("Fill Table: 45 of 150 items complete") as the activity, and the run
 * that parked on it, which reads as running. Null when the chat waits on
 * nothing, or once the fill ended during a live run (the run moves on).
 */
function useJobWait(source: ChatCardSource): { parkedRun: AgentRun | null; statusLine: string } | null {
    const options = storeOptions(source);
    const wait: JobWait | null = useAtomValue(jobWaitAtom, options);
    const calls = useAtomValue(openJobCallsAtom, options);
    const runs = useAtomValue(allRunsAtom, options);
    // Fill progress is the window's, whichever chat started the fill.
    const fills = useAtomValue(chatFillsAtom);
    if (!wait) return null;
    const call = calls.find((candidate) => candidate.tool_call_id === wait.toolCallId);
    const fill = fills.get(wait.jobId);
    const run = runs.find((candidate) => candidate.id === wait.runId) ?? null;
    const parkedRun = call && run && !isRunActive(run) ? run : null;
    if (!parkedRun && (!fill || fill.snapshot.state === 'done')) return null;
    const title = call?.state?.title ?? fill?.snapshot.table.title ?? null;
    const state = call ? jobCallFillState(fill?.snapshot) : fillStateFromSnapshot(fill!.snapshot);
    // A fill runs under `create_table` as well as `fill_table`.
    const toolName = call?.tool_name ?? findToolCallName(run, wait.toolCallId) ?? 'fill_table';
    return { parkedRun, statusLine: tableCallText(tableCallLine(toolName, state, title)) };
}

/**
 * The card of the chat `source` reads while its run goes on, or null when
 * none does. A failed run the client is replacing reads as retrying, and a
 * run parked on the fill the chat waits on reads as running.
 */
export function useLiveRunCard(source: ChatCardSource, base: LiveRunCardBase): LiveRunCard | null {
    const options = storeOptions(source);
    const autoReplacementPendingRunIds = useAtomValue(autoReplacementPendingRunIdsAtom, options);
    const activeRun = useAtomValue(activeRunAtom, options);
    const threadName = useAtomValue(currentThreadNameAtom, options);
    const pendingApprovals = useAtomValue(pendingApprovalsAtom, options);
    const batchApprovals = useAtomValue(pendingBatchApprovalsAtom, options);
    const tableCards = useAtomValue(pendingTableCardsAtom, options);
    const creditConfirmations = useAtomValue(pendingCreditConfirmationsAtom, options);
    const questions = useAtomValue(pendingQuestionsAtom, options);

    // A failed run the client is already replacing is not finished, and its
    // error is about to be undone: the sidebar shows it as retrying, and so
    // does the card.
    const isAutoRetrying = !!activeRun && autoReplacementPendingRunIds.has(activeRun.id);
    const jobWait = useJobWait(source);
    const liveRun = isRunActive(activeRun) || isAutoRetrying ? activeRun : jobWait?.parkedRun ?? null;
    const approvals = useMemo(() => [...pendingApprovals.values()], [pendingApprovals]);
    const batch = batchApprovals.values().next().value ?? null;
    const tableCard = tableCards.values().next().value ?? null;
    const credit = creditConfirmations.values().next().value ?? null;
    const question = questions.values().next().value ?? null;

    // Decision cards stay up while the run's connection is recovered, held
    // back the way the composer's are, and say why.
    // The cards are held at once; the line appears once the reconnect has
    // outlasted a blip.
    const isReconnecting = useAtomValue(isRunReconnectingAtom, options);
    const reconnect = useVisibleReconnect(source.store);
    const statusLine = useRunStatusLine(source, liveRun, reconnect);
    const reconnectingLine = isReconnecting && reconnect
        ? runStatusText({ reconnect, backendRetry: null, idleLabel: '', compact: true })
        : null;
    const liveRunId = liveRun?.id ?? null;
    const onStop = useCallback(() => {
        if (liveRunId) source.stop(liveRunId);
    }, [source, liveRunId]);
    const singleTitle = useSingleApprovalTitle(approvals.length === 1 ? approvals[0] : null);
    const approvalControls = useApprovalControls(source, liveRunId, approvals, isReconnecting);
    const creditControls = useCreditControls(source, credit, isReconnecting);
    const onSubmitQuestion = useQuestionControls(source, question);
    const onSubmitBatch = useBatchApprovalSubmit(batch?.approvalId ?? null, source.port);

    if (!liveRun) return null;

    const signature = approvals.length > 0
        ? `approval:${approvals.map((approval) => approval.actionId).sort().join(',')}`
        : batch ? `batch:${batch.approvalId}`
            : tableCard ? `table:${tableCard.card_id}`
                : credit ? `credit:${credit.confirmationId}`
                    : question ? `question:${question.questionId}`
                        : `running:${liveRun.id}`;
    const cardBase = {
        runId: liveRun.id,
        threadName: threadDisplayName(threadName, liveRun),
        onOpen: base.onOpen,
        onDismiss: () => base.onDismiss(signature),
    };
    const live = (card: RunStatusPopupCard): LiveRunCard => ({ card, signature });

    if (approvals.length > 0) {
        const summary = describePendingApprovals(approvals, singleTitle);
        const plural = summary.count > 1;
        return live({
            ...cardBase,
            kind: 'approval',
            label: summary.label,
            count: summary.count,
            actionType: approvals.length === 1 ? approvals[0].actionType : null,
            permission: summary.confirmOnly
                ? null
                : {
                    mode: approvalControls.mode,
                    pendingCoveredCount: approvalControls.pendingCoveredCount,
                    onChange: approvalControls.onPermissionChange,
                },
            approveLabel: summary.confirmOnly ? (plural ? 'Confirm All' : 'Confirm') : (plural ? 'Approve All' : 'Approve'),
            rejectLabel: plural ? 'Reject All' : 'Reject',
            onDecide: approvalControls.onDecide,
            decideDisabled: approvalControls.decideDisabled,
            reconnectingLine,
        });
    }
    if (batch) {
        return live({ ...cardBase, kind: 'batch', approval: batch, onSubmit: onSubmitBatch, disabled: isReconnecting, onStop });
    }
    if (tableCard) {
        // The card is edited in the sidebar; the popup only points there.
        return live({
            ...cardBase,
            kind: 'running',
            statusLine: tableCard.scope === 'fill' ? 'Review the proposed fill' : 'Review the proposed table',
            needsUser: true,
        });
    }
    if (credit) {
        return live({
            ...cardBase,
            kind: 'credit',
            title: credit.title,
            message: credit.message,
            approveLabel: credit.approveLabel,
            declineLabel: credit.declineLabel,
            onDecide: creditControls.onDecide,
            decideDisabled: creditControls.decideDisabled,
            reconnectingLine,
        });
    }
    if (question) {
        return live({ ...cardBase, kind: 'question', question, onSubmit: onSubmitQuestion, disabled: isReconnecting });
    }
    return live({
        ...cardBase,
        kind: 'running',
        statusLine: isAutoRetrying ? 'Retrying' : jobWait?.statusLine ?? statusLine,
    });
}
