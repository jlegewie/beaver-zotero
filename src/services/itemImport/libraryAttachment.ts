/**
 * Standalone library attachments as import files.
 *
 * An import may name an attachment that is already in the library and has no
 * parent. The new item is created in the attachment's library and the
 * attachment record moves under it, as Zotero's "Create Parent Item" does: its
 * annotations and note go with it, and its file (stored or linked) stays where
 * it is. Undo makes it standalone again.
 */

import type { ImportFileRef, MovedAttachment } from '@beaver/agent-core/types/itemImport';
import type { TimingAccumulator } from '../../utils/timing';
import { safeAttachmentFilename } from '../../utils/attachmentFiles';
import { libraryRefForLibraryID, modelObjectId, resolveLibraryRef } from '../../utils/libraryIdentity';
import { isTableAttachment } from '../artifacts/tableItemIdentity';
import { runCommittedTransaction } from '../committedTransaction';
import { ImportItemError } from './errors';
import type { LocatedFile } from './recognizeFile';

export type StandaloneAttachment =
    | { ok: true; item: Zotero.Item; /** Model-facing id, e.g. `u-KEY`. */ id: string }
    | { ok: false; code: string; message: string };

export interface AttachmentImportFile {
    /** The ref filled with the file's name, type and size. */
    ref: ImportFileRef;
    /** The file on this computer, or null when it is missing or the attachment is a link. */
    file: LocatedFile | null;
    /** Why `file` is null, for a recognition failure. */
    noFile?: { code: 'unrecognized_file' | 'unsupported_type'; message: string };
}

/** `getCollections(includeTrashed)`, which the type definitions leave out. */
type WithTrashedCollections = { getCollections(includeTrashed: boolean): number[] };

function describeItem(item: Zotero.Item): string {
    if (item.isNote()) return 'a note';
    if (item.isAnnotation()) return 'an annotation';
    return 'a regular item';
}

/** Collection keys of collection ids, skipping ones that no longer exist. */
function collectionKeys(collectionIDs: number[]): string[] {
    return collectionIDs
        .map((collectionID) => Zotero.Collections.get(collectionID) || null)
        .map((collection) => collection?.key)
        .filter((key): key is string => !!key);
}

/**
 * Find the standalone attachment `ref` names in `libraryID`, the library the
 * import writes to. Anything else (another library, a child attachment, a
 * note, a trashed item) is an error that names what the id is.
 */
export async function findStandaloneAttachment(ref: ImportFileRef, libraryID: number): Promise<StandaloneAttachment> {
    const target = ref.attachment;
    if (!target?.zotero_key) return { ok: false, code: 'attachment_not_found', message: 'No attachment was given.' };
    const id = target.library_ref
        ? `${target.library_ref}-${target.zotero_key}`
        : modelObjectId(target.library_id || libraryID, target.zotero_key);
    // Checked before any lookup, so another (possibly excluded) library is never read.
    if (resolveLibraryRef(target) !== libraryID) {
        const library = Zotero.Libraries.get(libraryID);
        const libraryName = library ? library.name : 'the target library';
        return {
            ok: false,
            code: 'attachment_other_library',
            message: `${id} is not in ${libraryName}, where this item is created. Create items in the attachment's own library.`,
        };
    }
    const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, target.zotero_key);
    if (!item) return { ok: false, code: 'attachment_not_found', message: `${id} is not in the library.` };
    if (item.deleted) return { ok: false, code: 'attachment_in_trash', message: `${id} is in the trash.` };
    if (!item.isAttachment()) {
        return {
            ok: false,
            code: 'not_standalone_attachment',
            message: `${id} is ${describeItem(item)}, not a standalone attachment. Only a standalone attachment can be moved under a new item; moving attachments between items is not supported.`,
        };
    }
    if (item.parentKey) {
        return {
            ok: false,
            code: 'not_standalone_attachment',
            message: `${id} is the attachment of an existing item (${modelObjectId(libraryID, item.parentKey)}), not a standalone attachment. Moving attachments between items is not supported.`,
        };
    }
    // A group can allow editing items but not files; Zotero then refuses to save a stored file's record.
    if (!item.isEditable()) {
        return {
            ok: false,
            code: 'attachment_not_editable',
            message: `${id} cannot be moved: this library does not allow editing its files.`,
        };
    }
    // Items of a library not opened yet carry only their primary data.
    await Zotero.Items.loadDataTypes([item], ['itemData', 'collections']);
    // A table must stay a top-level item: under a parent it is no longer a table.
    if (isTableAttachment(item)) {
        return {
            ok: false,
            code: 'not_standalone_attachment',
            message: `${id} is a Beaver table, not the file of a work, so it cannot be moved under an item. Leave it out of the import.`,
        };
    }
    return { ok: true, item, id };
}

/** The attachment's file as an import file, for recognition and display. */
export async function attachmentImportFile(item: Zotero.Item, id: string): Promise<AttachmentImportFile> {
    const filename = safeAttachmentFilename(item) || (item.getField('title', false, true) as string) || id;
    const mimeType = item.attachmentContentType || '';
    const ref: ImportFileRef = {
        attachment: { library_id: item.libraryID, zotero_key: item.key, library_ref: libraryRefForLibraryID(item.libraryID) ?? undefined },
        filename,
        ...(mimeType ? { mime_type: mimeType } : {}),
    };
    if (item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL) {
        return { ref, file: null, noFile: { code: 'unsupported_type', message: `${id} is a link to a web page, not a file, so Zotero cannot identify it.` } };
    }
    const path = await item.getFilePathAsync();
    if (!path) {
        return {
            ref,
            file: null,
            noFile: { code: 'unrecognized_file', message: `The file of ${id} (${filename}) is not on this computer, so Zotero cannot identify it.` },
        };
    }
    let size: number | undefined;
    try {
        size = (await IOUtils.stat(path)).size;
    } catch {
        // The size is informational; the file was there a moment ago.
    }
    const withSize = { ...ref, ...(size !== undefined ? { size } : {}) };
    return { ref: withSize, file: { path, filename, mimeType, size: size ?? 0, ref: withSize } };
}

/**
 * Move a standalone attachment under `parent`. Zotero also files the parent in
 * the attachment's collections, which the attachment, now a child, leaves.
 * Returns what undo needs to make it standalone again.
 */
export async function moveUnderParent(
    attachment: Zotero.Item,
    parent: Zotero.Item,
    options: { assertCurrent?: () => void; timing?: TimingAccumulator } = {},
): Promise<MovedAttachment> {
    return runCommittedTransaction(async () => {
        // Inside the transaction: Zotero can wait for another one first, and the run or library access may change meanwhile.
        options.assertCurrent?.();
        if (attachment.parentKey || attachment.deleted) {
            const name = safeAttachmentFilename(attachment) || attachment.key;
            throw new ImportItemError('not_standalone_attachment', `${name} was moved or deleted before it could be added to the new item.`);
        }
        // Trashed collections included: Zotero moves those memberships to the parent too.
        const moved = { zotero_key: attachment.key, collection_keys: collectionKeys((attachment as unknown as WithTrashedCollections).getCollections(true)) };
        attachment.parentID = parent.id;
        await attachment.save();
        return moved;
    }, { timing: options.timing, label: 'import_item move attachment' });
}

/**
 * Make an attachment moved under `parent` standalone again, back in the
 * collections it was in before the move that still exist, then erase `parent`,
 * in one transaction. An attachment that no longer belongs to `parent` is left
 * where it is.
 */
export async function restoreStandaloneAndErase(parent: Zotero.Item, moved: MovedAttachment): Promise<void> {
    const attachment = await Zotero.Items.getByLibraryAndKeyAsync(parent.libraryID, moved.zotero_key);
    if (attachment) await Zotero.Items.loadDataTypes([attachment], ['collections']);
    await Zotero.DB.executeTransaction(async () => {
        if (attachment && attachment.parentID === parent.id) {
            const collectionIDs = (moved.collection_keys ?? [])
                .map((key) => Zotero.Collections.getByLibraryAndKey(parent.libraryID, key))
                .filter((collection): collection is Zotero.Collection => !!collection)
                .map((collection) => collection.id);
            attachment.parentID = false;
            attachment.setCollections(collectionIDs);
            await attachment.save();
        }
        await parent.erase();
    });
}
