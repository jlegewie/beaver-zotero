// @vitest-environment jsdom

/**
 * The find-sources showcase: searches, citations and an import, on a loop.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import FindSourcesShowcase from '../../../../react/components/ui/popup/showcases/FindSourcesShowcase';

let root: Root | null = null;
let container: HTMLDivElement;

function mount() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root!.render(React.createElement(FindSourcesShowcase)); });
}

const text = () => container.textContent ?? '';

/** Plays until the condition holds, or fails if it never does. */
function playUntil(condition: () => boolean, maxMs = 30_000) {
    let elapsed = 0;
    while (!condition() && elapsed < maxMs) {
        act(() => { vi.advanceTimersByTime(50); });
        elapsed += 50;
    }
    expect(condition()).toBe(true);
}

beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    container.remove();
    vi.useRealTimers();
});

describe('FindSourcesShowcase', () => {
    it('searches, follows citations, imports the papers, and starts over', () => {
        mount();
        expect(text()).toBe('');

        playUntil(() => container.querySelectorAll('.shimmer-text').length === 3);
        expect(text()).toContain('PubMed search');
        expect(text()).not.toContain('(20 of 3362)');

        playUntil(() => text().includes('(20 of 3362)'));
        expect(container.querySelectorAll('.shimmer-text')).toHaveLength(0);

        playUntil(() => text().includes('Citations to Mackensen et al. 2023'));
        expect(text()).toContain('(20 of 344)');

        playUntil(() => text().includes('Imported5 Items (4 with full text)'));
        expect(container.querySelectorAll('.beaver-sources-showcase__paper')).toHaveLength(3);

        playUntil(() => text() === '');
    });

    it('takes nothing with it: no pointer, no focus, no timers once gone', () => {
        mount();
        expect(container.querySelector('.beaver-showcase')?.getAttribute('aria-hidden')).toBe('true');
        expect(container.querySelector('[tabindex]:not([tabindex="-1"])')).toBeNull();
        act(() => { vi.advanceTimersByTime(500); });
        act(() => { root?.unmount(); });
        root = null;
        expect(vi.getTimerCount()).toBe(0);
    });
});
