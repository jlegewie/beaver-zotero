/**
 * A chat's agent actions: session state.
 *
 * The run session of a chat holds the one copy of its agent actions (the
 * Apply / Undo / Reject cards of write tools), as it holds its runs. The
 * chat's load writes them, its runs change them, and so do the user's
 * operations on them (`agentActionOperations.ts`) and the instance's kept
 * write results (`UnrecordedResults`). Windows render a projection of them;
 * a window changes them only through a named session action.
 *
 * A read of the chat's history (a window's load, the session settling the
 * chat) asks for a ticket as it begins (`beginAgentActionsRead`) and shows
 * what it read once it is back (`applyLoadedAgentActionsAtom`). Reads are
 * numbered: one older than the last shown is dropped whole. The session also
 * marks each change it makes to an action (`actionChangesAtom`), including a
 * change still on its way to the server, so a read keeps the session's copy
 * of an action that changed after it began. Showing a read is not such a
 * change.
 */

import { atom, type Getter, type Setter } from 'jotai/vanilla';
import { logger } from '@beaver/agent-core/platform/logger';
import { activeRunAtom, currentThreadIdAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { toAgentAction, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ActionStatus } from '@beaver/agent-core/types/agentActions/base';
import type { ExecutedAction } from '@beaver/agent-core/protocol/agentProtocol';
import { agentActionsService, type AckActionLink } from '@beaver/agent-core/transport/clients/agentActionsService';
import type { RequestOptions } from '@beaver/agent-core/transport/apiService';
import { sessionAction } from './sessionActions';
import {
    awaitsRecord,
    signedInUserId,
    unrecordedResults,
    withKeptResult,
    withServerState,
    type UnrecordedResult,
    type UnrecordedResultsEvent,
} from './unrecordedResults';

/** The chat's agent actions, in the order they arrived. */
export const threadAgentActionsAtom = atom<AgentAction[]>([]);

/**
 * The actions an operation of the session is applying, undoing or refreshing
 * (`claimAgentActions`): no second operation starts on them, and every window
 * shows them in progress.
 */
export const agentActionsInProgressAtom = atom<ReadonlySet<string>>(new Set<string>());

interface ActionChanges {
    /** Increases with every change. */
    seq: number;
    /** The `seq` of each action's latest change, made here or confirmed by the server. */
    at: ReadonlyMap<string, number>;
    /** Actions with a change on its way to the server, with how many. */
    sending: ReadonlyMap<string, number>;
}

/** The session's marks of the changes it made (see the module comment). Not shown to windows. */
const actionChangesAtom = atom<ActionChanges>({ seq: 0, at: new Map(), sending: new Map() });

/** The reads of the chat's history: how many began, and the number of the last one shown. */
const actionReadsAtom = atom({ begun: 0, shown: 0 });

/** A read of the chat's history, as it began (`beginAgentActionsRead`). */
export interface AgentActionsRead {
    /** Its number, in the order reads began. */
    read: number;
    /** Where the session's own changes stood as it began. */
    since: number;
}

/** Mark `ids` changed now; `sending` counts a change to the server that starts (+1) or ends (-1). */
function markChanged(set: Setter, ids: Iterable<string>, sending: 0 | 1 | -1 = 0): void {
    set(actionChangesAtom, (prev) => {
        const seq = prev.seq + 1;
        const at = new Map(prev.at);
        const inFlight = new Map(prev.sending);
        for (const id of ids) {
            at.set(id, seq);
            if (sending === 0) continue;
            const count = (inFlight.get(id) ?? 0) + sending;
            if (count > 0) inFlight.set(id, count);
            else inFlight.delete(id);
        }
        return { seq, at, sending: inFlight };
    });
}

/**
 * Send a change of `ids` to the server: while it is on its way, a load keeps
 * the session's copy of them, and so does one whose read began before it
 * landed.
 */
async function sendChange<T>(set: Setter, ids: readonly string[], send: () => Promise<T>): Promise<T> {
    markChanged(set, ids, 1);
    try {
        return await send();
    } finally {
        markChanged(set, ids, -1);
    }
}

/** `action` as the instance knows it now: a result it keeps wins over a copy still waiting for its record. */
function latest(action: AgentAction): AgentAction {
    return withKeptResult(action, unrecordedResults().get(action.id));
}

/**
 * Write the actions `change` returns: each one changed is marked, and an
 * action whose result the instance keeps shows it. Unchanged actions keep
 * their identity, which the scoped selectors rely on.
 */
function writeActions(get: Getter, set: Setter, change: (actions: AgentAction[]) => AgentAction[]): void {
    const previous = get(threadAgentActionsAtom);
    const before = new Map(previous.map((action) => [action.id, action]));
    const changed: string[] = [];
    const next = change(previous).map((action) => {
        if (before.get(action.id) === action) return action;
        changed.push(action.id);
        return latest(action);
    });
    // Nothing changed and nothing removed: the list stays as it is.
    if (changed.length === 0 && next.length === previous.length) return;
    set(threadAgentActionsAtom, next);
    if (changed.length > 0) markChanged(set, changed);
}

/** Change the actions `change` maps to a new copy; the others stay as they are. */
function changeEach(get: Getter, set: Setter, change: (action: AgentAction) => AgentAction): void {
    writeActions(get, set, (actions) => actions.map(change));
}

/** Whether `data` holds something: a status update may carry an empty object in its place. */
function hasData(data: Record<string, unknown> | null | undefined): boolean {
    return !!data && Object.keys(data).length > 0;
}

/**
 * `existing` with a run's update of it applied. The backend may send a status
 * update without the action's data, so data the update leaves empty is kept.
 */
function mergeAgentActionUpdate(existing: AgentAction, update: AgentAction): AgentAction {
    const merged = { ...existing, ...update };
    if (hasData(existing.proposed_data) && !hasData(update.proposed_data)) merged.proposed_data = existing.proposed_data;
    if (hasData(existing.result_data) && !hasData(update.result_data)) merged.result_data = existing.result_data;
    return merged;
}

// =============================================================================
// The chat's runs
// =============================================================================

/** Actions a run completed with. */
export const addAgentActionsAtom = atom(null, (get, set, actions: AgentAction[]) => {
    writeActions(get, set, (prev) => [...prev, ...actions]);
});

/** A run's updates of actions: those the chat has are merged, the others added. */
export const upsertAgentActionsAtom = atom(null, (get, set, updates: AgentAction[]) => {
    writeActions(get, set, (prev) => {
        const byId = new Map(updates.map((update) => [update.id, update]));
        const merged = prev.map((existing) => {
            const update = byId.get(existing.id);
            if (!update) return existing;
            byId.delete(existing.id);
            return mergeAgentActionUpdate(existing, update);
        });
        return [...merged, ...byId.values()];
    });
});

/** A retry removed these runs, with their actions. */
export const removeRunAgentActionsAtom = atom(null, (get, set, runIds: readonly string[]) => {
    writeActions(get, set, (prev) => prev.filter((action) => !runIds.includes(action.run_id)));
});

// =============================================================================
// The chat's history, as the server has it
// =============================================================================

/**
 * A read of the chat's history begins: its ticket, which it hands back with
 * what it read (`applyLoadedAgentActionsAtom`). Taken right before the
 * request.
 */
export function beginAgentActionsRead(get: Getter, set: Setter): AgentActionsRead {
    const read = get(actionReadsAtom).begun + 1;
    set(actionReadsAtom, (prev) => ({ ...prev, begun: read }));
    return { read, since: get(actionChangesAtom).seq };
}

/** `beginAgentActionsRead`, for a window's load. */
export const beginAgentActionsReadAtom = sessionAction('beginAgentActionsRead', (get, set): AgentActionsRead => beginAgentActionsRead(get, set));

/**
 * The chat's actions as a load that read `loaded` shows them: those it read,
 * with the results the instance keeps for them (`withUnrecordedResults`). An
 * action the session changed after the read began (`AgentActionsRead.since`),
 * or whose change is still on its way to the server, keeps the session's
 * copy, which the read may lack; so does one of the chat's runs (`runIds`)
 * that the server had no row for yet. A read older than the last one shown
 * leaves the actions as they are.
 */
function asLoaded(get: Getter, loaded: AgentAction[], { read, since }: AgentActionsRead, runIds: string[]): AgentAction[] {
    // A read that began before the last one shown: the newer read stands.
    if (read < get(actionReadsAtom).shown) return get(threadAgentActionsAtom);
    const shownRuns = new Set(runIds);
    const { at, sending } = get(actionChangesAtom);
    const changedSince = (id: string) => sending.has(id) || (at.get(id) ?? 0) > since;
    const own = new Map(get(threadAgentActionsAtom).map((action) => [action.id, action]));
    const base = withUnrecordedResults(loaded, shownRuns);
    const baseIds = new Set(base.map((action) => action.id));
    const next = base.map((action) => (changedSince(action.id) && own.get(action.id)) || action);
    for (const action of own.values()) {
        if (!baseIds.has(action.id) && shownRuns.has(action.run_id) && changedSince(action.id)) next.push(action);
    }
    return next.map(latest);
}

/**
 * Show the chat's actions as a read of its history found them (`asLoaded`):
 * a window's load, or the session settling the chat. A read older than the
 * last one shown changes nothing. A kept result the server has decided since
 * is forgotten.
 */
export const applyLoadedAgentActionsAtom = sessionAction('applyLoadedAgentActions',
    (get, set, loaded: AgentAction[], ticket: AgentActionsRead, runIds: string[]) => {
        if (ticket.read < get(actionReadsAtom).shown) return;
        set(threadAgentActionsAtom, asLoaded(get, loaded, ticket, runIds));
        set(actionReadsAtom, (prev) => ({ ...prev, shown: ticket.read }));
        const results = unrecordedResults();
        results.forget(loaded.filter((action) => !awaitsRecord(action) && !!results.get(action.id)).map((action) => action.id));
    });

/**
 * The actions `applyLoadedAgentActionsAtom` would show now, written nowhere:
 * for a load that checks them against Zotero before it commits.
 */
export const loadedAgentActionsAtom = sessionAction('loadedAgentActions',
    (get, _set, loaded: AgentAction[], ticket: AgentActionsRead, runIds: string[]): AgentAction[] => asLoaded(get, loaded, ticket, runIds));

/**
 * Show `validated` undone, found reverted in Zotero by a load, unless it
 * changed since it was validated (applied again meanwhile).
 */
export const undoRevertedAgentActionAtom = sessionAction('undoRevertedAgentAction', (get, set, validated: AgentAction) => {
    const current = get(threadAgentActionsAtom).find((action) => action.id === validated.id);
    if (!current || current.status !== validated.status
        || JSON.stringify(current.result_data ?? null) !== JSON.stringify(validated.result_data ?? null)) return;
    void set(undoAgentActionAtom, validated.id);
});

// =============================================================================
// Changes the user makes
// =============================================================================

type AgentActionUpdate = Partial<AgentAction> & { id: string };

/** Change these actions in the session only. */
export function updateAgentActions(get: Getter, set: Setter, updates: AgentActionUpdate[]): void {
    const byId = new Map(updates.map((update) => [update.id, update]));
    changeEach(get, set, (action) => (byId.has(action.id) ? { ...action, ...byId.get(action.id)! } : action));
}

/** A state of an action the server answered with. */
export interface ServerActionState {
    action_id: string;
    status: ActionStatus;
    result_data?: Record<string, any> | null;
    error_message?: string | null;
    error_details?: Record<string, any> | null;
}

/** Show actions the way the server has them. */
export function showServerStates(get: Getter, set: Setter, states: ServerActionState[]): void {
    if (states.length === 0) return;
    updateAgentActions(get, set, states.map((state) => ({
        id: state.action_id,
        status: state.status,
        result_data: state.result_data ?? undefined,
        error_message: state.error_message ?? undefined,
        error_details: state.error_details ?? undefined,
    })));
}

/** The code of the error an acknowledgement the server answered without recording anything rejects with. */
export const ACK_NOT_RECORDED = 'ack_not_recorded';

/**
 * Show applied actions the server did not record as failed, keeping their
 * results: the change is in the library, so the action offers to undo it (an
 * error with a result, as a failed undo has) and never to apply it a second
 * time. The result goes to the server with the error, so its record guards a
 * later apply from any window or device too. Resolves once the server answered.
 */
export function showNotRecorded(get: Getter, set: Setter, links: AckActionLink[]): Promise<unknown> {
    const message = 'Added to your library, but Beaver could not record it';
    const details = { error_code: ACK_NOT_RECORDED };
    const results = new Map(links.map((link) => [link.action_id, link.result_data]));
    changeEach(get, set, (action) => results.has(action.id)
        ? { ...action, status: 'error' as ActionStatus, result_data: results.get(action.id), error_message: message, error_details: details }
        : action);
    return Promise.all(links.map((link) => sendChange(set, [link.action_id], () => agentActionsService.updateAction(link.action_id, {
        status: 'error',
        error_message: message,
        error_details: details,
        result_data: link.result_data,
    })).catch((error) => {
        logger(`showNotRecorded: failed to persist the result of action ${link.action_id}: ${error}`, 1);
    })));
}

/**
 * Record a user's apply with its result data, in the session and on the
 * server; resolves to the ids the server recorded (`recorded`) and the links
 * it reports an error for (`notRecorded`), which the caller shows.
 *
 * Sent with `onlyUnapplied`, so the server keeps the result of an action
 * already applied elsewhere (another device) instead of replacing it. Each
 * action it left alone is then shown the way the server has it; it is in
 * neither list. An answer that recorded nothing (`success: false`) rejects
 * with `ACK_NOT_RECORDED`. `request` bounds or guards the request.
 */
export const ackAgentActionsAtom = atom(null,
    async (get, set, runId: string, links: AckActionLink[], request?: RequestOptions): Promise<{ recorded: string[]; notRecorded: AckActionLink[] }> => {
        const ids = links.map((link) => link.action_id);
        changeEach(get, set, (action) => {
            const link = links.find((candidate) => candidate.action_id === action.id);
            return link
                // A retried apply leaves the failure behind.
                ? { ...action, status: 'applied' as ActionStatus, result_data: link.result_data, error_message: undefined, error_details: undefined }
                : action;
        });
        const response = await sendChange(set, ids, () => agentActionsService.acknowledgeActions(runId, links, { ...request, onlyUnapplied: true }));
        const errors = response.errors ?? [];
        if (!response.success) {
            logger(`ackAgentActions: the server recorded none of the actions of run ${runId}: ${errors.map((error) => error.detail).join(', ')}`, 1);
            throw Object.assign(new Error('The server did not record the applied changes'), { code: ACK_NOT_RECORDED });
        }
        const skipped = response.skipped ?? [];
        // The write in Zotero went through, but the server already had a
        // result for these actions: its record is the one undo reads.
        for (const entry of skipped) {
            logger(`ackAgentActions: action ${entry.action_id} was not recorded; the server has it as ${entry.status ?? 'missing'}`, 1);
        }
        for (const error of errors) {
            logger(`ackAgentActions: action ${error.action_id} was not recorded: ${error.detail}`, 1);
        }
        showServerStates(get, set, skipped.flatMap((entry) => entry.status ? [{ ...entry, status: entry.status }] : []));
        const errored = new Set(errors.map((error) => String(error.action_id)));
        const skippedIds = new Set(skipped.map((entry) => String(entry.action_id)));
        return {
            recorded: ids.filter((id) => !skippedIds.has(id) && !errored.has(id)),
            notRecorded: links.filter((link) => errored.has(link.action_id)),
        };
    });

/** Show actions failed, in the session and on the server; resolves once the server answered. */
export const setAgentActionsToErrorAtom = atom(null,
    (get, set, actionIds: string[], errorMessage: string, errorDetails?: Record<string, any>): Promise<unknown> => {
        changeEach(get, set, (action) => actionIds.includes(action.id)
            ? {
                ...action,
                status: 'error' as ActionStatus,
                error_message: errorMessage,
                // Surfaces read the details (e.g. an import's existing item) before any reload.
                ...(errorDetails ? { error_details: errorDetails } : {}),
            }
            : action);
        const unrecorded = unrecordedResults();
        // One whose result is still unrecorded (e.g. its undo failed) is left
        // to its acknowledgement, which records it as applied with the
        // result to retry the undo by. An error recorded first would leave
        // the server without that result.
        return Promise.all(actionIds.filter((actionId) => !unrecorded.get(actionId)).map((actionId) =>
            sendChange(set, [actionId], () => agentActionsService.updateAction(actionId, {
                status: 'error',
                error_message: errorMessage,
                error_details: errorDetails,
            })).catch((error) => {
                logger(`setAgentActionsToError: failed to persist error status for action ${actionId}: ${error}`, 1);
            })));
    });

/** Reject an action, in the session and on the server; resolves once the server answered. */
export const rejectAgentActionAtom = atom(null, (get, set, actionId: string): Promise<unknown> => {
    changeEach(get, set, (action) => action.id === actionId
        ? { ...action, status: 'rejected' as ActionStatus, result_data: undefined, error_message: undefined }
        : action);
    return sendChange(set, [actionId], () => agentActionsService.updateAction(actionId, {
        status: 'rejected',
        clear_result_data: true,
        clear_error_message: true,
    })).catch((error) => {
        logger(`rejectAgentAction: failed to persist state for action ${actionId}: ${error}`, 1);
    });
});

/** Show an action undone, in the session and on the server; resolves once the server answered. */
export const undoAgentActionAtom = atom(null, (get, set, actionId: string): Promise<unknown> => {
    changeEach(get, set, (action) => {
        if (action.id !== actionId) return action;
        // Preserve undo-critical fields from result_data into proposed_data before
        // clearing, so the preview can show the before/after diff in the "undone" state.
        let proposed_data = action.proposed_data;
        if (action.result_data?.old_creators && !proposed_data?.old_creators) {
            proposed_data = { ...proposed_data, old_creators: action.result_data.old_creators };
        }
        if (typeof action.result_data?.undo_full_html === 'string' && proposed_data?.undo_full_html == null) {
            proposed_data = { ...proposed_data, undo_full_html: action.result_data.undo_full_html };
        }
        return { ...action, proposed_data, status: 'undone' as ActionStatus, result_data: undefined, error_message: undefined };
    });
    // Undone before its result was recorded: the undo is all the server
    // needs to hear.
    unrecordedResults().forget([actionId]);
    return sendChange(set, [actionId], () => agentActionsService.updateAction(actionId, {
        status: 'undone',
        clear_result_data: true,
        clear_error_message: true,
        clear_error_details: true,
    })).catch((error) => {
        logger(`markAgentActionUndone: failed to persist state for action ${actionId}: ${error}`, 1);
    });
});

// =============================================================================
// Operations in progress
// =============================================================================

/**
 * Claim `actionIds` for an operation of the session. Returns those granted:
 * the ones no operation holds.
 */
export function claimAgentActions(get: Getter, set: Setter, actionIds: readonly string[]): string[] {
    const held = get(agentActionsInProgressAtom);
    const granted = [...new Set(actionIds)].filter((id) => !held.has(id));
    if (granted.length > 0) set(agentActionsInProgressAtom, new Set([...held, ...granted]));
    return granted;
}

/** The operation that claimed `actionIds` ended. */
export function releaseAgentActions(get: Getter, set: Setter, actionIds: readonly string[]): void {
    const next = new Set(get(agentActionsInProgressAtom));
    for (const id of actionIds) next.delete(id);
    set(agentActionsInProgressAtom, next);
}

/**
 * The thread that owns `runId`, from the chat's runs: an operation's import
 * paths, attachment routing and provenance are scoped to it. A run without a
 * thread id yet belongs to the chat's thread. Undefined when the chat does
 * not hold the run.
 */
export function getThreadIdForRun(get: Getter, runId: string): string | undefined {
    const activeRun = get(activeRunAtom);
    const run = activeRun?.id === runId
        ? activeRun
        : get(threadRunsAtom).find((candidate) => candidate.id === runId);
    if (!run) return undefined;
    return run.thread_id ?? get(currentThreadIdAtom) ?? undefined;
}

// =============================================================================
// Results the server has yet to record
// =============================================================================

/** The applied action an execute request describes, for a chat that never received it. */
function actionFromExecute(
    actionId: string,
    runId: string,
    executed: ExecutedAction | undefined,
    resultData: Record<string, any> | undefined,
): AgentAction | null {
    if (!executed?.toolcallId) return null;
    return toAgentAction({
        id: actionId,
        run_id: runId,
        toolcall_id: executed.toolcallId,
        action_type: executed.actionType,
        status: 'applied',
        proposed_data: executed.actionData,
        result_data: resultData,
    });
}

/**
 * `actions`, with each action whose result the server has yet to record (the
 * instance keeps it, `unrecordedResults`) shown as applied, so its card offers
 * Undo instead of Apply; and, for the runs in `runIds`, with one the chat
 * does not have added. An action applied without asking reaches the client
 * only with its result, so one whose result was lost is in the chat only as
 * the server stored it before the execute, or not at all.
 */
function overlayUnrecordedResults(
    actions: AgentAction[],
    entries: ReadonlyMap<string, UnrecordedResult>,
    runIds: ReadonlySet<string>,
): AgentAction[] {
    // Only the signed-in account's results: another account's stay unseen.
    const userId = signedInUserId();
    const current = (id: string) => {
        const entry = entries.get(id);
        return entry && entry.userId === userId ? entry : null;
    };
    const overlaid = actions.map((action) => withKeptResult(action, current(action.id)));
    const known = new Set(actions.map((action) => action.id));
    const added: AgentAction[] = [];
    for (const id of entries.keys()) {
        const entry = current(id);
        if (known.has(id) || !entry || !runIds.has(entry.runId)) continue;
        const action = actionFromExecute(id, entry.runId, entry.executed, entry.resultData);
        if (action) added.push(action);
    }
    return [...overlaid, ...added];
}

/**
 * The chat's actions as the server has them (`actions`), with the results the
 * instance keeps for them in place (`overlayUnrecordedResults`), except those
 * the server has decided since (its record stands). `runIds` are the chat's
 * runs. Changes nothing: a load that shows them forgets the decided ones.
 */
export function withUnrecordedResults(actions: AgentAction[], runIds: ReadonlySet<string>): AgentAction[] {
    const entries = unrecordedResults().entries();
    for (const action of actions) if (!awaitsRecord(action)) entries.delete(action.id);
    return entries.size > 0 ? overlayUnrecordedResults(actions, entries, runIds) : actions;
}

/**
 * Show in the chat what the instance did with kept results of `event.runId`
 * (`UnrecordedResults`): a kept result over the server's copy, or the
 * server's record once it has it. The registry runs it on the sessions whose
 * chat holds the run.
 */
export const showUnrecordedResultsAtom = atom(null, async (get, set, event: UnrecordedResultsEvent): Promise<void> => {
    if (event.kind === 'recorded') {
        writeActions(get, set, (prev) => overlayUnrecordedResults(prev, new Map(event.entries), new Set([event.runId])));
        return;
    }
    const states = new Map(event.states);
    const untouched = new Set(event.untouched);
    changeEach(get, set, (action) => {
        const state = states.get(action.id);
        const asShown = action.status === 'applied' || awaitsRecord(action);
        return state && asShown && untouched.has(action.id) ? withServerState(action, state) : action;
    });
    await showStoredActions(get, set, event.runId, [...states.keys()], event.replace);
});

/**
 * Show the stored version of recorded actions: those the chat lacks, those
 * still waiting for their record (a load read them before the server had
 * it), and those in `replace`, which were built from their execute request.
 * An action applied without asking is sent to the client only with its
 * result, so one recovered after a lost connection is in the chat at most as
 * the session built it.
 */
async function showStoredActions(get: Getter, set: Setter, runId: string, actionIds: string[], replace: string[]): Promise<void> {
    const wanted = (action: AgentAction | undefined, id: string) => !action || awaitsRecord(action) || replace.includes(id);
    const shown = () => new Map(get(threadAgentActionsAtom).map((action) => [action.id, action]));
    const before = shown();
    if (!actionIds.some((id) => wanted(before.get(id), id))) return;
    // As built here and still applied; one changed since (e.g. a failed
    // undo, or one undone and applied again while the read was out) is
    // newer than the stored copy.
    const built = new Map(replace.flatMap((id) => {
        const action = before.get(id);
        return action?.status === 'applied' ? [[id, action] as const] : [];
    }));
    let stored: AgentAction[];
    try {
        stored = (await agentActionsService.getActionsForRun(runId)).map(toAgentAction);
    } catch (error) {
        logger(`showStoredActions: loading run ${runId}'s actions failed: ${error}`, 1);
        return;
    }
    const recovered = new Map(stored.filter((action) => actionIds.includes(action.id)).map((action) => [action.id, action]));
    writeActions(get, set, (prev) => {
        const replaced = prev.map((action) => {
            const update = recovered.get(action.id);
            if (!update) return action;
            recovered.delete(action.id);
            // Still waiting, or built here and not changed since: the stored
            // action is the same change, with the server's own copy of its data.
            return awaitsRecord(action) || built.get(action.id) === action ? update : action;
        });
        return [...replaced, ...recovered.values()];
    });
}
