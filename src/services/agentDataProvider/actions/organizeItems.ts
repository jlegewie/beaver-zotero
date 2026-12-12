import { formatCollectionId, CollectionResolutionError, resolveCollection, type ResolvedCollection } from '../../collections/collectionIdentity';
import { assertLibraryWritable, collectionDeletedSinceValidationMessage, resolveOrganizeLibrary, resolveCollectionMemberships, recheckCollection, recheckCollectionIfPresent } from '../../collections/collectionMutations';
import { logger } from '@beaver/agent-core/platform/logger';
import { WSAgentActionExecuteResponse, WSAgentActionValidateResponse } from '@beaver/agent-core/protocol/agentProtocol';
import type {
    EditItemCollectionsResultData,
    EditItemTagsResultData,
    ItemChange,
    OrganizeItemsResultData,
} from '@beaver/agent-core/types/agentActions/base';
import { libraryRefForLibraryID, modelObjectId, parseItemReference, resolveItemReference, resolveLibraryRef } from '../../../utils/libraryIdentity';
import { TimingAccumulator } from '../../../utils/timing';
import type { ActionExecuteRequest, ActionValidateRequest } from '../operationContext';
import { TimeoutContext, TimeoutError, checkAborted } from '../timeout';
import { excludedLibraryMessage, getDeferredToolPreference } from '../utils';
import { actionError, assertLibraryNotExcluded, toExecuteResponse } from './actionExecution';
import { buildItemCollectionEditPreview, buildItemTagEditPreview, type PreviewItem } from './itemEditPreview';
import { createdTags, similarExistingTags, snapshotAddedTags } from './similarTags';
import { TABLE_EMOJI_TAG, TABLE_TAG, loadIsTableAttachment } from '../../artifacts/tableItemIdentity';

/**
 * The action types that add or remove tags and collection memberships on items.
 *
 * `organize_items` sends one change for a list of items. Its successors send a
 * per-item plan, one dimension each: `edit_item_tags` changes tags,
 * `edit_item_collections` collection memberships. All three run through the
 * same validator, executor and transaction.
 */
export type ItemChangeActionType = 'organize_items' | 'edit_item_tags' | 'edit_item_collections';

export const MAX_ITEM_CHANGE_ITEMS = 100;

/** One item's requested changes. Collection refs are as sent (qualified or bare). */
interface PlannedItemChange {
    itemId: string;
    addTags: string[];
    removeTags: string[];
    addCollections: string[];
    removeCollections: string[];
}

/** Tag names as Zotero stores them (`Zotero.Tags.cleanData`): trimmed, NFC. */
const uniqueTags = (values: unknown): string[] =>
    unique(Array.isArray(values) ? values.map((value) => (typeof value === 'string' ? value.trim().normalize() : value)) : values);

const unique = (values: unknown): string[] =>
    Array.isArray(values) ? [...new Set(values.filter((value): value is string => typeof value === 'string' && value.length > 0))] : [];

/**
 * Tags or collections one item both gains and loses. The backend rejects these
 * by exact string; spellings that canonicalize to the same tag, or aliases of
 * one item or collection, only meet here.
 */
function opposingChanges(add: readonly string[], remove: readonly string[]): string[] {
    const removed = new Set(remove);
    return add.filter((value) => removed.has(value));
}

function opposingChangesMessage(itemId: string, kind: 'tag' | 'collection', values: string[]): string {
    return `Item '${itemId}' both adds and removes the ${kind}${values.length > 1 ? 's' : ''} ${values.map((value) => `'${value}'`).join(', ')}. `
        + `Keep each ${kind} in only one of the two lists.`;
}

function hasTagChanges(entry: PlannedItemChange): boolean {
    return entry.addTags.length > 0 || entry.removeTags.length > 0;
}

function hasCollectionChanges(entry: PlannedItemChange): boolean {
    return entry.addCollections.length > 0 || entry.removeCollections.length > 0;
}

function mergeInto(target: PlannedItemChange, source: PlannedItemChange): void {
    target.addTags = [...new Set([...target.addTags, ...source.addTags])];
    target.removeTags = [...new Set([...target.removeTags, ...source.removeTags])];
    target.addCollections = [...new Set([...target.addCollections, ...source.addCollections])];
    target.removeCollections = [...new Set([...target.removeCollections, ...source.removeCollections])];
}

/**
 * The per-item plan of any item-change payload, one entry per distinct item
 * id in first-appearance order. A legacy `organize_items` payload gives every
 * item the same change.
 */
function itemChangePlan(actionType: ItemChangeActionType, data: Record<string, any>): PlannedItemChange[] {
    const plan = new Map<string, PlannedItemChange>();
    const add = (entry: PlannedItemChange) => {
        const existing = plan.get(entry.itemId);
        if (existing) mergeInto(existing, entry);
        else plan.set(entry.itemId, entry);
    };
    if (actionType === 'organize_items') {
        // Raw names, as organize_items has always applied and undone them.
        const addTags = unique(data.tags?.add);
        const removeTags = unique(data.tags?.remove);
        const addCollections = unique(data.collections?.add);
        const removeCollections = unique(data.collections?.remove);
        for (const itemId of unique(data.item_ids)) {
            add({ itemId, addTags, removeTags, addCollections, removeCollections });
        }
        return [...plan.values()];
    }
    const isTags = actionType === 'edit_item_tags';
    for (const raw of Array.isArray(data.items) ? data.items : []) {
        if (!raw || typeof raw.item_id !== 'string' || !raw.item_id) continue;
        add({
            itemId: raw.item_id,
            addTags: isTags ? uniqueTags(raw.add_tags) : [],
            removeTags: isTags ? uniqueTags(raw.remove_tags) : [],
            addCollections: isTags ? [] : unique(raw.add_to_collections),
            removeCollections: isTags ? [] : unique(raw.remove_from_collections),
        });
    }
    return [...plan.values()];
}

/**
 * Load the item data a tag or collection change reads and writes. A lookup
 * returns only primary data for an item of a library Zotero has not opened
 * yet, and `getTags()` / `getCollections()` throw until these are loaded.
 */
export async function loadItemChangeData(items: Zotero.Item[]): Promise<void> {
    if (items.length > 0) await Zotero.Items.loadDataTypes(items, ['tags', 'collections']);
}

/** A collection ref qualified with the item's library when it was sent bare. */
function qualifiedCollectionRef(reference: string, libraryID: number): string {
    return parseItemReference(reference) ? reference : `${libraryID}-${reference}`;
}

/**
 * Restore in-memory tags and collections on items after a transaction rollback.
 * The DB transaction rolls back automatically, but in-memory item objects still
 * carry the modifications — this restores them to prevent leaking into future saves.
 */
function restoreItemSnapshots(
    snapshots: Map<string, { item: any; tags: Array<{ tag: string; type?: number }>; allCollections: number[] }>,
): void {
    for (const [, snap] of snapshots) {
        try {
            snap.item.setTags(snap.tags);
            snap.item.setCollections(snap.allCollections);
        } catch (_) {
            // Best-effort restoration
        }
    }
}

function invalidResponse(request: ActionValidateRequest, error: string, errorCode: string): WSAgentActionValidateResponse {
    return {
        type: 'agent_action_validate_response',
        request_id: request.request_id,
        valid: false,
        error,
        error_code: errorCode,
        preference: 'always_ask',
    };
}

type ItemIssue = { message: string; code: string };

/**
 * All per-item and per-collection problems as one validation error: each
 * message ends in a period, several are numbered, and the code is the single
 * shared one or `multiple_item_errors`. A library-exclusion code is kept even
 * when mixed with other problems, since it marks an access-control boundary.
 */
function issuesResponse(request: ActionValidateRequest, issues: ItemIssue[]): WSAgentActionValidateResponse {
    const codes = issues.map((issue) => issue.code);
    const uniqueCodes = new Set(codes);
    const exclusionCode = codes.find((c) => c === 'library_not_searchable' || c === 'library_excluded');
    const normalized = issues.map((issue) => (/[.!?]$/.test(issue.message) ? issue.message : `${issue.message}.`));
    return invalidResponse(
        request,
        normalized.length === 1
            ? normalized[0]
            : `${normalized.length} problems found:\n` + normalized.map((p, i) => `${i + 1}. ${p}`).join('\n'),
        uniqueCodes.size === 1 ? [...uniqueCodes][0] : (exclusionCode ?? 'multiple_item_errors'),
    );
}

/**
 * Item-level problems of one validated item, by action type, or null when the
 * item may receive its change.
 */
function itemTypeIssue(actionType: ItemChangeActionType, entry: PlannedItemChange, item: Zotero.Item, parsed: { library_ref?: string | null; library_id?: number }): ItemIssue | null {
    const itemId = entry.itemId;
    const itemType = () => Zotero.ItemTypes.getName(item.itemTypeID);
    if (actionType === 'edit_item_tags' && item.isAnnotation()) {
        return {
            message: `Item '${itemId}' is an annotation. Tag annotations with edit_annotations.`,
            code: 'annotation_not_supported',
        };
    }
    // organize_items also tags annotations; edit_item_tags sends them to edit_annotations.
    const tagTypes = actionType === 'organize_items'
        ? 'regular items, attachments, notes, and annotations'
        : 'regular items, attachments, and notes';
    if (hasTagChanges(entry) && !item.isRegularItem() && !item.isAttachment() && !item.isNote()
        && !(actionType === 'organize_items' && item.isAnnotation())) {
        return {
            message: `Item '${itemId}' is an ${itemType()}. Tags can only be added to or removed from ${tagTypes}.`,
            code: 'item_type_not_supported',
        };
    }
    if (hasCollectionChanges(entry) && !item.isRegularItem() && !item.isAttachment() && !item.isNote()) {
        return {
            message: `Item '${itemId}' is an ${itemType()}. Collections can only be added to or removed from top-level regular items, attachments or notes. Use the parent item instead.`,
            code: 'item_type_not_supported',
        };
    }
    if (hasCollectionChanges(entry) && !item.isTopLevelItem()) {
        // Echo the same prefix form the model sent so the id stays actionable.
        const parentId = `${parsed.library_ref ?? parsed.library_id}-${item.parentKey}`;
        return {
            message: `Item '${itemId}' is a child ${itemType()} and cannot be added to or removed from collections directly. Only top-level items can be added or removed from collections. Use the parent item '${parentId}' instead.`,
            code: 'item_not_top_level',
        };
    }
    return null;
}

/**
 * The tags that mark an item as a Beaver table. Without `beaver-table` a table
 * drops out of the Tables list; the emoji paints its row in the items list.
 */
const TABLE_MARK_TAGS: readonly string[] = [TABLE_TAG, TABLE_EMOJI_TAG];

/** A removal of a Beaver table's mark tags, or null when the change keeps them. */
async function tableMarkIssue(itemId: string, item: Zotero.Item, removeTags: readonly string[]): Promise<ItemIssue | null> {
    const marks = removeTags.filter((tag) => TABLE_MARK_TAGS.includes(tag));
    if (marks.length === 0 || !(await loadIsTableAttachment(item))) return null;
    return {
        message: `Item '${itemId}' is a Beaver table, and its tag${marks.length > 1 ? 's' : ''} '${marks.join("', '")}' mark${marks.length > 1 ? '' : 's'} it as one. Leave ${marks.length > 1 ? 'them' : 'it'} out of the tags to remove`,
        code: 'protected_tag',
    };
}

/** A validated item: its normalized id, the item, and its plan entry. */
interface ValidatedItem {
    normalizedId: string;
    item: Zotero.Item;
    entry: PlannedItemChange;
    parsed: { library_ref?: string | null; library_id?: number };
}

/**
 * Check that one plan entry's item exists on this device, in a searchable
 * and editable library, and is of a type the action changes.
 */
async function validateItem(
    actionType: ItemChangeActionType,
    entry: PlannedItemChange,
    searchableLibraryIds: readonly number[],
): Promise<ValidatedItem | ItemIssue> {
    const itemId = entry.itemId;
    // Accept both the portable "<library_ref>-<key>" grammar and the legacy
    // "<library_id>-<key>" numeric grammar.
    const parsed = parseItemReference(itemId);
    if (!parsed) {
        return { message: `Invalid item_id format: ${itemId}. Expected 'library_id-zotero_key'`, code: 'invalid_item_id' };
    }
    // Resolve to a device-local libraryID (library_ref wins; legacy numeric
    // falls back). null => a portable group ref not present on this device.
    const libraryId = resolveLibraryRef(parsed);
    if (libraryId == null) {
        return { message: `Item not found: ${itemId}. This library isn't available on this computer.`, code: 'library_unavailable' };
    }
    const library = Zotero.Libraries.get(libraryId);
    if (!library) {
        return { message: `Library not found for item: ${itemId}`, code: 'library_not_found' };
    }
    if (!searchableLibraryIds.includes(libraryId)) {
        return { message: `Item '${itemId}': ${excludedLibraryMessage(libraryId)}`, code: 'library_not_searchable' };
    }
    if (!library.editable) {
        return { message: `Item '${itemId}': library '${library.name}' is read-only`, code: 'library_not_editable' };
    }
    const resolved = await resolveItemReference(parsed);
    if (resolved.status === 'library_unavailable') {
        return { message: `Item not found: ${itemId}. This library isn't available on this computer.`, code: 'library_unavailable' };
    }
    if (resolved.status === 'not_found') {
        return { message: `Item not found: ${itemId}`, code: 'item_not_found' };
    }
    const item = resolved.item;
    const typeIssue = itemTypeIssue(actionType, entry, item, parsed);
    if (typeIssue) return typeIssue;
    // Portable id derived from the resolved item (authoritative). Falls back
    // to the numeric libraryID only for non-portable libraries (e.g. feeds),
    // which can't reach here anyway (not searchable/editable).
    return { normalizedId: modelObjectId(item.libraryID, item.key), item, entry, parsed };
}

/** Collection keys of a top-level item's memberships; empty for child items. */
function membershipKeys(item: Zotero.Item): string[] {
    if (!item.isTopLevelItem()) return [];
    return item.getCollections()
        .map((collectionId: number) => Zotero.Collections.get(collectionId) || null)
        .map((collection) => collection?.key)
        .filter((key): key is string => !!key);
}

/** Portable ids of the collections an item is in. */
function membershipIds(item: Zotero.Item): string[] {
    return membershipKeys(item).map((key) => formatCollectionId(item.libraryID, key));
}

/**
 * Resolve one item's collection refs in that item's own library.
 *
 * A collection of another library is a `collection_library_mismatch` naming
 * the item, the collection and both libraries; one that does not exist is
 * `collection_not_found`.
 */
function resolveItemCollections(
    validated: ValidatedItem,
    references: readonly string[],
    resolved: Map<string, ResolvedCollection | CollectionResolutionError>,
): { collections: ResolvedCollection[]; issues: ItemIssue[] } {
    const { item, normalizedId } = validated;
    const collections: ResolvedCollection[] = [];
    const issues: ItemIssue[] = [];
    for (const reference of references) {
        const parsed = parseItemReference(reference);
        const collectionLibrary = parsed ? resolveLibraryRef(parsed) : item.libraryID;
        if (collectionLibrary != null && collectionLibrary !== item.libraryID) {
            const itemLibrary = libraryRefForLibraryID(item.libraryID) ?? String(item.libraryID);
            // Name the collection's library only when Beaver may see it; never
            // reveal an excluded library's mapping.
            const visible = Zotero.Beaver?.searchableLibraryIds?.includes(collectionLibrary);
            const otherLibrary = visible ? (libraryRefForLibraryID(collectionLibrary) ?? parsed?.library_ref) : null;
            issues.push({
                message: `Collection '${reference}'${otherLibrary ? ` is in library '${otherLibrary}', but item '${normalizedId}' is in library '${itemLibrary}'` : ` is not in the library of item '${normalizedId}' (library '${itemLibrary}')`}. `
                    + 'An item can only be filed into collections of its own library. Use a collection from that library, or move this item into a separate entry.',
                code: 'collection_library_mismatch',
            });
            continue;
        }
        // Many items usually share a few collections: resolve each once per library.
        const cacheKey = `${item.libraryID}\u0000${reference}`;
        let entry = resolved.get(cacheKey);
        if (!entry) {
            try {
                entry = resolveCollection(qualifiedCollectionRef(reference, item.libraryID),
                    { libraryID: item.libraryID, displayReference: reference });
            } catch (error) {
                if (!(error instanceof CollectionResolutionError)) throw error;
                entry = error;
            }
            resolved.set(cacheKey, entry);
        }
        if (entry instanceof CollectionResolutionError) issues.push({ message: entry.message, code: entry.code });
        else collections.push(entry);
    }
    return { collections, issues };
}

/**
 * Validate an item-change action.
 *
 * Checks that every item exists and is in an editable library, and returns
 * each item's current tags and/or collections (for undo and for the card's
 * no-op detection) and the normalized plan the backend persists and executes.
 *
 * Every per-item problem (bad format, missing item, unavailable/excluded/
 * read-only library, unsupported item type, collection problems) is collected
 * across the whole call before returning, so a call with several bad ids
 * reports all of them in a single error.
 */
export async function validateItemChangesAction(
    actionType: ItemChangeActionType,
    request: ActionValidateRequest,
): Promise<WSAgentActionValidateResponse> {
    const requested = itemChangePlan(actionType, request.action_data);
    // An item-edit entry without changes asks for nothing; organize_items
    // checks its one shared change below.
    const plan = actionType === 'organize_items'
        ? requested
        : requested.filter((entry) => hasTagChanges(entry) || hasCollectionChanges(entry));

    if (requested.length === 0) {
        return invalidResponse(request, 'At least one item_id must be provided', 'no_items');
    }
    if (plan.length === 0) {
        return invalidResponse(request,
            actionType === 'edit_item_tags'
                ? 'No tag changes: give add_tags or remove_tags for at least one item.'
                : 'No collection changes: give add_to_collections or remove_from_collections for at least one item.',
            'no_changes');
    }
    if (plan.length > MAX_ITEM_CHANGE_ITEMS) {
        return invalidResponse(request,
            actionType === 'organize_items'
                ? 'Maximum 100 items can be organized at once'
                : `Maximum ${MAX_ITEM_CHANGE_ITEMS} items per call; this call has ${plan.length}. Split the job into calls of at most ${MAX_ITEM_CHANGE_ITEMS} items.`,
            'too_many_items');
    }
    if (actionType === 'organize_items' && !hasTagChanges(plan[0]) && !hasCollectionChanges(plan[0])) {
        return invalidResponse(request, 'At least one tag or collection change must be specified', 'no_changes');
    }

    const searchableLibraryIds = (Zotero.Beaver.libraryScopeInitialized ? (Zotero.Beaver.searchableLibraryIds ?? []) : []);
    const issues: ItemIssue[] = [];
    // Validated items by normalized id: a legacy numeric id and its portable
    // spelling name the same item and merge into one entry.
    const validated = new Map<string, ValidatedItem>();
    for (const entry of plan) {
        const result = await validateItem(actionType, entry, searchableLibraryIds);
        if ('code' in result) {
            issues.push(result);
            continue;
        }
        const existing = validated.get(result.normalizedId);
        if (existing) mergeInto(existing.entry, { ...entry, itemId: existing.entry.itemId });
        else validated.set(result.normalizedId, { ...result, entry: { ...entry } });
    }
    const items = [...validated.values()];
    await loadItemChangeData(items.map(({ item }) => item));
    for (const { normalizedId, item, entry } of items) {
        const issue = await tableMarkIssue(normalizedId, item, entry.removeTags);
        if (issue) issues.push(issue);
    }

    if (actionType === 'organize_items') {
        return validateOrganizeCollections(request, items, issues);
    }

    // Collections resolve per item, in that item's own library, so a call may
    // span libraries. Identical messages (a missing collection several items
    // name) are reported once.
    const collections = new Map<string, ResolvedCollection>();
    const resolvedRefs = new Map<string, { add: string[]; remove: string[] }>();
    if (actionType === 'edit_item_collections') {
        const resolved = new Map<string, ResolvedCollection | CollectionResolutionError>();
        for (const entry of items) {
            const added = resolveItemCollections(entry, entry.entry.addCollections, resolved);
            const removed = resolveItemCollections(entry, entry.entry.removeCollections, resolved);
            for (const issue of [...added.issues, ...removed.issues]) {
                if (!issues.some((existing) => existing.message === issue.message)) issues.push(issue);
            }
            for (const collection of [...added.collections, ...removed.collections]) {
                collections.set(collection.collectionId, collection);
            }
            const refs = {
                add: [...new Set(added.collections.map((collection) => collection.collectionId))],
                remove: [...new Set(removed.collections.map((collection) => collection.collectionId))],
            };
            const opposing = opposingChanges(refs.add, refs.remove);
            if (opposing.length > 0) {
                issues.push({ message: opposingChangesMessage(entry.normalizedId, 'collection', opposing), code: 'opposing_changes' });
            }
            resolvedRefs.set(entry.normalizedId, refs);
        }
    }
    if (actionType === 'edit_item_tags') {
        for (const { normalizedId, entry } of items) {
            const opposing = opposingChanges(entry.addTags, entry.removeTags);
            if (opposing.length > 0) {
                issues.push({ message: opposingChangesMessage(normalizedId, 'tag', opposing), code: 'opposing_changes' });
            }
        }
    }
    if (issues.length > 0) return issuesResponse(request, issues);

    const isTags = actionType === 'edit_item_tags';
    const currentState: Record<string, { tags: string[] } | { collections: string[] }> = {};
    const normalizedItems: Record<string, unknown>[] = [];
    for (const { normalizedId, item, entry } of items) {
        if (isTags) {
            currentState[normalizedId] = { tags: item.getTags().map((tag: { tag: string }) => tag.tag) };
            normalizedItems.push({
                item_id: normalizedId,
                ...(entry.addTags.length ? { add_tags: entry.addTags } : {}),
                ...(entry.removeTags.length ? { remove_tags: entry.removeTags } : {}),
            });
        } else {
            const refs = resolvedRefs.get(normalizedId)!;
            currentState[normalizedId] = { collections: membershipIds(item) };
            normalizedItems.push({
                item_id: normalizedId,
                ...(refs.add.length ? { add_to_collections: refs.add } : {}),
                ...(refs.remove.length ? { remove_from_collections: refs.remove } : {}),
            });
        }
    }

    const previewItems: PreviewItem[] = items.map(({ normalizedId, item, entry }) => ({
        id: normalizedId, item, addTags: entry.addTags, removeTags: entry.removeTags,
    }));
    const preview = isTags
        ? await buildItemTagEditPreview(previewItems)
        : await buildItemCollectionEditPreview(previewItems, collections.values());

    return {
        type: 'agent_action_validate_response',
        request_id: request.request_id,
        valid: true,
        current_value: currentState,
        normalized_action_data: { items: normalizedItems },
        item_edit_preview: preview,
        preference: getDeferredToolPreference(actionType, undefined, request.operation),
    };
}

/**
 * The `organize_items` tail of validation: every item of a collection change
 * must share one library, whose collections the keys resolve in.
 */
function validateOrganizeCollections(
    request: ActionValidateRequest,
    items: ValidatedItem[],
    issues: ItemIssue[],
): WSAgentActionValidateResponse {
    const data = request.action_data as { collections?: { add?: string[]; remove?: string[] } | null };
    const collections = data.collections ? { ...data.collections } : data.collections;
    const hasCollections = items.length > 0 ? hasCollectionChanges(items[0].entry) : false;
    const collectionNames: Record<string, string> = {};
    // Only meaningful once at least one item resolved — with zero valid items
    // there's no library to scope the check against, and the item issues are
    // already terminal on their own.
    if (hasCollections) {
        const libraryIds = new Set(items.map(({ item }) => item.libraryID));
        if (libraryIds.size > 1) {
            issues.push({
                message: 'Collection changes require all items to be in the same library. Items span multiple libraries.',
                code: 'mixed_libraries_for_collections',
            });
        } else {
            const libraryId = [...libraryIds][0];
            try {
                for (const operation of ['add', 'remove'] as const) {
                    const resolved = resolveCollectionMemberships(collections?.[operation] ?? [], libraryId);
                    if (collections?.[operation]) collections[operation] = resolved.map(entry => entry.key);
                    for (const entry of resolved) {
                        collectionNames[entry.key] = entry.name;
                        collectionNames[entry.collectionId] = entry.name;
                    }
                }
            } catch (error) {
                if (!(error instanceof CollectionResolutionError)) throw error;
                issues.push({ message: error.message, code: error.code });
            }
        }
    }
    if (issues.length > 0) return issuesResponse(request, issues);

    // Key current state (and the returned item ids) by the portable id so
    // undo / current-state stay consistent with the persisted proposed_data.
    const currentState: Record<string, { tags: string[]; collections: string[] }> = {};
    for (const { normalizedId, item } of items) {
        currentState[normalizedId] = {
            tags: item.getTags().map((t: { tag: string }) => t.tag),
            collections: membershipKeys(item),
        };
    }
    return {
        type: 'agent_action_validate_response',
        request_id: request.request_id,
        valid: true,
        current_value: currentState,
        // Return the portable ids so the backend persists + replays them instead
        // of the model-authored device-local ids (the validate-time enrichment seam).
        normalized_action_data: { item_ids: items.map(({ normalizedId }) => normalizedId), ...(hasCollections ? { collections } : {}) },
        // Omitted for tag-only actions, which touch no collection.
        collection_names: Object.keys(collectionNames).length > 0 ? collectionNames : undefined,
        preference: getDeferredToolPreference('organize_items', undefined, request.operation),
    };
}

/** Validate an organize_items action. */
export function validateOrganizeItemsAction(request: ActionValidateRequest): Promise<WSAgentActionValidateResponse> {
    return validateItemChangesAction('organize_items', request);
}

type ItemChangeResultData = OrganizeItemsResultData | EditItemTagsResultData | EditItemCollectionsResultData;

/**
 * Add and remove tags and collection memberships on a set of items and return
 * the action's `result_data`.
 *
 * All modifications are batched in a single database transaction: if any item
 * fails to save, the whole change rolls back and the items' in-memory state is
 * restored. Items that don't exist on this device are listed in
 * `skipped_items`, and items that already held every requested change in
 * `unchanged_items`; neither is an error. An excluded or read-only library
 * fails the action before anything is written.
 */
export async function applyItemChanges(
    actionType: ItemChangeActionType,
    data: Record<string, any>,
    ctx: TimeoutContext,
    hooks: { timing?: Record<string, number> } = {},
): Promise<ItemChangeResultData> {
    const start = Date.now();
    const ta = new TimingAccumulator();
    // tx_total_ms (wall-clock around executeTransaction) minus tx_work_ms
    // (time inside the callback) = SQLite write-queue wait. Concurrent calls
    // serialize on the single writer, so this gap is the answer to "is the
    // slowness queue-wait or actual work?"
    const counts: Record<string, number> = {};
    try {
        return await applyPlan(actionType, data, ctx, ta, start, counts);
    } finally {
        if (hooks.timing) Object.assign(hooks.timing, { total_ms: Date.now() - start, ...ta.getAll(), ...counts });
    }
}

/** A collection resolved for the write, keyed by library and the ref as sent. */
type ResolvedTargets = Map<string, { key: string; id: number }>;
const targetKey = (libraryID: number, reference: string) => `${libraryID}\u0000${reference}`;

/**
 * Re-check, right before the write, every collection the plan names.
 *
 * An "add" whose collection no longer resolves fails the call before anything
 * is written: the per-item loop would silently do nothing for it and still
 * report the item as handled, leaving the caller to treat incomplete work as
 * complete. A missing REMOVE target needs no such guard — an item cannot be in
 * a collection that no longer exists, so the requested state already holds.
 */
function recheckTargets(
    actionType: ItemChangeActionType,
    references: { add: Set<string>; remove: Set<string> },
    libraryID: number,
    ctx: TimeoutContext,
    added: ResolvedTargets,
    removed: ResolvedTargets,
): void {
    for (const reference of references.add) {
        checkAborted(ctx, `${actionType}:collection_resolve`);
        try {
            const entry = recheckCollection(reference, libraryID);
            added.set(targetKey(libraryID, reference), { key: entry.key, id: entry.collection.id });
        } catch (error) {
            if (error instanceof CollectionResolutionError && error.code === 'collection_not_found') {
                throw actionError('collection_not_found', collectionDeletedSinceValidationMessage('Collection', reference),
                    { userMessage: `Collection not found: ${reference}` });
            }
            throw error;
        }
    }
    checkAborted(ctx, `${actionType}:collection_resolve`);
    for (const reference of references.remove) {
        const entry = recheckCollectionIfPresent(reference, libraryID);
        if (entry) removed.set(targetKey(libraryID, reference), { key: entry.key, id: entry.collection.id });
    }
}

/** Per action type: the verb of its transaction error and its execute log label. */
const ACTION_LABELS: Record<ItemChangeActionType, { verb: string; log: string }> = {
    organize_items: { verb: 'organize items', log: 'executeOrganizeItemsAction' },
    edit_item_tags: { verb: 'edit item tags', log: 'executeEditItemTagsAction' },
    edit_item_collections: { verb: 'edit item collections', log: 'executeEditItemCollectionsAction' },
};

async function applyPlan(
    actionType: ItemChangeActionType,
    data: Record<string, any>,
    ctx: TimeoutContext,
    ta: TimingAccumulator,
    start: number,
    counts: Record<string, number>,
): Promise<ItemChangeResultData> {
    // One entry per distinct item id. Processing the same id twice would make
    // the second pass read the state the first pass just wrote, so the item
    // would be counted as modified AND listed as unchanged.
    const plan = itemChangePlan(actionType, data);
    const anyCollectionChanges = plan.some(hasCollectionChanges);
    if (actionType !== 'organize_items') {
        for (const entry of plan) {
            const tags = opposingChanges(entry.addTags, entry.removeTags);
            if (tags.length > 0) throw actionError('opposing_changes', opposingChangesMessage(entry.itemId, 'tag', tags));
        }
    }

    // TOCTOU guard: never mutate items in a library the user excluded from
    // Beaver or that became read-only, even if validation passed earlier or
    // the action waited for approval. Tag-only changes need no portable
    // library identity; collection refs do.
    const planLibrary = new Map<string, number>();
    for (const entry of plan) {
        const parsed = parseItemReference(entry.itemId);
        if (!parsed) continue; // malformed → skipped in the main loop
        const libraryId = resolveLibraryRef(parsed);
        if (libraryId == null) continue; // library not on this device → skipped in the main loop
        planLibrary.set(entry.itemId, libraryId);
        assertLibraryNotExcluded(libraryId);
        assertLibraryWritable(libraryId, { requirePortable: hasCollectionChanges(entry) });
    }

    // Resolve collection refs to objects once, before opening the write
    // transaction. organize_items keeps its single-library rule; the item-edit
    // actions resolve each item's refs in that item's library.
    const addTargets: ResolvedTargets = new Map();
    const removeTargets: ResolvedTargets = new Map();
    // Library organize_items resolved its keys against; null when no requested
    // item exists on this device (every item is skipped below).
    const collectionLibraryId = actionType === 'organize_items' && anyCollectionChanges
        ? await resolveOrganizeLibrary(plan.map((entry) => entry.itemId), true)
        : null;
    if (anyCollectionChanges) {
        await ta.track('collection_resolve_ms', async () => {
            const byLibrary = new Map<number, { add: Set<string>; remove: Set<string> }>();
            for (const entry of plan) {
                const libraryId = actionType === 'organize_items' ? collectionLibraryId : planLibrary.get(entry.itemId);
                if (libraryId == null || !hasCollectionChanges(entry)) continue;
                const refs = byLibrary.get(libraryId) ?? { add: new Set<string>(), remove: new Set<string>() };
                for (const reference of entry.addCollections) refs.add.add(reference);
                for (const reference of entry.removeCollections) refs.remove.add(reference);
                byLibrary.set(libraryId, refs);
            }
            for (const [libraryId, refs] of byLibrary) {
                recheckTargets(actionType, refs, libraryId, ctx, addTargets, removeTargets);
            }
        });
        // Two spellings of one collection (a portable and a legacy id) only
        // meet once resolved: refuse an item that would gain and lose it.
        if (actionType === 'edit_item_collections') {
            for (const entry of plan) {
                const libraryId = planLibrary.get(entry.itemId);
                if (libraryId == null) continue;
                const ids = (refs: string[], targets: ResolvedTargets) => refs
                    .map((reference) => targets.get(targetKey(libraryId, reference)))
                    .filter((target): target is { key: string; id: number } => !!target)
                    .map((target) => formatCollectionId(libraryId, target.key));
                const opposing = opposingChanges(ids(entry.addCollections, addTargets), ids(entry.removeCollections, removeTargets));
                if (opposing.length > 0) {
                    throw actionError('opposing_changes', opposingChangesMessage(entry.itemId, 'collection', opposing));
                }
            }
        }
    }

    // Which added tags each library already has, and its other spellings of
    // the new ones, read before the write so "new" means new to the library.
    // Advisory: a failed lookup only drops the note.
    const { snapshots: similarSnapshots } = await ta.track('similar_tags_ms', () => snapshotAddedTags(
        plan.flatMap((entry) => {
            const libraryID = planLibrary.get(entry.itemId);
            return libraryID == null ? [] : [{ libraryID, addTags: entry.addTags }];
        })));

    let itemsModified = 0;
    const skippedItems: string[] = [];
    // Items found on this device that already held every requested change, so
    // nothing was written for them. Reported per item, not just as the
    // itemsModified shortfall: a caller tracking a large job needs to know WHICH
    // items it left alone, or it counts a no-op as work done.
    const unchangedItems: string[] = [];
    // Actual changes (not requested changes), for undo and the result.
    const actualTagsAdded = new Set<string>();
    const tagsAddedByLibrary = new Map<number, Set<string>>();
    const actualTagsRemoved = new Set<string>();
    // organize_items records collection keys; the item-edit actions portable ids.
    const actualCollectionsAdded = new Set<string>();
    const actualCollectionsRemoved = new Set<string>();
    const itemChanges: Record<string, ItemChange> = {};

    // Snapshot in-memory state for rollback after transaction failure.
    const itemSnapshots = new Map<string, {
        item: any;
        tags: Array<{ tag: string; type?: number }>;
        collections: number[];
        allCollections: number[];
    }>();

    try {
        checkAborted(ctx, `${actionType}:before_transaction`);
        // pre_tx_ms: time from function entry to awaiting executeTransaction.
        ta.record('pre_tx_ms', Date.now() - start);

        // Batch all modifications in a single transaction. If any save fails
        // (including TimeoutError), the entire transaction rolls back.
        await ta.track('tx_total_ms', () => Zotero.DB.executeTransaction(async () => {
            const txWorkStart = Date.now();
            try {
            for (const entry of plan) {
                const itemId = entry.itemId;
                const parsed = parseItemReference(itemId);
                if (!parsed) {
                    // Malformed id - skip but don't fail the transaction
                    skippedItems.push(itemId);
                    continue;
                }
                const resolvedItem = await ta.track('item_lookup_ms', () => resolveItemReference(parsed));
                if (resolvedItem.status !== 'found') {
                    // Item not found or its library unavailable on this device
                    skippedItems.push(itemId);
                    continue;
                }
                const item = resolvedItem.item;
                await loadItemChangeData([item]);
                const collectionLibrary = actionType === 'organize_items' ? collectionLibraryId : item.libraryID;

                // Annotations support tags but not collections. Collection ops
                // are guarded by isTopLevel, so they remain no-ops for child items.
                const isTopLevel = item.isTopLevelItem();
                const added: string[] = [];
                const removed: string[] = [];

                const originalTags = item.getTags();
                const originalCollections = isTopLevel ? item.getCollections() : [];
                // The rollback snapshot keeps memberships in trashed collections,
                // which getCollections() leaves out: restoring the filtered list
                // would drop them on the item's next save.
                itemSnapshots.set(itemId, {
                    item, tags: originalTags, collections: originalCollections,
                    allCollections: isTopLevel ? (item as unknown as { getCollections(includeTrashed: boolean): number[] }).getCollections(true) : [],
                });

                const existingTags = new Set(originalTags.map((t: { tag: string }) => t.tag));
                const existingCollections = new Set<number>(originalCollections);

                for (const tagName of entry.addTags) {
                    if (existingTags.has(tagName)) continue;
                    item.addTag(tagName);
                    actualTagsAdded.add(tagName);
                    const libraryTags = tagsAddedByLibrary.get(item.libraryID) ?? new Set<string>();
                    libraryTags.add(tagName);
                    tagsAddedByLibrary.set(item.libraryID, libraryTags);
                    added.push(tagName);
                }
                // Validation refuses this; a proposal saved before that check
                // still never strips a table's marks.
                const keepsTableMarks = entry.removeTags.some((tag) => TABLE_MARK_TAGS.includes(tag))
                    && await loadIsTableAttachment(item);
                for (const tagName of entry.removeTags) {
                    if (keepsTableMarks && TABLE_MARK_TAGS.includes(tagName)) continue;
                    if (existingTags.has(tagName) && item.removeTag(tagName)) {
                        actualTagsRemoved.add(tagName);
                        removed.push(tagName);
                    }
                }

                if (isTopLevel && collectionLibrary != null) {
                    for (const reference of entry.addCollections) {
                        const target = addTargets.get(targetKey(collectionLibrary, reference));
                        if (!target || existingCollections.has(target.id)) continue;
                        item.addToCollection(target.id);
                        const recorded = actionType === 'organize_items' ? target.key : formatCollectionId(item.libraryID, target.key);
                        actualCollectionsAdded.add(recorded);
                        added.push(recorded);
                    }
                    for (const reference of entry.removeCollections) {
                        const target = removeTargets.get(targetKey(collectionLibrary, reference));
                        if (!target || !existingCollections.has(target.id)) continue;
                        item.removeFromCollection(target.id);
                        const recorded = actionType === 'organize_items' ? target.key : formatCollectionId(item.libraryID, target.key);
                        actualCollectionsRemoved.add(recorded);
                        removed.push(recorded);
                    }
                }

                if (added.length > 0 || removed.length > 0) {
                    // Checkpoint: abort before each item save — throwing inside
                    // executeTransaction rolls everything back.
                    checkAborted(ctx, `${actionType}:before_item_save`);
                    await ta.track('item_save_ms', () => item.save());
                    itemsModified++;
                    itemChanges[itemId] = {
                        ...(added.length ? { added } : {}),
                        ...(removed.length ? { removed } : {}),
                    };
                } else {
                    // Every requested change was already in place. Not a
                    // failure, and distinct from skippedItems, which never
                    // resolved at all.
                    unchangedItems.push(itemId);
                }
            }
            } finally {
                ta.record('tx_work_ms', Date.now() - txWorkStart);
            }
        }));
    } catch (error) {
        Object.assign(counts, {
            item_count: plan.length,
            items_modified: itemsModified,
            items_skipped: skippedItems.length,
            items_unchanged: unchangedItems.length,
        });
        // The DB transaction rolled back, but in-memory item objects still
        // carry the modifications — restore them to prevent leaking into future saves.
        restoreItemSnapshots(itemSnapshots);
        if (error instanceof TimeoutError) throw error;
        logger(`applyItemChanges(${actionType}): Transaction failed: ${error}`, 1);
        const { verb } = ACTION_LABELS[actionType];
        throw actionError('transaction_failed', `Failed to ${verb}: ${error}`,
            { userMessage: `Failed to ${verb}: ${(error as Error)?.message || error}` });
    }

    logger(`applyItemChanges(${actionType}): Modified ${itemsModified} items, skipped ${skippedItems.length}, unchanged ${unchangedItems.length}`, 1);
    Object.assign(counts, {
        item_count: plan.length,
        items_modified: itemsModified,
        items_skipped: skippedItems.length,
        items_unchanged: unchangedItems.length,
    });

    const removedTags = [...new Set(plan.flatMap((entry) => entry.removeTags))];
    const similarTags = similarExistingTags(tagsAddedByLibrary, similarSnapshots, removedTags);
    const listOrUndefined = (values: Set<string> | string[]) => {
        const list = [...values];
        return list.length > 0 ? list : undefined;
    };
    const shared = {
        items_modified: itemsModified,
        skipped_items: listOrUndefined(skippedItems),
        unchanged_items: listOrUndefined(unchangedItems),
    };
    // Added tags new to their library; an empty list means every added tag
    // already existed. Omitted when no tag was added or the lookup failed.
    const tagsCreated = tagsAddedByLibrary.size > 0 ? createdTags(tagsAddedByLibrary, similarSnapshots) : undefined;

    if (actionType === 'edit_item_tags') {
        const result: EditItemTagsResultData = {
            ...shared,
            ...(Object.keys(itemChanges).length > 0 ? { item_changes: itemChanges } : {}),
            current_state: Object.fromEntries([...itemSnapshots].map(([id, snapshot]) => [id, {
                tags: snapshot.tags.map((tag) => tag.tag),
            }])),
            tags_added: listOrUndefined(actualTagsAdded),
            tags_removed: listOrUndefined(actualTagsRemoved),
            tags_created: tagsCreated,
            similar_existing_tags: similarTags.length > 0 ? similarTags : undefined,
        };
        return withoutUndefined(result);
    }
    if (actionType === 'edit_item_collections') {
        const result: EditItemCollectionsResultData = {
            ...shared,
            ...(Object.keys(itemChanges).length > 0 ? { item_changes: itemChanges } : {}),
            current_state: Object.fromEntries([...itemSnapshots].map(([id, snapshot]) => [id, {
                collections: snapshot.collections
                    .map((collectionId) => Zotero.Collections.get(collectionId))
                    .filter((collection): collection is Zotero.Collection => !!collection)
                    .map((collection) => formatCollectionId(collection.libraryID, collection.key)),
            }])),
            collections_added: listOrUndefined(actualCollectionsAdded),
            collections_removed: listOrUndefined(actualCollectionsRemoved),
        };
        return withoutUndefined(result);
    }

    return {
        items_modified: itemsModified,
        current_state: Object.fromEntries([...itemSnapshots].map(([id, snapshot]) => [id, {
            tags: snapshot.tags.map(tag => tag.tag),
            collections: snapshot.collections.map(id => Zotero.Collections.get(id))
                .filter((collection): collection is Zotero.Collection => !!collection).map(collection => collection.key),
        }])),
        // Store actual changes (not requested changes) for safe undo
        tags_added: listOrUndefined(actualTagsAdded),
        tags_removed: listOrUndefined(actualTagsRemoved),
        collection_ids_added: actualCollectionsAdded.size > 0 && collectionLibraryId != null ? [...actualCollectionsAdded].map(key => formatCollectionId(collectionLibraryId!, key)) : undefined,
        collection_ids_removed: actualCollectionsRemoved.size > 0 && collectionLibraryId != null ? [...actualCollectionsRemoved].map(key => formatCollectionId(collectionLibraryId!, key)) : undefined,
        collections_added: listOrUndefined(actualCollectionsAdded),
        collections_removed: listOrUndefined(actualCollectionsRemoved),
        skipped_items: shared.skipped_items,
        unchanged_items: shared.unchanged_items,
        similar_existing_tags: similarTags.length > 0 ? similarTags : undefined,
        tags_created: tagsCreated,
    };
}

/** Drop undefined fields, so a result sent over the wire omits them. */
function withoutUndefined<T extends object>(value: T): T {
    return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

/** Apply an item-change action for the backend during a run. */
export async function executeItemChangesAction(
    actionType: ItemChangeActionType,
    request: ActionExecuteRequest,
    ctx: TimeoutContext,
): Promise<WSAgentActionExecuteResponse> {
    const timing: Record<string, number> = {};
    return toExecuteResponse(request.request_id, ACTION_LABELS[actionType].log,
        () => applyItemChanges(actionType, request.action_data, ctx, { timing }), () => timing);
}

/** Organize items for the backend during a run. */
export function executeOrganizeItemsAction(
    request: ActionExecuteRequest,
    ctx: TimeoutContext,
): Promise<WSAgentActionExecuteResponse> {
    return executeItemChangesAction('organize_items', request, ctx);
}
