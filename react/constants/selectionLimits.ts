/**
 * How much of a Zotero selection Beaver works with.
 *
 * Context keeps the first rows of a selection, and an action picked for it runs
 * on at most `MAX_ACTION_ITEMS` of the papers, files or notes those rows give
 * (a paper and its own PDF are one). The user is told when either cuts.
 */

/** Most selected rows kept in context; the full count is tracked separately. */
export const MAX_SELECTED_ROWS = 200;

/** Most items an action picked for a selection runs on. */
export const MAX_ACTION_ITEMS = 50;
