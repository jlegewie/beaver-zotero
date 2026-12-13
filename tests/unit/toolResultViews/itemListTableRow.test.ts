// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { setHost } from '@beaver/agent-ui/host';
import type { ItemListView } from '@beaver/agent-core/run-state/toolResultViews';
import { ItemListResultView } from '../../../react/components/agentRuns/toolResultViews/ItemListResultView';

vi.mock('../../../react/components/icons/icons', () => ({
    CSSItemTypeIcon: () => null,
    Icon: () => React.createElement('svg', { 'data-icon': 'table' }),
    TableIcon: () => null,
}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => vi.clearAllMocks());

it('shows a Beaver table row as a table and opens it in its table view', async () => {
    const openTable = vi.fn(async () => ({ ok: true as const }));
    const revealInLibrary = vi.fn();
    setHost({ navigation: { openTable, revealInLibrary } as any });
    const view: ItemListView = {
        view_type: 'item_list',
        tool_name: 'list_items',
        items: [
            { kind: 'item', library_id: 1, zotero_key: 'TABLE123', library_ref: 'u', display_name: 'Effects of class size', item_type: 'table' },
        ],
    };
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(ItemListResultView, { view })));
        expect(container.textContent).toContain('Effects of class size');
        expect(container.textContent).toContain('Table');
        expect(container.textContent).not.toContain('Standalone attachment');
        expect(container.querySelector('[data-icon="table"]')).not.toBeNull();

        const row = container.querySelector<HTMLElement>('[title="Click to open the table"]')!;
        act(() => row.click());
        expect(openTable).toHaveBeenCalledWith('u-TABLE123', window);
        expect(revealInLibrary).not.toHaveBeenCalled();
    } finally {
        act(() => root.unmount());
    }
});
