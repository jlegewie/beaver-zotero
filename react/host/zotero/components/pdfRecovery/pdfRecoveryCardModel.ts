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

function interruptionMessage(job: PdfRecoveryJobSnapshot): string | undefined {
    if (job.phase !== 'interrupted') return undefined;
    return job.interruption === 'check_timeout' ? "The check wasn't completed." : 'The check window was closed.';
}

const ITEM_CONDITION: Record<PdfRecoveryItemState, string> = {
    waiting: 'Waiting',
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
    const source = `Open access · ${siteName}`;
    const running = job && (job.phase === 'checking' || job.phase === 'downloading' || job.phase === 'done');
    if (!running) {
        const offered = papers.filter((paper) => paper.needsPdf);
        if (offered.length === 0) return null;
        return {
            state: 'offer',
            headline: `${plural(offered.length, 'PDF needs', 'PDFs need')} a quick check`,
            condition: source,
            message: job ? interruptionMessage(job) : undefined,
            button: 'get',
            rows: offered.map((paper) => ({ paper, condition: paper.meta })),
        };
    }

    const byKey = new Map(papers.map((paper) => [`${paper.libraryId}-${paper.itemKey}`, paper]));
    const rows = job.items.map((item): PdfRecoveryPaperRow => {
        const paper = byKey.get(`${item.libraryId}-${item.itemKey}`)
            ?? { libraryId: item.libraryId, itemKey: item.itemKey, title: 'Untitled', meta: '', needsPdf: false };
        return item.state === 'failed'
            ? { paper, condition: '', warning: `${job.site.name} didn't send the PDF`, state: item.state }
            : { paper, condition: ITEM_CONDITION[item.state], state: item.state, attachmentKey: item.attachmentKey };
    });
    const total = job.items.length;
    const added = job.items.filter((item) => item.state === 'added').length;
    const failed = job.items.filter((item) => item.state === 'failed').length;

    if (job.phase === 'checking') {
        return {
            state: 'checking',
            headline: `Waiting for the ${job.site.name} check`,
            condition: 'Complete it in the window that opened',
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
        return { state: 'done', headline: `Added ${plural(added, 'PDF', 'PDFs')}`, condition: source, rows };
    }
    return {
        state: 'done',
        headline: added === 0 ? `No PDFs added` : `Added ${added} of ${plural(total, 'PDF', 'PDFs')}`,
        condition: source,
        warning: `${failed} didn't download`,
        button: 'retry',
        rows,
    };
}
