import { matchesPublicationYear, matchesCreatorName } from '../../utils/searchFilters';
/**
 * Agent Data Provider
 * 
 * This service provides WebSocket communication for agent runs,
 * enabling bidirectional communication between the Zotero plugin and the backend.
 * 
 * The Beaver agent is the primary agent that handles chat completions and tool execution.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { deduplicateRankedItems } from '../../utils/zoteroUtils';
import { agentItemFilter } from '../../utils/agentItemSupport';
import { serializeItem } from '../../utils/zoteroSerializers';
import {
    WSItemSearchByTopicRequest,
    WSItemSearchByTopicResponse,
    ItemSearchFrontendResultItem,
    FrontendTimingMetadata,
} from '@beaver/agent-core/protocol/agentProtocol';
import { semanticSearchService, SearchResult } from '../semanticSearchService';
import { BeaverDB } from '../database';
import {
    collectionsFilterError,
    getBestAttachmentBatch,
    getCollectionScopeItemIds,
    getSearchableLibraryIds,
    librariesFilterError,
    prepareAttachmentInfoBatchData,
    processAttachmentInfoBatch,
    resolveCollectionsFilter,
    resolveLibrariesFilter,
    resolveTagsFilter,
    tagsFilterError,
} from '../agentDataProvider/utils';
import { TimingAccumulator } from '../../utils/timing';


/**
 * Handle item_search_by_topic_request event.
 * Searches the user's Zotero library by topic using semantic search and returns matching items.
 * 
 * Algorithm:
 * 1. Use semantic search service to find items by topic similarity
 * 2. Apply filters (year, libraries, etc.)
 * 3. Serialize items with attachments and similarity scores
 * 4. Return items sorted by similarity
 */
export async function handleItemSearchByTopicRequest(
    request: WSItemSearchByTopicRequest
): Promise<WSItemSearchByTopicResponse> {
    // Start timing
    const startTime = Date.now();
    const unresolvedCollections: string[] = [];
    let searchEndTime = 0;
    let serializationEndTime = 0;
    
    // Get database instance from global addon
    const db = Zotero.Beaver?.db as BeaverDB | null;
    if (!db) {
        logger('handleItemSearchByTopicRequest: Database not available', 1);
        return {
            type: 'item_search_by_topic',
            ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
            request_id: request.request_id,
            items: [],
            timing: {
                total_ms: Date.now() - startTime,
                item_count: 0,
                attachment_count: 0,
            },
        };
    }

    // Get searchable library IDs. An explicit libraries_filter is resolved even
    // when none are searchable, so the model is told the library is excluded
    // instead of reading an empty result as "that library holds nothing".
    const searchableLibraryIds = getSearchableLibraryIds();
    if (searchableLibraryIds.length === 0 && !request.libraries_filter?.length) {
        logger('handleItemSearchByTopicRequest: no searchable libraries available', 1);
        return {
            type: 'item_search_by_topic',
            ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
            request_id: request.request_id,
            items: [],
            timing: {
                total_ms: Date.now() - startTime,
                item_count: 0,
                attachment_count: 0,
            },
        };
    }

    // Resolve library IDs from filter, but always intersect with searchable libraries.
    // Accepts portable library refs ("u"/"g<groupID>"), numeric IDs, numeric-ID
    // strings, and library name substrings.
    let libraryIds: number[] = [...searchableLibraryIds];
    if (request.libraries_filter && request.libraries_filter.length > 0) {
        const resolution = resolveLibrariesFilter(request.libraries_filter);

        // A libraries_filter that resolves to nothing must narrow the search to no
        // results, never widen it to every library — and it is reported as an error
        // rather than an empty result so a bad library reference is not mistaken for
        // a library that holds no matching items.
        const filterError = librariesFilterError(resolution);
        if (filterError) {
            logger(`handleItemSearchByTopicRequest: ${filterError.message}`, 1);
            return {
                type: 'item_search_by_topic',
                ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
                request_id: request.request_id,
                items: [],
                error: filterError.message,
                error_code: filterError.error_code,
                timing: {
                    total_ms: Date.now() - startTime,
                    item_count: 0,
                    attachment_count: 0,
                },
            };
        }

        libraryIds = resolution.libraryIds;
    }

    // Resolve collections_filter, then turn the scope into an item allowlist
    // before ranking, so the candidate pool isn't spent on items outside the
    // requested collections. Both are read from Zotero before the embedding
    // query narrows by library.
    let collectionItemIds: number[] | undefined;
    if (request.collections_filter && request.collections_filter.length > 0) {
        const resolution = resolveCollectionsFilter(request.collections_filter, libraryIds);
        unresolvedCollections.push(...resolution.unresolved);

        // A collections_filter that resolves to nothing must narrow the search to
        // no results, never widen it to the whole library — and it is reported as
        // an error rather than an empty result so a bad collection reference is
        // not mistaken for a collection that holds no matching items.
        const filterError = collectionsFilterError(resolution);
        if (filterError) {
            logger(`handleItemSearchByTopicRequest: ${filterError.message}`, 1);
            return {
                type: 'item_search_by_topic',
                ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
                request_id: request.request_id,
                items: [],
                error: filterError.message,
                error_code: filterError.error_code,
                timing: {
                    total_ms: Date.now() - startTime,
                    item_count: 0,
                    attachment_count: 0,
                },
            };
        }

        // An empty allowlist here means the collections resolved but hold no
        // items: an honest empty result, not a bad reference.
        collectionItemIds = await getCollectionScopeItemIds(resolution.collections);
        if (collectionItemIds.length === 0) {
            logger(`handleItemSearchByTopicRequest: collections_filter resolved to ${resolution.collections.length} collections holding no items`, 1);
            return {
                type: 'item_search_by_topic',
                ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
                request_id: request.request_id,
                items: [],
                timing: {
                    total_ms: Date.now() - startTime,
                    item_count: 0,
                    attachment_count: 0,
                },
            };
        }
    }

    // Resolve tags_filter to the tag names Zotero stores, before the embedding
    // query: a tag the library doesn't have is a bad filter, not an empty result,
    // and the model can only tell the two apart if it is told.
    const tagsFilter = request.tags_filter ?? [];
    let tagNames: string[] | undefined;
    if (tagsFilter.length > 0) {
        const resolution = await resolveTagsFilter(tagsFilter, libraryIds);

        const filterError = tagsFilterError(resolution);
        if (filterError) {
            logger(`handleItemSearchByTopicRequest: ${filterError.message}`, 1);
            return {
                type: 'item_search_by_topic',
                ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
                request_id: request.request_id,
                items: [],
                error: filterError.message,
                error_code: filterError.error_code,
                timing: {
                    total_ms: Date.now() - startTime,
                    item_count: 0,
                    attachment_count: 0,
                },
            };
        }

        // A tags_filter must narrow the search, never drop off it: when nothing
        // resolved and no error explained why (no library in scope), return no
        // results instead of ranking as if no tag had been requested.
        if (resolution.tags.length === 0) {
            logger('handleItemSearchByTopicRequest: tags_filter resolved to no tags', 1);
            return {
                type: 'item_search_by_topic',
                ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
                request_id: request.request_id,
                items: [],
                timing: {
                    total_ms: Date.now() - startTime,
                    item_count: 0,
                    attachment_count: 0,
                },
            };
        }

        tagNames = resolution.tags;
    }

    logger('handleItemSearchByTopicRequest: Searching by topic', {
        topic_query: request.topic_query,
        libraryIds: libraryIds.length > 0 ? libraryIds : 'all',
        collectionItemIds: collectionItemIds ? collectionItemIds.length : 'all',
        limit: request.limit,
    }, 1);

    // Create search service and run semantic search
    const searchService = new semanticSearchService(db, 512);

    // Calculate offset for pagination (default 0, guard against negative values)
    const offset = Math.max(0, request.offset ?? 0);

    let searchResults: SearchResult[];
    try {
        searchResults = await searchService.search(request.topic_query, {
            topK: (offset + request.limit) * 4, // Fetch extra to account for filtering and pagination offset
            minSimilarity: 0.3,
            libraryIds,
            itemIds: collectionItemIds,
        });
    } catch (error) {
        logger(`handleItemSearchByTopicRequest: Semantic search failed: ${error}`, 1);
        return {
            type: 'item_search_by_topic',
            ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
            request_id: request.request_id,
            items: [],
        };
    }
    
    // Record search completion time
    searchEndTime = Date.now();

    logger(`handleItemSearchByTopicRequest: Semantic search returned ${searchResults.length} results`, 1);

    if (searchResults.length === 0) {
        const timing: FrontendTimingMetadata = {
            total_ms: Date.now() - startTime,
            search_ms: searchEndTime - startTime,
            item_count: 0,
            attachment_count: 0,
        };
        return {
            type: 'item_search_by_topic',
            ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
            request_id: request.request_id,
            items: [],
            timing,
        };
    }

    // Load items from search results
    const itemIds = searchResults.map(r => r.itemId);
    const items = await Zotero.Items.getAsync(itemIds);
    const validItems = items.filter((item): item is Zotero.Item => item !== null);

    if (validItems.length === 0) {
        return {
            type: 'item_search_by_topic',
            ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
            request_id: request.request_id,
            items: [],
            timing: {
                total_ms: Date.now() - startTime,
                search_ms: searchEndTime - startTime,
                item_count: 0,
                attachment_count: 0,
            },
        };
    }

    // Timing accumulator for serialization breakdown
    const ta = new TimingAccumulator();

    // Load item data (read by the filters, deduplication and serialization)
    await ta.track('data_loading_ms', () =>
        Zotero.Items.loadDataTypes(validItems, ["primaryData", "creators", "itemData", "childItems", "tags", "collections", "relations"])
    );

    // Create a map for item lookup by ID
    const itemById = new Map<number, Zotero.Item>();
    for (const item of validItems) {
        itemById.set(item.id, item);
    }
    
    // Apply filters first (before serialization)
    const filteredItems: { item: Zotero.Item; similarity: number }[] = [];

    for (const searchResult of searchResults) {
        const item = itemById.get(searchResult.itemId);
        if (!item) continue;

        // Apply filters
        if ((request.year_min != null || request.year_max != null)
            && !matchesPublicationYear(item.getField('date', false, true), request.year_min, request.year_max)) continue;
        if (request.author_filter?.length && !request.author_filter.some(name => matchesCreatorName(item.getCreators(), name))) continue;

        // Tags filter, applied to the resolved tag names rather than the request's
        // own spelling so it matches what the library actually stores.
        if (tagNames) {
            const itemTags = item.getTags().map(t => t.tag.toLowerCase());
            const matchesTag = tagNames.some(tag =>
                itemTags.includes(tag.toLowerCase())
            );
            if (!matchesTag) continue;
        }

        // Validate item is regular item and not in trash
        const isValidItem = agentItemFilter(item);
        if (!isValidItem) continue;

        filteredItems.push({
            item,
            similarity: searchResult.similarity,
        });
    }

    // Deduplicate items, prioritizing items from user's main library (library ID 1).
    // Runs after the filters, so a record they reject cannot replace one they accept.
    // The kept record takes the rank and similarity of the best-ranked copy.
    const similarityByItemId = new Map(filteredItems.map(({ item, similarity }) => [item.id, similarity]));
    const deduplicated = await deduplicateRankedItems(
        filteredItems.map(({ item }) => item), 1, getBestAttachmentBatch,
    );
    const rankedItems = deduplicated.map(({ kept, first }) => ({
        item: kept,
        similarity: similarityByItemId.get(first.id)!,
    }));

    // Serialize items in parallel in bounded batches (with backfill on failures to ensure limit is reached)
    const targetLimit = request.limit > 0 ? request.limit : rankedItems.length;
    const candidates = rankedItems.slice(offset);
    const BATCH_SIZE = Math.min(targetLimit, 20);

    // Batch-fetch best attachments and sync dates for all candidate items
    const candidateItems = candidates.map(c => c.item);
    const batchAttachmentData = await prepareAttachmentInfoBatchData(candidateItems, ta);

    const resultItems: ItemSearchFrontendResultItem[] = [];
    for (let batchStart = 0; batchStart < candidates.length && resultItems.length < targetLimit; batchStart += BATCH_SIZE) {
        const batch = candidates.slice(batchStart, batchStart + BATCH_SIZE);

        const serialized = await Promise.all(
            batch.map(async ({ item, similarity }): Promise<ItemSearchFrontendResultItem | null> => {
                try {
                    const [itemData, attachments] = await Promise.all([
                        ta.track('item_serialization_ms', () => serializeItem(item, undefined, { skipHash: true })),
                        ta.track('attachment_processing_ms', () => processAttachmentInfoBatch(
                            item,
                            batchAttachmentData,
                            {
                                skipWorkerFallback: true,
                                timing: ta,
                                includeAnnotationsCount: true,
                            },
                        )),
                    ]);
                    return { item: itemData, attachments, similarity };
                } catch (error) {
                    logger(`handleItemSearchByTopicRequest: Failed to serialize item ${item.key}: ${error}`, 1);
                    return null;
                }
            })
        );

        for (const result of serialized) {
            if (result !== null) {
                resultItems.push(result);
                if (resultItems.length >= targetLimit) break;
            }
        }
    }

    // Record serialization completion time
    serializationEndTime = Date.now();

    // Calculate total attachment count
    const totalAttachments = resultItems.reduce((sum, item) => sum + item.attachments.length, 0);
    
    // Build timing metadata with serialization breakdown
    const timing: FrontendTimingMetadata = {
        total_ms: Date.now() - startTime,
        search_ms: searchEndTime - startTime,
        serialization_ms: serializationEndTime - searchEndTime,
        item_count: resultItems.length,
        attachment_count: totalAttachments,
        ...ta.getAll(),
    };

    logger(`handleItemSearchByTopicRequest: Returning ${resultItems.length} items (offset=${offset}, filtered=${rankedItems.length}), timing: ${JSON.stringify(timing)}`, 1);

    const response: WSItemSearchByTopicResponse = {
        type: 'item_search_by_topic',
        ...(unresolvedCollections.length ? { unresolved_collections: unresolvedCollections } : {}),
        request_id: request.request_id,
        items: resultItems,
        timing,
    };

    return response;
}
