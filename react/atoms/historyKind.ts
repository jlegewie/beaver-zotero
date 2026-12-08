import { atom, type createStore } from 'jotai';
import { getPref, setPref } from '../../src/utils/prefs';
import { tryGetWindowRuntime } from '../runtime/windowRuntime';

/** Which history a surface lists: the user's chats or their tables. */
export type HistoryKind = 'chats' | 'tables';

/**
 * The preference a window's choice is remembered in: one for Zotero's main
 * windows, one for the separate Beaver window.
 */
function historyKindPref(): 'historyKind' | 'historyKindWindow' {
    return tryGetWindowRuntime()?.kind === 'standalone' ? 'historyKindWindow' : 'historyKind';
}

const chosenKindAtom = atom<HistoryKind | null>(null);

function storedKind(): HistoryKind {
    return getPref(historyKindPref()) === 'tables' ? 'tables' : 'chats';
}

/**
 * Fixes the window's starting choice when its renderer starts, so a later
 * choice in another window does not reach it even before it first shows its
 * history.
 */
export function seedHistoryKind(store: ReturnType<typeof createStore>): void {
    store.set(chosenKindAtom, storedKind());
}

/**
 * The history kind this window shows: the home footer and the chat list of a
 * main window share it, and the separate window has its own. Defaults to
 * chats and changes only when the user picks the other kind in this window;
 * another window's choice never changes it. Surfaces show the tables kind
 * only while the user has a table, so a stored "tables" is shown as chats
 * without one.
 *
 * A window starts from the last choice made in a window of its kind before
 * it opened (see {@link seedHistoryKind}), so the choice also survives
 * restarts.
 */
export const historyKindAtom = atom(
    (get): HistoryKind => get(chosenKindAtom) ?? storedKind(),
    (_get, set, kind: HistoryKind) => {
        set(chosenKindAtom, kind);
        setPref(historyKindPref(), kind);
    },
);
