import * as itemImport from '../../src/services/itemImport/legacy';
import { captureWindowMutationOptions, runWindowOperation } from '../runtime/libraryMutation';
import { getContextWindow } from '../runtime/windowRuntime';
import { emitAttachmentResolved } from './attachmentResolvedEvent';
import { getLibraryViewCollection, getZoteroTargetContext } from './zoteroTargetContext';
export { stampBeaverProvenanceExtra } from '../../src/services/itemImport/provenance';
export type { ImportItemOptions } from '../../src/services/itemImport/legacy';

async function resolveOptions(options?: itemImport.ImportItemOptions): Promise<itemImport.ImportItemOptions> {
    if (options?.libraryId !== undefined) return { onAttachmentResolved: emitAttachmentResolved, ...options };
    const win = getContextWindow();
    const context = await getZoteroTargetContext(win);
    return {
        onAttachmentResolved: emitAttachmentResolved,
        ...options,
        libraryId: context.targetLibraryId ?? Zotero.Libraries.userLibraryID,
        collectionId: options?.collectionId ?? getLibraryViewCollection(win)?.id,
    };
}

export async function createZoteroItem(reference: Parameters<typeof itemImport.createZoteroItem>[0], options?: itemImport.ImportItemOptions) {
    const owner = captureWindowMutationOptions();
    const resolved = await resolveOptions(options);
    return runWindowOperation('createZoteroItem', [reference, resolved], owner);
}
