/**
 * Apply, Undo, Reject and a merge refresh, as a window asks for them: each is
 * an operation of the chat's run session (`agentActionOperations.ts`), which
 * writes the library through its named operations and changes the session's
 * copy of the actions. Here the test's store is the session's own store, so
 * what the operation wrote is read where it wrote it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

vi.mock('../../../react/host/zotero/editNotePreviewLifecycle', () => ({
    dismissActiveEditNotePreview: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../react/utils/importItemActions', () => ({
    captureImportTarget: vi.fn(async () => ({ libraryId: 1, collectionId: null })),
}));

vi.mock('../../../src/services/duplicates/merge', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    refreshMergeProposal: vi.fn(),
}));

vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({
    agentActionsService: {
        acknowledgeActions: vi.fn().mockResolvedValue({ success: true, errors: [] }),
        updateAction: vi.fn().mockResolvedValue({ success: true, errors: [] }),
        getActionsForRun: vi.fn().mockResolvedValue([]),
    },
}));

import { refreshMergeProposal } from '../../../src/services/duplicates/merge';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { agentService } from '@beaver/agent-core/transport/agentService';
import { threadAgentActionsAtom } from '../../../react/agents/agentActions';
import { activeRunAtom, currentThreadIdAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { externalReferenceItemMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { isStaleProposal, staleProposalError } from '../../../src/services/manualActions/staleProposal';
import { mergeItemsChoicesAtom } from '../../../react/atoms/mergeItemsChoices';
import { RunSession, installRunSession } from '../../../src/services/agentRuns/runSession';
import { createSessionPort } from '../../../src/services/agentRuns/sessionPort';
import { createViewerRunHost } from '../../../src/services/agentRuns/runViewer';
import { unrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';
import { createWindowRunViewer } from '../../../react/runtime/windowRunHost';
import { agentActionsInProgressAtom } from '../../../src/services/agentRuns/chatAgentActions';
import {
    applyAgentActionsAtom,
    chatAtClick,
    inFlightAgentActionIdsAtom,
    isWrittenElsewhere,
    refreshMergeProposalsAtom,
    rejectAgentActionsAtom,
    undoAgentActionsAtom,
} from '../../../react/host/zotero/agentActionExecution';

/** The library operations the session runs, by name. */
const operations = {
    executeEditNoteAction: vi.fn(),
    executeEditNoteBatchAction: vi.fn(),
    executeCreateItemActions: vi.fn(),
    undoCreateItemActions: vi.fn(),
    executeCreateNoteAction: vi.fn(),
    executeMergeItemsAction: vi.fn(),
};

/**
 * A session whose store is `store`: the window's operations go to it, and
 * it shows its effects on the window in that store too.
 */
function sessionOn(store: ReturnType<typeof createStore>, options: { install?: boolean } = {}) {
    const viewer = createWindowRunViewer(store);
    const session = new RunSession(store, agentService, createViewerRunHost({
        viewers: () => [viewer],
        origin: () => viewer,
        issuer: () => viewer,
        viewer: () => viewer,
        owner: () => 'window',
        threadId: () => store.get(currentThreadIdAtom),
        live: () => true,
        model: () => null,
        unrecorded: () => unrecordedResults(),
    }));
    const port = createSessionPort(session);
    if (options.install !== false) installRunSession(session, port);
    return { session, port };
}

/** A store that is the shown chat's session store, with `actions`. */
function chatWith(actions: AgentAction[]) {
    const store = createStore();
    sessionOn(store);
    store.set(threadAgentActionsAtom, actions);
    return store;
}

beforeEach(() => {
    vi.clearAllMocks();
    for (const operation of Object.values(operations)) operation.mockReset();
    (globalThis as any).Zotero.Beaver = {
        ...((globalThis as any).Zotero.Beaver ?? {}),
        account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) },
        libraryOperations: {
            run: vi.fn((name: keyof typeof operations, args: unknown[]) => {
                const operation = operations[name] as (...a: unknown[]) => unknown;
                if (!operation) throw new Error(`No mock for library operation ${name}`);
                return operation(...args);
            }),
        },
    };
});

const action = (): AgentAction => ({
    id: 'note-edit-1',
    run_id: 'run-1',
    toolcall_id: 'call-1',
    action_type: 'edit_note',
    status: 'pending',
    proposed_data: {},
});

describe('note-edit action execution', () => {
    it('refuses a rejection while the same action is being applied', async () => {
        const pendingAction = action();
        const store = chatWith([pendingAction]);

        let finishApply!: (result: Record<string, unknown>) => void;
        operations.executeEditNoteAction.mockImplementationOnce(
            () => new Promise((resolve) => {
                finishApply = resolve;
            }) as any,
        );

        const applyPromise = store.set(applyAgentActionsAtom, {
            actions: [pendingAction],
            runId: pendingAction.run_id,
        });

        // Let the operation reach the note write, then reject meanwhile.
        await vi.waitFor(() => expect(finishApply).toBeTypeOf('function'));
        expect(store.get(inFlightAgentActionIdsAtom).has(pendingAction.id)).toBe(true);
        store.set(rejectAgentActionsAtom, { actions: [pendingAction] });
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('pending');

        finishApply({ library_id: 1, zotero_key: 'NOTEKEY1' });
        await applyPromise;

        expect(store.get(threadAgentActionsAtom)[0].status).toBe('applied');
        expect(store.get(inFlightAgentActionIdsAtom).has(pendingAction.id)).toBe(false);
    });
});

const createItemAction = (id: string, overrides: Partial<AgentAction> = {}): AgentAction => ({
    id,
    run_id: 'run-1',
    toolcall_id: 'call-import',
    action_type: 'create_item',
    status: 'applied',
    proposed_data: { item: {} },
    result_data: { library_id: 1, zotero_key: `KEY-${id}` },
    ...overrides,
} as AgentAction);

describe('create_item undo retry', () => {
    it('retries the items whose undo failed rather than skipping them', async () => {
        // A batch import where undoing the third item failed: it kept its
        // result_data because the item is still in the library.
        const undoneA = createItemAction('a', { status: 'undone', result_data: undefined });
        const undoneB = createItemAction('b', { status: 'undone', result_data: undefined });
        const failedC = createItemAction('c', { status: 'error' });
        const store = chatWith([undoneA, undoneB, failedC]);

        operations.undoCreateItemActions.mockResolvedValue({ successes: ['c'], failures: [] });

        const result = await store.set(undoAgentActionsAtom, {
            actions: [undoneA, undoneB, failedC],
        });

        expect(operations.undoCreateItemActions.mock.calls[0][0].map((item: AgentAction) => item.id)).toEqual(['c']);
        expect(result.undone).toEqual(['c']);
        expect(store.get(threadAgentActionsAtom).find((item) => item.id === 'c')?.status).toBe('undone');
    });

    it('leaves a failed apply alone, since it created nothing to undo', async () => {
        const failedApply = createItemAction('a', { status: 'error', result_data: undefined });
        const store = chatWith([failedApply]);

        const result = await store.set(undoAgentActionsAtom, { actions: [failedApply] });

        expect(operations.undoCreateItemActions).not.toHaveBeenCalled();
        expect(result.undone).toEqual([]);
    });
});

describe('create_item batch apply', () => {
    it('leaves an unconfirmed action out, since it may already be in the library', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const unconfirmed = createItemAction('b', {
            status: 'error',
            result_data: undefined,
            error_details: { outcome: 'unconfirmed', reason: 'no_result' },
        });
        const store = chatWith([pending, unconfirmed]);
        operations.executeCreateItemActions.mockResolvedValue({ successes: [], failures: [] } as any);

        await store.set(applyAgentActionsAtom, { actions: [pending, unconfirmed], runId: 'run-1' });

        expect(operations.executeCreateItemActions.mock.calls[0][0].map((item: AgentAction) => item.id)).toEqual(['a']);
    });

    it('records a failed batch only on the actions it attempted', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const unconfirmed = createItemAction('b', {
            status: 'error',
            result_data: undefined,
            error_details: { outcome: 'unconfirmed', reason: 'no_result' },
        });
        const store = chatWith([pending, unconfirmed]);
        operations.executeCreateItemActions.mockRejectedValue(new Error('Zotero failed'));

        const result = await store.set(applyAgentActionsAtom, { actions: [pending, unconfirmed], runId: 'run-1' });

        expect(result.failed.map((failure) => failure.actionId)).toEqual(['a']);
        const stored = store.get(threadAgentActionsAtom);
        expect(stored.find((item) => item.id === 'a')?.status).toBe('error');
        expect(stored.find((item) => item.id === 'b')?.error_details).toEqual({ outcome: 'unconfirmed', reason: 'no_result' });
    });

    it.each([
        ['the window that pressed Apply closed while the write waited in the queue', 'operation_cancelled'],
        ['the account changed while the write waited in the queue', 'account_changed'],
    ])('leaves the actions as they were when %s', async (_when, code) => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        operations.executeCreateItemActions.mockRejectedValue(Object.assign(new Error('Not run'), { code }));

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(result.applied).toEqual([]);
        expect(result.fatalError).toBeUndefined();
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('pending');
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
    });
});


const staleMerge = (overrides: Partial<AgentAction> = {}): AgentAction => ({
    id: 'merge-1',
    run_id: 'run-1',
    toolcall_id: 'call-merge',
    action_type: 'merge_items',
    status: 'error',
    proposed_data: {
        master_item_id: 'u-AAAA1111',
        other_item_ids: ['u-BBBB2222'],
        field_sources: {},
        snapshot: { 'u-AAAA1111': { title: 'Old' } },
    },
    error_message: 'Items changed since this merge was proposed. Inspect and propose the merge again.',
    error_details: { error_code: 'stale_snapshot' },
    ...overrides,
} as AgentAction);

describe('refreshing a stale merge proposal', () => {
    it('re-proposes the merge with the reviewed choices and returns it to review', async () => {
        const stale = staleMerge();
        const store = chatWith([stale]);
        store.set(mergeItemsChoicesAtom, {
            [stale.id]: { master_item_id: 'u-BBBB2222', field_sources: { title: 'u-AAAA1111' }, creators_source_item_id: null },
        });
        const fresh = {
            master_item_id: 'u-BBBB2222',
            other_item_ids: ['u-AAAA1111'],
            field_sources: { title: 'u-AAAA1111' },
            snapshot: { 'u-AAAA1111': { title: 'New' } },
        };
        vi.mocked(refreshMergeProposal).mockResolvedValue(fresh as any);

        const result = await store.set(refreshMergeProposalsAtom, { actions: [stale] });

        expect(result).toEqual({ refreshed: [stale.id], failed: [] });
        expect(vi.mocked(refreshMergeProposal).mock.calls[0][0]).toMatchObject({
            master_item_id: 'u-BBBB2222',
            other_item_ids: ['u-AAAA1111'],
            field_sources: { title: 'u-AAAA1111' },
        });
        const refreshed = store.get(threadAgentActionsAtom)[0];
        expect(refreshed.status).toBe('pending');
        expect(refreshed.proposed_data).toEqual(fresh);
        expect(refreshed.error_message).toBeUndefined();
        expect(refreshed.error_details).toBeUndefined();
        expect(store.get(inFlightAgentActionIdsAtom).size).toBe(0);
    });

    it('applies the refreshed proposal, not the stale one', async () => {
        const stale = staleMerge();
        const store = chatWith([stale]);
        const fresh = { ...stale.proposed_data, snapshot: { 'u-AAAA1111': { title: 'New' } } };
        vi.mocked(refreshMergeProposal).mockResolvedValue(fresh as any);
        operations.executeMergeItemsAction.mockResolvedValue({ changes: [] } as any);

        await store.set(refreshMergeProposalsAtom, { actions: [stale] });
        const refreshed = store.get(threadAgentActionsAtom)[0];
        await store.set(applyAgentActionsAtom, { actions: [refreshed], runId: 'run-1' });

        expect(operations.executeMergeItemsAction.mock.calls[0][0].proposed_data).toMatchObject({ snapshot: fresh.snapshot });
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('applied');
    });

    it('records why the merge could not be proposed again', async () => {
        const stale = staleMerge();
        const store = chatWith([stale]);
        vi.mocked(refreshMergeProposal).mockRejectedValue(
            Object.assign(new Error('Item u-BBBB2222 is unavailable or trashed.'), { name: 'DuplicateError', code: 'item_unavailable' }),
        );

        const result = await store.set(refreshMergeProposalsAtom, { actions: [stale] });

        expect(result.refreshed).toEqual([]);
        expect(result.failed[0]).toMatchObject({ actionId: stale.id, error: 'Item u-BBBB2222 is unavailable or trashed.' });
        const failed = store.get(threadAgentActionsAtom)[0];
        expect(failed.status).toBe('error');
        expect(failed.error_details).toMatchObject({ error_code: 'item_unavailable' });
        expect(agentActionsService.updateAction).toHaveBeenCalledWith(stale.id, expect.objectContaining({ status: 'error' }));
    });

    it('leaves merges that are not stale alone', async () => {
        const timedOut = staleMerge({ error_message: 'TimeoutError', error_details: { error_code: 'timeout' } });
        const store = chatWith([timedOut]);

        const result = await store.set(refreshMergeProposalsAtom, { actions: [timedOut] });

        expect(result).toEqual({ refreshed: [], failed: [] });
        expect(refreshMergeProposal).not.toHaveBeenCalled();
    });

    it('records what changed when an apply finds the merge stale', async () => {
        const pending = staleMerge({ status: 'pending', error_message: undefined, error_details: undefined });
        const store = chatWith([pending]);
        const stale = [{ item_id: 'u-BBBB2222', change: 'changed', fields: ['title'] }];
        operations.executeMergeItemsAction.mockRejectedValue(
            Object.assign(new Error('Items changed since this merge was proposed (u-BBBB2222: title). Inspect and propose the merge again.'), {
                name: 'DuplicateError',
                code: 'stale_snapshot',
                details: { stale_changes: stale },
            }),
        );

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(store.get(threadAgentActionsAtom)[0].error_details).toMatchObject({
            error_code: 'stale_snapshot',
            stale_changes: stale,
        });
    });
});


describe('applying a stored action from a stale view', () => {
    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValue({ success: true, errors: [] } as any);
    });

    it('does not write an action the server already has applied, and shows it as applied', async () => {
        const stale = action();
        const store = chatWith([stale]);
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([{
            id: stale.id, run_id: 'run-1', action_type: 'edit_note', status: 'applied',
            proposed_data: {}, result_data: { library_id: 1, zotero_key: 'OTHERDEVICE' },
            created_at: '', updated_at: '',
        }]);

        const result = await store.set(applyAgentActionsAtom, { actions: [stale], runId: 'run-1' });

        expect(operations.executeEditNoteAction).not.toHaveBeenCalled();
        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(result).toEqual({ applied: [], failed: [] });
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({
            status: 'applied',
            result_data: { zotero_key: 'OTHERDEVICE' },
        });
    });

    it('shows an import applied elsewhere as in the library wherever it is listed', async () => {
        const stale: AgentAction = {
            ...action(),
            id: 'import-1',
            action_type: 'import_item',
            proposed_data: { source: { kind: 'external', external_id: 'W123' } },
        };
        const store = chatWith([stale]);
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([{
            id: stale.id, run_id: 'run-1', action_type: 'import_item', status: 'applied',
            proposed_data: {}, result_data: { library_id: 1, zotero_key: 'ITEMKEY1', library_ref: 'u' },
            created_at: '', updated_at: '',
        }]);

        await store.set(applyAgentActionsAtom, { actions: [stale], runId: 'run-1' });

        expect(store.get(externalReferenceItemMappingAtom).W123).toEqual({
            library_id: 1, zotero_key: 'ITEMKEY1', library_ref: 'u',
        });
    });

    it('re-applies an action the server has as undone or rejected', async () => {
        const undone = action();
        const store = chatWith([undone]);
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([{
            id: undone.id, run_id: 'run-1', action_type: 'edit_note', status: 'undone',
            proposed_data: {}, created_at: '', updated_at: '',
        }]);
        operations.executeEditNoteAction.mockResolvedValue({ library_id: 1, zotero_key: 'NOTEKEY1' } as any);

        const result = await store.set(applyAgentActionsAtom, { actions: [undone], runId: 'run-1' });

        expect(result.applied).toEqual([undone.id]);
    });

    it('applies when the server cannot be read, leaving the acknowledgement to guard the record', async () => {
        const pending = action();
        const store = chatWith([pending]);
        vi.mocked(agentActionsService.getActionsForRun).mockRejectedValue(new Error('offline'));
        operations.executeEditNoteAction.mockResolvedValue({ library_id: 1, zotero_key: 'NOTEKEY1' } as any);

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(result.applied).toEqual([pending.id]);
    });

    it("acknowledges a user's apply only while the action has no result, and shows the server's record when it had one", async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValue({ library_id: 1, zotero_key: 'MINE' } as any);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValue({
            success: true, run_id: 'run-1', updated: 0, errors: [],
            skipped: [{ action_id: pending.id, status: 'applied', result_data: { library_id: 1, zotero_key: 'FIRST' } }],
        });

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(agentActionsService.acknowledgeActions).toHaveBeenCalledWith(
            'run-1',
            [{ action_id: pending.id, result_data: { library_id: 1, zotero_key: 'MINE' } }],
            expect.objectContaining({ onlyUnapplied: true }),
        );
        expect(result.applied).toEqual([]);
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({
            status: 'applied',
            result_data: { zotero_key: 'FIRST' },
        });
    });
});

describe('an apply whose result the transport refuses because the account changed', () => {
    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
    });

    it('ends quietly: nothing more is sent for the action under the new account', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValueOnce({ library_id: 1, zotero_key: 'NOTEKEY1' });
        vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValueOnce(
            Object.assign(new Error('The account changed during this operation'), { code: 'ACCOUNT_CHANGED' }),
        );

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(result.applied).toEqual([]);
        expect(result.fatalError).toBeUndefined();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        expect(store.get(inFlightAgentActionIdsAtom).size).toBe(0);
    });
});

describe('a proposal the library has moved away from', () => {
    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValue({ success: true, errors: [] } as any);
    });

    it('records a refused apply as a stale proposal, and applies it when the user asks to anyway', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction
            .mockRejectedValueOnce(staleProposalError('The note changed after this edit was proposed.'))
            .mockResolvedValueOnce({ library_id: 1, zotero_key: 'NOTEKEY1' } as any);

        const refused = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(refused.applied).toEqual([]);
        const failed = store.get(threadAgentActionsAtom)[0];
        expect(failed).toMatchObject({
            status: 'error',
            error_message: 'The note changed after this edit was proposed.',
            error_details: { error_code: 'stale_proposal' },
        });
        expect(isStaleProposal(failed)).toBe(true);
        expect(operations.executeEditNoteAction.mock.calls[0][2]).toEqual({ skipStaleCheck: false });

        const forced = await store.set(applyAgentActionsAtom, { actions: [failed], runId: 'run-1', skipStaleCheck: true });

        expect(operations.executeEditNoteAction.mock.calls[1][2]).toEqual({ skipStaleCheck: true });
        expect(forced.applied).toEqual([pending.id]);
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', error_details: undefined });
    });
});

describe('a refused apply on the action card', () => {
    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValue({ success: true, errors: [] } as any);
    });

    it('shows the wording written for the user, keeping the code the executor reported', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockRejectedValueOnce(Object.assign(
            new Error('Library 2 is excluded; do not retry (model wording)'),
            { code: 'library_not_searchable', userMessage: 'This library is excluded from Beaver.' },
        ));

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({
            status: 'error',
            error_message: 'This library is excluded from Beaver.',
            error_details: { error_code: 'library_not_searchable' },
        });
    });

    it("edits a note on behalf of the run's thread, with the window's citation mappings", async () => {
        const pending = action();
        const store = chatWith([pending]);
        store.set(threadRunsAtom, [{ id: 'run-1', thread_id: 'thread-of-run' } as any]);
        store.set(currentThreadIdAtom, 'thread-in-view');
        store.set(externalReferenceItemMappingAtom, { W1: { library_id: 1, zotero_key: 'CITED001' } } as any);
        operations.executeEditNoteAction.mockResolvedValueOnce({ library_id: 1, zotero_key: 'NOTEKEY1' } as any);

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(operations.executeEditNoteAction.mock.calls[0][1]).toMatchObject({
            threadId: 'thread-of-run',
            externalItemMapping: { W1: { zotero_key: 'CITED001' } },
        });
    });

    it("creates a note on behalf of the run's thread, not the thread in view", async () => {
        const pending = { ...action(), id: 'create-note-1', action_type: 'create_note' } as AgentAction;
        const store = chatWith([pending]);
        store.set(threadRunsAtom, [{ id: 'run-1', thread_id: 'thread-of-run' } as any]);
        store.set(currentThreadIdAtom, 'thread-in-view');
        operations.executeCreateNoteAction.mockResolvedValueOnce({ library_id: 1, zotero_key: 'NOTEKEY2' } as any);

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(operations.executeCreateNoteAction.mock.calls[0][1]).toBe('run-1');
        expect(operations.executeCreateNoteAction.mock.calls[0][2]).toMatchObject({ threadId: 'thread-of-run' });
    });
});

describe('item imports apply in the thread that owns the run', () => {
    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValue({ success: true, errors: [] } as any);
        operations.executeCreateItemActions.mockResolvedValue({ successes: [], failures: [] } as any);
    });

    it("passes the run's thread, not the thread in view", async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        store.set(threadRunsAtom, [{ id: 'run-1', thread_id: 'thread-of-run' } as any]);
        store.set(currentThreadIdAtom, 'thread-in-view');

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(operations.executeCreateItemActions.mock.calls[0][1]).toMatchObject({ runId: 'run-1', threadId: 'thread-of-run' });
    });

    it('uses the open thread for a streaming run that has no thread id yet', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        store.set(activeRunAtom, { id: 'run-1', thread_id: null } as any);
        store.set(currentThreadIdAtom, 'thread-open');

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(operations.executeCreateItemActions.mock.calls[0][1]).toMatchObject({ threadId: 'thread-open' });
    });

    it('passes no thread for a run the chat does not hold', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        store.set(currentThreadIdAtom, 'thread-in-view');

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(operations.executeCreateItemActions.mock.calls[0][1]).toMatchObject({ threadId: undefined });
    });
});

describe('a change made after the window moved to another chat', () => {
    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValue({ success: true, errors: [] } as any);
    });

    it('reaches the chat shown at the click, not the one shown when the apply finishes', async () => {
        const pending = action();
        const clicked = chatWith([pending]);
        let finishApply!: (result: Record<string, unknown>) => void;
        operations.executeEditNoteAction.mockImplementationOnce(() => new Promise((resolve) => { finishApply = resolve; }) as any);

        const applying = clicked.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });
        await vi.waitFor(() => expect(finishApply).toBeTypeOf('function'));
        // The window opens another chat while the write runs.
        const later = chatWith([]);
        finishApply({ library_id: 1, zotero_key: 'NOTEKEY1' });
        const result = await applying;

        expect(result.applied).toEqual([pending.id]);
        expect(clicked.get(threadAgentActionsAtom)[0]).toMatchObject({ id: pending.id, status: 'applied', result_data: { library_id: 1, zotero_key: 'NOTEKEY1' } });
        expect(later.get(threadAgentActionsAtom)).toEqual([]);
    });

    it('reaches the chat shown at the click when an undo finishes after the window moved on', async () => {
        const applied = createItemAction('a');
        const clicked = chatWith([applied]);
        let finishUndo!: () => void;
        operations.undoCreateItemActions.mockImplementationOnce(() => new Promise((resolve) => {
            finishUndo = () => resolve({ successes: ['a'], failures: [] });
        }) as any);

        const undoing = clicked.set(undoAgentActionsAtom, { actions: [applied] });
        await vi.waitFor(() => expect(finishUndo).toBeTypeOf('function'));
        const later = chatWith([]);
        finishUndo();
        await undoing;

        expect(clicked.get(threadAgentActionsAtom)[0]).toMatchObject({ id: 'a', status: 'undone' });
        expect(later.get(threadAgentActionsAtom)).toEqual([]);
    });

    it('goes to the chat of a group\'s click when the group names it', async () => {
        const pending = action();
        const clicked = chatWith([pending]);
        const chat = chatAtClick();
        const later = chatWith([]);
        operations.executeEditNoteAction.mockResolvedValueOnce({ library_id: 1, zotero_key: 'NOTEKEY9' } as any);

        await later.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1', chat });

        expect(clicked.get(threadAgentActionsAtom)[0].status).toBe('applied');
        expect(later.get(threadAgentActionsAtom)).toEqual([]);
    });
});

describe('an action another operation is writing', () => {
    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
    });

    afterEach(() => vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]));

    it('is reported as written elsewhere, which stops an ordered group; one settled already is not', async () => {
        const busy = createItemAction('busy-2', { status: 'pending', result_data: undefined });
        const settled = createItemAction('settled-2', { status: 'pending', result_data: undefined });
        const store = chatWith([busy, settled]);
        // Another window's apply holds it.
        store.set(agentActionsInProgressAtom, new Set([busy.id]));

        const refused = await store.set(applyAgentActionsAtom, { actions: [busy], runId: 'run-1' });
        expect(isWrittenElsewhere(refused, busy.id)).toBe(true);
        // Applied on another device since: left out, but not written elsewhere now.
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValueOnce([{ ...settled, status: 'applied', result_data: { zotero_key: 'X' } }] as any);
        const skipped = await store.set(applyAgentActionsAtom, { actions: [settled], runId: 'run-1' });
        expect(skipped.applied).toEqual([]);
        expect(isWrittenElsewhere(skipped, settled.id)).toBe(false);
        // The other operation still holds its action.
        expect(store.get(inFlightAgentActionIdsAtom)).toEqual(new Set([busy.id]));
    });

    it('is left out of an apply, without failing the rest', async () => {
        const busy = createItemAction('busy-1', { status: 'pending', result_data: undefined });
        const free = createItemAction('free-1', { status: 'pending', result_data: undefined });
        const store = chatWith([busy, free]);
        store.set(agentActionsInProgressAtom, new Set([busy.id]));
        operations.executeCreateItemActions.mockResolvedValue({ successes: [], failures: [] } as any);

        await store.set(applyAgentActionsAtom, { actions: [busy, free], runId: 'run-1' });

        expect(operations.executeCreateItemActions.mock.calls[0][0].map((candidate: AgentAction) => candidate.id)).toEqual([free.id]);
    });
});
