import type {
    PdfRecoveryItemState,
    PdfRecoveryJobItem,
    PdfRecoveryJobSnapshot,
} from '../../../../../src/services/pdfRecovery/service';
import { pdfRecoverySite } from '../../../../../src/services/pdfRecovery/sites';

/** One paper the card lists, with the recovery site its PDF comes from (`siteHost`). */
export interface PdfRecoveryPaper extends PdfRecoveryJobItem {
    /** No PDF yet, no download running, and Beaver may save one: what Get PDFs would fetch. */
    needsPdf: boolean;
    /** The item has a PDF now. */
    hasPdf: boolean;
}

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
    /** The tray's button: Get PDF(s), or Try again after a job got none or some. */
    button?: 'get' | 'retry';
    /** The papers the tray's button fetches. */
    fetch?: PdfRecoveryPaper[];
    /** Download progress, for the rule along the tray's bottom edge. */
    progress?: { done: number; total: number };
    /** The papers, whose states their rows in the import card show. */
    rows: PdfRecoveryPaperRow[];
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** "Download failed", "2 downloads failed". */
const downloadsFailed = (count: number) => (count === 1 ? 'Download failed' : `${count} downloads failed`);

/** The tray's Get button label, for one paper or several. */
export const getPdfsLabel = (count: number) => (count === 1 ? 'Get PDF' : 'Get PDFs');

/** The names of the sites of these hosts, in order, once each. */
function siteNames(hosts: string[]): string[] {
    return [...new Set(hosts.map((host) => pdfRecoverySite(host)?.name ?? host))];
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

    if (running) {
        // Counted: the papers this run fetches, not the earlier results it keeps.
        const run = items.filter((item) => item.inRun);
        const runAdded = run.filter((item) => item.state === 'added').length;
        const runFailed = run.filter((item) => item.state === 'failed').length;
        const checking = job.checking;
        const place = checking && checking.count > 1 ? ` (${checking.index} of ${checking.count})` : '';
        // The check usually passes by itself; the window says what, if
        // anything, is left to do, and closing it ends the check.
        const opening = !checking ? 'Opening the site'
            // The window downloads this site's PDFs itself.
            : checking.downloads ? `Downloading from ${checking.name}${place}`
            : `Opening ${checking.name}${place}`;
        return job.phase === 'checking'
            ? { state: 'checking', text: `${opening}…`, rows: [...rows, ...outside] }
            : {
                state: 'downloading',
                text: `Downloading PDFs · ${runAdded} of ${run.length}`,
                progress: { done: runAdded + runFailed, total: run.length },
                rows: [...rows, ...outside],
            };
    }

    // A failed paper the card can no longer get (attached by hand since, or
    // its library excluded) is not counted or fetched.
    const retryable = failed.filter((row) => row.paper.needsPdf).map((row) => row.paper);
    // Papers still waiting on a check, which the tray offers first.
    const unchecked = papers.filter((paper) => paper.needsPdf && (!jobState.has(refKey(paper)) || jobState.get(refKey(paper)) === 'waiting'));
    if (unchecked.length > 0) {
        const blocked = `${sitesSubject(siteNames(unchecked.map((paper) => jobSite.get(refKey(paper)) ?? paper.siteHost)))} blocked ${plural(unchecked.length, 'PDF', 'PDFs')}`;
        return {
            state: 'offer',
            text: retryable.length > 0 ? `${blocked} · ${retryable.length} failed` : blocked,
            button: 'get',
            fetch: [...unchecked, ...retryable],
            rows: [...unchecked.map((paper) => ({ paper })), ...failed.filter((row) => row.paper.needsPdf)],
        };
    }

    // The receipt of the papers the card's jobs tried.
    if (total === 0 || (added === 0 && failed.length === 0)) return null;
    if (failed.length === 0) return { state: 'done', rows };
    const retry = retryable.length > 0 ? { button: 'retry' as const, fetch: retryable } : {};
    return { state: 'done', text: downloadsFailed(failed.length), ...retry, rows };
}

/**
 * Where a paper's PDF stands, as its row in the import card shows it:
 * `blocked` while a check stopped it and no job has it, otherwise what a job
 * did with it.
 */
export interface PaperPdfState {
    paper: PdfRecoveryPaper;
    state: PdfRecoveryItemState | 'blocked';
    /** The row offers its own Get PDF (blocked) or Try again (failed): no job runs. */
    actionable: boolean;
}

/** Each paper's PDF state, for its row in the import card, by `${libraryId}-${itemKey}`. */
export function paperPdfStates(model: PdfRecoveryCardModel | null): Map<string, PaperPdfState> {
    const states = new Map<string, PaperPdfState>();
    for (const row of model?.rows ?? []) {
        const { paper, state } = row;
        if (!state && !paper.needsPdf) continue;
        states.set(`${paper.libraryId}-${paper.itemKey}`, state
            ? { paper, state, actionable: state === 'failed' && !!row.retry }
            : { paper, state: 'blocked', actionable: model!.state === 'offer' });
    }
    return states;
}
