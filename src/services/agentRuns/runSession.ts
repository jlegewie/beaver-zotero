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
 * Sessions live in the plugin realm (`addon.agentRuns`): one per chat that a
 * window shows or that has a run going, reused for each of its runs: the
 * transport holds one run at a time, and a new run waits on it for the
 * cancel of a run stopped while reconnecting. Any number of windows view a
 * session, and only through a `SessionPort`.
 */

import { atom, type createStore, type Getter } from 'jotai/vanilla';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import type { AgentService } from '@beaver/agent-core/transport/agentService';
import {
    createStreamActivityTracker,
    streamQuietAtom,
    type StreamActivityTracker,
} from '@beaver/agent-core/run-state/streamActivity';
import type { RunHost } from './runHost';
import type { Refusal, SessionMessages } from './outgoingMessages';
import type { SessionPort } from './sessionPort';
import type { WriterLease } from './threadWriter';

type Store = ReturnType<typeof createStore>;

/** The session a store belongs to: set in each session's own store. */
const ownSessionAtom = atom<RunSession | null>(null);

/**
 * Why a session starts writing to its chat. A new response (message, retry,
 * edit, continue) counts toward the runs allowed at once and is refused
 * beyond them; `answer` and `automatic` continue an existing run and are
 * exempt from that capacity check.
 */
export type WriterPurpose = 'message' | 'retry' | 'edit' | 'continue' | 'answer' | 'automatic';

/** What the registry is told of, and asked by, a session it holds (`RunSession.hooks`). */
export interface SessionHooks {
    /** State outside the store that decides whether the session is busy changed (writer claim, connect loops, retry commit, resume start). */
    lifecycleChanged(): void;
    /** Why the session may not start writing now (too many runs), or null. Asked before it claims its chat. */
    capacityRefusal(purpose: WriterPurpose): Refusal | null;
    /** The window whose command the session is handling now, if a window issued one. */
    commandWindow(): string | null;
    /** Whether a window shows the session's chat (and so reads how a run whose connection was lost ended). */
    shown(): boolean;
    /**
     * A retry replaced run `runId` with `replacementRunId` (the same message,
     * or with `edited` the user's edit of it, followed like a send).
     * `retriedBy` is the window that pressed Retry.
     */
    messageRetried(runId: string, replacementRunId: string, retriedBy: string | null, edited: boolean): void;
    /** The windows' messages in the session's chat, from the click until the server admits each one (`OutgoingMessages`). */
    readonly messages: SessionMessages;
}

/** A retry committing its removal, and whether the user pressed Stop meanwhile. */
export interface RetryCommit {
    runId: string;
    stopRequested: boolean;
}

let sessionSeq = 0;

export class RunSession {
    /** Retained across pre-admission retries until the chat has an id. */
    newChatProjectId?: string | null;
    /** Identifies the session in the registry, in owner tokens and in diagnostics. */
    readonly id = `s${++sessionSeq}-${Date.now().toString(36)}`;

    /**
     * Measures how long the stream has been quiet. Every handler that
     * advances a run notes activity on it: one left out would make its event
     * look like more silence, which is exactly the false report this exists
     * to prevent.
     */
    readonly streamActivity: StreamActivityTracker;

    /** Identify append-only snapshots across viewers without retaining old runs or changing saved data. */
    readonly textAppends = new WeakSet<AgentRun>();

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
     * Stops whose cancel is still waiting for the server to end the run and
     * send its citations (`closeWSConnectionAtom`). The session is not ended
     * meanwhile, which would close the socket they arrive on.
     */
    stopsSettling = 0;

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
     * The settle of a blocked chat in progress. Every window showing the chat
     * polls the server; the first to see it idle settles it for all
     * (`settleBlockedThread`).
     */
    blockedSettle: Promise<boolean> | null = null;

    /** The session's claim on writing to its chat, while it holds one (`threadWriter.ts`). */
    writerLease: WriterLease | undefined = undefined;

    /** Numbers the provisional claims of the session's new chats. */
    draftSeq = 0;

    /** Increases each time the session acquires a new writer lease. */
    writerSeq = 0;

    /** Set once the session has left its registry; it starts nothing afterwards. */
    ended = false;

    /** Set by the registry while it holds the session; cleared as the session ends. */
    hooks: SessionHooks | null = null;

    /**
     * Set when an operation found the chat deleted on the server (e.g. a
     * retry's truncation got 404). The operation only records it and fails;
     * the registry runs the deletion path once the session holds no writer
     * and no scheduled replacement, or when it ends.
     */
    chatGoneOnServer: { threadId: string; generation: number; error: unknown } | null = null;

    /** The window holding the chat's approval-verdict claim (`beginApprovalVerdictAtom`); released when that window closes. */
    verdictWindow: string | null = null;

    /** Counts the runs the server admitted in this session (its `thread` event). */
    admissions = 0;

    /** The window preparation that raised the chat's pending flag (`WriterScope.beginPending`), until it ends. */
    pendingPreparation: symbol | null = null;

    /** Counts the Stops asked of the session (`closeWSConnectionAtom`). */
    stops = 0;

    /**
     * When Stop was last asked (ms since epoch; 0 for never). The server may
     * still be ending that response, so deleting the chat waits for it
     * (`InstanceAgentRuns.stopForDeletion`).
     */
    lastStopAt = 0;

    /**
     * Counts the times the registry stopped the session's runs while the chat
     * stayed open (`closeAll`). Each bump gives library operations a new owner
     * (`sessionOwner`), so writes queued or captured for a stopped run stay
     * refused while later runs write.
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

let installedPort: SessionPort | null = null;

/** Make `port` the session window code in this realm talks to. Returns the port it replaces. */
export function installSessionPort(port: SessionPort | null): SessionPort | null {
    const previous = installedPort;
    installedPort = port;
    return previous;
}

/** Late window callbacks can outlive the renderer's session. */
export function tryGetSessionPort(): SessionPort | null {
    return installedPort;
}

/** The port of the session this realm's window code talks to. */
export function getSessionPort(): SessionPort {
    if (!installedPort) throw new Error('No run session is installed');
    return installedPort;
}

/**
 * The session that owns the store `get` reads, or null for any other store
 * (a window's).
 */
export function ownSessionOf(get: Getter): RunSession | null {
    return get(ownSessionAtom);
}

/** The session that owns the store `get` reads. Engine code runs only on a session's own store. */
export function sessionOf(get: Getter): RunSession {
    const session = ownSessionOf(get);
    if (!session) throw new Error('Not a run session\'s store');
    return session;
}
