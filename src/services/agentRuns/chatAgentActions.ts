/**
 * A chat's agent actions (the Apply / Undo / Reject cards of write tools), held
 * once by the chat's run session. Loads, runs, user operations
 * (`agentActionOperations.ts`) and kept write results (`UnrecordedResults`)
 * change them; windows render a projection and change them only through named
 * session actions.
 *
 * A history read takes a ticket as it begins (`beginAgentActionsRead`) and
 * hands it back with what it read (`applyLoadedAgentActionsAtom`). A read older
 * than the last one shown is dropped. The session marks each change it makes
 * (`actionChangesAtom`), including changes still being sent, so a read keeps
 * the session's copy of an action changed after the read began. Showing a
 * read is not such a change.
 */

import { atom, type Getter, type Setter } from 'jotai/vanilla';
import { logger } from '@beaver/agent-core/platform/logger';
import { activeRunAtom, currentThreadIdAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { toAgentAction, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { ActionStatus } from '@beaver/agent-core/types/agentActions/base';
import type { ExecutedAction } from '@beaver/agent-core/protocol/agentProtocol';
import { agentActionsService, type AckActionLink } from '@beaver/agent-core/transport/clients/agentActionsService';
import { assertCredentialGeneration, getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import type { RequestOptions } from '@beaver/agent-core/transport/apiService';
import { sessionAction } from './sessionActions';
import {
    awaitsRecord,
    unrecordedResults,
    withKeptResult,
    type UnrecordedResult,
    type UnrecordedResultsEvent,
} from './unrecordedResults';

/** The chat's agent actions, in the order they arrived. */
export const threadAgentActionsAtom = atom<AgentAction[]>([]);

/**
 * Actions an operation holds (`claimAgentActions`): no second operation
 * starts on them, and every window shows them in progress.
 */
export const agentActionsInProgressAtom = atom<ReadonlySet<string>>(new Set<string>());

interface ActionChanges {
    seq: number;
    /** The `seq` of each action's latest change. */
    at: ReadonlyMap<string, number>;
    /** Number of changes per action still being sent to the server. */
    sending: ReadonlyMap<string, number>;
}

/** The session's change marks (see the module comment). Not projected to windows. */
const actionChangesAtom = atom<ActionChanges>({ seq: 0, at: new Map(), sending: new Map() });

/** History reads: how many began, and the number of the last one shown. */
const actionReadsAtom = atom({ begun: 0, shown: 0 });

/** A history read's ticket (`beginAgentActionsRead`). */
export interface AgentActionsRead {
    /** Its number, in the order reads began. */
    read: number;
    /** The change `seq` when the read began. */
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
 * Send a change of `ids` to the server. While it is in flight, and for any
 * read that began before it landed, loads keep the session's copy.
 */
async function sendChange<T>(set: Setter, ids: readonly string[], send: () => Promise<T>): Promise<T> {
    markChanged(set, ids, 1);
    try {
        return await send();
    } finally {
        markChanged(set, ids, -1);
    }
}

/** `action` with its kept result, if any, over a copy still awaiting its record. */
function latest(action: AgentAction): AgentAction {
    return withKeptResult(action, unrecordedResults().get(action.id));
}

/**
 * Write the actions `change` returns, marking each changed one and overlaying
 * kept results. Unchanged actions keep their identity, which the scoped
 * selectors rely on.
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
    if (changed.length === 0 && next.length === previous.length) return;
    set(threadAgentActionsAtom, next);
    if (changed.length > 0) markChanged(set, changed);
}

/** Map each action through `change`; actions returned as-is stay unchanged. */
function changeEach(get: Getter, set: Setter, change: (action: AgentAction) => AgentAction): void {
    writeActions(get, set, (actions) => actions.map(change));
}

/** Whether `data` is non-empty: a status update may carry an empty object. */
function hasData(data: Record<string, unknown> | null | undefined): boolean {
    return !!data && Object.keys(data).length > 0;
}

/** Merge a run's update into `existing`, keeping data the update leaves empty. */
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

/** A run's action updates: known actions are merged, new ones appended. */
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

/** Begin a history read and return its ticket. Take it right before the request. */
export function beginAgentActionsRead(get: Getter, set: Setter): AgentActionsRead {
    const read = get(actionReadsAtom).begun + 1;
    set(actionReadsAtom, (prev) => ({ ...prev, begun: read }));
    return { read, since: get(actionChangesAtom).seq };
}

/** `beginAgentActionsRead`, for a window's load. */
export const beginAgentActionsReadAtom = sessionAction('beginAgentActionsRead', (get, set): AgentActionsRead => beginAgentActionsRead(get, set));

/** A failed or abandoned read never supersedes a snapshot another viewer can still use. */
export function historyReadSuperseded(get: Getter, ticket: AgentActionsRead): boolean {
    return ticket.read < get(actionReadsAtom).shown;
}

/** A blocked refresh publishes only admission, but that too supersedes older history. */
export function markHistoryReadShown(set: Setter, ticket: AgentActionsRead): void {
    set(actionReadsAtom, (prev) => ({ ...prev, shown: ticket.read }));
}

export const historyReadSupersededAtom = sessionAction('historyReadSuperseded',
    (get, _set, ticket: AgentActionsRead) => historyReadSuperseded(get, ticket));

/**
 * The actions a load of `loaded` would show: the loaded actions with kept
 * results overlaid (`withUnrecordedResults`). An action the session changed
 * after the read began, or is still sending, keeps the session's copy,
 * including one of `runIds` the server has no row for yet. A read older than
 * the last one shown returns the current actions.
 */
function asLoaded(get: Getter, loaded: AgentAction[], ticket: AgentActionsRead, runIds: string[]): AgentAction[] {
    if (historyReadSuperseded(get, ticket)) return get(threadAgentActionsAtom);
    const { since } = ticket;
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
 * Show the actions a history read found (`asLoaded`). A read older than the
 * last one shown changes nothing. Kept results the server has since decided
 * are forgotten. Writes the list directly, not through `writeActions`, so the
 * loaded values are not marked as the session's changes.
 */
export const applyLoadedAgentActionsAtom = sessionAction('applyLoadedAgentActions',
    (get, set, loaded: AgentAction[], ticket: AgentActionsRead, runIds: string[]) => {
        if (historyReadSuperseded(get, ticket)) return;
        set(threadAgentActionsAtom, asLoaded(get, loaded, ticket, runIds));
        markHistoryReadShown(set, ticket);
        const results = unrecordedResults();
        const { at, sending } = get(actionChangesAtom);
        results.forget(loaded.filter((action) => {
            const entry = results.get(action.id);
            return entry && !awaitsRecord(action, entry) && !sending.has(action.id) && (at.get(action.id) ?? 0) <= ticket.since;
        }).map((action) => action.id));
    });

/** What `applyLoadedAgentActionsAtom` would show, without writing it: for a load that validates against Zotero first. */
export const loadedAgentActionsAtom = sessionAction('loadedAgentActions',
    (get, _set, loaded: AgentAction[], ticket: AgentActionsRead, runIds: string[]): AgentAction[] => asLoaded(get, loaded, ticket, runIds));

/** Show `validated` undone (a load found it reverted in Zotero), unless it changed since validation. */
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

/** An action's state, as the server reports it or a write sets it. */
export interface ActionState {
    action_id: string;
    status: ActionStatus;
    updated_at?: string;
    result_data?: Record<string, any> | null;
    error_message?: string | null;
    error_details?: Record<string, any> | null;
}

/** Show actions in these states; every field is set, since the server omits empty ones. */
export function showActionStates(get: Getter, set: Setter, states: ActionState[]): void {
    if (states.length === 0) return;
    const byId = new Map(states.map((state) => [state.action_id, state]));
    changeEach(get, set, (action) => {
        const state = byId.get(action.id);
        return state ? {
            ...action,
            status: state.status,
            result_data: state.result_data ?? undefined,
            error_message: state.error_message ?? undefined,
            error_details: state.error_details ?? undefined,
        } : action;
    });
}

/** Error code of an acknowledgement the server answered without recording anything. */
export const ACK_NOT_RECORDED = 'ack_not_recorded';

/**
 * Show applied actions the server did not record as failed, keeping their
 * results, so they offer Undo and never a second Apply. With a dispatch check, the
 * result is sent with the error, so the server's record guards a later apply
 * from any device. Resolves once the server answered.
 */
export function showNotRecorded(get: Getter, set: Setter, links: AckActionLink[], assertDispatch: (() => void) | undefined): Promise<unknown> {
    const message = "The change was made in Zotero, but Beaver couldn't save its status.";
    const details = { error_code: ACK_NOT_RECORDED };
    const results = new Map(links.map((link) => [link.action_id, link.result_data]));
    changeEach(get, set, (action) => results.has(action.id)
        ? { ...action, status: 'error' as ActionStatus, result_data: results.get(action.id), error_message: message, error_details: details }
        : action);
    if (!assertDispatch) return Promise.resolve();
    return Promise.all(links.map((link) => sendChange(set, [link.action_id], () => agentActionsService.updateAction(link.action_id, {
        status: 'error',
        error_message: message,
        error_details: details,
        result_data: link.result_data,
    }, { assertDispatch })).catch((error) => {
        logger(`showNotRecorded: failed to persist the result of action ${link.action_id}: ${error}`, 1);
    })));
}

/**
 * Record an apply's results in the session and on the server. Resolves to the
 * ids recorded and the links the server reported errors for, which the caller
 * shows. Sent with `onlyUnapplied`: actions the server already has applied
 * elsewhere are skipped, shown as the server has them, and in neither list.
 * An answer that recorded nothing rejects with `ACK_NOT_RECORDED`.
 */
export const ackAgentActionsAtom = atom(null,
    async (get, set, runId: string, links: AckActionLink[], request?: RequestOptions): Promise<{ recorded: string[]; notRecorded: AckActionLink[] }> => {
        const ids = links.map((link) => link.action_id);
        // Clears the error of a retried apply.
        showActionStates(get, set, links.map((link) => ({ action_id: link.action_id, status: 'applied', result_data: link.result_data })));
        const response = await sendChange(set, ids, () => agentActionsService.acknowledgeActions(runId, links, { ...request, onlyUnapplied: true }));
        const errors = response.errors ?? [];
        if (!response.success) {
            logger(`ackAgentActions: the server recorded none of the actions of run ${runId}: ${errors.map((error) => error.detail).join(', ')}`, 1);
            throw Object.assign(new Error('The server did not record the applied changes'), { code: ACK_NOT_RECORDED });
        }
        const skipped = response.skipped ?? [];
        // The server already had a result for these; its record is the one undo reads.
        for (const entry of skipped) {
            logger(`ackAgentActions: action ${entry.action_id} was not recorded; the server has it as ${entry.status ?? 'missing'}`, 1);
        }
        for (const error of errors) {
            logger(`ackAgentActions: action ${error.action_id} was not recorded: ${error.detail}`, 1);
        }
        showActionStates(get, set, skipped.flatMap((entry) => entry.status ? [{ ...entry, status: entry.status }] : []));
        const errored = new Set(errors.map((error) => String(error.action_id)));
        const skippedIds = new Set(skipped.map((entry) => String(entry.action_id)));
        return {
            recorded: ids.filter((id) => !skippedIds.has(id) && !errored.has(id)),
            notRecorded: links.filter((link) => errored.has(link.action_id)),
        };
    });

/** Show actions failed, in the session and on the server; resolves once the server answered. */
export const setAgentActionsToErrorAtom = atom(null,
    (get, set, actionIds: string[], errorMessage: string, errorDetails?: Record<string, any>, assertDispatch?: () => void): Promise<unknown> => {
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
        // Exclusion errors can name a private library in both the user
        // message and the exception stack. Send a generic message and code.
        const code = errorDetails?.error_code;
        const failure = code === 'library_excluded' || code === 'library_not_searchable'
            ? { error_message: 'This library is excluded from Beaver.', error_details: { error_code: code } }
            : { error_message: errorMessage, error_details: errorDetails };
        // Skip actions with a kept result (e.g. a failed undo): their pending
        // acknowledgement records the result that a retried undo needs, and
        // an error recorded first would leave the server without it.
        return Promise.all(actionIds.filter((actionId) => !unrecorded.get(actionId)).map((actionId) =>
            sendChange(set, [actionId], () => agentActionsService.updateAction(actionId, {
                status: 'error',
                ...failure,
            }, { assertDispatch })).catch((error) => {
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
    // Forget first so the undone state is not overlaid by a kept re-apply.
    const generation = getCredentialGeneration();
    const { confirming, localOnly } = unrecordedResults().forgetForUndo(actionId);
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
    if (localOnly) return Promise.resolve();
    return sendChange(set, [actionId], async () => {
        if (confirming) await confirming.catch(() => {});
        assertCredentialGeneration(generation);
        return agentActionsService.updateAction(actionId, {
            status: 'undone',
            clear_result_data: true,
            clear_error_message: true,
            clear_error_details: true,
        });
    }).catch((error) => {
        logger(`markAgentActionUndone: failed to persist state for action ${actionId}: ${error}`, 1);
    });
});

// =============================================================================
// Operations in progress
// =============================================================================

/** Claim `actionIds` for an operation; returns those no other operation holds. */
export function claimAgentActions(get: Getter, set: Setter, actionIds: readonly string[]): string[] {
    const held = get(agentActionsInProgressAtom);
    const granted = [...new Set(actionIds)].filter((id) => !held.has(id));
    if (granted.length > 0) set(agentActionsInProgressAtom, new Set([...held, ...granted]));
    return granted;
}

/** Release actions claimed by `claimAgentActions`. */
export function releaseAgentActions(get: Getter, set: Setter, actionIds: readonly string[]): void {
    const next = new Set(get(agentActionsInProgressAtom));
    for (const id of actionIds) next.delete(id);
    set(agentActionsInProgressAtom, next);
}

/**
 * The thread that owns `runId` (the chat's thread for a run without one yet),
 * or undefined when the chat does not hold the run. Scopes an operation's
 * imports, attachment routing and provenance.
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

/** Build the applied action an execute request describes, for a chat that never received it. */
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
 * `actions` with kept results (`entries`) overlaid as applied, so their cards
 * offer Undo, plus kept actions of `runIds` the chat lacks. An action applied
 * without approval reaches the client only with its result, so if that was
 * lost the chat may not have the action at all.
 */
function overlayUnrecordedResults(
    actions: AgentAction[],
    entries: ReadonlyMap<string, UnrecordedResult>,
    runIds: ReadonlySet<string>,
): AgentAction[] {
    const overlaid = actions.map((action) => withKeptResult(action, entries.get(action.id)));
    const known = new Set(actions.map((action) => action.id));
    const added: AgentAction[] = [];
    for (const [id, entry] of entries) {
        if (known.has(id) || !runIds.has(entry.runId)) continue;
        const action = actionFromExecute(id, entry.runId, entry.executed, entry.resultData);
        if (action) added.push(action);
    }
    return [...overlaid, ...added];
}

/**
 * The server's `actions` with kept results overlaid, except for actions the
 * server has decided since. `runIds` are the chat's runs. Pure: the load that
 * shows the result forgets the decided ones.
 */
export function withUnrecordedResults(actions: AgentAction[], runIds: ReadonlySet<string>): AgentAction[] {
    const entries = unrecordedResults().entries();
    return entries.size > 0 ? overlayUnrecordedResults(actions, entries, runIds) : actions;
}

/**
 * Apply an `UnrecordedResults` event for `event.runId`: overlay newly kept
 * results, or show the server's record once it has them. The registry runs it
 * on the sessions whose chat holds the run.
 */
export const showUnrecordedResultsAtom = atom(null, async (get, set, event: UnrecordedResultsEvent): Promise<void> => {
    if (event.kind === 'recorded') {
        writeActions(get, set, (prev) => overlayUnrecordedResults(prev, new Map(event.entries), new Set([event.runId])));
        return;
    }
    const shown = new Map(get(threadAgentActionsAtom).map((action) => [action.id, action]));
    // A history read can return the previous decision after the retry has
    // settled. Install missing rows synchronously so that read sees the change.
    const missing = event.recovered.filter((action) => !shown.has(action.id));
    if (missing.length) set(addAgentActionsAtom, missing);
    showActionStates(get, set, event.states.filter((state) => {
        const action = shown.get(state.action_id);
        return !!action && (action.status === 'applied' || awaitsRecord(action));
    }));
    await showStoredActions(get, set, event.runId, event.states.map((state) => state.action_id), event.replace);
});

/**
 * Replace recorded actions with the server's stored copy: those the chat
 * lacks, those still awaiting their record, and those in `replace` (built from
 * their execute request).
 */
async function showStoredActions(get: Getter, set: Setter, runId: string, actionIds: string[], replace: string[]): Promise<void> {
    const wanted = (action: AgentAction | undefined, id: string) => !action || awaitsRecord(action) || replace.includes(id);
    const shown = () => new Map(get(threadAgentActionsAtom).map((action) => [action.id, action]));
    const before = shown();
    if (!actionIds.some((id) => wanted(before.get(id), id))) return;
    // Built actions still applied; one changed since the read began is newer
    // than the stored copy and stays.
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
            // Still awaiting, or built here and unchanged: take the stored copy.
            return awaitsRecord(action) || built.get(action.id) === action ? update : action;
        });
        return [...replaced, ...recovered.values()];
    });
}
