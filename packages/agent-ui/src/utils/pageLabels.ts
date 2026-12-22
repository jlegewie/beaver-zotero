/**
 * Printed page-label resolution.
 *
 * A page *number* is the physical position of a page in a file (1-based); a page
 * *label* is what is printed on that page ("xii", "A-3", "17"). The two diverge
 * whenever a document has front matter or per-part numbering, so a locator shown
 * to the user should carry the label while navigation still uses the number.
 *
 * Resolution is deliberately a pure lookup against an explicit map: every caller
 * resolves the map up front (from citation metadata, or via the client's
 * `itemData` host slice) and passes it in, so no render path reads mutable cache
 * state and static rendering under an isolated store behaves identically.
 */

import type { AnnotationRowView } from '@beaver/agent-core/run-state/toolResultViews';
import { formatNumberRanges, formatPageRangesWithLabels } from './pageRanges';

/**
 * Sparse 0-based page index -> printed page label.
 *
 * Sparse because a document may only label some of its pages. Numeric keys index
 * a string-keyed object equally well, so a client that stores labels as
 * `Record<string, string>` satisfies this without conversion.
 */
export type PageLabelMap = Record<number, string>;

/**
 * Whether the map has at least one printed label. Persisted citation metadata
 * can carry maps whose labels are all empty (`{"10": ""}`); those say nothing
 * about the document and must not stand in for real labels.
 */
export function hasPageLabels(labels: PageLabelMap | null | undefined): labels is PageLabelMap {
    return !!labels && Object.values(labels).some(label => typeof label === 'string' && label.trim() !== '');
}

/**
 * Resolve the printed label for a 1-based page number, falling back to the page
 * number itself when the map has no usable label for it.
 */
export function resolvePageLabelFromLabels(
    pageLabels: PageLabelMap | null | undefined,
    pageNumber: number,
): string {
    if (!hasPageLabels(pageLabels)) return String(pageNumber);
    const pageIndex = pageNumber - 1;
    const label = pageLabels[pageIndex];
    if (label == null || label.trim() === '') return String(pageNumber);
    return label;
}

/** How one page displays: its printed label, or its physical position. */
export interface PrintedPage {
    /** Printed label, or null when the page has none. */
    label: string | null;
    /** 1-based physical page number. */
    physical: number;
    /** Whether any page of the document has a printed label. */
    documentHasLabels: boolean;
}

/** Describe a 0-based page against a document's printed labels. */
export function formatPrintedPage(pageIndex: number, labels: PageLabelMap | null | undefined): PrintedPage {
    const documentHasLabels = hasPageLabels(labels);
    const raw = documentHasLabels ? labels[pageIndex] : undefined;
    const label = typeof raw === 'string' && raw.trim() || null;
    return { label, physical: pageIndex + 1, documentHasLabels };
}

/** Display strings for the pages a citation cites. Empty strings when there are none. */
export interface CitedPagesDisplay {
    /** Inline locator, prefix included: "p.12", "p.12-14", "PDF p.5", "p.12, PDF p.5". */
    locator: string;
    /** Same pages for prose: "page 12", "PDF page 5", "page 12, PDF page 5". */
    reference: string;
}

/**
 * Format the cited 1-based pages with printed labels.
 *
 * Every physical fallback is explicit, including when labels are turned off.
 */
export function formatCitedPages(
    pageNumbers: number[],
    labels: PageLabelMap | null | undefined,
    useLabels = true,
    isPdf = true,
): CitedPagesDisplay {
    const pages = [...new Set(pageNumbers.filter(page => Number.isInteger(page) && page > 0))].sort((a, b) => a - b);
    if (pages.length === 0) return { locator: '', reference: '' };
    const physicalAll = formatNumberRanges(pages);
    if (!useLabels || !hasPageLabels(labels)) {
        const prefix = isPdf ? 'PDF ' : '';
        return { locator: `${prefix}p.${physicalAll}`, reference: `${prefix}page ${physicalAll}` };
    }

    const labelled: number[] = [];
    const labelledText: string[] = [];
    const unlabelled: number[] = [];
    for (const page of pages) {
        const label = labels[page - 1];
        if (typeof label !== 'string' || !label.trim()) {
            unlabelled.push(page);
        } else {
            labelled.push(page);
            labelledText.push(label.trim());
        }
    }

    const labelledPart = formatPageRangesWithLabels(labelled, labelledText);
    const unlabelledPart = formatNumberRanges(unlabelled);
    const locator = [
        labelledPart ? `p.${labelledPart}` : '',
        unlabelledPart ? `PDF p.${unlabelledPart}` : '',
    ].filter(Boolean).join(', ');
    const reference = [
        labelledPart ? `page ${labelledPart}` : '',
        unlabelledPart ? `PDF page ${unlabelledPart}` : '',
    ].filter(Boolean).join(', ');
    return { locator, reference };
}

/** Older annotation rows only carried a display label. */
export function formatAnnotationPage(row: Pick<AnnotationRowView,
    'page_number' | 'printed_page_label' | 'page_label'
>): string {
    const printed = typeof row.printed_page_label === 'string' && row.printed_page_label.trim();
    if (printed && printed !== '-') return `Page ${printed}`;
    if (row.page_number != null) {
        return Number.isSafeInteger(row.page_number) && row.page_number > 0 ? `PDF p.${row.page_number}` : '';
    }
    const legacy = typeof row.page_label === 'string' && row.page_label.trim();
    return legacy && legacy !== '-' ? `Page ${legacy}` : '';
}
