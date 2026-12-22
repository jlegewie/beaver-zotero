import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';

const mocks = vi.hoisted(() => ({
    prefs: new Map<string, string>(),
    kind: 'main' as 'main' | 'standalone',
}));

vi.mock('../../../src/utils/prefs', () => ({
    getPref: (name: string) => mocks.prefs.get(name),
    setPref: (name: string, value: string) => { mocks.prefs.set(name, value); },
}));
vi.mock('../../../react/runtime/windowRuntime', () => ({
    tryGetWindowRuntime: () => ({ kind: mocks.kind }),
}));

import { historyKindAtom, seedHistoryKind } from '../../../react/atoms/historyKind';

beforeEach(() => {
    mocks.prefs.clear();
    mocks.kind = 'main';
});

describe('historyKindAtom', () => {
    it('defaults to chats', () => {
        expect(createStore().get(historyKindAtom)).toBe('chats');
    });

    it('starts from the last choice made in a window of its kind', () => {
        mocks.prefs.set('historyKind', 'tables');
        expect(createStore().get(historyKindAtom)).toBe('tables');
        mocks.kind = 'standalone';
        expect(createStore().get(historyKindAtom)).toBe('chats');
    });

    it('keeps each window’s choice to itself', () => {
        const main = createStore();
        const other = createStore();
        expect(other.get(historyKindAtom)).toBe('chats');
        main.set(historyKindAtom, 'tables');
        expect(main.get(historyKindAtom)).toBe('tables');
        // Another open window does not follow.
        expect(other.get(historyKindAtom)).toBe('chats');
        expect(mocks.prefs.get('historyKind')).toBe('tables');
    });

    it('keeps the choice it opened with, even when another window chooses before it first shows history', () => {
        const opened = createStore();
        seedHistoryKind(opened);
        createStore().set(historyKindAtom, 'tables');
        expect(opened.get(historyKindAtom)).toBe('chats');
    });

    it('remembers the separate window’s choice apart from the main windows’', () => {
        mocks.kind = 'standalone';
        createStore().set(historyKindAtom, 'tables');
        expect(mocks.prefs.get('historyKindWindow')).toBe('tables');
        expect(mocks.prefs.get('historyKind')).toBeUndefined();
    });
});
