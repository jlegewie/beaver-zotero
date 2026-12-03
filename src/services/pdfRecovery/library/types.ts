/**
 * What the library's state looks like from outside the plugin realm: the
 * card and the settings read it through `addon.runtime`.
 *
 * Esbuild- and webpack-safe: types and constants only.
 */

/** Published through `addon.runtime` whenever the library's state, queue or outcomes change. */
export const LIBRARY_ACCESS_CHANGED_EVENT = 'library-access:changed';

/**
 * - `unknown`: at startup, after a restart; the next attempt finds out.
 * - `live`: a library download or a sign-in got through this session.
 * - `needs_sign_in`: an attempt reached the university's sign-in.
 */
export type LibraryState = 'unknown' | 'live' | 'needs_sign_in';

/**
 * Why a library attempt gave no PDF (`failure_reason` on the wire):
 * - `needs_sign_in`: the attempt reached the university's sign-in;
 * - `sign_in_failed`: the sign-in went round in a loop;
 * - `needs_check`: a site check the hidden browser can't pass;
 * - `no_pdf`: anything else, the publisher's own sign-in page included;
 * - `library_limit`: an attempt limit was reached.
 */
export type LibraryFailure = 'needs_sign_in' | 'sign_in_failed' | 'needs_check' | 'no_pdf' | 'library_limit';

/** The last library outcome of a paper this session. */
export type LibraryItemOutcome = LibraryFailure | 'daily_limit' | 'added';

/** Outcomes after which the card doesn't offer the paper again this session. */
export const LIBRARY_ENDED_OUTCOMES: ReadonlySet<LibraryItemOutcome | undefined> = new Set(['no_pdf', 'sign_in_failed', 'daily_limit']);

export interface LibraryAccessSnapshot {
    /** A library link is saved and its sign-in was confirmed once (Zotero 9 and later only). */
    connected: boolean;
    /** The library's name, as the user set it. */
    name: string | null;
    state: LibraryState;
    /** `${libraryId}-${itemKey}` of the import attempts waiting for their turn, in order. */
    waiting: string[];
    /** The paper whose attempt is running, if one is. */
    running: string | null;
    /** Each paper's last library outcome this session, by `${libraryId}-${itemKey}`. */
    outcomes: Record<string, LibraryItemOutcome>;
    /** Today's attempts reached the daily limit. */
    dailyLimitReached: boolean;
}

/** Most unattended library attempts per run. */
export const LIBRARY_RUN_LIMIT = 10;
/** Most library attempts per day, attended or not. */
export const LIBRARY_DAILY_LIMIT = 40;
