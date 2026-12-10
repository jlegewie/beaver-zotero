import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockSupabase } = vi.hoisted(() => ({
    mockSupabase: {
        auth: {
            getSession: vi.fn(),
            refreshSession: vi.fn(),
        },
    },
}));

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: mockSupabase,
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { ApiService } from '@beaver/agent-core/transport/apiService';
import { setCredentialAdapter } from '@beaver/agent-core/transport/credentials';
import { getRuntimeAdapter, setRuntimeAdapter } from '@beaver/agent-core/platform/runtime';
import {
    decodeBase64ToInt8,
    EmbeddingsService,
} from '@beaver/agent-core/transport/clients/embeddingsService';
import {
    updateRunWithPartDelta,
    updateRunWithToolCallArgsDelta,
} from '@beaver/agent-core/run-state/atoms';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { ApiError } from '@beaver/agent-core/types/apiErrors';
import { fillRequestBody, isPayloadRequiredError } from '../../../src/services/tableFills/tableFillApi';
import { gzipString } from '../../../src/utils/gzip';

function makeRun(id: string): AgentRun {
    return {
        id,
        user_id: 'u1',
        thread_id: 't1',
        agent_name: 'beaver',
        user_prompt: { content: 'hi' },
        status: 'running',
        model_messages: [],
        model_name: 'model',
        created_at: '2026-01-01T00:00:00.000Z',
        consent_to_share: false,
    };
}

describe('Streaming delta run-state reducers', () => {
    it('appends text and thinking part deltas without dropping ordering', () => {
        let run = makeRun('run-1');

        run = updateRunWithPartDelta(run, {
            type: 'part_delta',
            run_id: 'run-1',
            message_index: 0,
            part_index: 0,
            part_kind: 'thinking',
            content_delta: 'Plan: ',
        });
        run = updateRunWithPartDelta(run, {
            type: 'part_delta',
            run_id: 'run-1',
            message_index: 0,
            part_index: 0,
            part_kind: 'thinking',
            content_delta: 'check PDF.',
        });
        run = updateRunWithPartDelta(run, {
            type: 'part_delta',
            run_id: 'run-1',
            message_index: 0,
            part_index: 1,
            part_kind: 'text',
            content_delta: 'Hello ',
        });
        run = updateRunWithPartDelta(run, {
            type: 'part_delta',
            run_id: 'run-1',
            message_index: 0,
            part_index: 1,
            part_kind: 'text',
            content_delta: 'world!',
        });

        const parts = run.model_messages[0].parts as any[];
        expect(parts).toHaveLength(2);
        expect(parts[0]).toMatchObject({ part_kind: 'thinking', content: 'Plan: check PDF.' });
        expect(parts[1]).toMatchObject({ part_kind: 'text', content: 'Hello world!' });
    });

    it('applies set and append deltas onto a tool call streaming_args object', () => {
        let run: AgentRun = {
            ...makeRun('run-2'),
            model_messages: [
                {
                    kind: 'response',
                    parts: [
                        {
                            part_kind: 'tool-call',
                            tool_call_id: 'tc-1',
                            tool_name: 'edit_note',
                            args: {},
                        },
                    ],
                },
            ],
        };

        run = updateRunWithToolCallArgsDelta(run, {
            type: 'tool_call_args_delta',
            run_id: 'run-2',
            tool_call_id: 'tc-1',
            set: { note_key: 'N1', title: 'Summary' },
            append: { content: 'First line\n' },
        });
        run = updateRunWithToolCallArgsDelta(run, {
            type: 'tool_call_args_delta',
            run_id: 'run-2',
            tool_call_id: 'tc-1',
            append: { content: 'Second line' },
        });

        const parts = run.model_messages[0].parts as any[];
        expect(parts[0].streaming_args).toEqual({
            note_key: 'N1',
            title: 'Summary',
            content: 'First line\nSecond line',
        });
    });
});

describe('ApiService ETag conditional GET cache', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    let service: ApiService;

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        mockSupabase.auth.getSession.mockResolvedValue({
            data: { session: { access_token: 'tok', expires_at: Math.floor(Date.now() / 1000) + 3600 } },
            error: null,
        });
        service = new ApiService('https://api.example.test');
    });

    afterEach(() => {
        setCredentialAdapter(undefined);
        vi.unstubAllGlobals();
    });

    it('sends If-None-Match and returns a fresh parsed copy on 304 Not Modified', async () => {
        fetchMock
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ items: [{ id: 1 }] }), {
                    status: 200,
                    headers: { ETag: '"v1"' },
                }),
            )
            .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: '"v1"' } }));

        const first = await service.get<{ items: { id: number }[] }>('/api/v1/threads/starred', { etagCache: true });
        first.items.push({ id: 999 }); // caller mutation must not poison cache

        const second = await service.get<{ items: { id: number }[] }>('/api/v1/threads/starred', { etagCache: true });
        expect(fetchMock.mock.calls[1][1].headers['If-None-Match']).toBe('"v1"');
        expect(second).toEqual({ items: [{ id: 1 }] });
    });

    it('does not reuse ETag entries across account generations', async () => {
        let generation = 1;
        setCredentialAdapter({ auth: mockSupabase.auth as any, getGeneration: () => generation });

        fetchMock
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ user: 'A' }), {
                    status: 200,
                    headers: { ETag: '"etag-a"' },
                }),
            )
            .mockResolvedValueOnce(
                new Response(JSON.stringify({ user: 'B' }), {
                    status: 200,
                    headers: { ETag: '"etag-b"' },
                }),
            );

        await service.get('/api/v1/threads/starred', { etagCache: true });
        generation = 2;
        const second = await service.get('/api/v1/threads/starred', { etagCache: true });

        expect(fetchMock.mock.calls[1][1].headers['If-None-Match']).toBeUndefined();
        expect(second).toEqual({ user: 'B' });
    });
});

describe('EmbeddingsService compact encoding and gzip requests', () => {
    let fetchMock: ReturnType<typeof vi.fn>;
    const savedAdapter = getRuntimeAdapter();

    beforeEach(() => {
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        mockSupabase.auth.getSession.mockResolvedValue({
            data: { session: { access_token: 'tok', expires_at: Math.floor(Date.now() / 1000) + 3600 } },
            error: null,
        });
        setRuntimeAdapter({
            ...savedAdapter,
            gzipEncode: (text: string) => gzipString(text),
        });
    });

    afterEach(() => {
        setRuntimeAdapter(savedAdapter);
        vi.unstubAllGlobals();
    });

    it('round-trips full signed int8 range (-128..127) through decodeBase64ToInt8', () => {
        const expected = Int8Array.from({ length: 256 }, (_, i) => i - 128);
        const b64 = Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength).toString('base64');
        expect(Array.from(decodeBase64ToInt8(b64))).toEqual(Array.from(expected));
    });

    it('compresses large embedding requests with gzip and decodes int8_base64 responses', async () => {
        const service = new EmbeddingsService('https://api.example.test');
        const vecA = new Int8Array([-128, -1, 0, 127]);
        const vecB = new Int8Array([10, -20, 30, -40]);
        const packed = new Uint8Array(8);
        packed.set(new Uint8Array(vecA.buffer), 0);
        packed.set(new Uint8Array(vecB.buffer), 4);
        const b64 = Buffer.from(packed).toString('base64');

        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    encoding: 'int8_base64',
                    model: 'test-model',
                    dimensions: 4,
                    item_ids: [101, 202],
                    embeddings_b64: b64,
                }),
                { status: 200 },
            ),
        );

        const longText = 'Academic abstract text about econometrics and causal inference. '.repeat(30);
        const result = await service.generateEmbeddings([longText, longText], [101, 202]);

        expect(fetchMock.mock.calls[0][1].headers['Content-Encoding']).toBe('gzip');
        expect(fetchMock.mock.calls[0][1].body).toBeInstanceOf(Uint8Array);
        expect(result.model).toBe('test-model');
        expect(result.embeddings).toHaveLength(2);
        expect(result.embeddings[0].item_id).toBe(101);
        expect(Array.from(result.embeddings[0].embedding)).toEqual([-128, -1, 0, 127]);
        expect(result.embeddings[1].item_id).toBe(202);
        expect(Array.from(result.embeddings[1].embedding)).toEqual([10, -20, 30, -40]);
    });

    it('falls back to uncompressed JSON and latches off gzip when an older backend answers 415', async () => {
        const service = new EmbeddingsService('https://api.example.test');
        const legacyResponse = {
            model: 'legacy-model',
            embeddings: [{ item_id: 1, embedding: [1, -2, 3], dimensions: 3 }],
        };

        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Unsupported Media Type' }), { status: 415 }))
            .mockResolvedValueOnce(new Response(JSON.stringify(legacyResponse), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify(legacyResponse), { status: 200 }));

        const longText = 'x'.repeat(2000);
        const first = await service.generateEmbeddings([longText], [1]);
        expect(first).toEqual(legacyResponse);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0][1].headers['Content-Encoding']).toBe('gzip');
        expect(fetchMock.mock.calls[1][1].headers['Content-Encoding']).toBeUndefined();

        // Second call goes straight to uncompressed JSON without retrying 415
        await service.generateEmbeddings([longText], [1]);
        expect(fetchMock).toHaveBeenCalledTimes(3);
        expect(fetchMock.mock.calls[2][1].headers['Content-Encoding']).toBeUndefined();
    });

    it('decodes compact int8_base64 query embeddings', async () => {
        const service = new EmbeddingsService('https://api.example.test');
        const vec = new Int8Array([-64, 0, 64, 127]);
        const b64 = Buffer.from(vec.buffer).toString('base64');

        fetchMock.mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    encoding: 'int8_base64',
                    item_id: 0,
                    dimensions: 4,
                    embedding_b64: b64,
                }),
                { status: 200 },
            ),
        );

        const res = await service.generateQueryEmbedding('climate change');
        expect(res.item_id).toBe(0);
        expect(res.dimensions).toBe(4);
        expect(Array.from(res.embedding)).toEqual([-64, 0, 64, 127]);
    });

    it('aborts generateEmbeddingsWithRetry without retrying when account generation changes during async gzip compression', async () => {
        let generation = 1;
        setCredentialAdapter({ auth: mockSupabase.auth as any, getGeneration: () => generation });
        const gzipSpy = vi.fn(async (text: string) => {
            generation = 2; // Account switched while compressing
            return gzipString(text);
        });
        setRuntimeAdapter({
            ...savedAdapter,
            gzipEncode: gzipSpy,
        });

        const service = new EmbeddingsService('https://api.example.test');
        await expect(service.generateEmbeddingsWithRetry(['x'.repeat(2000)], [1], 3)).rejects.toMatchObject({
            code: 'ACCOUNT_CHANGED',
        });
        expect(gzipSpy).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();
        setCredentialAdapter(undefined);
    });
});

describe('TableFill doc_hash probe helpers', () => {
    it('omits content in fillRequestBody for doc_hash-only probes and includes it for full uploads', () => {
        const base = {
            table_title: 'T',
            row_id: 'r1',
            columns: [],
            price: 1,
            idempotency_key: 'k1',
        } as any;

        const probe = JSON.parse(fillRequestBody(base, { id: 'doc1', kind: 'pdf', docHash: 'abc123' }));
        expect(probe.document).toEqual({ id: 'doc1', kind: 'pdf', doc_hash: 'abc123' });
        expect('content' in probe.document).toBe(false);

        const full = JSON.parse(fillRequestBody(base, { id: 'doc1', kind: 'pdf', docHash: 'abc123', json: '{"ok":true}' }));
        expect(full.document).toEqual({ id: 'doc1', kind: 'pdf', doc_hash: 'abc123', content: { ok: true } });
    });

    it('identifies HTTP 409 payload_required errors', () => {
        expect(isPayloadRequiredError(new ApiError(409, 'Conflict', 'Payload required', 'payload_required'))).toBe(true);
        expect(isPayloadRequiredError(new ApiError(409, 'Conflict', 'Price changed', 'price_changed'))).toBe(false);
        expect(isPayloadRequiredError(new ApiError(400, 'Bad Request', 'Payload required', 'payload_required'))).toBe(false);
    });
});
