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

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

vi.mock('../../../src/services/agentDataProvider', () => ({
    handleZoteroDataRequest: vi.fn(),
    handleExternalReferenceCheckRequest: vi.fn(),
    handleZoteroDocumentRequest: vi.fn(),
    handleZoteroAttachmentPageImagesRequest: vi.fn(),
    handleZoteroAttachmentImageRequest: vi.fn(),
    handleZoteroViewImagesRequest: vi.fn(),
    handleZoteroAttachmentSearchRequest: vi.fn(),
    handleItemSearchByMetadataRequest: vi.fn(),
    handleItemSearchByTopicRequest: vi.fn(),
    handleResolveSearchFiltersRequest: vi.fn(),
    handleZoteroSearchRequest: vi.fn(),
    handleListItemsRequest: vi.fn(),
    handleListCollectionsRequest: vi.fn(),
    handleListTagsRequest: vi.fn(),
    handleListLibrariesRequest: vi.fn(),
    handleGetMetadataRequest: vi.fn(),
    handleGetAnnotationsRequest: vi.fn(),
    handleFindAnnotationsRequest: vi.fn(),
    handleAgentActionValidateRequest: vi.fn(),
    handleAgentActionExecuteRequest: vi.fn(),
    handleReadNoteRequest: vi.fn(),
}));

vi.mock('../../../react/agents/agentActions', () => ({
    toAgentAction: vi.fn((action) => action),
}));

import {
    AgentConnectionError,
    AgentService,
    AgentRunService,
    ConnectTimeoutError,
    HEARTBEAT_INTERVAL_MS,
    HEARTBEAT_TIMEOUT_CLOSE_CODE,
    HEARTBEAT_TIMEOUT_MS,
    HEARTBEAT_UPLOAD_TIMEOUT_MS,
} from '@beaver/agent-core/transport/agentService';
import { setBackendSocketFactory, setTransportConfig } from '@beaver/agent-core/transport/config';
import { ApiError } from '@beaver/agent-core/types/apiErrors';
import { logger } from '@beaver/agent-core/platform/logger';
import { loadThreadRuns } from '@beaver/agent-core/run-state/loadThreadRuns';
import type { WordDocument, WSWordRequest } from '@beaver/agent-core/protocol/wordProtocol';
import type { AgentRunRequest, WSCallbacks, WSRunCompleteEvent, WSRunCitationsEvent } from '@beaver/agent-core/protocol/agentProtocol';

class MockWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances: MockWebSocket[] = [];

    readonly url: string;
    readyState = MockWebSocket.CONNECTING;
    bufferedAmount = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    send = vi.fn();
    close = vi.fn((code?: number, reason?: string) => {
        this.readyState = MockWebSocket.CLOSING;
        this.closeCode = code;
        this.closeReason = reason;
    });
    closeCode?: number;
    closeReason?: string;

    constructor(url: string) {
        this.url = url;
        MockWebSocket.instances.push(this);
    }

    emitOpen(): void {
        this.readyState = MockWebSocket.OPEN;
        this.onopen?.(new Event('open'));
    }

    emitMessage(data: unknown): void {
        this.onmessage?.({
            data: JSON.stringify(data),
        } as MessageEvent);
    }

    emitClose(init: { code?: number; reason?: string; wasClean?: boolean } = {}): void {
        this.readyState = MockWebSocket.CLOSED;
        this.onclose?.({
            code: init.code ?? 1000,
            reason: init.reason ?? '',
            wasClean: init.wasClean ?? true,
        } as CloseEvent);
    }
}

function createCallbacks(): WSCallbacks {
    return {
        onReady: vi.fn(),
        onRequestAck: vi.fn(),
        onPart: vi.fn().mockResolvedValue(undefined),
        onToolReturn: vi.fn().mockResolvedValue(undefined),
        onToolCallProgress: vi.fn(),
        onToolCallArgsStream: vi.fn(),
        onRunComplete: vi.fn().mockResolvedValue(undefined),
        onStreamingDone: vi.fn(),
        onDone: vi.fn(),
        onThread: vi.fn(),
        onThreadName: vi.fn(),
        onError: vi.fn(),
        onWarning: vi.fn(),
        onAgentActions: vi.fn().mockResolvedValue(undefined),
        onRetry: vi.fn(),
        onMissingZoteroData: vi.fn(),
        onDeferredApprovalRequest: vi.fn(),
        onOpen: vi.fn(),
        onClose: vi.fn(),
    };
}

async function flushMicrotasks(ticks = 10): Promise<void> {
    for (let i = 0; i < ticks; i++) {
        await Promise.resolve();
    }
}

async function completeConnect(
    service: AgentService,
    callbacks: WSCallbacks,
    request: AgentRunRequest,
    frontendVersion?: string,
    supportsPromptContext?: boolean,
): Promise<MockWebSocket> {
    const initialCount = MockWebSocket.instances.length;
    const connectPromise = service.connect(request, callbacks, frontendVersion);

    // connect() awaits getWSAuthToken() (which awaits the mocked supabase
    // session) before `new WebSocket(...)` runs, so we need to flush the
    // microtask queue before the new socket instance appears.
    for (let i = 0; i < 20 && MockWebSocket.instances.length === initialCount; i++) {
        await Promise.resolve();
    }

    const socket = MockWebSocket.instances[initialCount];
    if (!socket) {
        throw new Error('Expected AgentService.connect() to create a WebSocket');
    }

    socket.emitOpen();
    await vi.advanceTimersByTimeAsync(50);
    socket.emitMessage({
        event: 'ready',
        supports_prompt_context: supportsPromptContext,
        subscription_status: 'active',
        processing_mode: 'fast',
        indexing_complete: true,
    });
    await connectPromise;

    return socket;
}

describe('AgentService reconnect handling', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        MockWebSocket.instances = [];
        vi.stubGlobal('WebSocket', MockWebSocket);

        mockSupabase.auth.getSession.mockReset();
        mockSupabase.auth.refreshSession.mockReset();
        mockSupabase.auth.getSession.mockResolvedValue({
            data: {
                session: {
                    access_token: 'token',
                    expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
            },
            error: null,
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it.each([true, false, undefined])('serializes prompt context for the negotiated server (supports_prompt_context=%s)', async supports => {
        const service = new AgentService('http://localhost:8000');
        const application_state = { kind: 'zotero', current_view: 'library', current_library_excluded: true } as const;
        const library_context = { libraries: [], indexing_status: { is_complete: true } };
        const client_context = { interface_language: 'de', time_zone: 'Europe/Berlin' };
        const user_prompt = { content: 'Question', application_state, library_context, client_context };
        const request: AgentRunRequest = {
            type: 'chat', run_id: 'run', thread_id: null, user_prompt,
            permissions: { confirm_credits: true, credit_confirm_threshold: null },
        };
        const socket = await completeConnect(service, createCallbacks(), request, undefined, supports);
        const chat = socket.send.mock.calls.map(([payload]) => JSON.parse(payload)).find(frame => frame.type === 'chat');
        expect(chat.user_prompt).toEqual({
            ...user_prompt,
            application_state: supports ? application_state : { ...application_state, ...library_context, ...client_context },
        });
        expect(request.user_prompt.application_state).not.toHaveProperty('libraries');
        service.close();
    });

    describe('Word document context', () => {
        const session_id = 'ba5adc23-71ef-42f0-ba34-adbc4c70c988';
        const document: WordDocument = {
            kind: 'word', session_id, revision: '64e4011e-b024-4ec1-81ed-0063b3817fc2',
            first_paragraph_id: 'p1', paragraph_count: 1, word_count: 2, citation_count: 0,
            incomplete_fields: false, headings: [], paragraphs: [{ id: 'p1', text: 'private prose' }],
        };
        const prompt = {
            content: 'Compare these', document,
            client_context: { interface_language: 'de' },
            application_state: {
                kind: 'word' as const, change_tracking_mode: 'Off', paragraph_id: 'p1',
                selection: { text: 'private', start_paragraph_id: 'p1', end_paragraph_id: 'p1' },
            },
            attachments: [{ type: 'word_selection' as const, text: 'private quote' }],
        };
        const read = {
            event: 'word_request', request_id: 'read', op: 'word_read',
            params: { session_id, run_id: 'run', handle: 'p1' },
        } satisfies WSWordRequest;
        const data = { session_id, paragraphs: [{ id: 'p1', text: 'private reply' }], remaining: 0 };
        const success = { type: 'word_response', request_id: 'read', op: 'word_read', data };
        const sent = (socket: MockWebSocket) => socket.send.mock.calls.map(([payload]) => JSON.parse(payload));

        beforeEach(() => {
            vi.mocked(logger).mockClear();
        });

        async function startWord(options: {
            service?: AgentService;
            user_prompt?: AgentRunRequest['user_prompt'];
            ready?: Record<string, unknown>;
            clientType?: string;
            features?: string[];
            retry_trigger?: 'user';
        } = {}) {
            const callbacks = createCallbacks();
            const service = options.service ?? new AgentService('http://localhost', {});
            const request = {
                type: 'chat', run_id: 'run', thread_id: 'thread', user_prompt: options.user_prompt ?? prompt,
                retry_trigger: options.retry_trigger,
            } as AgentRunRequest;
            const outcome = service.connect(request, callbacks, '99.0', options.clientType ?? 'word-addin',
                options.features ?? ['word_context_v2']).catch(error => error);
            await flushMicrotasks();
            const socket = MockWebSocket.instances.at(-1)!;
            socket.emitOpen();
            await vi.advanceTimersByTimeAsync(50);
            socket.emitMessage({ event: 'ready', ...(options.ready ?? { supports_word_context: true, supports_prompt_context: true }) });
            return { socket, callbacks, result: await outcome };
        }

        const features = ['word_context_v2', 'word_citation_catalogue_v1'];
        const ready = { supports_word_context: true, supports_prompt_context: true, supports_word_citation_catalogue: true };
        const entries = [{ uris: ['http://zotero.org/users/123456/items/LARK2222'], itemData: { title: 'private record' } }];
        const base = { id: 'c1', start: 0, label: '(Lark)' };
        const plain = [{ id: 'p1', text: base.label, citations: [base] }];
        const enriched = {
            paragraphs: [{ ...plain[0], citations: [{ ...base, items: [{ record: 0, locator: '47' }] }] }],
            citation_records: entries,
        };
        const withCitations = { ...prompt, document: { ...document, citation_count: 1, ...enriched } };
        const page = { ...data, ...enriched, incomplete_fields: true };

        it.each([
            { declared: features, ack: true, enabled: true },
            { declared: features, ack: false, enabled: false },
            { declared: features, ack: 'true', enabled: false },
            { declared: ['word_context_v2'], ack: true, enabled: false },
        ])('negotiates one catalogue policy for Send, reads and searches (case %#)', async ({ declared, ack, enabled }) => {
            const handle = vi.fn(async ({ request_id, op }) => ({ ...success, request_id, op, data: page }));
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const before = JSON.stringify([withCitations, page]);
            const { socket, callbacks } = await startWord({ service, user_prompt: withCitations, features: declared,
                ready: { ...ready, supports_word_citation_catalogue: ack } });
            expect(callbacks.onReady).toHaveBeenCalledWith(expect.objectContaining({ supports_word_citation_catalogue: enabled }));
            expect(sent(socket)[0].client_features).toEqual(declared);
            expect(sent(socket)[1].user_prompt.document).toEqual(enabled ? withCitations.document
                : { ...document, citation_count: 1, paragraphs: plain });
            expect(handle).not.toHaveBeenCalled();
            socket.emitMessage({ event: 'ready', ...ready, supports_word_citation_catalogue: !enabled });
            socket.emitMessage(read);
            socket.emitMessage({ ...read, request_id: 'search', op: 'word_search', params: { session_id, run_id: 'run', query: 'Lark' } });
            await flushMicrotasks(30);
            expect(handle).toHaveBeenCalledTimes(2);
            expect(handle).toHaveBeenCalledWith(read, expect.objectContaining({ wordCitationCatalogue: enabled }));
            expect(sent(socket).slice(2).map(reply => reply.data)).toEqual(Array(2).fill(enabled ? page : { ...data, paragraphs: plain }));
            expect(JSON.stringify([withCitations, page])).toBe(before);
            expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toMatch(/private|zotero\.org/);
        });

        const allFeatures = [...features, 'word_structure_v1'];
        const allReady = { ...ready, supports_word_structure: true };
        const structured = {
            structured: true as const, citation_records: entries,
            paragraphs: [{
                ...plain[0], structure: { cells: [{ table: 't1', row: 3, column: 5 }] },
                citations: [{ ...base, items: [{ record: 0, locator: '47', prefix: 'private prefix', suffix: 'private suffix', incomplete: true as const }] }],
            }],
        };
        const manuscript = { ...withCitations.document, ...structured };
        const structuredPage = { ...page, ...structured };

        it.each([
            { declared: allFeatures, server: allReady, expected: 'structure' },
            { declared: allFeatures, server: ready, expected: 'catalogue' },
            { declared: allFeatures, server: { ...ready, supports_word_structure: 'true' }, expected: 'catalogue' },
            { declared: features, server: allReady, expected: 'catalogue' },
            { declared: allFeatures, server: { ...allReady, supports_word_citation_catalogue: false }, expected: 'v2' },
            { declared: [features[0], allFeatures[2]], server: allReady, expected: 'v2' },
            { declared: [features[0]], server: ready, expected: 'v2' },
        ])('uses $expected for Send, read and search without changing the snapshot (case %#)', async ({ declared, server, expected }) => {
            const handle = vi.fn(async ({ request_id, op }) => ({ ...success, request_id, op, data: structuredPage }));
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const user_prompt = { ...prompt, document: manuscript };
            const before = JSON.stringify([user_prompt, structuredPage]);
            const { socket, callbacks } = await startWord({ service, user_prompt, features: declared, ready: server });
            const catalogue = expected !== 'v2';
            const enabled = expected === 'structure';
            expect(sent(socket)[0].client_features).toEqual(declared.includes(features[1]) ? declared : [features[0]]);
            expect(callbacks.onReady).toHaveBeenCalledWith(expect.objectContaining({
                supports_word_context: true, supports_word_citation_catalogue: catalogue, supports_word_structure: enabled,
            }));
            expect(sent(socket)[1].user_prompt.document).toEqual(enabled ? manuscript :
                catalogue ? withCitations.document : { ...document, citation_count: 1, paragraphs: plain });
            socket.emitMessage({ event: 'ready', ...allReady, supports_word_structure: !enabled });
            socket.emitMessage(read);
            socket.emitMessage({ ...read, request_id: 'search', op: 'word_search', params: { session_id, run_id: 'run', query: 'Lark' } });
            await flushMicrotasks(30);
            expect(handle).toHaveBeenCalledTimes(2);
            for (const op of ['word_read', 'word_search']) {
                expect(handle).toHaveBeenCalledWith(expect.objectContaining({ op }), expect.objectContaining({
                    wordStructure: enabled, wordCitationCatalogue: catalogue,
                }));
            }
            const expectedPage = enabled ? structuredPage : catalogue ? page : { ...data, paragraphs: plain };
            expect(sent(socket).slice(2).map(reply => reply.data)).toEqual([expectedPage, expectedPage]);
            expect(JSON.stringify([user_prompt, structuredPage])).toBe(before);
            expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toMatch(/private|zotero\.org|structure":|paragraphs|citation_records/);
        });

        it.each([true, false])('respects the outline flag on capable sockets (structured=%s)', async enabled => {
            const handle = vi.fn(async () => ({ ...success, data: structuredPage }));
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const outline = { ...document, paragraphs: undefined, ...(enabled && { structured: true as const }) };
            const { socket } = await startWord({ service, user_prompt: { ...prompt, document: outline }, features: allFeatures, ready: allReady });
            expect(sent(socket)[1].user_prompt.document).toEqual(outline);
            socket.emitMessage(read);
            await flushMicrotasks();
            expect(handle).toHaveBeenCalledWith(read, expect.objectContaining({ wordStructure: enabled }));
            expect(sent(socket)[2].data).toEqual(enabled ? structuredPage : page);
        });

        it.each([ready, { ...ready, supports_word_citation_catalogue: false }])('rejects invalid structure before downgrade (case %#)', async server => {
            const paragraphs = [{ ...plain[0], citations: [{ ...base, items: [{ record: 0, prefix: 'private\n' }] }] }];
            const failed = await startWord({ features: allFeatures, ready: server,
                user_prompt: { ...prompt, document: { ...manuscript, paragraphs } } });
            expect(failed.result).toBeInstanceOf(Error);
            expect(sent(failed.socket)).toHaveLength(1);
            const handle = vi.fn(async () => ({ ...success, data: { ...structuredPage, paragraphs } }));
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const { socket } = await startWord({ service, features: allFeatures, ready: server });
            socket.emitMessage(read);
            await flushMicrotasks();
            const reply = sent(socket)[2];
            expect(reply.error_code).toBe('operation_failed');
            expect(JSON.stringify([reply, vi.mocked(logger).mock.calls])).not.toMatch(/private|zotero\.org/);
        });

        it('requires Word v2 even if the server acknowledges the extension', async () => {
            for (const options of [{ features: allFeatures.slice(1) }, { clientType: 'zotero-plugin', features: allFeatures }]) {
                const { socket, result } = await startWord({ ...options, user_prompt: withCitations, ready: allReady });
                expect(result).toBeInstanceOf(Error);
                expect(sent(socket)).toMatchObject([{ type: 'auth', client_features: [] }]);
            }
        });

        it('rejects invalid local data before downgrade and never echoes it', async () => {
            const citation_records = [{ ...entries[0], native: 'private native ID' }];
            const user_prompt = { ...withCitations, document: { ...withCitations.document, citation_records } };
            const failed = await startWord({ user_prompt, features });
            expect(failed.result).toBeInstanceOf(Error);
            expect(sent(failed.socket)).toHaveLength(1);
            const handle = vi.fn(async () => ({ ...success, data: { ...page, citation_records } }));
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const { socket } = await startWord({ service, features });
            socket.emitMessage(read);
            await flushMicrotasks();
            const reply = sent(socket)[2];
            expect(reply.error_code).toBe('operation_failed');
            expect(JSON.stringify([vi.mocked(failed.callbacks.onError).mock.calls, reply, vi.mocked(logger).mock.calls])).not.toMatch(/private|zotero\.org/);
        });

        it('sends the intact snapshot and handles reads and literal searches without logging frames', async () => {
            const handle = vi.fn(async ({ request_id, op }) => ({ ...success, request_id, op }));
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const { socket, callbacks } = await startWord({ service });
            expect(callbacks.onReady).toHaveBeenCalledWith(expect.objectContaining({ supports_word_context: true }));
            expect(sent(socket)).toMatchObject([
                { type: 'auth', client_type: 'word-addin', client_features: ['word_context_v2'] },
                { type: 'chat', user_prompt: prompt },
            ]);
            socket.emitMessage(read);
            socket.emitMessage({
                event: 'word_request', request_id: 'search', op: 'word_search',
                params: { session_id, run_id: 'run', query: 'private search.*' },
            });
            await flushMicrotasks();
            expect(handle).toHaveBeenCalledWith(read, expect.objectContaining({ run: { runId: 'run', threadId: 'thread' } }));
            expect(sent(socket).slice(2)).toMatchObject([success, { ...success, request_id: 'search', op: 'word_search' }]);
            socket.emitMessage({ event: 'ask_user_question_request', question_id: 'q', questions: ['private quote'] });
            await flushMicrotasks();
            socket.onmessage?.({ data: 'private invalid json' } as MessageEvent);
            socket.emitClose({ reason: 'private close' });
            expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
        });

        it.each([
            { retry_trigger: 'user' }, { ready: {} }, { ready: { supports_word_context: 'true', supports_prompt_context: true } },
            { ready: { supports_word_context: true } }, { features: [] }, { features: ['word_context_v1'] },
            { clientType: 'zotero-plugin' }, { user_prompt: { ...prompt, is_resume: true } },
            { user_prompt: { ...prompt, resumes_run_id: 'parent' } },
            { user_prompt: { ...prompt, deferred_results: {} } },
            { user_prompt: { ...prompt, document: undefined } },
            { user_prompt: { ...prompt, application_state: undefined } },
            { user_prompt: { ...prompt, document: { ...document, revision: 'native-id' } } },
            { user_prompt: { ...prompt, library_context: { libraries: [] } } },
            { user_prompt: { ...prompt, attachments: [{ type: 'word_selection', text: '💡'.repeat(2001) }] } },
            { user_prompt: { ...prompt, application_state: { ...prompt.application_state, path: 'private' } } },
        ])('withholds an unnegotiated, resumed or invalid snapshot (case %#)', async options => {
            const { socket, callbacks, result } = await startWord(options);
            expect(result).toBeInstanceOf(Error);
            expect(callbacks.onReady).not.toHaveBeenCalled();
            expect(callbacks.onError).toHaveBeenCalledWith(expect.objectContaining({ type: 'word_context_unavailable' }));
            expect(sent(socket)).toMatchObject([{ type: 'auth' }]);
            if ('clientType' in options) expect(sent(socket)[0].client_features).toEqual([]);
        });

        it('sends an explicit quote without granting document access or logging the text', async () => {
            const handle = vi.fn();
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const user_prompt = { content: 'Explain', attachments: prompt.attachments };
            const { socket } = await startWord({ service, user_prompt });
            socket.emitMessage(read);
            await flushMicrotasks();
            expect(sent(socket).slice(1)).toMatchObject([
                { type: 'chat', user_prompt }, { type: 'word_response', error_code: 'access_denied' },
            ]);
            expect(handle).not.toHaveBeenCalled();
            expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
        });

        it('requires both negotiated flags and an explicit Word feature declaration', async () => {
            const { callbacks } = await startWord({ user_prompt: { content: 'Hello' }, features: [] });
            expect(callbacks.onReady).toHaveBeenCalledWith(expect.objectContaining({ supports_word_context: false }));
        });

        it('allows context-free chat but refuses requests with no consent, a stale owner or unsupported params', async () => {
            const handle = vi.fn();
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const { socket } = await startWord({ service });
            socket.emitMessage({ ...read, request_id: '1', op: 'read_document', params: {} });
            socket.emitMessage({ ...read, request_id: '2', params: { ...read.params, session_id: document.revision } });
            socket.emitMessage({ ...read, request_id: '3', params: { ...read.params, run_id: 'another' } });
            socket.emitMessage({ ...read, request_id: '4', params: { ...read.params, handle: 'p1!' } });
            socket.emitMessage({ ...read, request_id: '5', op: 'word_search', params: { session_id, run_id: 'run', query: 'x'.repeat(201) } });
            await flushMicrotasks(30);
            expect(sent(socket).slice(2).map(frame => frame.error_code)).toEqual([
                'unsupported_op', 'access_denied', 'access_denied', 'invalid_params', 'invalid_params',
            ]);
            const next = await startWord({ service, user_prompt: { content: 'Chat' }, ready: {} });
            next.socket.emitMessage(read);
            await flushMicrotasks();
            expect(sent(next.socket).slice(1)).toMatchObject([
                { type: 'chat', user_prompt: { content: 'Chat' } },
                { type: 'word_response', error_code: 'access_denied' },
            ]);
            expect(handle).not.toHaveBeenCalled();
        });

        it('rejects mismatched, oversized and failed replies without echoing exception text', async () => {
            const handle = vi.fn()
                .mockResolvedValueOnce({ ...success, request_id: 'wrong' })
                .mockResolvedValueOnce({ ...success, op: 'word_search' })
                .mockResolvedValueOnce({ ...success, data: { ...data, session_id: 'wrong' } })
                .mockResolvedValueOnce({ ...success, data: { ...data, paragraphs: [{ id: 'p1', text: '💡'.repeat(4000) }] } })
                .mockRejectedValueOnce(new Error('private exception'))
                .mockResolvedValueOnce({ ...success, data: null, error: 'private error', error_code: 'stale_target' });
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const { socket } = await startWord({ service });
            for (let i = 0; i < 6; i++) socket.emitMessage(read);
            await flushMicrotasks(40);
            const responses = sent(socket).slice(2);
            expect(responses.map(frame => frame.error_code)).toEqual([...Array(5).fill('operation_failed'), 'stale_target']);
            expect(JSON.stringify([responses, vi.mocked(logger).mock.calls])).not.toContain('private');
        });

        it.each(['done', 'cancel', 'reconnect'])('drops a pending reply after %s', async action => {
            const pending = Promise.withResolvers<typeof success>();
            const handle = vi.fn(() => pending.promise);
            const service = new AgentService('http://localhost', { word_request: { handle, errorResponse: vi.fn() } });
            const { socket } = await startWord({ service });
            socket.emitMessage(read);
            await flushMicrotasks();
            expect(handle).toHaveBeenCalledOnce();
            if (action === 'done') socket.emitMessage({ event: 'done' });
            if (action === 'cancel') void service.cancel();
            if (action === 'reconnect') await startWord({ service });
            await flushMicrotasks();
            pending.resolve(success);
            await flushMicrotasks();
            expect(MockWebSocket.instances.flatMap(sent).some(frame => frame.type === 'word_response')).toBe(false);
        });

        it('preserves historical prompt fields and omits malformed history bodies from diagnostics', async () => {
            const service = new AgentRunService('http://localhost');
            const runs = [{ id: 'run', user_prompt: prompt, model_messages: [], status: 'completed' }];
            vi.stubGlobal('fetch', vi.fn()
                .mockResolvedValueOnce(new Response(JSON.stringify({ runs })))
                .mockResolvedValueOnce(new Response('private prose', { headers: { ETag: 'bad' } }))
                .mockResolvedValueOnce(new Response('private prose', { status: 500 })));
            const history = await service.getThreadRuns('thread');
            expect((await loadThreadRuns('thread', { history })).runs[0].user_prompt).toEqual(prompt);
            await expect(service.getThreadRuns('thread')).rejects.toThrow('Invalid JSON response.');
            await expect(service.getRun('run')).rejects.toThrow();
            expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
        });
    });

    it.each([undefined, 1])(
        "requires admission v1 before sending a tail-asserting chat (server: %s)",
        async (version) => {
            const service = new AgentService("http://localhost:8000");
            const callbacks = createCallbacks();
            const request = {
                type: "chat",
                run_id: "run",
                thread_id: null,
                expected_tail_run_id: null,
                user_prompt: { content: "hello" },
            } as AgentRunRequest;
            const pending = service.connect(request, callbacks);
            const outcome = pending.catch((error) => error);
            await flushMicrotasks();
            const socket = MockWebSocket.instances[0];
            socket.emitOpen();
            socket.emitMessage({
                event: "ready",
                thread_admission_version: version,
                subscription_status: "active",
                processing_mode: "fast",
                indexing_complete: true,
            });
            await outcome;
            const sent = socket.send.mock.calls.map(([payload]) =>
                JSON.parse(payload),
            );
            expect(sent.some((payload) => payload.type === "chat")).toBe(
                version === 1,
            );
            if (version !== 1)
                expect(callbacks.onError).toHaveBeenCalledWith(
                    expect.objectContaining({
                        type: "thread_admission_unavailable",
                    }),
                );
            service.close();
        },
    );

    it.each([
        [false, "a run the client no longer wants: nothing is sent and the socket closes"],
        [true, "a run still wanted: the request is sent"],
    ])("asks right before sending the run request at ready (%s): %s", async (wanted) => {
        const service = new AgentService("http://localhost:8000");
        const callbacks = { ...createCallbacks(), shouldSendRequest: vi.fn(() => wanted) };
        const request = {
            type: "chat",
            run_id: "run",
            thread_id: null,
            expected_tail_run_id: null,
            user_prompt: { content: "hello" },
        } as AgentRunRequest;
        const pending = service.connect(request, callbacks);
        await flushMicrotasks();
        const socket = MockWebSocket.instances[0];
        socket.emitOpen();
        socket.emitMessage({
            event: "ready",
            thread_admission_version: 1,
            subscription_status: "active",
            processing_mode: "fast",
            indexing_complete: true,
        });
        await pending;
        const sent = socket.send.mock.calls.map(([payload]) => JSON.parse(payload));
        expect(callbacks.shouldSendRequest).toHaveBeenCalledOnce();
        expect(sent.some((payload) => payload.type === "chat")).toBe(wanted);
        expect(callbacks.onReady).toHaveBeenCalledTimes(wanted ? 1 : 0);
        if (!wanted) expect(socket.close).toHaveBeenCalledWith(1000, "Request withdrawn");
        service.close();
    });

    // The exported singleton is constructed with no URL, so its socket address
    // comes from the transport config at connect time.
    it('derives the socket URL from config registered after construction', () => {
        const service = new AgentService();
        setTransportConfig({
            apiBaseUrl: 'https://api.example.com',
            supabaseUrl: 'https://p.supabase.co',
            supabaseAnonKey: 'anon',
        });

        expect((service as any).getWebSocketUrl()).toBe('wss://api.example.com/api/v1/agents/beaver/run');
    });

    it('silently supersedes the old socket on reconnect and ignores its later close event', async () => {
        const service = new AgentService('https://api.example.com');
        const firstCallbacks = createCallbacks();
        const secondCallbacks = createCallbacks();
        const firstRequest = { type: 'first' } as AgentRunRequest;
        const secondRequest = { type: 'second' } as AgentRunRequest;

        const firstSocket = await completeConnect(service, firstCallbacks, firstRequest);
        const secondSocket = await completeConnect(service, secondCallbacks, secondRequest);

        expect(firstSocket.close).toHaveBeenCalledTimes(1);
        expect(firstSocket.close).toHaveBeenCalledWith(1000, 'Client closing');
        expect(firstCallbacks.onClose).not.toHaveBeenCalled();

        firstSocket.emitClose({
            code: 1011,
            reason: 'stale socket',
            wasClean: false,
        });

        secondSocket.emitMessage({
            event: 'part',
            run_id: 'run-2',
            message_index: 0,
            part_index: 0,
            part: { type: 'text', text: 'still streaming' },
        });
        await flushMicrotasks();

        expect(firstCallbacks.onClose).not.toHaveBeenCalled();
        expect(secondCallbacks.onClose).not.toHaveBeenCalled();
        expect(secondCallbacks.onPart).toHaveBeenCalledTimes(1);
    });

    it('delivers each citation frame with its own server-supplied run owner verbatim', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = { ...createCallbacks(), onRunCitations: vi.fn() };
        const socket = await completeConnect(service, callbacks, { type: 'chat', run_id: 'run-1' } as AgentRunRequest);
        const citations = [{ citation_id: 'c1', origin: { local_user_key: 'install', zotero_user_id: '42' } }];
        const complete: WSRunCompleteEvent = {
            event: 'run_complete', run_id: 'run-1', user_id: 'owner-1', citations,
            usage: null, cost: null, agent_actions: null,
        };
        const late: WSRunCitationsEvent = {
            event: 'run_citations', run_id: 'run-2', user_id: 'owner-2', citations,
        };
        const legacy: WSRunCitationsEvent = { event: 'run_citations', run_id: 'run-3', citations: [] };
        socket.emitMessage(complete);
        socket.emitMessage(late);
        socket.emitMessage(legacy);
        await flushMicrotasks(30);

        expect(callbacks.onRunComplete).toHaveBeenCalledWith(complete);
        expect(callbacks.onRunCitations.mock.calls).toStrictEqual([[late], [legacy]]);
    });

    it('notifies close once for an explicit client close and ignores the later socket event', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const request = { type: 'close-test' } as AgentRunRequest;

        const socket = await completeConnect(service, callbacks, request);

        service.close(1000, 'User cancelled');
        socket.emitClose({
            code: 1000,
            reason: 'User cancelled',
            wasClean: true,
        });

        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
        expect(callbacks.onClose).toHaveBeenCalledWith(1000, 'User cancelled', true);
    });

    it('notifies onClose for an unexpected transport close on the active socket', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const request = { type: 'close-test' } as AgentRunRequest;

        const socket = await completeConnect(service, callbacks, request);

        socket.emitClose({
            code: 1011,
            reason: 'transport lost',
            wasClean: false,
        });

        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
        expect(callbacks.onClose).toHaveBeenCalledWith(
            1011,
            'transport lost',
            false,
            expect.objectContaining({
                stage: 'mid_run',
                socketOpened: true,
                readyReceived: true,
                closeCode: 1011,
                // The socket opened and received the ready message, so both
                // timing measurements are available for diagnostics.
                wsUptimeMs: expect.any(Number),
                msSinceLastWsMessageMs: expect.any(Number),
            }),
        );
    });

    it('rejects connect() and notifies onClose when the socket closes before ready', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const request = { type: 'pre-ready-close-test' } as AgentRunRequest;

        const initialCount = MockWebSocket.instances.length;
        const connectPromise = service.connect(request, callbacks);
        // Attach a handler immediately so the eventual rejection (triggered
        // further down, once the mock socket exists) is never left unhandled.
        const connectOutcome = connectPromise.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
        );

        for (let i = 0; i < 20 && MockWebSocket.instances.length === initialCount; i++) {
            await Promise.resolve();
        }
        const socket = MockWebSocket.instances[initialCount];
        if (!socket) {
            throw new Error('Expected AgentService.connect() to create a WebSocket');
        }

        // The transport opens (so auth is sent) but the server rejects the
        // connection before the "ready" event — e.g. an invalid/expired token.
        socket.emitOpen();
        await vi.advanceTimersByTimeAsync(50);
        socket.emitClose({ code: 1008, reason: 'invalid token', wasClean: false });

        const outcome = await connectOutcome;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
            expect(outcome.error).toBeInstanceOf(Error);
            expect((outcome.error as Error).message).toContain('invalid token');
        }

        // The close details reach callers through onClose, not the rejection.
        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
        expect(callbacks.onClose).toHaveBeenCalledWith(
            1008,
            'invalid token',
            false,
            expect.objectContaining({
                stage: 'awaiting_ready',
                socketOpened: true,
                readyReceived: false,
                closeCode: 1008,
            }),
        );
    });

    it('distinguishes a 1006 opening failure from a socket that opened', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const initialCount = MockWebSocket.instances.length;
        const outcomePromise = service.connect(
            { type: 'refused-connection-test' } as AgentRunRequest,
            callbacks,
        ).then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
        );

        await flushMicrotasks();
        const socket = MockWebSocket.instances[initialCount];
        expect(socket).toBeDefined();
        socket.emitClose({ code: 1006, reason: '', wasClean: false });

        const outcome = await outcomePromise;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
            expect(outcome.error).toBeInstanceOf(AgentConnectionError);
            expect((outcome.error as AgentConnectionError).evidence).toMatchObject({
                stage: 'opening',
                socketOpened: false,
                readyReceived: false,
                closeCode: 1006,
                // Never opened, never received a message — no timing evidence.
                wsUptimeMs: null,
                msSinceLastWsMessageMs: null,
            });
        }
    });

    it('resolves a canceled pre-ready connect and allows the next run to connect', async () => {
        const service = new AgentService('https://api.example.com');
        const firstCallbacks = createCallbacks();
        const request = { type: 'cancel-handshake-test' } as AgentRunRequest;

        const initialCount = MockWebSocket.instances.length;
        const firstConnect = service.connect(request, firstCallbacks);
        const firstOutcome = firstConnect.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
        );

        for (let i = 0; i < 20 && MockWebSocket.instances.length === initialCount; i++) {
            await Promise.resolve();
        }
        const firstSocket = MockWebSocket.instances[initialCount];
        if (!firstSocket) {
            throw new Error('Expected AgentService.connect() to create a WebSocket');
        }

        // The transport is open and auth was sent, but the backend has not
        // emitted ready yet — cancelling in this handshake window must settle
        // the pending connect() instead of leaving it hanging.
        firstSocket.emitOpen();
        await vi.advanceTimersByTimeAsync(50);
        const cancelPromise = service.cancel(0);
        await vi.advanceTimersByTimeAsync(0);
        await cancelPromise;

        // An intentional client close is not a transport failure: the
        // pending connect resolves quietly.
        const outcome = await firstOutcome;
        expect(outcome.ok).toBe(true);

        const secondCallbacks = createCallbacks();
        const secondSocket = await completeConnect(service, secondCallbacks, request);
        expect(secondSocket).not.toBe(firstSocket);
        expect(secondCallbacks.onReady).toHaveBeenCalledTimes(1);
    });

    it('ignores a deferred cancel close when a newer connection has taken over', async () => {
        const service = new AgentService('https://api.example.com');
        const firstCallbacks = createCallbacks();
        const firstRequest = { type: 'first' } as AgentRunRequest;

        const firstSocket = await completeConnect(service, firstCallbacks, firstRequest);

        // cancel() sends the cancel message, then waits before closing.
        const cancelPromise = service.cancel(250);

        // A new run connects during that wait and supersedes the first
        // connection (bumping the connection generation).
        const secondCallbacks = createCallbacks();
        const secondRequest = { type: 'second' } as AgentRunRequest;
        const secondSocket = await completeConnect(service, secondCallbacks, secondRequest);
        expect(secondSocket).not.toBe(firstSocket);

        // When the deferred close finally fires, it must not tear down the
        // newer connection.
        await vi.advanceTimersByTimeAsync(300);
        await cancelPromise;

        expect(secondSocket.close).not.toHaveBeenCalled();
        expect(secondCallbacks.onClose).not.toHaveBeenCalled();

        // The newer connection is still fully functional.
        secondSocket.emitMessage({
            event: 'part',
            run_id: 'run-2',
            message_index: 0,
            part_index: 0,
            part: { type: 'text', text: 'still streaming' },
        });
        await flushMicrotasks();
        expect(secondCallbacks.onPart).toHaveBeenCalledTimes(1);
    });

    it('keeps a stopped run\'s socket open until the backend has ended the run', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const socket = await completeConnect(service, callbacks, { type: 'stop-settle', run_id: 'run-1' } as unknown as AgentRunRequest);

        let settled = false;
        const cancelling = service.cancel(2000, { closeOnEnd: true }).then(() => { settled = true; });
        // The cancel names its run, so the server stops that run even when the
        // cancel reaches it before the run's request.
        expect(JSON.parse(socket.send.mock.calls.at(-1)![0])).toEqual({ type: 'cancel', run_id: 'run-1' });

        // Past the old fixed flush: the backend is still persisting the run.
        await vi.advanceTimersByTimeAsync(400);
        expect(socket.close).not.toHaveBeenCalled();

        // What the stopped run produced, then the frame that ends it.
        socket.emitMessage({
            event: 'run_complete',
            run_id: 'run-1',
            usage: null,
            cost: null,
            citations: [{ citation_id: 'c1' }],
            agent_actions: null,
        });
        socket.emitMessage({ event: 'error', type: 'canceled', run_id: 'run-1', message: 'Stopped' });
        await flushMicrotasks();
        await cancelling;

        expect(settled).toBe(true);
        expect(callbacks.onRunComplete).toHaveBeenCalledWith(
            expect.objectContaining({ citations: [{ citation_id: 'c1' }] }),
        );
        expect(socket.close).toHaveBeenCalledWith(1000, 'User cancelled');
    });

    it('closes a stopped run\'s socket at the limit when the backend never ends the run', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const socket = await completeConnect(service, callbacks, { type: 'stop-cap' } as AgentRunRequest);

        const cancelling = service.cancel(2000, { closeOnEnd: true });
        await vi.advanceTimersByTimeAsync(1999);
        expect(socket.close).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        await cancelling;
        expect(socket.close).toHaveBeenCalledWith(1000, 'User cancelled');
    });

    it('lets a new run take over a socket still waiting for a stopped run to end', async () => {
        const service = new AgentService('https://api.example.com');
        const firstSocket = await completeConnect(service, createCallbacks(), { type: 'first' } as AgentRunRequest);

        let settled = false;
        const cancelling = service.cancel(2000, { closeOnEnd: true }).then(() => { settled = true; });

        const secondCallbacks = createCallbacks();
        const secondSocket = await completeConnect(service, secondCallbacks, { type: 'second' } as AgentRunRequest);
        await cancelling;

        // The wait ended with the connection it was for, not at the limit.
        expect(settled).toBe(true);
        expect(firstSocket.close).toHaveBeenCalled();
        expect(secondSocket.close).not.toHaveBeenCalled();
        expect(secondCallbacks.onClose).not.toHaveBeenCalled();
    });

    it('fails a connect attempt that never reaches ready via the backstop timeout', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const request = { type: 'timeout-test' } as AgentRunRequest;

        const initialCount = MockWebSocket.instances.length;
        const connectPromise = service.connect(request, callbacks);
        const connectOutcome = connectPromise.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
        );

        for (let i = 0; i < 20 && MockWebSocket.instances.length === initialCount; i++) {
            await Promise.resolve();
        }
        const socket = MockWebSocket.instances[initialCount];
        if (!socket) {
            throw new Error('Expected AgentService.connect() to create a WebSocket');
        }

        // The transport opens and auth is sent, but the server never responds
        // with ready, an error event, or a close.
        socket.emitOpen();
        await vi.advanceTimersByTimeAsync(50);
        await vi.advanceTimersByTimeAsync(20_000);

        const outcome = await connectOutcome;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
            // The error type is the only signal a timeout leaves behind: the
            // attempt is torn down with close code 1000, so callers cannot
            // tell it apart from a network outage by close code alone.
            expect(outcome.error).toBeInstanceOf(ConnectTimeoutError);
            expect((outcome.error as Error).message).toContain('timed out');
        }
        expect(callbacks.onClose).toHaveBeenCalledWith(1000, 'Connection attempt timed out', true);

        // The service recovered its state: a new connect succeeds.
        const secondCallbacks = createCallbacks();
        const secondSocket = await completeConnect(service, secondCallbacks, request);
        expect(secondSocket).not.toBe(socket);
        expect(secondCallbacks.onReady).toHaveBeenCalledTimes(1);
    });

    it.each([
        ['session_error', { error: { name: 'AuthRetryableFetchError' } }, 'retryable_fetch'],
        ['no_session', { data: { session: null } }, undefined],
        ['account_changed', Object.assign(new Error('private error'), { code: 'ACCOUNT_CHANGED' }), undefined],
        ['unexpected', Object.assign(new Error('private error'), { name: 'private name' }), 'other'],
    ] as const)('reports %s without copying raw SDK errors', async (reason, result, type) => {
        if (result instanceof Error) mockSupabase.auth.getSession.mockRejectedValueOnce(result);
        else mockSupabase.auth.getSession.mockResolvedValueOnce(result);
        const service = new AgentService('https://api.example.com');
        const error = await service.connect({ type: 'chat' } as AgentRunRequest, createCallbacks()).catch(e => e);
        expect(error.evidence.auth).toMatchObject({
            auth_stage: 'get_session', auth_failure_reason: reason, auth_error_type: type,
        });
        expect(JSON.stringify(error.evidence)).not.toContain('private');
        expect(MockWebSocket.instances).toHaveLength(0);
    });

    it('distinguishes an explicit refresh failure from an implicit session refresh', async () => {
        mockSupabase.auth.getSession.mockResolvedValueOnce({
            data: { session: { access_token: 'old', expires_at: Math.floor(Date.now() / 1000) + 10 } },
        });
        mockSupabase.auth.refreshSession.mockResolvedValueOnce({ error: { name: 'AuthApiError' } });
        const service = new AgentService('https://api.example.com');
        await expect(service.connect({ type: 'chat' } as AgentRunRequest, createCallbacks())).rejects.toMatchObject({
            evidence: { auth: {
                auth_stage: 'refresh_session', auth_failure_reason: 'refresh_failed', auth_error_type: 'auth_api',
            } },
        });
    });

    it('identifies a timeout that occurs while checking the auth session', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const request = { type: 'auth-timeout-test' } as AgentRunRequest;
        mockSupabase.auth.getSession.mockReturnValueOnce(new Promise(() => {}));

        const outcomePromise = service.connect(request, callbacks).then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
        );
        await vi.advanceTimersByTimeAsync(20_000);

        const outcome = await outcomePromise;
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
            expect(outcome.error).toBeInstanceOf(ConnectTimeoutError);
            expect((outcome.error as ConnectTimeoutError).evidence).toMatchObject({
                stage: 'auth',
                socketOpened: false,
                readyReceived: false,
                timedOut: true,
            });
        }
    });

    it('drops a queued done when the socket closes while run_complete is processing', async () => {
        const service = new AgentService('https://api.example.com');
        const callbacks = createCallbacks();
        const request = { type: 'queued-done-test' } as AgentRunRequest;

        // Hold the run_complete handler open so the queued `done` message
        // stays behind it in the message queue.
        let releaseRunComplete: () => void = () => {};
        const runCompleteGate = new Promise<void>((resolve) => {
            releaseRunComplete = resolve;
        });
        (callbacks.onRunComplete as ReturnType<typeof vi.fn>).mockImplementation(() => runCompleteGate);

        const socket = await completeConnect(service, callbacks, request);

        socket.emitMessage({
            event: 'run_complete',
            run_id: 'run-1',
            usage: null,
            cost: null,
            citations: null,
            agent_actions: null,
        });
        socket.emitMessage({ event: 'done' });
        await flushMicrotasks();

        // run_complete's handler is suspended awaiting onRunComplete, so the
        // queued `done` has not been dispatched yet.
        expect(callbacks.onRunComplete).toHaveBeenCalledTimes(1);
        expect(callbacks.onDone).not.toHaveBeenCalled();

        // The socket closes while that handler is still suspended. This
        // bumps the connection id via resetConnectionState().
        socket.emitClose({ code: 1000, reason: '', wasClean: true });

        // Now let the suspended run_complete handler resume. The queued
        // `done` handler runs next, but its stale-connection-id guard makes
        // it a no-op because the id no longer matches.
        releaseRunComplete();
        await flushMicrotasks();

        expect(callbacks.onRunComplete).toHaveBeenCalledTimes(1);
        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
        // A `done` that was queued behind a still-processing run_complete is
        // silently dropped once the socket has closed in the meantime. The
        // React layer's onClose handler finalizes the run itself and relies
        // on this behavior rather than expecting a late `done` event.
        expect(callbacks.onDone).not.toHaveBeenCalled();
    });

    it('includes close evidence only for a real socket close, not a client-initiated one', async () => {
        // A real transport close carries a `ConnectionFailureEvidence` object
        // as the 4th onClose argument.
        const serverCloseService = new AgentService('https://api.example.com');
        const serverCloseCallbacks = createCallbacks();
        await completeConnect(
            serverCloseService,
            serverCloseCallbacks,
            { type: 'server-close-test' } as AgentRunRequest,
        );
        const serverSocket = MockWebSocket.instances[MockWebSocket.instances.length - 1];
        serverSocket.emitClose({ code: 1011, reason: 'transport lost', wasClean: false });

        expect(serverCloseCallbacks.onClose).toHaveBeenCalledTimes(1);
        const serverCloseArgs = (serverCloseCallbacks.onClose as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(serverCloseArgs).toHaveLength(4);
        expect(serverCloseArgs[3]).toEqual(expect.objectContaining({ closeCode: 1011 }));

        // A client-initiated close (service.close(), including the deferred
        // close inside cancel()) reports wasClean=true unconditionally and
        // omits the evidence argument entirely, since there is no transport
        // failure to characterize. This is the contract the React layer's
        // onClose guard uses to tell a server close from a client close.
        const clientCloseService = new AgentService('https://api.example.com');
        const clientCloseCallbacks = createCallbacks();
        await completeConnect(
            clientCloseService,
            clientCloseCallbacks,
            { type: 'client-close-test' } as AgentRunRequest,
        );
        clientCloseService.close(1000, 'User cancelled');

        expect(clientCloseCallbacks.onClose).toHaveBeenCalledTimes(1);
        const clientCloseArgs = (clientCloseCallbacks.onClose as ReturnType<typeof vi.fn>).mock.calls[0];
        expect(clientCloseArgs).toHaveLength(3);
        expect(clientCloseArgs[2]).toBe(true);
        expect(clientCloseArgs[3]).toBeUndefined();
    });

    it('does not let a stale backstop timeout tear down a newer connection', async () => {
        const service = new AgentService('https://api.example.com');
        const firstCallbacks = createCallbacks();
        const request = { type: 'stale-timeout-test' } as AgentRunRequest;

        // The first attempt's auth-token lookup hangs indefinitely.
        mockSupabase.auth.getSession.mockReturnValueOnce(new Promise(() => {}));
        const initialCount = MockWebSocket.instances.length;
        const firstConnect = service.connect(request, firstCallbacks);
        const firstOutcome = firstConnect.then(
            () => ({ ok: true as const }),
            (error: unknown) => ({ ok: false as const, error }),
        );
        await flushMicrotasks();
        expect(MockWebSocket.instances.length).toBe(initialCount);

        // The user cancels while the token lookup is pending, then starts a
        // new run that connects normally.
        const cancelPromise = service.cancel(0);
        await vi.advanceTimersByTimeAsync(0);
        await cancelPromise;

        const secondCallbacks = createCallbacks();
        const secondSocket = await completeConnect(service, secondCallbacks, request);

        // When the abandoned attempt's backstop fires, it must not close the
        // newer connection or reject anything.
        await vi.advanceTimersByTimeAsync(20_000);
        expect(secondSocket.close).not.toHaveBeenCalled();
        expect(secondCallbacks.onClose).not.toHaveBeenCalled();

        // The abandoned attempt settles quietly rather than as a failure.
        const outcome = await firstOutcome;
        expect(outcome.ok).toBe(true);
    });
});

describe('AgentService unknown data-request events', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        MockWebSocket.instances = [];
        vi.stubGlobal('WebSocket', MockWebSocket);

        mockSupabase.auth.getSession.mockReset();
        mockSupabase.auth.refreshSession.mockReset();
        mockSupabase.auth.getSession.mockResolvedValue({
            data: {
                session: {
                    access_token: 'token',
                    expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
            },
            error: null,
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it('replies with an error for an unmatched *_request so the backend does not time out', async () => {
        const service = new AgentService('https://api.example.com', {});
        const socket = await completeConnect(
            service,
            createCallbacks(),
            { type: 'unknown-event' } as AgentRunRequest,
        );

        socket.emitMessage({
            event: 'resolve_population_request',
            request_id: 'req-1',
        });
        await flushMicrotasks();

        const sent = socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string));
        expect(sent).toEqual(expect.arrayContaining([
            expect.objectContaining({
                type: 'resolve_population',
                request_id: 'req-1',
                error: 'Unknown event type: resolve_population_request. Do not try this operation again.',
                error_code: 'internal_error',
            }),
        ]));
    });

    it('does not reply when the unknown event is not a request/response exchange', async () => {
        const service = new AgentService('https://api.example.com', {});
        const socket = await completeConnect(
            service,
            createCallbacks(),
            { type: 'unknown-event' } as AgentRunRequest,
        );
        const sentBefore = socket.send.mock.calls.length;

        socket.emitMessage({ event: 'some_new_notification' });
        await flushMicrotasks();

        expect(socket.send.mock.calls.length).toBe(sentBefore);
    });
});

describe('AgentService request acks and keepalives', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        MockWebSocket.instances = [];
        vi.stubGlobal('WebSocket', MockWebSocket);

        mockSupabase.auth.getSession.mockReset();
        mockSupabase.auth.refreshSession.mockReset();
        mockSupabase.auth.getSession.mockResolvedValue({
            data: {
                session: {
                    access_token: 'token',
                    expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
            },
            error: null,
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    /** Connect against a backend that advertises acks and (optionally) keepalives. */
    async function connectWithFlags(
        service: AgentService,
        callbacks: WSCallbacks,
        flags: { supports_request_acks?: boolean; supports_request_keepalive?: boolean },
    ): Promise<MockWebSocket> {
        const initialCount = MockWebSocket.instances.length;
        const connectPromise = service.connect({ type: 'unknown-event' } as AgentRunRequest, callbacks);
        for (let i = 0; i < 20 && MockWebSocket.instances.length === initialCount; i++) {
            await Promise.resolve();
        }
        const socket = MockWebSocket.instances[initialCount];
        if (!socket) throw new Error('Expected AgentService.connect() to create a WebSocket');
        socket.emitOpen();
        await vi.advanceTimersByTimeAsync(50);
        socket.emitMessage({
            event: 'ready',
            subscription_status: 'active',
            processing_mode: 'fast',
            indexing_complete: true,
            ...flags,
        });
        await connectPromise;
        return socket;
    }

    const sentMessages = (socket: MockWebSocket) =>
        socket.send.mock.calls.map(([raw]) => JSON.parse(raw as string));

    it('acks a request on arrival even while the message queue is blocked on a callback', async () => {
        const callbacks = createCallbacks();
        // A streamed part whose UI callback never settles blocks the serialized
        // message queue, the way an item load stuck behind a Zotero transaction does.
        callbacks.onPart = vi.fn(() => new Promise<void>(() => {}));
        const service = new AgentService('https://api.example.com', {});
        const socket = await connectWithFlags(service, callbacks, { supports_request_acks: true });

        socket.emitMessage({ event: 'part', run_id: 'run-1', part: {} });
        await flushMicrotasks();
        socket.emitMessage({ event: 'zotero_data_request', request_id: 'req-1' });
        await flushMicrotasks();

        const acks = sentMessages(socket).filter((m) => m.type === 'request_received');
        expect(acks).toHaveLength(1);
        expect(acks[0].request_id).toBe('req-1');
        // One message (the stuck part) is queued ahead of this request
        expect(acks[0].busy.queue_depth).toBe(1);
        expect(acks[0].busy.queue_oldest_ms).toBeGreaterThanOrEqual(0);
        expect(acks[0].busy.dispatch_lag_ms).toBeGreaterThanOrEqual(0);
    });

    it('sends keepalives every 5s while a request runs and stops once it is answered', async () => {
        let resolveHandler: (value: Record<string, any>) => void = () => {};
        const provider = {
            zotero_data_request: {
                handle: vi.fn(() => new Promise<Record<string, any>>((resolve) => { resolveHandler = resolve; })),
                errorResponse: () => ({ type: 'zotero_data', request_id: 'req-1', error: 'x' }),
            },
        };
        const service = new AgentService('https://api.example.com', provider);
        const socket = await connectWithFlags(service, createCallbacks(), {
            supports_request_acks: true,
            supports_request_keepalive: true,
        });

        socket.emitMessage({ event: 'zotero_data_request', request_id: 'req-1' });
        await flushMicrotasks();
        expect(provider.zotero_data_request.handle).toHaveBeenCalledTimes(1);
        // The handler receives the transport context
        const [, context] = provider.zotero_data_request.handle.mock.calls[0] as any[];
        expect(typeof context.receivedAt).toBe('number');
        expect(typeof context.reportPhase).toBe('function');

        await vi.advanceTimersByTimeAsync(5_000);
        await vi.advanceTimersByTimeAsync(5_000);
        let keepalives = sentMessages(socket).filter((m) => m.type === 'request_keepalive');
        expect(keepalives).toHaveLength(2);
        expect(keepalives[0]).toMatchObject({ request_id: 'req-1', phase: 'running' });
        expect(keepalives[0].elapsed_ms).toBeGreaterThanOrEqual(5_000);
        expect(keepalives[0].busy.queue_depth).toBe(0);

        // A handler-reported phase shows up in the next keepalive
        context.reportPhase('saving');
        await vi.advanceTimersByTimeAsync(5_000);
        keepalives = sentMessages(socket).filter((m) => m.type === 'request_keepalive');
        expect(keepalives[2].phase).toBe('saving');

        resolveHandler({ type: 'zotero_data', request_id: 'req-1', items: [] });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(15_000);
        keepalives = sentMessages(socket).filter((m) => m.type === 'request_keepalive');
        expect(keepalives).toHaveLength(3);
        // The response itself carries no keepalive/ack timing pollution
        const response = sentMessages(socket).find((m) => m.type === 'zotero_data');
        expect(response.request_id).toBe('req-1');
    });

    it('does not start a queued execute once the user stops the run', async () => {
        const pending: Array<() => void> = [];
        const provider = {
            agent_action_execute: {
                serialize: true,
                handle: vi.fn((event: any) => new Promise<Record<string, any>>((resolve) => {
                    pending.push(() => resolve({ type: 'agent_action_execute_response', request_id: event.request_id, success: true }));
                })),
                errorResponse: (event: any) => ({ type: 'agent_action_execute_response', request_id: event.request_id, success: false }),
            },
        };
        const service = new AgentService('https://api.example.com', provider);
        // A backend without run reattach: the run lives and dies with this socket.
        const socket = await connectWithFlags(service, createCallbacks(), {});

        socket.emitMessage({ event: 'agent_action_execute', request_id: 'exec-1' });
        socket.emitMessage({ event: 'agent_action_execute', request_id: 'exec-2' });
        await flushMicrotasks();
        expect(provider.agent_action_execute.handle).toHaveBeenCalledTimes(1);

        // Stop keeps the socket open while the backend ends the run.
        const cancelling = service.cancel(2000, { closeOnEnd: true });
        pending[0]();
        await flushMicrotasks();
        expect(provider.agent_action_execute.handle).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(2000);
        await cancelling;
    });

    it('reports a serialized execute as queued until the one ahead of it finishes', async () => {
        const pending: Array<(value: Record<string, any>) => void> = [];
        const provider = {
            agent_action_execute: {
                serialize: true,
                handle: vi.fn((event: any) => new Promise<Record<string, any>>((resolve) => {
                    pending.push(() => resolve({ type: 'agent_action_execute_response', request_id: event.request_id, success: true }));
                })),
                errorResponse: (event: any) => ({ type: 'agent_action_execute_response', request_id: event.request_id, success: false }),
            },
        };
        const service = new AgentService('https://api.example.com', provider);
        const socket = await connectWithFlags(service, createCallbacks(), {
            supports_request_acks: true,
            supports_request_keepalive: true,
        });

        socket.emitMessage({ event: 'agent_action_execute', request_id: 'exec-1' });
        socket.emitMessage({ event: 'agent_action_execute', request_id: 'exec-2' });
        await flushMicrotasks();
        expect(provider.agent_action_execute.handle).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(5_000);
        const phases = (id: string) =>
            sentMessages(socket).filter((m) => m.type === 'request_keepalive' && m.request_id === id).map((m) => m.phase);
        expect(phases('exec-1')).toEqual(['running']);
        expect(phases('exec-2')).toEqual(['queued']);

        pending[0]();
        await flushMicrotasks();
        expect(provider.agent_action_execute.handle).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(phases('exec-1')).toEqual(['running']);
        expect(phases('exec-2')).toEqual(['queued', 'running']);

        pending[1]();
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(phases('exec-2')).toEqual(['queued', 'running']);
    });

    it('keeps a request alive with the queued phase while the message queue is blocked', async () => {
        const callbacks = createCallbacks();
        callbacks.onPart = vi.fn(() => new Promise<void>(() => {}));
        const provider = {
            zotero_data_request: {
                handle: vi.fn(async () => ({ type: 'zotero_data', request_id: 'req-1', items: [] })),
                errorResponse: () => ({ type: 'zotero_data', request_id: 'req-1', error: 'x' }),
            },
        };
        const service = new AgentService('https://api.example.com', provider);
        const socket = await connectWithFlags(service, callbacks, {
            supports_request_acks: true,
            supports_request_keepalive: true,
        });

        socket.emitMessage({ event: 'part', run_id: 'run-1', part: {} });
        await flushMicrotasks();
        socket.emitMessage({ event: 'zotero_data_request', request_id: 'req-1' });
        await flushMicrotasks();
        // The handler never runs: the queue is stuck behind the part.
        expect(provider.zotero_data_request.handle).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(10_000);
        const keepalives = sentMessages(socket).filter((m) => m.type === 'request_keepalive');
        expect(keepalives.map((m) => m.phase)).toEqual(['queued', 'queued']);
        expect(keepalives[0].busy.queue_depth).toBe(2);
    });

    it('stops keepalives when the connection is closed and ignores frames from the old socket', async () => {
        let resolveHandler: (value: Record<string, any>) => void = () => {};
        const provider = {
            zotero_data_request: {
                handle: vi.fn(() => new Promise<Record<string, any>>((resolve) => { resolveHandler = resolve; })),
                errorResponse: () => ({ type: 'zotero_data', request_id: 'req-1', error: 'x' }),
            },
        };
        const service = new AgentService('https://api.example.com', provider);
        const oldSocket = await connectWithFlags(service, createCallbacks(), {
            supports_request_acks: true,
            supports_request_keepalive: true,
        });
        oldSocket.emitMessage({ event: 'zotero_data_request', request_id: 'req-1' });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(sentMessages(oldSocket).filter((m) => m.type === 'request_keepalive')).toHaveLength(1);

        service.close();
        const newSocket = await connectWithFlags(service, createCallbacks(), {
            supports_request_acks: true,
            supports_request_keepalive: true,
        });

        // The hung handler's keepalive must not reach the replacement socket.
        await vi.advanceTimersByTimeAsync(15_000);
        expect(sentMessages(newSocket).filter((m) => m.type === 'request_keepalive')).toHaveLength(0);

        // A frame buffered on the closed socket is neither acked nor queued.
        oldSocket.emitMessage({ event: 'zotero_data_request', request_id: 'req-stale' });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(5_000);
        const onNewSocket = sentMessages(newSocket);
        expect(onNewSocket.find((m) => m.request_id === 'req-stale')).toBeUndefined();
        const newAck = onNewSocket.filter((m) => m.type === 'request_received');
        expect(newAck).toHaveLength(0);

        resolveHandler({ type: 'zotero_data', request_id: 'req-1', items: [] });
        await flushMicrotasks();
    });

    it('does not let a handler from a reset connection shift the new queue accounting', async () => {
        let resolveOld: (value: Record<string, any>) => void = () => {};
        const provider = {
            zotero_data_request: {
                handle: vi.fn(() => new Promise<Record<string, any>>((resolve) => { resolveOld = resolve; })),
                errorResponse: () => ({ type: 'zotero_data', request_id: 'x', error: 'x' }),
            },
        };
        const service = new AgentService('https://api.example.com', provider);
        const oldSocket = await connectWithFlags(service, createCallbacks(), { supports_request_acks: true });
        oldSocket.emitMessage({ event: 'zotero_data_request', request_id: 'old-1' });
        await flushMicrotasks();

        service.close();
        const callbacks = createCallbacks();
        callbacks.onPart = vi.fn(() => new Promise<void>(() => {}));
        const newSocket = await connectWithFlags(service, callbacks, { supports_request_acks: true });

        // New connection: a stuck part, then a request whose ack sees depth 1.
        newSocket.emitMessage({ event: 'part', run_id: 'run-2', part: {} });
        await flushMicrotasks();
        newSocket.emitMessage({ event: 'zotero_data_request', request_id: 'new-1' });
        await flushMicrotasks();

        // The old connection's handler settles now; it must shift only its own array.
        resolveOld({ type: 'zotero_data', request_id: 'old-1', items: [] });
        await flushMicrotasks();

        newSocket.emitMessage({ event: 'zotero_data_request', request_id: 'new-2' });
        await flushMicrotasks();

        const acks = sentMessages(newSocket).filter((m) => m.type === 'request_received');
        expect(acks.map((m) => [m.request_id, m.busy.queue_depth])).toEqual([
            ['new-1', 1],
            ['new-2', 2],
        ]);
    });

    it('does not send keepalives to a backend that does not advertise them', async () => {
        let resolveHandler: (value: Record<string, any>) => void = () => {};
        const provider = {
            zotero_data_request: {
                handle: vi.fn(() => new Promise<Record<string, any>>((resolve) => { resolveHandler = resolve; })),
                errorResponse: () => ({ type: 'zotero_data', request_id: 'req-1', error: 'x' }),
            },
        };
        const service = new AgentService('https://api.example.com', provider);
        const socket = await connectWithFlags(service, createCallbacks(), { supports_request_acks: true });

        socket.emitMessage({ event: 'zotero_data_request', request_id: 'req-1' });
        await flushMicrotasks();
        await vi.advanceTimersByTimeAsync(20_000);
        expect(sentMessages(socket).filter((m) => m.type === 'request_keepalive')).toHaveLength(0);
        expect(sentMessages(socket).filter((m) => m.type === 'request_received')).toHaveLength(1);

        resolveHandler({ type: 'zotero_data', request_id: 'req-1', items: [] });
        await flushMicrotasks();
    });
});

it("keeps admission metadata across the history REST adapter", async () => {
    const service = new AgentRunService("http://localhost:8000");
    vi.spyOn(service as any, "get").mockResolvedValue({
        runs: [],
        agent_actions: null,
        tail_run_id: "hidden-tail",
        activity: { state: "active", run_id: "reserved" },
    });
    expect(await service.getThreadRuns("thread", true)).toEqual({
        runs: [],
        agent_actions: null,
        tail_run_id: "hidden-tail",
        activity: { state: "active", run_id: "reserved" },
    });
});

describe("AgentRunService.getThreadActivity", () => {
    const busy = { tail_run_id: "tail", activity: { state: "active", run_id: "reserved" } };

    it("reads the activity endpoint without loading history", async () => {
        const service = new AgentRunService("http://localhost:8000");
        const get = vi.spyOn(service as any, "get").mockResolvedValue(busy);
        expect(await service.getThreadActivity("thread")).toEqual(busy);
        expect(get).toHaveBeenCalledOnce();
        expect(get.mock.calls[0][0]).toBe("/api/v1/agents/beaver/threads/thread/activity");
    });

    it("falls back to the history endpoint once a server answers 404", async () => {
        const service = new AgentRunService("http://localhost:8000");
        const get = vi.spyOn(service as any, "get").mockImplementation(async (endpoint: any) => {
            if (endpoint.endsWith("/activity")) throw new ApiError(404, "Not Found");
            return { runs: [{ id: "tail" }], agent_actions: null, ...busy };
        });
        expect(await service.getThreadActivity("thread")).toEqual(busy);
        expect(await service.getThreadActivity("thread")).toEqual(busy);
        expect(get.mock.calls.map(([endpoint]) => endpoint)).toEqual([
            "/api/v1/agents/beaver/threads/thread/activity",
            "/api/v1/agents/beaver/threads/thread/runs?slim=true",
            "/api/v1/agents/beaver/threads/thread/runs?slim=true",
        ]);
    });

    it.each([
        ["a server error", new ApiError(500, "Internal Server Error")],
        ["a network failure", new Error("offline")],
    ])("propagates %s without falling back", async (_label, error) => {
        const service = new AgentRunService("http://localhost:8000");
        const get = vi.spyOn(service as any, "get").mockRejectedValue(error);
        await expect(service.getThreadActivity("thread")).rejects.toBe(error);
        expect(get).toHaveBeenCalledOnce();
    });
});

describe('AgentService connection heartbeat', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        MockWebSocket.instances = [];
        vi.stubGlobal('WebSocket', MockWebSocket);

        mockSupabase.auth.getSession.mockReset();
        mockSupabase.auth.refreshSession.mockReset();
        mockSupabase.auth.getSession.mockResolvedValue({
            data: {
                session: {
                    access_token: 'token',
                    expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
            },
            error: null,
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    async function connect(
        service: AgentService,
        callbacks: WSCallbacks,
        supportsHeartbeat: boolean,
    ): Promise<MockWebSocket> {
        const initialCount = MockWebSocket.instances.length;
        const connectPromise = service.connect({ type: 'chat' } as AgentRunRequest, callbacks);
        for (let i = 0; i < 20 && MockWebSocket.instances.length === initialCount; i++) {
            await Promise.resolve();
        }
        const socket = MockWebSocket.instances[initialCount];
        if (!socket) throw new Error('Expected AgentService.connect() to create a WebSocket');
        socket.emitOpen();
        await vi.advanceTimersByTimeAsync(50);
        socket.emitMessage({
            event: 'ready',
            subscription_status: 'active',
            processing_mode: 'fast',
            indexing_complete: true,
            ...(supportsHeartbeat ? { supports_heartbeat: true } : {}),
        });
        await connectPromise;
        return socket;
    }

    const pings = (socket: MockWebSocket) =>
        socket.send.mock.calls
            .map(([raw]) => JSON.parse(raw as string))
            .filter((m) => m.type === 'ping');

    it('opens its socket through the registered backend socket factory', async () => {
        const opened: string[] = [];
        setBackendSocketFactory((url) => {
            opened.push(url);
            return new MockWebSocket(url) as unknown as WebSocket;
        });
        vi.stubGlobal('WebSocket', class extends MockWebSocket {
            constructor(url: string) {
                super(url);
                throw new Error('the global WebSocket must not be used');
            }
        });
        try {
            const socket = await connect(new AgentService('https://api.example.com', {}), createCallbacks(), false);
            expect(opened).toEqual([socket.url]);
            expect(socket.url).toMatch(/^wss:\/\/api\.example\.com\//);
        } finally {
            setBackendSocketFactory(null);
        }
    });

    it('sends no pings and never times out against a backend without heartbeat support', async () => {
        const callbacks = createCallbacks();
        const socket = await connect(new AgentService('https://api.example.com', {}), callbacks, false);

        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(pings(socket)).toHaveLength(0);
        expect(callbacks.onClose).not.toHaveBeenCalled();
        expect(socket.close).not.toHaveBeenCalled();
    });

    it('keeps a quiet connection open while the server answers its pings', async () => {
        const callbacks = createCallbacks();
        const socket = await connect(new AgentService('https://api.example.com', {}), callbacks, true);

        // An approval card waits for minutes with no run traffic; only pongs arrive.
        for (let i = 0; i < 20; i++) {
            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
            socket.emitMessage({ event: 'pong' });
            await flushMicrotasks();
        }

        expect(pings(socket)).toHaveLength(20);
        expect(callbacks.onClose).not.toHaveBeenCalled();
        expect(callbacks.onError).not.toHaveBeenCalled();
    });

    it('reports a lost connection once the server stops answering, without waiting for the browser', async () => {
        const callbacks = createCallbacks();
        const service = new AgentService('https://api.example.com', {});
        const socket = await connect(service, callbacks, true);

        await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMEOUT_MS - 1);
        expect(callbacks.onClose).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
        const [code, reason, wasClean, evidence] = vi.mocked(callbacks.onClose!).mock.calls[0];
        expect(code).toBe(1006);
        expect(reason).toBe('heartbeat_timeout');
        expect(wasClean).toBe(false);
        expect(evidence).toMatchObject({ stage: 'mid_run', readyReceived: true, closeCode: 1006 });
        expect(evidence?.msSinceLastWsMessageMs).toBeGreaterThanOrEqual(HEARTBEAT_TIMEOUT_MS);
        expect(socket.close).toHaveBeenCalledTimes(1);
        expect(socket.close).toHaveBeenCalledWith(HEARTBEAT_TIMEOUT_CLOSE_CODE, 'Heartbeat timeout');
        expect(service.isConnected()).toBe(false);

        // The browser's own close event, when it finally fires, is not reported twice.
        socket.emitClose({ code: 1006, wasClean: false });
        const pingCount = pings(socket).length;
        await vi.advanceTimersByTimeAsync(5 * HEARTBEAT_INTERVAL_MS);
        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
        expect(pings(socket)).toHaveLength(pingCount);
    });

    it('waits longer while a large outbound message is still uploading', async () => {
        const callbacks = createCallbacks();
        const socket = await connect(new AgentService('https://api.example.com', {}), callbacks, true);

        socket.bufferedAmount = 8 * 1024 * 1024;
        await vi.advanceTimersByTimeAsync(2 * HEARTBEAT_TIMEOUT_MS);
        expect(callbacks.onClose).not.toHaveBeenCalled();

        // Once the upload drains, the server gets a full timeout to answer.
        socket.bufferedAmount = 0;
        await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMEOUT_MS - HEARTBEAT_INTERVAL_MS);
        expect(callbacks.onClose).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2 * HEARTBEAT_INTERVAL_MS);
        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    });

    it('reports a lost connection when queued outbound data stops draining', async () => {
        const callbacks = createCallbacks();
        const socket = await connect(new AgentService('https://api.example.com', {}), callbacks, true);

        socket.bufferedAmount = 8 * 1024 * 1024;
        await vi.advanceTimersByTimeAsync(HEARTBEAT_UPLOAD_TIMEOUT_MS - HEARTBEAT_INTERVAL_MS);
        expect(callbacks.onClose).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(2 * HEARTBEAT_INTERVAL_MS);
        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
        expect(vi.mocked(callbacks.onClose!).mock.calls[0][1]).toBe('heartbeat_timeout');
    });

    it('keeps a connection open while queued messages keep finishing', async () => {
        const callbacks = createCallbacks();
        const socket = await connect(new AgentService('https://api.example.com', {}), callbacks, true);

        // Several large responses written back to back, one finishing per window.
        socket.bufferedAmount = 64 * 1024 * 1024;
        for (let i = 0; i < 2 * HEARTBEAT_UPLOAD_TIMEOUT_MS / HEARTBEAT_INTERVAL_MS; i++) {
            await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
            socket.bufferedAmount -= 1024 * 1024;
        }
        expect(callbacks.onClose).not.toHaveBeenCalled();
    });

    it("does not count its own ping draining as upload progress", async () => {
        const callbacks = createCallbacks();
        const socket = await connect(new AgentService('https://api.example.com', {}), callbacks, true);
        // Each ping sits in the buffer briefly and has drained by the next tick.
        socket.send.mockImplementation(() => { socket.bufferedAmount = 16; });
        const drain = setInterval(() => { socket.bufferedAmount = 0; }, 1_000);

        await vi.advanceTimersByTimeAsync(HEARTBEAT_TIMEOUT_MS + HEARTBEAT_INTERVAL_MS);
        clearInterval(drain);
        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
    });

    it('gives pongs a full timeout after the timers were starved', async () => {
        const callbacks = createCallbacks();
        const socket = await connect(new AgentService('https://api.example.com', {}), callbacks, true);

        // A blocked main thread or system sleep: the clock moves, timers do not.
        vi.setSystemTime(Date.now() + 5 * 60_000);
        await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
        expect(callbacks.onClose).not.toHaveBeenCalled();

        socket.emitMessage({ event: 'pong' });
        await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
        expect(callbacks.onClose).not.toHaveBeenCalled();
    });

    it('stops pinging once the client closes the connection', async () => {
        const callbacks = createCallbacks();
        const service = new AgentService('https://api.example.com', {});
        const socket = await connect(service, callbacks, true);

        await vi.advanceTimersByTimeAsync(HEARTBEAT_INTERVAL_MS);
        expect(pings(socket)).toHaveLength(1);

        service.close();
        await vi.advanceTimersByTimeAsync(5 * HEARTBEAT_TIMEOUT_MS);
        expect(pings(socket)).toHaveLength(1);
        // Only the client's own close notification, never a heartbeat loss.
        expect(callbacks.onClose).toHaveBeenCalledTimes(1);
        expect(vi.mocked(callbacks.onClose!).mock.calls[0][0]).toBe(1000);
    });
});

describe('AgentService request acknowledgement', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        MockWebSocket.instances = [];
        vi.stubGlobal('WebSocket', MockWebSocket);
        mockSupabase.auth.getSession.mockReset();
        mockSupabase.auth.getSession.mockResolvedValue({
            data: { session: { access_token: 'token', expires_at: Math.floor(Date.now() / 1000) + 3600 } },
            error: null,
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    const ack = (extra: Record<string, unknown> = {}) => ({
        event: 'request_ack',
        run_id: 'run-1',
        model_id: null,
        model_name: null,
        charge_type: 'credits',
        ...extra,
    });

    it('passes on the feature credits the request granted', async () => {
        const service = new AgentService('http://localhost:8000');
        const callbacks = createCallbacks();
        const socket = await completeConnect(service, callbacks, { type: 'chat' } as AgentRunRequest);
        socket.emitMessage(ack({ feature_credit: { key: 'annotate', credits: 5 } }));
        await vi.advanceTimersByTimeAsync(0);
        expect(callbacks.onRequestAck).toHaveBeenCalledWith(expect.objectContaining({
            runId: 'run-1',
            featureCredit: { key: 'annotate', credits: 5 },
        }));
        service.close();
    });

    it('has no feature credits when the request granted none', async () => {
        const service = new AgentService('http://localhost:8000');
        const callbacks = createCallbacks();
        const socket = await completeConnect(service, callbacks, { type: 'chat' } as AgentRunRequest);
        socket.emitMessage(ack());
        await vi.advanceTimersByTimeAsync(0);
        expect(callbacks.onRequestAck).toHaveBeenCalledTimes(1);
        expect(vi.mocked(callbacks.onRequestAck!).mock.calls[0][0]).not.toHaveProperty('featureCredit');
        service.close();
    });
});
