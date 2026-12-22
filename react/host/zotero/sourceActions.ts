import { logger } from '@beaver/agent-core/platform/logger';
import { store } from '../../store';
import { addPopupMessageAtom } from '../../utils/popupMessageUtils';

/** Surface a transient warning when an external file can't be opened here. */
function notifyExternalFileUnavailable(): void {
    try {
        store.set(addPopupMessageAtom, {
            id: 'external-file-unavailable',
            type: 'warning',
            title: 'File Not Available',
            text: 'This file is not available on this computer. It was removed or attached on another device.',
        });
    } catch (e) {
        logger(`notifyExternalFileUnavailable: failed to surface popup: ${e}`, 2);
    }
}

/**
 * A navigation target (item, collection, annotation, saved action, tag, or the
 * object an in-prose link names) that was rendered from persisted run history
 * but does not exist on this computer.
 */
export type UnavailableReferenceKind = 'item' | 'collection' | 'search' | 'view' | 'annotation' | 'action' | 'tag' | 'link' | 'table' | 'table_cell';
export type UnavailableReferenceCause = 'missing' | 'library_unavailable';

const UNAVAILABLE_REFERENCE_COPY: Record<UnavailableReferenceKind, { title: string; text: string }> = {
    item: {
        title: 'Item Not Available',
        text: 'This item is no longer in your Zotero library. It may have been deleted.',
    },
    collection: {
        title: 'Collection Not Available',
        text: 'This collection is no longer in your Zotero library. It may have been deleted.',
    },
    search: {
        title: 'Saved Search Not Available',
        text: 'This saved search is no longer in your Zotero library. It may have been deleted.',
    },
    view: {
        title: 'View Not Available',
        text: "This view isn't shown in your Zotero library right now.",
    },
    annotation: {
        title: 'Annotation Not Available',
        text: 'This annotation is no longer in your Zotero library. It may have been deleted.',
    },
    action: {
        title: 'Action Not Found',
        text: 'This action is not available on this computer. It may have been deleted or created on another device.',
    },
    tag: {
        title: 'Tag Not Available',
        text: 'This tag is no longer on any item in your Zotero libraries. It may have been renamed or removed.',
    },
    table: {
        title: 'Table Not Available',
        text: 'This table is no longer in your Zotero library. It may have been deleted.',
    },
    table_cell: {
        title: 'Cell Not Available',
        text: 'This item or question is no longer in the table. It may have been removed.',
    },
    // The link was written by the model, so unlike the other kinds the target
    // may never have existed.
    link: {
        title: 'Item Not Found',
        text: "This link doesn't match any item or collection in your Zotero library. It may have been deleted, or the link may be incorrect.",
    },
};

const LIBRARY_UNAVAILABLE_COPY: Record<Exclude<UnavailableReferenceKind, 'action' | 'table_cell'>, { title: string; text: string }> = {
    item: {
        title: 'Item Not Available',
        text: "This item is in a library that isn't available on this computer. It may be a group library you haven't joined on this device.",
    },
    collection: {
        title: 'Collection Not Available',
        text: "This collection is in a library that isn't available on this computer. It may be a group library you haven't joined on this device.",
    },
    search: {
        title: 'Saved Search Not Available',
        text: "This saved search is in a library that isn't available on this computer. It may be a group library you haven't joined on this device.",
    },
    view: {
        title: 'View Not Available',
        text: "This view is in a library that isn't available on this computer. It may be a group library you haven't joined on this device.",
    },
    annotation: {
        title: 'Annotation Not Available',
        text: "This annotation is in a library that isn't available on this computer. It may be a group library you haven't joined on this device.",
    },
    table: {
        title: 'Table Not Available',
        text: "This table is in a library that isn't available on this computer. It may be a group library you haven't joined on this device.",
    },
    tag: {
        title: 'Tag Not Available',
        text: "This tag was applied in a library that isn't available on this computer. It may be a group library you haven't joined on this device.",
    },
    link: {
        title: 'Item Not Found',
        text: "This link points to a library that isn't available on this computer. It may be a group library you haven't joined on this device.",
    },
};

/**
 * Surface a transient warning when a reveal/open target no longer exists.
 *
 * Request chips and other history-rendered surfaces are built from persisted
 * data, so their targets can be deleted between when a run was saved and when
 * the user clicks. Mirrors {@link notifyExternalFileUnavailable}.
 */
export function notifyReferenceUnavailable(
    kind: UnavailableReferenceKind,
    cause: UnavailableReferenceCause = 'missing',
): void {
    const copy = cause === 'library_unavailable' && kind !== 'action' && kind !== 'table_cell'
        ? LIBRARY_UNAVAILABLE_COPY[kind]
        : UNAVAILABLE_REFERENCE_COPY[kind];
    const { title, text } = copy;
    try {
        store.set(addPopupMessageAtom, {
            id: `reference-unavailable-${kind}-${cause}`,
            type: 'warning',
            title,
            text,
        });
    } catch (e) {
        logger(`notifyReferenceUnavailable: failed to surface popup: ${e}`, 2);
    }
}

/** Say why a table that exists could not be opened (no file, unreadable, no window). */
export function notifyTableOpenFailed(message: string): void {
    try {
        store.set(addPopupMessageAtom, {
            id: 'table-open-failed',
            type: 'warning',
            title: 'Table Not Available',
            text: message,
        });
    } catch (e) {
        logger(`notifyTableOpenFailed: failed to surface popup: ${e}`, 2);
    }
}

/** Say that the chat that made a table no longer exists. */
export function notifyTableChatUnavailable(reason: 'deleted' | 'load' = 'deleted'): void {
    try {
        store.set(addPopupMessageAtom, {
            id: 'table-chat-unavailable',
            type: 'warning',
            title: 'Chat Not Available',
            text: reason === 'load'
                ? 'Could not open the original chat. Please try again.'
                : 'The chat that made this table no longer exists. It may have been deleted.',
        });
    } catch (e) {
        logger(`notifyTableChatUnavailable: failed to surface popup: ${e}`, 2);
    }
}

/**
 * Say why a tag could not be opened when the answer is "it is in more than one
 * library and this result does not say which".
 */
export function notifyTagAmbiguous(tagName: string): void {
    try {
        store.set(addPopupMessageAtom, {
            id: 'tag-ambiguous',
            type: 'warning',
            title: 'Tag in Several Libraries',
            text: `"${tagName}" is used in more than one library, and this result does not record which one. Open the library you want and filter by the tag there.`,
        });
    } catch (e) {
        logger(`notifyTagAmbiguous: failed to surface popup: ${e}`, 2);
    }
}

/**
 * Open a locally stored external-file copy by its ext key.
 *
 * Warns the user when the file was attached on another computer (no local copy
 * on this machine). Shared by citation activation and the cited-sources list.
 */
export async function launchExternalFile(extKey: string): Promise<void> {
    try {
        const record = await Zotero.Beaver?.db?.getExternalFileByKey(extKey);
        const path = record?.storedPath ?? null;
        if (path && (await IOUtils.exists(path).catch(() => false))) {
            Zotero.launchFile(path);
        } else {
            logger(`launchExternalFile: ext-${extKey} has no local copy`);
            notifyExternalFileUnavailable();
        }
    } catch (e) {
        logger(`launchExternalFile: failed to open external file: ${e}`, 2);
        notifyExternalFileUnavailable();
    }
}
