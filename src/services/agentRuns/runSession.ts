/**
 * A run session: everything one chat's execution owns.
 *
 * The run engine keeps no state at module level. What it needs between events
 * and across the runs a chat goes through (its transport, the quiet-stream
 * tracker, connect loops in flight, stops held for a reconnecting run, resume
 * bookkeeping) lives here, so that each session is independent of any other
 * in the same realm. Its chat state lives in its own store, which only the
 * session writes; windows render copies of it (`runProjection.ts`).
 *
 * Sessions live in the plugin realm (`addon.agentRuns`), one per chat that a
 * window shows or that has a run going, reused for every run of that chat:
 * the transport holds one run at a time, and a new run waits on it for the
 * cancel of a run stopped while reconnecting. Windows view a session, any
 * number at once, and reach it only through a `SessionPort`.
 */

import { atom, type createStore, type Getter } from 'jotai/vanilla';
import type { AgentService } from '@beaver/agent-core/transport/agentService';
import type { BeaverAgentPrompt } from '@beaver/agent-core/agents/types';
import {
    createStreamActivityTracker,
    streamQuietAtom,
    type StreamActivityTracker,
} from '@beaver/agent-core/run-state/streamActivity';
import type { RunHost } from './runHost';
import type { SessionPort } from './sessionPort';
import type { WriterLease } from './threadWriter';

type Store = ReturnType<typeof createStore>;

/** The session a store belongs to: set in each session's own store. */
const ownSessionAtom = atom<RunSession | null>(null);

/**
 * Why a session starts writing to its chat. Starting a new response (a
 * message, a retry, an edited message, a continuation) counts toward the
 * runs allowed at once and is refused beyond them; an answer to a card or a
 * fill's result, and what the session starts by itself (an automatic retry or
 * resume), always continue their run.
 */
export type WriterPurpose = 'message' | 'retry' | 'edit' | 'continue' | 'answer' | 'automatic';

/** A window's message whose run is installed, until the server admits it (`pendingMessage`). */
export interface PendingMessage {
    /** The send as the registry follows it (`SessionPort.beginSend`). */
    token: string;
    runId: string;
}

/** A retry committing its removal, and whether the user pressed Stop meanwhile. */
export interface RetryCommit {
    runId: string;
    stopRequested: boolean;
}

let sessionSeq = 0;

export class RunSession {
    /** Identifies the session in the registry, in owner tokens and in diagnostics. */
    readonly id = `s${++sessionSeq}-${Date.now().toString(36)}`;

    /**
     * Measures how long the stream has been quiet. Every handler that
     * advances a run notes activity on it: one left out would make its event
     * look like more silence, which is exactly the false report this exists
     * to prevent.
     */
    readonly streamActivity: StreamActivityTracker;

    /** Runs stopped while reconnecting, whose chat waits for the server from the stop on. */
    readonly heldStopRunIds = new Set<string>();

    /**
     * Connect loops in flight, including pre-ready attempts and backoff. The
     * transport reports no connection in that window, so shutdown uses this
     * count to abort a loop.
     */
    connectLoopsInFlight = 0;

    /**
     * Set once the client is going away. A send still preparing a message has
     * no socket or run yet; continuations check this so they don't connect
     * after the client is gone.
     */
    clientShutDown = false;

    /**
     * The run this session recorded as cut off when the instance began to
     * shut down (`noteShutdownCutOffAtom`), before its socket closed.
     */
    cutOffRecordedRunId: string | null = null;

    /** Set while a parked-run resume is being started, before its run is installed. */
    parkedResumeStarting = false;

    /** Fill resumes the server was not ready for yet, in a row. */
    jobResumeRetries = 0;

    /** The next try of a fill resume the server was not ready for, while one is due. Cleared when the session ends. */
    jobResumeTimer: ReturnType<typeof setTimeout> | null = null;

    /** Set while a message waits for the resume it replaces to park. */
    parkingResumeForMessage = false;

    /**
     * Increases whenever the callbacks of the runs started so far are revoked
     * (a run abandoned locally). Callbacks created under an older epoch drop
     * their writes.
     */
    writerCallbackEpoch = 0;

    /** Identifies the latest wait on a stop handoff, so an older one cannot end a newer. */
    cancelHandoffSeq = 0;

    /**
     * The retry whose removal is being committed, from the truncate request
     * until its replacement run is in place. A Stop pressed in that span is
     * held here and applied to the replacement.
     */
    retryCommit: RetryCommit | null = null;

    /**
     * Chats whose next reconcile settles a run the session lost track of.
     * Their local history may hold failed or stopped runs the server never
     * saved.
     */
    readonly settlingThreads = new Set<string>();

    /**
     * The settle of the blocked chat that a window started, while it runs.
     * Every window that shows a blocked chat polls it; the first to see the
     * server stop reporting it active settles it for all (`settleBlockedThread`).
     */
    blockedSettle: Promise<boolean> | null = null;

    /** The session's claim on writing to its chat, while it holds one (`threadWriter.ts`). */
    writerLease: WriterLease | undefined = undefined;

    /** Numbers the provisional claims of the session's new chats. */
    draftSeq = 0;

    /** Counts the writer claims the session has taken: each run, or retry, starts with one. */
    writerSeq = 0;

    /** Set once the session has left its registry; it starts nothing afterwards. */
    ended = false;

    /**
     * Called when something outside the session's store that decides whether
     * it is busy changes (its writer claim, connect loops, a retry commit, a
     * resume being started), so the registry follows it at once. Set by the
     * registry.
     */
    lifecycleListener: (() => void) | null = null;

    /**
     * Why the session may not start writing now (too many runs at once), or
     * null. Asked before the session claims its chat. Set by the registry.
     */
    capacityRefusal: ((purpose: WriterPurpose) => { title: string; text: string } | null) | null = null;

    /** Why the session last refused to start writing (`withThreadWriter`), until it next tries. */
    lastRefusal: { title: string; text: string } | null = null;

    /**
     * Told why the chat refused a window's message (`sendToken`), as its
     * notice says: the reason belongs to that message. Set by the registry.
     */
    messageRefused: ((sendToken: string, refusal: { title: string; text: string }) => void) | null = null;

    /**
     * Whether the instance still follows a window's message or edit
     * (`sendToken`): one its chat gave up goes no further. Set by the registry.
     */
    messageGoesOn: ((sendToken: string) => boolean) | null = null;

    /**
     * The message whose run is installed but not yet admitted by the server
     * (past its claim and tail check: the `thread` event). Cleared when the
     * server admits or refuses it; a run that fails meanwhile leaves it to the
     * registry, which settles it.
     */
    pendingMessage: PendingMessage | null = null;

    /**
     * Told when the server admits or refuses the pending message (`reason`
     * says why it refused). Set by the registry, which takes a refused
     * message's run out of the chat; without one, the window that sent a
     * refused message restores its own message box.
     */
    messageOutcome: ((message: PendingMessage, outcome: 'admitted' | 'refused', reason: string | null) => void) | null = null;

    /**
     * Told when a retry replaces run `runId` with `replacementRunId`, which
     * asks the same message again (an automatic retry or the Retry button),
     * or the edit of it the user sent (`editedPrompt`); `retriedBy` is the
     * window that pressed the button; `editToken` is the edit's send as the
     * window began it (`SessionPort.beginEdit`). Set by the registry.
     */
    messageRetried: ((runId: string, replacementRunId: string, retriedBy: string | null, editedPrompt: BeaverAgentPrompt | null, editToken?: string | null) => void) | null = null;

    /** The window whose command the session is handling now, if a window issued one. Set by the registry. */
    commandWindow: (() => string | null) | null = null;

    /**
     * The chat turned out to be gone on the server in the middle of an
     * operation (a retry's truncation answered 404). The operation only
     * records it and fails as for any other failure of that step; the
     * registry takes the chat down the deletion path once the session holds
     * no writer and no scheduled replacement, or when it ends.
     */
    chatGoneOnServer: { threadId: string; generation: number; error: unknown } | null = null;

    /**
     * The window that claimed the chat's approval verdict
     * (`beginApprovalVerdictAtom`), while it holds the claim: the claim goes
     * when that window closes.
     */
    verdictWindow: string | null = null;

    /**
     * Counts the runs the server admitted in the session (its `thread`
     * event): a response ran. A message refused, or never admitted, adds
     * nothing.
     */
    admissions = 0;

    /**
     * The window preparation that raised the chat's pending flag while it
     * prepares a message (`WriterScope.beginPending`), until it ends.
     */
    pendingPreparation: symbol | null = null;

    /** Counts the Stops asked of the session (`closeWSConnectionAtom`). */
    stops = 0;

    /**
     * When a Stop was last asked of the session (ms since epoch; 0 for
     * never). The server may still be ending that response for a while: a
     * delete of the chat waits for it (`InstanceAgentRuns.stopForDeletion`).
     */
    lastStopAt = 0;

    /**
     * Counts the times the registry stopped the session's runs while its chat
     * stayed open (`closeAll`). Each time gives its library operations a new
     * owner (`sessionOwner`), so a write queued or captured for a stopped run
     * stays refused while the chat's next runs write.
     */
    ownerGeneration = 0;

    constructor(
        /** The session's private store: the authority for its chat state (`sessionStateAtoms`). */
        readonly store: Store,
        readonly agentService: AgentService,
        readonly host: RunHost,
    ) {
        this.streamActivity = createStreamActivityTracker({
            publish: (state) => store.set(streamQuietAtom, state),
        });
        store.set(ownSessionAtom, this);
    }
}

let installed: RunSession | null = null;
let installedPort: SessionPort | null = null;
let beforeFirstUse: (() => void) | null = null;
let localPortFactory: ((session: RunSession) => SessionPort) | null = null;

function prepareFirstUse(): void {
    if (!beforeFirstUse) return;
    const prepare = beforeFirstUse;
    beforeFirstUse = null;
    prepare();
}

/**
 * Make `session`, created in this realm, the one window code here talks to.
 * Unit tests run a window and its session in one realm this way; a Zotero
 * window installs the port of its plugin-realm session instead
 * (`installSessionPort`). `beforeFirstUse` runs once, when the session is
 * first asked for.
 */
export function installRunSession(session: RunSession, options?: { beforeFirstUse?: () => void }): void {
    installed = session;
    installedPort = null;
    beforeFirstUse = options?.beforeFirstUse ?? null;
}

/**
 * Make `port` the session window code in this realm talks to. `beforeFirstUse`
 * runs once, when the port is first asked for: the window attaches its
 * projection there, after the modules that define the session's state have
 * loaded.
 */
export function installSessionPort(port: SessionPort, options?: { beforeFirstUse?: () => void }): void {
    installed = null;
    installedPort = port;
    beforeFirstUse = options?.beforeFirstUse ?? null;
}

/** Set by `sessionPort.ts`, so a session installed in this realm gets a port. */
export function setLocalSessionPortFactory(factory: (session: RunSession) => SessionPort): void {
    localPortFactory = factory;
}

/**
 * The session installed in this realm. Only engine code running in the same
 * realm as its session uses this (unit tests); window code uses
 * `getSessionPort()`.
 */
export function getRunSession(): RunSession {
    if (!installed) throw new Error('No run session is installed in this realm');
    prepareFirstUse();
    return installed;
}

/** The port of the session this realm's window code talks to. */
export function getSessionPort(): SessionPort {
    prepareFirstUse();
    if (installedPort) return installedPort;
    if (!installed) throw new Error('No run session is installed');
    if (!localPortFactory) throw new Error('Session ports are not loaded');
    installedPort = localPortFactory(installed);
    return installedPort;
}

/**
 * The session that owns the store `get` reads, or null for any other store
 * (a window's).
 */
export function ownSessionOf(get: Getter): RunSession | null {
    return get(ownSessionAtom);
}

/**
 * The session that owns the store `get` reads, or the session installed in
 * this realm for any other store.
 */
export function sessionOf(get: Getter): RunSession {
    return get(ownSessionAtom) ?? getRunSession();
}
