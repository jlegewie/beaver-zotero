/**
 * Which copy of a chat's action a window shows when it opens the chat: its
 * read of the server's rows, what the session saw change around that read,
 * and what the instance knows Zotero did (a result it keeps, or the server's
 * answer once it recorded it). Every combination is checked against one
 * rule, and none may offer Apply for a write Zotero already has.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));

import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { UnrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';
import { chatActionsAsShown } from '../../../react/agents/agentActions';

type Copy = 'pending' | 'unconfirmed' | 'applied' | 'undone' | 'rejected' | 'error';
type Instance = 'nothing' | 'result kept, not recorded yet' | 'result recorded before the window joined';

const action = (copy: Copy) => ({
    id: 'action-1',
    run_id: 'run-1',
    toolcall_id: 'call-1',
    action_type: 'create_note',
    status: copy === 'unconfirmed' ? 'error' : copy,
    proposed_data: { title: 'Notes' },
    ...(copy === 'applied' ? { result_data: { zotero_key: 'SERVER01' } } : {}),
    ...(copy === 'unconfirmed' ? { error_details: { outcome: 'unconfirmed' } } : {}),
}) as any;

const awaiting = (copy: Copy | null) => copy === 'pending' || copy === 'unconfirmed';

/**
 * The rule: a settled copy is never replaced by one still waiting for its
 * record; the session's settled copy wins over the read's, in whichever order
 * they changed (the copies carry no common revision: a row another device
 * changed after the session's change, within the in-flight window, shows as
 * the session had it until the next load; Apply and Undo re-read the row
 * before acting, below); otherwise Zotero's write wins.
 */
function expected(loaded: Copy | null, seen: Copy | null, instance: Instance): string {
    if (seen && !awaiting(seen)) return action(seen).status;
    if (loaded && !awaiting(loaded)) return action(loaded).status;
    if (instance !== 'nothing') return 'applied';
    return action((seen ?? loaded)!).status;
}

const copies: Array<Copy | null> = [null, 'pending', 'unconfirmed', 'applied', 'undone', 'rejected', 'error'];
const instances: Instance[] = ['nothing', 'result kept, not recorded yet', 'result recorded before the window joined'];
const matrix = copies.flatMap((loaded) => copies.flatMap((seen) => instances.map((instance) => [loaded, seen, instance] as const)))
    .filter(([loaded, seen]) => loaded || seen);

describe('the copy of an action a window shows', () => {
    let results: UnrecordedResults;

    beforeEach(() => {
        vi.useFakeTimers();
        results = new UnrecordedResults(() => {});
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

    async function instanceKnows(instance: Instance) {
        if (instance === 'nothing') return;
        const ack = vi.spyOn(agentActionsService, 'acknowledgeActions');
        if (instance === 'result kept, not recorded yet') ack.mockRejectedValue(new Error('offline'));
        else ack.mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
        void results.record({ runId: 'run-1', actions: [{ actionId: 'action-1', resultData: { zotero_key: 'ZOTERO01' } }] }, { userId: null, libraries: [] });
        await vi.advanceTimersByTimeAsync(0);
    }

    it.each(matrix)('read %s, session saw %s, instance knows %s', async (loaded, seen, instance) => {
        await instanceKnows(instance);
        const shown = chatActionsAsShown(
            loaded ? [action(loaded)] : [],
            seen ? [{ action: action(seen), partial: seen === 'pending' }] : [],
            new Set(['run-1']),
        );
        expect(shown).toHaveLength(1);
        expect(shown[0].status).toBe(expected(loaded, seen, instance));
        // Never Apply for a write Zotero has, unless a settled copy says it was undone or refused since.
        if (instance !== 'nothing') expect(awaiting(shown[0].error_details?.outcome === 'unconfirmed' ? 'unconfirmed' : shown[0].status)).toBe(false);
    });

    describe('a stale copy pressed anyway', () => {
        const store = () => import('../../../react/store').then((module) => module.store);

        it.each([
            ['undone on another device', 'undone', true],
            ['rejected', 'rejected', true],
            ['still applied', 'applied', false],
            ['still waiting for the result the instance keeps', 'pending', false],
        ])('leaves out of an Undo an action the server has as %s only when it has no live result', async (_name, serverStatus, skipped) => {
            const { withoutActionsUndoneElsewhereAtom, threadAgentActionsAtom } = await import('../../../react/agents/agentActions');
            vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([{ ...action(serverStatus as Copy) }] as any);
            const windowStore = await store();
            windowStore.set(threadAgentActionsAtom, [action('applied')]);
            const left = await windowStore.set(withoutActionsUndoneElsewhereAtom, [action('applied')]);
            expect(left).toHaveLength(skipped ? 0 : 1);
            expect(windowStore.get(threadAgentActionsAtom)[0].status).toBe(skipped ? serverStatus : 'applied');
            windowStore.set(threadAgentActionsAtom, []);
        });

        it('undoes on the first click an unchanged action loaded from the server, though the load rewrote its result\'s keys', async () => {
            const { withoutActionsUndoneElsewhereAtom } = await import('../../../react/agents/agentActions');
            const { toAgentAction } = await import('@beaver/agent-core/agents/agentActionTypes');
            const row = {
                id: 'action-2', run_id: 'run-1', toolcall_id: 'call-2', action_type: 'create_collection', status: 'applied',
                proposed_data: { name: 'Methods' }, result_data: { library_id: 1, library_ref: 'u', collection_key: 'COLL0001' },
            };
            vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([row] as any);
            // As the window shows it after a load, keys rewritten by the deserializer.
            const shown = toAgentAction(row as any);
            expect(await (await store()).set(withoutActionsUndoneElsewhereAtom, [shown])).toEqual([shown]);
        });

        it('undoes when the server cannot be read, as Apply applies', async () => {
            const { withoutActionsUndoneElsewhereAtom } = await import('../../../react/agents/agentActions');
            vi.spyOn(agentActionsService, 'getActionsForRun').mockRejectedValue(new Error('offline'));
            expect(await (await store()).set(withoutActionsUndoneElsewhereAtom, [action('applied')])).toHaveLength(1);
        });

        it('applies nothing another device applied since, whatever the window shows', async () => {
            const { withoutActionsAppliedElsewhereAtom } = await import('../../../react/agents/agentActions');
            vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([{ ...action('applied') }] as any);
            expect(await (await store()).set(withoutActionsAppliedElsewhereAtom, 'run-1', [action('undone')])).toEqual([]);
        });
    });
});
