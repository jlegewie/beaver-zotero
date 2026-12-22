import { describe, expect, it } from 'vitest';
import {
    checkedWordResponse, isWordCitationItem, isWordCitationRecord, isWordDocument, isWordState, validWordContext, validWordParams,
    type WordDocument, type WSWordRequest,
} from '@beaver/agent-core/protocol/wordProtocol';
import type { WordCell, WordSpan, WordStructure } from '@beaver/agent-core/protocol/agentProtocol';
import { messageAttachmentIdentity, mergeMessageAttachments } from '@beaver/agent-core/types/attachments/apiTypes';

const session_id = 'ce90483a-cd32-4aee-8390-f7b4f3a10701';
const citation = { id: 'c1', start: 3, label: '(Lee)' };
const paragraph = { id: 'p1', text: '💡 (Lee)', citations: [citation] };
const document: WordDocument = {
    kind: 'word', session_id, revision: '7850aa93-7519-46dc-a284-0d42419d6612',
    paragraph_count: 1, first_paragraph_id: 'p1', word_count: 2, citation_count: 1,
    incomplete_fields: false, headings: [], paragraphs: [paragraph],
};
const read = {
    event: 'word_request', request_id: 'req', op: 'word_read',
    params: { session_id, run_id: 'run', handle: 'p1' },
} satisfies WSWordRequest;

describe('Word prompt boundaries', () => {
    it('keeps explicit quotes separate from focus and limits both in UTF-16', () => {
        const quote = { type: 'word_selection' as const, text: '💡'.repeat(2000) };
        const prompt = { content: 'Question', attachments: [quote] };
        expect(validWordContext(prompt)).toBe(true);
        expect(validWordContext({ ...prompt, attachments: [{ ...quote, text: quote.text + 'a' }] })).toBe(false);
        expect(messageAttachmentIdentity(quote)).not.toContain('💡');
        expect(mergeMessageAttachments([quote], [quote, { ...quote, text: 'Other' }])).toHaveLength(2);
        const state = { kind: 'word', change_tracking_mode: 'Off' };
        const selection = { text: '💡'.repeat(4000), start_paragraph_id: 'p1', end_paragraph_id: 'p2', partial: true };
        expect(isWordState(state)).toBe(true);
        expect(isWordState({ ...state, paragraph_id: 'p1', selection })).toBe(true);
        expect(isWordState({ ...state, selection: { ...selection, text: selection.text + 'a' } })).toBe(false);
        expect(isWordState({ ...state, selection: { ...selection, nativeId: 'private' } })).toBe(false);
    });

    it('requires complete ordered paragraphs with visible, correctly positioned labels', () => {
        expect(isWordDocument(document)).toBe(true);
        for (const invalid of [
            { session_id: 'native' }, { revision: 'no-id' }, { changes: [] }, { paragraphs: [] },
            { headings: [{ id: 'p1', text: 'Title', level: 1 }] },
            { first_paragraph_id: 'p2' }, { paragraph_count: 2 }, { paragraphs: [{ ...paragraph, offset: 0 }] },
            { paragraphs: [{ ...paragraph, partial: true }] }, { paragraphs: [{ ...paragraph, key: 'private' }] },
            { paragraphs: [{ ...paragraph, citations: [{ ...citation, start: 2 }] }] },
            { paragraphs: [{ ...paragraph, citations: [{ ...citation, code: 'private' }] }] },
            { paragraphs: [{ ...paragraph, citations: [{ ...citation, id: 'p2' }] }] },
            { paragraphs: [paragraph, paragraph], paragraph_count: 2 },
        ]) expect(isWordDocument({ ...document, ...invalid })).toBe(false);
    });

    it('bounds the serialized manuscript by bytes and paragraph count independently', () => {
        const paragraphs = [{ id: 'p1', text: '💡"\n' }];
        const size = () => Buffer.byteLength(JSON.stringify(paragraphs));
        paragraphs[0].text += 'x'.repeat(512_000 - size());
        expect(isWordDocument({ ...document, citation_count: 0, paragraphs })).toBe(true);
        paragraphs[0].text += 'x';
        expect(isWordDocument({ ...document, paragraphs })).toBe(false);
        const many = Array.from({ length: 5001 }, (_, i) => ({ id: 'p' + (i + 1), text: '' }));
        expect(isWordDocument({ ...document, paragraph_count: 5001, paragraphs: many })).toBe(false);
        expect(isWordDocument({ ...document, paragraph_count: 5001, paragraphs: undefined })).toBe(true);
        expect(isWordDocument({ ...document, citation_count: 0, paragraph_count: 5000, paragraphs: many.slice(0, 5000) })).toBe(true);
    });

    it('bounds the outline independently of manuscript sharing', () => {
        const headings = Array.from({ length: 512 }, (_, i) => ({ id: 'p' + (i + 1), level: 9, text: '💡'.repeat(128) }));
        const outline = { ...document, paragraphs: undefined, paragraph_count: 600, headings, headings_partial: true };
        expect(isWordDocument(outline)).toBe(true);
        expect(isWordDocument({ ...outline, headings: [...headings, { ...headings[0], id: 'p513' }] })).toBe(false);
        for (const invalid of [{ text: headings[0].text + 'x' }, { level: 10 }, { level: 0 }, { level: 1.1 }]) {
            expect(isWordDocument({ ...outline, headings: [{ ...headings[0], ...invalid }] })).toBe(false);
        }
    });
});

describe('Word tool boundaries', () => {
    it('accepts only bounded paragraph windows, continuations and literal queries', () => {
        const params = { session_id, run_id: 'run' };
        expect(validWordParams({ ...read, params: { ...read.params, before: 0, after: 10 } })).toBe(true);
        expect(validWordParams({ ...read, params: { ...params, handle: 'n1' } })).toBe(true);
        for (const bad of [{ before: -1 }, { after: 11 }, { after: 0.1 }, { handle: 'c1' }, { query: 'x' }]) {
            expect(validWordParams({ ...read, params: { ...read.params, ...bad } })).toBe(false);
        }
        const search = (query: string) => validWordParams({ ...read, op: 'word_search', params: { ...params, query } });
        expect(search('💡'.repeat(100))).toBe(true);
        expect(search('💡'.repeat(100) + 'a')).toBe(false);
        expect(search('  ')).toBe(false);
    });

    it('measures the whole data object and excludes extra fields and invalid continuations', () => {
        const data = { session_id, paragraphs: [{ ...paragraph, partial: true, offset: 4 }], next: 'n2', remaining: 3 };
        const check = (value: unknown) => checkedWordResponse(read, {
            type: 'word_response', op: read.op, request_id: read.request_id, data: value, diagnostics: 'private',
        });
        data.paragraphs[0].text += 'x'.repeat(2500 - paragraph.text.length);
        expect(check(data)).toEqual({ type: 'word_response', op: read.op, request_id: read.request_id, data });
        for (const invalid of [{ remaining: -1 }, { remaining: 0.5 }, { next: 'p1' }, { field: 'private' },
            { paragraphs: [{ ...paragraph, native_id: 'private' }] }]) {
            expect(check({ ...data, ...invalid }).error_code).toBe('operation_failed');
        }
        data.paragraphs[0].text += 'x';
        expect(check(data).error_code).toBe('operation_failed');
    });
});

describe('Word structured reading', () => {
    const cell: WordCell = { table: 't1', row: 1, column: 2 };
    const structure: WordStructure = {
        style: 'caption', list: { mark: 'a)', level: 2 },
        cells: [cell, { ...cell, table: 't999999', row: 65535, colspan: 65535, rowspan: 1, continued: true }],
        spans: [
            { kind: 'i', start: 0, end: 8 }, { kind: 'b', start: 0, end: 2 },
            { kind: 'eq', start: 2, latex: 'x^2', display: true },
            { kind: 'eq', start: 2, text: 'x²', incomplete: true },
            { kind: 'figure', start: 3, alt: 'Plot' }, { kind: 'locked', start: 3, end: 8 },
            { kind: 'endnote', start: 8, to: 'pn' }, { kind: 'unknown', start: 8, incomplete: true },
        ],
    };
    const snapshot = (value: unknown) => ({ ...document, paragraphs: [{ ...paragraph, structure: value }] });
    const page = { session_id, paragraphs: [{ ...paragraph, structure, partial: true, offset: 12 }], remaining: 0 };
    const check = (data: unknown) => checkedWordResponse(read, {
        type: 'word_response', op: read.op, request_id: read.request_id, data,
    });

    it('uses a single format for structured and plain paragraphs and outlines', () => {
        expect(isWordDocument(snapshot(structure))).toBe(true);
        expect(isWordDocument({ ...document, paragraphs: undefined })).toBe(true);
        expect(check(page)).toHaveProperty('data', page);
        expect(isWordDocument({ ...document, structured: true })).toBe(false);
        expect(check({ ...page, structured: true }).error_code).toBe('operation_failed');
    });

    it('counts notes after the body, links them by handle and allows isolated note fragments on pages', () => {
        const note = { kind: 'endnote', first: 'pn', anchor: 'p1' };
        const body = { ...paragraph, structure };
        const first = { id: 'pn', text: 'First', note, structure: { spans: [{ kind: 'i', start: 0, end: 5 }] } };
        const second = { id: 'pn2', text: 'Second', note };
        const valid = (...paragraphs: unknown[]) => isWordDocument({ ...document, paragraphs, paragraph_count: paragraphs.length });
        expect(valid(body, first, second)).toBe(true);
        expect(valid(body, first, second, { id: 'pn3', text: '', note: { ...note, first: 'pn3' } })).toBe(true);
        expect(check({ ...page, paragraphs: [{ ...second, offset: 10, partial: true }] }).error_code).toBeUndefined();
        expect(valid(body, second)).toBe(false);
        expect(valid(body, first, { ...second, note: { ...note, kind: 'footnote' } })).toBe(false);
        expect(valid(body, first, { id: 'p2', text: '' })).toBe(false);
        expect(valid(body, first, { ...second, note: { ...note, anchor: 'pn', first: 'pn2' } })).toBe(false);
        for (const invalid of [
            { note: null }, { note: { ...note, first: 'n1' } }, { note: { ...note, kind: 'comment' } },
            { note: { ...note, anchor: 'native' } }, { note: { ...note, anchor: 'pn' } },
            { note: { ...note, file: 'private' } }, { note: { anchor: 'p1', kind: 'footnote' } },
            { structure: { spans: [{ kind: 'footnote', start: 0, incomplete: true }] } },
        ]) {
            const bad = { ...first, ...invalid };
            expect(valid(body, bad)).toBe(false);
            expect(check({ ...page, paragraphs: [bad] }).error_code).toBe('operation_failed');
        }
    });

    it('bounds references and sequence names without requiring their targets in the same page', () => {
        const valid = (span: object) => isWordDocument(snapshot({ spans: [{ start: 0, ...span }] }));
        for (const kind of ['endnote', 'footnote']) {
            expect(valid({ kind, to: 'p9' })).toBe(true);
            expect(valid({ kind, incomplete: true })).toBe(true);
            for (const bad of [{}, { to: 'c3' }, { to: 'p9', text: 'note' }, { to: null, incomplete: true }]) {
                expect(valid({ kind, ...bad })).toBe(false);
            }
        }
        expect(valid({ kind: 'figure', alt: 'Loss in mm/day. Left: valley. Right: ridge.' })).toBe(true);
        expect(valid({ kind: 'ref', end: 2, to: 'p9', incomplete: true })).toBe(true);
        expect(valid({ kind: 'number', end: 2, sequence: '🌧'.repeat(64) })).toBe(true);
        for (const sequence of ['', ' ', '\n', 'x\u0085', '\ud800', '🌧'.repeat(64) + 'x', 3, null]) {
            expect(valid({ kind: 'number', end: 2, sequence })).toBe(false);
        }
        for (const invalid of [
            { kind: 'ref', to: 'bookmark' }, { kind: 'ref', field: 'private' }, { kind: 'ref', sequence: 'Figure' },
            { kind: 'number', to: 'p1' }, { kind: 'control' }, { kind: 'i', to: 'p1' }, { kind: 'locked', incomplete: false },
        ]) expect(valid({ ...invalid, end: 2 })).toBe(false);
    });

    it('allows only bounded lists and one to four cells with synthetic table names', () => {
        const list = { mark: '💡'.repeat(64), level: 9 };
        for (const style of ['title', 'caption', 'bibliography', 'contents']) {
            expect(isWordDocument(snapshot({ style, list, cells: Array(4).fill(cell) }))).toBe(true);
        }
        expect(isWordDocument(snapshot({ incomplete: true }))).toBe(true);
        for (const invalid of [
            null, {}, { id: 'host' }, { incomplete: false }, { style: 'normal' }, { cells: [] }, { cells: Array(5).fill(cell) },
            { list: {} }, ...[{ mark: ' ' }, { mark: '\u0085' }, { mark: list.mark + 'x' }, { mark: '\ud800' }, { level: 0 }, { level: 10 },
                { level: 1.5 }, { id: 2 }].map(change => ({ list: { ...list, ...change } })),
            ...[{ table: 't0' }, { table: 't01' }, { table: 't1000000' }, { table: 'native' }, { row: 0 },
                { row: true }, { column: 1.5 }, { rowspan: 65536 }, { colspan: -1 }, { continued: false }, { id: 'x' }]
                .map(change => ({ cells: [{ ...cell, ...change }] })),
        ]) expect(isWordDocument(snapshot(invalid))).toBe(false);
    });

    it('allows ties and overlaps but bounds ordered spans by the returned UTF-16 text', () => {
        for (const kind of ['i', 'b', 'sup', 'sub', 'locked', 'other-citation', 'ref', 'number', 'field']) {
            expect(isWordDocument(snapshot({ spans: [{ kind, start: 0, end: 8 }] }))).toBe(true);
            expect(isWordDocument(snapshot({ spans: [{ kind, start: 0, end: 8, incomplete: true }] }))).toBe(true);
        }
        const range: WordSpan = { kind: 'i', start: 0, end: 2 };
        expect(isWordDocument(snapshot({ spans: Array(512).fill(range) }))).toBe(true);
        for (const spans of [
            [], Array(513).fill(range), [null], [{ ...range, start: 2, end: 4 }, range],
            ...[{ start: -1 }, { start: 0.5 }, { start: 1 }, { end: 1 }, { end: 0 }, { end: 9 },
                { end: '2' }, { incomplete: false }, { kind: 'strike' }, { kind: 'eq' }].map(change => [{ ...range, ...change }]),
            [{ kind: 'figure', start: 1, alt: 'x' }], [{ kind: 'footnote', start: 9, to: 'p1' }],
        ]) expect(isWordDocument(snapshot({ spans }))).toBe(false);
        expect(check({ ...page, paragraphs: [{ ...page.paragraphs[0], structure: {
            spans: [{ kind: 'i', start: 12, end: 14 }],
        } }] }).error_code).toBe('operation_failed');
    });

    it('requires explicit omissions and checks point fields independently of the paragraph', () => {
        const valid = (point: unknown) => isWordDocument(snapshot({ spans: [point] }));
        const text = '💡'.repeat(2048);
        for (const [kind, key] of [['eq', 'latex'], ['figure', 'alt']]) {
            const point = { kind, start: 0 };
            expect(valid({ ...point, [key]: text })).toBe(true);
            expect(valid({ ...point, incomplete: true })).toBe(true);
            expect(valid(point)).toBe(false);
            for (const bad of [text + 'x', '', null, '\ud800', 1]) {
                expect(valid({ ...point, [key]: bad, incomplete: true })).toBe(false);
            }
        }
        for (const bad of [
            { kind: 'eq', text: 'x' }, { kind: 'eq', text: 'x', latex: 'x', incomplete: true },
            { kind: 'eq', latex: 'x', display: false }, { kind: 'figure', alt: 'x', id: 'native' },
            { kind: 'footnote', text: 'x', incomplete: 1 }, { kind: 'endnote', text: 'x', end: 1 },
            { kind: 'unknown' }, { kind: 'unknown', text: 'x', incomplete: true },
        ]) expect(valid({ ...bad, start: 0 })).toBe(false);
    });

    it('accepts paired surrogates and rejects lone halves in prose, list marks, objects and citations', () => {
        const valid = '🌧💡';
        const prose = (text: string) => isWordDocument({ ...document, paragraphs: [{ id: 'p1', text }] });
        for (const checkText of [
            prose,
            (mark: string) => isWordDocument(snapshot({ list: { level: 1, mark } })),
            (alt: string) => isWordDocument(snapshot({ spans: [{ kind: 'figure', start: 0, alt }] })),
            (prefix: string) => isWordCitationItem({ record: 0, prefix }),
            (title: string) => isWordCitationRecord({ uri_error: 'invalid', itemData: { title } }),
        ]) {
            expect(checkText(valid)).toBe(true);
            for (const broken of ['\ud800', '\udfff', 'x\udfff', '\ud800x', valid + '\udfff', '\ud800' + valid]) {
                expect(checkText(broken)).toBe(false);
            }
        }
    });

    it('permits affixes only on valid slots and measures each in UTF-8', () => {
        const item = { record: 0, prefix: '💡'.repeat(128), suffix: 'é'.repeat(256), incomplete: true };
        expect(isWordCitationItem(item)).toBe(true);
        for (const bad of [{ prefix: item.prefix + 'x' }, { suffix: item.suffix + 'x' }, { suffix: ' ' },
            { prefix: '\n' }, { suffix: null }, { incomplete: false }, { incomplete: 1 }]) {
            expect(isWordCitationItem({ ...item, ...bad })).toBe(false);
        }
        expect(isWordCitationItem({ reason: 'invalid', incomplete: true })).toBe(false);
        expect(isWordCitationItem({ reason: 'invalid', prefix: 'see' })).toBe(false);
    });

    it('keeps failed slots, marker reasons and bibliographic suffixes along with citation affixes', () => {
        const citation_records = [{ uri_error: 'invalid', itemData: { author: [{ family: 'Lee', suffix: 'Jr' }] } }];
        const items = [{ reason: 'invalid' }, { record: 0, 'author-only': false }];
        const other = { id: 'c2', start: 8, label: '!', reason: 'display_unverified' };
        const row = { ...paragraph, text: paragraph.text + '!', citations: [{ ...citation, items }, other] };
        const rich = { ...row, citations: [{ ...citation, items: [items[0], { ...items[1], suffix: ' et al.', incomplete: true }] }, other] };
        const data = { session_id, paragraphs: [rich], remaining: 0, citation_records };
        expect(check(data)).toHaveProperty('data', data);
    });

    it('counts structure against the base byte budgets', () => {
        const paragraphs = [{ ...paragraph, structure }];
        const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
        paragraphs[0].text += 'x'.repeat(512_000 - bytes(paragraphs));
        const full = { ...document, citation_records: [],
            paragraphs: [{ ...paragraphs[0], citations: [{ ...citation, reason: 'invalid' }] }] };
        expect(isWordDocument(full)).toBe(true);
        full.paragraphs[0].text += 'x';
        expect(isWordDocument(full)).toBe(false);

        const last = { kind: 'eq', start: 0, text: 'x', incomplete: true };
        const spans = [{ ...last, text: '💡'.repeat(2048) }, { ...last, text: 'x'.repeat(4096) }, last];
        const base = { ...page, paragraphs: [{ ...paragraph, structure: { spans } }] };
        last.text += 'x'.repeat(16_000 - bytes(base));
        const rich = { ...base, incomplete_fields: true };
        expect(check(rich)).toHaveProperty('data', rich);
        last.text += 'x';
        expect(check(rich).error_code).toBe('operation_failed');
        const long = { ...page, paragraphs: [{ id: 'p1', text: 'x'.repeat(2501) }] };
        expect(check(long).error_code).toBe('operation_failed');
    });
});

describe('Word citation catalogue', () => {
    const uri = 'http://zotero.org/users/123456/items/LARK2222';
    const uris = [uri, 'http://zotero.org/users/local/ZaBC1234/items/LARK2222'];
    const itemData = {
        type: 'article-journal', title: ' <i>Neighbourhoods</i> 💡 ', 'container-title': 'Journal', DOI: '10.1234/test',
        author: [{ family: 'Lark', given: 'James', 'non-dropping-particle': 'von' }, { literal: 'Research group' }],
        editor: [{ family: 'Willow', 'dropping-particle': 'de', suffix: 'Jr' }],
        issued: { 'date-parts': [[2017, 12, '02'], [2019]], raw: '2017–19', literal: 'Winter' },
    };
    const record = { uris, itemData };
    const slot = { record: 0, label: 'page', locator: '47', 'suppress-author': false, 'author-only': true };
    const marker = { ...citation, items: [slot] };
    const packet = (c: unknown, citation_records: unknown = [record]) => ({
        ...document, paragraphs: [{ ...paragraph, citations: [c] }], citation_records,
    });
    const checkPage = (data: unknown) => checkedWordResponse(read, {
        type: 'word_response', op: read.op, request_id: read.request_id, data,
    });
    const page = { session_id, paragraphs: [paragraph], next: 'n1', remaining: 1 };
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

    it('keeps original aliases and safe CSL without interpreting ownership or matching works', () => {
        for (const valid of [
            record, { uris }, { uri_error: 'invalid' }, { uri_error: 'invalid', itemData },
            { uris: ['http://zotero.org/groups/123456789012345/items/00000000'] },
            { uris: Array(8).fill(uri) },
        ]) expect(isWordCitationRecord(valid)).toBe(true);
        for (const bad of [
            undefined, null, {}, { itemData }, { uris, uri_error: 'invalid' }, { uri_error: 'missing' },
            { uris, id: 123 }, { uris: [] }, { uris: Array(9).fill(uri) }, { uris, itemData: null },
            ...[null, 4, '/tmp/file', uri + '?x', uri + '#', uri + '\n', uri.replace('http:', 'https:'),
                uri.replace('123456', '012'), uri.replace('123456', '1234567890123456'),
                uri.replace('123456', 'local/bad'), uri.toLowerCase(), uri.replace('zotero.org', 'host')].map(other => ({ uris: [uri, other] })),
        ]) expect(isWordCitationRecord(bad)).toBe(false);
    });

    it('rejects native IDs, unsupported CSL, invalid arrays, date parts and unsafe text at any depth', () => {
        for (const bad of [
            {}, { id: 23 }, { page: '42' }, { abstract: 'private' }, { title: '   ' }, { title: '\u0085' },
            { title: '\ud800' }, { DOI: null }, { author: [] }, { author: [{}] }, { editor: [null] },
            { author: Array(300).fill({ family: 'Lark' }) }, { author: [{ family: 'Lark', id: 23 }] },
            { editor: [{ given: '\n' }] }, { issued: {} }, { issued: { year: '2020' } },
            ...[null, [], [[]], [[1], [2], [3]], [[1, 2, 3, 4]], [[true]], [[1.5]], [[2 ** 53]],
                [[null]], [[' ']], [['é'.repeat(17)]]].map(parts => ({ issued: { 'date-parts': parts } })),
        ]) expect(isWordCitationRecord({ uris, itemData: bad })).toBe(false);
    });

    it('measures text fields in UTF-8 bytes and preserves both false and true flags', () => {
        const fields: [number, (s: string) => unknown][] = [
            [64, type => ({ type })], [8192, title => ({ title })], [8192, s => ({ 'container-title': s })],
            [512, DOI => ({ DOI })], [1024, literal => ({ author: [{ literal }] })],
            [128, raw => ({ issued: { raw } })], [128, literal => ({ issued: { literal } })],
            [32, s => ({ issued: { 'date-parts': [[s]] } })],
        ];
        for (const [limit, make] of fields) {
            const text = '💡'.repeat(limit / 4);
            expect(isWordCitationRecord({ uris, itemData: make(text) })).toBe(true);
            expect(isWordCitationRecord({ uris, itemData: make(text + 'a') })).toBe(false);
        }
        expect(isWordCitationItem({ ...slot, locator: '💡'.repeat(64), label: 'é'.repeat(32) })).toBe(true);
        for (const bad of [
            { record: -1 }, { record: 0.5 }, { record: true }, { record: 2 ** 53 }, { record: '0' },
            { ...slot, locator: '💡'.repeat(65) }, { ...slot, label: 'é'.repeat(33) },
            { ...slot, locator: null }, { ...slot, 'author-only': 0 },
            { ...slot, 'suppress-author': 'false' }, { ...slot, reason: 'invalid' }, { reason: 'too_large' },
            { reason: 'invalid', label: 'page' },
        ]) expect(isWordCitationItem(bad)).toBe(false);
    });

    it('uses a closed dictionary per payload and preserves repeated slots and failed positions', () => {
        const items = [slot, { reason: 'invalid' }, { record: 1 }, { record: 0, locator: '90' }];
        const records = [record, { uris, itemData: { ...itemData, title: 'Another edition' } }];
        const first = { ...marker, items };
        const second = { ...marker, id: 'c2', items: [{ record: 0, locator: '120' }] };
        const enriched = { ...page, citation_records: records, incomplete_fields: false,
            paragraphs: [{ ...paragraph, citations: [first] }, { ...paragraph, id: 'p2', citations: [second] }] };
        expect(checkPage(enriched)).toMatchObject({ data: enriched });
        expect(isWordDocument(packet(first, records))).toBe(true);
        for (const reason of ['invalid', 'display_unverified', 'too_large']) {
            expect(isWordDocument(packet({ ...citation, reason }, []))).toBe(true);
        }
        expect(isWordDocument(packet({ ...citation, items: [{ reason: 'invalid' }] }, []))).toBe(true);
        expect(isWordDocument(packet({ ...citation, items: Array(128).fill(slot) }))).toBe(true);
        for (const bad of [
            packet(marker, null), packet(marker, []), packet(marker, records), packet(citation, []),
            packet({ ...marker, items: [] }), packet({ ...marker, items: Array(129).fill(slot) }),
            packet({ ...marker, items: [{ record: 1 }] }), packet({ ...marker, reason: 'invalid' }),
            packet({ ...citation, reason: 'missing' }, []), packet({ ...marker, start: 2 }),
            { ...packet(marker), citation_records: undefined }, { ...packet(marker), paragraphs: undefined },
            { ...packet(marker), paragraphs: [{ ...paragraph, text: '(Lee)(Lee)', citations: [{ ...marker, start: 0 }, { ...marker, start: 5 }] }] },
        ]) expect(isWordDocument(bad)).toBe(false);
    });

    it.each([
        { limit: 32_000, affixes: false }, { limit: 256_000, affixes: false },
        { limit: 32_000, affixes: true }, { limit: 256_000, affixes: true },
    ])('charges exactly $limit extra bytes including marker and array framing (affixes=$affixes)', ({ limit, affixes }) => {
        const citation_records = Array.from({ length: limit / 8000 }, (_, i) => ({
            uris, itemData: { title: String(i) + '💡'.repeat(1800) },
        }));
        const items = citation_records.map((_, record) => ({ ...slot, record,
            ...(affixes && { prefix: 'see', suffix: ' et al.', incomplete: true }) }));
        const paragraphs = [{ ...paragraph, citations: [{ ...citation, items }] }];
        const tool = limit === 32_000;
        const base = tool ? page : { paragraphs: [paragraph] };
        const data = { ...base, paragraphs, citation_records, ...(tool && { incomplete_fields: true }) };
        const validate = () => tool ? !checkPage(data).error_code : isWordDocument({ ...document, ...data });
        let room = limit + bytes(base) - bytes(data);
        for (const [i, entry] of citation_records.entries()) {
            const padding = Math.floor(room / (citation_records.length - i));
            entry.itemData.title += 'x'.repeat(padding);
            room -= padding;
        }
        expect(bytes(data) - bytes(base)).toBe(limit);
        expect(validate()).toBe(true);
        citation_records[0].itemData.title += 'x';
        expect(validate()).toBe(false);
    });

    it('does not borrow from the extension for prose', () => {
        const data = { ...page, paragraphs: [{ id: 'p1', text: '💡'.repeat(1250) }], incomplete_fields: true };
        expect(checkPage(data)).toMatchObject({ data });
        expect(checkPage({ ...data, incomplete_fields: 1 }).error_code).toBe('operation_failed');
        data.paragraphs[0].text += 'x';
        expect(checkPage(data).error_code).toBe('operation_failed');
        const paragraphs = [{ ...paragraph, citations: [marker], text: paragraph.text + 'x'.repeat(512_000) }];
        expect(isWordDocument({ ...document, paragraphs, citation_records: [record] })).toBe(false);
    });

    it('rejects a page over the ordinary JSON allowance even with space for records', () => {
        const dense = Array.from({ length: 350 }, (_, i) => ({ id: 'p' + i, text: '', partial: true, offset: 0 }));
        expect(bytes({ ...page, paragraphs: dense })).toBeGreaterThan(16_000);
        const reply = checkPage({ ...page, paragraphs: dense, citation_records: [] });
        expect(reply.error_code).toBe('operation_failed');
    });
});
