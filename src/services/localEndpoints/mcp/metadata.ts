import type { WSGetMetadataRequest, WSGetMetadataResponse } from '@beaver/agent-core/protocol/agentProtocol';
import { handleGetMetadataRequest } from '../../agentDataProvider';
import { UNRESOLVED_LIBRARY_ID } from '../../../utils/libraryIdentity';
import { getCitationKeyFromItem, getZoteroSelectURI } from '../../../utils/zoteroUtils';
import { mcpAnnotation } from './libraryAnnotationTools';
import { generateRequestId, mcpError } from './utils';
import { tableRow, parseItemId, getMcpAttachmentStatus, getMcpAttachmentStatusReason, getMcpAttachmentId } from './attachments';

export async function handleGetItemDetails(args: any): Promise<any> {
    const itemIds: string[] = args.item_ids;
    if (!itemIds || itemIds.length === 0) {
        return mcpError('item_ids must be a non-empty array.');
    }
    if (itemIds.length > 25) {
        return mcpError(`Too many items requested (${itemIds.length}). Maximum is 25.`);
    }

    const wsRequest: WSGetMetadataRequest = {
        event: 'get_metadata_request',
        request_id: generateRequestId(),
        item_ids: itemIds,
        include_attachments: args.include_attachments ?? false,
        include_notes: args.include_notes ?? false,
    };

    const response: WSGetMetadataResponse = await handleGetMetadataRequest(wsRequest);

    if (response.error) {
        return mcpError(`Failed to get item details: ${response.error}`);
    }

    // Enrich items with zotero_uri, citation keys, and transform attachments.
    // An unresolvable portable id (library not on this device) skips the
    // device-local enrichment; the row itself still passes through.
    const items = await Promise.all(response.items.map(async (item) => {
        const parsedRaw = parseItemId(item.item_id);
        const parsed = parsedRaw && parsedRaw.libraryId !== UNRESOLVED_LIBRARY_ID ? parsedRaw : null;

        // Add zotero://select URI
        if (parsed) {
            const zoteroUri = getZoteroSelectURI(parsed.libraryId, parsed.key);
            if (zoteroUri) item.zotero_uri = zoteroUri;
        }

        // Add citation_key (BetterBibTeX-aware) if not already present
        if (!item.citationKey && parsed) {
            try {
                const zoteroItem = await Zotero.Items.getByLibraryAndKeyAsync(parsed.libraryId, parsed.key);
                if (zoteroItem) {
                    const citationKey = await getCitationKeyFromItem(zoteroItem);
                    if (citationKey) item.citationKey = citationKey;
                }
            } catch { /* best-effort */ }
        }

        // Apply the same explanation to a directly requested attachment.
        if ((item as any).is_table) return { ...tableRow(item.item_id, item.title), zotero_uri: item.zotero_uri };
        if (item.result_type === 'attachment' || item.itemType === 'attachment') (item as any).status_reason = getMcpAttachmentStatusReason(item);

        if (item.attachments && Array.isArray(item.attachments)) {
            item.attachments = item.attachments.map((a: any) => {
                if (a.is_table) return tableRow(getMcpAttachmentId(a), a.title);
                return {
                    attachment_id: getMcpAttachmentId(a),
                    filename: a.filename || null,
                    content_type: a.mime_type ?? a.content_type ?? a.contentType ?? null,
                    content_kind: a.content_kind ?? null,
                    page_count: a.page_count ?? null,
                    annotations_count: a.annotations_count,
                    status: getMcpAttachmentStatus(a),
                    status_reason: getMcpAttachmentStatusReason(a),
                };
            });
        }
        if (item.notes && Array.isArray(item.notes)) {
            item.notes = item.notes.map((n: any) => ({
                item_id: n.item_id,
                title: n.title || null,
                parent_item_id: n.parent_item_id ?? null,
                parent_title: n.parent_title ?? null,
                date_modified: n.date_modified ?? null,
            }));
        }
        // Remove internal fields not useful for MCP consumers
        delete item.item_metadata_hash;
        delete item.zotero_version;
        delete item.zotero_synced;
        delete item.item_json;
        return item.result_type === 'annotation' ? mcpAnnotation(item) : item;
    }));

    return {
        items,
        not_found: response.not_found,
    };
}
