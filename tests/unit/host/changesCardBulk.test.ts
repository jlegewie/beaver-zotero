// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { store } from '../../../react/store';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import { attachWindowRunSession, showChatSession } from '../../../react/runtime/windowRunSession';
import ChangesCard from '../../../react/host/zotero/components/reviewChanges/ChangesCard';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/zoteroDataProvider', () => ({ createZoteroDataProvider: () => ({}) }));
vi.mock('../../../react/host/zotero/components/reviewChanges/ReviewActionRow', () => ({ ReviewActionRow: () => null }));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({ default: ({ children }: any) => children }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.restoreAllMocks());

it.each([false, true])('Apply all keeps the clicked chat across navigation and stops on account change (%s)', async changeAccount => {
    let generation = 1;
    const runs = new InstanceAgentRuns({ unseenStorage: { read: () => '', write: () => {} } });
    const write = vi.fn(async () => ({ collection_key: 'COLL0001' }));
    const cleanup = vi.fn();
    (globalThis as any).Zotero.Beaver = {
        agentRuns: runs,
        account: { getGeneration: () => generation, getSnapshot: () => ({ session: { user: { id: 'user' } } }) },
        libraryScopeInitialized: true, searchableLibraryIds: [1],
        libraryOperations: { run: write },
        runtime: { publish: vi.fn(), subscribe: () => () => {}, addWindowCleanup: cleanup },
        mutations: { cancelOwner: vi.fn() },
        syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
    };
    vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([]);
    vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({ success: true, errors: [] } as any);
    attachWindowRunSession({ id: 'window', status: 'ready', hostWindow: window } as any);
    const first = showChatSession('first')!;
    const actions = ['one', 'two', 'three'].map(id => ({
        id, run_id: 'run', toolcall_id: id, action_type: 'create_collection', status: 'pending', proposed_data: {},
    } as any));
    first.set('threadAgentActions', actions);
    const rows = actions.map(action => ({
        runId: 'run', toolcallId: action.id, actionType: action.action_type,
        actions: [action], bulkApplicable: true, resolved: false,
    }));
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ collection_key: 'FIRST' }); }));
    const el = document.createElement('div');
    const root = createRoot(el);
    try {
        act(() => root.render(React.createElement(Provider, { store }, React.createElement(ChangesCard, { runId: 'run', rows }))));
        await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Apply all"]')!.click());
        await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
        let second!: NonNullable<ReturnType<typeof showChatSession>>;
        act(() => { second = showChatSession('second')!; });
        // Another window rejected row two while the first row was saving.
        first.set('threadAgentActions', actions.map(a => a.id === 'two' ? { ...a, status: 'rejected' } : a));
        if (changeAccount) generation++;
        await act(async () => { finish(); });
        await vi.waitFor(() => expect(runs.commandPort('window', first.sessionId)).toBeNull());
        expect(write).toHaveBeenCalledTimes(changeAccount ? 1 : 2);
        if (!changeAccount) {
            expect(vi.mocked(agentActionsService.acknowledgeActions).mock.calls.map(([, links]) => links[0].action_id))
                .toEqual(['one', 'three']);
        }
        expect(second.get('threadAgentActions')).toEqual([]);
    } finally {
        act(() => root.unmount());
        cleanup.mock.calls[0][1]();
        runs.shutdown('test ended');
    }
});
