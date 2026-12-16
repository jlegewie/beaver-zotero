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
 * Calls are in-process calls; some return promises. A session outlives the
 * windows that view it, so data a window passes in is copied into the
 * session's realm (`copyIn`); callbacks are called by reference, and a wait on
 * a window's promise ends when that window detaches (`untilDetached`).
 */

import type { AgentService } from '@beaver/agent-core/transport/agentService';
import type { ModelConfig } from '@beaver/agent-core/types/models';
import type { MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import type { NotInstalled, WindowMessages } from './outgoingMessages';
import type { AttachmentResolvedPayload } from '../attachmentResolved';
import { activeRunAtom } from '@beaver/agent-core/run-state/atoms';
import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { checkExternalReferencesAtom, type CheckReason } from './citationMatches';
import { isRunActive, type AgentRun } from '@beaver/agent-core/agents/types';
import { emitAttachmentResolved } from './attachmentResolvedEvent';
import { copyIn } from './copyIn';
import { jobWaitAtom } from './jobWait';
import { runEffect } from './runHost';
import type { RunSession } from './runSession';
import type { UnsentDraft } from './unsentMessages';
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
     * Raise the chat's pending flag on behalf of this preparation. If the
     * window closes before the run starts, the flag is lowered again, but only
     * while this preparation still owns it.
     */
    beginPending(): void;
    /**
     * Start the run of an assembled message. `onAccepted` runs once the run is
     * installed, unless the window has closed. A message the server refuses is
     * given back by the instance (`OutgoingMessages`).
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
    /** Submit evidence without changing which window issued the last command. */
    checkCitations(rows: ExternalReference[], reason?: CheckReason): Promise<void>;
    /** Whether this session produced the snapshot by appending to existing response text. */
    isTextAppend(run: AgentRun): boolean;
    /** Whether the session holds its chat's writer lease. */
    hasWriter(): boolean;
    /**
     * Whether the session has work going (a message being prepared, a run, a
     * stop or retry settling, a fill it waits on). A busy session stays alive
     * when no window views it.
     */
    isBusy(): boolean;
    /** Increases whenever the session starts writing to its chat (a run, a retry). */
    writerSeq(): number;
    /** Whether this port's window sent the latest message; the run's once-only window effects go there. */
    isOrigin(): boolean;
    retryCommitInFlight(logPrefix: string): boolean;
    messageParksResume(): boolean;
    isApprovalAnswerHeld(actionId: string): boolean;

    // --- Commands ----------------------------------------------------------
    /** Settle the blocked chat against the server's history, once for all windows (`settleBlockedThread`). */
    reconcileThread(): Promise<boolean>;
    /** Forget the chats whose next reconcile would settle a lost run. */
    clearSettlingThreads(): void;
    /**
     * Prepare a message under the chat's writer lease: claims the chat and
     * reads admission first, as every send does.
     */
    withThreadWriter<T>(operation: (scope: WriterScope) => Promise<T>, options?: { capacityChecked?: boolean; sendToken?: string | null }): Promise<T | undefined>;
    /**
     * Refuse a send that must change the chat before it goes (parking a resume)
     * up front, with a notice, when too many chats are working. Returns whether it refused.
     */
    refuseAtCapacity(sendToken?: string | null): boolean;
    /** How many Stops the session received; a Stop during preparation is the user's and cancels the send quietly. */
    stops(): number;
    /**
     * Keep a message that never reached the server for its chat; the sending window
     * is told unless `silent`, and the message box gets it back when a window opens the chat.
     */
    keepUnsentMessage(draft: UnsentDraft, reason: string | null, options?: { silent?: boolean }): void;
    /**
     * Register a send with the message box contents. The instance tracks it
     * until its outcome is known and gives it back to the chat if it is not
     * sent, even after the window closes. Returns the send token used by the
     * submission and `sendNotInstalled`.
     */
    beginSend(draft: UnsentDraft): string;
    /**
     * Register an edited message (`prompt`: text and chips as the user left
     * them), tracked like `beginSend` so the edit is kept for its chat if the
     * window closes before handing it to the session. The window ends it with
     * `sendNotInstalled` when it keeps the edit; once the session has the
     * edit, the session tracks it.
     */
    beginEdit(prompt: { content?: string; attachments?: MessageAttachment[] }): string;
    /**
     * End a `beginSend` send whose run was never installed. The window puts
     * the message back in its own box only if `inMessageBox` (it shows the
     * chat), the instance still tracks the send, and the chat is not gone or
     * being deleted; the result says so, with the chat's refusal reason if
     * any. Otherwise the instance gives the message back itself (to its chat,
     * or as a new chat's draft once the chat is gone). `silent` (after the
     * user's Stop) suppresses the notice.
     */
    sendNotInstalled(token: string, inMessageBox: boolean, options?: { silent?: boolean }): NotInstalled;
    /** Whether send `token` may still proceed: still tracked, not stopped, and its window did not close before the run was installed. */
    sendGoesOn(token: string | null | undefined): boolean;
    /** The user stopped send `token` before its run was installed. */
    cancelSend(token: string): void;
    /** Report a resolved attachment to the backend on the session's socket. */
    emitAttachmentResolved(payload: AttachmentResolvedPayload): void;
    /** A window that no longer shows the chat closed its note preview; windows showing the chat may now show it. */
    notePreviewReleased(): void;

    // --- Development ---------------------------------------------------------
    /** The session's transport, for development endpoints that inspect or fault it. */
    debugTransport(): AgentService;
}

/**
 * Owner key of a session's library operations and sync pauses: `run:<id>`, or
 * `run:<id>:<n>` after `n` stops while the chat stayed open
 * (`RunSession.ownerGeneration`). Releasing `run:<id>` (`releaseOwnerRuns`)
 * also releases the later keys, which share its prefix.
 */
export function sessionOwner(session: RunSession): string {
    return session.ownerGeneration ? `run:${session.id}:${session.ownerGeneration}` : `run:${session.id}`;
}

/** `SessionPort.isBusy`; a run waiting on a card or a parked run waiting on a fill counts. */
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
 * Copy a window's atom arguments into the plugin realm. An updater function
 * runs in the session's store but builds its value in the window's realm, so
 * its return value is copied too.
 */
function copyArgs(args: unknown[]): unknown[] {
    return args.map((arg) =>
        typeof arg === 'function'
            ? (...inner: unknown[]) => copyIn((arg as (...a: unknown[]) => unknown)(...inner))
            : copyIn(arg));
}

/** How a window's port reports to the registry. */
export interface SessionPortOptions {
    isOrigin?: () => boolean;
    /** The window issued a command: the session's dialogs show there. */
    onCommand?: () => void;
    /** The window's message starts a run: its once-only effects go to this window, and the session's own later runs use `model`. */
    onSend?: (model: ModelConfig | null) => void;
    /** The window's messages in this chat (`OutgoingMessages`); absent on the registry's own port. */
    messages?: WindowMessages;
    /**
     * Race a promise of the port's window against its detach (`WindowLifetimes.race`).
     * Absent when the holder is not a window; plugin-realm operations are unbounded.
     */
    untilDetached?: <T>(promise: Promise<T>) => Promise<T | Detached>;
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

        checkCitations: (rows, reason) => session.ended || detached()
            ? Promise.resolve() : store.set(checkExternalReferencesAtom, copyIn(rows), reason),
        isTextAppend: (run) => session.textAppends.has(run),
        hasWriter: () => !!currentWriter(session),
        isBusy: () => sessionBusy(session),
        writerSeq: () => session.writerSeq,
        isOrigin: () => options.isOrigin?.() ?? true,
        retryCommitInFlight: (logPrefix) => retryCommitInFlight(store.get, logPrefix),
        messageParksResume: () => messageParksResume(store.get),
        isApprovalAnswerHeld: (actionId) => session.agentService.isApprovalAnswerHeld(actionId),

        reconcileThread: () => settleBlockedThread(session),
        clearSettlingThreads: () => session.settlingThreads.clear(),
        withThreadWriter: (operation, writerOptions) => {
            command();
            // Skip a send that was given back or stopped, and a closed window.
            const token = writerOptions?.sendToken;
            const stillGoing = (): boolean => goesOn(token) && !detached();
            if (!stillGoing()) return Promise.resolve(undefined);
            return withThreadWriter(session, (guardedSessionSet) => {
                // The window closed while admission was read.
                if (detached()) return Promise.resolve(undefined);
                // On detach, a preparation frees only its own lease and pending mark.
                const lease = currentWriter(session);
                const preparation = Symbol('preparation');
                // A session promise: it settles even if the window goes away.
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
                // Never wait on the window's promise past its detach: after
                // detach, wait only for the run it started, which the session owns.
                return options.untilDetached(prepared).then((result) => {
                    if (result !== DETACHED) return result;
                    const run = started as Promise<void> | null;
                    if (!run) {
                        // Nothing started: lower the pending flag if this preparation raised
                        // it and still holds the lease; `withThreadWriter` releases the lease.
                        if (session.pendingPreparation === preparation && ownsWriter(session, lease)) store.set(isWSChatPendingAtom, false);
                        return undefined;
                    }
                    return run.then(() => undefined, () => undefined);
                }).finally(ended);
            }, 'message', !!writerOptions?.capacityChecked, stillGoing, token ?? null);
        },
        refuseAtCapacity: (sendToken) => {
            command();
            return refuseAtCapacity(session, 'message', sendToken ?? null);
        },
        stops: () => session.stops,
        keepUnsentMessage: (draft, reason, keepOptions) => messages().keepUnsent(copyIn(draft), reason, !!keepOptions?.silent),
        beginSend: (draft) => messages().begin(copyIn(draft)),
        beginEdit: (prompt) => messages().beginEdit(copyIn(prompt)),
        sendNotInstalled: (token, inMessageBox, sendOptions) => messages().notInstalled(token, inMessageBox, !!sendOptions?.silent),
        sendGoesOn: (token) => goesOn(token),
        cancelSend: (token) => messages().cancel(token),
        emitAttachmentResolved: (payload) => emitAttachmentResolved(session.agentService, copyIn(payload)),
        notePreviewReleased: () => session.host.notePreviewReleased(),
        debugTransport: () => session.agentService,
    };
}
