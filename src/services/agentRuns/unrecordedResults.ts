/**
 * Library writes whose results never reached the server.
 *
 * A run's connection can be lost right after Zotero applied a write and before
 * its result reached the server, which then keeps the action unconfirmed,
 * with no result to undo it by; so can the request that records a user's
 * Apply, including a re-apply. The instance keeps each such result, whether
 * or not a window shows the chat, and sends it (`record`), retrying for up to
 * 30 minutes per run; loading the chat or signing in sends it again
 * (`resume`). Until the server has it, the chat shows the kept result over the
 * server's copy of the action (`get`, and the event it reports to the chat's
 * session), so in this instance the action shows as applied, with Undo, and
 * is not offered to be applied again.
 *
 * First writes are recorded only while undecided. A re-apply may also
 * replace its previous decision, but never a live result. Undo and chat
 * deletion forget either kind before another attempt can dispatch.
 *
 * The results are also stored in a preference, so a result Zotero applied as
 * it quit, or one the server never acknowledged before it quit, is shown and
 * sent after the next start, once its account is signed in. The stored copy
 * is bounded in number, age and size. Each write merges what the preference
 * holds, and loading a chat or signing in reads it again (`resume`): an
 * instance of the plugin still shutting down as the next one starts (an
 * update, a reload) may store a late result after the new one read it.
 *
 * Results belong to the account that wrote them. Exclusion drops ordinary
 * results. A re-apply stays local and masked until its original scope is
 * restored, since the server's old decision would offer another write.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { isUnconfirmedAction, isUndoable, toAgentAction, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ExecutedAction, WSUndeliveredActionsInfo } from '@beaver/agent-core/protocol/agentProtocol';
import { agentActionsService, type AckActionLink, type AckSkippedAction, type ActionResponse } from '@beaver/agent-core/transport/clients/agentActionsService';
import { assertCredentialGeneration, getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { getSearchableLibraryIds, isLibraryAccessReady } from '../agentDataProvider/utils';
import type { ActionState } from './chatAgentActions';
import { getPref, setPref } from '../../utils/prefs';

/** Delays before re-sending results that did not reach the backend; the last one repeats. */
const ACK_RETRY_MS = [2_000, 5_000, 15_000, 30_000];

/** How long to keep re-sending one run's results. Loading the thread re-sends (`resume`), so this only bounds a failing backend. */
const ACK_GIVE_UP_MS = 30 * 60_000;

/** Bound on one acknowledgement, so a stalled request still reaches its retry. */
export const ACK_TIMEOUT_MS = 20_000;

/** Maximum results stored across restarts (newest first). */
const MAX_STORED = 50;

/** A stored result older than this is dropped. */
const MAX_STORED_AGE_MS = 7 * 24 * 60 * 60_000;

/** Maximum stored length in characters; the oldest results go first. */
const MAX_STORED_CHARS = 200_000;

/** Storage for results across restarts; a preference by default. */
export interface UnrecordedResultStorage {
    read(): string;
    write(value: string): void;
}

const prefStorage: UnrecordedResultStorage = {
    read: () => getPref('unrecordedResults') || '',
    write: (value) => setPref('unrecordedResults', value),
};

export interface ReapplyBase {
    status: 'pending' | 'undone' | 'rejected' | 'error';
    /** The server version verified before the Zotero write. */
    updatedAt: string;
}

/** An action Zotero applied whose result the server has not recorded. */
export interface UnrecordedResult {
    runId: string;
    resultData: Record<string, any>;
    reapply?: ReapplyBase;
    /** The request that applied it, to show an action the thread never received. */
    executed?: ExecutedAction;
    /** The account that ran it; only that account sees or sends it. */
    userId: string | null;
    /** The libraries searchable when its run started. */
    libraries: number[] | null;
    /** No server row to confirm, or a newer decision there. Keep Undo local. */
    localOnly?: boolean;
    /** The run's chat, when known; deleting the chat drops it (`forgetChat`). */
    threadId?: string | null;
    /** When it was kept (ms since epoch), for the stored age bound. */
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
        && (entry.reapply === undefined || (['pending', 'undone', 'rejected', 'error'].includes(entry.reapply?.status)
            && typeof entry.reapply.updatedAt === 'string' && !!entry.reapply.updatedAt))
        && Number.isFinite(entry.keptAt);
}

/**
 * Update for the chat showing a run's results (`showUnrecordedResultsAtom`),
 * sent to sessions whose chat holds the run or is `threadId`.
 */
export type UnrecordedResultsEvent =
    | {
        /** Results kept for `runId`: show them over the server's copy. */
        kind: 'recorded';
        runId: string;
        threadId: string | null;
        entries: Array<[string, UnrecordedResult]>;
    }
    | {
        /** The server answered for `runId`'s results. */
        kind: 'settled';
        runId: string;
        threadId: string | null;
        /** Each action as the server now has it. */
        states: ActionState[];
        /** Complete rows from the retry read for a chat still loading its actions. */
        recovered: AgentAction[];
        /** Actions built from their execute request, to be replaced with the server's copy. */
        replace: string[];
    };

function signedInUserId(): string | null {
    return Zotero.Beaver?.account?.getSnapshot().session?.user?.id ?? null;
}

/** A run's account and library scope, read when the run starts (`UnrecordedResults.record`). */
export interface RunScope {
    userId: string | null;
    /** The libraries searchable when the run started; null while the library scope had not loaded. */
    libraries: number[] | null;
}

export function currentRunScope(): RunScope {
    return { userId: signedInUserId(), libraries: isLibraryAccessReady() ? getSearchableLibraryIds() : null };
}

/**
 * Whether a kept result may leave this computer under `now`: it belongs to the
 * signed-in account and every library searchable at run start still is. A
 * result does not list the libraries it touched, so one excluded library
 * blocks all of it.
 */
export function mayLeaveComputer(entry: RunScope, now: RunScope): boolean {
    const searchable = now.libraries;
    return entry.userId === now.userId && !!entry.libraries && !!searchable && entry.libraries.every((id) => searchable.includes(id));
}

/**
 * Re-applies may be held locally even while masked. For other writes,
 * every library must remain searchable. Only the signed-in account's scope is
 * known, so another account's result, or any while the scope loads, is kept.
 */
function admissible(entry: UnrecordedResult, now: RunScope): boolean {
    const scope = now.libraries;
    if (entry.reapply || !now.userId || entry.userId !== now.userId || !scope) return true;
    return !entry.libraries || entry.libraries.every((id) => scope.includes(id));
}

/** A re-apply can also replace the decision it started from, never a live result. */
export function awaitsRecord(action: Pick<ActionState, 'status' | 'result_data' | 'error_details'>, entry?: UnrecordedResult): boolean {
    return action.status === 'pending' || isUnconfirmedAction(action)
        || (!!entry?.reapply && !isUndoable(action));
}

/** A retry may only target the decision seen when Apply began. */
export function sameDecision(base: ReapplyBase, action: { status: string; updated_at?: string }): boolean {
    return action.status === base.status && action.updated_at === base.updatedAt;
}

/** `action` overlaid with its kept, unrecorded result, so it shows as applied with Undo. */
export function withKeptResult(action: AgentAction, entry: UnrecordedResult | null | undefined): AgentAction {
    if (!entry) return action;
    const masked = entry.reapply && !mayLeaveComputer(entry, currentRunScope());
    if (!awaitsRecord(action, entry) && !(masked && action.result_data === entry.resultData)) return action;
    if (masked) {
        return {
            ...action,
            status: 'error',
            result_data: undefined,
            error_message: 'The change was made in Zotero. Restore library access to confirm it.',
            error_details: { outcome: 'unconfirmed' },
        };
    }
    return {
        ...action,
        status: 'applied',
        result_data: entry.resultData,
        error_message: undefined,
        error_details: undefined,
    };
}

export class UnrecordedResults {
    private readonly results = new Map<string, UnrecordedResult>();
    private readonly sending = new Map<string, Promise<void>>();
    private readonly confirming = new WeakMap<UnrecordedResult, Promise<unknown>>();
    private readonly wakers = new Set<() => void>();
    /** Results this instance stopped keeping, so a stored copy another instance wrote does not bring them back. */
    private readonly forgotten = new Set<string>();
    private disposed = false;

    /**
     * `publish` delivers events to the run's chat; it is awaited, so the chat
     * shows an event before `record` resolves. `storage` persists results
     * across restarts; null keeps them in memory only.
     */
    constructor(
        private readonly publish: (event: UnrecordedResultsEvent) => unknown = () => {},
        private readonly storage: UnrecordedResultStorage | null = prefStorage,
    ) {
        this.load();
    }

    /**
     * Keep a run's results that never reached the server, show them, and send
     * them until the server has them. Resolves once sent or given up for now.
     * Results are kept before the first await, so `get` sees them at once.
     */
    async record(
        info: WSUndeliveredActionsInfo,
        runScope: RunScope,
        threadId?: string | null,
        reapplies?: ReadonlyMap<string, ReapplyBase>,
    ): Promise<void> {
        // The chat was deleted: the server has nothing to record it on.
        if (threadId && Zotero.Beaver?.presence?.isDeleted(threadId)) return;
        // Scope comes from the run's start: the account may have changed by
        // the time the report arrives (it waits for writes to settle).
        const keptAt = Date.now();
        const entries = info.actions.map((action): [string, UnrecordedResult] => [action.actionId, {
            runId: info.runId,
            resultData: action.resultData,
            executed: action.executed,
            reapply: reapplies?.get(action.actionId),
            userId: runScope.userId,
            libraries: runScope.libraries ? [...runScope.libraries] : null,
            threadId,
            keptAt,
        }]);
        const now = currentRunScope();
        const kept = entries.filter(([, entry]) => admissible(entry, now));
        if (kept.length < entries.length) logger(`unrecordedResults: not keeping results of run ${info.runId}: a library is no longer in scope`, 1);
        if (kept.length === 0) return;
        for (const [id, entry] of kept) {
            this.results.set(id, entry);
            this.forgotten.delete(id);
        }
        this.store();
        // Reported during shutdown (a late write): stored for the next start.
        if (this.disposed) return;
        const shown = kept.filter(([, entry]) => entry.userId === now.userId && (!entry.reapply || mayLeaveComputer(entry, now)));
        if (shown.length > 0) await this.tell({ kind: 'recorded', runId: info.runId, threadId: threadId ?? null, entries: shown });
        const guards = new Set(shown.map(([, entry]) => !!entry.reapply));
        await Promise.all([...guards].map((reapply) => this.send(info.runId, reapply)));
    }

    entries(): Map<string, UnrecordedResult> {
        const userId = signedInUserId();
        return new Map([...this.results].filter(([, entry]) => entry.userId === userId));
    }

    get(actionId: string): UnrecordedResult | undefined {
        const entry = this.results.get(actionId);
        return entry && entry.userId === signedInUserId() ? entry : undefined;
    }

    /**
     * Stop retries now. Undo must follow any re-apply already dispatched,
     * since its guard would otherwise accept the newly undone row.
     */
    forgetForUndo(id: string) {
        const entry = this.get(id);
        this.forget([id]);
        return { confirming: entry && this.confirming.get(entry), localOnly: entry?.localOnly };
    }

    /** Keep the library change undoable here without replacing a newer server decision. */
    keepLocal(id: string): void {
        const entry = this.get(id);
        if (!entry || entry.localOnly) return;
        this.results.set(id, { ...entry, localOnly: true });
        this.store();
    }

    /** Stop keeping `actionIds` (settled by the server, or undone). */
    forget(actionIds: readonly string[]): void {
        if (this.drop(actionIds)) this.store();
    }

    /** Stop keeping `actionIds` without storing; returns whether any was kept. */
    private drop(actionIds: readonly string[]): boolean {
        let changed = false;
        for (const id of actionIds) {
            this.forgotten.add(id);
            changed = this.results.delete(id) || changed;
        }
        return changed;
    }

    /** Drop results that are no longer `admissible` (a library of their run left the signed-in account's scope). */
    dropExcluded(): void {
        const now = currentRunScope();
        this.forget([...this.results].filter(([, entry]) => !admissible(entry, now)).map(([id]) => id));
        // A session already showing the re-apply also needs to mask it.
        for (const [id, entry] of this.entries()) {
            if (entry.reapply && !mayLeaveComputer(entry, now)) {
                void this.tell({ kind: 'recorded', runId: entry.runId, threadId: entry.threadId ?? null, entries: [[id, entry]] });
            }
        }
        // And from the stored copy, which may hold results this instance never loaded.
        if (this.storedElsewhere().pruned) this.store();
    }

    /**
     * The chat was deleted with its actions: stop sending its results. An
     * acknowledgement already in flight is harmless (the server skips unknown
     * actions).
     */
    forgetChat(threadId: string): void {
        const ids = [...this.results].filter(([, entry]) => entry.threadId === threadId).map(([id]) => id);
        this.forget(ids);
        // And from the stored copy, which may hold its results this instance never loaded.
        if (this.storedElsewhere().pruned) this.store();
    }

    /**
     * Send every kept result of the signed-in account now, including ones
     * given up on: a thread load shows the backend is reachable, and the
     * account may have signed in again.
     */
    resume(): void {
        const loaded = new Map(this.load());
        // Restoring access also unmasks an open card, even while offline.
        for (const [id, entry] of this.results) {
            if (entry.reapply) loaded.set(id, entry);
        }
        const now = currentRunScope();
        const byRun = new Map<string, Array<[string, UnrecordedResult]>>();
        for (const loadedEntry of loaded) {
            const [, entry] = loadedEntry;
            if (entry.userId !== now.userId || (entry.reapply && !mayLeaveComputer(entry, now))) continue;
            byRun.set(entry.runId, [...(byRun.get(entry.runId) ?? []), loadedEntry]);
        }
        for (const [runId, entries] of byRun) {
            void this.tell({ kind: 'recorded', runId, threadId: entries.find(([, entry]) => entry.threadId)?.[1].threadId ?? null, entries });
        }
        this.retryNow();
        for (const entry of this.entries().values()) void this.send(entry.runId, !!entry.reapply);
    }

    /** Re-send waiting results now, e.g. once the backend answered again. */
    retryNow(): void {
        for (const wake of [...this.wakers]) wake();
    }

    /** The instance shuts down: stop sending and showing. Kept and later-reported results stay stored for the next start. */
    dispose(): void {
        this.disposed = true;
        this.retryNow();
    }

    /** Keep the stored results this instance neither holds nor stopped keeping; returns them. */
    private load(): Array<[string, UnrecordedResult]> {
        const { entries: loaded, pruned } = this.storedElsewhere();
        for (const [id, entry] of loaded) this.results.set(id, entry);
        // Rewrite the stored copy without what was left out.
        if (pruned) this.store();
        return loaded;
    }

    /**
     * Stored results, within the age bound, that this instance neither holds
     * nor stopped keeping: those of the last start, or of another instance of
     * the plugin. Those of a chat deleted since, or whose libraries left their
     * account's scope, are left out, as they are from what this instance keeps.
     */
    private storedElsewhere(): { entries: Array<[string, UnrecordedResult]>; pruned: boolean } {
        if (!this.storage) return { entries: [], pruned: false };
        try {
            const value: unknown = JSON.parse(this.storage.read() || '[]');
            if (!Array.isArray(value)) return { entries: [], pruned: false };
            const oldest = Date.now() - MAX_STORED_AGE_MS;
            const now = currentRunScope();
            const presence = Zotero.Beaver?.presence;
            const unknown = value.filter((stored): stored is [string, UnrecordedResult] => isStoredResult(stored)
                && stored[1].keptAt! >= oldest && !this.results.has(stored[0]) && !this.forgotten.has(stored[0]));
            const entries = unknown.filter(([, entry]) => admissible(entry, now) && !(entry.threadId && presence?.isDeleted(entry.threadId)));
            return { entries, pruned: entries.length < unknown.length };
        } catch (error) {
            logger(`unrecordedResults: reading the stored results failed: ${error}`, 1);
            return { entries: [], pruned: false };
        }
    }

    /**
     * Persist admissible results with a known account and scope, with those
     * stored by another instance, newest first, within the bounds. The only
     * writer of the stored copy.
     */
    private store(): void {
        if (!this.storage) return;
        const now = currentRunScope();
        const oldest = Date.now() - MAX_STORED_AGE_MS;
        const presence = Zotero.Beaver?.presence;
        const candidates = [...this.results, ...this.storedElsewhere().entries]
            .filter(([, entry]) => entry.userId && entry.libraries && (!entry.localOnly || entry.reapply) && (entry.keptAt ?? 0) >= oldest)
            // A chat deleted since: also when an instance shutting down still holds its results.
            .filter(([, entry]) => admissible(entry, now) && !(entry.threadId && presence?.isDeleted(entry.threadId)))
            .sort(([, a], [, b]) => (b.keptAt ?? 0) - (a.keptAt ?? 0));
        // Take the newest that fit; skip any single entry that is too large.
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
            logger(`unrecordedResults: the chat failed to show results of run ${event.runId}: ${error}`, 1);
        }
    }

    // A batch can contain both first applies and re-applies. Each needs its
    // own server guard and must make progress if the other keeps failing.
    private send(runId: string, reapply: boolean): Promise<void> {
        const key = reapply ? 'reapply:' + runId : runId;
        const running = this.sending.get(key);
        if (running) return running;
        const sending = this.sendRun(runId, reapply).finally(() => this.sending.delete(key));
        this.sending.set(key, sending);
        return sending;
    }

    /**
     * Acknowledge `runId`'s kept results, retrying until it succeeds, then send
     * the chat each action's server state. Each attempt sends only what is
     * still kept, so an action undone meanwhile stays undone.
     */
    private async sendRun(runId: string, reapply: boolean): Promise<void> {
        const startedAt = Date.now();
        for (let attempt = 0; !this.disposed; attempt++) {
            // Other accounts' results stay kept for when they sign in again.
            const now = currentRunScope();
            const entries = [...this.entries()].filter(([, entry]) => entry.runId === runId && !!entry.reapply === reapply);
            const generation = getCredentialGeneration();
            const known = entries.filter(([, entry]) => !entry.localOnly);
            const sendable = known.filter(([, entry]) => mayLeaveComputer(entry, now));
            if (sendable.length < known.length) {
                logger(`unrecordedResults: a library was excluded since run ${runId} started; not recording its actions`, 1);
            }
            if (sendable.length === 0) return;
            const links: AckActionLink[] = sendable.map(([id, entry]) => ({
                action_id: id,
                result_data: entry.resultData as AckActionLink['result_data'],
            }));
            // Authentication can outlast a change of account, scope or action.
            const assertDispatch = () => {
                if (this.disposed) throw new Error('Beaver is shutting down');
                assertCredentialGeneration(generation);
                const atDispatch = currentRunScope();
                if (!sendable.every(([, entry]) => mayLeaveComputer(entry, atDispatch))) {
                    throw new Error('A library was excluded since the run started');
                }
                if (!sendable.every(([id, entry]) => this.results.get(id) === entry)) {
                    throw new Error('A result was forgotten while the request waited');
                }
            };
            try {
                // The atomic guard protects live results. Also respect a later
                // Undo or Reject, including a second Undo with the same status.
                const recovered = new Map<string, ActionResponse>();
                if (reapply) {
                    const records = await agentActionsService.getActionsForRun(runId, { timeoutMs: ACK_TIMEOUT_MS, assertDispatch });
                    assertDispatch();
                    const byId = new Map(records.map((row) => [row.id, row]));
                    const changed: AckSkippedAction[] = [];
                    for (const [id, entry] of sendable) {
                        const row = byId.get(id);
                        if (!row || row.run_id !== runId) {
                            changed.push({ action_id: id, status: null, result_data: null });
                            continue;
                        }
                        recovered.set(id, row);
                        const action = toAgentAction(row);
                        if (entry.reapply && sameDecision(entry.reapply, action) && !isUndoable(action)) continue;
                        changed.push({
                            action_id: row.id, status: action.status, result_data: action.result_data ?? null,
                            error_message: action.error_message, error_details: action.error_details,
                        });
                    }
                    if (changed.length) {
                        await this.settled(runId, [], changed, sendable, recovered);
                        continue;
                    }
                }
                const confirmation = agentActionsService.acknowledgeActions(runId, links, {
                    ...(reapply ? { onlyUnapplied: true } : { onlyUndecided: true }),
                    timeoutMs: ACK_TIMEOUT_MS,
                    assertDispatch,
                });
                if (reapply) {
                    for (const [, entry] of sendable) this.confirming.set(entry, confirmation);
                }
                const response = await confirmation;
                if (response.success) {
                    const skipped = [...(response.skipped ?? [])];
                    for (const error of response.errors ?? []) skipped.push({ action_id: error.action_id, status: null, result_data: null });
                    await this.settled(runId, links, skipped, sendable, recovered);
                    // Loop again for results of the run kept while this request was out.
                    attempt = -1;
                    continue;
                }
            } catch (error) {
                logger(`unrecordedResults: acknowledging run ${runId} failed: ${error}`, 1);
            }
            if (this.disposed) return;
            if (Date.now() - startedAt >= ACK_GIVE_UP_MS) {
                // Still kept, so the next thread load retries.
                logger(`unrecordedResults: giving up on run ${runId} for now`, 1);
                return;
            }
            await this.waitForRetry(ACK_RETRY_MS[Math.min(attempt, ACK_RETRY_MS.length - 1)]);
        }
    }

    /**
     * Apply the server's answer: each action is as this request recorded it,
     * or as it already stood when skipped (applied by an attempt whose
     * response was lost, or undone elsewhere). An action unknown to the server
     * stays kept, as Zotero has it.
     */
    private async settled(
        runId: string,
        links: AckActionLink[],
        skipped: AckSkippedAction[],
        sent: Array<[string, UnrecordedResult]>,
        recovered: Map<string, ActionResponse>,
    ): Promise<void> {
        if (this.disposed) return;
        const now = currentRunScope();
        const states = new Map<string, ActionState>(links.map((link) => [link.action_id, {
            action_id: link.action_id,
            status: 'applied',
            result_data: link.result_data,
        }]));
        const localOnly = new Set<string>();
        for (const left of skipped) {
            const entry = this.results.get(left.action_id);
            if (left.status && !(entry?.reapply && awaitsRecord({ ...left, status: left.status }, entry))) {
                states.set(left.action_id, { ...left, status: left.status });
            } else {
                states.delete(left.action_id);
                localOnly.add(left.action_id);
            }
        }
        // Never overwrite a change made meanwhile, such as an undo.
        const current = new Set(sent.filter(([id, entry]) =>
            this.results.get(id) === entry && mayLeaveComputer(entry, now)).map(([id]) => id));
        const untouched = [...states.keys()].filter((id) => current.has(id));
        const replace = sent
            .filter(([id, entry]) => entry.executed?.toolcallId && untouched.includes(id))
            .map(([id]) => id);
        let changed = this.drop(untouched);
        for (const id of localOnly) {
            const entry = this.results.get(id);
            if (!entry || !current.has(id)) continue;
            this.results.set(id, { ...entry, localOnly: true });
            changed = true;
        }
        if (changed) this.store();
        await this.tell({
            kind: 'settled',
            runId,
            threadId: sent.find(([, entry]) => entry.threadId)?.[1].threadId ?? null,
            states: untouched.map((id) => states.get(id)!),
            recovered: untouched.flatMap((id) => {
                const row = recovered.get(id);
                return row ? [toAgentAction({ ...row, error_details: undefined, error_message: undefined, ...states.get(id) })] : [];
            }),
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

/** The instance's kept results (`addon.agentRuns.unrecorded`); a host with no run registry keeps its own. */
export function unrecordedResults(): UnrecordedResults {
    return Zotero.Beaver?.agentRuns?.unrecorded ?? (fallback ??= new UnrecordedResults(() => {}, null));
}
