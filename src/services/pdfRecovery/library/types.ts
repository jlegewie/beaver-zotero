/**
 * What the library's state looks like from outside the plugin realm: the
 * card and the settings read it through `addon.runtime`.
 *
 * Shared types and pure decisions for the plugin and the card.
 */

import type { ChainPhase } from './chain';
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
 * `publisher_down`: the test article's publisher answered with a server error
 * before the sign-in started, which says nothing about the library's link.
 */
export type SignInOutcome = 'signed_in' | 'unconfirmed' | 'publisher_down' | 'return_failed' | 'refused' | 'not_enabled' | 'closed' | 'timed_out';

/**
 * One publisher's failed sign-in during Connect, as a report sends it: no
 * address, and no university or library host.
 */
export interface SignInTrial {
    publisher: 'springer' | 'elsevier' | 'oup';
    outcome: Exclude<SignInOutcome, 'signed_in'>;
    /** Where the sign-in's last page sat. */
    phase: ChainPhase;
    elapsed_ms: number;
    /** The last page's status. */
    http_status?: number;
}

/** A Connect that didn't sign in: its result, and each publisher's behind it. */
export interface ConnectFailure {
    outcome: Exclude<SignInOutcome, 'signed_in'>;
    trials: readonly SignInTrial[];
}

/** Whether papers can be tried after a sign-in ended this way: each one's own link may still sign in. */
export function canTryPapers(outcome: SignInOutcome): boolean {
    return outcome === 'signed_in' || outcome === 'unconfirmed' || outcome === 'publisher_down';
}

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
 * - `publisher_sign_in`: the publisher showed a password form or redirected
 *   a reused session to a sign-in hand-off that stayed put;
 * - `other_article`: the chain settled on a page that names another paper;
 * - `off_publisher`: the chain settled on a page outside the publisher's site;
 * - `publisher_page`: the chain settled on the publisher's site without
 *   identifying the article;
 * - `page_unverified`: the chain settled on a page Beaver couldn't check
 *   against the paper: it names no DOI, and no publisher site is known to
 *   compare it with;
 * - `not_article`: older attempts' word for the five above, kept to read
 *   their records;
 * - `no_pdf_link`: the article has no PDF link;
 * - `pdf_link_not_pdf`, `pdf_link_refused`, `pdf_link_no_answer`: what the
 *   last PDF link tried did instead: a page, an error status, nothing;
 * - `load_stalled`: the library link never started loading;
 * - `page_not_loaded`: the page the chain settled on couldn't be read (the
 *   browser never finished parsing it), or a sign-in hand-off on a library
 *   link's way to the article answered with a server error;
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
    | 'publisher_sign_in'
    | 'other_article'
    | 'off_publisher'
    | 'publisher_page'
    | 'page_unverified'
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

/**
 * `no_pdf` details another attempt may well get past: the page didn't load
 * or answer, the DOI lookup failed, the publisher showed its sign-in instead
 * of the article (its session or check may go through in the library's
 * window), or Beaver couldn't tell what the page was.
 */
const RETRYABLE_DETAILS: ReadonlySet<string> = new Set<LibraryFailureDetail>([
    'doi_lookup_failed', 'timed_out', 'load_stalled', 'page_not_loaded', 'pdf_link_no_answer', 'not_saved',
    'publisher_sign_in', 'page_unverified',
]);

export function retryableLibraryDetail(detail?: string | null): boolean {
    return !!detail && RETRYABLE_DETAILS.has(detail);
}

type LibraryAttemptAction =
    | { kind: 'retry' }
    | { kind: 'article'; route: 'direct' | 'library'; detail?: LibraryFailureDetail };

/** A limit stops another download but doesn't change where a known bad library link leads. */
export function libraryAttemptAction(outcome?: string, detail?: string | null): LibraryAttemptAction | undefined {
    if (outcome === 'sign_in_failed') return { kind: 'article', route: 'direct' };
    if (outcome !== 'no_pdf' && outcome !== 'daily_limit') return;
    if (outcome === 'no_pdf' && retryableLibraryDetail(detail)) return { kind: 'retry' };
    switch (detail) {
        // Replaying a refused or misdirected library link would lead to the same page.
        case 'not_provided':
        case 'not_article':
        case 'other_article':
        case 'off_publisher':
        case 'no_direct_link':
        case 'not_set_up':
        case 'sign_in_refused':
            return { kind: 'article', route: 'direct', detail };
        case 'publisher_page':
        case 'no_pdf_link':
        case 'pdf_link_refused':
        case 'pdf_link_not_pdf':
            return { kind: 'article', route: 'library', detail };
        default:
            return { kind: 'article', route: 'library' };
    }
}

/** A temporary failure still allows an explicit retry, never an automatic one. */
export function libraryAttemptEnded(outcome?: LibraryItemOutcome, detail?: LibraryFailureDetail): boolean {
    return libraryAttemptAction(outcome, detail)?.kind === 'article';
}

/**
 * What the page a failed attempt ended on was, as far as Beaver could tell:
 * - `article`: the page identified the paper by DOI;
 * - `check`: a site's bot check;
 * - `consent`: the publisher asked the user to confirm something;
 * - `sign_in`: a sign-in form (a password field);
 * - `other_article`: a page naming another paper;
 * - `off_domain`: a page outside the publisher's site;
 * - `publisher`: a page of the publisher's not shown to be the article;
 * - `library`: a page of the library's own service (EZproxy, OpenAthens);
 * - `unknown`: none of these, or not read.
 */
export type LibraryPageType = 'article' | 'check' | 'consent' | 'sign_in' | 'other_article' | 'off_domain' | 'publisher' | 'library' | 'unknown';

/**
 * The page a failed attempt ended on, for the local attempt record: its
 * type, and its host and path (a proxied page's publisher host and path),
 * never its query or fragment. Null host and path: not known, or the page
 * belongs to the library or its sign-in.
 */
export interface LibraryPage {
    type: LibraryPageType;
    host: string | null;
    path: string | null;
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

/**
 * Whether the library already said this session that it can't give the paper:
 * asking again would only spend another request. Only a named reason counts:
 * the daily limit, a sign-in loop or an unexplained failure says nothing about
 * the paper.
 */
export function libraryRuledOut({ outcomes, details }: Pick<LibraryAccessSnapshot, 'outcomes' | 'details'>, key: string): boolean {
    return outcomes[key] === 'no_pdf' && !!details[key] && libraryAttemptEnded(outcomes[key], details[key]);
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
