/**
 * The instance's claims on agent actions: one window at a time works on an
 * action, and every window can see which actions are taken.
 */
import { describe, expect, it, vi } from 'vitest';

import { ActionClaims } from '../../../src/services/agentRuns/actionClaims';

describe('the instance\'s claims on agent actions', () => {
    it('grants an action to one window, refuses it to another until released, and frees only what the releasing window holds', () => {
        const claims = new ActionClaims();
        expect(claims.tryClaim(['a1', 'a2'], 'window-1')).toEqual(['a1', 'a2']);
        expect(claims.tryClaim(['a1'], 'window-2')).toEqual([]);
        expect(claims.tryClaim(['a1'], 'window-1')).toEqual([]);

        claims.release(['a1', 'a2'], 'window-2');
        expect(claims.held()).toEqual(['a1', 'a2']);
        claims.release(['a1'], 'window-1');
        expect(claims.tryClaim(['a1'], 'window-2')).toEqual(['a1']);
    });

    it('frees what a window holds when it closes, and everything when the account changes', () => {
        const claims = new ActionClaims();
        claims.tryClaim(['a1'], 'window-1');
        claims.tryClaim(['a2'], 'window-2');
        claims.windowDetached('window-1');
        expect(claims.held()).toEqual(['a2']);
        claims.clear();
        expect(claims.held()).toEqual([]);
    });

    it('grants nothing once the instance shuts down', () => {
        const claims = new ActionClaims();
        claims.tryClaim(['a1'], 'window-1');
        claims.dispose();
        expect(claims.held()).toEqual([]);
        expect(claims.tryClaim(['a1'], 'window-1')).toEqual([]);
    });

    it('tells the windows each change, and nothing when nothing changed', () => {
        const publish = vi.fn();
        const claims = new ActionClaims(publish);
        claims.tryClaim(['a1'], 'window-1');
        claims.tryClaim(['a1'], 'window-2');
        claims.release(['a1'], 'window-2');
        claims.release(['a1'], 'window-1');
        expect(publish.mock.calls).toEqual([[['a1']], [[]]]);
    });
});

describe('a window that opens', () => {
    it('shows the actions other windows have claimed already, then each change', async () => {
        const { store } = await import('../../../react/store');
        const { instanceActionClaimsAtom } = await import('../../../react/atoms/agentActionClaims');
        const { attachActionClaimsProjection } = await import('../../../react/runtime/actionClaimsProjection');
        const listeners = new Map<string, (detail: unknown) => void>();
        const claims = new ActionClaims((ids) => listeners.get('agent-actions:claims')?.(ids));
        claims.tryClaim(['a1'], 'window-1');
        const previous = (globalThis as any).Zotero.Beaver;
        (globalThis as any).Zotero.Beaver = {
            ...(previous ?? {}),
            agentRuns: { actionClaims: claims },
            runtime: { subscribeWindow: (_runtime: unknown, name: string, listener: (detail: unknown) => void) => { listeners.set(name, listener); return () => {}; } },
        };
        try {
            attachActionClaimsProjection({ id: 'window-2', status: 'ready' } as any);
            expect([...store.get(instanceActionClaimsAtom)]).toEqual(['a1']);
            claims.tryClaim(['a2'], 'window-1');
            expect([...store.get(instanceActionClaimsAtom)]).toEqual(['a1', 'a2']);
        } finally {
            (globalThis as any).Zotero.Beaver = previous;
        }
    });
});

/**
 * Two windows are two separately loaded copies of the window code (as two
 * Zotero windows each evaluate their own bundle) over one instance's claims.
 */
describe('two windows pressing the same action at once', () => {
    const counts = { writes: 0, undos: 0, acks: 0, undoneUpdates: 0 };

    async function loadWindow(id: string) {
        vi.resetModules();
        vi.doMock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
        vi.doMock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
        vi.doMock('../../../react/host/zotero/editNotePreviewLifecycle', () => ({ dismissActiveEditNotePreview: vi.fn().mockResolvedValue(undefined) }));
        vi.doMock('../../../react/utils/createNoteActions', () => ({
            executeCreateNoteAction: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); counts.writes++; return { library_id: 1, zotero_key: `KEY${counts.writes}` }; },
            undoCreateNoteAction: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); counts.undos++; },
        }));
        vi.doMock('@beaver/agent-core/transport/clients/agentActionsService', () => ({
            agentActionsService: {
                getActionsForRun: async () => [],
                acknowledgeActions: async () => { counts.acks++; return { success: true, errors: [] }; },
                updateAction: async (_id: string, update: { status?: string }) => { if (update.status === 'undone') counts.undoneUpdates++; return {}; },
            },
        }));
        const runtime = await import('../../../react/runtime/windowRuntime');
        runtime.initializeWindowRuntime({ id, status: 'ready' } as any);
        return {
            execution: await import('../../../react/host/zotero/agentActionExecution'),
            actions: await import('../../../react/agents/agentActions'),
            store: (await import('jotai')).createStore(),
        };
    }

    const note = (status: 'pending' | 'applied') => ({
        id: 'note-1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'create_note', status, proposed_data: {},
        ...(status === 'applied' ? { result_data: { library_id: 1, zotero_key: 'OLD' } } : {}),
    }) as any;

    it('writes an apply once and an undo once, and records each once', async () => {
        const claims = new ActionClaims();
        const previous = (globalThis as any).Zotero.Beaver;
        (globalThis as any).Zotero.Beaver = { ...(previous ?? {}), agentRuns: { actionClaims: claims } };
        try {
            const windows = [await loadWindow('window-A'), await loadWindow('window-B')];
            for (const window of windows) window.store.set(window.actions.threadAgentActionsAtom, [note('pending')]);
            const applies = await Promise.all(windows.map((window) =>
                window.store.set(window.execution.applyAgentActionsAtom, { actions: [note('pending')], runId: 'run-1' })));
            expect(counts.writes).toBe(1);
            expect(counts.acks).toBe(1);
            expect(applies.map((result) => result.applied)).toEqual([['note-1'], []]);
            expect(claims.held()).toEqual([]);

            for (const window of windows) window.store.set(window.actions.threadAgentActionsAtom, [note('applied')]);
            await Promise.all(windows.map((window) => window.store.set(window.execution.undoAgentActionsAtom, { actions: [note('applied')] })));
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(counts.undos).toBe(1);
            expect(counts.undoneUpdates).toBe(1);
            expect(claims.held()).toEqual([]);
        } finally {
            (globalThis as any).Zotero.Beaver = previous;
            vi.resetModules();
        }
    }, 60_000);
});
