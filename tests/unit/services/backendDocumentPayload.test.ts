import { describe, expect, it } from 'vitest';
import { toBackendDocumentPayload } from '../../../src/services/documentExtraction/backendDocumentPayload';

function domDocument(contentKind: 'epub' | 'snapshot') {
    return {
        content_kind: contentKind,
        schemaVersion: '2',
        sectionCount: 1,
        sections: [{ index: 0, rawHref: 'a.xhtml', items: [{ id: 'p1', text: 'Body.' }] }],
        citationIndex: { p1: { id: 'p1', kind: 'item', sectionIndex: 0, itemId: 'p1' } },
        diagnostics: { extractedTextChars: 5, sourceTextChars: 5, textCoverage: 1 },
    } as any;
}

describe('toBackendDocumentPayload', () => {
    it.each(['epub', 'snapshot'] as const)('drops the citation index from %s documents', (contentKind) => {
        const document = domDocument(contentKind);

        const payload = toBackendDocumentPayload(document) as any;

        expect(payload).not.toHaveProperty('citationIndex');
        expect(payload.sections).toBe(document.sections);
        expect(payload.content_kind).toBe(contentKind);
        expect(payload.schemaVersion).toBe(document.schemaVersion);
        // The cached source document is not modified.
        expect(document).toHaveProperty('citationIndex');
    });

    it('keeps the level and role of PDF headings in the compact form, and that levels are missing', () => {
        const heading = { kind: 'section_header', pageIndex: 0, bbox: [0, 0, 10, 10] };
        const document = {
            content_kind: 'pdf', mode: 'structured', schemaVersion: '6',
            document: {
                pageCount: 1, bboxOrigin: 'top-left', bboxPrecision: 1, headingLevelsMissing: true,
                pages: [{ index: 0, width: 10, height: 10, viewBox: [0, 0, 10, 10], rotation: 0, items: [
                    { ...heading, id: 'heading1.1', order: 0, text: '## A Title', level: 1, role: 'title' },
                    { ...heading, id: 'heading1.2', order: 1, text: '## Methods', level: 2 },
                ] }],
            },
        } as any;

        const payload = toBackendDocumentPayload(document, { compact: true }) as any;

        expect(payload.document.headingLevelsMissing).toBe(true);
        expect(payload.document.pages[0].items[0]).toMatchObject({ level: 1, role: 'title' });
        expect(payload.document.pages[0].items[1]).toMatchObject({ level: 2 });
        expect(payload.document.pages[0].items[1]).not.toHaveProperty('role');
    });

    it('passes PDF, markdown and text documents through unchanged when compact is not requested', () => {
        const structured = {
            content_kind: 'pdf', mode: 'structured', schemaVersion: '4',
            document: { pageCount: 1, bboxOrigin: 'top-left', bboxPrecision: 1, pages: [] },
        } as any;
        const markdown = { content_kind: 'pdf', mode: 'markdown', schemaVersion: '4', document: { pageCount: 1, pages: [] } } as any;
        const text = { content_kind: 'text', mode: 'text', schemaVersion: '1', document: { lineCount: 0, lines: [] } } as any;

        expect(toBackendDocumentPayload(structured)).toBe(structured);
        expect(toBackendDocumentPayload(markdown)).toBe(markdown);
        expect(toBackendDocumentPayload(text)).toBe(text);
    });

    it('compacts structured PDF payloads losslessly without mutating the source', () => {
        const source = {
            content_kind: 'pdf',
            mode: 'structured',
            schemaVersion: '4',
            diagnostics: { elapsedMs: 120 },
            debug: { spans: [1, 2, 3] },
            document: {
                pageCount: 1,
                bboxOrigin: 'top-left',
                bboxPrecision: 1,
                citationIndex: { s1: { page: 0 } },
                pages: [
                    {
                        index: 0,
                        label: 'i',
                        width: 612,
                        height: 792,
                        viewBox: [0, 0, 612, 792],
                        rotation: 0,
                        items: [
                            {
                                id: 'p1',
                                kind: 'text',
                                pageIndex: 0,
                                order: 0,
                                bbox: [10, 20, 300, 60],
                                text: 'First sentence. Second sentence.',
                                sentences: [
                                    { id: 's1', order: 0, text: 'First sentence.', bboxes: [[10, 20, 200, 40]] },
                                    { id: 's2', order: 1, text: 'Second sentence.', bboxes: [[10, 42, 300, 60]], joinWithNext: true },
                                ],
                            },
                            {
                                // Custom text (differs from joined sentences) and custom bbox (wider than sentences)
                                // and non-sequential order must all be preserved.
                                id: 'p2',
                                kind: 'text',
                                pageIndex: 0,
                                order: 5,
                                bbox: [0, 0, 400, 100],
                                text: 'Custom joined text',
                                sentences: [
                                    { id: 's3', order: 2, text: 'Different.', bboxes: [[20, 20, 100, 40]] },
                                ],
                            },
                            {
                                id: 't1',
                                kind: 'table',
                                pageIndex: 0,
                                order: 2,
                                bbox: [10, 100, 500, 200],
                                text: 'Row 1\nRow 2',
                                sentences: [
                                    { id: 's4', order: 0, text: 'Row 1', bboxes: [[10, 100, 500, 150]] },
                                    { id: 's5', order: 1, text: 'Row 2', bboxes: [[10, 150, 500, 200]] },
                                ],
                            },
                        ],
                    },
                ],
            },
        } as any;

        const compact = toBackendDocumentPayload(source, { compact: true }) as any;

        expect(compact.schemaVersion).toBe(source.schemaVersion);
        expect(compact).not.toHaveProperty('diagnostics');
        expect(compact).not.toHaveProperty('debug');
        expect(compact.document).not.toHaveProperty('citationIndex');

        const page = compact.document.pages[0];
        expect(page).not.toHaveProperty('viewBox');
        expect(page).not.toHaveProperty('rotation');
        expect(page.label).toBe('i');

        // p1: derivable text, bbox, pageIndex, sequential order all stripped; joinWithNext preserved
        expect(page.items[0]).toEqual({
            id: 'p1',
            kind: 'text',
            sentences: [
                { id: 's1', text: 'First sentence.', bboxes: [[10, 20, 200, 40]] },
                { id: 's2', text: 'Second sentence.', bboxes: [[10, 42, 300, 60]], joinWithNext: true },
            ],
        });

        // p2: non-derivable text, bbox, and non-sequential order preserved
        expect(page.items[1]).toEqual({
            id: 'p2',
            kind: 'text',
            order: 5,
            bbox: [0, 0, 400, 100],
            text: 'Custom joined text',
            sentences: [
                { id: 's3', order: 2, text: 'Different.', bboxes: [[20, 20, 100, 40]] },
            ],
        });

        // t1: table joins sentences with newline, so duplicate text & bbox stripped
        expect(page.items[2]).not.toHaveProperty('text');
        expect(page.items[2]).not.toHaveProperty('bbox');

        // Source was not mutated
        expect(source).toHaveProperty('diagnostics');
        expect(source.document.pages[0].items[0].text).toBe('First sentence. Second sentence.');
    });

    it('preserves non-default viewBox and rotation on cropped/rotated PDF pages', () => {
        const source = {
            content_kind: 'pdf',
            mode: 'structured',
            schemaVersion: '4',
            document: {
                pageCount: 1,
                bboxOrigin: 'top-left',
                bboxPrecision: 1,
                pages: [
                    {
                        index: 0,
                        width: 500,
                        height: 700,
                        viewBox: [12, 24, 512, 724],
                        rotation: 90,
                        items: [],
                    },
                ],
            },
        } as any;

        const compact = toBackendDocumentPayload(source, { compact: true }) as any;
        expect(compact.document.pages[0].viewBox).toEqual([12, 24, 512, 724]);
        expect(compact.document.pages[0].rotation).toBe(90);
    });

    it('compacts EPUB and snapshot DOM payloads when compact is true', () => {
        const doc = {
            content_kind: 'epub',
            schemaVersion: '2',
            sectionCount: 1,
            sections: [
                {
                    index: 0,
                    rawHref: 'ch1.xhtml',
                    items: [
                        {
                            id: 'p1',
                            kind: 'text',
                            sectionIndex: 0,
                            order: 0,
                            text: 'Alpha. Beta.',
                            sentences: [
                                { id: 's1', text: 'Alpha.' },
                                { id: 's2', text: 'Beta.' },
                            ],
                        },
                    ],
                },
            ],
            citationIndex: { p1: { id: 'p1' } },
            diagnostics: { textCoverage: 1 },
        } as any;

        const compact = toBackendDocumentPayload(doc, { compact: true }) as any;
        expect(compact.schemaVersion).toBe(doc.schemaVersion);
        expect(compact).not.toHaveProperty('citationIndex');
        expect(compact).not.toHaveProperty('diagnostics');
        expect(compact.sections[0].items[0]).toEqual({
            id: 'p1',
            kind: 'text',
            sentences: [
                { id: 's1', text: 'Alpha.' },
                { id: 's2', text: 'Beta.' },
            ],
        });
        expect(doc.sections[0].items[0].text).toBe('Alpha. Beta.');
    });
});
