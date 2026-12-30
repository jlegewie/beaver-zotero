// @vitest-environment jsdom
/** When the home screen counts as seen, which ends the hint on how to open it. */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const prefs = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs[key],
    setPref: (key: string, value: unknown) => { prefs[key] = value; },
}));
vi.mock('../../../react/atoms/auth', async () => ({ userIdAtom: (await import('jotai')).atom<string | null>('user-1') }));
vi.mock('../../../react/atoms/preferences', async () => ({ preferencesRevisionAtom: (await import('jotai')).atom(0) }));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return { profileWithPlanAtom: atom(null), isDeviceAuthorizedAtom: atom(true) };
});
vi.mock('@beaver/agent-core/transport/clients/accountService', () => ({ accountService: {} }));
vi.mock('../../../react/atoms/ui', async () => ({ onHomeAtom: (await import('jotai')).atom(false) }));
vi.mock('../../../react/atoms/whereToStart', async () => ({ whereToStartSubmittingAtom: (await import('jotai')).atom(false) }));

import { userIdAtom } from '../../../react/atoms/auth';
import { homeSeenAtom } from '../../../react/atoms/firstRun';
import { preferencesRevisionAtom } from '../../../react/atoms/preferences';
import { onHomeAtom } from '../../../react/atoms/ui';
import { whereToStartSubmittingAtom } from '../../../react/atoms/whereToStart';
import { HOME_SEEN_DELAY_MS, useMarkHomeSeen } from '../../../react/hooks/useMarkHomeSeen';

let store: ReturnType<typeof createStore>;
let root: Root;
const set = (target: unknown, value: unknown) => act(() => { store.set(target as never, value as never); });
const wait = (ms = HOME_SEEN_DELAY_MS) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => {
    vi.useFakeTimers();
    delete prefs.homeSeenBy;
    store = createStore();
    root = createRoot(document.createElement('div'));
    const Harness = () => { useMarkHomeSeen(); return null; };
    act(() => { root.render(React.createElement(Provider, { store }, React.createElement(Harness))); });
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });

it('counts once home has stayed up for a moment', () => {
    set(onHomeAtom, true);
    wait(HOME_SEEN_DELAY_MS - 1);
    expect(prefs.homeSeenBy).toBeUndefined();
    wait(1);
    expect(prefs.homeSeenBy).toBe('user-1');
});

it('ignores home on the way to a chat', () => {
    set(onHomeAtom, true);
    wait(HOME_SEEN_DELAY_MS / 2);
    set(onHomeAtom, false);
    wait();
    expect(prefs.homeSeenBy).toBeUndefined();
});

it('ignores home while a first task is starting, however long that takes', () => {
    set(whereToStartSubmittingAtom, true);
    set(onHomeAtom, true);
    wait(10 * HOME_SEEN_DELAY_MS);
    expect(prefs.homeSeenBy).toBeUndefined();
    // The start failed and left the user on home.
    set(whereToStartSubmittingAtom, false);
    wait();
    expect(prefs.homeSeenBy).toBe('user-1');
});

it('remembers it for the account that saw it', () => {
    store.set(homeSeenAtom);
    store.set(preferencesRevisionAtom as never, 1 as never);
    expect(store.get(homeSeenAtom)).toBe(true);
    store.set(userIdAtom as never, 'user-2' as never);
    expect(store.get(homeSeenAtom)).toBe(false);
    store.set(userIdAtom as never, null as never);
    expect(store.get(homeSeenAtom)).toBe(false);
});
