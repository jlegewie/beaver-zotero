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
vi.mock('../../../react/components/history/TableHistoryRow', () => ({
    default: ({ entry }: any) => React.createElement('div', { 'data-table-key': entry.key }, entry.title),
}));
vi.mock('@beaver/agent-ui/primitives/Button', () => ({
    default: ({ children, onClick, disabled }: any) => React.createElement('button', { onClick, disabled, 'data-view-all': true }, children),
}));

import RecentTables, { useRecentTableRows } from '../../../react/components/tableList/RecentTables';

const entry = (key: string) => ({ libraryID: 1, key, itemID: 1, title: `Table ${key}`, modified: 0, fileModified: 0 });
const TABLES = ['A', 'B', 'C', 'D'].map(entry);

let root: Root;
let container: HTMLDivElement;
const onKindChange = vi.fn();
const onViewAll = vi.fn();

type Lookup = { libraryId: number; keys: string[] } | null;

/** Renders the view as the home footer does: rows from the hook, then the view. */
const Harness: React.FC<{ lookup: Lookup; contextNoun: 'file' | 'note' | 'table' | null; spacerRows: number }> = ({ lookup, contextNoun, spacerRows }) => {
    const selection = useRecentTableRows(TABLES, lookup, 3);
    return React.createElement(RecentTables, { selection, limit: 3, spacerRows, contextNoun, onKindChange, onViewAll });
};

const render = (lookup: Lookup, contextNoun: 'file' | 'note' | 'table' | null = lookup ? 'file' : null, spacerRows = 0) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(React.createElement(Harness, { lookup, contextNoun, spacerRows })));
};

const shownKeys = () => Array.from(container.querySelectorAll('[data-table-key]')).map(el => el.getAttribute('data-table-key'));
const options = () => Array.from(container.querySelectorAll('[role="group"] button')).map(b => b.textContent);
const context = () => container.querySelector('.recent-chats-context-label')?.textContent ?? null;

beforeEach(() => { mocks.related = null; mocks.lookups = []; });
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

describe('RecentTables', () => {
    it('shows the three most recently changed tables outside a reader, with no context label', () => {
        render(null);
        expect(shownKeys()).toEqual(['A', 'B', 'C']);
        expect(options()).toEqual(['Chats', 'Tables']);
        expect(context()).toBeNull();
        act(() => container.querySelector<HTMLButtonElement>('[data-view-all]')!.click());
        expect(onViewAll).toHaveBeenCalledWith(false);
    });

    it('shows the open paper’s tables in a reader, keeping the tab labels and saying they are the file’s', () => {
        mocks.related = [entry('C'), entry('D')];
        render({ libraryId: 1, keys: ['PDF1', 'PAPER1'] });
        expect(shownKeys()).toEqual(['C', 'D']);
        expect(options()).toEqual(['Chats', 'Tables']);
        expect(context()).toBe('For this file');
        act(() => container.querySelector<HTMLButtonElement>('[data-view-all]')!.click());
        expect(onViewAll).toHaveBeenCalledWith(true);
    });

    it('falls back to the recent tables when the paper is in none, and says so', () => {
        mocks.related = [];
        render({ libraryId: 1, keys: ['PDF1'] });
        expect(shownKeys()).toEqual(['A', 'B', 'C']);
        expect(options()).toEqual(['Chats', 'Tables']);
        expect(context()).toBe('Recent');
        act(() => container.querySelector<HTMLButtonElement>('[data-view-all]')!.click());
        expect(onViewAll).toHaveBeenCalledWith(false);
    });

    it('names a note’s tables after the note', () => {
        mocks.related = [entry('C')];
        render({ libraryId: 1, keys: ['NOTE1'] }, 'note');
        expect(context()).toBe('For this note');
    });

    it('names a table’s own tables after the table', () => {
        mocks.related = [entry('C')];
        render({ libraryId: 1, keys: ['TABLE1'] }, 'table');
        expect(context()).toBe('For this table');
    });

    it('holds the rows’ place with placeholders while the paper’s tables are looked up', () => {
        render({ libraryId: 1, keys: ['PDF1'] });
        expect(shownKeys()).toEqual([]);
        expect(container.querySelectorAll('.history-row-placeholder')).toHaveLength(3);
        // Whether View All opens the paper's tables is not known yet.
        expect(container.querySelector<HTMLButtonElement>('[data-view-all]')!.disabled).toBe(true);
        // Nor whether the rows will be the paper's own.
        expect(context()).toBeNull();
    });

    it('adds hidden spacer rows after its own, to keep the Chats view’s height', () => {
        mocks.related = [entry('C')];
        render({ libraryId: 1, keys: ['PDF1'] }, 'file', 2);
        expect(shownKeys()).toEqual(['C']);
        const spacer = container.querySelector('.recent-rows-spacer');
        expect(spacer?.getAttribute('aria-hidden')).toBe('true');
        expect(spacer?.querySelectorAll('.history-row-placeholder')).toHaveLength(2);
        // A spacer is not a loading list.
        expect(container.querySelector('[role="status"]')).toBeNull();
    });

    it('adds no spacer when it is the longer view', () => {
        render(null);
        expect(container.querySelector('.recent-rows-spacer')).toBeNull();
    });

    it('does not look up the paper’s tables when there are none', () => {
        const NoTables: React.FC = () => {
            const selection = useRecentTableRows([], { libraryId: 1, keys: ['PDF1'] }, 3);
            return React.createElement('div', { 'data-looking-up': String(selection.lookingUp) });
        };
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        act(() => root.render(React.createElement(NoTables)));
        expect(mocks.lookups).toEqual([null]);
        expect(container.querySelector('[data-looking-up]')!.getAttribute('data-looking-up')).toBe('false');
    });

    it('switches back to chats from the toggle', () => {
        render(null);
        act(() => Array.from(container.querySelectorAll<HTMLButtonElement>('[role="group"] button'))[0].click());
        expect(onKindChange).toHaveBeenCalledWith('chats');
    });
});
