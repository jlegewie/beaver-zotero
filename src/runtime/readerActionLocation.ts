/** Immutable reader metadata carried with an explicit reader action. */
export interface ReaderActionLocation {
    contentKind: 'pdf' | 'epub' | 'snapshot';
    currentPage: number | null;
}

export function captureReaderActionLocation(reader: any): ReaderActionLocation | undefined {
    const contentKind = reader?.type;
    if (contentKind !== 'pdf' && contentKind !== 'epub' && contentKind !== 'snapshot') return undefined;
    let currentPage: number | null = null;
    try {
        const view = reader._internalReader?._primaryView;
        if (contentKind === 'pdf') {
            currentPage = view?._iframeWindow?.PDFViewerApplication?.pdfViewer?.currentPageNumber || null;
        } else if (contentKind === 'epub' && view?.pageMapping && view?.flow?.startRange) {
            const index = view.pageMapping.getPageIndex(view.flow.startRange);
            if (typeof index === 'number') currentPage = index + 1;
        }
    } catch {
        // Preserve the kind even if a reader is closing or its page is not ready.
    }
    return { contentKind, currentPage };
}

/** Convert a reader's 0-based PDF page index to a 1-based page, or null when absent. */
export function pdfPageFromIndex(pageIndex: unknown): number | null {
    return typeof pageIndex === 'number' && Number.isInteger(pageIndex) && pageIndex >= 0
        ? pageIndex + 1
        : null;
}

/**
 * 1-based page on which a PDF reader's current text selection starts, or null
 * when the reader is not a PDF or has no selection.
 *
 * This is the selection's own page, which can differ from the page the viewer
 * reports as current (the page filling most of the viewport).
 */
export function getPdfSelectionPage(reader: any): number | null {
    if (reader?.type !== 'pdf') return null;
    try {
        const ranges = reader._internalReader?._primaryView?._selectionRanges;
        if (!Array.isArray(ranges)) return null;
        let page: number | null = null;
        for (const range of ranges) {
            if (range?.collapsed) continue;
            const rangePage = pdfPageFromIndex(range?.position?.pageIndex);
            if (rangePage !== null && (page === null || rangePage < page)) page = rangePage;
        }
        return page;
    } catch {
        return null;
    }
}
