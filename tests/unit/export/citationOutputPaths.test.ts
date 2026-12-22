/**
 * Citations in every way an answer leaves the chat as a document: run history
 * → export blocks → citation snapshot → formatted citations → each writer
 * (Markdown, which Copy also uses; HTML, which PDF prints; Word; LaTeX).
 * Covers each citation kind and answers stored with citation marker characters.
 */

import JSZip from 'jszip';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/libraryIdentity', () => ({ resolveLibraryRef: vi.fn(() => 1) }));
vi.mock('../../../src/utils/zoteroItemHelpers', () => ({ getBestPDFAttachmentAsync: vi.fn(async () => null) }));

import { formatExportCitations } from '../../../src/services/export/exportCitations';
import { parseExportSource } from '@beaver/agent-export/parse/parseExportDoc';
import { buildResponseBlocks, buildThreadBlocks } from '@beaver/agent-export/source/buildSource';
import { buildCitationSnapshot } from '@beaver/agent-export/source/citationSnapshot';
import { resolveCitationTarget } from '@beaver/agent-export/citations/citationTargets';
import { writeMarkdown } from '@beaver/agent-export/markdown/writeMarkdown';
import { writeHtml } from '@beaver/agent-export/html/writeHtml';
import { writeDocx } from '@beaver/agent-export/docx/writeDocx';
import { writeLatex } from '@beaver/agent-export/latex/writeLatex';
import { normalizeCitationTag, parseRawCitationAttributes, requestedCitationKey, type CitationRef } from '@beaver/agent-core/citations/citationGrammar';
import type { Citation } from '@beaver/agent-core/types/citations';
import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import type { CitationSnapshot, ExportSourceBlock, FormattedCitations } from '@beaver/agent-export/types';

const OPEN = '';
const SEP = '';
const CLOSE = '';
const PUA = /[-]/;

const WHO_URL = 'https://www.who.int/news-room/fact-sheets/detail/obesity-and-overweight';
const ARXIV_URL = 'https://arxiv.org/abs/2006.11239';

// -- Library -------------------------------------------------------------------

function libraryItem(id: number, key: string, kind: 'regular' | 'attachment' | 'annotation' | 'note', parentItemID: number | null = null) {
    return {
        id, key, parentItemID,
        isAttachment: () => kind === 'attachment',
        isAnnotation: () => kind === 'annotation',
        isNote: () => kind === 'note',
        isRegularItem: () => kind === 'regular',
        getNoteTitle: () => 'Reading notes',
        loadAllData: vi.fn(async () => {}),
    };
}

const ITEMS = [
    libraryItem(1, 'TURNEY21', 'regular'),
    libraryItem(3, 'ATTACHMT', 'attachment', 1),
    libraryItem(4, 'ANNOTATN', 'annotation', 3),
    libraryItem(2, 'NOTEITEM', 'note'),
];

/** What the citation processor shows for each work. */
const LABELS: Record<string, string> = { 1: 'Turney 2021', 'beaver-external-W1': 'Ho et al. 2020', 'beaver-external-pmid_123': 'Jackson et al. 2019' };

const service = {
    resolveStyle: vi.fn(() => ({ style: { class: 'in-text' }, locale: 'en-US' })),
    formatCitationSequence: vi.fn((request: any) => {
        const cited: string[] = [];
        for (const cluster of request.clusters) for (const item of cluster.items) if (!cited.includes(String(item.id))) cited.push(String(item.id));
        return {
            styleId: 'http://www.zotero.org/styles/chicago-author-date',
            locale: 'en-US',
            styleClass: 'in-text' as const,
            hasBibliography: true,
            clusters: request.clusters.map((cluster: any) => cluster.items.length
                ? { html: `(${cluster.items.map((item: any) => `${LABELS[String(item.id)]}${item.locator ? `, ${item.locator}` : ''}`).join('; ')})`, rtf: 'rtf' }
                : null),
            itemData: Object.fromEntries(cited.map(id => [id, { id, title: `Item ${id}` }])),
            bibliography: cited.length
                ? {
                    entries: cited.map(id => `<div class="csl-entry">Entry for ${LABELS[id]}. https://doi.org/10.1/${id}.</div>`),
                    layout: { indent: 720, firstLineIndent: -720, lineSpacing: 240, entrySpacing: 240, tabStops: [] },
                }
                : null,
        };
    }),
};

// -- Thread state ----------------------------------------------------------------

const REFERENCES: Record<string, ExternalReference> = {
    W1: {
        source: 'openalex', source_id: 'W1', title: 'Denoising Diffusion Probabilistic Models',
        authors: ['Jonathan Ho', 'Ajay Jain', 'Pieter Abbeel'], year: 2020,
        identifiers: { doi: '10.48550/arXiv.2006.11239' }, library_items: [],
    },
    'pmid:123': {
        source: 'pubmed', source_id: 'pmid:123', title: 'Police Stops Among At-Risk Youth',
        authors: ['Dylan B Jackson'], year: 2019, journal: { name: 'J Adolesc Health', volume: '65', pages: '627-632' },
        identifiers: { pmid: '123', doi: '10.1016/j.jadohealth.2019.05.027' }, library_items: [],
    },
    'web-AAAAAAAAAA': {
        source: 'exa', source_id: 'web-AAAAAAAAAA', title: 'Denoising Diffusion Probabilistic Models', url: ARXIV_URL,
        authors: ['arxiv.org'], identifiers: { arXivID: '2006.11239v2' },
        details: { kind: 'webpage', site: 'arxiv.org' }, library_items: [],
    },
    'web-BBBBBBBBBB': {
        source: 'exa', source_id: 'web-BBBBBBBBBB', title: 'Obesity and overweight', url: WHO_URL,
        publication_date: '2024-03-01', retrieved_at: '2026-11-20T10:00:00Z',
        details: { kind: 'webpage', site: 'who.int', site_name: 'World Health Organization' }, library_items: [],
    },
};

function refOf(tag: string): CitationRef {
    const attrs = /<citation\s+([^>]*?)\/?>/.exec(tag)![1];
    const normalized = normalizeCitationTag(parseRawCitationAttributes(attrs));
    if (!normalized.ok) throw new Error(`bad tag ${tag}`);
    return normalized.ref;
}

/** Citation metadata as the chat holds it, keyed by each tag's requested key. */
function citationsFor(entries: Array<[tag: string, metadata: Partial<Citation>]>): Record<string, Citation> {
    const byKey: Record<string, Citation> = {};
    for (const [tag, metadata] of entries) {
        const ref = refOf(tag);
        byKey[requestedCitationKey(ref)] = { citation_id: tag, requested_ref: ref, raw_tag: tag, ...metadata } as Citation;
    }
    return byKey;
}

const WHO_S3 = '<citation id="web-BBBBBBBBBB" loc="s3"/>';
const WHO_S4 = '<citation id="web-BBBBBBBBBB" loc="s4"/>';
const ARXIV = '<citation id="web-AAAAAAAAAA" loc="s1"/>';
const TABLE_CELL = '<citation id="u-TABLEKEY" loc="cell:u-PAPERAAA/design"/>';
const FILE = '<citation id="ext-FILE0001" loc="page2"/>';

const CITATIONS = citationsFor([
    [WHO_S3, { citation_type: 'external_reference', web_page: { url: WHO_URL, title: 'Obesity and overweight', site: 'who.int' } }],
    [WHO_S4, { citation_type: 'external_reference', web_page: { url: WHO_URL, title: 'Obesity and overweight', site: 'who.int' } }],
    [ARXIV, { citation_type: 'external_reference', web_page: { url: ARXIV_URL, title: 'Denoising Diffusion Probabilistic Models', site: 'arxiv.org' } }],
    [TABLE_CELL, { citation_type: 'table', display_name: 'Smith et al. 2021' }],
    [FILE, { display_name: 'interview.pdf' }],
]);

/** One answer citing every kind, stored with marker characters around and in its tags. */
const ANSWER = [
    `Police contact is linked to distress${OPEN}<citation id="u-TURNEY21"/>${CLOSE}, also in the PDF ${OPEN}citation id="u-ATTACHMT" loc="page5"/>`
        + ` and its highlight <citation id="u-ANNOTATN"/>.`,
    `Earlier work agrees <citation external_id="pmid:123"/>. Diffusion models came from ${ARXIV} <citation external_id="W1"/>.`,
    `One in eight adults is obese ${WHO_S3}${WHO_S4}.`,
    `Most studies are surveys ${TABLE_CELL}; see the interview ${FILE} and my notes <citation id="u-NOTEITEM"/>.`,
    `A garbled one: ${OPEN}cite${SEP}u-TURNEY21${CLOSE}.`,
].join('\n\n');

function run(parts: any[], prompt = 'Question') {
    return {
        id: 'run-1', user_id: 'u', thread_id: 't1', agent_name: 'beaver', status: 'completed',
        user_prompt: { content: prompt },
        model_messages: [{ kind: 'response', parts }],
    } as any;
}

async function format(blocks: ExportSourceBlock[]): Promise<{ doc: ReturnType<typeof parseExportSource>; citations: FormattedCitations; snapshot: CitationSnapshot }> {
    const snapshot = buildCitationSnapshot({
        blocks,
        citationsByKey: CITATIONS,
        externalReferences: REFERENCES,
        externalItemMapping: {},
    });
    const doc = parseExportSource({ title: 'Police stops', blocks });
    const { citations } = await formatExportCitations(doc, snapshot, service as any, { liveCitations: true });
    return { doc, citations, snapshot };
}

const answerBlocks = () => buildResponseBlocks([run([{ part_kind: 'text', content: ANSWER }])], { content: 'full' });

beforeEach(() => {
    vi.clearAllMocks();
    const byKey = new Map(ITEMS.map(item => [item.key, item]));
    const byId = new Map(ITEMS.map(item => [item.id, item]));
    (Zotero as any).Items = {
        getByLibraryAndKeyAsync: vi.fn(async (_library: number, key: string) => byKey.get(key) ?? false),
        getAsync: vi.fn(async (id: number) => byId.get(id) ?? false),
    };
    (Zotero as any).URI = { getItemURI: vi.fn((item: any) => `http://zotero.org/users/1/items/${item.key}`) };
    (Zotero as any).Integration = {
        DocumentData: class { style: any; prefs: any; sessionID: any; serialize() { return JSON.stringify({ style: this.style }); } },
    };
    (Zotero.Utilities as any).randomString = vi.fn(() => 'SESSION');
    (Zotero as any).Styles = { initialized: vi.fn(() => true), init: vi.fn(async () => {}) };
});

describe('the one reader of run history', () => {
    it('removes citation marker characters and restores a tag opened by a marker', () => {
        const [block] = answerBlocks();
        expect(block.type).toBe('markdown');
        const markdown = (block as { markdown: string }).markdown;
        expect(markdown).not.toMatch(PUA);
        expect(markdown).toContain('distress<citation id="u-TURNEY21"/>,');
        expect(markdown).toContain('<citation id="u-ATTACHMT" loc="page5"/>');
        expect(markdown).toContain('citeu-TURNEY21');
    });

    it('cleans a note the agent wrote, and links each prompt to its run when asked', () => {
        const blocks = buildThreadBlocks([run([
            { part_kind: 'tool-call', tool_name: 'create_note', tool_call_id: 'n1', args: { title: `Summary${OPEN}`, content: `Claim ${OPEN}<citation id="u-TURNEY21"/>${CLOSE}.` } },
        ])], { runLink: r => `zotero://beaver/thread/t1/run/${r.id}` });
        expect(blocks[0]).toEqual({ type: 'user', text: 'Question', link: 'zotero://beaver/thread/t1/run/run-1' });
        expect(blocks[1]).toEqual({ type: 'note', title: 'Summary', markdown: 'Claim <citation id="u-TURNEY21"/>.' });
    });
});

describe('what each citation cites', () => {
    const target = (tag: string, snapshot: CitationSnapshot) => resolveCitationTarget(
        { ref: refOf(tag), requestedKey: requestedCitationKey(refOf(tag)), rawTag: tag },
        snapshot,
    );
    const snapshotOf = (markdown: string, mapping: CitationSnapshot['externalItemMapping'] = {}) => buildCitationSnapshot({
        blocks: [{ type: 'markdown', markdown }],
        citationsByKey: CITATIONS,
        externalReferences: REFERENCES,
        externalItemMapping: mapping,
    });

    it('cites a web page in the link form, from its citation', () => {
        expect(target(WHO_S3, snapshotOf(WHO_S3))).toEqual({
            kind: 'web', externalId: 'web-BBBBBBBBBB', page: { url: WHO_URL, title: 'Obesity and overweight', site: 'who.int' },
        });
    });

    it('cites a web page from its record when the citation names no page', () => {
        const tag = '<citation id="web-BBBBBBBBBB"/>';
        expect(target(tag, snapshotOf(tag))).toMatchObject({
            kind: 'web', page: { url: WHO_URL, title: 'Obesity and overweight', site: 'World Health Organization' },
        });
    });

    it('cites a page that is a paper as that paper when the answer cites the paper too', () => {
        const markdown = `${ARXIV} <citation external_id="W1"/>`;
        expect(target(ARXIV, snapshotOf(markdown))).toMatchObject({ kind: 'external', externalId: 'W1', locator: null });
        // The paper's own record imported into the library: the library item.
        expect(target(ARXIV, snapshotOf(markdown, { W1: { library_id: 1, zotero_key: 'TURNEY21', library_ref: 'u' } })))
            .toMatchObject({ kind: 'zotero', zoteroKey: 'TURNEY21' });
    });

    it('keeps a paper page alone in the link form, and never cites a page as the library item it was imported as', () => {
        expect(target(ARXIV, snapshotOf(ARXIV))).toMatchObject({ kind: 'web', page: { url: ARXIV_URL } });
        expect(target(WHO_S3, snapshotOf(WHO_S3, { 'web-BBBBBBBBBB': { library_id: 1, zotero_key: 'TURNEY21' } })))
            .toMatchObject({ kind: 'web' });
    });

    it('links each of two pages of one work to itself when the work\'s own record is not cited', () => {
        const pdf = '<citation id="web-DDDDDDDDDD"/>';
        const pages: Record<string, ExternalReference> = {
            'web-AAAAAAAAAA': REFERENCES['web-AAAAAAAAAA'],
            'web-DDDDDDDDDD': { ...REFERENCES['web-AAAAAAAAAA'], source_id: 'web-DDDDDDDDDD', url: 'https://arxiv.org/pdf/2006.11239' },
        };
        const snapshot = buildCitationSnapshot({
            blocks: [{ type: 'markdown', markdown: `${ARXIV} ${pdf}` }],
            citationsByKey: CITATIONS,
            externalReferences: pages,
            externalItemMapping: {},
        });
        expect(target(ARXIV, snapshot)).toMatchObject({ kind: 'web', page: { url: ARXIV_URL } });
        expect(target(pdf, snapshot)).toMatchObject({ kind: 'web', externalId: 'web-DDDDDDDDDD', page: { url: 'https://arxiv.org/pdf/2006.11239' } });
    });

    it('cites a table cell as its row\'s paper', () => {
        expect(target(TABLE_CELL, snapshotOf(TABLE_CELL))).toEqual({ kind: 'label', text: 'Smith et al. 2021' });
    });
});

describe('formatted citations', () => {
    it('formats every kind, merging a paper page into its paper and a page cited twice into one link', async () => {
        const { citations } = await format(answerBlocks());
        const plain = citations.clusters.map(cluster => [cluster.plain, ...cluster.fallbackTexts, ...(cluster.webPages ?? []).map(page => `[${page.title}]`)].filter(Boolean).join(' '));
        expect(plain).toEqual([
            '(Turney 2021)',
            '(Turney 2021, 5)',
            '(Turney 2021)',
            '(Jackson et al. 2019)',
            '(Ho et al. 2020)',
            '[Obesity and overweight]',
            '(Smith et al. 2021)',
            '(interview.pdf, PDF p. 2)',
            '(Reading notes)',
        ]);
        expect(citations.webPages?.map(page => page.id)).toEqual(['web-BBBBBBBBBB']);
        expect(citations.bibliography?.entries).toHaveLength(3);
        const request = service.formatCitationSequence.mock.calls[0][0];
        // External records are cited by the processor from their CSL, with their DOI and journal.
        expect(request.embeddedItems['beaver-external-pmid_123']).toMatchObject({
            DOI: '10.1016/j.jadohealth.2019.05.027', 'container-title': 'J Adolesc Health', volume: '65', page: '627-632',
        });
    });
});

describe('writers', () => {
    it('Markdown (and Copy): author-year citations, link-form pages, every source once on its own line', async () => {
        const { doc, citations } = await format(answerBlocks());
        const { markdown } = writeMarkdown({ doc, citations, options: { linkItems: true, bibliographyTitle: 'References', frontMatter: null } });
        expect(markdown).not.toMatch(PUA);
        expect(markdown).not.toContain('citation id=');
        expect(markdown).toContain('distress (Turney 2021),');
        expect(markdown).toContain('Diffusion models came from (Ho et al. 2020).');
        expect(markdown).toContain(`One in eight adults is obese ([Obesity and overweight](${WHO_URL}), who.int).`);
        expect(markdown).not.toContain(ARXIV_URL);
        const references = markdown.slice(markdown.indexOf('# References'));
        expect(references.split('\n\n')).toEqual([
            '# References',
            'Entry for Turney 2021. https\\://doi.org/10.1/1.',
            'Entry for Jackson et al. 2019. https\\://doi.org/10.1/beaver-external-pmid\\_123.',
            'Entry for Ho et al. 2020. https\\://doi.org/10.1/beaver-external-W1.',
            `Obesity and overweight. who.int. <${WHO_URL}>\n`,
        ]);
    });

    it('Markdown: a page\'s title and site stay literal text', async () => {
        const tag = '<citation id="web-CCCCCCCCCC"/>';
        const blocks: ExportSourceBlock[] = [{ type: 'markdown', markdown: `See ${tag}.` }];
        const snapshot = buildCitationSnapshot({
            blocks,
            citationsByKey: citationsFor([[tag, { web_page: { url: 'https://x.org/a', title: 'A $100 vs. [C:\\ paths] *stars*', site: 'x_org' } }]]),
            externalReferences: {},
            externalItemMapping: {},
        });
        const doc = parseExportSource({ title: '', blocks });
        const { citations } = await formatExportCitations(doc, snapshot, service as any, { liveCitations: false });
        const { markdown } = writeMarkdown({ doc, citations, options: { linkItems: true, bibliographyTitle: 'References', frontMatter: null } });
        expect(markdown).toContain(String.raw`See ([A \$100 vs. \[C:\ paths\] \*stars\*](https://x.org/a), x\_org).`);
    });

    it('Markdown: links each prompt of a copied thread to its run', async () => {
        const blocks = buildThreadBlocks([run([{ part_kind: 'text', content: 'Answer.' }])], { runLink: () => 'zotero://beaver/thread/t1/run/run-1' });
        const { doc, citations } = await format(blocks);
        const { markdown } = writeMarkdown({ doc, citations, options: { linkItems: true, bibliographyTitle: 'References', frontMatter: null } });
        expect(markdown).toContain('> **User:** [↗](zotero://beaver/thread/t1/run/run-1) Question');
    });

    it('HTML (PDF): the page links inline and is listed after the bibliography', async () => {
        const { doc, citations } = await format(answerBlocks());
        const { html } = writeHtml({ doc, citations, options: { linkItems: false, bibliographyTitle: 'References', notesTitle: 'Notes' } });
        expect(html).not.toMatch(PUA);
        expect(html).toContain(`(<a href="${WHO_URL}">Obesity and overweight</a>, who.int)`);
        expect(html.match(/class="csl-entry"/g)).toHaveLength(4);
        expect(html.indexOf('Entry for Ho et al. 2020')).toBeLessThan(html.indexOf(`Obesity and overweight. who.int.`));
    });

    it('Word: Zotero fields for works, a hyperlink for the page, the page listed after the bibliography field', async () => {
        const { doc, citations } = await format(answerBlocks());
        const { bytes } = await writeDocx({ doc, citations, options: { liveCitations: true, linkItems: true, bibliographyTitle: 'References' } });
        const xml = await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('string');
        expect(xml).not.toMatch(PUA);
        expect(xml).not.toContain('citation id=');
        // Turney ×3 (item, attachment page, annotation), Jackson, Ho.
        expect(xml.match(/ADDIN ZOTERO_ITEM/g)).toHaveLength(5);
        expect(xml.match(/ADDIN ZOTERO_BIBL/g)).toHaveLength(1);
        const rels = await (await JSZip.loadAsync(bytes)).file('word/_rels/document.xml.rels')!.async('string');
        expect(rels.split(WHO_URL).length - 1).toBe(2);
        const fieldEnd = xml.lastIndexOf('w:fldCharType="end"');
        expect(xml.indexOf('Obesity and overweight. who.int.')).toBeGreaterThan(fieldEnd);
    });

    it('LaTeX: the page links inline and is cited into the bibliography from its .bib entry', async () => {
        const { doc, citations } = await format(answerBlocks());
        const keys: Record<string, string> = { 1: 'turney2021', 'beaver-external-W1': 'ho2020', 'beaver-external-pmid_123': 'jackson2019', 'web-BBBBBBBBBB': 'obesity' };
        const { tex } = writeLatex({
            doc, citations, keys,
            options: { citationPackage: 'biblatex', standalone: true, bibFileName: 'police.bib', linkItems: false, bibliographyTitle: 'References', date: '' },
        });
        expect(tex).not.toMatch(PUA);
        expect(tex).toContain(`(\\href{${WHO_URL}}{Obesity and overweight}, who.int)\\nocite{obesity}`);
        expect(tex).toContain('\\parencite{ho2020}');
        expect(tex).toContain('\\printbibliography');
        expect(citations.webPages?.[0].itemData).toMatchObject({
            type: 'webpage', title: 'Obesity and overweight', URL: WHO_URL, 'container-title': 'who.int',
            issued: { 'date-parts': [[2024, 3, 1]] }, accessed: { 'date-parts': [[2026, 11, 20]] },
        });
        expect(citations.webPages?.[0].itemData).not.toHaveProperty('author');
    });
});
