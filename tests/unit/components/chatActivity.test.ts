// @vitest-environment jsdom
/**
 * The chat-history button carries the state of the other chats, and the
 * composer says so before Send when the limit on chats responding at once
 * would refuse a message.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const mocks = vi.hoisted(() => ({
    counts: { responding: 0, needsInput: 0, newResponses: 0 },
    updates: {} as Record<string, number>,
    historyUpdatesAtom: {},
    atCapacity: null as { working: number } | null,
    standalone: false,
    dispatch: vi.fn(),
    historyKindAtom: { name: 'historyKind' },
    setters: new Map<unknown, ReturnType<typeof vi.fn>>(),
    sendAtCapacityAtom: { name: 'sendAtCapacity' },
    isThreadListViewAtom: { name: 'isThreadListView' },
    windowNavCollapsedAtom: { name: 'windowNavCollapsed' },
}));

vi.mock('jotai', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    useAtomValue: (atom: unknown) => (atom === mocks.historyUpdatesAtom ? mocks.updates : atom === mocks.sendAtCapacityAtom ? mocks.atCapacity : null),
    useSetAtom: (atom: unknown) => {
        if (!mocks.setters.has(atom)) mocks.setters.set(atom, vi.fn());
        return mocks.setters.get(atom);
    },
}));
vi.mock('../../../react/hooks/useChatAttention', () => ({
    useChatAttention: () => ({ needsInput: [], responding: [], counts: mocks.counts, attentionIds: ['a', 'b'] }),
}));
vi.mock('../../../react/atoms/runActivity', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    sendAtCapacityAtom: mocks.sendAtCapacityAtom,
    historyUpdatesAtom: mocks.historyUpdatesAtom,
}));
vi.mock('../../../react/atoms/historyKind', () => ({ historyKindAtom: mocks.historyKindAtom }));
vi.mock('../../../react/events/eventManager', () => ({ eventManager: { dispatch: mocks.dispatch } }));
vi.mock('../../../react/atoms/ui', () => ({ isThreadListViewAtom: mocks.isThreadListViewAtom }));
vi.mock('../../../react/atoms/windowLayout', () => ({ windowNavCollapsedAtom: mocks.windowNavCollapsedAtom }));
vi.mock('../../../react/runtime/windowRuntime', () => ({
    tryGetWindowRuntime: () => ({ kind: mocks.standalone ? 'standalone' : 'main' }),
}));
vi.mock('../../../react/components/icons/icons', () => ({ Icon: () => null, AlertIcon: () => null }));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({
    default: ({ children, content, secondaryContent }: any) =>
        React.createElement('span', { 'data-tooltip': content, 'data-secondary': secondaryContent ?? '' }, children),
}));

import ChatActivityButton from '../../../react/components/ChatActivityButton';
import CapacityBar from '../../../react/components/input/CapacityBar';

let root: Root;
let container: HTMLDivElement;

const render = (element: React.ReactElement) => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root.render(element));
};
const Glyph = () => null;
const button = (showActivity = true) => React.createElement(ChatActivityButton, {
    icon: Glyph, label: 'Chat history', ariaLabel: 'Show chat history', onClick: vi.fn(), showActivity,
});

beforeEach(() => {
    mocks.counts = { responding: 0, needsInput: 0, newResponses: 0 };
    mocks.atCapacity = null;
    mocks.updates = {};
    mocks.standalone = false;
    mocks.setters.clear();
    mocks.dispatch.mockClear();
});
afterEach(() => { act(() => root?.unmount()); container?.remove(); });

describe('the chat-history button', () => {
    it('is the plain button while no other chat responds or waits', () => {
        render(button());
        const el = container.querySelector('button')!;
        expect(el.className).not.toMatch(/chat-activity-(working|attention)/);
        expect(el.getAttribute('aria-label')).toBe('Show chat history');
    });

    it('moves while another chat responds, shows the dot while one waits, and gives the numbers', () => {
        mocks.counts = { responding: 2, needsInput: 1, newResponses: 0 };
        render(button());
        const el = container.querySelector('button')!;
        expect(el.classList.contains('chat-activity-working')).toBe(true);
        expect(el.classList.contains('chat-activity-attention')).toBe(true);
        expect(el.getAttribute('aria-label')).toBe('Show chat history, 2 responding, 1 needs your input');
        expect(container.querySelector('[data-tooltip]')!.getAttribute('data-secondary')).toBe('2 responding · 1 needs your input');
    });

    it('shows the same dot for a new response no window showed, and says so', () => {
        mocks.counts = { responding: 0, needsInput: 0, newResponses: 2 };
        render(button());
        const el = container.querySelector('button')!;
        expect(el.classList.contains('chat-activity-attention')).toBe(true);
        expect(el.getAttribute('aria-label')).toBe('Show chat history, 2 new responses');
    });

    it('quiets just the glyph when history is checked, even while another chat responds', () => {
        mocks.counts = { responding: 1, needsInput: 1, newResponses: 1 };
        mocks.updates = { a: 1 };
        render(button());
        const el = container.querySelector('button')!;
        expect(el.classList.contains('chat-activity-fresh')).toBe(true);
        expect(el.getAttribute('aria-label')).toBe('Show chat history, 1 responding, 1 needs your input, 1 new response');
        mocks.updates = { hidden: 2 };
        act(() => root.render(button()));
        expect(el.classList.contains('chat-activity-fresh')).toBe(false);
        expect(el.classList.contains('chat-activity-attention')).toBe(true);
        expect(el.classList.contains('chat-activity-working')).toBe(true);
        mocks.updates = { b: 3 };
        act(() => root.render(button()));
        expect(el.classList.contains('chat-activity-fresh')).toBe(true);
        mocks.counts = { responding: 1, needsInput: 0, newResponses: 0 };
        act(() => root.render(button()));
        expect(el.className).not.toMatch(/chat-activity-(fresh|attention)/);
        expect(el.classList.contains('chat-activity-working')).toBe(true);
    });

    it('stays plain where it does not carry the state (the separate window with its list open)', () => {
        mocks.counts = { responding: 1, needsInput: 1, newResponses: 1 };
        mocks.updates = { a: 1 };
        render(button(false));
        expect(container.querySelector('.chat-activity-fresh')).toBeNull();
        const el = container.querySelector('button')!;
        expect(el.classList.contains('chat-activity-working')).toBe(false);
        expect(el.classList.contains('chat-activity-attention')).toBe(false);
        expect(el.getAttribute('aria-label')).toBe('Show chat history');
    });
});

describe('the composer at the limit', () => {
    it('says nothing below the limit', () => {
        render(React.createElement(CapacityBar));
        expect(container.textContent).toBe('');
    });

    it('says how many other chats respond, and opens the history to show them', () => {
        mocks.atCapacity = { working: 4 };
        render(React.createElement(CapacityBar));
        expect(container.textContent).toContain('4 chats are responding. You can send when one finishes.');
        act(() => container.querySelector('button')!.click());
        expect(mocks.setters.get(mocks.historyKindAtom)).toHaveBeenCalledWith('chats');
        expect(mocks.setters.get(mocks.isThreadListViewAtom)).toHaveBeenCalledWith(true);
    });

    it('only says why in the quick prompt, which cannot open the history without starting its message over', () => {
        mocks.atCapacity = { working: 2 };
        render(React.createElement(CapacityBar, { showChatsLink: false }));
        expect(container.textContent).toContain('2 chats are responding.');
        expect(container.querySelector('button')).toBeNull();
    });

    it('opens the sidebar of the separate window instead', () => {
        mocks.atCapacity = { working: 1 };
        mocks.standalone = true;
        render(React.createElement(CapacityBar));
        expect(container.textContent).toContain('Another chat is responding. You can send when it finishes.');
        act(() => container.querySelector('button')!.click());
        expect(mocks.setters.get(mocks.historyKindAtom)).toHaveBeenCalledWith('chats');
        expect(mocks.dispatch).toHaveBeenCalledWith('showAllChats', {});
        expect(mocks.setters.get(mocks.windowNavCollapsedAtom)).toHaveBeenCalledWith(false);
    });
});
