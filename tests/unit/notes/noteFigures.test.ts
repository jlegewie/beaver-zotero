// @vitest-environment jsdom

/**
 * Figures in notes written by `create_note`, from the note's Markdown to the
 * stored HTML: `applyCreateNote` with the plugin's real Markdown renderer, a
 * note and its images in memory, and a stand-in for the page renderer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { renderFigure, rasterize } = vi.hoisted(() => ({ renderFigure: vi.fn(), rasterize: vi.fn() }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/figures/figureImages', () => ({ renderFigure, rasterize }));
vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    checkLibraryExcluded: vi.fn(() => null),
    excludedLibraryMessage: vi.fn(() => 'excluded'),
    getCollectionByIdOrName: vi.fn(),
    getDeferredToolPreference: vi.fn(),
    getLibraryByIdOrName: vi.fn(),
}));
vi.mock('../../../src/services/agentDataProvider/lookupZoteroReferences', () => ({ lookupZoteroReferences: vi.fn() }));
vi.mock('../../../src/utils/externalFileCitation', () => ({
    preloadExternalFileCitations: vi.fn(async () => ({ files: {}, warnings: [] })),
}));
vi.mock('../../../src/utils/zoteroLinkCitation', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    preloadStandaloneAttachmentLinks: vi.fn(async () => undefined),
}));
vi.mock('../../../src/utils/zoteroUtils', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    createCitationHTML: (item: { key: string }, locator?: string) => {
        const data = { citationItems: [{ uris: [`http://zotero.org/users/1/items/${item.key}`], locator }], properties: {} };
        return `<span class="citation" data-citation="${encodeURIComponent(JSON.stringify(data))}">(${item.key}, p. ${locator})</span>`;
    },
}));
vi.mock('../../../src/utils/noteCitationExpand', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    ensureCitedLibrariesLoaded: vi.fn(async () => []),
    expandNoteCitationTags: vi.fn((tag: string) => {
        if (tag.includes('NOTFOUND')) throw new Error('Item not found');
        const [, id, page] = /id="([^"]+)" loc="page(\d+)"/.exec(tag)!;
        const data = { citationItems: [{ uris: [`http://zotero.org/${id}`], locator: page }], properties: {} };
        return `<span class="citation" data-citation="${encodeURIComponent(JSON.stringify(data))}">(${id}, p. ${page})</span>`;
    }),
    preloadPageLabelsForNewCitations: vi.fn(async () => ({})),
    preloadStructuralLocatorPages: vi.fn(async () => ({ pages: {}, unresolved: [], unavailable: [], missing: [] })),
    preloadNotePageLabels: vi.fn(async () => ({})),
}));

import { codeRanges } from '@beaver/agent-export/parse/markdown';
import { parseNoteDoc } from '@beaver/agent-export/note/parseNoteDoc';
import { renderNoteMarkdownHtml } from '@beaver/agent-export/render/noteHtml';
import type { FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { applyCreateNote } from '../../../src/services/agentDataProvider/actions/createNote';
import { unboundedExecutionContext } from '../../../src/services/agentDataProvider/actions/actionExecution';
import { TimeoutError } from '../../../src/services/agentDataProvider/timeout';
import { readNoteForExport } from '../../../src/services/export/noteExportSource';
import { renderNoteMarkdown } from '../../../src/services/export/noteMarkdown';
import { noteImageSize } from '../../../src/services/figures/noteFigures';
import { executeCreateNoteAction } from '../../../src/services/manualActions/createNoteActions';
import { simplifyNoteHtml } from '../../../src/utils/noteHtmlSimplifier';
import { expandNoteCitationTags, expandToRawHtml, preloadPageLabelsForNewCitations } from '../../../src/utils/noteCitationExpand';

const figure: FigureView = {
    view_type: 'figure', figure_id: 'fig-7K2PQ', label: 'Figure 2', caption: 'Fig. 2. Yield by site.',
    library_id: 1, library_ref: 'u', zotero_key: 'ABCD2345', display_name: 'Lee & Kim 2020', page_number: 4,
    box: { left: 0.1, top: 0.1, right: 0.6, bottom: 0.3 }, width: 600, height: 400,
};
const marked: FigureView = {
    ...figure,
    marks: {
        frame: { left: 0.1, top: 0.1, right: 0.7, bottom: 0.3 },
        font_size: 0.02,
        items: [{ number: 1, kind: 'rectangle', target: 'the peak', color: 'red', box: { left: 0.2, top: 0.15, right: 0.3, bottom: 0.2 } }],
    },
};
const TAG = '<figure id="fig-7K2PQ"/>';

/** The note as it was at each save, and the images that exist. */
let saved: string[];
let images: Map<string, Blob>;
let previousZotero: any;
let encodedSizes: Record<string, number>;

class Note {
    id = 11;
    key = 'NOTEKEY1';
    libraryID = 1;
    html = '';
    setNote(html: string) { this.html = html; }
    getNote() { return this.html; }
    addTag() {}
    async saveTx() { saved.push(this.html); }
    async reload() { this.html = saved.at(-1)!; }
}

/** A PDF under a parent item, which a note cites as a page of that item. */
const attachment = (libraryID: number, key: string) => ({
    id: 77, libraryID, key, parentID: 5, attachmentContentType: 'application/pdf',
    attachmentLinkMode: 0,
    isAttachment: () => true, isPDFAttachment: () => true, isNote: () => false, isAnnotation: () => false,
    isRegularItem: () => false,
});

const apply = (content: string, figures: unknown[] | undefined = [figure], ctx = unboundedExecutionContext()) => (
    applyCreateNote({ title: 'Summary', content, library_id: 1, figures }, ctx, undefined, { readBack: false })
);
const body = () => saved.at(-1)!.replace(/^<div[^>]*>(?:<div class="markdown">)?/, '').replace(/(?:<\/div>)+$/, '').replace(/\n/g, '');

beforeEach(() => {
    vi.clearAllMocks();
    saved = [];
    images = new Map();
    encodedSizes = { 'image/png': 1000, 'image/jpeg': 500 };
    previousZotero = (globalThis as any).Zotero;
    (globalThis as any).Zotero = {
        ...previousZotero,
        getMainWindow: () => globalThis.window,
        Item: Note,
        Libraries: { userLibraryID: 1, get: () => ({ libraryID: 1, editable: true, filesEditable: true }) },
        Items: {
            getByLibraryAndKey: (libraryID: number, key: string) => attachment(libraryID, key),
            getByLibraryAndKeyAsync: async (libraryID: number, key: string) => attachment(libraryID, key),
        },
        Attachments: {
            LINK_MODE_LINKED_URL: 3,
            importEmbeddedImage: vi.fn(async ({ blob, parentItemID }: { blob: Blob; parentItemID: number }) => {
                expect(parentItemID).toBe(11);
                const key = `IMAGE00${images.size + 1}`;
                images.set(key, blob);
                return { key, eraseTx: async () => { images.delete(key); } };
            }),
        },
        Beaver: {
            ...previousZotero.Beaver,
            libraryScopeInitialized: true,
            searchableLibraryIds: [1],
            exporter: {
                renderNoteMarkdown: (content: string, options: { directions?: string } = {}) => renderNoteMarkdown(
                    { codeRanges, renderNoteMarkdownHtml }, content, options.directions ? { all: false } : undefined,
                ),
            },
        },
    };
    renderFigure.mockResolvedValue({ src: 'data:image/png;base64,AA', width: 1200, height: 800, page: { width: 600, height: 1000 } });
    rasterize.mockImplementation(async () => ({
        convertToBlob: async ({ type }: { type: string }) => ({ type, size: encodedSizes[type] }),
    }));
});
afterEach(() => {
    vi.restoreAllMocks();
    (globalThis as any).Zotero = previousZotero;
});

describe('a figure in a new note', () => {
    it('is an image and a caption that cites its page', async () => {
        const result = await apply(`Before.\n\n${TAG}\n\nAfter.`);
        // 300 points at 1.25 of the print size.
        expect(body()).toMatch(new RegExp(
            '^<h1>Summary</h1><p>Before.</p>'
            + '<p><img alt="Figure 2" width="500" height="333" data-attachment-key="IMAGE001"></p>'
            + '<p><strong>Figure 2.</strong> Yield by site. <span class="citation" data-citation="[^"]+">\\(u-ABCD2345, p. 4\\)</span></p>'
            + '<p>After.</p>$',
        ));
        expect(result).not.toHaveProperty('warning');
        expect(result).not.toHaveProperty('missing_figures');
        expect([...images.keys()]).toEqual(['IMAGE001']);
        // Before the image exists the note does not name one.
        expect(saved).toHaveLength(2);
        expect(saved[0]).toContain('Yield by site.');
        expect(saved[0]).not.toMatch(/<img|BEAVERNOTEFIGURE/);
    });

    it('has its marks drawn in, with their margins', async () => {
        await apply(TAG, [marked]);
        const [src, width, height] = rasterize.mock.lastCall!;
        const svg = decodeURIComponent(src);
        expect(svg).toContain('<image href="data:image/png;base64,AA"');
        expect(svg).toContain('stroke="#d62246"');
        expect([width, height]).toEqual([1200, 667]);
        expect(body()).toContain('width="600" height="333"');
    });

    it('takes the caption as plain text, whatever it contains', async () => {
        const caption = 'Fig. 2. a < b & **c** $x$ `<citation id="u-X"/>` \\(y\\) <img src=x>\n\n# d é';
        await apply(TAG, [{ ...figure, caption }]);
        const text = new DOMParser().parseFromString(body(), 'text/html');
        expect(text.querySelectorAll('p')[1].textContent).toBe(
            'Figure 2. a < b & **c** $x$ `<citation id="u-X"/>` \\(y\\) <img src=x> # d é (u-ABCD2345, p. 4)',
        );
        expect(text.querySelectorAll('img')).toHaveLength(1);
        expect(text.querySelectorAll('.citation')).toHaveLength(1);
    });

    it('gets an image of its own each time it is placed', async () => {
        await apply(`${TAG}\n\nand\n\n${TAG}`);
        expect(body()).toContain('data-attachment-key="IMAGE001"');
        expect(body()).toContain('data-attachment-key="IMAGE002"');
        expect(renderFigure).toHaveBeenCalledTimes(1);
    });

    it('splits a sentence that holds the tag', async () => {
        await apply(`See ${TAG} here.`);
        expect(body()).toMatch(/<p>See<\/p><p><img [^>]+><\/p><p><strong>.+<\/p><p>here.<\/p>$/);
    });

    it('is dropped when the action does not carry it, or in a table row', async () => {
        await apply(`A ${TAG} b.\n\n| x |\n|---|\n| ${TAG} |`, []);
        expect(body()).not.toMatch(/fig-|<img/);
        await apply(`| x |\n|---|\n| c ${TAG} |`);
        expect(body()).toContain('<td>c');
        expect(body()).not.toMatch(/fig-|<img/);
        expect(saved).toHaveLength(2);
    });

    it('is stored as JPEG when a PNG gets large', async () => {
        encodedSizes = { 'image/png': 900_000, 'image/jpeg': 200_000 };
        await apply(TAG);
        expect(images.get('IMAGE001')!.type).toBe('image/jpeg');
    });
});

describe('a figure that cannot be stored', () => {
    const expectCaptionOnly = () => {
        expect(body()).toContain('<strong>Figure 2.</strong> Yield by site. <span class="citation"');
        expect(body()).not.toMatch(/<img|BEAVERNOTEFIGURE/);
        expect(images.size).toBe(0);
    };

    it.each([
        ['missing', 'Figure 2 could not be saved in the note because its PDF is not available on this computer.'],
        ['changed', 'Figure 2 could not be saved in the note because its PDF has changed since the figure was captured.'],
    ])('keeps its caption when the PDF is %s', async (reason, warning) => {
        renderFigure.mockResolvedValue(reason);
        expect((await apply(TAG)).warning).toBe(warning);
        expectCaptionOnly();
        expect(saved).toHaveLength(1);
    });

    it('keeps its caption when rendering fails, and adds to a warning there is', async () => {
        renderFigure.mockRejectedValue(new Error('excluded'));
        const result = await applyCreateNote(
            { title: 'Summary', content: TAG, library_id: 1, figures: [figure], warning: 'Moved.' },
            unboundedExecutionContext(), undefined, { readBack: false },
        );
        expect(result.warning).toBe('Moved. Figure 2 could not be saved in the note.');
        expect(result.missing_figures).toEqual(['Figure 2 could not be saved in the note.']);
        expectCaptionOnly();
    });

    it('does not hold up the note when rendering hangs', async () => {
        renderFigure.mockReturnValue(new Promise(() => {}));
        const ctx = { ...unboundedExecutionContext(), timeoutSeconds: 0.2 };
        expect((await apply(TAG, [figure], ctx)).warning).toContain('because rendering it took too long.');
        expectCaptionOnly();
    });

    it('writes no note when the action is aborted meanwhile', async () => {
        const controller = new AbortController();
        renderFigure.mockImplementation(() => { controller.abort(); return new Promise(() => {}); });
        await expect(apply(TAG, [figure], { ...unboundedExecutionContext(), signal: controller.signal })).rejects.toBeInstanceOf(TimeoutError);
        expect(saved).toEqual([]);
    });

    it('is not rendered for a library that takes no files', async () => {
        (globalThis as any).Zotero.Libraries.get = () => ({ libraryID: 1, editable: true, filesEditable: false });
        expect((await apply(TAG)).warning).toContain('because files cannot be added to its library.');
        expect(renderFigure).not.toHaveBeenCalled();
        expectCaptionOnly();
    });

    it('leaves neither image nor reference when storing one of several fails', async () => {
        const store = (globalThis as any).Zotero.Attachments.importEmbeddedImage;
        const first = store.getMockImplementation();
        store.mockImplementationOnce(first).mockRejectedValueOnce(new Error('disk full'));
        const other = { ...figure, figure_id: 'fig-B', label: 'Figure 3', caption: null };
        const { warning } = await apply(`${TAG}\n\n<figure id="fig-B"/>`, [figure, other]);
        expect(warning).toBe('Figure 2 could not be saved in the note. Figure 3 could not be saved in the note.');
        expectCaptionOnly();
    });

    it('does not fail the saved note when recovering from that fails too', async () => {
        (globalThis as any).Zotero.Attachments.importEmbeddedImage = async () => ({
            key: 'IMAGE001', eraseTx: async () => { throw new Error('locked'); },
        });
        vi.spyOn(Note.prototype, 'saveTx').mockImplementationOnce(async function (this: Note) { saved.push(this.html); })
            .mockRejectedValueOnce(new Error('locked'));
        vi.spyOn(Note.prototype, 'reload').mockRejectedValueOnce(new Error('locked'));
        const result = await apply(TAG);
        expect(result).toMatchObject({ zotero_key: 'NOTEKEY1', missing_figures: ['Figure 2 could not be saved in the note.'] });
        expectCaptionOnly();
    });

    it('names its source in words when the source cannot be cited', async () => {
        await apply(TAG, [{ ...figure, zotero_key: 'NOTFOUND' }]);
        expect(body()).toContain('Yield by site. (Lee &amp; Kim 2020, p. 4)</p>');
        expect(images.size).toBe(1);
    });
});

describe('the page that the caption cites', () => {
    const locators = () => Array.from(body().matchAll(/data-citation="([^"]+)"/g), ([, data]) => (
        JSON.parse(decodeURIComponent(data)).citationItems[0].locator
    ));
    let standIn: any;
    beforeEach(async () => {
        const actual = await vi.importActual<typeof import('../../../src/utils/noteCitationExpand')>('../../../src/utils/noteCitationExpand');
        standIn = vi.mocked(expandNoteCitationTags).getMockImplementation();
        vi.mocked(expandNoteCitationTags).mockImplementation(actual.expandNoteCitationTags);
        (globalThis as any).Zotero.URI = { getURIItemLibraryKey: (uri: string) => ({ libraryID: 1, key: uri.split('/').at(-1) }) };
        (globalThis as any).Zotero.Utilities = { ...previousZotero.Utilities, Item: { itemToCSLJSON: () => ({ title: 'Yield' }) } };
    });
    afterEach(() => { vi.mocked(expandNoteCitationTags).mockImplementation(standIn); });

    it('is the printed one the figure came with, which other citations of the PDF do not see', async () => {
        const printed = { ...figure, page_number: 37, page_label: '35' };
        await apply(`Text <citation id="u-ABCD2345" loc="page19"/>.\n\n${TAG}`, [printed]);
        expect(locators()).toEqual(['19', '35']);
        // Only the authored citation looks for labels.
        expect(vi.mocked(preloadPageLabelsForNewCitations).mock.calls).toEqual([['<citation id="u-ABCD2345" loc="page19"/>']]);
    });

    it('is the physical one when the figure has no label, and its item is in the cache of the note', async () => {
        await apply(TAG, [{ ...figure, page_number: 37 }]);
        expect(locators()).toEqual(['37']);
        expect(preloadPageLabelsForNewCitations).not.toHaveBeenCalled();
        const [, cache] = /data-citation-items="([^"]+)"/.exec(saved.at(-1)!)!;
        expect(JSON.parse(decodeURIComponent(cache))).toEqual([
            { uris: ['http://zotero.org/users/1/items/ABCD2345'], itemData: { title: 'Yield' } },
        ]);
    });
});

it('is stored from a proposal alone, without the chat', async () => {
    await executeCreateNoteAction({
        id: 'a', run_id: 'r', action_type: 'create_note', status: 'pending',
        proposed_data: { title: 'Summary', content: TAG, library_id: 1, library_ref: 'u', parent_key: null, collection_keys: [], figures: [figure] },
    } as any, 'r', {} as any);
    expect(body()).toContain('data-attachment-key="IMAGE001"');
});

it('survives a read, an edit of the text around it and an export', async () => {
    await apply(`Before.\n\n${TAG}`);
    const html = saved.at(-1)!;
    const { simplified, metadata } = simplifyNoteHtml(html, 1);
    const [image] = /<image id="i_IMAGE001" attachment="IMAGE001" \/>/.exec(simplified)!;
    expect(expandToRawHtml(`<p>${image}</p>`, metadata, 'new'))
        .toBe('<p><img alt="Figure 2" width="500" height="333" data-attachment-key="IMAGE001"></p>');

    const doc = parseNoteDoc(readNoteForExport(html).doc);
    expect(doc.images).toEqual({ 'image-1': { kind: 'attachment', key: 'IMAGE001' } });
    const [, picture, caption] = doc.sections[0].children as any[];
    expect(picture.children).toMatchObject([{ type: 'image', alt: 'Figure 2', width: 500, height: 333 }]);
    expect(caption.children.map((node: any) => node.type)).toEqual(['strong', 'text', 'citation']);
});

it('limits the size to the text width of a page and the height of a pane', () => {
    expect(noteImageSize(100, 0.5)).toEqual({ width: 167, height: 83 });
    expect(noteImageSize(600, 0.5)).toEqual({ width: 624, height: 312 });
    expect(noteImageSize(300, 4)).toEqual({ width: 200, height: 800 });
    expect(noteImageSize(null, 1)).toEqual({ width: 624, height: 624 });
});
