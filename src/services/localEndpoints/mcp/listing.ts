import type { AttachmentRowResult, NoteResultItem, RegularListResultItem, WSListCollectionsRequest, WSListCollectionsResponse, WSListItemsRequest, WSListItemsResponse, WSListTagsRequest, WSListTagsResponse, ListItemsCategory } from '@beaver/agent-core/protocol/agentProtocol';
import { handleListCollectionsRequest, handleListItemsRequest, handleListTagsRequest } from '../../agentDataProvider';
import { UNRESOLVED_LIBRARY_ID } from '../../../utils/libraryIdentity';
import { getZoteroSelectURI } from '../../../utils/zoteroUtils';
import { generateRequestId, mcpError } from './utils';
import { parseItemId, getMcpAttachmentStatus, getMcpAttachmentStatusReason, getMcpAttachmentId } from './attachments';

export async function handleListCollections(args: any): Promise<any> {
    const limit = Math.min(Math.max(1, args.limit ?? 50), 100);
    const offset = Math.max(0, args.offset ?? 0);

    const wsRequest: WSListCollectionsRequest = {
        event: 'list_collections_request',
        request_id: generateRequestId(),
        library_id: args.library ?? null,
        parent_collection_key: args.parent_collection ?? null,
        include_item_counts: args.include_item_counts ?? true,
        recursive: args.recursive ?? false,
        limit,
        offset,
    };

    const response: WSListCollectionsResponse = await handleListCollectionsRequest(wsRequest);

    if (response.error) {
        return mcpError(`Failed to list collections: ${response.error}`);
    }

    const hasMore = offset + limit < response.total_count;

    return {
        total_count: response.total_count,
        has_more: hasMore,
        next_offset: hasMore ? offset + limit : null,
        // library_id/library_name carry the library scope each collection row needs
        // (used when building the hydrated collection-list view for rendering).
        library_id: response.library_id,
        library_name: response.library_name,
        collections: response.collections.map((c) => ({
            collection_key: c.collection_key,
            name: c.name,
            // Carries the tree shape a recursive listing flattens.
            parent_key: c.parent_key ?? null,
            item_count: c.item_count,
            standalone_attachment_count: c.standalone_attachment_count,
            standalone_note_count: c.standalone_note_count,
            subcollection_count: c.subcollection_count,
        })),
    };
}

export async function handleListTags(args: any): Promise<any> {
    const limit = Math.min(Math.max(1, args.limit ?? 50), 100);
    const offset = Math.max(0, args.offset ?? 0);

    const wsRequest: WSListTagsRequest = {
        event: 'list_tags_request',
        request_id: generateRequestId(),
        library_id: args.library ?? null,
        collection_key: args.collection ?? null,
        min_item_count: args.min_item_count ?? 1,
        name_query: args.name_query ?? null,
        tag_type: args.tag_type ?? 'manual',
        limit,
        offset,
    };

    const response: WSListTagsResponse = await handleListTagsRequest(wsRequest);

    if (response.error) {
        return mcpError(`Failed to list tags: ${response.error}`);
    }

    const hasMore = offset + limit < response.total_count;

    return {
        total_count: response.total_count,
        manual_count: response.manual_count ?? 0,
        automatic_count: response.automatic_count ?? 0,
        has_more: hasMore,
        next_offset: hasMore ? offset + limit : null,
        tags: response.tags.map((t) => {
            const tag: any = {
                name: t.name,
                item_count: t.item_count,
                attachment_count: t.attachment_count ?? 0,
                note_count: t.note_count ?? 0,
                annotation_count: t.annotation_count ?? 0,
            };
            if (t.color) tag.color = t.color;
            if (t.tag_type) tag.tag_type = t.tag_type;
            return tag;
        }),
    };
}

export async function handleListItems(args: any): Promise<any> {
    const limit = Math.min(Math.max(1, args.limit ?? 20), 100);
    const offset = Math.max(0, args.offset ?? 0);

    const validSortFields = ['dateAdded', 'dateModified', 'title', 'creator', 'year'];
    const sortBy = validSortFields.includes(args.sort_by) ? args.sort_by : 'dateModified';
    const sortOrder = args.sort_order === 'asc' ? 'asc' : 'desc';

    const validCategories: ListItemsCategory[] = ['regular', 'note', 'attachment', 'standalone_attachment', 'all'];
    if (args.item_category !== undefined && !validCategories.includes(args.item_category)) return mcpError('Invalid item_category. Use regular, note, attachment, standalone_attachment, or all; use find_annotations for annotations.');
    const itemCategory: ListItemsCategory = args.item_category ?? 'regular';

    const wsRequest: WSListItemsRequest = {
        event: 'list_items_request',
        request_id: generateRequestId(),
        library_id: args.library ?? null,
        collection_key: args.collection ?? null,
        tag: args.tag ?? null,
        item_category: itemCategory,
        recursive: args.recursive ?? true,
        sort_by: sortBy,
        sort_order: sortOrder,
        limit,
        offset,
    };

    const response: WSListItemsResponse = await handleListItemsRequest(wsRequest);

    if (response.error) {
        return mcpError(`Failed to list items: ${response.error}`);
    }

    const hasMore = offset + limit < response.total_count;

    return {
        total_count: response.total_count,
        has_more: hasMore,
        next_offset: hasMore ? offset + limit : null,
        // With item_category other than 'regular', results can be notes or attachments,
        // so format each item according to its result_type rather than assuming regular.
        items: response.items.map((item) => {
            const rowItemId = item.result_type === 'attachment'
                ? (item.attachment_id ?? (item as any).item_id)
                : item.item_id;
            const parsed = parseItemId(rowItemId);
            const zoteroUri = parsed && parsed.libraryId !== UNRESOLVED_LIBRARY_ID
                ? getZoteroSelectURI(parsed.libraryId, parsed.key)
                : null;
            const uriField = zoteroUri ? { zotero_uri: zoteroUri } : {};

            if (item.result_type === 'note') {
                const note = item as NoteResultItem;
                return {
                    item_id: note.item_id,
                    item_type: 'note',
                    title: note.title ?? null,
                    parent_item_id: note.parent_item_id ?? null,
                    parent_title: note.parent_title ?? null,
                    date_modified: note.date_modified ?? null,
                    ...uriField,
                };
            }

            if (item.result_type === 'attachment') {
                const attachment = item as AttachmentRowResult;
                const attachmentId = getMcpAttachmentId(attachment);
                return {
                    attachment_id: attachmentId,
                    item_id: attachmentId,
                    item_type: 'attachment',
                    title: attachment.title ?? null,
                    filename: attachment.filename ?? null,
                    content_kind: attachment.content_kind,
                    content_type: (attachment as any).mime_type ?? (attachment as any).content_type ?? null,
                    status: getMcpAttachmentStatus(attachment),
                    status_reason: getMcpAttachmentStatusReason(attachment),
                    parent_item_id: attachment.parent_item_id ?? null,
                    parent_title: attachment.parent_title ?? null,
                    annotations_count: attachment.annotations_count ?? null,
                    date_modified: attachment.date_modified ?? null,
                    // A Beaver table is not a document: read_attachment refuses it.
                    ...(attachment.is_table ? { is_table: true } : {}),
                    ...uriField,
                };
            }

            const regular = item as RegularListResultItem;
            return {
                item_id: regular.item_id,
                item_type: regular.item_type,
                title: regular.title ?? null,
                authors: regular.creators ?? null,
                year: regular.year ?? null,
                date_added: regular.date_added ?? null,
                date_modified: regular.date_modified ?? null,
                ...uriField,
            };
        }),
    };
}
