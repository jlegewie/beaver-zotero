/**
 * Display data for the `edit_item_tags` / `edit_item_collections` approval
 * cards, read while the action is validated.
 *
 * The backend builds each card's view from this preview, so the card itself
 * never reads Zotero. Everything here is advisory: a field that cannot be read
 * is omitted, and a failed lookup never fails the validation.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type {
    ItemEditPreview,
    ItemEditPreviewDisplay,
    ItemEditPreviewItem,
} from '@beaver/agent-core/protocol/agentProtocol';
import { serializeCollectionAncestors, type ResolvedCollection } from '../../collections/collectionIdentity';
import { extractYear, formatCreatorsString } from '../utils';
import { createdTags, recordLibraryTag, similarExistingTags, snapshotAddedTags } from './similarTags';

/** One validated item and the tags it would gain or lose. */
export interface PreviewItem {
    /** Normalized portable item id. */
    id: string;
    item: Zotero.Item;
    addTags: readonly string[];
    removeTags: readonly string[];
}

function readField(item: Zotero.Item, field: string): string {
    try {
        return item.getField(field as any) || '';
    } catch {
        return '';
    }
}

function itemDisplay(item: Zotero.Item): ItemEditPreviewDisplay {
    const display: ItemEditPreviewDisplay = {};
    let title = '';
    try {
        title = item.isNote() ? item.getNoteTitle() : (item.getDisplayTitle?.() || readField(item, 'title'));
    } catch {
        title = readField(item, 'title');
    }
    if (title) display.title = title;
    if (item.isRegularItem()) {
        try {
            const creators = formatCreatorsString(item.getCreators());
            if (creators) display.creators = creators;
        } catch {
            // Creators not loaded: the row shows the title alone.
        }
        const year = extractYear(readField(item, 'date'));
        if (year) display.year = year;
    }
    return display;
}

function previewItem(item: Zotero.Item, parent: Zotero.Item | null): ItemEditPreviewItem {
    const entry: ItemEditPreviewItem = { ...itemDisplay(item) };
    try {
        entry.item_type = Zotero.ItemTypes.getName(item.itemTypeID) || undefined;
    } catch {
        // Unknown type id: the card falls back to a generic icon.
    }
    if (!entry.item_type) delete entry.item_type;
    if (parent) {
        const display = itemDisplay(parent);
        if (Object.keys(display).length > 0) entry.parent = display;
    }
    return entry;
}

/** Item display rows, loading every item's and parent's fields in one pass. */
async function previewItems(items: readonly PreviewItem[]): Promise<ItemEditPreview['items']> {
    const zoteroItems = items.map(entry => entry.item);
    const parents = new Map<number, Zotero.Item>();
    try {
        const parentIDs = [...new Set(zoteroItems.map(item => item.parentItemID).filter((id): id is number => !!id))];
        const loadedParents: Zotero.Item[] = parentIDs.length ? await Zotero.Items.getAsync(parentIDs) : [];
        for (const parent of loadedParents) if (parent) parents.set(parent.id, parent);
        await Zotero.Items.loadDataTypes([...zoteroItems, ...parents.values()], ['itemData', 'creators']);
    } catch (error) {
        logger(`itemEditPreview: loading item data failed: ${error}`, 1);
    }
    const result: ItemEditPreview['items'] = {};
    for (const { id, item } of items) {
        try {
            result[id] = previewItem(item, item.parentItemID ? parents.get(item.parentItemID) ?? null : null);
        } catch (error) {
            logger(`itemEditPreview: no display for ${id}: ${error}`, 1);
            result[id] = {};
        }
    }
    return result;
}

/** Collection names and, for nested collections, their path including the name. */
function previewCollections(collections: Iterable<ResolvedCollection>): NonNullable<ItemEditPreview['collections']> {
    const result: NonNullable<ItemEditPreview['collections']> = {};
    for (const entry of collections) {
        const ancestors = serializeCollectionAncestors(entry.collection);
        result[entry.collectionId] = {
            name: entry.name,
            ...(ancestors?.length ? { path: [...ancestors.map(ancestor => ancestor.name), entry.name].join(' / ') } : {}),
        };
    }
    return result;
}

/**
 * The added tags each library does not have yet, and the existing spellings
 * they nearly match. `new_tags` is omitted when a library's lookup fails,
 * since "new" is then unknown.
 */
async function previewTags(items: readonly PreviewItem[]): Promise<Pick<ItemEditPreview, 'new_tags' | 'similar_tags'>> {
    const { added, snapshots } = await snapshotAddedTags(
        items.map(({ item, addTags }) => ({ libraryID: item.libraryID, addTags })));
    if (added.size === 0) return {};
    const newTags = createdTags(added, snapshots) ?? [];
    const removed = new Map<number, Set<string>>();
    for (const { item, removeTags } of items) {
        for (const tag of removeTags) recordLibraryTag(removed, item.libraryID, tag);
    }
    const similar = similarExistingTags(added, snapshots, removed, 'preview');
    return {
        ...(newTags.length > 0 ? { new_tags: newTags } : {}),
        ...(similar.length > 0 ? { similar_tags: similar } : {}),
    };
}

/** The validate-time preview of an `edit_item_tags` call. */
export async function buildItemTagEditPreview(items: readonly PreviewItem[]): Promise<ItemEditPreview> {
    return { items: await previewItems(items), ...(await previewTags(items)) };
}

/** The validate-time preview of an `edit_item_collections` call. */
export async function buildItemCollectionEditPreview(
    items: readonly PreviewItem[],
    collections: Iterable<ResolvedCollection>,
): Promise<ItemEditPreview> {
    const preview: ItemEditPreview = { items: await previewItems(items) };
    try {
        preview.collections = previewCollections(collections);
    } catch (error) {
        logger(`itemEditPreview: collection paths failed: ${error}`, 1);
    }
    return preview;
}
