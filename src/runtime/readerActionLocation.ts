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
            const page = view?._iframeWindow?.PDFViewerApplication?.pdfViewer?.currentPageNumber;
            if (Number.isSafeInteger(page) && page > 0) {
                currentPage = page;
            }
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
    return typeof pageIndex === 'number' && Number.isSafeInteger(pageIndex + 1) && pageIndex >= 0
        ? pageIndex + 1
        : null;
}

/** A stored PDF annotation's first physical page. DOM selectors have no pageIndex. */
export function annotationPageNumber(position: string | undefined): number | null {
    if (!position) return null;
    try {
        return pdfPageFromIndex(JSON.parse(position)?.pageIndex);
    } catch {
        return null;
    }
}

/** Only EPUBs supply print markers through the native annotation label. */
export function epubAnnotationPageLabel(
    attachment: Zotero.Item | null | undefined,
    label: string | null | undefined,
): string | undefined {
    if (!attachment?.isEPUBAttachment?.() && attachment?.attachmentContentType !== 'application/epub+zip') return;
    const marker = label?.trim();
    if (!marker || /^(?:-|NaN|section\s+\d+)$/i.test(marker)) return;
    return marker;
}
