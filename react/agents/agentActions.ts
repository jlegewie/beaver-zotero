import { atom, type Atom } from 'jotai';
import { selectAtom } from 'jotai/utils';
import { isLibraryReferencePortable, resolveItemReference, resolveLibraryRef } from '../../src/utils/libraryIdentity';
import { checkLibraryExcluded } from '../../src/services/agentDataProvider/utils';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { unrecordedResults } from '../../src/services/agentRuns/unrecordedResults';
import { threadAgentActionsAtom } from '../../src/services/agentRuns/chatAgentActions';
import type { PendingApproval } from '@beaver/agent-core/run-state/pendingApprovals';
import {
    AgentAction,
    isItemCreatingAgentAction,
    itemActionExternalId,
    type ItemCreatingAgentAction,
    isCreateAnnotationsAgentAction,
    isEditAnnotationsAgentAction,
    isAnnotationAgentAction,
    hasAppliedZoteroItem,
    hasAppliedBulkAnnotations,
    getZoteroItemReferenceFromAgentAction,
} from '@beaver/agent-core/agents/agentActionTypes';
import { getPendingApprovalIdsCoveredByFullAccess } from '../../src/services/agentRuns/runApprovalPolicy';
import { pendingApprovalsAtom } from '../../src/services/agentRuns/pendingApprovals';
import { findPendingApprovalForToolcall } from '../components/agentRuns/editNoteShared';

export * from '@beaver/agent-core/agents/agentActionTypes';
// The approvals are run session state; window code reaches them here.
export {
    pendingApprovalsAtom,
    addPendingApprovalAtom,
    removePendingApprovalsAtom,
    removePendingApprovalAtom,
    clearAllPendingApprovalsAtom,
} from '../../src/services/agentRuns/pendingApprovals';
// The chat's agent actions are run session state too: the window renders its
// copy of them, and changes them through the session.
export {
    threadAgentActionsAtom,
    ackAgentActionsAtom,
    setAgentActionsToErrorAtom,
    rejectAgentActionAtom,
    undoAgentActionAtom,
} from '../../src/services/agentRuns/chatAgentActions';
export { withoutActionsAppliedElsewhereAtom } from '../../src/services/agentRuns/agentActionOperations';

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
// Kept write results
// =============================================================================

/**
 * Re-send kept results now, including ones given up on. For after a
 * successful load of the thread, which says the backend can be reached; a
 * load that stages its writes sets this with the rest at commit.
 */
export const resumeUnrecordedResultsAtom = atom(null, () => {
    unrecordedResults().resume();
});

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
