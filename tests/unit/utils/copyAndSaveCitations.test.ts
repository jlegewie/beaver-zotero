/**
 * Copy and Save as note read run history the way file exports do: Copy hands
 * the same export source to the exporter's Markdown writer, and Save as note
 * renders note markdown built from the same blocks. Answers stored with
 * citation marker characters come out clean on both paths, and a web page is
 * cited in the link form, once per run of passages.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { citationsAtom } from '@beaver/agent-core/citations/atoms';
import { externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { currentThreadIdAtom, currentThreadNameAtom } from '@beaver/agent-core/run-state/atoms';
import { normalizeCitationTag, parseRawCitationAttributes, requestedCitationKey } from '@beaver/agent-core/citations/citationGrammar';
import type { Citation } from '@beaver/agent-core/types/citations';
import type { ExportSource } from '@beaver/agent-export/types';

const state = vi.hoisted(() => ({ store: null as any }));

vi.mock('../../../react/store', async () => {
    const { createStore } = await import('jotai/vanilla');
    state.store = createStore();
    return { store: state.store };
});
vi.mock('../../../react/atoms/threads', async () => {
    const atoms = await import('@beaver/agent-core/run-state/atoms');
    return { currentThreadIdAtom: atoms.currentThreadIdAtom, currentThreadNameAtom: atoms.currentThreadNameAtom };
});
vi.mock('../../../src/utils/libraryIdentity', () => ({ libraryRefForLibraryID: vi.fn(() => 'u') }));
vi.mock('../../../react/utils/citationRenderContext', () => ({
    prepareCitationRenderContext: vi.fn(async (_content: string, context: unknown) => context),
}));
vi.mock('../../../react/utils/toolCallLabelEnrich', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../../react/utils/toolCallLabelEnrich')>()),
    resolveToolCallLabelEnrichMap: vi.fn(async () => new Map()),
}));

import { copyResponseMarkdown, copyThreadMarkdown } from '../../../react/utils/exportSource';
import { extractRunResponseContent } from '../../../react/utils/threadContent';
import { renderToHTML } from '../../../react/utils/citationRenderers';
import { store } from '../../../react/store';
import { setHost } from '@beaver/agent-ui/host';

const OPEN = '';
const CLOSE = '';
const PUA = /[-]/;
const WHO_URL = 'https://www.who.int/news-room/fact-sheets/detail/obesity-and-overweight';
const WHO_S3 = '<citation id="web-BBBBBBBBBB" loc="s3"/>';
const WHO_S4 = '<citation id="web-BBBBBBBBBB" loc="s4"/>';
const OTHER = '<citation id="web-CCCCCCCCCC" loc="s1"/>';

function webCitation(tag: string, url: string, title: string, site: string): Citation {
    const normalized = normalizeCitationTag(parseRawCitationAttributes(/<citation\s+([^>]*?)\/>/.exec(tag)![1]));
    if (!normalized.ok) throw new Error(tag);
    return {
        citation_id: tag, citation_type: 'external_reference', raw_tag: tag,
        requested_ref: normalized.ref, resolved_ref: normalized.ref,
        web_page: { url, title, site },
    } as Citation;
}

const CITATIONS = [
    webCitation(WHO_S3, WHO_URL, 'Obesity and overweight', 'who.int'),
    webCitation(WHO_S4, WHO_URL, 'Obesity and overweight', 'who.int'),
    webCitation(OTHER, 'https://example.org/a', 'Another page', 'example.org'),
];

const run = (id: string, parts: any[], prompt = 'Question') => ({
    id, user_id: 'u', thread_id: 't1', agent_name: 'beaver', status: 'completed',
    user_prompt: { content: prompt },
    model_messages: [{ kind: 'response', parts }],
}) as any;

const renderMarkdown = vi.fn(async (_source: ExportSource) => 'MARKDOWN');

beforeEach(() => {
    vi.clearAllMocks();
    (Zotero as any).Beaver = { exporter: { renderMarkdown } };
    store.set(currentThreadIdAtom, 't1');
    store.set(currentThreadNameAtom, 'Obesity');
    store.set(citationsAtom, CITATIONS);
    store.set(externalReferenceMappingAtom, {});
});

describe('Copy', () => {
    it('copies a response as the exporter writes it in Markdown: untitled, the whole response, markers removed', async () => {
        const answer = run('r1', [
            { part_kind: 'text', content: 'Looking.' },
            { part_kind: 'tool-call', tool_name: 'web_search', tool_call_id: 'a', args: { query: 'obesity prevalence worldwide adults' } },
            { part_kind: 'text', content: `One in eight ${OPEN}${WHO_S3}${CLOSE}${WHO_S4}.` },
        ]);
        expect(await copyResponseMarkdown([answer])).toBe('MARKDOWN');
        const source = renderMarkdown.mock.calls[0][0];
        expect(source.title).toBe('');
        expect(source.kind).toBe('response');
        expect(source.blocks.map(block => block.type)).toEqual(['markdown', 'activity', 'markdown']);
        expect(JSON.stringify(source.blocks)).not.toMatch(PUA);
        // Tool lines keep the full search, as copied text always has.
        expect((source.blocks[1] as { calls: string[] }).calls[0]).toContain('obesity prevalence worldwide adults');
        // The page's citation metadata travels with the source.
        expect(Object.values(source.citations.citationsByKey).map(citation => citation.web_page?.url)).toContain(WHO_URL);
    });

    it('copies a whole chat with its title and each prompt linking to its run', async () => {
        await copyThreadMarkdown([run('r1', [{ part_kind: 'text', content: 'A.' }]), run('r2', [{ part_kind: 'text', content: 'B.' }], 'Follow-up')]);
        const source = renderMarkdown.mock.calls[0][0];
        expect(source.title).toBe('Obesity');
        expect(source.blocks.filter(block => block.type === 'user')).toEqual([
            { type: 'user', text: 'Question', link: 'zotero://beaver/thread/t1/run/r1' },
            { type: 'user', text: 'Follow-up', link: 'zotero://beaver/thread/t1/run/r2' },
        ]);
    });
});

describe('Save as note', () => {
    it('builds note markdown from the shared blocks: markers removed, notes as sections, plumbing calls left out', () => {
        const answer = run('r1', [
            { part_kind: 'tool-call', tool_name: 'load_capability', tool_call_id: 'auto_load_1', args: { name: 'web_search' } },
            { part_kind: 'text', content: `Claim${OPEN}<citation id="u-SN968XEJ"/>${CLOSE} ${OPEN}citation id="u-IICQGE6A"/>` },
            { part_kind: 'tool-call', tool_name: 'create_note', tool_call_id: 'n', args: { title: 'Summary', content: `Body ${OPEN}<citation id="u-SN968XEJ"/>` } },
        ]);
        const markdown = extractRunResponseContent(answer, new Map());
        expect(markdown).not.toMatch(PUA);
        expect(markdown).toBe('Claim<citation id="u-SN968XEJ"/> <citation id="u-IICQGE6A"/>\n\n\n\n---\n## Summary\n\nBody <citation id="u-SN968XEJ"/>\n\n---');
    });

    it('cites a web page once for two passages in a row, set off from the text and from the next page', () => {
        const html = renderToHTML(`One in eight ${WHO_S3}${WHO_S4}${OTHER}.`, 'markdown', {
            citationDataMap: Object.fromEntries(CITATIONS.map(citation => [requestedCitationKey(citation.requested_ref!), citation])),
            externalMapping: {},
            externalReferencesMap: {},
        });
        expect(html.split(WHO_URL).length - 1).toBe(1);
        // The model's own space sets off the first; no second space is added.
        expect(html).toContain(`One in eight <span>(<a href="${WHO_URL}"`);
        expect(html).toMatch(/who\.int\)<\/span><span> \(<a href="https:\/\/example\.org\/a"/);
    });

    it('sets off a note citation the host renders from a web citation just before it', () => {
        setHost({ documentExport: { renderExternalReferenceCitation: () => ({ kind: 'citation', html: '(Hu et al., 2022)', citationData: '{}' }) } } as any);
        const work = { kind: 'external' as const, external_id: 'W1', source: 'openalex' };
        const html = renderToHTML(`Low-rank ${WHO_S3}<citation external_id="W1"/>.`, 'markdown', {
            citationDataMap: {
                [requestedCitationKey(CITATIONS[0].requested_ref!)]: CITATIONS[0],
                [requestedCitationKey(work)]: { citation_id: 'w', citation_type: 'external_reference', requested_ref: work, resolved_ref: work, display_name: 'Hu et al., 2022' } as Citation,
            },
            externalMapping: {},
            externalReferencesMap: { W1: { source: 'openalex', source_id: 'W1', title: 'LoRA', library_items: [] } as any },
        });
        expect(html).toContain('who.int)</span> <span class="citation" data-citation="{}">(Hu et al., 2022)</span>');
    });
});
