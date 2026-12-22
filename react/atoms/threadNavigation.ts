import { atom } from 'jotai';

/**
 * Counts chat navigations in this window, so work the window started for
 * one chat (preparing a message, loading history) can tell it has been left
 * behind.
 */
export const threadNavigationSeqAtom = atom(0);

/**
 * The latest navigation that has finished replacing the message box (cleared
 * it, or kept it): while it trails `threadNavigationSeqAtom`, a navigation is
 * on its way and whatever is put in the box may still be cleared.
 */
export const threadNavigationSettledAtom = atom(0);
