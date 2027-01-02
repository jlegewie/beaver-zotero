/**
 * Apply, Undo, Reject and merge refresh of a chat's agent actions, run in the
 * plugin realm as named operations of the chat's run session.
 *
 * A window starts one with data (`sessionAction`). The operation updates the
 * session's copy of the actions, which every window showing the chat renders,
 * and claims the action ids (`claimAgentActions`) until it ends, so no second
 * operation starts on them. If the starting window closes, a write already
 * running settles and is recorded; a write still queued is cancelled with the
 * window, its owner.
 *
 * Window-only data comes with the request (`ActionWindowInputs`). The undo
 * overwrite dialog shows in the window that pressed Undo
 * (`RunHost.confirmOverwrite`). The PDF reader of the window that pressed
 * Apply writes the older per-annotation types (`RunHost.writeAnnotations`).
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { ACK_NOT_RECORDED, isImportActionType, isItemCreatingAgentAction, isLinkedCreateItemResult, isUndoable, isUnconfirmedAction, itemActionExternalId, toAgentAction, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import type { MergeItemsChoices, MergeItemsResultData } from '@beaver/agent-core/protocol/duplicates';
import type { ActionStatus } from '@beaver/agent-core/types/agentActions/base';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import type { CreateItemResultData } from '@beaver/agent-core/types/agentActions/items';
import { agentActionsService, type AckActionLink } from '@beaver/agent-core/transport/clients/agentActionsService';
import type { Getter, Setter } from 'jotai/vanilla';
import type { OperationContext } from '../agentDataProvider/operationContext';
import { checkLibraryExcluded } from '../agentDataProvider/utils';
import { excludedLibraryUserMessage } from '../../utils/libraryMessages';
import type { LibraryOperationMap, LibraryOperationName } from '../libraryOperations';
import type { MutationOptions } from '../libraryMutations';
import type { UndoResult } from '../manualActions/editMetadataActions';
import { mergeBuildsOn, refreshMergeProposal } from '../duplicates/merge';
import { withMergeChoices } from '../duplicates/mergeChoices';
import { isTransientNetworkError } from '../threads/isTransientNetworkError';
import { getUserFacingErrorMessage } from '../../utils/userFacingError';
import { resolveLibraryRef } from '../../utils/libraryIdentity';
import type { ExternalRefContext } from '../../utils/noteCitationExpand';
import { emitAttachmentResolved } from './attachmentResolvedEvent';
import {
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
import { ACK_TIMEOUT_MS, awaitsRecord, currentRunScope, mayLeaveComputer, unrecordedResults, type RunScope } from './unrecordedResults';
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

/** Data only the window that starts an operation has. */
export interface ActionWindowInputs {
    /** The merge choices the user reviewed, by action id. */
    mergeChoices?: Record<string, MergeItemsChoices>;
    /** Where an import that names no library goes: the library and collection the window shows. */
    importTarget?: { libraryId: number; collectionId: number | null };
    /** The window's external-reference mappings, for citations a note write renders. */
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

/** Map a tool name to the action type it stores; callers may hold either. */
function normalizeActionType(actionType: string): string {
    if (isImportActionType(actionType)) return 'import_item';
    if (actionType === 'create_items') return 'create_item';
    if (actionType === 'edit_item') return 'edit_metadata';
    // A deletion is an edit_annotations action with operation 'delete'.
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
    assertDispatch(): void;
    /** The account and searchable libraries the operation's writes were gated by. */
    runScope: RunScope;
    reapplies: Set<string>;
    run<K extends LibraryOperationName>(name: K, args: Parameters<LibraryOperationMap[K]>): ReturnType<LibraryOperationMap[K]>;
}

/**
 * The scope of an operation that starts now. Its library writes are owned by
 * the requesting window: they queue behind other writes, a write still queued
 * when the window closes is cancelled, and none runs after an account change.
 */
function operationScope(get: Getter, set: Setter, inputs: ActionWindowInputs): OperationScope {
    const session = sessionOf(get);
    const windowId = session.hooks?.commandWindow() ?? null;
    const generation = Zotero.Beaver?.account?.getGeneration();
    const current = () => generation === Zotero.Beaver?.account?.getGeneration();
    const runScope = currentRunScope();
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
        runScope,
        reapplies: new Set(),
        assertDispatch: () => {
            if (!current()) throw Object.assign(new Error('Account changed'), { code: 'account_changed' });
            if (!mayLeaveComputer(runScope, currentRunScope())) {
                throw Object.assign(new Error('A library was excluded'), { code: 'library_excluded' });
            }
        },
    };
}

/**
 * Whether `error` ended the operation with nothing to record: the starting
 * window closed before the write ran, or the account changed before the write
 * or before its result was sent (the transport refuses requests across an
 * account change).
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
 * Per-action failures for an action type with no executor, so a caller can
 * tell "applied nothing" from "nothing to apply". The action records are left
 * alone, since nothing was attempted.
 */
function unsupportedActionTypeFailures(actions: AgentAction[], actionType: string, operation: 'apply' | 'undo'): AgentActionFailure[] {
    const message = `No ${operation} executor for action type '${actionType}'`;
    logger(`agentActionOperations: ${message}`, 1);
    return toFailures(actions, message);
}

/**
 * Whether the action has a change in the library that a new apply must not
 * replace. Mirrors the server's `only_unapplied` guard, which also lets an
 * unconfirmed action through.
 */
function hasLiveResult(action: AgentAction | ActionState): boolean {
    return isUndoable(action) && !isUnconfirmedAction(action);
}

/**
 * Only first applies retry their acknowledgement. A failed re-apply keeps
 * its result locally for Undo, since another request could replace a newer
 * decision. A link to an existing item needs no write error.
 */
async function acknowledgeApply(
    scope: OperationScope,
    runId: string,
    threadId: string | undefined,
    links: AckActionLink[],
    notRecorded: (links: AckActionLink[]) => void = (unrecorded) => {
        // The result leaves this computer only for the account and libraries the write was gated by.
        const allowed = scope.sameAccount() && mayLeaveComputer(scope.runScope, currentRunScope());
        void showNotRecorded(scope.get, scope.set, unrecorded, allowed ? scope.assertDispatch : undefined);
    },
    mayDispatch: () => boolean = () => true,
): Promise<string[]> {
    const { get, set } = scope;
    const recover = (failed: AckActionLink[], retryFirst: boolean): string[] => {
        if (!failed.length) return [];
        const local = failed.filter((link) => scope.reapplies.has(link.action_id));
        const retain = retryFirst ? failed : local;
        const kept = unrecordedResults();
        if (retain.length) {
            // Stored synchronously before record's first await.
            void kept.record({
                runId,
                actions: retain.map((link) => ({ actionId: link.action_id, resultData: link.result_data })),
            }, scope.runScope, threadId, scope.reapplies).catch((error) => {
                logger(`agentActionOperations: keeping the results of run ${runId} failed: ${error}`, 1);
            });
        }
        if (!scope.sameAccount()) return [];
        // The acknowledgement optimistically marked these applied. Show
        // the local error now, including when the session has no subscribers.
        if (local.length) void showNotRecorded(get, set, local, undefined);
        const queued: string[] = [];
        const remaining: AckActionLink[] = [];
        for (const link of failed) {
            if (scope.reapplies.has(link.action_id)) continue;
            if (kept.get(link.action_id)) queued.push(link.action_id);
            else remaining.push(link);
        }
        if (remaining.length) notRecorded(remaining);
        return queued;
    };
    // Check before preparing the request and again after authentication.
    const assertDispatch = () => {
        scope.assertDispatch();
        if (!mayDispatch()) throw Object.assign(new Error('A library was excluded'), { code: 'library_excluded' });
    };
    try {
        assertDispatch();
        const answer = await set(ackAgentActionsAtom, runId, links, { timeoutMs: ACK_TIMEOUT_MS, assertDispatch }, scope.reapplies);
        return [...answer.recorded, ...recover(answer.notRecorded, false)];
    } catch (error: any) {
        const unanswered = isTransientNetworkError(error) || error?.code === ACK_NOT_RECORDED;
        const kept = recover(links, unanswered || stoppedQuietly(error));
        if (stoppedQuietly(error)) throw error;
        return kept;
    }
}

/** Registers a status update sent to the server, awaited before the claim ends. */
type Persist = (update: Promise<unknown>) => void;

/**
 * Run `operation` on the actions no other operation holds, holding them until
 * it ends and its status updates (`persist`) reach the server, so the next
 * operation reads the server's current record. Returns `none(...)` when nothing
 * could be claimed. Actions the session no longer has are left out.
 *
 * Diff previews of the claimed actions close in every window as it starts. A
 * preview of other edits stays; a write to a note still closes every preview
 * of that note first.
 *
 * Nothing starts while a retry of the chat commits (`retryPendingRunIdAtom`):
 * the retry may be removing the action's run after reading which actions to
 * undo. A retry, in turn, refuses runs with a held action
 * (`retryRemovesActionInProgress`).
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
 * The server's current records of the actions of `runIds`, by action id. A run
 * that cannot be read adds nothing, so its re-applies cannot proceed.
 */
async function serverRecords(runIds: string[]): Promise<Map<string, ActionState>> {
    const records = new Map<string, ActionState>();
    await Promise.all([...new Set(runIds)].map(async (runId) => {
        try {
            for (const record of await agentActionsService.getActionsForRun(runId, { timeoutMs: ACK_TIMEOUT_MS })) {
                if (record.run_id !== runId) continue;
                // Item results in older chats can use camelCase or item_key.
                const result = record.action_type === 'create_item' || isImportActionType(record.action_type) ? toAgentAction(record).result_data : record.result_data;
                records.set(String(record.id), { ...record, result_data: result, action_id: String(record.id), status: record.status as ActionStatus });
            }
        } catch (error) {
            logger(`agentActionOperations: could not read run ${runId}: ${error}`, 1);
        }
    }));
    return records;
}

/**
 * `actions` without those whose result is kept (`unrecordedResults`): they
 * already changed Zotero and keep their Undo.
 */
function withoutKept(get: Getter, set: Setter, actions: AgentAction[]): AgentAction[] {
    const results = unrecordedResults();
    const kept = actions.filter((action) => !!results.get(action.id));
    if (kept.length === 0) return actions;
    for (const action of kept) logger(`agentActionOperations: action ${action.id} is applied in Zotero already; not applying it again`, 1);
    updateAgentActions(get, set, kept.map(({ id }) => ({ id })));
    return actions.filter((action) => !kept.includes(action));
}

/**
 * Separate actions free to apply from retries blocked by a missing record.
 * Mark verified re-applies so only first applies can retry their acknowledgement.
 * Actions applied elsewhere (another device) are left out and shown as the
 * server has them, so a stale view does not write twice. Kept results are
 * excluded before and again after the server read, which a result kept
 * meanwhile may have overtaken.
 */
async function withoutActionsAppliedElsewhere(scope: OperationScope, runId: string, actions: AgentAction[]) {
    const { get, set } = scope;
    const blocked: AgentAction[] = [];
    actions = withoutKept(get, set, actions);
    if (actions.length === 0) return { current: actions, blocked };
    const records = await serverRecords([runId]);
    const shown = new Map(get(threadAgentActionsAtom).map((action) => [action.id, action]));
    const appliedElsewhere: AgentAction[] = [];
    const current = actions.filter((action) => {
        const record = records.get(action.id);
        if (record && hasLiveResult(record)) {
            appliedElsewhere.push(action);
            return false;
        }
        // Only a first Apply can proceed offline. A local Undo may never have
        // reached the server, and the card's timestamp can predate that Undo.
        const local = shown.get(action.id) ?? action;
        const firstApply = local.status === 'pending' && action.status === 'pending'
            && !local.refreshedMerge && !action.refreshedMerge;
        if (firstApply && (!record || awaitsRecord(record))) return true;
        if (!record) {
            blocked.push(action);
            return false;
        }
        scope.reapplies.add(action.id);
        return true;
    });
    for (const action of appliedElsewhere) {
        const record = records.get(action.id)!;
        logger(`agentActionOperations: action ${action.id} is already ${record.status} on the server; not applying it again`, 1);
        // Show the reference as imported everywhere, so nothing offers it again.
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
    return { current: withoutKept(get, set, current), blocked };
}

/**
 * A second device can undo and reapply the same action. For an item write
 * the action id alone cannot authorize deleting the item on the older card.
 * Linking an existing item also changes what Undo is allowed to remove.
 */
function sameItemResult(action: AgentAction, record: ActionState): boolean {
    const displayed = action.result_data;
    const current = record.result_data;
    if (!displayed || !current || !displayed.zotero_key || displayed.zotero_key !== current.zotero_key) return false;
    const libraryId = resolveLibraryRef(displayed);
    return libraryId !== null && libraryId === resolveLibraryRef(current)
        && isLinkedCreateItemResult(displayed) === isLinkedCreateItemResult(current);
}

/** Refresh changed cards and leave them for a new decision. Locally kept results can still be undone. */
async function withoutActionsUndoneElsewhere(get: Getter, set: Setter, actions: AgentAction[]): Promise<AgentAction[]> {
    const records = await serverRecords(actions.map((action) => action.run_id));
    const changed: ActionState[] = [];
    const current = actions.filter((action) => {
        const record = records.get(action.id);
        const kept = unrecordedResults().get(action.id);
        if (!record) return true;
        if (kept?.localOnly) {
            if (awaitsRecord(record, kept)) return true;
            // The server has since decided it. Refresh even non-item cards before
            // another Undo can act on a different result.
            unrecordedResults().forget([action.id]);
            changed.push(record);
            return false;
        }
        if (awaitsRecord(record)) return true;
        if (hasLiveResult(record) && (!isItemCreatingAgentAction(action) || sameItemResult(action, record))) return true;
        changed.push(record);
        return false;
    });
    showActionStates(get, set, changed);
    return current;
}

// =============================================================================
// Apply
// =============================================================================

/**
 * Apply a tool call's actions. Single-action types apply `actions[0]`; batch
 * types (`isBatchType`) apply each action. An action type with no executor
 * comes back as per-action failures. Actions already applied elsewhere are
 * not written again.
 */
export const sessionApplyAgentActionsAtom = sessionAction('applyAgentActions',
    async (get, set, { actions, runId, skipStaleCheck = false, ...inputs }: ApplyAgentActionsInput): Promise<ApplyAgentActionsResult> => {
        if (actions.length === 0) return { applied: [], failed: [] };
        const threadId = getThreadIdForRun(get, runId);
        const scope = operationScope(get, set, inputs);
        return withClaimed<ApplyAgentActionsResult>(get, set, actions, (inProgress) => ({ applied: [], failed: [], inProgress }), async (claimed, persist) => {
            // Judge by the session's copy, not the copy the window sent.
            const shown = new Map(get(threadAgentActionsAtom).map((action) => [action.id, action]));
            const batch = isBatchType(normalizeActionType(claimed[0].action_type));
            const free = claimed.filter((action) => {
                const local = shown.get(action.id) ?? action;
                return !hasLiveResult(local) && !(batch && (isUnconfirmedAction(local) || isUnconfirmedAction(action)));
            });
            const { current, blocked } = await withoutActionsAppliedElsewhere(scope, runId, free);
            const message = 'Beaver couldn’t check the previous change';
            if (blocked.length && scope.windowId && scope.sameAccount() && !closed(scope.session)) {
                scope.session.host.notify(set, {
                    type: 'warning', title: message, text: 'To avoid a duplicate, Beaver needs the saved action before it can apply this change again.', expire: true,
                }, scope.windowId);
            }
            const result = current.length
                ? await applyClaimed(scope, current, runId, threadId, skipStaleCheck, persist)
                : { applied: [], failed: [] };
            return { ...result, failed: [...result.failed, ...toFailures(blocked, message)] };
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
    // The actions a failure is recorded on; a batch may skip some.
    let attempted = claimed;
    const actionType = normalizeActionType(actions[0].action_type);
    try {
        // Fold in the reviewed merge choices inside the try, so an
        // inconsistent record is reported on the action card.
        actions = actions.map((candidate) => withMergeChoices(candidate, inputs.mergeChoices?.[candidate.id]));
        attempted = actions;
        const action = actions[0];
        if (isBatchType(actionType)) {
            // Skip actions that have, or may have, a change in the library.
            const actionsToApply = actions.filter(
                (candidate) => !hasLiveResult(candidate) && !isUnconfirmedAction(candidate),
            );
            if (actionsToApply.length === 0) return { applied, failed };
            attempted = actionsToApply;

            const batchResult = await applyBatch(scope, actionType, actionsToApply, runId, threadId);
            if (batchResult.successes.length > 0) {
                // Mark imported before the acknowledgement, so nothing offers
                // to import the reference again meanwhile.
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
                persist(set(setAgentActionsToErrorAtom, [failure.action.id], failure.error, failure.errorDetails, scope.assertDispatch));
                failed.push({ actionId: failure.action.id, error: failure.error, errorDetails: failure.errorDetails });
                // An import that found the item already in the library marks it imported.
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
        persist(set(setAgentActionsToErrorAtom, attempted.map((candidate) => candidate.id), errorMessage, errorDetails, scope.assertDispatch));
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

/** Apply the actions of a batch type. Items without a library go to `importTarget`. */
async function applyBatch(
    scope: OperationScope,
    actionType: string,
    actions: AgentAction[],
    runId: string,
    threadId: string | undefined,
): Promise<BatchApplyResult> {
    const { session, run, inputs } = scope;
    if (isReaderAnnotationType(actionType)) return writeInReader(scope, actions);
    const options = { runId, threadId, ...inputs.importTarget };
    // An import's PDF outcome is stored on its action (the executor's default,
    // `reportAttachmentResolved`), so the PDF recovery card finds it after the
    // run is over; a create_item's goes to the run, while it is connected.
    return actionType === 'import_item'
        ? run('executeImportItemActions', [actions, options])
        : run('executeCreateItemActions', [actions, {
            ...options,
            onAttachmentResolved: (payload: Parameters<typeof emitAttachmentResolved>[1]) => {
                if (!session.ended && scope.sameAccount() && !checkLibraryExcluded(payload.libraryId)) {
                    emitAttachmentResolved(session.agentService, payload);
                }
            },
        }]);
}

/**
 * Create annotations of the older per-annotation types through the PDF reader
 * of the window that pressed Apply (`RunHost.writeAnnotations`). Nothing is
 * written after an account change or in an excluded library, and the operation
 * is cancelled if that window is gone.
 */
async function writeInReader(scope: OperationScope, actions: AgentAction[]): Promise<BatchApplyResult> {
    if (!scope.sameAccount()) throw Object.assign(new Error('Account changed'), { code: 'account_changed' });
    const failures: BatchApplyResult['failures'] = [];
    const allowed = actions.filter((action) => {
        const libraryId = resolveLibraryRef(action.proposed_data ?? {});
        if (libraryId == null || !checkLibraryExcluded(libraryId)) return true;
        failures.push({ action, error: excludedLibraryUserMessage(libraryId), errorDetails: { error_code: 'library_excluded' } });
        return false;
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
        case 'edit_item_tags':
        case 'edit_item_collections':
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
 * takes that item as its result. Resolves to whether the server recorded it
 * or it was kept to be sent later (`acknowledgeApply`). An
 * import_item never adopts an existing item (its undo would erase the user's
 * own item), so only create_item is taken.
 */
export const sessionLinkExistingItemAtom = sessionAction('linkExistingItem',
    async (get, set, { action, runId, item }: { action: AgentAction; runId: string; item: ZoteroItemReference }): Promise<boolean> => {
        if (normalizeActionType(action.action_type) !== 'create_item') return false;
        const threadId = getThreadIdForRun(get, runId);
        const scope = operationScope(get, set, {});
        return withClaimed(get, set, [action], () => false, async (claimed) => {
            // Check the session's current status, not the card's: a rejection
            // made meanwhile in another window stands.
            const stillPending = (candidate: AgentAction) =>
                get(threadAgentActionsAtom).find((shown) => shown.id === candidate.id)?.status === 'pending';
            const { current } = await withoutActionsAppliedElsewhere(scope, runId, claimed.filter(stillPending));
            // An automatic match must not re-apply a decision made elsewhere.
            if (scope.reapplies.has(action.id) || !current.some(stillPending)) return false;
            const externalId = itemActionExternalId(action);
            if (externalId) scope.session.host.markExternalReferenceImported(set, externalId, item);
            // The card still reveals an item in an excluded library; only the
            // server is not told about it, also when it is excluded while the
            // acknowledgement waits to be sent.
            const inScope = () => !checkLibraryExcluded(item.library_id);
            if (!inScope()) return false;
            // No PDF fetch is scheduled for an existing item, and its undo
            // erases nothing (`linked`).
            const result: CreateItemResultData = {
                library_id: item.library_id,
                zotero_key: item.zotero_key,
                library_ref: item.library_ref,
                attachment_status: 'none',
                linked: true,
            };
            try {
                // A link the server did not record stays applied here: it
                // points at the user's own item, so nothing needs undoing.
                const recorded = await acknowledgeApply(scope, runId, threadId, [{ action_id: action.id, result_data: result }], () => {}, inScope);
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
 * comes back as per-action failures.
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
 * Undo that may hit fields the user edited afterwards: re-runs with forceRevert
 * if the user confirms in the window that pressed Undo. If that window has
 * closed, the user's fields are kept.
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

/**
 * Refuse to undo a merge while another merge of this chat that built on it
 * stands: that one could not be undone afterwards.
 */
function assertNoDependentMerge({ get }: OperationScope, action: AgentAction): void {
    const resultOf = (merge: AgentAction) => merge.result_data as MergeItemsResultData | undefined;
    const dependent = get(threadAgentActionsAtom).find((other) => (
        other.id !== action.id && other.action_type === 'merge_items' && isUndoable(other)
        && mergeBuildsOn(resultOf(other), resultOf(action))
    ));
    if (!dependent) return;
    const kept = resultOf(dependent)?.preview?.members.find((member) => member.item_id === resultOf(dependent)?.master_item_id);
    throw Object.assign(
        new Error(`A later merge${kept ? ` ("${kept.title}")` : ''} changed links between the same papers. Undo that merge first.`),
        { code: 'undo_conflict' },
    );
}

async function undoClaimed(scope: OperationScope, actions: AgentAction[], persist: Persist): Promise<UndoAgentActionsResult> {
    const { set, session, run } = scope;
    const undone: string[] = [];
    const failed: AgentActionFailure[] = [];
    const action = actions[0];
    const actionType = normalizeActionType(action.action_type);
    try {
        if (actionType === 'create_item' || actionType === 'import_item') {
            // Includes actions whose undo failed earlier, so a partial undo can be retried.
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
                // A linked item stays in the library, and so shown as there.
                const kept = actionType === 'create_item' && isLinkedCreateItemResult(undoneAction?.result_data);
                if (externalId && !kept) session.host.markExternalReferenceDeleted(set, externalId);
            }
            for (const failure of batchResult.failures) {
                persist(set(setAgentActionsToErrorAtom, [failure.actionId], failure.error, failure.errorDetails, scope.assertDispatch));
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
            // Also when the user declined the overwrite: the action is undone,
            // the fields they edited stay.
            persist(set(undoAgentActionAtom, action.id));
            undone.push(action.id);
            logger(`agentActionOperations: Undone ${actionType} action ${action.id} (${result.fieldsReverted} fields reverted)`, 1);
        } else {
            if (actionType === 'merge_items') assertNoDependentMerge(scope, action);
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
            persist(set(setAgentActionsToErrorAtom, undoableActions.map((candidate) => candidate.id), errorMessage, errorDetails, scope.assertDispatch));
        }
        return { undone: [], failed: toFailures(actions, errorMessage, errorDetails) };
    }

    return { undone, failed };
}

// =============================================================================
// Reject and refresh
// =============================================================================

/**
 * Reject the given agent actions, skipping any another operation is writing:
 * a rejection mid-write cannot stop the write, and the write's acknowledgement
 * would overwrite `rejected` with `applied`.
 */
export const sessionRejectAgentActionsAtom = sessionAction('rejectAgentActions', async (get, set, actions: AgentAction[]): Promise<void> => {
    await withClaimed(get, set, actions, () => undefined, async (claimed, persist) => {
        for (const action of claimed) persist(set(rejectAgentActionAtom, action.id));
    });
});

/**
 * Re-propose stale merges with the same members and reviewed choices against
 * the current library; each refreshed action returns to `pending`. Only the
 * session holds the refreshed proposal (the server keeps the original), so a
 * reload shows the merge as stale again.
 */
export const sessionRefreshMergeProposalsAtom = sessionAction('refreshMergeProposals',
    async (get, set, { actions, mergeChoices }: { actions: AgentAction[]; mergeChoices?: Record<string, MergeItemsChoices> }): Promise<RefreshMergeProposalsResult> => {
        const refreshed: string[] = [];
        const failed: AgentActionFailure[] = [];
        if (actions.length === 0) return { refreshed, failed };
        const scope = operationScope(get, set, {});
        return withClaimed<RefreshMergeProposalsResult>(get, set, actions, () => ({ refreshed, failed }), async (claimed, persist) => {
            for (const action of claimed) {
                try {
                    const reviewed = withMergeChoices(action, mergeChoices?.[action.id]);
                    const proposal = await refreshMergeProposal(reviewed.proposed_data as any);
                    updateAgentActions(get, set, [{
                        id: action.id,
                        status: 'pending',
                        refreshedMerge: true,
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
                    persist(set(setAgentActionsToErrorAtom, [action.id], message, errorDetails, scope.assertDispatch));
                    failed.push({ actionId: action.id, error: message, errorDetails });
                }
            }
            return { refreshed, failed };
        });
    });
