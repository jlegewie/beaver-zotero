// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';
import { DestinationBar, destinationOf } from '../../../react/host/zotero/components/ImportItemsPreview';
import { selectCollection } from '../../../react/utils/selectItem';

vi.mock('../../../react/utils/selectItem', () => ({ selectCollection: vi.fn(), selectLibrary: vi.fn() }));
vi.mock('../../../react/utils/sourceUtils', () => ({}));
vi.mock('../../../react/hooks/useBackgroundTasks', () => ({}));
vi.mock('../../../react/host/zotero/components/agentActionViewHelpers', () => ({}));
vi.mock('../../../src/utils/libraryIdentity', () => ({ resolveLibraryRef: () => 1 }));

beforeEach(() => vi.clearAllMocks());

it('keeps the leaf and library accessible and offers every ancestor through the compact menu', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const path = Array.from({ length: 10 }, (_, i) => ({ key: String(i + 1), name: `Folder ${i + 1}`, parentID: i }));
    vi.stubGlobal('Zotero', {
        Libraries: { get: () => ({ name: 'My Library' }) },
        Collections: { getByLibraryAndKey: () => path[9], get: (id: number) => path[id - 1] },
    });
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    try {
        const destination = destinationOf({ collection_keys: ['10'] } as Parameters<typeof destinationOf>[0])!;
        const render = (compact: boolean) => act(() => root.render(React.createElement(DestinationBar, { destination, compact })));
        render(true);
        expect(container.textContent).toBe('Folder 10');
        expect(container.querySelector('[aria-label="My Library"]')).toBeTruthy();
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Folder 10"]')!.click());
        expect(selectCollection).toHaveBeenCalledWith(path[9]);
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Parent collections"]')!.click());
        const choices = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        expect(choices.map((item) => item.textContent)).toEqual(path.slice(0, -1).map((item) => item.name));
        act(() => choices[0].click());
        expect(selectCollection).toHaveBeenCalledWith(path[0]);
        render(false);
        expect(container.textContent).toBe('My Library' + path.slice(-8).map((item) => item.name).join(''));
        expect(container.querySelector('[aria-label="Parent collections"]')).toBeNull();
    } finally {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
    }
});

it('keeps all sibling destinations reachable on one line and leaves the tool preview intact', () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const others = ['Studies', 'Field notes', 'Methods'].map((name) => ({ key: name, name }));
    const destination = {
        library: null, libraryName: 'Library', path: [], others, tags: ['Journal', 'Review'],
    } as React.ComponentProps<typeof DestinationBar>['destination'];
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    try {
        const render = (compact: boolean) => act(() => root.render(React.createElement(DestinationBar, { destination, compact })));
        render(true);
        expect(container.textContent).toBe('Studies+2');
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Other collections"]')!.click());
        const choices = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
        expect(choices.map((item) => item.textContent)).toEqual(['Field notes', 'Methods']);
        act(() => choices[1].click());
        expect(selectCollection).toHaveBeenCalledWith(others[2]);
        render(false);
        expect(container.textContent).toBe('LibraryStudiesField notesMethodsJournalReview');
    } finally {
        act(() => root.unmount());
        container.remove();
        vi.unstubAllGlobals();
    }
});
