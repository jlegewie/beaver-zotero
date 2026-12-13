/**
 * The card the closed-sidebar status popup shows for the open thread, derived
 * from live run state — or from the dev preview when one is set.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { AgentRun, ToolCallPart } from '@beaver/agent-core/agents/types';
import { isRunActive } from '@beaver/agent-core/agents/types';
import {
    activeRunAtom,
    allRunsAtom,
    currentThreadNameAtom,
    lastRunSummaryAtom,
    resumeChainAtom,
    toolResultsMapAtom,
    wsRetryAtom,
} from '@beaver/agent-core/run-state/atoms';
import { getToolCallLabel, type ToolCallLabelEnrich } from '@beaver/agent-core/run-state/toolLabels';
import { runStatusText } from '@beaver/agent-core/run-state/runStatusCopy';
import { getRunErrorTitle, stripRunErrorTypePrefix } from '@beaver/agent-core/run-state/runErrorCopy';
import { pendingBatchApprovalsAtom } from '@beaver/agent-core/run-state/pendingBatchApprovals';
import { pendingTableCardsAtom } from '@beaver/agent-core/run-state/pendingTableCards';
import {
    pendingCreditConfirmationsAtom,
    type PendingCreditConfirmation,
} from '@beaver/agent-core/run-state/pendingCreditConfirmations';
import { pendingQuestionsAtom, type PendingQuestion } from '@beaver/agent-core/run-state/pendingQuestions';
import type { AskUserQuestionAnswer } from '@beaver/agent-core/protocol/agentProtocol';
import type { PendingApproval } from '@beaver/agent-ui/host';
import { pendingApprovalsAtom } from '../../agents/agentActions';
import { useStopRun } from '../../hooks/useStopRun';
import { useVisibleReconnect } from '../../hooks/useVisibleReconnect';
import { useReattachResolutionView } from '../agentRuns/RunResolutionNotices';
import { REATTACH_CHECKING_SHORT, REATTACH_STILL_RUNNING_SHORT } from '@beaver/agent-core/transport/connectionFailure';
import {
    answerPendingApprovalsAtom,
    approvalVerdictInFlightAtom,
    autoReplacementPendingRunIdsAtom,
    beginApprovalVerdictAtom,
    findToolCallName,
    isRunReconnectingAtom,
    releaseApprovalVerdictAtom,
    sendAskUserQuestionResponseAtom,
    sendCreditConfirmationResponseAtom,
    setRunPermissionModeAtom,
} from '../../atoms/agentRunAtoms';
import {
    getPendingApprovalIdsCoveredByFullAccess,
    isFullAccessGrantedForRun,
    runApprovalPolicyAtom,
} from '../../../src/services/agentRuns/runApprovalPolicy';
import { isSidebarVisibleAtom } from '../../atoms/ui';
import { jobWaitAtom, type JobWait } from '../../../src/services/agentRuns/jobWait';
import { chatFillsAtom } from '@beaver/agent-core/run-state/tableChatFills';
import {
    fillStateFromSnapshot,
    jobCallFillState,
    openJobCallsAtom,
    tableCallLine,
    tableCallText,
} from '@beaver/agent-core/run-state/jobCalls';
import { setAnnotationPanelStateAtom, setToolExpandedAtom } from '../../atoms/messageUIState';
import {
    dismissRunStatusPopupCardAtom,
    runStatusPopupCompletionAtom,
    runStatusPopupDismissedAtom,
    runStatusPopupEnabledAtom,
    runStatusPopupPreviewAtom,
    type RunStatusPopupPreview,
} from '../../atoms/runStatusPopup';
import { eventManager } from '../../events/eventManager';
import { useBatchApprovalSubmit } from '../input/BatchApprovalPanel';
import { resolveToolCallLabelEnrich } from '../../utils/toolCallLabelEnrich';
import { openNoteByKey } from '../../utils/sourceUtils';
import { resolveItemReference, resolveLibraryRef } from '../../../src/utils/libraryIdentity';
import { shortItemTitle } from '../../../src/utils/zoteroUtils';
import { dismissActiveEditNotePreview } from '../../host/zotero/editNotePreviewLifecycle';
import { getActionLabel, getActionTitle } from '../../host/zotero/components/agentActionViewHelpers';
import {
    getChangesCardHeading,
    getOpenNoteTarget,
    getReviewRowKey,
    type ReviewRow,
} from '../../host/zotero/components/reviewChangeRows';
import { useArtifactRows, useChangesRows } from '../../host/zotero/components/reviewChanges/useRunActionRows';
import { useImportActions } from '../../host/zotero/components/importCard/useImportActions';
import { useCurrentImports } from '../../host/zotero/components/importCard/useCurrentImports';
import { importCardHeading } from '../../host/zotero/components/importCard/importCardRows';
import { usePdfRecoveryCard, useRecoveryPapers } from '../../host/zotero/components/pdfRecovery/usePdfRecoveryCard';
import { importCardLine } from '../../host/zotero/components/pdfRecovery/pdfRecoveryCardModel';
import type { RunPermissionMode } from '../ui/buttons/RunPermissionButton';
import {
    deriveRunActivity,
    describePendingApprovals,
    MAX_COMPLETED_ARTIFACTS,
    MAX_STACK_DEPTH,
    threadDisplayName,
    type RunStatusArtifact,
    type RunStatusPopupCard,
} from './runStatusPopupModel';

const EMPTY_RUN_IDS: string[] = [];

/** Opens Beaver on the thread the card describes — today always the open one. */
function openBeaver(): void {
    eventManager.dispatch('toggleChat', { forceOpen: true });
}

/**
 * Records a run that finished while the sidebar was closed, so the completed
 * card can report it, and forgets it as soon as the sidebar is open or
 * another run has taken the thread over. A run that parked while this window
 * waits on its fill has not finished: the resume that continues it does.
 */
function useCompletionTracking(): void {
    const summary = useAtomValue(lastRunSummaryAtom);
    const isSidebarVisible = useAtomValue(isSidebarVisibleAtom);
    const waitedRunId = useAtomValue(jobWaitAtom)?.runId ?? null;
    const setCompletion = useSetAtom(runStatusPopupCompletionAtom);
    const previousRef = useRef(summary);

    useEffect(() => {
        const previous = previousRef.current;
        previousRef.current = summary;
        if (!summary) {
            setCompletion(null);
            return;
        }
        if (previous && previous.id !== summary.id) {
            // Another run replaced the one the card was about, or the thread
            // changed under it. Either way the record is stale.
            setCompletion(null);
        }
        const wasLive = previous?.id === summary.id && isRunActive(previous);
        // A run that parked on the fill this window waits on has not finished;
        // one whose fill returned within the live wait has.
        const parkedOnFill = waitedRunId === summary.id && summary.status === 'parked';
        if (wasLive && !isRunActive(summary) && !isSidebarVisible && !parkedOnFill) {
            setCompletion({ runId: summary.id, completedAt: Date.now() });
        }
    }, [summary, isSidebarVisible, setCompletion, waitedRunId]);

    useEffect(() => {
        if (isSidebarVisible) setCompletion(null);
    }, [isSidebarVisible, setCompletion]);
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

/** The running card's second line: what the run is doing, or the wait it is in. */
function useRunStatusLine(run: AgentRun | null): string {
    const toolResults = useAtomValue(toolResultsMapAtom);
    const retry = useAtomValue(wsRetryAtom);
    const reconnect = useVisibleReconnect();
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
function useApprovalControls(runId: string | null, approvals: readonly PendingApproval[]): ApprovalControls {
    const policy = useAtomValue(runApprovalPolicyAtom);
    const isVerdictInFlight = useAtomValue(approvalVerdictInFlightAtom);
    const isReconnecting = useAtomValue(isRunReconnectingAtom);
    const beginVerdict = useSetAtom(beginApprovalVerdictAtom);
    const releaseVerdict = useSetAtom(releaseApprovalVerdictAtom);
    const answerPendingApprovals = useSetAtom(answerPendingApprovalsAtom);
    const setRunPermissionMode = useSetAtom(setRunPermissionModeAtom);

    const mode: RunPermissionMode = isFullAccessGrantedForRun(policy, runId) ? 'full_access' : 'ask';
    const pendingCoveredCount = useMemo(
        () => getPendingApprovalIdsCoveredByFullAccess(approvals).length,
        [approvals],
    );

    const onDecide = useCallback((approved: boolean) => {
        if (approvals.length === 0 || isReconnecting) return;
        if (!beginVerdict()) return;
        // Taken now: an approval arriving while the preview is torn down was
        // not on the card the user answered.
        const actionIds = approvals.map((approval) => approval.actionId);
        void (async () => {
            try {
                await dismissActiveEditNotePreview();
                answerPendingApprovals({ actionIds, approved });
            } finally {
                releaseVerdict();
            }
        })();
    }, [approvals, isReconnecting, beginVerdict, releaseVerdict, answerPendingApprovals]);

    const onPermissionChange = useCallback(async (next: RunPermissionMode) => {
        if (!runId) return;
        if (next !== 'full_access') {
            setRunPermissionMode({ runId, fullAccess: false });
            return;
        }
        // The grant is applied even when the teardown fails, as on the
        // in-stream card: the user has decided.
        try {
            await dismissActiveEditNotePreview();
        } finally {
            setRunPermissionMode({ runId, fullAccess: true });
        }
    }, [runId, setRunPermissionMode]);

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
function useQuestionControls(question: PendingQuestion | null) {
    const sendResponse = useSetAtom(sendAskUserQuestionResponseAtom);
    const questionId = question?.questionId ?? null;
    const toolcallId = question?.toolcallId ?? null;
    return useCallback((answers: AskUserQuestionAnswer[]) => {
        if (!questionId || !toolcallId) return;
        sendResponse({ questionId, toolcallId, answers, cancelled: false });
    }, [questionId, toolcallId, sendResponse]);
}

/** The credit card's decision, one-shot per confirmation like the composer panel's. */
function useCreditControls(confirmation: PendingCreditConfirmation | null) {
    const sendResponse = useSetAtom(sendCreditConfirmationResponseAtom);
    const isReconnecting = useAtomValue(isRunReconnectingAtom);
    const [decidedId, setDecidedId] = useState<string | null>(null);
    const confirmationId = confirmation?.confirmationId ?? null;
    const onDecide = useCallback((approved: boolean) => {
        if (!confirmationId || decidedId === confirmationId || isReconnecting) return;
        setDecidedId(confirmationId);
        sendResponse({ confirmationId, approved });
    }, [confirmationId, decidedId, isReconnecting, sendResponse]);
    return { onDecide, decideDisabled: (confirmationId !== null && decidedId === confirmationId) || isReconnecting };
}

/** The row's label and title, worded as the sidebar's artifacts list words them. */
function describeArtifact(row: ReviewRow): { label: string; title: string | null } {
    const [first] = row.actions;
    const isInEffect = row.actions.some((action) => action.status === 'applied'
        || (action.status === 'error' && action.result_data != null));
    return {
        label: getActionLabel(row.actionType, first.proposed_data, isInEffect),
        title: getActionTitle(row.actionType, first.proposed_data, null, row.actions),
    };
}

function artifactOpener(row: ReviewRow): (() => void) | undefined {
    const target = getOpenNoteTarget(row);
    if (!target) return undefined;
    return () => {
        const libraryId = resolveLibraryRef(target);
        if (libraryId) void openNoteByKey(libraryId, target.zotero_key);
    };
}

interface CompletedDetails {
    run: AgentRun | null;
    artifacts: RunStatusArtifact[];
    hiddenArtifactCount: number;
    changes: string | null;
    imports: string | null;
    /**
     * Review imports opens the card on its rows, unless nothing waits for a
     * decision and the collapsed card has a line to keep in view (its PDF tray,
     * or the library prompt).
     */
    expandImports: boolean;
    /** The answer's first run, which keys its import card. */
    firstRunId: string | null;
}

/**
 * What a finished answer produced, imported and changed, from the same rows
 * the sidebar's artifacts list, import card and changes card are built from. An answer that
 * was continued spans its whole resume chain, as those surfaces do.
 */
function useCompletedDetails(runId: string | null): CompletedDetails {
    const chain = useAtomValue(useMemo(() => resumeChainAtom(runId ?? ''), [runId]));
    const runIds = useMemo(
        () => (chain.length > 0 ? chain.map((run) => run.id) : EMPTY_RUN_IDS),
        [chain],
    );
    const artifactRows = useArtifactRows(runIds);
    const changesRows = useChangesRows(runIds);
    const importActions = useImportActions(runIds);
    const { counts, checking } = useCurrentImports(importActions);
    // The line under the collapsed import card, as the card works it out.
    const pdfCard = usePdfRecoveryCard(chain[0]?.id, useRecoveryPapers(importActions, { libraryProspects: true }));
    const importLine = importCardLine(pdfCard?.model ?? null, pdfCard?.connectLibrary ?? 0, pdfCard?.linkDisabled);

    return useMemo(() => {
        const run = chain.length > 0 ? chain[chain.length - 1] : null;
        const shown = artifactRows.slice(0, MAX_COMPLETED_ARTIFACTS);
        return {
            run,
            artifacts: shown.map((row) => ({
                key: getReviewRowKey(row),
                actionType: row.actionType,
                ...describeArtifact(row),
                open: artifactOpener(row),
            })),
            hiddenArtifactCount: artifactRows.length - shown.length,
            changes: changesRows.length > 0 ? (getChangesCardHeading(changesRows).trail ?? '') : null,
            imports: importActions.length > 0 ? importCardHeading(counts, { checking }).headline : null,
            expandImports: counts.pending + counts.failed + counts.unconfirmed > 0 || importLine === null,
            firstRunId: chain[0]?.id ?? null,
        };
    }, [chain, artifactRows, changesRows, importActions, importLine, counts, checking]);
}

/**
 * Forgets the cards the user closed once another run takes the thread over:
 * a closed card is closed for its run, and the next run gets its own.
 */
function useDismissalReset(activeRunId: string | null): void {
    const setDismissed = useSetAtom(runStatusPopupDismissedAtom);
    const previousRef = useRef(activeRunId);
    useEffect(() => {
        if (previousRef.current !== activeRunId) {
            previousRef.current = activeRunId;
            setDismissed(new Set());
        }
    }, [activeRunId, setDismissed]);
}

/**
 * The fill this window waits on, as the popup shows it: the tool row's line
 * ("Fill Table: 45 of 150 items complete") as the activity, and the run
 * that parked on it, which reads as running. Null when the window waits on
 * nothing, or once the fill ended during a live run (the run moves on).
 */
function useJobWait(): { parkedRun: AgentRun | null; statusLine: string } | null {
    const wait: JobWait | null = useAtomValue(jobWaitAtom);
    const calls = useAtomValue(openJobCallsAtom);
    const fills = useAtomValue(chatFillsAtom);
    const runs = useAtomValue(allRunsAtom);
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

function useLiveCard(): RunStatusPopupCard | null {
    useCompletionTracking();

    const enabled = useAtomValue(runStatusPopupEnabledAtom);
    const dismissed = useAtomValue(runStatusPopupDismissedAtom);
    const dismiss = useSetAtom(dismissRunStatusPopupCardAtom);
    const autoReplacementPendingRunIds = useAtomValue(autoReplacementPendingRunIdsAtom);
    const activeRun = useAtomValue(activeRunAtom);
    useDismissalReset(activeRun?.id ?? null);
    const threadName = useAtomValue(currentThreadNameAtom);
    const pendingApprovals = useAtomValue(pendingApprovalsAtom);
    const batchApprovals = useAtomValue(pendingBatchApprovalsAtom);
    const tableCards = useAtomValue(pendingTableCardsAtom);
    const creditConfirmations = useAtomValue(pendingCreditConfirmationsAtom);
    const questions = useAtomValue(pendingQuestionsAtom);
    const completion = useAtomValue(runStatusPopupCompletionAtom);
    const setCompletion = useSetAtom(runStatusPopupCompletionAtom);

    // A failed run the client is already replacing is not finished, and its
    // error is about to be undone: the sidebar shows it as retrying, and so
    // does the card.
    const isAutoRetrying = !!activeRun && autoReplacementPendingRunIds.has(activeRun.id);
    // A run parked on the fill this window waits on reads as running.
    const jobWait = useJobWait();
    const isLive = isRunActive(activeRun) || isAutoRetrying || !!jobWait?.parkedRun;
    const liveRun = isRunActive(activeRun) || isAutoRetrying ? activeRun : jobWait?.parkedRun ?? null;
    const approvals = useMemo(() => [...pendingApprovals.values()], [pendingApprovals]);
    const batch = batchApprovals.values().next().value ?? null;
    const tableCard = tableCards.values().next().value ?? null;
    const credit = creditConfirmations.values().next().value ?? null;
    const question = questions.values().next().value ?? null;

    const statusLine = useRunStatusLine(liveRun);
    // Decision cards stay up while the run's connection is recovered, held
    // back the way the composer's are, and say why.
    // The cards are held at once; the line appears once the reconnect has
    // outlasted a blip.
    const isReconnecting = useAtomValue(isRunReconnectingAtom);
    const reconnect = useVisibleReconnect();
    const reconnectingLine = isReconnecting && reconnect
        ? runStatusText({ reconnect, backendRetry: null, idleLabel: '', compact: true })
        : null;
    const onStop = useStopRun('RunStatusPopup');
    const singleTitle = useSingleApprovalTitle(approvals.length === 1 ? approvals[0] : null);
    const approvalControls = useApprovalControls(liveRun?.id ?? null, approvals);
    const creditControls = useCreditControls(credit);
    const onSubmitQuestion = useQuestionControls(question);
    const onSubmitBatch = useBatchApprovalSubmit(batch?.approvalId ?? null);
    const completed = useCompletedDetails(isLive ? null : completion?.runId ?? null);
    // A run whose reattach failed is reported as still being checked, the
    // way the sidebar shows it, rather than as failed.
    const resolutionView = useReattachResolutionView(completion?.runId ?? '', !isLive && completion !== null);
    const setPanelState = useSetAtom(setAnnotationPanelStateAtom);
    // The changes card keys its expansion by the answer's last run, so the
    // card is open by the time the sidebar draws it.
    const completedRunId = completed.run?.id ?? null;
    const onReviewChanges = useCallback(() => {
        if (completedRunId) {
            setPanelState({ key: `${completedRunId}:changes`, updates: { resultsVisible: true } });
        }
        openBeaver();
    }, [completedRunId, setPanelState]);
    // The import card keys its expansion by the answer's first run.
    const setToolExpanded = useSetAtom(setToolExpandedAtom);
    const importCardKey = completed.firstRunId;
    // A collapsed card with a PDF tray or library prompt and nothing to decide
    // stays as it is, so that line stays in view.
    const expandImports = completed.expandImports;
    const onReviewImports = useCallback(() => {
        if (importCardKey && expandImports) setToolExpanded({ key: `imports:${importCardKey}`, expanded: true });
        openBeaver();
    }, [importCardKey, expandImports, setToolExpanded]);

    if (!enabled) return null;

    // What the card is about, so closing it hides exactly that: the working
    // state of this run, this set of approvals, this confirmation. Anything
    // else the run has to say afterwards gets a fresh card.
    // A failed reattach still being checked is a passing state of its own:
    // closing it keeps the completion record, so the outcome still gets a card.
    const resolving = !liveRun && completion !== null
        && completed.run?.status === 'error' && resolutionView !== null;
    const signature = liveRun
        ? approvals.length > 0
            ? `approval:${approvals.map((approval) => approval.actionId).sort().join(',')}`
            : batch ? `batch:${batch.approvalId}`
                : tableCard ? `table:${tableCard.card_id}`
                : credit ? `credit:${credit.confirmationId}`
                    : question ? `question:${question.questionId}`
                        : `running:${liveRun.id}`
        : resolving ? `resolving:${completion.runId}`
            : completion ? `completed:${completion.runId}` : null;
    if (signature && dismissed.has(signature)) return null;
    const onDismiss = () => {
        if (signature) dismiss(signature);
        if (!liveRun && !resolving) setCompletion(null);
    };

    if (liveRun) {
        const base = { runId: liveRun.id, threadName: threadDisplayName(threadName, liveRun), stackDepth: 0, onOpen: openBeaver, onDismiss };
        if (approvals.length > 0) {
            const summary = describePendingApprovals(approvals, singleTitle);
            const plural = summary.count > 1;
            return {
                ...base,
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
            };
        }
        if (batch) {
            return { ...base, kind: 'batch', approval: batch, onSubmit: onSubmitBatch, disabled: isReconnecting, onStop };
        }
        if (tableCard) {
            // The card is edited in the sidebar; the popup only points there.
            return {
                ...base,
                kind: 'running',
                statusLine: tableCard.scope === 'fill' ? 'Review the proposed fill' : 'Review the proposed table',
            };
        }
        if (credit) {
            return {
                ...base,
                kind: 'credit',
                title: credit.title,
                message: credit.message,
                approveLabel: credit.approveLabel,
                declineLabel: credit.declineLabel,
                onDecide: creditControls.onDecide,
                decideDisabled: creditControls.decideDisabled,
                reconnectingLine,
            };
        }
        if (question) {
            return { ...base, kind: 'question', question, onSubmit: onSubmitQuestion, disabled: isReconnecting };
        }
        return {
            ...base,
            kind: 'running',
            statusLine: isAutoRetrying ? 'Retrying' : jobWait?.statusLine ?? statusLine,
        };
    }

    if (completion && completed.run) {
        const run = completed.run;
        if (resolving) {
            return {
                runId: run.id,
                threadName: threadDisplayName(threadName, run),
                stackDepth: 0,
                onOpen: openBeaver,
                onDismiss,
                kind: 'running',
                statusLine: resolutionView === 'still_running' ? REATTACH_STILL_RUNNING_SHORT : REATTACH_CHECKING_SHORT,
            };
        }
        const outcome = run.status === 'error' ? 'error' : run.status === 'canceled' ? 'canceled' : 'completed';
        return {
            runId: run.id,
            threadName: threadDisplayName(threadName, run),
            stackDepth: 0,
            onOpen: openBeaver,
            onDismiss,
            kind: 'completed',
            outcome,
            // The same title the run error display puts on its header.
            detail: outcome === 'error'
                ? getRunErrorTitle(run.error?.type)
                : outcome === 'canceled' ? 'Response was interrupted' : null,
            errorMessage: outcome === 'error'
                ? stripRunErrorTypePrefix(run.error?.message ?? '', run.error?.type)
                : undefined,
            artifacts: completed.artifacts,
            hiddenArtifactCount: completed.hiddenArtifactCount,
            changes: completed.changes,
            onReviewChanges,
            imports: completed.imports,
            onReviewImports,
        };
    }

    return null;
}

/** A card built from the dev preview; its decisions only clear the preview. */
function usePreviewCard(preview: RunStatusPopupPreview | null): RunStatusPopupCard | null {
    const setPreview = useSetAtom(runStatusPopupPreviewAtom);
    const [mode, setMode] = useState<RunPermissionMode>('ask');
    const clear = useCallback(() => setPreview(null), [setPreview]);
    useEffect(() => { setMode('ask'); }, [preview]);

    if (!preview) return null;
    const base = {
        runId: 'preview-run',
        threadName: preview.threadName ?? 'Summarize Legewie et al. 2024 on neighborhood effects',
        stackDepth: Math.min(Math.max(preview.stackDepth ?? 0, 0), MAX_STACK_DEPTH),
        onOpen: openBeaver,
        onDismiss: clear,
    };
    switch (preview.kind) {
        case 'running':
            return { ...base, kind: 'running', statusLine: preview.statusLine ?? 'Reading Smith 2020, p. 5-10' };
        case 'approval': {
            const count = preview.count ?? 1;
            const plural = count > 1;
            return {
                ...base,
                kind: 'approval',
                label: preview.label ?? 'Edit · Smith 2014',
                count,
                actionType: count === 1 ? preview.actionType ?? 'edit_metadata' : null,
                permission: preview.showPermissionMenu === false
                    ? null
                    : { mode, pendingCoveredCount: count, onChange: setMode },
                approveLabel: preview.approveLabel ?? (plural ? 'Approve All' : 'Approve'),
                rejectLabel: preview.rejectLabel ?? (plural ? 'Reject All' : 'Reject'),
                onDecide: clear,
                decideDisabled: false,
            };
        }
        case 'credit':
            return {
                ...base,
                kind: 'credit',
                title: preview.title ?? 'Continue past 50 credits?',
                message: preview.message ?? 'This response has used 50 credits. Continuing may use up to 30 more.',
                approveLabel: preview.approveLabel ?? 'Continue',
                declineLabel: preview.declineLabel ?? 'Wrap up',
                onDecide: clear,
                decideDisabled: false,
            };
        case 'batch':
            return {
                ...base,
                kind: 'batch',
                approval: {
                    approvalId: 'preview-batch',
                    runId: 'preview-run',
                    toolcallId: 'preview-toolcall',
                    batchId: 'preview-batch',
                    title: preview.title ?? 'Summarize each paper into a note',
                    scopePrimary: preview.scopePrimary ?? '568 items',
                    scopeSecondary: preview.scopeSecondary ?? 'in Methods and its subcollections',
                    message: preview.message ?? 'Write one note per item covering its question, method, and main findings.',
                    destructiveWarning: preview.destructiveWarning ?? '',
                    costWarning: preview.costWarning ?? '',
                    creditChip: preview.creditChip ?? '',
                    creditTooltip: preview.creditTooltip ?? '',
                    defaultMode: 'ask_each_time',
                    approveLabel: 'Start batch',
                    declineLabel: 'Cancel',
                    declineWithInstructionsLabel: 'Cancel and send instructions',
                    userInstructionsPrefill: preview.userInstructionsPrefill ?? '',
                    readOnly: preview.readOnly ?? false,
                    timeoutSeconds: 300,
                },
                onSubmit: clear,
            };
        case 'question':
            return {
                ...base,
                kind: 'question',
                question: {
                    questionId: 'preview-question',
                    toolcallId: 'preview-toolcall',
                    title: preview.title ?? 'Scope',
                    questions: [{
                        id: 'q0',
                        header: 'Time range',
                        question: 'Which years should the literature review cover?',
                        options: [
                            { id: 'q0-o1', label: 'Last 5 years', description: 'Recent work only' },
                            { id: 'q0-o2', label: 'Last 20 years' },
                            { id: 'q0-o3', label: 'Everything' },
                        ],
                        allow_custom: true,
                    }],
                },
                onSubmit: clear,
            };
        case 'completed':
            return {
                ...base,
                kind: 'completed',
                outcome: preview.outcome ?? 'completed',
                detail: preview.outcome === 'error'
                    ? getRunErrorTitle(preview.errorType)
                    : preview.outcome === 'canceled' ? 'Response was interrupted' : null,
                artifacts: (preview.artifacts ?? ['Summary: Smith 2014']).map((title, index) => ({
                    key: `preview-${index}`,
                    actionType: 'create_note',
                    label: 'Created Note',
                    title,
                    open: clear,
                })),
                hiddenArtifactCount: 0,
                changes: preview.changes === undefined ? '2 applied, 1 pending' : preview.changes,
                onReviewChanges: openBeaver,
                imports: preview.imports ?? null,
                onReviewImports: openBeaver,
            };
    }
}

/** The card to draw, or null when the popup has nothing to say. */
export function useRunStatusPopupCard(): RunStatusPopupCard | null {
    const preview = useAtomValue(runStatusPopupPreviewAtom);
    const live = useLiveCard();
    const previewCard = usePreviewCard(preview);
    return preview ? previewCard : live;
}
