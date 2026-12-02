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
    /** Holds the run activity and unseen chats the rows read. */
    store: null as any,
}));

vi.mock('jotai', async (importOriginal) => {
    const actual = await importOriginal<typeof import('jotai')>();
    return {
        ...actual,
        // Real atoms read the test's store; the stand-ins of mocked modules read nothing.
        useAtomValue: (atom: any) => (typeof atom?.read === 'function' ? mocks.store.get(atom) : null),
        useSetAtom: () => vi.fn(),
    };
});
vi.mock('../../../react/atoms/threads', () => ({ newThreadAtom: {} }));
vi.mock('../../../react/atoms/auth', () => ({ userAtom: {} }));
vi.mock('../../../react/atoms/profile', () => ({ creditPlanAtom: {}, hasCreditPlanAtom: {} }));
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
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
        DeleteIcon: NullIcon, EditIcon: NullIcon, PinIcon: NullIcon, PinOffIcon: NullIcon, AlertIcon: NullIcon };
});
vi.mock('@beaver/agent-ui/icons/Spinner', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/primitives/MenuButton', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({ default: ({ children }: any) => children }));

import WindowNav from '../../../react/components/window/WindowNav';
import { createStore } from 'jotai';
import { runActivityAtom, unseenChatsAtom } from '../../../react/atoms/runActivity';

/** The chats with a response going. */
const setRunning = (...threadIds: string[]) => mocks.store.set(runActivityAtom, threadIds.map((threadId, i) => ({
    threadId, sessionId: `s-${threadId}`, awaiting: null, startedAt: i, working: true,
})));
const setUnseen = (unseen: Record<string, string>) => mocks.store.set(unseenChatsAtom, unseen);

const makeHistory = (overrides: Record<string, unknown> = {}) => {
    const history: Record<string, any> = {
    searchQuery: '',
    setSearchQuery: vi.fn(),
    activeQuery: '',
    submitSearch: vi.fn(),
    isLoading: false,
    view: { error: null, hasMore: false },
    reload: vi.fn(),
    groups: [{ label: 'Today', threads: [thread] }],
    currentThreadId: null,
    isPinPending: () => false,
    selectThread: vi.fn(),
    togglePin: vi.fn(),
    renameThread: vi.fn(),
    deleteThread: vi.fn(),
    ...overrides,
    };
    history.listed ??= { pinned: [], groups: history.groups };
    return history;
};

const render = () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(React.createElement(WindowNav, { collapsed: false })));
};

const row = () => container.querySelector<HTMLElement>('[data-thread-id="thread-1"]')!;
const rowButton = () => row().querySelector<HTMLButtonElement>('.beaver-window-nav-row-button')!;
const menuButton = () => row().querySelector<HTMLButtonElement>('.beaver-window-nav-row-menu')!;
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

beforeEach(() => {
    mocks.history = makeHistory();
    mocks.store = createStore();
});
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
        expect(labels).toEqual(['Rename chat', 'Pin chat', 'Delete chat…']);
        expect(row().classList.contains('beaver-window-nav-row-menu-open')).toBe(true);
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
        mocks.history = makeHistory({ groups: [{ label: 'Today', threads: [waiting] }] });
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

describe('chats that need the user, and chats responding', () => {
    const pinned = { id: 'thread-2', name: 'Pinned chat', isPinned: true };
    const responding = { id: 'thread-3', name: 'Old running chat', isPinned: false };
    const waiting = { id: 'thread-4', name: 'Pick a colour', isPinned: false, awaitingInput: { ask_user_question: 1 } };
    const rowOf = (id: string) => container.querySelector<HTMLElement>(`[data-thread-id="${id}"]`)!;

    it('stay where their date puts them, marked by the row, with no group of their own', () => {
        setRunning('thread-3');
        mocks.history = makeHistory({
            listed: { pinned: [pinned], groups: [{ label: 'Today', threads: [responding, thread] }, { label: 'Older', threads: [waiting] }] },
        });
        render();

        const labels = Array.from(container.querySelectorAll('.beaver-window-nav-group-label')).map(el => el.textContent);
        expect(labels).toEqual(['Pinned', 'Today', 'Older']);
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
        expect(labels).toEqual(['Rename chat', 'Pin chat', 'Delete chat…']);
    });
});

describe('a chat whose response ended while no window showed it', () => {
    it('is bold until opened, with the alert when the response failed, and its label says how it ended', () => {
        setUnseen({ 'thread-1': 'failed' });
        render();

        expect(row().querySelector('.thread-name-unseen')).not.toBeNull();
        expect(row().querySelector('.thread-unseen-mark')).not.toBeNull();
        expect(row().querySelector('.thread-new-response')).toBeNull();
        expect(rowButton().getAttribute('aria-label')).toBe("Reading list, couldn't finish");
    });

    it('carries the new-response dot when it finished', () => {
        setUnseen({ 'thread-1': 'finished' });
        render();

        expect(row().querySelector('.thread-name-unseen')).not.toBeNull();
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
    const renameInput = () => container.querySelector<HTMLInputElement>('.beaver-window-nav-rename');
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

    it('keeps what was typed when the row moves to another group while it is renamed', async () => {
        setRunning('thread-1');
        mocks.history = makeHistory({ listed: { pinned: [], groups: [{ label: 'Yesterday', threads: [thread] }] } });
        render();
        act(() => { rowButton().dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); });
        type(renameInput()!, 'Reading list, drafts');

        // Its response ended, dating it today: the row moves to Today.
        setRunning();
        mocks.history = makeHistory({ listed: { pinned: [], groups: [{ label: 'Today', threads: [thread] }] } });
        rerender();
        await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

        const input = renameInput()!;
        expect(input.closest('.beaver-window-nav-group')!.querySelector('.beaver-window-nav-group-label')!.textContent).toBe('Today');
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
