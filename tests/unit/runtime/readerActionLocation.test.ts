import { runInNewContext } from 'node:vm';
import { captureReaderSelection, selectionFromAnnotation } from '../../../src/runtime/readerSelection';
import { describe, expect, it } from 'vitest';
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
it('preserves snapshot kind without inventing a PDF page', () => {
    expect(captureReaderActionLocation({ type: 'snapshot' })).toEqual({ contentKind: 'snapshot', currentPage: null });
});

describe('captureReaderSelection', () => {
    const pdfReader = (ranges: unknown) => ({ type: 'pdf', _internalReader: { _primaryView: { _selectionRanges: ranges } } });

    it('retains all pages and snapshots the native two-page flash position in reading order', () => {
        const rects = [[1, 2, 3, 4]];
        const reader = pdfReader([5, 4, 3].map(pageIndex => ({ text: String(pageIndex), position: { pageIndex, rects } })));
        const live = captureReaderSelection(reader);
        const popup = captureReaderSelection(reader, { text: '3 4', pageLabel: 'iv', position: { pageIndex: 3, rects, nextPageRects: rects } });
        rects[0][0] = 9;
        expect(live).toEqual({ text: '3\n\n4\n\n5', page: 4, position: { pageIndex: 3, rects: [[1,2,3,4]], nextPageRects: [[1,2,3,4]] } });
        expect(popup).toEqual({ ...live, page_label: 'iv' });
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
});

it('converts only valid 0-based page indexes', () => {
    expect(pdfPageFromIndex(0)).toBe(1);
    expect(pdfPageFromIndex(undefined)).toBeNull();
    expect(pdfPageFromIndex(-1)).toBeNull();
    expect(pdfPageFromIndex('3')).toBeNull();
});
