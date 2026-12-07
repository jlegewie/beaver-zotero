/**
 * Pure derivations for the item-edit cards (`edit_item_tags`,
 * `edit_item_collections`): which rows are quiet, how a destination reads as
 * a move, which items a collection row expands to. Everything here reads the
 * view model alone.
 */

import type {
    CollectionEditRowView,
    ItemCollectionEditsView,
    ItemEditRowView,
    ItemEditsView,
    ItemEditsViewStatus,
    ItemRowView,
    TagEditRowView,
} from '@beaver/agent-core/run-state/toolResultViews';

/**
 * The status a card renders: the host's live action status when it has one
 * (an approval that is answered, a pending return applied later), else the
 * status the view was built in.
 */
export type ItemEditsDisplayStatus = ItemEditsViewStatus | 'awaiting' | 'undone' | 'error';

export function itemEditsDisplayStatus(
    viewStatus: ItemEditsViewStatus,
    hostStatus?: ItemEditsDisplayStatus | null,
): ItemEditsDisplayStatus {
    return hostStatus ?? viewStatus;
}

/** A card whose change is not (or no longer) in the library reads dimmed. */
export function isInactiveStatus(status: ItemEditsDisplayStatus): boolean {
    return status === 'rejected' || status === 'undone';
}

/** Items shown in full before the table folds. */
export const ITEM_TABLE_FOLD = 8;

/** Rows that change (or would), and the quiet ones: unchanged, failed, skipped. */
export function partitionItemEditRows(items: readonly ItemEditRowView[]): {
    changing: ItemEditRowView[];
    quiet: ItemEditRowView[];
} {
    const changing: ItemEditRowView[] = [];
    const quiet: ItemEditRowView[] = [];
    for (const row of items) (row.outcome ? quiet : changing).push(row);
    return { changing, quiet };
}

/** "2 already in place · 1 not found · 1 failed", for the quiet rows' disclosure. */
export function quietOutcomeSummary(rows: readonly ItemEditRowView[]): string {
    const count = (outcome: ItemEditRowView['outcome']) => rows.filter((row) => row.outcome === outcome).length;
    const parts: string[] = [];
    const unchanged = count('unchanged');
    const skipped = count('skipped');
    const failed = count('failed');
    if (unchanged) parts.push(`${unchanged} already in place`);
    if (skipped) parts.push(`${skipped} not found`);
    if (failed) parts.push(`${failed} failed`);
    return parts.join(' · ');
}

/** The short label for a quiet row's outcome. */
export function outcomeLabel(row: ItemEditRowView): string | null {
    switch (row.outcome) {
        case 'unchanged': return 'Already in place';
        case 'skipped': return 'Not found';
        case 'failed': return 'Failed';
        default: return null;
    }
}

/**
 * An item row's headline and its secondary text. A regular item leads with
 * its title (the row model's subtitle) and keeps "Smith 2021" beside it; a
 * note or attachment leads with its own title.
 */
export function itemEditRowText(item: ItemRowView): { title: string; meta: string | null } {
    const isChild = item.item_type === 'note' || item.item_type === 'attachment';
    if (!isChild && item.subtitle) return { title: item.subtitle, meta: item.display_name };
    return { title: item.display_name, meta: null };
}

/** A collection row's portable id, which item rows' add/remove lists use. */
export function collectionRowId(row: CollectionEditRowView): string {
    const { collection } = row;
    if (collection.collection_id) return collection.collection_id;
    if (collection.library_ref && collection.collection_key) return `${collection.library_ref}-${collection.collection_key}`;
    return `${collection.library_id ?? ''}-${collection.collection_key ?? collection.name}`;
}

/** Display name of a collection id, falling back to the id itself. */
export function collectionNames(view: ItemCollectionEditsView): Map<string, string> {
    return new Map(view.collections.map((row) => [collectionRowId(row), row.collection.name]));
}

/** A collection's parent path ("Dissertation /") and its own name, for a two-tone label. */
export function splitCollectionPath(row: CollectionEditRowView): { parent: string | null; name: string } {
    const name = row.collection.name;
    const path = row.path?.trim();
    if (!path || path === name) return { parent: null, name };
    const suffix = ` / ${name}`;
    if (path.endsWith(suffix)) return { parent: `${path.slice(0, -suffix.length)} /`, name };
    return { parent: null, name: path };
}

/** The items a collection row stands for: those added to it, then those removed from it. */
export function itemsForCollection(view: ItemCollectionEditsView, collectionId: string): {
    added: ItemEditRowView[];
    removed: ItemEditRowView[];
} {
    const added: ItemEditRowView[] = [];
    const removed: ItemEditRowView[] = [];
    for (const row of view.items) {
        if (row.outcome) continue;
        if (row.add?.includes(collectionId)) added.push(row);
        else if (row.remove?.includes(collectionId)) removed.push(row);
    }
    return { added, removed };
}

/** Counted collection names, most first: "Inbox (5), Reading (2)" or just "Inbox". */
export interface CollectionTally {
    name: string;
    count: number;
}

function tally(counts: Map<string, number>, names: Map<string, string>): CollectionTally[] {
    return [...counts]
        .map(([id, count]) => ({ name: names.get(id) ?? id, count }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * How each collection row reads as a move: for a destination, the
 * collections its items leave in the same call ("from Inbox"); for a source,
 * where its items go ("to Methods").
 */
export function collectionMoves(view: ItemCollectionEditsView): Map<string, { from: CollectionTally[]; to: CollectionTally[] }> {
    const names = collectionNames(view);
    const from = new Map<string, Map<string, number>>();
    const to = new Map<string, Map<string, number>>();
    const bump = (map: Map<string, Map<string, number>>, key: string, other: string) => {
        const counts = map.get(key) ?? new Map<string, number>();
        counts.set(other, (counts.get(other) ?? 0) + 1);
        map.set(key, counts);
    };
    for (const row of view.items) {
        if (row.outcome) continue;
        for (const destination of row.add ?? []) {
            for (const source of row.remove ?? []) {
                bump(from, destination, source);
                bump(to, source, destination);
            }
        }
    }
    const result = new Map<string, { from: CollectionTally[]; to: CollectionTally[] }>();
    for (const row of view.collections) {
        const id = collectionRowId(row);
        result.set(id, {
            from: tally(from.get(id) ?? new Map(), names),
            to: tally(to.get(id) ?? new Map(), names),
        });
    }
    return result;
}

/**
 * "from Inbox", "from Inbox and Reading", "from Inbox and 2 more". `total`
 * is the count of the row's own direction: a partial move names its count
 * ("5 from Inbox").
 */
export function moveLabel(direction: 'from' | 'to', tallies: readonly CollectionTally[], total: number): string | null {
    if (tallies.length === 0) return null;
    const moved = tallies.reduce((sum, entry) => sum + entry.count, 0);
    const names = tallies.length === 1
        ? tallies[0].name
        : tallies.length === 2
            ? `${tallies[0].name} and ${tallies[1].name}`
            : `${tallies[0].name} and ${tallies.length - 1} more`;
    const prefix = tallies.length === 1 && moved < total ? `${moved} ` : '';
    return `${prefix}${direction === 'from' ? 'moved from' : 'moved to'} ${names}`;
}

/** Share of the card's items a tag change covers, 0–1, for the chip's fill. */
export function tagShare(count: number | undefined, itemCount: number): number {
    if (!count || itemCount <= 0) return 0;
    return Math.min(1, count / itemCount);
}

/** The `result_data` fields an applied item-edit card reads. */
export interface ItemEditsResultFields {
    item_changes?: Record<string, { added?: string[]; removed?: string[] }>;
    unchanged_items?: string[];
    skipped_items?: string[];
    failed_items?: Record<string, string>;
    tags_created?: Array<{ tag: string }>;
    similar_existing_tags?: Array<{ tag: string; existing: string[] }>;
}

/** An item row's portable id, the key `result_data` lists it under. */
function rowItemId(item: ItemRowView): string {
    return `${item.library_ref ?? item.library_id}-${item.zotero_key}`;
}

/** Tag rows recounted from item rows: by added desc, then removed desc, then name. */
function countTags(rows: readonly ItemEditRowView[], result: ItemEditsResultFields): TagEditRowView[] {
    const counts = new Map<string, { added: number; removed: number }>();
    const bump = (name: string, key: 'added' | 'removed') => {
        const entry = counts.get(name) ?? { added: 0, removed: 0 };
        entry[key]++;
        counts.set(name, entry);
    };
    for (const row of rows) {
        for (const name of row.add ?? []) bump(name, 'added');
        for (const name of row.remove ?? []) bump(name, 'removed');
    }
    const created = new Set((result.tags_created ?? []).map((entry) => entry.tag));
    // A tag created in several libraries has an entry per library.
    const similar = new Map<string, string[]>();
    for (const entry of result.similar_existing_tags ?? []) {
        similar.set(entry.tag, [...new Set([...(similar.get(entry.tag) ?? []), ...entry.existing])]);
    }
    return [...counts]
        .map(([name, { added, removed }]): TagEditRowView => ({
            name,
            ...(added ? { added } : {}),
            ...(removed ? { removed } : {}),
            ...(added && created.has(name) ? { new: true } : {}),
            ...(added && similar.get(name)?.length ? { similar_to: similar.get(name) } : {}),
        }))
        .sort((a, b) => (b.added ?? 0) - (a.added ?? 0) || (b.removed ?? 0) - (a.removed ?? 0) || a.name.localeCompare(b.name));
}

/** Collection rows recounted from item rows: destinations first, then sources; by count desc. */
function countCollections(rows: readonly ItemEditRowView[], known: readonly CollectionEditRowView[]): CollectionEditRowView[] {
    const byId = new Map(known.map((row) => [collectionRowId(row), row]));
    const counts = new Map<string, { added: number; removed: number }>();
    const bump = (id: string, key: 'added' | 'removed') => {
        const entry = counts.get(id) ?? { added: 0, removed: 0 };
        entry[key]++;
        counts.set(id, entry);
    };
    for (const row of rows) {
        for (const id of row.add ?? []) bump(id, 'added');
        for (const id of row.remove ?? []) bump(id, 'removed');
    }
    return [...counts]
        .map(([id, { added, removed }]): CollectionEditRowView => {
            // A collection only the apply touched has no display row; it shows by id.
            const base = byId.get(id) ?? { collection: { collection_id: id, name: id } };
            const { added: _added, removed: _removed, ...display } = base;
            return { ...display, ...(added ? { added } : {}), ...(removed ? { removed } : {}) };
        })
        .sort((a, b) => Number((b.added ?? 0) > 0) - Number((a.added ?? 0) > 0)
            || ((b.added ?? 0) + (b.removed ?? 0)) - ((a.added ?? 0) + (a.removed ?? 0)));
}

/**
 * The applied card of a view built before the apply (an approval answered
 * later, "Apply later"): its rows rebuilt from what the apply recorded,
 * keeping the view's display data. A view built as applied, or an action
 * without a result, is returned as it is.
 */
export function appliedItemEditsView<V extends ItemEditsView>(view: V, result: ItemEditsResultFields | null | undefined): V {
    if (view.status === 'applied' || !result) return view;
    const changes = result.item_changes ?? {};
    const skipped = new Set(result.skipped_items ?? []);
    const failed = result.failed_items ?? {};
    const items = view.items.map(({ item }): ItemEditRowView => {
        const id = rowItemId(item);
        const change = changes[id];
        if (change) {
            return {
                item,
                ...(change.added?.length ? { add: change.added } : {}),
                ...(change.removed?.length ? { remove: change.removed } : {}),
            };
        }
        if (failed[id]) return { item, outcome: 'failed', error: failed[id] };
        return { item, outcome: skipped.has(id) ? 'skipped' : 'unchanged' };
    });
    const itemCount = items.filter((row) => !row.outcome).length;
    if (view.view_type === 'item_tag_edits') {
        return { ...view, status: 'applied', item_count: itemCount, items, tags: countTags(items, result) };
    }
    return { ...view, status: 'applied', item_count: itemCount, items, collections: countCollections(items, view.collections) };
}
