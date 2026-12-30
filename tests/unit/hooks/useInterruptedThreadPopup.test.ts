vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
// @vitest-environment jsdom

/**
 * The start-up offer to reopen the chat a shutdown interrupted.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Provider, createStore, useSetAtom } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
    clearInterruptedThreadMock,
    dispatchMock,
    getInterruptedThreadMock,
} = vi.hoisted(() => ({
    clearInterruptedThreadMock: vi.fn(),
    dispatchMock: vi.fn(),
    getInterruptedThreadMock: vi.fn(),
}));

vi.mock('../../../src/utils/interruptedThreadPrefs', () => ({
    takeInterruptedThread: (userId: string) => {
        const value = getInterruptedThreadMock();
        if (value) clearInterruptedThreadMock();
        return value?.userId === userId ? value : null;
    },
}));
vi.mock('../../../react/events/eventManager', () => ({
    eventManager: { dispatch: dispatchMock },
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/agentService', () => ({
    agentService: { cancel: vi.fn(), close: vi.fn(), connect: vi.fn(), isConnected: vi.fn(() => false) },
    AgentConnectionError: class AgentConnectionError extends Error {},
}));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: { auth: { getSession: vi.fn(), refreshSession: vi.fn() } },
}));
vi.mock('../../../react/atoms/applicationState', () => ({
    getPromptContextProvider: vi.fn(() => async () => ({})),
}));
vi.mock('../../../src/beaver-extract', () => ({ prewarmMuPDFWorker: vi.fn() }));

import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import type { InterruptedThread } from '../../../src/utils/interruptedThreadPrefs';
import { store } from '../../../react/store';
import { homePageMountedAtom, isSidebarVisibleAtom } from '../../../react/atoms/ui';
import { sessionAtom } from '../../../react/atoms/auth';
import { addFloatingPopupMessageAtom, floatingPopupMessagesAtom } from '../../../react/atoms/floatingPopup';
import type { PopupMessage } from '../../../react/types/popupMessage';
import {
    INTERRUPTED_THREAD_POPUP_ID,
    useInterruptedThreadPopup,
} from '../../../react/hooks/useInterruptedThreadPopup';

const INTERRUPTED: InterruptedThread = {
    threadId: 'thread-1',
    userId: 'user-1',
    threadName: 'Protein folding',
    closedAt: '2026-08-20T10:00:00.000Z',
};

/**
 * Stands in for the preference the hook consumes, so a second window really
 * reads what the first one wrote (or cleared).
 */
let record: InterruptedThread | null = null;

const roots: { root: Root; container: HTMLDivElement }[] = [];

/** Mounts the hook against the shared store, the way the global initializer does. */
function mount() {
    const Harness: React.FC = () => {
        useInterruptedThreadPopup();
        return null;
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, container });
    act(() => {
        root.render(React.createElement(Provider, { store }, React.createElement(Harness)));
    });
}

function popups(): PopupMessage[] {
    return store.get(floatingPopupMessagesAtom).filter((msg) => msg.id === INTERRUPTED_THREAD_POPUP_ID);
}

function popup(): PopupMessage | undefined {
    return popups()[0];
}

/** Signs in; the hook waits for a session before offering anything. */
function signIn(userId = 'user-1') {
    store.set(sessionAtom, { access_token: 'token', user: { id: userId } } as any);
}

beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    record = { ...INTERRUPTED };
    getInterruptedThreadMock.mockImplementation(() => record);
    clearInterruptedThreadMock.mockImplementation(() => { record = null; });
    store.set(homePageMountedAtom, false);
    store.set(isSidebarVisibleAtom, false);
    store.set(floatingPopupMessagesAtom, []);
    store.set(currentThreadIdAtom, null);
    store.set(sessionAtom, null);
});

afterEach(() => {
    act(() => { roots.forEach(({ root }) => root.unmount()); });
    roots.forEach(({ container }) => container.remove());
    roots.length = 0;
});

describe('offering to reopen an interrupted chat', () => {
    it('offers a newly recorded interruption on preference revision without a focus event', async () => {
        const { preferencesRevisionAtom } = await import('../../../react/atoms/preferences');
        record = null;
        signIn();
        mount();
        expect(popups()).toHaveLength(0);
        act(() => {
            record = { ...INTERRUPTED };
            store.set(preferencesRevisionAtom, value => value + 1);
        });
        expect(popups()).toHaveLength(1);
    });
    it('closes once its account signs out or another account signs in, so nobody else is offered its chat', () => {
        signIn();
        mount();
        expect(popups()).toHaveLength(1);
        act(() => signIn('user-2'));
        expect(popups()).toHaveLength(0);

        // Signing out closes it too.
        record = { ...INTERRUPTED };
        act(() => signIn('user-1'));
        expect(popups()).toHaveLength(1);
        act(() => { store.set(sessionAtom, null); });
        expect(popups()).toHaveLength(0);
    });
    it('shows a popup naming the interrupted chat', () => {
        signIn();
        mount();

        expect(popup()).toMatchObject({
            type: 'info',
            title: 'Beaver chat was interrupted',
            expire: false,
        });
        expect(popup()?.text).toContain('Protein folding');
    });

    it('reopens the thread when the button is clicked', () => {
        signIn();
        mount();

        popup()!.button!.onClick();

        expect(dispatchMock).toHaveBeenCalledExactlyOnceWith('loadThread', { threadId: 'thread-1' });
    });

    it('offers the chat in only one of two open windows', () => {
        signIn();
        mount();
        mount();

        expect(popups()).toHaveLength(1);
        // A second window that showed it would have consumed the record again.
        expect(clearInterruptedThreadMock).toHaveBeenCalledOnce();
    });

    it('does not offer the chat again after a window reloads', () => {
        signIn();
        mount();
        act(() => { store.set(floatingPopupMessagesAtom, []); });

        mount();

        expect(popup()).toBeUndefined();
    });

    it('says nothing about a chat that was never named', () => {
        record = { ...INTERRUPTED, threadName: null };
        signIn();
        mount();

        expect(popup()?.text).toBe('Beaver closed before finishing its response in your last chat.');
    });

    it('shows nothing when no chat was interrupted', () => {
        record = null;
        signIn();
        mount();

        expect(popup()).toBeUndefined();
        expect(clearInterruptedThreadMock).not.toHaveBeenCalled();
    });

    it('waits for the session rather than dropping the record', () => {
        mount();

        expect(popup()).toBeUndefined();
        expect(clearInterruptedThreadMock).not.toHaveBeenCalled();

        act(() => { signIn(); });

        expect(popup()).toBeDefined();
    });

    it('discards a chat belonging to a different account', () => {
        signIn('user-2');
        mount();

        expect(popup()).toBeUndefined();
        expect(clearInterruptedThreadMock).toHaveBeenCalledOnce();
        expect(dispatchMock).not.toHaveBeenCalled();
    });

    it('consumes the record without a popup when that chat is already open', () => {
        store.set(currentThreadIdAtom, 'thread-1');
        signIn();
        mount();

        expect(popup()).toBeUndefined();
        expect(clearInterruptedThreadMock).toHaveBeenCalledOnce();
    });

    it('waits out a version-update popup added in the same commit', () => {
        // The upgrade hook is mounted first and adds its tour from an effect,
        // so this hook's render-time snapshot of the list is still empty.
        const Upgrade: React.FC = () => {
            const add = useSetAtom(addFloatingPopupMessageAtom);
            React.useEffect(() => {
                add({ id: 'version-popup', type: 'version_update', expire: false });
            }, [add]);
            return null;
        };
        const Interrupted: React.FC = () => {
            useInterruptedThreadPopup();
            return null;
        };
        signIn();

        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);
        roots.push({ root, container });
        act(() => {
            root.render(
                React.createElement(
                    Provider,
                    { store },
                    React.createElement(Upgrade),
                    React.createElement(Interrupted),
                ),
            );
        });

        expect(popup()).toBeUndefined();
        expect(clearInterruptedThreadMock).not.toHaveBeenCalled();
    });

    it('offers an interrupted chat while release notes are queued for home', () => {
        store.set(isSidebarVisibleAtom, true);
        store.set(floatingPopupMessagesAtom, [{ id: 'version-popup', type: 'version_update', expire: false }]);
        signIn();
        mount();
        expect(popup()).toBeDefined();
    });

    it('waits out a version-update popup instead of stacking on it', () => {
        store.set(homePageMountedAtom, true);
        store.set(floatingPopupMessagesAtom, [
            { id: 'version-popup', type: 'version_update', expire: false } as PopupMessage,
        ]);
        signIn();
        mount();

        expect(popup()).toBeUndefined();
        expect(clearInterruptedThreadMock).not.toHaveBeenCalled();

        // Dismissing the tour releases the offer.
        act(() => { store.set(floatingPopupMessagesAtom, []); });

        expect(popup()).toBeDefined();
    });
});

describe('a quit with two main windows open', () => {
    /** The interrupted list as the preference holds it, newest first. */
    let list: Array<InterruptedThread & { presented?: boolean }>;
    let shutDown: boolean;

    /** A main window: its own store, showing `threadId`. */
    function openWindow(threadId: string | null) {
        const windowStore = createStore();
        windowStore.set(sessionAtom, { access_token: 'token', user: { id: 'user-1' } } as any);
        windowStore.set(currentThreadIdAtom, threadId);
        const Harness: React.FC = () => {
            useInterruptedThreadPopup();
            return null;
        };
        const container = document.createElement('div');
        document.body.appendChild(container);
        const root = createRoot(container);
        act(() => { root.render(React.createElement(Provider, { store: windowStore }, React.createElement(Harness))); });
        const shown = () => windowStore.get(floatingPopupMessagesAtom).filter((msg) => msg.id === INTERRUPTED_THREAD_POPUP_ID);
        return {
            shown,
            /** The preference observer tells the window the list changed. */
            revise: async () => {
                const { preferencesRevisionAtom } = await import('../../../react/atoms/preferences');
                act(() => { windowStore.set(preferencesRevisionAtom, (value) => value + 1); });
            },
            dismiss: () => act(() => { windowStore.set(floatingPopupMessagesAtom, []); }),
            close: () => { act(() => root.unmount()); container.remove(); },
        };
    }

    beforeEach(() => {
        list = [];
        shutDown = false;
        getInterruptedThreadMock.mockImplementation(() => list.find((entry) => !entry.presented) ?? null);
        clearInterruptedThreadMock.mockImplementation(() => {
            const next = list.find((entry) => !entry.presented);
            if (next) next.presented = true;
        });
        (globalThis as any).Zotero.Beaver = { ...((globalThis as any).Zotero.Beaver ?? {}), agentRuns: { isShutDown: () => shutDown } };
    });

    afterEach(() => {
        delete (globalThis as any).Zotero.Beaver.agentRuns;
    });

    it.each([
        ['the first window', 0],
        ['the second window', 1],
    ])('leaves the record of each window\'s chat for the next start when %s closes first', async (_case, firstToClose) => {
        const windows = [openWindow('thread-a'), openWindow('thread-b')];
        // The quit records both chats while both windows are still open.
        shutDown = true;
        list = [
            { ...INTERRUPTED, threadId: 'thread-b', threadName: 'B' },
            { ...INTERRUPTED, threadId: 'thread-a', threadName: 'A' },
        ];
        for (const win of windows) await win.revise();
        const [closing, staying] = firstToClose === 0 ? windows : [windows[1], windows[0]];
        closing.close();
        await staying.revise();
        staying.close();

        expect(list.filter((entry) => entry.presented)).toEqual([]);
        expect(windows.flatMap((win) => win.shown())).toEqual([]);

        // The next start: a window offers each chat, one at a time.
        shutDown = false;
        const next = openWindow(null);
        expect(next.shown()).toEqual([expect.objectContaining({ text: expect.stringContaining('“B”') })]);
        next.dismiss();
        await next.revise();
        expect(next.shown()).toEqual([expect.objectContaining({ text: expect.stringContaining('“A”') })]);
        next.close();
    });
});
