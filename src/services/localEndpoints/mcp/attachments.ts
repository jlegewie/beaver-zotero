import { modelObjectIdFromReference, resolveObjectId } from '../../../utils/libraryIdentity';
import { scanReasonForModel } from '../../ocr/ocrOnRead';

/**
 * Parses an MCP item/attachment id in the portable ("u-KEY" / "g<groupID>-KEY")
 * or legacy numeric ("<libraryID>-KEY") form. `libraryId` is resolved to this
 * device; `UNRESOLVED_LIBRARY_ID` means the library isn't available here.
 */
export function parseItemId(itemId: string | null | undefined): { libraryId: number; key: string; libraryRef?: string } | null {
    if (!itemId) return null;
    const resolved = resolveObjectId(itemId);
    if (!resolved) return null;
    return { libraryId: resolved.library_id, key: resolved.zotero_key, libraryRef: resolved.library_ref };
}

export function getMcpAttachmentId(attachment: any): string | null {
    if (attachment.attachment_id) return attachment.attachment_id;
    if (attachment.item_id) return attachment.item_id;
    if (attachment.attachment?.library_id != null && attachment.attachment?.zotero_key) {
        return modelObjectIdFromReference(attachment.attachment);
    }
    return null;
}

export function getMcpAttachmentStatus(attachment: any): string {
    const status = attachment.status ?? attachment.file_status?.status;
    if (status === 'readable') return 'available';
    if (status === 'unreadable') return 'unavailable';
    if (status) return status;
    return attachment.path ? 'available' : 'unavailable';
}

/**
 * Why an attachment is unreadable. For a scan it is written from the scan's
 * OCR reason, which Beaver chats get from the backend instead.
 */
export function getMcpAttachmentStatusReason(attachment: any): string | null {
    const fileStatus = attachment.file_status;
    if ((attachment.status_code ?? fileStatus?.status_code) === 'pdf_needs_ocr') {
        return scanReasonForModel(
            attachment.ocr_reason ?? fileStatus?.ocr_reason,
            attachment.page_count ?? fileStatus?.page_count ?? null,
        );
    }
    return attachment.status_reason ?? fileStatus?.status_reason ??
        (getMcpAttachmentStatus(attachment) === 'unavailable' ? 'Attachment is unavailable. Check the file in Zotero.' : null);
}

export function tableRow(item_id: string | null, title?: string | null) {
    return { item_id, item_type: 'table', is_table: true, title };
}

export function tableHint(id: string) {
    return `This is a Beaver table. Use read_table with item_id "${id}".`;
}
