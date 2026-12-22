// @vitest-environment jsdom
import React, { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { citationsAtom } from '@beaver/agent-core/citations/atoms';
import type { Citation as Metadata } from '@beaver/agent-core/types/citations';
import Citation from '@beaver/agent-ui/chat/Citation';
import CitedSourcesList from '@beaver/agent-ui/chat/CitedSourcesList';
import { setHost, type ClientHost } from '@beaver/agent-ui/host';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function passage(run_id: string, page: number, preview: string): Metadata {
    const ref = {
        kind: 'zotero', library_id: 1, zotero_key: 'PAPER001',
        loc: { kind: 'page', value: String(page), raw: `page${page}` },
    } as const;
    return {
        run_id, citation_id: 'same', requested_ref: ref, resolved_ref: ref,
        citation_type: 'attachment', content_kind: 'pdf', display_name: 'Lee 2025',
        pages: [page], page_labels: { [page - 1]: String(page + 40) }, preview,
    };
}

const first = passage('a', 3, 'Earlier excerpt');
const second = passage('b', 3, 'Later excerpt');
const third = passage('b', 4, 'Next page');
const navigation = {
    activateCitation: vi.fn(), revealInLibrary: vi.fn(), openSource: vi.fn(), openExternalUrl: vi.fn(),
};
const config = { citationFormat: () => 'numeric', isDevelopment: () => false } as const;
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
let store: ReturnType<typeof createStore>;

beforeEach(() => {
    vi.clearAllMocks();
    setHost({ navigation, config } as unknown as ClientHost);
    store = createStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setHost({});
});

function render(...children: React.ReactNode[]) {
    act(() => root.render(h(Provider, { store }, ...children)));
    return Array.from(container.querySelectorAll('.zotero-citation')) as HTMLElement[];
}
function press(marker: HTMLElement, key: string, init?: KeyboardEventInit) {
    act(() => { marker.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init })); });
}
function tabTo(marker: HTMLElement) {
    // jsdom tracks input modality for :focus-visible but does not move focus.
    act(() => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
        marker.focus();
    });
}
function tooltip() {
    return container.querySelector('[role="tooltip"]');
}

describe('host citation previews', () => {
    it('keeps each saved excerpt and printed page with its marker across runs and input methods', () => {
        store.set(citationsAtom, [second]);
        const onOpen = vi.fn();
        const parentClick = vi.fn();
        const markers = render(h('div', { onClick: parentClick },
            ...[first, second, third].map(citation => h(Citation, { citation, marker: '1', preview: { onOpen } }))));
        expect(markers.map(m => m.textContent)).toEqual(['1', '1', '1']);
        for (const [i, citation] of [first, second, third].entries()) {
            const marker = markers[i];
            expect(marker.getAttribute('aria-label')).toBe(`Citation 1, Lee 2025, page ${i === 2 ? 44 : 43}`);
            expect(marker.getAttribute('role')).toBe('button');
            expect(marker.getAttribute('aria-description')).toContain(citation.preview);
            tabTo(marker);
            expect(tooltip()?.textContent).toContain(citation.preview);
            expect(tooltip()?.textContent).toContain('View source details');
            expect(tooltip()?.textContent).not.toMatch(/Opens PDF|Reveals item/);
            press(marker, 'Enter', { isComposing: true });
            press(marker, ' ', { repeat: true });
            if (i === 0) act(() => { marker.dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true, metaKey: true })); });
            else press(marker, i === 1 ? 'Enter' : ' ');
            expect(onOpen).toHaveBeenCalledTimes(i + 1);
            expect(onOpen.mock.calls[i][0]).toBe(citation);
            expect(onOpen.mock.calls[i][1]).toBe(marker);
            expect(tooltip()).toBeNull();
        }
        expect(parentClick).not.toHaveBeenCalled();
        expect(navigation.activateCitation).not.toHaveBeenCalled();
    });

    it('uses the same preview action for web pages and marks only the pinned occurrence', () => {
        const onOpen = vi.fn();
        const page: Metadata = {
            citation_id: 'web', resolved_ref: { kind: 'external', external_id: 'web-AAAAAAAAAA' },
            citation_type: 'external_reference', web_page: { url: 'https://example.org', title: 'Findings' },
        };
        const [marker, pinned] = render(h(Citation, { citation: page, marker: '2', preview: { onOpen } }),
            h(Citation, { citation: first, marker: '1', preview: { onOpen, active: true } }));
        expect(marker.hasAttribute('aria-current')).toBe(false);
        expect(pinned.getAttribute('aria-current')).toBe('true');
        tabTo(pinned);
        expect(tooltip()).toBeNull();
        act(() => { marker.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
        expect(tooltip()?.textContent).toContain('Findings');
        expect(tooltip()?.textContent).not.toContain('browser');
        act(() => marker.click());
        expect(onOpen).toHaveBeenCalledWith(page, marker);
        expect(navigation.openExternalUrl).not.toHaveBeenCalled();
    });

    it('keeps mixed markers in physical order in both chat and accessible prose', () => {
        setHost({});
        const citation = { ...first, pages: [4, 3, 2], page_labels: { 1: '44', 3: '46' } };
        const [marker] = render(h(Citation, { citation, marker: '1' }));
        expect(marker.textContent).toBe('Lee 2025, p. 44, PDF p. 3, p. 46');
        expect(marker.getAttribute('aria-label')).toContain('page 44, PDF page 3, page 46');
    });

    it('offers a dismissible author-year preview without advertising unavailable actions', () => {
        setHost({});
        const [marker] = render(h(Citation, { citation: first, marker: '1' }));
        expect(marker.textContent).toBe('Lee 2025, p. 43');
        expect(marker.getAttribute('role')).toBe('note');
        tabTo(marker);
        expect(tooltip()?.textContent).toContain('Earlier excerpt');
        expect(tooltip()?.textContent).not.toMatch(/Opens|Reveals|View source/);
        press(marker, 'Escape', { isComposing: true });
        expect(tooltip()).not.toBeNull();
        press(marker, 'Escape');
        expect(tooltip()).toBeNull();
        expect(document.activeElement).toBe(marker);
    });

    it('does not activate streaming or invalid markers', () => {
        const preview = { onOpen: vi.fn() };
        const markers = render(h(Citation, { dataLibraryId: 1, dataZoteroKey: 'PAPER001', preview }),
            h(Citation, { citation: { ...first, invalid: true }, preview }));
        expect(markers).toHaveLength(2);
        for (const marker of markers) {
            expect(marker.tabIndex).toBe(-1);
            act(() => marker.click());
            press(marker, 'Enter');
        }
        expect(preview.onOpen).not.toHaveBeenCalled();
        expect(navigation.activateCitation).not.toHaveBeenCalled();
    });
});

describe('host source rows', () => {
    const rows = [
        { ...first, numericCitation: '1', occurrences: [first], key: 'a-paper' },
        { ...second, numericCitation: '1', occurrences: [second, third], key: 'b-paper' },
    ];

    it('keeps host controls and the selected occurrence with the same row on reorder', () => {
        const open = vi.fn();
        const sources = (citations: typeof rows) => h(CitedSourcesList<typeof rows[number]>, {
            citations,
            getRowKey: source => source.key,
            renderActions: source => h('button', null, source.key),
            renderOccurrences: source => source.occurrences.map(item =>
                h('button', { key: item.preview, onClick: () => open(item) }, item.preview)),
        });
        render(sources(rows));
        expect(container.querySelector('[title="Open PDF"], [title="Reveal in Zotero"]')).toBeNull();
        const buttons = Array.from(container.querySelectorAll('button')) as HTMLButtonElement[];
        expect(buttons.map(b => b.textContent)).toEqual(['a-paper', 'Earlier excerpt', 'b-paper', 'Later excerpt', 'Next page']);
        render(sources([...rows].reverse()));
        expect(container.querySelector('button')).toBe(buttons[2]);
        act(() => buttons[4].click());
        expect(open.mock.calls[0][0]).toBe(third);
    });

    it('keeps the PDF action enabled while a renumbered work refreshes its display data', async () => {
        const item = { ...first, citation_type: 'item' as const, numericCitation: '1' };
        const resolveItemDisplay = vi.fn().mockResolvedValueOnce({ hasReadableAttachment: true })
            .mockReturnValueOnce(new Promise(() => {}));
        setHost({ navigation, itemData: { resolveItemDisplay } } as unknown as ClientHost);
        render(h(CitedSourcesList, { citations: [item] }));
        await act(async () => {});
        const pdf = container.querySelector<HTMLButtonElement>('[aria-label="Open PDF"]')!;
        expect(pdf.disabled).toBe(false);
        render(h(CitedSourcesList, { citations: [{ ...item, numericCitation: '2' }] }));
        expect(resolveItemDisplay).toHaveBeenCalledTimes(2);
        expect(pdf.isConnected).toBe(true);
        expect(pdf.disabled).toBe(false);
    });

    it('dismisses pending library menus when the host takes over the controls', async () => {
        const items = [{ label: 'Show in Library', onClick: vi.fn() }];
        let resolve!: (entries: typeof items) => void;
        const itemMenuItems = vi.fn(() => new Promise<typeof items>(done => { resolve = done; }));
        setHost({ config, navigation: { ...navigation, itemMenuItems } } as unknown as ClientHost);
        const list = h(CitedSourcesList, { citations: rows });
        render(list);
        act(() => {
            container.querySelector('.source-citation')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        });
        expect(itemMenuItems).toHaveBeenCalledOnce();
        render(h(CitedSourcesList, { citations: rows, renderActions: null }));
        await act(async () => resolve(items));
        expect(container.querySelector('[role="menu"]')).toBeNull();
        render(list);
        expect(container.querySelector('[role="menu"]')).toBeNull();
    });

    it('omits unsupported or suppressed buttons and keeps library navigation by default', () => {
        render(h(CitedSourcesList, { citations: rows, renderActions: null }));
        expect(container.querySelector('button')).toBeNull();
        render(h(CitedSourcesList, { citations: rows }));
        for (const name of ['Reveal source', 'Open PDF']) {
            act(() => container.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!.click());
        }
        expect(navigation.revealInLibrary).toHaveBeenCalledWith(expect.objectContaining({ zotero_key: 'PAPER001' }));
        expect(navigation.openSource).toHaveBeenCalledWith(expect.objectContaining({ zotero_key: 'PAPER001' }));
        setHost({});
        render(h(CitedSourcesList, { citations: rows }));
        expect(container.querySelector('button')).toBeNull();
    });
});
