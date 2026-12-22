import { formatPdfPageDisplay } from '../../../src/utils/pageLabelTranslation';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/zoteroItemHelpers', () => ({
    getBestPDFAttachmentAsync: vi.fn(),
}));

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    getAttachmentFileStatus: vi.fn(),
    isRemoteAccessAvailable: vi.fn(() => false),
}));

import { formatCitedPages, hasPageLabels, resolvePageLabelFromLabels } from '@beaver/agent-ui/utils/pageLabels';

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
        expect(formatCitedPages([11], { 10: '' })).toEqual({ locator: 'PDF p.11', reference: 'PDF page 11' });
    });
});

it('prints a range only when its entire numbering sequence is known', () => {
    const endpoints = { 0: 'iv', 2: 'vi' };
    expect(formatPdfPageDisplay('1-3', endpoints)).toBe('PDF p.1-3');
    expect(formatPdfPageDisplay('1-3', { ...endpoints, 1: '1' })).toBe('PDF p.1-3');
    expect(formatPdfPageDisplay('1-3', { ...endpoints, 1: 'v' })).toBe('p.iv-vi');
    expect(formatPdfPageDisplay('1-999999999', { 0: '1', 999999998: '999999999' })).toBe('PDF p.1-999999999');
});
