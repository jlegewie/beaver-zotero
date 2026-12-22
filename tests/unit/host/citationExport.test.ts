import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../react/host/zotero/itemData', () => ({
    getPageLabelsForItem: vi.fn(() => null),
}));

vi.mock('../../../react/utils/pageLabels', () => ({
    translatePageNumberToLabelFromLabels: vi.fn((_labels, page: string) => page),
}));

vi.mock('@beaver/agent-ui/utils/pageLabels', () => ({
    resolvePageLabelFromLabels: vi.fn((_labels, page: number) => String(page)),
}));

vi.mock('../../../src/utils/zoteroLinkCitation', () => ({
    isLinkCitationItem: vi.fn(() => true),
    buildZoteroCitationLinkHTML: vi.fn(() => '<a href="https://example.com">Example</a>'),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { buildZoteroCitationLinkHTML, isLinkCitationItem } from '../../../src/utils/zoteroLinkCitation';
import { getPageLabelsForItem } from '../../../react/host/zotero/itemData';
import { zoteroDocumentExport } from '../../../react/host/zotero/citationExport';

function citationRequest(overrides: Record<string, unknown> = {}) {
    return {
        effectiveLibraryID: 7,
        effectiveLibraryRef: undefined,
        effectiveItemKey: 'ABCD1234',
        requestedRef: null,
        pages: [],
        pageLabelsByAttachmentId: {},
        ...overrides,
    } as any;
}

describe('zoteroDocumentExport.renderCitation', () => {
    const item = { key: 'ABCD1234' };

    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).Zotero.Libraries = { userLibraryID: 1 };
        (globalThis as any).Zotero.Groups = {
            getLibraryIDFromGroupID: vi.fn((groupID: number) => groupID === 123 ? 42 : false),
        };
        (globalThis as any).Zotero.Items = {
            getByLibraryAndKey: vi.fn(() => item),
        };
    });

    it('lets a portable library ref override a stale device-local library id', () => {
        const result = zoteroDocumentExport.renderCitation(citationRequest({
            effectiveLibraryID: 7,
            effectiveLibraryRef: 'g123',
        }));

        expect(result).toEqual({
            kind: 'html',
            html: '<a href="https://example.com">Example</a>',
        });
        expect(Zotero.Items.getByLibraryAndKey).toHaveBeenCalledWith(42, 'ABCD1234');
    });

    it.each([
        { stored: { 1: 'iv' }, printed: null, display: 'PDF p.2' },
        { stored: { 1: 'iv' }, printed: { 1: '102' }, display: 'p.102' },
        { stored: {}, printed: { 1: '2' }, display: 'p.2' },
    ])('uses only preloaded printed labels on standalone PDF links ($display)', ({ stored, printed, display }) => {
        const pdf = { ...item, isPDFAttachment: () => true };
        vi.mocked(Zotero.Items.getByLibraryAndKey).mockReturnValueOnce(pdf as any);
        vi.mocked(getPageLabelsForItem).mockReturnValueOnce(printed);
        zoteroDocumentExport.renderCitation(citationRequest({ pages: [2], metadata: { page_labels: stored } }));
        expect(buildZoteroCitationLinkHTML).toHaveBeenCalledWith(pdf, expect.anything(), 2, '2', display);
    });

    it.each<{ printed: Record<number, string> | null; available: boolean; suffix: string }>([
        { printed: null, available: true, suffix: '' },
        { printed: { 1: 'ii' }, available: false, suffix: '' },
        { printed: { 1: 'ii', 3: 'iv' }, available: true, suffix: ', p. ii, iv' },
    ])('stores all pages in a standalone note link even when a suffix is omitted ($suffix)', async ({ printed, available, suffix }) => {
        const links = await vi.importActual<typeof import('../../../src/utils/zoteroLinkCitation')>('../../../src/utils/zoteroLinkCitation');
        vi.mocked(buildZoteroCitationLinkHTML).mockImplementationOnce(links.buildZoteroCitationLinkHTML);
        (Zotero.Libraries as any).get = () => ({ isGroup: false });
        const pdf = {
            ...item, libraryID: 1, isAttachment: () => true, isFileAttachment: () => true,
            isPDFAttachment: () => true, fileExistsCached: () => available, getField: () => 'Report.pdf',
        };
        vi.mocked(Zotero.Items.getByLibraryAndKey).mockReturnValueOnce(pdf as any);
        vi.mocked(getPageLabelsForItem).mockReturnValueOnce(printed);
        const result = zoteroDocumentExport.renderCitation(citationRequest({
            effectiveLibraryID: 1, pages: [2, 4], metadata: { page_labels: { 1: 'old', 3: 'labels' } },
        }));
        const href = `zotero://${available ? 'open' : 'select'}/library/items/ABCD1234${available ? '?page=2' : ''}#beaver-pages=2%2C%204`;
        expect(result).toEqual({ kind: 'html', html: `(<a href="${href}" rel="noopener noreferrer nofollow">Report.pdf</a>${suffix})` });
    });

    it.each([true, false])('distinguishes standalone label-only and addressed PDF links (local %s)', async available => {
        const links = await vi.importActual<typeof import('../../../src/utils/zoteroLinkCitation')>('../../../src/utils/zoteroLinkCitation');
        (Zotero.Libraries as any).get = () => ({ isGroup: false });
        const pdf = {
            ...item, libraryID: 1, isAttachment: () => true, isFileAttachment: () => true,
            isPDFAttachment: () => true, fileExistsCached: () => available, getField: () => 'Report.pdf',
        };
        const render = (value: string) => {
            vi.mocked(buildZoteroCitationLinkHTML).mockImplementationOnce(links.buildZoteroCitationLinkHTML);
            vi.mocked(Zotero.Items.getByLibraryAndKey).mockReturnValueOnce(pdf as any);
            vi.mocked(getPageLabelsForItem).mockReturnValueOnce({ 4: 'A-3', 6: 'xii' });
            return zoteroDocumentExport.renderCitation(citationRequest({
                effectiveLibraryID: 1, requestedRef: { loc: { kind: 'page', value, raw: `page${value}` } },
            }));
        };
        const prefix = `(<a href="zotero://${available ? 'open' : 'select'}/library/items/ABCD1234`;
        for (const value of ['xii', '3,page5', '5-7, xii', '§3.2', '3-5-7', '7-5', '3 &amp; &lt;iv&gt;']) {
            expect(render(value)).toMatchObject({ html: `${prefix}" rel="noopener noreferrer nofollow">Report.pdf</a>, p. ${value})` });
        }
        expect(render('2')).toMatchObject({
            html: `${prefix}${available ? '?page=2' : '#beaver-pages=2'}" rel="noopener noreferrer nofollow">Report.pdf</a>)`,
        });
        expect(render('5')).toMatchObject({
            html: `${prefix}${available ? '?page=5' : ''}#beaver-pages=5" rel="noopener noreferrer nofollow">Report.pdf</a>, p. A-3)`,
        });
    });

    it('uses resolved pages for structural locators', () => {
        const loc = { kind: 'sentence', value: '4', raw: 's4' };
        zoteroDocumentExport.renderCitation(citationRequest({ requestedRef: { loc }, pages: [6] }));
        expect(buildZoteroCitationLinkHTML).toHaveBeenCalledWith(item, { kind: 'page', value: '6', raw: 'page6' }, 6, '6', undefined);
    });

    it('retains all metadata pages when no requested locator exists', () => {
        zoteroDocumentExport.renderCitation(citationRequest({ pages: [6, 7] }));
        expect(buildZoteroCitationLinkHTML).toHaveBeenCalledWith(item,
            { kind: 'page', value: '6-7', raw: 'page6-7' }, 6, '6-7', undefined);
    });

    it.each([
        { pages: [2, 4], labels: undefined, expected: '2-4', physical: '2-4' },
        { pages: [2, 4, 2], labels: { 1: 'iv', 3: 'vi' }, expected: 'iv-vi', physical: '2-4' },
        { pages: [2, 2], labels: { 1: 'iv' }, expected: 'iv', physical: '2' },
    ])('formats structural spans as inclusive page ranges: $expected', ({ pages, labels, expected, physical }) => {
        vi.mocked(getPageLabelsForItem).mockReturnValueOnce(labels ?? null);
        zoteroDocumentExport.renderCitation(citationRequest({
            requestedRef: { loc: { kind: 'sentence', value: '1-5', raw: 's1-s5' } },
            pages,
        }));
        expect(buildZoteroCitationLinkHTML).toHaveBeenCalledWith(item,
            { kind: 'page', value: expected, raw: `page${expected}` }, 2, physical, undefined);
    });

    it('takes note locators from the preloaded locator labels, not the citation\'s persisted labels', () => {
        zoteroDocumentExport.renderCitation(citationRequest({
            requestedRef: { loc: { kind: 'sentence', value: '1-5', raw: 's1-s5' } },
            pages: [2, 4],
            metadata: { page_labels: { 1: '1202', 3: '1204' } },
        }));
        expect(buildZoteroCitationLinkHTML).toHaveBeenCalledWith(item,
            { kind: 'page', value: '2-4', raw: 'page2-4' }, 2, '2-4', undefined);
    });

    it.each([null, { loc: { kind: 'page', value: '2, 4', raw: 'page2, 4' } }])(
        'preserves separate cited pages without a structural span (%j)', (requestedRef) => {
            zoteroDocumentExport.renderCitation(citationRequest({ requestedRef, pages: [2, 4] }));
            expect(buildZoteroCitationLinkHTML).toHaveBeenCalledWith(item,
                { kind: 'page', value: '2, 4', raw: 'page2, 4' }, 2, '2, 4', undefined);
        },
    );

    it('omits unresolved structural locators rather than displaying sentence numbers', () => {
        zoteroDocumentExport.renderCitation(citationRequest({
            requestedRef: { loc: { kind: 'sentence', value: '1-5', raw: 's1-s5' } },
        }));
        expect(buildZoteroCitationLinkHTML).toHaveBeenCalledWith(item, undefined, undefined, undefined, undefined);
    });

    it('falls back to the legacy local library id when no portable ref exists', () => {
        zoteroDocumentExport.renderCitation(citationRequest());

        expect(Zotero.Items.getByLibraryAndKey).toHaveBeenCalledWith(7, 'ABCD1234');
    });
});

describe('zoteroDocumentExport.renderCitation for native citations', () => {
    const zotero = (globalThis as any).Zotero;
    const regular = { key: 'ABCD1234', isAttachment: () => false, isRegularItem: () => true };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(isLinkCitationItem).mockReturnValue(false);
        zotero.Libraries = { userLibraryID: 1 };
        zotero.Items = { getByLibraryAndKey: vi.fn(() => regular) };
        zotero.URI = { getItemURI: (i: any) => `http://zotero.org/users/1/items/${i.key}` };
        zotero.Utilities = { ...zotero.Utilities, Item: { itemToCSLJSON: () => ({ title: 'T' }) } };
        zotero.EditorInstanceUtilities = { formatCitation: vi.fn(() => '(<span class="citation-item">Smith, 2020</span>)') };
    });

    afterEach(() => {
        vi.mocked(isLinkCitationItem).mockReturnValue(true);
    });

    function citationItem(request: Record<string, unknown>) {
        const result = zoteroDocumentExport.renderCitation(citationRequest(request));
        if (result?.kind !== 'citation') throw new Error('expected a native citation');
        return JSON.parse(decodeURIComponent(result.citationData)).citationItems[0];
    }

    it('cites no page for a page that prints none in a labelled document', () => {
        // Physical page 1 prints no number; the numbering starts on page 2 with "1".
        vi.mocked(getPageLabelsForItem).mockReturnValue({ 1: '1', 2: '2' } as any);
        const sentence = { loc: { kind: 'sentence', value: '1.2', raw: 's1.2' } };

        expect(citationItem({ requestedRef: sentence, pages: [1] }).locator).toBeUndefined();
        expect(citationItem({ requestedRef: sentence, pages: [2] }).locator).toBe('1');
        expect(citationItem({ requestedRef: { loc: { kind: 'page', value: '1-3', raw: 'page1-3' } }, pages: [1, 2, 3] })
            .locator).toBe('1-2');
        vi.mocked(getPageLabelsForItem).mockReturnValue(null);
    });

    it('records the physical page of a citation that names no locator of its own', () => {
        vi.mocked(getPageLabelsForItem).mockReturnValue({ 1: '813', 2: '814' } as any);

        const ci = citationItem({ pages: [2] });

        expect(ci.locator).toBe('813');
        expect(ci.beaver).toEqual({ v: 1, loc: 'page2' });
        vi.mocked(getPageLabelsForItem).mockReturnValue(null);
    });

    it('stores a requested page range whole', () => {
        const ci = citationItem({ requestedRef: { loc: { kind: 'page', value: '12-14', raw: 'page12-14' } }, pages: [12, 13, 14] });

        expect(ci.locator).toBe('12-14');
        expect(ci).not.toHaveProperty('label');
    });

    it('stores the first metadata page', () => {
        expect(citationItem({ pages: [7, 5, 6] }).locator).toBe('5');
    });

    it('stores no locator when nothing is cited by page', () => {
        expect(citationItem({})).not.toHaveProperty('locator');
    });

    it('records the requested locator in the private metadata', () => {
        const ci = citationItem({ requestedRef: { loc: { kind: 'sentence', value: '5.6', raw: 's5.6' } }, pages: [5] });
        expect(ci).toMatchObject({ locator: '5', beaver: { v: 1, loc: 's5.6' } });
    });

    it('cites an attachment as its parent and pins the attachment', () => {
        const attachment = {
            key: 'ATTACH01', parentID: 30, isAttachment: () => true, isRegularItem: () => false,
            attachmentContentType: 'application/pdf', attachmentLinkMode: 0,
        };
        zotero.Items = {
            getByLibraryAndKey: vi.fn(() => attachment),
            get: vi.fn(() => regular),
        };
        const ci = citationItem({ requestedRef: { loc: { kind: 'page', value: '3', raw: 'page3' } }, pages: [3] });
        expect(ci).toMatchObject({
            uris: ['http://zotero.org/users/1/items/ABCD1234'],
            locator: '3',
            beaver: { v: 1, loc: 'page3', att: 'ATTACH01' },
        });
    });

    it('cites an annotation as its parent item at the annotation page', () => {
        const annotation = { key: 'ANNOT001', parentID: 40, annotationPageLabel: '7', isAnnotation: () => true };
        const attachment = { key: 'ATTACH01', parentID: 30 };
        zotero.Items = {
            getByLibraryAndKey: vi.fn(() => annotation),
            get: vi.fn((id: number) => (id === 40 ? attachment : regular)),
        };
        expect(citationItem({})).toMatchObject({
            uris: ['http://zotero.org/users/1/items/ABCD1234'],
            locator: '7',
            beaver: { v: 1, ann: 'ANNOT001' },
        });
    });
});

describe('zoteroDocumentExport.renderExternalReferenceCitation', () => {
    const zotero = (globalThis as any).Zotero;

    beforeEach(() => {
        vi.clearAllMocks();
        zotero.EditorInstanceUtilities = { formatCitation: vi.fn(() => '(<span class="citation-item">Smith, 2020</span>)') };
    });

    it('cites an external work as an embedded item', () => {
        const result = zoteroDocumentExport.renderExternalReferenceCitation!({
            externalId: 'W123',
            reference: {
                source: 'openalex', source_id: 'W123', title: 'A Study', authors: ['Jane Smith'], year: 2020,
                identifiers: { doi: '10.1/xyz' }, library_items: [],
            } as any,
            requestedRef: { kind: 'external', external_id: 'W123', loc: { kind: 'page', value: '4', raw: 'page4' } },
        });
        if (result?.kind !== 'citation') throw new Error('expected a native citation');
        const ci = JSON.parse(decodeURIComponent(result.citationData)).citationItems[0];
        expect(ci).toMatchObject({
            uris: ['https://doi.org/10.1/xyz'],
            locator: '4',
            itemData: expect.objectContaining({ title: 'A Study', DOI: '10.1/xyz' }),
            beaver: { v: 1, loc: 'page4', ext: 'W123', src: 'openalex', csl: expect.objectContaining({ title: 'A Study' }) },
        });
        expect(result.html).toBe('(<span class="citation-item">Smith, 2020</span>)');
    });
});

describe('zoteroDocumentExport.renderExternalFileCitation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (Zotero as any).File = { pathToFileURI: vi.fn(() => 'file:///Report%20%26%20findings.pdf') };
    });

    it('uses the shared escaped file-link format', () => {
        expect(zoteroDocumentExport.renderExternalFileCitation!({
            externalFileKey: 'MRDTFYHP', displayName: 'Report & findings.pdf',
            locatorSuffix: ', p. 6', localPathsByExtKey: { MRDTFYHP: '/Report & findings.pdf' },
        })).toEqual({
            kind: 'html',
            html: '(<a href="file:///Report%20%26%20findings.pdf">Report &amp; findings.pdf</a>, p. 6)',
        });
    });

    it('lets the render layer fall back to text when no local file is available', () => {
        expect(zoteroDocumentExport.renderExternalFileCitation!({
            externalFileKey: 'MRDTFYHP', displayName: 'Report.pdf',
            locatorSuffix: ', p. 6', localPathsByExtKey: {},
        })).toBeNull();
    });
});
