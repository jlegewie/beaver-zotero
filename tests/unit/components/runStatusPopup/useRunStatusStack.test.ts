// @vitest-environment jsdom

/**
 * How the status popup's stack follows this window: the time its sidebar
 * closed, the cards closed meanwhile, opening another chat, the place of the
 * shown chat's card, and the dev preview.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    card: null as any,
    openChat: vi.fn(async () => ({ ok: true })),
    prefs: {} as Record<string, unknown>,
}));

vi.mock('../../../../src/utils/prefs', () => ({
    getPref: (key: string) => mocks.prefs[key],
    setPref: (key: string, value: unknown) => { mocks.prefs[key] = value; },
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return { isSidebarVisibleAtom: atom(false), isThreadListViewAtom: atom(false) };
});
vi.mock('../../../../react/store', () => ({ store: { set: vi.fn() } }));
vi.mock('../../../../react/runtime/windowCommands', () => ({ windowCommands: { 'show-chat': mocks.openChat } }));
vi.mock('../../../../react/runtime/threadProjection', async () => {
    const { atom } = await import('jotai');
    return { threadPresenceAtom: atom({ claims: [], history: {}, deleted: [] as string[] }) };
});
vi.mock('../../../../react/components/runStatusPopup/useRunStatusPopupCard', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    useRunStatusPopupCard: () => mocks.card,
}));

import type { RunActivity } from '../../../../src/services/agentRuns/runActivity';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { isSidebarVisibleAtom } from '../../../../react/atoms/ui';
import { runActivityAtom, shownSessionIdAtom, unseenChatsAtom } from '../../../../react/atoms/runActivity';
import { threadEntitiesAtom } from '../../../../react/atoms/threadList';
import { runStatusPopupPreviewAtom } from '../../../../react/atoms/runStatusPopup';
import { noteActivity, noteEnded, runStatusStackCarriedAtom, runStatusStackMemoryAtom } from '../../../../react/atoms/runStatusStack';
import { useRunStatusStack } from '../../../../react/components/runStatusPopup/useRunStatusStack';
import { threadPresenceAtom } from '../../../../react/runtime/threadProjection';
import type { StackCard } from '../../../../react/components/runStatusPopup/runStatusStack';

let store = createStore();
let root: Root;
let container: HTMLDivElement;
let latest: StackCard[] = [];
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

function Harness() {
    latest = useRunStatusStack();
    return null;
}

function mount() {
    act(() => root.render(React.createElement(Provider, { store }, React.createElement(Harness))));
}

/** Publish activity the way the projection does. */
function publish(entries: RunActivity[]) {
    act(() => {
        store.set(runStatusStackMemoryAtom, noteActivity(store.get(runStatusStackMemoryAtom), entries));
        store.set(runActivityAtom, entries);
    });
}

const responding = (sessionId: string, startedAt: number): RunActivity =>
    ({ sessionId, threadId: `thread-${sessionId}`, awaiting: null, startedAt, waitingSince: null, working: true });
const waiting = (sessionId: string, startedAt: number, waitingSince: number): RunActivity =>
    ({ sessionId, threadId: `thread-${sessionId}`, awaiting: { agent_action_approval: 1 }, startedAt, waitingSince, working: false });

beforeEach(() => {
    store = createStore();
    mocks.card = null;
    mocks.prefs = {};
    mocks.openChat.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();
});

describe('the status popup stack in a window', () => {
    it('keeps the other chats waiting on the user after one of them is opened and the sidebar closed again', () => {
        mount();
        publish([waiting('a', 100, 11_000), waiting('b', 100, 12_000), waiting('c', 100, 13_000)]);
        expect(latest.map((card) => card.id)).toEqual(['chat:c', 'chat:b', 'chat:a']);
        // Open chat b from its card: the sidebar opens on it, and closes again.
        act(() => {
            store.set(isSidebarVisibleAtom, true);
            store.set(shownSessionIdAtom, 'b');
            store.set(currentThreadIdAtom, 'thread-b');
        });
        act(() => store.set(isSidebarVisibleAtom, false));
        expect(latest.map((card) => card.id)).toEqual(['chat:c', 'chat:a']);
    });

    it('has the cards of chats with a run going drawn from their sessions, and those of parked chats not', () => {
        mount();
        publish([waiting('a', 100, 11_000), responding('b', 12_000)]);
        expect(latest.map((card) => [card.id, card.live])).toEqual([
            ['chat:b', { sessionId: 'b', threadId: 'thread-b' }],
            ['chat:a', { sessionId: 'a', threadId: 'thread-a' }],
        ]);
        // Chat a's run parks on its card: it still waits, with no session to read.
        publish([responding('b', 12_000)]);
        expect(latest.map((card) => [card.id, card.live])).toEqual([['chat:b', { sessionId: 'b', threadId: 'thread-b' }], ['chat:a', undefined]]);
    });

    it('keeps a parked chat waiting on the user as the shown chat\'s card once opened, until it is answered', () => {
        mount();
        publish([waiting('b', 100, 11_000)]);
        publish([]);
        // Open it, and close the sidebar again without answering.
        act(() => {
            store.set(isSidebarVisibleAtom, true);
            store.set(currentThreadIdAtom, 'thread-b');
            store.set(threadEntitiesAtom, new Map([['thread-b', { id: 'thread-b', name: 'B', awaitingInput: { agent_action_approval: 1 } } as any]]));
        });
        act(() => store.set(isSidebarVisibleAtom, false));
        expect(latest.map((card) => [card.id, card.group, card.shown])).toEqual([['shown', 'needs-input', true]]);
        expect(latest[0].card).toMatchObject({ threadName: 'B', label: 'Waiting for your approval' });

        // Answered (here, in another window or on another device).
        act(() => store.set(threadEntitiesAtom, new Map([['thread-b', { id: 'thread-b', name: 'B', awaitingInput: null } as any]])));
        expect(latest).toEqual([]);
    });

    it('closes the shown parked chat\'s card for good, until the chat waits again', () => {
        mount();
        publish([waiting('b', 100, 11_000)]);
        publish([]);
        act(() => store.set(currentThreadIdAtom, 'thread-b'));
        expect(latest.map((card) => card.id)).toEqual(['shown']);
        act(() => latest[0].card.onDismiss());
        act(() => store.set(isSidebarVisibleAtom, true));
        act(() => store.set(isSidebarVisibleAtom, false));
        expect(latest).toEqual([]);
        // It waits again in a later run.
        publish([waiting('b2', 100, 16_000)].map((entry) => ({ ...entry, threadId: 'thread-b' })));
        publish([]);
        expect(latest.map((card) => card.id)).toEqual(['shown']);
    });

    it('takes in an older parked chat opened from the lists, so it stays in the stack once left', () => {
        act(() => {
            store.set(threadEntitiesAtom, new Map([['thread-old', { id: 'thread-old', name: 'Old', awaitingInput: { ask_user_question: 1 } } as any]]));
            store.set(currentThreadIdAtom, 'thread-old');
        });
        mount();
        expect(latest.map((card) => [card.id, card.card.label])).toEqual([['shown', 'Waiting for your answer to a question']]);
        act(() => store.set(currentThreadIdAtom, null));
        expect(latest.map((card) => [card.id, card.group])).toEqual([['chat:thread:thread-old', 'needs-input']]);
    });

    it('draws no parked card for a shown chat whose run is live', () => {
        act(() => store.set(currentThreadIdAtom, 'thread-b'));
        mount();
        publish([waiting('b', 100, 11_000)]);
        expect(latest).toEqual([]);
    });

    it('keeps the other new responses after one of them is opened, until each chat is shown somewhere', () => {
        mount();
        publish([responding('a', 11_000), responding('b', 12_000)]);
        act(() => {
            for (const id of ['a', 'b']) {
                store.set(runStatusStackMemoryAtom, noteEnded(store.get(runStatusStackMemoryAtom), { threadId: `thread-${id}`, sessionId: id, outcome: 'finished', at: 14_000 }));
            }
            store.set(unseenChatsAtom, { 'thread-a': 'finished', 'thread-b': 'finished' });
        });
        publish([]);
        expect(latest.map((card) => [card.id, card.group])).toEqual([['chat:b', 'ended'], ['chat:a', 'ended']]);
        // Open chat a: it is seen, and shown.
        act(() => {
            store.set(isSidebarVisibleAtom, true);
            store.set(currentThreadIdAtom, 'thread-a');
            store.set(unseenChatsAtom, { 'thread-b': 'finished' });
        });
        act(() => store.set(isSidebarVisibleAtom, false));
        expect(latest.map((card) => card.id)).toEqual(['chat:b']);
        // Chat b opened in another window.
        act(() => store.set(unseenChatsAtom, {}));
        expect(latest).toEqual([]);
    });

    it('keeps a card closed here closed as the sidebar opens and closes, and shows the chat\'s next event', () => {
        mount();
        publish([waiting('a', 100, 11_000), responding('working', 50)]);
        act(() => latest[0].card.onDismiss());
        expect(latest.map((card) => card.id)).toEqual(['chat:working']);
        act(() => store.set(isSidebarVisibleAtom, true));
        act(() => store.set(isSidebarVisibleAtom, false));
        expect(latest.map((card) => card.id)).toEqual(['chat:working']);
        publish([waiting('a', 100, 15_000), responding('working', 50)]);
        expect(latest.map((card) => card.id)).toEqual(['chat:a', 'chat:working']);
    });

    it('names each chat as the lists do, and opens it in this sidebar', () => {
        act(() => store.set(threadEntitiesAtom, new Map([['thread-a', { id: 'thread-a', name: 'Methods review', awaitingInput: null } as any]])));
        mount();
        publish([responding('a', 20_000), responding('b', 15_000)]);
        expect(latest.map((card) => card.card.threadName)).toEqual(['Methods review', 'New chat']);
        expect(latest[0].card).toMatchObject({ kind: 'background', state: 'responding', label: 'Responding' });
        act(() => latest[0].card.onOpen());
        expect(mocks.openChat).toHaveBeenCalledWith({ threadId: 'thread-a' });
    });

    it('drops a parked chat once its listed thread no longer waits on the user', () => {
        mount();
        publish([waiting('a', 100, 11_000)]);
        publish([]);
        expect(latest.map((card) => card.id)).toEqual(['chat:a']);
        act(() => store.set(threadEntitiesAtom, new Map([['thread-a', { id: 'thread-a', name: 'A', awaitingInput: null } as any]])));
        expect(latest).toEqual([]);
    });

    it.each([true, false])('shows a new listed wait after dismissal (shown=%s)', shown => {
        mount();
        publish([waiting('a', 100, 11_000)]);
        publish([]);
        if (shown) act(() => store.set(currentThreadIdAtom, 'thread-a'));
        const list = (awaitingInput: Record<string, number> | null) => act(() =>
            store.set(threadEntitiesAtom, new Map([['thread-a', { id: 'thread-a', awaitingInput } as any]])));
        act(() => latest[0].card.onDismiss());
        // The row may still be empty while the live approval is being saved.
        list(null);
        list({ agent_action_approval: 1 });
        expect(latest).toEqual([]);
        list({ ask_user_question: 1 });
        expect(latest[0].card).toMatchObject({ action: 'Answer in chat' });
        act(() => latest[0].card.onDismiss());
        list(null);
        list({ ask_user_question: 1 });
        expect(latest[0].card).toMatchObject({ action: 'Answer in chat' });
    });

    it('names a parked chat\'s button for what its listed thread waits on now', () => {
        mount();
        publish([waiting('a', 100, 11_000)]);
        publish([]);
        // Remembered as waiting on an approval; listed as waiting on a question
        // once the approval was answered on another device and the run parked again.
        act(() => store.set(threadEntitiesAtom, new Map([['thread-a', { id: 'thread-a', name: 'A', awaitingInput: { ask_user_question: 1 } } as any]])));
        expect(latest[0].card).toMatchObject({ kind: 'background', action: 'Answer in chat', label: 'Waiting for your answer to a question' });
    });

    it('leaves out a chat deleted here or on another device', () => {
        mount();
        publish([waiting('a', 100, 11_000)]);
        publish([]);
        expect(latest.map((card) => card.id)).toEqual(['chat:a']);
        act(() => store.set(threadPresenceAtom, { claims: [], history: {}, deleted: ['thread-a'] }));
        expect(latest).toEqual([]);
    });

    it('places the shown chat\'s card at its chat\'s time, and leaves its session out of the others', () => {
        mocks.card = { kind: 'running', runId: 'run-1', threadName: 'Shown', statusLine: 'Thinking', onOpen: vi.fn(), onDismiss: vi.fn() };
        act(() => {
            store.set(shownSessionIdAtom, 'shown');
            store.set(currentThreadIdAtom, 'thread-shown');
        });
        mount();
        publish([responding('shown', 12_000), responding('older', 11_000), waiting('asks', 100, 13_000)]);
        expect(latest.map((card) => [card.id, card.group, card.shown])).toEqual([
            ['chat:asks', 'needs-input', false],
            ['shown', 'responding', true],
            ['chat:older', 'responding', false],
        ]);
    });

    /** Chat "done" ended while shown here with the sidebar closed: only its own card reported it. */
    function endWhileShown() {
        act(() => {
            store.set(shownSessionIdAtom, 'done');
            store.set(currentThreadIdAtom, 'thread-done');
        });
        publish([responding('done', 9_000)]);
        act(() => store.set(runStatusStackMemoryAtom, noteEnded(store.get(runStatusStackMemoryAtom), { threadId: 'thread-done', sessionId: 'done', outcome: 'finished', at: 9_500 })));
        publish([]);
        mocks.card = { kind: 'completed', runId: 'r', threadName: 'Done', outcome: 'completed', detail: 'Response finished', artifacts: [], changes: null, onOpen: vi.fn(), onDismiss: vi.fn() };
        mount();
        expect(latest.map((card) => card.id)).toContain('shown');
    }

    it('does not carry a dismissed completion into the next chat', () => {
        endWhileShown();
        act(() => latest[0].card.onDismiss());
        mocks.card = null;
        act(() => {
            store.set(shownSessionIdAtom, null);
            store.set(currentThreadIdAtom, null);
        });
        expect(latest).toEqual([]);
    });

    it('keeps the finished card of the chat this window showed once it shows another (the quick prompt)', () => {
        endWhileShown();
        mocks.card = null;
        act(() => {
            store.set(shownSessionIdAtom, null);
            store.set(currentThreadIdAtom, null);
        });
        expect(latest.map((card) => [card.id, card.group])).toEqual([['chat:done', 'ended']]);
    });

    it('keeps it when another chat\'s card is opened (the sidebar opens before the chat changes) and the sidebar closed', () => {
        publish([waiting('b', 100, 9_200)]);
        endWhileShown();
        // Open chat b's card: the sidebar opens on the finished chat, then shows b.
        mocks.card = null;
        act(() => store.set(isSidebarVisibleAtom, true));
        act(() => {
            store.set(shownSessionIdAtom, 'b');
            store.set(currentThreadIdAtom, 'thread-b');
        });
        mocks.card = { kind: 'approval', runId: 'run-b', threadName: 'B', label: 'Edit', approveLabel: 'Approve', rejectLabel: 'Reject', decideDisabled: false, onOpen: vi.fn(), onDecide: vi.fn(), onDismiss: vi.fn() };
        act(() => store.set(isSidebarVisibleAtom, false));
        // The chat just opened comes to the front; the finished one stays.
        expect(latest.map((card) => card.id)).toEqual(['shown', 'chat:done']);
    });

    it('lets the finished card go once the sidebar is closed on its chat (it was opened)', () => {
        endWhileShown();
        mocks.card = null;
        act(() => store.set(isSidebarVisibleAtom, true));
        act(() => store.set(isSidebarVisibleAtom, false));
        expect(store.get(runStatusStackCarriedAtom).size).toBe(0);
        act(() => {
            store.set(shownSessionIdAtom, null);
            store.set(currentThreadIdAtom, null);
        });
        expect(latest).toEqual([]);
    });

    it('brings the chat opened from its card to the front once the sidebar closes', () => {
        mount();
        publish([waiting('a', 100, 11_000), waiting('b', 100, 12_000), waiting('c', 100, 13_000)]);
        act(() => {
            store.set(isSidebarVisibleAtom, true);
            store.set(shownSessionIdAtom, 'a');
            store.set(currentThreadIdAtom, 'thread-a');
        });
        mocks.card = { kind: 'approval', runId: 'run-a', threadName: 'A', label: 'Edit', approveLabel: 'Approve', rejectLabel: 'Reject', decideDisabled: false, onOpen: vi.fn(), onDecide: vi.fn(), onDismiss: vi.fn() };
        vi.setSystemTime(20_000);
        act(() => store.set(isSidebarVisibleAtom, false));
        expect(latest.map((card) => card.id)).toEqual(['shown', 'chat:c', 'chat:b']);
    });

    it('shows nothing of other chats while the popup is turned off', () => {
        mocks.prefs.enableRunStatusPopup = false;
        mount();
        publish([responding('a', 20_000)]);
        expect(latest).toEqual([]);
    });

    it('draws the preview in front of the cards it asks for', () => {
        mocks.card = { kind: 'running', runId: 'preview-run', threadName: 'Preview', statusLine: 'Thinking', onOpen: vi.fn(), onDismiss: vi.fn() };
        act(() => store.set(runStatusPopupPreviewAtom, { kind: 'running', stack: [{ state: 'needs-input', threadName: 'Other' }, { state: 'failed' }] }));
        mount();
        publish([responding('real', 20_000)]);
        expect(latest.map((card) => [card.id, card.card.threadName])).toEqual([
            ['shown', 'Preview'],
            ['preview:0', 'Other'],
            ['preview:1', 'Preview chat 2'],
        ]);
        expect(latest[1].card).toMatchObject({ label: 'Waiting for your answer to a question' });
        act(() => latest[1].card.onOpen());
        expect(store.get(runStatusPopupPreviewAtom)).toBeNull();
    });

    it('clears the preview, rather than opening the shown chat, from a preview card drawn behind', () => {
        act(() => store.set(runStatusPopupPreviewAtom, { kind: 'running', stack: [{ card: { kind: 'table' } }] }));
        mount();
        expect(latest[0].card).toMatchObject({ kind: 'table', threadName: 'Preview chat 1' });
        act(() => latest[0].card.onOpen());
        expect(store.get(runStatusPopupPreviewAtom)).toBeNull();
    });
});
