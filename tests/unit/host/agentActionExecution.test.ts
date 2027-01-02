/**
 * Apply, Undo, Reject and a merge refresh, as a window asks for them: each is
 * an operation of the chat's run session (`agentActionOperations.ts`), which
 * writes the library through its named operations and changes the session's
 * copy of the actions. Here the test's store is the session's own store, so
 * what the operation wrote is read where it wrote it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { isUndoable, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

vi.mock('../../../react/host/zotero/editNotePreviewLifecycle', () => ({
    dismissActiveEditNotePreview: vi.fn().mockResolvedValue(undefined),
    dismissEditNotePreviewOf: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../react/utils/importItemActions', () => ({
    captureImportTarget: vi.fn(async () => ({ libraryId: 1, collectionId: null })),
}));

vi.mock('../../../react/utils/annotationActions', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    writeAnnotationsInReader: vi.fn(),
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
import { writeAnnotationsInReader } from '../../../react/utils/annotationActions';
import { captureImportTarget } from '../../../react/utils/importItemActions';
import { dismissActiveEditNotePreview, dismissEditNotePreviewOf } from '../../../react/host/zotero/editNotePreviewLifecycle';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { agentService } from '@beaver/agent-core/transport/agentService';
import { ApiError, RequestTimeoutError, ServerError, SessionRefreshError } from '@beaver/agent-core/types/apiErrors';
import { threadAgentActionsAtom } from '../../../react/agents/agentActions';
import { activeRunAtom, currentThreadIdAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { externalReferenceItemMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { isStaleProposal, staleProposalError } from '../../../src/services/manualActions/staleProposal';
import { mergeItemsChoicesAtom } from '../../../react/atoms/mergeItemsChoices';
import { getSessionPort } from '../../../src/services/agentRuns/runSession';
import { openChatSession } from '../../helpers/windowRunSession';
import { ACK_TIMEOUT_MS, UnrecordedResults, unrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';
import { agentActionsInProgressAtom, applyLoadedAgentActionsAtom, beginAgentActionsReadAtom } from '../../../src/services/agentRuns/chatAgentActions';
import {
    applyAgentActionsAtom,
    linkExistingItemAtom,
    refreshMergeProposalsAtom,
    rejectAgentActionsAtom,
    undoAgentActionsAtom,
} from '../../../react/host/zotero/agentActionExecution';

/** The library operations the session runs, by name. */
const operations = {
    executeEditNoteAction: vi.fn(),
    undoEditNoteAction: vi.fn(),
    executeEditNoteBatchAction: vi.fn(),
    executeCreateItemActions: vi.fn(),
    undoCreateItemActions: vi.fn(),
    executeImportItemActions: vi.fn(),
    undoCreateAnnotationsAction: vi.fn(),
    executeCreateNoteAction: vi.fn(),
    undoCreateNoteAction: vi.fn(),
    executeMergeItemsAction: vi.fn(),
    undoMergeItemsAction: vi.fn(),
};

/** A store that is the shown chat's session store, with `actions`. */
function chatWith(actions: AgentAction[]) {
    const store = openChatSession().store;
    store.set(threadAgentActionsAtom, actions);
    return store;
}

/** The instance's kept write results, fresh for each test. */
let kept: UnrecordedResults;

/** Who is signed in: what `account.getSnapshot` reports. */
let signedIn: string | null;

/** The account's generation, which a sign-in of another account advances. */
let accountGeneration: number;

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('Zotero', { ...Zotero, Libraries: { ...Zotero.Libraries, userLibraryID: 1 } });
    for (const operation of Object.values(operations)) operation.mockReset();
    kept = new UnrecordedResults(() => {}, null);
    signedIn = 'user-1';
    accountGeneration = 1;
    (globalThis as any).Zotero.Beaver = {
        ...((globalThis as any).Zotero.Beaver ?? {}),
        agentRuns: { unrecorded: kept },
        libraryScopeInitialized: true,
        searchableLibraryIds: [1],
        account: { getGeneration: () => accountGeneration, getSnapshot: () => ({ session: signedIn ? { user: { id: signedIn } } : null }) },
        libraryOperations: {
            run: vi.fn((name: keyof typeof operations, args: unknown[]) => {
                const operation = operations[name] as (...a: unknown[]) => unknown;
                if (!operation) throw new Error(`No mock for library operation ${name}`);
                return operation(...args);
            }),
        },
    };
});

afterEach(() => {
    kept.dispose();
    vi.unstubAllGlobals();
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
        expect(store.get(agentActionsInProgressAtom).has(pendingAction.id)).toBe(true);
        store.set(rejectAgentActionsAtom, { actions: [pendingAction] });
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('pending');

        finishApply({ library_id: 1, zotero_key: 'NOTEKEY1' });
        await applyPromise;

        expect(store.get(threadAgentActionsAtom)[0].status).toBe('applied');
        expect(store.get(agentActionsInProgressAtom).has(pendingAction.id)).toBe(false);
    });
});

describe('an action the chat no longer has', () => {
    it('is not applied: a retry removed its run while the request was on its way', async () => {
        const removed = action();
        const store = chatWith([]);

        const applied = await store.set(applyAgentActionsAtom, { actions: [removed], runId: 'run-1' });

        expect(applied).toEqual({ applied: [], failed: [], inProgress: [] });
        expect(operations.executeEditNoteAction).not.toHaveBeenCalled();
    });
});

describe('rejecting a note edit', () => {
    it('closes the note preview of that edit in every window that shows the chat, and no other preview', async () => {
        const pending = action();
        const store = chatWith([pending]);

        store.set(rejectAgentActionsAtom, { actions: [pending] });

        await vi.waitFor(() => expect(store.get(threadAgentActionsAtom)[0].status).toBe('rejected'));
        expect(dismissEditNotePreviewOf).toHaveBeenCalledExactlyOnceWith([pending.id]);
        expect(dismissActiveEditNotePreview).not.toHaveBeenCalled();
    });

    it.each([
        ['applying', (store: ReturnType<typeof createStore>, edit: AgentAction) => store.set(applyAgentActionsAtom, { actions: [edit], runId: 'run-1' })],
        ['undoing', (store: ReturnType<typeof createStore>, edit: AgentAction) => store.set(undoAgentActionsAtom, { actions: [{ ...edit, status: 'applied', result_data: { zotero_key: 'NOTE1' } }] })],
    ])('closes the note preview of that edit in every window when %s it too, and no other preview', async (_label, operate) => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValue({ library_id: 1, zotero_key: 'NOTE1' });

        await operate(store, pending);

        expect(dismissEditNotePreviewOf).toHaveBeenCalledExactlyOnceWith([pending.id]);
        expect(dismissActiveEditNotePreview).not.toHaveBeenCalled();
    });

    it('leaves the preview of an edit another operation is writing', async () => {
        const pending = action();
        const store = chatWith([pending]);
        store.set(agentActionsInProgressAtom, new Set([pending.id]));

        store.set(rejectAgentActionsAtom, { actions: [pending] });
        await Promise.resolve();

        expect(dismissEditNotePreviewOf).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('pending');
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

describe('undo of a merge another merge built on', () => {
    it('is refused until the later merge is undone', async () => {
        const merge = (id: string, before: string, after: string): AgentAction => ({
            ...action(),
            id,
            action_type: 'merge_items',
            status: 'applied',
            result_data: {
                master_item_id: 'u-A',
                preview: { members: [{ item_id: 'u-A', title: `Paper ${id}` }] },
                changes: [{ item_id: 'u-A', before: { relations: { r: before } }, after: { relations: { r: after } } }],
            },
        } as unknown as AgentAction);
        const [first, later] = [merge('first', '1', '2'), merge('later', '2', '3')];
        const store = chatWith([first, later]);

        const refused = await store.set(undoAgentActionsAtom, { actions: [first] });
        expect(refused.failed[0].error).toContain('"Paper later"');
        expect(operations.undoMergeItemsAction).not.toHaveBeenCalled();

        expect((await store.set(undoAgentActionsAtom, { actions: [later] })).undone).toEqual(['later']);
        const retry = store.get(threadAgentActionsAtom).find(({ id }) => id === 'first')!;
        expect((await store.set(undoAgentActionsAtom, { actions: [retry] })).undone).toEqual(['first']);
    });
});

describe('create_item undo retry', () => {
    it.each([{ zotero_key: 'REPLACED' }, { library_id: 7 }, { linked: true }])(
        'refreshes a changed result without deleting the old item or clearing the new result (%o)', async change => {
            const displayed = createItemAction('a', { result_data: { library_id: 1, zotero_key: 'KEY-a', collection_ids: [] } });
            const store = chatWith([displayed]);
            const replacement = { ...displayed.result_data, ...change };
            vi.mocked(agentActionsService.getActionsForRun).mockResolvedValueOnce([{ ...displayed, result_data: replacement }] as any);

            const result = await store.set(undoAgentActionsAtom, { actions: [displayed] });

            expect(result.undone).toEqual([]);
            expect(operations.undoCreateItemActions).not.toHaveBeenCalled();
            expect(agentActionsService.updateAction).not.toHaveBeenCalled();
            expect(store.get(threadAgentActionsAtom)[0].result_data).toMatchObject(replacement);
        },
    );

    it('accepts the same item stored with legacy field names and a portable library reference', async ({ onTestFinished }) => {
        const libraries = Zotero.Libraries;
        (Zotero as any).Libraries = { ...libraries, userLibraryID: 1 };
        onTestFinished(() => { (Zotero as any).Libraries = libraries; });
        const displayed = createItemAction('a', { result_data: { library_id: 1, zotero_key: 'KEY-a', collection_ids: [] } });
        const store = chatWith([displayed]);
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValueOnce([{
            ...displayed, result_data: { itemKey: 'KEY-a', libraryRef: 'u', libraryId: 99, collection_ids: [] },
        }] as any);
        operations.undoCreateItemActions.mockResolvedValueOnce({ successes: ['a'], failures: [] });
        expect((await store.set(undoAgentActionsAtom, { actions: [displayed] })).undone).toEqual(['a']);
    });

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

    it('keeps the item busy until the server has the undo', async () => {
        const applied = createItemAction('a');
        const store = chatWith([applied]);
        operations.undoCreateItemActions.mockResolvedValue({ successes: ['a'], failures: [] });
        let persist!: () => void;
        vi.mocked(agentActionsService.updateAction).mockImplementationOnce(
            () => new Promise((resolve) => { persist = () => resolve({ success: true, errors: [] } as any); }),
        );

        const undo = store.set(undoAgentActionsAtom, { actions: [applied] });
        await vi.waitFor(() => expect(agentActionsService.updateAction).toHaveBeenCalled());

        expect(store.get(threadAgentActionsAtom)[0].status).toBe('undone');
        expect(store.get(agentActionsInProgressAtom).has('a')).toBe(true);
        persist();
        await undo;
        expect(store.get(agentActionsInProgressAtom).has('a')).toBe(false);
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
        expect(store.get(agentActionsInProgressAtom).size).toBe(0);
    });

    it('requires a server check before applying a refreshed merge after a failure', async () => {
        const stale = staleMerge();
        const store = chatWith([stale]);
        const fresh = { ...stale.proposed_data, snapshot: { 'u-AAAA1111': { title: 'New' } } };
        vi.mocked(refreshMergeProposal).mockResolvedValue(fresh as any);
        operations.executeMergeItemsAction.mockResolvedValue({ changes: [] } as any);

        await store.set(refreshMergeProposalsAtom, { actions: [stale] });
        const refreshed = store.get(threadAgentActionsAtom)[0];
        const read = vi.mocked(agentActionsService.getActionsForRun);
        read.mockRejectedValueOnce(new Error('offline'));
        const blocked = await store.set(applyAgentActionsAtom, { actions: [refreshed], runId: 'run-1' });
        expect(blocked.failed).toMatchObject([{ actionId: stale.id }]);
        expect(operations.executeMergeItemsAction).not.toHaveBeenCalled();

        read.mockResolvedValueOnce([stale] as any);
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
        expect(agentActionsService.updateAction).toHaveBeenCalledWith(stale.id, expect.objectContaining({ status: 'error' }), expect.anything());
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
            proposed_data: {}, created_at: '', updated_at: '2026-01-01T00:00:00Z',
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

    const accountChangesTo = (next: string | null) => {
        vi.mocked(agentActionsService.acknowledgeActions).mockImplementationOnce(async () => {
            signedIn = next;
            throw Object.assign(new Error('The account changed during this operation'), { code: 'ACCOUNT_CHANGED' });
        });
    };

    it('ends quietly: nothing more is sent for the action under the new account, and the result is kept for the account that applied it', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValueOnce({ library_id: 1, zotero_key: 'NOTEKEY1' });
        accountChangesTo('user-2');

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(result.applied).toEqual([]);
        expect(result.fatalError).toBeUndefined();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        expect(store.get(agentActionsInProgressAtom).size).toBe(0);
        // Neither shown nor sent under the account signed in now.
        expect(kept.get(pending.id)).toBeUndefined();
        // Back on the account that applied it: shown applied and sent, never applied again.
        signedIn = 'user-1';
        expect(kept.get(pending.id)).toMatchObject({ userId: 'user-1', resultData: { library_id: 1, zotero_key: 'NOTEKEY1' } });
        kept.forget([pending.id]);
    });

    it("keeps the result for the account that applied it when it signed out, as a run's own write", async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValueOnce({ library_id: 1, zotero_key: 'NOTEKEY1' });
        accountChangesTo(null);

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(result.applied).toEqual([]);
        expect(result.fatalError).toBeUndefined();
        signedIn = 'user-1';
        expect(kept.get(pending.id)?.resultData).toEqual({ library_id: 1, zotero_key: 'NOTEKEY1' });
    });
});

describe('an apply whose acknowledgement gets no answer from the server', () => {
    const networkError = () => new SessionRefreshError('Network request failed', 0, 'Network Error');
    const result = { library_id: 1, zotero_key: 'NOTEKEY1' };

    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
    });

    it.each([
        ['a network failure', networkError],
        ['a timeout', () => new RequestTimeoutError('Request timed out after 20000ms')],
        ['a server error', () => new ServerError('Server error: 502 - Bad Gateway')],
        ['a rate limit, which recorded nothing', () => new ApiError(429, 'Too Many Requests')],
    ])('keeps the result after %s: applied with Undo, and sent until the server has it', async (_label, failure) => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValueOnce(result);
        vi.mocked(agentActionsService.acknowledgeActions)
            .mockRejectedValueOnce(failure())
            .mockResolvedValueOnce({ success: true, run_id: 'run-1', updated: 1, errors: [], skipped: [] });

        const applied = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(applied).toEqual({ applied: [pending.id], failed: [] });
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: result });
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        // Sent again, recorded only while nothing decided the action since.
        await vi.waitFor(() => expect(agentActionsService.acknowledgeActions).toHaveBeenCalledTimes(2));
        expect(vi.mocked(agentActionsService.acknowledgeActions).mock.calls[1]).toEqual([
            'run-1',
            [{ action_id: pending.id, result_data: result }],
            expect.objectContaining({ onlyUndecided: true }),
        ]);
        await vi.waitFor(() => expect(kept.get(pending.id)).toBeUndefined());
    });

    it('gives up on a stalled acknowledgement at its deadline and keeps the result', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValueOnce(result);
        // The server never answers: only the request's own deadline ends the wait.
        vi.mocked(agentActionsService.acknowledgeActions).mockImplementationOnce((_runId, _links, options) => new Promise((_resolve, reject) => {
            if (options?.timeoutMs) setTimeout(() => reject(new RequestTimeoutError(`Request timed out after ${options.timeoutMs}ms`)), options.timeoutMs);
        }));
        vi.useFakeTimers();
        try {
            const applying = store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });
            await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS);
            expect((await applying).applied).toEqual([pending.id]);
            expect(store.get(agentActionsInProgressAtom).size).toBe(0);
            // Kept, and sent again for the server to record.
            expect(vi.mocked(agentActionsService.acknowledgeActions).mock.calls[1]?.[2]).toMatchObject({ onlyUndecided: true });
        } finally {
            vi.useRealTimers();
        }
    });

    it("does not send the result under an account that signed in during the write", async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockImplementationOnce(async () => {
            accountGeneration = 2;
            signedIn = 'user-2';
            return result;
        });

        const applied = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(applied.applied).toEqual([]);
        expect(applied.fatalError).toBeUndefined();
        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        // Another account's result is not kept for it.
        expect(kept.get(pending.id)).toBeUndefined();
    });

    it('keeps the result for its account when it signed out during the write, and leaves the card as it was', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockImplementationOnce(async () => {
            accountGeneration = 2;
            signedIn = null;
            return result;
        });

        const applied = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(applied.applied).toEqual([]);
        expect(applied.fatalError).toBeUndefined();
        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0].status).not.toBe('error');
        signedIn = 'user-1';
        expect(kept.get(pending.id)?.resultData).toEqual(result);
    });

    it('does not dispatch the acknowledgement once another account signed in while it waited', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValueOnce(result);
        // The account changes while the request waits on authentication;
        // the transport asks the guard right before it dispatches.
        vi.mocked(agentActionsService.acknowledgeActions).mockImplementationOnce(async (_runId, _links, options) => {
            accountGeneration = 2;
            signedIn = 'user-2';
            options?.assertDispatch?.();
            return { success: true, run_id: 'run-1', updated: 1, errors: [], skipped: [] };
        });

        const applied = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(applied.applied).toEqual([]);
        expect(applied.fatalError).toBeUndefined();
        expect(kept.get(pending.id)).toBeUndefined();
    });

    it('keeps the results of a batch whose actions all waited for their record', async () => {
        const first = createItemAction('a', { status: 'pending', result_data: undefined });
        const second = createItemAction('b', { status: 'pending', result_data: undefined });
        const store = chatWith([first, second]);
        operations.executeCreateItemActions.mockResolvedValueOnce({
            successes: [
                { action: first, result: { library_id: 1, zotero_key: 'KEY-a' } },
                { action: second, result: { library_id: 1, zotero_key: 'KEY-b' } },
            ],
            failures: [],
        } as any);
        vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValue(networkError());

        const applied = await store.set(applyAgentActionsAtom, { actions: [first, second], runId: 'run-1' });

        expect(applied.applied).toEqual(['a', 'b']);
        expect(kept.get('a')?.resultData).toEqual({ library_id: 1, zotero_key: 'KEY-a' });
        expect(kept.get('b')?.resultData).toEqual({ library_id: 1, zotero_key: 'KEY-b' });
        kept.forget(['a', 'b']);
    });

    it('blocks re-apply after an offline Undo until it can verify the server decision', async () => {
        const applied: AgentAction = { ...action(), action_type: 'create_note', status: 'applied', result_data: result };
        const store = chatWith([applied]);
        const read = vi.mocked(agentActionsService.getActionsForRun).mockRejectedValue(networkError());
        vi.mocked(agentActionsService.updateAction).mockRejectedValueOnce(networkError());
        expect((await store.set(undoAgentActionsAtom, { actions: [applied] })).undone).toEqual([applied.id]);
        const prior = store.get(threadAgentActionsAtom)[0];
        expect(prior.status).toBe('undone');
        operations.executeCreateNoteAction.mockResolvedValue({ ...result, zotero_key: 'NEWNOTE2' });
        const apply = () => store.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });

        const blocked = await apply();
        expect(operations.executeCreateNoteAction).not.toHaveBeenCalled();
        expect(blocked.failed).toMatchObject([{ actionId: prior.id, error: expect.stringContaining('check') }]);
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('undone');
        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(agentActionsService.updateAction).toHaveBeenCalledOnce();

        read.mockResolvedValue([{ ...prior, updated_at: '2026-01-01T00:00:00Z' }] as any);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValueOnce({ success: true, run_id: prior.run_id, updated: 1, errors: [] });
        expect((await apply()).applied).toEqual([prior.id]);
        expect(operations.executeCreateNoteAction).toHaveBeenCalledOnce();
    });

    it('allows a first Apply offline in the same batch as a blocked re-apply', async () => {
        const first = createItemAction('a', { status: 'pending', result_data: undefined });
        const second = createItemAction('b', { status: 'rejected', result_data: undefined });
        const store = chatWith([first, second]);
        vi.mocked(agentActionsService.getActionsForRun).mockRejectedValue(networkError());
        vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValue(networkError());
        operations.executeCreateItemActions.mockResolvedValueOnce({
            successes: [{ action: first, result: { library_id: 1, zotero_key: 'KEY-a' } }], failures: [],
        });
        const answer = await store.set(applyAgentActionsAtom, { actions: [first, { ...second, status: 'pending' }], runId: 'run-1' });
        expect(operations.executeCreateItemActions.mock.calls[0][0]).toEqual([first]);
        expect(answer.applied).toEqual(['a']);
        expect(answer.failed).toMatchObject([{ actionId: 'b' }]);
        expect(kept.get('a')?.resultData.zotero_key).toBe('KEY-a');
    });

    it('requires a server row to retry a failed action even when the card has a timestamp', async () => {
        const failed: AgentAction = { ...action(), status: 'error', updated_at: '2026-01-01T00:00:00Z' };
        const store = chatWith([failed]);
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...failed, updated_at: '' }] as any);
        const retry = () => store.set(applyAgentActionsAtom, { actions: [failed], runId: failed.run_id });
        expect((await retry()).failed).toMatchObject([{ actionId: failed.id }]);
        expect(operations.executeEditNoteAction).not.toHaveBeenCalled();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();

        operations.executeEditNoteAction.mockResolvedValueOnce(result);
        vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValueOnce(networkError());
        await retry();
        expect(operations.executeEditNoteAction).toHaveBeenCalledOnce();
        expect(kept.get(failed.id)?.localOnly).toBe(true);
    });

    it('keeps the new note when a history read from before Undo returns the old applied note', async () => {
        const old: AgentAction = { ...action(), action_type: 'create_note', status: 'applied', result_data: result };
        const store = chatWith([old]);
        const ticket = store.set(beginAgentActionsReadAtom);
        const prior = { ...old, status: 'undone' as const, result_data: undefined, updated_at: '2026-01-01T00:00:00Z' };
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValueOnce([old] as any).mockResolvedValue([prior] as any);
        expect((await store.set(undoAgentActionsAtom, { actions: [old] })).undone).toEqual([old.id]);
        const replacement = { ...result, zotero_key: 'NEWNOTE2' };
        operations.executeCreateNoteAction.mockResolvedValueOnce(replacement);
        vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValueOnce(networkError());
        await store.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        store.set(applyLoadedAgentActionsAtom, [old], ticket, [old.run_id]);
        expect(store.get(threadAgentActionsAtom)[0].result_data).toEqual(replacement);

        const reopened = chatWith([]);
        reopened.set(applyLoadedAgentActionsAtom, [prior], reopened.set(beginAgentActionsReadAtom), [old.run_id]);
        expect(reopened.get(threadAgentActionsAtom)[0].result_data).toEqual(replacement);
    });

    it.each(['undone', 'rejected', 'error'] as const)('does not write twice after re-applying from %s, losing the acknowledgement and loading stale history', async (status) => {
        const prior: AgentAction = { ...action(), action_type: 'create_note', status, updated_at: '2026-01-01T00:00:00Z' };
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([prior] as any);
        const store = chatWith([prior]);
        operations.executeCreateNoteAction.mockResolvedValue(result);
        const ack = vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValue(networkError());
        const applied = await store.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        expect(applied.applied).toEqual([]);
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();

        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({
            status: 'error', result_data: result, error_details: { error_code: 'ack_not_recorded' },
        });
        kept.resume();
        const reopened = chatWith([]);
        reopened.set(applyLoadedAgentActionsAtom, [prior], reopened.set(beginAgentActionsReadAtom), [prior.run_id]);
        const shown = reopened.get(threadAgentActionsAtom)[0];
        expect(shown).toMatchObject({ status: 'error', result_data: result });
        await reopened.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        expect(operations.executeCreateNoteAction).toHaveBeenCalledTimes(1);

        expect((await reopened.set(undoAgentActionsAtom, { actions: [shown] })).undone).toEqual([prior.id]);
        expect(operations.undoCreateNoteAction).toHaveBeenCalledWith(expect.objectContaining({ result_data: result }));
        expect(reopened.get(threadAgentActionsAtom)[0].status).toBe('undone');
        expect(kept.get(prior.id)).toBeUndefined();
        kept.resume();
        expect(ack).toHaveBeenCalledOnce();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
    });

    it('restores local Undo if library access finished loading during the server check', async () => {
        const prior: AgentAction = { ...action(), status: 'undone', action_type: 'create_note' };
        const beaver = (globalThis as any).Zotero.Beaver;
        let stored = '';
        const storage = { read: () => stored, write: (value: string) => { stored = value; } };
        beaver.agentRuns.unrecorded = kept = new UnrecordedResults(() => {}, storage);
        const store = chatWith([prior]);
        beaver.libraryScopeInitialized = false;
        vi.mocked(agentActionsService.getActionsForRun).mockImplementationOnce(async () => {
            beaver.libraryScopeInitialized = true;
            return [prior] as any;
        });
        operations.executeCreateNoteAction.mockResolvedValueOnce(result);
        await store.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        expect(operations.executeCreateNoteAction).toHaveBeenCalledOnce();
        kept.dispose();
        beaver.agentRuns.unrecorded = kept = new UnrecordedResults(() => {}, storage);
        kept.resume();
        expect(kept.get(prior.id)).toMatchObject({ localOnly: true, resultData: result });
        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
    });

    it('keeps local Undo across restart for the original account when an unrelated library is excluded', async () => {
        const prior: AgentAction = { ...action(), status: 'undone', action_type: 'create_note', updated_at: '2026-01-01T00:00:00Z' };
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([prior] as any);
        const beaver = (globalThis as any).Zotero.Beaver;
        let stored = '';
        const storage = { read: () => stored, write: (value: string) => { stored = value; } };
        beaver.searchableLibraryIds = [1, 2];
        beaver.agentRuns.unrecorded = kept = new UnrecordedResults(() => {}, storage);
        const store = chatWith([prior]);
        operations.executeCreateNoteAction.mockResolvedValue(result);
        const ack = vi.mocked(agentActionsService.acknowledgeActions).mockImplementationOnce(async () => {
            beaver.searchableLibraryIds = [1];
            throw networkError();
        });
        const applied = await store.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        expect(applied.applied).toEqual([]);
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0].result_data).toEqual(result);
        // Clients that only know retryable entries require a library list.
        expect(JSON.parse(stored)[0][1]).toMatchObject({ localOnly: true, libraries: null });
        kept.dispose();

        beaver.agentRuns.unrecorded = kept = new UnrecordedResults(() => {}, storage);
        kept.dropExcluded();
        const reopened = chatWith([]);
        const load = () => {
            reopened.set(applyLoadedAgentActionsAtom, [prior], reopened.set(beginAgentActionsReadAtom), [prior.run_id]);
            kept.resume();
            return reopened.get(threadAgentActionsAtom)[0];
        };
        expect(load()).toMatchObject({ status: 'error', result_data: result });
        await reopened.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        signedIn = 'user-2';
        expect(load()).toEqual(prior);
        expect(ack).toHaveBeenCalledOnce();

        signedIn = 'user-1';
        const restored = load();
        expect(restored).toMatchObject({ status: 'error', result_data: result, error_details: { error_code: 'ack_not_recorded' } });
        expect(isUndoable(restored)).toBe(true);
        expect(agentActionsService.getActionsForRun).toHaveBeenCalledOnce();
        expect((await reopened.set(undoAgentActionsAtom, { actions: [restored] })).undone).toEqual([prior.id]);
        expect(stored).toBe('');
        expect(ack).toHaveBeenCalledOnce();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        expect(operations.executeCreateNoteAction).toHaveBeenCalledOnce();
    });

    it.each(['missing', 'refused', 'error'] as const)('retains the result locally when acknowledgement reports %s and accepts a later server result', async (kind) => {
        const prior: AgentAction = { ...action(), status: 'rejected', updated_at: '2026-01-01T00:00:00Z' };
        const store = chatWith([prior]);
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([prior] as any);
        operations.executeEditNoteAction.mockResolvedValue(result);
        const ack = vi.mocked(agentActionsService.acknowledgeActions);
        if (kind === 'refused') ack.mockRejectedValueOnce(new ApiError(422, 'Unprocessable Entity'));
        else ack.mockResolvedValueOnce({
            success: true, run_id: prior.run_id, updated: 0,
            errors: kind === 'error' ? [{ action_id: prior.id, code: 'not_found', detail: 'gone' }] : [],
            skipped: kind === 'missing' ? [{ action_id: prior.id, status: null, result_data: null }] : [],
        });
        await store.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'error', result_data: result });
        expect(kept.get(prior.id)?.localOnly).toBe(true);
        const newer: AgentAction = { ...prior, status: 'applied', result_data: { ...result, zotero_key: 'NEWER001' } };
        store.set(applyLoadedAgentActionsAtom, [newer], store.set(beginAgentActionsReadAtom), [prior.run_id]);
        expect(store.get(threadAgentActionsAtom)[0]).toEqual(newer);
        expect(kept.get(prior.id)).toBeUndefined();
        expect(ack).toHaveBeenCalledOnce();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
    });

    it('refreshes the card instead of undoing a different server result', async () => {
        const prior: AgentAction = { ...action(), status: 'undone', updated_at: '2026-01-01T00:00:00Z' };
        const store = chatWith([prior]);
        const newer = { ...result, zotero_key: 'NEWER001' };
        vi.mocked(agentActionsService.getActionsForRun)
            .mockResolvedValueOnce([prior] as any)
            .mockResolvedValue([{ ...prior, status: 'applied', result_data: newer }] as any);
        vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValueOnce(networkError());
        operations.executeEditNoteAction.mockResolvedValueOnce(result);
        await store.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        const shown = store.get(threadAgentActionsAtom)[0];
        expect((await store.set(undoAgentActionsAtom, { actions: [shown] })).undone).toEqual([]);
        expect(operations.undoEditNoteAction).not.toHaveBeenCalled();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        expect(kept.get(prior.id)).toBeUndefined();
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: newer });
    });

    it('keeps Undo local when a newer decision has the same status as the verified one', async () => {
        const prior: AgentAction = { ...action(), status: 'undone', updated_at: '2026-01-01T00:00:00Z' };
        const store = chatWith([prior]);
        operations.executeEditNoteAction.mockResolvedValue(result);
        vi.mocked(agentActionsService.getActionsForRun)
            .mockResolvedValueOnce([prior] as any)
            .mockResolvedValue([{ ...prior, updated_at: '2026-01-02T00:00:00Z' }] as any);
        const ack = vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValue(networkError());
        await store.set(applyAgentActionsAtom, { actions: [prior], runId: prior.run_id });
        expect(kept.get(prior.id)?.localOnly).toBe(true);
        expect(ack).toHaveBeenCalledOnce();
        store.set(applyLoadedAgentActionsAtom, [prior], store.set(beginAgentActionsReadAtom), [prior.run_id]);
        const shown = store.get(threadAgentActionsAtom)[0];
        expect(shown).toMatchObject({ status: 'error', result_data: result });
        expect((await store.set(undoAgentActionsAtom, { actions: [shown] })).undone).toEqual([prior.id]);
        expect(kept.get(prior.id)).toBeUndefined();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
    });

    it('shows a refused first apply as an error keeping its result on the server', async () => {
        const decided = action();
        const store = chatWith([decided]);
        operations.executeEditNoteAction.mockResolvedValueOnce(result);
        vi.mocked(agentActionsService.acknowledgeActions).mockRejectedValueOnce(new ApiError(422, 'Unprocessable Entity'));

        const applied = await store.set(applyAgentActionsAtom, { actions: [decided], runId: 'run-1' });

        expect(applied.applied).toEqual([]);
        const shown = store.get(threadAgentActionsAtom)[0];
        expect(shown).toMatchObject({ status: 'error', result_data: result });
        expect(isUndoable(shown)).toBe(true);
        // The server's record keeps the result, so a reload offers Undo, not Apply.
        expect(agentActionsService.updateAction).toHaveBeenCalledWith(decided.id, expect.objectContaining({ status: 'error', result_data: result }), expect.objectContaining({ assertDispatch: expect.any(Function) }));
        expect(kept.get(decided.id)).toBeUndefined();

        // A second press of Apply writes nothing.
        operations.executeEditNoteAction.mockClear();
        await store.set(applyAgentActionsAtom, { actions: [shown], runId: 'run-1' });
        expect(operations.executeEditNoteAction).not.toHaveBeenCalled();
    });

    it('keeps the write local when access is revoked while the acknowledgement authenticates', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValueOnce(result);
        const dispatched = vi.fn();
        vi.mocked(agentActionsService.acknowledgeActions).mockImplementationOnce(async (_runId, _links, options) => {
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
            options!.assertDispatch!();
            dispatched();
            return { success: true, run_id: 'run-1', updated: 1, errors: [] };
        });
        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });
        expect(dispatched).not.toHaveBeenCalled();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'error', result_data: result });
        expect(kept.get(pending.id)).toBeUndefined();
    });

    it('withholds the acknowledgement when a library left the scope during the write', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockImplementationOnce(async () => {
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
            return result;
        });
        const applied = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(applied.applied).toEqual([]);
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'error', result_data: result });
        expect(kept.get(pending.id)).toBeUndefined();
        // The result of a library no longer searchable does not leave this computer.
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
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

        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValueOnce([{ ...failed, updated_at: '2026-01-01T00:00:00Z' }] as any);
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

    it("edits a note on behalf of the run's thread, with the session's citation mappings", async () => {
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

    it('passes the destination captured at the click to the import', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1', importTarget: { libraryId: 7, collectionId: null } });

        expect(captureImportTarget).not.toHaveBeenCalled();
        expect(operations.executeCreateItemActions.mock.calls[0][1]).toMatchObject({ libraryId: 7, collectionId: null });
    });

    it('passes no destination when the caller says the import takes none', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1', importTarget: null });

        expect(captureImportTarget).not.toHaveBeenCalled();
        expect(operations.executeCreateItemActions.mock.calls[0][1]).not.toHaveProperty('libraryId');
    });

    it('writes nothing when the account changes while the server is read', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        // The library operations refuse a write once the account changed, as the real ones do.
        const run = (globalThis as any).Zotero.Beaver.libraryOperations.run;
        (globalThis as any).Zotero.Beaver.libraryOperations.run = vi.fn((name: string, args: unknown[], mutation?: { assertCurrent?: () => void }) => {
            mutation?.assertCurrent?.();
            return run(name, args);
        });
        vi.mocked(agentActionsService.getActionsForRun).mockImplementationOnce(async () => { accountGeneration = 2; return []; });

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(result.applied).toEqual([]);
        expect(operations.executeCreateItemActions).not.toHaveBeenCalled();
        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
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
        const chat = getSessionPort();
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
        expect(refused.inProgress).toContain(busy.id);
        // Applied on another device since: left out, but not written elsewhere now.
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValueOnce([{ ...settled, status: 'applied', result_data: { zotero_key: 'X' } }] as any);
        const skipped = await store.set(applyAgentActionsAtom, { actions: [settled], runId: 'run-1' });
        expect(skipped.applied).toEqual([]);
        expect(skipped.inProgress ?? []).not.toContain(settled.id);
        // The other operation still holds its action.
        expect(store.get(agentActionsInProgressAtom)).toEqual(new Set([busy.id]));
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

describe('an acknowledgement the server answers without recording', () => {
    const result = { library_id: 1, zotero_key: 'NOTEKEY1' };

    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
    });

    it('keeps the result of an action that waited for its record, as when the server does not answer', async () => {
        const pending = action();
        const store = chatWith([pending]);
        operations.executeEditNoteAction.mockResolvedValueOnce(result);
        vi.mocked(agentActionsService.acknowledgeActions)
            .mockResolvedValueOnce({ success: false, run_id: 'run-1', updated: 0, errors: [{ action_id: pending.id, code: 'not_found', detail: 'gone' }] })
            .mockResolvedValueOnce({ success: true, run_id: 'run-1', updated: 1, errors: [], skipped: [] });

        const applied = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(applied).toEqual({ applied: [pending.id], failed: [] });
        // Sent again by the kept results, until the server has it.
        await vi.waitFor(() => expect(agentActionsService.acknowledgeActions).toHaveBeenCalledTimes(2));
        expect(vi.mocked(agentActionsService.acknowledgeActions).mock.calls[1][2]).toMatchObject({ onlyUndecided: true });
    });

    it('only retries first applies from a mixed batch, keeping re-applies local', async () => {
        const first = createItemAction('a', { status: 'pending', result_data: undefined });
        const second = createItemAction('b', { status: 'undone', result_data: undefined });
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([{ ...second, updated_at: '2026-01-01T00:00:00Z' }] as any);
        const store = chatWith([first, second]);
        operations.executeCreateItemActions.mockResolvedValueOnce({
            successes: [first, second].map((item) => ({ action: item, result: { library_id: 1, zotero_key: item.id } })),
            failures: [],
        });
        const ack = vi.mocked(agentActionsService.acknowledgeActions)
            .mockResolvedValueOnce({ success: false, run_id: 'run-1', updated: 0, errors: [] })
            .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] });
        const applied = await store.set(applyAgentActionsAtom, { actions: [first, second], runId: 'run-1' });
        expect(applied.applied).toEqual(['a']);
        expect(store.get(threadAgentActionsAtom)[1]).toMatchObject({ status: 'error', result_data: { zotero_key: 'b' } });
        await vi.waitFor(() => expect(kept.get('a')).toBeUndefined());
        kept.resume();
        expect(ack).toHaveBeenCalledTimes(2);
        expect(ack.mock.calls.slice(1).map(([, links, options]) => [
            links.map((link) => link.action_id), !!options?.onlyUndecided, !!options?.onlyUnapplied,
        ])).toEqual([[['a'], true, false]]);
        expect(operations.executeCreateItemActions).toHaveBeenCalledOnce();
    });

    it('does not report as applied an action of a batch the server reports an error for', async () => {
        const first = createItemAction('a', { status: 'pending', result_data: undefined });
        const second = createItemAction('b', { status: 'pending', result_data: undefined });
        const store = chatWith([first, second]);
        operations.executeCreateItemActions.mockResolvedValueOnce({
            successes: [
                { action: first, result: { library_id: 1, zotero_key: 'KEY-a' } },
                { action: second, result: { library_id: 1, zotero_key: 'KEY-b' } },
            ],
            failures: [],
        } as any);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValueOnce({
            success: true, run_id: 'run-1', updated: 1, errors: [{ action_id: 'b', code: 'not_found', detail: 'gone' }],
        });

        const applied = await store.set(applyAgentActionsAtom, { actions: [first, second], runId: 'run-1' });

        expect(applied.applied).toEqual(['a']);
        const shown = store.get(threadAgentActionsAtom);
        expect(shown[0].status).toBe('applied');
        expect(shown[1]).toMatchObject({ status: 'error', result_data: { zotero_key: 'KEY-b' }, error_details: { error_code: 'ack_not_recorded' } });
    });

    it('rechecks scope before sending duplicate details and unrecorded results', async () => {
        const first = createItemAction('a', { status: 'pending', result_data: undefined });
        const second = createItemAction('b', { status: 'pending', result_data: undefined });
        const store = chatWith([first, second]);
        operations.executeCreateItemActions.mockResolvedValueOnce({
            successes: [{ action: first, result }],
            failures: [{ action: second, error: 'Duplicate', errorDetails: { existing_item: result } }],
        } as any);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValueOnce({
            success: true, run_id: 'run-1', updated: 0, errors: [{ action_id: 'a', code: 'not_found', detail: 'gone' }],
        });
        await store.set(applyAgentActionsAtom, { actions: [first, second], runId: 'run-1' });
        const updates = vi.mocked(agentActionsService.updateAction).mock.calls;
        expect(updates.map(([id]) => id)).toEqual(['a', 'b']);
        for (const [, , options] of updates) expect(options!.assertDispatch!).not.toThrow();
        (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
        for (const [, , options] of updates) expect(options!.assertDispatch!).toThrow('library was excluded');
    });

    it('does not create an item a second time for an action whose item is in the library but not recorded', async () => {
        const notRecorded = createItemAction('a', {
            status: 'error',
            result_data: { library_id: 1, zotero_key: 'KEY-a' },
            error_details: { error_code: 'ack_not_recorded' },
        });
        const store = chatWith([notRecorded]);

        await store.set(applyAgentActionsAtom, { actions: [notRecorded], runId: 'run-1' });

        expect(operations.executeCreateItemActions).not.toHaveBeenCalled();
    });
});

describe('items a window imports', () => {
    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
        vi.mocked(captureImportTarget).mockResolvedValue({ libraryId: 1, collectionId: 7 });
    });

    it.each(['create_item', 'import_item', 'create_parent_item'])('go to the library and collection the window shows when a %s names none', async (actionType) => {
        const pending = createItemAction('a', { action_type: actionType, status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        const execute = actionType === 'create_item' ? operations.executeCreateItemActions : operations.executeImportItemActions;
        execute.mockResolvedValueOnce({ successes: [], failures: [] });

        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(execute.mock.calls[0][1]).toMatchObject({ libraryId: 1, collectionId: 7 });
    });

    it('shows an import in the library wherever the reference is listed before the server records it', async () => {
        const pending: AgentAction = {
            ...createItemAction('a', { status: 'pending', result_data: undefined }),
            action_type: 'import_item',
            proposed_data: { source: { kind: 'external', external_id: 'W7' } },
        };
        const store = chatWith([pending]);
        const written = { library_id: 1, zotero_key: 'NEWKEY12', library_ref: 'u' };
        operations.executeImportItemActions.mockResolvedValueOnce({ successes: [{ action: pending, result: written }], failures: [] });
        let finishAck!: (response: any) => void;
        vi.mocked(agentActionsService.acknowledgeActions).mockImplementationOnce(() => new Promise((resolve) => { finishAck = resolve; }));

        const applying = store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });
        await vi.waitFor(() => expect(finishAck).toBeTypeOf('function'));

        expect(store.get(externalReferenceItemMappingAtom).W7).toEqual(written);
        finishAck({ success: true, run_id: 'run-1', updated: 1, errors: [], skipped: [] });
        expect((await applying).applied).toEqual(['a']);
    });

    it('shows an import that found its work in the library there wherever the reference is listed', async () => {
        const pending: AgentAction = {
            ...createItemAction('a', { status: 'pending', result_data: undefined }),
            action_type: 'import_item',
            proposed_data: { source: { kind: 'external', external_id: 'W9' } },
        };
        const store = chatWith([pending]);
        const existing = { library_id: 1, zotero_key: 'MINE1234', library_ref: 'u' };
        operations.executeImportItemActions.mockResolvedValueOnce({
            successes: [],
            failures: [{ action: pending, error: 'Already in your library', errorDetails: { error_code: 'already_in_library', existing_item: existing } }],
        });

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(result.failed.map((failure) => failure.actionId)).toEqual(['a']);
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('error');
        expect(store.get(externalReferenceItemMappingAtom).W9).toEqual(existing);
    });
});

describe('a proposed item the library has already', () => {
    const existing = { library_id: 1, zotero_key: 'MINE1234', library_ref: 'u' };

    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [], skipped: [] });
    });

    it('records a create_item applied by that item, writing nothing', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);

        expect(await store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing })).toBe(true);

        expect(operations.executeCreateItemActions).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied', result_data: { zotero_key: 'MINE1234', attachment_status: 'none', linked: true } });
        expect(vi.mocked(agentActionsService.acknowledgeActions).mock.calls[0][1]).toEqual([
            { action_id: 'a', result_data: expect.objectContaining({ zotero_key: 'MINE1234', linked: true }) },
        ]);
    });

    it('keeps the link marked as linked when the server does not answer', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        vi.mocked(agentActionsService.acknowledgeActions)
            .mockReset()
            .mockRejectedValueOnce(new SessionRefreshError('Network request failed', 0, 'Network Error'))
            .mockImplementation(() => new Promise(() => {}));

        expect(await store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing })).toBe(true);

        expect(kept.get('a')?.resultData).toMatchObject({ zotero_key: 'MINE1234', linked: true });
    });

    it('is undone without showing the reference as gone from the library', async () => {
        const linked = createItemAction('a', {
            proposed_data: { item: { source_id: 'W5' } },
            result_data: { ...existing, attachment_status: 'none', linked: true },
        });
        const store = chatWith([linked]);
        store.set(externalReferenceItemMappingAtom, { W5: existing });
        operations.undoCreateItemActions.mockResolvedValueOnce({ successes: ['a'], failures: [] });

        expect((await store.set(undoAgentActionsAtom, { actions: [linked] })).undone).toEqual(['a']);

        expect(store.get(threadAgentActionsAtom)[0].status).toBe('undone');
        expect(store.get(externalReferenceItemMappingAtom).W5).toEqual(existing);
    });

    it('shows the reference as gone once an item the action created is undone', async () => {
        const created = createItemAction('a', {
            proposed_data: { item: { source_id: 'W5' } },
            result_data: { ...existing, attachment_status: 'pending' },
        });
        const store = chatWith([created]);
        store.set(externalReferenceItemMappingAtom, { W5: existing });
        operations.undoCreateItemActions.mockResolvedValueOnce({ successes: ['a'], failures: [] });

        await store.set(undoAgentActionsAtom, { actions: [created] });

        expect(store.get(externalReferenceItemMappingAtom).W5).toBeNull();
    });

    it('tells the server nothing of a match in a library excluded from Beaver', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        const libraries = (globalThis as any).Zotero.Libraries;
        (globalThis as any).Zotero.Libraries = { ...libraries, get: (id: number) => ({ libraryID: id, name: `Library ${id}` }) };
        try {
            const excluded = { library_id: 5, zotero_key: 'THEIRS12', library_ref: 'g5' };
            expect(await store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: excluded })).toBe(false);
        } finally {
            (globalThis as any).Zotero.Libraries = libraries;
        }

        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('pending');
    });

    it('sends nothing for a match whose library is excluded while the acknowledgement waits to be sent', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        const libraries = (globalThis as any).Zotero.Libraries;
        (globalThis as any).Zotero.Libraries = { ...libraries, get: (id: number) => ({ libraryID: id, name: `Library ${id}` }) };
        let sent = false;
        vi.mocked(agentActionsService.acknowledgeActions).mockImplementationOnce(async (_runId, _links, options) => {
            // Excluded while the request waited for authentication.
            (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];
            options?.assertDispatch?.();
            sent = true;
            return { success: true, run_id: 'run-1', updated: 1, errors: [], skipped: [] } as any;
        });
        try {
            expect(await store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing })).toBe(false);
        } finally {
            (globalThis as any).Zotero.Libraries = libraries;
        }

        expect(sent).toBe(false);
    });

    it('never adopts it for an import_item, whose undo would erase the user\'s own item', async () => {
        const pending = createItemAction('a', { action_type: 'import_item', status: 'pending', result_data: undefined });
        const store = chatWith([pending]);

        expect(await store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing })).toBe(false);

        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('pending');
    });

    it('stays applied, not failed, when the server does not record the link, and is never created by a later apply', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValueOnce({
            success: true, run_id: 'run-1', updated: 0, errors: [{ action_id: 'a', code: 'not_found', detail: 'gone' }],
        });

        expect(await store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing })).toBe(false);

        const linked = store.get(threadAgentActionsAtom)[0];
        expect(linked).toMatchObject({ status: 'applied', result_data: { zotero_key: 'MINE1234' } });
        expect(linked.error_message).toBeUndefined();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        // Add all, from a card that still saw it pending: nothing is created.
        await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });
        expect(operations.executeCreateItemActions).not.toHaveBeenCalled();
    });

    it('does not turn an automatic match into a re-apply after a server rejection', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValueOnce([{
            ...pending, status: 'rejected', updated_at: '2026-01-01T00:00:00Z',
        }] as any);

        expect(await store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing })).toBe(false);
        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(agentActionsService.updateAction).not.toHaveBeenCalled();
        expect(kept.get(pending.id)).toBeUndefined();
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('pending');
    });

    it('leaves an action another window rejected after the card saw it pending', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([{ ...pending, status: 'rejected' }]);

        expect(await store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing })).toBe(false);

        expect(agentActionsService.acknowledgeActions).not.toHaveBeenCalled();
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('rejected');
    });

    it('is recorded once when several cards find it at the same time', async () => {
        const pending = createItemAction('a', { status: 'pending', result_data: undefined });
        const store = chatWith([pending]);

        const [first, second] = await Promise.all([
            store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing }),
            store.set(linkExistingItemAtom, { action: pending, runId: 'run-1', item: existing }),
        ]);

        expect([first, second]).toEqual([true, false]);
        expect(agentActionsService.acknowledgeActions).toHaveBeenCalledTimes(1);
    });
});

describe('annotations of the older per-annotation types', () => {
    const highlight = (id: string, overrides: Partial<AgentAction> = {}): AgentAction => ({
        id,
        run_id: 'run-1',
        toolcall_id: 'call-highlights',
        action_type: 'highlight_annotation',
        status: 'pending',
        proposed_data: { title: id, library_id: 1, attachment_key: 'PDF12345', highlight_locations: [] },
        ...overrides,
    } as AgentAction);

    beforeEach(() => {
        vi.mocked(agentActionsService.getActionsForRun).mockResolvedValue([]);
        vi.mocked(agentActionsService.acknowledgeActions).mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [], skipped: [] });
        (globalThis as any).Zotero.Libraries = { get: () => ({ libraryID: 1 }), userLibraryID: 1 };
    });

    it('are written by the window\'s reader while the session holds them, and recorded as any apply is', async () => {
        const first = highlight('h1');
        const second = highlight('h2');
        const store = chatWith([first, second]);
        let held: ReadonlySet<string> | undefined;
        vi.mocked(writeAnnotationsInReader).mockImplementationOnce(async () => {
            held = store.get(agentActionsInProgressAtom);
            return {
                successes: [{ actionId: 'h1', result: { library_id: 1, zotero_key: 'ANNOT001', attachment_key: 'PDF12345' } }],
                failures: [{ actionId: 'h2', error: 'Reader changed to another attachment' }],
            };
        });

        const result = await store.set(applyAgentActionsAtom, { actions: [first, second], runId: 'run-1' });

        expect(held).toEqual(new Set(['h1', 'h2']));
        expect(result.applied).toEqual(['h1']);
        expect(result.failed.map((failure) => failure.actionId)).toEqual(['h2']);
        const shown = store.get(threadAgentActionsAtom);
        expect(shown[0]).toMatchObject({ status: 'applied', result_data: { zotero_key: 'ANNOT001' } });
        expect(shown[1]).toMatchObject({ status: 'error', error_message: 'Reader changed to another attachment' });
        expect(store.get(agentActionsInProgressAtom).size).toBe(0);
    });

    it('are not written in a library excluded from Beaver', async () => {
        const pending = highlight('h1');
        const store = chatWith([pending]);
        (globalThis as any).Zotero.Libraries.get = () => ({ libraryID: 1, name: 'Private group' });
        (globalThis as any).Zotero.Beaver.searchableLibraryIds = [];

        const result = await store.set(applyAgentActionsAtom, { actions: [pending], runId: 'run-1' });

        expect(writeAnnotationsInReader).not.toHaveBeenCalled();
        expect(agentActionsService.updateAction).toHaveBeenCalledWith('h1', {
            status: 'error',
            error_message: 'This library is excluded from Beaver.',
            error_details: { error_code: 'library_excluded' },
        }, expect.anything());
        expect(result.failed[0]).toMatchObject({ actionId: 'h1', errorDetails: { error_code: 'library_excluded' } });
    });

    it('keeps the library name and stack of a refused Undo on the device', async () => {
        const applied = highlight('h1', { status: 'applied', result_data: { library_id: 1, zotero_key: 'ANNOT001', attachment_key: 'PDF12345' } });
        const store = chatWith([applied]);
        operations.undoCreateAnnotationsAction.mockRejectedValueOnce(Object.assign(
            new Error('Cannot write to Private group'),
            { code: 'library_not_searchable', userMessage: 'Private group is excluded from Beaver.' },
        ));

        const result = await store.set(undoAgentActionsAtom, { actions: [applied] });

        expect(result.failed[0].error).toContain('Private group');
        expect(agentActionsService.updateAction).toHaveBeenCalledWith('h1', {
            status: 'error',
            error_message: 'This library is excluded from Beaver.',
            error_details: { error_code: 'library_not_searchable' },
        }, expect.anything());
    });

    it('are undone in the plugin realm, by erasing the annotation the action created', async () => {
        const applied = highlight('h1', { status: 'applied', result_data: { library_id: 1, zotero_key: 'ANNOT001', attachment_key: 'PDF12345' } });
        const store = chatWith([applied]);

        const result = await store.set(undoAgentActionsAtom, { actions: [applied] });

        expect(operations.undoCreateAnnotationsAction).toHaveBeenCalledWith(expect.objectContaining({ id: 'h1' }));
        expect(result.undone).toEqual(['h1']);
        expect(store.get(threadAgentActionsAtom)[0].status).toBe('undone');
    });
});
