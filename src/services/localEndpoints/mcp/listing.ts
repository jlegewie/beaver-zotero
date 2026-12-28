import { isLibrarySearchable } from '../../agentDataProvider/utils';
import type { AttachmentRowResult, NoteResultItem, RegularListResultItem, WSListCollectionsRequest, WSListCollectionsResponse, WSListItemsRequest, WSListItemsResponse, WSListTagsRequest, WSListTagsResponse, ListItemsCategory } from '@beaver/agent-core/protocol/agentProtocol';
import { handleZoteroSearchRequest, handleListCollectionsRequest, handleListItemsRequest, handleListTagsRequest } from '../../agentDataProvider';
import { modelObjectId, UNRESOLVED_LIBRARY_ID } from '../../../utils/libraryIdentity';
import { getZoteroSelectURI } from '../../../utils/zoteroUtils';
import { generateRequestId, mcpError } from './utils';
import { tableRow, parseItemId, getMcpAttachmentStatus, getMcpAttachmentStatusReason, getMcpAttachmentId } from './attachments';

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

    const counts = new Map<string, number>();
    const response: WSListTagsResponse = await handleListTagsRequest(wsRequest, counts);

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
                attachment_count: (t.attachment_count ?? 0) - (counts.get(t.name) ?? 0),
                table_count: counts.get(t.name) ?? 0,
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

    const validCategories: ListItemsCategory[] = ['regular', 'note', 'attachment', 'standalone_attachment', 'table', 'all'];
    if (args.item_category !== undefined && !validCategories.includes(args.item_category)) return mcpError('Invalid item_category. Use regular, note, attachment, standalone_attachment, table, or all; use find_annotations for annotations.');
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

    return formatPage(response, offset, limit, args.include_attachments);
}

async function formatPage(response: Pick<WSListItemsResponse, 'items' | 'total_count'>, offset: number, limit: number, includeAttachments = false) {
    const hasMore = offset + limit < response.total_count;

    return {
        total_count: response.total_count,
        has_more: hasMore,
        next_offset: hasMore ? offset + limit : null,
        // With item_category other than 'regular', results can be notes or attachments,
        // so format each item according to its result_type rather than assuming regular.
        items: await Promise.all(response.items.map(async (item) => {
            const rowItemId = item.result_type === 'attachment'
                ? (item.attachment_id ?? (item as any).item_id)
                : item.item_id;
            const parsed = parseItemId(rowItemId);
            const zoteroUri = parsed && parsed.libraryId !== UNRESOLVED_LIBRARY_ID
                ? getZoteroSelectURI(parsed.libraryId, parsed.key)
                : null;
            const uriField = zoteroUri ? { zotero_uri: zoteroUri } : {};

            if (item.result_type === 'table' || (item.result_type === 'attachment' && item.is_table)) {
                return { ...tableRow(rowItemId, item.title), date_modified: item.date_modified, ...uriField };
            }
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
                    ...uriField,
                };
            }

            const regular = item as RegularListResultItem;
            return {
                item_id: regular.item_id,
                ...(includeAttachments && parsed && { attachment_ids: await childIds(parsed.libraryId, parsed.key) }),
                item_type: regular.item_type,
                title: regular.title ?? null,
                authors: regular.creators ?? null,
                year: regular.year ?? null,
                date_added: regular.date_added ?? null,
                date_modified: regular.date_modified ?? null,
                ...uriField,
            };
        })),
    };
}

async function childIds(libraryID: number, key: string) {
    if (!isLibrarySearchable(libraryID)) return [];
    const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
    if (!item) return [];
    await item.loadDataType('childItems');
    return item.getAttachments().flatMap(id => {
        const child = Zotero.Items.getLibraryAndKeyFromID(id);
        return child && child.libraryID === libraryID ? [modelObjectId(libraryID, child.key)] : [];
    });
}

export async function handleConditions(args: any) {
    const { conditions, join_mode = 'all', library, recursive = true, limit = 20, offset = 0 } = args;
    const explicitChild = conditions.some((c: any) => c.field === 'itemType' && c.operator === 'is' && ['note', 'attachment'].includes(c.value));
    const defaultCategory = conditions.some((c: any) => c.field === 'note') ? 'note'
        : explicitChild ? 'all' : 'regular';
    const item_category = args.item_category ?? defaultCategory;
    for (const { field, operator, value } of conditions) {
        if (field === 'collection' && item_category !== 'regular' && (operator === 'isNot' || join_mode === 'any')) {
            return mcpError('Child items inherit collections. Use collection is with join_mode "all", or search regular items.');
        }
        if (field === 'note' && !['note', 'all'].includes(item_category)) return mcpError('Use item_category "note" or "all" to search note text.');
        if (['unfiled', 'retracted', 'publications'].includes(field)) {
            if (join_mode === 'any' && conditions.length > 1) return mcpError(`Zotero always requires ${field}. Use join_mode "all" or search it separately.`);
            if (operator !== 'true' || value !== undefined) return mcpError(`Use ${field} with operator "true" and no value.`);
            continue;
        }
        if (value === undefined || operator === 'true') return mcpError(`Supply an operator and value for ${field}. Use is with "" for a missing field.`);
        if (value === '' && !['is', 'contains', 'doesNotContain'].includes(operator)) return mcpError('For missing fields use is with an empty string.');
        if (field === 'itemType' && !value) return mcpError('Supply a Zotero item type such as journalArticle.');
        if (['isAfter','isBefore'].includes(operator) && !/^\d{4}(-\d{2}(-\d{2})?)?$/.test(value)) return mcpError('Supply a date such as 2024, 2024-02 or 2024-02-15.');
        if (field === 'note' && !['contains', 'doesNotContain'].includes(operator)) return mcpError('Use note with contains or doesNotContain.');
        if (field === 'title' && item_category === 'note') return mcpError('Use note contains to search note titles.');
        if (field === 'tag' && value === '' && join_mode === 'any') return mcpError('Use join_mode "all" for tag presence or absence.');
        if (field === 'itemType' && operator === 'is' && item_category !== 'all'
            && item_category !== (['attachment', 'note'].includes(value) ? value : 'regular')) {
            return mcpError('The item type conflicts with the category. Use item_category "all" or a matching category.');
        }
        if (field === 'itemType' && value === 'annotation') return mcpError('Use find_annotations for annotations.');
        if (operator === 'isInTheLast' && !/^[1-9]\d* (?:days?|months?|years?)$/.test(value)) return mcpError('Use a duration such as "30 days".');
    }
    let note: string | undefined;
    const response = await handleZoteroSearchRequest({
        event: 'zotero_search_request', request_id: generateRequestId(), join_mode,
        // Zotero supports the empty-field test on the year projection of date.
        conditions: conditions.map((c: any) => c.field === 'date' && c.value === '' ? { ...c, field: 'year' } : c),
        library_id: library, item_category, recursive, include_children: true,
        sort_by: args.sort_by ?? 'dateModified', sort_order: args.sort_order ?? 'desc', limit, offset,
    }, { strict: true, onNote: message => { note = message; }, filesOnly: item_category === 'attachment' });
    if (response.error || response.warnings?.length) return mcpError((response.error ?? response.warnings!.join(' ')) + ' Correct the condition and retry with all filters.');
    return { ...await formatPage(response, offset, limit), note };
}
