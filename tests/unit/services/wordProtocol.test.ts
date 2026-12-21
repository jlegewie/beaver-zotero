import { describe, expect, it } from 'vitest';
import {
    checkedWordResponse, isWordDocument, isWordState, validWordContext, validWordParams,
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
