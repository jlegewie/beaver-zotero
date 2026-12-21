/**
 * What the library's window says, worked out from the library's state and the
 * window's own timers. The banner has fixed slots that never move; only their
 * text and tone change:
 *
 * - header: the window's job, and the papers counted;
 * - bar: one segment per paper, coloured by how it ended;
 * - subject: the paper being tried;
 * - status card: what the window does now and, when it needs the user, what
 *   to do (`attention`); how the work went once it is done;
 * - footer: what closing the window does, and when it closes by itself.
 *
 * The page's address has its own strip over the page, which the panel fills
 * from the browser itself.
 *
 * Every line describes something Beaver observed; where Beaver can't know
 * (whether a check will ask for a click, whether a sign-in page will ask for
 * a password), the line says "if".
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

import { LIBRARY_FALLBACK_NAME, type LibraryAccessSnapshot, type LibraryActivity, type LibraryFailureDetail, type LibraryItemOutcome, type LibraryResult, type LibrarySession } from './types';

/** How long a check stays up before the window asks the user to look at it. */
export const CHECK_ATTENTION_MS = 8_000;

/** A redirect may sign in silently. Wait for a persistent step before notifying. */
export function attentionMessage(activity: Pick<LibraryActivity, 'step' | 'since'> | null, now: number, lastResponse: number): string | null {
    if (!activity) return null;
    const age = now - activity.since;
    switch (activity.step) {
        case 'consent': return 'Review the publisher’s request to continue.';
        case 'sign_in': return age >= CHECK_ATTENTION_MS ? 'Sign in if prompted. Beaver continues automatically.' : null;
        case 'check': return age >= CHECK_ATTENTION_MS ? 'The publisher may need you to complete a browser check.' : null;
        case 'opening':
        case 'library':
        case 'pdf':
            return Math.min(age, now - lastResponse) >= 45_000 ? 'This is taking longer than expected. Check the PDF window.' : null;
        default: return null;
    }
}

/** Below this much time left, the window says when it will give up even when it doesn't know it needs the user. */
const SHOW_GIVING_UP_MS = 4 * 60_000;

/**
 * The window's own timers, in ms from now: when it closes once done
 * (`paused` while reading paper results), and when it gives up waiting.
 */
export interface LibraryPanelTimers {
    closingIn: number | 'paused' | null;
    givesUpIn: number | null;
}

/** One paper in the bar: how it ended, being tried, or still to come; `label`, its tooltip, says which paper, and how. */
export interface LibraryPanelSegment {
    state: 'added' | 'failed' | 'current' | 'pending';
    label: string;
}

export interface LibraryPanelView {
    /**
     * `attention` when the user has something to do in the window; once nothing
     * is left, report success, mixed results or no PDFs.
     */
    mode: 'working' | 'attention' | 'done' | 'partial' | 'done_empty';
    /** The window's job. */
    headline: string;
    /** "1 of 5 done": the papers that ended, PDF or not, as the card counts them; null when nothing is counted. */
    count: string | null;
    /** "1 PDF so far". */
    tally: string | null;
    segments: LibraryPanelSegment[];
    /** What the status is about: the paper being tried, or, without one, a line of context. */
    subject: { text: string; paper: boolean } | null;
    /** What the window does now, or how the work ended. */
    status: string | null;
    /** What the user can do, the outcome of a paper, or the countdown after sign-in. */
    detail: string | null;
    /** What closing the window does; null once done. */
    footer: string | null;
    /** Countdown in the footer, when needed. */
    timer: string | null;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;
const quoted = (title: string | null) => (title ? `“${title}”` : 'A paper');

/** "4:05", or "5 s" under a minute. */
export function countdown(ms: number): string {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** What the page is doing, and, when the user can help, what to do: the status card while working. */
function now(activity: LibraryActivity, library: string, at: number): { status: string; ask: string | null } {
    switch (activity.step) {
        case 'opening':
            return { status: `Opening the paper through ${library}…`, ask: null };
        case 'library':
            return { status: `Going through ${library}'s sign-in service…`, ask: null };
        case 'sign_in':
            // The sign-in page may let the user through without asking.
            return { status: `Signing in to ${library}`, ask: 'Sign in below if prompted. Beaver continues automatically.' };
        case 'check':
            return {
                status: 'The publisher is checking this browser…',
                ask: at - activity.since >= CHECK_ATTENTION_MS ? 'If a box appears in the page below, tick it. Otherwise this usually clears by itself.' : null,
            };
        case 'consent':
            return { status: 'The publisher asks you to confirm first', ask: 'Review the request below. Continue only if you agree.' };
        case 'article':
            return { status: 'Looking for the PDF on the article page…', ask: null };
        case 'pdf':
            return {
                status: activity.link && activity.link.count > 1 ? `Opening PDF link ${activity.link.index} of ${activity.link.count}…` : 'Opening the PDF link…',
                ask: null,
            };
        case 'downloading':
            return { status: 'Downloading the PDF…', ask: null };
        case 'saving':
            return { status: 'Saving the PDF in Zotero…', ask: null };
    }
}

/** How a finished paper ended, in the window's words. */
export function lastText(outcome: LibraryItemOutcome, detail: LibraryFailureDetail | undefined, library: string): string {
    if (outcome === 'added') return 'Got the PDF.';
    if (outcome === 'needs_sign_in') return `${library} needs you to sign in.`;
    if (outcome === 'sign_in_failed') return `The sign-in to ${library} went round in a loop.`;
    if (outcome === 'library_limit') return 'Automatic attempts paused. Use the import card to get this PDF.';
    if (outcome === 'daily_limit') return `Not tried: Beaver's daily limit for ${library} is reached.`;
    switch (detail) {
        case 'check_not_cleared':
        case 'check_on_pdf_link':
            return "Stopped at the publisher's check.";
        case 'consent_page':
            return 'Stopped: the publisher asks you to confirm first.';
        case 'check_site':
            return "Not tried: the publisher's check stopped an earlier paper.";
        case 'load_stalled':
            return `The link through ${library} never started loading.`;
        case 'page_not_loaded':
            return "The article page couldn't be read.";
        case 'not_provided':
            return `${library} doesn't offer this publisher.`;
        case 'not_set_up':
            return `The publisher didn't send Beaver on to ${library}'s sign-in.`;
        case 'sign_in_refused':
            return `${library}'s sign-in doesn't accept this publisher.`;
        case 'no_direct_link':
            return `Beaver can't use ${library}'s sign-in at this publisher yet.`;
        case 'doi_lookup_failed':
            return "Beaver couldn't look up the article's DOI. Try again from the import card.";
        case 'publisher_sign_in':
            return "The publisher showed its sign-in page instead of the article.";
        case 'other_article':
            return "The link led to another paper's page.";
        case 'off_publisher':
            return "The link ended outside the publisher's site.";
        case 'publisher_page':
            return "Beaver reached the publisher’s site but couldn’t confirm the article.";
        case 'page_unverified':
            return "Beaver couldn't confirm that the page was the article.";
        case 'not_article':
            return `Beaver couldn't get the PDF through ${library}.`;
        case 'no_pdf_link':
            return "Beaver couldn't find a PDF link on the article page.";
        case 'pdf_link_not_pdf':
        case 'pdf_link_refused':
            return "The publisher didn't send a PDF.";
        case 'pdf_link_no_answer':
            return 'The PDF link stopped responding.';
        case 'timed_out':
            return 'It took too long.';
        case 'not_saved':
            return "The PDF couldn't be saved in Zotero.";
        default:
            return 'No PDF.';
    }
}

/** A successful sign-in with no papers to report in this window. */
export function isStandaloneSignIn(session: LibrarySession): boolean {
    return session.signedIn && session.total === 0;
}

/** How the work went, once nothing is left: the status card's two lines. */
function summary(results: readonly LibraryResult[], added: number, library: string, signedIn: boolean): { status: string | null; detail: string | null } {
    const done = results.length;
    const failed = done - added;
    if (done === 0) return { status: signedIn ? `Signed in to ${library}.` : null, detail: null };
    if (failed === 0) {
        return {
            status: `Got ${done === 1 ? 'the PDF' : done === 2 ? 'both PDFs' : `all ${done} PDFs`}.`,
            detail: done === 1 ? 'It is saved in Zotero.' : 'They are saved in Zotero.',
        };
    }
    const status = added === 0
        ? `No PDF for ${done === 1 ? 'the paper' : `these ${done} papers`}.`
        : `Got PDFs for ${added} of ${plural(done, 'paper')}.`;
    if (failed > 1) return { status, detail: 'See each result on the import card in your chat.' };
    const only = results.find((result) => result.outcome !== 'added')!;
    const why = lastText(only.outcome, only.detail, library);
    // The reason first: a long title is what gets cut off.
    return { status, detail: done === 1 ? why : `${why.replace(/\.$/, '')}: ${quoted(only.title)}` };
}

/** The window's banner for the library's state `snapshot`, at time `at`. */
export function libraryPanelView(snapshot: LibraryAccessSnapshot, at: number, timers: LibraryPanelTimers): LibraryPanelView {
    const library = snapshot.name ?? LIBRARY_FALLBACK_NAME;
    const { activity, session } = snapshot;
    const { results, total } = session;
    const done = results.length;
    const added = results.filter((result) => result.outcome === 'added').length;
    // A paper being tried; a sign-in of its own has none.
    const paper = activity?.title ? activity : null;
    const signInOnly = activity?.step === 'sign_in' && !paper;

    const segments: LibraryPanelSegment[] = results.map((result) => ({
        state: result.outcome === 'added' ? 'added' : 'failed',
        label: `${quoted(result.title)}: ${lastText(result.outcome, result.detail, library)}`,
    }));
    for (let index = done; index < total; index++) {
        segments.push(index === done && paper
            ? { state: 'current', label: `${quoted(paper.title)}: being tried now.` }
            : { state: 'pending', label: `Paper ${index + 1}: not tried yet.` });
    }
    const count = total === 0 ? null
        : signInOnly ? plural(total, 'paper')
        : `${done} of ${total} done`;
    // A sign-in with no papers to try is the window's whole job.
    const headline = total > 0 ? `Getting PDFs through ${library}` : library;

    // Nothing left to do: the window says how it went, and closes.
    if (timers.closingIn !== null && !activity) {
        const showSignIn = isStandaloneSignIn(session);
        const { status, detail } = summary(results, added, library, showSignIn);
        const closing = timers.closingIn === 'paused'
            ? 'This window stays open while the pointer is on it.'
            : showSignIn
                ? `This window will close in ${plural(Math.max(1, Math.round(timers.closingIn / 1000)), 'second')}.`
                : `This window closes in ${countdown(timers.closingIn)}.`;
        return {
            mode: added > 0 && added < done ? 'partial' : added > 0 || showSignIn ? 'done' : 'done_empty',
            headline,
            count,
            tally: null,
            segments,
            subject: null,
            status,
            detail: showSignIn ? closing : detail,
            footer: null,
            timer: showSignIn ? null : closing,
        };
    }

    const current = activity ? now(activity, library, at) : null;
    const subject = paper
        ? { text: paper.title!, paper: true }
        : signInOnly && total > 0 ? { text: `Beaver tries ${total === 1 ? 'it' : 'them'} once you are signed in.`, paper: false }
        : null;
    const status = current?.status ?? (total > done ? 'Waiting for the next paper…' : null);
    // A page that stays put without Beaver knowing why: say when the window gives up, without claiming a cause.
    const showTimer = timers.givesUpIn !== null && (current?.ask || timers.givesUpIn <= SHOW_GIVING_UP_MS);
    return {
        mode: current?.ask ? 'attention' : 'working',
        headline,
        count,
        tally: done > 0 ? `${plural(added, 'PDF')} so far` : null,
        segments,
        subject,
        status,
        detail: current?.ask ?? null,
        footer: total === 0 ? 'Closing this window cancels sign-in.' : 'Closing this window stops getting PDFs.',
        timer: showTimer ? `Closes in ${countdown(timers.givesUpIn!)} if no new page loads.` : null,
    };
}
