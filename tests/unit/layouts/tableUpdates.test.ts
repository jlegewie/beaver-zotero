import { describe, expect, it } from 'vitest';
import type { Cell, Row, TableSpec } from '@beaver/agent-core/layouts/table';
import { rowFailure } from '@beaver/agent-core/layouts/tableFill';
import { hasUpdates, newItemCount, newItemIds, tableUpdateInput } from '@beaver/agent-core/layouts/tableUpdates';

const fromAbstract: Cell = { outcome: 'answered', provenance: 'model', value: { kind: 'text', text: 'x' } };
const fromDocument: Cell = { ...fromAbstract, documents: ['u-PDF'] };

const row = (id: string, key: string, extra: Partial<Row> = {}): Row => ({
    id,
    ref: { kind: 'item', library_ref: 'u', zotero_key: key },
    cells: {},
    ...extra,
});

function spec(extra: Partial<TableSpec> = {}): TableSpec {
    return {
        id: 't',
        title: 'T',
        columns: [
            { id: '_reference', header: 'Reference', type: 'reference', system: true },
            { id: 'q', header: 'Q', type: 'text', description: 'Q?' },
        ],
        rows: [
            row('r1', 'AAAAAAAA', { cells: { q: fromAbstract } }),
            row('r2', 'BBBBBBBB', { documents: ['u-PDF'], cells: { q: fromDocument } }),
            row('r3', 'CCCCCCCC', { failure: rowFailure('no_source') }),
        ],
        ...extra,
    } as TableSpec;
}

const collection = { id: 's1', type: 'library', scope: { kind: 'collection', library_ref: 'u', key: 'COLL0001' } } as const;

describe('what update detection reads of a table', () => {
    it('keeps the library sources, the items the table already knows and the rows filled without a document', () => {
        const input = tableUpdateInput(
            spec({
                sources: [collection, { id: 's2', type: 'items', ids: ['u-AAAAAAAA'] }] as TableSpec['sources'],
                removed: [{ ref: { kind: 'item', library_ref: 'u', zotero_key: 'GONE0001' }, removed_at: '2026-12-01' }],
            }),
        );
        expect(input).toEqual({
            sources: [collection],
            known: ['u-AAAAAAAA', 'u-BBBBBBBB', 'u-CCCCCCCC', 'u-GONE0001'],
            without_document: [
                { id: 'r1', ref: { kind: 'item', library_ref: 'u', zotero_key: 'AAAAAAAA' } },
                { id: 'r3', ref: { kind: 'item', library_ref: 'u', zotero_key: 'CCCCCCCC' } },
            ],
        });
    });

    it('is null for a table that can have no update', () => {
        const read = spec({ rows: [row('r2', 'BBBBBBBB', { documents: ['u-PDF'], cells: { q: fromDocument } })] });
        expect(tableUpdateInput(read)).toBeNull();
        expect(tableUpdateInput(null)).toBeNull();
    });

    it("counts a source's items the table does not know, each once across sources", () => {
        expect(newItemIds(['u-A', 'u-B', 'u-C'], new Set(['u-B']))).toEqual(['u-A', 'u-C']);
        const updates = {
            new_items: [
                { source: 's1', ids: ['u-A', 'u-C'] },
                { source: 's2', ids: ['u-C'] },
            ],
            new_documents: [],
        };
        expect(newItemCount(updates)).toBe(2);
        expect(hasUpdates(updates)).toBe(true);
        expect(hasUpdates({ new_items: [], refresh_sources: [], new_documents: [] })).toBe(false);
        expect(hasUpdates(null)).toBe(false);
    });
});
