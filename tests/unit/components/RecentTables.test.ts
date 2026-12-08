// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    related: null as any[] | null,
    lookups: [] as unknown[],
}));

vi.mock('../../../react/hooks/useTableList', () => ({
    useTablesForItem: (lookup: unknown) => { mocks.lookups.push(lookup); return lookup ? mocks.related : null; },
}));
vi.mock('../../../react/components/tableList/TableListRow', () => ({
    default: ({ entry }: any) => React.createElement('div', { 'data-table-key': entry.key }, entry.title),
}));
vi.mock('@beaver/agent-ui/primitives/Button', () => ({
    default: ({ children, onClick, disabled }: any) => React.createElement('button', { onClick, disabled, 'data-view-all': true }, children),
}));

import RecentTables from '../../../react/components/tableList/RecentTables';

const entry = (key: string) => ({ libraryID: 1, key, itemID: 1, title: `Table ${key}`, modified: 0, fileModified: 0 });
const TABLES = ['A', 'B', 'C', 'D'].map(entry);

let root: Root;
let container: HTMLDivElement;
const onKindChange = vi.fn();
const onViewAll = vi.fn();

const render = (lookup: { libraryId: number; keys: string[] } | null) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(React.createElement(RecentTables, {
        tables: TABLES, limit: 3, lookup, onKindChange, onViewAll,
    })));
};

const shownKeys = () => Array.from(container.querySelectorAll('[data-table-key]')).map(el => el.getAttribute('data-table-key'));
const options = () => Array.from(container.querySelectorAll('[role="group"] button')).map(b => b.textContent);

beforeEach(() => { mocks.related = null; mocks.lookups = []; });
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

describe('RecentTables', () => {
    it('shows the three most recently changed tables outside a reader', () => {
        render(null);
        expect(shownKeys()).toEqual(['A', 'B', 'C']);
        expect(options()).toEqual(['Chats', 'Tables']);
        act(() => container.querySelector<HTMLButtonElement>('[data-view-all]')!.click());
        expect(onViewAll).toHaveBeenCalledWith(false);
    });

    it('shows the open paper’s tables, named by count, in a reader', () => {
        mocks.related = [entry('C'), entry('D')];
        render({ libraryId: 1, keys: ['PDF1', 'PAPER1'] });
        expect(shownKeys()).toEqual(['C', 'D']);
        expect(options()).toEqual(['Chats', 'In 2 tables']);
        act(() => container.querySelector<HTMLButtonElement>('[data-view-all]')!.click());
        expect(onViewAll).toHaveBeenCalledWith(true);
    });

    it('falls back to the recent tables when the paper is in none', () => {
        mocks.related = [];
        render({ libraryId: 1, keys: ['PDF1'] });
        expect(shownKeys()).toEqual(['A', 'B', 'C']);
        expect(options()).toEqual(['Chats', 'Tables']);
    });

    it('holds the rows’ place with placeholders while the paper’s tables are looked up', () => {
        render({ libraryId: 1, keys: ['PDF1'] });
        expect(shownKeys()).toEqual([]);
        expect(container.querySelectorAll('.recent-chats-placeholder')).toHaveLength(3);
        // Whether View All opens the paper's tables is not known yet.
        expect(container.querySelector<HTMLButtonElement>('[data-view-all]')!.disabled).toBe(true);
    });

    it('switches back to chats from the toggle', () => {
        render(null);
        act(() => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="group"] button'))[0].click());
        expect(onKindChange).toHaveBeenCalledWith('chats');
    });
});
