import { setAdmission, readAdmission, threadConflictAtom, isUnsavedFailure, mergeLocalFailures } from "../../src/services/agentRuns/threadAdmission";
import { historyLoadedAtom, historyLoadFailureAtom, viewedHistoryRevisionAtom } from '../../src/services/agentRuns/threadAdmission';
import { atom, type Setter } from "jotai";
import type { ChatDraft } from "../../src/services/threads/chatDrafts";
import { chatDraftsAtom } from "./threadList";
import { parkComposer, prepareDraft, replyDraft, restoreChatDraftAtom } from "./chatDrafts";
import { takeUnsentMessageAtom } from "./unsentMessages";
import { draftProjectIdAtom, canLeaveComposer, composerDraftAtom, hasComposerDraftAtom, readerActionContextAtom, currentMessageItemsAtom, clearComposerAtom, currentMessageCollectionsAtom, currentMessageViewsAtom, currentMessageExternalFilesAtom, currentMessageQuotesAtom, updateMessageItemsFromZoteroSelectionAtom, updateMessageCollectionsFromZoteroSelectionAtom, updateReaderAttachmentAtom } from "./messageComposition";
import {
    isAtBottomAtom,
    isLibraryTabAtom,
    isThreadListViewAtom,
    isWebSearchEnabledAtom,
    removePopupMessagesByTypeAtom,
    userScrolledAtom,
} from "./ui";

import { citationsAtom, citationMapAtom, resetCitationMarkersAtom, mergePageLabelsByAttachmentIdAtom, processCitationsAtom } from "@beaver/agent-core/citations/atoms";
import { applyLoadedAgentActionsAtom, beginAgentActionsReadAtom, historyReadSupersededAtom, loadedAgentActionsAtom, undoRevertedAgentActionAtom, type AgentActionsRead } from '../../src/services/agentRuns/chatAgentActions';
import { runSessionStore, sessionStoreOf } from '../runtime/runSessionStore';
import { prepareChatSession, showChatSession, type PendingChatSession } from '../runtime/windowRunSession';
import { maybeShowCitationTipAtom } from "./citationTip";
import { addPopupMessageAtom } from "../utils/popupMessageUtils";
import { preloadPageLabelsForCitations } from "../utils/pageLabels";
import { threadNavigationSeqAtom, threadNavigationSettledAtom } from './threadNavigation';
import { getSessionPort, tryGetSessionPort } from '../../src/services/agentRuns/runSession';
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
import { checkExternalReferencesAtom, markExternalReferenceImportedAtom } from "./externalReferences";
import { clearExternalReferenceCacheAtom, addExternalReferencesToMappingAtom, externalReferenceMappingAtom } from "@beaver/agent-core/citations/externalReferences";
import { importActionReference } from "../utils/importItemDisplay";
import { ExternalReference } from "@beaver/agent-core/types/externalReferences";
import type { TargetTypeContext } from "../utils/promptVariables";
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
import { isSharedAttachment, zoteroReferenceKey } from "@beaver/agent-core/types/attachments/apiTypes";
import { resolveItemReference } from "../../src/utils/libraryIdentity";
import { createdItemRef, itemActionExternalId } from "@beaver/agent-core/agents/agentActionTypes";
import type { ZoteroItemReference } from "@beaver/agent-core/types/zotero";

/** Drop the selectors scoped to the previous thread's runs, tool calls and actions. */
export function resetThreadSelectorCaches(): void {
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

const threadLoadRequestSeqAtom = atom(0);
// A refused New chat can supersede a request without replacing the displayed history.
const loadingRequestAtom = atom(0);

/** The session's `historyLoadFailureAtom`, when it is for the chat this window shows. */
export const shownThreadLoadFailureAtom = atom((get) => {
    const failure = get(historyLoadFailureAtom);
    return failure && failure.threadId === get(currentThreadIdAtom) ? failure : null;
});

/**
 * Confirm that a chat whose history came back empty still exists: the history
 * request returns an empty history for a deleted chat, while the metadata
 * request answers 404 and records the deletion. Throws when the chat is gone
 * or the request failed.
 */
async function confirmChatExists(threadId: string): Promise<void> {
    await Zotero.Beaver.threads.getThread(threadId);
}

/** Say that a chat the user tried to open is gone. Closes the chat list, which covers notices. */
const notifyChatGoneAtom = atom(null, (_get, set) => {
    set(isThreadListViewAtom, false);
    set(addPopupMessageAtom, {
        id: 'chat-gone',
        type: 'warning',
        title: 'Chat Not Available',
        text: 'This chat no longer exists. It may have been deleted.',
    });
});

/**
 * Atom to create a new thread
 */
export const newThreadAtom = atom(
    null,
    async (
        get,
        set,
        options?: {
            /** The initiating window, or null for a headless request. */
            window?: Window | null;
            projectId?: string;
            skipAutoPopulate?: boolean;
            /** Resume a saved first message in a new chat. */
            resumeDraft?: ChatDraft;
            /** Keep the composer's text and pills; attachments are still reset. */
            preserveDraft?: boolean;
            /** Don't take a message kept for a new chat; the caller takes it. */
            leaveUnsent?: boolean;
            /**
             * Attachments the new thread starts with, set in the same update
             * that clears the old ones so the composer never renders empty in
             * between. Load item data before passing items.
             */
            attachments?: TargetTypeContext;
        },
    ): Promise<number | undefined> => {
        const canLeave = () => options?.preserveDraft || canLeaveComposer(get, options?.window);
        if (!canLeave()) return;
        const resume = options?.resumeDraft;
        const resumable = () => !resume || (resume.threadId === null && get(chatDraftsAtom).some(r => r.id === resume.id && !r.threadId));
        if (!resumable()) return;

        // Leave an already displayed chat free to finish loading until this
        // request has finished preparing and can actually replace it.
        const previous = get(threadNavigationSeqAtom);
        const request = get(threadLoadRequestSeqAtom) + 1;
        set(threadLoadRequestSeqAtom, request);
        const isPending = () => previous === get(threadNavigationSeqAtom) && request === get(threadLoadRequestSeqAtom);
        try {
            const restored = resume && await prepareDraft(resume);
            if (resume && !restored) return;
            if (!isPending()) return;
            await BeaverTemporaryAnnotations.cleanupAll().catch(error => {
                logger(`newThreadAtom: Error cleaning up temporary annotations: ${error}`);
            });
            if (!isPending() || !canLeave() || !resumable()) return;

            const canResume = () => isPending() && resumable();
            if (!options?.preserveDraft && !await parkComposer(get, set, options?.window, canResume)) return;
            if (!canResume()) return;
            const navigation = previous + 1;
            set(threadNavigationSeqAtom, navigation);
            const isLibraryTab = get(isLibraryTabAtom);
            // False once the instance has shut down.
            if (!showChatSession(null)) return;
            if (resume && !Zotero.Beaver.db.chatDrafts.take(resume)) return;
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
            else set(currentMessageQuotesAtom, []);
            if (options?.projectId) set(draftProjectIdAtom, options.projectId);
            set(resetMessageUIStateAtom);
            set(clearExternalReferenceCacheAtom);
            // Update message items from Zotero selection or reader
            if (resume && restored) {
                set(restoreChatDraftAtom, restored);
            } else if (!options?.skipAutoPopulate) {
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
            if (get(threadNavigationSeqAtom) !== navigation) return;
            set(threadNavigationSettledAtom, navigation);
            // Restore an unsent message typed in a new chat.
            if (!resume && !options?.leaveUnsent) void set(takeUnsentMessageAtom, null);
            // Reset this renderer’s scroll state. The measured
            // position is reset with the intent: the thread being opened has
            // not been measured yet, and the previous thread's reading would
            // otherwise decide whether the scroll-down button shows.
            set(userScrolledAtom, false);
            set(isAtBottomAtom, true);
            return navigation;
        } finally {
            // A superseding navigation owns its loading state.
            if (get(threadLoadRequestSeqAtom) === request && (get(threadNavigationSeqAtom) !== previous ||
                previous === get(threadNavigationSettledAtom))) set(isLoadingThreadAtom, false);
        }
    },
);

/**
 * Catch the window up on a running session's work from before the window
 * viewed it: process tool returns the load did not (a run read in progress may
 * have returned more since), and load page labels for the session's citations.
 */
async function followSessionRuns(loadedToolReturns: ReadonlySet<string>, set: Setter): Promise<void> {
    const chat = runSessionStore();
    const active = chat.get(activeRunAtom);
    const runs = [...chat.get(threadRunsAtom), ...(active ? [active] : [])];
    const fail = (error: unknown) => logger(`loadThreadAtom: following the chat's running session failed: ${error}`, 1);
    // All citations: some may have arrived after the load's read. Labels
    // already loaded come from the cache.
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
 * Atom to load a thread. Opening a chat that turns out to be deleted returns
 * false and tells the user, so callers need no notice of their own.
 */
export const loadThreadAtom = atom(
    null,
    async (
        get,
        set,
        { user_id, threadId, threadName, threadIdentity, skipInstanceMismatchConfirm, window, preserveDraft = false, canCommit: externalGuard, onIdentityError }: {
            /** The initiating window, or null for a headless request. */
            window?: Window | null;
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
            /** A failed identity lookup leaves the current chat in place. */
            onIdentityError?: () => void;
            /** Stage all state until loading succeeds (opening a chat from another window). */
            canCommit?: () => boolean;
        },
    ): Promise<boolean> => {
        const held: { pending: PendingChatSession | null } = { pending: null };
        const liveSet = set;
        /** A deletion still reaches other windows if only this renderer closed. */
        const registry = Zotero.Beaver?.agentRuns;
        const instanceLive = () => Zotero.Beaver?.agentRuns === registry && !registry?.isShutDown();
        const windowLive = () => !!tryGetSessionPort() && instanceLive();
        if (!windowLive() || (externalGuard && !externalGuard())) return false;
        // A run in the chat being left continues in its session.
        const leaving = threadId !== get(currentThreadIdAtom);
        if (leaving && !preserveDraft && !canLeaveComposer(get, window)) return false;
        const retrying = !leaving && !!get(shownThreadLoadFailureAtom);

        // Keep a draft bound to its source session until the destination
        // loads. Another window may already have an editable view of it.
        const hasDraft = () => get(hasComposerDraftAtom) || !!get(readerActionContextAtom);
        const reportSwitchFailure = () => {
            if (leaving && hasDraft() && window && !window.closed) {
                window.alert("Couldn't open that chat. Your draft is safe. Please try again.");
            }
        };
        /** The instance knows the chat is deleted; a 404 during this load records it. */
        const chatGone = () => !!Zotero.Beaver?.presence?.isDeleted(threadId);
        const draft = leaving && !externalGuard && hasDraft() ? get(composerDraftAtom) : null;
        const canCommit = externalGuard ?? (draft && (() => get(composerDraftAtom) === draft));

        // Preflight can still be cancelled. Keep the committed navigation generation
        // intact so in-flight retries are not abandoned unless a switch is accepted.
        const loadedHistoryRevision = Zotero.Beaver?.presence?.getSnapshot().history[threadId] ?? 0;
        const previousNavigation = get(threadNavigationSeqAtom);
        const request = get(threadLoadRequestSeqAtom) + 1;
        set(threadLoadRequestSeqAtom, request);
        // The new request owns loading presentation, including when it supersedes
        // an ordinary preflight. External requests keep the window usable.
        set(loadingRequestAtom, request);
        set(isLoadingThreadAtom, !externalGuard);
        const load = async (): Promise<boolean> => {
        const navigation = previousNavigation + 1;
        let committed = false;
        // A replacement preflight may be abandoned. Keep hydrating the displayed
        // navigation until another navigation commits, independently of spinner ownership.
        const isCurrent = () => windowLive() && (committed
            ? get(threadNavigationSeqAtom) === navigation
            : get(threadLoadRequestSeqAtom) === request &&
                (!canCommit || canCommit()) && get(threadNavigationSeqAtom) === previousNavigation);
        // Chat state goes to the run session's store, window state to `set`. A
        // staged load prepares the chat's session and shows it only on success.
        const pending = held.pending = canCommit && leaving ? prepareChatSession(threadId) : null;
        let chat = pending ? sessionStoreOf(pending.port) : runSessionStore();
        let port = pending?.port ?? getSessionPort();
        /**
         * The session already holds this chat. Its runs that failed or stopped
         * before the server saved them exist nowhere else, so they keep their
         * place, with Retry, in the loaded history.
         */
        let holdsChat = chat.get(currentThreadIdAtom) === threadId;
        // Runs, cards and admission share the read order of their agent actions.
        let actionsRead: AgentActionsRead = { read: 0, since: 0 };
        /**
         * The session has had work since the load began, so it is the
         * authority for the chat and the load fills in only window state.
         * Rechecked at every write: another window can start (and finish) a
         * run while this one loads older history.
         */
        let observing = false;
        let writerSeq = port.writerSeq();
        const writeChat = ((...args: any[]) => {
            if (observing || port.isBusy() || port.writerSeq() !== writerSeq ||
                (actionsRead.read > 0 && chat.set(historyReadSupersededAtom, actionsRead))) {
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
                // The repository records a 404 as a deletion; every window
                // showing the chat leaves it.
                if (!isCurrent()) return false;
                // An unknown identity must abort rather than degrade to
                // "matching": without it we cannot decide whether applied
                // actions are safe to validate against this library.
                if (onIdentityError) onIdentityError();
                else if (!chatGone()) reportSwitchFailure();
                logger(`loadThreadAtom: Failed to fetch thread ${threadId}: ${error}`, 1);
                liveSet(pendingScrollToRunAtom, null);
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
            const confirmed = confirmOpenMismatchedThread(window ?? undefined);
            if (!isCurrent()) return false;
            if (!confirmed) {
                liveSet(pendingScrollToRunAtom, null);
                return false;
            }
            confirmedMismatchedThreadIds.add(threadId);
        }

        if (!isCurrent()) return false;
        if (!canCommit) {
            // A refused send may have restored a draft during the identity lookup.
            if (leaving && hasDraft()) {
                liveSet(pendingScrollToRunAtom, null);
                return false;
            }
            committed = true;
            set(threadNavigationSeqAtom, navigation);
        }

        /**
         * The runs whose actions the load keeps: those it loaded, plus every
         * run the session holds when this is called (its history and active
         * slot, including unsaved failure cards). Read at call time, so it may
         * include an ended active run that a staged commit later drops.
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
         * Show the saved runs, keeping the session's unsaved failures in place.
         * An ended active run is dropped unless it is such a failure; a running
         * one stays the session's.
         */
        const setLoadedRuns = (runs: AgentRun[]) => {
            const savedIds = new Set(runs.map((run) => run.id));
            chatSet(threadRunsAtom, holdsChat ? (local: AgentRun[]) => mergeLocalFailures(local, runs) : runs);
            chatSet(activeRunAtom, (active: AgentRun | null) =>
                isRunActive(active) || (holdsChat && isUnsavedFailure(active, savedIds)) ? active : null);
        };
        /**
         * Apply the loaded actions to the session (on commit for a staged
         * load), and resume results the server has yet to record at once,
         * independent of that commit.
         */
        const setLoadedActions = (loadedActions: AgentAction[], runs: AgentRun[]) => {
            const apply = () => writeChat(applyLoadedAgentActionsAtom, loadedActions, actionsRead, [...shownRunIds(runs)]);
            if (canCommit) staged.push(apply);
            else apply();
            set(resumeUnrecordedResultsAtom);
        };
        /**
         * The actions the window will show: for a staged load those it will
         * write on commit, else the session's (written by `setLoadedActions`,
         * or the session's own while the load only observes).
         */
        const shownActions = (loadedActions: AgentAction[], runs: AgentRun[]): AgentAction[] =>
            canCommit && !observing
                ? chat.set(loadedAgentActionsAtom, loadedActions, actionsRead, [...shownRunIds(runs)]) as AgentAction[]
                : chat.get(threadAgentActionsAtom) as AgentAction[];
        /** Undo, in the session, an action found reverted in Zotero (on commit for a staged load). */
        const undoReverted = (action: AgentAction) => {
            const undo = () => chat.set(undoRevertedAgentActionAtom, action);
            if (canCommit) staged.push(undo);
            else undo();
        };

        /**
         * Load item data for the shown actions and undo those verifiably
         * reverted in Zotero. Validation is skipped on mismatched-instance
         * threads: misses there are not proof of revert (see
         * isMismatchedInstance above). 'unverifiable' means the reference
         * points at a library this device can't check (group libraryIDs are
         * device-local). An applied, valid import maps its source to the
         * item it created. Returns false once the load is no longer current.
         */
        /**
         * Map an applied import's source to the item it created (on commit for
         * a staged load): the library search matches by identifiers and URL,
         * which an imported PDF link (its item keeps the landing page as its
         * URL) doesn't share. Not once the session holds the action undone
         * (another window undid it while this load ran).
         */
        const markImported = (action: AgentAction) => {
            const sourceId = itemActionExternalId(action);
            const item = createdItemRef(action);
            if (!sourceId || !item) return;
            const mark = () => {
                const held = (chat.get(threadAgentActionsAtom) as AgentAction[]).find((candidate) => candidate.id === action.id);
                if (held && held.status !== 'applied') return;
                liveSet(markExternalReferenceImportedAtom, sourceId, item);
            };
            if (canCommit) staged.push(mark);
            else mark();
        };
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
                } else if (action.status === 'applied') {
                    markImported(action);
                }
            }));
            return isCurrent();
        };

        let loaded = false;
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
            // Reset only this window. The destination's cards and drafts may
            // already be in use in another window.
            const startOver = () => {
                set(clearExternalReferenceCacheAtom);
                if (!preserveDraft) set(isWebSearchEnabledAtom, false);
                set(resetCitationMarkersAtom);
                // Numbers the session's citations: a load that only observes a
                // running chat writes none, so nothing else would number them.
                set(processCitationsAtom);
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
            // Publish the tail, runs, cards and actions together after item
            // hydration. An intervening refresh may have won in another window.
            const publishHistory = (runs: AgentRun[], actions: AgentAction[]) => {
                // An externally requested open rechecks admission just before commit.
                if (!externalGuard) setAdmission(chatSet, threadId, tailRunId, activity);
                chatSet(threadConflictAtom, null);
                chatSet(citationsAtom, citationMetadata);
                if (canCommit) staged.push(resetThreadSelectorCaches);
                else resetThreadSelectorCaches();
                setLoadedRuns(runs);
                chatSet(clearAllPendingCreditConfirmationsAtom);
                chatSet(syncParkedCardsAtom);
                setLoadedActions(actions, runs);
            };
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
                        .filter(isSharedAttachment)
                        .filter(att => att.type !== 'quote' && att.type !== 'external_file' && att.type !== 'table'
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

                const agent_actions = loadedAgentActions && reconcileToolcallIds(runs, loadedAgentActions);
                publishHistory(runs, agent_actions || []);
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
                publishHistory([], []);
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
            if (externalGuard && !observing) {
                const latest = await readAdmission(threadId);
                if (!isCurrent() || latest.tailRunId !== tailRunId) return false;
                setAdmission(chatSet, threadId, tailRunId, latest.activity);
            }
            loaded = true;
        } catch (error) {
            // Another device deleted the chat: every window showing it moves to
            // a new chat. Recorded only while the load's instance is live.
            const deleted = isApiError(error) && error.status === 404;
            if (deleted && instanceLive()) Zotero.Beaver.threads.markThreadDeleted(threadId);
            if (!isCurrent()) return false;
            // Load failed, so any pending deep-link target can no longer be fulfilled.
            liveSet(pendingScrollToRunAtom, null);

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
                // A staged switch keeps the source chat on screen, so the
                // destination's retry panel cannot report this failure.
                if (canCommit && !deleted) reportSwitchFailure();
                // Show a load failure rather than an empty chat a message could
                // be sent into, unless the session has loaded or shows the
                // chat's history already (possibly via another window).
                const shownRuns = chat.get(threadRunsAtom).length > 0 || !!chat.get(activeRunAtom);
                if (!canCommit && !observing && !port.isBusy() && !shownRuns && !chat.get(historyLoadedAtom)) {
                    chat.set(historyLoadFailureAtom, {
                        threadId,
                        error: classifyChatLoadError(error),
                        request: { user_id, threadId, threadName, threadIdentity, skipInstanceMismatchConfirm, preserveDraft },
                    });
                }
            }
        }
        if (!isCurrent()) return false;
        // An ordinary load with an empty source shows its destination early.
        // Anything typed from then on already belongs to the destination.
        const replaceBox = () => !preserveDraft && ((leaving && !!canCommit) || !hasDraft());
        const saved = loaded && replaceBox() && (leaving || retrying)
            ? replyDraft(get, threadId) : undefined;
        const restored = saved && await prepareDraft(saved);
        if (!isCurrent()) return false;
        if (canCommit) {
            // A chat deleted during the load is not opened; the window still
            // shows its previous chat.
            if (!loaded || !canCommit() || chatGone()) return false;
            if (leaving && !preserveDraft && !await parkComposer(get, liveSet, window, () => isCurrent() && !chatGone())) return false;
            if (!isCurrent() || chatGone()) return false;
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
        // Marked in the session, so every window showing the chat sees it loaded.
        if (loaded) {
            if (!chat.get(historyLoadedAtom)) chat.set(historyLoadedAtom, true);
            if (chat.get(historyLoadFailureAtom)) chat.set(historyLoadFailureAtom, null);
        }
        if (loaded && !observing) chatSet(viewedHistoryRevisionAtom, loadedHistoryRevision);
        if (!loaded) {
            // Settle with the message box unchanged.
            if (get(threadNavigationSeqAtom) === navigation) set(threadNavigationSettledAtom, navigation);
            return loaded;
        }
        if (replaceBox()) {
            // Clear sources for now
            set(currentMessageItemsAtom, []);
            set(readerActionContextAtom, null);
            set(currentMessageCollectionsAtom, []);
            set(currentMessageViewsAtom, []);
            set(currentMessageExternalFilesAtom, []);
            set(removePopupMessagesByTypeAtom, ['items_summary']);
            set(clearComposerAtom);
            if (saved && restored && replyDraft(get, threadId)?.id === saved.id && Zotero.Beaver.db.chatDrafts.take(saved)) {
                set(restoreChatDraftAtom, restored);
            }
        }
        if (get(threadNavigationSeqAtom) === navigation) set(threadNavigationSettledAtom, navigation);
        // Restore an unsent message typed in this chat.
        void set(takeUnsentMessageAtom, threadId);
        if (observing || port.isBusy()) void followSessionRuns(loadedToolReturns, guardedSet);
        return loaded;
        };
        /**
         * The user has not moved on to another chat. A deletion found once the
         * window shows the chat moves it to a new chat, which supersedes this
         * load too but is not the user's navigation.
         */
        const stillWanted = () => get(threadLoadRequestSeqAtom) === request ||
            (get(threadNavigationSeqAtom) !== previousNavigation &&
                [threadId, null].includes(get(currentThreadIdAtom)));
        try {
            const opened = await load();
            if (!opened && leaving && windowLive() && chatGone() && stillWanted()) liveSet(notifyChatGoneAtom);
            return opened;
        } finally {
            // Release the session prepared by a staged load that never showed it.
            held.pending?.cancel();
            if (!externalGuard && get(loadingRequestAtom) === request && windowLive()) {
                liveSet(isLoadingThreadAtom, false);
            }
        }
    },
);
