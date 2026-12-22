import { formatPdfPages, pdfPageParts } from '@beaver/agent-core/citations/pageDisplay';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/zoteroItemHelpers', () => ({
    getBestPDFAttachmentAsync: vi.fn(),
}));

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    getAttachmentFileStatus: vi.fn(),
    isRemoteAccessAvailable: vi.fn(() => false),
}));

import { formatCitedPages, formatEpubPages, hasPageLabels, resolvePageLabelFromLabels } from '@beaver/agent-ui/utils/pageLabels';

describe('pageLabels', () => {
    it('resolves 1-based citation pages against 0-based backend label maps', () => {
        const labels = { 0: 'i', 1: '1', 2: '2' };

        expect(resolvePageLabelFromLabels(labels, 1)).toBe('i');
        expect(resolvePageLabelFromLabels(labels, 2)).toBe('1');
        expect(resolvePageLabelFromLabels(labels, 3)).toBe('2');
    });

    it('falls back to the page number when the label is empty', () => {
        expect(resolvePageLabelFromLabels({ 0: '' }, 1)).toBe('1');
        expect(resolvePageLabelFromLabels({ 0: '   ' }, 1)).toBe('1');
    });

    it('treats a map whose labels are all empty as having no labels', () => {
        expect(hasPageLabels({ 10: '' })).toBe(false);
        expect(hasPageLabels({ 0: ' ', 1: '' })).toBe(false);
        expect(hasPageLabels({ 0: '', 1: 'ii' })).toBe(true);
    });

    it('identifies PDF pages for all-empty label maps', () => {
        expect(formatCitedPages([11], { 10: '' })).toEqual({ locator: 'PDF p. 11', reference: 'PDF page 11' });
    });
});

it('keeps ordered printed and physical runs in compact and prose forms', () => {
    const labels = { 1: '44', 2: '-', 3: '46' };
    expect(formatCitedPages([4, 3, 2, 3], labels)).toEqual({
        locator: 'p. 44, PDF p. 3, p. 46', reference: 'page 44, PDF page 3, page 46',
    });
    expect(pdfPageParts('2–4, 2-3', labels)).toEqual([
        { start: 2, end: 2, kind: 'printed', text: '44' },
        { start: 3, end: 3, kind: 'physical', text: '3' },
        { start: 4, end: 4, kind: 'printed', text: '46' },
    ]);
});

it('splits gaps, restarts and duplicates without expanding written ranges', () => {
    const endpoints = { 0: 'iv', 2: 'vi' };
    expect(formatPdfPages('1-3', endpoints)).toBe('p. iv, PDF p. 2, p. vi');
    expect(formatPdfPages('1-3', { ...endpoints, 1: '1' })).toBe('p. iv, p. 1, p. vi');
    expect(formatPdfPages('1-3', { ...endpoints, 1: 'v' })).toBe('p. iv-vi');
    expect(formatPdfPages('1-4', { 0: '2', 1: '2', 2: '1', 3: '2' })).toBe('p. 2, p. 2, p. 1-2');
    expect(formatPdfPages('1-999999999', { 0: '1', 999999998: '999999999' }))
        .toBe('p. 1, PDF p. 2-999999998, p. 999999999');
    expect(formatPdfPages('1, §3.2(a)', endpoints)).toBe('p. 1, §3.2(a)');
    expect(pdfPageParts('1-9007199254740992')).toEqual([]);
    expect(formatPdfPages([0, -1, NaN, 1.5, 2, 3, 5])).toBe('PDF p. 2-3, PDF p. 5');
});

it.each(['0', '15-12', '3, 0', '2–1', '9007199254740992'])('leaves invalid PDF addresses literal and explicit (%s)', value => {
    expect(pdfPageParts(value)).toEqual([]);
    expect(formatPdfPages(value)).toBe(`PDF p. ${value}`);
    expect(formatPdfPages(value, null, 'prose')).toBe(`PDF page ${value}`);
});

it('shows only real EPUB markers without exposing section ordinals', () => {
    expect(formatEpubPages([1, 2, 3, 4], { 0: 'iii', 1: '-', 2: ' Section 3 ' })).toEqual({
        pageLabels: ['iii', '', '', ''], locator: 'p.iii', reference: 'page iii',
    });
});
