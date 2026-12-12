/**
 * Detecting a table's updates: new items are what refreshing its library
 * sources would add, found by running the table's own refresh (`applyEdit`)
 * on sources resolved here from fake populations; new documents come from
 * the fill planner's lookup.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Row, TableSpec } from '@beaver/agent-core/layouts/table';
import { tableUpdateInput } from '@beaver/agent-core/layouts/tableUpdates';

const mocks = vi.hoisted(() => ({
    /** Collection key → its item ids, or a failure. */
    populations: new Map<string, { ids: string[]; truncated?: boolean } | { error: string }>(),
    /** Item id → its DOI. */
    dois: new Map<string, string>(),
    lookups: new Map<string, unknown>(),
    searchable: new Set([1]),
    spec: null as unknown as TableSpec,
}));

const itemRow = (id: string): Row => {
    const [library_ref, zotero_key] = id.split('-');
    return {
        id: `row-${id}`,
        ref: { kind: 'item', library_ref, zotero_key },
        cells: { _reference: { outcome: 'answered', provenance: 'system', value: { kind: 'reference', display_name: id, title: `Title ${id}` } } },
    };
};

vi.mock('../../../src/services/artifacts/tableSources', () => ({
    resolveScopePopulation: vi.fn(async (_libraryID: number, scope: { key?: string }) => {
        const found = mocks.populations.get(scope.key ?? '')!;
        return 'error' in found ? { ok: false, error: found.error } : { ok: true, ids: found.ids, response: { truncated: !!found.truncated } };
    }),
    resolveSource: vi.fn(async (entry: { id: string; scope: { key: string; name?: string } }) => {
        const found = mocks.populations.get(entry.scope.key)!;
        if ('error' in found) return { entry, papers: [], total: 0, truncated: false, rejected: [], error: found.error };
        return {
            entry: { ...entry, scope: { ...entry.scope, name: entry.scope.name ?? `Collection ${entry.scope.key}` } },
            papers: found.ids.map((id) => ({ row: itemRow(id), identifiers: { doi: mocks.dois.get(id) }, mode: 'title_abstract' })),
            total: found.ids.length,
            truncated: !!found.truncated,
            rejected: [],
        };
    }),
}));
vi.mock('../../../src/services/artifacts/tableItemIdentity', () => ({
    readTable: vi.fn(async () => ({ spec: structuredClone(mocks.spec), version: 1 })),
}));
vi.mock('../../../src/services/tableFills/documentLookup', () => ({
    lookupRowDocuments: vi.fn(async (rows: Array<{ id: string }>) => new Map(rows.map((row) => [row.id, mocks.lookups.get(row.id)]))),
}));
vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    isLibrarySearchable: (libraryID: number) => mocks.searchable.has(libraryID),
}));
vi.mock('../../../src/utils/libraryIdentity', () => ({
    resolveLibraryRef: ({ library_ref }: { library_ref: string }) => (library_ref === 'u' ? 1 : library_ref === 'g5' ? 2 : null),
}));

import { findTableUpdates } from '../../../src/services/artifacts/tableUpdates';

const TABLE = { libraryID: 1, key: 'TABLE001' };
const source = (id: string, key: string, library_ref = 'u') =>
    ({ id, type: 'library', scope: { kind: 'collection', library_ref, key } }) as const;

function spec(rows: Row[], sources = [source('s1', 'HEAT0001')], removed: TableSpec['removed'] = []): TableSpec {
    return {
        id: 't',
        title: 'T',
        columns: [
            { id: '_reference', header: 'Reference', type: 'reference', system: true },
            { id: 'q', header: 'Q', type: 'text', description: 'Q?' },
        ],
        rows,
        sources: sources as unknown as TableSpec['sources'],
        removed,
    } as TableSpec;
}

const find = (table: TableSpec) => {
    mocks.spec = table;
    return findTableUpdates(TABLE, tableUpdateInput(table)!);
};

beforeEach(() => {
    mocks.populations.clear();
    mocks.dois.clear();
    mocks.lookups.clear();
    mocks.searchable = new Set([1]);
});

describe('finding a table’s updates', () => {
    it("finds the items a refresh of the sources would add, and the sources Update refreshes", async () => {
        mocks.populations.set('HEAT0001', { ids: ['u-AAAAAAAA', 'u-NEW00001'] });
        mocks.populations.set('DIET0001', { ids: ['u-AAAAAAAA'] });
        mocks.populations.set('GRPX0001', { ids: ['g5-NEW00002'] });
        const table = spec([itemRow('u-AAAAAAAA')], [source('s1', 'HEAT0001'), source('s2', 'DIET0001'), source('s3', 'GRPX0001', 'g5')]);
        expect(await find(table)).toEqual({
            new_items: [{ source: 's1', name: 'Collection HEAT0001', ids: ['u-NEW00001'] }],
            // The group library is not searchable: its source is neither offered nor refreshed.
            refresh_sources: ['s1', 's2'],
            new_documents: [],
        });
    });

    it('offers nothing when no source holds an item the table does not name', async () => {
        mocks.populations.set('HEAT0001', { ids: ['u-AAAAAAAA', 'u-GONE0001'] });
        const table = spec([itemRow('u-AAAAAAAA')], undefined, [{ ref: itemRow('u-GONE0001').ref!, removed_at: '2026-12-01' }]);
        expect(await find(table)).toEqual({ new_items: [], refresh_sources: [], new_documents: [] });
    });

    it('counts as the refresh merges: another record of a paper in the table, or of one new paper, adds one row at most', async () => {
        mocks.populations.set('HEAT0001', { ids: ['u-AAAAAAAA', 'u-DUPLICAT', 'u-NEW00001', 'u-NEW00002'] });
        // Row A's record has since gained the DOI a second record has; two records of one new paper.
        mocks.dois.set('u-AAAAAAAA', '10.3000/gained');
        mocks.dois.set('u-DUPLICAT', '10.3000/gained');
        mocks.dois.set('u-NEW00001', '10.2000/twin');
        mocks.dois.set('u-NEW00002', '10.2000/twin');
        const found = await find(spec([itemRow('u-AAAAAAAA')]));
        expect(found.new_items).toEqual([{ source: 's1', name: 'Collection HEAT0001', ids: ['u-NEW00001'] }]);
    });

    it('merges across every refreshed source, as Update refreshes them all', async () => {
        // s1 brings row A's gained DOI; s2 holds another record of it and one new paper.
        mocks.populations.set('HEAT0001', { ids: ['u-AAAAAAAA'] });
        mocks.populations.set('DIET0001', { ids: ['u-DUPLICAT', 'u-NEW00001'] });
        mocks.dois.set('u-AAAAAAAA', '10.3000/gained');
        mocks.dois.set('u-DUPLICAT', '10.3000/gained');
        const found = await find(spec([itemRow('u-AAAAAAAA')], [source('s1', 'HEAT0001'), source('s2', 'DIET0001')]));
        expect(found.new_items).toEqual([{ source: 's2', name: 'Collection DIET0001', ids: ['u-NEW00001'] }]);
        expect(found.refresh_sources).toEqual(['s1', 's2']);
    });

    it('offers no new items when the refresh would be refused: a source cut short, or one that fails', async () => {
        mocks.populations.set('HEAT0001', { ids: ['u-NEW00001'], truncated: true });
        expect((await find(spec([]))).new_items).toEqual([]);
        mocks.populations.set('HEAT0001', { error: 'gone' });
        expect((await find(spec([]))).new_items).toEqual([]);
    });

    it('finds the documents a fill would now read for rows filled without one', async () => {
        const row: Row = { ...itemRow('u-AAAAAAAA'), cells: { q: { outcome: 'answered', provenance: 'model', value: { kind: 'text', text: 'x' } } } };
        mocks.lookups.set(row.id, { documents: [{ id: 'u-PDF1', kind: 'pdf', primary: true }] });
        const found = await find(spec([row], []));
        expect(found).toEqual({ new_items: [], refresh_sources: [], new_documents: [{ row: row.id, document: 'u-PDF1', kind: 'pdf' }] });
    });
});
