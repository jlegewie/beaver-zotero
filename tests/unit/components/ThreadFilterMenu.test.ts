// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const menu = vi.hoisted(() => ({ props: null as any, none: [] as unknown[] }));

// One stable value: a new array per render would re-run the menu's effects forever.
vi.mock('jotai', () => ({ atom: () => ({}), useAtomValue: () => menu.none }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-ui/primitives/SearchMenu', () => ({
    default: (props: any) => { menu.props = props; return null; },
}));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({ default: ({ children }: any) => children }));
vi.mock('../../../src/utils/libraryIdentity', () => ({ UNRESOLVED_LIBRARY_ID: -1 }));
vi.mock('../../../src/utils/prefs', () => ({ getPref: () => '' }));
vi.mock('../../../src/utils/zoteroUtils', () => ({ getRecentAsync: vi.fn(async () => []), loadFullItemData: vi.fn() }));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: {} }));
vi.mock('../../../react/atoms/ui', () => ({ isLibraryTabAtom: {}, selectedZoteroTabIdAtom: {} }));
vi.mock('../../../react/atoms/zoteroContext', () => ({ selectedZoteroItemsAtom: {} }));
vi.mock('../../../react/utils/search', () => ({ searchSourceItems: vi.fn() }));
vi.mock('../../../react/utils/zoteroTabContext', () => ({ getCurrentContextItemForFilter: () => null }));
vi.mock('../../../react/utils/zoteroTargetContext', () => ({ getActiveZoteroLibraryId: () => null }));
vi.mock('../../../react/components/agentRuns/requestChips/ChipButton', () => ({
    ChipButton: ({ children, ...props }: any) => React.createElement('button', { ...props, 'data-chip': true }, children),
}));
vi.mock('../../../react/components/icons/icons', () => ({ ArrowDownIcon: () => null, FilterIcon: () => null, Icon: () => null }));
vi.mock('../../../react/components/ui/menus/utils/menuItemFactories', () => ({ createThreadFilterMenuItem: vi.fn() }));

import ThreadFilterMenu from '../../../react/components/ui/menus/ThreadFilterMenu';

let root: Root;
let container: HTMLDivElement;

// Async: the menu loads its recent items in an effect.
const render = async (props: Record<string, unknown>) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => root.render(React.createElement(ThreadFilterMenu, { activeFilter: null, onSelect: vi.fn(), noun: 'chats and tables', ...props } as any)));
};
const filter = { libraryId: 1, keys: ['A'], itemKey: 'A', itemType: 'journalArticle', label: 'Paper' };

afterEach(() => { act(() => root?.unmount()); container?.remove(); menu.props = null; });

describe('ThreadFilterMenu', () => {
    it('is the "Filter" chip by default', async () => {
        await render({});
        const button = container.querySelector('button')!;
        expect(button.hasAttribute('data-chip')).toBe(true);
        expect(button.textContent).toBe('Filter');
    });

    it('as an icon, is a menu button named like its tooltip, naming the filter that is on', async () => {
        await render({ iconOnly: true });
        let button = container.querySelector('button')!;
        expect(button.classList.contains('thread-filter-icon-button')).toBe(true);
        expect(button.textContent).toBe('');
        expect(button.getAttribute('aria-label')).toBe('Filter by Zotero item');
        expect(button.getAttribute('aria-haspopup')).toBe('menu');
        expect(button.hasAttribute('aria-pressed')).toBe(false);
        expect(button.classList.contains('thread-filter-icon-button-active')).toBe(false);
        act(() => root.unmount()); container.remove();

        await render({ iconOnly: true, activeFilter: filter });
        button = container.querySelector('button')!;
        expect(button.getAttribute('aria-label')).toBe('Filter by Zotero item, filtered by Paper');
        expect(button.classList.contains('thread-filter-icon-button-active')).toBe(true);
    });

    it('as an icon at the row’s end, opens its menu leftward from the icon', async () => {
        await render({ iconOnly: true });
        const button = container.querySelector('button')!;
        button.getBoundingClientRect = () => ({ left: 400, right: 427, top: 10, bottom: 31, width: 27, height: 21, x: 400, y: 10, toJSON: () => ({}) });
        await act(async () => button.click());
        expect(menu.props.isOpen).toBe(true);
        expect(menu.props.position).toEqual({ x: 427 - 250, y: 31 });
    });
});
