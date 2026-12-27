import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../react/runtime/navigation', () => ({}));
vi.mock('../../../react/runtime/windowRuntime', () => ({ getContextWindow: vi.fn() }));

import { getCurrentPage } from '../../../react/utils/readerUtils';

const reader = (currentPageNumber: unknown) => ({
    type: 'pdf',
    _internalReader: { _primaryView: { _iframeWindow: { PDFViewerApplication: { pdfViewer: { currentPageNumber } } } } },
});

describe('getCurrentPage', () => {
    it('returns the 1-based page', () => { expect(getCurrentPage(reader(3))).toBe(3); });
    // PDF.js reports 0 or nothing while the document is still opening.
    it.each([0, undefined])('returns null rather than %s before a page is shown', (value) => {
        expect(getCurrentPage(reader(value))).toBeNull();
    });
    it('returns null for readers without pages', () => { expect(getCurrentPage({ type: 'snapshot' })).toBeNull(); });
});
