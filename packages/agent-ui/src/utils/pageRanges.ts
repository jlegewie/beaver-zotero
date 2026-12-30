/**
 * Page-range display formatting for citation locators.
 *
 * Both formatters collapse consecutive pages into ranges; they differ only in
 * whether the range boundaries are rendered as raw page numbers or as the
 * printed page labels resolved for those pages.
 */

import { pdfPageParts } from "@beaver/agent-core/citations/pageDisplay";

export function formatNumberRanges(numbers: number[], separator: string = ", "): string {
    return pdfPageParts(numbers).map(part => part.text).join(separator);
}

/**
 * Format a list of page numbers using their display labels, while still
 * collapsing consecutive page numbers into ranges (e.g., pages [1,2,3,5] with
 * labels ['i','ii','iii','v'] → "i-iii, v").
 *
 * A range requires both adjacent physical pages and consecutive labels
 * in a single numbering scheme.
 */
export function formatPageRangesWithLabels(
    pages: number[],
    labels: string[],
    separator: string = ", "
): string {
    const byIndex: Record<number, string> = {};
    pages.forEach((page, i) => { byIndex[page - 1] ??= labels[i] ?? String(page); });
    return pdfPageParts(pages, byIndex).map(part => part.text).join(separator);
}
