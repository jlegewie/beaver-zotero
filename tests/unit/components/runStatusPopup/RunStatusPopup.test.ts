// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    card: null as any,
    others: [] as any[],
    stack: null as any[] | null,
    /** Another chat's full card, by its session; its summary when absent. */
    otherCards: {} as Record<string, any>,
    batch: null as string | null,
    kind: 'main' as 'main' | 'standalone',
    dispatch: vi.fn(),
    storeSet: vi.fn(),
}));
// The stack: the shown chat's card (`mocks.card`) in front of the others.
vi.mock('../../../../react/components/runStatusPopup/useRunStatusStack', () => ({
    useRunStatusStack: () => mocks.stack ?? [
        ...(mocks.card ? [{ id: 'shown', card: mocks.card, key: 100, group: 'responding', shown: true }] : []),
        ...mocks.others,
    ],
}));
vi.mock('../../../../react/components/runStatusPopup/useOtherChatCard', () => ({
    useOtherChatCard: (sessionId: string, _threadId: string, summary: unknown) => mocks.otherCards[sessionId] ?? summary,
}));
vi.mock('../../../../react/events/eventManager', () => ({ eventManager: { dispatch: mocks.dispatch } }));
vi.mock('../../../../react/store', () => ({ store: { set: mocks.storeSet } }));
vi.mock('../../../../react/runtime/windowRuntime', () => ({
    tryGetWindowRuntime: () => ({ kind: mocks.kind }),
}));
vi.mock('../../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return { isSidebarVisibleAtom: atom(false), isThreadListViewAtom: atom(false), isQuickPromptOpenAtom: atom(false) };
});
vi.mock('../../../../react/atoms/runStatusPopup', async () => {
    const { atom } = await import('jotai');
    return { runStatusPopupForceVisibleAtom: atom(false) };
});
vi.mock('../../../../react/host/zotero/components/agentActionViewHelpers', () => ({ getAgentActionToolIcon: () => () => null }));
vi.mock('../../../../react/components/ui/buttons/RunPermissionButton', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/chat/AskUserQuestionCard', () => ({ default: () => null }));
vi.mock('@beaver/agent-ui/chat/BatchApprovalCard', () => ({
    default: ({ approval, onSubmit, disabled, onStop }: any) => React.createElement(
        'div', { className: 'batch-card', 'data-approval': approval.approvalId },
        React.createElement('button', { type: 'button', disabled, onClick: () => onSubmit({ approved: true, mode: 'ask_each_time', user_instructions: null }) }, approval.approveLabel),
        disabled && onStop && React.createElement('button', { type: 'button', onClick: onStop }, 'Stop'),
    ),
}));
// The panel's stamp reading is its own test's business; here it draws a
// disclosure whenever the mock has a batch, controlled by the popup.
vi.mock('../../../../react/components/input/BatchProgressPanel', () => ({
    default: ({ expanded, onExpandedChange }: any) => mocks.batch
        ? React.createElement('div', { className: 'batch-bar', role: 'button', 'aria-expanded': expanded, onClick: () => onExpandedChange(!expanded) }, mocks.batch)
        : null,
}));
vi.mock('../../../../react/components/runStatusPopup/RunPulse', () => ({ default: () => null }));

import { isQuickPromptOpenAtom, isSidebarVisibleAtom, isThreadListViewAtom } from '../../../../react/atoms/ui';
import { historyKindAtom } from '../../../../react/atoms/historyKind';
import { runStatusPopupForceVisibleAtom } from '../../../../react/atoms/runStatusPopup';
import RunStatusPopup from '../../../../react/components/runStatusPopup/RunStatusPopup';

let store = createStore();
let root: Root;
let container: HTMLDivElement;
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => {
    store = createStore();
    (window as any).ResizeObserver = class { observe() {} disconnect() {} };
    mocks.kind = 'main';
    mocks.batch = null;
    mocks.others = [];
    mocks.stack = null;
    mocks.otherCards = {};
    mocks.dispatch.mockClear();
    mocks.storeSet.mockReset();
    mocks.card = {
        kind: 'approval', runId: 'run-1', threadName: 'Test', label: 'Create collection',
        approveLabel: 'Approve', rejectLabel: 'Reject', decideDisabled: false,
        onOpen: vi.fn(), onDecide: vi.fn(), onDismiss: vi.fn(),
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});
afterEach(() => {
    act(() => root.unmount());
    container.remove();
});
function render() {
    act(() => root.render(React.createElement(Provider, { store }, React.createElement(RunStatusPopup))));
    return container.querySelector<HTMLElement>('.beaver-run-status-popup__card')!;
}
function press(target: HTMLElement, options: KeyboardEventInit = {}) {
    act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options })); });
}
describe('RunStatusPopup visibility', () => {
    beforeEach(() => {
        mocks.card = { ...mocks.card, kind: 'completed', outcome: 'completed', detail: 'Response finished', artifacts: [], changes: null };
    });
    it('shows a completed response in a main window with its sidebar closed', () => {
        expect(render()).not.toBeNull();
    });
    it('marks a clean finish with the attention dot and an error with its alert, each with Open chat', () => {
        const card = render();
        expect(card.querySelector('.beaver-run-status-popup__leading .thread-attention-dot')).not.toBeNull();
        expect(card.querySelector('.beaver-run-status-popup__footer')?.textContent).toBe('Open chat');
        mocks.card = { ...mocks.card, outcome: 'error', detail: 'Something went wrong', errorMessage: 'The model could not be reached.' };
        const failed = render();
        // The chat keeps its name; the error is its detail, the message under it.
        expect(failed.querySelector('.beaver-run-status-popup__title')?.textContent).toBe('Test');
        expect(failed.querySelector('.beaver-run-status-popup__detail')?.textContent).toBe('Something went wrong');
        expect(failed.querySelector('.beaver-run-status-popup__error-body')?.textContent).toBe('The model could not be reached.');
        expect(failed.querySelector('.beaver-run-status-popup__leading .thread-attention-dot')).toBeNull();
        expect(failed.querySelector('.beaver-run-status-popup__leading svg, .beaver-run-status-popup__leading [class*="font-color-red"]')).not.toBeNull();
    });
    it('hides a completed response while the main sidebar is open', () => {
        store.set(isSidebarVisibleAtom, true);
        expect(render()).toBeNull();
    });
    it('hides a completed response in the standalone window, even with preview forced', () => {
        mocks.kind = 'standalone';
        expect(render()).toBeNull();
        act(() => store.set(runStatusPopupForceVisibleAtom, true));
        expect(render()).toBeNull();
    });
});

describe('RunStatusPopup keyboard decisions', () => {
    it('gives the card background the same Open chat action for mouse and keyboard', () => {
        const card = render();
        press(card);
        act(() => card.click());
        expect(card.getAttribute('aria-label')).toBe('Open chat: Test');
        expect(mocks.card.onOpen).toHaveBeenCalledTimes(2);
        expect(mocks.card.onDecide).not.toHaveBeenCalled();
    });
    it('moves focus from a running card to its approval button when approval arrives', () => {
        const approval = mocks.card;
        mocks.card = { ...approval, kind: 'running', statusLine: 'Thinking' };
        render().focus();
        mocks.card = approval;
        render();
        const button = container.querySelector<HTMLButtonElement>('[data-run-status-approve]')!;
        expect(document.activeElement).toBe(button);
        act(() => button.click());
        expect(approval.onDecide).toHaveBeenCalledWith(true);
        expect(approval.onOpen).not.toHaveBeenCalled();
    });
    it('ignores composing and repeated keyboard events', () => {
        press(render(), { isComposing: true });
        press(render(), { repeat: true });
        expect(mocks.card.onDecide).not.toHaveBeenCalled();
        expect(mocks.card.onOpen).not.toHaveBeenCalled();
    });
    it('holds the decision back while the run reconnects, and says why', () => {
        mocks.card = { ...mocks.card, decideDisabled: true, reconnectingLine: 'Reconnecting…' };
        render();
        expect(container.querySelector('.beaver-run-status-popup__reconnecting')?.textContent).toContain('Reconnecting…');
        const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.beaver-run-status-popup__footer button'));
        expect(buttons.map(button => [button.textContent, button.disabled])).toEqual([['Reject', true], ['Approve', true]]);
    });
    it('leaves keyboard events on child controls to those controls', () => {
        render();
        press(Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Reject')!);
        expect(mocks.card.onDecide).not.toHaveBeenCalled();
        expect(mocks.card.onOpen).not.toHaveBeenCalled();
    });
});

describe('RunStatusPopup batch approval', () => {
    beforeEach(() => {
        mocks.card = {
            kind: 'batch', runId: 'run-1', threadName: 'Test',
            approval: { approvalId: 'b1', approveLabel: 'Start batch' },
            onSubmit: vi.fn(), onOpen: vi.fn(), onDismiss: vi.fn(),
        };
    });
    it('draws the shared approval card under a header naming the chat, with no close button', () => {
        render();
        const card = container.querySelector<HTMLElement>('.batch-card')!;
        expect(card.dataset.approval).toBe('b1');
        expect(container.querySelector('.beaver-run-status-popup__title')?.textContent).toBe('Test');
        expect(container.querySelector('[aria-label="Close"]')).toBeNull();
    });
    it('opens Beaver from the copy around its controls, but not from the controls', () => {
        render();
        const card = container.querySelector<HTMLElement>('.batch-card')!;
        act(() => card.click());
        expect(mocks.card.onOpen).toHaveBeenCalledTimes(1);
        act(() => card.querySelector('button')!.click());
        expect(mocks.card.onSubmit).toHaveBeenCalledWith({ approved: true, mode: 'ask_each_time', user_instructions: null });
        expect(mocks.card.onOpen).toHaveBeenCalledTimes(1);
    });
    it('offers Stop in place of the held-back answers while the run reconnects', () => {
        mocks.card = { ...mocks.card, disabled: true, onStop: vi.fn() };
        render();
        const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.batch-card button'));
        expect(buttons[0].disabled).toBe(true);
        act(() => buttons.find(button => button.textContent === 'Stop')!.click());
        expect(mocks.card.onStop).toHaveBeenCalledOnce();
    });
});

describe('RunStatusPopup batch progress', () => {
    const running = (runId = 'run-1') => ({
        kind: 'running', runId, threadName: 'Test', statusLine: 'Filing items',
        onOpen: vi.fn(), onDismiss: vi.fn(),
    });
    const bar = () => container.querySelector<HTMLElement>('.batch-bar');

    it('shows the progress on the working, table and approval cards only, and leaves it out with no batch', () => {
        mocks.card = running();
        render();
        expect(bar()).toBeNull();
        expect(container.querySelector('.beaver-run-status-popup__batch-progress')).not.toBeNull();

        mocks.batch = 'Filing items 12 of 184';
        render();
        expect(bar()?.textContent).toBe('Filing items 12 of 184');

        mocks.card = { ...mocks.card, kind: 'approval', label: 'Edit', approveLabel: 'Approve', rejectLabel: 'Reject', decideDisabled: false, onDecide: vi.fn() };
        render();
        expect(bar()).not.toBeNull();

        mocks.card = { ...running(), kind: 'credit', title: 'T', message: 'M', approveLabel: 'Continue', declineLabel: 'Wrap up', decideDisabled: false, onDecide: vi.fn() };
        render();
        expect(bar()).toBeNull();
    });

    it('keeps the same progress panel mounted as the run moves on to proposing a table', () => {
        mocks.batch = 'Filed 184 items';
        mocks.card = running();
        render();
        const panel = bar();
        act(() => panel!.click());

        mocks.card = { ...running(), kind: 'table', label: 'Create Table · Trials' };
        render();
        // The same element: a remounted panel would drop a batch already finished.
        expect(bar()).toBe(panel);
        expect(bar()?.getAttribute('aria-expanded')).toBe('true');
        expect(container.textContent).toContain('Review in chat');
    });

    it('keeps the disclosure open while the card changes under it, and folds it for the next run', () => {
        mocks.batch = 'Filing items';
        mocks.card = running();
        render();
        act(() => bar()!.click());
        expect(bar()?.getAttribute('aria-expanded')).toBe('true');
        expect(mocks.card.onOpen).not.toHaveBeenCalled();

        mocks.card = { ...running(), kind: 'approval', label: 'Edit', approveLabel: 'Approve', rejectLabel: 'Reject', decideDisabled: false, onDecide: vi.fn() };
        render();
        expect(bar()?.getAttribute('aria-expanded')).toBe('true');

        mocks.card = running('run-2');
        render();
        expect(bar()?.getAttribute('aria-expanded')).toBe('false');
    });
});

describe('RunStatusPopup stack', () => {
    const other = (id: string, state = 'responding') => ({
        id: `chat:${id}`,
        key: 50,
        group: state === 'needs-input' || state === 'responding' ? state : 'ended',
        shown: false,
        card: {
            kind: 'background', runId: `chat:${id}`, threadName: `Chat ${id}`, state,
            label: state === 'responding' ? 'Responding' : state === 'needs-input' ? 'Waiting for your approval' : 'New response',
            action: state === 'responding' ? null : state === 'needs-input' ? 'Review in chat' : 'Open chat',
            onOpen: vi.fn(), onDismiss: vi.fn(),
        },
    });
    const toggle = () => container.querySelector<HTMLButtonElement>('.beaver-run-status-popup__stack-toggle');
    const cards = () => Array.from(container.querySelectorAll<HTMLElement>('.beaver-run-status-popup__card'));
    const titles = () => cards().map((card) => card.querySelector('.beaver-run-status-popup__title')?.textContent);
    const button = (text: string) => Array.from(container.querySelectorAll<HTMLButtonElement>('button')).find((candidate) => candidate.textContent?.includes(text));

    it('draws another chat with a run going as its full card, answered right there, in front or fanned out behind', () => {
        const decide = vi.fn();
        const waiting = { ...other('a', 'needs-input'), key: 200, live: { sessionId: 'session-a', threadId: 'thread-a' } };
        mocks.otherCards = {
            'session-a': {
                kind: 'approval', runId: 'run-a', threadName: 'Chat a', label: 'Create collection',
                approveLabel: 'Approve', rejectLabel: 'Reject', decideDisabled: false,
                onOpen: vi.fn(), onDecide: decide, onDismiss: vi.fn(),
            },
        };
        const shown = { id: 'shown', card: { ...mocks.card, kind: 'running', statusLine: 'Thinking' }, key: 100, group: 'responding', shown: true };
        mocks.stack = [waiting, shown];
        render();
        expect(titles()).toEqual(['Chat a']);
        act(() => button('Approve')!.click());
        expect(decide).toHaveBeenCalledExactlyOnceWith(true);

        // Behind the shown chat's card, once the stack fans out.
        mocks.stack = [shown, { ...waiting, key: 50 }];
        render();
        expect(titles()).toEqual(['Test']);
        act(() => toggle()!.click());
        expect(titles()).toEqual(['Chat a', 'Test']);
        act(() => button('Reject')!.click());
        expect(decide).toHaveBeenLastCalledWith(false);
    });

    describe('large requests', () => {
        const live = (id: string, key: number) => ({ ...other(id, 'needs-input'), key, live: { sessionId: `session-${id}`, threadId: `thread-${id}` } });
        const batchCard = (id: string) => ({
            kind: 'batch', runId: `run-${id}`, threadName: `Chat ${id}`,
            approval: { approvalId: `b-${id}`, title: 'Tag 40 items by method', approveLabel: 'Start batch' },
            onSubmit: vi.fn(), onOpen: vi.fn(), onDismiss: vi.fn(),
        });
        const questionCard = (id: string) => ({
            kind: 'question', runId: `run-${id}`, threadName: `Chat ${id}`,
            question: { questionId: `q-${id}`, toolcallId: `tc-${id}`, title: null, questions: [{ id: 'q0', question: 'Which period should I cover?', options: [] }] },
            onSubmit: vi.fn(), onOpen: vi.fn(), onDismiss: vi.fn(),
        });
        const shown = () => ({ id: 'shown', card: { ...mocks.card, kind: 'running', statusLine: 'Thinking' }, key: 100, group: 'responding', shown: true });
        const embedded = (card: HTMLElement) => card.querySelector('.beaver-run-status-popup__embedded');
        const detail = (card: HTMLElement) => card.querySelector('.beaver-run-status-popup__detail')?.textContent;

        it('draws a batch or a question in full as the front card', () => {
            mocks.otherCards = { 'session-a': batchCard('a') };
            mocks.stack = [live('a', 200), shown()];
            render();
            expect(container.querySelector('.batch-card')).not.toBeNull();
            expect(button('Review in chat')).toBeUndefined();

            mocks.otherCards = { 'session-a': questionCard('a') };
            render();
            expect(embedded(cards()[0])).not.toBeNull();
            expect(button('Answer in chat')).toBeUndefined();
        });

        it('names a batch or a question behind the front card, and sends the user to its chat to answer it', () => {
            const batch = batchCard('a');
            const question = questionCard('b');
            mocks.otherCards = { 'session-a': batch, 'session-b': question };
            mocks.stack = [shown(), live('a', 60), live('b', 50)];
            render();
            act(() => toggle()!.click());
            expect(titles()).toEqual(['Chat b', 'Chat a', 'Test']);
            const [questionView, batchView] = cards();
            expect(container.querySelector('.batch-card')).toBeNull();
            expect(embedded(questionView)).toBeNull();
            expect(detail(batchView)).toBe('Start Batch · Tag 40 items by method');
            expect(detail(questionView)).toBe('Which period should I cover?');

            act(() => button('Review in chat')!.click());
            expect(batch.onOpen).toHaveBeenCalledOnce();
            expect(batch.onSubmit).not.toHaveBeenCalled();
            act(() => button('Answer in chat')!.click());
            expect(question.onOpen).toHaveBeenCalledOnce();
        });

        it('keeps the front card\'s request in full as the stack fans out', () => {
            mocks.otherCards = { 'session-a': questionCard('a') };
            mocks.stack = [live('a', 200), shown()];
            render();
            const [front] = cards();
            act(() => toggle()!.click());
            expect(cards().at(-1)).toBe(front);
            expect(embedded(front)).not.toBeNull();
            expect(button('Answer in chat')).toBeUndefined();
        });

        it('says a proposed table waits on the user, and sends them to the chat to review it, in front or behind', () => {
            const table = {
                kind: 'table', runId: 'run-a', threadName: 'Chat a', label: 'Create Table · Trials',
                onOpen: vi.fn(), onDismiss: vi.fn(),
            };
            mocks.otherCards = { 'session-a': table };
            mocks.stack = [live('a', 200), shown()];
            render();
            const [front] = cards();
            expect(detail(front)).toBe('Create Table · Trials');
            expect(front.querySelector('.shimmer-text')).toBeNull();
            act(() => button('Review in chat')!.click());
            expect(table.onOpen).toHaveBeenCalledOnce();

            mocks.stack = [shown(), live('a', 50)];
            render();
            act(() => toggle()!.click());
            expect(detail(cards()[0])).toBe('Create Table · Trials');
            expect(button('Review in chat')).toBeDefined();
        });

        it('names the question by its title, its first question, or what it waits on', () => {
            const titled = questionCard('a');
            titled.question = { ...titled.question, title: 'Scope of the review' } as any;
            const untitled = questionCard('b');
            untitled.question = { ...untitled.question, questions: [] } as any;
            mocks.otherCards = { 'session-a': titled, 'session-b': untitled };
            mocks.stack = [shown(), live('a', 60), live('b', 50)];
            render();
            act(() => toggle()!.click());
            expect(cards().map(detail)).toEqual([
                'Waiting for your answer to a question',
                'Scope of the review',
                'Thinking',
            ]);
        });

        it('sends the user to the shown chat from its own question behind another chat\'s card', () => {
            mocks.card = { ...questionCard('shown'), threadName: 'Test' };
            mocks.otherCards = { 'session-a': batchCard('a') };
            mocks.stack = [live('a', 200), { id: 'shown', card: mocks.card, key: 100, group: 'needs-input', shown: true }];
            render();
            act(() => toggle()!.click());
            expect(cards()[0].getAttribute('aria-label')).toBe('Open chat: Test');
            act(() => button('Answer in chat')!.click());
            expect(mocks.card.onOpen).toHaveBeenCalledOnce();
            expect(mocks.card.onSubmit).not.toHaveBeenCalled();
        });

        it('draws every request compact behind the quick prompt\'s composer', () => {
            mocks.card = { ...questionCard('shown'), threadName: 'Test' };
            store.set(isQuickPromptOpenAtom, true);
            mocks.others = [other('a')];
            render();
            act(() => toggle()!.click());
            expect(button('Answer in chat')).toBeDefined();
            expect(container.querySelector('.beaver-run-status-popup__embedded')).toBeNull();
        });
    });

    it('draws another chat whose session is not reachable here as its summary', () => {
        mocks.stack = [other('a', 'needs-input')];
        render();
        expect(titles()).toEqual(['Chat a']);
        expect(button('Approve')).toBeUndefined();
        expect(button('Review in chat')).toBeDefined();
    });

    it('draws a single card with no edges', () => {
        render();
        expect(toggle()).toBeNull();
        expect(container.querySelector('.beaver-run-status-popup')?.getAttribute('data-stack-depth')).toBe('0');
    });

    it('draws one edge per further chat up to two, and a badge on the top edge while any chat behind waits on the user', () => {
        mocks.others = [other('a'), other('b')];
        render();
        expect(toggle()?.getAttribute('aria-label')).toBe('Show all 3 chats');
        expect(container.querySelectorAll('.beaver-run-status-popup__layer')).toHaveLength(2);
        expect(container.querySelector('.thread-attention-dot')).toBeNull();
        expect(cards()).toHaveLength(1);

        mocks.others = [other('a'), other('b'), other('c'), other('d', 'needs-input')];
        render();
        const layers = container.querySelectorAll<HTMLElement>('.beaver-run-status-popup__layer');
        expect(layers).toHaveLength(2);
        // Farthest first: the top edge, which carries the badge.
        expect(layers[0].style.getPropertyValue('--beaver-stack-depth')).toBe('2');
        expect(layers[0].querySelector('.thread-attention-dot')).not.toBeNull();
        expect(container.querySelectorAll('.thread-attention-dot')).toHaveLength(1);
        expect(toggle()?.getAttribute('aria-label')).toBe('Show all 5 chats');
    });

    it('marks a chat with a new response with the attention dot, as the chat lists do, and one that failed with its alert', () => {
        mocks.others = [other('a', 'finished'), other('b')];
        render();
        expect(container.querySelector('.beaver-run-status-popup__layer .thread-attention-dot')).not.toBeNull();

        mocks.others = [other('a', 'finished'), other('b', 'failed'), other('c')];
        render();
        act(() => toggle()!.click());
        const marks = cards().map((card) => !!card.querySelector('.beaver-run-status-popup__leading .thread-attention-dot'));
        expect(titles()).toEqual(['Chat c', 'Chat b', 'Chat a', 'Test']);
        expect(marks).toEqual([false, false, true, false]);
    });

    it('leaves the finished card\'s rows to the front: behind it, the card keeps its header and button', () => {
        mocks.card = {
            ...mocks.card, kind: 'completed', outcome: 'completed', detail: 'Response finished', changes: null, hiddenArtifactCount: 0,
            artifacts: [{ key: 'n', actionType: 'create_note', label: 'Created Note', title: 'Summary' }],
        };
        render();
        expect(container.querySelector('.beaver-run-status-popup__rows')).not.toBeNull();
        mocks.stack = [{ ...other('a', 'needs-input'), key: 200 }, { id: 'shown', card: mocks.card, key: 100, group: 'ended', shown: true }];
        render();
        act(() => toggle()!.click());
        const shownCard = cards().find((card) => card.hasAttribute('data-run-status-shown'))!;
        expect(shownCard.querySelector('.beaver-run-status-popup__rows')).toBeNull();
        expect(shownCard.querySelector('.beaver-run-status-popup__footer')?.textContent).toBe('Open chat');
    });

    it('puts the dot on a chip that holds a new response', () => {
        mocks.others = [other('c'), other('d'), other('e'), other('a', 'finished')];
        render();
        act(() => toggle()!.click());
        expect(button('1 more finished')!.querySelector('.thread-attention-dot')).not.toBeNull();
    });

    it('puts the quick prompt\'s composer in front, with every chat\'s card behind it', () => {
        mocks.others = [other('a')];
        act(() => store.set(isQuickPromptOpenAtom, true));
        const composer = React.createElement('div', { className: 'composer-stub' });
        act(() => root.render(React.createElement(Provider, { store }, React.createElement(RunStatusPopup, { composer }))));
        expect(cards()).toHaveLength(0);
        expect(container.querySelectorAll('.beaver-run-status-popup__layer')).toHaveLength(2);
        expect(toggle()?.getAttribute('aria-label')).toBe('Show all 2 chats');
        const stub = container.querySelector('.composer-stub');
        expect(stub?.parentElement?.classList.contains('beaver-run-status-popup')).toBe(true);

        // Fanned out: the chats above the composer, which stays the same element.
        act(() => toggle()!.click());
        expect(titles()).toEqual(['Chat a', 'Test']);
        expect(container.querySelector('.composer-stub')).toBe(stub);
        expect(container.querySelector('.beaver-run-status-popup__stack-head')?.textContent).toContain('2 chats');

        // Closed: the newest card is in front again.
        act(() => store.set(isQuickPromptOpenAtom, false));
        expect(container.querySelector('.composer-stub')).toBe(stub);
        expect(cards()).toHaveLength(1);
    });

    it('puts the run the composer sends in front, though the pointer is still over the popup', () => {
        const b = other('b');
        mocks.stack = [b];
        act(() => store.set(isQuickPromptOpenAtom, true));
        const composer = React.createElement('div', { className: 'composer-stub' });
        const draw = () => act(() => root.render(React.createElement(Provider, { store }, React.createElement(RunStatusPopup, { composer }))));
        draw();
        const popup = container.querySelector<HTMLElement>('.beaver-run-status-popup')!;
        act(() => { popup.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
        // Send: the composer closes and the new run's card is the newest.
        mocks.stack = [{ id: 'shown', card: mocks.card, key: 100, group: 'responding', shown: true }, b];
        act(() => store.set(isQuickPromptOpenAtom, false));
        draw();
        expect(titles()).toEqual(['Test']);
    });

    it('leaves the Escape of the composer and its menus to them while fanned out', () => {
        mocks.others = [other('a'), other('b')];
        act(() => store.set(isQuickPromptOpenAtom, true));
        const composer = React.createElement('div', { className: 'beaver-quick-prompt' }, React.createElement('input', { className: 'composer-input' }));
        act(() => root.render(React.createElement(Provider, { store }, React.createElement(RunStatusPopup, { composer }))));
        act(() => toggle()!.click());
        const input = container.querySelector<HTMLElement>('.composer-input')!;
        act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
        expect(cards().length).toBeGreaterThan(0);
        expect(button('Show less')).toBeDefined();
    });

    it('names a single chat behind the composer in the singular', () => {
        mocks.card = null;
        mocks.others = [other('a')];
        act(() => store.set(isQuickPromptOpenAtom, true));
        const composer = React.createElement('div', { className: 'composer-stub' });
        act(() => root.render(React.createElement(Provider, { store }, React.createElement(RunStatusPopup, { composer }))));
        expect(toggle()?.getAttribute('aria-label')).toBe('Show 1 chat');
        act(() => toggle()!.click());
        expect(container.querySelector('.beaver-run-status-popup__stack-head')?.textContent).toContain('1 chat');
        expect(container.querySelector('.beaver-run-status-popup__stack-head')?.textContent).not.toContain('1 chats');
    });

    it('keeps the composer in place when no chat has a card', () => {
        mocks.card = null;
        act(() => store.set(isQuickPromptOpenAtom, true));
        const composer = React.createElement('div', { className: 'composer-stub' });
        act(() => root.render(React.createElement(Provider, { store }, React.createElement(RunStatusPopup, { composer }))));
        expect(toggle()).toBeNull();
        expect(container.querySelector('.beaver-run-status-popup > .composer-stub')).not.toBeNull();
        act(() => store.set(isQuickPromptOpenAtom, false));
        expect(container.querySelector('.beaver-run-status-popup')).toBeNull();
        expect(container.querySelector('.composer-stub')).not.toBeNull();
    });

    it('fans out from its edges with the next newest right above the front card and chips for the rest, and folds back with Show less or Escape', () => {
        mocks.others = [other('a'), other('b', 'needs-input'), other('c'), other('d', 'needs-input'), other('e', 'finished'), other('f')];
        render();
        act(() => toggle()!.click());
        // Front card last (nearest the corner); the next newest right above it.
        expect(titles()).toEqual(['Chat c', 'Chat b', 'Chat a', 'Test']);
        const chips = Array.from(container.querySelectorAll('.beaver-run-status-popup__stack-chip')).map((chip) => chip.textContent);
        expect(chips).toEqual(['1 more needs your input', '1 more finished', '1 more responding']);
        expect(container.querySelector('.beaver-run-status-popup__stack-head')?.textContent).toContain('7 chats');
        // Keyboard focus moves to the control that folds it.
        expect(document.activeElement?.textContent).toContain('Show less');

        act(() => button('Show less')!.click());
        expect(cards()).toHaveLength(1);
        expect(document.activeElement).toBe(toggle());

        act(() => toggle()!.click());
        const popup = container.querySelector<HTMLElement>('.beaver-run-status-popup')!;
        act(() => { popup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, isComposing: true })); });
        expect(cards()).toHaveLength(4);
        act(() => { popup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
        expect(cards()).toHaveLength(1);
    });

    it('keeps the Escape that folds it from Zotero\'s own handler', () => {
        mocks.others = [other('a'), other('b')];
        render();
        act(() => toggle()!.click());
        const reached = vi.fn();
        document.addEventListener('keydown', reached);
        const popup = container.querySelector<HTMLElement>('.beaver-run-status-popup')!;
        act(() => { popup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
        document.removeEventListener('keydown', reached);
        expect(cards()).toHaveLength(1);
        expect(reached).not.toHaveBeenCalled();
    });

    it('keeps the front card mounted, and so what is typed in it, as the stack fans out and folds', () => {
        mocks.others = [other('a'), other('b')];
        render();
        const [front] = cards();
        act(() => toggle()!.click());
        expect(cards().at(-1)).toBe(front);
        act(() => button('Show less')!.click());
        expect(cards()[0]).toBe(front);
    });

    it('opens chats from a chip even when the last history tab was tables', () => {
        mocks.storeSet.mockImplementation(store.set);
        store.set(historyKindAtom, 'tables');
        mocks.others = [other('a'), other('b'), other('c'), other('d', 'needs-input')];
        render();
        act(() => toggle()!.click());
        act(() => button('more needs your input')!.click());
        expect(mocks.dispatch).toHaveBeenCalledWith('toggleChat', { forceOpen: true, skipAutoPopulate: true, keepDraft: true });
        expect(store.get(isThreadListViewAtom)).toBe(true);
        expect(store.get(historyKindAtom)).toBe('chats');
    });

    it('draws another chat with its state and the button that opens it, in front or fanned out behind', () => {
        const waiting = other('a', 'needs-input');
        mocks.card = null;
        mocks.others = [waiting, other('b')];
        render();
        const [front] = cards();
        expect(front.getAttribute('aria-label')).toBe('Open chat: Chat a');
        expect(front.hasAttribute('data-run-status-shown')).toBe(false);
        expect(front.querySelector('.beaver-run-status-popup__detail')?.textContent).toBe('Waiting for your approval');
        act(() => button('Review in chat')!.click());
        act(() => front.click());
        expect(waiting.card.onOpen).toHaveBeenCalledTimes(2);

        mocks.others = [other('b'), waiting];
        render();
        act(() => toggle()!.click());
        expect(titles()).toEqual(['Chat a', 'Chat b']);
        expect(cards()[0].querySelector('.beaver-run-status-popup__footer')?.textContent).toBe('Review in chat');
        // A chat that is responding needs nothing, and has no button.
        expect(cards()[1].querySelector('.beaver-run-status-popup__footer')).toBeNull();
    });

    it('marks the card of the chat the sidebar shows', () => {
        mocks.others = [other('a')];
        render();
        expect(cards()[0].hasAttribute('data-run-status-shown')).toBe(true);
    });

    it('keeps its order while the pointer is over it, new cards joining behind in turn, and catches up once it leaves', async () => {
        const shown = { id: 'shown', card: mocks.card, key: 100, group: 'needs-input', shown: true };
        const a = other('a', 'needs-input');
        const b = other('b');
        const c = other('c');
        mocks.stack = [shown, b];
        render();
        const popup = container.querySelector<HTMLElement>('.beaver-run-status-popup')!;
        act(() => { popup.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
        // A chat that starts needing the user would come to the front.
        mocks.stack = [a, shown, b];
        render();
        expect(titles()).toEqual(['Test']);
        // A later, newer arrival still joins behind the earlier one.
        mocks.stack = [c, a, shown, b];
        render();
        act(() => toggle()!.click());
        expect(titles()).toEqual(['Chat c', 'Chat a', 'Chat b', 'Test']);

        act(() => { popup.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
        // Focus is still on the control that folds the stack.
        expect(titles()).toEqual(['Chat c', 'Chat a', 'Chat b', 'Test']);
        act(() => { (document.activeElement as HTMLElement).blur(); });
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
        expect(titles()).toEqual(['Chat b', 'Test', 'Chat a', 'Chat c']);
    });

    it('keeps its order as the keyboard folds it: focus moves to the toggle, not out of the popup, with or without focus events', () => {
        const shown = { id: 'shown', card: mocks.card, key: 100, group: 'needs-input', shown: true };
        mocks.stack = [shown, other('b')];
        render();
        act(() => toggle()!.focus());
        act(() => toggle()!.click());
        // A newer chat arrives while focus is inside: it joins behind.
        mocks.stack = [other('a', 'needs-input'), shown, other('b')];
        render();
        const popup = container.querySelector<HTMLElement>('.beaver-run-status-popup')!;
        // A window that is not in front moves focus without focus events.
        const silence = (event: Event) => event.stopPropagation();
        document.addEventListener('focusin', silence, true);
        act(() => { popup.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
        document.removeEventListener('focusin', silence, true);
        expect(document.activeElement).toBe(toggle());
        expect(titles()).toEqual(['Test']);
    });

    it('catches up at once when a card closed from the keyboard took the focus with it', () => {
        const a = other('a');
        const b = other('b', 'needs-input');
        const shown = { id: 'shown', card: mocks.card, key: 100, group: 'needs-input', shown: true };
        mocks.stack = [a, shown];
        render();
        act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!.focus());
        // The card closes; its focused button goes without a blur, and the pointer is not over the popup.
        mocks.stack = [b, shown];
        render();
        expect(titles()).toEqual(['Chat b']);
    });

    it('catches up once the pointer leaves after the focused close button went with its card', async () => {
        const a = other('a');
        const b = other('b', 'needs-input');
        const shown = { id: 'shown', card: mocks.card, key: 100, group: 'needs-input', shown: true };
        mocks.stack = [a, shown];
        render();
        const popup = container.querySelector<HTMLElement>('.beaver-run-status-popup')!;
        act(() => { popup.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
        // The front card's close button: chat a's.
        const close = container.querySelector<HTMLButtonElement>('[aria-label="Close"]')!;
        act(() => close.focus());
        // The card closes; its focused button goes without a blur.
        mocks.stack = [b, shown];
        render();
        expect(titles()).toEqual(['Test']);
        act(() => { popup.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
        expect(titles()).toEqual(['Chat b']);
    });
});
