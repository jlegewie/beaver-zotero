// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@beaver/agent-ui/host', () => ({ getHost: () => ({ navigation: { openQuote: mocks.open } }) }));
vi.mock('../../../react/hooks/useRemoveContextMenu', () => ({ useRemoveContextMenu: ({ onRemove }: any) => ({ removeHandlers: { onClick: onRemove }, contextMenuHandlers: {} }) }));
vi.mock('@beaver/agent-ui/chat/ChipPopup', () => ({ ChipWithPopup: ({ children }: any) => children }));
import { QuoteChip } from '../../../react/components/agentRuns/requestChips/RequestChipPrimitives';
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });
it.each(['epub', 'snapshot', 'pdf'] as const)('attaches live %s text and reveals a saved quote at its source', kind => {
    const quote = { type: 'quote' as const, content_kind: kind, origin: 'automatic' as const, quote_id: 'a',
        source: { library_id: 1, library_ref: 'u', zotero_key: 'ABCD2345' },
        text: 'The harvest doubled because each tree bore twice as many apples.',
        attachment: { title: 'Orchard survey', attachment_id: 'u-ABCD2345', content_kind: kind },
        ...(kind === 'pdf' ? { page: 3, page_label: '2' } : {}) };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const onAttach = vi.fn();
    act(() => root.render(React.createElement(QuoteChip, { quote, onAttach })));
    const button = container.querySelector('button')!;
    const label = kind === 'pdf' ? '“The harvest doubled be...(p.2)' : '“The harvest doubled be...';
    expect(button.textContent).toBe(label);
    expect(button.classList.contains('live-quote')).toBe(true);
    expect(button.getAttribute('aria-label')).toContain('Keep selection');
    act(() => button.click());
    expect(onAttach).toHaveBeenCalledOnce();
    act(() => root.render(React.createElement(QuoteChip, { quote })));
    expect(button.textContent).toBe(label);
    expect(button.classList.contains('live-quote')).toBe(false);
    expect(button.getAttribute('aria-label')).toContain('Orchard survey');
    act(() => container.querySelector('button')!.click());
    expect(mocks.open).toHaveBeenCalledWith(quote);
});
