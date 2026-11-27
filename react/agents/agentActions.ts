import { atom, type Atom, type Getter, type Setter } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { logger } from '@beaver/agent-core/platform/logger';
import { isLibraryReferencePortable, resolveItemReference, resolveLibraryRef } from '../../src/utils/libraryIdentity';
import { checkLibraryExcluded } from '../../src/services/agentDataProvider/utils';
import { agentActionsService, AckActionLink } from '@beaver/agent-core/transport/clients/agentActionsService';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import type { ActionStatus } from '@beaver/agent-core/types/agentActions/base';
import {
    awaitsRecord as isAwaitingRecord,
    signedInUserId,
    unrecordedResults,
    withKeptResult,
    withServerState,
    type UnrecordedResult,
    type UnrecordedResultsEvent,
} from '../../src/services/agentRuns/unrecordedResults';
import { withSeenAgentActions, type SeenAgentAction } from '../../src/services/agentRuns/sessionAgentActions';
import type { PendingApproval } from '@beaver/agent-core/run-state/pendingApprovals';
import type { ExecutedAction } from '@beaver/agent-core/protocol/agentProtocol';
import {
    AgentAction,
    CreateItemAgentAction,
    isCreateItemAgentAction,
    isItemCreatingAgentAction,
    itemActionExternalId,
    type ItemCreatingAgentAction,
    isCreateAnnotationsAgentAction,
    isEditAnnotationsAgentAction,
    isAnnotationAgentAction,
    hasAppliedZoteroItem,
    hasAppliedBulkAnnotations,
    getZoteroItemReferenceFromAgentAction,
    toAgentAction,
    isUnconfirmedAction,
} from '@beaver/agent-core/agents/agentActionTypes';
import { activeRunAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { getPendingApprovalIdsCoveredByFullAccess } from '../../src/services/agentRuns/runApprovalPolicy';
import { pendingApprovalsAtom } from '../../src/services/agentRuns/pendingApprovals';
import { findPendingApprovalForToolcall } from '../components/agentRuns/editNoteShared';
import { markExternalReferenceImportedAtom } from '../atoms/externalReferences';
import { getSessionPort } from '../../src/services/agentRuns/runSession';
import type { SessionPort } from '../../src/services/agentRuns/sessionPort';
import { mergeAgentActionUpdate } from '../../src/services/agentRuns/sessionAgentActions';

export * from '@beaver/agent-core/agents/agentActionTypes';
// The approvals are run session state; window code reaches them here.
export {
    pendingApprovalsAtom,
    addPendingApprovalAtom,
    removePendingApprovalsAtom,
    removePendingApprovalAtom,
    clearAllPendingApprovalsAtom,
} from '../../src/services/agentRuns/pendingApprovals';

// =============================================================================
// Applied Action Validation
// =============================================================================

/**
 * Get Zotero item from an applied agent action
 */
export const getZoteroItemFromAgentAction = async (action: AgentAction): Promise<Zotero.Item | null> => {
    const ref = getZoteroItemReferenceFromAgentAction(action);
    if (!ref) return null;
    const resolved = await resolveItemReference(ref);
    return resolved.status === 'found' ? resolved.item : null;
};

/**
 * Validation result for an applied agent action.
 *
 * - 'valid': the applied item was found and matches expectations.
 * - 'invalid': the item is verifiably gone (or has the wrong type). The user
 *   reverted the action in Zotero.
 * - 'unverifiable': the reference cannot be checked on this device.
 */
export type AppliedActionValidity = 'valid' | 'invalid' | 'unverifiable';

const checkAppliedReference = async (
    ref: ZoteroItemReference,
    mustBeAnnotation: boolean,
    // Actions that only move an item to the trash leave it resolvable, so its
    // existence proves nothing: being trashed *is* the applied state. Restoring
    // it from the trash is the user reverting the action.
    mustBeTrashed: boolean = false
): Promise<AppliedActionValidity> => {
    // Validation reads live Zotero state and can flip the action to "undone"
    // both locally and on the backend, so it stays behind the exclusion
    // boundary — unlike rendering persisted history, which is allowed. An
    // excluded library is simply not checkable; the status is left alone.
    const libraryId = resolveLibraryRef(ref);
    if (libraryId !== null && checkLibraryExcluded(libraryId)) return 'unverifiable';
    const resolved = await resolveItemReference(ref);
    if (resolved.status === 'library_unavailable') return 'unverifiable';
    if (resolved.status === 'not_found') {
        // "Not found" is only decisive when the reference identifies its
        // library portably. A legacy reference (no library_ref) into a group
        // library resolves through a device-local library_id, so a miss may
        // just mean that id maps to a different group on this device — not
        // that the item is gone. Never conclude anything from that.
        if (!isLibraryReferencePortable(ref)) return 'unverifiable';
        // Portable and missing: for an action whose applied state IS deletion,
        // the user emptied the trash and the deletion became permanent, so the
        // action still holds. For anything else, the item being gone is the
        // revert.
        return mustBeTrashed ? 'valid' : 'invalid';
    }
    if (mustBeAnnotation && !resolved.item.isAnnotation()) return 'invalid';
    if (mustBeTrashed && !resolved.item.deleted) return 'invalid';
    return 'valid';
};

/**
 * Validates that an applied agent action is still valid on this device.
 * @param action - The agent action to validate
 * @returns 'valid', 'invalid' (verifiably reverted), or 'unverifiable'
 */
export const validateAppliedAgentAction = async (action: AgentAction): Promise<AppliedActionValidity> => {
    if (isCreateAnnotationsAgentAction(action)) {
        if (!hasAppliedBulkAnnotations(action)) return 'valid';
        const created = action.result_data?.created ?? [];
        let unverifiable = false;
        for (const ref of created) {
            const validity = await checkAppliedReference(ref, true);
            if (validity === 'invalid') return 'invalid';
            if (validity === 'unverifiable') unverifiable = true;
        }
        return unverifiable ? 'unverifiable' : 'valid';
    }

    if (isEditAnnotationsAgentAction(action)) {
        const updated = action.result_data?.applied_refs ?? [];
        // A delete keeps its applied_refs pointing at the (soft-deleted)
        // originals, so the applied state is "still in the trash". An edit's
        // applied_refs are live annotations — a move rewrites them in place,
        // so identity is stable there too.
        const mustBeTrashed = action.result_data?.operation === 'delete';
        let unverifiable = false;
        for (const ref of updated) {
            const validity = await checkAppliedReference(ref, true, mustBeTrashed);
            if (validity === 'invalid') return 'invalid';
            if (validity === 'unverifiable') unverifiable = true;
        }
        return unverifiable ? 'unverifiable' : 'valid';
    }

    // If action doesn't have an applied Zotero item, it's valid (nothing to check)
    if (!hasAppliedZoteroItem(action)) return 'valid';

    const ref = getZoteroItemReferenceFromAgentAction(action);
    if (!ref) return 'valid';

    // For annotation actions, the resolved item must still be an annotation
    return checkAppliedReference(ref, isAnnotationAgentAction(action));
};

// =============================================================================
// State Atoms
// =============================================================================

/**
 * All agent actions for the current thread/session.
 */
export const threadAgentActionsAtom = atom<AgentAction[]>([]);

/**
 * Where a change the user makes to actions is reported, fixed at the click:
 * the session of the chat the window showed then, and the actions as they
 * were. An apply or undo outlasts the click, and the window may show another
 * chat by the time it changes the actions; the change still reaches the
 * actions' own chat.
 */
export interface ActionChangeScope {
    port: SessionPort | null;
    actions: readonly AgentAction[];
}

/** The scope of an operation on `actions` that starts now, in the chat this window shows. */
export function actionChangeScope(actions: readonly AgentAction[]): ActionChangeScope {
    try {
        return { port: getSessionPort(), actions };
    } catch {
        return { port: null, actions };
    }
}

/**
 * Change the actions this window shows, and pass the ones that changed to the
 * chat's session: it shows them in the other windows that show the chat, and
 * keeps them for a window that opens the chat later. For changes the user
 * makes here (apply, undo, reject); a run's changes reach every window from
 * the session itself. With `scope`, the change goes to the session of the
 * click, and the actions this window no longer shows are changed from their
 * copies taken then.
 */
function changeAgentActions(get: Getter, set: Setter, change: (action: AgentAction) => AgentAction, scope?: ActionChangeScope): void {
    const changed: AgentAction[] = [];
    const shown = get(threadAgentActionsAtom);
    const next = shown.map((action) => {
        const updated = change(action);
        if (updated !== action) changed.push(updated);
        return updated;
    });
    if (changed.length > 0) set(threadAgentActionsAtom, next);
    const shownIds = new Set(shown.map((action) => action.id));
    for (const action of scope?.actions ?? []) {
        if (shownIds.has(action.id)) continue;
        const updated = change(action);
        if (updated !== action) changed.push(updated);
    }
    if (changed.length === 0) return;
    try {
        (scope ? scope.port : getSessionPort())?.agentActionsChanged(changed);
    } catch (error) {
        logger(`changeAgentActions: the chat's other windows were not told: ${error}`, 1);
    }
}

/** `actions` with each one in `changed` replaced by that copy; `actions` itself when none is among them. */
export function withAgentActionsReplaced(actions: AgentAction[], changed: readonly AgentAction[]): AgentAction[] {
    const byId = new Map(changed.map((action) => [action.id, action]));
    if (!actions.some((action) => byId.has(action.id))) return actions;
    return actions.map((action) => byId.get(action.id) ?? action);
}

// =============================================================================
// Derived Atoms - Group by toolcall_id
// =============================================================================

function groupActionsByToolcall(actions: AgentAction[]): Map<string, AgentAction[]> {
    const grouped = new Map<string, AgentAction[]>();
    actions.forEach((action) => {
        const targetId = action.toolcall_id;
        if (!targetId) return;
        if (!grouped.has(targetId)) {
            grouped.set(targetId, []);
        }
        grouped.get(targetId)!.push(action);
    });
    return grouped;
}

export const agentActionsByToolcallAtom = atom<Map<string, AgentAction[]>>((get) => {
    const actions = get(threadAgentActionsAtom);
    return groupActionsByToolcall(actions);
});

// =============================================================================
// Derived Atoms - Group by run_id
// =============================================================================

function groupActionsByRun(actions: AgentAction[]): Map<string, AgentAction[]> {
    const grouped = new Map<string, AgentAction[]>();
    actions.forEach((action) => {
        const targetId = action.run_id;
        if (!targetId) return;
        if (!grouped.has(targetId)) {
            grouped.set(targetId, []);
        }
        grouped.get(targetId)!.push(action);
    });
    return grouped;
}

export const agentActionsByRunAtom = atom<Map<string, AgentAction[]>>((get) => {
    const actions = get(threadAgentActionsAtom);
    return groupActionsByRun(actions);
});

// =============================================================================
// Scoped selectors
// =============================================================================
//
// A long thread mounts hundreds of cards, and every agent action written —
// streamed, applied, undone — replaces the thread's action list, as every
// pending approval added or answered replaces the approval map. A card that
// subscribes to the whole list or map re-renders on each of those writes. The
// selectors below narrow a subscription to what one card or one run renders and
// hold their previous value while it is unchanged, so jotai skips the update.
//
// The comparisons rely on unchanged entries keeping their object identity: every
// action and approval write replaces only the entries it changes. Selectors are
// cached per key; the caches are dropped with the run selectors when the open
// thread changes (`resetAgentActionSelectorCaches`).

const EMPTY_ACTIONS: AgentAction[] = [];

function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
    return left === right
        || (left.length === right.length && left.every((item, index) => item === right[index]));
}

function sameMembers<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
    if (left === right) return true;
    if (left.size !== right.size) return false;
    for (const item of left) if (!right.has(item)) return false;
    return true;
}

function sameNestedItems<T>(left: readonly (readonly T[])[], right: readonly (readonly T[])[]): boolean {
    return left === right
        || (left.length === right.length && left.every((items, index) => sameItems(items, right[index])));
}

const toolcallActionsAtoms = new Map<string, Atom<AgentAction[]>>();
const toolcallsActionsAtoms = new Map<string, Atom<AgentAction[][]>>();
const runsActionsAtoms = new Map<string, Atom<AgentAction[][]>>();
const toolcallApprovalAtoms = new Map<string, Atom<PendingApproval | null>>();
const toolcallsApprovalAtoms = new Map<string, Atom<(PendingApproval | null)[]>>();
const runsLiveApprovalAtoms = new Map<string, Atom<ReadonlySet<string>>>();

function cached<T>(cache: Map<string, Atom<T>>, key: string, create: () => Atom<T>): Atom<T> {
    let value = cache.get(key);
    if (!value) {
        value = create();
        cache.set(key, value);
    }
    return value;
}

/** The agent actions of one tool call, in thread order. */
export function agentActionsForToolcallAtom(toolcallId: string): Atom<AgentAction[]> {
    return cached(toolcallActionsAtoms, toolcallId, () => selectAtom(
        agentActionsByToolcallAtom,
        (byToolcall) => byToolcall.get(toolcallId) ?? EMPTY_ACTIONS,
        sameItems,
    ));
}

/** The agent actions of several tool calls, one array per id, in the order given. */
export function agentActionsForToolcallsAtom(toolcallIds: readonly string[]): Atom<AgentAction[][]> {
    const ids = [...toolcallIds];
    return cached(toolcallsActionsAtoms, ids.join('\n'), () => selectAtom(
        agentActionsByToolcallAtom,
        (byToolcall) => ids.map((id) => byToolcall.get(id) ?? EMPTY_ACTIONS),
        sameNestedItems,
    ));
}

/** The agent actions of several runs, one array per id, in the order given. */
export function agentActionsForRunsAtom(runIds: readonly string[]): Atom<AgentAction[][]> {
    const ids = [...runIds];
    return cached(runsActionsAtoms, ids.join('\n'), () => selectAtom(
        agentActionsByRunAtom,
        (byRun) => ids.map((id) => byRun.get(id) ?? EMPTY_ACTIONS),
        sameNestedItems,
    ));
}

/** The live approval awaiting a decision on one tool call, or null. */
export function pendingApprovalForToolcallAtom(toolcallId: string): Atom<PendingApproval | null> {
    return cached(toolcallApprovalAtoms, toolcallId, () => atom(
        (get) => findPendingApprovalForToolcall(toolcallId, get(pendingApprovalsAtom).values()),
    ));
}

/** The live approvals of several tool calls, one entry per id, in the order given. */
export function pendingApprovalsForToolcallsAtom(toolcallIds: readonly string[]): Atom<(PendingApproval | null)[]> {
    const ids = [...toolcallIds];
    return cached(toolcallsApprovalAtoms, ids.join('\n'), () => selectAtom(
        pendingApprovalsAtom,
        (pending) => ids.map((id) => findPendingApprovalForToolcall(id, pending.values())),
        sameItems,
    ));
}

/** The ids of these runs' actions that a live approval is waiting on. */
export function liveApprovalActionIdsForRunsAtom(runIds: readonly string[]): Atom<ReadonlySet<string>> {
    const ids = [...runIds];
    return cached(runsLiveApprovalAtoms, ids.join('\n'), () => selectAtom(
        atom((get) => {
            const pending = get(pendingApprovalsAtom);
            const live = new Set<string>();
            for (const actions of get(agentActionsForRunsAtom(ids))) {
                for (const action of actions) {
                    if (pending.has(action.id)) live.add(action.id);
                }
            }
            return live as ReadonlySet<string>;
        }),
        (live) => live,
        sameMembers,
    ));
}

/**
 * Drop the scoped selector caches. Call when the open thread changes, with
 * `resetRunSelectorCaches`: the cached atoms are keyed by that thread's ids and
 * hold their last value. Readers still holding a dropped atom keep working.
 */
export function resetAgentActionSelectorCaches(): void {
    toolcallActionsAtoms.clear();
    toolcallsActionsAtoms.clear();
    runsActionsAtoms.clear();
    toolcallApprovalAtoms.clear();
    toolcallsApprovalAtoms.clear();
    runsLiveApprovalAtoms.clear();
}

// =============================================================================
// Mutation Atoms
// =============================================================================

/**
 * Add agent actions to the thread state
 */
export const addAgentActionsAtom = atom(
    null,
    (_, set, actions: AgentAction[]) => {
        set(threadAgentActionsAtom, (prev: AgentAction[]) => [...prev, ...actions]);
    }
);

/**
 * Upsert agent actions - updates existing actions (by id) or adds new ones.
 * Used when receiving agent_actions events which may contain updates to existing actions.
 */
export const upsertAgentActionsAtom = atom(
    null,
    (_, set, newActions: AgentAction[]) => {
        set(threadAgentActionsAtom, (prev: AgentAction[]) => {
            const newActionsById = new Map(newActions.map(a => [a.id, a]));
            
            // Update existing actions if they match
            const updated = prev.map(existing => {
                const update = newActionsById.get(existing.id);
                if (update) {
                    newActionsById.delete(existing.id); // Mark as processed
                    return mergeAgentActionUpdate(existing, update);
                }
                return existing;
            });
            
            // Add remaining new actions (those not already in the list)
            const additions = Array.from(newActionsById.values());
            return [...updated, ...additions];
        });
    }
);

export type AgentActionUpdate = Partial<AgentAction> & { id: string };

/**
 * Update multiple agent actions
 */
export const updateAgentActionsAtom = atom(
    null,
    (get, set, updates: AgentActionUpdate[], scope?: ActionChangeScope) => {
        const updateMap = new Map(updates.map((update) => [update.id, update]));
        changeAgentActions(get, set, (action) =>
            updateMap.has(action.id) ? { ...action, ...updateMap.get(action.id)! } : action, scope);
    }
);

/**
 * Whether the server's record of an action holds a change of its own in the
 * library, which a new apply must not replace: an applied action, or a failed
 * undo (an error that kept its result). Mirrors the server's `only_unapplied`
 * guard, which also lets an unconfirmed action through.
 */
export function hasLiveResult(action: Pick<AgentAction, 'status' | 'result_data' | 'error_details'>): boolean {
    if (action.status === 'applied') return true;
    return action.status === 'error'
        && action.result_data != null
        && !isUnconfirmedAction(action as AgentAction);
}

/** Show actions the way the server has them. */
function showServerStates(
    set: Setter,
    states: Array<{
        action_id: string;
        status: ActionStatus;
        result_data?: Record<string, any> | null;
        error_message?: string | null;
        error_details?: Record<string, any> | null;
    }>,
    scope?: ActionChangeScope,
): void {
    if (states.length === 0) return;
    set(updateAgentActionsAtom, states.map((state) => ({
        id: state.action_id,
        status: state.status,
        result_data: state.result_data ?? undefined,
        error_message: state.error_message ?? undefined,
        error_details: state.error_details ?? undefined,
    })), scope);
}

/**
 * Acknowledge a user's apply with its result data, in UI state and on the
 * backend.
 *
 * Sent with `onlyUnapplied`, so the server keeps the result of an action
 * already applied elsewhere (another window or device) instead of replacing
 * it. Each action it left alone is then shown the way the server has it.
 */
export const ackAgentActionsAtom = atom(
    null,
    async (get, set, runId: string, actionResultData: AckActionLink[], scope?: ActionChangeScope) => {
        // Frontend: Update UI state
        const actionIds = actionResultData.map((result) => result.action_id);
        changeAgentActions(get, set, (action) =>
            actionIds.includes(action.id)
                ? {
                    ...action,
                    status: 'applied' as ActionStatus,
                    result_data: actionResultData.find((result) => result.action_id === action.id)?.result_data,
                    // A retried apply leaves the failure behind.
                    error_message: undefined,
                    error_details: undefined,
                }
                : action, scope);

        // Backend: Acknowledge actions
        const response = await agentActionsService.acknowledgeActions(
            runId,
            actionResultData,
            { onlyUnapplied: true },
        );
        if (!response.success) {
            logger(`ackAgentActionsAtom: failed to acknowledge actions for run ${runId}: ${response.errors.map((error) => error.detail).join(', ')}`, 1);
            return;
        }
        const skipped = response.skipped ?? [];
        if (skipped.length > 0) {
            // The write in Zotero went through, but the server already had a
            // result for these actions: its record is the one undo reads.
            for (const entry of skipped) {
                logger(`ackAgentActionsAtom: action ${entry.action_id} was not recorded; the server has it as ${entry.status ?? 'missing'}`, 1);
            }
            showServerStates(set, skipped.flatMap((entry) => entry.status ? [{ ...entry, status: entry.status }] : []), scope);
        }
        return response;
    }
);

/**
 * The actions still free to apply, by the server's current record. One that
 * was applied elsewhere since this window loaded it (another window or
 * device) is left out and shown the way the server has it, so applying from a
 * stale view does not write the change a second time. One whose result the
 * instance keeps (`unrecordedResults`) is applied in Zotero already: it is
 * left out too, and shown applied.
 *
 * A failed read keeps every action: the acknowledgement's own guard still
 * keeps the server's record intact.
 */
export const withoutActionsAppliedElsewhereAtom = atom(
    null,
    async (get, set, runId: string, actions: AgentAction[], scope?: ActionChangeScope): Promise<AgentAction[]> => {
        // Those the instance knows a newer state of (`UnrecordedResults.latest`):
        // Zotero applied them already, whatever copy of the action this window
        // shows. They show so, and are not written again. Checked again after
        // the read, which a result kept meanwhile may have overtaken.
        const withoutKnown = (list: AgentAction[]): AgentAction[] => {
            const results = unrecordedResults();
            const known = list.filter((action) => results.latest(action) !== action);
            if (known.length === 0) return list;
            for (const action of known) logger(`withoutActionsAppliedElsewhereAtom: action ${action.id} is applied in Zotero already; not applying it again`, 1);
            changeAgentActions(get, set, (action) => results.latest(action), scope);
            return list.filter((action) => !known.includes(action));
        };
        actions = withoutKnown(actions);
        if (actions.length === 0) return actions;
        let serverActions: Awaited<ReturnType<typeof agentActionsService.getActionsForRun>>;
        try {
            serverActions = await agentActionsService.getActionsForRun(runId);
        } catch (error) {
            logger(`withoutActionsAppliedElsewhereAtom: could not read run ${runId}: ${error}`, 1);
            return withoutKnown(actions);
        }
        const byId = new Map(serverActions.map((serverAction) => [String(serverAction.id), serverAction]));
        const appliedElsewhere = actions.flatMap((action) => {
            const serverAction = byId.get(action.id);
            if (!serverAction || !hasLiveResult(serverAction as Pick<AgentAction, 'status' | 'result_data' | 'error_details'>)) return [];
            return [{ action, serverAction }];
        });
        if (appliedElsewhere.length === 0) return withoutKnown(actions);
        for (const { action, serverAction } of appliedElsewhere) {
            logger(`withoutActionsAppliedElsewhereAtom: action ${action.id} is already ${serverAction.status} on the server; not applying it again`, 1);
        }
        showServerStates(set, appliedElsewhere.map(({ action, serverAction }) => ({
            action_id: action.id,
            status: serverAction.status as ActionStatus,
            result_data: serverAction.result_data,
            error_message: serverAction.error_message,
            error_details: serverAction.error_details,
        })), scope);
        // An imported reference also shows as in the library wherever it is
        // listed, so no other button offers to import it again.
        for (const { action, serverAction } of appliedElsewhere) {
            const externalId = itemActionExternalId(action);
            const result = serverAction.result_data;
            if (externalId && typeof result?.zotero_key === 'string') {
                set(markExternalReferenceImportedAtom, externalId, {
                    library_id: result.library_id,
                    zotero_key: result.zotero_key,
                    library_ref: result.library_ref,
                });
            }
        }
        const skippedIds = new Set(appliedElsewhere.map(({ action }) => action.id));
        return withoutKnown(actions.filter((action) => !skippedIds.has(action.id)));
    }
);

/**
 * The actions still to undo, by the server's current record. One the server
 * has without a live result (undone, rejected: changed in another window or
 * on another device since this window read it) is left out and shown the way
 * the server has it, so a stale Undo does not undo the change again. One the
 * server still has waiting for its record (a result the instance keeps) is
 * undone: Zotero has the write. A failed read keeps every action, as Apply's
 * does.
 */
export const withoutActionsUndoneElsewhereAtom = atom(
    null,
    async (_get, set, actions: AgentAction[], scope?: ActionChangeScope): Promise<AgentAction[]> => {
        const runIds = [...new Set(actions.map((action) => action.run_id))];
        const changed: AgentAction[] = [];
        const states: Parameters<typeof showServerStates>[1] = [];
        for (const runId of runIds) {
            let serverActions: Awaited<ReturnType<typeof agentActionsService.getActionsForRun>>;
            try {
                serverActions = await agentActionsService.getActionsForRun(runId);
            } catch (error) {
                logger(`withoutActionsUndoneElsewhereAtom: could not read run ${runId}: ${error}`, 1);
                continue;
            }
            const byId = new Map(serverActions.map((serverAction) => [String(serverAction.id), serverAction]));
            for (const action of actions.filter((candidate) => candidate.run_id === runId)) {
                const serverAction = byId.get(action.id) as Pick<AgentAction, 'status' | 'result_data' | 'error_message' | 'error_details'> | undefined;
                if (!serverAction || isAwaitingRecord(serverAction as AgentAction) || hasLiveResult(serverAction)) continue;
                logger(`withoutActionsUndoneElsewhereAtom: action ${action.id} is ${serverAction.status} on the server; not undoing it again`, 1);
                changed.push(action);
                states.push({
                    action_id: action.id,
                    status: serverAction.status,
                    result_data: serverAction.result_data,
                    error_message: serverAction.error_message,
                    error_details: serverAction.error_details,
                });
            }
        }
        showServerStates(set, states, scope);
        return actions.filter((action) => !changed.includes(action));
    }
);

/**
 * `actions`, with each action whose result the server has yet to record (the
 * instance keeps it, `unrecordedResults`) shown as applied, so its card offers
 * Undo instead of Apply; and, for the runs in `runIds`, with one the thread
 * does not have added. An action applied without asking reaches the client
 * only with its result, so one whose result was lost is in the thread only as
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

/** The applied action an execute request describes, for a thread that never received it. */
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
 * The thread's actions as loaded from the server, with the results the
 * instance keeps for them in place (see `overlayUnrecordedResults`). A result
 * the server has settled since is forgotten; another account's are left kept,
 * unseen.
 * `runIds` are the loaded thread's runs. Follow with
 * `resumeUnrecordedResultsAtom`.
 */
export function withUnrecordedResults(
    actions: AgentAction[],
    runIds: ReadonlySet<string>,
): AgentAction[] {
    const results = unrecordedResults();
    const entries = results.entries();
    // Decided on the server since (undone, rejected elsewhere): its record stands.
    const decided = actions.filter((action) => entries.has(action.id) && !isAwaitingRecord(action)).map((action) => action.id);
    if (decided.length > 0) {
        results.forget(decided);
        for (const id of decided) entries.delete(id);
    }
    // Each action as the instance knows it now.
    actions = actions.map((action) => results.latest(action));
    // Recorded since this load read the thread, where the server had yet to
    // create the action when it was read.
    const known = new Set(actions.map((action) => action.id));
    for (const [id, { state, runId, executed }] of results.settledStates()) {
        if (known.has(id) || !runIds.has(runId)) continue;
        const action = actionFromExecute(id, runId, executed, state.result_data);
        if (action) actions = [...actions, withServerState(action, state)];
    }
    return entries.size > 0 ? overlayUnrecordedResults(actions, entries, runIds) : actions;
}

/**
 * The chat's actions as a window shows them: the one place the copies of an
 * action meet. `loaded` is the window's read of the chat, `seen` what the
 * session saw change around it (`SessionAgentActions`), and the instance's
 * knowledge of Zotero's writes (`UnrecordedResults.latest`) is applied to
 * both; `withSeenAgentActions` says which copy wins. `runIds` are the chat's
 * runs.
 */
export function chatActionsAsShown(loaded: AgentAction[], seen: readonly SeenAgentAction[], runIds: ReadonlySet<string>): AgentAction[] {
    const results = unrecordedResults();
    return withSeenAgentActions(withUnrecordedResults(loaded, runIds), seen, runIds, (action) => results.latest(action));
}

/**
 * Re-send kept results now, including ones given up on. For after a
 * successful load of the thread, which says the backend can be reached; a
 * load that stages its writes sets this with the rest at commit.
 */
export const resumeUnrecordedResultsAtom = atom(null, () => {
    unrecordedResults().resume();
});

/** Whether `runId` belongs to the thread this window shows. */
function isRunInThread(get: Getter, runId: string): boolean {
    return get(activeRunAtom)?.id === runId || get(threadRunsAtom).some((run) => run.id === runId);
}

/**
 * Show what the instance published about kept results
 * (`UNRECORDED_RESULTS_EVENT`) in the actions this window shows: a kept
 * result over the server's copy, or the server's record once it has it.
 * Another chat's actions are left alone.
 */
export function applyUnrecordedResultsEvent(get: Getter, set: Setter, event: UnrecordedResultsEvent): Promise<void> | void {
    if (event.kind === 'recorded') {
        set(threadAgentActionsAtom, (prev: AgentAction[]) => overlayUnrecordedResults(
            prev,
            new Map(event.entries),
            isRunInThread(get, event.runId) ? new Set([event.runId]) : new Set(),
        ));
        return;
    }
    const states = new Map(event.states);
    const untouched = new Set(event.untouched);
    set(threadAgentActionsAtom, (prev: AgentAction[]) => prev.map((action) => {
        const state = states.get(action.id);
        const asShown = action.status === 'applied' || isAwaitingRecord(action);
        return state && asShown && untouched.has(action.id) ? withServerState(action, state) : action;
    }));
    return showStoredActions(get, set, event.runId, [...states.keys()], event.replace);
}

/**
 * Show the stored version of recorded actions: add those the thread lacks,
 * and replace those in `replace`, which were built from their execute
 * request. An action applied without asking is sent to the client only once
 * its result arrives, so one recovered after a lost connection is in the
 * thread at most as this window built it.
 */
async function showStoredActions(
    get: Getter,
    set: Setter,
    runId: string,
    actionIds: string[],
    replace: string[],
): Promise<void> {
    const shown = get(threadAgentActionsAtom);
    const known = new Set(shown.map((action) => action.id));
    const wanted = new Set([...actionIds.filter((id) => !known.has(id)), ...replace]);
    if (wanted.size === 0 || !isRunInThread(get, runId)) return;
    // As built here and still applied; one changed since (e.g. a failed
    // undo, or one undone and applied again while the read was out) is
    // newer than the stored copy.
    const built = new Map(shown
        .filter((action) => replace.includes(action.id) && action.status === 'applied')
        .map((action) => [action.id, action]));
    try {
        const stored = await agentActionsService.getActionsForRun(runId);
        // The user may have opened another thread meanwhile.
        if (!isRunInThread(get, runId)) return;
        const recovered = new Map(
            stored.filter((action) => wanted.has(action.id)).map((action) => [action.id, toAgentAction(action)]),
        );
        set(threadAgentActionsAtom, (prev: AgentAction[]) => {
            const replaced = prev.map((action) => {
                const update = recovered.get(action.id);
                if (!update) return action;
                recovered.delete(action.id);
                // Built here and not changed since: the stored action is the
                // same change, with the server's own copy of its data.
                return built.get(action.id) === action ? update : action;
            });
            return [...replaced, ...recovered.values()];
        });
    } catch (error) {
        logger(`showStoredActions: loading run ${runId}'s actions failed: ${error}`, 1);
    }
}

/**
 * Set agent actions to error status.
 * Updates both UI state and backend.
 */
export const setAgentActionsToErrorAtom = atom(
    null,
    (get, set, actionIds: string[], errorMessage: string, errorDetails?: Record<string, any>, scope?: ActionChangeScope) => {
        const unrecorded = unrecordedResults();
        // Frontend: Update UI state
        changeAgentActions(get, set, (action) =>
            actionIds.includes(action.id)
                ? {
                    ...action,
                    status: 'error' as ActionStatus,
                    error_message: errorMessage,
                    // Surfaces read the details (e.g. an import's existing item) before any reload.
                    ...(errorDetails ? { error_details: errorDetails } : {}),
                }
                : action, scope);
        // Backend: Update each action
        for (const actionId of actionIds) {
            // One whose result is still unrecorded (e.g. its undo failed) is
            // left to its acknowledgement, which records it as applied with
            // the result to retry the undo by. An error recorded first would
            // leave the server without that result.
            if (unrecorded.get(actionId)) continue;
            agentActionsService.updateAction(actionId, {
                status: 'error',
                error_message: errorMessage,
                error_details: errorDetails,
            }).catch((error) => {
                logger(`setAgentActionsToErrorAtom: failed to persist error status for action ${actionId}: ${error}`, 1);
            });
        }
    }
);

/**
 * Reject an agent action.
 * Updates both UI state and backend.
 */
export const rejectAgentActionAtom = atom(
    null,
    (get, set, actionId: string) => {
        // Frontend: Update UI state
        changeAgentActions(get, set, (action) => action.id === actionId
            ? { ...action, status: 'rejected' as ActionStatus, result_data: undefined, error_message: undefined }
            : action);
        // Backend: Update action state
        agentActionsService.updateAction(actionId, {
            status: 'rejected',
            clear_result_data: true,
            clear_error_message: true,
        }).catch((error) => {
            logger(`rejectAgentActionAtom: failed to persist state for action ${actionId}: ${error}`, 1);
        });
    }
);

/**
 * Undo an applied agent action.
 * Updates both UI state and backend.
 */
export const undoAgentActionAtom = atom(
    null,
    (get, set, actionId: string, scope?: ActionChangeScope) => {
        // Frontend: Update UI state
        changeAgentActions(get, set, (action) => {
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
        }, scope);
        // Undone before its result was recorded: the undo is all the server
        // needs to hear.
        unrecordedResults().forget([actionId]);
        // Backend: Update action state
        agentActionsService.updateAction(actionId, {
            status: 'undone',
            clear_result_data: true,
            clear_error_message: true,
            clear_error_details: true,
        }).catch((error) => {
            logger(`undoAgentActionAtom: failed to persist state for action ${actionId}: ${error}`, 1);
        });
    }
);

/**
 * Find an unapplied item-creating action (create_item or import_item) for an external reference.
 * Used to sync external-reference action buttons with pending item proposals.
 */
export const getPendingCreateItemActionBySourceIdAtom = atom(
    (get) => (sourceId: string): ItemCreatingAgentAction | null => {
        const actions = get(threadAgentActionsAtom);
        return actions.find(
            (action): action is ItemCreatingAgentAction =>
                isItemCreatingAgentAction(action) &&
                (action.status === 'pending' || action.status === 'undone' || action.status === 'error' || action.status === 'rejected') &&
                itemActionExternalId(action) === sourceId
        ) ?? null;
    }
);

/**
 * Clear all agent actions (e.g., when switching threads)
 */
export const clearAgentActionsAtom = atom(
    null,
    (_, set) => {
        set(threadAgentActionsAtom, []);
    }
);


// =============================================================================
// Deferred Tool Approval State
// =============================================================================

// Note: the run-blocking ask_user_question state (PendingQuestion,
// pendingQuestionsAtom, ...) lives in `./pendingQuestions.ts` — questions are
// deliberately NOT agent actions (no apply/undo/validate lifecycle).

/**
 * How many pending approvals a switch to full access would answer at once. A
 * number, so its readers re-render only when the count changes.
 */
export const pendingApprovalsCoveredByFullAccessCountAtom = atom(
    (get) => getPendingApprovalIdsCoveredByFullAccess(get(pendingApprovalsAtom).values()).length
);

/** Stands in for the count above on surfaces that show it only while awaiting. */
export const noPendingApprovalsCoveredCountAtom: Atom<number> = atom(() => 0);

/**
 * Check if there are any pending approvals.
 */
export const hasPendingApprovalsAtom = atom(
    (get) => get(pendingApprovalsAtom).size > 0
);

// Note: `pendingApprovalsAtom` means "a run is waiting on this decision".
// Do not rebuild entries from stored pending actions — an action left pending
// by a timeout has no waiter, so a re-added entry would show an "awaiting
// approval" card whose Approve button sends into the void. Such actions are
// applied locally through the `status === 'pending'` controls instead, and
// `staleApprovalActionIdsAtom` marks approvals whose channel has closed. The
// one exception is the open parked run: its stored cards are restored by
// `syncParkedCardsAtom`, and an answer to one resumes that run.
