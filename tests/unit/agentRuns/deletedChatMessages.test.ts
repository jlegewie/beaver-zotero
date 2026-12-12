/**
 * A message whose chat turns out to be deleted is not sent and is not lost:
 * in whatever state it is (on its way, its run installed, on a failed run's
 * card, kept for the chat), however the deletion is found (another request
 * about the chat, a delete in this Zotero, the message's own operation), and
 * wherever the window that sent it is, it ends up kept once for a new chat.
 * The real repository, presence service and registry take part.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ getThread: vi.fn(), deleteThread: vi.fn(), truncateThread: vi.fn() }));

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
import { ApiError } from '@beaver/agent-core/types/apiErrors';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import type { SessionPort } from '../../../src/services/agentRuns/sessionPort';
import type { RunViewer } from '../../../src/services/agentRuns/runViewer';
import { ThreadRepository } from '../../../src/services/threads/threadRepository';
import { ThreadPresence } from '../../../src/services/threads/threadPresence';
import { fakeViewer } from '../../helpers/runViewer';

const THREAD = 'deleted-chat';
const CONTENT = 'Summarize the methods';
const draft = { content: CONTENT, pills: [], items: [], automaticItemKeys: [], collections: [], automaticCollections: [], views: [], files: [], fileKeys: [], readerAction: null };
const streaming = (id: string, status = 'in_progress') => ({ id, status, model_messages: [], user_prompt: { content: CONTENT } }) as unknown as AgentRun;
const flush = async () => {
    for (let i = 0; i < 8; i++) await Promise.resolve();
};

interface Ctx {
    runs: InstanceAgentRuns;
    repo: ThreadRepository;
    /** The port of the chat's session the sender holds. */
    port: SessionPort;
    session: any;
    token: string | null;
}

/** The message's state when its chat turns out to be deleted. */
const states: Array<[string, (ctx: Ctx) => void]> = [
    ['on its way, before its run is installed', (ctx) => {
        ctx.token = ctx.port.beginSend(draft);
    }],
    ['installed, not yet admitted', (ctx) => {
        ctx.token = ctx.port.beginSend(draft);
        ctx.port.set('activeRun', streaming('run-1'));
        ctx.session.hooks.messages.installed(ctx.token, 'run-1');
    }],
    ['on a failed run\'s card', (ctx) => {
        ctx.token = ctx.port.beginSend(draft);
        ctx.port.set('activeRun', streaming('run-1'));
        ctx.session.hooks.messages.installed(ctx.token, 'run-1');
        ctx.port.set('activeRun', streaming('run-1', 'error'));
    }],
    ['kept for the chat', (ctx) => {
        ctx.port.keepUnsentMessage(draft, null, { silent: true });
    }],
];

/** How the deletion is found, and whether the chat ends up deleted. */
const discoveries: Array<[string, boolean, boolean, (ctx: Ctx) => Promise<unknown>]> = [
    ['a request about it (opening it, a rename, a pin) answered 404', false, true, async (ctx) => ctx.repo.markThreadDeleted(THREAD)],
    ['a delete in this Zotero, from any window, succeeded', true, true, async (ctx) => ctx.repo.deleteThread(THREAD, 'window-2', 0)],
    ['a delete in this Zotero, from any window, failed', true, false, async (ctx) => {
        api.deleteThread.mockRejectedValueOnce(new Error('offline'));
        return ctx.repo.deleteThread(THREAD, 'window-2', 0).catch(() => undefined);
    }],
    ['an operation of its session (a send, Retry, an edit) found it gone', false, true, async (ctx) => {
        ctx.session.chatGoneOnServer = { threadId: THREAD, generation: ctx.repo.stamp().generation, error: new ApiError(404, 'Not Found', 'Thread not found') };
        ctx.session.hooks?.lifecycleChanged();
    }],
];

/** Where the window that sent it is when the deletion is found. */
const senders: Array<[string, 'shows' | 'elsewhere' | 'closed']> = [
    ['shows the chat', 'shows'],
    ['shows another chat, while another window shows the deleted one', 'elsewhere'],
    ['has closed', 'closed'],
];

const cells = states.flatMap(([state, enter]) => discoveries.flatMap(([discovery, deletedHere, deleted, find]) =>
    senders.map(([sender, where]) => [state, discovery, sender, enter, deletedHere, deleted, find, where] as const)));

describe('a message whose chat turns out to be deleted', () => {
    let runs: InstanceAgentRuns;
    let repo: ThreadRepository;
    let presence: ThreadPresence;
    let sender: RunViewer;
    let other: RunViewer;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
        vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
        repo = new ThreadRepository();
        presence = new ThreadPresence();
        runs = new InstanceAgentRuns({ unseenStorage: { read: () => '', write: () => {} } });
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            threads: repo,
            presence,
            agentRuns: runs,
            account: { getGeneration: () => 0, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) },
            mutations: { cancelOwner: vi.fn() },
            syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
            tableFills: { getJob: () => null, stopForChat: vi.fn(() => 0) },
            runtime: { publish: vi.fn(), subscribe: () => () => {} },
        };
        repo.upsertThreads({
            threads: [{ id: THREAD, name: 'Methods review', createdAt: '2026-09-01', updatedAt: '2026-09-02', isPinned: false } as any],
            stamp: repo.stamp(),
        });
        sender = fakeViewer();
        other = fakeViewer();
        runs.attachWindow('window-1', sender);
        runs.attachWindow('window-2', other);
    });
    afterEach(() => vi.restoreAllMocks());

    it.each(cells)('%s, when %s, and its window %s: kept once for a new chat, its window told, nothing sent', async (_state, _discovery, _sender, enter, deletedHere, deleted, find, where) => {
        const port = runs.open('window-1', THREAD);
        const ctx: Ctx = { runs, repo, port, session: (runs as any).sessions.get(port.sessionId).session, token: null };
        enter(ctx);
        await flush();
        if (where === 'elsewhere') {
            runs.open('window-2', THREAD);
            runs.open('window-1', 'another-chat');
        }
        // Something else keeps the session going meanwhile (its operation, a fill).
        if (where === 'closed') {
            runs.acquire('operation', THREAD);
            runs.detachWindow('window-1');
        }
        await flush();

        await find(ctx);
        await flush();

        // Exactly one place: the new chat's message box of the sender, or
        // of the next window that starts a new chat.
        expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: where === 'closed' ? null : 'window-1', content: CONTENT, items: 0 }]);
        expect(runs.listMessagesOnCards()).toEqual([]);
        expect(presence.isDeleted(THREAD)).toBe(deleted);
        // Nothing of it goes on its way any more.
        if (ctx.token) expect(port.sendGoesOn(ctx.token)).toBe(false);
        // Its window, while open, is told where the message is (a window that
        // moves to a new chat takes it there, which closes the notice).
        const told = (sender.messageNotSent as ReturnType<typeof vi.fn>).mock.calls.filter(([notice]) => notice.deletedChat);
        expect(told).toEqual(where === 'closed' ? [] : [[expect.objectContaining({ threadId: null, deletedChat: { threadId: THREAD, name: 'Methods review', deletedHere, unconfirmed: deletedHere } })]]);
        expect(other.messageNotSent).not.toHaveBeenCalled();
        // The window's send ending after it, in whatever window state, is not
        // given back to the box, and adds nothing.
        if (ctx.token) expect(port.sendNotInstalled(ctx.token, true).inMessageBox).toBe(false);
        expect(runs.listUnsentMessages()).toHaveLength(1);
    });

    it('goes to a new chat when the sending window gives it back before the found deletion is reported', async () => {
        const port = runs.open('window-1', THREAD);
        const session = (runs as any).sessions.get(port.sessionId).session;
        const token = port.beginSend(draft)!;
        // The send's admission read found the chat gone; the report waits until the session unwound.
        session.chatGoneOnServer = { threadId: THREAD, generation: repo.stamp().generation, error: new ApiError(404, 'Not Found', 'Thread not found') };
        // Not the box's again, though the window shows the chat.
        expect(port.sendNotInstalled(token, true).inMessageBox).toBe(false);
        expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: 'window-1', content: CONTENT, items: 0 }]);
        session.hooks?.lifecycleChanged();
        await flush();
        expect(presence.isDeleted(THREAD)).toBe(true);
        expect(runs.listUnsentMessages()).toHaveLength(1);
    });

    it('goes to a new chat when it comes back only after the chat was deleted', async () => {
        const port = runs.open('window-1', THREAD);
        runs.open('window-1', 'another-chat');
        repo.markThreadDeleted(THREAD);
        port.keepUnsentMessage(draft, 'This chat is busy');
        expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: 'window-1', content: CONTENT, items: 0 }]);
        expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: null, deletedChat: { threadId: THREAD, name: null, deletedHere: null, unconfirmed: false } }));
    });

    it('a send refused while its chat is being deleted here goes to a new chat, not back to the box', async () => {
        let settle!: () => void;
        api.deleteThread.mockImplementationOnce(() => new Promise<void>((resolve) => { settle = resolve; }));
        const port = runs.open('window-1', THREAD);
        const deleting = repo.deleteThread(THREAD, 'window-2', 0);
        await vi.waitFor(() => expect(api.deleteThread).toHaveBeenCalled());
        // Sent while the delete is out: refused ("This chat is busy"), and not the box's again.
        const token = port.beginSend(draft)!;
        await port.withThreadWriter(async () => undefined, { sendToken: token });
        expect(port.sendNotInstalled(token, true)).toEqual({ inMessageBox: false, refused: true });
        expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: 'window-1', content: CONTENT, items: 0 }]);
        settle();
        await deleting;
        expect(runs.listUnsentMessages()).toHaveLength(1);
    });

    it.each([
        ['found deleted on the server', async () => { repo.markThreadDeleted(THREAD); }, false],
        ['deleted in this Zotero, the delete failing', async () => {
            api.deleteThread.mockRejectedValueOnce(new Error('offline'));
            await repo.deleteThread(THREAD, 'window-2', 0).catch(() => undefined);
        }, true],
    ] as Array<[string, () => Promise<void>, boolean]>)('a message whose saved-run lookup is out when its chat is %s goes to a new chat once the server answers', async (_how, giveUp, deletedHere) => {
        let answer!: (history: unknown) => void;
        vi.spyOn(agentRunService, 'getThreadRuns').mockImplementation(() => new Promise((resolve) => { answer = resolve; }) as never);
        const port = runs.open('window-1', THREAD);
        const ctx: Ctx = { runs, repo, port, session: (runs as any).sessions.get(port.sessionId).session, token: null };
        states.find(([state]) => state === 'on a failed run\'s card')![1](ctx);
        await flush();
        // Its window leaves: the session ends without its card, and asks the server about the run.
        runs.open('window-1', 'another-chat');
        await flush();
        expect(runs.listMessagesOnCards()).toEqual([]);
        expect(runs.listUnsentMessages()).toEqual([]);

        await giveUp();
        await flush();
        expect(runs.listUnsentMessages()).toEqual([]);
        answer({ runs: [], tail_run_id: null, activity: { state: 'idle', run_id: null } });
        await flush();
        expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: 'window-1', content: CONTENT, items: 0 }]);
        expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: null, deletedChat: { threadId: THREAD, name: 'Methods review', deletedHere, unconfirmed: deletedHere } }));
    });

    describe.each([
        ['found deleted on the server', async () => repo.markThreadDeleted(THREAD)],
        ['deleted in this Zotero, the delete failing', async () => {
            api.deleteThread.mockRejectedValueOnce(new Error('offline'));
            await repo.deleteThread(THREAD, 'window-2', 0).catch(() => undefined);
        }],
    ] as Array<[string, () => Promise<void>]>)('when its chat is %s, nothing of the message stays in the chat', (_how, giveUp) => {

        it('a failed run\'s card leaves the chat with its message, so no Retry of it remains', async () => {
            const port = runs.open('window-1', THREAD);
            const ctx: Ctx = { runs, repo, port, session: (runs as any).sessions.get(port.sessionId).session, token: null };
            states.find(([state]) => state === 'on a failed run\'s card')![1](ctx);
            await flush();
            expect(port.get('activeRun')).toMatchObject({ id: 'run-1', status: 'error' });
            await giveUp();
            await flush();
            expect(port.get('activeRun')).toBeNull();
            expect((port.get('threadRuns') as AgentRun[]).map((run) => run.id)).not.toContain('run-1');
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(runs.listUnsentMessages()).toHaveLength(1);
        });

        it('an edit still being built is not sent after all, and is not the editor\'s again', async () => {
            const port = runs.open('window-1', THREAD);
            port.set('threadRuns', [{ ...streaming('run-0', 'completed'), thread_id: THREAD }]);
            const token = port.beginEdit({ content: CONTENT })!;
            await giveUp();
            await flush();
            const outcome = await port.set('regenerateWithEditedPrompt', { runId: 'run-0', editedPrompt: { content: CONTENT }, editToken: token });
            expect(outcome).toBe('refused');
            expect(api.truncateThread).not.toHaveBeenCalled();
            // The window clears its stash and does not reopen the editor.
            expect(port.sendNotInstalled(token, true, { silent: true }).inMessageBox).toBe(false);
            expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: 'window-1', content: CONTENT, items: 0 }]);
        });
    });

    it('an edited message whose retry is committing when a delete here starts and fails is not sent by itself, and stays kept for a new chat', async () => {
        const connect = vi.spyOn(AgentService.prototype, 'connect');
        const port = runs.open('window-1', THREAD);
        const session = (runs as any).sessions.get(port.sessionId).session;
        port.set('threadRuns', [{ ...streaming('run-0', 'completed'), thread_id: THREAD }]);
        const token = port.beginEdit({ content: CONTENT })!;
        // The retry is committing its removal: Stop is held until it settles.
        port.set('retryPendingRunId', 'run-0');
        session.retryCommit = { runId: 'run-0', stopRequested: false };
        api.deleteThread.mockRejectedValueOnce(new Error('offline'));
        const deleting = repo.deleteThread(THREAD, 'window-2', 0).catch(() => undefined);
        await flush();
        session.retryCommit = null;
        port.set('retryPendingRunId', null);
        session.hooks?.lifecycleChanged();
        await deleting;
        await flush();

        // Whatever the old chat shows now, nothing of it went out by itself.
        expect(connect).not.toHaveBeenCalled();
        expect(port.sendGoesOn(token)).toBe(false);
        expect(presence.isDeleted(THREAD)).toBe(false);
        expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: 'window-1', content: CONTENT, items: 0 }]);
    });
});
