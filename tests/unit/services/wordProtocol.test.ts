import { describe, expect, it } from 'vitest';
import {
    checkedWordResponse, isWordCitationItem, isWordCitationRecord, isWordDocument, isWordState, validWordContext, validWordParams,
    type WordDocument, type WSWordRequest,
} from '@beaver/agent-core/protocol/wordProtocol';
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
        data.paragraphs[0].text += 'x'.repeat(16_000 - Buffer.byteLength(JSON.stringify(data)));
        expect(check(data)).toEqual({ type: 'word_response', op: read.op, request_id: read.request_id, data });
        for (const invalid of [{ remaining: -1 }, { remaining: 0.5 }, { next: 'p1' }, { field: 'private' },
            { paragraphs: [{ ...paragraph, native_id: 'private' }] }]) {
            expect(check({ ...data, ...invalid }).error_code).toBe('operation_failed');
        }
        data.paragraphs[0].text += 'x';
        expect(check(data).error_code).toBe('operation_failed');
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
    const checkPage = (data: unknown, catalogue = true) => checkedWordResponse(read, {
        type: 'word_response', op: read.op, request_id: read.request_id, data,
    }, catalogue);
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
            { ...slot, locator: null }, { ...slot, prefix: 'see' }, { ...slot, 'author-only': 0 },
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
        expect(checkPage(enriched, false)).toMatchObject({ data: {
            ...page, paragraphs: [paragraph, { ...paragraph, id: 'p2', citations: [{ ...citation, id: 'c2' }] }],
        } });
        expect(isWordDocument(packet(first, records))).toBe(true);
        expect(isWordDocument(packet(first, records), false)).toBe(false);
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

    it.each([32_000, 256_000])('charges exactly %i extra bytes including marker and array framing', limit => {
        const citation_records = Array.from({ length: limit / 8000 }, (_, i) => ({
            uris, itemData: { title: String(i) + '💡'.repeat(1800) },
        }));
        const items = citation_records.map((_, record) => ({ ...slot, record }));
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

    it('does not borrow from the extension for prose and strips the page-only flag on downgrade', () => {
        const data = { ...page, paragraphs: [{ id: 'p1', text: '💡'.repeat(1250) }], incomplete_fields: true };
        expect(checkPage(data)).toMatchObject({ data });
        expect(checkPage(data, false)).not.toHaveProperty('data.incomplete_fields');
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
