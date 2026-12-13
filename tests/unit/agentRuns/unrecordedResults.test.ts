/**
 * Writes whose results never reached the server are kept by the instance,
 * with no window too: the result is sent until the server has it, and the
 * chat (its session, which every window that shows it renders) shows the
 * action as applied (with Undo), so it is never offered to be applied a
 * second time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../../../src/services/agentDataProvider/utils', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getLibraryRevocations: () => 0,
}));

import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { createStore } from 'jotai';
import { UnrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';
import {
    beginAgentActionsReadAtom,
    applyLoadedAgentActionsAtom,
    showUnrecordedResultsAtom,
    threadAgentActionsAtom,
    undoAgentActionAtom,
    withUnrecordedResults,
} from '../../../src/services/agentRuns/chatAgentActions';
import { sessionApplyAgentActionsAtom } from '../../../src/services/agentRuns/agentActionOperations';
import { openChatSession } from '../../helpers/windowRunSession';

/** The store of a chat's session, which every window that shows the chat renders. */
function chatSession() {
    return openChatSession().store;
}

/** Press Apply on `actions` in the chat; resolves to the library writes it ran. */
async function pressApply(chat: ReturnType<typeof createStore>, actions: any[]) {
    const run = vi.fn(async () => ({ library_id: 1, zotero_key: 'WRITTEN1' }));
    (globalThis as any).Zotero.Beaver.libraryOperations = { run };
    await chat.set(sessionApplyAgentActionsAtom, { actions, runId: 'run-1' });
    return run.mock.calls;
}

const info = {
    runId: 'run-1',
    actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
};

/** The action as the server keeps it when the result never reached it. */
const unconfirmed = {
    updated_at: '2026-01-01T00:00:00Z',
    id: 'action-1',
    run_id: 'run-1',
    action_type: 'create_note',
    status: 'error',
    proposed_data: {},
    error_details: { outcome: 'unconfirmed', reason: 'no_result' },
} as any;

describe('results of writes that never reached the server', () => {
    let results: UnrecordedResults;
    let published: unknown[];

    beforeEach(() => {
        vi.useFakeTimers();
        published = [];
        // No window: what the instance publishes reaches no one.
        results = new UnrecordedResults((event) => { published.push(event); });
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            agentRuns: { unrecorded: results },
            libraryScopeInitialized: true,
            searchableLibraryIds: [1],
        };
    });

    afterEach(() => {
        results.dispose();
        delete (globalThis as any).Zotero.Beaver.agentRuns;
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('are kept with no window and sent until the server has them', async () => {
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
            .mockRejectedValueOnce(new Error('offline'))
            .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);

        const recording = results.record(info, { userId: null, libraries: [] });
        await vi.advanceTimersByTimeAsync(0);
        expect(results.get('action-1')).toMatchObject({ runId: 'run-1', resultData: { zotero_key: 'NOTE1234' } });

        await vi.advanceTimersByTimeAsync(2_000);
        await recording;
        expect(ack).toHaveBeenCalledTimes(2);
        expect(ack).toHaveBeenLastCalledWith('run-1', [{ action_id: 'action-1', result_data: { zotero_key: 'NOTE1234' } }], expect.objectContaining({ onlyUndecided: true }));
        // The server's record stands from now on.
        expect(results.get('action-1')).toBeUndefined();
        expect(published).toEqual([
            expect.objectContaining({ kind: 'recorded', runId: 'run-1' }),
            expect.objectContaining({ kind: 'settled', runId: 'run-1', states: [expect.objectContaining({ action_id: 'action-1' })] }),
        ]);
    });

    it('show as applied in a window that opens the chat later, while the server lacks them', async () => {
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        void results.record(info, { userId: null, libraries: [] });
        await vi.advanceTimersByTimeAsync(0);

        // The window loads the chat from the server, which kept the action unconfirmed.
        const [shown] = withUnrecordedResults([unconfirmed], new Set(['run-1']));
        expect(shown).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' }, error_details: undefined });
    });

    it('show each action in the chat as the server has it once recorded', async () => {
        const chat = chatSession();
        results = new UnrecordedResults((event) => chat.set(showUnrecordedResultsAtom, event));
        (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: results };
        chat.set(threadAgentActionsAtom, [
            unconfirmed,
            { ...unconfirmed, id: 'action-2' },
        ]);
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({
            success: true, run_id: 'run-1', updated: 1, errors: [],
            // Undone in another window meanwhile.
            skipped: [{ action_id: 'action-2', status: 'undone', result_data: null }],
        } as any);

        await results.record({ runId: 'run-1', actions: [
            { actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } },
            { actionId: 'action-2', resultData: { zotero_key: 'NOTE5678' } },
        ] }, { userId: null, libraries: [] });

        const [recorded, undone] = chat.get(threadAgentActionsAtom);
        expect(recorded).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });
        expect(recorded.error_details).toBeUndefined();
        expect(undone.status).toBe('undone');
        expect(undone.result_data).toBeUndefined();
    });

    it('show as recorded in a load that read the thread before the server had them', async () => {
        const chat = chatSession();
        results = new UnrecordedResults((event) => chat.set(showUnrecordedResultsAtom, event));
        (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: results };
        const pending = { ...unconfirmed, status: 'pending', error_details: undefined };
        chat.set(threadAgentActionsAtom, [pending]);
        vi.spyOn(agentActionsService, 'acknowledgeActions')
            .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
        // A load reads the thread, then the result is recorded, then the read comes back.
        const readBegan = chat.set(beginAgentActionsReadAtom);
        await results.record(info, { userId: null, libraries: [] });
        chat.set(applyLoadedAgentActionsAtom, [pending], readBegan, ['run-1']);
        expect(chat.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });

        // A later load reads the server's own record, whatever it says.
        chat.set(applyLoadedAgentActionsAtom, [unconfirmed], chat.set(beginAgentActionsReadAtom), ['run-1']);
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe('error');
    });

    it('shows a confirmed re-apply when stale history reaches a still-empty chat during reconciliation', async () => {
        const prior = { ...unconfirmed, status: 'undone', error_details: undefined };
        const chat = chatSession();
        results = new UnrecordedResults((event) => chat.set(showUnrecordedResultsAtom, event), null);
        (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: results };
        const read = chat.set(beginAgentActionsReadAtom);
        vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValueOnce([prior]).mockRejectedValue(new Error('offline'));
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] });

        await results.record(info, { userId: null, libraries: [] }, 'thread-1', new Map([[prior.id, { status: 'undone', updatedAt: prior.updated_at }]]));
        expect(results.get(prior.id)).toBeUndefined();
        chat.set(applyLoadedAgentActionsAtom, [prior], read, ['run-1']);
        expect(chat.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: info.actions[0].resultData });
    });

    it('show in a load that read the thread before the server created the action', async () => {
        // The load's session holds nothing of the chat yet.
        const chat = chatSession();
        results = new UnrecordedResults((event) => chat.set(showUnrecordedResultsAtom, event));
        (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: results };
        vi.spyOn(agentActionsService, 'acknowledgeActions')
            .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
        vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([
            { id: 'action-1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'create_note', status: 'applied', proposed_data: { title: 'Notes' }, result_data: { zotero_key: 'NOTE1234' } },
        ] as any);
        const executed = { toolcallId: 'call-1', actionType: 'create_note', actionData: { title: 'Notes' } };
        const readBegan = chat.set(beginAgentActionsReadAtom);
        await results.record({ runId: 'run-1', actions: [{ ...info.actions[0], executed }] } as any, { userId: null, libraries: [] });

        // The load's copy of the thread has no row for the action yet.
        chat.set(applyLoadedAgentActionsAtom, [], readBegan, ['run-1']);
        expect(chat.get(threadAgentActionsAtom)).toEqual([expect.objectContaining({
            id: 'action-1', run_id: 'run-1', toolcall_id: 'call-1', status: 'applied', result_data: { zotero_key: 'NOTE1234' },
        })]);
        // Only in the chat of its run.
        chat.set(applyLoadedAgentActionsAtom, [], readBegan, ['run-2']);
        expect(chat.get(threadAgentActionsAtom)).toEqual([]);
    });

    it('show as applied, while they are kept, in a load of a chat the server has no row of the action for', async () => {
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const executed = { toolcallId: 'call-1', actionType: 'create_note', actionData: { title: 'Notes' } };
        void results.record({ runId: 'run-1', actions: [{ ...info.actions[0], executed }] } as any, { userId: null, libraries: [] });
        await vi.advanceTimersByTimeAsync(0);

        expect(withUnrecordedResults([], new Set(['run-1']))).toEqual([expect.objectContaining({
            id: 'action-1', toolcall_id: 'call-1', status: 'applied', result_data: { zotero_key: 'NOTE1234' },
        })]);
        expect(withUnrecordedResults([], new Set(['run-2']))).toEqual([]);
    });

    it('are not sent once the instance shut down while the request waited to go out', async () => {
        let dispatchError: unknown = null;
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockImplementation(async (_runId, _links, options) => {
            results.dispose();
            try { options?.assertDispatch?.(); } catch (error) { dispatchError = error; }
            throw dispatchError;
        });
        await results.record(info, { userId: null, libraries: [] });
        expect(dispatchError).toBeInstanceOf(Error);
    });

    it('sends Undo after an already dispatched re-apply confirmation has settled', async () => {
        const prior = { ...unconfirmed, status: 'undone', error_details: undefined };
        const chat = chatSession();
        chat.set(threadAgentActionsAtom, [prior]);
        results = new UnrecordedResults((event) => chat.set(showUnrecordedResultsAtom, event), null);
        (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: results };
        vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([prior]);
        let finish!: () => void;
        let server = 'undone';
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockImplementationOnce(() => new Promise(resolve => {
            finish = () => {
                server = 'applied';
                resolve({ success: true, run_id: 'run-1', updated: 1, errors: [] });
            };
        }));
        vi.spyOn(agentActionsService, 'updateAction').mockImplementationOnce(async () => {
            server = 'undone';
            return {} as any;
        });
        const recording = results.record(info, { userId: null, libraries: [] }, 'thread-1', new Map([[prior.id, { status: 'undone', updatedAt: prior.updated_at }]]));
        await vi.advanceTimersByTimeAsync(0);
        const undoing = chat.set(undoAgentActionAtom, prior.id);
        await vi.advanceTimersByTimeAsync(0);
        finish();
        await Promise.all([recording, undoing]);
        expect(server).toBe('undone');
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe('undone');
    });

    it('unmasks a re-apply for Undo as soon as access returns even if the server is still offline', async () => {
        const prior = { ...unconfirmed, status: 'rejected', error_details: undefined };
        const chat = chatSession();
        results = new UnrecordedResults((event) => chat.set(showUnrecordedResultsAtom, event), null);
        const beaver = (globalThis as any).Zotero.Beaver;
        beaver.agentRuns = { unrecorded: results };
        const read = vi.spyOn(agentActionsService, 'getActionsForRun').mockRejectedValue(new Error('offline'));
        await results.record(info, { userId: null, libraries: [1, 2] }, 'thread-1', new Map([[prior.id, { status: 'rejected', updatedAt: prior.updated_at }]]));
        chat.set(applyLoadedAgentActionsAtom, [prior], chat.set(beginAgentActionsReadAtom), ['run-1']);
        expect(chat.get(threadAgentActionsAtom)[0].result_data).toBeUndefined();
        expect(read).not.toHaveBeenCalled();
        beaver.searchableLibraryIds = [1, 2];
        results.resume();
        expect(chat.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: info.actions[0].resultData });
        beaver.searchableLibraryIds = [1];
        results.dropExcluded();
        expect(chat.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'error', result_data: undefined });
        results.forgetChat('thread-1');
        await vi.advanceTimersByTimeAsync(60_000);
        expect(read).toHaveBeenCalledOnce();
        expect(results.get(prior.id)).toBeUndefined();
    });

    it('are not recorded once the action was undone', async () => {
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const recording = results.record(info, { userId: null, libraries: [] });
        await vi.advanceTimersByTimeAsync(0);

        results.forget(['action-1']);
        await vi.advanceTimersByTimeAsync(60_000);
        await recording;
        expect(ack).toHaveBeenCalledTimes(1);
        expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0].status).toBe('error');
    });

    it('of a chat that was deleted stop being sent, and others carry on', async () => {
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const deleted = results.record(info, { userId: null, libraries: [] }, 'thread-1');
        const other = results.record({ runId: 'run-2', actions: [{ actionId: 'action-2', resultData: {} }] }, { userId: null, libraries: [] }, 'thread-2');
        await vi.advanceTimersByTimeAsync(0);
        expect(ack).toHaveBeenCalledTimes(2);

        results.forgetChat('thread-1');
        await vi.advanceTimersByTimeAsync(2_000);
        await deleted;
        expect(results.get('action-1')).toBeUndefined();
        expect(ack.mock.calls.filter(([runId]) => runId === 'run-1')).toHaveLength(1);
        expect(ack.mock.calls.filter(([runId]) => runId === 'run-2')).toHaveLength(2);
        results.dispose();
        await vi.advanceTimersByTimeAsync(60_000);
        await other;
    });

    it('of a chat deleted while the request waited to go out are not sent', async () => {
        let dispatchError: unknown = null;
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockImplementation(async (_runId, _links, options) => {
            // The request waits on authentication; the chat is deleted meanwhile.
            results.forgetChat('thread-1');
            try { options?.assertDispatch?.(); } catch (error) { dispatchError = error; }
            throw dispatchError;
        });
        const recording = results.record(info, { userId: null, libraries: [] }, 'thread-1');
        await vi.advanceTimersByTimeAsync(60_000);
        await recording;
        expect(dispatchError).toBeInstanceOf(Error);
        // Nothing is left to send on the next attempt.
        expect(ack).toHaveBeenCalledOnce();
    });

    it('reported once their chat was deleted are not kept', async () => {
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions');
        (globalThis as any).Zotero.Beaver.presence = { isDeleted: (id: string) => id === 'thread-1' };
        try {
            await results.record(info, { userId: null, libraries: [] }, 'thread-1');
        } finally {
            delete (globalThis as any).Zotero.Beaver.presence;
        }
        expect(results.get('action-1')).toBeUndefined();
        expect(ack).not.toHaveBeenCalled();
        expect(published).toEqual([]);
    });

    it('of a chat deleted after they were sent are left alone by the server, and not sent again', async () => {
        // The server has no record of the actions any more: it skips them.
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({
            success: true, run_id: 'run-1', updated: 0, errors: [],
            skipped: [{ action_id: 'action-1', status: null }],
        } as any);
        await results.record(info, { userId: null, libraries: [] }, 'thread-1');
        expect(results.get('action-1')).toMatchObject({ localOnly: true });
        results.resume();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(ack).toHaveBeenCalledOnce();
    });

    it('adopts a newer server item and never retries a permanent error alongside successful siblings', async () => {
        const chat = chatSession();
        results = new UnrecordedResults((event) => chat.set(showUnrecordedResultsAtom, event), null);
        (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: results };
        const rows = ['a', 'b', 'c'].map((id) => ({ ...unconfirmed, id, action_type: 'create_item', status: 'undone', error_details: undefined }));
        chat.set(threadAgentActionsAtom, rows);
        vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([
            { ...rows[0], status: 'applied', result_data: { item_key: 'NEWER001', libraryId: 1 } }, ...rows.slice(1),
        ]);
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({
            success: true, run_id: 'run-1', updated: 1, errors: [{ action_id: 'b', code: 'not_found', detail: 'gone' }],
        });
        await results.record({
            runId: 'run-1',
            actions: rows.map(({ id }) => ({ actionId: id, resultData: { zotero_key: 'LOCAL001' } })),
        }, { userId: null, libraries: [] }, 'thread-1', new Map(rows.map(({ id }) => [id, { status: 'undone', updatedAt: unconfirmed.updated_at }])));
        results.resume();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(ack).toHaveBeenCalledOnce();
        expect(ack.mock.calls[0][1].map((link) => link.action_id)).toEqual(['b', 'c']);
        expect(chat.get(threadAgentActionsAtom)[0].result_data).toMatchObject({ zotero_key: 'NEWER001', library_id: 1 });
        expect([...results.entries().keys()]).toEqual(['b']);
        expect(results.get('b')?.localOnly).toBe(true);
    });

    it('stop being sent when the instance shuts down', async () => {
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const recording = results.record(info, { userId: null, libraries: [] });
        await vi.advanceTimersByTimeAsync(0);

        results.dispose();
        await vi.advanceTimersByTimeAsync(60_000);
        await recording;
        expect(ack).toHaveBeenCalledTimes(1);
    });

    it('are never applied a second time, whatever copy of the action a window shows', async () => {
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const read = vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([{ ...unconfirmed, status: 'pending', error_details: null }] as any);
        void results.record(info, { userId: null, libraries: [] });
        await vi.advanceTimersByTimeAsync(0);
        // The card pressed shows the action pending (a copy older than the result).
        const pending = { ...unconfirmed, status: 'pending', error_details: undefined };
        const chat = chatSession();
        chat.set(threadAgentActionsAtom, [pending]);
        expect(await pressApply(chat, [pending])).toEqual([]);
        expect(read).not.toHaveBeenCalled();
        expect(chat.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });
    });

    it('are neither shown nor sent while another account is signed in, and are sent once theirs is again', async () => {
        let userId = 'user-a';
        (globalThis as any).Zotero.Beaver.account = { getSnapshot: () => ({ session: { user: { id: userId } } }) };
        try {
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            const recording = results.record(info, { userId: 'user-a', libraries: [] });
            await vi.advanceTimersByTimeAsync(0);
            userId = 'user-b';
            await vi.advanceTimersByTimeAsync(60_000);
            await recording;
            expect(ack).toHaveBeenCalledTimes(1);
            expect(results.get('action-1')).toBeUndefined();
            expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0].status).toBe('error');
            // A load under the other account does not forget it.
            userId = 'user-a';
            expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0].status).toBe('applied');
            ack.mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
            results.resume();
            await vi.advanceTimersByTimeAsync(0);
            expect(ack).toHaveBeenCalledTimes(2);
            expect(results.get('action-1')).toBeUndefined();
        } finally {
            delete (globalThis as any).Zotero.Beaver.account;
        }
    });

    it('reported once another account signed in are kept for the account that ran them, and shown and sent once it is back', async () => {
        let userId = 'user-b';
        (globalThis as any).Zotero.Beaver.account = { getSnapshot: () => ({ session: { user: { id: userId } } }) };
        try {
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
            // The run started under user A; the report arrives once user B signed in.
            await results.record(info, { userId: 'user-a', libraries: [] });
            expect(ack).not.toHaveBeenCalled();
            expect(results.get('action-1')).toBeUndefined();
            expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0].status).toBe('error');
            // User A back: the card shows the write applied, and the result is recorded.
            userId = 'user-a';
            expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0].status).toBe('applied');
            results.resume();
            await vi.advanceTimersByTimeAsync(0);
            expect(ack).toHaveBeenCalledExactlyOnceWith('run-1', [{ action_id: 'action-1', result_data: { zotero_key: 'NOTE1234' } }], expect.objectContaining({ onlyUndecided: true }));
            expect(results.get('action-1')).toBeUndefined();
        } finally {
            delete (globalThis as any).Zotero.Beaver.account;
        }
    });

    describe('which copy of an applied action a window shows, whatever order things happen in', () => {
        const pending = { ...unconfirmed, status: 'pending', error_details: undefined };

        it.each([
            ['before', 'resolves'],
            ['while', 'resolves'],
            ['while', 'fails'],
        ])('leaves out of an Apply an action whose result was kept %s the server was read (the read %s)', async (when, read) => {
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            const record = () => results.record(info, { userId: null, libraries: [] });
            if (when === 'before') { void record(); await vi.advanceTimersByTimeAsync(0); }
            vi.spyOn(agentActionsService, 'getActionsForRun').mockImplementation(async () => {
                if (when === 'while') { void record(); await vi.advanceTimersByTimeAsync(0); }
                if (read === 'fails') throw new Error('offline');
                // A copy from before the result: still pending.
                return [{ ...unconfirmed, status: 'pending', error_details: null }] as any;
            });
            const chat = chatSession();
            chat.set(threadAgentActionsAtom, [pending]);
            expect(await pressApply(chat, [pending])).toEqual([]);
            expect(chat.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });
        });

        it('shows the server\'s record over an older pending copy once the result was recorded, and an undo made since over both', async () => {
            const chat = chatSession();
            results = new UnrecordedResults((event) => chat.set(showUnrecordedResultsAtom, event));
            (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: results };
            vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
            chat.set(threadAgentActionsAtom, [pending]);
            const readBegan = chat.set(beginAgentActionsReadAtom);
            await results.record(info, { userId: null, libraries: [] });
            expect(results.get('action-1')).toBeUndefined();
            // A load that read a pending copy before: applied.
            chat.set(applyLoadedAgentActionsAtom, [pending], readBegan, ['run-1']);
            expect(chat.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });
            // Undone in a window since: the undo stands over that read too.
            chat.set(undoAgentActionAtom, 'action-1');
            chat.set(applyLoadedAgentActionsAtom, [pending], readBegan, ['run-1']);
            expect(chat.get(threadAgentActionsAtom)[0].status).toBe('undone');
        });
    });
});

describe('results of writes kept across a restart', () => {
    let stored: string;
    const storage = { read: () => stored, write: (value: string) => { stored = value; } };
    let userId: string | null;
    const runScope = (user = 'user-a') => ({ userId: user, libraries: [1] });
    const ok = { success: true, run_id: 'run-1', updated: 1, errors: [] } as any;

    beforeEach(() => {
        vi.useFakeTimers();
        stored = '';
        userId = 'user-a';
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            account: { getSnapshot: () => ({ session: userId ? { user: { id: userId } } : null }) },
            libraryScopeInitialized: true,
            searchableLibraryIds: [1],
        };
    });

    afterEach(() => {
        delete (globalThis as any).Zotero.Beaver.account;
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    /** Zotero quits with the server unreachable: the result is kept, and stored. */
    async function keptAtQuit(user = 'user-a'): Promise<void> {
        const before = new UnrecordedResults(() => {}, storage);
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        void before.record(info, runScope(user), 'thread-1');
        await vi.advanceTimersByTimeAsync(0);
        before.dispose();
        vi.restoreAllMocks();
    }

    it('are shown and acknowledged once after the next start, under the account that ran them', async () => {
        await keptAtQuit();
        expect(JSON.parse(stored)).toEqual([['action-1', expect.objectContaining({ runId: 'run-1', userId: 'user-a', threadId: 'thread-1' })]]);

        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue(ok);
        const after = new UnrecordedResults(() => {}, storage);
        // Shown applied before the server has it, so it is not offered again.
        (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: after };
        expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0]).toMatchObject({ status: 'applied' });
        delete (globalThis as any).Zotero.Beaver.agentRuns;
        expect(after.get('action-1')).toMatchObject({ resultData: { zotero_key: 'NOTE1234' } });

        after.resume();
        await vi.advanceTimersByTimeAsync(0);
        after.resume();
        await vi.advanceTimersByTimeAsync(0);
        expect(ack).toHaveBeenCalledExactlyOnceWith('run-1', [{ action_id: 'action-1', result_data: { zotero_key: 'NOTE1234' } }], expect.objectContaining({ onlyUndecided: true }));
        expect(after.get('action-1')).toBeUndefined();
        expect(stored).toBe('');
        after.dispose();
    });

    it('stay stored and unsent while another account is signed in, and are sent once theirs signs in again', async () => {
        await keptAtQuit();
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue(ok);
        userId = 'user-b';
        (globalThis as any).Zotero.Beaver.searchableLibraryIds = [7];
        const after = new UnrecordedResults(() => {}, storage);
        // Another account's scope says nothing about the result's libraries.
        after.dropExcluded();
        after.resume();
        await vi.advanceTimersByTimeAsync(0);
        expect(ack).not.toHaveBeenCalled();
        expect(after.get('action-1')).toBeUndefined();
        expect(JSON.parse(stored)).toHaveLength(1);
        userId = 'user-a';
        (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1];
        after.dropExcluded();
        after.resume();
        await vi.advanceTimersByTimeAsync(0);
        expect(ack).toHaveBeenCalledOnce();
        expect(stored).toBe('');
        after.dispose();
    });

    describe('stored by an instance of the plugin still shutting down as the next one started (an update, a reload)', () => {
        const second = { runId: 'run-2', actions: [{ actionId: 'action-2', resultData: { zotero_key: 'NOTE5678' } }] };

        it('survive the new instance\'s stores, and are sent once it loads a chat', async () => {
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            const old = new UnrecordedResults(() => {}, storage);
            old.dispose();
            // The new instance reads the stored copy before the old one's late write.
            const current = new UnrecordedResults(() => {}, storage);
            await old.record(info, runScope(), 'thread-1');
            void current.record(second, runScope(), 'thread-2');
            await vi.advanceTimersByTimeAsync(0);
            expect((JSON.parse(stored) as Array<[string]>).map(([id]) => id).sort()).toEqual(['action-1', 'action-2']);

            vi.restoreAllMocks();
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue(ok);
            current.resume();
            await vi.advanceTimersByTimeAsync(0);
            expect(ack.mock.calls.map(([runId]) => runId).sort()).toEqual(['run-1', 'run-2']);
            expect(stored).toBe('');
            current.dispose();
        });

        it('are shown at once in the chat of their run when a chat load finds them', async () => {
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            const old = new UnrecordedResults(() => {}, storage);
            old.dispose();
            const events: any[] = [];
            const current = new UnrecordedResults((event) => { events.push(event); }, storage);
            await old.record(info, runScope(), 'thread-1');
            current.resume();
            await vi.advanceTimersByTimeAsync(0);
            expect(events[0]).toMatchObject({ kind: 'recorded', runId: 'run-1', threadId: 'thread-1', entries: [['action-1', expect.objectContaining({ resultData: { zotero_key: 'NOTE1234' } })]] });
            current.dispose();
        });

        it.each([
            ['their chat was deleted since', () => { (globalThis as any).Zotero.Beaver.presence = { isDeleted: (id: string) => id === 'thread-1' }; }],
            ['their library was excluded since', () => { (globalThis as any).Zotero.Beaver.searchableLibraryIds = [2]; }],
        ])('are neither loaded nor stored again when %s', async (_case, change) => {
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            const old = new UnrecordedResults(() => {}, storage);
            old.dispose();
            const current = new UnrecordedResults(() => {}, storage);
            await old.record(info, runScope(), 'thread-1');
            change();
            try {
                current.resume();
                await vi.advanceTimersByTimeAsync(0);
                expect(current.get('action-1')).toBeUndefined();
                current.forget(['other']);
                expect(stored).toBe('');
            } finally {
                delete (globalThis as any).Zotero.Beaver.presence;
                (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1];
                current.dispose();
            }
        });

        it('are dropped from the stored copy when their chat is deleted, though the new instance never loaded them', async () => {
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            const old = new UnrecordedResults(() => {}, storage);
            old.dispose();
            const current = new UnrecordedResults(() => {}, storage);
            await old.record(info, runScope(), 'thread-1');
            (globalThis as any).Zotero.Beaver.presence = { isDeleted: (id: string) => id === 'thread-1' };
            try {
                current.forgetChat('thread-1');
                expect(stored).toBe('');
                // The old instance, still holding it, stores a late result of another chat.
                await old.record(second, runScope(), 'thread-2');
                expect((JSON.parse(stored) as Array<[string]>).map(([id]) => id)).toEqual(['action-2']);
            } finally {
                delete (globalThis as any).Zotero.Beaver.presence;
                current.dispose();
            }
        });

        it('do not bring back a result the new instance has since had recorded', async () => {
            await keptAtQuit();
            // Both instances read the stored result; the new one has it recorded.
            const old = new UnrecordedResults(() => {}, storage);
            old.dispose();
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue(ok);
            const current = new UnrecordedResults(() => {}, storage);
            current.resume();
            await vi.advanceTimersByTimeAsync(0);
            expect(ack).toHaveBeenCalledOnce();
            expect(stored).toBe('');

            // The old instance stores a late result with its copy of the recorded one.
            await old.record(second, runScope(), 'thread-2');
            expect(JSON.parse(stored)).toHaveLength(2);
            current.resume();
            await vi.advanceTimersByTimeAsync(0);
            expect(ack.mock.calls.map(([runId]) => runId)).toEqual(['run-1', 'run-2']);
            expect(stored).toBe('');
            current.dispose();
        });
    });

    describe('reported late, as a run ends after the account or the library scope changed', () => {
        it.each([
            ['the same account', 'still searchable', true],
            ['the same account', 'excluded since', false],
            ['an account that replaced it', 'still searchable', true],
            ['an account that replaced it', 'excluded since', false],
            ['nobody, signed out since', 'still searchable', true],
            ['nobody, signed out since', 'excluded since', false],
        ])('with %s signed in and the library %s, are kept for the account that ran them only while its scope covers their libraries', async (account, library, kept) => {
            const results = new UnrecordedResults(() => {}, storage);
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            const scopeOfA = library === 'excluded since' ? [1] : [1, 2];
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = scopeOfA;
            if (account === 'an account that replaced it') {
                userId = 'user-b';
                (globalThis as any).Zotero.Beaver.searchableLibraryIds = [3];
            }
            if (account === 'nobody, signed out since') userId = null;

            void results.record(info, { userId: 'user-a', libraries: [1, 2] }, 'thread-1');
            await vi.advanceTimersByTimeAsync(0);

            // The account that ran them signs in again; its scope is known.
            userId = 'user-a';
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = scopeOfA;
            results.dropExcluded();
            expect(stored ? JSON.parse(stored) : []).toHaveLength(kept ? 1 : 0);
            expect(!!results.get('action-1')).toBe(kept);
            results.dispose();
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1];
        });

        it('stored before a restart are dropped, never sent, when the scope known after it no longer covers their library', async () => {
            await keptAtQuit();
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [2];
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue(ok);
            const after = new UnrecordedResults(() => {}, storage);
            // Signed in, scope known: what it no longer covers goes, then the rest is sent.
            after.dropExcluded();
            after.resume();
            await vi.advanceTimersByTimeAsync(0);
            expect(ack).not.toHaveBeenCalled();
            expect(stored).toBe('');
            after.dispose();
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1];
        });

        it('are dropped from the stored copy as soon as one of their libraries is excluded', async () => {
            const results = new UnrecordedResults(() => {}, storage);
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1, 2];
            void results.record(info, { userId: 'user-a', libraries: [1, 2] }, 'thread-1');
            await vi.advanceTimersByTimeAsync(0);
            expect(JSON.parse(stored)).toHaveLength(1);
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1];
            results.dropExcluded();
            expect(stored).toBe('');
            expect(results.get('action-1')).toBeUndefined();
            results.dispose();
        });
    });

    it('are stored when Zotero applied the write after the instance began to shut down', async () => {
        const results = new UnrecordedResults(() => {}, storage);
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue(ok);
        results.dispose();
        await results.record(info, runScope(), 'thread-1');
        expect(ack).not.toHaveBeenCalled();
        expect(JSON.parse(stored)).toEqual([['action-1', expect.objectContaining({ runId: 'run-1' })]]);
    });

    it('are stored bounded in number, age and size, without a result whose library was excluded since', async () => {
        vi.setSystemTime(new Date('2026-11-01T00:00:00Z'));
        vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const results = new UnrecordedResults(() => {}, storage);
        for (let index = 0; index < 60; index++) {
            void results.record({ runId: `run-${index}`, actions: [{ actionId: `action-${index}`, resultData: { index } }] } as any, runScope(), null);
            await vi.advanceTimersByTimeAsync(1);
        }
        let kept = JSON.parse(stored) as Array<[string, unknown]>;
        expect(kept).toHaveLength(50);
        expect(kept[0][0]).toBe('action-59');

        // One result far larger than the bound on the stored copy: it is left out, the others stay.
        void results.record({ runId: 'run-big', actions: [{ actionId: 'action-big', resultData: { text: 'x'.repeat(250_000) } }] } as any, runScope(), null);
        await vi.advanceTimersByTimeAsync(1);
        expect(stored.length).toBeLessThanOrEqual(200_000);
        expect(stored).not.toContain('action-big');
        expect(JSON.parse(stored)).toHaveLength(50);

        // A library excluded since: none of its results stays stored.
        (globalThis as any).Zotero.Beaver.searchableLibraryIds = [2];
        results.forget(['action-0']);
        expect(stored).toBe('');
        (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1];
        results.forget(['action-1']);
        kept = JSON.parse(stored);
        expect(kept.length).toBeGreaterThan(0);
        results.dispose();

        // A week later, the next start drops them.
        vi.setSystemTime(new Date('2026-11-09T00:00:00Z'));
        const later = new UnrecordedResults(() => {}, storage);
        expect(later.get('action-59')).toBeUndefined();
        later.dispose();
    });
});
