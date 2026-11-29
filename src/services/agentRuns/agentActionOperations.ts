/**
 * Apply, Undo, Reject and a merge refresh of a chat's agent actions, as
 * operations of its run session.
 *
 * A window asks for one by name, with data (`sessionAction`), on the session
 * of the chat it showed at the click; the operation runs here, in the plugin
 * realm, and changes the session's copy of the actions, which every window
 * that shows the chat renders. It holds the ids of the actions it works on
 * (`claimAgentActions`) until it ends, so no second operation starts on them
 * and every window shows them in progress. A window that closes while its
 * operation runs takes nothing of it along: a write that has started settles
 * and is recorded, and one still waiting in the library queue is cancelled
 * with the window (its owner), leaving the action as it was.
 *
 * What only the window knows is passed in with the request (merge choices,
 * an item's target, the citation mappings of a note), and the one dialog an
 * undo may ask (overwrite fields the user changed since) shows in the window
 * that pressed Undo (`RunHost.confirmOverwrite`). The older per-annotation
 * types are placed by a PDF reader, so the window that pressed Apply writes
 * them, when the operation asks it to (`RunHost.writeAnnotations`).
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { isUndoable, isUnconfirmedAction, itemActionExternalId, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { MergeItemsChoices } from '@beaver/agent-core/protocol/duplicates';
import type { ActionStatus } from '@beaver/agent-core/types/agentActions/base';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import type { CreateItemResultData } from '@beaver/agent-core/types/agentActions/items';
import { agentActionsService, type AckActionLink } from '@beaver/agent-core/transport/clients/agentActionsService';
import type { Getter, Setter } from 'jotai/vanilla';
import type { OperationContext } from '../agentDataProvider/operationContext';
import { checkLibraryExcluded } from '../agentDataProvider/utils';
import type { LibraryOperationMap, LibraryOperationName } from '../libraryOperations';
import type { MutationOptions } from '../libraryMutations';
import type { UndoResult } from '../manualActions/editMetadataActions';
import { refreshMergeProposal } from '../duplicates/merge';
import { withMergeChoices } from '../duplicates/mergeChoices';
import { isTransientNetworkError } from '../threads/isTransientNetworkError';
import { getUserFacingErrorMessage } from '../../utils/userFacingError';
import { resolveLibraryRef } from '../../utils/libraryIdentity';
import type { ExternalRefContext } from '../../utils/noteCitationExpand';
import { emitAttachmentResolved } from './attachmentResolvedEvent';
import {
    ACK_NOT_RECORDED,
    ackAgentActionsAtom,
    claimAgentActions,
    getThreadIdForRun,
    releaseAgentActions,
    rejectAgentActionAtom,
    showNotRecorded,
    setAgentActionsToErrorAtom,
    showActionStates,
    threadAgentActionsAtom,
    undoAgentActionAtom,
    updateAgentActions,
    type ActionState,
} from './chatAgentActions';
import { retryPendingRunIdAtom } from './runEngine';
import { sessionOf, type RunSession } from './runSession';
import { sessionAction } from './sessionActions';
import { ACK_TIMEOUT_MS, awaitsRecord, currentRunScope, unrecordedResults, type RunScope } from './unrecordedResults';
import { undoByOneOperation } from './undoAppliedActions';

export interface AgentActionFailure {
    actionId: string;
    error: string;
    errorDetails?: Record<string, any>;
}

export interface ApplyAgentActionsResult {
    applied: string[];
    failed: AgentActionFailure[];
    /** Set only when the operation threw as a whole, not per action. */
    fatalError?: string;
    /** Left alone: another operation is writing them. */
    inProgress?: string[];
}

export interface UndoAgentActionsResult {
    undone: string[];
    failed: AgentActionFailure[];
    /** Left alone: another operation is writing them. */
    inProgress?: string[];
}

export interface RefreshMergeProposalsResult {
    refreshed: string[];
    failed: AgentActionFailure[];
}

/** What the window that starts an operation knows, and the session does not. */
export interface ActionWindowInputs {
    /** The merge choices the user reviewed there, by action id. */
    mergeChoices?: Record<string, MergeItemsChoices>;
    /** Where an import that names no library goes: the library and collection shown there. */
    importTarget?: { libraryId: number; collectionId: number | null };
    /** Its external-reference mappings, for the citations a note write renders. */
    references?: Pick<ExternalRefContext, 'externalRefs' | 'externalItemMapping'>;
}

export interface ApplyAgentActionsInput extends ActionWindowInputs {
    actions: AgentAction[];
    runId: string;
    /** The user's "Apply anyway" for a proposal the library has moved away from. */
    skipStaleCheck?: boolean;
}

export interface UndoAgentActionsInput extends ActionWindowInputs {
    actions: AgentAction[];
}

/**
 * Dispatch on the action type, not the tool name. Three tool names differ from
 * the action type they store, and callers may hold either.
 */
function normalizeActionType(actionType: string): string {
    if (actionType === 'create_items') return 'create_item';
    if (actionType === 'edit_item') return 'edit_metadata';
    // A deletion is an edit_annotations action with proposed_data.operation
    // 'delete'; both route to the same executor.
    if (actionType === 'delete_annotations') return 'edit_annotations';
    return actionType;
}

const isNoteEdit = (actionType: string) => actionType === 'edit_note' || actionType === 'edit_note_batch';

/** How one operation reaches the library and the windows. */
interface OperationScope {
    session: RunSession;
    get: Getter;
    set: Setter;
    /** The window that started the operation, while it is open. */
    windowId: string | null;
    inputs: ActionWindowInputs;
    /** The context of a note write: the chat's thread (or `threadId`) and the window's citation mappings. */
    noteContext(threadId?: string): OperationContext;
    /** Whether the account the operation started under is still signed in. */
    sameAccount(): boolean;
    /** The account and searchable libraries as the operation started: its writes were gated by them. */
    runScope: RunScope;
    run<K extends LibraryOperationName>(name: K, args: Parameters<LibraryOperationMap[K]>): ReturnType<LibraryOperationMap[K]>;
}

/**
 * The scope of an operation that starts now. Its library writes are owned by
 * the window that asked for it, as that window's own writes are: they queue
 * behind other writes, a write still queued when the window closes is
 * cancelled, and none runs once the account changed.
 */
function operationScope(get: Getter, set: Setter, inputs: ActionWindowInputs): OperationScope {
    const session = sessionOf(get);
    const windowId = session.hooks?.commandWindow() ?? null;
    const generation = Zotero.Beaver?.account?.getGeneration();
    const current = () => generation === Zotero.Beaver?.account?.getGeneration();
    const mutation: MutationOptions = {
        owner: windowId ?? undefined,
        assertCurrent: () => {
            if (!current()) throw Object.assign(new Error('Account changed'), { code: 'account_changed' });
        },
    };
    return {
        session,
        get,
        set,
        windowId,
        inputs,
        noteContext: (threadId) => ({
            threadId: threadId ?? get(currentThreadIdAtom),
            externalRefs: { ...(inputs.references?.externalRefs ?? {}) },
            externalItemMapping: { ...(inputs.references?.externalItemMapping ?? {}) },
        }),
        run: (name, args) => Zotero.Beaver.libraryOperations.run(name, args, mutation),
        sameAccount: current,
        runScope: currentRunScope(),
    };
}

/**
 * Whether `error` ended the operation with nothing to record: the window that
 * started it closed before its write ran, or the account changed before its
 * write ran or before its result was sent (the transport refuses a request
 * across an account change). Nothing more is sent for the actions.
 */
function stoppedQuietly(error: any): boolean {
    return error?.code === 'operation_cancelled' || error?.code === 'account_changed' || error?.code === 'ACCOUNT_CHANGED';
}

/** Whether the session takes no more operations: it ended, or the instance shuts down. */
function closed(session: RunSession): boolean {
    return session.ended || session.clientShutDown;
}

function toFailures(actions: AgentAction[], error: string, errorDetails?: Record<string, any>): AgentActionFailure[] {
    return actions.map((action) => ({ actionId: action.id, error, errorDetails }));
}

/**
 * Report an action type this executor cannot handle.
 *
 * Reported as per-action failures rather than an empty success, so a caller that
 * hands over a wider set of actions than the in-stream card can tell "applied
 * nothing" from "nothing to apply". The action records are left alone: nothing
 * was attempted, so nothing failed in Zotero, and an apply's `fatalError` stays unset.
 */
function unsupportedActionTypeFailures(actions: AgentAction[], actionType: string, operation: 'apply' | 'undo'): AgentActionFailure[] {
    const message = `No ${operation} executor for action type '${actionType}'`;
    logger(`agentActionOperations: ${message}`, 1);
    return toFailures(actions, message);
}

/**
 * Whether the server's record of an action holds a change of its own in the
 * library, which a new apply must not replace. Mirrors the server's
 * `only_unapplied` guard, which also lets an unconfirmed action through.
 */
function hasLiveResult(action: AgentAction | ActionState): boolean {
    return isUndoable(action) && !isUnconfirmedAction(action);
}

/**
 * Record an apply's results on the server (`ackAgentActionsAtom`) and return
 * the ids recorded.
 *
 * The write is in Zotero by now. When the request gets no answer from the
 * server or one that says it could not take it now (a network failure, the
 * deadline passing, a server error, a rate limit: `isTransientNetworkError`;
 * an answer that recorded nothing: `ACK_NOT_RECORDED`), or is not sent
 * because the account changed, the results go to the instance's kept results
 * (`UnrecordedResults`), which show them applied with Undo, store them across
 * a restart and send them until the server has them, under its own rule for
 * account and library scope. Only when every action still waited for its
 * record as the request went out: the server records a kept result only then,
 * so a re-apply of an undone, rejected or failed action fails as before; one
 * the server answered without recording shows its result as not recorded
 * (`showNotRecorded`), to undo rather than apply again; so does one the
 * server reports an error for. `notRecorded` replaces that for a caller that
 * wrote nothing.
 */
async function acknowledgeApply(
    scope: OperationScope,
    runId: string,
    threadId: string | undefined,
    links: AckActionLink[],
    notRecorded: (links: AckActionLink[]) => void = (unrecorded) => void showNotRecorded(scope.get, scope.set, unrecorded),
): Promise<string[]> {
    const { get, set } = scope;
    const ids = links.map((link) => link.action_id);
    const shown = new Map(get(threadAgentActionsAtom).map((action) => [action.id, action]));
    const awaiting = ids.every((id) => !!shown.get(id) && awaitsRecord(shown.get(id)!));
    // Never under another account's credentials, or none: checked now and
    // again right before the request is dispatched.
    const assertSameAccount = () => {
        if (!scope.sameAccount()) throw Object.assign(new Error('Account changed'), { code: 'account_changed' });
    };
    try {
        assertSameAccount();
        const answer = await set(ackAgentActionsAtom, runId, links, { timeoutMs: ACK_TIMEOUT_MS, assertDispatch: assertSameAccount });
        if (answer.notRecorded.length > 0) notRecorded(answer.notRecorded);
        return answer.recorded;
    } catch (error: any) {
        const unanswered = isTransientNetworkError(error) || error?.code === ACK_NOT_RECORDED;
        if (!awaiting && error?.code === ACK_NOT_RECORDED) {
            // The server will not record it from the kept results either.
            notRecorded(links);
            return [];
        }
        if (!awaiting || !(unanswered || stoppedQuietly(error))) throw error;
        const kept = unrecordedResults();
        // Kept before `record` first waits; it then shows and sends them.
        void kept.record({
            runId,
            actions: links.map((link) => ({ actionId: link.action_id, resultData: link.result_data })),
        }, scope.runScope, threadId ?? null).catch((recordError) => {
            logger(`agentActionOperations: keeping the results of run ${runId} failed: ${recordError}`, 1);
        });
        if (stoppedQuietly(error)) {
            logger(`agentActionOperations: wrote ${ids.length} action(s) of run ${runId}, but the account changed before the result was sent; kept only while that account is the one followed`, 1);
            throw error;
        }
        if (!ids.every((id) => kept.get(id))) throw error;
        logger(`agentActionOperations: the server did not answer for ${ids.length} applied action(s) of run ${runId}; kept until it records them`, 1);
        return ids;
    }
}

/** Hands the operation a status update it sent to the server (`withClaimed`). */
type Persist = (update: Promise<unknown>) => void;

/**
 * Run `operation` on the actions of `actions` no other operation holds,
 * holding them until it ends and the status updates it sent (`persist`)
 * have reached the server: an operation that starts next reads the server's
 * record of them. `none` is the result when another operation holds them
 * all, or the session takes no more operations. An action the session no
 * longer has (a retry removed its run while the request was on its way) is
 * left out.
 *
 * A note preview opened for one of the actions it takes closes in every
 * window that shows the chat, as the operation starts: it shows a proposal
 * that is being applied, undone or rejected. A preview of other edits stays;
 * a write to a note still closes every preview of that note first.
 *
 * None starts while a retry of the chat commits (`retryPendingRunIdAtom`):
 * the retry may be removing the action's run, after it read which of the
 * removed actions to undo. A retry, in turn, does not start on runs with an
 * action held here (`retryRemovesActionInProgress`).
 */
async function withClaimed<R>(
    get: Getter,
    set: Setter,
    actions: AgentAction[],
    none: (inProgress: string[]) => R,
    operation: (claimed: AgentAction[], persist: Persist) => Promise<R>,
): Promise<R> {
    const session = sessionOf(get);
    const retrying = !!get(retryPendingRunIdAtom);
    const held = new Set(get(threadAgentActionsAtom).map((action) => action.id));
    const ids = actions.map((action) => action.id).filter((id) => held.has(id));
    const granted = closed(session) || retrying ? [] : claimAgentActions(get, set, ids);
    if (granted.length === 0) {
        logger(retrying
            ? 'agentActionOperations: skipped, a retry of the chat is removing runs'
            : 'agentActionOperations: skipped, another operation is already writing these actions, or the chat no longer has them', 1);
        return none(ids);
    }
    session.host.dismissDiffPreview(granted);
    const updates: Promise<unknown>[] = [];
    try {
        return await operation(actions.filter((action) => granted.includes(action.id)), (update) => updates.push(update));
    } finally {
        await Promise.allSettled(updates);
        releaseAgentActions(get, set, granted);
    }
}

// =============================================================================
// What the server has now
// =============================================================================

/**
 * The server's current record of the actions of `runIds`, by action id. A run
 * that could not be read adds nothing: its actions are written as the chat
 * has them, and the server's own guard keeps its record intact.
 */
async function serverRecords(runIds: string[]): Promise<Map<string, ActionState>> {
    const records = new Map<string, ActionState>();
    await Promise.all([...new Set(runIds)].map(async (runId) => {
        try {
            for (const record of await agentActionsService.getActionsForRun(runId)) {
                records.set(String(record.id), { ...record, action_id: String(record.id), status: record.status as ActionStatus });
            }
        } catch (error) {
            logger(`agentActionOperations: could not read run ${runId}: ${error}`, 1);
        }
    }));
    return records;
}

/**
 * `actions` without those whose result the instance keeps (`unrecordedResults`):
 * Zotero applied them already, whatever copy of the action the window pressed.
 * They are shown applied.
 */
function withoutKept(get: Getter, set: Setter, actions: AgentAction[]): AgentAction[] {
    const results = unrecordedResults();
    const kept = actions.filter((action) => awaitsRecord(action) && !!results.get(action.id));
    if (kept.length === 0) return actions;
    for (const action of kept) logger(`agentActionOperations: action ${action.id} is applied in Zotero already; not applying it again`, 1);
    showActionStates(get, set, kept.map((action) => ({ action_id: action.id, status: 'applied', result_data: results.get(action.id)!.resultData })));
    return actions.filter((action) => !kept.includes(action));
}

/**
 * The actions of `runId` still free to apply, by the server's current record.
 * One applied elsewhere since the chat loaded it (another device) is left out
 * and shown the way the server has it, so applying from a stale view does not
 * write the change a second time. So is one whose result the instance keeps,
 * checked before the read and again after it, which a result kept meanwhile
 * may have overtaken.
 */
async function withoutActionsAppliedElsewhere(get: Getter, set: Setter, runId: string, actions: AgentAction[]): Promise<AgentAction[]> {
    actions = withoutKept(get, set, actions);
    if (actions.length === 0) return actions;
    const records = await serverRecords([runId]);
    const appliedElsewhere = actions.filter((action) => {
        const record = records.get(action.id);
        return !!record && hasLiveResult(record);
    });
    for (const action of appliedElsewhere) {
        const record = records.get(action.id)!;
        logger(`agentActionOperations: action ${action.id} is already ${record.status} on the server; not applying it again`, 1);
        // An imported reference also shows as in the library wherever it is
        // listed, so no other button offers to import it again.
        const externalId = itemActionExternalId(action);
        const result = record.result_data;
        if (externalId && typeof result?.zotero_key === 'string') {
            sessionOf(get).host.markExternalReferenceImported(set, externalId, {
                library_id: result.library_id,
                zotero_key: result.zotero_key,
                library_ref: result.library_ref,
            });
        }
    }
    showActionStates(get, set, appliedElsewhere.map((action) => records.get(action.id)!));
    return withoutKept(get, set, actions.filter((action) => !appliedElsewhere.includes(action)));
}

/**
 * The actions still to undo, by the server's current record. One the server
 * has without a live result (undone, rejected: changed on another device
 * since the chat read it) is left out and shown the way the server has it, so
 * a stale Undo does not undo the change again. One the server still has
 * waiting for its record (a result the instance keeps) is undone: Zotero has
 * the write.
 */
async function withoutActionsUndoneElsewhere(get: Getter, set: Setter, actions: AgentAction[]): Promise<AgentAction[]> {
    const records = await serverRecords(actions.map((action) => action.run_id));
    const undoneElsewhere = actions.filter((action) => {
        const record = records.get(action.id);
        return !!record && !awaitsRecord(record) && !hasLiveResult(record);
    });
    for (const action of undoneElsewhere) {
        logger(`agentActionOperations: action ${action.id} is ${records.get(action.id)!.status} on the server; not undoing it again`, 1);
    }
    showActionStates(get, set, undoneElsewhere.map((action) => records.get(action.id)!));
    return actions.filter((action) => !undoneElsewhere.includes(action));
}

// =============================================================================
// Apply
// =============================================================================

/**
 * Apply a tool call's actions. Single-action types apply `actions[0]`; only
 * create_item and import_item are batches. An action type with no executor
 * comes back as a per-action failure, never as an empty success.
 *
 * An action already applied elsewhere (another device) is not written again:
 * it is left out before the write and shown as the server has it, and the
 * acknowledgement never replaces a result the server already holds.
 */
export const sessionApplyAgentActionsAtom = sessionAction('applyAgentActions',
    async (get, set, { actions, runId, skipStaleCheck = false, ...inputs }: ApplyAgentActionsInput): Promise<ApplyAgentActionsResult> => {
        if (actions.length === 0) return { applied: [], failed: [] };
        // Resolved at the request, from the chat's own runs.
        const threadId = getThreadIdForRun(get, runId);
        const scope = operationScope(get, set, inputs);
        return withClaimed<ApplyAgentActionsResult>(get, set, actions, (inProgress) => ({ applied: [], failed: [], inProgress }), async (claimed, persist) => {
            // One the session has with a change in the library already (e.g.
            // linked to the user's item) is left alone, whatever copy the window pressed.
            const shown = new Map(get(threadAgentActionsAtom).map((action) => [action.id, action]));
            const free = claimed.filter((action) => !hasLiveResult(shown.get(action.id) ?? action));
            const current = await withoutActionsAppliedElsewhere(get, set, runId, free);
            if (current.length === 0) return { applied: [], failed: [] };
            return applyClaimed(scope, current, runId, threadId, skipStaleCheck, persist);
        });
    });

async function applyClaimed(
    scope: OperationScope,
    claimed: AgentAction[],
    runId: string,
    threadId: string | undefined,
    skipStaleCheck: boolean,
    persist: Persist,
): Promise<ApplyAgentActionsResult> {
    const { set, session, inputs } = scope;
    const applied: string[] = [];
    const failed: AgentActionFailure[] = [];
    let actions = claimed;
    // The actions a failure is recorded on: a batch leaves some alone.
    let attempted = claimed;
    const actionType = normalizeActionType(actions[0].action_type);
    try {
        // The reviewed merge choices replace the proposal the backend sent.
        // Folded in here, inside the try, an inconsistent record is reported
        // on the action card.
        actions = actions.map((candidate) => withMergeChoices(candidate, inputs.mergeChoices?.[candidate.id]));
        attempted = actions;
        const action = actions[0];
        if (isBatchType(actionType)) {
            // One with a change in the library (applied, or written but not
            // recorded), or unconfirmed (it may be), is left alone.
            const actionsToApply = actions.filter(
                (candidate) => !hasLiveResult(candidate) && !isUnconfirmedAction(candidate),
            );
            if (actionsToApply.length === 0) return { applied, failed };
            attempted = actionsToApply;

            const batchResult = await applyBatch(scope, actionType, actionsToApply, runId, threadId);
            if (batchResult.successes.length > 0) {
                // In the library now, recorded or not: every place that lists
                // the reference shows it there at once, so none offers to
                // import it again while the acknowledgement is out.
                for (const success of batchResult.successes) {
                    const externalId = itemActionExternalId(success.action);
                    if (externalId) {
                        session.host.markExternalReferenceImported(set, externalId, {
                            library_id: success.result.library_id,
                            zotero_key: success.result.zotero_key,
                            library_ref: success.result.library_ref,
                        });
                    }
                }
                const recorded = new Set(await acknowledgeApply(scope, runId, threadId, batchResult.successes.map((success) => ({
                    action_id: success.action.id,
                    result_data: success.result,
                }))));
                logger(`agentActionOperations: Applied ${batchResult.successes.length} ${actionType} actions`, 1);
                applied.push(...batchResult.successes.map((success) => success.action.id).filter((id) => recorded.has(id)));
            }

            for (const failure of batchResult.failures) {
                persist(set(setAgentActionsToErrorAtom, [failure.action.id], failure.error, failure.errorDetails));
                failed.push({ actionId: failure.action.id, error: failure.error, errorDetails: failure.errorDetails });
                // An import that found its work in the library shows it there wherever it is listed.
                const existing = failure.errorDetails?.existing_item as ZoteroItemReference | undefined;
                const externalId = itemActionExternalId(failure.action);
                if (failure.errorDetails?.error_code === 'already_in_library' && existing?.zotero_key && externalId) {
                    session.host.markExternalReferenceImported(set, externalId, existing);
                }
            }
            if (batchResult.failures.length > 0) {
                logger(`agentActionOperations: Failed to apply ${batchResult.failures.length} ${actionType} actions`, 1);
            }
        } else {
            const result = await applyOne(scope, action, actionType, runId, threadId, skipStaleCheck);
            if (result === undefined) {
                return { applied, failed: unsupportedActionTypeFailures(actions, actionType, 'apply') };
            }
            applied.push(...await acknowledgeApply(scope, runId, threadId, [{ action_id: action.id, result_data: result }]));
            logger(`agentActionOperations: Applied ${actionType} action ${action.id}`, 1);
        }
    } catch (error: any) {
        const errorMessage = getUserFacingErrorMessage(error, 'Failed to apply action');
        if (stoppedQuietly(error)) {
            logger(`agentActionOperations: apply stopped, nothing recorded: ${errorMessage}`, 1);
            return { applied: [], failed: toFailures(attempted, errorMessage) };
        }
        const stackTrace = error?.stack || '';
        logger(`agentActionOperations: Failed to apply actions: ${errorMessage}\nStack trace:\n${stackTrace}`, 1);
        const errorDetails = {
            // A merge reports what changed since its proposal, by name only.
            ...(error?.name === 'DuplicateError' && error.details ? error.details : {}),
            stack_trace: stackTrace,
            error_name: error?.name,
            ...(error?.code ? { error_code: error.code } : {}),
        };
        persist(set(setAgentActionsToErrorAtom, attempted.map((candidate) => candidate.id), errorMessage, errorDetails));
        return { applied: [], failed: toFailures(attempted, errorMessage, errorDetails), fatalError: errorMessage };
    }

    return { applied, failed };
}

/** The action types applied as a batch of actions, each on its own. */
function isBatchType(actionType: string): boolean {
    return actionType === 'create_item' || actionType === 'import_item' || isReaderAnnotationType(actionType);
}

/** The older per-annotation types, whose position only the PDF reader can place. */
function isReaderAnnotationType(actionType: string): boolean {
    return actionType === 'highlight_annotation' || actionType === 'note_annotation';
}

interface BatchApplyResult {
    successes: Array<{ action: AgentAction; result: any }>;
    failures: Array<{ action: AgentAction; error: string; errorDetails?: Record<string, any> }>;
}

/**
 * Apply the actions of a batch type. An item names its library or goes to
 * the one shown in the window that pressed Apply (`importTarget`).
 */
async function applyBatch(
    scope: OperationScope,
    actionType: string,
    actions: AgentAction[],
    runId: string,
    threadId: string | undefined,
): Promise<BatchApplyResult> {
    const { session, run, inputs } = scope;
    if (isReaderAnnotationType(actionType)) return writeInReader(scope, actions);
    const options = {
        runId,
        threadId,
        ...inputs.importTarget,
        onAttachmentResolved: (payload: Parameters<typeof emitAttachmentResolved>[1]) => {
            if (!session.ended && scope.sameAccount()) emitAttachmentResolved(session.agentService, payload);
        },
    };
    return actionType === 'import_item'
        ? run('executeImportItemActions', [actions, options])
        : run('executeCreateItemActions', [actions, options]);
}

/**
 * Create annotations of the older per-annotation types. The PDF reader places
 * them, so the window that pressed Apply writes them in its reader
 * (`RunHost.writeAnnotations`); the operation holds the actions meanwhile and
 * records what was written, as for any other type. Nothing is written once
 * the account changed, nor in a library excluded from Beaver, and nothing is
 * recorded once that window is gone.
 */
async function writeInReader(scope: OperationScope, actions: AgentAction[]): Promise<BatchApplyResult> {
    if (!scope.sameAccount()) throw Object.assign(new Error('Account changed'), { code: 'account_changed' });
    const failures: BatchApplyResult['failures'] = [];
    const allowed = actions.filter((action) => {
        const libraryId = resolveLibraryRef(action.proposed_data ?? {});
        const excluded = libraryId != null ? checkLibraryExcluded(libraryId) : null;
        if (excluded) failures.push({ action, error: excluded.message, errorDetails: { error_code: 'library_excluded' } });
        return !excluded;
    });
    if (allowed.length === 0) return { successes: [], failures };
    const written = await scope.session.host.writeAnnotations(scope.windowId, allowed);
    if (!written) throw Object.assign(new Error('The window closed before the annotations were written'), { code: 'operation_cancelled' });
    const byId = new Map(allowed.map((action) => [action.id, action]));
    return {
        successes: written.successes.flatMap(({ actionId, result }) => (byId.has(actionId) ? [{ action: byId.get(actionId)!, result }] : [])),
        failures: [
            ...failures,
            ...written.failures.flatMap(({ actionId, error, errorDetails }) => (byId.has(actionId) ? [{ action: byId.get(actionId)!, error, errorDetails }] : [])),
        ],
    };
}

/** Apply one action of a single-action type; undefined for a type with no executor. */
async function applyOne(
    scope: OperationScope,
    action: AgentAction,
    actionType: string,
    runId: string,
    threadId: string | undefined,
    skipStaleCheck: boolean,
): Promise<any> {
    const { run } = scope;
    switch (actionType) {
        case 'edit_metadata': return run('executeEditMetadataAction', [action, { skipStaleCheck }]);
        case 'edit_note': return run('executeEditNoteAction', [action, scope.noteContext(threadId), { skipStaleCheck }]);
        case 'edit_note_batch': return run('executeEditNoteBatchAction', [action, scope.noteContext(threadId), { skipStaleCheck }]);
        case 'create_collection': return run('executeCreateCollectionAction', [action]);
        case 'organize_items': return run('executeOrganizeItemsAction', [action]);
        case 'merge_items': return run('executeMergeItemsAction', [action]);
        case 'manage_tags': return run('executeManageTagsAction', [action, { skipStaleCheck }]);
        case 'manage_collections': return run('executeManageCollectionsAction', [action, { skipStaleCheck }]);
        case 'create_note': return run('executeCreateNoteAction', [action, runId, scope.noteContext(threadId)]);
        case 'create_highlight_annotations': return run('executeCreateHighlightAnnotationsAction', [action]);
        case 'create_note_annotations': return run('executeCreateNoteAnnotationsAction', [action]);
        case 'edit_annotations': return run('executeEditAnnotationsAction', [action, { skipStaleCheck }]);
        default: return undefined;
    }
}

/**
 * Record a pending create_item as applied by the item already in the library
 * that its card found for the reference: nothing is written, and the action
 * takes that item as its result. Resolves to whether it was recorded. An
 * import_item never adopts an existing item (its undo would erase the user's
 * own item), so only create_item is taken.
 */
export const sessionLinkExistingItemAtom = sessionAction('linkExistingItem',
    async (get, set, { action, runId, item }: { action: AgentAction; runId: string; item: ZoteroItemReference }): Promise<boolean> => {
        if (normalizeActionType(action.action_type) !== 'create_item') return false;
        const threadId = getThreadIdForRun(get, runId);
        const scope = operationScope(get, set, {});
        return withClaimed(get, set, [action], () => false, async (claimed) => {
            // Pending as the session has it now, not as the card saw it: a
            // rejection made meanwhile in another window stands.
            const stillPending = (candidate: AgentAction) =>
                get(threadAgentActionsAtom).find((shown) => shown.id === candidate.id)?.status === 'pending';
            const current = (await withoutActionsAppliedElsewhere(get, set, runId, claimed.filter(stillPending))).filter(stillPending);
            if (current.length === 0) return false;
            const externalId = itemActionExternalId(action);
            if (externalId) scope.session.host.markExternalReferenceImported(set, externalId, item);
            // The item's PDF is whatever it has already: no fetch is scheduled.
            const result: CreateItemResultData = {
                library_id: item.library_id,
                zotero_key: item.zotero_key,
                library_ref: item.library_ref,
                attachment_status: 'none',
            };
            try {
                // A link the server did not record stays applied here: it
                // points at the user's own item, so there is nothing to remove
                // and nothing to create again, and the server, which still has
                // it pending, has it linked again on the next load.
                const recorded = await acknowledgeApply(scope, runId, threadId, [{ action_id: action.id, result_data: result }], () => {});
                return recorded.length > 0;
            } catch (error) {
                logger(`agentActionOperations: recording action ${action.id} as the existing item ${item.library_id}-${item.zotero_key} failed: ${error}`, 1);
                return false;
            }
        });
    });

// =============================================================================
// Undo
// =============================================================================

/**
 * Undo a tool call's actions. Single-action types undo `actions[0]`; only
 * create_item and import_item are batches. An action type with no executor
 * comes back as a per-action failure, never as an empty success.
 */
export const sessionUndoAgentActionsAtom = sessionAction('undoAgentActions',
    async (get, set, { actions, ...inputs }: UndoAgentActionsInput): Promise<UndoAgentActionsResult> => {
        if (actions.length === 0) return { undone: [], failed: [] };
        const scope = operationScope(get, set, inputs);
        return withClaimed<UndoAgentActionsResult>(get, set, actions, (inProgress) => ({ undone: [], failed: [], inProgress }), async (claimed, persist) => {
            const current = await withoutActionsUndoneElsewhere(get, set, claimed);
            if (current.length === 0) return { undone: [], failed: [] };
            return undoClaimed(scope, current, persist);
        });
    });

/**
 * Undo for the action types that can hit fields the user edited afterwards:
 * re-runs with forceRevert once the user confirms the overwrite in the window
 * that pressed Undo. With that window closed meanwhile, the fields are left
 * as the user has them.
 */
async function undoWithOverwriteConfirmation(
    scope: OperationScope,
    undo: (forceRevert: boolean) => Promise<UndoResult>,
    fieldLabel: string,
): Promise<UndoResult> {
    let result = await undo(false);
    if (result.needsConfirmation && result.manuallyModified.length > 0) {
        if (scope.session.host.confirmOverwrite(scope.windowId, result.manuallyModified)) {
            result = await undo(true);
            logger(`agentActionOperations: Force-reverted ${result.fieldsReverted} ${fieldLabel} after user confirmation`, 1);
        } else {
            logger(`agentActionOperations: User declined to overwrite ${result.manuallyModified.length} manually modified ${fieldLabel}`, 1);
        }
    }
    if (result.alreadyReverted.length > 0) {
        logger(`agentActionOperations: ${fieldLabel} already at original value: ${result.alreadyReverted.join(', ')}`, 1);
    }
    return result;
}

async function undoClaimed(scope: OperationScope, actions: AgentAction[], persist: Persist): Promise<UndoAgentActionsResult> {
    const { set, session, run } = scope;
    const undone: string[] = [];
    const failed: AgentActionFailure[] = [];
    const action = actions[0];
    const actionType = normalizeActionType(action.action_type);
    try {
        if (actionType === 'create_item' || actionType === 'import_item') {
            // Includes the actions whose undo failed earlier: a retry of a
            // partially undone batch has nothing else left to work on.
            const actionsToUndo = actions.filter(isUndoable);
            if (actionsToUndo.length === 0) return { undone, failed };

            const batchResult = actionType === 'import_item'
                ? await run('undoImportItemActions', [actionsToUndo])
                : await run('undoCreateItemActions', [actionsToUndo]);
            for (const actionId of batchResult.successes) {
                persist(set(undoAgentActionAtom, actionId));
                undone.push(actionId);
                const undoneAction = actionsToUndo.find((candidate) => candidate.id === actionId);
                const externalId = undoneAction ? itemActionExternalId(undoneAction) : undefined;
                if (externalId) session.host.markExternalReferenceDeleted(set, externalId);
            }
            for (const failure of batchResult.failures) {
                persist(set(setAgentActionsToErrorAtom, [failure.actionId], failure.error, failure.errorDetails));
                failed.push({ actionId: failure.actionId, error: failure.error, errorDetails: failure.errorDetails });
            }
            logger(`agentActionOperations: Undone ${batchResult.successes.length} ${actionType} actions`, 1);
            if (batchResult.failures.length > 0) {
                logger(`agentActionOperations: Failed to undo ${batchResult.failures.length} ${actionType} actions`, 1);
            }
        } else if (actionType === 'edit_metadata' || actionType === 'edit_annotations') {
            const isMetadata = actionType === 'edit_metadata';
            const result = await undoWithOverwriteConfirmation(
                scope,
                (forceRevert) => isMetadata
                    ? run('undoEditMetadataAction', [action, forceRevert])
                    : run('undoEditAnnotationsAction', [action, forceRevert]),
                isMetadata ? 'fields' : 'annotation fields',
            );
            // Also reached when the user declined the overwrite: the fields
            // they kept are theirs, but the action is no longer applied.
            persist(set(undoAgentActionAtom, action.id));
            undone.push(action.id);
            logger(`agentActionOperations: Undone ${actionType} action ${action.id} (${result.fieldsReverted} fields reverted)`, 1);
        } else {
            if (!(await undoByOneOperation(action, run, () => scope.noteContext()))) {
                return { undone, failed: unsupportedActionTypeFailures(actions, actionType, 'undo') };
            }
            persist(set(undoAgentActionAtom, action.id));
            undone.push(action.id);
            logger(`agentActionOperations: Undone ${actionType} action ${action.id}`, 1);
        }
    } catch (error: any) {
        const errorMessage = getUserFacingErrorMessage(error, isNoteEdit(actionType) ? 'Failed to undo note edit' : 'Failed to undo action');
        if (stoppedQuietly(error)) {
            logger(`agentActionOperations: undo not attempted: ${errorMessage}`, 1);
            return { undone: [], failed: toFailures(actions, errorMessage) };
        }
        const stackTrace = error?.stack || '';
        logger(`agentActionOperations: Failed to undo actions: ${errorMessage}\nStack trace:\n${stackTrace}`, 1);
        const errorDetails = {
            stack_trace: stackTrace,
            error_name: error?.name,
            ...(error?.code ? { error_code: error.code } : {}),
        };
        const undoableActions = actions.filter(isUndoable);
        if (undoableActions.length > 0) {
            persist(set(setAgentActionsToErrorAtom, undoableActions.map((candidate) => candidate.id), errorMessage, errorDetails));
        }
        return { undone: [], failed: toFailures(actions, errorMessage, errorDetails) };
    }

    return { undone, failed };
}

// =============================================================================
// Reject and refresh
// =============================================================================

/**
 * Reject the given agent actions, skipping any another operation is writing.
 *
 * Rejecting mid-write cannot stop the write, and its acknowledgement would
 * overwrite the `rejected` status with `applied` — the rejection silently
 * lost while the change stayed in the library. Skipping leaves the action to
 * settle into its applied state, where Undo reverses it in one more click.
 */
export const sessionRejectAgentActionsAtom = sessionAction('rejectAgentActions', async (get, set, actions: AgentAction[]): Promise<void> => {
    await withClaimed(get, set, actions, () => undefined, async (claimed, persist) => {
        for (const action of claimed) persist(set(rejectAgentActionAtom, action.id));
    });
});

/**
 * Propose stale merges again: the same members and reviewed choices, with the
 * current preview and snapshot, so the user reviews what is in the library now
 * before applying. Each refreshed action returns to `pending` with its new
 * proposal.
 *
 * The refreshed proposal is held by the session only, since the server keeps
 * the proposal it stored. A reload shows the merge as stale again, and
 * Refresh works the same way from there. Applying records the result on the
 * server as usual, and undo reads only that result.
 */
export const sessionRefreshMergeProposalsAtom = sessionAction('refreshMergeProposals',
    async (get, set, { actions, mergeChoices }: { actions: AgentAction[]; mergeChoices?: Record<string, MergeItemsChoices> }): Promise<RefreshMergeProposalsResult> => {
        const refreshed: string[] = [];
        const failed: AgentActionFailure[] = [];
        if (actions.length === 0) return { refreshed, failed };
        return withClaimed<RefreshMergeProposalsResult>(get, set, actions, () => ({ refreshed, failed }), async (claimed, persist) => {
            for (const action of claimed) {
                try {
                    const reviewed = withMergeChoices(action, mergeChoices?.[action.id]);
                    const proposal = await refreshMergeProposal(reviewed.proposed_data as any);
                    updateAgentActions(get, set, [{
                        id: action.id,
                        status: 'pending',
                        proposed_data: proposal,
                        error_message: undefined,
                        error_details: undefined,
                    }]);
                    refreshed.push(action.id);
                } catch (error: any) {
                    const message = error?.message || 'Failed to refresh the merge';
                    const errorDetails = {
                        error_name: error?.name,
                        ...(error?.code ? { error_code: error.code } : {}),
                    };
                    logger(`agentActionOperations: Failed to refresh merge ${action.id}: ${message}`, 1);
                    persist(set(setAgentActionsToErrorAtom, [action.id], message, errorDetails));
                    failed.push({ actionId: action.id, error: message, errorDetails });
                }
            }
            return { refreshed, failed };
        });
    });
