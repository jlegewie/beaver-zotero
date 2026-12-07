import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
    asItemEditsView,
    countItemEditTargets,
    getToolResultRenderableCount,
    isToolResultView,
    itemEditsHeadline,
    type ItemCollectionEditsView,
    type ItemEditRowView,
    type ItemTagEditsView,
} from '@beaver/agent-core/run-state/toolResultViews';
import { pendingApprovalFromRequest } from '@beaver/agent-core/run-state/pendingApprovals';
import type { ToolReturnPart } from '@beaver/agent-core/agents/types';
import {
    ItemCollectionEditsResultView,
    ItemTagEditsResultView,
} from '../../../react/components/agentRuns/toolResultViews/ItemEditsResultView';
import {
    appliedItemEditsView,
    collectionMoves,
    itemEditsDisplayStatus,
    moveLabel,
    partitionItemEditRows,
    quietOutcomeSummary,
    splitCollectionPath,
} from '../../../react/components/agentRuns/toolResultViews/itemEditsDisplay';
import { hasRenderableResult } from '../../../react/components/agentRuns/ToolResultView';

const row = (key: string, title: string, extra: Partial<ItemEditRowView> = {}): ItemEditRowView => ({
    item: { kind: 'item', library_id: 1, library_ref: 'u', zotero_key: key, display_name: 'Smith 2021', subtitle: title, item_type: 'journalArticle' },
    ...extra,
});

const tagView = (items: ItemEditRowView[], overrides: Partial<ItemTagEditsView> = {}): ItemTagEditsView => ({
    view_type: 'item_tag_edits',
    tool_name: 'edit_item_tags',
    status: 'pending',
    item_count: items.filter((entry) => !entry.outcome).length,
    tags: [
        { name: 'built environment', added: 17 },
        { name: 'Air Pollution', added: 2, new: true, similar_to: ['air pollution'] },
        { name: 'inbox', removed: 3 },
    ],
    items,
    ...overrides,
});

const collectionView: ItemCollectionEditsView = {
    view_type: 'item_collection_edits',
    tool_name: 'edit_item_collections',
    status: 'pending',
    item_count: 3,
    collections: [
        { collection: { collection_id: 'u-METH0001', library_id: 1, library_ref: 'u', collection_key: 'METH0001', name: 'Methods' }, path: 'Dissertation / Methods', added: 3 },
        { collection: { collection_id: 'u-INBX0001', library_id: 1, library_ref: 'u', collection_key: 'INBX0001', name: 'Inbox' }, removed: 2 },
    ],
    items: [
        row('AAAA1111', 'Walkable cities', { add: ['u-METH0001'], remove: ['u-INBX0001'] }),
        row('BBBB2222', 'Clean air', { add: ['u-METH0001'], remove: ['u-INBX0001'] }),
        row('CCCC3333', 'Noise', { add: ['u-METH0001'] }),
        row('DDDD4444', 'Already filed', { outcome: 'unchanged' }),
    ],
};

describe('item-edit view guards', () => {
    it('accepts both view types and rejects ones missing their lists', () => {
        const tags = tagView([row('AAAA1111', 'A', { add: ['x'] })]);
        expect(isToolResultView(tags)).toBe(true);
        expect(isToolResultView(collectionView)).toBe(true);
        expect(isToolResultView({ view_type: 'item_tag_edits', items: [] })).toBe(false);
        expect(isToolResultView({ view_type: 'item_collection_edits', tags: [], items: [] })).toBe(false);
        expect(asItemEditsView(tags)).toBe(tags);
        expect(asItemEditsView({ view_type: 'tag_list', tags: [], total_count: 0 })).toBeNull();
        expect(getToolResultRenderableCount(collectionView)).toBe(4);
    });

    it('carries the approval request view onto the pending approval', () => {
        const tags = tagView([row('AAAA1111', 'A', { add: ['x'] })]);
        const base = { event: 'deferred_approval_request', action_id: 'a', toolcall_id: 't', action_type: 'edit_item_tags', action_data: { items: [] } } as any;
        expect(pendingApprovalFromRequest({ ...base, view: tags }).view).toBe(tags);
        expect(pendingApprovalFromRequest({ ...base, view: { view_type: 'nope' } })).not.toHaveProperty('view');
    });

    it('renders a tool return that carries the view', () => {
        const result = { part_kind: 'tool-return', tool_name: 'edit_item_collections', tool_call_id: 't', content: {}, metadata: { view: collectionView } } as unknown as ToolReturnPart;
        expect(hasRenderableResult(result)).toBe(true);
    });

    it('heads the card with item, tag and new-tag counts', () => {
        expect(itemEditsHeadline(tagView([row('A', 'a', { add: ['x'] }), row('B', 'b', { add: ['x'] })]))).toBe('2 items · 3 tags (1 new)');
        expect(itemEditsHeadline(collectionView)).toBe('3 items · 2 collections');
    });

    it('counts distinct items from tool arguments and from the action plan', () => {
        expect(countItemEditTargets({ edits: [{ item_ids: ['u-A', 'u-B'] }, { item_ids: ['u-A'] }] })).toBe(2);
        expect(countItemEditTargets({ items: [{ item_id: 'u-A' }, { item_id: 'u-C' }] })).toBe(2);
        expect(countItemEditTargets({})).toBeNull();
    });
});

describe('item-edit display helpers', () => {
    it('lets the live host status win over the view status', () => {
        expect(itemEditsDisplayStatus('pending', 'applied')).toBe('applied');
        expect(itemEditsDisplayStatus('applied', undefined)).toBe('applied');
    });

    it('separates quiet rows and summarizes them', () => {
        const rows = [row('A', 'a', { add: ['x'] }), row('B', 'b', { outcome: 'unchanged' }), row('C', 'c', { outcome: 'skipped' }), row('D', 'd', { outcome: 'unchanged' })];
        const { changing, quiet } = partitionItemEditRows(rows);
        expect(changing).toHaveLength(1);
        expect(quietOutcomeSummary(quiet)).toBe('2 already in place · 1 not found');
    });

    it('reads moves in both directions', () => {
        const moves = collectionMoves(collectionView);
        expect(moveLabel('from', moves.get('u-METH0001')!.from, 3)).toBe('2 moved from Inbox');
        expect(moveLabel('to', moves.get('u-INBX0001')!.to, 2)).toBe('moved to Methods');
    });

    it('rebuilds a pending view from what a later apply recorded', () => {
        const applied = appliedItemEditsView(collectionView, {
            // AAAA1111 had already left the Inbox; BBBB2222 was gone by the apply.
            item_changes: { 'u-AAAA1111': { added: ['u-METH0001'] }, 'u-CCCC3333': { added: ['u-METH0001'] } },
            skipped_items: ['u-BBBB2222'],
            unchanged_items: ['u-DDDD4444'],
        });
        expect(applied.status).toBe('applied');
        expect(applied.item_count).toBe(2);
        expect(applied.items.map((entry) => entry.outcome ?? 'changed')).toEqual(['changed', 'skipped', 'changed', 'unchanged']);
        expect(applied.collections).toEqual([
            { ...collectionView.collections[0], added: 2 },
        ]);
        // A view already built as applied is left alone.
        expect(appliedItemEditsView({ ...collectionView, status: 'applied' }, { item_changes: {} }).items).toBe(collectionView.items);
    });

    it('takes new and similar tags of a rebuilt view from the apply', () => {
        const applied = appliedItemEditsView(tagView([row('AAAA1111', 'a', { add: ['Air Pollution'] })]), {
            item_changes: { 'u-AAAA1111': { added: ['Air Pollution', 'x'] } },
            tags_created: [{ tag: 'x' }],
            similar_existing_tags: [{ tag: 'x', existing: ['X'] }, { tag: 'x', existing: ['X', 'x-ray'] }],
        });
        expect(applied.tags).toEqual([
            { name: 'Air Pollution', added: 1 },
            { name: 'x', added: 1, new: true, similar_to: ['X', 'x-ray'] },
        ]);
    });

    it('splits a path into its muted parent and the name', () => {
        expect(splitCollectionPath(collectionView.collections[0])).toEqual({ parent: 'Dissertation /', name: 'Methods' });
        expect(splitCollectionPath(collectionView.collections[1])).toEqual({ parent: null, name: 'Inbox' });
    });
});

describe('ItemTagEditsResultView', () => {
    const render = (view: ItemTagEditsView, status?: any) =>
        renderToStaticMarkup(React.createElement(ItemTagEditsResultView, { view, status }));

    it('shows tag chips with counts, the new badge, a similar hint and removals', () => {
        const items = Array.from({ length: 24 }, (_, index) => row(`K${String(index).padStart(7, '0')}`, `Paper ${index}`, { add: ['built environment'] }));
        const html = render(tagView(items));
        expect(html).toContain('built environment');
        expect(html).toContain('×17');
        expect(html).toContain('--item-edit-share:71%');
        expect(html).toContain('item-edit-badge">new<');
        expect(html).toContain('is new · similar: ');
        expect(html).toContain('item-edit-tag--remove');
        expect(html).toContain('Adds to 17 of 24 items');
        // Folded after eight rows, with the rest behind a button.
        expect(html.match(/class="item-edit-row"/g)).toHaveLength(8);
        expect(html).toContain('Show 16 more items');
    });

    it('lists an item\'s own changes and keeps quiet rows collapsed', () => {
        const html = render(tagView([
            row('AAAA1111', 'Walkable cities', { add: ['to-read'], remove: ['inbox'] }),
            row('BBBB2222', 'Clean air', { add: ['to-read'] }),
            row('CCCC3333', 'Untouched', { outcome: 'unchanged' }),
        ]));
        expect(html).toContain('Walkable cities');
        expect(html).toContain('Smith 2021');
        expect(html).toContain('item-edit-mark--remove');
        expect(html).toContain('1 already in place');
        expect(html).not.toContain('Untouched');
    });

    it('speaks in the past tense once applied and dims a rejected card', () => {
        const view = tagView([row('A', 'a', { add: ['x'] }), row('B', 'b', { add: ['x'] })], { tags: [{ name: 'x', added: 2 }] });
        expect(render(view, 'applied')).toContain('Added to 2 of 2 items');
        expect(render(view, 'rejected')).toContain('item-edits-card--inactive');
    });
});

describe('ItemCollectionEditsResultView', () => {
    const render = (view: ItemCollectionEditsView) =>
        renderToStaticMarkup(React.createElement(ItemCollectionEditsResultView, { view }));

    it('shows one row per collection with its path, counts and move, collapsed', () => {
        const html = render(collectionView);
        expect(html).toContain('Dissertation /');
        expect(html).toContain('Methods');
        expect(html).toContain('+3');
        expect(html).toContain('−2');
        expect(html).toContain('2 moved from Inbox');
        expect(html).toContain('moved to Methods');
        expect(html).toContain('aria-expanded="false"');
        expect(html).not.toContain('Walkable cities');
        expect(html).toContain('1 already in place');
    });

    it('labels the added and removed lists of a collection that both gains and loses items', () => {
        const html = render({
            ...collectionView,
            collections: [{ ...collectionView.collections[0], added: 1, removed: 1 }],
            items: [
                row('AAAA1111', 'Gains', { add: ['u-METH0001'] }),
                row('BBBB2222', 'Loses', { remove: ['u-METH0001'] }),
            ],
        });
        expect(html).toMatch(/Adding<\/div>.*Gains.*Removing<\/div>.*Loses/s);
    });

    it('opens a lone destination to its items', () => {
        const html = render({ ...collectionView, collections: [collectionView.collections[0]] });
        expect(html).toContain('aria-expanded="true"');
        expect(html).toContain('Walkable cities');
    });
});
