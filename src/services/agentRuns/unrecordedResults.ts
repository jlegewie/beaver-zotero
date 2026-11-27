/**
 * Library writes whose results never reached the server.
 *
 * A run's connection can be lost right after Zotero applied a write and before
 * its result reached the server, which then keeps the action unconfirmed,
 * with no result to undo it by. The instance keeps each such result, whether
 * or not a window shows the chat, and sends it until the server has it
 * (`record`). Until then every window shows the kept result over the server's
 * copy of the action (`entries`, and the `UNRECORDED_RESULTS_EVENT` it
 * publishes), so the action shows as applied, with Undo, and is never offered
 * to be applied a second time.
 *
 * The server records a result only while nothing has decided the action
 * since, so an undo, rejection or newer apply made meanwhile, in any window,
 * stands. An action undone before its result was recorded is forgotten here
 * (`forget`) and not recorded at all.
 *
 * Each result belongs to the account that ran it. Another account signing in
 * leaves it kept but unseen and unsent; it is shown and sent again once that
 * account signs back in, so Zotero's write is never offered to it a second
 * time.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { isUnconfirmedAction, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ExecutedAction, WSUndeliveredActionsInfo } from '@beaver/agent-core/protocol/agentProtocol';
import { agentActionsService, type AckActionLink, type AckSkippedAction } from '@beaver/agent-core/transport/clients/agentActionsService';
import { assertCredentialGeneration, getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { getSearchableLibraryIds, isLibraryAccessReady } from '../agentDataProvider/utils';

/** Published to every window when a result is kept, and when the server has recorded results. */
export const UNRECORDED_RESULTS_EVENT = 'agent-runs:unrecorded-results';

/**
 * Delays before re-sending results that did not reach the backend; the last
 * one repeats.
 */
const ACK_RETRY_MS = [2_000, 5_000, 15_000, 30_000];

/**
 * How long to keep re-sending one run's results. A load of the thread re-sends
 * at once (`resume`), so this only bounds a backend that keeps failing.
 */
const ACK_GIVE_UP_MS = 30 * 60_000;

/** Bound on one acknowledgement, so a stalled request still reaches its retry. */
const ACK_TIMEOUT_MS = 20_000;

/**
 * How long the server's answer for a result stays known after it was
 * recorded: a load of the thread already under way then may still bring the
 * copy from before (`settledStates`).
 */
const SETTLED_KEEP_MS = 2 * 60_000;

/** An action Zotero applied whose result the server has not recorded. */
export interface UnrecordedResult {
    runId: string;
    resultData: Record<string, any>;
    /** The request that applied it, to show an action the thread never received. */
    executed?: ExecutedAction;
    /** The account that ran it: only that account sees it, or sends it. */
    userId: string | null;
    /** The libraries searchable when its run started. */
    libraries: number[] | null;
    /**
     * The server said it has no record of the action, so there is nothing to
     * acknowledge; kept so the card stays as Zotero has it.
     */
    unknownToServer?: boolean;
    /** The chat of its run, when known: deleting the chat drops it (`forgetChat`). */
    threadId?: string | null;
}

/** The server's answer for a result it recorded lately (`settledStates`). */
export interface SettledResult {
    /** The action as the server now has it. */
    state: Partial<AgentAction>;
    runId: string;
    /** The request that applied it, to show an action the load's copy of the thread did not have. */
    executed?: ExecutedAction;
}

/** What windows apply to the actions they show (`UNRECORDED_RESULTS_EVENT`). */
export type UnrecordedResultsEvent =
    | {
        /** Results kept for `runId`: show them over the server's copy. */
        kind: 'recorded';
        runId: string;
        entries: Array<[string, UnrecordedResult]>;
    }
    | {
        /** The server answered for `runId`'s results. */
        kind: 'settled';
        runId: string;
        /** Each action as the server now has it, by id. */
        states: Array<[string, Partial<AgentAction>]>;
        /** Actions nothing changed while the request was out: only these take their state. */
        untouched: string[];
        /** Actions built from their execute request, to replace with the server's copy. */
        replace: string[];
    };

/** The signed-in account's user, whose kept results are shown and sent. */
export function signedInUserId(): string | null {
    return Zotero.Beaver?.account?.getSnapshot().session?.user?.id ?? null;
}

/** Whose a run's results are, and what they may touch: read when the run starts (`UnrecordedResults.record`). */
export interface RunScope {
    userId: string | null;
    /** The libraries searchable when the run started; null while the library scope had not loaded. */
    libraries: number[] | null;
}

/** The signed-in account and the libraries searchable now. */
export function currentRunScope(): RunScope {
    return { userId: signedInUserId(), libraries: isLibraryAccessReady() ? getSearchableLibraryIds() : null };
}

/**
 * Whether a kept result may leave this computer under `now` (`currentRunScope`):
 * it belongs to the signed-in account, and every library searchable when its
 * run started still is. A result does not say every library it touched, so
 * once any of them is excluded none of it is sent.
 */
function mayLeaveComputer(entry: UnrecordedResult, now: RunScope): boolean {
    const searchable = now.libraries;
    return entry.userId === now.userId && !!entry.libraries && !!searchable && entry.libraries.every((id) => searchable.includes(id));
}

/** Whether nothing has settled `action` since it was sent to Zotero: it waits for its result to be recorded. */
export function awaitsRecord(action: AgentAction): boolean {
    return action.status === 'pending' || isUnconfirmedAction(action);
}

/**
 * `action` with the result Zotero applied for it, which the server has yet
 * to record: shown applied, with Undo (see `UnrecordedResults.latest`).
 */
export function withKeptResult(action: AgentAction, entry: UnrecordedResult | null | undefined): AgentAction {
    if (!entry || !awaitsRecord(action)) return action;
    return {
        ...action,
        status: 'applied',
        result_data: entry.resultData,
        error_message: undefined,
        error_details: undefined,
    };
}

/** `action` as the server has it: each field set, since a copied state omits empty ones. */
export function withServerState(action: AgentAction, state: Partial<AgentAction>): AgentAction {
    return {
        ...action,
        status: state.status ?? action.status,
        result_data: state.result_data ?? undefined,
        error_message: state.error_message ?? undefined,
        error_details: state.error_details ?? undefined,
    };
}

/** Publishes to every window; a window applies the event to the chat it shows. */
function publishToWindows(event: UnrecordedResultsEvent): void {
    Zotero.Beaver?.runtime?.publish(UNRECORDED_RESULTS_EVENT, event);
}

export class UnrecordedResults {
    private readonly results = new Map<string, UnrecordedResult>();
    /** Runs whose results are being sent, and until when. */
    private readonly sending = new Map<string, Promise<void>>();
    /** Wakes each send waiting to be retried. */
    private readonly wakers = new Set<() => void>();
    /** The server's answer for each result recorded lately, by action id. */
    private readonly settledLately = new Map<string, SettledResult & { userId: string | null; until: number }>();
    private disposed = false;

    /**
     * `publish` tells the windows; what it returns is awaited, so a single
     * realm can apply the event before `record` resolves.
     */
    constructor(private readonly publish: (event: UnrecordedResultsEvent) => unknown = publishToWindows) {}

    /**
     * Keep the results of a run's actions that never reached the server, show
     * them in every window, and send them until the server has them. Resolves
     * once sent, or given up on for now.
     */
    async record(info: WSUndeliveredActionsInfo, runScope: RunScope, threadId?: string | null): Promise<void> {
        if (this.disposed) return;
        // Reported after its chat was deleted: the server has nothing to record it on.
        if (threadId && Zotero.Beaver?.presence?.isDeleted(threadId)) return;
        // The actions belong to the account that ran them, which may have
        // changed by the time the report arrives (it waits for writes to settle).
        const entries = info.actions.map((action): [string, UnrecordedResult] => [action.actionId, {
            runId: info.runId,
            resultData: action.resultData,
            executed: action.executed,
            userId: runScope.userId,
            libraries: runScope.libraries ? [...runScope.libraries] : null,
            threadId,
        }]);
        for (const [id, entry] of entries) this.results.set(id, entry);
        await this.tell({ kind: 'recorded', runId: info.runId, entries });
        await this.send(info.runId);
    }

    /** The signed-in account's kept results, as copies for a window. */
    entries(): Map<string, UnrecordedResult> {
        const userId = signedInUserId();
        const own = [...this.results].filter(([, entry]) => entry.userId === userId);
        return new Map(JSON.parse(JSON.stringify(own)) as Array<[string, UnrecordedResult]>);
    }

    /**
     * `action` as the instance knows it now: which copy of an action wins.
     * What Zotero did is newer than any copy of the action that still waits
     * for its record (`awaitsRecord`), wherever that copy came from (a read
     * of the chat, a session's record of its runs' updates, another window).
     * Over such a copy, the result the instance keeps wins (Zotero applied
     * it; the server has yet to record it), and once the server recorded it,
     * the server's answer (`settledStates`), for as long as a read from
     * before may still be shown. A copy that settled otherwise (undone,
     * rejected) stands. Returns `action` itself when nothing newer is known.
     */
    latest(action: AgentAction): AgentAction {
        if (!awaitsRecord(action)) return action;
        const kept = this.get(action.id);
        if (kept) return withKeptResult(action, kept);
        const settled = this.settledStates().get(action.id);
        return settled ? withServerState(action, settled.state) : action;
    }

    /**
     * The server's answer for results it recorded lately, as copies for a
     * window: a load that began before then shows the action this way.
     */
    settledStates(): Map<string, SettledResult> {
        const now = Date.now();
        const userId = signedInUserId();
        for (const [id, settled] of this.settledLately) if (settled.until <= now) this.settledLately.delete(id);
        const states = [...this.settledLately]
            .filter(([, settled]) => settled.userId === userId)
            .map(([id, { state, runId, executed }]) => [id, { state, runId, executed }]);
        return new Map(JSON.parse(JSON.stringify(states)) as Array<[string, SettledResult]>);
    }

    /** The kept result of `actionId`, if the signed-in account has one. */
    get(actionId: string): UnrecordedResult | undefined {
        const entry = this.results.get(actionId);
        return entry && entry.userId === signedInUserId() ? entry : undefined;
    }

    /** Stop keeping `actionIds`: the server settled them, or the user undid them. */
    forget(actionIds: readonly string[]): void {
        for (const id of actionIds) {
            this.results.delete(id);
            this.settledLately.delete(id);
        }
    }

    /**
     * The chat was deleted, and its actions with it: its kept results are
     * not sent any more. An acknowledgement already on its way lands on
     * nothing (the server skips actions it has no record of).
     */
    forgetChat(threadId: string): void {
        const ids = [...this.results].filter(([, entry]) => entry.threadId === threadId).map(([id]) => id);
        this.forget(ids);
    }

    /**
     * Send every kept result of the signed-in account now, including ones
     * given up on: a load of a thread says the backend can be reached, and
     * the account that ran them may have signed in again.
     */
    resume(): void {
        this.retryNow();
        const userId = signedInUserId();
        const runIds = [...this.results.values()].filter((entry) => entry.userId === userId).map((entry) => entry.runId);
        for (const runId of new Set(runIds)) void this.send(runId);
    }

    /** Re-send waiting results now, e.g. once the backend answered again. */
    retryNow(): void {
        for (const wake of [...this.wakers]) wake();
    }

    /** The instance shuts down: nothing more is sent. */
    dispose(): void {
        this.disposed = true;
        this.results.clear();
        this.settledLately.clear();
        this.retryNow();
    }

    private async tell(event: UnrecordedResultsEvent): Promise<void> {
        try {
            await this.publish(event);
        } catch (error) {
            logger(`unrecordedResults: a window failed to show results of run ${event.runId}: ${error}`, 1);
        }
    }

    /** Send `runId`'s kept results, unless that is already under way. */
    private send(runId: string): Promise<void> {
        const running = this.sending.get(runId);
        if (running) return running;
        const sending = this.sendRun(runId).finally(() => this.sending.delete(runId));
        this.sending.set(runId, sending);
        return sending;
    }

    /**
     * Acknowledge `runId`'s kept results, retrying until it lands, and tell
     * the windows how the server then has each action. Each attempt sends
     * what is still kept, so an action undone meanwhile is left as the undo
     * recorded it.
     */
    private async sendRun(runId: string): Promise<void> {
        const startedAt = Date.now();
        for (let attempt = 0; !this.disposed; attempt++) {
            // Another account's results stay kept, for when it signs in again.
            const now = currentRunScope();
            const entries = [...this.results].filter(([, entry]) => entry.runId === runId && entry.userId === now.userId);
            const generation = getCredentialGeneration();
            const known = entries.filter(([, entry]) => !entry.unknownToServer);
            const sendable = known.filter(([, entry]) => mayLeaveComputer(entry, now));
            if (sendable.length < known.length) {
                logger(`unrecordedResults: a library was excluded since run ${runId} started; not recording its actions`, 1);
            }
            if (sendable.length === 0) return;
            const links: AckActionLink[] = sendable.map(([id, entry]) => ({
                action_id: id,
                result_data: entry.resultData as AckActionLink['result_data'],
            }));
            try {
                const response = await agentActionsService.acknowledgeActions(runId, links, {
                    onlyUndecided: true,
                    timeoutMs: ACK_TIMEOUT_MS,
                    // Checked again right before each dispatch, since a request
                    // can wait on authentication.
                    assertDispatch: () => {
                        if (this.disposed) throw new Error('Beaver is shutting down');
                        assertCredentialGeneration(generation);
                        const atDispatch = currentRunScope();
                        if (!sendable.every(([, entry]) => mayLeaveComputer(entry, atDispatch))) {
                            throw new Error('A library was excluded since the run started');
                        }
                        // Undone, or its chat deleted, while the request waited: send what is still kept.
                        if (!sendable.every(([id, entry]) => this.results.get(id) === entry)) {
                            throw new Error('A result was forgotten while the request waited');
                        }
                    },
                });
                if (response.success) {
                    await this.settled(runId, links, response.skipped ?? [], sendable);
                    return;
                }
            } catch (error) {
                logger(`unrecordedResults: acknowledging run ${runId} failed: ${error}`, 1);
            }
            if (this.disposed) return;
            if (Date.now() - startedAt >= ACK_GIVE_UP_MS) {
                // Kept, so the next load of the thread tries again.
                logger(`unrecordedResults: giving up on run ${runId} for now`, 1);
                return;
            }
            await this.waitForRetry(ACK_RETRY_MS[Math.min(attempt, ACK_RETRY_MS.length - 1)]);
        }
    }

    /**
     * The server answered: each action is as this request recorded it, or as
     * it stood when left alone (applied by an attempt whose response was
     * lost, or undone in another window). One the server has no record of
     * stays kept, as Zotero has it.
     */
    private async settled(
        runId: string,
        links: AckActionLink[],
        skipped: AckSkippedAction[],
        sent: Array<[string, UnrecordedResult]>,
    ): Promise<void> {
        const states = new Map<string, Partial<AgentAction>>(links.map((link) => [link.action_id, {
            status: 'applied',
            result_data: link.result_data,
            error_message: undefined,
            error_details: undefined,
        }]));
        const missing = new Set<string>();
        for (const left of skipped) {
            if (left.status) {
                states.set(left.action_id, {
                    status: left.status,
                    result_data: left.result_data ?? undefined,
                    error_message: left.error_message ?? undefined,
                    error_details: left.error_details ?? undefined,
                } as Partial<AgentAction>);
            } else {
                states.delete(left.action_id);
                missing.add(left.action_id);
            }
        }
        // Not over anything done meanwhile, such as an undo.
        const untouched = [...states.keys()].filter((id) => this.results.has(id));
        const replace = sent
            .filter(([id, entry]) => entry.executed?.toolcallId && untouched.includes(id))
            .map(([id]) => id);
        this.forget(links.map((link) => link.action_id).filter((id) => !missing.has(id)));
        const until = Date.now() + SETTLED_KEEP_MS;
        for (const [id, entry] of sent) {
            const state = states.get(id);
            if (state && untouched.includes(id)) {
                this.settledLately.set(id, { state, runId: entry.runId, executed: entry.executed, userId: entry.userId, until });
            }
        }
        for (const id of missing) {
            const entry = this.results.get(id);
            if (entry) this.results.set(id, { ...entry, unknownToServer: true });
        }
        await this.tell({
            kind: 'settled',
            runId,
            states: [...states],
            untouched,
            replace,
        });
    }

    /** Wait `ms`, or less if `retryNow` is called meanwhile. */
    private waitForRetry(ms: number): Promise<void> {
        return new Promise((resolve) => {
            const wake = () => {
                clearTimeout(timer);
                this.wakers.delete(wake);
                resolve();
            };
            const timer = setTimeout(wake, ms);
            this.wakers.add(wake);
        });
    }
}

let fallback: UnrecordedResults | null = null;

/**
 * The instance's kept results (`addon.agentRuns.unrecorded`). A host with no
 * run registry keeps its own.
 */
export function unrecordedResults(): UnrecordedResults {
    return Zotero.Beaver?.agentRuns?.unrecorded ?? (fallback ??= new UnrecordedResults());
}
