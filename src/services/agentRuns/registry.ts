/**
 * The instance's run sessions (`addon.agentRuns`).
 *
 * Chat runs execute in the plugin realm, one session per chat, created when a
 * window opens the chat (or starts a new one). A window views the session of
 * the chat it shows; any number of windows may view one, and a session with
 * work going needs none. Switching chats or closing a window only changes what
 * is viewed; a session leaves the registry once nothing views it and it is idle.
 *
 * The registry also ends runs early: on an account change or a library leaving
 * the searchable scope (`closeAll`), and on shutdown (`shutdown`).
 *
 * Chat lists and the chat-history button read the sessions' activity
 * (`activitySnapshot`, published as `agent-runs:activity`) and the chats whose
 * response ended while no window showed them (`listUnseen`, published as
 * `agent-runs:unseen`, kept on the device until the user opens each one).
 */

import { atom, createStore } from 'jotai/vanilla';
import { AgentService } from '@beaver/agent-core/transport/agentService';
import { activeRunAtom, currentThreadIdAtom, currentThreadNameAtom, threadRunsAtom, toolResultsMapAtom } from '@beaver/agent-core/run-state/atoms';
import { isInterruptedRun } from '@beaver/agent-core/run-state/runResumeHelpers';
import { openParkedRunAtom } from '@beaver/agent-core/run-state/parkedRun';
import { pendingQuestionsAtom } from '@beaver/agent-core/run-state/pendingQuestions';
import { pendingBatchApprovalsAtom } from '@beaver/agent-core/run-state/pendingBatchApprovals';
import { pendingTableCardsAtom } from '@beaver/agent-core/run-state/pendingTableCards';
import { pendingCreditConfirmationsAtom } from '@beaver/agent-core/run-state/pendingCreditConfirmations';
import { TABLE_FILL_CHANGED_EVENT } from '@beaver/agent-core/protocol/tableFillProtocol';
import { logger } from '@beaver/agent-core/platform/logger';
import { isRunActive } from '@beaver/agent-core/agents/types';
import { isJobDeferral } from '@beaver/agent-core/protocol/jobCallProtocol';
import type { ModelConfig } from '@beaver/agent-core/types/models';
import { createZoteroDataProvider } from '../zoteroDataProvider';
import { getDeferredToolPreference } from '../agentDataProvider/utils';
import type { OperationContext } from '../agentDataProvider/operationContext';
import type { ChatSurface, InputRequest, SystemNotifications } from '../systemNotifications';
import type { InstanceAccount } from '../instanceAccount';
import type { AwaitingInput } from '../threads/awaitingInput';
import { CAPACITY_TITLE, HISTORY_UPDATES_EVENT, type HistoryUpdates, RUN_ACTIVITY_EVENT, RUN_ENDED_EVENT, SCAN_READS_EVENT, UNSEEN_CHATS_EVENT, type ScanReadWithoutOcr, type RunActivity, type RunActivitySnapshot, type RunEnded, type UnseenChats, type UnseenOutcome } from './runActivity';
import { UnseenChatRecords, type UnseenRecordStorage } from './unseenChatRecords';
import { RunSession } from './runSession';
import { createSessionPort, sessionBusy, sessionOwner, type SessionPort } from './sessionPort';
import { createViewerRunHost, type RunViewer } from './runViewer';
import { sessionStateAtoms } from './sessionState';
import { currentWriter, releaseWriter, sessionClaimHolder } from './threadWriter';
import { emitAttachmentResolved } from './attachmentResolvedEvent';
import { clearExternalReferenceCacheAtom, externalReferenceChecksAtom, type ReferenceCheck } from '@beaver/agent-core/citations/externalReferences';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { citationContext, importHints, isGroupCopy, markExternalReferenceImportedAtom, observeCitationChanges } from './citationMatches';
import { forgetInterruptedThread } from '../../utils/interruptedThreadPrefs';
import { pendingApprovalsAtom } from './pendingApprovals';
import { UnrecordedResults, type UnrecordedResultsEvent } from './unrecordedResults';
import { agentActionsInProgressAtom, showUnrecordedResultsAtom } from './chatAgentActions';
import { UNSENT_MESSAGES_EVENT, type UnsentDraft } from './unsentMessages';
import { OutgoingMessages } from './outgoingMessages';
import { WindowLifetimes } from './windowLifetimes';
import type { WriterPurpose } from './runSession';
import { parkedAnswersInFlightAtom } from './parkedRuns';
import { historyLoadedAtom } from './threadAdmission';
import { jobWaitAtom } from './jobWait';
import {
    grantCreatedNoteEditsForRunAtom,
    isActionApprovedForCurrentRun,
    isFullAccessGrantedForRun,
    runApprovalPolicyAtom,
} from './runApprovalPolicy';
import {
    abandonActiveRunLocallyAtom,
    closeWSConnectionAtom,
    closeWSConnectionForShutdownAtom,
    endFinishedJobWait,
    isWSChatPendingAtom,
    isWSConnectedAtom,
    parkableRunId,
    releaseApprovalVerdictAtom,
    requestJobResume,
    retryPendingRunIdAtom,
    scheduledAutoResumeRunIdsAtom,
    stopParkedFillAtom,
} from './runEngine';

/** Why `closeAll` stops every run: the account changed, or a library left the searchable scope. */
type StopCause = 'account' | 'scope';

/**
 * What ended a session's work from outside, latched when the stop is asked
 * for. The session may take a while to settle (a retry committing, a connect
 * loop winding down); the cause decides what its end tells the lists:
 *
 * - `deleted`: the chat is gone. Not listed, not counted, never marked, its
 *   list entry left alone. Never cleared.
 * - `account`: another account signed in. Like `deleted` until the session
 *   takes on new work.
 * - `scope`: a library left the searchable scope. Listed and counted while it
 *   settles; its end is marked `interrupted`, unless it waited only on cards
 *   (`parked`): that run parks on the server and its list entry needs the user.
 * - `quiet`: stopped from a chat list, by a delete before the server confirmed
 *   it, or at shutdown (`closeForShutdown` decided its mark). Listed and
 *   counted while it settles; its end is not marked.
 *
 * Only new work clears a cause. A later cause replaces a latched one only when
 * it ranks higher (`deleted` > `account` > `scope` = `quiet`), so a response
 * the user stopped is not marked when a scope change follows, and the cards
 * read by the first scope stop are kept.
 */
type EndCause =
    | { kind: 'account' }
    | { kind: 'scope'; parked: AwaitingInput | null }
    | { kind: 'quiet' }
    | { kind: 'deleted' };

const END_CAUSE_RANK: Record<EndCause['kind'], number> = { quiet: 1, scope: 1, account: 2, deleted: 3 };

/** How long after a Stop the server may still be ending the stopped response. */
const STOP_SETTLE_MS = 30_000;

/** Chats that may have a run going at once (`setCapacity` changes it, for tests). */
export const DEFAULT_RUN_CAPACITY = 4;

interface SessionEntry {
    readonly session: RunSession;
    readonly port: SessionPort;
    /** Windows viewing the session, and opens about to (their tokens). */
    readonly holders: Set<string>;
    /** The window that sent the session's latest message. */
    originWindowId: string | null;
    /** The window whose command the session handles now. */
    issuerWindowId: string | null;
    /** The thread the registry indexes the session under. */
    threadId: string | null;
    /** The model of the session's latest message. */
    model: ModelConfig | null;
    busy: boolean;
    startedAt: number;
    /** The session's `admissions` when its current work started: more since means a response ran. */
    admissionsAtStart: number;
    /** Only this account can receive alerts from the current work. */
    generation: number | undefined;
    /** The session's `admissions` when its current work last parked on a fill, or null. */
    admissionsAtPark: number | null;
    /** When the session's chat began waiting on the user (`waitingOn`), as of its last refresh; null while it does not. */
    waitingSince: number | null;
    /** Cards already offered during this work, including any carried into a resume. */
    knownCards: Set<string>;
    /** What ended the session's work from outside, if anything did (`EndCause`). */
    endCause: EndCause | null;
    /** A window showed the session's chat when the instance began to shut down (`cutOff`). */
    shownAtShutdown: boolean;
    /** The sync pause of the session's run, and whether that run is still pending. */
    syncPause: { key: string; pending: boolean } | null;
    readonly cleanups: Array<() => void>;
}

/** A session as `/beaver/test/runs` lists it. */
export interface RunSessionSummary {
    sessionId: string;
    viewers: string[];
    threadId: string | null;
    busy: boolean;
    activeRunId: string | null;
    activeRunStatus: string | null;
    pending: boolean;
    connected: boolean;
    writer: boolean;
    jobWait: boolean;
}

/** Where the engine runs: the plugin realm has no document of its own. */
const ENGINE_REALM = typeof (globalThis as { document?: unknown }).document === 'undefined' ? 'plugin' : 'window';

/**
 * The active run's identity and status: what the registry follows of it.
 * A streamed part changes the run but not this, so streaming wakes nothing.
 */
const activeRunStateAtom = atom((get) => {
    const run = get(activeRunAtom);
    return run ? `${run.id}:${run.status}` : null;
});

/** Session state whose change may change whether a session is busy, or what its activity shows. */
const WATCHED_ATOMS = [
    currentThreadIdAtom,
    activeRunStateAtom,
    isWSChatPendingAtom,
    isWSConnectedAtom,
    retryPendingRunIdAtom,
    scheduledAutoResumeRunIdsAtom,
    jobWaitAtom,
    parkedAnswersInFlightAtom,
    pendingApprovalsAtom,
    pendingQuestionsAtom,
    pendingBatchApprovalsAtom,
    pendingTableCardsAtom,
    pendingCreditConfirmationsAtom,
    agentActionsInProgressAtom,
] as const;

/** Open cards of a session's live run, counted by the kinds `awaiting_input` uses. */
function awaitingOf(session: RunSession): AwaitingInput | null {
    const { get } = session.store;
    if (!isRunActive(get(activeRunAtom))) return null;
    const counts: Record<string, number> = {};
    const add = (kind: string, size: number) => {
        if (size > 0) counts[kind] = size;
    };
    add('agent_action_approval', get(pendingApprovalsAtom).size);
    add('ask_user_question', get(pendingQuestionsAtom).size);
    add('batch_approval', get(pendingBatchApprovalsAtom).size);
    add('table_card', get(pendingTableCardsAtom).size);
    add('credit_confirmation', get(pendingCreditConfirmationsAtom).size);
    return Object.keys(counts).length ? counts : null;
}

/** Stable across a live request parking, then being offered again by a resume. */
function inputIds(session: RunSession): Set<string> {
    const { get } = session.store;
    if (!isRunActive(get(activeRunAtom))) {
        const cards = get(openParkedRunAtom)?.deferrals ?? [];
        return new Set(cards.filter(card => !isJobDeferral(card)).map(card => card.tool_call_id));
    }
    return new Set([
        ...get(pendingQuestionsAtom).keys(),
        ...[...get(pendingApprovalsAtom).values()].map(card => card.toolcallId),
        ...[...get(pendingBatchApprovalsAtom).values()].map(card => card.toolcallId),
        ...[...get(pendingTableCardsAtom).values()].map(card => card.toolcall_id),
        ...get(pendingCreditConfirmationsAtom).keys(),
    ]);
}

/** Open cards of the run a session parked, counted by kind; null when there are none. */
function parkedCards(session: RunSession): AwaitingInput | null {
    const open = session.store.get(openParkedRunAtom);
    if (!open) return null;
    const counts: Record<string, number> = {};
    for (const deferral of open.deferrals) {
        if (!isJobDeferral(deferral)) counts[deferral.kind] = (counts[deferral.kind] ?? 0) + 1;
    }
    return Object.keys(counts).length ? counts : null;
}

/**
 * What a session's chat waits on the user for: the open cards of its live
 * run, or those of the run it parked while it waits on a fill. Null while
 * the chat is working, whatever cards still show.
 */
function waitingOn(session: RunSession): AwaitingInput | null {
    if (working(session)) return null;
    return awaitingOf(session) ?? (parkedOnJob(session) ? parkedCards(session) : null);
}

function lastResponse(session: RunSession) {
    const { get } = session.store;
    return get(activeRunAtom) ?? get(threadRunsAtom).at(-1);
}

/** How the last response of a session ended, for a chat no window showed. */
function outcomeOf(session: RunSession): UnseenOutcome {
    const run = lastResponse(session);
    if (run?.status === 'completed' || run?.status === 'parked') return 'finished';
    return run?.status === 'error' ? 'failed' : 'interrupted';
}

/** A session parked on a fill, with no socket and no run going. Once the resume starts, it counts again. */
function parkedOnJob(session: RunSession): boolean {
    const { get } = session.store;
    return !!get(jobWaitAtom)
        && !session.parkedResumeStarting
        && !isRunActive(get(activeRunAtom))
        && !get(isWSChatPendingAtom)
        && !session.agentService.isConnected()
        && session.connectLoopsInFlight === 0;
}

/** A session whose run waits live on the fill it started, while that fill is still running. */
function waitsOnFill(session: RunSession): boolean {
    const wait = session.store.get(jobWaitAtom);
    const fill = wait ? Zotero.Beaver?.tableFills?.getJob(wait.jobId) : null;
    return !!fill && fill.state !== 'done';
}

/**
 * Whether a session counts toward the limit on chats at once: it is busy and
 * waits neither on the user (an open card on its live run) nor on a fill.
 * Starting a resume counts. A working chat is listed as responding, with
 * Stop, whatever cards of its parked run still show (`activitySnapshot`).
 */
function working(session: RunSession): boolean {
    if (!sessionBusy(session) || parkedOnJob(session)) return false;
    if (session.parkedResumeStarting || applyingAnswers(session)) return true;
    return !awaitingOf(session) && !waitsOnFill(session);
}

/**
 * A resume still applying the answers it carries (some calls have yet to
 * return): the parked run's other cards stay on screen, but the run does not
 * wait on them yet.
 */
function applyingAnswers(session: RunSession): boolean {
    const { get } = session.store;
    const inFlight = get(parkedAnswersInFlightAtom);
    if (inFlight.size === 0 || !isRunActive(get(activeRunAtom))) return false;
    const results = get(toolResultsMapAtom);
    return [...inFlight].some((toolCallId) => !results.has(toolCallId));
}

/** A session of a previous account's chat or of a deleted chat, still settling: neither listed nor counted. */
function revoked(entry: SessionEntry): boolean {
    return entry.endCause?.kind === 'account' || entry.endCause?.kind === 'deleted';
}

/** Latch what ended `entry`'s work, by rank (`EndCause`); `null`: new work began. */
function latchEndCause(entry: SessionEntry, cause: EndCause | null): void {
    const current = entry.endCause;
    if (cause === null) {
        if (current?.kind !== 'deleted') entry.endCause = null;
    } else if (!current || END_CAUSE_RANK[cause.kind] > END_CAUSE_RANK[current.kind]) {
        entry.endCause = cause;
    }
}

function capacityText(purpose: WriterPurpose): string {
    switch (purpose) {
        case 'retry':
            return 'Wait for another chat to finish or stop it, then try again.';
        case 'edit':
            return 'Your edit is saved. Send it when another chat finishes.';
        case 'continue':
            return 'You can continue when another chat finishes.';
        default:
            return 'Your message is saved. Send it when another chat finishes.';
    }
}

const MAX_RECORDED_READS = 50;
let openSeq = 0;

export class InstanceAgentRuns {
    /** Results of the sessions' writes that never reached the server, kept with no window too. */
    readonly unrecorded = new UnrecordedResults((event) => this.showUnrecordedResults(event));
    /** The messages windows send, until each one's outcome is known, and those given back unsent. */
    private readonly messages = new OutgoingMessages({
        viewer: (windowId) => this.viewers.get(windowId) ?? null,
        release: (chat, token) => this.release(token, chat.session.id),
        chatOf: (threadId) => this.byThread.get(threadId),
    }, (kept) => Zotero.Beaver?.runtime?.publish(UNSENT_MESSAGES_EVENT, kept));
    private readonly sessions = new Map<string, SessionEntry>();
    /** Direct imports need not appear in history. Keep only keys to verify on reopen. */
    private readonly closedImportHints = new Map<string, Map<string, ReferenceCheck>>();
    private readonly byThread = new Map<string, SessionEntry>();
    private readonly viewers = new Map<string, RunViewer>();
    /** The attached windows: the plugin realm waits on none of their promises beyond their detach. */
    private readonly lifetimes = new WindowLifetimes();
    /** The window each viewer belongs to, for waits on its promises. */
    private readonly windowOfViewer = new WeakMap<RunViewer, string>();
    /** The session each window views. */
    private readonly views = new Map<string, string>();
    /**
     * Last Stop time of chats whose session has ended, by thread id, kept for
     * `STOP_SETTLE_MS` so a delete still waits for the server (`stopForDeletion`).
     */
    private readonly recentStops = new Map<string, number>();
    private readonly cleanups: Array<() => void> = [];
    private disposed = false;
    /** Set once the instance began to shut down (`cutOff`): no session is created afterwards. */
    private stopped = false;
    private capacity = DEFAULT_RUN_CAPACITY;
    private unsubscribeAccount: (() => void) | null = null;
    private refreshScheduled = false;
    // A scan may be read with no viewers, and the session can end before
    // the chat reopens. Windows match these reads to their own chat by run id.
    private scanReads: readonly ScanReadWithoutOcr[] = [];
    private publishedActivity = '';
    /** Chats whose response ended while no window showed them, kept on the device. */
    private readonly unseen: UnseenChatRecords;
    /** Only new background events in this instance. A null card set denotes a finished response. */
    private readonly historyUpdates = new Map<string, { version: number; cards: Set<string> | null }>();
    private historyVersion = 0;

    /** Creates each session's transport; its data provider runs the session's operations in `operationContext`. */
    private readonly transport?: (operationContext: () => OperationContext) => AgentService;

    private readonly notifications?: SystemNotifications;

    constructor(options: {
        unseenStorage?: UnseenRecordStorage;
        transport?: (operationContext: () => OperationContext) => AgentService;
        notifications?: SystemNotifications;
    } = {}) {
        this.notifications = options.notifications;
        this.unseen = new UnseenChatRecords(options.unseenStorage);
        this.transport = options.transport;
    }

    /** Follow the account: runs end when it changes or a library leaves the searchable scope. */
    start(account: InstanceAccount): void {
        this.unsubscribeAccount?.();
        let generation: number | null = null;
        let userId: string | null | undefined;
        /** The account generation whose kept write results were last sent. */
        let resultsSentFor: number | null = null;
        // Increased by the account whenever a library leaves the searchable scope.
        let revocations = Zotero.Beaver?.libraryRevocations ?? 0;
        this.unsubscribeAccount = account.subscribe((snapshot) => {
            // Shutdown disposes the account too; `shutdown` ends the runs then.
            if (Zotero.__beaverShuttingDown) return;
            const nextRevocations = Zotero.Beaver?.libraryRevocations ?? 0;
            if (generation !== null && generation !== snapshot.generation) {
                // Drop the previous account's unsent messages (not back to a
                // box) and its Stop times, which must not delay this account's deletes.
                this.messages.forgetAll();
                this.recentStops.clear();
                for (const { session } of this.sessions.values()) session.lastStopAt = 0;
                this.closeAll('Account changed', 'account');
            } else if (nextRevocations !== revocations) {
                this.closeAll('Library access changed');
                // Nothing of a library that left the scope stays kept for the server.
                this.unrecorded.dropExcluded();
            }
            revocations = nextRevocations;
            generation = snapshot.generation;
            // Unseen marks belong to the account that made them. A restored
            // session also starts a new generation, so compare users, not
            // generations. Kept write results stay for their own account.
            const nextUserId = snapshot.session?.user?.id ?? null;
            if (nextUserId !== userId) {
                userId = nextUserId;
                if (userId) this.unseen.keepOnly(userId);
                this.publishUnseen();
            }
            // Send this account's kept write results once it is signed in and
            // its scope is known, without waiting for a window.
            if (!nextUserId || !snapshot.scopeReady) resultsSentFor = null;
            else if (resultsSentFor !== snapshot.generation) {
                resultsSentFor = snapshot.generation;
                // The scope is known: what it no longer covers goes before anything is sent.
                this.unrecorded.dropExcluded();
                this.unrecorded.resume();
            }
        });
        this.cleanups.push(observeCitationChanges(() => [...this.sessions.values()]
            .filter(entry => !revoked(entry)).map(entry => entry.session.store.set)));
        // When a fill a session waits on ends, its parked run resumes (or the
        // wait ends if the run can no longer take the result).
        const runtime = Zotero.Beaver?.runtime;
        if (runtime) {
            this.cleanups.push(runtime.subscribe(TABLE_FILL_CHANGED_EVENT, (snapshot: { job_id?: string; state?: string }) => {
                // Whether a run waiting on its fill counts toward the limit depends on the fill's state.
                this.scheduleRefresh();
                if (snapshot?.state !== 'done') return;
                for (const { session } of this.sessions.values()) {
                    if (session.store.get(jobWaitAtom)?.jobId === snapshot.job_id) requestJobResume(session);
                }
            }));
        }
        // A chat renamed in the instance's thread cache is renamed in its session.
        const threads = Zotero.Beaver?.threads;
        if (threads) {
            this.cleanups.push(threads.subscribe(({ entities }) => {
                // A parked request can be resolved elsewhere after its session has ended.
                for (const [id, update] of this.historyUpdates) {
                    const thread = entities.get(id);
                    if (update.cards && !this.byThread.has(id) && thread && !thread.awaitingInput) this.clearHistoryUpdate(id);
                }
                for (const [threadId, { session }] of this.byThread) {
                    const entity = entities.get(threadId);
                    if (entity) session.store.set(currentThreadNameAtom, entity.name);
                }
            }));
        }
    }

    /** Register a chat window's viewer, until the window closes (`detachWindow`). */
    attachWindow(windowId: string, viewer: RunViewer): void {
        if (this.stopped) throw new Error('Agent runs are shut down');
        this.lifetimes.attach(windowId);
        this.windowOfViewer.set(viewer, windowId);
        this.viewers.set(windowId, viewer);
    }

    /** Closing the sidebar keeps its chat open until the window switches chats or closes. */
    hasOtherView(threadId: string, windowId: string): boolean {
        for (const [id, session] of this.views) {
            if (id !== windowId && this.sessions.get(session)?.session.store.get(currentThreadIdAtom) === threadId) return true;
        }
        return false;
    }

    /** Ready chat windows, most recently used first. A closed sidebar still owns its draft. */
    chatSurfaces(): ChatSurface[] {
        const surfaces: ChatSurface[] = [];
        for (const [windowId, viewer] of this.viewers) {
            const runtime = Zotero.Beaver.runtime.resolveWindow(windowId);
            if (!runtime || runtime.kind === 'table') continue;
            const sessionId = this.views.get(windowId);
            const session = sessionId && this.sessions.get(sessionId)?.session;
            const standalone = runtime.kind === 'standalone';
            surfaces.push({
                windowId, standalone, lastUsed: runtime.lastChatUse ?? 0,
                threadId: session ? session.store.get(currentThreadIdAtom) : null,
                visible: standalone || viewer.sidebarVisible(),
            });
        }
        return surfaces.sort((a, b) => b.lastUsed - a.lastUsed);
    }

    /**
     * The session of `threadId` (a new chat for null), created if missing and
     * held for `holder` until released or the holder views another. Holding
     * keeps an idle session in the registry.
     */
    acquire(holder: string, threadId: string | null): SessionPort {
        if (this.stopped) throw new Error('Agent runs are shut down');
        let entry = threadId ? this.byThread.get(threadId) : undefined;
        if (!entry) entry = this.create(threadId);
        entry.holders.add(holder);
        return this.portFor(entry, holder);
    }

    /** Make `windowId` view session `sessionId` instead of its previous one. Returns the window's port. */
    view(windowId: string, sessionId: string): SessionPort {
        const entry = this.sessions.get(sessionId);
        if (!entry || this.stopped) throw new Error('No such run session');
        const previous = this.views.get(windowId);
        this.views.set(windowId, sessionId);
        entry.holders.add(windowId);
        if (previous && previous !== sessionId) this.drop(previous, windowId);
        this.markSeenIfShown(entry);
        return this.portFor(entry, windowId);
    }

    /** Open `threadId` in `windowId` (a new chat for null): acquire its session and view it. */
    open(windowId: string, threadId: string | null): SessionPort {
        const token = `${windowId}:open:${++openSeq}`;
        const port = this.acquire(token, threadId);
        try {
            return this.view(windowId, port.sessionId);
        } finally {
            this.release(token, port.sessionId);
        }
    }

    release(holder: string, sessionId: string): void {
        this.drop(sessionId, holder);
    }

    viewedSession(windowId: string): string | null {
        return this.views.get(windowId) ?? null;
    }

    /**
     * A port of `windowId` on session `sessionId`, which the window need not
     * view: the closed-sidebar popup reads another chat's cards through it
     * and answers them. It does not hold the session, so the session still
     * ends once its work does. Commands through it are the window's: notices
     * they raise show there, and a verdict claim it takes is released when
     * the window closes. Null when the session or the window is gone.
     */
    commandPort(windowId: string, sessionId: string): SessionPort | null {
        const entry = this.sessions.get(sessionId);
        if (this.stopped || !entry || entry.session.ended || revoked(entry) || !this.viewers.has(windowId)) return null;
        return this.portFor(entry, windowId);
    }

    /**
     * The window closed. Its sessions go on (an idle one leaves the registry);
     * what the window held is released: its holds, an approval-verdict claim,
     * and every wait on its promises (`WindowLifetimes`), so a message it was
     * preparing ends while its runs and agent-action operations go on in the
     * sessions. Its queued library writes are cancelled with the window.
     */
    detachWindow(windowId: string): void {
        const viewed = this.views.get(windowId);
        this.views.delete(windowId);
        const holdPrefix = `${windowId}:`;
        for (const entry of [...this.sessions.values()]) {
            if (entry.originWindowId === windowId) entry.originWindowId = null;
            if (entry.issuerWindowId === windowId) entry.issuerWindowId = null;
            if (entry.session.verdictWindow === windowId) entry.session.store.set(releaseApprovalVerdictAtom);
            for (const holder of [...entry.holders]) {
                if (holder.startsWith(holdPrefix)) this.drop(entry.session.id, holder);
            }
        }
        // A message the window was still preparing ends, freeing only what that
        // send held. Refresh every session, since its chat may not be the one
        // the window showed: a message that never went is given back there.
        if (this.messages.windowClosing(windowId)) this.scheduleRefresh();
        // While the window still has its viewer: the session keeps what it showed.
        if (viewed) this.drop(viewed, windowId);
        this.viewers.delete(windowId);
        this.messages.unsent.windowClosed(windowId);
        this.lifetimes.detach(windowId);
    }

    /** The messages kept because they were not sent, for diagnostics: where each is kept, and its text. */
    listUnsentMessages(): Array<{ threadId: string | null; windowId: string | null; content: string; items: number }> {
        return this.messages.unsent.list().map(({ threadId, windowId, draft }) => ({ threadId, windowId, content: draft.content, items: draft.items.length }));
    }

    /** The messages on a failed run's card, for diagnostics: their chat, run and text. */
    listMessagesOnCards(): Array<{ threadId: string | null; sessionId: string; runId: string; content: string; seen: boolean }> {
        return this.messages.listOnCards();
    }

    /** Take the unsent message kept for `threadId` (null: a new chat) as window `windowId` shows that chat. */
    takeUnsentMessage(windowId: string, threadId: string | null): UnsentDraft | null {
        return this.messages.unsent.take(threadId, windowId);
    }

    /** The message `takeUnsentMessage` would take, left kept. */
    peekUnsentMessage(windowId: string, threadId: string | null): UnsentDraft | null {
        return this.messages.unsent.peek(threadId, windowId);
    }

    /** Stop every session's run (account change, library scope loss). Sessions stay while viewed. */
    closeAll(reason: string, cause: StopCause = 'scope'): void {
        if (cause === 'account') {
            this.closedImportHints.clear();
            this.notifications?.clear();
            this.acknowledgeHistory(this.listHistoryUpdates());
        }
        if (this.scanReads.length) this.setScanReads([]);
        for (const entry of [...this.sessions.values()]) {
            const { session } = entry;
            if (cause === 'account') session.store.set(clearExternalReferenceCacheAtom);
            // Its messages the server has yet to admit go back to their chat.
            this.messages.stopped(entry, reason);
            // Read before the run is stopped: a run waiting only on cards
            // parks on the server when its socket closes.
            latchEndCause(entry, cause === 'account'
                ? { kind: 'account' }
                : { kind: 'scope', parked: parkableRunId(session) ? awaitingOf(session) : null });
            try {
                // What the stopped runs queued or captured never writes; the
                // chat stays open, and its next runs write as a new owner.
                const owner = sessionOwner(session);
                session.ownerGeneration++;
                Zotero.Beaver?.mutations?.cancelOwner(owner);
                session.agentService.close(1000, reason);
                session.store.set(abandonActiveRunLocallyAtom);
                session.store.set(jobWaitAtom, null);
                releaseWriter(session);
            } catch (error) {
                logger(`agentRuns: stopping session ${session.id} failed: ${error}`, 1);
            }
            this.refresh(entry);
        }
        this.publishActivity();
    }

    /**
     * Stop `threadId`'s response, as the chat's Stop button would: a chat
     * parked on a fill stops the fill (`stopParkedFillAtom`);
     * otherwise what it has going stops (a run and the fill it waits on, or a
     * message or resume on its way). The chat is not opened and its end is not
     * marked unseen. Resolves with whether there was anything to stop.
     */
    async stopChat(threadId: string, runId?: string): Promise<boolean> {
        const entry = this.byThread.get(threadId);
        if (!entry || !sessionBusy(entry.session)) return false;
        const { session } = entry;
        // A card can still be visible after its run has been replaced.
        const active = session.store.get(activeRunAtom);
        const wait = session.store.get(jobWaitAtom);
        // A fill can still be stopped while its resume awaits admission.
        const parked = runId === undefined ? parkedOnJob(session) : !!wait && !isRunActive(active);
        const currentId = parked ? wait?.runId : active?.id;
        if (runId !== undefined && runId !== currentId) return false;
        latchEndCause(entry, { kind: 'quiet' });
        this.clearHistoryUpdate(threadId);
        logger(`agentRuns: stopping session ${session.id} from a chat list`, 3);
        if (parked) {
            return session.store.set(stopParkedFillAtom, runId) === true;
        }
        try {
            await session.store.set(closeWSConnectionAtom, runId ?? null);
        } catch (error) {
            logger(`agentRuns: stopping the run of chat ${threadId} failed: ${error}`, 1);
        }
        return true;
    }

    /**
     * Before deleting the chat: stop what its session has going, as Stop does,
     * and the fills its runs started. Nothing resumes in the chat afterwards.
     * Resolves once the cancel is sent, with whether the server may still be
     * ending a response (one or a fill was going, the session still settles,
     * or a Stop was asked within `STOP_SETTLE_MS`).
     */
    async stopForDeletion(threadId: string): Promise<boolean> {
        const entry = this.byThread.get(threadId);
        const busy = !!entry && sessionBusy(entry.session);
        const lastStopAt = entry?.session.lastStopAt || this.recentStops.get(threadId) || 0;
        const stoppedLately = Date.now() - lastStopAt < STOP_SETTLE_MS;
        let stopping: Promise<void> | undefined;
        if (entry && busy) {
            const { store } = entry.session;
            // Its end is no news to mark. Stopped quietly, as by `stopChat`,
            // until the server confirms the delete (`chatDeleted`): a delete
            // that fails leaves a chat that may work again.
            latchEndCause(entry, { kind: 'quiet' });
            logger(`agentRuns: stopping session ${entry.session.id}: its chat is being deleted`, 1);
            // First, so a fill that ends meanwhile resumes nothing.
            store.set(jobWaitAtom, null);
            stopping = store.set(closeWSConnectionAtom, null);
        }
        const fills = Zotero.Beaver?.tableFills?.stopForChat(threadId) ?? 0;
        try {
            await stopping;
        } catch (error) {
            logger(`agentRuns: stopping the run of chat ${threadId} failed: ${error}`, 1);
        }
        return busy || stoppedLately || fills > 0;
    }

    /**
     * The chat is gone (deleted here with `deletedHere`, or found deleted on
     * the server). Drops what the instance kept of it (unseen mark,
     * interrupted record, unrecorded write results), stops its fills and what
     * its session has going, and gives up its messages (`giveUpMessages`).
     * The session ends once nothing views it; the chat is never listed,
     * counted or marked again. Idempotent.
     */
    chatDeleted(threadId: string, { deletedHere = false, name = null }: { deletedHere?: boolean; name?: string | null } = {}): void {
        this.notifications?.drop(threadId);
        this.clearHistoryUpdate(threadId);
        if (this.unseen.clear(threadId)) this.publishUnseen();
        this.closedImportHints.delete(threadId);
        this.unrecorded.forgetChat(threadId);
        forgetInterruptedThread(threadId);
        Zotero.Beaver?.tableFills?.stopForChat(threadId);
        const entry = this.byThread.get(threadId);
        if (entry) {
            const { session } = entry;
            latchEndCause(entry, { kind: 'deleted' });
            session.store.set(jobWaitAtom, null);
            // Stopped before its messages are given up, which takes their runs out of the chat.
            if (sessionBusy(session)) {
                logger(`agentRuns: stopping session ${session.id}: its chat was deleted`, 1);
                void Promise.resolve(session.store.set(closeWSConnectionAtom, null)).catch((error: unknown) => {
                    logger(`agentRuns: stopping the run of deleted chat ${threadId} failed: ${error}`, 1);
                });
            }
        }
        this.giveUpMessages(threadId, { name, deletedHere });
        if (!entry) return;
        this.refresh(entry);
        this.publishActivity();
    }

    /**
     * A chat was deleted here or found deleted: its messages that no message
     * box holds are kept for a new chat (`OutgoingMessages.giveUp`). A delete
     * here calls this as it starts, whatever its outcome.
     */
    giveUpMessages(threadId: string, { name = null, deletedHere = true }: { name?: string | null; deletedHere?: boolean } = {}): void {
        this.messages.giveUp(threadId, name, deletedHere);
    }

    /**
     * Zotero quits or Beaver shuts down: stop taking work and close each
     * session's socket now, except the session whose library write
     * `keepOpenOwner` (`sessionOwner`) is still running, so that write is not
     * cut off midway. Returns the function that closes that socket once the
     * write settled (or its wait ended), or null. Only the first call acts;
     * `shutdown` closes what is left and ends the sessions.
     *
     * Chats a window shows now count as seen. Records and marks are decided as
     * each socket closes (`closeForShutdown`), shown chats first, so records
     * of unshown chats are the newest (the writing run's last).
     */
    cutOff(reason: string, { keepOpenOwner = null }: { keepOpenOwner?: string | null } = {}): (() => void) | null {
        if (this.stopped) return null;
        this.stopped = true;
        this.notifications?.clear();
        const entries = [...this.sessions.values()];
        for (const entry of entries) if (this.shown(entry)) entry.shownAtShutdown = true;
        const ordered = [...entries.filter((entry) => entry.shownAtShutdown), ...entries.filter((entry) => !entry.shownAtShutdown)];
        let keptOpen: SessionEntry | null = null;
        for (const entry of ordered) {
            const owner = sessionOwner(entry.session);
            // Its queued writes never run; a write it has running goes on.
            Zotero.Beaver?.mutations?.cancelOwner(owner);
            if (owner === keepOpenOwner) keptOpen = entry;
            else this.closeForShutdown(entry, reason);
        }
        this.publishActivity();
        return keptOpen ? () => this.closeForShutdown(keptOpen, reason) : null;
    }

    /**
     * Close the session's socket for shutdown (`closeWSConnectionForShutdownAtom`),
     * once, and decide what its chat keeps:
     * - a live run waiting only on cards parks: not recorded, not marked;
     * - any other live run is cut off, and recorded as interrupted if the
     *   server admitted it, so the next start offers to reopen the chat;
     * - a chat no window showed, whose work ran a response and was not stopped
     *   from outside, is marked `interrupted` when its run is cut off or it
     *   waits on a fill (`jobWaitAtom`); else, if that work ended but its end
     *   was not yet handled, as it ended (`outcomeOf`) unless it parked on cards.
     */
    private closeForShutdown(entry: SessionEntry, reason: string): void {
        const { session } = entry;
        // Set by the close itself (`closeWSConnectionForShutdownAtom`).
        if (session.clientShutDown) return;
        try {
            const threadId = session.store.get(currentThreadIdAtom);
            const responded = this.responded(entry);
            const markable = !!threadId && !entry.endCause && !this.shown(entry) && responded;
            // Read before closing, which abandons the run locally.
            const fillCutOff = !!session.store.get(jobWaitAtom);
            const ended = entry.busy && !isRunActive(session.store.get(activeRunAtom)) && !parkedCards(session)
                ? outcomeOf(session)
                : null;
            // Whatever ends the session's work from now on marks nothing more.
            latchEndCause(entry, { kind: 'quiet' });
            const runCutOff = session.store.set(closeWSConnectionForShutdownAtom, reason, responded);
            const outcome = runCutOff || fillCutOff ? 'interrupted' : ended;
            if (markable && outcome) this.markUnseen(threadId, outcome);
        } catch (error) {
            logger(`agentRuns: closing session ${session.id} failed: ${error}`, 1);
        }
    }

    /**
     * Run `cutOff` if it has not run, close every remaining socket and end
     * every session. Called once writes have settled.
     */
    shutdown(reason: string): void {
        this.cutOff(reason);
        for (const entry of [...this.sessions.values()]) {
            this.closeForShutdown(entry, reason);
            try {
                this.end(entry);
            } catch (error) {
                logger(`agentRuns: ending session ${entry.session.id} failed: ${error}`, 1);
            }
        }
        this.publishActivity();
    }

    /** Whether the instance stopped taking runs (`cutOff`): nothing opens or acquires a session any more. */
    isShutDown(): boolean {
        return this.stopped;
    }

    /** Shut down: refuse new sessions, and close each session's run (`shutdown`). */
    dispose(reason: string): void {
        if (this.disposed) return;
        this.disposed = true;
        this.unsubscribeAccount?.();
        this.unsubscribeAccount = null;
        this.cleanups.splice(0).forEach((cleanup) => cleanup());
        this.shutdown(reason);
        this.closedImportHints.clear();
        this.unrecorded.dispose();
        this.messages.dispose();
        this.viewers.clear();
        this.views.clear();
        this.lifetimes.clear();
    }

    /** Change how many chats may have a run going at once; for tests. */
    setCapacity(capacity: number): void {
        this.capacity = Math.max(1, Math.floor(capacity));
        this.publishActivity();
    }

    /** The chats with a run going, and whether the limit on chats working at once is reached. */
    activitySnapshot(): RunActivitySnapshot {
        const entries: RunActivity[] = [];
        const workingNow = this.workingChats();
        for (const entry of this.sessions.values()) {
            // A previous account's chat, or a deleted one, still settling.
            if (revoked(entry) || !entry.busy) continue;
            entries.push({
                threadId: entry.session.store.get(currentThreadIdAtom),
                sessionId: entry.session.id,
                awaiting: waitingOn(entry.session),
                startedAt: entry.startedAt,
                waitingSince: entry.waitingSince,
                working: workingNow.has(entry),
            });
        }
        return { entries, atCapacity: workingNow.size >= this.capacity };
    }

    /** The sessions the limit counts: `working` ones, except `revoked` ones. */
    private workingChats(): Set<SessionEntry> {
        return new Set([...this.sessions.values()].filter((entry) => !revoked(entry) && working(entry.session)));
    }

    /**
     * Whether `owner`, a session's presence holder (`session:<id>`) or library
     * operation owner (`run:<id>`, `run:<id>:<n>`), can no longer act: its
     * session ended (ids are never reused) or a stop gave it a newer owner.
     * False for any other owner. Presence and the mutation queue ask this
     * instead of keeping a record of every ended session.
     */
    ownerEnded(owner: string): boolean {
        const match = /^(session|run):([^:]+)(?::\d+)?$/.exec(owner);
        if (!match) return false;
        const entry = this.sessions.get(match[2]);
        if (!entry || entry.session.ended) return true;
        return match[1] === 'run' ? owner !== sessionOwner(entry.session) : owner !== sessionClaimHolder(entry.session);
    }

    listHistoryUpdates(): HistoryUpdates {
        return Object.fromEntries([...this.historyUpdates].map(([id, update]) => [id, update.version]));
    }

    /** Only acknowledge the events the list rendered. A later update to the same chat survives. */
    acknowledgeHistory(displayed: HistoryUpdates): void {
        let changed = false;
        for (const [id, version] of Object.entries(displayed)) {
            if (this.historyUpdates.get(id)?.version !== version) continue;
            this.historyUpdates.delete(id);
            changed = true;
        }
        if (changed) this.publishHistoryUpdates();
    }

    private publishHistoryUpdates(): void {
        Zotero.Beaver?.runtime?.publish(HISTORY_UPDATES_EVENT, this.listHistoryUpdates());
    }

    private clearHistoryUpdate(id: string): void {
        if (this.historyUpdates.delete(id)) this.publishHistoryUpdates();
    }

    private noteHistoryUpdate(id: string, cards: Set<string> | null): void {
        this.historyUpdates.set(id, { version: ++this.historyVersion, cards });
        this.publishHistoryUpdates();
    }

    /** The chats of the signed-in account whose response ended while no window showed them. */
    listUnseen(): UnseenChats {
        return this.unseen.forUser(Zotero.Beaver?.account?.getSnapshot().session?.user?.id);
    }

    listScanReads(): readonly ScanReadWithoutOcr[] {
        return this.scanReads;
    }

    private setScanReads(reads: readonly ScanReadWithoutOcr[]): void {
        this.scanReads = reads;
        Zotero.Beaver?.runtime?.publish(SCAN_READS_EVENT, reads);
    }

    list(): RunSessionSummary[] {
        return [...this.sessions.values()].map((entry) => {
            const { session } = entry;
            const activeRun = session.store.get(activeRunAtom);
            return {
                sessionId: session.id,
                viewers: [...entry.holders].filter((holder) => this.viewers.has(holder)),
                threadId: session.store.get(currentThreadIdAtom),
                busy: sessionBusy(session),
                activeRunId: activeRun?.id ?? null,
                activeRunStatus: activeRun?.status ?? null,
                pending: session.store.get(isWSChatPendingAtom),
                connected: session.store.get(isWSConnectedAtom),
                writer: !!currentWriter(session),
                jobWait: !!session.store.get(jobWaitAtom),
            };
        });
    }

    /** A session's state for diagnostics: summary values, counts for collections. */
    snapshot(sessionId: string): Record<string, unknown> | null {
        const entry = this.sessions.get(sessionId);
        if (!entry) return null;
        const { store } = entry.session;
        const state: Record<string, unknown> = {};
        for (const [name, atom] of sessionStateAtoms()) state[name] = summarize(store.get(atom));
        const activeRun = store.get(activeRunAtom);
        return {
            engineRealm: ENGINE_REALM,
            ...this.list().find((summary) => summary.sessionId === sessionId),
            origin: entry.originWindowId,
            threadName: store.get(currentThreadNameAtom),
            runs: store.get(threadRunsAtom).map((run) => ({ id: run.id, status: run.status })),
            activeRun: activeRun
                ? { id: activeRun.id, status: activeRun.status, active: isRunActive(activeRun), messages: activeRun.model_messages.length }
                : null,
            state,
        };
    }

    /** The port the registry uses itself (development commands, a closing window's note preview). */
    portOf(sessionId: string): SessionPort | null {
        return this.sessions.get(sessionId)?.port ?? null;
    }

    private create(threadId: string | null): SessionEntry {
        let entry: SessionEntry | null = null;
        const viewerOf = (windowId: string | null) =>
            windowId && entry?.holders.has(windowId) ? this.viewers.get(windowId) ?? null : null;
        const operationContext = () => this.operationContext(entry!);
        const transport = this.transport?.(operationContext) ?? new AgentService(undefined, createZoteroDataProvider({
            operationContext,
            onScanReadWithoutOcr: (scan) => {
                if (!scan.runId || !entry || entry.session.ended || entry.endCause || this.stopped) return;
                if (this.scanReads.some(read => read.runId === scan.runId
                    && read.libraryId === scan.libraryId && read.zoteroKey === scan.zoteroKey)) return;
                this.setScanReads([...this.scanReads, scan].slice(-MAX_RECORDED_READS));
            },
        }));
        const session = new RunSession(
            createStore(),
            transport,
            createViewerRunHost({
                viewers: () => (entry ? [...entry.holders].flatMap((holder) => this.viewers.get(holder) ?? []) : []),
                origin: () => viewerOf(entry?.originWindowId ?? null),
                issuer: () => viewerOf(entry?.issuerWindowId ?? null),
                // Reaches the issuing window even after it switched chats.
                viewer: (windowId) => this.viewers.get(windowId) ?? null,
                owner: () => (entry ? sessionOwner(entry.session) : undefined),
                threadId: () => entry?.session.store.get(currentThreadIdAtom) ?? null,
                references: () => citationContext(entry!.session.store.get),
                live: () => !!entry && !entry.session.ended,
                model: () => entry?.model ?? null,
                notifyInput: (event) => {
                    if (entry && !entry.endCause) this.notifyChat(entry, event);
                },
                unrecorded: () => this.unrecorded,
                untilDetached: (viewer, promise) => {
                    const windowId = this.windowOfViewer.get(viewer);
                    return windowId ? this.lifetimes.race(windowId, promise) : promise;
                },
            }),
        );
        entry = {
            session,
            port: createSessionPort(session),
            holders: new Set(),
            originWindowId: null,
            issuerWindowId: null,
            threadId,
            model: null,
            busy: false,
            startedAt: Date.now(),
            admissionsAtStart: 0,
            generation: Zotero.Beaver?.account?.getGeneration(),
            admissionsAtPark: null,
            waitingSince: null,
            knownCards: new Set(),
            endCause: null,
            shownAtShutdown: false,
            syncPause: null,
            cleanups: [],
        };
        const created = entry;
        if (threadId) {
            session.store.set(currentThreadIdAtom, threadId);
            const hints = this.closedImportHints.get(threadId);
            if (hints) session.store.set(externalReferenceChecksAtom, hints);
            this.closedImportHints.delete(threadId);
        }
        this.sessions.set(session.id, created);
        if (threadId) this.byThread.set(threadId, created);
        session.hooks = {
            lifecycleChanged: () => this.scheduleRefresh(),
            capacityRefusal: (purpose) => this.capacityRefusal(created, purpose),
            commandWindow: () => created.issuerWindowId,
            shown: () => this.shown(created),
            messageRetried: (runId, replacementRunId, retriedBy, edited) => {
                // A refused retry's notice and once-only effects (opening a
                // created table) go to the window that pressed Retry.
                const retrier = retriedBy && this.viewers.has(retriedBy) ? retriedBy : null;
                // An automatic retry keeps the sender's window; a retrier
                // that closed since gets nothing.
                if (retriedBy) created.originWindowId = retrier;
                this.messages.retried(created, runId, replacementRunId, retrier, edited);
            },
            messages: this.messages.forSession(created),
        };
        for (const atom of WATCHED_ATOMS) created.cleanups.push(session.store.sub(atom, () => this.scheduleRefresh()));
        created.cleanups.push(session.store.sub(historyLoadedAtom, () => this.markSeenIfShown(created)));
        // The session waits on the fills its runs start.
        created.cleanups.push(session.agentService.onJobWait((wait) => {
            const waitThread = wait.threadId ?? session.store.get(currentThreadIdAtom);
            if (!waitThread) return;
            session.store.set(jobWaitAtom, { threadId: waitThread, runId: wait.runId, toolCallId: wait.toolCallId, jobId: wait.jobId });
        }));
        // A fill's run may have parked after the fill ended (a reattach).
        created.cleanups.push(session.store.sub(openParkedRunAtom, () => {
            if (session.store.get(jobWaitAtom)) requestJobResume(session);
        }));
        logger(`agentRuns: session ${session.id} created for ${threadId ?? 'a new chat'} (engine in the ${ENGINE_REALM} realm)`, 3);
        return created;
    }

    /** The port `holder` uses: commands it issues are attributed to it. */
    private portFor(entry: SessionEntry, holder: string): SessionPort {
        // A window's port, or the port of a hold it took (`<window>:load:<n>`):
        // what the window does through it is bounded by the window's lifetime.
        const windowId = holder.split(':')[0];
        const ofWindow = this.lifetimes.isOpen(windowId);
        return createSessionPort(entry.session, {
            ...(ofWindow ? {
                untilDetached: <T>(promise: Promise<T>) => this.lifetimes.race(windowId, promise),
                detached: () => !this.lifetimes.isOpen(windowId),
            } : {}),
            messages: this.messages.forWindow(entry, holder),
            onCommand: () => {
                if (this.viewers.has(holder)) entry.issuerWindowId = holder;
            },
            isOrigin: () => entry.originWindowId === holder,
            onSend: (model) => {
                if (this.viewers.has(holder)) entry.originWindowId = holder;
                entry.model = model;
            },
        });
    }

    private drop(sessionId: string, holder: string): void {
        const entry = this.sessions.get(sessionId);
        if (!entry) return;
        entry.holders.delete(holder);
        this.refresh(entry);
        this.publishActivity();
    }

    private scheduleRefresh(): void {
        if (this.refreshScheduled) return;
        this.refreshScheduled = true;
        // Zotero 7's plugin scope has no `queueMicrotask`.
        void Promise.resolve().then(() => {
            this.refreshScheduled = false;
            for (const entry of [...this.sessions.values()]) this.refresh(entry);
            this.publishActivity();
        });
    }

    /** Update the registry's record of a session (indexed thread, busy). An idle session nothing holds leaves the registry. */
    private refresh(entry: SessionEntry): void {
        if (entry.session.ended) return;
        const { session } = entry;
        // An operation found the chat deleted on the server: once the session
        // has unwound (no writer, no scheduled replacement), take the deletion
        // path, which refreshes the session itself.
        if (session.chatGoneOnServer && !currentWriter(session) && session.store.get(scheduledAutoResumeRunIdsAtom).size === 0) {
            this.reportChatGone(session);
            if (session.ended) return;
        }
        const threadId = session.store.get(currentThreadIdAtom);
        if (threadId !== entry.threadId) {
            const named = !!threadId && !entry.threadId;
            if (entry.threadId && this.byThread.get(entry.threadId) === entry) this.byThread.delete(entry.threadId);
            entry.threadId = threadId;
            if (threadId) {
                const other = this.byThread.get(threadId);
                if (other && other !== entry) logger(`agentRuns: two sessions show chat ${threadId}`, 1);
                else this.byThread.set(threadId, entry);
            }
            // The server named a new chat: every window lists it from now on,
            // and the session takes the name the list may already have.
            if (named) {
                Zotero.Beaver?.db?.chatDrafts?.nameChat(session.id, threadId!);
                Zotero.Beaver?.threads?.rememberNewChat(threadId!, session.store.get(currentThreadNameAtom), session.newChatProjectId);
            }
        }
        this.followSyncPause(entry);
        // A fill that ended while its run could not take the result.
        endFinishedJobWait(session);
        this.messages.settle(entry);
        const busy = sessionBusy(session);
        if (busy && !entry.busy) {
            entry.startedAt = Date.now();
            entry.admissionsAtStart = session.admissions;
            entry.knownCards = new Set(session.store.get(openParkedRunAtom)?.toolCallIds);
            if (threadId && this.shown(entry)) this.clearHistoryUpdate(threadId);
            entry.generation = Zotero.Beaver?.account?.getGeneration();
            entry.admissionsAtPark = null;
            // New work: what ended the last is no longer its cause.
            latchEndCause(entry, null);
        }
        if (busy && parkedOnJob(session)) entry.admissionsAtPark = session.admissions;
        const ended = !busy && entry.busy;
        entry.busy = busy;
        // Listed by when it began waiting on the user, as by when a response
        // ended: a chat that asks something sits at the top of its lists.
        const waiting = busy && !revoked(entry) && !!waitingOn(session);
        const began = waiting && entry.waitingSince === null;
        if (began && entry.threadId && this.responded(entry)) Zotero.Beaver?.threads?.touchThread(entry.threadId);
        if (began) entry.waitingSince = Date.now();
        else if (!waiting) entry.waitingSince = null;
        // While reconnecting or applying an answer, a parked card may be
        // temporarily absent. Reconcile it once the run waits or ends.
        if (threadId && !entry.endCause && this.responded(entry) && (waiting || ended)) {
            this.updateInputAttention(entry, threadId);
        }
        if (ended) this.responseEnded(entry);
        // A running agent-action operation keeps the session, and so does a
        // Stop still waiting for the stopped answer's citations.
        const writingActions = session.store.get(agentActionsInProgressAtom).size > 0;
        if (!busy && !writingActions && session.stopsSettling === 0 && entry.holders.size === 0) {
            this.messages.sessionEnds(entry);
            this.end(entry);
        }
    }

    private updateInputAttention(entry: SessionEntry, threadId: string): void {
        const pending = this.historyUpdates.get(threadId)?.cards;
        const ids = inputIds(entry.session);
        // Resolving just the new card leaves any earlier, acknowledged cards quiet.
        if (pending) for (const id of pending) if (!ids.has(id)) pending.delete(id);
        const added = [...ids].filter(id => !entry.knownCards.has(id));
        for (const id of added) entry.knownCards.add(id);
        if (added.length && !this.shown(entry)) {
            this.noteHistoryUpdate(threadId, new Set([...(pending ?? []), ...added]));
        } else if (pending?.size === 0) {
            this.clearHistoryUpdate(threadId);
        }
    }

    private publishActivity(): void {
        const snapshot = this.activitySnapshot();
        const key = JSON.stringify([
            snapshot.atCapacity,
            snapshot.entries.map((entry) => [entry.sessionId, entry.threadId, entry.awaiting, entry.waitingSince, entry.working]),
        ]);
        if (key === this.publishedActivity) return;
        this.publishedActivity = key;
        Zotero.Beaver?.runtime?.publish(RUN_ACTIVITY_EVENT, snapshot);
    }

    private publishUnseen(): void {
        const unseen = this.listUnseen();
        // The underlying records are bounded and can age out or be evicted.
        for (const [id, update] of this.historyUpdates) {
            if (!update.cards && unseen[id] !== 'finished') this.clearHistoryUpdate(id);
        }
        Zotero.Beaver?.runtime?.publish(UNSEEN_CHATS_EVENT, unseen);
    }

    /** Whether a window shows the session's chat, or showed it when the instance began to shut down (`cutOff`). */
    private shown(entry: SessionEntry): boolean {
        return entry.shownAtShutdown || [...entry.holders].some((holder) => this.viewers.has(holder));
    }

    /** Mark the response seen once a window viewing the session shows the chat's history (a load succeeded). */
    private markSeenIfShown(entry: SessionEntry): void {
        const { store } = entry.session;
        const threadId = store.get(currentThreadIdAtom);
        if (!threadId || !this.shown(entry)) return;
        const loaded = store.get(historyLoadedAtom);
        if (entry.waitingSince !== null || loaded) this.clearHistoryUpdate(threadId);
        if (!loaded) return;
        if (this.unseen.clear(threadId)) this.publishUnseen();
    }

    private markUnseen(threadId: string, outcome: UnseenOutcome): void {
        // A chat deleted meanwhile is not marked again.
        if (Zotero.Beaver?.presence?.isDeleted(threadId)) return;
        const userId = Zotero.Beaver?.account?.getSnapshot().session?.user?.id;
        if (!userId) return;
        if (this.unseen.mark(userId, threadId, outcome)) this.publishUnseen();
        if (outcome === 'finished') this.noteHistoryUpdate(threadId, null);
        else this.clearHistoryUpdate(threadId);
    }

    /**
     * Whether the server admitted a run in the session's current work, i.e. a
     * response ran. A message refused or failed before admission has its own notice.
     */
    private responded(entry: SessionEntry): boolean {
        return entry.session.admissions > entry.admissionsAtStart;
    }

    /**
     * The session's work ended. Tell the chat's list entry what the run parked
     * on, and mark the chat unseen if a response ran (`responded`) that no
     * window showed, did not park on cards and was not stopped quietly. An
     * outside `EndCause` decides first.
     */
    private responseEnded(entry: SessionEntry): void {
        const { session } = entry;
        const threadId = session.store.get(currentThreadIdAtom);
        const cause = entry.endCause;
        if (!threadId || cause?.kind === 'account' || cause?.kind === 'deleted') return;
        const responded = this.responded(entry);
        // Listed by when its response ended, as the server dates it.
        if (responded) Zotero.Beaver?.threads?.touchThread(threadId);
        if (cause?.kind === 'scope') {
            // Parked on the server as it was stopped: it needs the user.
            const parked = cause.parked ?? parkedCards(session);
            if (parked) Zotero.Beaver?.threads?.setAwaitingInput(threadId, parked);
            // Otherwise cut off (it may still have parked; the next list
            // load tells), whatever run the session shows last.
            else if (responded) this.reportEnd(entry, threadId, 'interrupted');
            return;
        }
        const parked = parkedCards(session);
        if (cause?.kind === 'quiet') this.notifications?.drop(threadId);
        Zotero.Beaver?.threads?.setAwaitingInput(threadId, parked);
        // A chat parked on a fill lists as responding: a wait that ends with
        // no resume since (the fill stopped, or its result dismissed) brings
        // nothing new, and is marked as little as a `stopChat`.
        const nothingSinceFill = entry.admissionsAtPark === session.admissions;
        if (parked || cause?.kind === 'quiet' || !responded || nothingSinceFill) return;
        this.reportEnd(entry, threadId, outcomeOf(session));
    }

    /** Announce a response's end (`RunEnded`), and mark it unseen if no window showed its chat. */
    private reportEnd(entry: SessionEntry, threadId: string, outcome: UnseenOutcome): void {
        // A partial run_complete can be followed by an error. Only the settled
        // response has an outcome, and a user cancellation is silent.
        const run = lastResponse(entry.session);
        const stopped = outcome === 'interrupted' ? !isInterruptedRun(run) : run?.error?.type === 'canceled';
        if (stopped && entry.endCause?.kind !== 'scope') this.notifications?.drop(threadId);
        else this.notifyChat(entry, outcome);
        const ended: RunEnded = { threadId, sessionId: entry.session.id, outcome, at: Date.now() };
        Zotero.Beaver?.runtime?.publish(RUN_ENDED_EVENT, ended);
        if (!this.shown(entry)) this.markUnseen(threadId, outcome);
    }

    /**
     * Sync stays paused while a run writes to the library (under the run's
     * key); let it resume once the run is no longer pending or is replaced.
     */
    private followSyncPause(entry: SessionEntry): void {
        const syncPause = Zotero.Beaver?.syncPause;
        if (!syncPause) return;
        const { get } = entry.session.store;
        const runId = get(activeRunAtom)?.id;
        const key = runId ? `chat:${sessionOwner(entry.session)}:${runId}` : null;
        const pending = !!key && get(isWSChatPendingAtom);
        const previous = entry.syncPause;
        if (previous?.key === key && previous?.pending === pending) return;
        if (previous && previous.key !== key) syncPause.scheduleResumeAfterRun(previous.key);
        entry.syncPause = key ? { key, pending } : null;
        if (!key) return;
        if (pending) syncPause.cancelScheduledResume(key);
        else syncPause.scheduleResumeAfterRun(key);
    }

    /**
     * Show what the instance did with kept write results in each session whose
     * chat holds their run or is its thread (a loading session holds no run yet).
     */
    private showUnrecordedResults(event: UnrecordedResultsEvent): Promise<unknown> {
        const shown = [...this.sessions.values()].filter(({ session, threadId }) => {
            const { get } = session.store;
            return (!!event.threadId && threadId === event.threadId)
                || get(activeRunAtom)?.id === event.runId
                || get(threadRunsAtom).some((run) => run.id === event.runId);
        });
        return Promise.all(shown.map(({ session }) => session.store.set(showUnrecordedResultsAtom, event)));
    }

    /** Take the chat an operation of `session` found gone on the server down the deletion path, once. */
    private reportChatGone(session: RunSession): void {
        const gone = session.chatGoneOnServer;
        if (!gone) return;
        session.chatGoneOnServer = null;
        try {
            Zotero.Beaver?.threads?.recordNotFound(gone.threadId, gone.generation, gone.error);
        } catch (error) {
            logger(`agentRuns: recording chat ${gone.threadId} as deleted failed: ${error}`, 1);
        }
    }

    /** The session leaves the registry: nothing holds it and it has nothing to do, or the instance shuts down. */
    private end(entry: SessionEntry): void {
        const { session } = entry;
        if (session.ended) return;
        // Report a chat found deleted at the latest now.
        if (!this.stopped) this.reportChatGone(session);
        if (session.ended) return;
        this.messages.drop(entry);
        const owner = sessionOwner(session);
        releaseWriter(session);
        session.ended = true;
        if (entry.threadId && !this.stopped && !revoked(entry)) {
            const hints = importHints(session.store.get(externalReferenceChecksAtom));
            if (hints.size) this.closedImportHints.set(entry.threadId, hints);
        }
        session.store.set(clearExternalReferenceCacheAtom);
        const now = Date.now();
        for (const [threadId, at] of this.recentStops) if (now - at >= STOP_SETTLE_MS) this.recentStops.delete(threadId);
        if (entry.threadId && now - session.lastStopAt < STOP_SETTLE_MS) this.recentStops.set(entry.threadId, session.lastStopAt);
        session.hooks = null;
        if (session.jobResumeTimer) clearTimeout(session.jobResumeTimer);
        session.jobResumeTimer = null;
        this.sessions.delete(session.id);
        for (const cleanup of entry.cleanups.splice(0)) {
            try {
                cleanup();
            } catch (error) {
                logger(`agentRuns: cleaning up session ${session.id} failed: ${error}`, 1);
            }
        }
        if (entry.threadId && this.byThread.get(entry.threadId) === entry) this.byThread.delete(entry.threadId);
        for (const [windowId, viewed] of this.views) if (viewed === session.id) this.views.delete(windowId);
        try {
            if (session.agentService.isConnected()) session.agentService.close(1000, 'Chat closed');
        } catch (error) {
            logger(`agentRuns: closing the socket of session ${session.id} failed: ${error}`, 1);
        }
        Zotero.Beaver?.mutations?.cancelOwner(owner);
        // Under every owner the session had (`sessionOwner`).
        Zotero.Beaver?.syncPause?.releaseOwnerRuns(`run:${session.id}`);
        Zotero.Beaver?.presence?.detach(sessionClaimHolder(session));
        logger(`agentRuns: session ${session.id} ended`, 3);
    }

    /** Why `entry` may not start a new response (`purpose`) now: too many other chats are `working`. */
    private capacityRefusal(entry: SessionEntry, purpose: WriterPurpose): { title: string; text: string } | null {
        // A chat that is working holds a slot already; one waiting on the
        // user or a fill takes one again for a new response.
        if (working(entry.session)) return null;
        const running = this.workingChats().size;
        if (running < this.capacity) return null;
        // A slot can be taken and released before the next scheduled refresh.
        // Publish the limit now so that release also clears the refusal notice.
        this.publishActivity();
        return { title: CAPACITY_TITLE, text: capacityText(purpose) };
    }

    private notifyChat(entry: SessionEntry, event: InputRequest | UnseenOutcome): void {
        const { session, generation } = entry;
        if (!this.notifications || this.stopped || session.ended || session.chatGoneOnServer || generation === undefined) return;
        const threadId = session.store.get(currentThreadIdAtom);
        if (!threadId) return;
        const name = session.store.get(currentThreadNameAtom)?.trim() || 'New chat';
        this.notifications.notify({ threadId, name, generation }, event);
    }

    /** What an operation requested by a session's run may do, captured per request. */
    private operationContext(entry: SessionEntry): OperationContext {
        const { session } = entry;
        const { store } = session;
        const runId = store.get(activeRunAtom)?.id;
        const currentPolicy = store.get(runApprovalPolicyAtom);
        const policy = currentPolicy ? { ...currentPolicy, approvedResources: new Set(currentPolicy.approvedResources) } : undefined;
        const account = Zotero.Beaver?.account;
        const generation = account?.getGeneration();
        const live = () => !session.ended && generation === Zotero.Beaver?.account?.getGeneration();
        return {
            accountGeneration: generation,
            userId: account?.getSnapshot().session?.user.id,
            onAttachmentResolved: (payload) => {
                if (live()) emitAttachmentResolved(session.agentService, payload);
            },
            owner: sessionOwner(session),
            threadId: store.get(currentThreadIdAtom),
            runId,
            fullAccess: !!policy && isFullAccessGrantedForRun(policy, runId ?? null),
            preference: (tool, data) => {
                if (policy && isActionApprovedForCurrentRun(policy, runId ?? null, tool, data)) return 'always_apply';
                return getDeferredToolPreference(tool, data);
            },
            ...citationContext(store.get),
            grantCreatedNote: (libraryId, zoteroKey) => {
                if (live() && runId && store.get(activeRunAtom)?.id === runId) {
                    store.set(grantCreatedNoteEditsForRunAtom, { runId, libraryId, zoteroKey });
                }
            },
        };
    }

    /** A row import can finish after its chat was left, closed or reopened. */
    recordCitationImport(sessionId: string, threadId: string | undefined, id: string, item: ZoteroItemReference, created = true): void {
        if (this.stopped || (threadId && Zotero.Beaver?.presence?.isDeleted(threadId))) return;
        const entry = this.sessions.get(sessionId) ?? (threadId && this.byThread.get(threadId));
        if (entry) {
            if (!revoked(entry)) entry.session.store.set(markExternalReferenceImportedAtom, id, item, created ? 'explicit' : 'duplicate');
        } else if (threadId && (created || isGroupCopy(item))) {
            const hints = this.closedImportHints.get(threadId) ?? new Map<string, ReferenceCheck>();
            hints.set(id, { status: 'checking', knownItem: item });
            this.closedImportHints.set(threadId, hints);
        }
    }
}

/** A value reduced to what a diagnostics read needs. */
function summarize(value: unknown): unknown {
    // Duck-typed: a window may have set the value, and its Map is not this realm's.
    if (value && typeof value === 'object' && typeof (value as { size?: unknown }).size === 'number') {
        return { size: (value as { size: number }).size };
    }
    if (Array.isArray(value)) return { length: value.length };
    if (value && typeof value === 'object') return 'id' in value ? { id: (value as { id: unknown }).id } : '[object]';
    return value;
}
