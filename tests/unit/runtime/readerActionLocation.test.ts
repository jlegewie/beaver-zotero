import { runInNewContext } from 'node:vm';
import { captureReaderSelection, selectionFromAnnotation } from '../../../src/runtime/readerSelection';
import { describe, expect, it, vi } from 'vitest';
import { captureReaderActionLocation, pdfPageFromIndex } from '../../../src/runtime/readerActionLocation';
it('captures an EPUB page independently of subsequent reader movement', () => {
    let page = 7;
    const reader = { type: 'epub', _internalReader: { _primaryView: {
        flow: { startRange: {} }, pageMapping: { getPageIndex: () => page },
    } } };
    const location = captureReaderActionLocation(reader);
    page = 20;
    expect(location).toEqual({ contentKind: 'epub', currentPage: 8 });
});
it('captures the physical viewport without reading native labels', () => {
    const view = {
        _iframeWindow: { PDFViewerApplication: { pdfViewer: { currentPageNumber: 2 } } },
        _getPageLabel: vi.fn(),
    };
    const reader = { type: 'pdf', _internalReader: { _primaryView: view } };
    expect(captureReaderActionLocation(reader)).toEqual({ contentKind: 'pdf', currentPage: 2 });
    expect(view._getPageLabel).not.toHaveBeenCalled();
});

it('preserves snapshot kind without inventing a PDF page', () => {
    expect(captureReaderActionLocation({ type: 'snapshot' })).toEqual({ contentKind: 'snapshot', currentPage: null });
});

describe('captureReaderSelection', () => {
    const pdfReader = (ranges: unknown, labels: string[] = []) => ({
        type: 'pdf', _internalReader: { _primaryView: {
            _selectionRanges: ranges,
            _getPageLabel: (index: number, corrected: boolean) => (corrected && labels[index]) || String(index + 1),
        } },
    });

    it('ignores native PDF labels from both the live view and popup', () => {
        const position = { pageIndex: 0, rects: [[1, 2, 3, 4]] };
        const passage = { text: 'excerpt', position };
        const reader = pdfReader([passage], ['1739']);
        const expected = { ...passage, page: 1 };
        expect(captureReaderSelection(reader)).toEqual(expected);
        expect(captureReaderSelection(reader, { ...passage, pageLabel: '1739' })).toEqual(expected);
    });

    it('does not mistake Zotero’s PDF page number fallback for a printed label', () => {
        const passage = { text: 'excerpt', position: { pageIndex: 0, rects: [[1, 2, 3, 4]] } };
        const reader = pdfReader([passage]);
        const expected = { ...passage, page: 1 };
        expect(captureReaderSelection(reader)).toEqual(expected);
        expect(captureReaderSelection(reader, { ...passage, pageLabel: '1' })).toEqual(expected);
        expect(captureReaderSelection(pdfReader([passage], ['NaN']))).toEqual(expected);
        expect(selectionFromAnnotation({ ...passage, pageLabel: ' - ' })).toEqual(expected);
    });

    it('preserves the PDF selection when label lookup fails', () => {
        const passage = { text: 'excerpt', position: { pageIndex: 2, rects: [[1, 2, 3, 4]] } };
        const reader = pdfReader([passage]);
        reader._internalReader._primaryView._getPageLabel = () => { throw new Error('closing'); };
        expect(captureReaderSelection(reader)).toEqual({ ...passage, page: 3 });
    });

    it('retains all pages and snapshots the native two-page flash position in reading order', () => {
        const rects = [[1, 2, 3, 4]];
        const reader = pdfReader([5, 4, 3].map(pageIndex => ({ text: String(pageIndex), position: { pageIndex, rects } })));
        const live = captureReaderSelection(reader);
        const popup = captureReaderSelection(reader, { text: '3 4', pageLabel: 'iv', position: { pageIndex: 3, rects, nextPageRects: rects } });
        rects[0][0] = 9;
        expect(live).toEqual({ text: '3\n\n4\n\n5', page: 4, position: { pageIndex: 3, rects: [[1,2,3,4]], nextPageRects: [[1,2,3,4]] } });
        expect(popup).toEqual(live);
    });

    it('copies PDF geometry into local arrays without calling methods in the reader iframe', () => {
        const rects = runInNewContext('[[1, 2, 3, 4]]');
        rects.map = rects.every = () => { throw new Error('privileged callback'); };
        const selection = selectionFromAnnotation({ text: 'passage', position: { pageIndex: 0, rects, nextPageRects: rects } });
        expect(selection?.position).toEqual({ pageIndex: 0, rects: [[1,2,3,4]], nextPageRects: [[1,2,3,4]] });
        if (!selection?.position || !('rects' in selection.position)) throw new Error('missing PDF position');
        for (const rows of [selection.position.rects, selection.position.nextPageRects!]) {
            expect(rows).toBeInstanceOf(Array);
            expect(rows[0]).toBeInstanceOf(Array);
        }
    });

    it('keeps the popup passage and page if the reader changed or the geometry is invalid', () => {
        const reader = pdfReader([{ text: 'other', position: { pageIndex: 5 } }]);
        expect(captureReaderSelection(reader, { text: 'excerpt', position: { pageIndex: 0, rects: [[NaN]] } }))
            .toEqual({ text: 'excerpt', page: 1 });
        expect(captureReaderSelection(pdfReader([{ text: 'old', collapsed: true }]))).toBeNull();
        expect(captureReaderSelection(undefined)).toBeNull();
    });

    it('keeps DOM selectors without assigning PDF pages or copying unrelated drag metadata', () => {
        const position = { type: 'CssSelector', value: '#chapter', refinedBy: { type: 'TextPositionSelector', start: 5, end: 7 } };
        expect(selectionFromAnnotation({ text: 'ab', position, comment: 'ignore' })).toEqual({ text: 'ab', position });
        expect(selectionFromAnnotation({ text: '   ' })).toBeNull();
    });

    it('uses only physical EPUB labels at the selected range and keeps snapshots unpaginated', () => {
        const position = { type: 'FragmentSelector', conformsTo: 'epub-cfi', value: 'epubcfi(/6/4)' };
        const range = {};
        const selection = { toString: () => 'passage', getRangeAt: () => range };
        const pageMapping = { isPhysical: true, getPageLabel: (r: unknown) => r === range ? 'ix' : 'x' };
        const view = { _iframeWindow: { getSelection: () => selection }, toSelector: () => position, pageMapping };
        const reader = { type: 'epub', _internalReader: { _primaryView: view } };
        const passage = { text: 'passage', position };
        expect(captureReaderSelection(reader)).toEqual({ ...passage, page_label: 'ix' });
        expect(captureReaderSelection({ ...reader, type: 'snapshot' })).toEqual(passage);
        pageMapping.isPhysical = false;
        expect(captureReaderSelection(reader)).toEqual(passage);
        pageMapping.isPhysical = true;
        pageMapping.getPageLabel = () => { throw new Error('unavailable'); };
        expect(captureReaderSelection(reader)).toEqual(passage);
    });
});

it('converts only valid 0-based page indexes', () => {
    expect(pdfPageFromIndex(0)).toBe(1);
    expect(pdfPageFromIndex(undefined)).toBeNull();
    expect(pdfPageFromIndex(-1)).toBeNull();
    expect(pdfPageFromIndex('3')).toBeNull();
});
