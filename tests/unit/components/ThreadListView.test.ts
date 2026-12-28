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
    projects: {},
    projectRows: [] as unknown[],
    draftIds: {},
    deleted: {},
    setDeleted: vi.fn(),
    records: [] as any[],
    openDraft: vi.fn(),
    projectEditor: {},
    openProjectEditor: vi.fn(),
    current: null as string | null,
    setListOpen: vi.fn(),
    listOpen: {},
}));

vi.mock('jotai', () => ({
    useAtom: () => React.useState({ Pinned: false, Projects: false, Recent: false }),
    useAtomValue: (atom: unknown) => {
        if (atom === mocks.user) return { id: 'user' };
        if (atom === mocks.projects) return mocks.projectRows;
        if (atom === mocks.drafts) return mocks.records;
        if (atom === mocks.draftIds) return new Set(mocks.records.map(r => r.threadId));
        return atom === mocks.views ? new Map() : null;
    },
    useSetAtom: (atom: unknown) => atom === mocks.listOpen ? mocks.setListOpen : atom === mocks.deleted ? mocks.setDeleted : vi.fn(),
    useStore: () => ({ get: () => mocks.current, set: (atom: unknown, value: unknown) => atom === mocks.projectEditor ? mocks.openProjectEditor(value) : mocks.openDraft(atom, value) }),
}));
vi.mock('../../../react/utils/popupMessageUtils', () => ({ addPopupMessageAtom: {} }));
vi.mock('../../../react/atoms/ui', () => ({ isThreadListViewAtom: mocks.listOpen, threadListFilterAtom: {}, threadListResultKindAtom: {}, showAllThreadInstancesAtom: {} }));
vi.mock('../../../react/atoms/threads', () => ({ currentThreadIdAtom: {}, newThreadAtom: {} }));
vi.mock('../../../react/atoms/messageComposition', () => ({ draftProjectIdAtom: {} }));
vi.mock('../../../react/atoms/threadList', () => ({ collapsedHistorySectionsAtom: {}, projectsAtom: mocks.projects, projectsFailedAtom: {}, projectEditorAtom: mocks.projectEditor, chatDraftsAtom: mocks.drafts, deletedDraftsAtom: mocks.deleted, draftThreadIdsAtom: mocks.draftIds, threadViewsAtom: mocks.views, threadViewKey: () => 'key' }));
vi.mock('../../../react/atoms/auth', () => ({ userAtom: mocks.user }));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: {} }));
vi.mock('../../../src/utils/zoteroDataLoading', () => ({
    loadItemDisplayData: async ([item]: any[]) => { item.loaded = true; },
}));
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
vi.mock('@beaver/agent-ui/chat/ChipButton', () => ({ ChipButton: () => null }));
vi.mock('../../../react/components/icons/zotero', () => ({ CSSIcon: () => null, CSSItemTypeIcon: () => null }));
vi.mock('../../../react/components/ThreadRowMark', () => ({ default: () => null }));
vi.mock('../../../react/components/icons/icons', () => {
    const NullIcon = () => null;
    return { Icon: NullIcon, MoreHorizontalIcon: NullIcon, SearchIcon: NullIcon, EditIcon: NullIcon, DeleteIcon: NullIcon, TickIcon: NullIcon, CancelIcon: NullIcon, PinIcon: NullIcon, PinOffIcon: NullIcon, Folder02Icon: NullIcon, Folder03Icon: NullIcon };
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
    showPinnedGroup: true,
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
    mocks.projectRows = [];
    mocks.current = null;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); vi.clearAllMocks(); });

describe('the sidebar chat list', () => {
    it('gives project rows the same density as the chats around them', () => {
        mocks.projectRows = [{ id: 'ocean', updated_at: '', data: { name: 'Ocean' } }];
        mocks.history = { ...makeHistory({ pinned: [], groups: [{ label: 'Today', threads: [thread] }] }, [thread]), showPinnedGroup: true };
        render();
        const density = (row: string) => [...container.querySelector(row)!.classList].filter(c => /^history-row-(compact|nav|detailed)$/.test(c));
        expect(density('[data-project-id="ocean"]')).toEqual(['history-row-detailed']);
        expect(density('[data-project-id="ocean"]')).toEqual(density('[data-thread-id="thread-1"]'));
    });

    it('labels a textless draft with the first available source after loading its display data', async () => {
        const item = {
            loaded: false,
            getDisplayTitle() {
                if (!this.loaded) throw new Error('Item data not loaded');
                return 'Forest ecology';
            },
        };
        const lookup = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(item);
        vi.stubGlobal('Zotero', { ...Zotero, Items: { getByLibraryAndKeyAsync: lookup }, Beaver: { db: { chatDrafts: { read: async () => mocks.records[0].message } } } });
        try {
            const items = ['missing', 'available'].map(key => ({ key, libraryId: 1 }));
            mocks.records = [{ id: 'new', threadId: null, message: { content: '', items, collections: [], views: [] } }];
            mocks.history = makeHistory({ pinned: [], groups: [] });
            await act(async () => { root.render(React.createElement(ThreadListView)); });
            expect(container.querySelector('.history-row-main')?.textContent).toBe('Forest ecology');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('shows first messages above pinned chats and marks a reply without showing its text', async () => {
        const first = { id: 'new', threadId: null, preview: 'Compare two sources' };
        mocks.records = [
            first,
            { id: 'existing', threadId: thread.id, message: { content: 'private reply' } },
            { id: 'missing', threadId: 'absent', message: { content: 'Unlisted reply' } },
        ];
        mocks.history = makeHistory({ pinned: [thread], groups: [] });
        render();
        const buttons = container.querySelectorAll<HTMLButtonElement>('.history-row-main');
        expect([...buttons].map(b => b?.textContent)).toEqual(['Compare two sources', 'Reading listnow']);
        const group = container.querySelector('section[aria-label="New chat drafts"]')!;
        expect(group.querySelectorAll('.thread-draft-icon')).toHaveLength(1);
        expect(group.querySelector('.thread-group-header .thread-draft-icon')).not.toBeNull();
        expect(buttons[1].querySelector('.thread-draft-icon')).not.toBeNull();
        expect(buttons[1].getAttribute('aria-label')).toContain('Draft reply');
        await act(async () => buttons[0].click());
        expect(mocks.openDraft).toHaveBeenCalledWith(expect.anything(), { resumeDraft: first });
        expect(mocks.history.selectThread).not.toHaveBeenCalled();
    });

    it('limits first messages, expands and collapses them, and clears even collapsed drafts after confirmation', async () => {
        const drafts = ['D', 'C', 'B', 'A'].map(id => ({ id, threadId: null, preview: 'Question ' + id }));
        mocks.records = [...drafts, { id: 'reply', threadId: thread.id, message: { content: 'Reply' } }];
        mocks.history = makeHistory({ pinned: [thread], groups: [] });
        const confirm = vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(0);
        const removed = drafts;
        const discard = vi.fn(() => removed);
        vi.stubGlobal('Zotero', { ...Zotero, Prompt: { confirm }, Beaver: { db: { chatDrafts: { changeFirstMessages: discard } } } });
        try {
            render();
            const labels = () => [...container.querySelectorAll('[data-draft-id] .history-row-main')].map(row => row?.textContent);
            expect(labels()).toEqual(['Question D', 'Question C', 'Question B']);
            const toggle = container.querySelector<HTMLButtonElement>('[aria-expanded="false"]')!;
            expect(toggle.textContent).toBe('Show all (4)');
            act(() => toggle.click());
            expect(labels()).toHaveLength(4);
            act(() => toggle.click());
            const clear = container.querySelector<HTMLButtonElement>('[aria-label="Clear all new chat drafts"]')!;
            await act(async () => clear.click());
            expect(discard).not.toHaveBeenCalled();
            await act(async () => clear.click());
            expect(discard).toHaveBeenCalledExactlyOnceWith(drafts, 'discard');
            expect(mocks.setDeleted.mock.calls[0][0]([])).toEqual(removed);
            mocks.history.searchQuery = 'Question';
            render();
            expect(labels()).toHaveLength(4);
            expect(container.textContent).not.toContain('Clear all');
            expect(container.textContent).not.toContain('Show all (4)');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('keeps the empty state when the only draft belongs to an absent chat', () => {
        mocks.records = [{ id: 'r', threadId: 'missing', message: { content: 'Unlisted reply' } }];
        mocks.history = makeHistory({ pinned: [], groups: [] });
        render();
        expect(container.textContent).toContain('No chats yet');
        expect(container.textContent).not.toContain('Unlisted reply');
        expect(container.querySelector('.history-row-main')).toBeNull();
    });

    it('moves keyboard focus to Undo without opening the draft or deleting a chat', async () => {
        const first = { id: 'new', userId: 'user', windowId: 'main', threadId: null, preview: 'A question' };
        mocks.records = [first];
        mocks.history = makeHistory({ pinned: [], groups: [] });
        const discard = vi.fn(() => [{ record: first }]);
        (Zotero as any).Beaver = { db: { chatDrafts: { changeFirstMessages: discard } } };
        // Mount Undo in response to the deletion, as DraftStatus does outside the list.
        const ListWithUndo = () => {
            const [deleted, setDeleted] = React.useState<typeof first[]>([]);
            React.useEffect(() => { mocks.setDeleted.mockImplementationOnce(setDeleted); }, []);
            return React.createElement(React.Fragment, null,
                React.createElement(ThreadListView),
                deleted.length > 0 && React.createElement('div', { className: 'draft-deleted' },
                    React.createElement('button', null, 'Undo')));
        };
        act(() => root.render(React.createElement(ListWithUndo)));
        expect(container.textContent).not.toContain('No chats yet');
        const button = container.querySelector<HTMLButtonElement>('.history-row[data-draft-id="new"] .history-row-action-danger')!;
        expect(button.title).toBe('Delete draft');
        expect(button.getAttribute('aria-label')).toBe('Delete draft: A question');
        button.focus();
        await act(async () => button.click());
        expect(document.activeElement?.textContent).toBe('Undo');
        expect(discard).toHaveBeenCalledWith([first], 'discard');
        expect(mocks.setDeleted.mock.calls[0][0]([])).toEqual([first]);
        expect(mocks.openDraft).not.toHaveBeenCalled();
        expect(mocks.history.deleteThread).not.toHaveBeenCalled();
    });

    it('opens the project editor from an empty, collapsed Projects section without toggling it', () => {
        mocks.history = makeHistory({ pinned: [], groups: [] });
        render();
        const header = container.querySelector('section[aria-label="Projects"]')!;
        const toggle = header.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
        act(() => toggle.click());
        act(() => header.querySelector<HTMLButtonElement>('[aria-label="New Project"]')!.click());
        expect(mocks.openProjectEditor).toHaveBeenCalledExactlyOnceWith({});
        expect(toggle.getAttribute('aria-expanded')).toBe('false');
        expect(container.textContent).toContain('No chats yet');
    });

    it('labels only the chat open in this window as the current chat', () => {
        const pinned = { ...thread, id: 'thread-2', isPinned: true };
        mocks.history = makeHistory({ pinned: [pinned], groups: [{ label: 'Today', threads: [thread] }] });
        const subtitle = (id: string) => container.querySelector(`[data-thread-id="${id}"] .history-row-secondary`)?.textContent;

        mocks.history.currentThreadId = thread.id;
        render();
        expect(subtitle(thread.id)).toContain('(current chat)');
        expect(subtitle(pinned.id)).toBe('now');

        mocks.history.currentThreadId = pinned.id;
        render();
        expect(subtitle(thread.id)).toBe('now');
        expect(subtitle(pinned.id)).toContain('(current chat)');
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

    it('keeps what was typed when a chat is pinned during rename', () => {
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

        mocks.history = makeHistory({ pinned: [{ ...thread, isPinned: true }], groups: [] }, [thread]);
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
