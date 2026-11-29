// @vitest-environment jsdom
/**
 * The sidebar's chat list: its empty state shows only when no row does, and
 * a rename keeps what was typed when its row moves between groups.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    history: null as any,
    views: { views: true },
    activity: { activity: true },
    unseen: { unseen: true },
}));

vi.mock('jotai', () => ({
    useAtomValue: (atom: unknown) => (atom === mocks.views || atom === mocks.activity ? new Map() : atom === mocks.unseen ? {} : null),
    useSetAtom: () => vi.fn(),
    useStore: () => ({ get: () => null }),
}));
vi.mock('../../../react/atoms/ui', () => ({ isThreadListViewAtom: {}, threadListFilterAtom: {}, showAllThreadInstancesAtom: {} }));
vi.mock('../../../react/atoms/threads', () => ({ shownThreadLoadFailureAtom: {} }));
vi.mock('../../../react/atoms/threadList', () => ({ threadViewsAtom: mocks.views, threadViewKey: () => 'key' }));
vi.mock('../../../react/atoms/auth', () => ({ userAtom: {} }));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: {} }));
vi.mock('../../../react/atoms/runActivity', () => ({
    runActivityByThreadAtom: mocks.activity,
    unseenChatsAtom: mocks.unseen,
    threadRowMarks: () => ({ status: null, unseen: undefined, words: [] }),
}));
vi.mock('../../../react/utils/formatTimeAgo', () => ({ formatTimeAgo: () => 'now' }));
vi.mock('../../../react/utils/threadItemFilter', () => ({ buildThreadItemFilter: vi.fn() }));
vi.mock('../../../react/hooks/useThreadHistory', () => ({ useThreadHistory: () => mocks.history }));
vi.mock('../../../react/hooks/useThreadHistoryScroll', () => ({
    useThreadHistoryScroll: () => ({ scrollRef: { current: null }, sentinelRef: { current: null } }),
}));
vi.mock('../../../react/components/ChatLoadFailure', () => ({ default: () => null }));
vi.mock('../../../react/components/ui/menus/ThreadFilterMenu', () => ({ default: () => null }));
vi.mock('../../../react/components/agentRuns/requestChips/ChipButton', () => ({ ChipButton: () => null }));
vi.mock('../../../react/components/icons/zotero', () => ({ CSSIcon: () => null, CSSItemTypeIcon: () => null }));
vi.mock('../../../react/components/ThreadRunIndicator', () => ({ default: () => null, StopChatButton: () => null, UnseenMark: () => null }));
vi.mock('../../../react/components/icons/icons', () => {
    const NullIcon = () => null;
    return { SearchIcon: NullIcon, EditIcon: NullIcon, DeleteIcon: NullIcon, TickIcon: NullIcon, CancelIcon: NullIcon, PinIcon: NullIcon, PinOffIcon: NullIcon };
});
vi.mock('@beaver/agent-ui/icons/Spinner', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({ default: ({ children }: any) => children }));
vi.mock('@beaver/agent-ui/primitives/IconButton', () => ({
    default: ({ ariaLabel, onClick }: any) => React.createElement('button', { 'aria-label': ariaLabel, onClick }),
}));
vi.mock('@beaver/agent-ui/primitives/Button', () => ({ default: ({ children }: any) => React.createElement('button', null, children) }));

import ThreadListView from '../../../react/components/ThreadListView';

const thread = { id: 'thread-1', name: 'Reading list', isPinned: false, updatedAt: '2026-11-27T00:00:00Z' };

const makeHistory = (listed: { needsInput: unknown[]; responding: unknown[]; pinned: unknown[]; groups: unknown[] }, visibleRows: unknown[] = []) => ({
    activeQuery: '',
    isLoading: false,
    view: { error: null, hasMore: false, otherInstanceCount: 0 },
    instanceRef: null,
    rows: visibleRows,
    visibleRows,
    currentThreadId: null,
    listed,
    searchQuery: '',
    setSearchQuery: vi.fn(),
    submitSearch: vi.fn(),
    reload: vi.fn(),
    isPinPending: () => false,
    selectThread: vi.fn(),
    togglePin: vi.fn(),
    renameThread: vi.fn(async () => {}),
    deleteThread: vi.fn(),
});

let root: Root;
let container: HTMLDivElement;
const render = () => act(() => root.render(React.createElement(ThreadListView)));

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.clearAllMocks(); });

describe('the sidebar chat list', () => {
    it('says it has no chats only when no group lists one', () => {
        mocks.history = makeHistory({ needsInput: [], responding: [thread], pinned: [], groups: [] });
        render();
        expect(container.textContent).not.toContain('No chats yet');

        mocks.history = makeHistory({ needsInput: [], responding: [], pinned: [], groups: [] });
        render();
        expect(container.textContent).toContain('No chats yet');
    });

    it('keeps what was typed when the row being renamed moves to another group', () => {
        mocks.history = makeHistory({ needsInput: [], responding: [thread], pinned: [], groups: [] });
        render();
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Rename thread"]')!.click());
        const typed = container.querySelector<HTMLInputElement>('.thread-rename-input')!;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        act(() => {
            setter.call(typed, 'Reading list, drafts');
            typed.dispatchEvent(new Event('input', { bubbles: true }));
        });
        act(() => {
            typed.setSelectionRange(7, 7);
            typed.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
        });

        mocks.history = makeHistory({ needsInput: [], responding: [], pinned: [], groups: [{ label: 'Today', threads: [thread] }] }, [thread]);
        render();

        const input = container.querySelector<HTMLInputElement>('.thread-rename-input')!;
        expect(input.value).toBe('Reading list, drafts');
        expect(input.ownerDocument.activeElement).toBe(input);
        expect([input.selectionStart, input.selectionEnd]).toEqual([7, 7]);
    });

    it('leaves Enter and Escape to an input method composing text', () => {
        mocks.history = makeHistory({ needsInput: [], responding: [], pinned: [], groups: [{ label: 'Today', threads: [thread] }] }, [thread]);
        render();
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Rename thread"]')!.click());
        const input = container.querySelector<HTMLInputElement>('.thread-rename-input')!;

        act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })); });
        act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })); });

        expect(mocks.history.renameThread).not.toHaveBeenCalled();
        expect(container.querySelector('.thread-rename-input')).not.toBeNull();
    });
});
