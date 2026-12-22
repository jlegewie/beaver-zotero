/**
 * Page-range display formatting for citation locators.
 *
 * Both formatters collapse consecutive pages into ranges; they differ only in
 * whether the range boundaries are rendered as raw page numbers or as the
 * printed page labels resolved for those pages.
 */

import { labelsSpanPages } from "@beaver/agent-core/extract/pageLabels/printedPageLabels";

export function formatNumberRanges(numbers: number[], separator: string = ", "): string {
    if (numbers.length === 0) return "";

    // Sort and remove duplicates just in case
    const sorted = [...new Set(numbers)].sort((a, b) => a - b);

    const parts: string[] = [];
    let start = sorted[0];
    let prev = sorted[0];

    for (let i = 1; i <= sorted.length; i++) {
        const current = sorted[i];
        if (current === prev + 1) {
            // Still in a range, keep going
            prev = current;
        } else {
            // End of a range
            if (start === prev) {
                parts.push(`${start}`);
            } else {
                parts.push(`${start}-${prev}`);
            }
            // Start a new range
            start = current;
            prev = current;
        }
    }

    return parts.join(separator);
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
    if (pages.length === 0) return "";

    const pairs = pages
        .map((page, i) => ({ page, label: labels[i] ?? String(page) }))
        .sort((a, b) => a.page - b.page);

    // De-duplicate by page number, keeping the first label seen.
    const dedup: { page: number; label: string }[] = [];
    for (const pair of pairs) {
        if (dedup.length === 0 || dedup[dedup.length - 1].page !== pair.page) {
            dedup.push(pair);
        }
    }

    const parts: string[] = [];
    let startIdx = 0;
    for (let i = 1; i <= dedup.length; i++) {
        const continues =
            i < dedup.length &&
            dedup[i].page === dedup[i - 1].page + 1 &&
            labelsSpanPages(dedup[i - 1].label, dedup[i].label, 1) &&
            // A letter such as I can also start a Roman numeral sequence.
            (i === startIdx + 1 || labelsSpanPages(dedup[startIdx].label, dedup[i].label, i - startIdx));
        if (continues) continue;

        const startLabel = dedup[startIdx].label;
        const endLabel = dedup[i - 1].label;
        parts.push(startIdx === i - 1 || startLabel === endLabel
            ? startLabel
            : `${startLabel}-${endLabel}`);
        startIdx = i;
    }

    return parts.join(separator);
}
