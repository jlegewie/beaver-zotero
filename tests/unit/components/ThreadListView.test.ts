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
    user: {},
    drafts: {},
    draftIds: {},
    records: [] as any[],
    openDraft: vi.fn(),
    current: null as string | null,
    setListOpen: vi.fn(),
    listOpen: {},
}));

vi.mock('jotai', () => ({
    useAtomValue: (atom: unknown) => {
        if (atom === mocks.user) return { id: 'user' };
        if (atom === mocks.drafts) return mocks.records;
        if (atom === mocks.draftIds) return new Set(mocks.records.map(r => r.threadId));
        return atom === mocks.views ? new Map() : null;
    },
    useSetAtom: (atom: unknown) => atom === mocks.listOpen ? mocks.setListOpen : vi.fn(),
    useStore: () => ({ get: () => mocks.current, set: mocks.openDraft }),
}));
vi.mock('../../../react/atoms/ui', () => ({ isThreadListViewAtom: mocks.listOpen, threadListFilterAtom: {}, threadListResultKindAtom: {}, showAllThreadInstancesAtom: {} }));
vi.mock('../../../react/atoms/threads', () => ({ currentThreadIdAtom: {}, newThreadAtom: {} }));
vi.mock('../../../react/atoms/threadList', () => ({ chatDraftsAtom: mocks.drafts, draftThreadIdsAtom: mocks.draftIds, threadViewsAtom: mocks.views, threadViewKey: () => 'key' }));
vi.mock('../../../react/atoms/auth', () => ({ userAtom: mocks.user }));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: {} }));
vi.mock('../../../react/atoms/runActivity', () => ({
    useThreadRowMarks: () => ({ status: null, unseen: undefined, words: [] }),
}));
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
vi.mock('../../../src/ui/ui', () => ({ BeaverUIFactory: {} }));
vi.mock('../../../react/utils/clipboard', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../../../react/components/history/TableHistoryRow', () => ({ default: () => null }));
vi.mock('../../../react/hooks/useTableList', () => ({
    useHistoryKind: () => ({ kind: 'chats' }),
    useHistoryListMode: () => ({ showChats: true, showTables: false, hasTables: false }),
    useTablesForItem: () => null,
    filterTablesByTitle: () => [],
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
vi.mock('../../../react/components/ThreadRowMark', () => ({ default: () => null }));
vi.mock('../../../react/components/icons/icons', () => {
    const NullIcon = () => null;
    return { Icon: NullIcon, MoreHorizontalIcon: NullIcon, SearchIcon: NullIcon, EditIcon: NullIcon, DeleteIcon: NullIcon, TickIcon: NullIcon, CancelIcon: NullIcon, PinIcon: NullIcon, PinOffIcon: NullIcon };
});
vi.mock('@beaver/agent-ui/icons/Spinner', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({ default: ({ children }: any) => children }));
vi.mock('@beaver/agent-ui/primitives/IconButton', () => ({
    default: ({ ariaLabel, onClick }: any) => React.createElement('button', { 'aria-label': ariaLabel, onClick }),
}));
vi.mock('@beaver/agent-ui/primitives/Button', () => ({ default: ({ children }: any) => React.createElement('button', null, children) }));

import ThreadListView from '../../../react/components/ThreadListView';

const thread = { id: 'thread-1', name: 'Reading list', isPinned: false, updatedAt: '2026-11-27T00:00:00Z' };

const makeHistory = (listed: { pinned: unknown[]; groups: unknown[] }, visibleRows: unknown[] = []) => ({
    activeQuery: '',
    isLoading: false,
    view: { status: 'ready', error: null, hasMore: false, otherInstanceCount: 0 },
    instanceRef: null,
    rows: visibleRows,
    currentThreadId: null,
    visibleRows,
    pinnedThreads: listed.pinned,
    groups: listed.groups,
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
    mocks.records = [];
    mocks.current = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.clearAllMocks(); });

describe('the sidebar chat list', () => {
    it('shows first messages above pinned chats and marks a reply without showing its text', async () => {
        const first = { id: 'new', threadId: null, message: { content: 'Compare\ntwo sources' } };
        mocks.records = [first, { id: 'existing', threadId: thread.id, message: { content: 'private reply' } }];
        mocks.history = makeHistory({ pinned: [thread], groups: [] });
        render();
        const buttons = container.querySelectorAll<HTMLButtonElement>('.history-row-main');
        expect([...buttons].map(b => b.textContent)).toEqual(['Compare two sources', 'Reading listnow']);
        expect(buttons[1].getAttribute('aria-label')).toContain('Draft reply');
        await act(async () => buttons[0].click());
        expect(mocks.openDraft).toHaveBeenCalledWith(expect.anything(), { resumeDraft: first });
        expect(mocks.history.selectThread).not.toHaveBeenCalled();
    });

    it('offers local recovery only after the full unfiltered list omits a reply’s chat', async () => {
        const reply = { id: 'r', threadId: 'missing', message: { content: 'Unlisted reply' } };
        mocks.records = [reply, { id: 'v', threadId: thread.id, message: { content: 'Listed reply' } }];
        mocks.history = makeHistory({ pinned: [], groups: [{ label: 'Today', threads: [thread] }] });
        mocks.history.view.hasMore = true;
        render();
        expect(container.querySelector('details')).toBeNull();
        mocks.history.view.hasMore = false;
        mocks.history.searchQuery = 'Unlisted';
        render();
        expect(container.querySelector('details')).toBeNull();
        mocks.history.searchQuery = '';
        render();
        const section = container.querySelector('details')!;
        expect(section.open).toBe(false);
        act(() => section.querySelector('summary')!.click());
        expect(section.textContent).not.toContain('Listed reply');
        await act(async () => section.querySelector<HTMLButtonElement>('[aria-label="Open reply in a new chat, Unlisted reply"]')!.click());
        expect(mocks.openDraft).toHaveBeenCalledWith(expect.anything(), { resumeDraft: reply });
        expect(mocks.history.selectThread).not.toHaveBeenCalled();
    });

    it('deletes a first message without opening it or deleting a chat', () => {
        const first = { id: 'new', userId: 'user', windowId: 'main', threadId: null, message: { content: 'A question' } };
        mocks.records = [first];
        mocks.history = makeHistory({ pinned: [], groups: [] });
        const remove = vi.fn(() => true);
        const save = vi.fn();
        (Zotero as any).Beaver = { drafts: { remove, save } };
        render();
        expect(container.textContent).not.toContain('No chats yet');
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Delete draft: A question"]')!.click());
        expect(remove).toHaveBeenCalledWith(first);
        mocks.records = [];
        render();
        act(() => container.querySelector<HTMLButtonElement>('.draft-deleted button')!.click());
        expect(save).toHaveBeenCalledWith('user', 'main', null, first.message);
        expect(mocks.openDraft).not.toHaveBeenCalled();
        expect(mocks.history.deleteThread).not.toHaveBeenCalled();
    });

    it.each([
        ['loaded', true, null, true],
        ['switched to existing runs or retry', false, thread.id, true],
        ['declined', false, null, false],
        ['another chat failed', false, 'other', false],
    ] as const)('closes only for the selected chat or its retry screen (%s)', async (_, opened, shownId, closes) => {
        mocks.history = makeHistory({ pinned: [], groups: [{ label: 'Today', threads: [thread] }] });
        mocks.history.selectThread.mockImplementation(async () => {
            mocks.current = shownId;
            return opened;
        });
        render();
        await act(async () => container.querySelector<HTMLButtonElement>('.history-row-main')!.click());
        expect(mocks.history.selectThread).toHaveBeenCalledWith(thread);
        if (closes) expect(mocks.setListOpen).toHaveBeenCalledWith(false);
        else expect(mocks.setListOpen).not.toHaveBeenCalled();
    });

    it('says it has no chats only when no group lists one', () => {
        // A responding chat its pages have not returned still has a row.
        mocks.history = makeHistory({ pinned: [], groups: [{ label: 'Older', threads: [thread] }] });
        render();
        expect(container.textContent).not.toContain('No chats yet');

        mocks.history = makeHistory({ pinned: [], groups: [] });
        render();
        expect(container.textContent).toContain('No chats yet');
    });

    it('offers the other profiles when only a locally active chat is listed', () => {
        mocks.history = makeHistory({ pinned: [], groups: [{ label: 'Today', threads: [thread] }] });
        mocks.history.view.otherInstanceCount = 1;
        render();

        expect(container.querySelector('.thread-filter-footer-note')?.textContent).toContain('Show all');
    });

    it('keeps what was typed when the row being renamed moves to another group', () => {
        mocks.history = makeHistory({ pinned: [], groups: [{ label: 'Yesterday', threads: [thread] }] }, [thread]);
        render();
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Rename chat"]')!.click());
        const typed = container.querySelector<HTMLInputElement>('.history-row-rename')!;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        act(() => {
            setter.call(typed, 'Reading list, drafts');
            typed.dispatchEvent(new Event('input', { bubbles: true }));
        });
        act(() => {
            typed.setSelectionRange(7, 7);
            typed.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowLeft', bubbles: true }));
        });

        mocks.history = makeHistory({ pinned: [], groups: [{ label: 'Today', threads: [thread] }] }, [thread]);
        render();

        const input = container.querySelector<HTMLInputElement>('.history-row-rename')!;
        expect(input.value).toBe('Reading list, drafts');
        expect(input.ownerDocument.activeElement).toBe(input);
        expect([input.selectionStart, input.selectionEnd]).toEqual([7, 7]);
    });

    it('leaves Enter and Escape to an input method composing text', () => {
        mocks.history = makeHistory({ pinned: [], groups: [{ label: 'Today', threads: [thread] }] }, [thread]);
        render();
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Rename chat"]')!.click());
        const input = container.querySelector<HTMLInputElement>('.history-row-rename')!;

        act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })); });
        act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true })); });

        expect(mocks.history.renameThread).not.toHaveBeenCalled();
        expect(container.querySelector('.history-row-rename')).not.toBeNull();
    });
});
