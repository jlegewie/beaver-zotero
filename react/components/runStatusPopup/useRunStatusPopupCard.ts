/**
 * The card the closed-sidebar status popup shows for the open thread, derived
 * from live run state — or from the dev preview when one is set.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { isRunActive } from '@beaver/agent-core/agents/types';
import {
    activeRunAtom,
    currentThreadNameAtom,
    lastRunSummaryAtom,
    resumeChainAtom,
} from '@beaver/agent-core/run-state/atoms';
import { getRunErrorTitle, stripRunErrorTypePrefix } from '@beaver/agent-core/run-state/runErrorCopy';
import { isInterruptedRun } from '@beaver/agent-core/run-state/runResumeHelpers';
import { isUndoable } from '@beaver/agent-core/agents/agentActionTypes';
import { useReattachResolutionView } from '../agentRuns/RunResolutionNotices';
import { REATTACH_CHECKING_SHORT, REATTACH_STILL_RUNNING_SHORT } from '@beaver/agent-core/transport/connectionFailure';
import { useStopRun } from '../../hooks/useStopRun';
import { getSessionPort } from '../../../src/services/agentRuns/runSession';
import { isSidebarVisibleAtom, isThreadListViewAtom } from '../../atoms/ui';
import { store } from '../../store';
import { setAnnotationPanelStateAtom, setToolExpandedAtom } from '../../atoms/messageUIState';
import {
    dismissRunStatusPopupCardAtom,
    runStatusPopupCompletionAtom,
    runStatusPopupDismissedAtom,
    runStatusPopupEnabledAtom,
    runStatusPopupPreviewAtom,
    type RunStatusPopupPreview,
    type RunStatusPopupPreviewCard,
} from '../../atoms/runStatusPopup';
import { eventManager } from '../../events/eventManager';
import { openNoteByKey } from '../../utils/sourceUtils';
import { resolveLibraryRef } from '../../../src/utils/libraryIdentity';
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
import { previewBackgroundCard } from './runStatusStack';
import { unseenLabel } from '../../atoms/runActivity';
import { useLiveRunCard, type ChatCardSource } from './useLiveRunCard';
import {
    MAX_COMPLETED_ARTIFACTS,
    tableReviewLabel,
    threadDisplayName,
    type CompletedCard,
    type RunStatusArtifact,
    type RunStatusPopupCard,
} from './runStatusPopupModel';

const EMPTY_RUN_IDS: string[] = [];

/**
 * Opens Beaver on the thread the card describes, the one the sidebar shows:
 * on the chat itself, not its history, with the message box as the user left
 * it, as another chat's card opens that chat.
 */
export function openShownChat(): void {
    eventManager.dispatch('toggleChat', { forceOpen: true, skipAutoPopulate: true, keepDraft: true });
    store.set(isThreadListViewAtom, false);
}

/**
 * Records a run that finished while the sidebar was closed, so the completed
 * card can report it, and forgets it as soon as the sidebar is open or
 * another run has taken the thread over. A run that parked has not finished:
 * it waits on the user (the stack's waiting card says so) or on a fill, and
 * the resume that continues it finishes the response.
 */
function useCompletionTracking(): void {
    const summary = useAtomValue(lastRunSummaryAtom);
    const isSidebarVisible = useAtomValue(isSidebarVisibleAtom);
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
        // A run whose fill returned within the live wait has finished.
        const ended = !isRunActive(summary) && summary.status !== 'parked';
        if (wasLive && ended && !isSidebarVisible) {
            setCompletion({ runId: summary.id, completedAt: Date.now() });
        }
    }, [summary, isSidebarVisible, setCompletion]);

    useEffect(() => {
        if (isSidebarVisible) setCompletion(null);
    }, [isSidebarVisible, setCompletion]);
}

/** The row's label and title, worded as the sidebar's artifacts list words them. */
function describeArtifact(row: ReviewRow): { label: string; title: string | null } {
    const [first] = row.actions;
    const isInEffect = row.actions.some(isUndoable);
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
    const { counts, checking, importedPdfs } = useCurrentImports(importActions, true);
    // The line under the collapsed import card, as the card works it out.
    const pdfCard = usePdfRecoveryCard(chain[0]?.id, useRecoveryPapers(importActions, importedPdfs, { libraryProspects: true }));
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
 * The shown chat as its card reads it: the window's own store, and the
 * session the window shows at the click.
 */
function useShownChatSource(): ChatCardSource {
    const stop = useStopRun('RunStatusPopup');
    return useMemo(() => ({ port: () => getSessionPort(), stop }), [stop]);
}

function useLiveCard(): RunStatusPopupCard | null {
    useCompletionTracking();

    const enabled = useAtomValue(runStatusPopupEnabledAtom);
    const dismissed = useAtomValue(runStatusPopupDismissedAtom);
    const dismiss = useSetAtom(dismissRunStatusPopupCardAtom);
    const activeRun = useAtomValue(activeRunAtom);
    useDismissalReset(activeRun?.id ?? null);
    const threadName = useAtomValue(currentThreadNameAtom);
    const completion = useAtomValue(runStatusPopupCompletionAtom);
    const setCompletion = useSetAtom(runStatusPopupCompletionAtom);
    const live = useLiveRunCard(useShownChatSource(), { onOpen: openShownChat, onDismiss: dismiss });
    const isLive = live !== null;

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
        openShownChat();
    }, [completedRunId, setPanelState]);
    // The import card keys its expansion by the answer's first run.
    const setToolExpanded = useSetAtom(setToolExpandedAtom);
    const importCardKey = completed.firstRunId;
    // A collapsed card with a PDF tray or library prompt and nothing to decide
    // stays as it is, so that line stays in view.
    const expandImports = completed.expandImports;
    const onReviewImports = useCallback(() => {
        if (importCardKey && expandImports) setToolExpanded({ key: `imports:${importCardKey}`, expanded: true });
        openShownChat();
    }, [importCardKey, expandImports, setToolExpanded]);

    if (!enabled) return null;
    if (live) return dismissed.has(live.signature) ? null : live.card;

    // A failed reattach still being checked is a passing state of its own:
    // closing it keeps the completion record, so the outcome still gets a card.
    const resolving = completion !== null && completed.run?.status === 'error' && resolutionView !== null;
    const signature = resolving ? `resolving:${completion.runId}`
        : completion ? `completed:${completion.runId}` : null;
    if (signature && dismissed.has(signature)) return null;
    const onDismiss = () => {
        if (signature) dismiss(signature);
        if (!resolving) setCompletion(null);
    };

    if (completion && completed.run) {
        const run = completed.run;
        if (resolving) {
            return {
                runId: run.id,
                threadName: threadDisplayName(threadName, run),
                onOpen: openShownChat,
                onDismiss,
                kind: 'running',
                statusLine: resolutionView === 'still_running' ? REATTACH_STILL_RUNNING_SHORT : REATTACH_CHECKING_SHORT,
            };
        }
        const outcome = run.status === 'error' ? 'error' : run.status === 'canceled' ? 'canceled' : 'completed';
        return {
            runId: run.id,
            threadName: threadDisplayName(threadName, run),
            onOpen: openShownChat,
            onDismiss,
            kind: 'completed',
            outcome,
            detail: isInterruptedRun(run)
                ? unseenLabel('interrupted')
                : endedDetail(outcome, run.error?.type),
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

/** A cancellation without an interruption reason is a deliberate stop. */
function endedDetail(outcome: CompletedCard['outcome'], errorType: string | undefined): string {
    if (outcome === 'error') return getRunErrorTitle(errorType);
    return outcome === 'canceled' ? 'Response stopped' : unseenLabel('finished');
}

/** A card built from the dev preview; its decisions only clear the preview. */
function usePreviewCard(preview: RunStatusPopupPreview | null): RunStatusPopupCard | null {
    const setPreview = useSetAtom(runStatusPopupPreviewAtom);
    const [mode, setMode] = useState<RunPermissionMode>('ask');
    const clear = useCallback(() => setPreview(null), [setPreview]);
    useEffect(() => { setMode('ask'); }, [preview]);
    return preview ? previewCard(preview, { clear, mode, setMode }) : null;
}

/**
 * The card a dev preview draws, in front or behind (`previewStack`). Its
 * decisions and its close only call `clear`; its permission menu keeps
 * `mode`.
 */
export function previewCard(
    preview: RunStatusPopupPreviewCard,
    { clear, mode, setMode }: { clear: () => void; mode: RunPermissionMode; setMode: (mode: RunPermissionMode) => void },
): RunStatusPopupCard {
    const base = {
        runId: 'preview-run',
        threadName: preview.threadName ?? 'Summarize Legewie et al. 2024 on neighborhood effects',
        onOpen: openShownChat,
        onDismiss: clear,
    };
    switch (preview.kind) {
        case 'running':
            return { ...base, kind: 'running', statusLine: preview.statusLine ?? 'Reading Smith 2020, p. 5-10' };
        case 'table':
            return { ...base, kind: 'table', label: tableReviewLabel(preview.scope ?? 'create', preview.title ?? 'Methods by paper') };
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
                detail: endedDetail(preview.outcome ?? 'completed', preview.errorType),
                artifacts: (preview.artifacts ?? ['Summary: Smith 2014']).map((title, index) => ({
                    key: `preview-${index}`,
                    actionType: 'create_note',
                    label: 'Created Note',
                    title,
                    open: clear,
                })),
                hiddenArtifactCount: 0,
                changes: preview.changes === undefined ? '2 applied, 1 pending' : preview.changes,
                onReviewChanges: openShownChat,
                imports: preview.imports ?? null,
                onReviewImports: openShownChat,
            };
        case 'background':
            return previewBackgroundCard(preview, base);
    }
}

/** The card to draw, or null when the popup has nothing to say. */
export function useRunStatusPopupCard(): RunStatusPopupCard | null {
    const preview = useAtomValue(runStatusPopupPreviewAtom);
    const live = useLiveCard();
    const previewCard = usePreviewCard(preview);
    return preview ? previewCard : live;
}
