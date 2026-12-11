/**
 * Page-label collection.
 *
 * Each label costs a page load, so callers that need only some pages' labels
 * (the render op) must not walk the whole document.
 */
import { describe, it, expect, vi } from 'vitest';

import { collectPageLabels } from '../../../src/beaver-extract/worker/docHelpers';
import type { DocumentLike } from '../../../src/beaver-extract/worker/mupdfApi';

/** Fake doc with roman-numeral labels on the first two pages, numbers after. */
function fakeDoc(pageCount: number) {
    const loadPage = vi.fn((i: number) => ({
        getLabel: () => (i < 2 ? ['i', 'ii'][i] : String(i - 1)),
        destroy: () => {},
    }));
    const doc = { countPages: () => pageCount, loadPage } as unknown as DocumentLike;
    return { doc, loadPage };
}

describe('collectPageLabels', () => {
    it('collects every page label when no indices are given', () => {
        const { doc, loadPage } = fakeDoc(4);
        expect(collectPageLabels(doc)).toEqual({ 0: 'i', 1: 'ii', 2: '1', 3: '2' });
        expect(loadPage).toHaveBeenCalledTimes(4);
    });

    it('loads only the requested pages when indices are given', () => {
        const { doc, loadPage } = fakeDoc(800);
        expect(collectPageLabels(doc, [1, 500])).toEqual({ 1: 'ii', 500: '499' });
        expect(loadPage.mock.calls.map(([i]) => i)).toEqual([1, 500]);
    });
});
