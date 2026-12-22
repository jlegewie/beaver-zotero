// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
const mocks = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock('@beaver/agent-ui/host', () => ({ getHost: () => ({ navigation: { openQuote: mocks.open } }) }));
vi.mock('@beaver/agent-ui/chat/useRemoveContextMenu', () => ({ useRemoveContextMenu: ({ onRemove }: any) => ({ removeHandlers: { onClick: onRemove }, contextMenuHandlers: {} }) }));
import { QuoteChip } from '../../../react/components/agentRuns/requestChips/RequestChipPrimitives';
beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

function hoverQuote() {
    act(() => { container.querySelector('button')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    return container.querySelector('[role="tooltip"]')!.textContent!;
}

it.each(['epub', 'snapshot', 'pdf'] as const)('attaches live %s text and reveals a saved quote at its source', kind => {
    const quote = { type: 'quote' as const, content_kind: kind, origin: 'automatic' as const, quote_id: 'a',
        source: { library_id: 1, library_ref: 'u', zotero_key: 'ABCD2345' },
        text: 'The harvest doubled because each tree bore twice as many apples.',
        attachment: { title: 'Orchard survey', attachment_id: 'u-ABCD2345', content_kind: kind },
        parent_item: { item_id: 'u-ABCD2346', display_name: 'Chen et al. 2024' },
        ...(kind === 'pdf' ? { page: 3, page_label: '2' } : {}) };
    const onAttach = vi.fn();
    act(() => root.render(React.createElement(QuoteChip, { quote, onAttach })));
    const button = container.querySelector('button')!;
    const label = kind === 'pdf' ? '“The harvest doubled be...(PDF p. 3)' : '“The harvest doubled be...';
    expect(button.textContent).toBe(label);
    expect(button.classList.contains('live-quote')).toBe(true);
    expect(button.getAttribute('aria-label')).toContain('Keep selection');
    const page = kind === 'pdf' ? ' (PDF p. 3)' : '';
    const selection = hoverQuote();
    expect(selection).toContain(`Text Selection${page}`);
    expect(selection).toContain('Click to keep this quote');
    expect(selection).not.toContain('Follows your selection');
    expect(selection).not.toContain('Orchard survey');
    expect(selection).not.toContain('Chen et al. 2024');
    act(() => button.click());
    expect(onAttach).toHaveBeenCalledOnce();
    act(() => root.render(React.createElement(QuoteChip, { quote })));
    expect(button.textContent).toBe(label);
    expect(button.classList.contains('live-quote')).toBe(false);
    expect(button.getAttribute('aria-label')).toContain('Chen et al. 2024');
    const saved = hoverQuote();
    expect(saved).toContain(`From Chen et al. 2024${page}`);
    expect(saved).toContain(quote.text);
    expect(saved).toContain('Open source document');
    act(() => container.querySelector('button')!.click());
    expect(mocks.open).toHaveBeenCalledWith(quote);
    if (kind === 'pdf') {
        act(() => root.render(React.createElement(QuoteChip, { quote: { ...quote, printed_page_label: '3' } })));
        expect(button.textContent).toContain('(p. 3)');
        expect(hoverQuote()).toContain('From Chen et al. 2024 (p. 3)');
    }
});

it.each([
    { parent: { display_name: 'Smith et al. 2022', title: 'Full article title' }, title: 'PDF', expected: 'Smith et al. 2022' },
    { parent: { title: 'Article title' }, title: 'PDF', expected: 'Article title' },
    { parent: { display_name: 'Unknown Author' }, title: 'Orchard survey', expected: 'Orchard survey' },
    { parent: { display_name: 'Unknown Author 2022' }, title: 'Survey report', expected: 'Survey report' },
    { parent: null, title: 'Standalone PDF', expected: 'Standalone PDF' },
    { parent: null, title: '  ', expected: 'Survey.pdf' },
    { parent: null, title: 'A'.repeat(80), expected: 'A'.repeat(40) + '…', full: 'A'.repeat(80) },
    {
        parent: { display_name: 'B'.repeat(34) + ' Research Group 2024' }, title: 'PDF',
        expected: 'B'.repeat(34) + '… 2024', full: 'B'.repeat(34) + ' Research Group 2024',
    },
])('keeps the source and page compact for $expected', ({ parent, title, expected, full }) => {
    const quote = {
        type: 'quote' as const, content_kind: 'pdf' as const, origin: 'manual' as const, quote_id: 'b',
        source: { library_id: 1, library_ref: 'u', zotero_key: 'ABCD2345' },
        text: 'A long passage. '.repeat(30), page: 6,
        attachment: { title, filename: 'Survey.pdf', attachment_id: 'u-ABCD2345', content_kind: 'pdf' as const },
        parent_item: parent ? { ...parent, item_id: 'u-ABCD2346' } : undefined,
    };
    act(() => root.render(React.createElement(QuoteChip, { quote })));
    const popup = hoverQuote();
    expect(popup).toContain(`From ${expected} (PDF p. 6)`);
    expect(container.querySelector('button')!.getAttribute('aria-label')).toContain(`${full ?? expected} (PDF p. 6)`);
    expect(popup).not.toContain(quote.text.trim());
});
