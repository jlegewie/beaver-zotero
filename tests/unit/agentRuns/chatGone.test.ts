/**
 * A chat found gone on the server, by any request about it, in any state its
 * session is in: the instance keeps nothing of it, and nothing throws. The
 * deletion path is the repository's (`markThreadDeleted`) and the registry's
 * (`chatDeleted`), with the real presence service.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
    getThread: vi.fn(),
    renameThread: vi.fn(),
    starThread: vi.fn(),
    unstarThread: vi.fn(),
    truncateThread: vi.fn(),
}));

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/zoteroDataProvider', () => ({ createZoteroDataProvider: () => ({}) }));
vi.mock('../../../src/services/deferredToolPolicy', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    loadPreferences: () => ({ groupPreferences: {}, toolToGroup: {} }),
}));
vi.mock('../../../src/services/systemNotifications', () => ({
    notifyApprovalRequest: vi.fn(), notifyBatchApproval: vi.fn(), notifyCreditConfirmation: vi.fn(), notifyRunComplete: vi.fn(), notifyUserQuestion: vi.fn(),
}));
vi.mock('@beaver/agent-core/transport/clientIdentity', () => ({
    resolveClientIdentity: () => ({ frontendVersion: '0.0.0-test', clientType: 'zotero-plugin', clientFeatures: [], zoteroInstance: {} }),
}));
vi.mock('@beaver/agent-core/transport/threadService', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    threadService: api,
}));

import { AgentService, agentRunService } from '@beaver/agent-core/transport/agentService';
import { currentWriter } from '../../../src/services/agentRuns/threadWriter';
import { createWSCallbacks } from '../../../src/services/agentRuns/runEngine';
import { fakeViewer } from '../../helpers/runViewer';
import type { RunViewer } from '../../../src/services/agentRuns/runViewer';
import { ApiError } from '@beaver/agent-core/types/apiErrors';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import type { SessionPort } from '../../../src/services/agentRuns/sessionPort';
import { ThreadRepository } from '../../../src/services/threads/threadRepository';
import { ThreadPresence } from '../../../src/services/threads/threadPresence';

const THREAD = 't';
const streaming = (id = 'run-1') => ({ id, status: 'in_progress', model_messages: [] }) as unknown as AgentRun;
const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
};
const draft = { content: 'kept', pills: [], items: [], automaticItemKeys: [], collections: [], automaticCollections: [], views: [], files: [], fileKeys: [], readerAction: null };

/** A state a chat's session can be in when the server reports the chat gone; returns how it settles. */
type SessionState = (port: SessionPort, session: any) => () => void;

const states: Array<[string, SessionState]> = [
    ['idle', () => () => {}],
    ['responding', (port) => {
        port.set('activeRun', streaming());
        return () => {};
    }],
    ['waiting on a card', (port) => {
        port.set('activeRun', streaming());
        port.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
        return () => {};
    }],
    ['waiting on a fill', (port) => {
        port.set('jobWait', { threadId: THREAD, runId: 'run-1', toolCallId: 'call-1', jobId: 'job-1' });
        return () => {};
    }],
    ['committing a retry', (port, session) => {
        port.set('retryPendingRunId', 'run-1');
        session.retryCommit = { runId: 'run-1', stopRequested: false };
        return () => {
            session.retryCommit = null;
            port.set('retryPendingRunId', null);
            session.lifecycleListener?.();
        };
    }],
    ['stopping', (port, session) => {
        port.set('activeRun', { ...streaming(), status: 'canceled' });
        session.lastStopAt = Date.now();
        session.connectLoopsInFlight = 1;
        return () => {
            session.connectLoopsInFlight = 0;
            session.lifecycleListener?.();
        };
    }],
];

const gone = () => new ApiError(404, 'Not Found', 'Thread not found');

/** A request about the chat that learns the server no longer has it. */
const requests: Array<[string, (repo: ThreadRepository) => Promise<unknown>]> = [
    ['its history load', async (repo) => repo.markThreadDeleted(THREAD)],
    ['its metadata read', async (repo) => repo.getThread(THREAD)],
    ['a rename', async (repo) => repo.renameThread(THREAD, 'new name')],
    ['a pin', async (repo) => repo.setThreadPinned({ threadId: THREAD, pinned: true })],
    ['a retry\'s truncation', async (repo) => repo.recordNotFound(THREAD, repo.stamp().generation, gone())],
];

describe('a chat found gone on the server', () => {
    let runs: InstanceAgentRuns;
    let repo: ThreadRepository;
    let presence: ThreadPresence;
    let unseen: string;
    let fill: { state: string };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
        vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
        api.getThread.mockRejectedValue(gone());
        api.renameThread.mockRejectedValue(gone());
        api.starThread.mockRejectedValue(gone());
        fill = { state: 'running' };
        repo = new ThreadRepository();
        presence = new ThreadPresence();
        unseen = '';
        runs = new InstanceAgentRuns({ unseenStorage: { read: () => unseen, write: (value) => { unseen = value; } } });
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            threads: repo,
            presence,
            agentRuns: runs,
            account: { getGeneration: () => 0, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) },
            mutations: { cancelOwner: vi.fn() },
            syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
            tableFills: { getJob: () => fill, stopForChat: vi.fn(() => { fill = { state: 'done' }; return 1; }) },
            runtime: { publish: vi.fn(), subscribe: () => () => {} },
        };
        repo.upsertThreads({
            threads: [{ id: THREAD, name: 'old', createdAt: '2026-09-01', updatedAt: '2026-09-02', isPinned: false } as any],
            stamp: repo.stamp(),
        });
    });
    afterEach(() => vi.restoreAllMocks());

    describe.each(requests)('by %s', (_request, request) => {
        it.each(states)('drops everything of it but its message, which a new chat gets, while its session is %s', async (_state, enter) => {
            const forgetResults = vi.spyOn(runs.unrecorded, 'forgetChat');
            const port = runs.acquire('window-1', THREAD);
            const session = (runs as any).sessions.get(port.sessionId).session;
            port.keepUnsentMessage(draft, null);
            const settle = enter(port, session);
            await flush();

            await request(repo).catch(() => {});
            await flush();
            runs.release('window-1', port.sessionId);
            settle();
            await flush();

            expect(presence.isDeleted(THREAD)).toBe(true);
            expect(repo.getSnapshot().entities.has(THREAD)).toBe(false);
            expect(runs.list()).toEqual([]);
            expect(runs.activitySnapshot().entries).toEqual([]);
            // The message kept for it is kept for a new chat instead: its
            // window had none open, so the next new chat in any window takes it.
            expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: null, content: 'kept', items: 0 }]);
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(forgetResults).toHaveBeenCalledWith(THREAD);
            expect(runs.listUnseen()).toEqual({});
            expect(unseen).toBe('');
        });
    });

    describe('by the run socket answering "chat not found"', () => {
        /** A message the window sent into the chat, installed and on its way to the server. */
        function sendInto(port: SessionPort, session: any, content: string, runId: string) {
            const token = port.beginSend({ ...draft, content })!;
            port.set('activeRun', streaming(runId));
            (runs as any).sends.get(token).runId = runId;
            session.pendingMessage = { token, runId };
            runs.release(token, port.sessionId);
        }

        const answers: Array<[string, (port: SessionPort, session: any) => void]> = [
            ['a message the window sent', (port, session) => sendInto(port, session, 'typed', 'run-2')],
            ['an automatic resume', (port) => port.set('activeRun', streaming('run-2'))],
        ];

        it.each(answers)('takes the chat down the deletion path, not the conflict view, for %s', async (_case, start) => {
            const sender = fakeViewer();
            runs.attachWindow('window-1', sender);
            const port = runs.open('window-1', THREAD);
            const session = (runs as any).sessions.get(port.sessionId).session;
            start(port, session);

            await port.withThreadWriter(async () => {
                createWSCallbacks(session.store.set, undefined, undefined, session)
                    .onError({ type: 'thread_not_found', message: 'This chat is no longer available.', run_id: 'run-2', try_auto_resume: true } as any);
            });
            await flush();

            expect(port.get('threadConflict')).toBeNull();
            expect(port.get('scheduledAutoResumeRunIds').size).toBe(0);
            expect(presence.isDeleted(THREAD)).toBe(true);
            expect(repo.getSnapshot().entities.has(THREAD)).toBe(false);
            expect(runs.listMessagesOnCards()).toEqual([]);
            if (_case === 'a message the window sent') {
                // Kept for a new chat, and its window told so.
                expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: null, content: 'typed' })]);
                expect(sender.messageNotSent).toHaveBeenCalledWith(expect.objectContaining({ deletedChat: { name: 'old', deletedHere: false } }));
            }
        });
    });

    describe('by a retry or a message, reported once the session has unwound', () => {
        const turn = (id: string, status: string) => ({ id, status, thread_id: THREAD, model_messages: [], user_prompt: { content: `ask ${id}` } }) as unknown as AgentRun;
        /** A window that shows the chat and pressed the button: undo confirmed with nothing to undo. */
        function viewer(): RunViewer {
            const methods: Record<string, unknown> = {
                getUserId: () => 'user-1',
                getModel: () => ({ id: 'model-1', name: 'model-1', provider: 'test' }),
                agentActions: () => [],
                confirmUndo: () => 'skip',
                externalReferences: () => ({ externalRefs: {}, externalItemMapping: {} }),
                hostWindow: () => null,
                sidebarVisible: () => false,
                cleanupTemporaryAnnotations: async () => {},
            };
            return new Proxy({} as RunViewer, {
                get: (_target, name) => (typeof name === 'symbol' || name === 'then' ? undefined : (methods[name] ??= vi.fn())),
            });
        }
        const paths: Array<[string, string, (port: SessionPort) => Promise<unknown>]> = [
            ['Retry', 'completed', (port) => Promise.resolve(port.set('regenerateFromRun', { runId: 'run-1' }))],
            ['edit-and-retry', 'completed', (port) => Promise.resolve(port.set('regenerateWithEditedPrompt', { runId: 'run-1', editedPrompt: { content: 'edited' } }))],
            ['a message sent into it', 'completed', (port) => port.withThreadWriter(async () => undefined)],
            ['an automatic retry', 'error', (port) => {
                port.set('scheduledAutoResumeRunIds', new Set(['run-1']));
                return Promise.resolve(port.set('autoRetryErroredRun', 'run-1'));
            }],
        ];

        const reads: Array<[string, boolean]> = [['when its truncation answers 404', false], ['when its history comes back empty', true]];
        // A message truncates nothing: only its admission read can find the chat gone.
        const cases = paths.flatMap(([path, status, retry]) => reads.map(([read, empty]) => [path, read, status, retry, empty] as const))
            .filter(([path, , , , empty]) => empty || path !== 'a message sent into it');

        it.each(cases)('%s, %s', async (_path, _read, lastStatus, retry, emptyHistory) => {
            const history = { runs: [turn('run-0', 'completed'), turn('run-1', lastStatus)], agent_actions: [], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } };
            // The server reads a chat it no longer has as an empty one.
            const served = emptyHistory ? { runs: [], agent_actions: [], tail_run_id: null, activity: { state: 'idle', run_id: null } } : history;
            vi.spyOn(agentRunService, 'getThreadRuns').mockResolvedValue(served as any);
            vi.spyOn(agentRunService, 'getThreadActivity').mockResolvedValue({ tail_run_id: served.tail_run_id, activity: { state: 'idle', run_id: null } } as any);
            api.truncateThread.mockRejectedValue(gone());
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', THREAD);
            const session = (runs as any).sessions.get(port.sessionId).session;
            port.set('threadRuns', history.runs);
            port.set('threadAdmission', { threadId: THREAD, tailRunId: 'run-1', activity: { state: 'idle', run_id: null } });
            const heldAtReport: unknown[] = [];
            const record = repo.recordNotFound.bind(repo);
            vi.spyOn(repo, 'recordNotFound').mockImplementation((id, generation, error) => {
                heldAtReport.push({ writer: !!currentWriter(session), replacements: port.get('scheduledAutoResumeRunIds') });
                return record(id, generation, error);
            });

            await retry(port);
            await flush();
            runs.detachWindow('window-1');
            await flush();

            if (!emptyHistory) expect(api.truncateThread).toHaveBeenCalled();
            // Reported once, with nothing of the retry held any more.
            expect(heldAtReport).toEqual([{ writer: false, replacements: new Set() }]);
            expect(presence.isDeleted(THREAD)).toBe(true);
            expect(runs.list()).toEqual([]);
            expect(runs.activitySnapshot().entries).toEqual([]);
            expect(runs.listUnseen()).toEqual({});
        });
    });
});
