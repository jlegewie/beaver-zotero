/**
 * Undoing the applied actions of runs a retry removes.
 *
 * The window that asked for the retry confirms the undo; the session then runs
 * the undos here, in the plugin realm, as library operations owned by the
 * session, so the window closing cancels those still queued.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import {
    type AgentAction,
    hasAppliedBulkAnnotations,
    hasAppliedZoteroItem,
    isAnnotationAgentAction,
    isCreateAnnotationsAgentAction,
    isCreateCollectionAgentAction,
    isCreateItemAgentAction,
    isCreateNoteAgentAction,
    isEditAnnotationsAgentAction,
    isEditMetadataAgentAction,
    isEditNoteAgentAction,
    isEditNoteBatchAgentAction,
    isImportItemAgentAction,
    isManageCollectionsAgentAction,
    isManageTagsAgentAction,
    isItemChangeAgentAction,
    isUndoable,
} from '@beaver/agent-core/agents/agentActionTypes';
import type { MergeItemsResultData } from '@beaver/agent-core/protocol/duplicates';
import { mergeBuildsOn } from '../duplicates/merge';
import type { OperationContext } from '../agentDataProvider/operationContext';
import type { LibraryOperationMap, LibraryOperationName } from '../libraryOperations';
import type { MutationOptions } from '../libraryMutations';

export interface UndoContext {
    /** Queue options of the undos: their owner and when they stop being current. */
    mutation: MutationOptions;
    /** Inputs of a note undo: the chat's thread and external-reference mappings. */
    noteContext(): OperationContext;
}

type RunOperation = <K extends LibraryOperationName>(name: K, args: Parameters<LibraryOperationMap[K]>) => ReturnType<LibraryOperationMap[K]>;

/**
 * Undo `action` if its type is undone by a single library operation that needs
 * no confirmation; returns false, undoing nothing, for any other type.
 */
export async function undoByOneOperation(action: AgentAction, run: RunOperation, noteContext: () => OperationContext): Promise<boolean> {
    if (isCreateAnnotationsAgentAction(action) || isAnnotationAgentAction(action)) await run('undoCreateAnnotationsAction', [action]);
    else if (isEditNoteAgentAction(action)) await run('undoEditNoteAction', [action, noteContext()]);
    else if (isEditNoteBatchAgentAction(action)) await run('undoEditNoteBatchAction', [action]);
    else if (isCreateCollectionAgentAction(action)) await run('undoCreateCollectionAction', [action]);
    else if (isItemChangeAgentAction(action)) await run('undoOrganizeItemsAction', [action]);
    else if (isManageTagsAgentAction(action)) await run('undoManageTagsAction', [action]);
    else if (isManageCollectionsAgentAction(action)) await run('undoManageCollectionsAction', [action]);
    else if (isCreateNoteAgentAction(action)) await run('undoCreateNoteAction', [action]);
    else if (action.action_type === 'merge_items') await run('undoMergeItemsAction', [action as Parameters<LibraryOperationMap['undoMergeItemsAction']>[0]]);
    else return false;
    return true;
}

/**
 * Whether a retry that removes `action`'s run undoes it: its change is in the
 * library (`isUndoable`, also an error that kept its result) and, for the
 * annotation types, its result names what it created.
 */
export function retryUndoes(action: AgentAction): boolean {
    if (!isUndoable(action)) return false;
    // Judged on the result alone: the status was checked above.
    const withResult = { ...action, status: 'applied' as const };
    if (isCreateAnnotationsAgentAction(action)) return hasAppliedBulkAnnotations(withResult);
    if (isAnnotationAgentAction(action)) return hasAppliedZoteroItem(withResult);
    return true;
}

/**
 * Hold a merge back until the merges that built on it are undone; the rest
 * keep their order. Merges of linked papers approved together run in approval
 * order, which their creation times do not show.
 */
function dependentMergesFirst(actions: AgentAction[]): AgentAction[] {
    const resultOf = (action: AgentAction) => action.result_data as MergeItemsResultData | undefined;
    const merges = actions.filter((action) => action.action_type === 'merge_items');
    const dependents = new Map(merges.map((merge) => [
        merge,
        merges.filter((other) => other !== merge && mergeBuildsOn(resultOf(other), resultOf(merge))),
    ]));
    const ordered: AgentAction[] = [];
    const waiting = new Set(actions);
    while (waiting.size) {
        const [first] = waiting;
        const next = [...waiting].find((action) => !dependents.get(action)?.some((other) => waiting.has(other))) ?? first;
        waiting.delete(next);
        ordered.push(next);
    }
    return ordered;
}

/**
 * Undo the changes of removed runs (`retryUndoes`) in reverse chronological order.
 *
 * A single ordered loop is required because actions have cross-type dependencies.
 * Undoing in reverse chronological order restores the original state.
 *
 * Per-action failures are logged and do not stop the loop.
 */
export async function undoAppliedActions(actions: AgentAction[], context: UndoContext): Promise<void> {
    const run: RunOperation = (name, args) => Zotero.Beaver.libraryOperations.run(name, args, context.mutation);

    // Keep each action's original array position as the tiebreaker for
    // chronological ordering.
    const indexed = actions
        .map((action, index) => ({ action, index }))
        .filter(({ action }) => retryUndoes(action));

    // Sort reverse-chronologically by `created_at`, falling back to array
    // position (which reflects insertion order in the chat's actions).
    indexed.sort((a, b) => {
        const ta = a.action.created_at ? Date.parse(a.action.created_at) : NaN;
        const tb = b.action.created_at ? Date.parse(b.action.created_at) : NaN;
        if (!Number.isNaN(ta) && !Number.isNaN(tb) && ta !== tb) return tb - ta;
        return b.index - a.index;
    });

    for (const action of dependentMergesFirst(indexed.map((entry) => entry.action))) {
        try {
            if (await undoByOneOperation(action, run, context.noteContext)) continue;
            if (isEditAnnotationsAgentAction(action)) {
                // Preserve fields the user manually modified after apply, as
                // the other edit-action retry paths do.
                await run('undoEditAnnotationsAction', [action, false]);
            } else if (isEditMetadataAgentAction(action)) {
                // false = preserve fields the user manually modified after apply
                await run('undoEditMetadataAction', [action, false]);
            } else if (isCreateItemAgentAction(action)) {
                await run('undoCreateItemAction', [action]);
            } else if (isImportItemAgentAction(action)) {
                await run('undoImportItemAction', [action]);
            }
        } catch (error) {
            logger(`undoAppliedActions: Failed to undo action ${action.id} (${action.action_type}): ${error}`, 1);
        }
    }
}
