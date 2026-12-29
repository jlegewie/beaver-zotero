import type { WSZoteroDocumentResponse } from '@beaver/agent-core/protocol/agentProtocol';
import { modelObjectIdFromReference, resolveObjectId, UNRESOLVED_LIBRARY_ID } from '../../../utils/libraryIdentity';
import { handleZoteroDocumentRequest, handleZoteroViewImagesRequest } from '../../agentDataProvider';
import { isLibrarySearchable } from '../../agentDataProvider/utils';
import { observeAttachmentSource } from '../../documentExtraction/sourceObservation';
import { loadIsTableAttachment } from '../../artifacts/tableItemIdentity';
import { scanReasonForModel } from '../../ocr/ocrOnRead';
import { tableHint } from './attachments';
import { generateRequestId, mcpError } from './utils';

export type Extracted = NonNullable<WSZoteroDocumentResponse['result']>;

export function checkedRef(id: string, field = 'attachment_id') {
    const ref = resolveObjectId(id);
    if (!ref) throw new Error(`Invalid ${field} format. Use an ID returned by list_items.`);
    if (ref.library_id === UNRESOLVED_LIBRARY_ID) throw new Error('The library is not available on this computer.');
    if (!isLibrarySearchable(ref.library_id)) throw new Error('Library excluded or unavailable.');
    return ref;
}

export async function isTable(id: string) {
    const ref = checkedRef(id);
    const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.library_id, ref.zotero_key);
    return !!item && await loadIsTableAttachment(item);
}

// Share the download allowance across calls in a ten-minute window.
const options = () => ({ fileDownloadRunId: `mcp-${Math.floor(Date.now() / 600_000)}` });

// Sentence numbers are positional. If a file was replaced, even a
// syntactically valid ID could point at unrelated text in the new file.
const sources = new Map<string, string>();

export async function extract(id: string, structured: boolean, sentences?: 'read' | 'annotate') {
    const attachment = checkedRef(id);
    const response = await handleZoteroDocumentRequest({
        event: 'zotero_document_request', request_id: generateRequestId(), attachment,
        mode: structured ? 'structured' : 'markdown',
    }, options());
    if (response.error || !response.result) {
        if (response.error_code === 'beaver_table') throw new Error(tableHint(modelObjectIdFromReference(attachment)));
        if (response.error_code === 'no_text_layer' && response.ocr_reason) {
            throw new Error(`Cannot read "${id}". ${scanReasonForModel(response.ocr_reason, response.total_pages ?? null)} Use view_attachment for page images.`);
        }
        throw new Error(response.error ?? 'Failed to read attachment');
    }
    const ref = response.resolved_attachment ?? attachment;
    let verified = false;
    if (sentences && response.result.content_kind !== 'text' && isLibrarySearchable(ref.library_id)) {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.library_id, ref.zotero_key);
        const source = item ? await observeAttachmentSource(item, response.result.content_kind) : null;
        const key = modelObjectIdFromReference(ref);
        // Pin the first identity for the plugin session. A second client's
        // read cannot make an older positional ID safe after a replacement.
        if (sentences === 'read' && source && !sources.has(key)) sources.set(key, source.identity);
        verified = !!source && sources.get(key) === source.identity;
    }
    return { result: response.result, ref, verified };
}

export async function handleViewAttachment({ attachment_id, start_page = 1, end_page = start_page }: any) {
    try {
        if (end_page < start_page || end_page - start_page >= 5) return mcpError('Choose one to five consecutive pages.');
        const response = await handleZoteroViewImagesRequest({
            event: 'zotero_view_images_request', request_id: generateRequestId(),
            attachment: checkedRef(attachment_id), start_page, end_page,
            dpi: 120, max_width: 1600, max_height: 1600, format: 'jpeg', jpeg_quality: 78,
        }, options());
        if (response.error || !response.images.length) return mcpError(response.error ?? 'No images returned.');
        return { content: response.images.flatMap(image => [
            { type: 'text', text: image.page_number
                ? `PDF p. ${image.page_number} of ${response.total_pages}${image.page_label ? ' (printed ' + image.page_label + ')' : ''}`
                : attachment_id },
            { type: 'image', mimeType: 'image/' + image.format, data: image.image_data },
        ]) };
    } catch (error) { return mcpError(error); }
}
