// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import AgentActionItemButtons from '../../../react/host/zotero/components/AgentActionItemButtons';

vi.mock('../../../react/utils/sourceUtils', () => ({ revealSource: vi.fn() }));
vi.mock('../../../react/host/zotero/components/agentActionViewHelpers', () => ({ shortenActionError: String }));
vi.mock('../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return { isExternalReferenceDetailsDialogVisibleAtom: atom(false), selectedExternalReferenceAtom: atom(null) };
});

it('closes the menu before an arriving PDF can move the selection to Undo', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onUndo = vi.fn();
    const render = (inBatch: boolean) => act(() => root.render(React.createElement(AgentActionItemButtons, {
        action: { status: 'applied' } as React.ComponentProps<typeof AgentActionItemButtons>['action'],
        libraryItem: { library_id: 1, zotero_key: 'ITEM' },
        item: { source_id: 'W1', title: 'A paper', citation_count: 25 },
        isBusy: false,
        onFetchPdf: inBatch ? vi.fn() : undefined,
        onApply: vi.fn(),
        onReject: vi.fn(),
        onUndo,
    })));
    const key = (key: string) => act(() => {
        document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
    try {
        render(true);
        const trigger = container.querySelector('button')!;
        act(() => trigger.click());
        key('ArrowUp');
        key('ArrowUp');
        expect(document.activeElement?.textContent).toContain('Cited by');
        render(false);
        expect(document.activeElement).toBe(trigger);
        key('Enter');
        expect(onUndo).not.toHaveBeenCalled();
        expect(container.querySelector('[role="menu"]')).toBeNull();
    } finally {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
    }
});
