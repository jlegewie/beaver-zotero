import type { ItemSearchFrontendResultItem, WSItemSearchByMetadataRequest, WSItemSearchByMetadataResponse, WSItemSearchByTopicRequest, WSItemSearchByTopicResponse } from '@beaver/agent-core/protocol/agentProtocol';
import { handleItemSearchByMetadataRequest, handleItemSearchByTopicRequest } from '../../agentDataProvider';
import { modelObjectIdFromReference } from '../../../utils/libraryIdentity';
import { getZoteroSelectURI } from '../../../utils/zoteroUtils';
import { generateRequestId, mcpError } from './utils';
import { getMcpAttachmentStatus, getMcpAttachmentStatusReason, getMcpAttachmentId } from './attachments';

/**
 * Format authors from serialized ItemData creators into "LastName, LastName & LastName".
 */
function formatAuthors(
    creators?: { first_name?: string | null; last_name?: string | null }[] | null,
): string {
    if (!creators || creators.length === 0) return 'Unknown';
    const names = creators
        .map((c) => c.last_name || c.first_name || null)
        .filter((n): n is string => n !== null);
    if (names.length === 0) return 'Unknown';
    if (names.length === 1) return names[0];
    if (names.length === 2) return `${names[0]} & ${names[1]}`;
    return `${names.slice(0, -1).join(', ')} & ${names[names.length - 1]}`;
}

/**
 * Normalize tags from various formats to a string array.
 */
function normalizeTags(tags: any[] | null | undefined): string[] {
    if (!tags || tags.length === 0) return [];
    return tags
        .map((t: any) => (typeof t === 'string' ? t : t.tag ?? t.name ?? ''))
        .filter(Boolean);
}

/**
 * Transform an ItemSearchFrontendResultItem to the compact MCP search result format.
 */
function formatSearchResultItem(entry: ItemSearchFrontendResultItem, includeSimilarity: boolean): any {
    const item = entry.item;
    const result: any = {
        item_id: modelObjectIdFromReference(item),
        item_type: item.item_type,
        title: item.title ?? 'Untitled',
        authors: formatAuthors(item.creators),
        year: item.year ?? null,
        publication: item.publication_title ?? null,
    };

    const zoteroUri = getZoteroSelectURI(item.library_id, item.zotero_key);
    if (zoteroUri) result.zotero_uri = zoteroUri;

    if (includeSimilarity && entry.similarity != null) {
        result.similarity = Math.round(entry.similarity * 100) / 100;
    }

    if (item.citation_key) {
        result.citation_key = item.citation_key;
    }

    // Abstract truncated to ~300 chars
    if (item.abstract) {
        result.abstract = item.abstract.length > 300
            ? item.abstract.slice(0, 300) + '...'
            : item.abstract;
    }

    const tags = normalizeTags(item.tags);
    if (tags.length > 0) result.tags = tags;

    // Compact attachment format
    if (entry.attachments && entry.attachments.length > 0) {
        result.attachments = entry.attachments.map((a: any) => ({
            attachment_id: getMcpAttachmentId(a),
            filename: a.filename ?? a.attachment?.filename ?? null,
            content_kind: a.content_kind ?? null,
            page_count: a.page_count ?? a.file_status?.page_count ?? null,
            line_count: a.line_count ?? null,
            annotations_count: a.annotations_count ?? a.attachment?.annotations_count ?? null,
            status: getMcpAttachmentStatus(a),
            status_reason: getMcpAttachmentStatusReason(a),
        }));
    }

    return result;
}

// =============================================================================
// Tool handlers
// =============================================================================

export async function handleSearchByTopic(args: any): Promise<any> {
    const limit = Math.min(Math.max(1, args.limit ?? 5), 25);
    const offset = Math.max(0, args.offset ?? 0);

    const wsRequest: WSItemSearchByTopicRequest = {
        event: 'item_search_by_topic_request',
        request_id: generateRequestId(),
        topic_query: args.topic_query,
        author_filter: args.author_filter,
        year_min: args.min_year,
        year_max: args.max_year,
        libraries_filter: args.libraries_filter,
        tags_filter: args.tags_filter,
        collections_filter: args.collections_filter,
        limit: limit + 1,
        offset,
    };

    const response: WSItemSearchByTopicResponse = await handleItemSearchByTopicRequest(wsRequest);

    if (response.error) {
        return mcpError(`Search failed: ${response.error}`);
    }

    const hasMore = response.items.length > limit;
    const items = hasMore ? response.items.slice(0, limit) : response.items;

    return {
        has_more: hasMore,
        next_offset: hasMore ? offset + limit : null,
        results: items.map((item) => formatSearchResultItem(item, true)),
        ...(response.unresolved_collections ? { unresolved_collections: response.unresolved_collections } : {}),
    };
}

export async function handleSearchByMetadata(args: any): Promise<any> {
    const hasQuery = !!args.author_query || !!args.title_query || !!args.publication_query;
    if (!hasQuery) {
        return mcpError(
            'At least one search field must be provided: author_query, title_query, or publication_query.',
        );
    }

    const limit = Math.min(Math.max(1, args.limit ?? 5), 25);
    const offset = Math.max(0, args.offset ?? 0);

    const wsRequest: WSItemSearchByMetadataRequest = {
        event: 'item_search_by_metadata_request',
        request_id: generateRequestId(),
        title_query: args.title_query,
        author_query: args.author_query,
        publication_query: args.publication_query,
        year_min: args.min_year,
        year_max: args.max_year,
        libraries_filter: args.libraries_filter,
        tags_filter: args.tags_filter,
        collections_filter: args.collections_filter,
        limit: limit + 1,
        offset,
    };

    const response: WSItemSearchByMetadataResponse = await handleItemSearchByMetadataRequest(wsRequest);

    if (response.error) {
        return mcpError(`Search failed: ${response.error}`);
    }

    const hasMore = response.items.length > limit;
    const items = hasMore ? response.items.slice(0, limit) : response.items;

    return {
        has_more: hasMore,
        next_offset: hasMore ? (response.item_offsets?.[limit] ?? offset + limit) : null,
        results: items.map((item) => formatSearchResultItem(item, false)),
        ...(response.incomplete ? { incomplete: true } : {}),
        ...(response.unresolved_collections ? { unresolved_collections: response.unresolved_collections } : {}),
    };
}
