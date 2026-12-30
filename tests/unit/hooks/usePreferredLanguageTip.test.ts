// @vitest-environment jsdom

/**
 * The trigger for the action-language tip: the first action the user ran
 * without typing, once its run has finished.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ show: vi.fn(() => true), prefs: { preferredLanguage: '' } as Record<string, unknown> }));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/prefs', () => ({ getPref: (key: string) => mocks.prefs[key] }));
vi.mock('../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return { panelPopupMessagesAtom: atom([]), visibleFloatingPopupMessagesAtom: atom([]) };
});
vi.mock('../../../react/atoms/agentRunAtoms', async () => {
    const { atom } = await import('jotai');
    return { isWSChatPendingAtom: atom(false) };
});
vi.mock('../../../react/atoms/featureCreditRuns', async () => {
    const { atom } = await import('jotai');
    return { earnedFeatureCreditsAtom: atom(new Map()) };
});
vi.mock('../../../react/atoms/featureTips', async () => {
    const { atom } = await import('jotai');
    return { showFeatureTipAtom: atom(null, (_get, _set, tipId: string) => mocks.show(tipId)) };
});

import { activeRunAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { panelPopupMessagesAtom } from '../../../react/atoms/ui';
import { earnedFeatureCreditsAtom } from '../../../react/atoms/featureCreditRuns';
import { usePreferredLanguageTip } from '../../../react/hooks/usePreferredLanguageTip';

const SUMMARIZE = { command: 'summarize', action_id: 'builtin-summarize', prompt: 'Summarize the paper.' };
const run = (id: string, status: string, content = '/summarize') =>
    ({ id, status, user_prompt: { content, actions: content.startsWith('/') ? [SUMMARIZE] : [] } }) as any;

let store = createStore();
const roots: { root: Root; container: HTMLDivElement }[] = [];
const originalLocale = (Zotero as any).locale;

function mount() {
    const Harness: React.FC = () => { usePreferredLanguageTip(); return null; };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, container });
    act(() => { root.render(React.createElement(Provider, { store }, React.createElement(Harness))); });
}

function unmountAll() {
    act(() => { roots.forEach(({ root }) => root.unmount()); });
    roots.forEach(({ container }) => container.remove());
    roots.length = 0;
}

const set = (atom: any, value: unknown) => act(() => { store.set(atom, value); });
const wait = () => act(() => { vi.advanceTimersByTime(2000); });

/** Streams a run here and finishes it. */
function runHere(id: string, content?: string) {
    set(activeRunAtom, run(id, 'in_progress', content));
    act(() => {
        store.set(activeRunAtom, null);
        store.set(threadRunsAtom, [...store.get(threadRunsAtom), run(id, 'completed', content)]);
    });
}

beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    store = createStore();
    mocks.prefs.preferredLanguage = '';
    mocks.show.mockReturnValue(true);
    (Zotero as any).locale = 'de';
});

afterEach(() => {
    unmountAll();
    vi.useRealTimers();
    (Zotero as any).locale = originalLocale;
});

describe('usePreferredLanguageTip', () => {
    it('does not ask before the user runs an action', () => {
        mount();
        wait();
        expect(mocks.show).not.toHaveBeenCalled();
    });

    it('asks once an action run without typed text has finished', () => {
        mount();
        set(activeRunAtom, run('run-1', 'in_progress'));
        wait();
        expect(mocks.show).not.toHaveBeenCalled();

        act(() => {
            store.set(activeRunAtom, null);
            store.set(threadRunsAtom, [run('run-1', 'completed')]);
        });
        wait();
        expect(mocks.show).toHaveBeenCalledExactlyOnceWith('preferred-language');
    });

    it('does not ask after a message the user typed', () => {
        mount();
        runHere('run-1', 'Summarize this paper');
        wait();
        expect(mocks.show).not.toHaveBeenCalled();
    });

    it('does not ask for runs that come with a thread\'s history', () => {
        mount();
        set(threadRunsAtom, [run('old-run', 'completed')]);
        wait();
        expect(mocks.show).not.toHaveBeenCalled();
    });

    it('does not ask after a run that failed or was stopped', () => {
        mount();
        set(activeRunAtom, run('run-1', 'in_progress'));
        act(() => {
            store.set(activeRunAtom, null);
            store.set(threadRunsAtom, [run('run-1', 'error')]);
        });
        wait();
        expect(mocks.show).not.toHaveBeenCalled();
    });

    it('waits until the reward card is closed', () => {
        mount();
        set(activeRunAtom, run('run-1', 'in_progress'));
        act(() => {
            store.set(activeRunAtom, null);
            store.set(threadRunsAtom, [run('run-1', 'completed')]);
            store.set(earnedFeatureCreditsAtom as any, new Map([['run-1', { runId: 'run-1' }]]));
        });
        wait();
        expect(mocks.show).not.toHaveBeenCalled();

        set(earnedFeatureCreditsAtom, new Map());
        wait();
        expect(mocks.show).toHaveBeenCalledExactlyOnceWith('preferred-language');
    });

    it.each([
        ['of a first-page task, which cannot be closed', 'run-1', { kind: 'where_to_start' }],
        ['in another chat', 'run-elsewhere', undefined],
    ])('does not wait for the receipt %s', (_name, earnedOn, origin) => {
        mount();
        set(activeRunAtom, run('run-1', 'in_progress'));
        act(() => {
            store.set(activeRunAtom, null);
            store.set(threadRunsAtom, [{ ...run('run-1', 'completed'), user_prompt: { origin } }]);
            store.set(earnedFeatureCreditsAtom as any, new Map([[earnedOn, { runId: earnedOn }]]));
        });
        wait();
        expect(mocks.show).toHaveBeenCalledExactlyOnceWith('preferred-language');
    });

    it('waits for another popup', () => {
        store.set(panelPopupMessagesAtom as any, [{ id: 'other' }]);
        mount();
        runHere('run-1');
        wait();
        expect(mocks.show).not.toHaveBeenCalled();

        set(panelPopupMessagesAtom, []);
        wait();
        expect(mocks.show).toHaveBeenCalledExactlyOnceWith('preferred-language');
    });

    it('keeps what it has seen when the chat page unmounts and mounts again', () => {
        mount();
        set(activeRunAtom, run('run-1', 'in_progress'));
        act(() => {
            store.set(activeRunAtom, null);
            store.set(threadRunsAtom, [run('run-1', 'completed')]);
            store.set(earnedFeatureCreditsAtom as any, new Map([['run-1', { runId: 'run-1' }]]));
        });
        unmountAll();
        mount();
        wait();
        expect(mocks.show).not.toHaveBeenCalled();

        set(earnedFeatureCreditsAtom, new Map());
        wait();
        expect(mocks.show).toHaveBeenCalledExactlyOnceWith('preferred-language');

        unmountAll();
        mount();
        runHere('run-2');
        wait();
        expect(mocks.show).toHaveBeenCalledTimes(1);
    });

    it('sees a run that finished while the chat page was unmounted', () => {
        mount();
        set(activeRunAtom, run('run-1', 'in_progress'));
        unmountAll();
        act(() => {
            store.set(activeRunAtom, null);
            store.set(threadRunsAtom, [run('run-1', 'completed')]);
        });
        mount();
        wait();
        expect(mocks.show).toHaveBeenCalledExactlyOnceWith('preferred-language');
    });

    it('stops asking when the interface is English or a language is picked', () => {
        (Zotero as any).locale = 'en-US';
        mount();
        runHere('run-1');
        wait();
        (Zotero as any).locale = 'de';
        runHere('run-2');
        wait();
        expect(mocks.show).not.toHaveBeenCalled();
    });

    it('asks again after the next run when the tip was held back', () => {
        mocks.show.mockReturnValueOnce(false);
        mount();
        runHere('run-1');
        wait();
        expect(mocks.show).toHaveBeenCalledTimes(1);

        runHere('run-2', 'A typed follow-up');
        wait();
        expect(mocks.show).toHaveBeenCalledTimes(2);
        runHere('run-3');
        wait();
        expect(mocks.show).toHaveBeenCalledTimes(2);
    });
});
