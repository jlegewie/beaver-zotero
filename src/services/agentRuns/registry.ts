/**
 * The instance's run sessions (`addon.agentRuns`).
 *
 * Chat runs execute in the plugin realm. A session covers one chat: it is
 * created when a window opens the chat (or starts a new one), and every run of
 * that chat happens in it. Windows view sessions: a window shows one chat at
 * a time and views that chat's session, any number of windows may view the
 * same one, and a session with work going needs none. Switching chats or
 * closing a window only changes what is viewed; the session goes on, and
 * leaves the registry once nothing views it and it has nothing left to do.
 *
 * What ends runs early is decided here as well: the account changing or a
 * library leaving the searchable scope (`closeAll`), and the instance shutting
 * down (`shutdown`).
 *
 * Thread lists and the chat-history button read the sessions' activity
 * (`activitySnapshot`, published as `agent-runs:activity`): which chats have
 * a run going, which of those wait for the user, and whether the limit on
 * chats working at once is reached. They also read the chats whose response
 * ended while no window showed them (`listUnseen`, published as
 * `agent-runs:unseen`), kept on the device until the user opens each one.
 */

import { atom, createStore } from 'jotai/vanilla';
import { AgentService, agentRunService } from '@beaver/agent-core/transport/agentService';
import { activeRunAtom, currentThreadIdAtom, currentThreadNameAtom, threadRunsAtom, toolResultsMapAtom } from '@beaver/agent-core/run-state/atoms';
import { openParkedRunAtom } from '@beaver/agent-core/run-state/parkedRun';
import { pendingQuestionsAtom } from '@beaver/agent-core/run-state/pendingQuestions';
import { pendingBatchApprovalsAtom } from '@beaver/agent-core/run-state/pendingBatchApprovals';
import { pendingTableCardsAtom } from '@beaver/agent-core/run-state/pendingTableCards';
import { pendingCreditConfirmationsAtom } from '@beaver/agent-core/run-state/pendingCreditConfirmations';
import { TABLE_FILL_CHANGED_EVENT } from '@beaver/agent-core/protocol/tableFillProtocol';
import { logger } from '@beaver/agent-core/platform/logger';
import { isRunActive, type AgentRun } from '@beaver/agent-core/agents/types';
import { isJobDeferral } from '@beaver/agent-core/protocol/jobCallProtocol';
import type { ModelConfig } from '@beaver/agent-core/types/models';
import type { MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import { createZoteroDataProvider } from '../zoteroDataProvider';
import { getDeferredToolPreference, getSearchableLibraryIds } from '../agentDataProvider/utils';
import type { OperationContext } from '../agentDataProvider/operationContext';
import type { InstanceAccount } from '../instanceAccount';
import type { AwaitingInput } from '../threads/awaitingInput';
import { RUN_ACTIVITY_EVENT, UNSEEN_CHATS_EVENT, type RunActivity, type RunActivitySnapshot, type UnseenChats, type UnseenOutcome } from './runActivity';
import { UnseenChatRecords, type UnseenRecordStorage } from './unseenChatRecords';
import { RunSession } from './runSession';
import { createSessionPort, sessionBusy, sessionOwner, type SessionPort } from './sessionPort';
import { createViewerRunHost, type RunViewer } from './runViewer';
import { sessionStateAtoms } from './sessionState';
import { currentWriter, releaseWriter, sessionClaimHolder } from './threadWriter';
import { emitAttachmentResolved } from './attachmentResolvedEvent';
import { copyIn } from './copyIn';
import { externalReferenceItemMappingAtom, externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import type { ExternalRefContext } from '../../utils/noteCitationExpand';
import { libraryRefForLibraryID, resolveLibraryRef } from '../../utils/libraryIdentity';
import { forgetInterruptedThread } from '../../utils/interruptedThreadPrefs';
import { pendingApprovalsAtom } from './pendingApprovals';
import { UnrecordedResults } from './unrecordedResults';
import { ACTION_CLAIMS_EVENT, ActionClaims } from './actionClaims';
import { UNSENT_MESSAGES_EVENT, UnsentMessages, type UnsentDraft, type UnsentMessage, type UnsentNotice } from './unsentMessages';
import { WindowLifetimes } from './windowLifetimes';
import type { PendingMessage, WriterPurpose } from './runSession';
import { parkedAnswersInFlightAtom } from './parkedRuns';
import { historyLoadedAtom, readAdmissionHistory, threadConflictAtom } from './threadAdmission';
import { jobWaitAtom } from './jobWait';
import {
    grantCreatedNoteEditsForRunAtom,
    isActionApprovedForCurrentRun,
    isFullAccessGrantedForRun,
    runApprovalPolicyAtom,
} from './runApprovalPolicy';
import {
    abandonActiveRunLocallyAtom,
    buildModelSelectionOptions,
    closeWSConnectionAtom,
    closeWSConnectionForShutdownAtom,
    endFinishedJobWait,
    isWSChatPendingAtom,
    isWSConnectedAtom,
    noteShutdownCutOffAtom,
    parkableRunId,
    releaseApprovalVerdictAtom,
    requestJobResume,
    retryPendingRunIdAtom,
    scheduledAutoResumeRunIdsAtom,
} from './runEngine';

/** Why `closeAll` stops every run: the account changed, or a library left the searchable scope. */
type StopCause = 'account' | 'scope';

/**
 * What ended a session's work from outside its own course, latched on the
 * session from the moment the stop is asked for. A session can take a while
 * to settle after the stop (a retry committing, a connection loop winding
 * down); the cause decides what its end tells the lists, whenever that end
 * comes:
 *
 * - `deleted`: the chat is gone. Not listed, not counted toward the limit,
 *   never marked, its list entry left alone. Never cleared.
 * - `account`: another account signed in. The same as `deleted` until the
 *   session takes on new work.
 * - `scope`: a library left the searchable scope. Listed and counted while
 *   it settles. Its end is marked `interrupted` unless it waited only on
 *   cards (`parked`): such a run parks on the server, so its list entry
 *   needs the user and it is not marked.
 * - `list`: the user stopped it from a chat list, or a delete stopped it
 *   before the server confirmed the delete. Listed and counted while it
 *   settles; its end is not marked.
 * - `shutdown`: the instance is shutting down. Whether its chat is marked
 *   was decided as the shutdown began (`cutOff`); its end marks nothing.
 *
 * Only new work starting clears a cause. A later cause replaces a latched
 * one only when it ranks higher (`deleted` > `account` > `scope` = `list`):
 * the first of two equal causes stands, so a response the user stopped is
 * not marked when a scope change follows, and the cards read live by the
 * first scope stop are kept.
 */
type EndCause =
    | { kind: 'account' }
    | { kind: 'scope'; parked: AwaitingInput | null }
    | { kind: 'list' }
    | { kind: 'shutdown' }
    | { kind: 'deleted' };

const END_CAUSE_RANK: Record<EndCause['kind'], number> = { list: 1, scope: 1, shutdown: 1, account: 2, deleted: 3 };

/** How long after a Stop the server may still be ending the stopped response. */
const STOP_SETTLE_MS = 30_000;

/** Chats that may have a run going at once (`setCapacity` changes it, for tests). */
export const DEFAULT_RUN_CAPACITY = 4;


/** A message started with no window (`InstanceAgentRuns.submit`). */
export interface ApiSubmission {
    text: string;
    /**
     * Zotero items, as references. Only those in a searchable library are
     * sent, as bare references; any other kind of attachment is left out.
     */
    attachments?: MessageAttachment[];
    /** The model; the account's default when absent. */
    model?: ModelConfig | null;
    origin: { kind: 'api'; label: string };
}

/** What a run started with no window may attach: Zotero items (`item`) and attachments (`source`). */
const API_ATTACHMENT_TYPES = new Set<string>(['item', 'source']);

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
    /** Set for a run started with no window: every write waits for approval, and nothing grants more. */
    askEveryWrite: boolean;
    /** The external-reference mappings of the last window that stopped viewing the session. */
    leftReferences: ExternalRefContext | null;
    busy: boolean;
    startedAt: number;
    /** The session's `admissions` when its current work started: more since means a response ran. */
    admissionsAtStart: number;
    /** What ended the session's work from outside, if anything did (`EndCause`). */
    endCause: EndCause | null;
    /** A window showed the session's chat when the instance began to shut down (`beginShutdown`). */
    shownAtShutdown: boolean;
    /**
     * What the shutdown, as it began, marked the chat for: its live run cut
     * off (`run`), reconciled once its socket closes (`settleCutOffMark`), or
     * its fill (`fill`).
     */
    cutOffMark: 'run' | 'fill' | null;
    /** The shutdown closed the session's socket (`closeForShutdown`). */
    closedForShutdown: boolean;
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

/**
 * The open cards of the run a session parked, counted by kind as
 * `awaiting_input` counts them; null when it parked on none (or did not park).
 */
function parkedCards(session: RunSession): AwaitingInput | null {
    const open = session.store.get(openParkedRunAtom);
    if (!open) return null;
    const counts: Record<string, number> = {};
    for (const deferral of open.deferrals) {
        if (!isJobDeferral(deferral)) counts[deferral.kind] = (counts[deferral.kind] ?? 0) + 1;
    }
    return Object.keys(counts).length ? counts : null;
}

/** How the last response of a session ended, for a chat no window showed. */
function outcomeOf(session: RunSession): UnseenOutcome {
    const { get } = session.store;
    const run = get(activeRunAtom) ?? get(threadRunsAtom).at(-1);
    if (run?.status === 'completed' || run?.status === 'parked') return 'finished';
    return run?.status === 'error' ? 'failed' : 'interrupted';
}

/**
 * A session parked on a fill: it waits for the fill with no socket and no run
 * going. Once the fill's result starts resuming the run, it counts again.
 */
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
 * Whether a session is working, which is what the limit on chats at once
 * counts: it has work going that waits neither on the user (an open card,
 * live; a parked run has no work going) nor on a fill. Starting a resume
 * counts again. A working chat is listed as responding, with Stop, whatever
 * cards of its parked run still show (`activitySnapshot`).
 */
function working(session: RunSession): boolean {
    if (!sessionBusy(session) || parkedOnJob(session)) return false;
    if (session.parkedResumeStarting || applyingAnswers(session)) return true;
    return !awaitingOf(session) && !waitsOnFill(session);
}

/**
 * A resume that still applies the answers it carries (some of their calls
 * have yet to return): the parked run's other cards stay on screen meanwhile,
 * but the run does not wait on them yet.
 */
function applyingAnswers(session: RunSession): boolean {
    const { get } = session.store;
    const inFlight = get(parkedAnswersInFlightAtom);
    if (inFlight.size === 0 || !isRunActive(get(activeRunAtom))) return false;
    const results = get(toolResultsMapAtom);
    return [...inFlight].some((toolCallId) => !results.has(toolCallId));
}

/**
 * A session of a previous account's chat, or of a deleted chat, while it
 * still settles: it is neither listed nor counted.
 */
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

/** The run `runId` as the session shows it, if it does. */
function shownRun(session: RunSession, runId: string): AgentRun | null {
    const { get } = session.store;
    return [get(activeRunAtom), ...get(threadRunsAtom)].find((run) => run?.id === runId) ?? null;
}

/**
 * Whether a card's message is still unsent: the session shows its run as
 * failed or stopped, or no longer at all (the chat's saved history replaced
 * it). A run the server turned out to have saved shows as finished.
 */
function stillUnsent(message: MessageOnCard): boolean {
    const run = shownRun(message.entry.session, message.runId);
    return !run || run.status === 'error' || run.status === 'canceled';
}

/** Take a run the server never admitted out of the session's chat. */
function removeRun(session: RunSession, runId: string): void {
    const { store } = session;
    if (store.get(activeRunAtom)?.id === runId) store.set(activeRunAtom, null);
    store.set(threadRunsAtom, (runs) => (runs.some((run) => run.id === runId) ? runs.filter((run) => run.id !== runId) : runs));
}

/**
 * How the run of a session's pending message ended before the server
 * admitted it, if it has: failed, stopped, or taken out of the chat with no
 * failed run in its place.
 */
function pendingRunEnd(session: RunSession, pending: PendingMessage): 'error' | 'canceled' | 'removed' | null {
    const run = shownRun(session, pending.runId);
    if (!run) return 'removed';
    return run.status === 'error' || run.status === 'canceled' ? run.status : null;
}

/**
 * Whether chat `threadId` of `session` is gone or going: being deleted in
 * this Zotero (`here`), found gone on the server by an operation of the
 * session (`elsewhere`), or recorded deleted (`deleted`); null otherwise.
 */
function chatGoing(session: RunSession, threadId: string): 'here' | 'elsewhere' | 'deleted' | null {
    if (!threadId) return null;
    const presence = Zotero.Beaver?.presence;
    if (presence?.isBeingDeleted(threadId)) return 'here';
    if (session.chatGoneOnServer?.threadId === threadId) return 'elsewhere';
    return presence?.isDeleted(threadId) ? 'deleted' : null;
}

/**
 * A message a window sends, from the click until its outcome is known: the
 * server admitted it, or it was not sent. Only then is it dropped, or given
 * back to its chat (`giveBack`).
 */
interface SendRecord {
    entry: SessionEntry;
    /** The window that sent it, while it is open. */
    windowId: string | null;
    draft: UnsentDraft;
    /** Its run, once installed. */
    runId: string | null;
    /**
     * It goes no further on its way: the user stopped it, or its window
     * closed, before its run was installed (`SessionPort.sendGoesOn`).
     */
    ended?: boolean;
    /** Why the chat refused it, as its notice said (`RunSession.messageRefused`). */
    refusal?: { title: string; text: string };
}

/**
 * A message whose run failed, or was stopped, before the server admitted it,
 * while its session shows that run: the run's card, with Retry, is where the
 * message is (`InstanceAgentRuns.failedBeforeAdmission`).
 */
interface MessageOnCard {
    entry: SessionEntry;
    windowId: string | null;
    draft: UnsentDraft;
    runId: string;
    /** Why the server refused it, when it said so. */
    reason: string | null;
    /** Whether a window showed the chat when it failed, or the user stopped it: the user saw the card. */
    seen: boolean;
}

/** A message on its way back to its chat (`InstanceAgentRuns.giveBack`). */
interface ReturnedMessage {
    entry: SessionEntry;
    /** The window that sent it (or retried it), while that window is open. */
    windowId: string | null;
    draft: UnsentDraft;
    /** Its run, when one was installed: the server may have admitted it. */
    runId: string | null;
    /** What the notice says the cause was, if anything. */
    reason?: string | null;
}

/**
 * How `giveBack` returns a message to its chat. Every way a message fails
 * (a refusal, the limit, a failure or Stop before the server admitted it, a
 * card that left the chat, a scope change, its window closing) comes down to
 * one of these:
 *
 * - `tell`: kept for its chat, and the window that sent it says so (the
 *   "Message not sent" notice).
 * - `quiet`: kept, nothing said: the user stopped it, or saw it fail on its
 *   card.
 * - `refused`: the server said it refused it, so it certainly was not saved;
 *   kept, with the notice.
 *
 * Unless refused, a message whose run was installed may have reached the
 * server: the server is asked for the run first, and a run it saved is not
 * given back. An account change gives nothing back: the previous account's
 * messages are dropped before its runs are stopped (`forgetMessages`), and
 * one whose server lookup is still out is dropped when the answer comes.
 */
type GiveBackMode = 'tell' | 'quiet' | 'refused';

/**
 * The message box content an edited message stands for: its text, and the
 * items, collections and views it attaches. Used to follow an edited retry
 * like a fresh send.
 */
function draftFromPrompt(prompt: { content?: string; attachments?: MessageAttachment[] }): UnsentDraft {
    const items: UnsentDraft['items'] = [];
    const collections: UnsentDraft['collections'] = [];
    const views: UnsentDraft['views'] = [];
    const fileKeys: string[] = [];
    const addItem = (ref: { library_ref?: string | null; library_id?: number | null }, key: string) => {
        const libraryId = resolveLibraryRef(ref);
        if (libraryId != null) items.push({ libraryId, key });
    };
    for (const attachment of prompt.attachments ?? []) {
        if (attachment.type === 'collection') collections.push(copyIn(attachment));
        else if (attachment.type === 'saved_search' || attachment.type === 'special_collection') views.push(copyIn(attachment));
        else if (attachment.type === 'external_file') fileKeys.push(attachment.ext_key);
        else if (attachment.type === 'table') {
            // A table is the Zotero item its key names: `<library ref>-<item key>`.
            const split = attachment.reference.key.lastIndexOf('-');
            if (split > 0) addItem({ library_ref: attachment.reference.key.slice(0, split) }, attachment.reference.key.slice(split + 1));
        } else addItem(attachment, attachment.zotero_key);
    }
    return {
        content: prompt.content ?? '',
        pills: [],
        items,
        automaticItemKeys: [],
        collections,
        automaticCollections: [],
        views,
        files: [],
        fileKeys,
        readerAction: null,
    };
}

/** How often, and how far apart, the server is asked whether it saved a message's run before it is given back. */
const ADMISSION_LOOKUPS = 3;
const ADMISSION_LOOKUP_DELAY_MS = 2_000;

/**
 * Whether the server saved run `runId`: in its chat's history, or for a new
 * chat the server may have named without the client hearing, by the run's id.
 * `unknown` when the lookup failed or the chat's history still reserves the
 * run without holding it.
 */
async function runOnServer(threadId: string | null, runId: string): Promise<{ found: 'saved' | 'absent' | 'unknown'; threadId?: string | null }> {
    try {
        if (!threadId) {
            const { run } = await agentRunService.getRun(runId);
            return run ? { found: 'saved', threadId: run.thread_id ?? null } : { found: 'absent' };
        }
        const history = await readAdmissionHistory(threadId);
        if (history.runs.some((run) => run.id === runId)) return { found: 'saved', threadId };
        const { activity } = history;
        return { found: activity.state === 'active' && (!activity.run_id || activity.run_id === runId) ? 'unknown' : 'absent' };
    } catch (error) {
        if (!threadId && (error as { status?: number } | null)?.status === 404) return { found: 'absent' };
        logger(`agentRuns: reading run ${runId} to settle an unsent message failed: ${error}`, 1);
        return { found: 'unknown' };
    }
}

/**
 * The server saved run `runId`, which the session took out of its chat (chat
 * `threadId`): the chat offers the user a refresh, as when the server has
 * newer messages, which loads it with the run. Only for the chat the session
 * still is, while it has nothing going (a message on its way would meet the
 * same difference at the server), and unless a load since shows the run
 * already. A new chat the server named without the session hearing it is
 * found in the chat lists.
 */
function markSavedElsewhere(session: RunSession, threadId: string | null | undefined, runId: string): void {
    if (!threadId || session.ended || session.store.get(currentThreadIdAtom) !== threadId || sessionBusy(session)) return;
    if (shownRun(session, runId)) return;
    session.store.set(threadConflictAtom, 'thread_tail_mismatch');
}

/** What became of a message given back (`InstanceAgentRuns.giveBack`). */
interface GiveBackOutcome {
    /** Kept for its chat; `saved`: the server has its run (in chat `threadId`); `dropped`: the account changed. */
    outcome: 'kept' | 'saved' | 'dropped';
    threadId?: string | null;
}

/** The title of what the limit on chats at once refuses, as the Send button's tooltip says it too. */
const CAPACITY_TITLE = 'Too many chats are responding';

/** What the limit on chats at once refuses, said for each thing it refuses. */
function capacityText(running: number, purpose: WriterPurpose | 'submit'): string {
    const others = running === 1 ? 'Another chat is responding' : `${running} other chats are responding`;
    switch (purpose) {
        case 'retry':
            return `${others}, so this response was not retried. Wait for one to finish, or stop one, then retry.`;
        case 'edit':
            return `${others}, so your edited message was not sent. Wait for one to finish, or stop one, then send it again. Your edit is kept.`;
        case 'continue':
            return `${others}, so this response was not continued. Wait for one to finish, or stop one, then continue.`;
        case 'submit':
            return `${others}. Wait for one to finish, or stop one, then try again.`;
        default:
            return `${others}. Wait for one to finish, or stop one, then send again. Your message is kept.`;
    }
}

let openSeq = 0;

/** How long a windowless submit waits for the server to admit its run. */
const ADMISSION_WAIT_MS = 30_000;

/**
 * Resolves once the server admitted the new chat's run (it named the chat),
 * or the run stopped going, or after `ADMISSION_WAIT_MS`.
 */
function admission(port: SessionPort): Promise<void> {
    const settled = () => !!port.get('currentThreadId') || !port.get('isWSChatPending');
    if (settled()) return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            unsubscribe.forEach((stop) => stop());
            resolve();
        };
        const check = () => {
            if (settled()) done();
        };
        const timer = setTimeout(done, ADMISSION_WAIT_MS);
        const unsubscribe = [port.sub('currentThreadId', check), port.sub('isWSChatPending', check)];
    });
}

/**
 * The attachments a run started with no window may send: Zotero items and
 * attachments that exist in a searchable library, each as the bare reference,
 * its library as its portable reference names it. Anything else is left out.
 * The library scope is checked first, so nothing is looked up in an excluded
 * library.
 */
function apiAttachments(input: unknown): MessageAttachment[] {
    if (!Array.isArray(input)) return [];
    const searchable = new Set(getSearchableLibraryIds());
    return input.flatMap((attachment): MessageAttachment[] => {
        if (!attachment || typeof attachment !== 'object') return [];
        const ref = attachment as { type?: unknown; library_ref?: unknown; library_id?: unknown; zotero_key?: unknown };
        if (typeof ref.type !== 'string' || !API_ATTACHMENT_TYPES.has(ref.type) || typeof ref.zotero_key !== 'string') return [];
        const libraryId = resolveLibraryRef({
            library_ref: typeof ref.library_ref === 'string' ? ref.library_ref : null,
            library_id: typeof ref.library_id === 'number' ? ref.library_id : null,
        });
        if (libraryId == null || !searchable.has(libraryId)) return [];
        // Checks existence without loading the item.
        if (typeof Zotero.Items.getIDFromLibraryAndKey(libraryId, ref.zotero_key) !== 'number') return [];
        const libraryRef = libraryRefForLibraryID(libraryId) ?? undefined;
        return [{ type: ref.type, library_id: libraryId, zotero_key: ref.zotero_key, library_ref: libraryRef } as MessageAttachment];
    });
}

export class InstanceAgentRuns {
    /** Results of the sessions' writes that never reached the server, kept with no window too. */
    readonly unrecorded = new UnrecordedResults();
    /** The agent actions a window is applying or undoing, so no other window starts on them. */
    readonly actionClaims = new ActionClaims((actionIds) => Zotero.Beaver?.runtime?.publish(ACTION_CLAIMS_EVENT, actionIds));
    /** Messages the server never took, kept for their chats with no window too. */
    private readonly unsent = new UnsentMessages((kept) => Zotero.Beaver?.runtime?.publish(UNSENT_MESSAGES_EVENT, kept));
    /** Messages windows are sending, until each one's outcome is known (`SendRecord`). */
    private readonly sends = new Map<string, SendRecord>();
    /** Messages that failed or were stopped before the server admitted them, on their run's card, by send token. */
    private readonly onCard = new Map<string, MessageOnCard>();
    /** Messages on their way back to their chat while the server is asked whether it saved their run (`keepUnlessSaved`). */
    private readonly returning = new Set<{ threadId: string | null; windowId: string | null; draft: UnsentDraft }>();
    private sendSeq = 0;
    private readonly sessions = new Map<string, SessionEntry>();
    private readonly byThread = new Map<string, SessionEntry>();
    private readonly viewers = new Map<string, RunViewer>();
    /** The attached windows: the plugin realm waits on none of their promises beyond their detach. */
    private readonly lifetimes = new WindowLifetimes();
    /** The window each viewer belongs to, for waits on its promises. */
    private readonly windowOfViewer = new WeakMap<RunViewer, string>();
    /** The session each window views. */
    private readonly views = new Map<string, string>();
    /**
     * When a Stop was last asked of a chat whose session has ended since, by
     * thread id, for `STOP_SETTLE_MS`: a delete still waits for the server
     * to end that response (`stopForDeletion`).
     */
    private readonly recentStops = new Map<string, number>();
    private readonly cleanups: Array<() => void> = [];
    private disposed = false;
    /** Set once `shutdown` ended the sessions: none is created afterwards. */
    private stopped = false;
    /** Set once the instance began to shut down (`beginShutdown`). */
    private closing = false;
    private capacity = DEFAULT_RUN_CAPACITY;
    private unsubscribeAccount: (() => void) | null = null;
    private refreshScheduled = false;
    private publishedActivity = '';
    /** Chats whose response ended while no window showed them, kept on the device. */
    private readonly unseen: UnseenChatRecords;

    /** `unseenStorage` keeps the unseen marks somewhere other than their preference (tests). */
    constructor(options: { unseenStorage?: UnseenRecordStorage } = {}) {
        this.unseen = new UnseenChatRecords(options.unseenStorage);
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
                // Another account's chats: its unsent messages go, not back
                // to a box, and its Stops hold no delete of the next account.
                this.forgetMessages();
                this.actionClaims.clear();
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
            // The marks of chats not seen, and the write results kept for the
            // server, belong to the account that ran them. A restored session
            // also starts a new generation, so the account is told apart by
            // its user, not by the generation.
            const nextUserId = snapshot.session?.user?.id ?? null;
            if (nextUserId !== userId) {
                userId = nextUserId;
                if (userId) {
                    this.unseen.keepOnly(userId);
                    this.unrecorded.keepOnly(userId);
                }
                this.publishUnseen();
            }
            // Write results kept for this account go to the server once it is
            // signed in and its library scope is known, without waiting for a
            // window to load one of its chats.
            if (!nextUserId || !snapshot.scopeReady) resultsSentFor = null;
            else if (resultsSentFor !== snapshot.generation) {
                resultsSentFor = snapshot.generation;
                // The scope is known: what it no longer covers goes before anything is sent.
                this.unrecorded.dropExcluded();
                this.unrecorded.resume();
            }
        });
        // A fill a session waits on may have ended: its parked run resumes,
        // or, when its run can no longer take the result, the wait ends.
        const runtime = Zotero.Beaver?.runtime;
        if (runtime) {
            this.cleanups.push(runtime.subscribe(TABLE_FILL_CHANGED_EVENT, (snapshot: { job_id?: string; state?: string }) => {
                // Whether a run waiting on its fill counts toward the limit
                // follows the fill's state.
                this.scheduleRefresh();
                if (snapshot?.state !== 'done') return;
                for (const { session } of this.sessions.values()) {
                    if (session.store.get(jobWaitAtom)?.jobId === snapshot.job_id) requestJobResume(session);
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

    /**
     * The session of `threadId` (a new chat's for null), created when there is
     * none, held for `holder` until it is released or the holder views
     * another. Holding keeps an idle session in the registry.
     */
    acquire(holder: string, threadId: string | null): SessionPort {
        if (this.stopped) throw new Error('Agent runs are shut down');
        let entry = threadId ? this.byThread.get(threadId) : undefined;
        if (!entry) entry = this.create(threadId);
        entry.holders.add(holder);
        return this.portFor(entry, holder);
    }

    /**
     * Show `sessionId` in `windowId`: the window views that session from now
     * on, and stops viewing the one it showed before. Returns the window's
     * port of the session.
     */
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

    /** Release what `holder` held of `sessionId`. */
    release(holder: string, sessionId: string): void {
        this.drop(sessionId, holder);
    }

    /** The session window `windowId` views, if any. */
    viewedSession(windowId: string): string | null {
        return this.views.get(windowId) ?? null;
    }

    /** The session of `threadId`, if one is in the registry. */
    sessionForThread(threadId: string): SessionPort | null {
        const entry = this.byThread.get(threadId);
        return entry ? entry.port : null;
    }

    /**
     * The window closed: it views nothing any more and its viewer is gone.
     * Its sessions go on; one with nothing to do leaves the registry. What
     * the window held of them goes with it: its holds on sessions (a chat it
     * was loading), the claim of an approval verdict it was answering, and
     * every wait on one of its promises (`WindowLifetimes`), so a message it
     * was preparing ends, and a run it started goes on as the session's.
     */
    detachWindow(windowId: string): void {
        const viewed = this.views.get(windowId);
        this.views.delete(windowId);
        // Windows close as the instance shuts down: the chat this one showed
        // was on screen when its response was cut off (`shutdown`).
        const shown = viewed && this.closing ? this.sessions.get(viewed) : undefined;
        if (shown) shown.shownAtShutdown = true;
        const holdPrefix = `${windowId}:`;
        for (const entry of [...this.sessions.values()]) {
            if (entry.originWindowId === windowId) entry.originWindowId = null;
            if (entry.issuerWindowId === windowId) entry.issuerWindowId = null;
            if (entry.session.verdictWindow === windowId) entry.session.store.set(releaseApprovalVerdictAtom);
            for (const holder of [...entry.holders]) {
                if (holder.startsWith(holdPrefix)) this.drop(entry.session.id, holder);
            }
        }
        // Its sends whose run is installed go on. One it was still preparing
        // goes with the window, which prepared it: its preparation ends with
        // the window (`WindowLifetimes`), which frees what that preparation
        // held of its chat and nothing another window's send holds, and its
        // text is given back once the session has nothing left to do
        // (`settleSends`).
        let disowned = false;
        for (const send of this.sends.values()) {
            if (send.windowId !== windowId) continue;
            send.windowId = null;
            // Its window prepared it: it goes no further unless its run is installed.
            if (!send.runId) send.ended = true;
            disowned = true;
        }
        // Its chat may be one the window no longer showed: every session is
        // brought up to date, so a send that never went is given back there.
        if (disowned) this.scheduleRefresh();
        // While the window still has its viewer: the session keeps what it showed.
        if (viewed) this.drop(viewed, windowId);
        this.viewers.delete(windowId);
        this.unsent.windowClosed(windowId);
        this.actionClaims.windowDetached(windowId);
        this.lifetimes.detach(windowId);
    }

    /** The messages kept because they were not sent, for diagnostics: where each is kept, and its text. */
    listUnsentMessages(): Array<{ threadId: string | null; windowId: string | null; content: string; items: number }> {
        return this.unsent.list().map(({ threadId, windowId, draft }) => ({ threadId, windowId, content: draft.content, items: draft.items.length }));
    }

    /** The messages on a failed run's card, for diagnostics: their chat, run and text. */
    listMessagesOnCards(): Array<{ threadId: string | null; sessionId: string; runId: string; content: string; seen: boolean }> {
        return [...this.onCard.values()].map(({ entry, runId, draft, seen }) => ({
            threadId: entry.session.store.get(currentThreadIdAtom),
            sessionId: entry.session.id,
            runId,
            content: draft.content,
            seen,
        }));
    }

    /**
     * The message kept for `threadId` (for a new chat, null) that was never
     * sent, taken as window `windowId` shows that chat; null when none is.
     */
    takeUnsentMessage(windowId: string, threadId: string | null): UnsentDraft | null {
        return this.unsent.take(threadId, windowId);
    }

    /** The message `takeUnsentMessage` would take, left kept. */
    peekUnsentMessage(windowId: string, threadId: string | null): UnsentDraft | null {
        return this.unsent.peek(threadId, windowId);
    }

    /** Stop every session's run (account change, library scope loss). Sessions stay while viewed. */
    closeAll(reason: string, cause: StopCause = 'scope'): void {
        for (const entry of [...this.sessions.values()]) {
            const { session } = entry;
            // A message the server has yet to admit, and one on a failed
            // run's card, go back to their chat unless the server has their
            // run. Their runs leave the chat at once: a Retry would resend
            // what was read for them, and the message may be on its way back
            // to the box. A run the server turns out to have saved is shown
            // once the user refreshes the chat (`markSavedElsewhere`):
            // nothing here moves a window or reloads a chat.
            const pending = session.pendingMessage;
            session.pendingMessage = null;
            const send = pending && this.sends.get(pending.token);
            const returned: ReturnedMessage[] = [];
            if (pending && send) {
                this.sends.delete(pending.token);
                returned.push({ ...send, runId: pending.runId, reason });
            }
            const onCard = [...this.onCard].filter(([, message]) => message.entry === entry);
            onCard.forEach(([token]) => this.onCard.delete(token));
            for (const [, message] of onCard) if (stillUnsent(message)) returned.push({ ...message, reason });
            for (const message of returned) {
                removeRun(session, message.runId!);
                void this.giveBack(message, 'tell').then((result) => {
                    if (result.outcome === 'saved') markSavedElsewhere(session, result.threadId, message.runId!);
                });
            }
            // Read before the run is stopped: a run waiting only on cards
            // parks on the server when its socket closes.
            latchEndCause(entry, cause === 'account'
                ? { kind: 'account' }
                : { kind: 'scope', parked: parkableRunId(session.store.get, session) ? awaitingOf(session) : null });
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
     * Stop the response of `threadId` from a chat list, as the Stop button in
     * that chat would in its state: a chat parked on a fill stops the fill
     * and waits no more; any other stops its run (and the fill the run
     * waits on). The chat is not opened, and its end is not marked unseen.
     * Resolves with whether there was anything to stop.
     */
    async stopChat(threadId: string): Promise<boolean> {
        const entry = this.byThread.get(threadId);
        if (!entry || !sessionBusy(entry.session)) return false;
        const { session } = entry;
        latchEndCause(entry, { kind: 'list' });
        logger(`agentRuns: stopping session ${session.id} from a chat list`, 3);
        if (parkedOnJob(session)) {
            const wait = session.store.get(jobWaitAtom);
            if (wait) Zotero.Beaver?.tableFills?.stop(wait.jobId);
            session.store.set(jobWaitAtom, null);
            return true;
        }
        try {
            await session.store.set(closeWSConnectionAtom, null);
        } catch (error) {
            logger(`agentRuns: stopping the run of chat ${threadId} failed: ${error}`, 1);
        }
        return true;
    }

    /**
     * The chat is about to be deleted: stop what its session has going as
     * Stop does (the run is cancelled on the server), and the fills its runs
     * started, which keep the answers they already wrote. Nothing resumes in
     * the chat afterwards. Resolves once the cancel is sent, with whether the
     * server may still be ending a response of the chat: one was going, a
     * fill was, the session still settles (a retry committing), or a Stop in
     * any window was asked of it within `STOP_SETTLE_MS`.
     */
    async stopForDeletion(threadId: string): Promise<boolean> {
        const entry = this.byThread.get(threadId);
        const busy = !!entry && sessionBusy(entry.session);
        const lastStopAt = entry?.session.lastStopAt || this.recentStops.get(threadId) || 0;
        const stoppedLately = Date.now() - lastStopAt < STOP_SETTLE_MS;
        let stopping: Promise<void> | undefined;
        if (entry && busy) {
            const { store } = entry.session;
            // Its end is no news to mark. Stopped quietly, as from a list,
            // until the server confirms the delete (`chatDeleted`): a delete
            // that fails leaves a chat that may work again.
            latchEndCause(entry, { kind: 'list' });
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
     * The chat is gone: deleted here (`deletedHere`), or found deleted on the
     * server. What the instance kept of it goes (its unseen mark, its record
     * as interrupted, the results of its writes still to be recorded), the
     * fills it started stop, and its session stops what it still has going
     * and waits on nothing. Its messages are given up (`giveUpMessages`).
     * The session ends once nothing views it; nothing of the chat is listed,
     * counted or marked afterwards. Safe to call again for the same chat.
     */
    chatDeleted(threadId: string, { deletedHere = false, name = null }: { deletedHere?: boolean; name?: string | null } = {}): void {
        if (this.unseen.clear(threadId)) this.publishUnseen();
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
     * A chat is deleted in this Zotero, or found deleted: it gives up its
     * messages that no message box holds (on their way, installed and not
     * admitted, on a failed run's card, kept for it, an edit not yet sent, one
     * whose saved-run lookup is still out), and they are kept for a new chat
     * at once (`keepForNewChat`). Everything of such a message in the chat
     * ends then: its record goes, so whatever still works on it goes no
     * further (`sendGoesOn`, `messageGoesOn`) and a late answer about it does
     * nothing; its run the server never admitted leaves the chat, so no Retry
     * of it remains. A delete in this Zotero gives them up as it starts,
     * whatever its outcome. A message that comes back later goes to a new
     * chat too (`keepUnsent`).
     */
    giveUpMessages(threadId: string, { name = null, deletedHere = true }: { name?: string | null; deletedHere?: boolean } = {}): void {
        const gone = { threadId, name: name ?? this.byThread.get(threadId)?.session.store.get(currentThreadNameAtom) ?? null, deletedHere };
        const kept = this.unsent.peekChat(threadId);
        if (kept) this.keepForNewChat(kept.draft, kept.windowId, gone, threadId);
        for (const [token, message] of this.onCard) {
            if (message.entry.threadId !== threadId) continue;
            this.onCard.delete(token);
            if (!stillUnsent(message)) continue;
            removeRun(message.entry.session, message.runId);
            this.keepForNewChat(message.draft, message.windowId, gone);
        }
        for (const [token, send] of this.sends) {
            if (send.entry.threadId !== threadId) continue;
            this.sends.delete(token);
            send.entry.holders.delete(token);
            const { session } = send.entry;
            if (session.pendingMessage?.token === token) session.pendingMessage = null;
            if (send.runId) removeRun(session, send.runId);
            this.keepForNewChat(send.draft, send.windowId, gone);
        }
        for (const message of this.returning) {
            if (message.threadId !== threadId) continue;
            this.returning.delete(message);
            this.keepForNewChat(message.draft, message.windowId, gone);
        }
    }

    /**
     * Zotero quits or Beaver shuts down: stop taking work, record the chats
     * whose work is cut off, and close each session's socket now, except
     * the one whose library write `keepOpenOwner` (`sessionOwner`) is still
     * running, so that write is not cut off midway. Returns the function that
     * closes that one socket once its write settled (or its wait ended), or
     * null when no session's write runs. Synchronous: the records and marks
     * are preference writes that never wait on a write. Only the first call
     * acts; `shutdown` closes what is left and ends the sessions.
     *
     * A run waiting only on cards parks as its socket closes. Any other live
     * run is recorded as interrupted (`noteShutdownCutOffAtom`), and so the
     * next start offers to reopen its chat. A chat whose run was cut off, or
     * whose fill was, is also marked `interrupted` when no window showed it
     * and a response ran; one a stop from outside already ended is not.
     * Shown chats are recorded first, so the records of chats no window
     * showed are the newest.
     */
    cutOff(reason: string, { keepOpenOwner = null }: { keepOpenOwner?: string | null } = {}): (() => void) | null {
        if (this.stopped) return null;
        this.closing = true;
        this.stopped = true;
        // No window applies or undoes an agent action any more.
        this.actionClaims.dispose();
        const entries = [...this.sessions.values()];
        const ordered = [...entries.filter((entry) => this.shown(entry)), ...entries.filter((entry) => !this.shown(entry))];
        for (const entry of ordered) {
            try {
                this.noteCutOff(entry);
            } catch (error) {
                logger(`agentRuns: recording session ${entry.session.id} as cut off failed: ${error}`, 1);
            }
        }
        let keptOpen: SessionEntry | null = null;
        for (const entry of entries) {
            const owner = sessionOwner(entry.session);
            // Its queued writes never run; a write it has running goes on.
            Zotero.Beaver?.mutations?.cancelOwner(owner);
            if (owner === keepOpenOwner) keptOpen = entry;
            else this.closeForShutdown(entry, reason);
        }
        this.publishActivity();
        return keptOpen ? () => this.closeForShutdown(keptOpen, reason) : null;
    }

    /** Whether the shutdown cut the session's work off: recorded and marked (`cutOff`). */
    private noteCutOff(entry: SessionEntry): void {
        const { session } = entry;
        const stoppedBefore = !!entry.endCause;
        // Whatever ends the session's work from now on marks nothing more.
        latchEndCause(entry, { kind: 'shutdown' });
        const fillCutOff = parkedOnJob(session);
        const outcome = session.store.set(noteShutdownCutOffAtom, this.responded(entry));
        const threadId = session.store.get(currentThreadIdAtom);
        if ((outcome === 'interrupted' || fillCutOff) && threadId && !stoppedBefore && !this.shown(entry) && this.responded(entry)) {
            this.markUnseen(threadId, 'interrupted');
            entry.cutOffMark = outcome === 'interrupted' ? 'run' : 'fill';
        }
    }

    /** Close the session's socket as the instance goes away (`closeWSConnectionForShutdownAtom`), once. */
    private closeForShutdown(entry: SessionEntry, reason: string): void {
        if (entry.closedForShutdown) return;
        entry.closedForShutdown = true;
        const { session } = entry;
        // Read before closing, which abandons the run locally.
        const wasLive = isRunActive(session.store.get(activeRunAtom));
        // Parked on its cards by the server already: it needs the user, like one the close parks.
        const outcome = parkedCards(session) ? 'parked' : outcomeOf(session);
        try {
            const ended = session.store.set(closeWSConnectionForShutdownAtom, reason, this.responded(entry));
            this.settleCutOffMark(entry, ended, wasLive, outcome);
        } catch (error) {
            logger(`agentRuns: closing session ${entry.session.id} failed: ${error}`, 1);
        }
    }

    /**
     * The mark `noteCutOff` set for a cut-off run, against what the run did
     * by the time its socket closed (the writing run's closes only once its
     * write settled): still cut off, it stays `interrupted`; parked on its
     * cards (by the close, or by the server before it), it is not marked;
     * ended otherwise meanwhile, it is marked as it ended. The record that
     * offers to reopen the chat follows the same outcome
     * (`closeWSConnectionForShutdownAtom`).
     */
    private settleCutOffMark(entry: SessionEntry, ended: 'parked' | 'interrupted' | null, wasLive: boolean, outcome: UnseenOutcome | 'parked'): void {
        if (entry.cutOffMark !== 'run' || ended === 'interrupted' || (ended === null && wasLive)) return;
        const threadId = entry.session.store.get(currentThreadIdAtom);
        if (!threadId) return;
        if (ended === 'parked' || outcome === 'parked') {
            if (this.unseen.clear(threadId)) this.publishUnseen();
        } else {
            this.markUnseen(threadId, outcome);
        }
    }

    /**
     * Zotero quits or Beaver shuts down: cut the runs off (`cutOff`) if that
     * has not happened, close every socket still open, and end every session.
     * Called once writes have settled.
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

    /**
     * The instance begins to shut down (Zotero quits, or Beaver is disabled
     * or updated): its windows close before the runs end, and a chat a
     * closing window showed counts as seen when its response is cut off.
     */
    beginShutdown(): void {
        this.closing = true;
        // What the windows show now: one may switch chats before it closes.
        for (const entry of this.sessions.values()) if (this.shown(entry)) entry.shownAtShutdown = true;
    }

    /** Shut down: refuse new sessions, and close each session's run (`shutdown`). */
    dispose(reason: string): void {
        if (this.disposed) return;
        this.disposed = true;
        this.unsubscribeAccount?.();
        this.unsubscribeAccount = null;
        this.cleanups.splice(0).forEach((cleanup) => cleanup());
        this.shutdown(reason);
        this.unrecorded.dispose();
        this.unsent.clear();
        this.sends.clear();
        this.onCard.clear();
        this.viewers.clear();
        this.views.clear();
        this.lifetimes.clear();
    }

    /** Change how many chats may have a run going at once; for tests. */
    setCapacity(capacity: number): void {
        this.capacity = Math.max(1, Math.floor(capacity));
        this.publishActivity();
    }

    /**
     * The chats with a run going, and whether the limit on chats working at
     * once is reached: the same rule `capacityRefusal` applies to a chat that
     * is not working itself.
     */
    activitySnapshot(): RunActivitySnapshot {
        const entries: RunActivity[] = [];
        let workingCount = 0;
        for (const entry of this.sessions.values()) {
            // A previous account's chat, or a deleted one, still settling.
            if (revoked(entry)) continue;
            const isWorking = working(entry.session);
            if (isWorking) workingCount++;
            if (!entry.busy) continue;
            entries.push({
                threadId: entry.session.store.get(currentThreadIdAtom),
                sessionId: entry.session.id,
                // A working chat is responding, whatever cards still show
                // (a resume applying its answers); one waiting on a fill may
                // also have parked on cards.
                awaiting: isWorking ? null : awaitingOf(entry.session) ?? (parkedOnJob(entry.session) ? parkedCards(entry.session) : null),
                startedAt: entry.startedAt,
                working: isWorking,
            });
        }
        return { entries, atCapacity: workingCount >= this.capacity };
    }

    /**
     * Whether `owner` is a run session's presence holder (`session:<id>`) or
     * library-operation owner (`run:<id>`, `run:<id>:<n>`) that can no longer
     * act: its session ended (session ids are never reused), or a stop gave
     * the session a newer owner since. False for any other owner. The
     * presence and the mutation queue ask this instead of keeping a record
     * of every ended session.
     */
    ownerEnded(owner: string): boolean {
        const match = /^(session|run):([^:]+)(?::\d+)?$/.exec(owner);
        if (!match) return false;
        const entry = this.sessions.get(match[2]);
        if (!entry || entry.session.ended) return true;
        return match[1] === 'run' ? owner !== sessionOwner(entry.session) : owner !== sessionClaimHolder(entry.session);
    }

    /** The chats of the signed-in account whose response ended while no window showed them. */
    listUnseen(): UnseenChats {
        return this.unseen.forUser(Zotero.Beaver?.account?.getSnapshot().session?.user?.id);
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

    /**
     * Start a new chat with no window (`origin: api`). The prompt carries its
     * context explicitly: items as references in a searchable library, no
     * reader or selection. Every write the run
     * proposes waits for the user's approval, in any window that opens the
     * chat, and nothing it approves grants further writes. Resolves once the
     * run is accepted, with its session, or with why it was refused or could
     * not start; a run that did not start leaves nothing going.
     */
    async submit(input: ApiSubmission): Promise<{ sessionId: string } | { error: 'shut_down' | 'not_signed_in' | 'capacity' | 'empty' | 'not_started'; message?: string }> {
        if (this.stopped) return { error: 'shut_down' };
        const userId = Zotero.Beaver?.account?.getSnapshot().session?.user.id;
        if (!userId) return { error: 'not_signed_in' };
        if (typeof input.text !== 'string' || !input.text.trim()) return { error: 'empty' };
        const attachments = apiAttachments(input.attachments);
        const model = input.model ? copyIn(input.model) : null;
        const holder = `api:${++openSeq}`;
        const port = this.acquire(holder, null);
        try {
            const entry = this.sessions.get(port.sessionId)!;
            const refusal = this.capacityRefusal(entry, 'submit');
            if (refusal) return { error: 'capacity', message: refusal.text };
            entry.askEveryWrite = true;
            logger(`agentRuns: session ${port.sessionId} starts a run for ${input.origin.label}`, 3);
            let started = false;
            let failure: string | undefined;
            await port.withThreadWriter(async (scope) => {
                // As a window's send does: the chat is busy from here on, so a
                // window that opens it shows the response going, with Stop.
                scope.set('prepareForNewRun');
                scope.beginPending();
                scope.set('currentThreadName', input.text.substring(0, 35));
                try {
                    await scope.startMessageRun({
                        prompt: {
                            content: input.text,
                            ...(attachments.length ? { attachments } : {}),
                            filters: { libraries: null, collections: null, tags: null },
                        },
                        threadId: null,
                        userId,
                        model,
                        modelOptions: buildModelSelectionOptions(model),
                    });
                    started = true;
                } catch (error) {
                    failure = (error as { message?: string } | null)?.message ?? String(error);
                    throw error;
                }
            });
            // The socket is up; the server may still refuse the run before it
            // names the chat.
            if (started) await admission(port);
            const run = port.get('activeRun') as AgentRun | null;
            if (started && port.get('currentThreadId') && run && run.status !== 'error' && run.status !== 'canceled') {
                return { sessionId: port.sessionId };
            }
            // Refused, failed on its way, or never admitted: nothing may go on
            // in the session, which no window can open (its chat was never
            // named).
            // Stopped as Stop stops it: also on a socket being reattached.
            if (port.get('isWSChatPending') || isRunActive(run)) await port.set('closeWSConnection', null);
            const message = failure ?? (port.get('wsError') as { message?: string } | null)?.message ?? 'The run could not be started.';
            logger(`agentRuns: the run of session ${port.sessionId} did not start: ${message}`, 1);
            return { error: 'not_started', message };
        } finally {
            this.release(holder, port.sessionId);
        }
    }

    /** The port the registry uses itself (API submissions, development commands). */
    portOf(sessionId: string): SessionPort | null {
        return this.sessions.get(sessionId)?.port ?? null;
    }

    private create(threadId: string | null): SessionEntry {
        let entry: SessionEntry | null = null;
        const dataProvider = createZoteroDataProvider({
            operationContext: () => this.operationContext(entry!),
        });
        const viewerOf = (windowId: string | null) =>
            windowId && entry?.holders.has(windowId) ? this.viewers.get(windowId) ?? null : null;
        const session = new RunSession(
            createStore(),
            new AgentService(undefined, dataProvider),
            createViewerRunHost({
                viewers: () => (entry ? [...entry.holders].flatMap((holder) => this.viewers.get(holder) ?? []) : []),
                origin: () => viewerOf(entry?.originWindowId ?? null),
                issuer: () => viewerOf(entry?.issuerWindowId ?? null),
                // A notice for the window that issued a command reaches it
                // also once it shows another chat.
                viewer: (windowId) => this.viewers.get(windowId) ?? null,
                owner: () => (entry ? sessionOwner(entry.session) : undefined),
                threadId: () => entry?.session.store.get(currentThreadIdAtom) ?? null,
                live: () => !!entry && !entry.session.ended,
                model: () => entry?.model ?? null,
                openChat: () => this.openInMainWindow(entry),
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
            askEveryWrite: false,
            leftReferences: null,
            busy: false,
            startedAt: Date.now(),
            admissionsAtStart: 0,
            endCause: null,
            shownAtShutdown: false,
            cutOffMark: null,
            closedForShutdown: false,
            syncPause: null,
            cleanups: [],
        };
        const created = entry;
        if (threadId) session.store.set(currentThreadIdAtom, threadId);
        this.sessions.set(session.id, created);
        if (threadId) this.byThread.set(threadId, created);
        session.lifecycleListener = () => this.scheduleRefresh();
        session.capacityRefusal = (purpose) => this.capacityRefusal(created, purpose);
        session.messageGoesOn = (token) => {
            const send = this.sends.get(token);
            return !!send && !send.ended;
        };
        session.messageRefused = (token, refusal) => {
            const send = this.sends.get(token);
            if (send) send.refusal = refusal;
        };
        session.messageOutcome = (message, outcome, reason) => {
            const send = this.sends.get(message.token);
            if (!send) return;
            if (outcome === 'admitted') {
                this.sends.delete(message.token);
                return;
            }
            // Not also on the refused run's card: its Retry would be refused
            // too until the chat is refreshed.
            this.sends.delete(message.token);
            this.giveBack({ ...send, reason }, 'refused');
            removeRun(session, message.runId);
        };
        session.commandWindow = () => created.issuerWindowId;
        session.messageRetried = (runId, replacementRunId, retriedBy, editedPrompt, editToken) => {
            // Told, if the retry is refused, is the window that retried it;
            // what the response does once only (opening a table it creates)
            // happens there too.
            const retrier = retriedBy && this.viewers.has(retriedBy) ? retriedBy : null;
            // An automatic retry keeps the sender's window; a window that
            // pressed Retry and closed since gets nothing.
            if (retriedBy) created.originWindowId = retrier;
            for (const [token, message] of this.onCard) {
                if (message.entry !== created || message.runId !== runId) continue;
                this.onCard.delete(token);
                // The user rewrote it: the edit is followed instead (below).
                if (editedPrompt) continue;
                // On its way again: followed until the server admits it, or
                // it fails again and is on the replacement's card.
                this.sends.set(token, { entry: created, windowId: retrier ?? message.windowId, draft: message.draft, runId: replacementRunId });
                session.pendingMessage = { token, runId: replacementRunId };
            }
            // An edited message is a message of its own, followed as a send is:
            // if it fails before the server admits it, it is on its card, and
            // goes back to its chat's message box once that card is gone.
            if (editedPrompt) {
                // Followed from the click when its window began it; once the
                // session took it, its record holds the edit as sent, and its run.
                const begun = editToken ? this.sends.get(editToken) : undefined;
                const token = begun ? editToken! : `send:${++this.sendSeq}`;
                this.sends.set(token, { entry: created, windowId: begun ? begun.windowId : retrier, draft: draftFromPrompt(editedPrompt), runId: replacementRunId });
                if (begun) this.release(token, created.session.id);
                session.pendingMessage = { token, runId: replacementRunId };
            }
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

    /**
     * Follow a message of window `holder` from the click (`SessionPort.beginSend`):
     * held until its run is installed or it is not sent, since the window may
     * show another chat meanwhile.
     */
    private beginSend(entry: SessionEntry, holder: string, draft: UnsentDraft): string {
        const token = `send:${++this.sendSeq}`;
        this.sends.set(token, { entry, windowId: this.viewers.has(holder) ? holder : null, draft, runId: null });
        entry.holders.add(token);
        return token;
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
            onKeepUnsent: (draft, reason, silent) => this.keepUnsent(entry, draft, holder, reason, !silent),
            beginSend: (draft) => this.beginSend(entry, holder, draft),
            beginEdit: (prompt) => this.beginSend(entry, holder, draftFromPrompt(prompt)),
            sendInstalled: (token, runId) => {
                const send = this.sends.get(token);
                if (send) send.runId = runId;
                this.release(token, entry.session.id);
            },
            sendNotInstalled: (token, inMessageBox, reason, silent) => {
                const send = this.sends.get(token);
                // The window's own to put back only while the instance still
                // follows it, and while its chat is not gone or going.
                const mine = !!send && !send.runId && inMessageBox && !chatGoing(entry.session, send.entry.threadId ?? '');
                if (send && !send.runId) {
                    this.sends.delete(token);
                    if (!mine) this.giveBack({ ...send, reason: reason ?? send.refusal?.title ?? null }, silent ? 'quiet' : 'tell');
                }
                this.release(token, entry.session.id);
                return mine;
            },
            sendRefusal: (token) => this.sends.get(token)?.refusal ?? null,
            sendGoesOn: (token) => {
                const send = this.sends.get(token);
                return !!send && !send.ended;
            },
            cancelSend: (token) => {
                const send = this.sends.get(token);
                if (send && !send.runId) send.ended = true;
            },
            viewerAttached: () => entry.holders.has(holder) && this.viewers.has(holder),
            viewer: () => (entry.holders.has(holder) ? this.viewers.get(holder) ?? null : null),
            onCommand: () => {
                if (this.viewers.has(holder)) entry.issuerWindowId = holder;
            },
            isOrigin: () => entry.originWindowId === holder,
            onSend: (model) => {
                if (this.viewers.has(holder)) {
                    entry.originWindowId = holder;
                    // A message from a window follows the user's approval settings.
                    entry.askEveryWrite = false;
                }
                entry.model = model;
            },
        });
    }

    private drop(sessionId: string, holder: string): void {
        const entry = this.sessions.get(sessionId);
        if (!entry) return;
        // A run going on without this window keeps the mappings it showed.
        const viewer = this.viewers.get(holder);
        if (viewer && entry.holders.has(holder)) entry.leftReferences = copyIn(viewer.externalReferences());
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

    /**
     * Bring the registry's record of a session up to date: the thread it is
     * indexed under and whether it is busy. A session nothing holds and with
     * nothing to do leaves the registry.
     */
    private refresh(entry: SessionEntry): void {
        if (entry.session.ended) return;
        const { session } = entry;
        // An operation found the chat gone on the server: once the session
        // has unwound it (no writer, no replacement scheduled), the chat
        // goes down the deletion path, which refreshes the session itself.
        if (session.chatGoneOnServer && !currentWriter(session) && session.store.get(scheduledAutoResumeRunIdsAtom).size === 0) {
            this.reportChatGone(session);
            if (session.ended) return;
        }
        const threadId = session.store.get(currentThreadIdAtom);
        if (threadId !== entry.threadId) {
            // The server named a new chat: every window lists it from now on.
            if (threadId && !entry.threadId) Zotero.Beaver?.threads?.rememberNewChat(threadId, session.store.get(currentThreadNameAtom));
            if (entry.threadId && this.byThread.get(entry.threadId) === entry) this.byThread.delete(entry.threadId);
            entry.threadId = threadId;
            if (threadId) {
                const other = this.byThread.get(threadId);
                if (other && other !== entry) logger(`agentRuns: two sessions show chat ${threadId}`, 1);
                else this.byThread.set(threadId, entry);
            }
        }
        this.followSyncPause(entry);
        // A fill that ended while its run could not take the result.
        endFinishedJobWait(session);
        this.settleSends(entry);
        const busy = sessionBusy(session);
        if (busy && !entry.busy) {
            entry.startedAt = Date.now();
            entry.admissionsAtStart = session.admissions;
            // New work: what ended the last is no longer its cause.
            latchEndCause(entry, null);
        }
        const ended = !busy && entry.busy;
        entry.busy = busy;
        if (ended) this.responseEnded(entry);
        if (!busy && entry.holders.size === 0) {
            this.releaseMessagesOnCards(entry);
            this.end(entry);
        }
    }

    private publishActivity(): void {
        const snapshot = this.activitySnapshot();
        const key = JSON.stringify([
            snapshot.atCapacity,
            snapshot.entries.map((entry) => [entry.sessionId, entry.threadId, entry.awaiting, entry.working]),
        ]);
        if (key === this.publishedActivity) return;
        this.publishedActivity = key;
        Zotero.Beaver?.runtime?.publish(RUN_ACTIVITY_EVENT, snapshot);
    }

    private publishUnseen(): void {
        Zotero.Beaver?.runtime?.publish(UNSEEN_CHATS_EVENT, this.listUnseen());
    }

    /** Whether a window shows the session's chat, or showed it when the instance began to shut down. */
    private shown(entry: SessionEntry): boolean {
        return entry.shownAtShutdown || [...entry.holders].some((holder) => this.viewers.has(holder));
    }

    /**
     * A window shows the chat's history (it views the session, and a load of
     * the chat's history succeeded, in this window or before): the response
     * is seen, in every window. A window whose load failed has not seen it.
     */
    private markSeenIfShown(entry: SessionEntry): void {
        const { store } = entry.session;
        const threadId = store.get(currentThreadIdAtom);
        if (!threadId || !store.get(historyLoadedAtom) || !this.shown(entry)) return;
        if (this.unseen.clear(threadId)) this.publishUnseen();
    }

    private markUnseen(threadId: string, outcome: UnseenOutcome): void {
        // A chat deleted meanwhile is not marked again.
        if (Zotero.Beaver?.presence?.isDeleted(threadId)) return;
        const userId = Zotero.Beaver?.account?.getSnapshot().session?.user?.id;
        if (userId && this.unseen.mark(userId, threadId, outcome)) this.publishUnseen();
    }

    /**
     * Whether the server admitted a run of the session's current work: a
     * response ran. Work that only sent a message the server refused, or that
     * failed or stopped before the server took it, did not respond; that
     * message's own notice is its news.
     */
    private responded(entry: SessionEntry): boolean {
        return entry.session.admissions > entry.admissionsAtStart;
    }

    /**
     * The session's work ended. Its chat's list entry learns what the run
     * parked on, if anything. A response no window showed, which did not
     * park on cards and was not stopped from a list, marks the chat unseen
     * until it is opened; work in which no response ran (`responded`) marks
     * nothing. What ended it from outside decides first (`EndCause`).
     */
    private responseEnded(entry: SessionEntry): void {
        const { session } = entry;
        const threadId = session.store.get(currentThreadIdAtom);
        const cause = entry.endCause;
        if (!threadId || cause?.kind === 'account' || cause?.kind === 'deleted') return;
        const responded = this.responded(entry);
        if (cause?.kind === 'scope') {
            // Parked on the server as it was stopped: it needs the user.
            const parked = cause.parked ?? parkedCards(session);
            if (parked) Zotero.Beaver?.threads?.setAwaitingInput(threadId, parked);
            // Otherwise cut off (it may still have parked; the next list
            // load tells), whatever run the session shows last.
            else if (!this.shown(entry) && responded) this.markUnseen(threadId, 'interrupted');
            return;
        }
        const parked = parkedCards(session);
        Zotero.Beaver?.threads?.setAwaitingInput(threadId, parked);
        if (parked || cause?.kind === 'list' || cause?.kind === 'shutdown' || this.shown(entry) || !responded) return;
        this.markUnseen(threadId, outcomeOf(session));
    }

    /**
     * Zotero sync stays paused while a run writes to the library (the data
     * provider pauses it under the run's key): let it resume once the run is
     * no longer pending, or another run replaces it.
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
     * Settle the sends of `entry` whose outcome is now known without the
     * server saying so: a run that failed before the server admitted it (its
     * message is on the run's card unless the server's history has it), a run
     * the user stopped meanwhile (likewise), a run taken out of the
     * chat (not sent), and a message whose window closed while preparing it,
     * once the session has nothing left to do (not sent).
     */
    private settleSends(entry: SessionEntry): void {
        const { session } = entry;
        const pending = session.pendingMessage;
        const ended = pending ? pendingRunEnd(session, pending) : null;
        const send = pending && ended ? this.sends.get(pending.token) : undefined;
        if (pending && ended) {
            session.pendingMessage = null;
            this.sends.delete(pending.token);
        }
        if (pending && send) {
            if (ended === 'removed') this.giveBack({ ...send, reason: null }, 'tell');
            else this.failedBeforeAdmission(pending.token, send, ended === 'canceled');
        }
        if (sessionBusy(session)) return;
        // A card whose run left the chat with no retry of it (the chat's
        // saved history replaced what it showed): its message goes back.
        for (const [token, message] of this.onCard) {
            if (message.entry !== entry || shownRun(session, message.runId)) continue;
            this.onCard.delete(token);
            this.giveBack(message, 'tell');
        }
        for (const [token, send] of this.sends) {
            if (send.entry !== entry || send.runId || send.windowId) continue;
            this.sends.delete(token);
            this.giveBack({ ...send, reason: null }, 'tell');
            entry.holders.delete(token);
        }
    }

    /**
     * The run of send `token` failed, or the user stopped it (`stopped`),
     * before the server admitted it. While its session shows that run, the
     * run's card, with Retry, is where the message is: nothing goes back to a
     * message box and nothing is said. A session that no longer shows it
     * gives the message back to its chat; quietly after a Stop.
     */
    private failedBeforeAdmission(token: string, send: SendRecord, stopped: boolean): void {
        this.sends.delete(token);
        const { entry, runId } = send;
        if (!runId || entry.session.ended || !shownRun(entry.session, runId)) {
            this.giveBack({ ...send, reason: null }, stopped ? 'quiet' : 'tell');
            return;
        }
        const seen = stopped || [...entry.holders].some((holder) => this.viewers.has(holder));
        this.onCard.set(token, { entry, windowId: send.windowId, draft: send.draft, runId, reason: null, seen });
        logger(`agentRuns: a message of session ${entry.session.id} failed before the server took it; its card keeps it`, 1);
    }

    /**
     * The session ends without its failed runs: a message still on one's
     * card, not retried since, goes back to its chat; quietly when the user
     * saw it fail.
     */
    private releaseMessagesOnCards(entry: SessionEntry): void {
        for (const [token, message] of this.onCard) {
            if (message.entry !== entry) continue;
            this.onCard.delete(token);
            if (stillUnsent(message)) this.giveBack(message, message.seen ? 'quiet' : 'tell');
        }
    }

    /**
     * Give a message that was not sent back to its chat (`GiveBackMode`).
     * The caller has already stopped following it (`sends`, `onCard`).
     * Resolves to what became of it (`GiveBackOutcome`). Its chat is the
     * one the session is when it goes back, kept for the message whatever
     * the session becomes meanwhile.
     */
    private giveBack(message: ReturnedMessage, mode: GiveBackMode): Promise<GiveBackOutcome> {
        const notify = mode !== 'quiet';
        const reason = message.reason ?? null;
        if (!message.runId || mode === 'refused') {
            this.keepUnsent(message.entry, message.draft, message.windowId, reason, notify);
            return Promise.resolve({ outcome: 'kept' });
        }
        return this.keepUnlessSaved(message.entry, message.draft, message.windowId, message.runId, reason, notify);
    }

    /**
     * Keep a message whose run may have reached the server, unless the
     * server has that run: the connection may have dropped after the server
     * took it, before the client heard. A new chat's run is looked up by its
     * id, since the server may have saved it before naming the chat here.
     */
    private async keepUnlessSaved(
        entry: SessionEntry,
        draft: UnsentDraft,
        windowId: string | null,
        runId: string,
        reason: string | null,
        notify: boolean,
    ): Promise<GiveBackOutcome> {
        // Where the message goes, decided now: the session may be named
        // another chat by a later message while the server is asked.
        const threadId = entry.session.store.get(currentThreadIdAtom);
        const generation = Zotero.Beaver?.account?.getGeneration();
        // Followed while the server is asked: its chat may give it up meanwhile
        // (`giveUpMessages`), and the answer then has no say about it.
        const returning = { threadId, windowId, draft };
        this.returning.add(returning);
        const current = () => !this.disposed && generation === Zotero.Beaver?.account?.getGeneration() && this.returning.has(returning);
        // A lookup that fails, or a history that still holds the run's
        // reservation (its insert may be on its way), is no answer yet: the
        // server is asked again, a bounded number of times. With no answer
        // by then the message is given back anyway: losing what the user
        // typed is worse than the chance of it existing twice.
        try {
            for (let attempt = 0; attempt < ADMISSION_LOOKUPS; attempt++) {
                if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, ADMISSION_LOOKUP_DELAY_MS));
                if (!current()) return { outcome: 'dropped' };
                const answer = await runOnServer(threadId, runId);
                if (!current()) return { outcome: 'dropped' };
                if (answer.found === 'saved') return { outcome: 'saved', threadId: answer.threadId ?? threadId };
                if (answer.found === 'absent') break;
            }
        } finally {
            this.returning.delete(returning);
        }
        // Another account signed in, or its chat gave it up, meanwhile.
        if (generation !== Zotero.Beaver?.account?.getGeneration() || this.disposed) return { outcome: 'dropped' };
        this.keepUnsent(entry, draft, windowId, reason, notify, threadId);
        // The user saw it fail, left, and may have opened the chat again
        // while the server was asked: a window that shows it takes it now.
        const shown = !notify && threadId && !chatGoing(entry.session, threadId) ? this.byThread.get(threadId) : undefined;
        for (const holder of shown?.holders ?? []) {
            this.viewers.get(holder)?.messageNotSent({ sessionId: shown!.session.id, threadId, threadName: null, reason: null, quiet: true });
        }
        return { outcome: 'kept' };
    }

    /**
     * The account changed: every message of the previous account goes, kept
     * or followed, with nothing said. A send still being prepared no longer
     * holds its session, which ends once nothing else does.
     */
    private forgetMessages(): void {
        for (const [token, send] of this.sends) {
            send.entry.holders.delete(token);
            // Its run, installed but not admitted, leaves the chat too.
            if (send.runId && !send.entry.session.ended) removeRun(send.entry.session, send.runId);
        }
        for (const message of this.onCard.values()) {
            if (stillUnsent(message) && !message.entry.session.ended) removeRun(message.entry.session, message.runId);
        }
        this.sends.clear();
        this.onCard.clear();
        this.unsent.clear();
        for (const { session } of this.sessions.values()) session.pendingMessage = null;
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
        // At the latest as it ends.
        if (!this.stopped) this.reportChatGone(session);
        if (session.ended) return;
        session.pendingMessage = null;
        for (const [token, send] of this.sends) if (send.entry === entry) this.sends.delete(token);
        for (const [token, message] of this.onCard) if (message.entry === entry) this.onCard.delete(token);
        const owner = sessionOwner(session);
        releaseWriter(session);
        session.ended = true;
        const now = Date.now();
        for (const [threadId, at] of this.recentStops) if (now - at >= STOP_SETTLE_MS) this.recentStops.delete(threadId);
        if (entry.threadId && now - session.lastStopAt < STOP_SETTLE_MS) this.recentStops.set(entry.threadId, session.lastStopAt);
        session.lifecycleListener = null;
        session.capacityRefusal = null;
        session.messageOutcome = null;
        session.messageRefused = null;
        session.messageGoesOn = null;
        session.messageRetried = null;
        session.commandWindow = null;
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

    /**
     * Why `entry` may not start a new response (`purpose`) now: too many
     * other chats are working (`working`).
     */
    private capacityRefusal(entry: SessionEntry, purpose: WriterPurpose | 'submit'): { title: string; text: string } | null {
        // A chat that is working holds a slot already; one waiting on the
        // user or a fill takes one again for a new response.
        if (working(entry.session)) return null;
        let running = 0;
        for (const other of this.sessions.values()) {
            if (other !== entry && !revoked(other) && working(other.session)) running++;
        }
        if (running < this.capacity) return null;
        return { title: CAPACITY_TITLE, text: capacityText(running, purpose) };
    }

    /**
     * Keep a message of `entry`'s chat that never got to the server, and tell
     * the window that sent it, which may put it straight back in its message
     * box when it shows the chat. A message of a chat deleted, being deleted
     * or found gone by the operation that gives it back goes to a new chat.
     */
    private keepUnsent(
        entry: SessionEntry,
        draft: UnsentDraft,
        windowId: string | null,
        reason: string | null,
        notify = true,
        threadId: string | null = entry.session.store.get(currentThreadIdAtom),
    ): void {
        const { store } = entry.session;
        // The chat's name, while the session still is that chat.
        const threadName = store.get(currentThreadIdAtom) === threadId ? store.get(currentThreadNameAtom) : null;
        const gone = threadId ? chatGoing(entry.session, threadId) : null;
        if (threadId && gone) {
            this.keepForNewChat(draft, windowId, { threadId, name: threadName, deletedHere: gone === 'here' ? true : gone === 'elsewhere' ? false : null });
            return;
        }
        logger(`agentRuns: a message of session ${entry.session.id} was not sent; kept for ${threadId ?? 'a new chat'}`, 1);
        this.keepAndTell({ threadId, windowId, draft }, notify ? { sessionId: entry.session.id, threadId, threadName, reason } : null);
    }

    /**
     * Keep a message whose chat was deleted (`gone`) for a new chat, as a
     * message typed in a new chat is kept: for the window that sent it while
     * that window is open, else for the next window that starts a new chat.
     * Its window is always told where it is: a window that moves to a new
     * chat because of the deletion takes it there, which closes the notice.
     * `from` is where the instance kept it until now.
     */
    private keepForNewChat(
        draft: UnsentDraft,
        windowId: string | null,
        gone: { threadId: string; name: string | null; deletedHere: boolean | null },
        from?: string,
    ): void {
        logger(`agentRuns: a message of deleted chat ${gone.threadId} was not sent; kept for a new chat`, 1);
        this.keepAndTell({ threadId: null, windowId, draft: { ...draft, fromDeletedChat: true } }, {
            // Taken at once only into an empty new chat, never another chat's box.
            sessionId: '',
            threadId: null,
            threadName: null,
            reason: null,
            deletedChat: { name: gone.name, deletedHere: gone.deletedHere },
        }, from);
    }

    /**
     * Keep `message` for its chat (`UnsentMessages.keep`), for the window that
     * sent it while that window is open, and tell that window `notice`.
     */
    private keepAndTell(message: UnsentMessage, notice: UnsentNotice | null, from?: string): void {
        const sender = message.windowId && this.viewers.has(message.windowId) ? message.windowId : null;
        this.unsent.keep({ ...message, windowId: sender }, from);
        if (!sender || !notice) return;
        try {
            this.viewers.get(sender)!.messageNotSent(notice);
        } catch (error) {
            logger(`agentRuns: telling a window its message was not sent failed: ${error}`, 1);
        }
    }

    /** A notification of a session no window shows was clicked: open its chat in a main window. */
    private openInMainWindow(entry: SessionEntry | null): void {
        const threadId = entry?.session.store.get(currentThreadIdAtom);
        if (!threadId) return;
        try {
            const main = Zotero.getMainWindow?.();
            const runtime = main ? Zotero.Beaver?.runtime?.resolveWindowFrom(main) : undefined;
            if (!runtime) return;
            void Zotero.Beaver.runtime.dispatchWindowCommand('show-chat', { windowId: runtime.id, threadId })
                .catch((error: unknown) => logger(`agentRuns: opening chat ${threadId} failed: ${error}`, 1));
        } catch (error) {
            logger(`agentRuns: opening chat ${threadId} failed: ${error}`, 1);
        }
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
        const references = this.referencesOf(entry);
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
            fullAccess: !entry.askEveryWrite && !!policy && isFullAccessGrantedForRun(policy, runId ?? null),
            preference: (tool, data) => {
                if (entry.askEveryWrite) return 'always_ask';
                if (policy && isActionApprovedForCurrentRun(policy, runId ?? null, tool, data)) return 'always_apply';
                return getDeferredToolPreference(tool, data);
            },
            externalRefs: references.externalRefs,
            externalItemMapping: references.externalItemMapping,
            grantCreatedNote: (libraryId, zoteroKey) => {
                if (!entry.askEveryWrite && live() && runId && store.get(activeRunAtom)?.id === runId) {
                    store.set(grantCreatedNoteEditsForRunAtom, { runId, libraryId, zoteroKey });
                }
            },
        };
    }

    /**
     * The chat's external-reference mappings: those of a window that shows it
     * (the chat's whole history), else those the last such window left, and
     * over either the references the session's own runs found.
     */
    private referencesOf(entry: SessionEntry): ExternalRefContext {
        const holder = [entry.issuerWindowId, entry.originWindowId, ...entry.holders]
            .find((id) => !!id && entry.holders.has(id) && this.viewers.has(id));
        const shown = holder ? copyIn(this.viewers.get(holder)!.externalReferences()) : entry.leftReferences;
        const { get } = entry.session.store;
        return {
            externalRefs: { ...(shown?.externalRefs ?? {}), ...get(externalReferenceMappingAtom) },
            externalItemMapping: { ...(shown?.externalItemMapping ?? {}), ...get(externalReferenceItemMappingAtom) },
        };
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
