/**
 * Agent Data Provider
 * 
 * This service provides WebSocket communication for agent runs,
 * enabling bidirectional communication between the Zotero plugin and the backend.
 * 
 * The Beaver agent is the primary agent that handles chat completions and tool execution.
 */

import { collectionNotFoundError, CollectionResolutionError } from '../collections/collectionIdentity';

import { logger } from '@beaver/agent-core/platform/logger';
import {
    WSListItemsRequest,
    WSListItemsResponse,
    ListItemsResultItem,
    LISTABLE_SPECIAL_COLLECTION_NAMES,
    ListableSpecialCollectionType,
    RegularListResultItem,
    AttachmentRowResult,
    NoteResultItem,
    TableListResultItem,
} from '@beaver/agent-core/protocol/agentProtocol';
import { ItemStub } from '@beaver/agent-core/types/zotero';
import { serializeNote, serializeItemStub } from '../../utils/zoteroSerializers';
import { readWithDataReload } from '../../utils/zoteroDataLoading';
import { libraryRefForLibraryID, modelObjectId } from '../../utils/libraryIdentity';
import { hasTableShape, isTableAttachment } from '../artifacts/tableItemIdentity';
import {
    getCollectionByIdOrName,
    validateLibraryAccess,
    extractYear,
    formatCreatorsString,
    getAttachmentInfoForItem,
    getBestAttachmentBatch,
    degradedAttachmentRow,
    degradedNoteRow,
    degradedRegularRow,
    resolveStoredTagName,
    ROW_DATA_TYPES,
} from './utils';

function isAnnotationItem(item: Zotero.Item): boolean {
    return String(item.itemType) === 'annotation' || (item as { isAnnotation?: () => boolean }).isAnnotation?.() === true;
}

/**
 * Built-in views `special_collection` can list, each filled by the Zotero
 * search condition of the same name.
 */
const LISTABLE_SPECIAL_COLLECTIONS: ReadonlySet<string> = new Set<ListableSpecialCollectionType>([
    'unfiled',
    'publications',
    'retracted',
]);

type ListItemsError = Pick<WSListItemsResponse, 'error' | 'error_code'>;

type NestedChildren = Required<Pick<RegularListResultItem, 'attachments' | 'notes'>>;

function compareChildTitles(a: { title?: string | null }, b: { title?: string | null }): number {
    return (a.title ?? '').localeCompare(b.title ?? '');
}

async function nestedAttachmentRow(
    item: Zotero.Item,
    parentItemId: string,
    isPrimary: boolean,
): Promise<AttachmentRowResult> {
    try {
        const info = await getAttachmentInfoForItem(item, {
            parentItemId,
            isPrimary,
            includeAnnotationsCount: true,
            skipWorkerFallback: true,
        });
        return { ...info, result_type: 'attachment' };
    } catch (error) {
        logger(`handleListItemsRequest: Degrading unreadable attachment ${item.key}: ${error}`, 2);
        return { ...degradedAttachmentRow(item, null), parent_item_id: parentItemId, is_primary: isPrimary };
    }
}

async function nestedNoteRow(item: Zotero.Item, parentItemId: string): Promise<NoteResultItem> {
    try {
        const row = await readWithDataReload(item, ROW_DATA_TYPES, () => serializeNote(item, null));
        return { ...row, parent_item_id: parentItemId };
    } catch (error) {
        logger(`handleListItemsRequest: Degrading unreadable note ${item.key}: ${error}`, 2);
        return { ...degradedNoteRow(item, null), parent_item_id: parentItemId };
    }
}

/**
 * Child attachments and notes of the listed parents, for a `nest_children`
 * listing. Attachments put the parent's best attachment first, then sort by
 * title; notes sort by title. A parent whose children cannot be read is left
 * out, so its row carries no child lists rather than empty ones.
 */
async function loadNestedChildren(
    parents: Zotero.Item[],
    publishedOnly: boolean,
): Promise<Map<number, NestedChildren>> {
    const nested = new Map<number, NestedChildren>();
    if (parents.length === 0) return nested;
    await Zotero.Items.loadDataTypes(parents, ['childItems']);

    const childIdsByParent = new Map<number, number[]>();
    for (const parent of parents) {
        try {
            childIdsByParent.set(parent.id, [...parent.getAttachments(), ...parent.getNotes()]);
        } catch (error) {
            logger(`handleListItemsRequest: Skipping unreadable children of ${parent.key}: ${error}`, 2);
        }
    }

    const children = (await Zotero.Items.getAsync([...childIdsByParent.values()].flat()))
        .filter((c): c is Zotero.Item => c !== null)
        .filter(child => !isAnnotationItem(child))
        // A published item's unpublished children are not part of My Publications.
        .filter(child => !publishedOnly || child.inPublications);
    const attachments = children.filter(child => child.isAttachment());
    if (children.length > 0) {
        await Zotero.Items.loadDataTypes(children, ['primaryData', 'itemData']);
    }
    if (attachments.length > 0) {
        await Zotero.Items.loadDataTypes(attachments, ['childItems']);
    }

    let bestAttachments = new Map<number, number>();
    try {
        bestAttachments = await getBestAttachmentBatch([...childIdsByParent.keys()]);
    } catch (error) {
        logger(`handleListItemsRequest: Could not resolve primary attachments: ${error}`, 2);
    }

    const childrenById = new Map(children.map(child => [child.id, child]));
    for (const parent of parents) {
        const childIds = childIdsByParent.get(parent.id);
        if (!childIds) continue;
        const parentItemId = modelObjectId(parent.libraryID, parent.key);
        const parentChildren = childIds
            .map(id => childrenById.get(id))
            .filter((child): child is Zotero.Item => child !== undefined);
        const [attachmentRows, noteRows] = await Promise.all([
            Promise.all(parentChildren
                .filter(child => child.isAttachment())
                .map(child => nestedAttachmentRow(child, parentItemId, bestAttachments.get(parent.id) === child.id))),
            Promise.all(parentChildren
                .filter(child => child.isNote())
                .map(child => nestedNoteRow(child, parentItemId))),
        ]);
        attachmentRows.sort((a, b) => Number(b.is_primary) - Number(a.is_primary) || compareChildTitles(a, b));
        noteRows.sort(compareChildTitles);
        nested.set(parent.id, { attachments: attachmentRows, notes: noteRows });
    }
    return nested;
}

function listItemsError(request: WSListItemsRequest, error: ListItemsError): WSListItemsResponse {
    return { type: 'list_items', request_id: request.request_id, items: [], total_count: 0, ...error };
}

/**
 * Handle list_items request from backend.
 * Lists items in a library, collection, or by tag.
 */
export async function handleListItemsRequest(
    request: WSListItemsRequest
): Promise<WSListItemsResponse> {
    logger(`handleListItemsRequest: collection=${request.collection_key}, special_collection=${request.special_collection}, tag=${request.tag}`, 1);
    
    try {
        const specialCollection = request.special_collection ?? null;
        if (specialCollection !== null) {
            if (!LISTABLE_SPECIAL_COLLECTIONS.has(specialCollection)) {
                return listItemsError(request, {
                    error: `Unknown special_collection '${specialCollection}'. Supported: ${[...LISTABLE_SPECIAL_COLLECTIONS].join(', ')}.`,
                    error_code: 'invalid_special_collection',
                });
            }
            if (request.collection_key) {
                return listItemsError(request, {
                    error: 'Pass either collection_key or special_collection, not both.',
                    error_code: 'invalid_special_collection',
                });
            }
        }

        // Validate library (checks both existence and searchability)
        let validation = validateLibraryAccess(request.library_id);
        const resolvedCollection = request.collection_key && (request.library_id == null || validation.valid)
            ? getCollectionByIdOrName(request.collection_key, request.library_id != null ? validation.library!.libraryID : undefined)
            : null;
        if (request.library_id == null && resolvedCollection) {
            validation = validateLibraryAccess(resolvedCollection.libraryID);
        }
        if (!validation.valid) {
            return {
                type: 'list_items',
                request_id: request.request_id,
                items: [],
                total_count: 0,
                error: validation.error,
                error_code: validation.error_code,
                available_libraries: validation.available_libraries,
            };
        }
        const library = validation.library!;
        let collectionName: string | null = null;
        let resolvedCollectionId: number | null = null;

        if (specialCollection === 'publications' && library.libraryID !== Zotero.Libraries.userLibraryID) {
            return listItemsError(request, {
                error: `${LISTABLE_SPECIAL_COLLECTION_NAMES.publications} exists only in the personal library, not in '${library.name}'. Omit the library or pass library='u'.`,
                error_code: 'special_collection_unavailable',
            });
        }
        
        // Resolve collection if specified (supports both key and name)
        if (request.collection_key) {
            const result = resolvedCollection;
            
            if (!result) {
                return {
                    type: 'list_items',
                    request_id: request.request_id,
                    items: [],
                    total_count: 0,
                    error: collectionNotFoundError(request.collection_key).message,
                    error_code: 'collection_not_found',
                };
            }

            collectionName = result.collection.name;
            resolvedCollectionId = result.collection.id;
        }
        
        const libraryName = library.name;
        
        // Build search to list items
        const search = new Zotero.Search() as unknown as ZoteroSearchWritable;
        search.libraryID = library.libraryID || Zotero.Libraries.userLibraryID;
        
        // The place being listed: a collection or a built-in view. Applied to
        // the main search and, for child categories, to the parent walk below.
        const applyScope = (target: ZoteroSearchWritable) => {
            if (resolvedCollectionId !== null) {
                target.addCondition('collectionID', 'is', String(resolvedCollectionId));
                if (request.recursive !== false) {
                    target.addCondition('recursive', 'true', '');
                }
            } else if (specialCollection !== null) {
                target.addCondition(specialCollection, 'true', '');
            }
        };
        applyScope(search);
        
        // Tag filter: resolve to stored casing; unknown tags error instead of matching nothing.
        // The resolved spelling is kept for the child-expansion filter below, which
        // compares tag names itself and would otherwise re-introduce the casing
        // mismatch this lookup exists to remove.
        let storedTagName: string | null = null;
        if (request.tag) {
            const resolvedTag = await resolveStoredTagName(library.libraryID, library.name, request.tag);
            
            if (!resolvedTag.found) {
                return {
                    type: 'list_items',
                    request_id: request.request_id,
                    items: [],
                    total_count: 0,
                    error: resolvedTag.error,
                    error_code: 'tag_not_found',
                };
            }
            
            storedTagName = resolvedTag.name;
            search.addCondition('tag', 'is', storedTagName);
        }
        
        // Item category: Filter by Zotero item category (regular/attachment/note/annotation)
        const itemCategory = request.item_category ?? 'regular';
        if (itemCategory === 'all') {
            // Do nothing - include all item types
        } else if (itemCategory === 'regular') {
            search.addCondition('itemType', 'isNot', 'attachment');
            search.addCondition('itemType', 'isNot', 'note');
            search.addCondition('itemType', 'isNot', 'annotation');
        } else if (itemCategory === 'attachment' || itemCategory === 'standalone_attachment' || itemCategory === 'table') {
            search.addCondition('itemType', 'is', 'attachment');
        } else if (itemCategory === 'note') {
            search.addCondition('itemType', 'is', 'note');
        } else if (itemCategory === 'annotation') {
            search.addCondition('itemType', 'is', 'annotation');
        }
        
        // Exclude child items for the regular, standalone attachment and table categories.
        // Other notes and attachments are typically child items, so noChildren would hide them.
        if (itemCategory === 'regular' || itemCategory === 'standalone_attachment' || itemCategory === 'table') {
            search.addCondition('noChildren', 'true', '');
        }
        
        // Execute search
        const itemIds = await search.search();

        // Batch fetch all items at once
        const allItems = await Zotero.Items.getAsync(itemIds);
        let validItems = allItems
            .filter((item): item is Zotero.Item => item !== null)
            // Annotation results are not supported by the list_items response
            // schema yet
            .filter(item => !isAnnotationItem(item));

        // A Beaver table is a standalone snapshot: `table` lists only tables,
        // and the file categories (`attachment`, `standalone_attachment`)
        // leave them out. Only items with a table's shape need their
        // `itemData` (the URL) to tell.
        if (itemCategory === 'attachment' || itemCategory === 'standalone_attachment' || itemCategory === 'table') {
            const shaped = validItems.filter(hasTableShape);
            if (shaped.length > 0) {
                await Zotero.Items.loadDataTypes(shaped, ['itemData']);
            }
            const wantTables = itemCategory === 'table';
            validItems = validItems.filter(item => isTableAttachment(item) === wantTables);
        }

        // Zotero's `collectionID is X` only matches items directly in the collection.
        // Child items (notes/attachments) are linked to a collection
        // through their parent, so they aren't returned by the primary search. When
        // a child category is requested with a collection filter, walk the parents
        // and pull their children of the requested type(s). Unfiled Items and
        // Retracted Items hold only top-level items too. My Publications is
        // different: Zotero records each published child itself, and a parent's
        // unpublished children are not part of the view, so it is never walked.
        const wantsChildItems =
            itemCategory === 'note' ||
            itemCategory === 'attachment' ||
            itemCategory === 'all';
        const scopeHoldsTopLevelOnly =
            resolvedCollectionId !== null
            || specialCollection === 'unfiled'
            || specialCollection === 'retracted';

        if (scopeHoldsTopLevelOnly && wantsChildItems) {
            const wantNotes = itemCategory === 'note' || itemCategory === 'all';
            const wantAttachments = itemCategory === 'attachment' || itemCategory === 'all';

            const parentSearch = new Zotero.Search() as unknown as ZoteroSearchWritable;
            parentSearch.libraryID = library.libraryID;
            applyScope(parentSearch);
            parentSearch.addCondition('noChildren', 'true', '');
            parentSearch.addCondition('itemType', 'isNot', 'note');
            parentSearch.addCondition('itemType', 'isNot', 'annotation');
            parentSearch.addCondition('itemType', 'isNot', 'attachment');

            const parentIds = await parentSearch.search();
            const parents = (await Zotero.Items.getAsync(parentIds))
                .filter((p): p is Zotero.Item => p !== null);
            if (parents.length > 0) {
                await Zotero.Items.loadDataTypes(parents, ['childItems']);
            }

            const childIds = new Set<number>();
            for (const parent of parents) {
                if (wantNotes) {
                    for (const id of parent.getNotes()) childIds.add(id);
                }
                if (wantAttachments) {
                    for (const id of parent.getAttachments()) childIds.add(id);
                }
            }

            const existingIds = new Set(validItems.map(i => i.id));
            const newChildIds = [...childIds].filter(id => !existingIds.has(id));

            if (newChildIds.length > 0) {
                const children = (await Zotero.Items.getAsync(newChildIds))
                    .filter((c): c is Zotero.Item => c !== null);

                let filteredChildren = children;
                if (storedTagName) {
                    await Zotero.Items.loadDataTypes(children, ['tags']);
                    const tagExact = storedTagName;
                    filteredChildren = children.filter(c => {
                        const tags = c.getTags?.() ?? [];
                        return tags.some((t: { tag: string }) => t.tag === tagExact);
                    });
                }

                validItems.push(...filteredChildren.filter(child => !isAnnotationItem(child)));
            }
        }

        // include_children: for a 'regular' listing, also return the child notes and
        // attachments that belong to the matched regular items. This is what the model
        // means by "include children" (the items' own attachments/notes) — unlike
        // item_category='all', which also surfaces standalone notes/attachments. Gated
        // by the list_items_include_children feature: the backend only sets the flag for
        // clients that declared support. Children are included regardless of a `tag`
        // filter — the parents already matched it, and a paper's PDF is rarely tagged.
        // With nest_children, only top-level items are sorted and paged, and the
        // children of the page's items are nested on their rows below. Otherwise
        // the children are listed as rows of their own.
        const nestChildren = request.include_children === true
            && request.nest_children === true
            && itemCategory === 'regular';
        if (request.include_children === true && itemCategory === 'regular' && !nestChildren) {
            const regularParents = validItems.filter(item => item.isRegularItem());
            if (regularParents.length > 0) {
                await Zotero.Items.loadDataTypes(regularParents, ['childItems']);
            }

            const childIds = new Set<number>();
            for (const parent of regularParents) {
                for (const id of parent.getNotes()) childIds.add(id);
                for (const id of parent.getAttachments()) childIds.add(id);
            }

            const existingIds = new Set(validItems.map(i => i.id));
            const newChildIds = [...childIds].filter(id => !existingIds.has(id));

            if (newChildIds.length > 0) {
                const children = (await Zotero.Items.getAsync(newChildIds))
                    .filter((c): c is Zotero.Item => c !== null)
                    .filter(child => !isAnnotationItem(child))
                    // A published item's unpublished children are not part of My Publications.
                    .filter(child => specialCollection !== 'publications' || child.inPublications);
                validItems.push(...children);
            }
        }

        // Load item data in bulk for efficiency (include childItems when filtering by attachment)
        const dataTypes = ['primaryData', 'creators', 'itemData'];
        if (request.has_attachments != null) {
            dataTypes.push('childItems');
        }
        if (validItems.length > 0) {
            await Zotero.Items.loadDataTypes(validItems, dataTypes);
        }

        // Post-filter by attachment status if requested
        if (request.has_attachments != null) {
            validItems = validItems.filter(item => {
                // Only apply attachment filter to regular items
                if (!item.isRegularItem()) return true;
                const hasAtt = item.numAttachments() > 0;
                return request.has_attachments ? hasAtt : !hasAtt;
            });
        }

        const totalCount = validItems.length;
        
        // Build items with sort values
        const itemsWithData: { id: number; item: Zotero.Item; sortValue: any }[] = [];
        for (const item of validItems) {
            let sortValue: any;
            switch (request.sort_by) {
                case 'dateAdded':
                    sortValue = item.dateAdded || '';
                    break;
                case 'dateModified':
                    sortValue = item.dateModified || '';
                    break;
                case 'title':
                    try {
                        sortValue = (item.getField('title', false, true) as string) || '';
                    } catch {
                        sortValue = (item.getDisplayTitle?.() || '').toLowerCase();
                    }
                    break;
                case 'creator': {
                    try {
                        const creators = item.getCreators();
                        sortValue = creators.length > 0 ? (creators[0].lastName || '') : '';
                    } catch {
                        sortValue = '';
                    }
                    break;
                }
                case 'year': {
                    try {
                        const date = item.getField('date', false, true) as string;
                        sortValue = extractYear(date) || 0;
                    } catch {
                        sortValue = 0;
                    }
                    break;
                }
                case 'itemType':
                    sortValue = item.itemType || '';
                    break;
                default:
                    sortValue = item.dateModified || '';
            }

            itemsWithData.push({ id: item.id, item, sortValue });
        }
        
        // Sort
        itemsWithData.sort((a, b) => {
            if (a.sortValue < b.sortValue) return request.sort_order === 'asc' ? -1 : 1;
            if (a.sortValue > b.sortValue) return request.sort_order === 'asc' ? 1 : -1;
            return 0;
        });
        
        // Apply pagination
        const paginatedItems = itemsWithData.slice(request.offset, request.offset + request.limit);

        const attachmentItems = paginatedItems
            .map(({ item }) => item)
            .filter((item) => item.isAttachment());
        if (attachmentItems.length) {
            await Zotero.Items.loadDataTypes(attachmentItems, ["childItems"]);
        }

        // Batch-load parent items for child items (notes, attachments)
        const childParentIds = new Set<number>();
        for (const { item } of paginatedItems) {
            if ((item.isNote() || item.isAttachment()) && item.parentItemID) {
                childParentIds.add(item.parentItemID);
            }
        }
        const parentMap = new Map<number, ItemStub>();
        if (childParentIds.size > 0) {
            const parentItems = await Zotero.Items.getAsync([...childParentIds]);
            const validParents = parentItems.filter((p): p is Zotero.Item => p !== null);
            if (validParents.length > 0) {
                await Zotero.Items.loadDataTypes(validParents, ['primaryData', 'itemData', 'creators']);
                validParents.forEach(parent => parentMap.set(parent.id, serializeItemStub(parent)));
            }
        }

        // Build result items
        const items: ListItemsResultItem[] = [];
        const regularRows = new Map<number, RegularListResultItem>();
        // Single-library request; the portable ref is constant across results.
        const libraryRef = libraryRefForLibraryID(library.libraryID) ?? undefined;
        for (const { item } of paginatedItems) {
            if (itemCategory === 'table') {
                const row: TableListResultItem = {
                    result_type: 'table',
                    item_id: modelObjectId(library.libraryID, item.key),
                    library_ref: libraryRef,
                    title: (item.getField('title', false, true) as string) || '',
                    date_added: item.dateAdded,
                    date_modified: item.dateModified,
                };
                items.push(row);
            } else if (item.isNote()) {
                const parentInfo = item.parentItemID ? parentMap.get(item.parentItemID) : null;
                try {
                    items.push(await readWithDataReload(item, ROW_DATA_TYPES, () => serializeNote(item, parentInfo)));
                } catch (error) {
                    logger(`handleListItemsRequest: Degrading unreadable note ${item.key}: ${error}`, 2);
                    items.push(degradedNoteRow(item, parentInfo ?? null));
                }
            } else if (item.isAttachment()) {
                const parentInfo = item.parentItemID ? parentMap.get(item.parentItemID) : null;
                let attachmentItem: AttachmentRowResult;
                try {
                    const attachmentInfo = await getAttachmentInfoForItem(item, {
                        parentItemId: parentInfo?.item_id ?? null,
                        isPrimary: false,
                        includeAnnotationsCount: true,
                        skipWorkerFallback: true,
                    });
                    attachmentItem = {
                        ...attachmentInfo,
                        result_type: 'attachment',
                        parent_title: parentInfo?.title ?? null,
                        parent_item: parentInfo ?? null,
                        date_modified: item.dateModified,
                    };
                } catch (error) {
                    // Isolate the row: a record Zotero cannot read (e.g. a linked
                    // file whose stored path is not valid on this platform) must
                    // degrade to a stub, not empty the whole page.
                    logger(`handleListItemsRequest: Degrading unreadable attachment ${item.key}: ${error}`, 2);
                    attachmentItem = degradedAttachmentRow(item, parentInfo ?? null);
                }
                items.push(attachmentItem);
            } else {
                let regularRow: RegularListResultItem;
                try {
                    regularRow = await readWithDataReload(item, ROW_DATA_TYPES, (): RegularListResultItem => {
                        const creators = item.getCreators();
                        let date = '';
                        try { date = item.getField('date', false, true) as string; } catch { /* */ }
                        let title = '';
                        try { title = item.getField('title', false, true) as string; }
                        catch { title = item.getDisplayTitle?.() || ''; }

                        const row: RegularListResultItem = {
                            result_type: 'regular',
                            item_id: modelObjectId(library.libraryID, item.key),
                            library_ref: libraryRef,
                            item_type: item.itemType,
                            title,
                            creators: formatCreatorsString(creators),
                            year: extractYear(date),
                            date_added: item.dateAdded,
                            date_modified: item.dateModified,
                        };
                        if (request.include_abstract === true) {
                            // getField returns '' both for an empty abstract and for
                            // an item type without the field.
                            row.abstract = (item.getField('abstractNote') as string) || '';
                        }
                        return row;
                    });
                } catch (error) {
                    // Isolate the row so one unreadable record does not empty the page.
                    logger(`handleListItemsRequest: Degrading unreadable item ${item.key}: ${error}`, 2);
                    regularRow = degradedRegularRow(item);
                }
                items.push(regularRow);
                regularRows.set(item.id, regularRow);
            }
        }

        if (nestChildren) {
            const parents = paginatedItems.map(({ item }) => item).filter(item => regularRows.has(item.id));
            try {
                const nested = await loadNestedChildren(parents, specialCollection === 'publications');
                for (const [parentId, children] of nested) {
                    Object.assign(regularRows.get(parentId)!, children);
                }
            } catch (error) {
                // The page stays valid; its rows carry no child lists.
                logger(`handleListItemsRequest: Could not load nested children: ${error}`, 2);
            }
        }
        
        logger(`handleListItemsRequest: Returning ${items.length}/${totalCount} items`, 1);
        
        return {
            type: 'list_items',
            request_id: request.request_id,
            items,
            total_count: totalCount,
            library_name: libraryName,
            collection_name: collectionName,
        };
    } catch (error) {
        logger(`handleListItemsRequest: Error: ${error}`, 1);
        return {
            type: 'list_items',
            request_id: request.request_id,
            items: [],
            total_count: 0,
            error: error instanceof Error ? error.message : String(error),
            error_code: error instanceof CollectionResolutionError ? error.code : 'list_failed',
        };
    }
}
