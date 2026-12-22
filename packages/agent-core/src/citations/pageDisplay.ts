import { labelsSpanPages } from '../extract/pageLabels/printedPageLabels';

/** Physical pages are 1-based. Printed labels are keyed by 0-based page index. */
type Pages = readonly number[] | string;
type Labels = Readonly<Record<number, string | null | undefined>>;
type Style = 'compact' | 'prose';
interface Range { start: number; end: number }

export interface PdfPagePart extends Range {
    kind: 'printed' | 'physical';
    /** Bare label or range, without a page prefix. */
    text: string;
}

export function printedLabel(value: unknown): string | undefined {
    const label = typeof value === 'string' && value.trim();
    return label && label !== '-' ? label : undefined;
}

function validPage(page: number): boolean {
    return Number.isSafeInteger(page) && page > 0;
}

/** Keep written ranges as intervals. A locator may span billions of pages. */
function physicalRanges(pages: Pages): Range[] {
    const ranges: Range[] = [];
    if (typeof pages === 'string') {
        for (const part of pages.replace(/[\u2012-\u2015\u2212]/g, '-').split(',')) {
            const match = /^\s*([1-9]\d*)\s*(?:-\s*([1-9]\d*)\s*)?$/.exec(part);
            if (!match) return [];
            const start = Number(match[1]);
            const end = Number(match[2] ?? match[1]);
            if (!validPage(end) || end < start) return [];
            ranges.push({ start, end });
        }
    } else {
        for (const page of pages) {
            if (validPage(page)) ranges.push({ start: page, end: page });
        }
    }
    const sorted: Range[] = [];
    for (const range of ranges.sort((a, b) => a.start - b.start)) {
        const last = sorted[sorted.length - 1];
        if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
        else sorted.push(range);
    }
    return sorted;
}

/** Only adjacent pages following the same numbering sequence form a range. */
export function pdfPageParts(pages: Pages, labels?: Labels | null): PdfPagePart[] {
    const ranges = physicalRanges(pages);
    const parts: PdfPagePart[] = [];
    function append(start: number, end: number, label?: string) {
        const last = parts[parts.length - 1];
        const adjacent = last && last.end + 1 === start;
        if (!label) {
            if (adjacent && last.kind === 'physical') {
                start = last.start;
                parts.pop();
            }
            parts.push({ kind: 'physical', start, end, text: start === end ? String(start) : `${start}-${end}` });
            return;
        }
        // Check both ends: I may follow H as a letter or precede II as a numeral.
        if (adjacent && last.kind === 'printed') {
            const first = printedLabel(labels?.[last.start - 1]);
            if (labelsSpanPages(printedLabel(labels?.[last.end - 1]), label, 1)
                && labelsSpanPages(first, label, start - last.start)) {
                last.end = end;
                last.text = `${first}-${label}`;
                return;
            }
        }
        parts.push({ kind: 'printed', start, end, text: label });
    }

    // Single pages (including chat citations) need only direct lookups. Walk
    // sparse labels once for written spans, emitting each gap in one step.
    let labelled: number[] | undefined;
    let i = 0;
    for (const { start, end } of ranges) {
        if (start === end || !labels) {
            append(start, end, printedLabel(labels?.[start - 1]));
            continue;
        }
        labelled ??= Object.keys(labels).map(key => Number(key) + 1).filter(validPage).sort((a, b) => a - b);
        let next = start;
        while (i < labelled.length && labelled[i] <= end) {
            const page = labelled[i++];
            if (page < next) continue;
            const label = printedLabel(labels[page - 1]);
            if (!label) continue;
            if (page > next) append(next, page - 1);
            append(page, page, label);
            next = page + 1;
        }
        if (next <= end) append(next, end);
    }
    return parts;
}

function pageText(text: string, physical: boolean, style: Style): string {
    return (physical ? 'PDF ' : '') + (style === 'compact' ? 'p. ' : 'page ') + text;
}

export function formatPdfPageParts(parts: readonly PdfPagePart[], style: Style = 'compact'): string {
    return parts.map(part => pageText(part.text, part.kind === 'physical', style)).join(', ');
}

export function formatPdfPages(pages: Pages, labels?: Labels | null, style: Style = 'compact'): string {
    const parts = pdfPageParts(pages, labels);
    // Invalid numeric input remains a physical reference as written. Neither
    // it nor a literal such as §3.2 yields a navigation target here.
    if (!parts.length && typeof pages === 'string' && pages.trim()) {
        const numeric = /\d/.test(pages) && /^[\d\s,\-\u2012-\u2015\u2212]+$/.test(pages);
        return pageText(pages, numeric, style);
    }
    return formatPdfPageParts(parts, style);
}

/** Single-page rows may carry just a printed label on older clients. */
export function formatPdfPage(page?: number | null, label?: string | null, style: Style = 'compact'): string {
    const printed = printedLabel(label);
    if (printed) return pageText(printed, false, style);
    return page != null && validPage(page) ? pageText(String(page), true, style) : '';
}
