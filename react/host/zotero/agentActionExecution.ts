import { atom, type Getter } from 'jotai';
import type { MergeItemsChoices } from '@beaver/agent-core/protocol/duplicates';
import { externalReferenceItemMappingAtom, externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import type { AgentAction } from '../../agents/agentActions';
import { mergeItemsChoicesAtom } from '../../atoms/mergeItemsChoices';
import { getSessionPort } from '../../../src/services/agentRuns/runSession';
import type { SessionPort } from '../../../src/services/agentRuns/sessionPort';
import { agentActionsInProgressAtom, threadAgentActionsAtom } from '../../../src/services/agentRuns/chatAgentActions';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import {
    sessionApplyAgentActionsAtom,
    sessionLinkExistingItemAtom,
    sessionRefreshMergeProposalsAtom,
    sessionRejectAgentActionsAtom,
    sessionUndoAgentActionsAtom,
    type ActionWindowInputs,
    type ApplyAgentActionsResult,
    type RefreshMergeProposalsResult,
    type UndoAgentActionsResult,
} from '../../../src/services/agentRuns/agentActionOperations';
import { sessionStoreOf } from '../../runtime/runSessionStore';
import { tryGetWindowRuntime } from '../../runtime/windowRuntime';
import { captureImportTarget } from '../../utils/importItemActions';
import { isStaleMergeProposal } from './components/mergeItemsErrors';

export type {
    AgentActionFailure,
    ApplyAgentActionsResult,
    RefreshMergeProposalsResult,
    UndoAgentActionsResult,
} from '../../../src/services/agentRuns/agentActionOperations';
export { getThreadIdForRun } from '../../../src/services/agentRuns/chatAgentActions';

/**
 * Apply / undo / reject for stored agent actions, as write atoms so any
 * surface can drive them: the in-stream card, and anything that only has the
 * action records themselves.
 *
 * Each one is an operation of the run session of the chat the window shows at
 * the click (`agentActionOperations.ts`): the window adds what only it knows
 * and leaves the rest to the session, which goes on with it if the window
 * shows another chat or closes meanwhile. `chat` names that session for an
 * operation that is one of several started by one click.
 */

/**
 * Action ids an operation is writing, in this window or another one: the
 * session's (`agentActionsInProgressAtom`), as this window shows them.
 *
 * A terminal run's pending action is offered by every surface that can reach it —
 * the in-stream card and the changes card both show Apply, and so does every
 * window that shows the chat — and an action stays `pending` until its write
 * finishes and the ack lands. Surfaces read this to disable their controls, and
 * the session skips an action an operation already holds, so a second click
 * never duplicates the mutation, and a reject never lands on an action whose
 * write is still running.
 */
export const inFlightAgentActionIdsAtom = agentActionsInProgressAtom;

/**
 * Whether an operation left `actionId` because another one is writing it,
 * rather than because it is settled already. A group that writes its actions
 * in order (the edits of one note) stops there: the ones after it depend on it.
 */
export function isWrittenElsewhere(result: { inProgress?: string[] }, actionId: string): boolean {
    return !!result.inProgress?.includes(actionId);
}

/** The session of the chat this window shows: operations started now go to it. */
export function chatAtClick(): SessionPort {
    return getSessionPort();
}

const isNoteAction = (actionType: string) =>
    actionType === 'edit_note' || actionType === 'edit_note_batch' || actionType === 'create_note';

/** The reviewed merge choices of `actions`, by id. */
function mergeChoicesOf(choices: Record<string, MergeItemsChoices>, actions: AgentAction[]): Record<string, MergeItemsChoices> {
    return Object.fromEntries(actions.flatMap((action) => (choices[action.id] ? [[action.id, choices[action.id]]] : [])));
}

const isItemAction = (actionType: string) =>
    actionType === 'import_item' || actionType === 'create_item' || actionType === 'create_items';

/**
 * What this window adds to an operation on `actions`: to an apply, the
 * reviewed merge choices and an item's target; to both, a note's citation
 * mappings. The session closes the note previews of the actions it takes,
 * in every window.
 */
async function windowInputs(get: Getter, actions: AgentAction[], apply: boolean): Promise<ActionWindowInputs> {
    const actionType = actions[0]?.action_type ?? '';
    return {
        ...(apply ? { mergeChoices: mergeChoicesOf(get(mergeItemsChoicesAtom), actions) } : {}),
        ...(apply && isItemAction(actionType) ? { importTarget: await captureImportTarget() } : {}),
        ...(isNoteAction(actionType) ? {
            references: {
                externalRefs: get(externalReferenceMappingAtom),
                externalItemMapping: get(externalReferenceItemMappingAtom),
            },
        } : {}),
    };
}

/**
 * Apply a tool call's actions. Single-action types apply `actions[0]`; only
 * create_item and import_item are batches. `skipStaleCheck` is the user's
 * "Apply anyway" for a proposal the library has moved away from.
 */
export const applyAgentActionsAtom = atom(
    null,
    async (
        get,
        _set,
        { actions, runId, skipStaleCheck = false, chat }: { actions: AgentAction[]; runId: string; skipStaleCheck?: boolean; chat?: SessionPort },
    ): Promise<ApplyAgentActionsResult> => {
        if (actions.length === 0) return { applied: [], failed: [] };
        const port = chat ?? getSessionPort();
        const inputs = await windowInputs(get, actions, true);
        return sessionStoreOf(port).set(sessionApplyAgentActionsAtom, { actions, runId, skipStaleCheck, ...inputs });
    },
);

/**
 * Undo a tool call's actions. Single-action types undo `actions[0]`; only
 * create_item and import_item are batches.
 */
export const undoAgentActionsAtom = atom(
    null,
    async (get, _set, { actions, chat }: { actions: AgentAction[]; chat?: SessionPort }): Promise<UndoAgentActionsResult> => {
        if (actions.length === 0) return { undone: [], failed: [] };
        const port = chat ?? getSessionPort();
        const inputs = await windowInputs(get, actions, false);
        return sessionStoreOf(port).set(sessionUndoAgentActionsAtom, { actions, ...inputs });
    },
);

/**
 * Reject the given agent actions, skipping any whose write is already running.
 * The session closes a note preview of a rejected edit in every window.
 */
export const rejectAgentActionsAtom = atom(
    null,
    (_get, _set, { actions }: { actions: AgentAction[] }): void => {
        void sessionStoreOf(getSessionPort()).set(sessionRejectAgentActionsAtom, actions);
    },
);

/**
 * Record a pending create_item as applied by an item already in the library
 * (`sessionLinkExistingItemAtom`). Resolves to whether it was recorded.
 */
export const linkExistingItemAtom = atom(
    null,
    (_get, _set, input: { action: AgentAction; runId: string; item: ZoteroItemReference }): Promise<boolean> =>
        sessionStoreOf(getSessionPort()).set(sessionLinkExistingItemAtom, input),
);

/** Action `actionId` as the session of `chat` holds it now, e.g. with the result an apply recorded. */
export function actionInSession(chat: SessionPort, actionId: string): AgentAction | undefined {
    return (sessionStoreOf(chat).get(threadAgentActionsAtom) as AgentAction[]).find((action) => action.id === actionId);
}

/**
 * Select the item that action `actionId` of `chat` created, once applied, in
 * the library view of this window's context.
 */
export async function selectAppliedItem(chat: SessionPort, actionId: string): Promise<void> {
    const result = actionInSession(chat, actionId)?.result_data;
    if (!result?.zotero_key) return;
    const item = await Zotero.Items.getByLibraryAndKeyAsync(result.library_id, result.zotero_key);
    const contextWindow = tryGetWindowRuntime()?.contextWindow;
    if (item && contextWindow && !contextWindow.closed) contextWindow.ZoteroPane?.selectItem(item.id);
}

/**
 * Propose stale merges again: the same members and reviewed choices, with the
 * current preview and snapshot, so the user reviews what is in the library now
 * before applying (`sessionRefreshMergeProposalsAtom`).
 */
export const refreshMergeProposalsAtom = atom(
    null,
    async (get, _set, { actions }: { actions: AgentAction[] }): Promise<RefreshMergeProposalsResult> => {
        const stale = actions.filter(isStaleMergeProposal);
        return sessionStoreOf(getSessionPort()).set(sessionRefreshMergeProposalsAtom, {
            actions: stale,
            mergeChoices: mergeChoicesOf(get(mergeItemsChoicesAtom), stale),
        });
    },
);
