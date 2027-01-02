/**
 * A new chat in a window reuses the empty new chat it shows, unless a message
 * of the window is still on its way there: that message goes out in its own
 * chat, never in the one the user opens next.
 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/zoteroDataProvider', () => ({ createZoteroDataProvider: () => ({}) }));
vi.mock('../../../src/services/systemNotifications', () => ({
    notifyApprovalRequest: vi.fn(),
    notifyBatchApproval: vi.fn(),
    notifyCreditConfirmation: vi.fn(),
    notifyRunComplete: vi.fn(),
    notifyUserQuestion: vi.fn(),
}));

import { createStore } from 'jotai';
import { allRunsAtom, resumeChainAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { emitAttachmentResolved } from '../../../react/utils/attachmentResolvedEvent';
import { loadThreadAtom } from '../../../react/atoms/threads';
import { createWindowRunViewer } from '../../../react/runtime/windowRunHost';
import { runSessionStore } from '../../../react/runtime/runSessionStore';
import { sessionIn } from '../../helpers/runSession';
import { store } from '../../../react/store';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import { attachTableCitations, attachWindowRunSession, disposeWindowRunSession, holdShownSession, prepareChatSession, showChatSession } from '../../../react/runtime/windowRunSession';
import { accountGenerationAtom } from '../../../react/atoms/profile';
import { citationPortAtom } from '../../../react/atoms/externalReferences';
import { externalReferenceItemMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { messagesOnTheirWayAtom, withMessageOnItsWay } from '../../../react/atoms/messagesOnTheirWay';
import { getSessionPort } from '../../../src/services/agentRuns/runSession';

it('keeps standalone table imports working across accounts and releases both sessions', () => {
    const runs = new InstanceAgentRuns({ unseenStorage: { read: () => '', write: () => {} } });
    const cleanup = vi.fn();
    let generation = 1;
    (globalThis as any).Zotero.Beaver = {
        agentRuns: runs,
        account: { getGeneration: () => generation, getSnapshot: () => ({}) },
        runtime: { publish: vi.fn(), addWindowCleanup: cleanup },
        mutations: { cancelOwner: vi.fn() },
        syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
    };
    store.set(accountGenerationAtom, generation);
    attachTableCitations({ id: 'table', kind: 'table', hostWindow: {} } as any);
    onTestFinished(() => {
        cleanup.mock.calls[0][1]();
        expect(runs.portOf(store.get(citationPortAtom)!.sessionId)).toBeNull();
    });
    const old = store.get(citationPortAtom)!;
    const item = { library_id: 1, zotero_key: 'CITED001' };
    runs.recordCitationImport(old.sessionId, undefined, 'W1', item);
    expect(store.get(externalReferenceItemMappingAtom)).toEqual({ W1: item });
    generation++;
    runs.closeAll('Account changed', 'account');
    store.set(accountGenerationAtom, generation);
    expect(store.get(externalReferenceItemMappingAtom)).toEqual({});
    const current = store.get(citationPortAtom)!;
    runs.recordCitationImport(current.sessionId, undefined, 'W2', item);
    expect(store.get(externalReferenceItemMappingAtom)).toEqual({ W2: item });
    expect(runs.portOf(old.sessionId)).toBeNull();
});

describe('a new chat in a window', () => {
    beforeEach(() => {
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) },
            mutations: { cancelOwner: vi.fn() },
            syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
            presence: undefined,
            agentRuns: new InstanceAgentRuns({ unseenStorage: { read: () => '', write: () => {} } }),
            runtime: { publish: vi.fn(), subscribe: () => () => {}, addWindowCleanup: vi.fn() },
        };
        attachWindowRunSession({ id: 'window-1', status: 'ready', hostWindow: {} } as any);
        store.set(messagesOnTheirWayAtom, new Map());
    });

    it('releases the final port, history and pending sends after unmount and ignores late navigation', async () => {
        const { runtime, agentRuns } = (globalThis as any).Zotero.Beaver;
        const port = getSessionPort();
        const pending = prepareChatSession('another-chat');
        const history = [{ id: 'run', status: 'completed', user_prompt: { content: 'Hello' }, model_messages: [] }];
        port.set('threadRuns', history);
        store.set(messagesOnTheirWayAtom, withMessageOnItsWay(port.sessionId, { port }));
        expect(runSessionStore().get(threadRunsAtom)).toBe(history);
        expect(store.get(allRunsAtom)).toEqual(history);
        const chain = resumeChainAtom('run');
        expect(store.get(chain)).toEqual(history);

        const [[, cleanup]] = runtime.addWindowCleanup.mock.calls;
        cleanup();
        agentRuns.detachWindow('window-1');
        expect(getSessionPort()).toBe(port);
        expect(store.get(allRunsAtom)).toEqual(history);

        disposeWindowRunSession();
        disposeWindowRunSession();
        pending.show();
        expect(showChatSession(null)).toBeNull();
        expect(await store.set(loadThreadAtom, { threadId: 'late', user_id: 'user-1' })).toBe(false);
        expect(() => runSessionStore()).toThrow('No run session is installed');
        expect(store.get(allRunsAtom)).toEqual([]);
        expect(store.get(messagesOnTheirWayAtom).size).toBe(0);
        expect(resumeChainAtom('run')).not.toBe(chain);
        expect(sessionIn(agentRuns, port.sessionId)).toBeNull();
        expect(sessionIn(agentRuns, pending.port.sessionId)).toBeNull();
    });

    it.each(['shared', 'running'])('leaves a %s session intact when the renderer goes away', (kind) => {
        const { runtime, agentRuns } = (globalThis as any).Zotero.Beaver;
        const port = showChatSession('thread-1')!;
        const history = [{ id: 'completed', status: 'completed', model_messages: [] }];
        port.set('threadRuns', history);
        if (kind === 'shared') {
            agentRuns.attachWindow('window-2', createWindowRunViewer(createStore()));
            agentRuns.view('window-2', port.sessionId);
        } else {
            port.set('activeRun', { id: 'working', status: 'in_progress', model_messages: [] });
        }
        const [[, cleanup]] = runtime.addWindowCleanup.mock.calls;
        cleanup();
        agentRuns.detachWindow('window-1');
        disposeWindowRunSession();
        expect(sessionIn(agentRuns, port.sessionId)?.ended).toBe(false);
        expect(port.get('threadRuns')).toBe(history);
        expect(store.get(allRunsAtom)).toEqual([]);
        if (kind === 'running') expect(port.isBusy()).toBe(true);
        else expect(agentRuns.viewedSession('window-2')).toBe(port.sessionId);
    });

    it('ignores a background attachment that finishes after disposal', () => {
        const report = vi.spyOn(getSessionPort(), 'emitAttachmentResolved').mockImplementation(() => {});
        const result = { threadId: 'thread-1', libraryId: 1, zoteroKey: 'ITEM0001', attachmentStatus: 'available' as const };
        emitAttachmentResolved(result);
        disposeWindowRunSession();
        emitAttachmentResolved(result);
        expect(report).toHaveBeenCalledOnce();
    });

    it('reuses the empty new chat the window shows', () => {
        const shown = getSessionPort().sessionId;
        expect(showChatSession(null)!.sessionId).toBe(shown);
    });

    it('does not reuse the previous account’s empty chat for table imports', () => {
        const runs = Zotero.Beaver.agentRuns!;
        runs.closeAll('Account changed', 'account');
        const next = showChatSession(null)!;
        const item = { library_id: 1, zotero_key: 'CITED001' };
        runs.recordCitationImport(next.sessionId, undefined, 'W1', item);
        expect(store.get(externalReferenceItemMappingAtom)).toEqual({ W1: item });
    });

    it('opens no session once the instance shuts down, and tells its caller so', () => {
        const shown = getSessionPort().sessionId;
        store.set(messagesOnTheirWayAtom, withMessageOnItsWay(shown, { port: { cancelSend: () => {} } }));
        (globalThis as any).Zotero.Beaver.agentRuns.cutOff('Zotero quitting');
        expect(showChatSession(null)).toBeNull();
        expect(showChatSession('thread-1')).toBeNull();
        expect(getSessionPort().sessionId).toBe(shown);
    });

    it('opens no session once the instance shuts down, also after the window started closing', () => {
        const shown = getSessionPort().sessionId;
        (globalThis as any).Zotero.Beaver.agentRuns.cutOff('Zotero quitting');
        const [[, cleanup]] = (globalThis as any).Zotero.Beaver.runtime.addWindowCleanup.mock.calls;
        cleanup();
        expect(showChatSession(null)).toBeNull();
        expect(getSessionPort().sessionId).toBe(shown);
    });

    it('is a chat of its own while a message the window sent in the new chat it shows is still on its way', () => {
        const shown = getSessionPort().sessionId;
        store.set(messagesOnTheirWayAtom, withMessageOnItsWay(shown, { port: { cancelSend: () => {} } }));
        expect(showChatSession(null)!.sessionId).not.toBe(shown);
    });
});

describe('holding the chat a window shows', () => {
    beforeEach(() => {
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) },
            mutations: { cancelOwner: vi.fn() },
            syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
            presence: undefined,
            agentRuns: new InstanceAgentRuns({ unseenStorage: { read: () => '', write: () => {} } }),
            runtime: { publish: vi.fn(), subscribe: () => () => {}, addWindowCleanup: vi.fn() },
        };
        attachWindowRunSession({ id: 'window-1', status: 'ready', hostWindow: {} } as any);
    });

    /** Whether the registry still has session `sessionId`. */
    const exists = (sessionId: string) => !!(globalThis as any).Zotero.Beaver.agentRuns.commandPort('window-1', sessionId);

    it('keeps an idle chat the window moved away from until released', async () => {
        const first = showChatSession('thread-1')!.sessionId;
        const { port, release } = holdShownSession();
        expect(port.sessionId).toBe(first);

        showChatSession('thread-2');
        await Promise.resolve();
        expect(exists(first)).toBe(true);

        release();
        await Promise.resolve();
        expect(exists(first)).toBe(false);
    });

    it('lets an idle chat end once the window moves away, when nothing holds it', async () => {
        const first = showChatSession('thread-1')!.sessionId;
        showChatSession('thread-2');
        await Promise.resolve();
        expect(exists(first)).toBe(false);
    });
});
