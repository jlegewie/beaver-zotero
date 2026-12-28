// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// The library Zotero shows may be one the user excluded.
vi.mock('../../../react/utils/zoteroTargetContext', () => ({ getActiveZoteroLibraryId: () => 99 }));
vi.mock('../../../react/components/ui/menus/utils/menuItemFactories', () => ({
    createTagMenuItem: (tag: { tag: string }) => ({ label: tag.tag, onClick: () => {} }),
}));

import { useTagsMenu } from '../../../react/components/ui/menus/hooks/useTagsMenu';

const getAll = vi.fn(async (libraryId: number) => [{ tag: `tag of ${libraryId}`, type: 0 }]);
const context = { currentTags: [] } as never;
const searchable = [1, 2, 99];
let labels: string[] = [];
let root: Root;

function Harness({ libraryId }: { libraryId: number | null }) {
    const { menuItems } = useTagsMenu({ isActive: true, searchQuery: '', libraryId, searchableLibraryIds: searchable, tagMenuItemContext: context });
    labels = menuItems.map((item) => String(item.label));
    return null;
}
const show = (libraryId: number | null) => act(async () => { root.render(React.createElement(Harness, { libraryId })); });

beforeEach(() => {
    getAll.mockClear();
    vi.stubGlobal('Zotero', { ...(globalThis as any).Zotero, Tags: { getAll, getID: () => 1, getColor: () => false }, Libraries: { get: (id: number) => ({ libraryID: id, name: 'Library' }) } });
    root = createRoot(document.createElement('div'));
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it('lists the tags of the library the row resolved, not of the one Zotero shows', async () => {
    await show(2);
    expect(getAll.mock.calls).toEqual([[2]]);
    expect(labels).toContain('tag of 2');
});

it('lists nothing without a resolved library', async () => {
    await show(null);
    expect(getAll).not.toHaveBeenCalled();
});
