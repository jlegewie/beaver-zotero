// @vitest-environment jsdom

/**
 * The status popup's card of another chat with a run going: read from that
 * chat's session, it says what the run does or which decision it waits on,
 * and answers it in that chat, as the shown chat's card does.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    dismissPreview: vi.fn(async () => {}),
    shownPort: { sessionId: 'shown-session', set: vi.fn() },
    prefs: {} as Record<string, unknown>,
}));

vi.mock('../../../../src/utils/prefs', () => ({
    getPref: (key: string) => mocks.prefs[key],
    setPref: (key: string, value: unknown) => { mocks.prefs[key] = value; },
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../../../../react/runtime/windowRuntime', () => ({
    tryGetWindowRuntime: () => ({ id: 'window-1', hostWindow: undefined }),
}));
vi.mock('../../../../react/host/zotero/editNotePreviewLifecycle', () => ({
    dismissActiveEditNotePreview: mocks.dismissPreview,
}));
vi.mock('../../../../src/services/agentRuns/runSession', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getSessionPort: () => mocks.shownPort,
}));
vi.mock('../../../../react/utils/toolCallLabelEnrich', () => ({
    resolveToolCallLabelEnrich: vi.fn(async () => null),
}));
vi.mock('../../../../src/utils/libraryIdentity', () => ({
    resolveItemReference: vi.fn(async () => ({ status: 'not_found' })),
}));
vi.mock('../../../../src/utils/zoteroUtils', () => ({ shortItemTitle: vi.fn(async () => 'Smith 2014') }));

import type { AgentRun } from '@beaver/agent-core/agents/types';
import { sessionStateAtoms } from '../../../../src/services/agentRuns/sessionState';
import { useOtherChatCard } from '../../../../react/components/runStatusPopup/useOtherChatCard';
import type { BackgroundCard, RunStatusPopupCard } from '../../../../react/components/runStatusPopup/runStatusPopupModel';

function run(overrides: Partial<AgentRun> = {}): AgentRun {
    return {
        id: 'run-2',
        user_id: 'user-1',
        thread_id: 'thread-2',
        agent_name: 'beaver',
        user_prompt: { content: 'Find recent work on school choice', attachments: [] } as any,
        status: 'in_progress',
        model_messages: [],
        model_name: 'test',
        created_at: '2026-12-02T10:00:00.000Z',
        consent_to_share: false,
        ...overrides,
    };
}

const approval = (actionId: string) => ({
    actionId,
    toolcallId: `tc-${actionId}`,
    actionType: 'create_collection',
    actionData: { name: 'School choice' },
    currentValue: null,
});

/** Another chat's session as the registry hands it to the window: its state by name, and the commands it took. */
function otherSession() {
    const store = createStore();
    const atoms = new Map(sessionStateAtoms());
    const unsubscribes: Array<ReturnType<typeof vi.fn>> = [];
    let claimed = false;
    const port = {
        sessionId: 'other-session',
        get: (name: string) => store.get(atoms.get(name)!),
        sub: (name: string, listener: () => void) => {
            const unsubscribe = vi.fn(store.sub(atoms.get(name)!, listener));
            unsubscribes.push(unsubscribe);
            return unsubscribe;
        },
        set: vi.fn((name: string) => {
            if (name === 'beginApprovalVerdict') return claimed ? false : (claimed = true);
            if (name === 'releaseApprovalVerdict') return void (claimed = false);
            if (name === 'answerPendingApprovals') return 1;
            return undefined;
        }),
    };
    const change = (name: string, value: unknown) => act(() => { store.set(atoms.get(name)!, value); });
    return { port, change, unsubscribes };
}

const summary: BackgroundCard = {
    kind: 'background',
    runId: 'chat:other-session',
    threadName: 'School choice',
    state: 'needs-input',
    label: 'Waiting for your approval',
    onOpen: vi.fn(),
    onDismiss: vi.fn(),
};

let latest: RunStatusPopupCard | null = null;
const roots: { root: Root; container: HTMLDivElement }[] = [];
let session: ReturnType<typeof otherSession>;
let commandPort: ReturnType<typeof vi.fn>;
let stopChat: ReturnType<typeof vi.fn>;

function mount() {
    const Harness: React.FC = () => {
        latest = useOtherChatCard('other-session', 'thread-2', summary);
        return null;
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, container });
    act(() => {
        root.render(React.createElement(Provider, { store: createStore() }, React.createElement(Harness)));
    });
}

const settle = async () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    latest = null;
    session = otherSession();
    commandPort = vi.fn(() => session.port);
    stopChat = vi.fn(async () => true);
    (globalThis as any).Zotero.Beaver = { ...((globalThis as any).Zotero.Beaver ?? {}), agentRuns: { commandPort, stopChat } };
});

afterEach(() => {
    act(() => { roots.forEach(({ root }) => root.unmount()); });
    roots.forEach(({ container }) => container.remove());
    roots.length = 0;
});

describe('another chat\'s card', () => {
    it('asks the instance for the chat\'s session as this window\'s', () => {
        mount();
        expect(commandPort).toHaveBeenCalledExactlyOnceWith('window-1', 'other-session');
    });

    it('says what the chat\'s run is doing from its first paint, and follows it', () => {
        session.change('activeRun', run());
        session.change('currentThreadName', 'School choice');
        mount();
        expect(latest).toMatchObject({ kind: 'running', threadName: 'School choice', statusLine: 'Thinking' });

        session.change('pendingApprovals', new Map([['a1', approval('a1')]]));
        expect(latest).toMatchObject({ kind: 'approval', count: 1, approveLabel: 'Approve', rejectLabel: 'Reject' });
    });

    it('answers the chat\'s pending change in that chat, leaving the shown chat\'s note preview alone', async () => {
        session.change('activeRun', run());
        session.change('pendingApprovals', new Map([['a1', approval('a1')], ['a2', approval('a2')]]));
        mount();
        expect(latest).toMatchObject({ kind: 'approval', count: 2, approveLabel: 'Approve All' });

        act(() => { (latest as Extract<RunStatusPopupCard, { kind: 'approval' }>).onDecide(false); });
        await settle();
        expect(session.port.set.mock.calls).toEqual([
            ['beginApprovalVerdict'],
            ['answerPendingApprovals', { actionIds: ['a1', 'a2'], approved: false }],
            ['releaseApprovalVerdict'],
        ]);
        expect(mocks.dismissPreview).not.toHaveBeenCalled();
        expect(mocks.shownPort.set).not.toHaveBeenCalled();
    });

    it('answers the chat\'s question and credit confirmation in that chat', () => {
        session.change('activeRun', run());
        session.change('pendingQuestions', new Map([['tc-q', { questionId: 'q', toolcallId: 'tc-q', title: 'Scope', questions: [] }]]));
        mount();
        act(() => { (latest as Extract<RunStatusPopupCard, { kind: 'question' }>).onSubmit([]); });
        expect(session.port.set).toHaveBeenLastCalledWith('sendAskUserQuestionResponse', { questionId: 'q', toolcallId: 'tc-q', answers: [], cancelled: false });

        session.change('pendingQuestions', new Map());
        session.change('pendingCreditConfirmations', new Map([['c', {
            confirmationId: 'c', title: 'Continue?', message: 'More credits', approveLabel: 'Continue', declineLabel: 'Wrap up',
        }]]));
        act(() => { (latest as Extract<RunStatusPopupCard, { kind: 'credit' }>).onDecide(true); });
        expect(session.port.set).toHaveBeenLastCalledWith('sendCreditConfirmationResponse', { confirmationId: 'c', approved: true });
        expect(mocks.shownPort.set).not.toHaveBeenCalled();
    });

    it('says the chat waits on the user\'s review of a proposed table', () => {
        session.change('activeRun', run());
        session.change('pendingTableCards', new Map([['t', { card_id: 't', scope: 'create', title: 'Trials' }]]));
        mount();
        expect(latest).toMatchObject({ kind: 'table', label: 'Create Table · Trials' });

        session.change('pendingTableCards', new Map([['f', { card_id: 'f', scope: 'fill', title: '' }]]));
        expect(latest).toMatchObject({ kind: 'table', label: 'Fill Table' });
    });

    it('stops the chat through the instance from its batch card', () => {
        session.change('activeRun', run());
        session.change('pendingBatchApprovals', new Map([['b', { approvalId: 'b', runId: 'run-2', toolcallId: 'tc-b', batchId: 'b' }]]));
        mount();
        expect(latest).toMatchObject({ kind: 'batch' });
        act(() => { (latest as Extract<RunStatusPopupCard, { kind: 'batch' }>).onStop!(); });
        expect(stopChat).toHaveBeenCalledExactlyOnceWith('thread-2', 'run-2');
    });

    it('closes as its summary does', () => {
        session.change('activeRun', run());
        mount();
        latest!.onDismiss();
        expect(summary.onDismiss).toHaveBeenCalledOnce();
        latest!.onOpen();
        expect(summary.onOpen).toHaveBeenCalledOnce();
    });

    it('is its summary once the run is no longer live, or while the session cannot be reached', () => {
        session.change('activeRun', run());
        mount();
        session.change('activeRun', run({ status: 'completed' }));
        expect(latest).toBe(summary);

        commandPort.mockReturnValue(null);
        act(() => { roots.forEach(({ root }) => root.unmount()); });
        roots.length = 0;
        mount();
        expect(latest).toBe(summary);
    });

    it('stops following the chat\'s session once it is no longer drawn', () => {
        session.change('activeRun', run());
        mount();
        expect(session.unsubscribes.length).toBeGreaterThan(0);
        act(() => { roots.forEach(({ root }) => root.unmount()); });
        roots.length = 0;
        for (const unsubscribe of session.unsubscribes) expect(unsubscribe).toHaveBeenCalledOnce();
    });
});
