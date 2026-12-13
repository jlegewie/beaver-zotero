/**
 * A create_item linked to an item the library already had: undoing it, by any
 * path, undoes only the action and never erases the user's item. An item the
 * action created is still erased.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { installMutationInstance } from '../../helpers/mutationInstance';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/backgroundTasks', () => ({ cancelTasksForItem: vi.fn(), isPdfFetchInProgress: () => false }));

import { isLinkedCreateItemResult, toAgentAction, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { cancelTasksForItem } from '../../../src/utils/backgroundTasks';
import { undoCreateItemAction, undoCreateItemActions } from '../../../src/services/manualActions/createItemActions';
import { undoAppliedActions } from '../../../src/services/agentRuns/undoAppliedActions';

/** The items in library 1, by key; each records its erase. */
let items: Map<string, { key: string; libraryID: number; eraseTx: ReturnType<typeof vi.fn> }>;

beforeEach(() => {
    vi.clearAllMocks();
    installMutationInstance();
    items = new Map(['MINE1234', 'NEWITEM1'].map((key) => [key, { key, libraryID: 1, eraseTx: vi.fn().mockResolvedValue(undefined) }]));
    const zotero = (globalThis as any).Zotero;
    zotero.Beaver.searchableLibraryIds = [1];
    zotero.Libraries = { ...zotero.Libraries, userLibraryID: 1, get: (libraryID: number) => ({ libraryID, editable: true }) };
    zotero.Items = {
        ...zotero.Items,
        getByLibraryAndKeyAsync: vi.fn(async (libraryID: number, key: string) => (libraryID === 1 ? items.get(key) ?? false : false)),
    };
});

const linkedResult = { library_id: 1, zotero_key: 'MINE1234', library_ref: 'u', attachment_status: 'none', linked: true } as const;
const createdResult = { library_id: 1, zotero_key: 'NEWITEM1', library_ref: 'u', collection_ids: [], collection_keys: [], attachment_status: 'pending' } as const;

const applied = (id: string, result_data: Record<string, unknown>, created_at?: string): AgentAction => ({
    id,
    run_id: 'run-1',
    toolcall_id: 'call-1',
    action_type: 'create_item',
    status: 'applied',
    proposed_data: { item: { source_id: `W${id}` } },
    result_data,
    ...(created_at ? { created_at } : {}),
} as AgentAction);

describe('undoing a create_item linked to an existing item', () => {
    it('keeps the item and succeeds', async () => {
        await expect(undoCreateItemAction(applied('a', linkedResult))).resolves.toBeUndefined();

        expect(items.get('MINE1234')!.eraseTx).not.toHaveBeenCalled();
        expect(cancelTasksForItem).not.toHaveBeenCalled();
    });

    it('keeps the item of a link stored without the marker', async () => {
        const { linked: _linked, ...unmarked } = linkedResult;

        await undoCreateItemAction(applied('a', unmarked));

        expect(items.get('MINE1234')!.eraseTx).not.toHaveBeenCalled();
    });

    it('still erases an item the action created', async () => {
        await undoCreateItemAction(applied('b', createdResult));

        expect(items.get('NEWITEM1')!.eraseTx).toHaveBeenCalledOnce();
    });

    it('reports both as undone in a batch, erasing only the created item', async () => {
        const result = await undoCreateItemActions([applied('a', linkedResult), applied('b', createdResult)]);

        expect(result).toEqual({ successes: ['a', 'b'], failures: [] });
        expect(items.get('MINE1234')!.eraseTx).not.toHaveBeenCalled();
        expect(items.get('NEWITEM1')!.eraseTx).toHaveBeenCalledOnce();
    });

    it('keeps the item when a retry undoes the runs it removes', async () => {
        await undoAppliedActions(
            [applied('a', linkedResult, '2026-11-01T10:00:00Z'), applied('b', createdResult, '2026-11-01T10:00:01Z')],
            { mutation: {}, noteContext: () => ({}) as any },
        );

        expect(items.get('MINE1234')!.eraseTx).not.toHaveBeenCalled();
        expect(items.get('NEWITEM1')!.eraseTx).toHaveBeenCalledOnce();
    });
});

describe('reading a stored create_item result', () => {
    it('keeps the linked marker', () => {
        const action = toAgentAction({ id: 'a', run_id: 'run-1', action_type: 'create_item', status: 'applied', proposed_data: { item: {} }, result_data: linkedResult });

        expect(action.result_data).toMatchObject({ zotero_key: 'MINE1234', linked: true });
        expect(isLinkedCreateItemResult(action.result_data)).toBe(true);
    });

    it.each([
        ['a pending PDF fetch', { attachment_status: 'pending' }],
        ['an attached PDF', { attachment_status: 'available', attachment_key: '1-PDFKEY01' }],
        ['a failed PDF fetch', { attachment_status: 'failed' }],
        ['its collections', { attachment_status: 'none', collection_ids: [], collection_keys: [] }],
    ])('takes a result with %s as created', (_label, fields) => {
        const action = toAgentAction({ id: 'b', run_id: 'run-1', action_type: 'create_item', status: 'applied', proposed_data: { item: {} },
            result_data: { library_id: 1, zotero_key: 'NEWITEM1', ...fields } });

        expect(isLinkedCreateItemResult(action.result_data)).toBe(false);
    });
});
