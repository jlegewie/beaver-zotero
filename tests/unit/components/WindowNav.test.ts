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
    store: null as any,
    tables: null as any[] | null,
    kind: 'chats' as string,
    setKind: null as any,
}));

vi.mock('jotai', async (importOriginal) => {
    const actual = await importOriginal<typeof import('jotai')>();
    return {
        ...actual,
        useStore: () => mocks.store,
        useAtom: (atom: any) => actual.useAtom(atom, { store: mocks.store }),
        // Real atoms read the test's store; the stand-ins of mocked modules read nothing.
        useAtomValue: (atom: any) => (typeof atom?.read === 'function' ? mocks.store.get(atom) : null),
        useSetAtom: () => vi.fn(),
    };
});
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
vi.mock('../../../react/runtime/windowRuntime', () => ({ getHostWindow: () => window }));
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
    return { Folder02Icon: NullIcon, Folder03Icon: NullIcon, SettingsIcon: NullIcon, AlertIcon: NullIcon, Icon: NullIcon, MoreHorizontalIcon: NullIcon, PlusSignIcon: NullIcon, SearchIcon: NullIcon, UserIcon: NullIcon, CancelIcon: NullIcon,
        DeleteIcon: NullIcon, EditIcon: NullIcon, PinIcon: NullIcon, PinOffIcon: NullIcon, ChattingIcon: NullIcon, TableIcon: NullIcon,
        BubbleChatQuestionIcon: NullIcon, LibraryIcon: NullIcon, LinkIcon: NullIcon, PictureInPictureIcon: NullIcon };
});
vi.mock('@beaver/agent-ui/icons/Spinner', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/primitives/MenuButton', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({ default: ({ children }: any) => children }));

import { eventManager } from '../../../react/events/eventManager';
import WindowNav from '../../../react/components/window/WindowNav';

import { createStore } from 'jotai';
import { runActivityAtom, unseenChatsAtom } from '../../../react/atoms/runActivity';
import { projectsAtom, threadViewsAtom, threadEntitiesAtom, storedChatDraftsAtom } from '../../../react/atoms/threadList';

/** The chats with a response going. */
const setRunning = (...threadIds: string[]) => mocks.store.set(runActivityAtom, threadIds.map((threadId, i) => ({
    threadId, sessionId: `s-${threadId}`, awaiting: null, startedAt: i, working: true,
})));
const setUnseen = (unseen: Record<string, string>) => mocks.store.set(unseenChatsAtom, unseen);

const makeHistory = (overrides: Record<string, unknown> = {}) => ({
    showPinnedGroup: !overrides.activeQuery,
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

beforeEach(() => { mocks.store = createStore(); mocks.history = makeHistory(); mocks.tables = null; mocks.kind = 'chats'; mocks.setKind = vi.fn(); });
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

it('marks the new chat drafts heading once for multiple drafts', () => {
    mocks.store.set(storedChatDraftsAtom, ['First', 'Second'].map(content => ({
        id: content, threadId: null, preview: content,
    })));
    render();
    const group = container.querySelector('section[aria-label="New chat drafts"]')!;
    expect(group.querySelectorAll('.history-row-nav[data-draft-id] .history-row-action-danger')).toHaveLength(2);
    expect(group.querySelectorAll('.thread-draft-icon')).toHaveLength(1);
    expect(group.querySelector('.beaver-window-nav-group-label .thread-draft-icon')).not.toBeNull();
});

const projects = ['Greenhouse', 'Ocean'].map(name => ({
    id: name.toLowerCase(), data: { name, version: 1, description: null, attachments: [] },
}));

it('expands a project between pinned and recent chats and loads its own page', () => {
    const loadThreadPage = vi.fn();
    Zotero.Beaver = { threads: { retainView: () => () => {}, loadThreadPage } } as any;
    mocks.history = makeHistory({ viewKey: 'base', showPinnedGroup: true, pinnedThreads: [{ ...thread, id: 'pin', name: 'Pinned' }] });
    mocks.store.set(projectsAtom, projects);
    mocks.store.set(threadViewsAtom, new Map([['base|project:ocean', { status: 'ready', ids: ['child'] }]]));
    mocks.store.set(threadEntitiesAtom, new Map([['child', { ...thread, id: 'child', name: 'Waves', projectId: 'ocean' }]]));
    render();
    const folder = container.querySelector<HTMLButtonElement>('[data-project-id="ocean"] button')!;
    expect(Array.from(container.querySelectorAll('section')).map(s => s.getAttribute('aria-label')))
        .toEqual(['Pinned chats', 'Projects', 'Recent chats']);
    expect(folder.getAttribute('aria-expanded')).toBe('false');
    expect(loadThreadPage).not.toHaveBeenCalled();
    act(() => folder.click());
    expect(loadThreadPage).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'ocean' }));
    expect(folder.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-thread-id="child"]')?.textContent).toContain('Waves');
    act(() => folder.click());
    expect(container.querySelector('[data-thread-id="child"]')).toBeNull();
});

it('folds each chat section independently and keeps search results outside the folded sections', () => {
    mocks.history = makeHistory({ pinnedThreads: [{ ...thread, id: 'pin' }] });
    mocks.store.set(projectsAtom, projects);
    render();
    const headings = container.querySelectorAll<HTMLButtonElement>('.history-section-heading button[aria-expanded]');
    const [pinned, folders, recent] = headings;
    expect(Array.from(headings, b => b.textContent)).toEqual(['Pinned', 'Projects', 'Recent']);
    expect(container.querySelectorAll('.history-section-heading button:not([aria-expanded])')).toHaveLength(1);
    act(() => pinned.click());
    expect(container.querySelector('[data-thread-id="pin"]')!.closest('[hidden]')).not.toBeNull();
    expect(row().closest('[hidden]')).toBeNull();
    act(() => { folders.click(); recent.click(); });
    expect(container.querySelector('[data-project-id]')!.closest('[hidden]')).not.toBeNull();
    expect(row().closest('[hidden]')).not.toBeNull();
    act(() => pinned.click());
    expect(container.querySelector('[data-thread-id="pin"]')!.closest('[hidden]')).toBeNull();

    mocks.history.searchQuery = 'Reading';
    act(() => root.render(React.createElement(WindowNav, { collapsed: false })));
    expect(row().closest('[hidden]')).not.toBeNull();
    mocks.history = makeHistory({ activeQuery: 'Reading', searchQuery: 'Reading', showPinnedGroup: false });
    act(() => root.render(React.createElement(WindowNav, { collapsed: false })));
    expect(container.querySelector('.history-section-heading')).toBeNull();
    expect(row().closest('[hidden]')).toBeNull();
    mocks.history = makeHistory();
    act(() => root.render(React.createElement(WindowNav, { collapsed: false })));
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Recent chats"] button')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    act(() => toggle.click());
    expect(row().closest('[hidden]')).toBeNull();
});

it('changes a filed chat from the hover submenu and keeps its current project read-only', () => {
    const moveThread = vi.fn();
    Zotero.Beaver = { threads: { moveThread } } as any;
    mocks.history = makeHistory({ groups: [{ label: 'Today', threads: [{ ...thread, projectId: 'ocean' }] }] });
    mocks.store.set(projectsAtom, projects);
    render();
    rightClick(rowButton(), 80, 60);
    const change = menu()!.querySelector<HTMLElement>('[aria-label="Change project"]')!;
    act(() => { change.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    const submenu = container.querySelector<HTMLElement>('[role="menu"][aria-label="Change project"]')!;
    expect(submenu.textContent).toContain('CurrentOcean');
    const choices = Array.from(submenu.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(choices.map(c => c.getAttribute('aria-label'))).toEqual(['Greenhouse', 'New Project', 'Remove from Project']);
    act(() => choices[0].click());
    expect(moveThread).toHaveBeenCalledWith(thread.id, 'greenhouse');
});

it('keeps removal accessible while Change project is disabled for the only project', () => {
    mocks.history = makeHistory({ groups: [{ label: 'Today', threads: [{ ...thread, projectId: 'ocean' }] }] });
    mocks.store.set(projectsAtom, projects.slice(1));
    render();
    act(() => menuButton().click());
    expect(menu()!.querySelector('[aria-label="Change project"]')?.getAttribute('aria-disabled')).toBe('true');
    expect(menu()!.querySelector('[aria-label="Remove from Project"]')).not.toBeNull();
});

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
        expect(labels).toEqual(['Rename chat…', 'Pin chat', 'Move to Project', 'Copy link to chat', 'Delete chat…']);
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

    it('clears the search when Show chats opens the sidebar', () => {
        mocks.history = makeHistory({ searchQuery: 'knee', activeQuery: 'knee' });
        render();
        act(() => eventManager.dispatch('showAllChats', {}));
        expect(mocks.history.setSearchQuery).toHaveBeenCalledWith('');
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

    it('keeps Recent folded while matching tables before the chat search settles', () => {
        mocks.tables = [table];
        render();
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Recent chats"] button')!.click());
        mocks.history = makeHistory({ searchQuery: 'knee' });
        act(() => root.render(React.createElement(WindowNav, { collapsed: false })));
        expect(container.querySelector('[data-table-key="TABLE1"]')).not.toBeNull();
        expect(row().closest('[hidden]')).not.toBeNull();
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

describe('chats that need the user, and chats responding', () => {
    const pinned = { id: 'thread-2', name: 'Pinned chat', isPinned: true };
    const responding = { id: 'thread-3', name: 'Old running chat', isPinned: false };
    const waiting = { id: 'thread-4', name: 'Pick a colour', isPinned: false, awaitingInput: { ask_user_question: 1 } };
    const rowOf = (id: string) => container.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;

    it('stay in order under Recent with their own status marks', () => {
        setRunning('thread-3');
        mocks.history = makeHistory({
            pinnedThreads: [pinned], groups: [{ label: 'Today', threads: [responding, thread] }, { label: 'Older', threads: [waiting] }],
        });
        render();

        const labels = Array.from(container.querySelectorAll('.beaver-window-nav-group-label')).map(el => el.textContent);
        expect(labels).toEqual(['Pinned', 'Projects', 'Recent']);
        expect(Array.from(container.querySelectorAll('[aria-label="Recent chats"] [data-thread-id]'), el => el.getAttribute('data-thread-id')))
            .toEqual(['thread-3', 'thread-1', 'thread-4']);
        expect(rowOf('thread-3').querySelector('.thread-run-indicator')).not.toBeNull();
        expect(rowOf('thread-4').querySelector('.thread-awaiting-input')).not.toBeNull();
        expect(rowOf('thread-1').querySelector('.thread-run-indicator, .thread-awaiting-input')).toBeNull();
    });

    it('offers no Stop on a responding row: its menu is the usual one', () => {
        setRunning('thread-1');
        render();

        expect(row().querySelectorAll('button')).toHaveLength(2);
        rightClick(rowButton(), 120, 240);
        const labels = Array.from(menu()!.querySelectorAll('[role="menuitem"]')).map(el => el.getAttribute('aria-label'));
        expect(labels).toEqual(['Rename chat…', 'Pin chat', 'Move to Project', 'Copy link to chat', 'Delete chat…']);
    });
});

describe('a chat whose response ended while no window showed it', () => {
    it('carries the alert until opened when the response failed, and its label says how it ended', () => {
        setUnseen({ 'thread-1': 'failed' });
        render();

        expect(row().querySelector('.thread-unseen-mark')).not.toBeNull();
        expect(row().querySelector('.thread-new-response')).toBeNull();
        expect(rowButton().getAttribute('aria-label')).toBe("Reading list, response failed");
    });

    it('carries the new-response dot when it finished', () => {
        setUnseen({ 'thread-1': 'finished' });
        render();

        expect(row().querySelector('.thread-new-response')).not.toBeNull();
        expect(row().querySelector('.thread-unseen-mark')).toBeNull();
        expect(rowButton().getAttribute('aria-label')).toBe('Reading list, new response');
    });

    it('shows one mark only, the run\'s, while a response is going again', () => {
        setUnseen({ 'thread-1': 'failed' });
        setRunning('thread-1');
        render();

        expect(row().querySelector('.thread-run-indicator')).not.toBeNull();
        expect(row().querySelector('.thread-unseen-mark, .thread-new-response')).toBeNull();
    });
});

describe('renaming a chat', () => {
    const renameInput = () => container.querySelector<HTMLInputElement>('.history-row-rename');
    /** Types into the field as a user does, through React's change handling. */
    const type = (input: HTMLInputElement, value: string) => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        act(() => {
            setter.call(input, value);
            input.setSelectionRange(value.length, value.length);
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
    };
    const rerender = () => act(() => root.render(React.createElement(WindowNav, { collapsed: false })));

    it('renames only the selected copy of a pinned project chat', () => {
        Zotero.Beaver = { threads: { retainView: () => () => {}, loadThreadPage: vi.fn() } } as any;
        const pinned = { ...thread, projectId: 'ocean', isPinned: true };
        mocks.history = makeHistory({ viewKey: 'base', showPinnedGroup: true, pinnedThreads: [pinned], groups: [] });
        mocks.store.set(projectsAtom, projects);
        mocks.store.set(threadViewsAtom, new Map([['base|project:ocean', { status: 'ready', ids: [thread.id] }]]));
        mocks.store.set(threadEntitiesAtom, new Map([[thread.id, pinned]]));
        render();
        act(() => container.querySelector<HTMLButtonElement>('[data-project-id="ocean"] button')!.click());
        expect(container.querySelectorAll('[data-thread-id="thread-1"]')).toHaveLength(2);
        act(() => { rowButton().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
        expect(container.querySelectorAll('.history-row-rename')).toHaveLength(1);
        expect(row().contains(renameInput())).toBe(true);
    });

    it('keeps what was typed when the row moves to another group while it is renamed', async () => {
        setRunning('thread-1');
        mocks.history = makeHistory({ pinnedThreads: [], groups: [{ label: 'Yesterday', threads: [thread] }] });
        render();
        act(() => { rowButton().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
        type(renameInput()!, 'Reading list, drafts');

        // The chat was pinned in another window.
        setRunning();
        mocks.history = makeHistory({ pinnedThreads: [{ ...thread, isPinned: true }], groups: [] });
        rerender();
        await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

        const input = renameInput()!;
        expect(input.closest('.beaver-window-nav-group')!.querySelector('.beaver-window-nav-group-label')!.textContent).toBe('Pinned');
        expect(input.value).toBe('Reading list, drafts');
        expect(input.ownerDocument.activeElement).toBe(input);
        expect(mocks.history.renameThread).not.toHaveBeenCalled();

        act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
        expect(mocks.history.renameThread).toHaveBeenCalledExactlyOnceWith('thread-1', 'Reading list, drafts');
    });

    it('leaves Enter and Escape to an input method composing text', () => {
        render();
        act(() => { rowButton().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
        const input = renameInput()!;
        type(input, '読書');

        act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })); });
        act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })); });

        expect(mocks.history.renameThread).not.toHaveBeenCalled();
        expect(renameInput()).not.toBeNull();
    });
});
