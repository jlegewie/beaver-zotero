import React from 'react';
import { createStore, Provider } from 'jotai';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    figureCaptionText,
    figureExportMarkdown,
    figureMarks,
    linkedMarks,
    parseFigureHref,
    replaceFigureReferences,
    showsSameFigure,
    hiddenMarksAtom,
    toggleMarksAtom,
} from '@beaver/agent-core/run-state/figures';
import { threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { isToolResultView, type FigureMarks, type FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { getToolCallLabel } from '@beaver/agent-core/run-state/toolLabels';
import JSZip from 'jszip';
import { buildResponseBlocks } from '@beaver/agent-export/source/buildSource';
import { parseExportSource } from '@beaver/agent-export/parse/parseExportDoc';
import { renderNoteMarkdownHtml } from '@beaver/agent-export/render/noteHtml';
import { writeDocx } from '@beaver/agent-export/docx/writeDocx';
import { writeHtml } from '@beaver/agent-export/html/writeHtml';
import { writeLatex } from '@beaver/agent-export/latex/writeLatex';
import { writeMarkdown } from '@beaver/agent-export/markdown/writeMarkdown';
import type { FormattedCitations } from '@beaver/agent-export/types';
import { drawFigure, markedSize, svgMarkup } from '@beaver/agent-core/run-state/figureDrawing';
import MarkedFigure from '@beaver/agent-ui/chat/MarkedFigure';
import MarkdownRenderer from '../../../react/components/messages/MarkdownRenderer';

const figure: FigureView = {
    view_type: 'figure',
    figure_id: 'fig-7K2PQ',
    label: 'Figure 2',
    caption: 'Fig. 2. Yield by site.',
    library_id: 1,
    zotero_key: 'ABCD2345',
    library_ref: 'u',
    display_name: 'Lee & Kim 2020',
    page_number: 4,
    page_label: '112',
    box: { left: 0.1, top: 0.1, right: 0.9, bottom: 0.5 },
    width: 600,
    height: 400,
};

const run = (id: string, text: string, view?: FigureView) => ({
    id,
    status: 'completed',
    user_prompt: { content: 'q' },
    model_messages: [
        ...(view ? [
            { kind: 'response', parts: [{ part_kind: 'tool-call', tool_name: 'capture_figure', tool_call_id: `${id}-c`, args: { figure: 'Fig. 2' } }] },
            { kind: 'request', parts: [{ part_kind: 'tool-return', tool_name: 'capture_figure', tool_call_id: `${id}-c`, content: '', metadata: { view } }] },
        ] : []),
        { kind: 'response', parts: [{ part_kind: 'text', content: text }] },
    ],
}) as any;

const renderAnswer = (content: string, runs: any[]) => {
    const store = createStore();
    store.set(threadRunsAtom, runs);
    return renderToStaticMarkup(
        React.createElement(Provider, { store }, React.createElement(MarkdownRenderer, { content })),
    );
};

afterEach(() => vi.restoreAllMocks());

describe('figure references', () => {
    it.each([
        ['<figure id="fig-7K2PQ"/>'],
        ["<figure id='fig-7K2PQ'></figure>"],
        ['`<figure id="fig-7K2PQ" />`'],
        ['<figure id="fig-7K2PQ">'],
        ['![Figure 2](fig-7K2PQ)'],
    ])('reads %s', (tag) => {
        expect(replaceFigureReferences(`a ${tag} b`, (id) => `[${id}]`)).toBe('a [fig-7K2PQ] b');
    });

    it('leaves other images and tags alone', () => {
        const text = '![x](https://example.org/fig-1.png) <figure id="other"/>';
        expect(replaceFigureReferences(text, () => 'X')).toBe(text);
    });

    it.each([
        ['Fig. 2. Yield by site.', 'Yield by site.'],
        ['FIGURE 2 | Yield', 'Yield'],
        ['Figure 21. Other', 'Figure 21. Other'],
        [null, ''],
    ])('drops the label from the caption %s', (caption, expected) => {
        expect(figureCaptionText({ ...figure, caption })).toBe(expected);
    });

    it('rejects a view without an area', () => {
        expect(isToolResultView(figure)).toBe(true);
        expect(isToolResultView({ ...figure, box: { left: 0.5, top: 0, right: 0.5, bottom: 1 } })).toBe(false);
    });
});

describe('links to figures', () => {
    it.each([
        ['fig-7K2PQ', { figureId: 'fig-7K2PQ', mark: null }],
        ['fig-7K2PQ#', { figureId: 'fig-7K2PQ', mark: null }],
        ['fig-7K2PQ#12', { figureId: 'fig-7K2PQ', mark: 12 }],
        ['fig-7K2PQ#a', { figureId: 'fig-7K2PQ', mark: NaN }],
        ['fig-1.png', null],
        ['https://example.org/fig-7K2PQ#1', null],
        ['#fig-7K2PQ', null],
        [undefined, null],
    ])('reads %s', (href, target) => {
        expect(parseFigureHref(href)).toEqual(target);
    });

    it('names no mark that was stored without a number', () => {
        const item = { kind: 'arrow', target: 'x', color: 'red', end: { x: 0, y: 0 } } as const;
        const marks: FigureMarks = { frame: { left: 0, top: 0, right: 1, bottom: 1 }, font_size: 0.02, items: [item, { ...item, number: 1 }] };
        expect(linkedMarks({ ...figure, marks }, 1)).toEqual([marks.items[1]]);
        expect(linkedMarks({ ...figure, marks }, NaN)).toEqual([]);
        expect(linkedMarks(figure, 1)).toEqual([]);
    });
});

describe('figures in answers', () => {
    it('shows a figure captured in an earlier run with caption and source', () => {
        const html = renderAnswer('Look:\n\n<figure id="fig-7K2PQ"/>\n\nDone.', [run('r1', 'x', figure), run('r2', 'y')]);
        expect(html).toContain('role="figure"');
        expect(html).toContain('Yield by site.');
        expect(html).toContain('Lee &amp; Kim 2020, p. 112');
        expect(html).toContain('Done.');
    });

    it('shows nothing for an unknown id or a tag that is still arriving', () => {
        expect(renderAnswer('A <figure id="fig-AAAAA"/> B', [run('r1', 'x', figure)])).not.toContain('figure');
        expect(renderAnswer('A <figure id="fig-7K', [run('r1', 'x', figure)])).not.toContain('fig-');
    });
});

describe('marks on a figure', () => {
    const marks: FigureMarks = {
        // A margin of a quarter of the figure on the right.
        frame: { left: 0.1, top: 0.1, right: 1.1, bottom: 0.5 },
        font_size: 0.02,
        items: [
            {
                kind: 'rectangle', target: 'the bar for 2020', color: 'red', box: { left: 0.3, top: 0.2, right: 0.4, bottom: 0.4 },
                lines: ['Peak < 2021'], label_box: { left: 0.92, top: 0.2, right: 1.08, bottom: 0.25 },
                start: { x: 0.92, y: 0.22 }, end: { x: 0.4, y: 0.22 },
            },
            { kind: 'arrow', target: 'the last point', color: 'red', start: { x: 0.6, y: 0.2 }, end: { x: 0.7, y: 0.3 } },
        ],
    };
    const marked: FigureView = { ...figure, marks };
    const draw = (showMarks: boolean) => renderToStaticMarkup(
        React.createElement(MarkedFigure, { figure: marked, marks, src: 'data:image/png;base64,AA', showMarks, alt: 'Figure 2.' }),
    );

    it('keeps the scale of the figure and adds the margin to its size', () => {
        // 600 px show 0.8 of the page, so the page is 750 px wide.
        expect(markedSize(marked, marks).width).toBeCloseTo(750);
        expect(markedSize(marked, marks).height).toBeCloseTo(400);
    });

    it('draws outline, arrow and label at their place on the page', () => {
        const html = draw(true);
        expect(html).toContain('<image href="data:image/png;base64,AA" x="75"');
        expect(html).toContain('Peak &lt; 2021');
        expect(html).toContain('<polygon points="525,300 ');
        expect(html).toContain('aria-label="Figure 2. Marked: the bar for 2020; the last point."');
    });

    it('writes the markup of the drawing that the chat shows', () => {
        const all: FigureMarks = {
            ...marks,
            items: [
                ...marks.items,
                { kind: 'highlight', target: 'a row', color: 'yellow', box: { left: 0.2, top: 0.3, right: 0.8, bottom: 0.35 } },
                { kind: 'ellipse', target: 'a point', color: 'blue', box: { left: 0.2, top: 0.4, right: 0.3, bottom: 0.45 } },
            ],
        };
        const src = 'data:image/png;base64,AA';
        const shown = renderToStaticMarkup(React.createElement(MarkedFigure, { figure: { ...figure, marks: all }, marks: all, src, showMarks: true, alt: '' }));
        const parsed = (markup: string) => markup
            .replace(/ (?:class|role|aria-label)="[^"]*"/g, '')
            .replace(/&(?:#60|lt);/g, '<').replace(/&(?:#34|quot);/g, '"');
        expect(parsed(svgMarkup(drawFigure({ ...figure, marks: all }, all, src)))).toBe(parsed(shown));
    });

    it('leaves the figure where it is when the marks are hidden', () => {
        const viewBox = /viewBox="[^"]+"/;
        const html = draw(false);
        expect(html).not.toMatch(/<(rect|polygon|text|line)/);
        expect(html.match(viewBox)?.[0]).toBe(draw(true).match(viewBox)?.[0]);
        expect(html).toContain('aria-label="Figure 2."');
    });

    it.each([
        ['none', null],
        ['an empty list', { ...marks, items: [] }],
        ['an area without a size', { ...marks, frame: { left: 1, top: 0, right: 1, bottom: 1 } }],
        ['no label size', { ...marks, font_size: 0 }],
    ])('shows the plain figure for %s', (_, unusable) => {
        expect(figureMarks({ ...figure, marks: unusable as FigureMarks | null })).toBeNull();
    });

    it('hides and shows the marks of one figure', () => {
        const store = createStore();
        store.set(toggleMarksAtom, 'fig-A');
        store.set(toggleMarksAtom, 'fig-B');
        store.set(toggleMarksAtom, 'fig-A');
        expect([...store.get(hiddenMarksAtom)]).toEqual(['fig-B']);
    });
});

describe('figures outside the chat', () => {
    it('links to the page of the PDF in exports, also for an earlier run', () => {
        const link = '[Figure 2 (Lee & Kim 2020, p. 112)](zotero://open-pdf/library/items/ABCD2345?page=4)';
        expect(buildResponseBlocks([run('r1', 'See <figure id="fig-7K2PQ"/>', figure)], { content: 'final' }))
            .toEqual([{ type: 'markdown', markdown: `See ${link}` }]);
        expect(buildResponseBlocks([run('r2', '<figure id="fig-7K2PQ"/>')], { figures: new Map([['fig-7K2PQ', figure]]) }))
            .toEqual([{ type: 'markdown', markdown: link }]);
        expect(figureExportMarkdown({ ...figure, library_ref: 'g12' })).toContain('zotero://open-pdf/groups/12/items/');
        expect(figureExportMarkdown({ ...figure, library_ref: null })).toBe('Figure 2 (Lee & Kim 2020, p. 112)');
    });

    it('writes links to figures as their text in every file format', async () => {
        const markdown = 'See [the *peak*](fig-7K2PQ#1 "t"), [Figure 2](fig-7K2PQ), [a ref][r] and <a href="fig-7K2PQ#1">raw</a>.\n\n'
            + '| A |\n|---|\n| [cell](fig-7K2PQ#2) |\n\n[r]: fig-7K2PQ#2';
        const doc = parseExportSource({ title: 'T', blocks: [{ type: 'markdown', markdown }] });
        const citations: FormattedCitations = {
            styleId: 's', locale: 'en-US', styleClass: 'in-text', clusters: [], bibliography: null, documentData: null,
        };
        const options = { linkItems: true, bibliographyTitle: 'References', notesTitle: 'Notes' };
        const docx = await writeDocx({ doc, citations, options: { ...options, liveCitations: false } });
        const zip = await JSZip.loadAsync(docx.bytes);
        const written = [
            writeMarkdown({ doc, citations, options: { ...options, frontMatter: null } }).markdown,
            writeHtml({ doc, citations, options }).html,
            writeLatex({
                doc, citations, keys: {},
                options: { ...options, citationPackage: 'biblatex', standalone: false, bibFileName: 'r.bib', date: '' },
            }).tex,
            (await Promise.all(Object.values(zip.files).filter((file) => !file.dir).map((file) => file.async('string')))).join('\n'),
        ];
        for (const text of written) {
            expect(text).not.toContain('fig-');
            for (const label of ['peak', 'Figure 2', 'a ref', 'raw', 'cell']) expect(text).toContain(label);
        }
    });

    it('writes links to figures as their text in notes', () => {
        const markdown = 'See [the *peak*](fig-7K2PQ#1) and <a href="fig-7K2PQ">Figure 2</a>, not [this](https://example.org/).';
        for (const options of [{}, { textDirection: { all: true } }]) {
            const html = renderNoteMarkdownHtml(markdown, (text) => text, options);
            expect(html).toContain('See the <em>peak</em> and Figure 2, not <a href="https://example.org/">this</a>.');
        }
    });

    it('labels the tool call', () => {
        const part = { tool_name: 'capture_figure', args: { figure: 'Fig. 2' }, tool_call_id: 'c' } as any;
        expect(getToolCallLabel(part, 'completed', { view: figure } as any)).toContain('Figure 2');
    });
});

describe('showsSameFigure', () => {
    const SIDE = 160;
    /** A dark block at `left` on white paper, as RGBA pixels and as the captured fingerprint. */
    const pixels = (left: number) => {
        const data = new Uint8ClampedArray(SIDE * SIDE * 4).fill(255);
        for (let y = 40; y < 80; y++) {
            for (let x = left; x < left + 60; x++) data.fill(0, (y * SIDE + x) * 4, (y * SIDE + x) * 4 + 3);
        }
        return data;
    };
    const fingerprint = Array.from({ length: 256 }, (_, cell) => {
        const [row, column] = [Math.floor(cell / 16), cell % 16];
        return row >= 4 && row < 8 && column >= 2 && column < 8 ? 'f' : '0';
    }).join('');

    it('accepts the captured figure and rejects one that moved', () => {
        expect(showsSameFigure(fingerprint, pixels(20), SIDE, SIDE)).toBe(true);
        expect(showsSameFigure(fingerprint, pixels(60), SIDE, SIDE)).toBe(false);
        expect(showsSameFigure(fingerprint, new Uint8ClampedArray(SIDE * SIDE * 4).fill(255), SIDE, SIDE)).toBe(false);
    });

    it('does not judge a fingerprint it cannot read', () => {
        expect(showsSameFigure('abc', pixels(60), SIDE, SIDE)).toBe(true);
    });
});
