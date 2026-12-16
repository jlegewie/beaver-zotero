/**
 * What the library's state looks like from outside the plugin realm: the
 * card and the settings read it through `addon.runtime`.
 *
 * Esbuild- and webpack-safe: types and constants only.
 */

import type { LibraryLinkKind } from './link';

/**
 * How the user reaches their library: through a link Beaver signs in with
 * (`LibraryLinkKind`), or through their university's VPN, which Beaver can't
 * see or control: it only reminds the user to connect it before trying a
 * paper again.
 */
export type LibraryKind = LibraryLinkKind | 'vpn';

/** Published through `addon.runtime` whenever the library's state, queue or outcomes change. */
export const LIBRARY_ACCESS_CHANGED_EVENT = 'library-access:changed';

/**
 * - `unknown`: at startup, after a restart; the next attempt finds out.
 * - `live`: a library download or a sign-in got through this session.
 * - `needs_sign_in`: an attempt reached the university's sign-in.
 */
export type LibraryState = 'unknown' | 'live' | 'needs_sign_in';

/**
 * How a sign-in window ended. `not_enabled`: OpenAthens turned the link away
 * (its redirector isn't enabled for the organisation in the link).
 * `return_failed`: the publisher didn't complete the return from the university.
 * `refused`: the university's sign-in turned the test article's publisher away.
 */
export type SignInOutcome = 'signed_in' | 'unconfirmed' | 'return_failed' | 'refused' | 'not_enabled' | 'closed' | 'timed_out';

/**
 * Why a library attempt gave no PDF (`failure_reason` on the wire):
 * - `needs_sign_in`: the attempt reached the university's sign-in;
 * - `sign_in_failed`: the sign-in went round in a loop;
 * - `needs_check`: a site check an unattended attempt can't pass, or a consent
 *   page: the library's window gets the paper;
 * - `no_pdf`: anything else, the publisher's own sign-in page included;
 * - `library_limit`: an attempt limit was reached.
 */
export type LibraryFailure = 'needs_sign_in' | 'sign_in_failed' | 'needs_check' | 'no_pdf' | 'library_limit';

/**
 * What ended a failed attempt, in more detail than its `LibraryFailure`. Sent
 * as the library entry's outcome in the attempt trail, with the publisher's
 * host only:
 * - `check_not_cleared`, `check_on_pdf_link`: a site check an unattended attempt
 *   didn't pass, on the way to the article or on its PDF link;
 * - `consent_page`: the publisher asks the user to confirm something first:
 *   sharing the sign-in, or its terms of use before the PDF;
 * - `check_site`: not tried, the publisher's check stopped an earlier attempt
 *   this session;
 * - `not_provided`: the library's EZproxy server didn't pass the link on: it
 *   doesn't proxy the publisher's site;
 * - `not_set_up`: a university sign-in's direct link stayed with the publisher
 *   (its institution picker, an error page) and never reached the university:
 *   the publisher isn't set up for that sign-in;
 * - `sign_in_refused`: the university's sign-in turned the publisher away
 *   before asking the user anything (a federation hub that hasn't connected
 *   the publisher for the university);
 * - `no_direct_link`: not tried, Beaver has no university sign-in link for the
 *   paper's publisher;
 * - `doi_lookup_failed`: the DOI lookup failed and the link needs its result;
 * - `not_article`: the chain settled on a page that isn't the paper's;
 * - `no_pdf_link`: the article has no PDF link;
 * - `pdf_link_not_pdf`, `pdf_link_refused`, `pdf_link_no_answer`: what the
 *   last PDF link tried did instead: a page, an error status, nothing;
 * - `load_stalled`: the library link never started loading;
 * - `page_not_loaded`: the page the chain settled on couldn't be read: the
 *   browser never finished parsing it;
 * - `timed_out`: the attempt's time ran out;
 * - `not_saved`: the PDF arrived, but couldn't be saved in Zotero.
 */
export type LibraryFailureDetail =
    | 'check_not_cleared'
    | 'check_on_pdf_link'
    | 'consent_page'
    | 'check_site'
    | 'not_provided'
    | 'not_set_up'
    | 'sign_in_refused'
    | 'no_direct_link'
    | 'doi_lookup_failed'
    | 'not_article'
    | 'no_pdf_link'
    | 'pdf_link_not_pdf'
    | 'pdf_link_refused'
    | 'pdf_link_no_answer'
    | 'load_stalled'
    | 'page_not_loaded'
    | 'timed_out'
    | 'not_saved';

/** The last library outcome of a paper this session. */
export type LibraryItemOutcome = LibraryFailure | 'daily_limit' | 'added';

/** A temporary failure still allows an explicit retry, never an automatic one. */
export function libraryAttemptEnded(outcome?: LibraryItemOutcome, detail?: LibraryFailureDetail): boolean {
    if (outcome !== 'no_pdf') return outcome === 'sign_in_failed' || outcome === 'daily_limit';
    return detail !== 'doi_lookup_failed' && detail !== 'timed_out' && detail !== 'load_stalled' && detail !== 'page_not_loaded'
        && detail !== 'pdf_link_no_answer' && detail !== 'not_saved';
}

/**
 * What the library's window shows its page doing, as the attempt observed it:
 * - `opening`: the paper's library link is loading;
 * - `library`: the library's sign-in service (OpenAthens, EZproxy), on the way to the publisher;
 * - `sign_in`: the university's sign-in;
 * - `check`: a site check is up;
 * - `consent`: the publisher asks the user to confirm something first (sharing the sign-in, its terms of use);
 * - `article`: the article loaded, its PDF links are being read;
 * - `pdf`: a PDF link is opening;
 * - `downloading`: a file is arriving;
 * - `saving`: the PDF is being saved in Zotero.
 */
export type LibraryStep = 'opening' | 'library' | 'sign_in' | 'check' | 'consent' | 'article' | 'pdf' | 'downloading' | 'saving';

/** What the library's window is doing now, for the user (a click on the card, a sign-in). */
export interface LibraryActivity {
    /** The paper's title; null for a sign-in. */
    title: string | null;
    step: LibraryStep;
    /** When the step began (ms). */
    since: number;
    /** The publisher's host the page is on, once known. */
    host: string | null;
    /** The PDF link being opened, 1-based, and how many the article has. */
    link?: { index: number; count: number };
}

/** How one paper of the window's session ended. */
export interface LibraryResult {
    title: string | null;
    outcome: LibraryItemOutcome;
    detail?: LibraryFailureDetail;
}

/** The papers of the window's current session: since it opened. */
export interface LibrarySession {
    /** Finished, running, and waiting or announced: every paper Beaver knows it will try. */
    total: number;
    /** The finished papers, in the order they ended. */
    results: readonly LibraryResult[];
    /** A sign-in went through in the window. */
    signedIn: boolean;
}

export interface LibraryAccessSnapshot {
    /** Identity of the selected access method, independent of its display name. */
    configId?: string;
    /** A library link is saved and its sign-in was confirmed once (Zotero 9 and later only). */
    connected: boolean;
    /** The library's name, as the user set it. */
    name: string | null;
    /** How the saved library is reached: its link's sign-in service, or a VPN. */
    kind: LibraryKind | null;
    state: LibraryState;
    /** `${libraryId}-${itemKey}` of the import attempts waiting for their turn, in order. */
    waiting: string[];
    /** The paper whose attempt is running, if one is. */
    running: string | null;
    /** Each paper's last library outcome this session, by `${libraryId}-${itemKey}`. */
    outcomes: Record<string, LibraryItemOutcome>;
    /** What ended each failed paper's last attempt, when known, by the same key. */
    details: Record<string, LibraryFailureDetail>;
    /** Today's attempts reached the daily limit. */
    dailyLimitReached: boolean;
    /**
     * A failed Connect or a disabled link discovered at sign-in, until the next
     * Connect or a disconnect: Settings shows it after being reopened.
     */
    connectOutcome: Exclude<SignInOutcome, 'signed_in'> | null;
    /** What the library's window is doing, while it does something. */
    activity: LibraryActivity | null;
    session: LibrarySession;
}

/** What the card and the window call a library whose name isn't known. */
export const LIBRARY_FALLBACK_NAME = 'your institution';

/** Most unattended library attempts per run. */
export const LIBRARY_RUN_LIMIT = 10;
/** Most library attempts per day, attended or not. */
export const LIBRARY_DAILY_LIMIT = 40;

export function pdfRequestLimitExplanation(name: string | null) {
    return 'Publishers may restrict access after unusually high download activity. '
        + `To protect your access, Beaver makes up to ${LIBRARY_DAILY_LIMIT} PDF requests a day through ${name?.trim() || LIBRARY_FALLBACK_NAME}. `
        + 'Failed attempts count.';
}
