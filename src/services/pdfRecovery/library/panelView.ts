/**
 * What the library's window says: its banner, worked out from the library's
 * state and the window's own timers. Every line describes something Beaver
 * observed; where Beaver can't know (whether a check will ask for a click,
 * whether a sign-in page will ask for a password), the line says "if".
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

import type { LibraryAccessSnapshot, LibraryActivity, LibraryFailureDetail, LibraryItemOutcome } from './types';

/** How long a check stays up before the window asks the user to look at it. */
export const CHECK_ATTENTION_MS = 8_000;
/** Below this much time left, the window says when it will give up even when it doesn't know it needs the user. */
const SHOW_GIVING_UP_MS = 4 * 60_000;

/** The window's own timers, in ms from now: when it closes once done, and when it gives up waiting. */
export interface LibraryPanelTimers {
    closingIn: number | null;
    givesUpIn: number | null;
}

export interface LibraryPanelView {
    /** `attention` when the user has something to do in the window. */
    mode: 'working' | 'attention' | 'done';
    headline: string;
    /** "Paper 2 of 5", and the share finished; null when nothing is counted. */
    progress: { text: string; done: number; total: number } | null;
    /** "1 PDF so far". */
    tally: string | null;
    /** The paper the window works on now. */
    paper: string | null;
    /** What the window's page is doing now, or how the work ended. */
    step: string | null;
    /** What the user should do, when the window needs them. */
    needsYou: { title: string; text: string } | null;
    /** How the latest paper ended. */
    last: string | null;
    footer: string;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** "4:05", or "5 s" under a minute. */
export function countdown(ms: number): string {
    const seconds = Math.max(0, Math.ceil(ms / 1000));
    return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function stepText(activity: LibraryActivity, library: string): string | null {
    const at = activity.host ? ` (${activity.host})` : '';
    switch (activity.step) {
        case 'opening':
            return `Opening the paper through ${library}…`;
        case 'library':
            return `Going through ${library}'s sign-in service (OpenAthens)…`;
        case 'sign_in':
            // A sign-in of its own says it in its box; a paper's attempt reached the sign-in.
            return activity.title ? `${library} asks you to sign in.` : null;
        case 'check':
            return `The publisher is checking this browser${at}…`;
        case 'consent':
            return `The publisher asks to confirm sharing your sign-in${at}.`;
        case 'article':
            return `Looking for the PDF on the article page${at}…`;
        case 'pdf':
            return activity.link && activity.link.count > 1
                ? `Opening PDF link ${activity.link.index} of ${activity.link.count}…`
                : 'Opening the PDF link…';
        case 'downloading':
            return 'Downloading the PDF…';
        case 'saving':
            return 'Saving the PDF in Zotero…';
    }
}

function needsYou(activity: LibraryActivity | null, library: string, now: number): LibraryPanelView['needsYou'] {
    switch (activity?.step) {
        case 'sign_in':
            return {
                title: `Sign in to ${library}`,
                text: 'Sign in in the page below if it asks. Beaver goes on by itself once you are signed in.',
            };
        case 'consent':
            return {
                title: 'Confirm in the page below',
                text: `The publisher asks whether to share your ${library} sign-in with it. Confirm, and Beaver goes on by itself.`,
            };
        case 'check':
            return now - activity.since >= CHECK_ATTENTION_MS
                ? {
                    title: 'The publisher is checking this browser',
                    text: 'This usually clears by itself. If a box appears in the page below, tick it.',
                }
                : null;
        default:
            return null;
    }
}

/** How a finished paper ended, in the window's words. */
export function lastText(outcome: LibraryItemOutcome | 'cancelled', detail: LibraryFailureDetail | undefined, library: string): string {
    if (outcome === 'added') return 'Got the PDF.';
    if (outcome === 'cancelled') return 'Stopped.';
    if (outcome === 'needs_sign_in') return `${library} needs you to sign in.`;
    if (outcome === 'sign_in_failed') return `The sign-in to ${library} went round in a loop.`;
    if (outcome === 'library_limit' || outcome === 'daily_limit') return "Not tried: today's library limit is reached.";
    switch (detail) {
        case 'check_not_cleared':
        case 'check_on_pdf_link':
            return "Stopped at the publisher's check.";
        case 'consent_page':
            return 'Stopped: the publisher asks to confirm sharing your sign-in.';
        case 'not_article':
            return "The link didn't lead to the article.";
        case 'no_pdf_link':
            return 'The article page has no PDF link.';
        case 'pdf_link_not_pdf':
        case 'pdf_link_refused':
            return "The publisher didn't send a PDF.";
        case 'pdf_link_no_answer':
            return "The publisher didn't answer.";
        case 'page_not_loaded':
            return "The publisher's page didn't finish loading.";
        case 'timed_out':
            return 'It took too long.';
        case 'not_saved':
            return "The PDF couldn't be saved in Zotero.";
        default:
            return 'No PDF.';
    }
}

/** The window's banner for the library's state `snapshot`, at time `now`. */
export function libraryPanelView(snapshot: LibraryAccessSnapshot, now: number, timers: LibraryPanelTimers): LibraryPanelView {
    const library = snapshot.name ?? 'your library';
    const { activity, session } = snapshot;
    const signInOnly = activity?.step === 'sign_in' && !activity.title;
    const ask = needsYou(activity, library, now);
    const last = session.last
        ? `${session.last.title ? `“${session.last.title}”: ` : 'Last paper: '}${lastText(session.last.outcome, session.last.detail, library)}`
        : null;
    const progress = session.total > 0 && !signInOnly
        ? {
            text: activity ? `Paper ${Math.min(session.done + 1, session.total)} of ${session.total}` : `${session.done} of ${plural(session.total, 'paper')} done`,
            done: session.done,
            total: session.total,
        }
        : null;
    const tally = session.done > 0 ? `${plural(session.added, 'PDF')} so far` : null;

    // Nothing left to do: the window says how it went, and closes.
    if (timers.closingIn !== null && !activity) {
        const summary = session.done === 0 ? (snapshot.state === 'live' ? `Signed in to ${library}.` : null)
            : session.added === session.done ? `Got ${session.done === 1 ? 'the PDF' : session.done === 2 ? 'both PDFs' : `all ${session.done} PDFs`}.`
            : session.added === 0 ? `No PDF for ${session.done === 1 ? 'the paper' : `these ${session.done} papers`}.`
            : `Got PDFs for ${session.added} of ${plural(session.done, 'paper')}.`;
        return {
            mode: 'done',
            headline: session.done > 0 ? `Done getting PDFs through ${library}` : library,
            progress,
            tally: null,
            paper: null,
            step: summary,
            needsYou: null,
            last,
            footer: `This window closes in ${countdown(timers.closingIn)}.`,
        };
    }

    const givesUp = timers.givesUpIn !== null ? `If no new page loads, this window closes in ${countdown(timers.givesUpIn)}.` : null;
    return {
        mode: ask ? 'attention' : 'working',
        headline: signInOnly ? `Signing in to ${library}` : `Getting PDFs through ${library}`,
        progress,
        tally,
        paper: activity?.title ?? null,
        step: activity ? stepText(activity, library) : (session.total > session.done ? 'Waiting for the next paper…' : null),
        needsYou: ask,
        last,
        // A page that stays put without Beaver knowing why: say when the window gives up, without claiming a cause.
        footer: givesUp && (ask || timers.givesUpIn! <= SHOW_GIVING_UP_MS)
            ? (ask ? givesUp : `Closing this window stops getting PDFs. ${givesUp}`)
            : 'Closing this window stops getting PDFs.',
    };
}
