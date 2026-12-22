/**
 * A table's updates: what changed in the library since the table was built
 * that the table could take in. New items in its library sources (a
 * collection, tag or saved search holds papers the table does not), and new
 * documents (a row filled without a document whose item has one now).
 *
 * Every surface reads the same updates: the table's notice and its Update,
 * the chat card, and the sources popover. Detection reads only what
 * {@link tableUpdateInput} keeps of the table. Pure: no Zotero.
 */

import { isFillableColumn, type Row, type SourceEntry, type TableSpec } from "./table";
import { filledWithoutDocument } from "./tableFill";

/** Papers a library source holds that the table does not. */
export interface NewSourceItems {
    /** The source entry's id. */
    source: string;
    /** The collection's, tag's or saved search's name, when known. */
    name?: string;
    /** The new items' portable ids; an item may be new in several sources. */
    ids: string[];
}

/** A row filled without a document, and the document a fill would now read it from. */
export interface NewRowDocument {
    row: string;
    document: string;
    kind: "pdf" | "epub" | "snapshot" | "text";
}

export interface TableUpdates {
    /** By library source, in the table's source order; sources without new items are left out. */
    new_items: NewSourceItems[];
    /** The library sources an Update refreshes to add the new items, as their count was found; none without new items. */
    refresh_sources: string[];
    /** In table order. */
    new_documents: NewRowDocument[];
}

/** What update detection reads of a table. */
export interface TableUpdateInput {
    /** The table's library sources (collections, tags, saved searches). */
    sources: SourceEntry[];
    /**
     * Portable ids of the items the table's rows and removed papers name:
     * none of them is new. Only an item outside them makes detection run the
     * refresh, which decides what is new.
     */
    known: string[];
    /** Rows filled without a document ({@link filledWithoutDocument}), by id and item. */
    without_document: Pick<Row, "id" | "ref">[];
}

/** A row's or removed paper's item as a portable id (`u-KEY`, `g<id>-KEY`). */
function itemId(ref: unknown): string | undefined {
    if (typeof ref === "string") return ref;
    const item = ref as { kind?: string; library_ref?: string; zotero_key?: string } | undefined;
    if (item?.kind && item.kind !== "item") return undefined;
    return item?.library_ref && item.zotero_key ? `${item.library_ref}-${item.zotero_key}` : undefined;
}

/**
 * What detection reads of a table; null when it can have no update: no
 * library source and no row filled without a document.
 */
export function tableUpdateInput(spec: Pick<TableSpec, "columns" | "rows" | "sources" | "removed"> | null): TableUpdateInput | null {
    if (!spec) return null;
    const sources = (spec.sources ?? []).filter((source) => source.type === "library" && !!source.scope);
    const fillable = spec.columns.filter(isFillableColumn);
    const without_document = spec.rows
        .filter((row) => filledWithoutDocument(row, fillable))
        .map(({ id, ref }) => ({ id, ref }));
    if (!sources.length && !without_document.length) return null;
    const known = new Set<string>();
    for (const row of spec.rows) {
        const id = itemId(row.ref);
        if (id) known.add(id);
    }
    for (const removed of spec.removed ?? []) {
        const id = itemId(removed.ref);
        if (id) known.add(id);
    }
    return { sources, known: [...known].sort(), without_document };
}

/** The items a source's population holds that the table does not. */
export function newItemIds(population: readonly string[], known: ReadonlySet<string>): string[] {
    return population.filter((id) => !known.has(id));
}

/** The new items across sources, each counted once. */
export function newItemCount(updates: Pick<TableUpdates, "new_items">): number {
    return new Set(updates.new_items.flatMap((source) => source.ids)).size;
}

/** Whether there is anything to take in. */
export function hasUpdates(updates: TableUpdates | null | undefined): updates is TableUpdates {
    return !!updates && (updates.new_items.length > 0 || updates.new_documents.length > 0);
}
