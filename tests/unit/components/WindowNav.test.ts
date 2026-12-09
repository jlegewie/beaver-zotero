// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).Zotero = { isMac: true };

let root: Root;
let container: HTMLDivElement;

const thread = { id: 'thread-1', name: 'Reading list', isPinned: false };

const mocks = vi.hoisted(() => ({
    history: null as any,
    tables: null as any[] | null,
    kind: 'chats' as string,
    setKind: null as any,
}));

vi.mock('jotai', () => ({
    atom: () => ({}),
    useAtomValue: () => null,
    useSetAtom: () => vi.fn(),
}));
vi.mock('../../../react/hooks/useTableList', async () => ({
    // The real list mode, over the kind and tables mocked here.
    useHistoryListMode: (await vi.importActual<typeof import('../../../react/hooks/useTableList')>('../../../react/hooks/useTableList')).useHistoryListMode,
    useTablesForItem: () => null,
    useHistoryKind: () => {
        const hasTables = !!mocks.tables && mocks.tables.length > 0;
        return { tables: mocks.tables, hasTables, kind: hasTables ? mocks.kind : 'chats', setKind: mocks.setKind };
    },
    filterTablesByTitle: (tables: any[], query: string) => tables.filter(t => t.title.toLowerCase().includes(query.trim().toLowerCase())),
}));
vi.mock('../../../react/components/history/TableHistoryRow', () => ({
    default: ({ entry }: any) => React.createElement('div', { 'data-table-key': entry.key }, entry.title),
}));
vi.mock('../../../react/atoms/threads', () => ({ newThreadAtom: {} }));
vi.mock('../../../react/atoms/auth', () => ({ userAtom: {} }));
vi.mock('../../../react/atoms/profile', () => ({ creditPlanAtom: {}, hasCreditPlanAtom: {}, searchableLibraryIdsAtom: {} }));
vi.mock('../../../react/components/ui/menus/ThreadFilterMenu', () => ({
    default: () => React.createElement('button', { 'data-filter-menu': true }, 'Filter'),
}));
vi.mock('../../../react/components/icons/zotero', () => ({ CSSIcon: () => null, CSSItemTypeIcon: () => null }));
vi.mock('../../../react/utils/threadItemFilter', () => ({ buildThreadItemFilter: vi.fn() }));
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
vi.mock('../../../src/ui/ui', () => ({ BeaverUIFactory: { commandBeaverWindow: vi.fn() } }));
vi.mock('../../../react/utils/clipboard', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../../../react/hooks/useThreadHistory', () => ({ useThreadHistory: () => mocks.history }));
vi.mock('../../../react/hooks/useThreadHistoryScroll', () => ({
    useThreadHistoryScroll: () => ({ scrollRef: { current: null }, sentinelRef: { current: null } }),
}));
vi.mock('../../../react/components/ui/buttons/UserAccountMenuButton', () => ({ useAccountMenuItems: () => [] }));
vi.mock('../../../react/components/preferences/BillingSection', () => ({ formatPlanName: () => '' }));
vi.mock('../../../react/components/ChatLoadFailure', () => ({ default: () => null }));
vi.mock('../../../react/components/icons/icons', () => {
    const NullIcon = () => null;
    return { Icon: NullIcon, MoreHorizontalIcon: NullIcon, PlusSignIcon: NullIcon, SearchIcon: NullIcon, UserIcon: NullIcon, CancelIcon: NullIcon,
        DeleteIcon: NullIcon, EditIcon: NullIcon, PinIcon: NullIcon, PinOffIcon: NullIcon, ChattingIcon: NullIcon, TableIcon: NullIcon,
        BubbleChatQuestionIcon: NullIcon, LibraryIcon: NullIcon, LinkIcon: NullIcon, PictureInPictureIcon: NullIcon };
});
vi.mock('@beaver/agent-ui/icons/Spinner', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/primitives/MenuButton', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({ default: ({ children }: any) => children }));

import WindowNav from '../../../react/components/window/WindowNav';

const makeHistory = (overrides: Record<string, unknown> = {}) => ({
    searchQuery: '',
    setSearchQuery: vi.fn(),
    activeQuery: '',
    submitSearch: vi.fn(),
    isLoading: false,
    view: { error: null, hasMore: false, status: 'ready' },
    reload: vi.fn(),
    visibleRows: [thread],
    pinnedThreads: [],
    groups: [{ label: 'Today', threads: [thread] }],
    currentThreadId: null,
    isPinPending: () => false,
    selectThread: vi.fn(),
    togglePin: vi.fn(),
    renameThread: vi.fn(),
    deleteThread: vi.fn(),
    ...overrides,
});

const render = () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(React.createElement(WindowNav, { collapsed: false })));
};

const row = () => container.querySelector<HTMLElement>('[data-thread-id="thread-1"]')!;
const rowButton = () => row().querySelector<HTMLButtonElement>('.history-row-main')!;
const menuButton = () => row().querySelector<HTMLButtonElement>('.history-row-action[aria-haspopup="menu"]')!;
const menu = () => container.querySelector<HTMLElement>('[role="menu"]');

/** Sends a native right-click and reports whether the native menu was suppressed. */
const rightClick = (target: Element, x: number, y: number) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
};

/** Gives the trailing button a real box; jsdom lays nothing out. */
const placeMenuButton = () => {
    menuButton().getBoundingClientRect = () => ({
        left: 200, top: 30, right: 224, bottom: 54, width: 24, height: 24, x: 200, y: 30, toJSON: () => ({}),
    });
};

beforeEach(() => { mocks.history = makeHistory(); mocks.tables = null; mocks.kind = 'chats'; mocks.setKind = vi.fn(); });
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

describe('thread row menu', () => {
    it('opens the row menu at the pointer on right-click, suppressing the native menu', () => {
        render();
        expect(menu()).toBeNull();

        const suppressed = rightClick(rowButton(), 120, 240);

        expect(suppressed).toBe(true);
        expect(menu()).not.toBeNull();
        expect(menu()!.style.position).toBe('fixed');
        expect(menu()!.style.left).toBe('120px');
        expect(menu()!.style.top).toBe('240px');
        const labels = Array.from(menu()!.querySelectorAll('[role="menuitem"]')).map(el => el.getAttribute('aria-label'));
        // In the separate window there is no "Open in Beaver window".
        expect(labels).toEqual(['Rename chat…', 'Pin chat', 'Copy link to chat', 'Delete chat…']);
        expect(row().classList.contains('history-row-menu-open')).toBe(true);
    });

    it('hangs the menu under the trailing button when that button is clicked', () => {
        render();
        placeMenuButton();

        act(() => menuButton().click());

        expect(menu()).not.toBeNull();
        expect(menu()!.style.left).toBe('194px');
        expect(menu()!.style.top).toBe('59px');
        expect(menuButton().getAttribute('aria-expanded')).toBe('true');
    });

    it('falls back to the button anchor for a keyboard-invoked context menu', () => {
        render();
        placeMenuButton();

        rightClick(rowButton(), 0, 0);

        expect(menu()!.style.left).toBe('194px');
        expect(menu()!.style.top).toBe('59px');
    });

    it('leaves an open menu in place when the right-click lands inside it', () => {
        render();
        rightClick(rowButton(), 120, 240);
        const item = menu()!.querySelector('[role="menuitem"]')!;

        const suppressed = rightClick(item, 300, 400);

        expect(suppressed).toBe(true);
        expect(menu()!.style.left).toBe('120px');
        expect(menu()!.style.top).toBe('240px');
    });

    it('offers no menu while the row\'s pin toggle is pending', () => {
        mocks.history = makeHistory({ isPinPending: () => true });
        render();

        const suppressed = rightClick(rowButton(), 120, 240);

        expect(suppressed).toBe(false);
        expect(menu()).toBeNull();
        expect(menuButton()).toBeNull();
    });
});

describe('chat waiting on the user', () => {
    it('marks the row and names what it waits on in the row label', () => {
        const waiting = { ...thread, awaitingInput: { agent_action_approval: 2 } };
        mocks.history = makeHistory({ visibleRows: [waiting], groups: [{ label: 'Today', threads: [waiting] }] });
        render();

        expect(row().querySelector('.thread-awaiting-input')).not.toBeNull();
        expect(rowButton().getAttribute('aria-label')).toBe('Reading list, waiting for 2 approvals');
    });

    it('leaves other rows unmarked', () => {
        render();

        expect(row().querySelector('.thread-awaiting-input')).toBeNull();
        expect(rowButton().hasAttribute('aria-label')).toBe(false);
    });
});

describe('history kind', () => {
    const table = { libraryID: 1, key: 'TABLE1', itemID: 1, title: 'Knee OA trajectories', modified: Date.now(), fileModified: Date.now() };
    const toggle = () => container.querySelector('[role="group"][aria-label="History"]');
    const search = () => container.querySelector<HTMLInputElement>('.beaver-window-nav-search-input')!;

    it('shows no toggle and the chats to a user without tables, whatever was chosen before', () => {
        mocks.tables = [];
        mocks.kind = 'tables';
        render();
        expect(toggle()).toBeNull();
        expect(row()).not.toBeNull();
        expect(search().placeholder).toBe('Search chats');
    });

    it('lists the tables in place of the chats when the user chose them', () => {
        mocks.tables = [table];
        mocks.kind = 'tables';
        render();
        expect(toggle()).not.toBeNull();
        expect(container.querySelector('[data-thread-id="thread-1"]')).toBeNull();
        expect(container.querySelector('[data-table-key="TABLE1"]')?.textContent).toBe('Knee OA trajectories');
        expect(search().placeholder).toBe('Search chats and tables');
    });

    it('searches both: matching tables first, then the chats, with neither tab selected', () => {
        mocks.tables = [table, { ...table, key: 'TABLE2', title: 'Biochar imaging' }];
        mocks.kind = 'tables';
        mocks.history = makeHistory({ searchQuery: 'knee', activeQuery: 'knee' });
        render();
        const pressed = Array.from(toggle()!.querySelectorAll('button')).map(b => b.getAttribute('aria-pressed'));
        expect(pressed).toEqual(['false', 'false']);
        expect(container.querySelector('[data-table-key="TABLE1"]')).not.toBeNull();
        expect(container.querySelector('[data-table-key="TABLE2"]')).toBeNull();
        expect(row()).not.toBeNull();
        const labels = Array.from(container.querySelectorAll('.beaver-window-nav-group-label')).map(el => el.textContent);
        expect(labels).toEqual(['Tables', 'Chats']);

        // A tab narrows the results to its kind; clicking it again shows both.
        const tablesTab = () => toggle()!.querySelectorAll('button')[1] as HTMLButtonElement;
        act(() => tablesTab().click());
        expect(row()).toBeNull();
        expect(container.querySelector('[data-table-key="TABLE1"]')).not.toBeNull();
        act(() => tablesTab().click());
        expect(row()).not.toBeNull();
        // Narrowing one search is not a browsing choice.
        expect(mocks.setKind).not.toHaveBeenCalled();
    });

    it('remembers a tab picked while browsing', () => {
        mocks.tables = [table];
        render();
        act(() => (toggle()!.querySelectorAll('button')[1] as HTMLButtonElement).click());
        expect(mocks.setKind).toHaveBeenCalledWith('tables');
    });

    it('says no chats matched, under their heading, when only tables did', () => {
        mocks.tables = [table];
        mocks.history = makeHistory({ searchQuery: 'knee', activeQuery: 'knee', visibleRows: [], groups: [] });
        render();
        expect(container.querySelector('[data-table-key="TABLE1"]')).not.toBeNull();
        const labels = Array.from(container.querySelectorAll('.beaver-window-nav-group-label')).map(el => el.textContent);
        expect(labels).toEqual(['Tables', 'Chats']);
        expect(container.querySelector('.beaver-window-nav-empty')?.textContent).toBe('No matching chats');
    });

    it('shows no empty state under pinned chats the paged view has not reached', () => {
        mocks.history = makeHistory({ visibleRows: [], groups: [], pinnedThreads: [{ ...thread, isPinned: true }] });
        render();
        expect(row()).not.toBeNull();
        expect(container.querySelector('.beaver-window-nav-empty')).toBeNull();
    });

    it('says nothing about chats until the typed search has settled', () => {
        mocks.tables = [table];
        // Typed, not yet searched: the tables match at once, the chats not yet.
        mocks.history = makeHistory({ searchQuery: 'knee', activeQuery: '', visibleRows: [], groups: [] });
        render();
        expect(container.querySelector('[data-table-key="TABLE1"]')).not.toBeNull();
        expect(container.querySelector('.beaver-window-nav-empty')).toBeNull();
    });

    it('says nothing about chats while the settled search has not loaded yet', () => {
        mocks.tables = [table];
        mocks.history = makeHistory({
            searchQuery: 'knee', activeQuery: 'knee', visibleRows: [], groups: [],
            view: { error: null, hasMore: false, status: 'idle' },
        });
        render();
        expect(container.querySelector('.beaver-window-nav-empty')).toBeNull();
    });

    it('names the list "History" once it holds tables', () => {
        mocks.tables = [];
        render();
        expect(container.querySelector('nav')!.getAttribute('aria-label')).toBe('Chat history');
        act(() => root.unmount());
        container.remove();
        mocks.tables = [table];
        render();
        expect(container.querySelector('nav')!.getAttribute('aria-label')).toBe('History');
    });

    it('offers the item filter beside the tabs only to a user with tables', () => {
        mocks.tables = [];
        render();
        expect(container.querySelector('[data-filter-menu]')).toBeNull();
        act(() => root.unmount());
        container.remove();
        mocks.tables = [table];
        render();
        expect(container.querySelector('.beaver-window-nav-kind [data-filter-menu]')).not.toBeNull();
    });

    it('keeps the chats with the toggle on Chats', () => {
        mocks.tables = [table];
        render();
        const pressed = Array.from(toggle()!.querySelectorAll('button')).map(b => [b.textContent, b.getAttribute('aria-pressed')]);
        expect(pressed).toEqual([['Chats', 'true'], ['Tables', 'false']]);
        expect(row()).not.toBeNull();
    });
});
