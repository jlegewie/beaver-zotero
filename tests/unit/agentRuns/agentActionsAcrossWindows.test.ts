/**
 * Agent actions are window state. A change the user makes in one window
 * (undo, reject, apply) reaches every other window that shows the chat
 * through the chat's session, and the session keeps it for a window that
 * opens the chat later.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));

import { createStore } from 'jotai';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { RunSession, installRunSession } from '../../../src/services/agentRuns/runSession';
import { createSessionPort } from '../../../src/services/agentRuns/sessionPort';
import { createViewerRunHost } from '../../../src/services/agentRuns/runViewer';
import { UnrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';
import { createWindowRunViewer } from '../../../react/runtime/windowRunHost';
import { rejectAgentActionAtom, threadAgentActionsAtom, undoAgentActionAtom } from '../../../react/agents/agentActions';
import { withSeenAgentActions } from '../../../src/services/agentRuns/sessionAgentActions';

const applied = {
    id: 'a1', run_id: 'run-1', action_type: 'create_note', status: 'applied',
    proposed_data: { title: 'Notes' }, result_data: { zotero_key: 'NOTE1234' },
} as any;
const pending = { id: 'a2', run_id: 'run-1', action_type: 'create_note', status: 'pending', proposed_data: {} } as any;

describe('a change to an action in one window', () => {
    let first: ReturnType<typeof createStore>;
    let second: ReturnType<typeof createStore>;
    let session: RunSession;

    beforeEach(() => {
        vi.restoreAllMocks();
        vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
        first = createStore();
        second = createStore();
        const viewers = [createWindowRunViewer(first), createWindowRunViewer(second)];
        session = new RunSession(createStore(), { close: vi.fn() } as any, createViewerRunHost({
            viewers: () => viewers,
            origin: () => viewers[0],
            issuer: () => viewers[0],
            owner: () => 'run:s1',
            threadId: () => 'thread-1',
            live: () => true,
            model: () => null,
            unrecorded: () => new UnrecordedResults(),
        }));
        // The first window's code reaches the session through its port.
        installRunSession(session, createSessionPort(session));
        for (const window of [first, second]) window.set(threadAgentActionsAtom, [applied, pending]);
    });

    it('shows in the other window that shows the chat: an undone action offers Apply there too', () => {
        first.set(undoAgentActionAtom, 'a1');

        const [undone, untouched] = second.get(threadAgentActionsAtom);
        expect(undone).toMatchObject({ id: 'a1', status: 'undone' });
        expect(undone.result_data).toBeUndefined();
        expect(untouched).toBe(pending);
        expect(second.get(threadAgentActionsAtom)).toEqual(first.get(threadAgentActionsAtom));
    });

    it('is kept by the session for a window that opens the chat later', () => {
        first.set(rejectAgentActionAtom, 'a2');

        expect(session.host.seenAgentActions(0)).toEqual([{ action: expect.objectContaining({ id: 'a2', status: 'rejected' }), partial: false }]);
        expect(second.get(threadAgentActionsAtom)[1]).toMatchObject({ id: 'a2', status: 'rejected' });
    });
});

describe('what a window that opens the chat shows of its actions', () => {
    const loaded = {
        id: 'a1', run_id: 'run-1', action_type: 'create_note', status: 'pending',
        proposed_data: { title: 'Notes' },
    } as any;

    it('merges a run\'s partial update over the copy it loaded, and takes a whole change as it is', () => {
        const partial = { ...loaded, status: 'applied', proposed_data: {}, result_data: { zotero_key: 'NOTE1234' } };
        expect(withSeenAgentActions([loaded], [{ action: partial, partial: true }], new Set(['run-1']))).toEqual([
            { ...loaded, status: 'applied', result_data: { zotero_key: 'NOTE1234' } },
        ]);
        const undone = { ...loaded, status: 'undone', proposed_data: {} };
        expect(withSeenAgentActions([loaded], [{ action: undone, partial: false }], new Set(['run-1']))).toEqual([undone]);
    });

    it('adds an action the server had no row for, of the runs it shows only', () => {
        const created = { ...loaded, id: 'a2', run_id: 'run-2', status: 'applied' };
        expect(withSeenAgentActions([loaded], [{ action: created, partial: false }], new Set(['run-1', 'run-2']))).toEqual([loaded, created]);
        expect(withSeenAgentActions([loaded], [{ action: created, partial: false }], new Set(['run-1']))).toEqual([loaded]);
    });
});
