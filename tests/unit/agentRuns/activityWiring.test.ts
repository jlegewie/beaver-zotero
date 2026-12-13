// @vitest-environment jsdom
/**
 * What the instance publishes about its chats reaches a window's composer:
 * the registry's activity, projected into the window's store, holds Send and
 * shows the limit notice in a chat that is not working, and lets go once a
 * chat ends. A chat that counts toward the limit is listed as responding.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { Provider } from 'jotai';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
const provider = vi.hoisted(() => ({ create: vi.fn((_options: ZoteroDataProviderOptions) => ({})) }));
vi.mock('../../../src/services/zoteroDataProvider', () => ({ createZoteroDataProvider: provider.create }));

import type { AgentRun } from '@beaver/agent-core/agents/types';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import type { ZoteroDataProviderOptions } from '../../../src/services/zoteroDataProvider';
import { popupMessagesAtom } from '../../../react/atoms/ui';
import { addPopupMessageAtom } from '../../../react/utils/popupMessageUtils';
import { createWindowRunViewer } from '../../../react/runtime/windowRunHost';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import { attachRunActivityProjection } from '../../../react/runtime/runActivityProjection';
import { historyUpdatesAtom, scanReadsWithoutOcrAtom, deriveChatAttention, runActivityAtom, sendAtCapacityAtom, shownSessionIdAtom } from '../../../react/atoms/runActivity';
import { store } from '../../../react/store';
import CapacityBar from '../../../react/components/input/CapacityBar';

const streaming = (id: string) => ({ id, status: 'in_progress', model_messages: [] }) as unknown as AgentRun;
const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
};

describe('the limit on chats working at once, from the instance to the composer', () => {
    let runs: InstanceAgentRuns;
    let root: Root;
    let container: HTMLDivElement;

    beforeEach(() => {
        const listeners = new Map<string, Set<(detail: unknown) => void>>();
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) },
            mutations: { cancelOwner: vi.fn() },
            syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
            presence: undefined,
            runtime: {
                publish: (name: string, detail: unknown) => listeners.get(name)?.forEach((listener) => listener(detail)),
                subscribe: () => () => {},
                subscribeWindow: (_runtime: unknown, name: string, listener: (detail: unknown) => void) => {
                    if (!listeners.has(name)) listeners.set(name, new Set());
                    listeners.get(name)!.add(listener);
                    return () => listeners.get(name)!.delete(listener);
                },
            },
        };
        let unseen = '';
        runs = new InstanceAgentRuns({ unseenStorage: { read: () => unseen, write: (value) => { unseen = value; } } });
        (globalThis as any).Zotero.Beaver.agentRuns = runs;
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });
    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        delete (globalThis as any).Zotero.Beaver.agentRuns;
    });

    it('hydrates the same updates in a newly attached window and projects an acknowledgement without changing activity', async () => {
        attachRunActivityProjection({ id: 'sidebar', kind: 'main' } as any);
        const port = runs.acquire('holder', 'background');
        port.set('activeRun', streaming('run-1'));
        await flush();
        (runs as any).sessions.get(port.sessionId).session.admissions++;
        port.set('pendingQuestions', new Map([['q', { toolcallId: 'q' }]]));
        await flush();
        const updates = store.get(historyUpdatesAtom);
        expect(updates.background).toBeTruthy();
        attachRunActivityProjection({ id: 'window', kind: 'standalone' } as any);
        expect(store.get(historyUpdatesAtom)).toEqual(updates);
        const activity = store.get(runActivityAtom);
        runs.acknowledgeHistory(updates);
        expect(store.get(historyUpdatesAtom)).toEqual({});
        expect(store.get(runActivityAtom)).toBe(activity);
    });

    it('hydrates scans from background chats on attach and follows subsequent reads', () => {
        runs.acquire('holder', 'background');
        const report = provider.create.mock.calls.at(-1)![0].onScanReadWithoutOcr!;
        const scan = { runId: 'run-1', libraryId: 1, zoteroKey: 'PDF', reason: 'off', pageCount: 2 } as const;
        report(scan);
        attachRunActivityProjection({ id: 'window-1' } as any);
        expect(store.get(scanReadsWithoutOcrAtom)).toEqual([scan]);
        const next = { ...scan, zoteroKey: 'NEXT' };
        report(next);
        expect(store.get(scanReadsWithoutOcrAtom)).toEqual([scan, next]);
        runs.closeAll('Account changed', 'account');
        expect(store.get(scanReadsWithoutOcrAtom)).toEqual([]);
    });

    it.each([true, false])('clears the refusal when a slot opens (activity already published: %s)', async published => {
        runs.setCapacity(2);
        attachRunActivityProjection({ id: 'window-1' } as any);
        runs.attachWindow('window-1', createWindowRunViewer(store));
        const shown = runs.open('window-1', 'thread-shown');
        store.set(currentThreadIdAtom, published ? 'thread-shown' : 'already-left');
        store.set(shownSessionIdAtom, shown.sessionId);
        act(() => root.render(React.createElement(Provider, { store }, React.createElement(CapacityBar))));

        const first = runs.acquire('holder-1', 'thread-1');
        first.set('activeRun', streaming('run-1'));
        const second = runs.acquire('holder-2', 'thread-2');
        second.set('activeRun', streaming('run-2'));
        if (published) {
            await act(flush);
            expect(store.get(sendAtCapacityAtom)).toEqual({ working: 2 });
            expect(container.textContent).toContain('2 chats are responding. You can send when one finishes.');
        }
        store.set(addPopupMessageAtom, { id: 'other-warning', type: 'warning', title: 'Other', text: 'Keep me' });
        act(() => {
            expect(shown.refuseAtCapacity()).toBe(true);
            expect(shown.refuseAtCapacity()).toBe(true);
        });
        expect(store.get(popupMessagesAtom)).toHaveLength(2);
        second.set('activeRun', { ...streaming('run-2'), status: 'completed' });
        await act(flush);
        expect(store.get(sendAtCapacityAtom)).toBeNull();
        expect(container.textContent).toBe('');
        expect(store.get(popupMessagesAtom).map(message => message.id)).toEqual(['other-warning']);
        store.set(popupMessagesAtom, []);
        store.set(currentThreadIdAtom, null);
    });

    it('lists a chat that counts toward the limit under Responding, though its parked run\'s cards still show', async () => {
        runs.setCapacity(1);
        attachRunActivityProjection({ id: 'window-1' } as any);
        const shown = runs.acquire('window-1', 'thread-shown');
        store.set(shownSessionIdAtom, shown.sessionId);
        const resume = runs.acquire('holder-1', 'thread-1');
        resume.set('activeRun', { ...streaming('resume-1'), user_prompt: { content: '', deferred_results: { 'call-1': {} } } });
        resume.set('pendingQuestions', new Map([['call-2', { id: 'call-2' }]]));
        resume.set('parkedAnswersInFlight', new Set(['call-1']));
        await flush();

        const thread = { id: 'thread-1', updatedAt: '2026-11-27T00:00:00Z' };
        const attention = deriveChatAttention({
            activity: store.get(runActivityAtom),
            entities: new Map([[thread.id, thread]]),
            listed: () => true,
            shown: { threadId: 'thread-shown', sessionId: shown.sessionId },
        });
        expect(attention.responding).toEqual([thread]);
        expect(attention.needsInput).toEqual([]);
        expect(attention.counts).toEqual({ responding: 1, needsInput: 0, newResponses: 0 });
        // The same chat holds the shown chat's Send.
        expect(store.get(sendAtCapacityAtom)).toEqual({ working: 1 });
    });
});
