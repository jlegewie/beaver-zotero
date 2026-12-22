import { beforeEach, describe, expect, it, vi } from 'vitest';

const presets = vi.hoisted(() => ({ producible: null as string[] | null }));
// Lets a test simulate a plugin that no longer produces schema 4.
vi.mock('../../../src/beaver-extract/schema/presets', async () => {
    const actual = await vi.importActual<typeof import('../../../src/beaver-extract/schema/presets')>(
        '../../../src/beaver-extract/schema/presets',
    );
    return {
        ...actual,
        get PRODUCIBLE_PDF_SCHEMA_VERSIONS() {
            return presets.producible ?? actual.PRODUCIBLE_PDF_SCHEMA_VERSIONS;
        },
    };
});
vi.mock('../../../src/services/documentExtractionCore', () => ({
    extractAndCacheResolvedPdfDocument: vi.fn(),
}));
vi.mock('../../../src/utils/zoteroUtils', () => ({ createCitationHTML: vi.fn() }));
vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    getAttachmentFileStatus: vi.fn(), checkLibraryExcluded: vi.fn(() => null),
}));
vi.mock('../../../react/store', () => ({ store: { get: vi.fn(() => ({})) } }));
vi.mock('@beaver/agent-core/citations/atoms', () => ({
    citationMapAtom: Symbol('citationMapAtom'),
}));
vi.mock('@beaver/agent-core/citations/externalReferences', () => ({
    externalReferenceItemMappingAtom: Symbol('externalReferenceItemMappingAtom'),
    externalReferenceMappingAtom: Symbol('externalReferenceMappingAtom'),
}));
vi.mock('../../../react/utils/pageLabels', () => ({
    getCitationPreloadFilePath: vi.fn(),
    preloadPageLabelsForContent: vi.fn().mockResolvedValue({}),
}));

import { parseLoc } from '@beaver/agent-core/citations/citationGrammar';
import { extractAndCacheResolvedPdfDocument } from '../../../src/services/documentExtractionCore';
import {
    locatorSchemaVersion,
    structuredPdfResultForSchema,
} from '../../../src/services/documentExtraction/structuredPdfResult';
import { buildUnresolvedLocatorWarning, preloadStructuralLocatorPages } from '../../../src/utils/noteCitationExpand';
import { buildLocalCitationDataMapForContent } from '../../../react/utils/citationRenderContext';
import { getCitationPreloadFilePath } from '../../../react/utils/pageLabels';
import { structuredResultWithCitablePages } from '../../helpers/structuredDocuments';

const FILE_PATH = '/storage/ATTACH12/file.pdf';

/** Schema-5 document: sentence s1.2 on the first page. */
function currentResult() {
    return {
        ...structuredResultWithCitablePages(5, [{ index: 0, label: 'i', items: [{ id: 'p1.1', sentences: ['s1.1', 's1.2'] }] }]),
        schemaVersion: '5',
    };
}

/** Schema-4 document: sentence s12 on the fourth page. */
function olderResult() {
    return structuredResultWithCitablePages(5, [{ index: 3, label: 'iv', items: [{ id: 'p3', sentences: ['s12'] }] }]);
}

describe('locator resolution by id scheme', () => {
    let attachment: any;
    let getResult: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.clearAllMocks();
        presets.producible = null;
        attachment = {
            id: 42,
            key: 'ATTACH12',
            libraryID: 1,
            isAttachment: () => true,
            attachmentContentType: 'application/pdf',
            getFilePathAsync: vi.fn().mockResolvedValue(FILE_PATH),
        };
        getResult = vi.fn().mockResolvedValue(currentResult());
        (Zotero as any).Beaver = { documentCache: { getResult } };
        (Zotero as any).Items = { getByLibraryAndKeyAsync: vi.fn(async () => attachment) };
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue({
            kind: 'ok',
            cached: false,
            result: olderResult(),
            totalPages: 5,
            resolvedAttachment: { libraryId: 1, zoteroKey: 'ATTACH12' },
            contentType: 'application/pdf',
        });
        vi.mocked(getCitationPreloadFilePath).mockResolvedValue({
            item: attachment,
            filePath: FILE_PATH,
            isRemoteOnly: false,
        } as any);
    });

    it('maps each PDF locator to the schema version its ids name', () => {
        expect(locatorSchemaVersion(parseLoc('s12')!, true)).toBe('4');
        expect(locatorSchemaVersion(parseLoc('s1.2-s1.4')!, true)).toBe('5');
        expect(locatorSchemaVersion(parseLoc('page3')!, true)).toBe('5');
        // Non-PDF files have unversioned ids and resolve against their cached result.
        expect(locatorSchemaVersion(parseLoc('s12')!, false)).toBe('5');
    });

    it('returns nothing for a version that cannot be produced', async () => {
        const result = await structuredPdfResultForSchema({
            source: { kind: 'zotero', item: attachment },
            filePath: FILE_PATH,
            schemaVersion: '3',
        });
        expect(result).toBeNull();
        expect(getResult).not.toHaveBeenCalled();
        expect(extractAndCacheResolvedPdfDocument).not.toHaveBeenCalled();
    });

    it('resolves note locators of both schemes on save', async () => {
        const resolved = await preloadStructuralLocatorPages(
            '<citation id="1-ATTACH12" loc="s1.2"/> <citation id="1-ATTACH12" loc="s12"/>'
            + ' <citation id="1-ATTACH12" loc="s12-s12"/>',
        );

        expect(resolved.unresolved).toEqual([]);
        expect(Object.values(resolved.pages).map((page) => page.page).sort()).toEqual([1, 4, 4]);
        // The current version comes from the cache; the older one is extracted
        // once, uncached, for both schema-4 locators.
        expect(getResult).toHaveBeenCalledExactlyOnceWith(
            { libraryId: 1, zoteroKey: 'ATTACH12' }, 'structured', FILE_PATH,
        );
        expect(extractAndCacheResolvedPdfDocument).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ schemaVersion: '4', mode: 'structured', source: { kind: 'zotero', item: attachment } }),
        );
    });

    it('extracts a local file whose current result is not cached', async () => {
        getResult.mockResolvedValue(null);
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue({
            kind: 'ok',
            cached: false,
            result: currentResult(),
            totalPages: 5,
            resolvedAttachment: { libraryId: 1, zoteroKey: 'ATTACH12' },
            contentType: 'application/pdf',
        });
        const resolved = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s1.2"/>');

        expect(resolved.unresolved).toEqual([]);
        expect(Object.values(resolved.pages)).toEqual([{ label: 'i', page: 1, pages: '1', locator: 'i' }]);
        expect(extractAndCacheResolvedPdfDocument).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ schemaVersion: '5', mode: 'structured' }),
        );
    });

    it('never runs a non-PDF attachment through the PDF extractor, nor warns about its page', async () => {
        getResult.mockResolvedValue(null);
        attachment.attachmentContentType = 'application/epub+zip';
        attachment.attachmentLinkMode = 0;
        const resolved = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="p3"/>');

        // An EPUB citation shows no page, so an unmapped locator is no loss.
        expect(resolved.unresolved).toEqual([]);
        expect(resolved.pages).toEqual({});
        expect(extractAndCacheResolvedPdfDocument).not.toHaveBeenCalled();
    });

    it('looks up no document for a table cell or row, which names no page', async () => {
        const resolved = await preloadStructuralLocatorPages(
            '<citation id="1-TABLE123" loc="cell:u-PAPER123/design"/><citation id="1-TABLE123" loc="row:u-PAPER123"/>',
        );

        expect(resolved).toEqual({ pages: {}, unresolved: [], unavailable: [], missing: [] });
        expect(Zotero.Items.getByLibraryAndKeyAsync).not.toHaveBeenCalled();
        expect(getResult).not.toHaveBeenCalled();
    });

    it('never extracts a remote-only file for the current version', async () => {
        getResult.mockResolvedValue(null);
        attachment.getFilePathAsync = vi.fn().mockResolvedValue(null);
        const resolved = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s1.2"/>');

        expect(resolved.unresolved).toEqual(['id="1-ATTACH12" loc="s1.2"']);
        expect(extractAndCacheResolvedPdfDocument).not.toHaveBeenCalled();
    });

    it('reports a locator the extracted document does not contain as missing', async () => {
        const resolved = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s99.1"/>');

        expect(resolved.unresolved).toEqual([]);
        expect(resolved.missing).toEqual(['id="1-ATTACH12" loc="s99.1"']);
        const warning = buildUnresolvedLocatorWarning(resolved.unresolved, resolved.unavailable, resolved.missing);
        expect(warning).toContain('not in the cited document');
        expect(warning).not.toContain('once the cited document');
    });

    it('reports an older locator as unresolved when its extraction fails', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue({
            kind: 'timeout', phase: 'pdf_extract', timeoutSeconds: 40, pageCount: 5, resolvedAttachment: null,
        });
        const resolved = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s12"/>');
        expect(resolved.unresolved).toEqual(['id="1-ATTACH12" loc="s12"']);
    });

    it('reports locators of a version the plugin no longer produces without extracting', async () => {
        presets.producible = ['5'];
        const resolved = await preloadStructuralLocatorPages(
            '<citation id="1-ATTACH12" loc="s12"/> <citation id="1-ATTACH12" loc="s1.2"/>',
        );
        expect(resolved.unavailable).toEqual(['id="1-ATTACH12" loc="s12"']);
        expect(resolved.unresolved).toEqual([]);
        expect(Object.keys(resolved.pages)).toHaveLength(1);
        expect(getResult).toHaveBeenCalledOnce();
        expect(extractAndCacheResolvedPdfDocument).not.toHaveBeenCalled();
    });

    it('shows printed labels for standalone PDF links with and without the file', async () => {
        // s1.2 sits on physical page 1, which declares "i" and prints "3".
        const printed = () => {
            const result = currentResult();
            (result.document as any).derivedPageLabels = { '0': '3' };
            return result;
        };
        Object.assign(attachment, { parentID: false, isFileAttachment: () => true, isPDFAttachment: () => true });

        getResult.mockResolvedValue(printed());
        attachment.fileExistsCached = () => true;
        const opens = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s1.2"/>');
        expect(opens.pages['zotero:1-ATTACH12:s1.2']).toEqual({ label: '3', pdfParts: [{ kind: 'printed', text: '3', start: 1, end: 1 }], page: 1, pages: '1', locator: '3' });

        // A select link records physical pages in its fragment.
        getResult.mockResolvedValue(printed());
        attachment.fileExistsCached = () => false;
        const select = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s1.2"/>');
        // A native citation of the same passage would still cite the printed page.
        expect(select.pages['zotero:1-ATTACH12:s1.2']).toEqual({ label: '3', pdfParts: [{ kind: 'printed', text: '3', start: 1, end: 1 }], page: 1, pages: '1', locator: '3' });
    });

    it('resolves a remote-only attachment\'s current-version locator from the remote cache key', async () => {
        attachment.getFilePathAsync.mockResolvedValue(null);

        const resolved = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s1.2"/>');

        expect(resolved.unresolved).toEqual([]);
        expect(resolved.pages['zotero:1-ATTACH12:s1.2']).toEqual({ label: 'i', page: 1, pages: '1', locator: 'i' });
        expect(getResult).toHaveBeenCalledExactlyOnceWith(
            { libraryId: 1, zoteroKey: 'ATTACH12' }, 'structured', 'remote:k:1-ATTACH12-v0',
        );
    });

    it('does not extract an older version of a remote-only attachment, which would download it', async () => {
        attachment.getFilePathAsync.mockResolvedValue(null);

        const resolved = await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s12"/>');

        expect(resolved.unresolved).toEqual(['id="1-ATTACH12" loc="s12"']);
        expect(extractAndCacheResolvedPdfDocument).not.toHaveBeenCalled();
    });

    it('reads non-PDF attachments from the cache whatever the id scheme', async () => {
        attachment.attachmentContentType = 'application/epub+zip';
        await preloadStructuralLocatorPages('<citation id="1-ATTACH12" loc="s12"/>');
        expect(getResult).toHaveBeenCalledOnce();
        expect(extractAndCacheResolvedPdfDocument).not.toHaveBeenCalled();
    });

    it('resolves a multi-page passage to the pages of its pieces', async () => {
        getResult.mockResolvedValue({
            ...structuredResultWithCitablePages(5, [
                { index: 0, items: [{ id: 'p1.1', sentences: ['s1.1', 's1.2'] }] },
                { index: 1, items: [{ id: 'p2.1', sentences: ['s2.1'] }] },
            ]),
            schemaVersion: '5',
        });

        const map = await buildLocalCitationDataMapForContent(
            '<citation id="1-ATTACH12" loc="s1.2,s2.1"/> <citation id="1-ATTACH12" loc="s1.1,s1.2"/>',
        );

        expect(map['local:zotero:1-ATTACH12:s1.2,s2.1'].locations).toEqual([
            { part_id: 's1.2', page_idx: 0 },
            { part_id: 's2.1', page_idx: 1 },
        ]);
        // A second piece on the same page is not a continuation and is dropped.
        expect(map['local:zotero:1-ATTACH12:s1.1,s1.2'].locations).toEqual([{ part_id: 's1.1', page_idx: 0 }]);
    });

    it('builds note-export metadata for locators of both schemes', async () => {
        const map = await buildLocalCitationDataMapForContent(
            '<citation id="1-ATTACH12" loc="s1.2"/> <citation id="1-ATTACH12" loc="s12"/>',
        );

        expect(map['local:zotero:1-ATTACH12:s1.2'].locations).toEqual([{ part_id: 's1.2', page_idx: 0 }]);
        expect(map['local:zotero:1-ATTACH12:s12'].locations).toEqual([{ part_id: 's12', page_idx: 3 }]);
        expect(extractAndCacheResolvedPdfDocument).toHaveBeenCalledOnce();
    });
});
