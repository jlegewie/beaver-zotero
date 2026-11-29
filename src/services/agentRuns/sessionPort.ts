/**
 * What a window holds of a run session: a port.
 *
 * The session lives in the plugin realm, and a window evaluates its own copy
 * of the engine's modules, so the two never exchange atom objects or stores.
 * The window names the session state it reads and writes (`sessionState.ts`)
 * and the engine actions it starts (`sessionActions.ts`), and calls the
 * session's queries and commands here.
 *
 * Each window that views a session has a port of its own, so the session
 * knows which window a command came from: its dialogs show there, and the
 * window that sends a message is the one its run's once-only effects go to.
 *
 * Calls are synchronous, in-process calls. A session outlives the windows
 * that view it, so what a window passes in is copied into the session's realm
 * (`copyIn`).
 */

import type { AgentService } from '@beaver/agent-core/transport/agentService';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ModelConfig } from '@beaver/agent-core/types/models';
import type { MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import type { Refusal, WindowMessages } from './outgoingMessages';
import type { AttachmentResolvedPayload } from '../attachmentResolved';
import { activeRunAtom } from '@beaver/agent-core/run-state/atoms';
import { isRunActive } from '@beaver/agent-core/agents/types';
import { emitAttachmentResolved } from './attachmentResolvedEvent';
import { copyIn } from './copyIn';
import { jobWaitAtom } from './jobWait';
import { runEffect } from './runHost';
import { setLocalSessionPortFactory, type RunSession } from './runSession';
import type { UnsentDraft } from './unsentMessages';
import type { RunViewer } from './runViewer';
import type { SeenAgentAction } from './sessionAgentActions';
import { sessionAtomByName } from './sessionState';
import { currentWriter, ownsWriter } from './threadWriter';
import { DETACHED, type Detached } from './windowLifetimes';
import { settleBlockedThread } from './threadAdmission';
import {
    isWSChatPendingAtom,
    messageParksResume,
    refuseAtCapacity,
    retryCommitInFlight,
    retryPendingRunIdAtom,
    startMessageRun,
    withThreadWriter,
    type MessageSubmission,
} from './runEngine';

/** What a window's preparation may do while it holds the chat's writer lease. */
export interface WriterScope {
    /** Throws `thread_operation_canceled` once the lease is lost or the window navigated. */
    assertCurrent(): void;
    /** Write session state or start a named action, guarded by the lease. */
    set(name: string, ...args: unknown[]): unknown;
    /**
     * Raise the chat's pending flag as this preparation's own: should the
     * preparation's window close before it starts its run, the flag is
     * lowered again, and only while it is still this preparation's.
     */
    beginPending(): void;
    /**
     * Start the run of an assembled message. `onAccepted` runs once the run is
     * installed, unless the window closed meanwhile. A message the server
     * refuses goes back to its chat through the instance (`OutgoingMessages`).
     */
    startMessageRun(submission: MessageSubmission, onAccepted?: () => void): Promise<void>;
}

export interface SessionPort {
    readonly sessionId: string;
    /** Owner of the session's library operations and sync pauses (`sessionOwner`). */
    readonly owner: string;

    // --- Session state, by name ------------------------------------------
    get(name: string): unknown;
    /** Set a state atom (a value or an updater) or start a named action. */
    set(name: string, ...args: unknown[]): unknown;
    sub(name: string, listener: () => void): () => void;

    // --- Queries -----------------------------------------------------------
    /** Whether the session holds its chat's writer lease. */
    hasWriter(): boolean;
    /**
     * Whether the session has work going: a message being prepared, a run,
     * a stop or retry settling, or a fill it waits on. A busy session goes on
     * when no window views it.
     */
    isBusy(): boolean;
    /** Increases whenever the session starts writing to its chat (a run, a retry). */
    writerSeq(): number;
    /** Whether this port's window sent the session's latest message: once-only window effects of its run happen there. */
    isOrigin(): boolean;
    retryCommitInFlight(logPrefix: string): boolean;
    messageParksResume(): boolean;
    isApprovalAnswerHeld(actionId: string): boolean;
    /**
     * The chat's agent actions that changed at or after `since` (ms) while
     * the session lived (by its runs, or in a window), as copies: a window
     * that opens the chat shows them over the copies its read could miss.
     */
    seenAgentActions(since: number): SeenAgentAction[];

    // --- Commands ----------------------------------------------------------
    /**
     * Settle the blocked chat against the server's history, once for every
     * window that shows it (`settleBlockedThread`).
     */
    reconcileThread(): Promise<boolean>;
    /** Forget the chats whose next reconcile would settle a lost run. */
    clearSettlingThreads(): void;
    /**
     * Prepare a message under the chat's writer lease: claims the chat and
     * reads admission first, as every send does.
     */
    withThreadWriter<T>(operation: (scope: WriterScope) => Promise<T>, options?: { capacityChecked?: boolean; sendToken?: string | null }): Promise<T | undefined>;
    /**
     * Refuse a message now when too many chats are working, saying why: for
     * a send that must change the chat on its way (park its resume) and may
     * only do so once it can go (`sendToken`: the send it refuses). Returns
     * whether it was refused.
     */
    refuseAtCapacity(sendToken?: string | null): boolean;
    /** Why the chat refused send `token`, when it did (`SessionMessages.refused`). */
    sendRefusal(token: string): Refusal | null;
    /** How many Stops the session was asked for: one asked while a message is prepared is the user's, and stops it quietly. */
    stops(): number;
    /**
     * Keep a message the window sent that never got to the server, for its
     * chat: the window that sent it is told, and the chat's message box gets
     * it back when a window opens the chat.
     */
    keepUnsentMessage(draft: UnsentDraft, reason: string | null, options?: { silent?: boolean }): void;
    /**
     * A message of the window is on its way, with what its message box held:
     * the instance follows it until its outcome is known, and gives it back
     * to its chat if it is not sent, also once the window has closed. Returns
     * the send's token for the submission (`sendToken`) and
     * `sendNotInstalled`.
     */
    beginSend(draft: UnsentDraft): string;
    /**
     * An edited message is sent (`prompt`: its text and chips as the user
     * left them): the instance follows it from the click, as it follows a
     * send, so a window closing before it hands the edit to the chat's
     * session keeps the edit for its chat. The window ends it with
     * `sendNotInstalled` when the edit stays with it; once the session has
     * the edit, the session follows it.
     */
    beginEdit(prompt: { content?: string; attachments?: MessageAttachment[] }): string;
    /**
     * The send of `beginSend` ended before its run was installed. Returns
     * whether its message is the window's to put back in its message box:
     * the window shows its chat (`inMessageBox`), the instance still follows
     * the send, and its chat is not gone or being deleted. Otherwise the
     * instance gives it back itself (to its chat, or for a new chat once its
     * chat is gone); `silent` after the user's own Stop, without telling the
     * window.
     */
    sendNotInstalled(token: string, inMessageBox: boolean, reason: string | null, options?: { silent?: boolean }): boolean;
    /**
     * Whether send `token` may still go on its way: the instance follows it,
     * the user did not stop it, and its window has not closed before its run
     * was installed. The window's steps and the engine's ask the same record.
     */
    sendGoesOn(token: string | null | undefined): boolean;
    /** The user stopped send `token` before its run was installed: it goes no further. */
    cancelSend(token: string): void;
    /** Report a resolved attachment to the backend on the session's socket. */
    emitAttachmentResolved(payload: AttachmentResolvedPayload): void;
    /**
     * The window changed these agent actions of the chat (applied, undone,
     * rejected): every other window that shows the chat shows them so too.
     */
    agentActionsChanged(actions: AgentAction[]): void;
    /**
     * The window, which no longer shows the chat, closed its note preview of
     * the chat's pending edits: the windows that show the chat may show it.
     */
    notePreviewReleased(): void;

    // --- Development ---------------------------------------------------------
    /** The session's transport, for development endpoints that inspect or fault it. */
    debugTransport(): AgentService;
}

/**
 * The owner of a session's library operations and sync pauses: `run:<id>`,
 * then `run:<id>:<n>` once its runs were stopped `n` times while its chat
 * stayed open (`RunSession.ownerGeneration`). Releasing the sync pauses of
 * `run:<id>` (`releaseOwnerRuns`) also releases those of the later owners,
 * whose keys share its prefix.
 */
export function sessionOwner(session: RunSession): string {
    return session.ownerGeneration ? `run:${session.id}:${session.ownerGeneration}` : `run:${session.id}`;
}

/**
 * Whether `session` has work going (`SessionPort.isBusy`). A run waiting on a
 * card counts, and so does a parked run waiting on a fill.
 */
export function sessionBusy(session: RunSession): boolean {
    const { get } = session.store;
    return !!currentWriter(session)
        || get(isWSChatPendingAtom)
        || isRunActive(get(activeRunAtom))
        || !!get(retryPendingRunIdAtom)
        || !!get(jobWaitAtom)
        || session.connectLoopsInFlight > 0
        || session.parkedResumeStarting
        || !!session.retryCommit;
}

/**
 * Arguments a window passes to a session atom, copied in. An updater a window
 * passes for a state atom runs in the session's store and builds its value
 * in the window's realm, so what it returns is copied too.
 */
function copyArgs(args: unknown[]): unknown[] {
    return args.map((arg) =>
        typeof arg === 'function'
            ? (...inner: unknown[]) => copyIn((arg as (...a: unknown[]) => unknown)(...inner))
            : copyIn(arg));
}

/** How a window's port reports to the registry. */
export interface SessionPortOptions {
    /** Whether the window that holds the port sent the session's latest message. */
    isOrigin?: () => boolean;
    /** The window issued a command: the session's dialogs show there. */
    onCommand?: () => void;
    /**
     * The window's message starts its run: the run's once-only window effects
     * go there, and runs the session starts on its own use `model`.
     */
    onSend?: (model: ModelConfig | null) => void;
    /**
     * The window's messages in the session's chat (`OutgoingMessages`). A port
     * without them (the registry's own) sends no message of a window.
     */
    messages?: WindowMessages;
    /** The window that holds the port, as the viewer it registered: it already shows its own changes. */
    viewer?: () => RunViewer | null;
    /**
     * A promise of the window that holds the port, or `DETACHED` once that
     * window has detached (`WindowLifetimes.race`). Absent for a holder that
     * is not a window: the plugin realm's own operations are not bounded.
     */
    untilDetached?: <T>(promise: Promise<T>) => Promise<T | Detached>;
    /** Whether the window that holds the port has detached. */
    detached?: () => boolean;
}

const canceled = (message: string) => Object.assign(new Error(message), { code: 'thread_operation_canceled' });

/** The port of `session` for one window. */
export function createSessionPort(session: RunSession, options: SessionPortOptions = {}): SessionPort {
    const { store } = session;
    const command = (): void => options.onCommand?.();
    const messages = (): WindowMessages => {
        if (!options.messages) throw new Error('This port sends no message of a window');
        return options.messages;
    };
    const goesOn = (token: string | null | undefined): boolean => !token || !options.messages || options.messages.goesOn(token);
    const detached = (): boolean => !!options.detached?.();
    return {
        sessionId: session.id,
        get owner() { return sessionOwner(session); },
        get: (name) => store.get(sessionAtomByName(name)),
        set: (name, ...args) => {
            command();
            return store.set(sessionAtomByName(name), ...copyArgs(args));
        },
        sub: (name, listener) => store.sub(sessionAtomByName(name), listener),

        hasWriter: () => !!currentWriter(session),
        isBusy: () => sessionBusy(session),
        writerSeq: () => session.writerSeq,
        isOrigin: () => options.isOrigin?.() ?? true,
        retryCommitInFlight: (logPrefix) => retryCommitInFlight(store.get, logPrefix),
        messageParksResume: () => messageParksResume(store.get),
        isApprovalAnswerHeld: (actionId) => session.agentService.isApprovalAnswerHeld(actionId),
        seenAgentActions: (since) => session.host.seenAgentActions(since) ?? [],

        reconcileThread: () => settleBlockedThread(session),
        clearSettlingThreads: () => session.settlingThreads.clear(),
        withThreadWriter: (operation, writerOptions) => {
            command();
            // A message given back or stopped while it was prepared is not
            // sent after all, and a window that has closed prepares nothing.
            const token = writerOptions?.sendToken;
            const stillGoing = (): boolean => goesOn(token) && !detached();
            if (!stillGoing()) return Promise.resolve(undefined);
            return withThreadWriter(store.set, (_guardedSet, guardedSessionSet) => {
                // Closed while the chat's admission was read: nothing of the window runs.
                if (detached()) return Promise.resolve(undefined);
                // The lease this preparation holds, and its own mark on the
                // pending flag: what it frees on its window's detach is only
                // what it holds.
                const lease = currentWriter(session);
                const preparation = Symbol('preparation');
                // The run the window's message started: the session's own
                // promise, which settles whatever becomes of the window.
                let started = null as Promise<void> | null;
                const attached = (): void => {
                    if (detached()) throw canceled('The window that prepared the message closed');
                };
                const prepared = operation({
                    assertCurrent: () => {
                        attached();
                        runEffect(guardedSessionSet, () => {});
                    },
                    set: (name, ...args) => {
                        attached();
                        return (guardedSessionSet as (...a: unknown[]) => unknown)(sessionAtomByName(name), ...copyArgs(args));
                    },
                    beginPending: () => {
                        attached();
                        guardedSessionSet(isWSChatPendingAtom, true);
                        session.pendingPreparation = preparation;
                    },
                    startMessageRun: (submission, onAccepted) => {
                        attached();
                        const copied = copyIn(submission);
                        if (!goesOn(copied.sendToken)) throw canceled('The message no longer goes');
                        options.onSend?.(copied.model);
                        started = startMessageRun(session, store.get, guardedSessionSet, copied, () => {
                            // A window that closed meanwhile has no message box to clear.
                            if (!detached()) onAccepted?.();
                        });
                        return started;
                    },
                });
                const ended = () => {
                    if (session.pendingPreparation === preparation) session.pendingPreparation = null;
                };
                if (!options.untilDetached) return prepared.finally(ended);
                // The window's preparation ends with its window: what it
                // started goes on as the session's, and only that is waited for.
                return options.untilDetached(prepared).then((result) => {
                    if (result !== DETACHED) return result;
                    const run = started as Promise<void> | null;
                    if (!run) {
                        // Nothing was started: the pending flag goes if this
                        // preparation raised it, and the lease is released as
                        // the preparation ends (`withThreadWriter`).
                        if (session.pendingPreparation === preparation && ownsWriter(session, lease)) store.set(isWSChatPendingAtom, false);
                        return undefined;
                    }
                    return run.then(() => undefined, () => undefined);
                }).finally(ended);
            }, session, 'message', !!writerOptions?.capacityChecked, stillGoing, token ?? null);
        },
        refuseAtCapacity: (sendToken) => {
            command();
            return refuseAtCapacity(session, 'message', sendToken ?? null);
        },
        sendRefusal: (token) => messages().refusal(token),
        stops: () => session.stops,
        keepUnsentMessage: (draft, reason, keepOptions) => messages().keepUnsent(copyIn(draft), reason, !!keepOptions?.silent),
        beginSend: (draft) => messages().begin(copyIn(draft)),
        beginEdit: (prompt) => messages().beginEdit(copyIn(prompt)),
        sendNotInstalled: (token, inMessageBox, reason, sendOptions) => messages().notInstalled(token, inMessageBox, reason, !!sendOptions?.silent),
        sendGoesOn: (token) => goesOn(token),
        cancelSend: (token) => messages().cancel(token),
        emitAttachmentResolved: (payload) => emitAttachmentResolved(session.agentService, copyIn(payload)),
        notePreviewReleased: () => session.host.notePreviewReleased(),
        agentActionsChanged: (actions) => session.host.agentActionsChangedInWindow(copyIn(actions), options.viewer?.() ?? null),
        debugTransport: () => session.agentService,
    };
}

setLocalSessionPortFactory((session) => createSessionPort(session));
