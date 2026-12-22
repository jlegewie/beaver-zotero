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

import { explicitPageLabel, isSyntheticEpubSectionLabel } from './locationDisplay';
import { formatPageRangesWithLabels } from './pageRanges';
import type { AnnotationRowView } from '@beaver/agent-core/run-state/toolResultViews';
import { formatPdfPage, formatPdfPageParts, pdfPageParts, printedLabel } from '@beaver/agent-core/citations/pageDisplay';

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
    return !!labels && Object.values(labels).some(label => printedLabel(label));
}

/**
 * Resolve the printed label for a 1-based page number, falling back to the page
 * number itself when the map has no usable label for it.
 */
export function resolvePageLabelFromLabels(
    pageLabels: PageLabelMap | null | undefined,
    pageNumber: number,
): string {
    return printedLabel(pageLabels?.[pageNumber - 1]) ?? String(pageNumber);
}

/** Render both chat styles from the same ordered runs. */
export function formatCitedPages(pageNumbers: number[], labels: PageLabelMap | null | undefined) {
    const parts = pdfPageParts(pageNumbers, labels);
    return { locator: formatPdfPageParts(parts), reference: formatPdfPageParts(parts, 'prose') };
}

/** EPUB ordinals are navigation coordinates. Only explicit page markers display. */
export function formatEpubPages(pages: number[], labels?: PageLabelMap | null) {
    const pageLabels = pages.map(page => {
        const label = explicitPageLabel(labels, page);
        return isSyntheticEpubSectionLabel(label) ? '' : label;
    });
    const display = formatPageRangesWithLabels(pages.filter((_, i) => pageLabels[i]), pageLabels.filter(Boolean));
    return {
        pageLabels,
        locator: display ? `p.${display}` : '',
        reference: display ? `page ${display}` : '',
    };
}

/** Older annotation rows and EPUB markers may carry just a display label. */
export function formatAnnotationPage(row: Pick<AnnotationRowView,
    'page_number' | 'printed_page_label' | 'page_label'
>, inline = false): string {
    if (row.page_number != null) return formatPdfPage(row.page_number, row.printed_page_label);
    const label = printedLabel(row.printed_page_label) ?? printedLabel(row.page_label);
    return label ? `${inline ? 'page' : 'Page'} ${label}` : '';
}
