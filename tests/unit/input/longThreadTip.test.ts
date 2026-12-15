// @vitest-environment jsdom

import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore } from 'jotai';
import { describe, expect, it, vi } from 'vitest';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { backendHighTokenUsageRunsAtom, longThreadTipAtom } from '../../../react/atoms/longThreadTip';
import { preferencesRevisionAtom } from '../../../react/atoms/preferences';
import HighTokenUsageWarningBar from '../../../react/components/input/HighTokenUsageWarningBar';

const prefs = vi.hoisted(() => ({ enabled: true }));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => key === 'showHighTokenUsageWarningMessage' && prefs.enabled,
}));

function run(id: string, thread_id = 'chat', tokens?: number): AgentRun {
    return {
        id, thread_id, status: 'completed',
        total_usage: tokens == null ? undefined : { requests: 1, input_tokens: tokens, model_requests: [{ input_tokens: tokens }] },
    } as AgentRun;
}

describe('long conversation tip', () => {
    it('needs a server flag in the open chat, independent of local usage data', () => {
        const store = createStore();
        store.set(threadRunsAtom, [run('one', 'chat', 250_000)]);
        expect(store.get(longThreadTipAtom)).toBeNull();
        store.set(backendHighTokenUsageRunsAtom, { other: true });
        expect(store.get(longThreadTipAtom)).toBeNull();
        store.set(threadRunsAtom, [run('one'), run('two')]);
        store.set(backendHighTokenUsageRunsAtom, { one: true });
        expect(store.get(longThreadTipAtom)).toBe('chat');
        store.set(threadRunsAtom, [run('two')]);
        expect(store.get(longThreadTipAtom)).toBeNull();
    });

    it('respects the existing preference and dismisses only for the current chat', () => {
        const store = createStore();
        store.set(threadRunsAtom, [run('one')]);
        store.set(backendHighTokenUsageRunsAtom, { one: true, two: true });
        prefs.enabled = false;
        try {
            expect(store.get(longThreadTipAtom)).toBeNull();
        } finally {
            prefs.enabled = true;
        }
        store.set(preferencesRevisionAtom, 1);
        expect(store.get(longThreadTipAtom)).toBe('chat');
        store.set(longThreadTipAtom, 'chat');
        expect(store.get(longThreadTipAtom)).toBeNull();
        store.set(threadRunsAtom, [run('two', 'other chat')]);
        expect(store.get(longThreadTipAtom)).toBe('other chat');
        store.set(threadRunsAtom, [run('one')]);
        expect(store.get(longThreadTipAtom)).toBeNull();
    });

    it('offers a fresh start and dismissal without making a pricing claim', () => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        const container = document.createElement('div');
        const root = createRoot(container);
        const onNewThread = vi.fn();
        const onDismiss = vi.fn();
        try {
            act(() => root.render(React.createElement(HighTokenUsageWarningBar, { onNewThread, onDismiss })));
            expect(container.textContent).toContain('stay focused');
            expect(container.textContent).not.toMatch(/credit|token|cost|save money/i);
            act(() => container.querySelector('a')!.click());
            act(() => container.querySelector('button')!.click());
            expect(onNewThread).toHaveBeenCalledOnce();
            expect(onDismiss).toHaveBeenCalledOnce();
        } finally {
            act(() => root.unmount());
            vi.unstubAllGlobals();
        }
    });
});
