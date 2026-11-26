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
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ExecutedAction, WSUndeliveredActionsInfo } from '@beaver/agent-core/protocol/agentProtocol';
import { agentActionsService, type AckActionLink, type AckSkippedAction } from '@beaver/agent-core/transport/clients/agentActionsService';
import { assertCredentialGeneration, getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { getLibraryRevocations } from '../agentDataProvider/utils';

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
    /** Credential generation of the account that ran it. */
    generation: number;
    /** `getLibraryRevocations()` when its run started. */
    revocations: number | null;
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

/**
 * Whether a kept result may leave this computer: it belongs to the signed-in
 * account, and no library has been excluded since its run started. A result
 * does not say every library it touched, so after any exclusion none of it is
 * sent.
 */
function mayLeaveComputer(entry: UnrecordedResult): boolean {
    if (entry.generation !== getCredentialGeneration()) return false;
    const revocations = getLibraryRevocations();
    return revocations !== null && revocations === entry.revocations;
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
    private readonly settledLately = new Map<string, SettledResult & { generation: number; until: number }>();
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
    async record(info: WSUndeliveredActionsInfo, revocationsAtRunStart: number | null, threadId?: string | null): Promise<void> {
        if (this.disposed) return;
        // Reported after its chat was deleted: the server has nothing to record it on.
        if (threadId && Zotero.Beaver?.presence?.isDeleted(threadId)) return;
        // The actions belong to the account that ran them.
        const generation = getCredentialGeneration();
        const entries = info.actions.map((action): [string, UnrecordedResult] => [action.actionId, {
            runId: info.runId,
            resultData: action.resultData,
            executed: action.executed,
            generation,
            revocations: revocationsAtRunStart,
            threadId,
        }]);
        for (const [id, entry] of entries) this.results.set(id, entry);
        await this.tell({ kind: 'recorded', runId: info.runId, entries });
        await this.send(info.runId);
    }

    /** The kept results, as copies for a window. */
    entries(): Map<string, UnrecordedResult> {
        return new Map(JSON.parse(JSON.stringify([...this.results])) as Array<[string, UnrecordedResult]>);
    }

    /**
     * The server's answer for results it recorded lately, as copies for a
     * window: a load that began before then shows the action this way.
     */
    settledStates(): Map<string, SettledResult> {
        const now = Date.now();
        const generation = getCredentialGeneration();
        for (const [id, settled] of this.settledLately) if (settled.until <= now) this.settledLately.delete(id);
        const states = [...this.settledLately]
            .filter(([, settled]) => settled.generation === generation)
            .map(([id, { state, runId, executed }]) => [id, { state, runId, executed }]);
        return new Map(JSON.parse(JSON.stringify(states)) as Array<[string, SettledResult]>);
    }

    /** The kept result of `actionId`, if any. */
    get(actionId: string): UnrecordedResult | undefined {
        return this.results.get(actionId);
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
     * Send every kept result now, including ones given up on: a load of a
     * thread says the backend can be reached.
     */
    resume(): void {
        this.retryNow();
        for (const runId of new Set([...this.results.values()].map((entry) => entry.runId))) void this.send(runId);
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
            const entries = [...this.results].filter(([, entry]) => entry.runId === runId);
            const generation = getCredentialGeneration();
            const foreign = entries.filter(([, entry]) => entry.generation !== generation).map(([id]) => id);
            this.forget(foreign);
            const known = entries.filter(([, entry]) => !entry.unknownToServer);
            const sendable = known.filter(([, entry]) => mayLeaveComputer(entry));
            if (sendable.length < known.length - foreign.length) {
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
                        if (!sendable.every(([, entry]) => mayLeaveComputer(entry))) {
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
                this.settledLately.set(id, { state, runId: entry.runId, executed: entry.executed, generation: entry.generation, until });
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
