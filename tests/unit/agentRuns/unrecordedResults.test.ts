/**
 * Writes whose results never reached the server are kept by the instance,
 * with no window too: the result is sent until the server has it, and a
 * window that opens the chat later shows the action as applied (with Undo),
 * so it is never offered to be applied a second time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('../../../src/services/agentDataProvider/utils', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getLibraryRevocations: () => 0,
}));

import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { UnrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';
import { applyUnrecordedResultsEvent, chatActionsAsShown, threadAgentActionsAtom, withoutActionsAppliedElsewhereAtom, withUnrecordedResults } from '../../../react/agents/agentActions';
import { store } from '../../../react/store';

const info = {
    runId: 'run-1',
    actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
};

/** The action as the server keeps it when the result never reached it. */
const unconfirmed = {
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
            expect.objectContaining({ kind: 'settled', runId: 'run-1', untouched: ['action-1'] }),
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

    it('show each action in a window as the server has it once recorded, from a copied event', async () => {
        // Windows get a JSON copy of each event, which drops empty fields.
        results = new UnrecordedResults((event) => applyUnrecordedResultsEvent(store.get, store.set, JSON.parse(JSON.stringify(event))));
        (globalThis as any).Zotero.Beaver.agentRuns = { unrecorded: results };
        store.set(threadAgentActionsAtom, [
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

        const [recorded, undone] = store.get(threadAgentActionsAtom);
        expect(recorded).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });
        expect(recorded.error_details).toBeUndefined();
        expect(undone.status).toBe('undone');
        expect(undone.result_data).toBeUndefined();
        store.set(threadAgentActionsAtom, []);
    });

    it('show as recorded in a load that read the thread before the server had them', async () => {
        vi.spyOn(agentActionsService, 'acknowledgeActions')
            .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
        await results.record(info, { userId: null, libraries: [] });

        // The load's copy of the thread is from before the acknowledgement.
        const [shown] = withUnrecordedResults([{ ...unconfirmed, status: 'pending', error_details: undefined }], new Set(['run-1']));
        expect(shown).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });

        // Not for long: a later load reads the server's own record.
        await vi.advanceTimersByTimeAsync(3 * 60_000);
        expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0].status).toBe('error');
    });

    it('show in a load that read the thread before the server created the action', async () => {
        vi.spyOn(agentActionsService, 'acknowledgeActions')
            .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
        const executed = { toolcallId: 'call-1', actionType: 'create_note', actionData: { title: 'Notes' } };
        await results.record({ runId: 'run-1', actions: [{ ...info.actions[0], executed }] } as any, { userId: null, libraries: [] });

        // The load's copy of the thread has no row for the action yet.
        const shown = withUnrecordedResults([], new Set(['run-1']));
        expect(shown).toEqual([expect.objectContaining({
            id: 'action-1', run_id: 'run-1', toolcall_id: 'call-1', status: 'applied', result_data: { zotero_key: 'NOTE1234' },
        })]);
        // Only in the chat of its run.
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
        expect(results.get('action-1')).toMatchObject({ unknownToServer: true });
        results.resume();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(ack).toHaveBeenCalledOnce();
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
        // A window shows the action pending (a copy older than the result), and the user presses Apply.
        const pending = { ...unconfirmed, status: 'pending', error_details: undefined };
        store.set(threadAgentActionsAtom, [pending]);
        const free = await store.set(withoutActionsAppliedElsewhereAtom, 'run-1', [pending]);
        expect(free).toEqual([]);
        expect(read).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });
        store.set(threadAgentActionsAtom, []);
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

    it('are not kept for an account another one replaced before they were reported', async () => {
        let userId = 'user-b';
        (globalThis as any).Zotero.Beaver.account = { getSnapshot: () => ({ session: { user: { id: userId } } }) };
        try {
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            // The run started under user A; the report arrives once user B signed in.
            await results.record(info, { userId: 'user-a', libraries: [] });
            expect(ack).not.toHaveBeenCalled();
            expect(results.get('action-1')).toBeUndefined();
            expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0].status).toBe('error');
            userId = 'user-a';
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
            store.set(threadAgentActionsAtom, [pending]);
            expect(await store.set(withoutActionsAppliedElsewhereAtom, 'run-1', [pending])).toEqual([]);
            expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });
            store.set(threadAgentActionsAtom, []);
        });

        it('shows the server\'s record over an older pending copy once the result was recorded, and an undo made since over both', async () => {
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
            await results.record(info, { userId: null, libraries: [] });
            expect(results.get('action-1')).toBeUndefined();
            // A window joins with a pending copy (its read, or what the session saw): applied.
            expect(results.latest(pending)).toMatchObject({ status: 'applied', result_data: { zotero_key: 'NOTE1234' } });
            expect(chatActionsAsShown([pending], [{ action: pending, partial: true }], new Set(['run-1']))[0].status).toBe('applied');
            // Undone in a window since: the undo stands.
            const undone = { ...pending, status: 'undone' };
            expect(results.latest(undone)).toBe(undone);
            expect(chatActionsAsShown([pending], [{ action: undone, partial: false }], new Set(['run-1']))[0].status).toBe('undone');
            // Each window gets a copy of the server's record.
            expect(results.latest(pending).result_data).not.toBe(results.latest(pending).result_data);
            // Only while a read from before may still be shown.
            await vi.advanceTimersByTimeAsync(3 * 60_000);
            expect(results.latest(pending)).toBe(pending);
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
        expect(after.latest(unconfirmed)).toMatchObject({ status: 'applied' });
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

    it('are dropped, never sent, once another account signs in', async () => {
        await keptAtQuit();
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue(ok);
        userId = 'user-b';
        const after = new UnrecordedResults(() => {}, storage);
        after.resume();
        await vi.advanceTimersByTimeAsync(0);
        expect(ack).not.toHaveBeenCalled();
        after.keepOnly('user-b');
        expect(stored).toBe('');
        userId = 'user-a';
        after.resume();
        await vi.advanceTimersByTimeAsync(0);
        expect(ack).not.toHaveBeenCalled();
        after.dispose();
    });

    describe('reported late, as a run ends after the account or the library scope changed', () => {
        it.each([
            ['the same account', 'still searchable', true],
            ['the same account', 'excluded since', false],
            ['an account that replaced it', 'still searchable', false],
            ['an account that replaced it', 'excluded since', false],
            ['nobody, signed out since', 'still searchable', true],
            ['nobody, signed out since', 'excluded since', false],
        ])('are kept and stored, with %s signed in and the library %s, only for the account that ran them in its scope', async (account, library, kept) => {
            const results = new UnrecordedResults(() => {}, storage);
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1, 2];
            results.keepOnly('user-a');
            if (library === 'excluded since') {
                (globalThis as any).Zotero.Beaver.searchableLibraryIds = [1];
                results.dropExcluded();
            }
            if (account === 'an account that replaced it') {
                userId = 'user-b';
                results.keepOnly('user-b');
            }
            if (account === 'nobody, signed out since') userId = null;

            void results.record(info, { userId: 'user-a', libraries: [1, 2] }, 'thread-1');
            await vi.advanceTimersByTimeAsync(0);

            expect(stored ? JSON.parse(stored) : []).toHaveLength(kept ? 1 : 0);
            userId = 'user-a';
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
            after.keepOnly('user-a');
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
