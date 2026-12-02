import type {
    PdfRecoveryItemState,
    PdfRecoveryJobItem,
    PdfRecoveryJobSnapshot,
} from '../../../../../src/services/pdfRecovery/service';
import { pdfRecoverySite } from '../../../../../src/services/pdfRecovery/sites';

/** One paper the card lists, with the recovery site its PDF comes from (`siteHost`). */
export interface PdfRecoveryPaper extends PdfRecoveryJobItem {
    title: string;
    /** "Kim et al. 2025 · Energy Reports" */
    meta: string;
    /** The paper's page (its DOI link, else its URL), to open in the user's browser. */
    pageUrl?: string;
    /** No PDF yet, no download running, and Beaver may save one: what Get PDFs would fetch. */
    needsPdf: boolean;
    /** The item has a PDF now. */
    hasPdf: boolean;
}

export type PdfRecoveryCardState = 'offer' | 'checking' | 'downloading' | 'done';

export interface PdfRecoveryPaperRow {
    paper: PdfRecoveryPaper;
    /** Line two: the paper, or what became of its download. */
    condition: string;
    /** Line two's marked tail: a failure. */
    warning?: string;
    state?: PdfRecoveryItemState;
    attachmentKey?: string;
    /** The row's own Try again: a paper whose download failed, while no job runs. */
    retry?: boolean;
}

export interface PdfRecoveryCardModel {
    state: PdfRecoveryCardState;
    headline: string;
    condition: string;
    warning?: string;
    /** The card's button: Get PDFs, or Try again. */
    button?: 'get' | 'retry';
    /** The papers the card's button fetches. */
    fetch?: PdfRecoveryPaper[];
    /** Download progress, for the rule along the top edge. */
    progress?: { done: number; total: number };
    /** The papers, as the card unfolds them. */
    rows: PdfRecoveryPaperRow[];
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The offer's button label, for one paper or several. */
export const getPdfsLabel = (count: number) => (count === 1 ? 'Get PDF' : 'Get PDFs');

/** The names of the sites of these hosts, in order, once each. */
function siteNames(hosts: string[]): string[] {
    return [...new Set(hosts.map((host) => pdfRecoverySite(host)?.name ?? host))];
}

/** "Wiley", "Wiley and SSRN", "ScienceDirect, Wiley and SSRN". */
function joinNames(names: string[]): string {
    return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** Sites as the offer's subject, one line in a narrow sidebar: "Wiley", "Wiley and SSRN", "3 sites". */
function sitesSubject(names: string[]): string {
    return names.length > 2 ? `${names.length} sites` : joinNames(names);
}

const ITEM_CONDITION: Record<PdfRecoveryItemState, string> = {
    waiting: 'Up next',
    downloading: 'Downloading',
    added: 'PDF added',
    failed: '',
};

/**
 * What the PDF recovery card shows: the papers an answer imported whose PDF
 * a site's check stopped, and the job getting them, if one ran this session.
 * Null when there is nothing to show.
 *
 * While no job runs, the card puts first the papers still waiting on a
 * check: ones no job had, or one it left waiting. Papers whose download
 * failed for another reason get a Try again of their own, in the unfolded
 * list; when every paper failed, Try again is the card's button instead.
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
            ?? { libraryId: item.libraryId, itemKey: item.itemKey, siteHost: item.siteHost, title: 'Untitled', meta: '', needsPdf: false, hasPdf: false };
        return item.state === 'failed'
            // Tried again only while the card could still get its PDF (none yet, a library Beaver may write).
            ? { paper, condition: '', warning: paper.pageUrl ? 'Download failed · open in browser' : 'Download failed', state: item.state, retry: !running && paper.needsPdf }
            : { paper, condition: ITEM_CONDITION[item.state], state: item.state, attachmentKey: item.attachmentKey };
    });
    const total = items.length;
    const added = items.filter((item) => item.state === 'added').length;
    const failed = rows.filter((row) => row.state === 'failed');
    const jobState = new Map(items.map((item) => [refKey(item), item.state]));
    // Papers waiting on a check that no job has had: listed while a job runs too.
    const outside = papers.filter((paper) => paper.needsPdf && !jobState.has(refKey(paper)))
        .map((paper): PdfRecoveryPaperRow => ({ paper, condition: paper.meta }));

    if (running) {
        // Counted: the papers this run fetches, not the earlier results it keeps.
        const run = items.filter((item) => item.inRun);
        const runAdded = run.filter((item) => item.state === 'added').length;
        const runFailed = run.filter((item) => item.state === 'failed').length;
        const checking = job.checking;
        const place = checking && checking.count > 1 ? ` (${checking.index} of ${checking.count})` : '';
        return job.phase === 'checking'
            ? {
                state: 'checking',
                // The check usually passes by itself; the window says what, if anything, is left to do.
                headline: !checking ? 'Opening the site'
                    // The window downloads this site's PDFs itself.
                    : checking.downloads ? `Downloading from ${checking.name}${place}`
                    : `Opening ${checking.name}${place}`,
                condition: 'Complete the check if it asks',
                rows: [...rows, ...outside],
            }
            : {
                state: 'downloading',
                headline: `Downloading ${plural(run.length, 'PDF', 'PDFs')}`,
                condition: `${runAdded} of ${run.length} added`,
                progress: { done: runAdded + runFailed, total: run.length },
                rows: [...rows, ...outside],
            };
    }

    // Papers still waiting on a check, which the card offers first.
    const unchecked = papers.filter((paper) => paper.needsPdf && (!jobState.has(refKey(paper)) || jobState.get(refKey(paper)) === 'waiting'));
    if (unchecked.length > 0) {
        // A failed paper the card can no longer get (attached by hand since, or
        // its library excluded) is not counted or listed with the offer.
        const stillFailed = failed.filter((row) => row.paper.needsPdf);
        return {
            state: 'offer',
            headline: `${plural(unchecked.length, 'PDF', 'PDFs')} not downloaded`,
            condition: `${sitesSubject(siteNames(unchecked.map((paper) => paper.siteHost)))} blocked the download${unchecked.length === 1 ? '' : 's'}`,
            // Papers that failed for another reason, each with its Try again in the unfolded list.
            warning: stillFailed.length > 0 ? `${stillFailed.length} failed` : undefined,
            button: 'get',
            fetch: unchecked,
            rows: [...unchecked.map((paper) => ({ paper, condition: paper.meta })), ...stillFailed],
        };
    }

    // The receipt of the papers the card's jobs tried.
    if (total === 0 || (added === 0 && failed.length === 0)) return null;
    if (failed.length === 0) {
        return {
            state: 'done',
            headline: `${plural(added, 'PDF', 'PDFs')} added`,
            condition: added === 1 ? 'Attached to its item' : 'Attached to their items',
            rows,
        };
    }
    if (added === 0) {
        // The card's Try again covers every paper it can still get: no row needs its own.
        const retryable = failed.filter((row) => row.paper.needsPdf).map((row) => row.paper);
        return {
            state: 'done',
            headline: `${failed.length === 1 ? 'PDF' : 'PDFs'} not downloaded`,
            condition: '',
            warning: `${joinNames(siteNames(failed.map((row) => row.paper.siteHost)))} didn't provide ${failed.length === 1 ? 'it' : 'them'}`,
            ...(retryable.length > 0 ? { button: 'retry' as const, fetch: retryable } : {}),
            rows: rows.map((row) => ({ ...row, retry: false })),
        };
    }
    return {
        state: 'done',
        headline: `${added} of ${plural(added + failed.length, 'PDF', 'PDFs')} added`,
        condition: '',
        warning: `${failed.length} failed`,
        rows,
    };
}
