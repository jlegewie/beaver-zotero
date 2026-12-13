/**
 * A renderer follows the instance's fill jobs. Only a renderer with a chat
 * opens the table a chat's creation fill starts on: a table window, which
 * has no run session, records the job and nothing else.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    listener: null as ((snapshot: unknown) => void) | null,
    openCreatedTable: vi.fn(),
    getSessionPort: vi.fn(() => { throw new Error('No run session is installed'); }),
}));

vi.mock('../../../react/runtime/windowRuntime', () => ({
    tryGetWindowRuntime: () => ({ id: 'window-table', kind: 'table' }),
    getHostWindow: () => ({}),
}));
vi.mock('../../../react/host/zotero/tables', () => ({ openCreatedTable: mocks.openCreatedTable }));
vi.mock('../../../src/services/agentRuns/runSession', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getSessionPort: mocks.getSessionPort,
}));

const snapshot = {
    job_id: 'job-1',
    plan_id: 'plan-1',
    table: { libraryID: 1, key: 'TABLE001', title: 'Trials' },
    origin: { kind: 'agent', run: { run_id: 'run-1', thread_id: 'thread-1', tool_call_id: 'call-1' } },
    state: 'running',
    rows_total: 1, rows_done: 0, rows_failed: 0, in_flight: 1, credits_charged: 0, credits_planned: 0,
    balance: null, started_at: 0, seconds_left: null,
};

describe('a table window following the fills of chat runs', () => {
    beforeEach(() => {
        vi.resetModules();
        mocks.listener = null;
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            runtime: { subscribeWindow: (_runtime: unknown, _name: string, listener: (snapshot: unknown) => void) => { mocks.listener = listener; } },
            tableFills: { listJobs: () => [], committedCredits: () => 0 },
        };
    });

    it('records a chat\'s creation fill without asking for a run session it does not have', async () => {
        const { watchChatFills } = await import('../../../react/atoms/tableChatFills');
        const { chatFillsAtom } = await import('@beaver/agent-core/run-state/tableChatFills');
        const { store } = await import('../../../react/store');
        watchChatFills();

        expect(() => mocks.listener!(snapshot)).not.toThrow();
        expect(mocks.getSessionPort).not.toHaveBeenCalled();
        expect(mocks.openCreatedTable).not.toHaveBeenCalled();
        expect(store.get(chatFillsAtom).has('job-1')).toBe(true);
    });
});
