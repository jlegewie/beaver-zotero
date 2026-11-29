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
 * The results are also stored in a preference, so a result Zotero applied as
 * it quit, or one the server never acknowledged before it quit, is shown and
 * sent after the next start, once its account is signed in. The stored copy
 * is bounded in number, age and size.
 *
 * One rule decides what is kept, stored and sent (`admissible`): a result
 * belongs to the account that ran it, and is kept only for the account this
 * instance follows (the one signed in, or with nobody signed in the last one
 * that was) and only while every library searchable when its run started is
 * still in that account's scope. Signing out and back in keeps it. A
 * different account signing in drops the others' results (`keepOnly`), and a
 * report that arrives later for a replaced account is dropped too; a library
 * leaving the scope drops the results that touch it (`dropExcluded`). Only
 * the signed-in account's results are shown and sent.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { isUnconfirmedAction, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ExecutedAction, WSUndeliveredActionsInfo } from '@beaver/agent-core/protocol/agentProtocol';
import { agentActionsService, type AckActionLink, type AckSkippedAction } from '@beaver/agent-core/transport/clients/agentActionsService';
import { assertCredentialGeneration, getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { getSearchableLibraryIds, isLibraryAccessReady } from '../agentDataProvider/utils';
import { getPref, setPref } from '../../utils/prefs';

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

/** At most this many results are stored across restarts, the newest. */
const MAX_STORED = 50;

/** A stored result older than this is dropped. */
const MAX_STORED_AGE_MS = 7 * 24 * 60 * 60_000;

/** Bound on the stored copy's length, in characters; the oldest results go first. */
const MAX_STORED_CHARS = 200_000;

/** Where the results are stored across restarts; a preference unless a test gives another. */
export interface UnrecordedResultStorage {
    read(): string;
    write(value: string): void;
}

const prefStorage: UnrecordedResultStorage = {
    read: () => getPref('unrecordedResults') || '',
    write: (value) => setPref('unrecordedResults', value),
};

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
    /** When it was kept (ms since epoch), to bound the stored copy by age. */
    keptAt?: number;
}

function isStoredResult(value: unknown): value is [string, UnrecordedResult] {
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' || !value[0]) return false;
    const entry = value[1] as UnrecordedResult | null;
    return !!entry
        && typeof entry.runId === 'string' && !!entry.runId
        && !!entry.resultData && typeof entry.resultData === 'object'
        && typeof entry.userId === 'string' && !!entry.userId
        && Array.isArray(entry.libraries) && entry.libraries.every((id) => typeof id === 'number')
        && Number.isFinite(entry.keptAt);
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

/**
 * Whether a result may be kept for the account followed and its scope
 * (`judge`): it belongs to that account, and every library searchable when
 * its run started is in that scope. With no account or scope known yet,
 * nothing rules it out.
 */
function admissible(entry: UnrecordedResult, judge: RunScope): boolean {
    if (judge.userId !== null && entry.userId !== judge.userId) return false;
    const scope = judge.libraries;
    return !scope || !entry.libraries || entry.libraries.every((id) => scope.includes(id));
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
    /** The account whose results are kept: the one signed in, or the last one that was. */
    private owner: string | null = null;
    /** That account's searchable libraries, as last known. */
    private ownerScope: number[] | null = null;

    /**
     * `publish` tells the windows; what it returns is awaited, so a single
     * realm can apply the event before `record` resolves. `storage` keeps the
     * results across restarts; null keeps them in memory only.
     */
    constructor(
        private readonly publish: (event: UnrecordedResultsEvent) => unknown = publishToWindows,
        private readonly storage: UnrecordedResultStorage | null = prefStorage,
    ) {
        this.load();
    }

    /**
     * Keep the results of a run's actions that never reached the server, show
     * them in every window, and send them until the server has them. Resolves
     * once sent, or given up on for now.
     */
    async record(info: WSUndeliveredActionsInfo, runScope: RunScope, threadId?: string | null): Promise<void> {
        // Reported after its chat was deleted: the server has nothing to record it on.
        if (threadId && Zotero.Beaver?.presence?.isDeleted(threadId)) return;
        // The actions belong to the account that ran them, which may have
        // changed by the time the report arrives (it waits for writes to settle).
        const keptAt = Date.now();
        const entries = info.actions.map((action): [string, UnrecordedResult] => [action.actionId, {
            runId: info.runId,
            resultData: action.resultData,
            executed: action.executed,
            userId: runScope.userId,
            libraries: runScope.libraries ? [...runScope.libraries] : null,
            threadId,
            keptAt,
        }]);
        const judge = this.judge();
        const kept = entries.filter(([, entry]) => admissible(entry, judge));
        if (kept.length < entries.length) logger(`unrecordedResults: not keeping results of run ${info.runId}: its account or a library is no longer in scope`, 1);
        if (kept.length === 0) return;
        for (const [id, entry] of kept) this.results.set(id, entry);
        this.store();
        // Reported as the instance shut down (a write that settled late):
        // stored for the next start, which shows and sends it.
        if (this.disposed) return;
        await this.tell({ kind: 'recorded', runId: info.runId, entries: kept });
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
        const settled = this.settledLately.get(action.id);
        if (!settled || settled.until <= Date.now() || settled.userId !== signedInUserId()) return action;
        // A copy for the window, as `settledStates` gives.
        return withServerState(action, JSON.parse(JSON.stringify(settled.state)) as Partial<AgentAction>);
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
        if (this.drop(actionIds)) this.store();
    }

    /** Stop keeping `actionIds` without storing; returns whether any was kept. */
    private drop(actionIds: readonly string[]): boolean {
        let changed = false;
        for (const id of actionIds) {
            changed = this.results.delete(id) || changed;
            this.settledLately.delete(id);
        }
        return changed;
    }

    /** `userId` signed in: drop the results other accounts left (`admissible`). */
    keepOnly(userId: string): void {
        if (this.owner !== userId) this.ownerScope = null;
        this.owner = userId;
        this.dropExcluded();
    }

    /** Drop the results the account followed may no longer keep (`admissible`): another account's, or a library's that left its scope. */
    dropExcluded(): void {
        const judge = this.judge();
        this.forget([...this.results].filter(([, entry]) => !admissible(entry, judge)).map(([id]) => id));
    }

    /**
     * The account and scope results are judged by now: the signed-in account
     * and its current scope, or with nobody signed in (or the scope still
     * loading) the last ones known.
     */
    private judge(): RunScope {
        const now = currentRunScope();
        if (now.userId) {
            if (now.userId !== this.owner) this.ownerScope = null;
            this.owner = now.userId;
            if (now.libraries) this.ownerScope = [...now.libraries];
        }
        return { userId: this.owner, libraries: this.ownerScope };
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

    /**
     * The instance shuts down: nothing more is sent or shown. What is kept
     * stays stored for the next start; a result reported from now on is
     * stored too (`record`).
     */
    dispose(): void {
        this.disposed = true;
        this.settledLately.clear();
        this.retryNow();
    }

    /** Read the results stored by an earlier start, dropping those past their age. */
    private load(): void {
        if (!this.storage) return;
        try {
            const value: unknown = JSON.parse(this.storage.read() || '[]');
            if (!Array.isArray(value)) return;
            const oldest = Date.now() - MAX_STORED_AGE_MS;
            for (const stored of value) {
                if (isStoredResult(stored) && stored[1].keptAt! >= oldest) this.results.set(stored[0], stored[1]);
            }
        } catch (error) {
            logger(`unrecordedResults: reading the stored results failed: ${error}`, 1);
        }
    }

    /**
     * Store what is kept for the next start: the admissible results with an
     * account and a known scope (`admissible`), newest first, within the
     * bounds. The only writer of the stored copy.
     */
    private store(): void {
        if (!this.storage) return;
        const judge = this.judge();
        const oldest = Date.now() - MAX_STORED_AGE_MS;
        const candidates = [...this.results]
            .filter(([, entry]) => entry.userId && entry.libraries && !entry.unknownToServer && (entry.keptAt ?? 0) >= oldest)
            .filter(([, entry]) => admissible(entry, judge))
            .sort(([, a], [, b]) => (b.keptAt ?? 0) - (a.keptAt ?? 0));
        // The newest that fit: one too large to fit is left out on its own.
        const kept: Array<[string, UnrecordedResult]> = [];
        let length = 2;
        for (const candidate of candidates) {
            if (kept.length === MAX_STORED) break;
            const size = JSON.stringify(candidate).length + 1;
            if (length + size > MAX_STORED_CHARS) continue;
            kept.push(candidate);
            length += size;
        }
        try {
            this.storage.write(kept.length ? JSON.stringify(kept) : '');
        } catch (error) {
            logger(`unrecordedResults: storing the kept results failed: ${error}`, 1);
        }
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
                    // A result of the run kept while this request was out goes next.
                    attempt = -1;
                    continue;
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
        let changed = this.drop(links.map((link) => link.action_id).filter((id) => !missing.has(id)));
        const until = Date.now() + SETTLED_KEEP_MS;
        for (const [id, entry] of sent) {
            const state = states.get(id);
            if (state && untouched.includes(id)) {
                this.settledLately.set(id, { state, runId: entry.runId, executed: entry.executed, userId: entry.userId, until });
            }
        }
        for (const id of missing) {
            const entry = this.results.get(id);
            if (!entry) continue;
            this.results.set(id, { ...entry, unknownToServer: true });
            changed = true;
        }
        if (changed) this.store();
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
    return Zotero.Beaver?.agentRuns?.unrecorded ?? (fallback ??= new UnrecordedResults(publishToWindows, null));
}
