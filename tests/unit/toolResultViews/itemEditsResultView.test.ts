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
    groupCollectionRows,
    itemEditsDisplayStatus,
    itemRowForDisplay,
    moveLabel,
    partitionItemEditRows,
    problemSummary,
    tagCardRemoves,
    tagSummaryGroups,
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

    it('leaves out items already in place and summarizes the problems', () => {
        const rows = [row('A', 'a', { add: ['x'] }), row('B', 'b', { outcome: 'unchanged' }), row('C', 'c', { outcome: 'skipped' }), row('D', 'd', { outcome: 'failed', error: 'read-only' })];
        const { changing, problems } = partitionItemEditRows(rows);
        expect(changing.map((entry) => entry.item.zotero_key)).toEqual(['A']);
        expect(problems.map((entry) => entry.item.zotero_key)).toEqual(['C', 'D']);
        expect(problemSummary(problems)).toBe('1 not found · 1 failed');
    });

    it('reads moves in both directions', () => {
        const moves = collectionMoves(collectionView);
        expect(moveLabel('from', moves.get('u-METH0001')!.from, 3)).toBe('2 from Inbox');
        expect(moveLabel('to', moves.get('u-INBX0001')!.to, 2)).toBe('to Methods');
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

    it('splits a path into its parent and the name', () => {
        expect(splitCollectionPath(collectionView.collections[0])).toEqual({ parent: 'Dissertation', name: 'Methods' });
        expect(splitCollectionPath(collectionView.collections[1])).toEqual({ parent: null, name: 'Inbox' });
    });

    it('groups collections under their parent, in order of first appearance', () => {
        const child = (key: string, name: string, path?: string) => ({
            collection: { collection_id: `u-${key}`, library_id: 1, library_ref: 'u', collection_key: key, name },
            ...(path ? { path } : {}),
            added: 1,
        });
        const groups = groupCollectionRows([
            child('A', 'Methods', 'Thesis / Methods'),
            child('B', 'Inbox'),
            child('C', 'Data', 'Thesis / Data'),
        ]);
        expect(groups.map((group) => [group.parent, group.rows.map((entry) => entry.collection.name)])).toEqual([
            ['Thesis', ['Methods', 'Data']],
            [null, ['Inbox']],
        ]);
    });

    it('groups the summary into new, existing and removed tags, most-used first', () => {
        const view = tagView([], {
            tags: [
                { name: 'cell atlas', added: 5, new: true },
                { name: 'methods', added: 9 },
                { name: 'cryo-EM', added: 3, new: true, similar_to: ['cryoEM'] },
                { name: 'genetics', added: 12 },
                { name: 'to-read', removed: 6 },
                { name: 'idle' },
            ],
        });
        const groups = tagSummaryGroups(view);
        expect(groups.created.map((tag) => tag.name)).toEqual(['cryo-EM', 'cell atlas']);
        expect(groups.existing.map((tag) => tag.name)).toEqual(['genetics', 'methods']);
        expect(groups.removed.map((tag) => tag.name)).toEqual(['to-read']);
        expect(tagCardRemoves(view)).toBe(true);
        expect(tagCardRemoves(tagView([], { tags: [{ name: 'methods', added: 9 }] }))).toBe(false);
    });

    it('names an item the library no longer has by its key', () => {
        const missing = { kind: 'item' as const, library_id: 1, library_ref: 'u', zotero_key: 'ZZZZ9999', display_name: 'u-ZZZZ9999' };
        expect(itemRowForDisplay(missing).display_name).toBe('Item ZZZZ9999');
        const present = row('A', 'a').item;
        expect(itemRowForDisplay(present)).toBe(present);
    });
});

describe('ItemTagEditsResultView', () => {
    const render = (view: ItemTagEditsView, status?: any) =>
        renderToStaticMarkup(React.createElement(ItemTagEditsResultView, { view, status }));

    it('sums up the tags as chips in labelled groups, lists papers with their tags as text, and folds after eight', () => {
        const items = Array.from({ length: 24 }, (_, index) => row(`K${String(index).padStart(7, '0')}`, `Paper ${index}`, { add: ['built environment', 'Air Pollution'] }));
        const html = render(tagView(items, {
            tags: [{ name: 'built environment', added: 24 }, { name: 'Air Pollution', added: 24, new: true, similar_to: ['air pollution'] }],
        }));
        expect(html.match(/class="item-edit-item"/g)).toHaveLength(8);
        expect(html).toContain('Paper 0');
        expect(html).toContain('Smith 2021');
        expect(html).toContain('<dt class="item-edit-summary__label">New</dt>');
        expect(html).toContain('<dt class="item-edit-summary__label">Existing</dt>');
        expect(html).not.toContain('>Removed</dt>');
        expect(html).toContain('<span class="item-edit-chip" title="Adds to 24 items"><span class="item-edit-chip__name" dir="auto">built environment</span></span>');
        expect(html).toContain('<span dir="auto">built environment, Air Pollution</span>');
        expect(html).toContain('item-edit-change__icon');
        expect(html).not.toContain('item-edit-change__sign');
        expect(html).toContain('Show 16 more items');
        // The near-duplicate carries a warning sign, spelled out on hover and for screen readers.
        expect(html).toContain('item-edit-chip__warn');
        expect(html).toContain('Similar to the existing tag “air pollution”');
    });

    it('folds a large summary group behind "+N more"', () => {
        const tags = Array.from({ length: 40 }, (_, index) => ({ name: `tag ${index}`, added: 1, new: true }));
        const html = render(tagView([row('A', 'a', { add: tags.map((tag) => tag.name) }), row('B', 'b', { add: ['tag 0'] })], { tags }));
        expect(html).toContain('+20 more');
        expect(html).not.toContain('>Existing</dt>');
    });

    it('signs additions and removals on a card that removes tags, and shows only problems among the quiet rows', () => {
        const html = render(tagView([
            row('AAAA1111', 'Walkable cities', { add: ['to-read'], remove: ['inbox'] }),
            row('BBBB2222', 'Clean air', { add: ['to-read'] }),
            row('CCCC3333', 'Untouched', { outcome: 'unchanged' }),
            row('DDDD4444', 'Locked', { outcome: 'failed', error: 'The library is read-only.' }),
        ], { tags: [{ name: 'to-read', added: 2 }, { name: 'inbox', removed: 1 }] }));
        expect(html).toContain('item-edit-change__sign item-edit-add');
        expect(html).toContain('item-edit-change__sign item-edit-remove');
        expect(html).toContain('<span class="item-edit-change__removed" dir="auto">inbox</span>');
        expect(html).not.toContain('item-edit-change__icon');
        // The summary lists the removed tags on their own line.
        expect(html).toContain('<dt class="item-edit-summary__label">Removed</dt>');
        expect(html).toContain('item-edit-summary__tags item-edit-summary__tags--removed');
        expect(html).not.toContain('Untouched');
        expect(html).not.toContain('already in place');
        // A failure opens its row and says why.
        expect(html).toContain('1 failed');
        expect(html).toContain('Locked');
        expect(html).toContain('The library is read-only.');
    });

    it('speaks in the past tense once applied and dims a rejected card', () => {
        const view = tagView([row('A', 'a', { add: ['x'] }), row('B', 'b', { add: ['x'] })], { tags: [{ name: 'x', added: 2 }] });
        expect(render(view, 'applied')).toContain('added: ');
        expect(render(view, 'rejected')).toContain('item-edits-card--inactive');
    });
});

describe('ItemCollectionEditsResultView', () => {
    const render = (view: ItemCollectionEditsView) =>
        renderToStaticMarkup(React.createElement(ItemCollectionEditsResultView, { view }));

    it('states a parent once and opens a small card to its items', () => {
        const html = render(collectionView);
        expect(html).toContain('item-edit-parent__name" dir="auto">Dissertation<');
        expect(html).toContain('Methods');
        expect(html).toContain('+3');
        expect(html).toContain('−2');
        expect(html).toContain('2 from Inbox');
        expect(html).toContain('to Methods');
        expect(html).not.toContain('aria-expanded="false"');
        expect(html).toContain('Walkable cities');
        expect(html).toContain('Show in library');
        expect(html).not.toContain('already in place');
    });

    it('starts a large card closed', () => {
        const items = Array.from({ length: 12 }, (_, index) => row(`K${String(index).padStart(7, '0')}`, `Paper ${index}`, { add: ['u-METH0001'] }));
        const html = render({ ...collectionView, item_count: 12, collections: [{ ...collectionView.collections[0], added: 12 }, { ...collectionView.collections[1], added: 0, removed: 0 }], items });
        expect(html).toContain('aria-expanded="false"');
        expect(html).not.toContain('Paper 0');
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

    it('gives a single item the same rows as any card', () => {
        const html = render({
            ...collectionView,
            item_count: 1,
            items: [row('AAAA1111', 'Walkable cities', { add: ['u-METH0001'], remove: ['u-INBX0001'] })],
            collections: [{ ...collectionView.collections[0], added: 1 }, { ...collectionView.collections[1], removed: 1 }],
        });
        // Both rows open, so the item shows under each collection.
        expect(html.match(/Walkable cities/g)).toHaveLength(2);
        expect(html.match(/aria-expanded="true"/g)).toHaveLength(2);
        expect(html).toContain('+1');
        expect(html).toContain('−1');
    });
});
