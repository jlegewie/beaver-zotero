import * as operations from '../../src/services/manualActions/importItemActions';
import { captureAttachmentCompletion } from '../runtime/attachmentCompletion';
import { captureWindowMutationOptions, runWindowOperation } from '../runtime/libraryMutation';
import { getContextWindow } from '../runtime/windowRuntime';
import { getLibraryViewCollection, getZoteroTargetContext } from './zoteroTargetContext';
export type { ImportBatchExecuteResult, ImportBatchUndoResult } from '../../src/services/manualActions/importItemActions';

type ExecuteOptions = NonNullable<Parameters<typeof operations.executeImportItemActions>[1]>;

/** Where an import that names no library goes. */
export interface ImportTarget {
    libraryId: number;
    collectionId: number | null;
}

/**
 * The UI context's target, for actions that name no library (citation imports):
 * the library being viewed and, in the library tab, the selected collection.
 */
export async function captureImportTarget(): Promise<ImportTarget> {
    const win = getContextWindow();
    // Read before the library lookup awaits, so both come from the view at the click.
    const collectionId = getLibraryViewCollection(win)?.id ?? null;
    const context = await getZoteroTargetContext(win);
    return {
        libraryId: context.targetLibraryId ?? Zotero.Libraries.userLibraryID,
        collectionId,
    };
}

/** Fills in the target the caller left out; a target captured earlier (a null collection included) stands. */
async function withContextTarget(options: ExecuteOptions): Promise<ExecuteOptions> {
    if (options.libraryId !== undefined && options.collectionId !== undefined) return options;
    const target = await captureImportTarget();
    return {
        ...options,
        libraryId: options.libraryId ?? target.libraryId,
        collectionId: options.collectionId !== undefined ? options.collectionId : target.collectionId,
    };
}

export async function executeImportItemActions(
    actions: Parameters<typeof operations.executeImportItemActions>[0],
    options: ExecuteOptions = {},
): ReturnType<typeof operations.executeImportItemActions> {
    const owner = captureWindowMutationOptions();
    // Each fetch's outcome is stored on its action from the plugin (no run is there to take it).
    const resolved = await withContextTarget(options);
    return runWindowOperation('executeImportItemActions', [actions, resolved], owner);
}

/**
 * Import an external record with no pending action (a result row's Import)
 * into the library and collection being viewed. The backend prepares the
 * proposal at this click; a failure rejects with a message to retry.
 */
export async function importExternalReference(
    externalId: string,
    options: ExecuteOptions & { provider?: string } = {},
): ReturnType<typeof operations.importExternalReference> {
    const owner = captureWindowMutationOptions();
    const resolved = await withContextTarget({ ...options, onAttachmentResolved: captureAttachmentCompletion() });
    return runWindowOperation('importExternalReference', [externalId, resolved], owner);
}

export function undoImportItemActions(...args: Parameters<typeof operations.undoImportItemActions>): ReturnType<typeof operations.undoImportItemActions> {
    return runWindowOperation('undoImportItemActions', args);
}

export function undoImportItemAction(...args: Parameters<typeof operations.undoImportItemAction>): ReturnType<typeof operations.undoImportItemAction> {
    return runWindowOperation('undoImportItemAction', args);
}
