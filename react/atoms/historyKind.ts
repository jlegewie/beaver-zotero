import { atom } from 'jotai';
import { preferencesRevisionAtom } from './preferences';
import { getPref, setPref } from '../../src/utils/prefs';

/** Which history a surface lists: the user's chats or their tables. */
export type HistoryKind = 'chats' | 'tables';

/**
 * The history kind the user last chose, on any surface: the home footer, the
 * chat list and the separate window's sidebar. Defaults to chats and changes
 * only when the user picks the other kind. Surfaces show the tables kind only
 * while the user has a table, so a stored "tables" is shown as chats without
 * one.
 *
 * Preference-backed so the choice survives restarts; read through the
 * preferences revision so every renderer follows a change made in another.
 */
export const historyKindAtom = atom(
    (get): HistoryKind => {
        get(preferencesRevisionAtom);
        return getPref('historyKind') === 'tables' ? 'tables' : 'chats';
    },
    (_get, _set, kind: HistoryKind) => {
        setPref('historyKind', kind);
    },
);
