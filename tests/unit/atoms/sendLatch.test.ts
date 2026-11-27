/**
 * A run's request leaves only while the run is still wanted.
 *
 * Every path that sends a prompt (a message, Retry, an edited message, a
 * continuation, an automatic retry or resume) sets its run up and then awaits
 * before the request goes out: the search-index state is read, and connecting
 * waits for the server to be ready. A Stop, a library leaving the searchable
 * scope or another account signing in during any of those waits leaves
 * nothing on its way to the server: the request is withdrawn, and the run is
 * not left going.
 *
 * The transport is a stand-in that sends the request at "ready" exactly as the
 * real one does: only when `shouldSendRequest` says so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../helpers/localRunSession';

const { connectMock, truncateMock, historyMock } = vi.hoisted(() => ({
    connectMock: vi.fn(),
    truncateMock: vi.fn(),
    historyMock: vi.fn(),
}));
vi.mock('../../../src/services/searchIndexState', () => ({ getSearchIndexState: vi.fn() }));
import { getSearchIndexState } from '../../../src/services/searchIndexState';
vi.mock('@beaver/agent-core/transport/agentService', () => ({
    agentRunService: {
        getThreadRuns: historyMock,
        getThreadActivity: async (threadId: string) => {
            const history = await historyMock(threadId, false);
            return { tail_run_id: history.tail_run_id, activity: history.activity };
        },
    },
    agentService: { connect: connectMock, close: vi.fn(), cancel: vi.fn().mockResolvedValue(undefined), cancelHandoff: () => null, isReattaching: () => false },
    AgentConnectionError: class AgentConnectionError extends Error {},
}));
vi.mock('@beaver/agent-core/transport/threadService', () => ({
    threadService: { truncateThread: truncateMock, getThread: vi.fn().mockResolvedValue({ id: 'thread-1', name: 'Test thread' }) },
}));
vi.mock('@beaver/agent-core/run-state/loadThreadRuns', () => ({ loadThreadRuns: vi.fn().mockResolvedValue({ runs: [], citations: [], agentActions: [] }) }));
vi.mock('@beaver/agent-core/transport/clientIdentity', () => ({
    resolveClientIdentity: vi.fn(() => ({ frontendVersion: '0.0.0-test', clientType: 'zotero-plugin', clientFeatures: [], zoteroInstance: {} })),
}));
vi.mock('../../../react/atoms/applicationState', () => ({ getApplicationStateProvider: vi.fn(() => async () => ({})) }));
vi.mock('../../../src/services/systemNotifications', () => ({ notifyRunComplete: vi.fn(), notifyUserQuestion: vi.fn() }));
vi.mock('@beaver/agent-core/transport/clients/diagnosticsService', () => ({ reportConnectionFailure: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: { getSession: vi.fn(), refreshSession: vi.fn() } } }));
vi.mock('../../../src/beaver-extract', () => ({ prewarmMuPDFWorker: vi.fn() }));
vi.mock('../../../react/utils/annotationUtils', () => ({ BeaverTemporaryAnnotations: { cleanupAll: vi.fn().mockResolvedValue(undefined) } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import type { AgentRun } from '@beaver/agent-core/agents/types';
import { isRunActive } from '@beaver/agent-core/agents/types';
import type { WSCallbacks } from '@beaver/agent-core/protocol/agentProtocol';
import { setCredentialAdapter } from '@beaver/agent-core/transport/credentials';
import { activeRunAtom, currentThreadIdAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { store } from '../../../react/store';
import {
    autoResumeErroredRunAtom,
    autoRetryErroredRunAtom,
    closeWSConnectionAtom,
    isWSChatPendingAtom,
    regenerateFromRunAtom,
    regenerateWithEditedPromptAtom,
    resumeFromRunAtom,
    retryPendingRunIdAtom,
    sendWSMessageAtom,
    wsErrorAtom,
} from '../../../react/atoms/agentRunAtoms';
import { selectedModelAtom } from '../../../react/atoms/models';
import { sessionAtom } from '../../../react/atoms/auth';
import { popupMessagesAtom } from '../../../react/atoms/ui';
import { threadAdmissionAtom, threadConflictAtom } from '../../../src/services/agentRuns/threadAdmission';
import { releaseWriter } from '../../../src/services/agentRuns/threadWriter';
import { getRunSession } from '../../../src/services/agentRuns/runSession';
import { chatStore } from '../../helpers/runSession';

function makeRun(id: string, overrides: Partial<AgentRun> = {}): AgentRun {
    return {
        id,
        user_id: 'user-1',
        thread_id: 'thread-1',
        agent_name: 'beaver',
        user_prompt: { content: `prompt for ${id}` },
        status: 'completed',
        model_messages: [],
        created_at: new Date().toISOString(),
        consent_to_share: false,
        model_name: 'test-model',
        ...overrides,
    } as AgentRun;
}

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
}

/** Each path that sends a prompt: its chat set up, and the command that sends it. */
const PATHS: Array<[string, () => Promise<unknown>]> = [
    ['a message', () => store.set(sendWSMessageAtom, 'hello')],
    ['Retry', () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        return store.set(regenerateFromRunAtom, { runId: 'b' });
    }],
    ['an edited message', () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        return store.set(regenerateWithEditedPromptAtom, { runId: 'b', editedPrompt: { content: 'rewritten' } as any });
    }],
    ['a continuation', () => {
        chatStore().set(threadRunsAtom, [makeRun('a')]);
        chatStore().set(activeRunAtom, makeRun('b', { status: 'error', error: { type: 'llm_error', message: 'x', is_resumable: true } as any }));
        return store.set(resumeFromRunAtom, 'b');
    }],
    ['an automatic retry', () => {
        chatStore().set(threadRunsAtom, [makeRun('a')]);
        chatStore().set(activeRunAtom, makeRun('local', { status: 'error' }));
        chatStore().set(threadAdmissionAtom, { threadId: 'thread-1', tailRunId: 'a', activity: { state: 'idle', run_id: null } });
        historyMock.mockResolvedValue({ runs: [makeRun('a')], tail_run_id: 'a', activity: { state: 'idle', run_id: null } });
        return store.set(autoRetryErroredRunAtom, 'local');
    }],
    ['an automatic resume', () => {
        chatStore().set(threadRunsAtom, [makeRun('a')]);
        chatStore().set(activeRunAtom, makeRun('b', { status: 'error' }));
        return store.set(autoResumeErroredRunAtom, 'b');
    }],
];

let generation = 1;

/** What can end a run while it awaits before its request leaves. */
const INTERRUPTIONS: Array<[string, () => unknown]> = [
    ['Stop', () => store.set(closeWSConnectionAtom)],
    ['a library leaving the searchable scope', () => { (Zotero as any).Beaver.libraryRevocations++; }],
    ['another account signing in', () => { generation++; }],
];

describe('a request leaves only while its run is still wanted', () => {
    let sent: any[];
    let ready: ReturnType<typeof deferred>;

    beforeEach(() => {
        vi.clearAllMocks();
        releaseWriter(getRunSession());
        delete (Zotero as any).Beaver?.presence;
        (Zotero as any).Beaver = { ...((Zotero as any).Beaver ?? {}), libraryRevocations: 0, libraryOperations: { run: vi.fn() } };
        generation = 1;
        setCredentialAdapter({ auth: {} as any, getGeneration: () => generation });
        sent = [];
        ready = deferred();
        // The server is ready once `ready` resolves; the request goes out then, if still wanted.
        connectMock.mockImplementation(async (request: any, callbacks: WSCallbacks) => {
            await ready.promise;
            if (callbacks.shouldSendRequest && callbacks.shouldSendRequest() !== true) return;
            sent.push(request);
        });
        vi.mocked(getSearchIndexState).mockReset();
        truncateMock.mockResolvedValue({ deleted_run_ids: ['b'], refused_run_ids: [], reason: null });
        historyMock.mockResolvedValue({ runs: [], tail_run_id: null, activity: { state: 'idle', run_id: null } });
        (globalThis as any).Zotero.Prompt = { confirm: vi.fn().mockReturnValue(2), BUTTON_TITLE_CANCEL: 'Cancel' };
        store.set(sessionAtom, { user: { id: 'user-1' } } as any);
        store.set(selectedModelAtom, { name: 'test-model', provider: 'test' } as any);
        chatStore().set(isWSChatPendingAtom, false);
        chatStore().set(wsErrorAtom, null);
        chatStore().set(currentThreadIdAtom, 'thread-1');
        chatStore().set(threadAdmissionAtom, { threadId: 'thread-1', tailRunId: null, activity: { state: 'idle', run_id: null } });
        chatStore().set(threadConflictAtom, null);
        chatStore().set(activeRunAtom, null);
        chatStore().set(threadRunsAtom, []);
        chatStore().set(retryPendingRunIdAtom, null);
        store.set(popupMessagesAtom, []);
    });

    afterEach(() => setCredentialAdapter(undefined));

    /** Nothing reached the server, and nothing is left going in the chat. */
    function expectNothingSent() {
        expect(sent).toEqual([]);
        expect(chatStore().get(isWSChatPendingAtom)).toBe(false);
        expect(isRunActive(chatStore().get(activeRunAtom))).toBe(false);
    }

    it.each(PATHS)('sends %s once nothing interrupts it', async (_name, send) => {
        const going = send();
        await vi.waitFor(() => expect(connectMock).toHaveBeenCalled());
        ready.resolve();
        await going;
        expect(sent).toHaveLength(1);
    });

    describe.each(PATHS)('%s', (_path, send) => {
        it.each(INTERRUPTIONS)('sends nothing after %s while the search-index state is read', async (_name, interrupt) => {
            const read = deferred<undefined>();
            vi.mocked(getSearchIndexState).mockReturnValue(read.promise);
            const going = send();
            await vi.waitFor(() => expect(getSearchIndexState).toHaveBeenCalled());
            await interrupt();
            read.resolve(undefined);
            ready.resolve();
            await going;
            expectNothingSent();
        });

        it.each(INTERRUPTIONS)('sends nothing after %s while connecting, before the server is ready', async (_name, interrupt) => {
            const going = send();
            await vi.waitFor(() => expect(connectMock).toHaveBeenCalled());
            await interrupt();
            ready.resolve();
            await going;
            expectNothingSent();
        });
    });
});
