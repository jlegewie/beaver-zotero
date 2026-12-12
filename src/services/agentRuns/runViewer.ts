/**
 * The windows that view a session, as the session's host reaches them.
 *
 * A session lives in the plugin realm. Window-owned behavior (selected model,
 * dialogs, display enrichment, window-targeted effects) is provided by a
 * viewer that the window registers on attach and revokes on close. A session
 * has any number of viewers, possibly none; the host (`createViewerRunHost`)
 * then falls back to the session's own inputs and drops window effects.
 *
 * A viewer method that writes window state takes a `RunGate`: the write runs
 * only while the run that caused it still owns the chat, exactly as the
 * run's own writes.
 */

import type { Setter } from 'jotai/vanilla';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ModelConfig } from '@beaver/agent-core/types/models';
import type { Citation } from '@beaver/agent-core/types/citations';
import type { ToolCallPart, ToolReturnPart } from '@beaver/agent-core/agents/types';
import type {
    FeatureCreditGrant,
    WSDeferredApprovalRequest,
    WSMissingZoteroDataEvent,
} from '@beaver/agent-core/protocol/agentProtocol';
import type { PendingApproval } from '@beaver/agent-core/run-state/pendingApprovals';
import type { MergeItemsChoices } from '@beaver/agent-core/protocol/duplicates';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import type { PageLabelsByAttachmentId } from '@beaver/agent-core/citations/atoms';
import type { ExternalRefContext } from '../../utils/noteCitationExpand';
import {
    notifyApprovalRequest,
    notifyBatchApproval,
    notifyCreditConfirmation,
    notifyRunComplete,
    notifyUserQuestion,
    type NotificationTarget,
} from '../systemNotifications';
import { undoAppliedActions } from './undoAppliedActions';
import { copyIn } from './copyIn';
import type { UnrecordedResults } from './unrecordedResults';
import type { UnsentNotice } from './unsentMessages';
import { runEffect, type ReaderAnnotationWrite, type RunHost, type RunNotice, type RunWarningInput, type UndoConfirmResult } from './runHost';
import { DETACHED, type Detached } from './windowLifetimes';
import { logger } from '@beaver/agent-core/platform/logger';

/**
 * A scan a run read without OCR, for a reason the user can change: OCR is
 * turned off (`off`) or not in the user's plan (`not_available`).
 */
export interface ScanReadWithoutOcr {
    /** The run that read it; null for a read outside a run. */
    runId: string | null;
    libraryId: number;
    zoteroKey: string;
    reason: 'off' | 'not_available';
    pageCount: number | null;
}

/** Runs `effect` only while the run that asks still owns the chat. */
export type RunGate = (effect: () => void) => void;

export interface RunViewer extends NotificationTarget {
    // --- Window inputs -----------------------------------------------------
    getModel(): ModelConfig | null;
    getUserId(): string | null;
    actionChanges(actionId: string): MergeItemsChoices | undefined;
    /** External-reference mappings of the chat, for operations of its runs. */
    externalReferences(): ExternalRefContext;

    // --- Notices and dialogs -----------------------------------------------
    notify(gate: RunGate, notice: RunNotice): void;
    addWarning(gate: RunGate, warning: RunWarningInput): void;
    reportMissingZoteroData(gate: RunGate, event: WSMissingZoteroDataEvent): void;
    confirmUndo(actions: AgentAction[], tablesChanged: boolean, win?: Window): UndoConfirmResult;
    /** Whether an undo may overwrite the fields the user changed since the action was applied. */
    confirmOverwrite(modifiedFields: string[]): boolean;
    /**
     * A message this window sent was kept unsent for its chat
     * (`InstanceAgentRuns.takeUnsentMessage`): put it back in the message box
     * if the window shows that chat, else show a notice.
     */
    messageNotSent(notice: UnsentNotice): void;

    // --- Window-side effects -----------------------------------------------
    /** Refresh the note diff previews a new approval affects. */
    approvalRequested(event: WSDeferredApprovalRequest): void;
    approvalsRemoved(removed: readonly PendingApproval[]): void;
    approvalsCleared(): void;
    /** Show the note previews of the pending edits of the chat the window shows. */
    showNotePreviews(): void;
    /** Close the window's note diff preview; with `actionIds`, only if it shows an edit of them. */
    dismissDiffPreview(actionIds?: readonly string[]): void;
    /** Create the annotations of `actions` (older per-annotation types) in the window's PDF reader. */
    writeAnnotations(actions: AgentAction[]): Promise<ReaderAnnotationWrite>;
    reloadThread(threadId: string, userId: string): Promise<unknown>;
    dropPromptEditDrafts(gate: RunGate, runIds: readonly string[]): void;
    backendReachable(): void;
    recordFeatureCredit(gate: RunGate, grant: FeatureCreditGrant & { runId: string }): void;
    markHighTokenUsage(gate: RunGate, runId: string): void;
    citationsChanged(gate: RunGate): void;
    preloadPageLabels(citations: Citation[]): Promise<PageLabelsByAttachmentId>;
    mergePageLabels(labels: PageLabelsByAttachmentId): void;
    markExternalReferenceImported(gate: RunGate, externalId: string, ref: ZoteroItemReference): void;
    markExternalReferenceDeleted(gate: RunGate, externalId: string): void;
    cleanupTemporaryAnnotations(logPrefix: string): Promise<void>;
    /** A read of the session found a scan OCR didn't read; the window may offer a fix. */
    scanReadWithoutOcr(scan: ScanReadWithoutOcr): void;

    // --- Display enrichment and once-only window effects --------------------
    enrichToolCall(part: ToolCallPart): Promise<void> | undefined;
    processToolReturn(part: ToolReturnPart, gate: RunGate): Promise<void>;
    upgradeToolReturn(part: ToolReturnPart, toolCallArgs: string | Record<string, any> | null): Promise<ToolReturnPart>;
    /** Load the item data of new agent actions. */
    prepareAgentActions(actions: AgentAction[]): Promise<void>;
    openCreatedTable(tableKey: string, runId: string, toolCallId: string): void;
}

/** The windows a session serves, and what the host needs of the session. */
export interface ViewerTarget {
    /** Viewers of the windows that view the session. */
    viewers(): readonly RunViewer[];
    /** The window that started the session's latest run, while it views the session. */
    origin(): RunViewer | null;
    /** The window whose command the session is handling, while it views the session; dialogs show there. */
    issuer(): RunViewer | null;
    /** Window `windowId`, while it is open. */
    viewer(windowId: string): RunViewer | null;
    /** Owner of the session's library operations. */
    owner(): string | undefined;
    /** The session's chat. */
    threadId(): string | null;
    /** Whether the session is still in its registry. */
    live(): boolean;
    /** The model of the session's latest message, for runs it starts with no window. */
    model(): ModelConfig | null;
    /** Open the session's chat in a window, for a notification clicked while no window shows it. */
    openChat?(): void;
    /** Where results of the session's writes that never reached the server are kept. */
    unrecorded(): UnrecordedResults;
    /**
     * Race a promise `viewer` returned against its window's detach
     * (`WindowLifetimes.race`). Absent when viewers never close (a host without windows).
     */
    untilDetached?<T>(viewer: RunViewer, promise: Promise<T>): Promise<T | Detached>;
}

/**
 * The host of a session. Window inputs come from the primary viewer (the
 * command's issuer, else the run's origin, else any viewer); effects go to
 * every viewer, once-only effects to the origin only. Notifications are
 * decided here once per event, and undos requested by a retry run here,
 * owned by the session.
 */
export function createViewerRunHost(target: ViewerTarget): RunHost {
    const gate = (set: Setter): RunGate => (effect) => runEffect(set, effect);
    const primary = (): RunViewer | null => target.issuer() ?? target.origin() ?? target.viewers()[0] ?? null;
    const each = (effect: (viewer: RunViewer) => void, viewers: readonly (RunViewer | null)[] = target.viewers()): void => {
        for (const viewer of viewers) {
            if (!viewer) continue;
            try {
                effect(viewer);
            } catch (error) {
                logger(`agentRuns: a window failed to apply a run effect: ${error}`, 1);
            }
        }
    };
    /**
     * `viewer`'s result, or `absent` if its window closes first: a closed
     * window's promise never settles, so the session must not wait on it unbounded.
     */
    const fromViewer = async <T>(viewer: RunViewer, result: Promise<T> | T, absent: T): Promise<T> => {
        // Duck-typed: the promise is the window's, not this realm's `Promise`.
        const thenable = !!result && typeof (result as { then?: unknown }).then === 'function';
        if (!target.untilDetached || !thenable) return result;
        const settled = await target.untilDetached(viewer, result as Promise<T>);
        return settled === DETACHED ? absent : settled;
    };
    const all = async (effect: (viewer: RunViewer) => Promise<unknown> | undefined): Promise<void> => {
        await Promise.all(target.viewers().map(async (viewer) => {
            try {
                await fromViewer(viewer, effect(viewer), undefined);
            } catch (error) {
                logger(`agentRuns: a window failed to apply a run effect: ${error}`, 1);
            }
        }));
    };
    /**
     * The notification target, read when a notification is shown and clicked.
     * With no viewer, the main window stands in (notifications fire only while
     * Zotero is in the background) and a click opens the chat there.
     */
    const notificationTarget: NotificationTarget = {
        hostWindow: () => {
            const viewer = primary();
            if (viewer) return viewer.hostWindow();
            try {
                const main = Zotero.getMainWindow?.();
                return main && !main.closed ? main : null;
            } catch {
                return null;
            }
        },
        sidebarVisible: () => primary()?.sidebarVisible() ?? false,
        open: () => {
            if (!primary()) target.openChat?.();
        },
    };
    const notify = (show: (notificationTarget: NotificationTarget) => void): void => {
        if (notificationTarget.hostWindow()) show(notificationTarget);
    };
    const accountUserId = (): string | null => Zotero.Beaver?.account?.getSnapshot().session?.user.id ?? null;
    return {
        getUserId: () => primary()?.getUserId() ?? accountUserId(),
        commandInputs: () => {
            // Read now: by the time they are used the issuing window may show another chat.
            const issuer = primary();
            return {
                model: copyIn(issuer?.getModel()) ?? target.model(),
                userId: issuer?.getUserId() ?? accountUserId(),
                confirmUndo: (actions, tablesChanged, win) => {
                    const asker = primary() ?? (issuer?.hostWindow() ? issuer : null);
                    // `win` is the issuing window's surface; another asker uses its own.
                    return asker?.confirmUndo(actions, tablesChanged, asker === issuer ? win : undefined) ?? 'cancel';
                },
            };
        },
        actionChanges: (actionId) => copyIn(primary()?.actionChanges(actionId)),
        confirmOverwrite: (windowId, modifiedFields) => {
            const viewer = windowId ? target.viewer(windowId) : primary();
            return viewer?.confirmOverwrite(modifiedFields) ?? false;
        },

        notify: (set, notice, windowId) => each(
            (viewer) => viewer.notify(gate(set), { ...notice, threadId: notice.threadId ?? target.threadId() }),
            windowId === undefined ? target.viewers() : [target.viewer(windowId)],
        ),
        addWarning: (set, warning) => each((viewer) => viewer.addWarning(gate(set), warning)),
        scanReadWithoutOcr: (scan) => each((viewer) => viewer.scanReadWithoutOcr(scan)),
        reportMissingZoteroData: (set, event) => each((viewer) => viewer.reportMissingZoteroData(gate(set), event)),
        notifyRunComplete: () => notify((t) => notifyRunComplete(t)),
        notifyCreditConfirmation: (event) => notify((t) => notifyCreditConfirmation(t, event)),
        notifyBatchApproval: (event) => notify((t) => notifyBatchApproval(t, event)),
        notifyUserQuestion: (event) => notify((t) => notifyUserQuestion(t, event)),

        approvalRequested: (event, { silent }) => {
            each((viewer) => viewer.approvalRequested(event));
            // Tell the user when they can't see the approval (e.g. working in another app).
            if (!silent) notify((t) => notifyApprovalRequest(t, event));
        },
        approvalsRemoved: (removed) => each((viewer) => viewer.approvalsRemoved(removed)),
        approvalsCleared: () => each((viewer) => viewer.approvalsCleared()),
        notePreviewReleased: () => each((viewer) => viewer.showNotePreviews()),
        dismissDiffPreview: (actionIds) => each((viewer) => viewer.dismissDiffPreview(actionIds)),
        writeAnnotations: async (windowId, actions) => {
            const viewer = windowId ? target.viewer(windowId) : primary();
            return viewer ? copyIn(await fromViewer(viewer, viewer.writeAnnotations(actions), null)) : null;
        },
        reloadThread: (threadId, userId) => all((viewer) => viewer.reloadThread(threadId, userId)),
        dropPromptEditDrafts: (set, runIds) => each((viewer) => viewer.dropPromptEditDrafts(gate(set), runIds)),
        backendReachable: () => {
            primary()?.backendReachable();
            // Re-send results of applied actions the server has yet to record.
            target.unrecorded().retryNow();
        },
        recordFeatureCredit: (set, grant) => each((viewer) => viewer.recordFeatureCredit(gate(set), grant)),
        markHighTokenUsage: (set, runId) => each((viewer) => viewer.markHighTokenUsage(gate(set), runId)),
        citationsChanged: (set) => each((viewer) => viewer.citationsChanged(gate(set))),
        preloadPageLabels: async (citations) => {
            const viewer = primary();
            return (viewer && await fromViewer(viewer, viewer.preloadPageLabels(citations), {})) ?? {};
        },
        mergePageLabels: (labels) => each((viewer) => viewer.mergePageLabels(labels)),
        markExternalReferenceImported: (set, externalId, ref) =>
            each((viewer) => viewer.markExternalReferenceImported(gate(set), externalId, ref)),
        markExternalReferenceDeleted: (set, externalId) =>
            each((viewer) => viewer.markExternalReferenceDeleted(gate(set), externalId)),
        undoAppliedActions: (actions) => {
            const generation = Zotero.Beaver?.account?.getGeneration();
            return undoAppliedActions(actions, {
                mutation: {
                    owner: target.owner(),
                    assertCurrent: () => {
                        if (!target.live()) throw Object.assign(new Error('Chat closed'), { code: 'operation_cancelled' });
                        if (generation !== Zotero.Beaver?.account?.getGeneration()) {
                            throw Object.assign(new Error('Account changed'), { code: 'account_changed' });
                        }
                    },
                },
                noteContext: () => {
                    const references = copyIn(primary()?.externalReferences());
                    return {
                        threadId: target.threadId(),
                        externalRefs: { ...(references?.externalRefs ?? {}) },
                        externalItemMapping: { ...(references?.externalItemMapping ?? {}) },
                    };
                },
            });
        },
        cleanupTemporaryAnnotations: (logPrefix) => all((viewer) => viewer.cleanupTemporaryAnnotations(logPrefix)),

        // Kept by the instance (even with no window) and shown in every window.
        recordUndeliveredActions: (info, runScope) => void target.unrecorded().record(info, runScope, target.threadId()),

        // Item data is instance-wide, so loading it through one window serves all
        // (also for `prepareAgentActions`).
        enrichToolCall: (part) => {
            const viewer = primary();
            const loading = viewer?.enrichToolCall(part);
            // No promise means nothing to load.
            return viewer && loading ? fromViewer(viewer, loading, undefined) : undefined;
        },
        processToolReturn: (part, set) => all((viewer) => viewer.processToolReturn(part, gate(set))),
        upgradeToolReturn: async (part, toolCallArgs) => {
            const viewer = primary();
            return viewer ? copyIn(await fromViewer(viewer, viewer.upgradeToolReturn(part, toolCallArgs), part)) : part;
        },
        prepareAgentActions: async (actions) => {
            const viewer = primary();
            if (viewer) await fromViewer(viewer, viewer.prepareAgentActions(actions), undefined);
        },
        // Opens a tab in the window that started the run only, never in another.
        openCreatedTable: (tableKey, runId, toolCallId) => target.origin()?.openCreatedTable(tableKey, runId, toolCallId),
    };
}
