import type {
    PdfRecoveryItemState,
    PdfRecoveryJobItem,
    PdfRecoveryJobSnapshot,
} from '../../../../../src/services/pdfRecovery/service';
import { pdfRecoverySite } from '../../../../../src/services/pdfRecovery/sites';
import { LIBRARY_TARGET_ID } from '../../../../../src/services/pdfRecovery/library/link';
import { LIBRARY_ENDED_OUTCOMES, LIBRARY_FALLBACK_NAME, type LibraryFailureDetail, type LibraryItemOutcome, type LibraryState } from '../../../../../src/services/pdfRecovery/library/types';

/** One paper the card lists, with the recovery site its PDF comes from (`siteHost`), or `library`. */
export interface PdfRecoveryPaper extends PdfRecoveryJobItem {
    /** No PDF yet, no download running, and Beaver may save one: what Get PDFs would fetch. */
    needsPdf: boolean;
    /** The item has a PDF now. */
    hasPdf: boolean;
    /**
     * A library paper: its last library outcome this session, what ended that
     * attempt (when known), and whether its import's attempt waits for its turn.
     */
    library?: { outcome?: LibraryItemOutcome; detail?: LibraryFailureDetail; waiting: boolean };
}

/** The connected library, as the card names it. */
export interface PdfRecoveryLibraryView {
    name: string;
    state: LibraryState;
    /**
     * The library is reached through the user's VPN: its papers are tried
     * again as their imports tried them, once the user has connected it.
     */
    vpn?: boolean;
}

/**
 * What the card asks of a user whose library is reached through a VPN.
 * Beaver can't tell whether the VPN is on, so it promises nothing.
 */
export const VPN_HINT = 'Connect to your university VPN, then try again.';

/**
 * What to check after a try through the VPN gave no PDF: many VPNs route only
 * the university's own sites unless their full-tunnel option is chosen.
 */
export const VPN_FULL_TUNNEL_HINT = 'If your VPN is on, switch to its full-tunnel option and try again.';

const isLibraryPaper = (paper: { siteHost: string }) => paper.siteHost === LIBRARY_TARGET_ID;

export type PdfRecoveryCardState = 'offer' | 'checking' | 'downloading' | 'done';

/** A paper the card covers, and what became of its download if a job had it. */
export interface PdfRecoveryPaperRow {
    paper: PdfRecoveryPaper;
    state?: PdfRecoveryItemState;
    /** The row's own Try again: a paper whose download failed, while no job runs. */
    retry?: boolean;
}

/**
 * The PDFs a site's check blocked, as the tray under the collapsed import
 * card reports them: one line, and one button that fetches every paper still
 * missing its PDF.
 */
export interface PdfRecoveryCardModel {
    state: PdfRecoveryCardState;
    /** The tray's line: what is blocked, what a running job does, or how the last one ended. Absent: no tray. */
    text?: string;
    /** The tray's button: Get PDF(s), Sign in to get PDF(s) (the library needs a sign-in), or Try again after a job got none or some. */
    button?: 'get' | 'sign_in' | 'retry';
    /** The papers the tray's button fetches. */
    fetch?: PdfRecoveryPaper[];
    /** Download progress, for the rule along the tray's bottom edge. */
    progress?: { done: number; total: number };
    /** The papers, whose states their rows in the import card show. */
    rows: PdfRecoveryPaperRow[];
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "No PDF for 1 paper", "No PDF for 3 papers": the papers a job tried that are still without one. */
const noPdfFor = (count: number) => `No PDF for ${plural(count, 'paper', 'papers')}`;

/** The tray's Get button label, for one paper or several. */
export const getPdfsLabel = (count: number) => (count === 1 ? 'Get PDF' : 'Get PDFs');

/** The tray's sign-in button label, for one paper or several. */
export const signInLabel = (count: number) => (count === 1 ? 'Sign in to get PDF' : 'Sign in to get PDFs');

/** The names of the sites of these hosts, in order, once each. */
function siteNames(hosts: string[]): string[] {
    return [...new Set(hosts.map((host) => pdfRecoverySite(host)?.name ?? host))];
}

/** "1 PDF", "3 PDFs". */
const pdfs = (count: number) => plural(count, 'PDF', 'PDFs');

/** A library paper the card no longer offers, with what its row says instead. */
function libraryEnded(paper: PdfRecoveryPaper): boolean {
    return !paper.hasPdf && !!paper.library && LIBRARY_ENDED_OUTCOMES.has(paper.library.outcome);
}

/** "Wiley", "Wiley and SSRN", "ScienceDirect, Wiley and SSRN". */
function joinNames(names: string[]): string {
    return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Sites as a subject, one line in a narrow sidebar: "Wiley", "Wiley and SSRN", "3 sites". */
function sitesSubject(names: string[]): string {
    return names.length > 2 ? `${names.length} sites` : joinNames(names);
}

/**
 * The PDFs an answer's imports are missing because a site's check stopped
 * them, and the job getting them, if one ran this session. Null when there is
 * nothing to report.
 *
 * While no job runs, the papers still waiting on a check lead the line; the
 * button fetches them together with any whose download failed for another
 * reason. After a job, the line says what did not arrive and the button tries
 * those again. Every PDF arrived: no line (the card's own PDF count says so).
 */
export function pdfRecoveryCardModel(
    papers: PdfRecoveryPaper[],
    job: PdfRecoveryJobSnapshot | null,
    library: PdfRecoveryLibraryView = { name: LIBRARY_FALLBACK_NAME, state: 'unknown' },
): PdfRecoveryCardModel | null {
    const refKey = (ref: { libraryId: number; itemKey: string }) => `${ref.libraryId}-${ref.itemKey}`;
    const byKey = new Map(papers.map((paper) => [refKey(paper), paper]));
    const running = !!job && (job.phase === 'checking' || job.phase === 'downloading');
    const items = job?.items ?? [];
    const rows = items.map((item): PdfRecoveryPaperRow => {
        const paper = byKey.get(refKey(item))
            ?? { libraryId: item.libraryId, itemKey: item.itemKey, siteHost: item.siteHost, needsPdf: false, hasPdf: false };
        return item.state === 'failed'
            // Tried again only while the card could still get its PDF (none yet, a library Beaver may write).
            ? { paper, state: item.state, retry: !running && paper.needsPdf }
            : { paper, state: item.state };
    });
    const total = items.length;
    const added = items.filter((item) => item.state === 'added').length;
    const failed = rows.filter((row) => row.state === 'failed');
    const jobState = new Map(items.map((item) => [refKey(item), item.state]));
    // The site a paper left waiting had reached, which the next job goes on from.
    const jobSite = new Map(items.map((item) => [refKey(item), item.siteHost]));
    // Papers waiting on a check that no job has had: listed while a job runs too.
    const outside = papers.filter((paper) => paper.needsPdf && !jobState.has(refKey(paper)))
        .map((paper): PdfRecoveryPaperRow => ({ paper }));
    // Library papers no job has whose row says something of its own: waiting
    // for the library's turn, or what the library said.
    const noted = papers.filter((paper) => !paper.needsPdf && !paper.hasPdf && !jobState.has(refKey(paper))
        && (paper.library?.waiting || libraryEnded(paper)))
        .map((paper): PdfRecoveryPaperRow => ({ paper }));

    if (running) {
        const checking = job.checking;
        const place = checking && checking.count > 1 ? ` (${checking.index} of ${checking.count})` : '';
        // The check usually passes by itself; the window says what, if
        // anything, is left to do, and closing it ends the check.
        const opening = !checking ? 'Opening the site…'
            // The sign-in page may let the user through without asking; the window goes on to the papers.
            : checking.signIn ? 'Sign in in the window if it asks. Beaver then gets the PDFs.'
            // The window downloads this site's PDFs itself.
            : checking.downloads ? `Getting PDFs from ${checking.name}${place}…`
            : `Opening ${checking.name}${place}…`;
        // The library's window downloads its papers one at a time, counted apart from any sites'.
        const libraryWindow = job.phase === 'checking' && !!checking?.downloads && checking.host === LIBRARY_TARGET_ID;
        if (job.phase === 'checking' && !libraryWindow) return { state: 'checking', text: opening, rows: [...rows, ...outside, ...noted] };
        // Counted: the papers this run fetches, not the earlier results it keeps;
        // "2 of 5" is how many of them are done, PDF or not, as everywhere else.
        const run = items.filter((item) => item.inRun && (!libraryWindow || isLibraryPaper(item)));
        const runDone = run.filter((item) => item.state === 'added' || item.state === 'failed').length;
        // Library downloads alone run one at a time, in its window or the background.
        const throughLibrary = run.length > 0 && run.every(isLibraryPaper) && !library.vpn;
        return {
            state: libraryWindow ? 'checking' : 'downloading',
            text: `Getting PDFs${throughLibrary ? ` through ${library.name}` : ''} (${runDone} of ${run.length})`,
            progress: { done: runDone, total: run.length },
            rows: [...rows, ...outside, ...noted],
        };
    }

    // A failed paper the card can no longer get (attached by hand since, or
    // its library excluded) is not counted or fetched.
    const retryable = failed.filter((row) => row.paper.needsPdf).map((row) => row.paper);
    // Papers still waiting on a check, which the tray offers first.
    const unchecked = papers.filter((paper) => paper.needsPdf && (!jobState.has(refKey(paper)) || jobState.get(refKey(paper)) === 'waiting'));
    if (unchecked.length > 0) {
        const siteOf = (paper: PdfRecoveryPaper) => jobSite.get(refKey(paper)) ?? paper.siteHost;
        const viaLibrary = unchecked.filter((paper) => siteOf(paper) === LIBRARY_TARGET_ID);
        const atSites = unchecked.filter((paper) => siteOf(paper) !== LIBRARY_TARGET_ID);
        // The library needs a sign-in, or may (its session ends when Zotero quits).
        const signIn = viaLibrary.length > 0 && library.state !== 'live' && !library.vpn;
        // Only papers a VPN may give: the hint is the whole line, and the button tries them again.
        const vpnOnly = !!library.vpn && viaLibrary.length > 0 && atSites.length === 0;
        let line: string;
        if (viaLibrary.length > 0 && atSites.length > 0) {
            const rest = library.vpn ? `for ${viaLibrary.length}, connect to your VPN first` : `${viaLibrary.length} through ${library.name}`;
            line = `${sitesSubject(siteNames(atSites.map(siteOf)))} blocked ${pdfs(atSites.length)} · ${rest}`;
        } else if (vpnOnly) {
            line = VPN_HINT;
        } else if (viaLibrary.length > 0) {
            line = job?.signInTimedOut ? 'Sign-in timed out'
                : signIn ? `${pdfs(viaLibrary.length)} may be available through ${library.name}`
                : `Get ${pdfs(viaLibrary.length)} through ${library.name}`;
        } else {
            line = `${sitesSubject(siteNames(atSites.map(siteOf)))} blocked ${pdfs(atSites.length)}`;
        }
        return {
            state: 'offer',
            text: retryable.length > 0 && !vpnOnly ? `${line} · no PDF for ${retryable.length}` : line,
            button: vpnOnly ? 'retry' : signIn && atSites.length === 0 ? 'sign_in' : 'get',
            // The VPN's Try again tries VPN papers only: a failed site paper keeps its row's own Try again.
            fetch: [...unchecked, ...(vpnOnly ? retryable.filter(isLibraryPaper) : retryable)],
            // A failed library paper the card no longer offers (its limit, or the library
            // gave nothing) keeps its row, which says why.
            rows: [...unchecked.map((paper) => ({ paper })), ...failed.filter((row) => row.paper.needsPdf || libraryEnded(row.paper)), ...noted],
        };
    }

    // Library papers the daily limit kept from being tried, whether a job had
    // them (it reached the limit partway) or not: the tray says so, as nothing else does.
    const limited = [...rows, ...noted].some((row) => !row.paper.hasPdf && row.paper.library?.outcome === 'daily_limit');
    const limitLine = `Beaver's daily limit for ${library.name} is reached. Try again tomorrow.`;
    // The receipt of the papers the card's jobs tried. A failed paper that has
    // its PDF now (attached by hand since) no longer counts as missing.
    const missing = failed.filter((row) => !row.paper.hasPdf);
    const retry = retryable.length > 0 ? { button: 'retry' as const, fetch: retryable } : {};
    if (limited) return { state: 'done', text: limitLine, ...retry, rows: [...rows, ...noted] };
    if (total === 0 || (added === 0 && failed.length === 0)) return noted.length > 0 ? { state: 'done', rows: noted } : null;
    if (missing.length === 0) return { state: 'done', rows: [...rows, ...noted] };
    // Only papers the VPN didn't give: what to check before trying again. With
    // a site paper among them, Try again may open its check, so no VPN hint.
    const viaVpn = library.vpn && missing.every((row) => isLibraryPaper(row.paper));
    const text = viaVpn ? `${noPdfFor(missing.length)}. ${VPN_FULL_TUNNEL_HINT}` : noPdfFor(missing.length);
    return { state: 'done', text, ...retry, rows: [...rows, ...noted] };
}

/**
 * What the one line under a collapsed import card shows: the PDF tray, the
 * "Connect library" prompt (`connectLibrary` papers a university library
 * might give, while none is connected), or nothing.
 *
 * The tray comes first while it offers PDFs or a job runs. Once a job has
 * ended, the prompt replaces its receipt: each paper that got no PDF keeps
 * its own Try again on its row, and a library is the likelier way to get it.
 */
export function importCardLine(model: PdfRecoveryCardModel | null, connectLibrary: number): 'tray' | 'connect' | null {
    const connect = connectLibrary > 0;
    if (model?.text && !(connect && model.state === 'done')) return 'tray';
    return connect ? 'connect' : null;
}

/**
 * Where a paper's PDF stands, as its row in the import card shows it:
 * `blocked` while a check stopped it and no job has it, otherwise what a job
 * did with it.
 */
export interface PaperPdfState {
    paper: PdfRecoveryPaper;
    /**
     * A job's state, `blocked` while no job has it, or a library paper's own:
     * `library_waiting` while its import's attempt waits for the library's
     * turn, `library_ended` when the library gave no PDF or its daily limit
     * was reached (the row offers the article instead).
     */
    state: PdfRecoveryItemState | 'blocked' | 'library_waiting' | 'library_ended';
    /** The row offers its own Get PDF (blocked) or Try again (failed): no job runs. */
    actionable: boolean;
}

/** Each paper's PDF state, for its row in the import card, by `${libraryId}-${itemKey}`. */
export function paperPdfStates(model: PdfRecoveryCardModel | null): Map<string, PaperPdfState> {
    const states = new Map<string, PaperPdfState>();
    // A job that no longer runs (it ended, or the user closed its window) waits for nothing.
    const running = model?.state === 'checking' || model?.state === 'downloading';
    for (const row of model?.rows ?? []) {
        const { paper } = row;
        // A paper a stopped job left waiting is in no job: it shows what it has now.
        const state = row.state === 'waiting' && !running ? undefined : row.state;
        const key = `${paper.libraryId}-${paper.itemKey}`;
        if (libraryEnded(paper) && (!state || state === 'failed')) {
            states.set(key, { paper, state: 'library_ended', actionable: true });
            continue;
        }
        if (!state && !paper.needsPdf && paper.library?.waiting) {
            states.set(key, { paper, state: 'library_waiting', actionable: false });
            continue;
        }
        if (!state && !paper.needsPdf) continue;
        states.set(key, state
            ? { paper, state, actionable: state === 'failed' && !!row.retry }
            : { paper, state: 'blocked', actionable: model!.state === 'offer' });
    }
    return states;
}
