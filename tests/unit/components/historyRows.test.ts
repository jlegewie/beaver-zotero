// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    details: null as any,
    loadThread: vi.fn(),
    current: null as string | null,
    unavailable: vi.fn(),
    deleted: [] as string[],
    confirm: vi.fn(),
    deleteTable: vi.fn(),
    showTableInLibrary: vi.fn(),
    askAboutTable: vi.fn(),
    openTableForUser: vi.fn(),
}));

(globalThis as any).Zotero = {
    isMac: true,
    logError: vi.fn(),
    Prompt: { confirm: mocks.confirm, BUTTON_TITLE_CANCEL: 1 },
    Beaver: { presence: { getSnapshot: () => ({ deleted: mocks.deleted }) } },
};

vi.mock('jotai', async (importOriginal) => {
    const actual = await importOriginal<typeof import('jotai')>();
    const store = actual.createStore();
    return {
        ...actual,
        useAtomValue: (atom: any) => typeof atom?.read === 'function' ? store.get(atom) : null,
        useSetAtom: () => mocks.loadThread,
        useStore: () => ({ get: () => mocks.current }),
    };
});
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
vi.mock('../../../src/ui/ui', () => ({ BeaverUIFactory: { commandBeaverWindow: vi.fn() } }));
vi.mock('../../../react/utils/clipboard', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../../../react/atoms/auth', async () => ({ userAtom: (await import('jotai')).atom({ id: 'user-1' }) }));
vi.mock('../../../react/atoms/threads', () => ({ loadThreadAtom: {} }));
vi.mock('@beaver/agent-core/run-state/atoms', () => ({ currentThreadIdAtom: {} }));
vi.mock('../../../react/runtime/threadProjection', () => ({ threadPresenceAtom: {} }));
vi.mock('../../../react/runtime/windowCommands', () => ({ windowCommands: { 'ask-about-table': mocks.askAboutTable } }));
vi.mock('../../../react/hooks/useTableList', () => ({ useTableDetails: () => mocks.details }));
vi.mock('../../../react/components/tables/TableFillControl', () => ({ useTableFillJob: () => null }));
vi.mock('../../../react/components/tables/tableWindowActions', () => ({ showTableInLibrary: mocks.showTableInLibrary }));
vi.mock('../../../react/host/zotero/tables', () => ({ openTableForUser: mocks.openTableForUser }));
vi.mock('../../../react/host/zotero/sourceActions', () => ({ notifyTableChatUnavailable: mocks.unavailable }));
vi.mock('../../../src/services/artifacts/tableStore', () => ({ deleteTable: mocks.deleteTable }));
vi.mock('../../../src/runtime/navigation', () => ({ isMainWindow: () => false }));
vi.mock('../../../src/ui/tableDocumentActions', () => ({ tableActionErrorMessage: (error: any) => String(error?.message ?? error) }));
vi.mock('../../../react/components/icons/icons', () => {
    const NullIcon = () => null;
    const names = ['Folder02Icon', 'PlusSignIcon', 'CancelIcon', 'Icon', 'BubbleChatQuestionIcon', 'ChattingIcon', 'DeleteIcon', 'EditIcon', 'LibraryIcon', 'LinkIcon',
        'PictureInPictureIcon', 'PinIcon', 'PinOffIcon', 'TableIcon'];
    return Object.fromEntries(names.map(name => [name, NullIcon]));
});

import ChatHistoryRow, { type ChatHistoryRowProps } from '../../../react/components/history/ChatHistoryRow';
import TableHistoryRow from '../../../react/components/history/TableHistoryRow';

let root: Root;
let container: HTMLDivElement;

const thread = { id: 'thread-1', name: 'Reading list', isPinned: false, updatedAt: new Date().toISOString() } as any;

const mount = (element: React.ReactElement) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(element));
};

const chatProps = (overrides: Partial<ChatHistoryRowProps> = {}): ChatHistoryRowProps => ({
    thread,
    density: 'compact',
    actions: 'menu',
    isCurrent: false,
    pinPending: false,
    renaming: false,
    onSelect: vi.fn(),
    onTogglePin: vi.fn(),
    onStartRename: vi.fn(),
    onRename: vi.fn(),
    onCancelRename: vi.fn(),
    onDelete: vi.fn(),
    ...overrides,
});

const openMenu = () => {
    act(() => {
        container.querySelector('.history-row-main')!.dispatchEvent(
            new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    return Array.from(container.querySelectorAll('[role="menu"] [role="menuitem"]')).map(el => el.getAttribute('aria-label'));
};
const clickMenuItem = (label: string) => {
    act(() => container.querySelector<HTMLElement>(`[role="menu"] [aria-label="${label}"]`)!.click());
};

beforeEach(() => {
    mocks.details = null;
    mocks.current = null;
    mocks.deleted = [];
});
afterEach(() => { act(() => root?.unmount()); container?.remove(); vi.clearAllMocks(); });

describe('ChatHistoryRow', () => {
    it('offers the chat menu, with opening in the Beaver window from a main window', () => {
        mount(React.createElement(ChatHistoryRow, chatProps()));
        expect(openMenu()).toEqual(['Rename chat…', 'Pin chat', 'Move to Project', 'Open in Beaver window', 'Copy link to chat', 'Delete chat…']);
    });

    it('leaves out opening in the Beaver window inside it', () => {
        mount(React.createElement(ChatHistoryRow, chatProps({ inWindow: true })));
        expect(openMenu()).not.toContain('Open in Beaver window');
    });

    it('shows the compact age as the right-aligned meta', () => {
        mount(React.createElement(ChatHistoryRow, chatProps()));
        expect(container.querySelector('.history-row-meta')?.textContent).toBe('now');
    });

    it('puts the age and the other-profile badge on the second line of a detailed row', () => {
        mount(React.createElement(ChatHistoryRow, chatProps({ density: 'detailed', actions: 'inline', isForeign: true })));
        expect(container.querySelector('.history-row-meta')).toBeNull();
        expect(container.querySelector('.history-row-secondary .history-row-badge')?.textContent).toBe('Other Zotero profile');
        expect(Array.from(container.querySelectorAll('.history-row-action')).map(b => b.getAttribute('aria-label')))
            .toEqual(['Pin chat', 'Rename chat', 'Delete chat', 'Actions for Reading list']);
    });

    it('keeps rename, delete and the menu while an inline row\'s pin request is pending', () => {
        mount(React.createElement(ChatHistoryRow, chatProps({ density: 'detailed', actions: 'inline', pinPending: true })));
        const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.history-row-action'));
        expect(buttons.map(b => [b.getAttribute('aria-label'), b.disabled])).toEqual([['Pin chat', true], ['Rename chat', false], ['Delete chat', false], ['Actions for Reading list', false]]);
        expect(openMenu()).toContain('Rename chat…');
    });

    it('renames on double-click only in the window sidebar, where a click leaves the row in place', () => {
        const props = chatProps();
        mount(React.createElement(ChatHistoryRow, props));
        const dblclick = () => act(() => {
            container.querySelector('.history-row-main')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
        });
        dblclick();
        expect(props.onStartRename).not.toHaveBeenCalled();
        act(() => root.unmount());
        container.remove();
        mount(React.createElement(ChatHistoryRow, { ...props, density: 'nav' }));
        dblclick();
        expect(props.onStartRename).toHaveBeenCalledWith(thread);
    });

    it('passes rename, pin and delete through to the list', () => {
        const props = chatProps();
        mount(React.createElement(ChatHistoryRow, props));
        openMenu();
        clickMenuItem('Delete chat…');
        expect(props.onDelete).toHaveBeenCalledWith(thread);
        openMenu();
        clickMenuItem('Rename chat…');
        expect(props.onStartRename).toHaveBeenCalledWith(thread);
    });
});

describe('TableHistoryRow', () => {
    const entry = { libraryID: 1, key: 'TABLE1', itemID: 7, title: 'Knee OA trajectories', modified: Date.now(), fileModified: Date.now() };

    it.each([
        ['loaded', true, null, true],
        ['retry', false, 'thread-9', true],
        ['declined', false, null, false],
        ['other chat failed', false, 'other', false],
        ['deleted', false, null, true],
        ['identity failed', false, null, true],
    ] as const)('handles Open original chat from the overlay (%s)', async (scenario, loaded, shownId, closes) => {
        const onDone = vi.fn();
        mocks.details = { available: true, rows: 3, threadId: 'thread-9' };
        mocks.loadThread.mockImplementationOnce(async ({ onIdentityError }) => {
            mocks.current = shownId;
            if (scenario === 'identity failed') onIdentityError();
            if (scenario === 'deleted') mocks.deleted.push('thread-9');
            return loaded;
        });
        mount(React.createElement(TableHistoryRow, { entry, density: 'detailed', actions: 'inline', onDone }));
        await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open original chat"]')!.click());
        expect(mocks.loadThread).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread-9' }));
        expect(onDone).toHaveBeenCalledTimes(closes ? 1 : 0);
        if (scenario === 'identity failed') expect(mocks.unavailable).toHaveBeenCalledWith('load');
        else expect(mocks.unavailable).toHaveBeenCalledTimes(scenario === 'deleted' ? 1 : 0);
    });

    it('offers the table menu, with the chat that made it only when there is one', () => {
        mount(React.createElement(TableHistoryRow, { entry, density: 'compact' }));
        expect(openMenu()).toEqual(['Open table', 'Show in library', 'Ask Beaver about this table', 'Move table to trash…']);
        act(() => root.unmount());
        container.remove();

        mocks.details = { available: true, rows: 12, threadId: 'thread-9' };
        mount(React.createElement(TableHistoryRow, { entry, density: 'compact' }));
        expect(openMenu()).toEqual(['Open table', 'Open original chat', 'Show in library', 'Ask Beaver about this table', 'Move table to trash…']);
        expect(container.querySelector('.table-history-row-count')?.textContent).toBe('(12 items)');
    });

    it('always offers more than the trash as inline icons in the overlay', () => {
        mount(React.createElement(TableHistoryRow, { entry, density: 'detailed', actions: 'inline' }));
        const labels = () => Array.from(container.querySelectorAll('.history-row-action')).map(b => b.getAttribute('aria-label'));
        expect(labels()).toEqual(['Show in library', 'Move table to trash']);
        act(() => root.unmount());
        container.remove();

        mocks.details = { available: true, rows: 3, threadId: 'thread-9' };
        mount(React.createElement(TableHistoryRow, { entry, density: 'detailed', actions: 'inline' }));
        expect(labels()).toEqual(['Open original chat', 'Show in library', 'Move table to trash']);
    });

    it('moves the table to the trash only after confirmation', async () => {
        mount(React.createElement(TableHistoryRow, { entry, density: 'nav' }));
        mocks.confirm.mockReturnValueOnce(1);
        openMenu();
        clickMenuItem('Move table to trash…');
        expect(mocks.confirm).toHaveBeenCalledTimes(1);
        expect(mocks.deleteTable).not.toHaveBeenCalled();

        mocks.confirm.mockReturnValueOnce(0);
        openMenu();
        await act(async () => { clickMenuItem('Move table to trash…'); });
        expect(mocks.deleteTable).toHaveBeenCalledWith({ libraryID: 1, key: 'TABLE1' });
    });

    it('shows a table from the separate window in the most recent main window, which comes forward', () => {
        mount(React.createElement(TableHistoryRow, { entry, density: 'detailed', actions: 'inline' }));
        openMenu();
        clickMenuItem('Show in library');
        expect(mocks.showTableInLibrary).toHaveBeenCalledWith(7, null);
        openMenu();
        clickMenuItem('Ask Beaver about this table');
        expect(mocks.askAboutTable).toHaveBeenCalledWith({ libraryID: 1, key: 'TABLE1' });
    });
});
