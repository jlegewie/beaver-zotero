/**
 * A chat's agent actions are its run session's state: its runs change them,
 * a load of the chat writes what it read, and the instance's kept write
 * results show over a copy still waiting for its record. Which copy of an
 * action the chat shows after a load is checked against one rule, and none
 * may offer Apply for a write Zotero already has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));

import { createStore } from 'jotai';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { UnrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';
import {
    addAgentActionsAtom,
    agentActionsInProgressAtom,
    beginAgentActionsReadAtom,
    applyLoadedAgentActionsAtom,
    loadedAgentActionsAtom,
    removeRunAgentActionsAtom,
    rejectAgentActionAtom,
    threadAgentActionsAtom,
    undoAgentActionAtom,
    upsertAgentActionsAtom,
} from '../../../src/services/agentRuns/chatAgentActions';
import { sessionApplyAgentActionsAtom, sessionUndoAgentActionsAtom } from '../../../src/services/agentRuns/agentActionOperations';
import { installWindowStoreRunSession } from '../../helpers/windowRunSession';

type Copy = 'pending' | 'unconfirmed' | 'applied' | 'undone' | 'rejected' | 'error';

const action = (copy: Copy, key = 'SERVER01') => ({
    id: 'action-1',
    run_id: 'run-1',
    toolcall_id: 'call-1',
    action_type: 'create_note',
    status: copy === 'unconfirmed' ? 'error' : copy,
    proposed_data: { title: 'Notes' },
    ...(copy === 'applied' ? { result_data: { zotero_key: key } } : {}),
    ...(copy === 'unconfirmed' ? { error_details: { outcome: 'unconfirmed' } } : {}),
}) as any;

const awaiting = (status: string, details?: { outcome?: string }) => status === 'pending' || details?.outcome === 'unconfirmed';

/** The store of a chat's session, which every window that shows the chat renders. */
function chatSession() {
    const chat = createStore();
    installWindowStoreRunSession(chat);
    return chat;
}

/** Press Apply on `actions` in the chat; resolves to the library writes it ran. */
async function pressApply(chat: ReturnType<typeof createStore>, actions: any[]) {
    const run = vi.fn(async () => ({ library_id: 1, zotero_key: 'WRITTEN1' }));
    (globalThis as any).Zotero.Beaver.libraryOperations = { run };
    await chat.set(sessionApplyAgentActionsAtom, { actions, runId: 'run-1' });
    return run.mock.calls;
}

let results: UnrecordedResults;

beforeEach(() => {
    vi.useFakeTimers();
    results = new UnrecordedResults(() => {}, null);
    (globalThis as any).Zotero.Beaver = {
        ...((globalThis as any).Zotero.Beaver ?? {}),
        agentRuns: { unrecorded: results },
        libraryScopeInitialized: true,
        searchableLibraryIds: [1],
    };
    vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
});

afterEach(() => {
    results.dispose();
    delete (globalThis as any).Zotero.Beaver.agentRuns;
    vi.restoreAllMocks();
    vi.useRealTimers();
});

/** The instance keeps the result Zotero applied for action-1, which the server has yet to record. */
async function keepResult() {
    vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
    void results.record({ runId: 'run-1', actions: [{ actionId: 'action-1', resultData: { zotero_key: 'ZOTERO01' } }] }, { userId: null, libraries: [] });
    await vi.advanceTimersByTimeAsync(0);
}

describe('the chat\'s actions as its runs change them', () => {
    it('adds those a run completed with, merges its updates, and drops a removed run\'s', () => {
        const chat = chatSession();
        const pending = action('pending');
        chat.set(addAgentActionsAtom, [pending]);
        // A status update without the action's data.
        chat.set(upsertAgentActionsAtom, [{ ...pending, status: 'applied', proposed_data: {}, result_data: { zotero_key: 'NOTE1234' } }]);
        expect(chat.get(threadAgentActionsAtom)).toEqual([{ ...pending, status: 'applied', result_data: { zotero_key: 'NOTE1234' } }]);

        // An update of an action the chat never had whole is added as it came.
        chat.set(upsertAgentActionsAtom, [{ ...pending, id: 'action-2', proposed_data: {} }]);
        expect(chat.get(threadAgentActionsAtom).map((shown) => shown.id)).toEqual(['action-1', 'action-2']);

        // A retry removed the run.
        chat.set(removeRunAgentActionsAtom, ['run-1']);
        expect(chat.get(threadAgentActionsAtom)).toEqual([]);
    });

    it('keeps the identity of the actions a change leaves alone', () => {
        const chat = chatSession();
        const other = { ...action('pending'), id: 'action-2' };
        chat.set(addAgentActionsAtom, [action('pending'), other]);
        const before = chat.get(threadAgentActionsAtom);
        chat.set(upsertAgentActionsAtom, [action('applied')]);
        expect(chat.get(threadAgentActionsAtom)[1]).toBe(before[1]);
        // A change that changes nothing writes nothing.
        const after = chat.get(threadAgentActionsAtom);
        chat.set(removeRunAgentActionsAtom, ['run-other']);
        expect(chat.get(threadAgentActionsAtom)).toBe(after);
    });

    it.each([
        ['the run\'s update before the result was lost', (chat: ReturnType<typeof createStore>) => chat.set(upsertAgentActionsAtom, [action('pending')])],
        ['a whole copy the run completed with', (chat: ReturnType<typeof createStore>) => chat.set(addAgentActionsAtom, [action('pending')])],
        ['the chat loaded or settled against the server', (chat: ReturnType<typeof createStore>) => chat.set(applyLoadedAgentActionsAtom, [action('unconfirmed')], chat.set(beginAgentActionsReadAtom), ['run-1'])],
    ])('shows an action Zotero applied, whose result the server has yet to record, as applied over %s', async (_name, change) => {
        await keepResult();
        const chat = chatSession();
        change(chat);
        expect(chat.get(threadAgentActionsAtom)).toEqual([expect.objectContaining({ id: 'action-1', status: 'applied', result_data: { zotero_key: 'ZOTERO01' } })]);
    });

    it('leaves an action undone since as it is, over the result kept for it', async () => {
        await keepResult();
        const chat = chatSession();
        chat.set(addAgentActionsAtom, [action('pending')]);
        chat.set(undoAgentActionAtom, 'action-1');
        chat.set(upsertAgentActionsAtom, [action('undone')]);
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe('undone');
        // Undone before its result was recorded: the undo is all the server hears.
        expect(results.get('action-1')).toBeUndefined();
    });
});

describe('the copy of an action a load shows', () => {
    const copies: Array<Copy | null> = [null, 'pending', 'unconfirmed', 'applied', 'undone', 'rejected', 'error'];
    type When = 'before the read began' | 'after the read began';
    const whens: When[] = ['before the read began', 'after the read began'];
    type Instance = 'nothing' | 'result kept, not recorded yet';
    const instances: Instance[] = ['nothing', 'result kept, not recorded yet'];
    const matrix = copies.flatMap((loaded) => copies.flatMap((own) => whens.flatMap((when) => instances.map((instance) => [loaded, own, when, instance] as const))))
        .filter(([loaded, own]) => loaded || own);

    /**
     * The rule: the session's copy, when it changed after the read began (the
     * read may lack that change); otherwise the read's, which is the server's
     * record. Either way, a copy still waiting for its record shows as Zotero
     * has it while the instance keeps the result.
     */
    function expected(loaded: Copy | null, own: Copy | null, when: When, instance: Instance): string | null {
        const copy = own && when === 'after the read began' ? own : loaded;
        if (!copy) return null;
        const status = action(copy).status;
        if (instance !== 'nothing' && awaiting(status, action(copy).error_details)) return 'applied';
        return status;
    }

    it.each(matrix)('read %s; the session\'s copy %s, changed %s; the instance knows %s', async (loaded, own, when, instance) => {
        if (instance !== 'nothing') await keepResult();
        const chat = chatSession();
        let since = chat.set(beginAgentActionsReadAtom);
        if (own) chat.set(upsertAgentActionsAtom, [action(own, 'SESSION1')]);
        if (when === 'before the read began') since = chat.set(beginAgentActionsReadAtom);

        chat.set(applyLoadedAgentActionsAtom, loaded ? [action(loaded)] : [], since, ['run-1']);

        const shown = chat.get(threadAgentActionsAtom);
        const status = expected(loaded, own, when, instance);
        if (status === null) {
            expect(shown).toEqual([]);
            return;
        }
        expect(shown).toHaveLength(1);
        expect(shown[0].status).toBe(status);
        // Never Apply for a write Zotero has, unless a settled copy says it was undone or refused since.
        if (instance !== 'nothing') expect(awaiting(shown[0].status, shown[0].error_details)).toBe(false);
    });

    it('keeps the session\'s copy of an action whose change is still on its way to the server', async () => {
        const chat = chatSession();
        chat.set(addAgentActionsAtom, [action('applied')]);
        let landed!: () => void;
        vi.mocked(agentActionsService.updateAction).mockImplementationOnce(() => new Promise((resolve) => { landed = () => resolve({} as any); }));
        // Undone here; the server hears of it a while later.
        chat.set(undoAgentActionAtom, 'action-1');
        // A load whose read began only now still reads the applied copy.
        const since = chat.set(beginAgentActionsReadAtom);
        chat.set(applyLoadedAgentActionsAtom, [action('applied')], since, ['run-1']);
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe('undone');
        landed();
        await vi.advanceTimersByTimeAsync(0);
        // One that began once it landed reads the server's record.
        chat.set(applyLoadedAgentActionsAtom, [action('undone')], chat.set(beginAgentActionsReadAtom), ['run-1']);
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe('undone');
    });

    it.each([
        ['the older read is shown first, then the newer', ['older', 'newer']],
        ['the newer read is shown first, then the older arrives', ['newer', 'older']],
    ] as const)('shows the newer of two overlapping reads, with a change made meanwhile, when %s', (_name, order) => {
        const chat = chatSession();
        const other = (copy: Copy) => ({ ...action(copy), id: 'action-2' });
        const gone = { ...action('pending'), id: 'action-3' };
        chat.set(addAgentActionsAtom, [action('pending'), other('pending'), gone]);
        const reads = { older: chat.set(beginAgentActionsReadAtom), newer: chat.set(beginAgentActionsReadAtom) };
        // Rejected here while both reads were out.
        chat.set(rejectAgentActionAtom, 'action-2');
        const read = {
            older: [action('pending'), other('pending'), gone],
            newer: [action('applied'), other('pending')],
        };
        for (const which of order) chat.set(applyLoadedAgentActionsAtom, read[which], reads[which], ['run-1']);

        expect(chat.get(threadAgentActionsAtom).map((shown) => [shown.id, shown.status])).toEqual([
            ['action-1', 'applied'],
            ['action-2', 'rejected'],
        ]);
    });

    it('adds the session\'s action of a run the server had no row for when it was read, of the chat\'s runs only', () => {
        const chat = chatSession();
        const since = chat.set(beginAgentActionsReadAtom);
        chat.set(upsertAgentActionsAtom, [{ ...action('applied'), id: 'action-2', run_id: 'run-2' }]);
        chat.set(applyLoadedAgentActionsAtom, [action('pending')], since, ['run-1', 'run-2']);
        expect(chat.get(threadAgentActionsAtom).map((shown) => shown.id)).toEqual(['action-1', 'action-2']);
        chat.set(applyLoadedAgentActionsAtom, [action('pending')], since, ['run-1']);
        expect(chat.get(threadAgentActionsAtom).map((shown) => shown.id)).toEqual(['action-1']);
    });
});

describe('a load that checks the actions before it commits', () => {
    it('sees what it will show, and forgets nothing the instance keeps until it commits', async () => {
        await keepResult();
        const chat = chatSession();
        const since = chat.set(beginAgentActionsReadAtom);
        // The server has the action undone since (in another Zotero).
        const preview = chat.set(loadedAgentActionsAtom, [action('undone')], since, ['run-1']);
        expect(preview[0].status).toBe('undone');
        expect(results.get('action-1')).toBeDefined();
        expect(chat.get(threadAgentActionsAtom)).toEqual([]);

        chat.set(applyLoadedAgentActionsAtom, [action('undone')], since, ['run-1']);
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe('undone');
        // Its record stands: the kept result is not sent any more.
        expect(results.get('action-1')).toBeUndefined();
    });
});

describe('an operation and the status update it sends', () => {
    it('holds the action until the server has the update, so a click that follows reads it', async () => {
        vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([]);
        (globalThis as any).Zotero.Beaver.libraryOperations = { run: vi.fn(async () => {}) };
        let landed!: () => void;
        vi.mocked(agentActionsService.updateAction).mockImplementationOnce(() => new Promise((resolve) => { landed = () => resolve({} as any); }));
        const chat = chatSession();
        chat.set(threadAgentActionsAtom, [action('applied')]);

        const undoing = chat.set(sessionUndoAgentActionsAtom, { actions: [action('applied')] });
        await vi.waitFor(() => expect(landed).toBeTypeOf('function'));
        // Undone in Zotero and shown so, still in progress until the server has it.
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe('undone');
        expect(chat.get(agentActionsInProgressAtom)).toEqual(new Set(['action-1']));

        landed();
        expect(await undoing).toMatchObject({ undone: ['action-1'] });
        expect(chat.get(agentActionsInProgressAtom)).toEqual(new Set());
    });
});

describe('a stale copy pressed anyway', () => {
    it.each([
        ['undone on another device', 'undone', true],
        ['rejected', 'rejected', true],
        ['still applied', 'applied', false],
        ['still waiting for the result the instance keeps', 'pending', false],
    ])('leaves out of an Undo an action the server has as %s only when it has no live result', async (_name, serverStatus, skipped) => {
        vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([{ ...action(serverStatus as Copy) }] as any);
        (globalThis as any).Zotero.Beaver.libraryOperations = { run: vi.fn(async () => {}) };
        const chat = chatSession();
        chat.set(threadAgentActionsAtom, [action('applied')]);
        const result = await chat.set(sessionUndoAgentActionsAtom, { actions: [action('applied')] });
        expect(result.undone).toHaveLength(skipped ? 0 : 1);
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe(skipped ? serverStatus : 'undone');
    });

    it('undoes on the first click an unchanged action loaded from the server, though the load rewrote its result\'s keys', async () => {
        const { toAgentAction } = await import('@beaver/agent-core/agents/agentActionTypes');
        const row = {
            id: 'action-2', run_id: 'run-1', toolcall_id: 'call-2', action_type: 'create_collection', status: 'applied',
            proposed_data: { name: 'Methods' }, result_data: { library_id: 1, library_ref: 'u', collection_key: 'COLL0001' },
        };
        vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([row] as any);
        (globalThis as any).Zotero.Beaver.libraryOperations = { run: vi.fn(async () => {}) };
        const chat = chatSession();
        // As the chat shows it after a load, keys rewritten by the deserializer.
        const shown = toAgentAction(row as any);
        chat.set(threadAgentActionsAtom, [shown]);
        expect((await chat.set(sessionUndoAgentActionsAtom, { actions: [shown] })).undone).toEqual(['action-2']);
    });

    it('undoes when the server cannot be read, as Apply applies', async () => {
        vi.spyOn(agentActionsService, 'getActionsForRun').mockRejectedValue(new Error('offline'));
        (globalThis as any).Zotero.Beaver.libraryOperations = { run: vi.fn(async () => {}) };
        const chat = chatSession();
        chat.set(threadAgentActionsAtom, [action('applied')]);
        expect((await chat.set(sessionUndoAgentActionsAtom, { actions: [action('applied')] })).undone).toEqual(['action-1']);
    });

    it('applies nothing another device applied since, whatever the card shows', async () => {
        vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([{ ...action('applied') }] as any);
        const chat = chatSession();
        chat.set(threadAgentActionsAtom, [action('undone')]);
        expect(await pressApply(chat, [action('undone')])).toEqual([]);
        expect(chat.get(threadAgentActionsAtom)[0].status).toBe('applied');
    });
});
