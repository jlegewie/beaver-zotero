/**
 * Detects a table's updates (`@beaver/agent-core/layouts/tableUpdates`) in
 * Zotero: the items its library sources hold that it does not, and the
 * documents found for its rows filled without one. Metadata only: no file is
 * opened. A source or row in a library Beaver may not read yields nothing.
 *
 * New items are what refreshing the sources would add, found by running that
 * refresh (`applyEdit`, on sources resolved as an edit resolves them) on the
 * table as stored, without writing it: the row merge, removed papers and the
 * row cap all count as they will. It runs only once a source holds an item
 * the table names nowhere.
 *
 * React-free and free of the `addon` global, so both bundles can call it.
 */

import type { ResolvedSource } from '@beaver/agent-core/layouts/tableEdit';
import { applyEdit } from '@beaver/agent-core/layouts/tableEdit';
import { newItemIds, type TableUpdateInput, type TableUpdates } from '@beaver/agent-core/layouts/tableUpdates';
import { isLibrarySearchable } from '../agentDataProvider/utils';
import { resolveLibraryRef } from '../../utils/libraryIdentity';
import { lookupRowDocuments } from '../tableFills/documentLookup';
import { foundDocuments } from '../tableFills/planner';
import { readTable, type TableRef } from './tableItemIdentity';
import { resolveScopePopulation, resolveSource } from './tableSources';

const NO_NEW_ITEMS: Pick<TableUpdates, 'new_items' | 'refresh_sources'> = { new_items: [], refresh_sources: [] };

/** The updates of the table `table`, from what {@link tableUpdateInput} kept of it. */
export async function findTableUpdates(table: TableRef, input: TableUpdateInput): Promise<TableUpdates> {
    const items = await findNewItems(table, input);
    const rows = input.without_document;
    const new_documents = rows.length ? foundDocuments(rows, await lookupRowDocuments(rows)) : [];
    return { ...items, new_documents };
}

async function findNewItems(table: TableRef, input: TableUpdateInput): Promise<Pick<TableUpdates, 'new_items' | 'refresh_sources'>> {
    // The sources an Update refreshes: every library source Beaver may read.
    const sources = input.sources.filter((source) => {
        const libraryID = source.scope ? resolveLibraryRef({ library_ref: source.scope.library_ref }) : null;
        return !!libraryID && isLibrarySearchable(libraryID);
    });
    if (!sources.length || !(await anySourceHasNewItem(sources, new Set(input.known)))) return NO_NEW_ITEMS;
    try {
        const { spec } = await readTable(table);
        const refreshed = new Map<string, ResolvedSource>();
        for (const source of sources) refreshed.set(source.id, await resolveSource(source));
        const ids = sources.map((source) => source.id);
        const result = applyEdit(spec, { refresh_sources: ids }, { added: [], refreshed }, new Date().toISOString());
        // A refresh the table would refuse (a source cut short, or over the row cap) offers nothing.
        if (!result.ok) return NO_NEW_ITEMS;
        const stored = new Set(spec.rows.map((row) => row.id));
        const added = result.spec.rows.filter((row) => !stored.has(row.id));
        const new_items = sources
            .map((source) => {
                const ids = added.flatMap((row) =>
                    row.ref?.kind === 'item' && row.origin?.some((origin) => origin.source === source.id)
                        ? [`${row.ref.library_ref}-${row.ref.zotero_key}`]
                        : [],
                );
                const name = source.scope?.name ?? refreshed.get(source.id)?.entry.scope?.name ?? source.scope?.tag;
                return { source: source.id, ...(name ? { name } : {}), ids };
            })
            .filter((source) => source.ids.length > 0);
        return new_items.length ? { new_items, refresh_sources: ids } : NO_NEW_ITEMS;
    } catch {
        // A table or source that cannot be read offers nothing.
        return NO_NEW_ITEMS;
    }
}

/** Whether a source holds an item the table names nowhere: the cheap check before the refresh is run. */
async function anySourceHasNewItem(sources: TableUpdateInput['sources'], known: ReadonlySet<string>): Promise<boolean> {
    for (const source of sources) {
        const scope = source.scope;
        const libraryID = scope ? resolveLibraryRef({ library_ref: scope.library_ref }) : null;
        if (!scope || !libraryID) continue;
        try {
            const population = await resolveScopePopulation(libraryID, scope);
            if (population.ok && newItemIds(population.ids, known).length) return true;
        } catch {
            // A source that cannot be resolved is left to the refresh.
        }
    }
    return false;
}
