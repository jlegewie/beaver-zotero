/**
 * Agent-facing item support predicates.
 *
 * These predicates decide which items the Beaver agent and frontend UI treat
 * as supported sources (regular items plus PDF/EPUB/plain-text/web-snapshot/image
 * attachments).
 * They are intentionally separate from the sync predicates in `./sync` — the
 * backend sync/upload path remains PDF-only, while frontend access supports
 * every content kind the local pipeline can handle (including images via `view`).
 *
 * This module must stay React-free (no `react/*`, Jotai store, or transitive
 * imports of them) so esbuild-side callers like `src/modules/zoteroContextMenu.ts`
 * can use it.
 */

import { getReadableContentKind } from '../services/documentExtraction/attachmentResolution';
import { isLinkedUrlAttachment, safeFileExists } from './attachmentFiles';
import { safeIsInTrash, safeIsInTrashAsync } from './zoteroItemUtils';
import { isAttachmentOnServer, isAttachmentAvailableRemotely } from './webAPI';
import { getPref } from './prefs';
import { willDownloadOnRead } from '../services/documentExtraction/fileDownload';
import { logger } from '@beaver/agent-core/platform/logger';

/**
 * True when the item is a kind the agent can work with: a regular item or an
 * attachment whose content the agent can access (PDF/EPUB/plain text/web
 * snapshot via `read`, or image via the `view` tool).
 */
export const isAgentSupportedItem = (item: Zotero.Item | false): boolean => {
    if (!item) return false;
    if (item.isRegularItem()) return true;
    // Linked URLs are web links with no local file, even when they carry a
    // readable content type (e.g. a text/html web link classifies as `snapshot`).
    // They are never an accessible source, so exclude them before the kind check.
    if (isLinkedUrlAttachment(item)) return false;
    const kind = getReadableContentKind(item);
    return kind === 'pdf' || kind === 'epub' || kind === 'text' || kind === 'snapshot' || kind === 'image';
};

/**
 * Fast, synchronous filter: supported kind, not in trash, and (optionally)
 * member of one of the given collections.
 */
export const agentItemFilter = (item: Zotero.Item | false, collectionIds?: number[]): boolean => {
    if (!item) return false;
    if (!isAgentSupportedItem(item)) return false;
    return passesTrashAndCollections(item, safeIsInTrash(item), collectionIds);
};

/** Applies the trash and collection checks to a resolved trash state. */
const passesTrashAndCollections = (
    item: Zotero.Item,
    trashState: boolean | null,
    collectionIds?: number[]
): boolean => {
    if (trashState === null) {
        logger(
            `agentItemFilter: Item missing isInTrash, skipping. id=${item?.id ?? 'unknown'} key=${item?.key ?? 'unknown'} library=${item?.libraryID ?? 'unknown'} type=${item?.itemType ?? 'unknown'}`,
            2
        );
        return false;
    }
    if (trashState) return false;
    if (collectionIds) {
        const itemCollections = new Set(item.getCollections());
        return collectionIds.some(id => itemCollections.has(id));
    }
    return true;
};

/**
 * Comprehensive filter adding file availability for attachments.
 *
 * Availability is deliberately broader than the sync filter: besides a local
 * file or a server copy with a synced hash, Beaver can download hashless
 * on-demand attachments (sync state TO_DOWNLOAD / FORCE_DOWNLOAD) when the
 * remote-file-access preference is enabled.
 */
export const agentItemFilterAsync = async (
    item: Zotero.Item | false,
    collectionIds?: number[]
): Promise<boolean> => {
    if (!item) return false;
    if (!isAgentSupportedItem(item)) return false;
    if (!passesTrashAndCollections(item, await safeIsInTrashAsync(item), collectionIds)) return false;
    if (item.isRegularItem()) return true;
    if (item.isAttachment()) {
        if (await safeFileExists(item)) return true;
        // A read downloads a missing stored file into Zotero's storage when
        // Beaver may (see fileDownload.ts).
        if (willDownloadOnRead(item)) return true;
        const remoteAccessible = getPref('accessRemoteFiles') && isAttachmentAvailableRemotely(item);
        // PDFs and images can be served from a bare server copy (the read/view
        // handlers download on-demand). EPUB and plain text extraction require
        // the actual local file, so without remote access enabled a server copy
        // is only viable for PDF/image.
        const kind = getReadableContentKind(item);
        if (kind === 'pdf' || kind === 'image') {
            return isAttachmentOnServer(item) || remoteAccessible;
        }
        return remoteAccessible;
    }
    return false;
};

/**
 * True iff `item` is a regular item with at least one agent-supported
 * child attachment.
 */
export const hasAgentSupportedAttachment = async (item: Zotero.Item): Promise<boolean> => {
    if (!item.isRegularItem()) return false;
    const attachmentIds = item.getAttachments();
    if (!attachmentIds || attachmentIds.length === 0) return false;
    const attachments = await Zotero.Items.getAsync(attachmentIds);
    return attachments.some((a) => isAgentSupportedItem(a) && !a.deleted);
};
