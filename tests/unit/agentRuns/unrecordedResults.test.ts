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
import { applyUnrecordedResultsEvent, threadAgentActionsAtom, withUnrecordedResults } from '../../../react/agents/agentActions';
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
        (globalThis as any).Zotero.Beaver = { ...((globalThis as any).Zotero.Beaver ?? {}), agentRuns: { unrecorded: results } };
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

        const recording = results.record(info, 0);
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
        void results.record(info, 0);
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
        ] }, 0);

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
        await results.record(info, 0);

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
        await results.record({ runId: 'run-1', actions: [{ ...info.actions[0], executed }] } as any, 0);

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
        await results.record(info, 0);
        expect(dispatchError).toBeInstanceOf(Error);
    });

    it('are not recorded once the action was undone', async () => {
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const recording = results.record(info, 0);
        await vi.advanceTimersByTimeAsync(0);

        results.forget(['action-1']);
        await vi.advanceTimersByTimeAsync(60_000);
        await recording;
        expect(ack).toHaveBeenCalledTimes(1);
        expect(withUnrecordedResults([unconfirmed], new Set(['run-1']))[0].status).toBe('error');
    });

    it('of a chat that was deleted stop being sent, and others carry on', async () => {
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const deleted = results.record(info, 0, 'thread-1');
        const other = results.record({ runId: 'run-2', actions: [{ actionId: 'action-2', resultData: {} }] }, 0, 'thread-2');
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
        const recording = results.record(info, 0, 'thread-1');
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
            await results.record(info, 0, 'thread-1');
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
        await results.record(info, 0, 'thread-1');
        expect(results.get('action-1')).toMatchObject({ unknownToServer: true });
        results.resume();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(ack).toHaveBeenCalledOnce();
    });

    it('stop being sent when the instance shuts down', async () => {
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
        const recording = results.record(info, 0);
        await vi.advanceTimersByTimeAsync(0);

        results.dispose();
        await vi.advanceTimersByTimeAsync(60_000);
        await recording;
        expect(ack).toHaveBeenCalledTimes(1);
    });
});
