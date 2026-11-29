import { setAdmission, readAdmission, threadConflictAtom, isUnsavedFailure, mergeLocalFailures } from "../../src/services/agentRuns/threadAdmission";
import { historyLoadedAtom, historyLoadFailureAtom, viewedHistoryRevisionAtom } from '../../src/services/agentRuns/threadAdmission';
import { atom, type Setter } from "jotai";
import { takeUnsentMessageAtom } from "./unsentMessages";
import { readerActionContextAtom, currentMessageItemsAtom, clearComposerAtom, currentMessageCollectionsAtom, currentMessageViewsAtom, currentMessageExternalFilesAtom, updateMessageItemsFromZoteroSelectionAtom, updateMessageCollectionsFromZoteroSelectionAtom, updateReaderAttachmentAtom } from "./messageComposition";
import {
    isAtBottomAtom,
    isLibraryTabAtom,
    isWebSearchEnabledAtom,
    removePopupMessagesByTypeAtom,
    userScrolledAtom,
} from "./ui";

import { citationsAtom, citationMapAtom, resetCitationMarkersAtom, mergePageLabelsByAttachmentIdAtom, processCitationsAtom } from "@beaver/agent-core/citations/atoms";
import { applyLoadedAgentActionsAtom, beginAgentActionsReadAtom, loadedAgentActionsAtom, undoRevertedAgentActionAtom, type AgentActionsRead } from '../../src/services/agentRuns/chatAgentActions';
import { runSessionStore, sessionStoreOf } from '../runtime/runSessionStore';
import { prepareChatSession, showChatSession, type PendingChatSession } from '../runtime/windowRunSession';
import { maybeShowCitationTipAtom } from "./citationTip";
import { preloadPageLabelsForCitations } from "../utils/pageLabels";
import { threadNavigationSeqAtom, threadNavigationSettledAtom } from './threadNavigation';
import { getSessionPort } from '../../src/services/agentRuns/runSession';
import { threadService, ZoteroInstanceRef } from "@beaver/agent-core/transport/threadService";
import { agentRunService, type ThreadRunsResponse } from "@beaver/agent-core/transport/agentService";
import { getPref } from "../../src/utils/prefs";
import { loadFullItemDataWithAllTypes, currentZoteroInstanceRef } from "../../src/utils/zoteroUtils";
import { isThreadInstanceMismatch } from "../../src/services/threads/threadMatches";
import { getHost } from '@beaver/agent-ui/host';
import { logger } from "@beaver/agent-core/platform/logger";
import { isApiError } from "@beaver/agent-core/types/apiErrors";
import { classifyChatLoadError, type ChatLoadError } from "../../src/services/threads/chatLoadError";
import { resetMessageUIStateAtom } from "./messageUIState";
import { checkExternalReferencesAtom } from "./externalReferences";
import { clearExternalReferenceCacheAtom, addExternalReferencesToMappingAtom, externalReferenceMappingAtom } from "@beaver/agent-core/citations/externalReferences";
import { importActionReference } from "../utils/importItemDisplay";
import { ExternalReference } from "@beaver/agent-core/types/externalReferences";
import { threadRunsAtom, activeRunAtom, currentThreadIdAtom, currentThreadNameAtom, isLoadingThreadAtom, resetRunSelectorCaches } from "@beaver/agent-core/run-state/atoms";
import { loadThreadRuns } from "@beaver/agent-core/run-state/loadThreadRuns";
import { clearParkedAnswersAtom, syncParkedCardsAtom } from "../../src/services/agentRuns/parkedRuns";
import { AgentRun, isRunActive } from "@beaver/agent-core/agents/types";
import { 
    threadAgentActionsAtom,
    resumeUnrecordedResultsAtom,
    isCreateItemAgentAction, 
    isImportItemAgentAction,
    AgentAction, 
    validateAppliedAgentAction, 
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

export { threadNavigationSeqAtom };
const threadLoadRequestSeqAtom = atom(0);

/** The shown chat's history could not be loaded (`historyLoadFailureAtom`, the session's). */
export const shownThreadLoadFailureAtom = atom((get) => {
    const failure = get(historyLoadFailureAtom);
    return failure && failure.threadId === get(currentThreadIdAtom) ? failure : null;
});

/**
 * Whether a chat whose history came back empty still exists. The history
 * request reads a chat the server no longer has as an empty one, so a chat
 * deleted on another device would open as an empty chat; its metadata
 * request answers 404 instead, which records the deletion. Throws when the
 * chat is gone or the request failed: the load failed either way.
 */
async function confirmChatExists(threadId: string): Promise<void> {
    await Zotero.Beaver.threads.getThread(threadId);
}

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
            /** Keep the composer's text and pills; attachments are still reset. */
            preserveDraft?: boolean;
            /** Leave a message kept for a new chat to the caller, which takes it itself. */
            leaveUnsent?: boolean;
        },
    ): Promise<number | undefined> => {
        // A run going in the chat being left goes on in its session.
        const navigation = get(threadNavigationSeqAtom) + 1;
        set(threadNavigationSeqAtom, navigation);
        const isCurrent = () => get(threadNavigationSeqAtom) === navigation;

        try {
            // Clean up any temporary annotations from previous thread
            await BeaverTemporaryAnnotations.cleanupAll().catch(error => {
                logger(`newThreadAtom: Error cleaning up temporary annotations: ${error}`);
            });

            if (!isCurrent()) return;
            const isLibraryTab = get(isLibraryTabAtom);
            // Once the instance shuts down the window starts no new chat.
            if (!showChatSession(null)) return;
            const chat = runSessionStore();
            chat.set(currentThreadIdAtom, null);
            chat.set(currentThreadNameAtom, null);

            // Clear agent-based atoms
            chat.set(threadRunsAtom, []);
            chat.set(activeRunAtom, null);
            chat.set(threadAgentActionsAtom, []);
            chat.set(clearAllPendingApprovalsAtom);
            chat.set(clearAllPendingQuestionsAtom);
            chat.set(clearAllPendingCreditConfirmationsAtom);
            chat.set(clearAllPendingBatchApprovalsAtom);
            chat.set(clearAllPendingTableCardsAtom);
            chat.set(clearParkedAnswersAtom);

            set(isWebSearchEnabledAtom, false);

            set(currentMessageItemsAtom, []);
            set(readerActionContextAtom, null);
            set(currentMessageCollectionsAtom, []);
            set(currentMessageViewsAtom, []);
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
            set(threadNavigationSettledAtom, navigation);
            // A message typed in a new chat that was not sent goes back in the box.
            if (!options?.leaveUnsent) void set(takeUnsentMessageAtom, null);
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
 * Bring the window up to date with what a running chat's session has that the
 * load did not: the window viewed the session only from the load on (or from
 * its commit), so it missed what the session's runs did before. Processes the
 * tool returns of the session's runs that the load did not (external
 * references, item data: a run the load read in progress may have returned
 * more since), and loads the page labels of the session's citations.
 */
async function followSessionRuns(loadedToolReturns: ReadonlySet<string>, set: Setter): Promise<void> {
    const chat = runSessionStore();
    const active = chat.get(activeRunAtom);
    const runs = [...chat.get(threadRunsAtom), ...(active ? [active] : [])];
    const fail = (error: unknown) => logger(`loadThreadAtom: following the chat's running session failed: ${error}`, 1);
    // All of them: a run the load read may have had its citations arrive
    // only after the read. Labels already loaded come from the cache.
    const citations = chat.get(citationsAtom);
    if (citations.length > 0) {
        preloadPageLabelsForCitations(citations)
            .then((labels) => set(mergePageLabelsByAttachmentIdAtom, labels))
            .catch(fail);
    }
    try {
        for (const run of runs) {
            for (const message of run.model_messages) {
                if (message.kind !== 'request') continue;
                for (const part of message.parts) {
                    if (part.part_kind === 'tool-return' && !loadedToolReturns.has(part.tool_call_id)) {
                        await processToolReturnResults(part, set);
                    }
                }
            }
        }
    } catch (error) {
        fail(error);
    }
}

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
            /** Opening a chat from another window stages all state until loading succeeds. */
            canCommit?: () => boolean;
        },
    ): Promise<boolean> => {
        const held: { pending: PendingChatSession | null } = { pending: null };
        /**
         * Whether the instance the load began under still takes runs: once
         * it shuts down, or an update replaces it, the load changes nothing.
         */
        const registry = Zotero.Beaver?.agentRuns;
        const instanceLive = () => Zotero.Beaver?.agentRuns === registry && !registry?.isShutDown();
        const load = async (): Promise<boolean> => {
        if (!instanceLive() || (canCommit && !canCommit())) return false;
        // A run going in the chat being left goes on in its session.
        const leaving = threadId !== get(currentThreadIdAtom);

        // Preflight can still be cancelled. Keep the committed navigation generation
        // intact so in-flight retries are not abandoned unless a switch is accepted.
        const loadedHistoryRevision = Zotero.Beaver?.presence?.getSnapshot().history[threadId] ?? 0;
        const previousNavigation = get(threadNavigationSeqAtom);
        const request = get(threadLoadRequestSeqAtom) + 1;
        set(threadLoadRequestSeqAtom, request);
        // The new request owns loading presentation, including when it supersedes
        // an ordinary preflight. A staged load shows none: the window keeps
        // showing its chat, usable, until the load commits.
        set(isLoadingThreadAtom, !canCommit);
        const navigation = previousNavigation + 1;
        let committed = false;
        // A replacement preflight may be abandoned. Keep hydrating the displayed
        // navigation until another navigation commits, independently of spinner ownership.
        const isCurrent = () => instanceLive() && (committed
            ? get(threadNavigationSeqAtom) === navigation
            : get(threadLoadRequestSeqAtom) === request &&
                (!canCommit || canCommit()) && get(threadNavigationSeqAtom) === previousNavigation);
        const liveSet = set;
        // The chat's state is written to its run session's store, the
        // window's own state to `set`. A staged load prepares the session of
        // the chat it opens and shows it only once loading has succeeded.
        const pending = held.pending = canCommit && leaving ? prepareChatSession(threadId) : null;
        let chat = pending ? sessionStoreOf(pending.port) : runSessionStore();
        let port = pending?.port ?? getSessionPort();
        /**
         * Whether the session already holds this chat (another window shows
         * it, or this one opens it again): its runs that failed or were
         * stopped before the server saved them exist nowhere else, and keep
         * their place, with Retry, in the history the load brings.
         */
        let holdsChat = chat.get(currentThreadIdAtom) === threadId;
        /**
         * Whether the session has had work going since the load began: then
         * it is the authority for the chat, and the load fills in only this
         * window's own state. Checked again at every write, since another
         * window viewing the session can start a run (and even finish it)
         * while this one loads history that predates it.
         */
        let observing = false;
        let writerSeq = port.writerSeq();
        const writeChat = ((...args: any[]) => {
            if (observing || port.isBusy() || port.writerSeq() !== writerSeq) {
                observing = true;
                return undefined;
            }
            return (chat.set as any)(...args);
        }) as typeof chat.set;
        let chatSet = writeChat;
        // Queue writes, including action atoms, while hydration can still fail.
        // No destination state is replaced until the final admission/draft check.
        const staged: Array<() => void> = [];
        if (canCommit) {
            set = ((...args: any[]) => {
                staged.push(() => (liveSet as any)(...args));
            }) as typeof set;
            chatSet = ((...args: any[]) => {
                staged.push(() => (writeChat as any)(...args));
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
                // A 404 (another device deleted it) is recorded by the
                // repository: every window that shows it leaves it.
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

        if (!isCurrent()) return false;
        if (!canCommit) {
            committed = true;
            set(threadNavigationSeqAtom, navigation);
        }

        /**
         * The runs the window shows once the load commits: those it loaded,
         * and the session's (a running chat's live runs, which the load only
         * observes).
         */
        const shownRunIds = (runs: AgentRun[]): Set<string> => {
            const active = chat.get(activeRunAtom);
            return new Set([
                ...runs.map((run) => run.id),
                ...chat.get(threadRunsAtom).map((run) => run.id),
                ...(active ? [active.id] : []),
            ]);
        };
        /**
         * Show the saved runs, keeping the session's unsaved failures of this
         * chat where they sit. An ended active run is shown from the saved
         * history, unless it is such a failure; one still going is the
         * session's (a load that only observes it writes nothing).
         */
        const setLoadedRuns = (runs: AgentRun[]) => {
            const savedIds = new Set(runs.map((run) => run.id));
            chatSet(threadRunsAtom, holdsChat ? (local: AgentRun[]) => mergeLocalFailures(local, runs) : runs);
            chatSet(activeRunAtom, (active: AgentRun | null) =>
                isRunActive(active) || (holdsChat && isUnsavedFailure(active, savedIds)) ? active : null);
        };
        /**
         * The ticket of the load's read of the chat's history, taken as the
         * read begins (`beginAgentActionsRead`): an action the session
         * changed since keeps its copy, and a read that began before the
         * last one shown changes nothing.
         */
        let actionsRead: AgentActionsRead = { read: 0, since: 0 };
        /**
         * Show the loaded actions in the session once the load commits (a
         * staged load does that later, and a result may be recorded or an
         * action changed meanwhile), with the results the server had yet to
         * record.
         */
        const setLoadedActions = (loadedActions: AgentAction[], runs: AgentRun[]) => {
            const apply = () => writeChat(applyLoadedAgentActionsAtom, loadedActions, actionsRead, [...shownRunIds(runs)]);
            if (canCommit) staged.push(apply);
            else apply();
            set(resumeUnrecordedResultsAtom);
        };
        /**
         * The actions the window will show: those `setLoadedActions` wrote,
         * or the session's own while the load only observes it; for a
         * staged load, those it will write as it commits.
         */
        const shownActions = (loadedActions: AgentAction[], runs: AgentRun[]): AgentAction[] =>
            canCommit && !observing
                ? chat.set(loadedAgentActionsAtom, loadedActions, actionsRead, [...shownRunIds(runs)]) as AgentAction[]
                : chat.get(threadAgentActionsAtom) as AgentAction[];
        /** Undo an action found reverted in Zotero, in the session (once the load commits). */
        const undoReverted = (action: AgentAction) => {
            const undo = () => chat.set(undoRevertedAgentActionAtom, action);
            if (canCommit) staged.push(undo);
            else undo();
        };

        /**
         * Load the item data of the actions the window will show (with those
         * of the session's runs the server had no row for yet), and undo
         * those verifiably reverted in Zotero. Skipped on mismatched-instance
         * threads: misses there are not proof of revert (see
         * isMismatchedInstance above). 'unverifiable' means the reference
         * points at a library this device can't check (group libraryIDs are
         * device-local). Returns false once the load is no longer current.
         */
        const checkShownActions = async (shownActions: AgentAction[]): Promise<boolean> => {
            if (shownActions.length === 0) return true;
            await loadItemDataForAgentActions(shownActions);
            if (!isCurrent()) return false;
            if (isMismatchedInstance) {
                logger(`loadThreadAtom: skipping applied-action validation for mismatched-instance thread ${threadId}`, 1);
                return true;
            }
            await Promise.all(shownActions.map(async (action: AgentAction) => {
                const validity = await validateAppliedAgentAction(action);
                if (!isCurrent()) return;
                if (validity === 'invalid') {
                    logger(`loadThreadAtom: undoing agent action ${action.id} because it is not valid`, 1);
                    undoReverted(action);
                } else if (validity === 'unverifiable') {
                    logger(`loadThreadAtom: agent action ${action.id} references a library not available on this device; leaving status unchanged`, 1);
                }
            }));
            return isCurrent();
        };

        let loaded = false;
        /** The tool returns the load processed. */
        const loadedToolReturns = new Set<string>();
        try {
            if (!canCommit) {
                const shown = showChatSession(threadId);
                if (!shown) return false;
                port = shown;
                chat = runSessionStore();
                writerSeq = port.writerSeq();
                holdsChat = chat.get(currentThreadIdAtom) === threadId;
            }
            observing = port.isBusy();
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
            chatSet(currentThreadIdAtom, threadId);
            chatSet(currentThreadNameAtom, resolvedName);
            // What the window and the session show of the chat start over.
            // Opening another chat does that at once, so nothing of the
            // previous chat shows in it; a refresh of the chat shown waits
            // for its history to arrive, so a read that fails leaves the
            // chat, its references and the composer as they were.
            const startOver = () => {
                set(clearExternalReferenceCacheAtom);
                if (!preserveDraft) set(isWebSearchEnabledAtom, false);
                set(resetCitationMarkersAtom);
                // Numbered from the citations the window shows, which are the
                // session's: a load that only observes a running chat writes
                // none, so nothing else would number them in their order.
                set(processCitationsAtom);
                chatSet(clearAllPendingApprovalsAtom);
                chatSet(clearAllPendingQuestionsAtom);
                chatSet(clearAllPendingCreditConfirmationsAtom);
                chatSet(clearAllPendingBatchApprovalsAtom);
                chatSet(clearAllPendingTableCardsAtom);
                chatSet(clearParkedAnswersAtom);
            };
            if (leaving) startOver();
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
            actionsRead = chat.set(beginAgentActionsReadAtom) as AgentActionsRead;
            let history: ThreadRunsResponse | undefined;
            if (!leaving) {
                history = await agentRunService.getThreadRuns(threadId, true);
                if (!isCurrent()) return false;
                startOver();
            }
            const {
                tailRunId,
                activity,
                runs: processedRuns,
                citations: citationMetadata,
                agentActions: loadedAgentActions,
            } = await loadThreadRuns(threadId, {
                history,
                onToolReturn: async (part, toolCallArgs) => {
                    if (!isCurrent()) return;
                    loadedToolReturns.add(part.tool_call_id);
                    await processToolReturnResults(part, guardedSet);
                    if (!isCurrent()) return;
                    // Synthesize a hydrated `view` for legacy results that lack
                    // one, so the shared render layer can render old threads
                    // from `metadata.view`.
                    return upgradeToolReturn(part, toolCallArgs);
                },
            });

            if (!isCurrent()) return false;
            if (processedRuns.length === 0 && !tailRunId && statefulChat) {
                await confirmChatExists(threadId);
                if (!isCurrent()) return false;
            }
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
                setLoadedRuns(runs);
                // The cards of a run that parked waiting on the user.
                chatSet(syncParkedCardsAtom);

                // Reconcile toolcall_id mismatches between REST API and model messages
                const agent_actions = loadedAgentActions && reconcileToolcallIds(runs, loadedAgentActions);

                setLoadedActions(agent_actions || [], runs);

                if (!(await checkShownActions(shownActions(agent_actions || [], runs)))) return false;
                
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
                setLoadedRuns([]);
                setLoadedActions([], []);
                chatSet(citationsAtom, []);
                if (!(await checkShownActions(shownActions([], [])))) return false;
            }

            // Resolve thread name if fetched asynchronously
            if (threadNamePromise) {
                const fetchedName = await threadNamePromise;
                if (!isCurrent()) return false;
                if (fetchedName) {
                    chatSet(currentThreadNameAtom, fetchedName);
                }
            }
            if (canCommit && !observing) {
                const latest = await readAdmission(threadId);
                if (!isCurrent() || latest.tailRunId !== tailRunId) return false;
            }
            loaded = true;
        } catch (error) {
            // Gone from the backend: another device deleted it. Every window
            // that shows it leaves it for a new chat.
            const deleted = isApiError(error) && error.status === 404;
            // Told to the instance only while the one the load began under is live.
            if (deleted && instanceLive()) Zotero.Beaver.threads.markThreadDeleted(threadId);
            if (!isCurrent()) return false;
            // Load failed, so any pending deep-link target can no longer be fulfilled.
            set(pendingScrollToRunAtom, null);

            if (!canCommit && deleted) {
                logger(`loadThreadAtom: Thread ${threadId} not found, resetting to empty thread state`, 1);
                chatSet(currentThreadIdAtom, null);
                resetThreadSelectorCaches();
                chatSet(threadRunsAtom, []);
                chatSet(activeRunAtom, null);
                chatSet(threadAgentActionsAtom, []);
                chatSet(citationsAtom, []);
            } else {
                logger(`loadThreadAtom: Failed to load thread ${threadId}: ${error}`, 1);
                // A chat whose history the session never loaded, and of which
                // it shows nothing: the window says so rather than show an
                // empty chat a message could be sent into. One loaded before
                // (also by another window) stays as it is shown.
                const shownRuns = chat.get(threadRunsAtom).length > 0 || !!chat.get(activeRunAtom);
                if (!canCommit && !observing && !port.isBusy() && !shownRuns && !chat.get(historyLoadedAtom)) {
                    chat.set(historyLoadFailureAtom, {
                        threadId,
                        error: classifyChatLoadError(error),
                        request: { user_id, threadId, threadName, threadIdentity, skipInstanceMismatchConfirm, preserveDraft },
                    });
                }
            }
        } finally {
            if (!canCommit && get(threadLoadRequestSeqAtom) === request && isCurrent())
                liveSet(isLoadingThreadAtom, false);
        }
        if (!isCurrent()) return false;
        if (canCommit) {
            // The chat was deleted while it loaded: the window shows another
            // chat still, so it did not leave the deleted one.
            if (!loaded || !canCommit() || Zotero.Beaver?.presence?.isDeleted(threadId)) return false;
            committed = true;
            liveSet(threadNavigationSeqAtom, navigation);
            pending?.show();
            staged.forEach(apply => apply());
            set = liveSet;
            chatSet = writeChat;
            if (!preserveDraft) void BeaverTemporaryAnnotations.cleanupAll().catch(error => {
                logger(`loadThreadAtom: Error cleaning up temporary annotations: ${error}`);
            });
        }
        // The chat's history is loaded: in every window that shows it.
        if (loaded) {
            if (!chat.get(historyLoadedAtom)) chat.set(historyLoadedAtom, true);
            if (chat.get(historyLoadFailureAtom)) chat.set(historyLoadFailureAtom, null);
        }
        if (loaded && !observing) chatSet(viewedHistoryRevisionAtom, loadedHistoryRevision);
        if (!loaded) {
            // Over, with the message box as it was.
            if (get(threadNavigationSeqAtom) === navigation) set(threadNavigationSettledAtom, navigation);
            return loaded;
        }
        if (!preserveDraft) {
            // Clear sources for now
            set(currentMessageItemsAtom, []);
            set(readerActionContextAtom, null);
            set(currentMessageCollectionsAtom, []);
            set(currentMessageViewsAtom, []);
            set(currentMessageExternalFilesAtom, []);
            set(removePopupMessagesByTypeAtom, ['items_summary']);
            set(clearComposerAtom);
        }
        if (get(threadNavigationSeqAtom) === navigation) set(threadNavigationSettledAtom, navigation);
        // A message typed in this chat that was not sent goes back in its box.
        void set(takeUnsentMessageAtom, threadId);
        if (observing || port.isBusy()) void followSessionRuns(loadedToolReturns, guardedSet);
        return loaded;
        };
        try {
            return await load();
        } finally {
            // A staged load that did not show its chat lets go of its session.
            held.pending?.cancel();
        }
    },
);
