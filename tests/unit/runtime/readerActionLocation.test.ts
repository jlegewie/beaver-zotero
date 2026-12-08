import { describe, expect, it } from 'vitest';
import { captureReaderActionLocation, getPdfSelectionPage, pdfPageFromIndex } from '../../../src/runtime/readerActionLocation';
it('captures an EPUB page independently of subsequent reader movement', () => {
    let page = 7;
    const reader = { type: 'epub', _internalReader: { _primaryView: {
        flow: { startRange: {} }, pageMapping: { getPageIndex: () => page },
    } } };
    const location = captureReaderActionLocation(reader);
    page = 20;
    expect(location).toEqual({ contentKind: 'epub', currentPage: 8 });
});
it('preserves snapshot kind without inventing a PDF page', () => {
    expect(captureReaderActionLocation({ type: 'snapshot' })).toEqual({ contentKind: 'snapshot', currentPage: null });
});

describe('getPdfSelectionPage', () => {
    const pdfReader = (ranges: unknown) => ({ type: 'pdf', _internalReader: { _primaryView: { _selectionRanges: ranges } } });

    it('reports the page the selection is on, not the viewport page', () => {
        expect(getPdfSelectionPage(pdfReader([{ text: 'regularize', position: { pageIndex: 5, rects: [] } }]))).toBe(6);
    });
    it('reports the first page of a selection spanning two pages', () => {
        expect(getPdfSelectionPage(pdfReader([
            { text: 'b', position: { pageIndex: 4 } },
            { text: 'a', position: { pageIndex: 3 } },
        ]))).toBe(4);
    });
    it('returns null without a selection or outside PDFs', () => {
        expect(getPdfSelectionPage(pdfReader([]))).toBeNull();
        expect(getPdfSelectionPage(pdfReader([{ collapsed: true, position: { pageIndex: 2 } }]))).toBeNull();
        expect(getPdfSelectionPage({ type: 'epub', _internalReader: { _primaryView: { _selectionRanges: [{ position: { pageIndex: 2 } }] } } })).toBeNull();
        expect(getPdfSelectionPage(undefined)).toBeNull();
    });
});

it('converts only valid 0-based page indexes', () => {
    expect(pdfPageFromIndex(0)).toBe(1);
    expect(pdfPageFromIndex(undefined)).toBeNull();
    expect(pdfPageFromIndex(-1)).toBeNull();
    expect(pdfPageFromIndex('3')).toBeNull();
});
