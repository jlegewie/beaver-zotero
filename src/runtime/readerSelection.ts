import type { QuoteAttachment, QuotePosition } from '@beaver/agent-core/types/attachments/apiTypes';
import { pdfPageFromIndex } from './readerActionLocation';

export type ReaderSelection = Pick<QuoteAttachment, 'text' | 'page' | 'position' | 'page_label'>;

// Reader arrays can belong to an unprivileged iframe. Calling their map or
// every methods would pass plugin callbacks and objects across that boundary.
function copyRects(value: unknown): number[][] | undefined {
    if (!Array.isArray(value) || !value.length) return;
    const rects: number[][] = [];
    for (const row of value) {
        if (!Array.isArray(row) || row.length !== 4) return;
        const rect = Array.from(row);
        if (!rect.every(Number.isFinite)) return;
        rects.push(rect);
    }
    return rects;
}

function textSelector(p: any) {
    if (p?.type === 'TextPositionSelector' && Number.isSafeInteger(p.start) && p.start >= 0
        && Number.isSafeInteger(p.end) && p.end > p.start) {
        return { type: 'TextPositionSelector' as const, start: p.start, end: p.end };
    }
}

/** Copy only the native location fields needed by reader.navigate, including on drag/drop. */
export function quotePosition(p: any): QuotePosition | undefined {
    if (!p) return;
    if (pdfPageFromIndex(p.pageIndex)) {
        const rects = copyRects(p.rects);
        if (!rects) return;
        const nextPageRects = copyRects(p.nextPageRects);
        return { pageIndex: p.pageIndex, rects, ...(nextPageRects && { nextPageRects }) };
    }
    if (p.type === 'TextPositionSelector') return textSelector(p);
    if (typeof p.value !== 'string' || !p.value) return;
    if (p.type === 'FragmentSelector' && typeof p.conformsTo === 'string') {
        return { type: p.type, conformsTo: p.conformsTo, value: p.value };
    }
    if (p.type === 'CssSelector') {
        const refinedBy = textSelector(p.refinedBy);
        return { type: p.type, value: p.value, ...(refinedBy && { refinedBy }) };
    }
}

/** Reader metadata can be unavailable even when the selection is ready. */
function readPageLabel(lookup: () => unknown): unknown {
    try {
        return lookup();
    } catch {
        return undefined;
    }
}

export function selectionFromAnnotation(annotation: any): ReaderSelection | null {
    const text = annotation?.text;
    if (typeof text !== 'string' || !text.trim()) return null;
    const position = quotePosition(annotation.position);
    const page = pdfPageFromIndex(annotation.position?.pageIndex);
    const label = typeof annotation.pageLabel === 'string' && annotation.pageLabel.trim();
    // Zotero synthesizes the PDF number for missing labels and can return "NaN"
    // when extrapolating from an annotation with a non-numeric prefix.
    const pdfFallback = page && (label === String(page) || label === 'NaN');
    return {
        text,
        ...(page && { page }),
        ...(label && label !== '-' && !pdfFallback && { page_label: label }),
        ...(position && { position }),
    };
}

/** Snapshots the selected range before focus or navigation can change the reader. */
export function captureReaderSelection(reader: any, popupAnnotation?: any): ReaderSelection | null {
    const popup = selectionFromAnnotation(popupAnnotation);
    try {
        const internal = reader?._internalReader;
        const view = internal?._lastViewPrimary === false && internal._secondaryView
            ? internal._secondaryView : internal?._primaryView;
        if (reader?.type === 'pdf') {
            const ranges = Array.from<any>(view?._selectionRanges ?? [])
                .filter(range => !range.collapsed && range.text)
                .sort((a, b) => a.position.pageIndex - b.position.pageIndex);
            if (!ranges.length) return popup;
            const first = ranges[0].position;
            // Zotero's popup holds only the first two pages. Extend it only
            // when these are the ranges that produced that popup.
            const text = ranges.map(range => range.text).join('\n\n');
            if (popup) {
                const prefix = ranges.slice(0, 2).map(range => range.text).join(' ');
                return ranges.length > 2 && popup.page === first.pageIndex + 1 && popup.text === prefix
                    ? { ...popup, text } : popup;
            }
            return selectionFromAnnotation({
                text, position: { ...first, nextPageRects: ranges[1]?.position.rects },
                // Use the same annotation corrections as Zotero's popup.
                pageLabel: readPageLabel(() => view._getPageLabel?.(first.pageIndex, true)),
            });
        }
        if (popup || (reader?.type !== 'epub' && reader?.type !== 'snapshot')) return popup;
        const selection = view?._iframeWindow?.getSelection();
        const text = selection?.toString();
        if (!text?.trim()) return null;
        // Generated EPUB locations are not printed pages.
        const pageLabel = reader.type === 'epub' && readPageLabel(() =>
            view.pageMapping?.isPhysical && view.pageMapping.getPageLabel(selection.getRangeAt(0)));
        try {
            const position = view.getSelectionPosition?.() ?? view.toSelector?.(selection.getRangeAt(0));
            return selectionFromAnnotation({ text, position, pageLabel });
        } catch {
            return selectionFromAnnotation({ text, pageLabel });
        }
    } catch {
        return popup;
    }
}
