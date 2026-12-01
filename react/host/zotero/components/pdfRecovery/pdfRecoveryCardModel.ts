import type {
    PdfRecoveryItemState,
    PdfRecoveryJobSnapshot,
} from '../../../../../src/services/pdfRecovery/service';

/** One paper the card lists. */
export interface PdfRecoveryPaper {
    libraryId: number;
    itemKey: string;
    title: string;
    /** "Kim et al. 2025 · Energy Reports" */
    meta: string;
    /** The paper's page (its DOI link, else its URL), to open in the user's browser. */
    pageUrl?: string;
    /** No PDF yet, no download running, and Beaver may save one: what Get PDFs would fetch. */
    needsPdf: boolean;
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
}

export interface PdfRecoveryCardModel {
    state: PdfRecoveryCardState;
    headline: string;
    condition: string;
    warning?: string;
    /** A status line under the card. */
    message?: string;
    /** The card's button: Get PDFs, or Try again. */
    button?: 'get' | 'retry';
    /** Download progress, for the rule along the top edge. */
    progress?: { done: number; total: number };
    /** The papers, as the card unfolds them. */
    rows: PdfRecoveryPaperRow[];
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** The offer's button label, for one paper or several. */
export const getPdfsLabel = (count: number) => (count === 1 ? 'Get PDF' : 'Get PDFs');

function interruptionMessage(job: PdfRecoveryJobSnapshot, offered: number): string | undefined {
    if (job.phase !== 'interrupted') return undefined;
    return job.interruption === 'check_timeout'
        ? `The check timed out. ${getPdfsLabel(offered)} to try again.`
        : 'The window was closed before the check finished.';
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
 */
export function pdfRecoveryCardModel(
    siteName: string,
    papers: PdfRecoveryPaper[],
    job: PdfRecoveryJobSnapshot | null,
): PdfRecoveryCardModel | null {
    const running = job && (job.phase === 'checking' || job.phase === 'downloading' || job.phase === 'done');
    if (!running) {
        const offered = papers.filter((paper) => paper.needsPdf);
        if (offered.length === 0) return null;
        return {
            state: 'offer',
            headline: `${plural(offered.length, 'PDF', 'PDFs')} not downloaded`,
            // One line in a narrow sidebar; the headline does not wrap and the condition should not.
            condition: `${siteName} needs a quick human check`,
            message: job ? interruptionMessage(job, offered.length) : undefined,
            button: 'get',
            rows: offered.map((paper) => ({ paper, condition: paper.meta })),
        };
    }

    const byKey = new Map(papers.map((paper) => [`${paper.libraryId}-${paper.itemKey}`, paper]));
    const rows = job.items.map((item): PdfRecoveryPaperRow => {
        const paper = byKey.get(`${item.libraryId}-${item.itemKey}`)
            ?? { libraryId: item.libraryId, itemKey: item.itemKey, title: 'Untitled', meta: '', needsPdf: false };
        return item.state === 'failed'
            ? { paper, condition: '', warning: paper.pageUrl ? 'Download failed · open in browser' : 'Download failed', state: item.state }
            : { paper, condition: ITEM_CONDITION[item.state], state: item.state, attachmentKey: item.attachmentKey };
    });
    const total = job.items.length;
    const added = job.items.filter((item) => item.state === 'added').length;
    const failed = job.items.filter((item) => item.state === 'failed').length;

    if (job.phase === 'checking') {
        return {
            state: 'checking',
            headline: "Confirm you're human",
            condition: `In the ${job.site.name} window`,
            rows,
        };
    }
    if (job.phase === 'downloading') {
        return {
            state: 'downloading',
            headline: `Downloading ${plural(total, 'PDF', 'PDFs')}`,
            condition: `${added} of ${total} added`,
            progress: { done: added + failed, total },
            rows,
        };
    }
    if (failed === 0) {
        return {
            state: 'done',
            headline: `${plural(added, 'PDF', 'PDFs')} added`,
            condition: added === 1 ? 'Attached to its item' : 'Attached to their items',
            rows,
        };
    }
    return {
        state: 'done',
        headline: added === 0
            ? `${total === 1 ? 'PDF' : 'PDFs'} not downloaded`
            : `${added} of ${plural(total, 'PDF', 'PDFs')} added`,
        condition: '',
        warning: added === 0
            ? `${job.site.name} didn't provide ${total === 1 ? 'it' : 'them'}`
            : `${failed} failed`,
        button: 'retry',
        rows,
    };
}
