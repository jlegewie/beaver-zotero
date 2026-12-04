import { setAdmission, readAdmission, threadConflictAtom } from "../../src/services/agentRuns/threadAdmission";
import { viewedHistoryRevisionAtom } from '../../src/services/agentRuns/threadAdmission';
import { atom } from "jotai";
import { readerActionContextAtom, currentMessageItemsAtom, clearComposerAtom, currentMessageCollectionsAtom, currentMessageViewsAtom, currentMessageExternalFilesAtom, updateMessageItemsFromZoteroSelectionAtom, updateMessageCollectionsFromZoteroSelectionAtom, updateReaderAttachmentAtom } from "./messageComposition";
import {
    isAtBottomAtom,
    isLibraryTabAtom,
    isWebSearchEnabledAtom,
    removePopupMessagesByTypeAtom,
    userScrolledAtom,
} from "./ui";

import { citationsAtom, citationMapAtom, resetCitationMarkersAtom, mergePageLabelsByAttachmentIdAtom } from "@beaver/agent-core/citations/atoms";
import { runSessionStore } from '../runtime/runSessionStore';
import { maybeShowCitationTipAtom } from "./citationTip";
import { preloadPageLabelsForCitations } from "../utils/pageLabels";
import { getSessionPort } from "../../src/services/agentRuns/runSession";
import { threadService, ZoteroInstanceRef } from "@beaver/agent-core/transport/threadService";
import { getPref } from "../../src/utils/prefs";
import { loadFullItemDataWithAllTypes, currentZoteroInstanceRef } from "../../src/utils/zoteroUtils";
import { isThreadInstanceMismatch } from "../../src/services/threads/threadMatches";
import { getHost } from '@beaver/agent-ui/host';
import { logger } from "@beaver/agent-core/platform/logger";
import { isApiError } from "@beaver/agent-core/types/apiErrors";
import { resetMessageUIStateAtom } from "./messageUIState";
import { checkExternalReferencesAtom, markExternalReferenceImportedAtom } from "./externalReferences";
import { clearExternalReferenceCacheAtom, addExternalReferencesToMappingAtom, externalReferenceMappingAtom } from "@beaver/agent-core/citations/externalReferences";
import { importActionReference } from "../utils/importItemDisplay";
import { ExternalReference } from "@beaver/agent-core/types/externalReferences";
import type { TargetTypeContext } from "../utils/promptVariables";
import { threadRunsAtom, activeRunAtom, currentThreadIdAtom, currentThreadNameAtom, isLoadingThreadAtom, resetRunSelectorCaches } from "@beaver/agent-core/run-state/atoms";
import { loadThreadRuns } from "@beaver/agent-core/run-state/loadThreadRuns";
import { abandonActiveRunLocallyAtom, isWSChatPendingAtom, isWSConnectedAtom, isWSReadyAtom } from "./agentRunAtoms";
import { clearParkedAnswersAtom, syncParkedCardsAtom } from "../../src/services/agentRuns/parkedRuns";
import { confirmLeaveJobWaitAtom, fillLeaveStops, leaveJobWait } from "./jobLeave";
import { AgentRun, isRunActive } from "@beaver/agent-core/agents/types";
import { 
    threadAgentActionsAtom,
    withUnrecordedResults,
    resumeUnrecordedResultsAtom,
    isCreateItemAgentAction, 
    isImportItemAgentAction,
    AgentAction, 
    validateAppliedAgentAction, 
    undoAgentActionAtom,
    clearAllPendingApprovalsAtom,
    resetAgentActionSelectorCaches,
} from "../agents/agentActions";
import { clearAllPendingQuestionsAtom } from "@beaver/agent-core/run-state/pendingQuestions";
import { clearAllPendingCreditConfirmationsAtom } from "@beaver/agent-core/run-state/pendingCreditConfirmations";
import { clearAllPendingBatchApprovalsAtom } from "@beaver/agent-core/run-state/pendingBatchApprovals";
import { clearAllPendingTableCardsAtom } from "@beaver/agent-core/run-state/pendingTableCards";
import { processToolReturnResults } from "../agents/toolResultProcessing";
import { upgradeToolReturn } from "../compat/legacyToolResults";
import { loadItemDataForAgentActions } from "../utils/agentActionUtils";
import { BeaverTemporaryAnnotations } from "../utils/annotationUtils";
import { enrichMessageAttachmentStub } from "../types/attachments/converters";
import { zoteroReferenceKey } from "@beaver/agent-core/types/attachments/apiTypes";
import { resolveItemReference } from "../../src/utils/libraryIdentity";
import { createdItemRef, itemActionExternalId } from "@beaver/agent-core/agents/agentActionTypes";
import type { ZoteroItemReference } from "@beaver/agent-core/types/zotero";

/** Drop the selectors scoped to the previous thread's runs, tool calls and actions. */
function resetThreadSelectorCaches(): void {
    resetRunSelectorCaches();
    resetAgentActionSelectorCaches();
}

/**
 * Stores a run ID that ThreadView should scroll to after a thread finishes loading.
 * Set by the protocol handler hook, cleared by ThreadView after scrolling.
 */
export const pendingScrollToRunAtom = atom<string | null>(null);

/**
 * Normalize a tool_call_id to a common base form for matching.
 *
 * Different model providers use different tool_call_id formats:
 * - Some providers: "functions.edit_note:0" (dots + colon separator)
 * - pydantic-ai modified: "functions_edit_note_0_8929eef7" (underscores + hash suffix)
 *
 * This normalizes both to "functions_edit_note_0" so they can be matched.
 */
function normalizeToolCallId(id: string): string {
    // Replace dots and colons with underscores
    let normalized = id.replace(/[.:]/g, '_');
    // Strip dedup suffix added by sanitize_tool_call_ids (e.g., "_d1", "_d2")
    normalized = normalized.replace(/_d\d+$/, '');
    // Strip trailing hex hash suffix added by pydantic-ai (e.g., "_8929eef7").
    // Only strip if the remaining prefix still contains an underscore,
    // to avoid collapsing unique provider IDs like "call_<hex>" (e.g., Fireworks/Kimi
    // fixed IDs) down to just "call", which would make all IDs in a run identical.
    const stripped = normalized.replace(/_[0-9a-f]{8,}$/i, '');
    if (stripped.includes('_')) {
        normalized = stripped;
    }
    return normalized;
}

/** `run` with the display stubs its legacy item attachments lack filled from loaded items. */
function withAttachmentStubs(run: AgentRun, refToItem: ReadonlyMap<string, Zotero.Item>): AgentRun {
    const attachments = run.user_prompt.attachments;
    if (!attachments) return run;
    let changed = false;
    const enriched = attachments.map((att) => {
        if (att.type !== 'item' && att.type !== 'source') return att;
        const item = refToItem.get(zoteroReferenceKey(att));
        const next = item ? enrichMessageAttachmentStub(att, item) : att;
        if (next !== att) changed = true;
        return next;
    });
    return changed ? { ...run, user_prompt: { ...run.user_prompt, attachments: enriched } } : run;
}

/**
 * Reconcile toolcall_id mismatches between agent actions (from REST API)
 * and tool call parts (from model messages in runs).
 *
 * This is primarily needed for **legacy data** where Kimi raw IDs like
 * "functions.edit_note:0" were stored in agent_actions, while pydantic-ai's
 * sanitize_tool_call_ids rewrote model messages to "functions_edit_note_0_8929eef7".
 *
 * For newer data, the backend generates unique call_<hex> IDs that are consistent
 * between agent_actions and model messages, so no reconciliation is needed.
 * Actions it fixes are copies; the others are returned as they are.
 */
function reconcileToolcallIds(runs: AgentRun[], actions: AgentAction[]): AgentAction[] {
    if (actions.length === 0 || runs.length === 0) return actions;

    // Collect all tool_call_ids from model messages, indexed by normalized form
    const normalizedToFull = new Map<string, string>();
    for (const run of runs) {
        for (const msg of run.model_messages) {
            if (msg.kind === 'response') {
                for (const part of msg.parts) {
                    if (part.part_kind === 'tool-call' && part.tool_call_id) {
                        normalizedToFull.set(normalizeToolCallId(part.tool_call_id), part.tool_call_id);
                    }
                }
            }
        }
    }

    // Fix agent actions whose toolcall_id doesn't match any model message tool_call_id
    const fullIds = new Set(normalizedToFull.values());
    let fixedCount = 0;
    const reconciled = actions.map((action) => {
        if (!action.toolcall_id || fullIds.has(action.toolcall_id)) return action;
        const fullId = normalizedToFull.get(normalizeToolCallId(action.toolcall_id));
        if (!fullId) return action;
        fixedCount++;
        return { ...action, toolcall_id: fullId };
    });
    if (fixedCount > 0) {
        logger(`reconcileToolcallIds: Fixed ${fixedCount} mismatched toolcall_ids`, 1);
    }
    return fixedCount > 0 ? reconciled : actions;
}

// Thread types
import type { ThreadData } from '../../src/services/threads/types';
import type { ScrollAnchor } from '../utils/scrollAnchor';
export type { ThreadData } from '../../src/services/threads/types';

// Thread messages and attachments
// These are defined alongside the run state in the shared core and re-exported
// here so thread consumers can import them from either module.
export { currentThreadIdAtom, currentThreadNameAtom, isLoadingThreadAtom };

/**
 * Where the reader is in each thread, by thread id: the place they scrolled
 * back to, recorded as what they were reading (see `scrollAnchor.ts`) so it
 * survives being shown at another width. A thread with no entry is reopened at
 * its bottom — the reader was following the response when they left it, or has
 * never opened it — and the bottom is recorded by dropping the entry rather
 * than storing a place.
 */
export const threadScrollPositionsAtom = atom<Record<string, ScrollAnchor>>({});

/**
 * The reader's remembered place in the current thread.
 */
export const currentThreadScrollPositionAtom = atom(
    (get) => {
        const threadId = get(currentThreadIdAtom);
        if (!threadId) {
            return undefined;
        }
        const positions = get(threadScrollPositionsAtom);
        return positions[threadId];
    },
    (get, set, anchor: ScrollAnchor | null) => {
        const threadId = get(currentThreadIdAtom);
        if (!threadId) {
            return;
        }
        set(threadScrollPositionsAtom, (prevPositions) => {
            const nextPositions = { ...prevPositions };
            if (anchor === null) {
                delete nextPositions[threadId];
            } else {
                nextPositions[threadId] = anchor;
            }
            return nextPositions;
        });
    }
);

// Atom to store recent threads
export const recentThreadsAtom = atom<ThreadData[]>([]);

/**
 * Ask the user to confirm interrupting the currently streaming run.
 * Returns true if the user confirmed (or there was nothing to confirm).
 */
function confirmInterruptActiveRun(title: string, text: string, confirmLabel: string, window?: Window): boolean {
    // Hosts without a dialogs slice proceed as confirmed.
    return getHost().dialogs?.confirm({ title, text, confirmLabel, window }) ?? true;
}

/**
 * Thread ids whose instance-mismatch warning the user has already confirmed
 * this session — don't re-prompt when switching back and forth.
 */
const confirmedMismatchedThreadIds = new Set<string>();

function confirmOpenMismatchedThread(window?: Window): boolean {
    return getHost().dialogs?.confirm({
        window,
        title: 'Open chat from another Zotero?',
        text: 'This chat was created with a different Zotero account or database. '
            + 'Cited items and links may not work here. Any library changes like '
            + 'editing metadata, adding PDF annotations, or organizing items '
            + 'may not apply or even change the incorrect Zotero items.',
        confirmLabel: 'Open Chat',
    }) ?? true;
}

/** The open chat's run, when it is reconnecting and can be left rather than stopped. */
function leavableRunId(get: (atom: any) => any): string | null {
    return getSessionPort().canLeaveReconnectingRun() ? get(activeRunAtom)?.id ?? null : null;
}

/**
 * Cancel any active run when switching threads.
 * This ensures the WebSocket connection is closed and UI state is consistent.
 *
 * `leaveRunId` names a run that was reconnecting when the user chose to
 * leave, found with `leavableRunId` before any await. It is left instead of
 * stopped: losing the connection is not a Stop, so the server keeps the run
 * (see `AgentService.leaveRun`) and the chat shows how it ended when the user
 * returns.
 */
async function cancelActiveRunIfNeeded(
    get: (atom: any) => any,
    set: (atom: any, value?: any) => void,
    isCurrent = () => true,
    leaveRunId: string | null = null,
    parkRunId: string | null = null,
): Promise<void> {
    const hadActiveWork = get(isWSChatPendingAtom) || get(activeRunAtom);
    const chat = runSessionStore();
    // Navigation revokes socket callbacks, so cleanup must be synchronous and
    // complete even when the connection's close notification is ignored.
    set(abandonActiveRunLocallyAtom);
    chat.set(activeRunAtom, null);
    chat.set(clearParkedAnswersAtom);

    if (parkRunId) {
        // The run is waiting only on cards: it parks, and they stay
        // answerable when the user comes back. Stopped instead if the server
        // refuses.
        const outcome = await getSessionPort().parkRun(parkRunId);
        logger(`cancelActiveRunIfNeeded: Parking run ${parkRunId} before switching threads: ${outcome}`, 1);
        // Leaving released the chat, which refetched thread lists before the
        // run parked: refetch them again so they show the chat as waiting.
        if (outcome === 'ended' || outcome === 'sent') Zotero.Beaver?.threads?.invalidateViews();
        if (!isCurrent()) return;
        chat.set(isWSConnectedAtom, false);
        chat.set(isWSReadyAtom, false);
        return;
    }

    if (leaveRunId && getSessionPort().leaveRun(leaveRunId)) {
        logger(`cancelActiveRunIfNeeded: Leaving run ${leaveRunId} to the server after it lost its connection`, 1);
        chat.set(isWSConnectedAtom, false);
        chat.set(isWSReadyAtom, false);
        return;
    }

    if (hadActiveWork) {
        logger('cancelActiveRunIfNeeded: Canceling active run before switching threads', 1);
        // Cancel the WebSocket connection
        await getSessionPort().cancel();
        if (!isCurrent()) return;
        chat.set(isWSConnectedAtom, false);
        chat.set(isWSReadyAtom, false);
    }
}

/**
 * Counts chat navigations, so work started in one chat can tell it has been
 * left behind.
 */
export const threadNavigationSeqAtom = atom(0);
const threadLoadRequestSeqAtom = atom(0);

/**
 * Atom to create a new thread
 */
export const newThreadAtom = atom(
    null,
    async (
        get,
        set,
        options?: {
            window?: Window;
            skipAutoPopulate?: boolean;
            skipActiveRunConfirm?: boolean;
            /** Keep the composer's text and pills; attachments are still reset. */
            preserveDraft?: boolean;
            /**
             * Attachments the new thread starts with, set in the same update
             * that clears the old ones so the composer never renders empty in
             * between. Load item data before passing items.
             */
            attachments?: TargetTypeContext;
        },
    ): Promise<number | undefined> => {
        // A fill the response waits on goes on in its open table, or stops;
        // with the table closed, the user confirms leaving, or stays. That
        // question replaces the one about stopping the response.
        const asksAboutFill = !options?.skipActiveRunConfirm && !!fillLeaveStops(get);
        if (asksAboutFill && !set(confirmLeaveJobWaitAtom, { leave: 'new_chat', window: options?.window })) return;
        // Show loading state immediately if there's an active run to cancel.
        // Gated on run status, not presence: a run that failed keeps sitting in
        // activeRunAtom, and prompting over it claims Beaver is still working.
        const hasActiveWork = get(isWSChatPendingAtom) || isRunActive(get(activeRunAtom));
        // A reconnecting run is left, and a run waiting only on cards is
        // parked, not stopped, so there is nothing to confirm.
        const leaveRunId = leavableRunId(get);
        const parkRunId = leaveRunId ? null : getSessionPort().parkableRunId();
        if (hasActiveWork) {
            if (!options?.skipActiveRunConfirm && !asksAboutFill && !leaveRunId && !parkRunId && !confirmInterruptActiveRun(
                'Start new chat?',
                'Beaver is still generating a response in this chat. Starting a new chat will stop it.',
                'Start New Chat',
                options?.window,
            )) {
                return;
            }
            set(isLoadingThreadAtom, true);
        }
        // The user has committed to leaving. See threadNavigationSeqAtom.
        const navigation = get(threadNavigationSeqAtom) + 1;
        set(threadNavigationSeqAtom, navigation);
        const isCurrent = () => get(threadNavigationSeqAtom) === navigation;

        try {
            // Before the run stops: a fill left to its open table runs on.
            leaveJobWait();
            // Cancel any active run before switching threads
            await cancelActiveRunIfNeeded(get, set, isCurrent, leaveRunId, parkRunId);
            if (!isCurrent()) return;

            // Clean up any temporary annotations from previous thread
            await BeaverTemporaryAnnotations.cleanupAll().catch(error => {
                logger(`newThreadAtom: Error cleaning up temporary annotations: ${error}`);
            });

            if (!isCurrent()) return;
            const isLibraryTab = get(isLibraryTabAtom);
            const chat = runSessionStore();
            chat.set(currentThreadIdAtom, null);
            chat.set(currentThreadNameAtom, null);

            // Clear agent-based atoms
            chat.set(threadRunsAtom, []);
            chat.set(activeRunAtom, null);
            set(threadAgentActionsAtom, []);
            chat.set(clearAllPendingApprovalsAtom);
            chat.set(clearAllPendingQuestionsAtom);
            chat.set(clearAllPendingCreditConfirmationsAtom);
            chat.set(clearAllPendingBatchApprovalsAtom);
            chat.set(clearAllPendingTableCardsAtom);
            chat.set(clearParkedAnswersAtom);

            set(isWebSearchEnabledAtom, false);

            set(currentMessageItemsAtom, options?.attachments?.items ?? []);
            set(readerActionContextAtom, null);
            set(currentMessageCollectionsAtom, options?.attachments?.collections ?? []);
            set(currentMessageViewsAtom, options?.attachments?.views ?? []);
            set(currentMessageExternalFilesAtom, []);
            set(removePopupMessagesByTypeAtom, ['items_summary']);
            chat.set(citationsAtom, []);
            set(resetCitationMarkersAtom);
            resetThreadSelectorCaches();
            if (!options?.preserveDraft) set(clearComposerAtom);
            set(resetMessageUIStateAtom);
            set(clearExternalReferenceCacheAtom);
            // Update message items from Zotero selection or reader
            if (!options?.skipAutoPopulate) {
                const addSelectedItemsOnNewThread = getPref('addSelectedItemsOnNewThread');
                if (isLibraryTab && addSelectedItemsOnNewThread) {
                    const maxAddAttachmentToMessage = getPref('maxAddAttachmentToMessage');
                    set(updateMessageItemsFromZoteroSelectionAtom, maxAddAttachmentToMessage);
                    set(updateMessageCollectionsFromZoteroSelectionAtom);
                }
                if (!isLibraryTab) {
                    await set(updateReaderAttachmentAtom);
                }
            }
            if (!isCurrent()) return;
            // Reset this renderer’s scroll state. The measured
            // position is reset with the intent: the thread being opened has
            // not been measured yet, and the previous thread's reading would
            // otherwise decide whether the scroll-down button shows.
            set(userScrolledAtom, false);
            set(isAtBottomAtom, true);
            return navigation;
        } finally {
            // A superseding navigation owns its loading state.
            if (isCurrent()) set(isLoadingThreadAtom, false);
        }
    },
);

/**
 * Atom to load a thread
 */
export const loadThreadAtom = atom(
    null,
    async (
        get,
        set,
        { user_id, threadId, threadName, threadIdentity, skipInstanceMismatchConfirm, window, preserveDraft = false, canCommit }: {
            window?: Window;
            user_id: string;
            threadId: string;
            threadName?: string;
            /**
             * The thread's stamped instance identity when the caller already has
             * it (thread-list rows). Omit to have the atom fetch it. Only pass
             * identities from sources that carry the identity fields — a
             * fabricated `{null, null}` reads as unattributed and skips the
             * mismatch confirm.
             */
            threadIdentity?: ZoteroInstanceRef;
            /** Skip the instance-mismatch confirm (headless test drivers). */
            skipInstanceMismatchConfirm?: boolean;
            preserveDraft?: boolean;
            /** Finished-chat navigation stages all state until loading succeeds. */
            canCommit?: () => boolean;
        },
    ): Promise<boolean> => {
        // Confirm before interrupting a run that's actively streaming in the
        // current thread. Status, not presence — see newThreadAtom.
        const hasActiveWork = get(isWSChatPendingAtom) || isRunActive(get(activeRunAtom));
        if (canCommit && (hasActiveWork || !canCommit())) return false;
        // A reconnecting run is left, and a run waiting only on cards is
        // parked, not stopped, so there is nothing to confirm.
        const leaveRunId = leavableRunId(get);
        const parkRunId = leaveRunId ? null : getSessionPort().parkableRunId();
        // A fill the response waits on asks below, in place of this question.
        const leaving = threadId !== get(currentThreadIdAtom);
        const asksAboutFill = leaving && !!fillLeaveStops(get);
        // Asked here, the user has agreed to stop the response, and a fill it
        // starts waiting on meanwhile is not asked about again.
        const askedToStop = hasActiveWork && !asksAboutFill && !leaveRunId && !parkRunId;
        if (askedToStop && !confirmInterruptActiveRun(
            'Switch chat?',
            'Beaver is still generating a response in this chat. Switching chats will stop it.',
            'Switch Chat',
            window,
        )) {
            // A canceled load can't fulfill a pending deep-link scroll target.
            set(pendingScrollToRunAtom, null);
            return false;
        }

        // Preflight can still be cancelled. Keep the committed navigation generation
        // intact so in-flight retries are not abandoned unless a switch is accepted.
        const loadedHistoryRevision = Zotero.Beaver?.presence?.getSnapshot().history[threadId] ?? 0;
        const previousNavigation = get(threadNavigationSeqAtom);
        const request = get(threadLoadRequestSeqAtom) + 1;
        set(threadLoadRequestSeqAtom, request);
        // The new request owns loading presentation, including when it supersedes
        // an ordinary preflight. Finished-chat commands keep the destination usable.
        set(isLoadingThreadAtom, !canCommit);
        const navigation = previousNavigation + 1;
        let committed = false;
        // A replacement preflight may be abandoned. Keep hydrating the displayed
        // navigation until another navigation commits, independently of spinner ownership.
        const isCurrent = () => committed
            ? get(threadNavigationSeqAtom) === navigation
            : get(threadLoadRequestSeqAtom) === request &&
                (!canCommit || canCommit()) && get(threadNavigationSeqAtom) === previousNavigation;
        const liveSet = set;
        // The chat's state is written to the run session's store, the
        // window's own state to `set`.
        const chat = runSessionStore();
        let chatSet = chat.set;
        // Queue writes, including action atoms, while hydration can still fail.
        // No destination state is replaced until the final admission/draft check.
        const staged: Array<() => void> = [];
        if (canCommit) {
            set = ((...args: any[]) => {
                staged.push(() => (liveSet as any)(...args));
            }) as typeof set;
            chatSet = ((...args: any[]) => {
                staged.push(() => (chat.set as any)(...args));
            }) as typeof chatSet;
        }
        // Hydration callbacks can finish after this navigation is superseded.
        const guardedSet = ((...args: any[]) => isCurrent() ? (set as any)(...args) : undefined) as typeof set;

        // Resolve the thread's instance identity (and name, from the same
        // request) BEFORE any thread-state mutation, so a canceled mismatch
        // confirm or a failed identity fetch aborts without side effects.
        const statefulChat = getPref('statefulChat');
        let identity = threadIdentity;
        let resolvedName = threadName ?? null;
        if (identity === undefined && statefulChat) {
            try {
                const thread = await Zotero.Beaver.threads.getThread(threadId);
                if (!isCurrent()) return false;
                identity = {
                    zoteroUserId: thread.zotero_user_id ?? null,
                    zoteroLocalId: thread.zotero_local_id ?? null,
                };
                resolvedName = resolvedName ?? (thread.name || null);
            } catch (error) {
                // Gone from the backend: another device deleted it. Flag it
                // before bailing so this window (and any other in the instance
                // showing it) reads as deleted instead of stale.
                if (isApiError(error) && error.status === 404) {
                    Zotero.Beaver.threads.markThreadDeleted(threadId);
                }
                if (!isCurrent()) return false;
                // An unknown identity must abort rather than degrade to
                // "matching": without it we cannot decide whether applied
                // actions are safe to validate against this library.
                logger(`loadThreadAtom: Failed to fetch thread ${threadId}: ${error}`, 1);
                set(pendingScrollToRunAtom, null);
                if (!canCommit) liveSet(isLoadingThreadAtom, false);
                return false;
            }
        }
        // Legacy non-stateful threads live in this install's local DB — always matching.

        // Mismatched threads keep applied-action status unchanged on load:
        // personal-library refs resolve to *this* install's library, so a miss
        // would look like a user revert and auto-undo would corrupt history.
        const isMismatchedInstance = identity !== undefined
            && isThreadInstanceMismatch(currentZoteroInstanceRef(), identity);

        if (
            isMismatchedInstance
            && !skipInstanceMismatchConfirm
            && !confirmedMismatchedThreadIds.has(threadId)
        ) {
            const confirmed = confirmOpenMismatchedThread(window);
            if (!isCurrent()) return false;
            if (!confirmed) {
                set(pendingScrollToRunAtom, null);
                if (!canCommit) liveSet(isLoadingThreadAtom, false);
                return false;
            }
            confirmedMismatchedThreadIds.add(threadId);
        }

        // Leaving a response that waits on a fill: see newThreadAtom.
        if (isCurrent() && leaving && !askedToStop && !liveSet(confirmLeaveJobWaitAtom, { leave: 'switch_chat', window })) {
            set(pendingScrollToRunAtom, null);
            if (!canCommit) liveSet(isLoadingThreadAtom, false);
            return false;
        }

        if (!isCurrent()) return false;
        if (!canCommit) {
            committed = true;
            set(threadNavigationSeqAtom, navigation);
        }

        let loaded = false;
        try {
            // Before the run stops: a fill left to its open table runs on. A
            // staged navigation ends the wait when it commits the new chat.
            if (leaving && !canCommit) leaveJobWait();
            // Cancel any active run before loading a different thread
            if (!canCommit) await cancelActiveRunIfNeeded(get, set, isCurrent, leaveRunId, parkRunId);
            if (!isCurrent()) return false;
            // Clean up any temporary annotations from previous thread
            if (!canCommit) await BeaverTemporaryAnnotations.cleanupAll().catch(error => {
                logger(`loadThreadAtom: Error cleaning up temporary annotations: ${error}`);
            });

            if (!isCurrent()) return false;
            // Reset this renderer’s scroll state. The measured
            // position is reset with the intent: the thread being opened has
            // not been measured yet, and the previous thread's reading would
            // otherwise decide whether the scroll-down button shows.
            set(userScrolledAtom, false);
            set(isAtBottomAtom, true);
            // Set the current thread ID and name
            if (canCommit) chatSet(activeRunAtom, null);
            chatSet(currentThreadIdAtom, threadId);
            chatSet(currentThreadNameAtom, resolvedName);
            set(clearExternalReferenceCacheAtom);
            if (!preserveDraft) set(isWebSearchEnabledAtom, false);
            set(resetCitationMarkersAtom);

            // Clear all pending approvals/questions when loading a different thread
            chatSet(clearAllPendingApprovalsAtom);
            chatSet(clearAllPendingQuestionsAtom);
            chatSet(clearAllPendingCreditConfirmationsAtom);
            chatSet(clearAllPendingBatchApprovalsAtom);
            chatSet(clearAllPendingTableCardsAtom);
            chatSet(clearParkedAnswersAtom);
            // Legacy non-stateful path: fetch the name from the local DB when
            // not provided (the stateful path already resolved it above).
            const threadNamePromise = !resolvedName && !statefulChat
                ? (async () => {
                    const cached = get(recentThreadsAtom).find(t => t.id === threadId);
                    if (cached?.name) return cached.name;
                    try {
                        const thread = await Zotero.Beaver.db.getThread(user_id, threadId);
                        return thread?.name || null;
                    } catch (error) {
                        logger(`loadThreadAtom: Failed to fetch thread name: ${error}`);
                        return null;
                    }
                })()
                : null;

            // Load agent runs with actions from the backend, and hydrate each
            // tool return as the shared loader walks the runs.
            const {
                tailRunId,
                activity,
                runs: processedRuns,
                citations: citationMetadata,
                agentActions: loadedAgentActions,
            } = await loadThreadRuns(threadId, {
                onToolReturn: async (part, toolCallArgs) => {
                    if (!isCurrent()) return;
                    await processToolReturnResults(part, guardedSet);
                    if (!isCurrent()) return;
                    // Synthesize a hydrated `view` for legacy results that lack
                    // one, so the shared render layer can render old threads
                    // from `metadata.view`.
                    return upgradeToolReturn(part, toolCallArgs);
                },
            });

            if (!isCurrent()) return false;
            if (canCommit && activity.state !== "idle") return false;
            setAdmission(chatSet, threadId, tailRunId, activity);
            chatSet(threadConflictAtom, null);
            // Protocol deep-links can request a run that does not exist in the target thread.
            // Clear the pending scroll target deterministically once thread data is loaded.
            const pendingRunId = get(pendingScrollToRunAtom);
            if (pendingRunId && !processedRuns.some(run => run.id === pendingRunId)) {
                logger(`loadThreadAtom: Pending run ${pendingRunId} not found in thread ${threadId}, clearing target`, 1);
                set(pendingScrollToRunAtom, null);
            }

            if (processedRuns.length > 0) {
                // Load item data for user attachments. Citations no longer
                // need item preloading: they render from backend metadata
                // alone (citation v2).
                const allItemReferences = new Map<string, ZoteroItemReference>();

                // From user attachments in runs (external files, saved searches
                // and built-in views have no Zotero item to preload)
                for (const run of processedRuns) {
                    const attachments = run.user_prompt.attachments || [];
                    attachments
                        .filter(att => att.type !== 'external_file' && att.type !== 'table'
                            && att.type !== 'saved_search' && att.type !== 'special_collection')
                        .filter(att => !!att.zotero_key)
                        .forEach(att => allItemReferences.set(zoteroReferenceKey(att), {
                            library_id: att.library_id,
                            zotero_key: att.zotero_key,
                            library_ref: att.library_ref,
                        }));
                }

                const refToItem = new Map<string, Zotero.Item>();
                const itemsPromises = Array.from(allItemReferences.entries()).map(async ([refKey, ref]) => {
                    const resolved = await resolveItemReference(ref);
                    if (resolved.status !== 'found') return null;
                    refToItem.set(refKey, resolved.item);
                    return resolved.item;
                });
                await Promise.all(itemsPromises);
                if (!isCurrent()) return false;
                const itemsToLoad = Array.from(refToItem.values());

                if (itemsToLoad.length > 0) {
                    await loadFullItemDataWithAllTypes(itemsToLoad);
                    if (!Zotero.Styles.initialized()) {
                        await Zotero.Styles.init();
                    }
                }

                if (!isCurrent()) return false;
                const runs = processedRuns.map((run) => withAttachmentStubs(run, refToItem));

                // Update citation state (synchronous: markers + citation tip)
                chatSet(citationsAtom, citationMetadata);
                set(maybeShowCitationTipAtom);

                // Preload PDF page labels in the background so subsequent
                // renders can resolve page locators to their display labels.
                preloadPageLabelsForCitations(citationMetadata)
                    .then((labelsByAttachmentId) => {
                        if (isCurrent()) set(mergePageLabelsByAttachmentIdAtom, labelsByAttachmentId);
                    })
                    .catch((err) =>
                        logger(`loadThreadAtom: Failed to preload page labels: ${err}`, 1)
                    );

                // Set agent runs. The scoped run selectors are dropped in the
                // same breath: reset any earlier and the old thread's runs, still
                // in the store while this load ran, would populate them again.
                if (canCommit) staged.push(resetThreadSelectorCaches);
                else resetThreadSelectorCaches();
                chatSet(threadRunsAtom, runs);
                // The cards of a run that parked waiting on the user.
                chatSet(syncParkedCardsAtom);

                // Reconcile toolcall_id mismatches between REST API and model messages
                const agent_actions = loadedAgentActions && reconcileToolcallIds(runs, loadedAgentActions);

                // Set agent actions, with any this window applied whose
                // results the server has yet to record
                set(
                    threadAgentActionsAtom,
                    withUnrecordedResults(get, set, agent_actions || [], new Set(runs.map((run) => run.id))),
                );
                set(resumeUnrecordedResultsAtom);

                // Load item data for agent actions
                if (agent_actions && agent_actions.length > 0) {
                    await loadItemDataForAgentActions(agent_actions);
                    if (!isCurrent()) return false;
                }

                // Validate agent actions and undo those verifiably reverted in
                // Zotero. Skip on mismatched-instance threads — misses there are
                // not proof of revert (see isMismatchedInstance above).
                // 'unverifiable' means the reference points at a library this
                // device can't check (group libraryIDs are device-local).
                if (agent_actions && agent_actions.length > 0) {
                    if (isMismatchedInstance) {
                        logger(
                            `loadThreadAtom: skipping applied-action validation for mismatched-instance thread ${threadId}`,
                            1
                        );
                    } else {
                        const validities = await Promise.all(agent_actions.map(async (action: AgentAction) => {
                            const validity = await validateAppliedAgentAction(action);
                            if (!isCurrent()) return validity;
                            if (validity === 'invalid') {
                                logger(`loadThreadAtom: undoing agent action ${action.id} because it is not valid`, 1);
                                set(undoAgentActionAtom, action.id);
                            } else if (validity === 'unverifiable') {
                                logger(`loadThreadAtom: agent action ${action.id} references a library not available on this device; leaving status unchanged`, 1);
                            }
                            return validity;
                        }));
                        if (!isCurrent()) return false;
                        // An applied import names the item it created: map its source to
                        // that item. The library search matches by identifiers and URL,
                        // which an imported PDF link (its item keeps the landing page
                        // as its URL) doesn't share.
                        agent_actions.forEach((action: AgentAction, index: number) => {
                            if (action.status !== 'applied' || validities[index] !== 'valid') return;
                            const sourceId = itemActionExternalId(action);
                            const item = createdItemRef(action);
                            if (sourceId && item) set(markExternalReferenceImportedAtom, sourceId, item);
                        });
                    }
                }
                
                if (!isCurrent()) return false;
                // Check for create_item agent actions and populate external reference cache
                const createItemActions = (agent_actions || []).filter(isCreateItemAgentAction);
                // import_item actions carry no ExternalReference; the mapping is filled
                // from search results, and only references missing from it are derived
                // from the action's own metadata so citation cards can render.
                const mapping = get(externalReferenceMappingAtom);
                const importReferences = (agent_actions || [])
                    .filter(isImportItemAgentAction)
                    .filter((action) => action.proposed_data?.source?.external_id
                        && !mapping[action.proposed_data.source.external_id])
                    .map((action) => importActionReference(action.proposed_data, mapping));
                // Action payloads are derived copies, not source snapshots: they
                // only stand in for ids no search result supplied.
                const createItemReferences = (createItemActions
                    .map((action: AgentAction) => action.proposed_data?.item)
                    .filter(Boolean) as ExternalReference[])
                    .filter((reference) => !reference.source_id || !mapping[reference.source_id]);
                if (createItemReferences.length > 0 || importReferences.length > 0) {
                    logger(`loadThreadAtom: Adding external references from agent actions to mapping`, 1);
                    const references = [...createItemReferences, ...importReferences];
                    set(addExternalReferencesToMappingAtom, references);
                    set(checkExternalReferencesAtom, references);
                }
            } else {
                // No runs found, clear state
                if (canCommit) staged.push(resetThreadSelectorCaches);
                else resetThreadSelectorCaches();
                chatSet(threadRunsAtom, []);
                set(threadAgentActionsAtom, []);
                chatSet(citationsAtom, []);
            }

            // Resolve thread name if fetched asynchronously
            if (threadNamePromise) {
                const fetchedName = await threadNamePromise;
                if (!isCurrent()) return false;
                if (fetchedName) {
                    chatSet(currentThreadNameAtom, fetchedName);
                }
            }
            if (canCommit) {
                const latest = await readAdmission(threadId);
                if (!isCurrent() || latest.activity.state !== 'idle' || latest.tailRunId !== tailRunId) return false;
            }
            loaded = true;
        } catch (error) {
            if (!isCurrent()) return false;
            // Load failed, so any pending deep-link target can no longer be fulfilled.
            set(pendingScrollToRunAtom, null);

            if (!canCommit && isApiError(error) && error.status === 404) {
                logger(`loadThreadAtom: Thread ${threadId} not found, resetting to empty thread state`, 1);
                // See the identity fetch above: a 404 here is a deletion made
                // on another device.
                Zotero.Beaver.threads.markThreadDeleted(threadId);
                chatSet(currentThreadIdAtom, null);
                if (!canCommit) resetThreadSelectorCaches();
                chatSet(threadRunsAtom, []);
                chatSet(activeRunAtom, null);
                set(threadAgentActionsAtom, []);
                chatSet(citationsAtom, []);
            } else {
                console.error('Error loading thread:', error);
            }
        } finally {
            if (!canCommit && get(threadLoadRequestSeqAtom) === request && isCurrent())
                liveSet(isLoadingThreadAtom, false);
        }
        if (!isCurrent()) return false;
        if (canCommit) {
            if (!loaded || !canCommit()) return false;
            committed = true;
            liveSet(threadNavigationSeqAtom, navigation);
            staged.forEach(apply => apply());
            set = liveSet;
            chatSet = chat.set;
            if (!preserveDraft) void BeaverTemporaryAnnotations.cleanupAll().catch(error => {
                logger(`loadThreadAtom: Error cleaning up temporary annotations: ${error}`);
            });
        }
        if (loaded) chatSet(viewedHistoryRevisionAtom, loadedHistoryRevision);
        if (preserveDraft || !loaded) return loaded;
        // Clear sources for now
        set(currentMessageItemsAtom, []);
        set(readerActionContextAtom, null);
        set(currentMessageCollectionsAtom, []);
        set(currentMessageViewsAtom, []);
        set(currentMessageExternalFilesAtom, []);
        set(removePopupMessagesByTypeAtom, ['items_summary']);
        set(clearComposerAtom);
        return loaded;
    },
);
