/**
 * Apply and undo for `import_item` actions from the UI (queued tool actions,
 * citation "Import" clicks, undo/redo). Runs in the plugin realm through
 * `addon.libraryOperations`.
 */

import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { logger } from '@beaver/agent-core/platform/logger';
import type { ImportItemProposedData, ImportItemResultData } from '@beaver/agent-core/types/itemImport';
import { reportAttachmentResolved, type AttachmentResolvedPayload } from '../attachmentResolved';
import { undoImportItem, writeImportItem } from '../itemImport/write';
import { runWithConcurrency } from './createItemActions';

const BATCH_CONCURRENCY_LIMIT = 3;

export interface ExecuteImportItemActionOptions {
    runId?: string;
    threadId?: string;
    /**
     * Where the PDF fetch's outcome goes. An action's own defaults to its
     * stored result (`reportAttachmentResolved`): no run is there to take it.
     */
    onAttachmentResolved?: (payload: AttachmentResolvedPayload) => void;
    /** Target library from the UI context, for actions that name none (citation imports). */
    libraryId?: number;
    /** Selected collection from the UI context (citation imports). */
    collectionId?: number | null;
}

export interface ImportBatchExecuteResult {
    successes: Array<{ action: AgentAction; result: ImportItemResultData }>;
    failures: Array<{ action: AgentAction; error: string; errorDetails?: Record<string, any> }>;
}

export interface ImportBatchUndoResult {
    successes: string[];
    failures: Array<{ actionId: string; error: string; errorDetails?: Record<string, any> }>;
}

function namesLibrary(data: ImportItemProposedData): boolean {
    return !!data.library_ref || (typeof data.library_id === 'number' && data.library_id > 0);
}

/** Write one `import_item` action. Citation actions resolve here, at the click. */
export async function executeImportItemAction(action: AgentAction, opts: ExecuteImportItemActionOptions = {}): Promise<ImportItemResultData> {
    const data = action.proposed_data as ImportItemProposedData;
    return writeImportItem(data, {
        // The action's own library wins; the UI context applies only when it names none.
        libraryId: namesLibrary(data) ? undefined : opts.libraryId,
        collectionId: namesLibrary(data) ? null : opts.collectionId,
        actionId: action.id,
        runId: opts.runId ?? action.run_id,
        threadId: opts.threadId,
        onAttachmentResolved: opts.onAttachmentResolved ?? ((payload) => { void reportAttachmentResolved(payload); }),
    });
}

/**
 * Import an external record that has no pending action (a result row's
 * Import): the backend prepares the proposal, which is written to the UI
 * context's library and collection.
 */
export async function importExternalReference(
    externalId: string,
    opts: ExecuteImportItemActionOptions & { provider?: string; sessionId?: string } = {},
): Promise<ImportItemResultData> {
    const runs = Zotero.Beaver?.agentRuns;
    const generation = Zotero.Beaver?.account?.getGeneration();
    const record = (item: ZoteroItemReference, created: boolean) => {
        if (!opts.sessionId || !runs || generation !== Zotero.Beaver?.account?.getGeneration()) return;
        const { library_id, library_ref, zotero_key } = item;
        try {
            runs.recordCitationImport(opts.sessionId, opts.threadId, externalId, { library_id, library_ref, zotero_key }, created);
        } catch {
            // A display failure must not turn a successful write into a retry.
            logger('Could not update the citation after import', 2);
        }
    };
    try {
        const result = await writeImportItem(
            { source: { kind: 'external', input: externalId, external_id: externalId, provider: opts.provider } },
            {
                libraryId: opts.libraryId,
                collectionId: opts.collectionId,
                runId: opts.runId,
                threadId: opts.threadId,
                onAttachmentResolved: opts.onAttachmentResolved,
            },
        );
        record(result, true);
        return result;
    } catch (error: any) {
        if (error?.code === 'already_in_library' && error.details?.existing_item?.zotero_key) record(error.details.existing_item, false);
        throw error;
    }
}

/** Erase the item an applied import created, first making an attachment it moved standalone again. */
export async function undoImportItemAction(action: AgentAction): Promise<void> {
    await undoImportItem(action.result_data as ImportItemResultData | undefined, {
        movedAttachment: action.action_type === 'create_parent_item',
    });
}

function errorDetails(error: any): Record<string, any> {
    return {
        stack_trace: error?.stack || '',
        error_name: error?.name,
        ...(error?.code ? { error_code: error.code } : {}),
        ...(error?.details ? error.details : {}),
    };
}

export async function executeImportItemActions(actions: AgentAction[], opts: ExecuteImportItemActionOptions = {}): Promise<ImportBatchExecuteResult> {
    const result: ImportBatchExecuteResult = { successes: [], failures: [] };
    const outcomes = await runWithConcurrency(actions, async (action) => {
        try {
            return { ok: true as const, action, result: await executeImportItemAction(action, opts) };
        } catch (error: any) {
            logger(`executeImportItemActions: ${action.id} failed: ${error?.message ?? error}`, 1);
            return { ok: false as const, action, error: error?.message || 'Failed to create item', errorDetails: errorDetails(error) };
        }
    }, BATCH_CONCURRENCY_LIMIT);
    for (const outcome of outcomes) {
        if (outcome.ok) result.successes.push({ action: outcome.action, result: outcome.result });
        else result.failures.push({ action: outcome.action, error: outcome.error, errorDetails: outcome.errorDetails });
    }
    return result;
}

export async function undoImportItemActions(actions: AgentAction[]): Promise<ImportBatchUndoResult> {
    const result: ImportBatchUndoResult = { successes: [], failures: [] };
    const outcomes = await runWithConcurrency(actions, async (action) => {
        try {
            await undoImportItemAction(action);
            return { ok: true as const, actionId: action.id };
        } catch (error: any) {
            return { ok: false as const, actionId: action.id, error: error?.message || 'Failed to undo item creation', errorDetails: errorDetails(error) };
        }
    }, BATCH_CONCURRENCY_LIMIT);
    for (const outcome of outcomes) {
        if (outcome.ok) result.successes.push(outcome.actionId);
        else result.failures.push({ actionId: outcome.actionId, error: outcome.error, errorDetails: outcome.errorDetails });
    }
    return result;
}
