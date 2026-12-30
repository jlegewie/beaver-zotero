/**
 * A window that closes takes nothing of the instance's chats with it.
 *
 * Once a window has closed its realm stops running: an async function of its
 * never continues, and a promise of its never settles. The plugin realm waits
 * on none of a window's promises beyond the window's detach: a message the
 * window was preparing ends, and its chat is freed; a run the window started
 * goes on as the instance's, and its chat settles when it ends; what the
 * window held (an approval verdict, a chat it was loading) is released.
 *
 * A window's realm is modelled here by gating each of its awaits on the
 * window still being attached: after the detach, its continuation never runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/zoteroDataProvider', () => ({ createZoteroDataProvider: () => ({}) }));
vi.mock('../../../src/services/deferredToolPolicy', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    loadPreferences: () => ({ groupPreferences: {}, toolToGroup: {} }),
}));
vi.mock('../../../src/services/systemNotifications', () => ({
    notifyApprovalRequest: vi.fn(),
    notifyBatchApproval: vi.fn(),
    notifyCreditConfirmation: vi.fn(),
    notifyRunComplete: vi.fn(),
    notifyUserQuestion: vi.fn(),
}));
vi.mock('../../../src/services/searchIndexState', () => ({ getSearchIndexState: vi.fn(async () => undefined) }));
vi.mock('@beaver/agent-core/transport/clients/diagnosticsService', () => ({ reportConnectionFailure: vi.fn() }));
vi.mock('@beaver/agent-core/transport/clientIdentity', () => ({
    resolveClientIdentity: () => ({ frontendVersion: '0.0.0-test', clientType: 'zotero-plugin', clientFeatures: [], zoteroInstance: {} }),
}));

import { AgentService, agentRunService } from '@beaver/agent-core/transport/agentService';
import type { WSCallbacks } from '@beaver/agent-core/protocol/agentProtocol';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import { fakeViewer } from '../../helpers/runViewer';
import type { RunViewer } from '../../../src/services/agentRuns/runViewer';
import type { SessionPort, WriterScope } from '../../../src/services/agentRuns/sessionPort';
import { ThreadPresence } from '../../../src/services/threads/threadPresence';
import { installedMessage, messageRecords, messagesOnTheirWay } from '../../helpers/outgoingMessages';

/** A window's viewer whose methods are `vi.fn()`s, except those given. */
const viewer = fakeViewer;

const beaver = () => (globalThis as any).Zotero.Beaver;
const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
};
const draftOf = (content: string) => ({ content, pills: [], items: [], automaticItemKeys: [], collections: [], automaticCollections: [], views: [], files: [], readerAction: null });
const never = <T>() => new Promise<T>(() => {});

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

describe('a window that closes', () => {
    let runs: InstanceAgentRuns;
    /** The windows whose realm has stopped running. */
    let closed: Set<string>;
    /** The connect of the run a message starts: settles when the test says so. */
    let connect: ReturnType<typeof deferred> & { callbacks?: WSCallbacks };

    beforeEach(() => {
        vi.clearAllMocks();
        const presence = new ThreadPresence();
        (globalThis as any).Zotero.Beaver = {
            ...(beaver() ?? {}),
            searchableLibraryIds: [1],
            libraryScopeInitialized: true,
            libraryRevocations: 0,
            account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) },
            mutations: { cancelOwner: vi.fn() },
            syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
            presence,
            threads: { invalidateViews: vi.fn(), rememberNewChat: vi.fn(), setAwaitingInput: vi.fn(), touchThread: vi.fn(), patchThread: vi.fn() },
            runtime: { publish: vi.fn(), subscribe: () => () => {} },
        };
        let unseen = '';
        runs = new InstanceAgentRuns({ unseenStorage: { read: () => unseen, write: (value) => { unseen = value; } } });
        closed = new Set();
        connect = deferred();
        vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
        vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
        vi.spyOn(AgentService.prototype, 'connect').mockImplementation(async (_request: unknown, callbacks: WSCallbacks) => {
            connect.callbacks = callbacks;
            await connect.promise;
            // The server is ready: the request leaves only if still wanted.
            callbacks.shouldSendRequest?.();
        });
        // Nothing the server saved: a message that did not go is given back.
        vi.spyOn(agentRunService, 'getRun').mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
        vi.spyOn(agentRunService, 'getThreadRuns').mockResolvedValue({ runs: [], tail_run_id: null, activity: { state: 'idle', run_id: null } } as any);
        vi.spyOn(agentRunService, 'getThreadActivity').mockResolvedValue({ tail_run_id: null, activity: { state: 'idle', run_id: null } } as any);
    });

    afterEach(() => vi.restoreAllMocks());

    /** An await in the window's realm: it never continues once the window has closed. */
    const inWindow = <T>(promise: Promise<T>, windowId = 'window-1'): Promise<T> => {
        const alive = () => !closed.has(windowId);
        return promise.then((value) => (alive() ? value : never<T>()), (error) => (alive() ? Promise.reject(error) : never<T>()));
    };

    function closeWindow(windowId = 'window-1') {
        closed.add(windowId);
        runs.detachWindow(windowId);
    }

    /**
     * A message window 1 sends in `threadId` (null: a new chat), as its send
     * does: begin the send, prepare under the writer (`preparation`), start
     * the run. Resolves with what the plugin realm's writer call resolves to.
     */
    function send(port: SessionPort, threadId: string | null, preparation: Promise<void> = Promise.resolve(), windowId = 'window-1', content = 'Reply with OK.') {
        const token = port.beginSend(draftOf(content))!;
        const done = port.withThreadWriter(async (scope: WriterScope) => {
            scope.set('prepareForNewRun');
            scope.beginPending();
            await inWindow(preparation, windowId);
            await inWindow(scope.startMessageRun({
                prompt: { content }, threadId, userId: 'user-1', model: null, modelOptions: {}, sendToken: token,
            } as any, () => () => {}), windowId);
            return 'sent';
        }, { sendToken: token });
        return { token, done };
    }

    const sessionOf = (port: SessionPort) => (runs as any).sessions.get(port.sessionId)?.session;
    const ended = (port: SessionPort) => runs.portOf(port.sessionId) === null;

    describe('while its message is prepared', () => {
        it('before the preparation began (the chat\'s admission is still read): nothing is prepared, the chat is freed, the message is kept for it', async () => {
            runs.attachWindow('window-1', viewer());
            const admission = deferred<any>();
            vi.mocked(agentRunService.getThreadActivity).mockReturnValue(admission.promise);
            const port = runs.open('window-1', 'thread-1');
            const operation = vi.fn();
            const token = port.beginSend(draftOf('Reply with OK.'))!;
            const done = port.withThreadWriter(operation, { sendToken: token });
            await flush();
            expect(port.hasWriter()).toBe(true);
            closeWindow();
            admission.resolve({ tail_run_id: null, activity: { state: 'idle', run_id: null } });
            expect(await done).toBeUndefined();
            await flush();
            expect(operation).not.toHaveBeenCalled();
            expect(ended(port)).toBe(true);
            expect(runs.activitySnapshot().entries).toEqual([]);
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', windowId: null, content: 'Reply with OK.' })]);
        });

        it('during the window\'s preparation: the chat is freed at once, the message is kept for it, quietly', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const port = runs.open('window-1', 'thread-1');
            const { done } = send(port, 'thread-1', never());
            await flush();
            expect(port.isBusy()).toBe(true);
            closeWindow();
            expect(await done).toBeUndefined();
            await flush();
            expect(ended(port)).toBe(true);
            expect(runs.activitySnapshot().entries).toEqual([]);
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: 'Reply with OK.' })]);
            expect(sender.messageNotSent).not.toHaveBeenCalled();
        });

        it('a window that has closed starts no preparation', async () => {
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', null);
            closeWindow();
            const operation = vi.fn();
            expect(await port.withThreadWriter(operation)).toBeUndefined();
            expect(operation).not.toHaveBeenCalled();
            expect(port.hasWriter()).toBe(false);
        });
    });

    describe.each([
        ['a new chat', null],
        ['an existing chat', 'thread-1'],
    ])('once its message\'s run is installed, in %s', (_name, threadId) => {
        /** Window 1 sends, and closes while the run connects (installed, not admitted). */
        async function installedThenClosed() {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const port = runs.open('window-1', threadId);
            const { done } = send(port, threadId);
            await vi.waitFor(() => expect(connect.callbacks).toBeDefined());
            expect((port.get('activeRun') as AgentRun).status).toBe('in_progress');
            closeWindow();
            return { sender, port, done };
        }

        it('goes on as the instance\'s run: the server admits it, it ends, the chat is freed and marked, nothing is kept', async () => {
            const { port, done } = await installedThenClosed();
            connect.resolve();
            expect(await done).toBeUndefined();
            await flush();
            // Its run goes on, holding its slot.
            expect(port.isBusy()).toBe(true);
            expect(runs.activitySnapshot().entries).toEqual([expect.objectContaining({ working: true })]);
            connect.callbacks!.onThread?.(threadId ?? 'thread-new');
            connect.callbacks!.onDone();
            await flush();
            expect(ended(port)).toBe(true);
            expect(runs.activitySnapshot().entries).toEqual([]);
            expect(runs.listUnsentMessages()).toEqual([]);
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(runs.listUnseen()).toEqual({ [threadId ?? 'thread-new']: 'finished' });
        });

        it('when its connection fails after the window closed: the chat is freed, the message is kept for it, quietly, and nothing is marked', async () => {
            const { sender, port, done } = await installedThenClosed();
            connect.reject(new Error('Server refused'));
            expect(await done).toBeUndefined();
            await vi.waitFor(() => expect(ended(port)).toBe(true));
            await flush();
            expect(runs.activitySnapshot().entries).toEqual([]);
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId, windowId: null, content: 'Reply with OK.' })]);
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnseen()).toEqual({});
        });

        it('when the server refuses it after the window closed: the chat is freed, the message is kept, and nothing is marked', async () => {
            const { port, done } = await installedThenClosed();
            connect.resolve();
            await done;
            connect.callbacks!.onError({ event: 'error', type: 'thread_busy', message: 'busy', is_retryable: false } as any);
            connect.callbacks!.onClose?.(1000, 'closed', true);
            await vi.waitFor(() => expect(ended(port)).toBe(true));
            expect(runs.activitySnapshot().entries).toEqual([]);
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId, content: 'Reply with OK.' })]);
            expect(runs.listUnseen()).toEqual({});
        });
    });

    it('after its message was admitted: the run goes on, and the chat is freed when it ends', async () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        const { done } = send(port, 'thread-1');
        await vi.waitFor(() => expect(connect.callbacks).toBeDefined());
        connect.resolve();
        await done;
        connect.callbacks!.onThread?.('thread-1');
        closeWindow();
        await flush();
        expect(port.isBusy()).toBe(true);
        connect.callbacks!.onDone();
        await flush();
        expect(ended(port)).toBe(true);
        expect(runs.listUnsentMessages()).toEqual([]);
        expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
    });

    describe('with another window sending in the same chat', () => {
        type Stage = 'resolving' | 'preparing' | 'installed' | 'admitted';
        const sends = () => messagesOnTheirWay(runs);

        /** Window `windowId` sends in chat 1 and gets as far as `stage`. */
        async function sendTo(port: SessionPort, windowId: string, stage: Stage, content: string) {
            if (stage === 'resolving') return { token: port.beginSend(draftOf(content))! };
            const { token } = send(port, 'thread-1', stage === 'preparing' ? never() : Promise.resolve(), windowId, content);
            await flush();
            if (stage !== 'preparing') await vi.waitFor(() => expect(connect.callbacks).toBeDefined());
            if (stage === 'admitted') {
                connect.resolve();
                await flush();
                connect.callbacks!.onThread?.('thread-1');
            }
            return { token };
        }

        // At most one send of a chat is past its admission at a time: the
        // other is still resolving what it sends.
        it.each<[Stage, Stage]>([
            ['resolving', 'preparing'],
            ['preparing', 'resolving'],
            ['installed', 'resolving'],
            ['admitted', 'resolving'],
        ])('a window closing with its send %s frees only what that send held, while the other window\'s send %s goes on', async (closing, other) => {
            runs.attachWindow('window-1', viewer());
            runs.attachWindow('window-2', viewer());
            const closingPort = runs.open('window-1', 'thread-1');
            const otherPort = runs.open('window-2', 'thread-1');
            expect(otherPort.sessionId).toBe(closingPort.sessionId);
            // The send past its admission goes first.
            const first = closing === 'resolving' ? 'other' : 'closing';
            const sent: Record<string, { token: string }> = {};
            for (const which of first === 'closing' ? ['closing', 'other'] : ['other', 'closing']) {
                sent[which] = which === 'closing'
                    ? await sendTo(closingPort, 'window-1', closing, 'from the closing window')
                    : await sendTo(otherPort, 'window-2', other, 'from the other window');
            }
            closeWindow('window-1');
            await flush();

            // The other window's send is followed as before, from its own window.
            expect(sends().get(sent.other.token)).toMatchObject({ windowId: 'window-2' });
            if (other === 'preparing') {
                expect(otherPort.hasWriter()).toBe(true);
                expect(otherPort.get('isWSChatPending')).toBe(true);
            }
            if (closing === 'installed' || closing === 'admitted') {
                // Its run goes on as the instance's.
                expect(otherPort.isBusy()).toBe(true);
                expect(runs.listUnsentMessages()).toEqual([]);
            } else if (closing === 'preparing') {
                // Its preparation ended: the chat is free, and its message is kept for it.
                expect(otherPort.hasWriter()).toBe(false);
                expect(otherPort.get('isWSChatPending')).toBe(false);
                expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: 'from the closing window' })]);
            } else {
                // Not given back while the chat has the other send going.
                expect(sends().get(sent.closing.token)).toMatchObject({ windowId: null, runId: null });
            }
            expect(runs.portOf(closingPort.sessionId)).not.toBeNull();
        });
    });

    it('leaves the pending flag of the send that raised it when another window\'s send, which found it raised, closes', async () => {
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', viewer());
        const first = runs.open('window-1', 'thread-1');
        const second = runs.open('window-2', 'thread-1');
        // Window 1 prepares its message and raised the flag.
        send(first, 'thread-1', never());
        await flush();
        expect(first.get('isWSChatPending')).toBe(true);
        // Window 2's send shares the chat's lease, finds the flag raised and
        // gives up; its window closes before the instance hears back.
        const token = second.beginSend(draftOf('second'))!;
        const done = second.withThreadWriter(async () => {
            expect(second.get('isWSChatPending')).toBe(true);
            closeWindow('window-2');
            return 'blocked';
        }, { sendToken: token });
        await done;
        await flush();
        expect(first.get('isWSChatPending')).toBe(true);
        expect(first.hasWriter()).toBe(true);
        // Window 1 closes in turn: its own flag goes, and the chat is free.
        closeWindow('window-1');
        await flush();
        expect(first.get('isWSChatPending')).toBe(false);
        expect(first.hasWriter()).toBe(false);
    });

    it('gives back a message it was still resolving in a chat it no longer showed, and that chat ends', async () => {
        runs.attachWindow('window-1', viewer());
        const sent = runs.open('window-1', 'thread-1');
        sent.beginSend(draftOf('resolving its actions'));
        runs.open('window-1', 'thread-2');
        await flush();
        expect(ended(sent)).toBe(false);
        closeWindow();
        await flush();
        expect(ended(sent)).toBe(true);
        expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: 'resolving its actions' })]);
    });

    describe.each([
        ['the user stops the message', (port: SessionPort, token: string) => port.cancelSend(token)],
        ['its window closes', () => closeWindow()],
    ])('while the instance reads the chat\'s admission for a message, %s', (_name, interrupt) => {
        it('discards the answer: no conflict, no Refresh, nothing prepared, the chat freed and the message given back', async () => {
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            // The chat's tail as the window last saw it; the server's answer differs, which would ask for a Refresh.
            port.set('threadAdmission', { threadId: 'thread-1', tailRunId: 'tail-seen', activity: { state: 'idle', run_id: null } });
            const admission = deferred<any>();
            vi.mocked(agentRunService.getThreadActivity).mockReturnValue(admission.promise);
            const token = port.beginSend(draftOf('stopped on its way'))!;
            const operation = vi.fn();
            const done = port.withThreadWriter(operation, { sendToken: token });
            await flush();
            expect(port.hasWriter()).toBe(true);
            interrupt(port, token);
            admission.resolve({ tail_run_id: 'tail-elsewhere', activity: { state: 'idle', run_id: null } });
            expect(await done).toBeUndefined();
            await flush();
            expect(operation).not.toHaveBeenCalled();
            expect(port.get('threadConflict')).toBeNull();
            expect((port.get('threadAdmission') as { tailRunId: string }).tailRunId).toBe('tail-seen');
            expect(port.hasWriter()).toBe(false);
            expect(port.isBusy()).toBe(false);
            // A window still open puts its stopped message back in its box itself.
            if (!closed.has('window-1')) port.sendNotInstalled(token, true, { silent: true });
            await flush();
            expect(runs.listUnsentMessages()).toEqual(closed.has('window-1')
                ? [expect.objectContaining({ threadId: 'thread-1', content: 'stopped on its way' })]
                : []);
        });

        it('says nothing of a failed check of the chat', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const port = runs.open('window-1', 'thread-1');
            const admission = deferred<any>();
            vi.mocked(agentRunService.getThreadActivity).mockReturnValue(admission.promise);
            const token = port.beginSend(draftOf('stopped on its way'))!;
            const done = port.withThreadWriter(vi.fn(), { sendToken: token });
            await flush();
            interrupt(port, token);
            admission.reject(new Error('offline'));
            expect(await done).toBeUndefined();
            expect(sender.notify).not.toHaveBeenCalled();
            expect(port.hasWriter()).toBe(false);
        });

        it('still records a deletion the server confirms meanwhile: the chat is gone either way', async () => {
            const { threadService } = await import('@beaver/agent-core/transport/threadService');
            beaver().threads.stamp = () => ({ generation: 1 });
            beaver().threads.recordNotFound = vi.fn();
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            port.set('threadAdmission', { threadId: 'thread-1', tailRunId: 'tail-seen', activity: { state: 'idle', run_id: null } });
            // The server answers with an empty chat, and the probe finds it deleted.
            vi.mocked(agentRunService.getThreadActivity).mockResolvedValue({ tail_run_id: null, activity: { state: 'idle', run_id: null } } as any);
            const probe = deferred<never>();
            vi.spyOn(threadService, 'getThread').mockReturnValue(probe.promise);
            const token = port.beginSend(draftOf('stopped on its way'))!;
            const done = port.withThreadWriter(vi.fn(), { sendToken: token });
            await vi.waitFor(() => expect(threadService.getThread).toHaveBeenCalled());
            interrupt(port, token);
            probe.reject(Object.assign(new Error('Not found'), { status: 404, statusText: 'Not Found' }));
            expect(await done).toBeUndefined();
            await flush();
            expect(beaver().threads.recordNotFound).toHaveBeenCalledWith('thread-1', 1, expect.anything());
        });
    });

    describe('with an edited message on its way', () => {
        const edit = { content: 'the edited question', attachments: [{ type: 'item', library_id: 1, zotero_key: 'ITEM0001' } as any] };

        it('keeps the edited prompt without turning foreign attachments into draft items', () => {
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            const token = port.beginEdit({
                content: edit.content,
                attachments: [{ type: 'excerpt', text: 'private', library_id: 1, zotero_key: 'private' } as any],
            })!;
            const draft = messagesOnTheirWay(runs).get(token)?.draft;
            expect(draft).toMatchObject({ content: edit.content, items: [], quotes: [] });
            expect(JSON.stringify(draft)).not.toContain('private');
        });

        it('keeps the local edit positions after installing its wire prompt', () => {
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            const content = '/review /review';
            const pills = [{ commandName: 'review', actionId: 'builtin-review', offset: content.lastIndexOf('/') }];
            const token = port.beginEdit({ content, pills });
            const session = sessionOf(port);
            port.set('activeRun', { id: 'run-2', status: 'in_progress', model_messages: [] });
            session.hooks.messages.installed(token, 'run-2', { content });
            expect(messagesOnTheirWay(runs).get(token)?.draft).toMatchObject({ content, pills });
        });

        it.each([
            ['at the click', async () => {}],
            ['while its window assembles it', async () => { await flush(); }],
        ])('keeps the edit for its chat, quietly, when the window closes %s', async (_when, wait) => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const port = runs.open('window-1', 'thread-1');
            port.beginEdit(edit);
            await wait();
            closeWindow();
            await flush();
            expect(ended(port)).toBe(true);
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', windowId: null, content: 'the edited question', items: 1 })]);
            expect(sender.messageNotSent).not.toHaveBeenCalled();
        });

        it('keeps the edit when preparation finishes after close while its chat is busy', async () => {
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            const token = port.beginEdit(edit);
            port.set('activeRun', { id: 'busy', status: 'in_progress', model_messages: [] });
            closeWindow();
            expect(port.sendNotInstalled(token, true, { silent: true }).inMessageBox).toBe(false);
            port.set('activeRun', null);
            await flush();
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: edit.content })]);
        });

        it('follows the edit as sent once its run is installed, and keeps nothing when its window closes after', async () => {
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            const token = port.beginEdit(edit)!;
            const session = sessionOf(port);
            // The retry with the edit replaces run-1 with run-2.
            port.set('activeRun', { id: 'run-2', status: 'in_progress', model_messages: [] });
            session.hooks.messages.installed(token, 'run-2', { content: 'the edited question, as sent' });
            session.hooks.messageRetried('run-1', 'run-2', 'window-1', true);
            port.sendNotInstalled(token, true, { silent: true });
            expect(messagesOnTheirWay(runs).get(token)).toMatchObject({ runId: 'run-2', draft: expect.objectContaining({ content: 'the edited question, as sent' }) });
            closeWindow();
            await flush();
            expect(runs.listUnsentMessages()).toEqual([]);
            // The server admits it: nothing is followed any more.
            session.hooks.messages.admitted(session.hooks.messages.pendingRunId());
            expect(messagesOnTheirWay(runs).has(token)).toBe(false);
        });

        it('drops the edit\'s record when it stays in its window (refused, or the window opened another chat)', async () => {
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            const token = port.beginEdit(edit)!;
            port.sendNotInstalled(token, true, { silent: true });
            closeWindow();
            await flush();
            expect(messagesOnTheirWay(runs).has(token)).toBe(false);
            expect(runs.listUnsentMessages()).toEqual([]);
        });
    });

    describe('while the instance waits on one of its promises', () => {
        it.each([
            ['reloads a chat', (host: any) => host.reloadThread('thread-1', 'user-1'), undefined],
            ['loads page labels', (host: any) => host.preloadPageLabels([]), {}],
            ['cleans up temporary annotations', (host: any) => host.cleanupTemporaryAnnotations('test'), undefined],
            ['processes a tool result', (host: any) => host.processToolReturn({ tool_call_id: 'c' }, vi.fn()), undefined],
            ['loads the items of a tool call', (host: any) => host.enrichToolCall({ tool_call_id: 'c' }), undefined],
            ['loads the items of agent actions', (host: any) => host.prepareAgentActions([]), undefined],
            ['upgrades a tool result', (host: any) => host.upgradeToolReturn({ tool_call_id: 'c' }, null), { tool_call_id: 'c' }],
        ])('goes on without the window once it closes, when the window %s', async (_name, call, without) => {
            const pending = () => never();
            runs.attachWindow('window-1', viewer({
                reloadThread: pending, preloadPageLabels: pending, cleanupTemporaryAnnotations: pending,
                processToolReturn: pending, enrichToolCall: pending, prepareAgentActions: pending, upgradeToolReturn: pending,
            } as any));
            const port = runs.open('window-1', 'thread-1');
            const settled = vi.fn();
            const waiting = Promise.resolve(call(sessionOf(port).host)).then(settled);
            await flush();
            expect(settled).not.toHaveBeenCalled();
            closeWindow();
            await waiting;
            expect(settled).toHaveBeenCalledWith(without);
        });

        it('still takes what the window gives while it is open', async () => {
            runs.attachWindow('window-1', viewer({ preloadPageLabels: async () => ({ 7: { 1: 'iv' } }) } as any));
            const port = runs.open('window-1', 'thread-1');
            expect(await sessionOf(port).host.preloadPageLabels([])).toEqual({ 7: { 1: 'iv' } });
        });
    });

    it('releases the approval verdict it claimed, so another window can answer the cards', () => {
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', viewer());
        const first = runs.open('window-1', 'thread-1');
        const second = runs.open('window-2', 'thread-1');
        expect(first.set('beginApprovalVerdict')).toBe(true);
        expect(second.set('beginApprovalVerdict')).toBe(false);
        // Window 2 closing does not release window 1's claim.
        runs.attachWindow('window-3', viewer());
        runs.open('window-3', 'thread-1');
        runs.detachWindow('window-3');
        expect(second.get('approvalVerdictInFlight')).toBe(true);
        closeWindow('window-1');
        expect(second.get('approvalVerdictInFlight')).toBe(false);
        expect(second.set('beginApprovalVerdict')).toBe(true);
    });

    it('lets go of a chat it was loading, which then ends', async () => {
        runs.attachWindow('window-1', viewer());
        runs.open('window-1', null);
        const loading = runs.acquire('window-1:load:1', 'thread-2');
        // Another window's load of a chat is its own.
        runs.attachWindow('window-2', viewer());
        const other = runs.acquire('window-2:load:1', 'thread-3');
        closeWindow();
        await flush();
        expect(ended(loading)).toBe(true);
        expect(ended(other)).toBe(false);
    });
});
