import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';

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

import {
    isCredentialsBlockedError,
    RequestTimeoutError,
    SessionExpiredError,
    SessionRefreshError,
} from '@beaver/agent-core/types/apiErrors';
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { logger } from '@beaver/agent-core/platform/logger';
import { ThreadService } from '@beaver/agent-core/transport/threadService';
import { setCredentialAdapter } from '@beaver/agent-core/transport/credentials';
import { AgentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { ThreadRepository } from '../../../src/services/threads/threadRepository';
import { ApiService } from '@beaver/agent-core/transport/apiService';
import { getRuntimeAdapter, setRuntimeAdapter, type RuntimeAdapter } from '@beaver/agent-core/platform/runtime';

describe('ApiService authentication recovery', () => {
    let service: ApiService;
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.mocked(logger).mockClear();
        service = new ApiService('https://api.example.com');
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        mockSupabase.auth.getSession.mockReset();
        mockSupabase.auth.refreshSession.mockReset();

        mockSupabase.auth.getSession.mockResolvedValue({
            data: {
                session: {
                    access_token: 'stale-token',
                    expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
            },
            error: null,
        });
    });

    afterEach(() => {
        setCredentialAdapter(undefined);
        vi.unstubAllGlobals();
    });

    it('discards echoed private retrieval data even on validation errors', async () => {
        const response = new Response(JSON.stringify({ detail: 'private attempt' }), { status: 422 });
        fetchMock.mockResolvedValue(response);
        const actions = new AgentActionsService('https://api.example.com');
        await expect(actions.pdfFetchSummaries(['id'])).rejects.toMatchObject({ status: 422 });
        expect(response.bodyUsed).toBe(false);
        fetchMock.mockResolvedValue(new Response(JSON.stringify({ detail: 'Not authenticated' }), { status: 403 }));
        await expect(actions.pdfFetchSummaries(['id'])).rejects.toMatchObject({ code: 'CREDENTIALS_BLOCKED' });
        fetchMock.mockResolvedValue(new Response('private attempt', { status: 503 }));
        await expect(actions.pdfFetchSummaries(['id'])).rejects.toMatchObject({ name: 'ServerError' });
    });

    it.each(['retry', 'refresh failure'])('keeps search terms private during a 401 %s', async outcome => {
        const threads = new ThreadService('https://api.example.com');
        fetchMock.mockImplementation(async () => new Response('{}', { status: 401 }));
        mockSupabase.auth.refreshSession.mockResolvedValue(outcome === 'retry'
            ? { data: { session: { access_token: 'fresh' } } }
            : { error: new AuthRetryableFetchError('private error', 503) });

        await expect(threads.searchThreads('private query', 10, 'private cursor')).rejects.toBeInstanceOf(
            outcome === 'retry' ? SessionExpiredError : SessionRefreshError,
        );
        expect(fetchMock).toHaveBeenCalledTimes(outcome === 'retry' ? 2 : 1);
        for (const [url] of fetchMock.mock.calls) expect(url).toContain('q=private+query');
        expect(logger).toHaveBeenCalledWith('GET: /api/v1/threads/search');
        expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
    });

    it('preserves API error details for callers and omits them from logs', async () => {
        const threads = new ThreadService('https://api.example.com');
        const detail = { code: 'rename_failed', message: 'private detail' };
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ detail }), { status: 424, statusText: 'private status' }));
        await expect(threads.renameThread('private-123', 'private name')).rejects.toMatchObject(detail);
        expect(logger).toHaveBeenCalledWith('PATCH: /api/v1/threads/:id/rename');
        expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
    });

    it.each(['search', 'cached list', 'rename'])('omits malformed %s response bodies from logs and exceptions', async op => {
        const threads = new ThreadService('https://api.example.com');
        fetchMock.mockResolvedValueOnce(new Response('private response', { headers: { ETag: 'private tag' } }));
        const result = op === 'search' ? threads.searchThreads('private query')
            : op === 'cached list' ? threads.getPaginatedThreads(10, 'private cursor')
            : threads.renameThread('private-123', 'private name');
        await expect(result).rejects.toMatchObject({ name: 'SyntaxError', message: 'Invalid JSON response.' });
        expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
    });

    it.each([true, false])('rejects a refreshed token for another account (proactive=%s)', async proactive => {
        mockSupabase.auth.getSession.mockResolvedValue({ data: {
            session: { access_token: 'initial', user: { id: 'first' }, expires_at: proactive ? 1 : undefined },
        } });
        mockSupabase.auth.refreshSession.mockResolvedValue({ data: {
            session: { access_token: 'replacement', user: { id: 'second' } },
        } });
        fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
        await expect(service.post('/request', {}, { expectedAccountId: 'first' }))
            .rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
        expect(fetchMock).toHaveBeenCalledTimes(proactive ? 0 : 1);
    });

    it('reports a repeated 401 once with the originating generation', async () => {
        const report = vi.fn();
        setCredentialAdapter({ auth: mockSupabase.auth as any, getGeneration: () => 7, reportSessionRejected: report });
        mockSupabase.auth.refreshSession.mockResolvedValue({ data: { session: { access_token: 'fresh' } }, error: null });
        fetchMock.mockImplementation(async () => new Response('{}', { status: 401 }));
        await expect(service.get('/threads')).rejects.toBeInstanceOf(SessionExpiredError);
        expect(report).toHaveBeenCalledExactlyOnceWith(7);
    });

    it.each([0, 429, 503])('does not report transient failure %s as a rejected session', async status => {
        const report = vi.fn();
        setCredentialAdapter({ auth: mockSupabase.auth as any, getGeneration: () => 7, reportSessionRejected: report });
        if (status) fetchMock.mockResolvedValue(new Response('{}', { status }));
        else fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
        await expect(service.get('/threads')).rejects.toBeDefined();
        expect(report).not.toHaveBeenCalled();
    });

    it('does not report rejection from a superseded account', async () => {
        let generation = 7;
        const report = vi.fn();
        setCredentialAdapter({ auth: mockSupabase.auth as any, getGeneration: () => generation, reportSessionRejected: report });
        fetchMock.mockImplementation(async () => { generation++; return new Response('{}', { status: 401 }); });
        await expect(service.get('/threads')).rejects.toMatchObject({ code: 'ACCOUNT_CHANGED' });
        expect(report).not.toHaveBeenCalled();
    });

    it('returns raw response bytes and headers from postForBytes, after the normal auth path', async () => {
        const pdf = new TextEncoder().encode('%PDF-1.7 body');
        fetchMock.mockResolvedValueOnce(new Response(pdf, {
            status: 200,
            headers: { 'Content-Type': 'application/pdf', 'X-Beaver-Pdf-Url': 'https://repo.example/p' },
        }));

        const { bytes, headers } = await (service as any).postForBytes('/api/v1/fulltext/pdf', { doi: '10.1/x' });

        expect(Array.from(bytes)).toEqual(Array.from(pdf));
        expect(headers.get('X-Beaver-Pdf-Url')).toBe('https://repo.example/p');
        expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer stale-token' });
        expect(fetchMock.mock.calls[0][1]?.body).toBe(JSON.stringify({ doi: '10.1/x' }));
    });

    it('raises the structured API error from postForBytes when the backend refuses', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            detail: { code: 'pdf_not_available', message: 'No cached PDF' },
        }), { status: 404, statusText: 'Not Found' }));

        await expect((service as any).postForBytes('/api/v1/fulltext/pdf', { doi: '10.1/x' }))
            .rejects.toMatchObject({ status: 404, code: 'pdf_not_available' });
    });

    it('checks a dispatch guard before each attempt, including the retry after a refresh', async () => {
        mockSupabase.auth.refreshSession.mockResolvedValue({ data: { session: { access_token: 'fresh' } }, error: null });
        fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }));
        let allowed = true;
        const assertDispatch = vi.fn(() => {
            if (!allowed) throw new Error('no longer allowed');
        });
        // Permission is withdrawn while the token is refreshed.
        mockSupabase.auth.refreshSession.mockImplementation(async () => {
            allowed = false;
            return { data: { session: { access_token: 'fresh' } }, error: null };
        });

        await expect(service.post('/api/v1/agent-actions/ack', {}, { assertDispatch }))
            .rejects.toThrow('no longer allowed');
        expect(assertDispatch).toHaveBeenCalledTimes(2);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it.each(['getSession', 'refreshSession'] as const)('rechecks item history scope after %s', async (step) => {
        const beaver = { ...Zotero.Beaver, libraryScopeInitialized: true, searchableLibraryIds: [7] };
        vi.stubGlobal('Zotero', { ...Zotero, Beaver: beaver });
        const repo = new ThreadRepository();
        const filter = { libraryId: 7, libraryRef: 'g42', keys: ['A'], itemKey: 'A', label: 'Book', itemType: 'book' };
        mockSupabase.auth[step].mockImplementationOnce(async () => {
            beaver.searchableLibraryIds = [];
            return { data: { session: { access_token: 'fixture' } }, error: null };
        });
        fetchMock.mockImplementation(async () => new Response('{}', { status: 401 }));
        await repo.loadThreadsByItem({ key: 'item', filter });
        expect(beaver.searchableLibraryIds).toEqual([]);
        expect(fetchMock).toHaveBeenCalledTimes(step === 'getSession' ? 0 : 1);
    });

    it('drops a revoked action after authentication without losing unrelated updates in the batch', async () => {
        const actions = new AgentActionsService('https://api.example.com');
        let allowed = true;
        mockSupabase.auth.getSession.mockImplementationOnce(async () => {
            allowed = false;
            return { data: { session: { access_token: 'token' } }, error: null };
        });
        fetchMock.mockResolvedValue(new Response(JSON.stringify({ success: true, updated: 1, errors: [] })));
        const guarded = actions.updateAction('private', { result_data: { zotero_key: 'PRIVATE' } }, {
            assertDispatch: () => { if (!allowed) throw new Error('revoked'); },
        });
        const merged = actions.updateAction('private', { status: 'error' });
        const other = actions.updateAction('other', { status: 'undone' });
        const results = await Promise.allSettled([guarded, merged, other]);
        expect(results.map(r => r.status)).toEqual(['rejected', 'rejected', 'fulfilled']);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ updates: [{ action_id: 'other', status: 'undone' }] });
        actions.dispose();
    });

    it('refreshes and retries once when the backend returns 401', async () => {
        mockSupabase.auth.refreshSession.mockResolvedValue({
            data: {
                session: {
                    access_token: 'fresh-token',
                },
            },
            error: null,
        });

        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({
                detail: 'token has expired',
            }), {
                status: 401,
                statusText: 'Unauthorized',
            }))
            .mockResolvedValueOnce(new Response(JSON.stringify({
                ok: true,
            }), {
                status: 200,
                statusText: 'OK',
            }));

        const result = await service.post<{ ok: boolean }>('/api/v1/account/profile', {
            zotero_local_id: 'local-id',
        });

        expect(result).toEqual({ ok: true });
        expect(mockSupabase.auth.refreshSession).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({
            Authorization: 'Bearer stale-token',
        });
        expect(fetchMock.mock.calls[1][1]?.headers).toMatchObject({
            Authorization: 'Bearer fresh-token',
        });
        expect(fetchMock.mock.calls[1][1]?.body).toBe(JSON.stringify({
            zotero_local_id: 'local-id',
        }));
    });

    it('throws SessionExpiredError when refresh fails after a 401 response', async () => {
        mockSupabase.auth.refreshSession.mockResolvedValue({
            data: {
                session: null,
            },
            error: new AuthApiError('Invalid Refresh Token: Already Used', 400, 'refresh_token_not_found'),
        });

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            detail: 'token has expired',
        }), {
            status: 401,
            statusText: 'Unauthorized',
        }));

        await expect(service.post('/api/v1/account/profile', {
            zotero_local_id: 'local-id',
        })).rejects.toBeInstanceOf(SessionExpiredError);

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('throws SessionRefreshError when refresh fails with a retryable auth error', async () => {
        mockSupabase.auth.refreshSession.mockResolvedValue({
            data: {
                session: null,
            },
            error: new AuthRetryableFetchError('Temporary auth outage', 503),
        });

        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            detail: 'token has expired',
        }), {
            status: 401,
            statusText: 'Unauthorized',
        }));

        await expect(service.post('/api/v1/account/profile', {
            zotero_local_id: 'local-id',
        })).rejects.toBeInstanceOf(SessionRefreshError);

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('throws SessionExpiredError when the retry still returns 401', async () => {
        mockSupabase.auth.refreshSession.mockResolvedValue({
            data: {
                session: {
                    access_token: 'fresh-token',
                },
            },
            error: null,
        });

        fetchMock
            .mockResolvedValueOnce(new Response(JSON.stringify({
                detail: 'token has expired',
            }), {
                status: 401,
                statusText: 'Unauthorized',
            }))
            .mockResolvedValueOnce(new Response(JSON.stringify({
                detail: 'token has expired',
            }), {
                status: 401,
                statusText: 'Unauthorized',
            }));

        await expect(service.post('/api/v1/account/profile', {
            zotero_local_id: 'local-id',
        })).rejects.toBeInstanceOf(SessionExpiredError);

        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('throws SessionRefreshError when getSession fails before the request is sent', async () => {
        mockSupabase.auth.getSession.mockResolvedValue({
            data: {
                session: null,
            },
            error: new Error('Transient storage error'),
        });

        await expect(service.post('/api/v1/account/profile', {
            zotero_local_id: 'local-id',
        })).rejects.toBeInstanceOf(SessionRefreshError);

        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws SessionExpiredError when getSession surfaces a non-retryable auth failure', async () => {
        mockSupabase.auth.getSession.mockResolvedValue({
            data: {
                session: null,
            },
            error: new AuthApiError('Invalid Refresh Token: Already Used', 400, 'refresh_token_not_found'),
        });

        await expect(service.post('/api/v1/account/profile', {
            zotero_local_id: 'local-id',
        })).rejects.toBeInstanceOf(SessionExpiredError);

        expect(fetchMock).not.toHaveBeenCalled();
    });
});

/**
 * A request this class sends always carries a bearer token — `getAuthHeaders`
 * throws rather than dispatch one without. So a 403 whose body says the server
 * saw no credentials means they were stripped in transit, which is a network
 * problem the user can act on, not a session problem.
 */
describe('ApiService blocked-credentials classification', () => {
    let service: ApiService;
    let fetchMock: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.mocked(logger).mockClear();
        service = new ApiService('https://api.example.com');
        fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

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
        setCredentialAdapter(undefined);
        vi.unstubAllGlobals();
    });

    function respond(status: number, body: unknown) {
        fetchMock.mockImplementation(async () => new Response(JSON.stringify(body), { status }));
    }

    it.each([
        ['a missing header', 'Not authenticated'],
        ['a rewritten scheme', 'Invalid authentication credentials'],
    ])('classifies a 403 reporting %s as blocked credentials', async (_case, detail) => {
        respond(403, { detail });

        const error = await service.get('/api/v1/account/profile').catch(e => e);

        expect(isCredentialsBlockedError(error)).toBe(true);
        expect(error.status).toBe(403);
    });

    it('leaves an application 403 alone', async () => {
        respond(403, { detail: { code: 'SYNC_NOT_ALLOWED', message: 'Sync is not available' } });

        const error = await service.get('/api/v1/sync/status').catch(e => e);

        expect(isCredentialsBlockedError(error)).toBe(false);
        expect(error.code).toBe('SYNC_NOT_ALLOWED');
    });

    it('does not refresh the session or retry, since the token was never rejected', async () => {
        respond(403, { detail: 'Not authenticated' });

        await expect(service.get('/api/v1/account/profile')).rejects.toBeDefined();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(mockSupabase.auth.refreshSession).not.toHaveBeenCalled();
    });
});


describe('ApiService version headers', () => {
    let service: ApiService;
    let fetchMock: ReturnType<typeof vi.fn>;
    let originalAdapter: RuntimeAdapter;

    beforeEach(() => {
        originalAdapter = getRuntimeAdapter();

        service = new ApiService('https://api.example.com');
        fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), {
            status: 200,
            statusText: 'OK',
        }));
        vi.stubGlobal('fetch', fetchMock);

        mockSupabase.auth.getSession.mockReset();
        mockSupabase.auth.getSession.mockResolvedValue({
            data: {
                session: {
                    access_token: 'stale-token',
                    expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
            },
            error: null,
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        setRuntimeAdapter(originalAdapter);
    });

    async function sentHeaders(): Promise<Record<string, string>> {
        await service.get('/api/v1/status');
        return fetchMock.mock.calls[0][1]?.headers as Record<string, string>;
    }

    it('attaches both version headers when the adapter reports both', async () => {
        setRuntimeAdapter({
            ...originalAdapter,
            getVersionHeaders: () => ({
                'X-Zotero-Version': '7.0.1',
                'X-Beaver-Version': '0.22.3',
            }),
        });

        const headers = await sentHeaders();
        expect(headers).toMatchObject({
            'X-Zotero-Version': '7.0.1',
            'X-Beaver-Version': '0.22.3',
        });
    });

    it('omits the plugin version header when the adapter does not report it', async () => {
        setRuntimeAdapter({
            ...originalAdapter,
            getVersionHeaders: () => ({
                'X-Zotero-Version': '7.0.1',
            }),
        });

        const headers = await sentHeaders();
        expect(headers['X-Zotero-Version']).toBe('7.0.1');
        expect(headers['X-Beaver-Version']).toBeUndefined();
    });

    it('omits the Zotero version header when the adapter does not report it', async () => {
        setRuntimeAdapter({
            ...originalAdapter,
            getVersionHeaders: () => ({
                'X-Beaver-Version': '0.22.3',
            }),
        });

        const headers = await sentHeaders();
        expect(headers['X-Beaver-Version']).toBe('0.22.3');
        expect(headers['X-Zotero-Version']).toBeUndefined();
    });

    it('omits both headers when the adapter reports nothing', async () => {
        setRuntimeAdapter({
            ...originalAdapter,
            getVersionHeaders: () => ({}),
        });

        const headers = await sentHeaders();
        expect(headers['X-Zotero-Version']).toBeUndefined();
        expect(headers['X-Beaver-Version']).toBeUndefined();
    });

    // `fetch` resolves once response headers arrive, with the body still
    // streaming, so a deadline released at that point leaves a stalled body
    // read unbounded. Mirrors how a real `fetch` errors the body stream when
    // its signal aborts.
    /** Responds with the given status, then stalls the body until aborted. */
    function respondWithStalledBody(status: number, statusText: string) {
        let sawSignal: AbortSignal | undefined;
        fetchMock.mockImplementation((_url: string, init: RequestInit) => {
            sawSignal = init.signal ?? undefined;
            return Promise.resolve(
                new Response(
                    new ReadableStream({
                        start(controller) {
                            sawSignal?.addEventListener('abort', () =>
                                controller.error(new DOMException('Aborted', 'AbortError')),
                            );
                        },
                    }),
                    { status, statusText },
                ),
            );
        });
        return () => sawSignal;
    }

    it('keeps the deadline armed while the response body is read', async () => {
        const signal = respondWithStalledBody(200, 'OK');

        await expect(service.get('/api/v1/status', { timeoutMs: 20 }))
            .rejects.toBeInstanceOf(SessionRefreshError);
        expect(signal()?.aborted).toBe(true);
    });

    // The status arrives before the deadline expires, so without classifying at
    // the deadline this would surface as that status rather than as a timeout.
    it('reports a timeout, not the HTTP status, when an error body stalls', async () => {
        respondWithStalledBody(400, 'Bad Request');

        await expect(service.get('/api/v1/status', { timeoutMs: 20 }))
            .rejects.toBeInstanceOf(SessionRefreshError);
    });

    it('leaves requests unbounded when no deadline is given', async () => {
        await expect(service.get('/api/v1/status')).resolves.toEqual({ ok: true });
        expect(fetchMock.mock.calls[0][1].signal).toBeUndefined();
    });

    // PATCH gained a deadline for pin/unpin, which hold a UI control disabled
    // until they settle. Without the `deadline` reaching `request`, the wrapper
    // still compiles and the call still succeeds — only the bound is lost.
    it('honours a deadline on PATCH', async () => {
        respondWithStalledBody(200, 'OK');

        await expect(service.patch('/api/v1/threads/t1/star', {}, { timeoutMs: 20 }))
            .rejects.toBeInstanceOf(SessionRefreshError);
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    });

    it('honours a deadline on DELETE, also when the server never answers', async () => {
        fetchMock.mockImplementation((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }));

        await expect(service.delete('/api/v1/threads/t1', { timeoutMs: 20 }))
            .rejects.toBeInstanceOf(RequestTimeoutError);
        expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    });

    it('bounds the chat delete and rename requests, which hold the chat until they settle', async () => {
        const { ThreadService } = await import('@beaver/agent-core/transport/threadService');
        const threads = new ThreadService('https://api.example.com');
        fetchMock.mockImplementation(async () => new Response('{"id":"t1"}', { status: 200 }));
        await threads.deleteThread('t1');
        await threads.renameThread('t1', 'Renamed');
        expect(fetchMock.mock.calls.map(([, init]) => [init.method, init.signal instanceof AbortSignal])).toEqual([['DELETE', true], ['PATCH', true]]);
    });

    it('leaves PATCH unbounded when no deadline is given', async () => {
        await expect(service.patch('/api/v1/threads/t1/star', {})).resolves.toEqual({ ok: true });
        expect(fetchMock.mock.calls[0][1].signal).toBeUndefined();
    });

    // getAuthHeaders() awaits supabase.auth.getSession() before any fetch
    // exists, so a stalled auth lookup never observes the abort signal —
    // only the deadline race can stop the caller from waiting on it.
    it('rejects with SessionRefreshError when the auth lookup stalls', async () => {
        mockSupabase.auth.getSession.mockReturnValue(new Promise(() => {}));

        await expect(service.get('/api/v1/status', { timeoutMs: 20 }))
            .rejects.toBeInstanceOf(SessionRefreshError);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not dispatch a PATCH when auth finishes after its deadline', async () => {
        let resolveSession: (value: unknown) => void = () => {};
        mockSupabase.auth.getSession.mockReturnValue(new Promise(resolve => {
            resolveSession = resolve;
        }));

        await expect(service.patch('/api/v1/threads/t1/star', {}, { timeoutMs: 20 }))
            .rejects.toBeInstanceOf(RequestTimeoutError);

        resolveSession({
            data: {
                session: {
                    access_token: 'late-token',
                    expires_at: Math.floor(Date.now() / 1000) + 3600,
                },
            },
            error: null,
        });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(fetchMock).not.toHaveBeenCalled();
    });

    // Same gap on the 401 retry path: refreshAccessToken() awaits
    // supabase.auth.refreshSession(), which also never sees the signal.
    it('rejects with SessionRefreshError when the 401 refresh stalls', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            detail: 'token has expired',
        }), {
            status: 401,
            statusText: 'Unauthorized',
        }));
        mockSupabase.auth.refreshSession.mockReturnValue(new Promise(() => {}));

        await expect(service.get('/api/v1/status', { timeoutMs: 20 }))
            .rejects.toBeInstanceOf(SessionRefreshError);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not retry when a 401 refresh finishes after the deadline', async () => {
        fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
            detail: 'token has expired',
        }), {
            status: 401,
            statusText: 'Unauthorized',
        }));
        let resolveRefresh: (value: unknown) => void = () => {};
        mockSupabase.auth.refreshSession.mockReturnValue(new Promise(resolve => {
            resolveRefresh = resolve;
        }));

        await expect(service.patch('/api/v1/threads/t1/star', {}, { timeoutMs: 20 }))
            .rejects.toBeInstanceOf(RequestTimeoutError);

        resolveRefresh({
            data: { session: { access_token: 'late-token' } },
            error: null,
        });
        await new Promise(resolve => setTimeout(resolve, 0));

        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('omits both headers when the adapter does not implement getVersionHeaders', async () => {
        const { getVersionHeaders, ...rest } = originalAdapter;
        setRuntimeAdapter(rest);

        const headers = await sentHeaders();
        expect(headers['X-Zotero-Version']).toBeUndefined();
        expect(headers['X-Beaver-Version']).toBeUndefined();
    });

    it('still sends the request when the adapter throws', async () => {
        setRuntimeAdapter({
            ...originalAdapter,
            getVersionHeaders: () => {
                throw new Error('private host failure');
            },
        });

        const headers = await sentHeaders();
        expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
        expect(headers['Authorization']).toBe('Bearer stale-token');
        expect(headers['X-Zotero-Version']).toBeUndefined();
        expect(headers['X-Beaver-Version']).toBeUndefined();
    });
});
