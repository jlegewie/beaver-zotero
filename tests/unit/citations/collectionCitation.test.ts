// @vitest-environment jsdom

/**
 * A citation whose id names a collection arrives invalid: no citation resolves
 * to a collection. The chat asks the host what the key names and shows the
 * collection in place of the "?" marker. It is still not a source, so it takes
 * no number and no export carries it.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { citationKeyToMarkerAtom, citationsAtom } from '@beaver/agent-core/citations/atoms';
import type { Citation as CitationMetadata } from '@beaver/agent-core/types/citations';
import { setHost } from '@beaver/agent-ui/host';
import type { LinkedObject } from '@beaver/agent-ui/host/types';
import Citation from '@beaver/agent-ui/chat/Citation';

const revealObject = vi.fn();
let root: Root | null = null;
let container: HTMLDivElement;
let store: ReturnType<typeof createStore>;

function invalidCitation(key: string): CitationMetadata {
    return {
        citation_id: `c-${key}`,
        requested_ref: { kind: 'zotero', library_id: 1, library_ref: 'u', zotero_key: key },
        invalid: true,
        invalid_reason: 'item_not_found',
        raw_tag: `<citation id="u-${key}"/>`,
        run_id: 'run-1',
    } as unknown as CitationMetadata;
}

function tag(key: string, props: Record<string, unknown> = {}) {
    return React.createElement(
        Provider,
        { store },
        React.createElement(Citation, {
            'data-library-id': '1',
            'data-library-ref': 'u',
            'data-zotero-key': key,
            ...props,
        }),
    );
}

function registerHost(
    resolveLinkedObject?: () => Promise<LinkedObject | null>,
    citationFormat: 'author-year' | 'numeric' = 'author-year',
) {
    setHost({
        navigation: { revealObject } as any,
        itemData: { resolveLinkedObject } as any,
        config: { citationFormat: () => citationFormat } as any,
    });
}

/** Render an invalid citation of `key`. Each test uses its own key: lookups are cached per key. */
async function render(key: string): Promise<HTMLElement> {
    store.set(citationsAtom, [invalidCitation(key)]);
    await act(async () => {
        root = createRoot(container);
        root.render(tag(key));
    });
    return container.querySelector('.zotero-citation') as HTMLElement;
}

function expectInvalidMarker(marker: HTMLElement) {
    expect(marker.textContent).toBe('?');
    expect(marker.classList.contains('invalid')).toBe(true);
    act(() => marker.click());
    expect(revealObject).not.toHaveBeenCalled();
}

describe('a citation that names a collection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        store = createStore();
        container = document.createElement('div');
        document.body.appendChild(container);
    });

    afterEach(() => {
        act(() => root?.unmount());
        root = null;
        container.remove();
        setHost({});
        delete (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    });

    it.each([['author-year', 'AAAA2222'], ['numeric', 'BBBB2222']] as const)(
        'shows the collection and reveals it on click (%s)',
        async (format, key) => {
            registerHost(async () => ({ kind: 'collection', name: 'Reading' }), format);
            const marker = await render(key);
            expect(marker.textContent).toBe('Reading');
            expect(marker.classList.contains('invalid')).toBe(false);
            expect(marker.querySelector('.markdown-link-icon svg')).not.toBeNull();
            act(() => marker.click());
            expect(revealObject).toHaveBeenCalledWith(expect.objectContaining({ library_ref: 'u', zotero_key: key }));
            expect(store.get(citationKeyToMarkerAtom)).toEqual({});
        },
    );

    it('limits the width of a long name', async () => {
        registerHost(async () => ({ kind: 'collection', name: 'Reading '.repeat(20) }));
        const label = (await render('CCCC2222')).querySelector('.truncate') as HTMLElement;
        expect(label.style.maxWidth).toBe('200px');
    });

    it('follows a rename and a deletion while it is shown', async () => {
        let current: LinkedObject | null = { kind: 'collection', name: 'Before' };
        let changed = () => {};
        const unsubscribe = vi.fn();
        const subscribeCollectionChanges = vi.fn((_ref: unknown, callback: () => void) => {
            changed = callback;
            return unsubscribe;
        });
        setHost({
            navigation: { revealObject } as any,
            itemData: { resolveLinkedObject: async () => current, subscribeCollectionChanges } as any,
        });
        expect((await render('KKKK2222')).textContent).toBe('Before');
        expect(subscribeCollectionChanges).toHaveBeenCalledWith(expect.objectContaining({ zotero_key: 'KKKK2222' }), expect.any(Function));

        current = { kind: 'collection', name: 'After' };
        await act(async () => changed());
        expect(container.querySelector('.zotero-citation')!.textContent).toBe('After');
        expect(unsubscribe).not.toHaveBeenCalled();

        current = null;
        await act(async () => changed());
        expectInvalidMarker(container.querySelector('.zotero-citation') as HTMLElement);
        expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('shows the current name when it mounts again after a rename', async () => {
        registerHost(async () => ({ kind: 'collection', name: 'Before' }));
        expect((await render('LLLL2222')).textContent).toBe('Before');
        act(() => root?.unmount());
        registerHost(async () => ({ kind: 'collection', name: 'After' }));
        expect((await render('LLLL2222')).textContent).toBe('After');
    });

    it('stays invalid while the lookup is pending', async () => {
        registerHost(() => new Promise(() => {}));
        expectInvalidMarker(await render('DDDD2222'));
    });

    it('stays invalid when the key names something else or nothing', async () => {
        registerHost(async () => ({ kind: 'item' }));
        expectInvalidMarker(await render('EEEE2222'));
        act(() => root?.unmount());
        registerHost(async () => null);
        expectInvalidMarker(await render('FFFF2222'));
    });

    it('stays invalid when the lookup fails', async () => {
        registerHost(async () => { throw new Error('lookup failed'); });
        expectInvalidMarker(await render('GGGG2222'));
    });

    it('stays invalid on a host without the lookup', async () => {
        registerHost();
        expectInvalidMarker(await render('HHHH2222'));
    });

    it('exports nothing, even once the collection is known', async () => {
        registerHost(async () => ({ kind: 'collection', name: 'Reading' }));
        expect((await render('JJJJ2222')).textContent).toBe('Reading');
        expect(renderToStaticMarkup(tag('JJJJ2222', { exportRendering: true }))).toBe('');
    });
});
