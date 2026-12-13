/**
 * A window reaches a session evaluated in another realm through its port.
 *
 * The plugin realm and a window each evaluate their own copy of the engine
 * modules, so the same atom is a different object in each. Here the two
 * realms are two module graphs: the window projects the session's state,
 * writes it and starts engine actions by name, and never hands the session
 * one of its own atoms.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ tryGetWindowRuntime: () => undefined }));

import type { AgentRun } from '@beaver/agent-core/agents/types';
import type { AgentService } from '@beaver/agent-core/transport/agentService';
import { fakeRunHost } from '../../helpers/runSession';

/** One realm's copy of the modules a session and its window use. */
async function loadRealm() {
    return {
        jotai: await import('jotai/vanilla'),
        atoms: await import('@beaver/agent-core/run-state/atoms'),
        runSession: await import('../../../src/services/agentRuns/runSession'),
        sessionPort: await import('../../../src/services/agentRuns/sessionPort'),
        sessionState: await import('../../../src/services/agentRuns/sessionState'),
        engine: await import('../../../src/services/agentRuns/runEngine'),
        projection: await import('../../../react/runtime/runProjection'),
        sessionStore: await import('../../../react/runtime/runSessionStore'),
    };
}

function run(id: string, status: AgentRun['status']): AgentRun {
    return {
        id,
        thread_id: 'thread-1',
        status,
        model_messages: [],
        user_prompt: { content: 'question', is_resume: false },
    } as unknown as AgentRun;
}

describe('a session in another realm', () => {
    let plugin: Awaited<ReturnType<typeof loadRealm>>;
    let win: Awaited<ReturnType<typeof loadRealm>>;
    let session: InstanceType<typeof plugin.runSession.RunSession>;
    let view: ReturnType<typeof win.jotai.createStore>;
    let detach: () => void;

    beforeEach(async () => {
        vi.resetModules();
        plugin = await loadRealm();
        vi.resetModules();
        win = await loadRealm();
        session = new plugin.runSession.RunSession(
            plugin.jotai.createStore(),
            { close: vi.fn() } as unknown as AgentService,
            fakeRunHost(),
        );
        win.runSession.installSessionPort(plugin.sessionPort.createSessionPort(session));
        view = win.jotai.createStore();
        detach = win.projection.attachRunProjection(
            win.runSession.getSessionPort(),
            view,
            win.sessionState.sessionStateAtoms(),
            () => null,
        ).detach;
    });

    afterEach(() => detach());

    describe('streaming through the plugin port', () => {
        // The original view has no frame clock. These viewers paint every 10 ms.
        function viewer() {
            const store = win.jotai.createStore();
            const frameWindow = {
                requestAnimationFrame: (callback: () => void) => setTimeout(callback, 10),
                cancelAnimationFrame: clearTimeout,
            } as unknown as Window;
            const projection = win.projection.attachRunProjection(
                plugin.sessionPort.createSessionPort(session), store, win.sessionState.sessionStateAtoms(), () => frameWindow,
            );
            return { ...projection, active: () => store.get(win.atoms.activeRunAtom), store };
        }

        const delta = (content_delta: string, part_index = 0, part_kind: 'text' | 'thinking' = 'text') => ({
            event: 'part_delta' as const, run_id: 'run-1', message_index: 0, part_index, part_kind, content_delta,
        });

        beforeEach(() => {
            vi.useFakeTimers();
            session.store.set(plugin.atoms.activeRunAtom, run('run-1', 'in_progress'));
        });

        afterEach(() => vi.useRealTimers());

        it('keeps every delta and paces only subsequent text in each viewer, including the trailing update', () => {
            const callbacks = plugin.engine.createWSCallbacks(session.store.set, session);
            const first = viewer();
            callbacks.onPartDelta!(delta('A'));
            vi.advanceTimersByTime(10);
            const initial = first.active();
            expect(initial).toBe(session.store.get(plugin.atoms.activeRunAtom));

            callbacks.onPartDelta!(delta('B'));
            vi.advanceTimersByTime(20);
            const second = viewer();
            expect(second.active()).toBe(session.store.get(plugin.atoms.activeRunAtom));
            callbacks.onPartDelta!(delta('C'));
            vi.advanceTimersByTime(10);
            expect(second.active()).toMatchObject({ model_messages: [{ parts: [{ content: 'ABC' }] }] });
            expect(first.active()).toBe(initial);

            callbacks.onPartDelta!(delta('D'));
            expect(view.get(win.atoms.activeRunAtom)).toMatchObject({ model_messages: [{ parts: [{ content: 'ABCD' }] }] });
            second.detach();
            vi.advanceTimersByTime(19);
            expect(first.active()).toBe(initial);
            vi.advanceTimersByTime(1);
            expect(first.active()).toBe(session.store.get(plugin.atoms.activeRunAtom));
            vi.advanceTimersByTime(100);
            expect(second.active()).toMatchObject({ model_messages: [{ parts: [{ content: 'ABC' }] }] });
            first.detach();
        });

        it('keeps a normal frame for new parts, thinking and replacement snapshots amid appends', async () => {
            const callbacks = plugin.engine.createWSCallbacks(session.store.set, session);
            const shown = viewer();
            callbacks.onPartDelta!(delta('A'));
            vi.advanceTimersByTime(10);
            callbacks.onPartDelta!(delta('B'));
            callbacks.onPartDelta!(delta('thinking', 1, 'thinking'));
            callbacks.onPartDelta!(delta('C'));
            vi.advanceTimersByTime(10);
            expect(shown.active()).toBe(session.store.get(plugin.atoms.activeRunAtom));
            callbacks.onPartDelta!(delta('more', 1, 'thinking'));
            vi.advanceTimersByTime(10);
            expect(shown.active()).toBe(session.store.get(plugin.atoms.activeRunAtom));
            callbacks.onPartDelta!(delta('new', 2));
            vi.advanceTimersByTime(10);
            expect(shown.active()).toBe(session.store.get(plugin.atoms.activeRunAtom));
            callbacks.onPartDelta!(delta(' text', 2));
            await callbacks.onPart!({
                event: 'part', run_id: 'run-1', message_index: 0, part_index: 2,
                part: { part_kind: 'text', content: 'replacement' },
            });
            vi.advanceTimersByTime(10);
            expect(shown.active()).toBe(session.store.get(plugin.atoms.activeRunAtom));
            shown.detach();
        });

        it('flushes pending text on control events, explicit reads and run replacement', () => {
            const callbacks = plugin.engine.createWSCallbacks(session.store.set, session);
            const shown = viewer();
            callbacks.onPartDelta!(delta('A'));
            vi.advanceTimersByTime(10);
            callbacks.onPartDelta!(delta('B'));
            shown.flush();
            expect(shown.active()).toBe(session.store.get(plugin.atoms.activeRunAtom));
            callbacks.onPartDelta!(delta('C'));
            vi.advanceTimersByTime(30);
            callbacks.onStreamingDone!({ event: 'streaming_done', run_id: 'run-1' });
            expect(shown.store.get(win.engine.streamingDoneRunIdsAtom).has('run-1')).toBe(true);
            expect(shown.active()).toBe(session.store.get(plugin.atoms.activeRunAtom));
            const flushed = shown.active();
            callbacks.onPartDelta!(delta('D'));
            vi.advanceTimersByTime(40);
            expect(shown.active()).toBe(flushed);
            const replacement = run('run-2', 'in_progress');
            session.store.set(plugin.atoms.activeRunAtom, replacement);
            expect(shown.active()).toBe(replacement);
            vi.advanceTimersByTime(100);
            expect(shown.active()).toBe(replacement);
            shown.detach();
        });
    });

    it('evaluates separate atoms in each realm', () => {
        expect(win.atoms.activeRunAtom).not.toBe(plugin.atoms.activeRunAtom);
        expect(win.engine.closeWSConnectionAtom).not.toBe(plugin.engine.closeWSConnectionAtom);
    });

    it('projects session state onto the window by name, sharing the values', () => {
        const active = run('run-1', 'in_progress');
        session.store.set(plugin.atoms.activeRunAtom, active);
        session.store.set(plugin.atoms.currentThreadIdAtom, 'thread-1');

        expect(view.get(win.atoms.activeRunAtom)).toBe(active);
        expect(view.get(win.atoms.currentThreadIdAtom)).toBe('thread-1');
    });

    it('writes the window\'s changes to the session, not to its own copies', () => {
        const chat = win.sessionStore.runSessionStore();
        chat.set(win.atoms.currentThreadNameAtom, 'Renamed');
        chat.set(win.atoms.threadRunsAtom, (previous: AgentRun[]) => [...previous, run('run-0', 'completed')]);

        expect(session.store.get(plugin.atoms.currentThreadNameAtom)).toBe('Renamed');
        expect(session.store.get(plugin.atoms.threadRunsAtom).map((entry: AgentRun) => entry.id)).toEqual(['run-0']);
        expect(view.get(win.atoms.currentThreadNameAtom)).toBe('Renamed');
    });

    it('runs an engine action the window starts in the session\'s realm', () => {
        session.store.set(plugin.engine.isWSChatPendingAtom, true);

        // The window sets its own copy of the action on its own store.
        view.set(win.engine.resetWSStateAtom);

        expect(session.store.get(plugin.engine.isWSChatPendingAtom)).toBe(false);
        expect(view.get(win.engine.isWSChatPendingAtom)).toBe(false);
    });

    it('refuses an atom that is not session state', () => {
        const stray = win.jotai.atom(0);
        expect(() => win.sessionStore.runSessionStore().set(stray, 1)).toThrow(/Not a session atom/);
    });

    it('stops applying the session\'s state once detached', () => {
        detach();
        session.store.set(plugin.atoms.currentThreadIdAtom, 'thread-2');
        expect(view.get(win.atoms.currentThreadIdAtom)).toBeNull();
        detach = () => {};
    });
});
