import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('@beaver/agent-core/transport/agentService', () => ({
    getWSAuthToken: vi.fn().mockResolvedValue('token'),
}));
// Busy context resolves to `{}` by default (no provider registered in this
// test environment), so it needs no mock.

import { logger } from '@beaver/agent-core/platform/logger';
import { ProviderConnection } from '@beaver/agent-core/transport/providerConnection';
import { setTransportConfig } from '@beaver/agent-core/transport/config';
import { setClientIdentityProvider } from '@beaver/agent-core/transport/clientIdentity';
import type { ClientIdentity } from '@beaver/agent-core/transport/clientIdentity';
import { registerZoteroClientIdentity } from '../../../src/services/zoteroClientIdentity';

import {
    buildZoteroInstanceWire, observeZoteroSyncIdentity, watchZoteroInstance,
} from '../../../src/services/zoteroInstanceWire';

const OriginalWebSocket = (globalThis as any).WebSocket;

class TestWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    static instances: TestWebSocket[] = [];
    readonly url: string;
    readyState = TestWebSocket.CONNECTING;
    onopen: ((e: any) => void) | null = null;
    onmessage: ((e: any) => void) | null = null;
    onerror: ((e: any) => void) | null = null;
    onclose: ((e: any) => void) | null = null;
    send = vi.fn();
    close = vi.fn(() => { this.readyState = TestWebSocket.CLOSING; });
    constructor(url: string) {
        this.url = url;
        TestWebSocket.instances.push(this);
    }
    emitOpen(): void {
        this.readyState = TestWebSocket.OPEN;
        this.onopen?.(new Event('open'));
    }
}

function installFakeSocket(conn: ProviderConnection) {
    const sent: string[] = [];
    (conn as any).ws = {
        readyState: TestWebSocket.OPEN,
        send: vi.fn((message: string) => sent.push(message)),
    };
    return sent;
}

async function dispatchProviderMessage(conn: ProviderConnection, event: Record<string, any>) {
    await (conn as any).handleMessage(JSON.stringify(event), Date.now(), vi.fn());
    await (conn as any).actionExecutionQueue;
}

/**
 * Drive connect() far enough that the auth message is sent (socket creation +
 * open + the ~50ms post-open delay), then return the parsed auth payload. The
 * connect() promise only resolves on a server `ready` event, which this
 * helper never emits, so it is intentionally not awaited.
 */
async function captureAuthMessage(connectCall: () => Promise<void>): Promise<any> {
    const initial = TestWebSocket.instances.length;
    connectCall().catch(() => { /* connect() never settles without a `ready` event */ });
    for (let i = 0; i < 20 && TestWebSocket.instances.length === initial; i++) {
        await Promise.resolve();
    }
    const socket = TestWebSocket.instances[initial];
    if (!socket) throw new Error('Expected connect() to create a WebSocket');
    socket.emitOpen();
    await vi.advanceTimersByTimeAsync(50);

    for (const call of socket.send.mock.calls) {
        const raw = call[0];
        const payload = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (payload && payload.type === 'auth') return payload;
    }
    throw new Error('No auth message was sent');
}

describe('ProviderConnection', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        TestWebSocket.instances = [];
        (globalThis as any).WebSocket = TestWebSocket;
    });

    afterEach(() => {
        (globalThis as any).WebSocket = OriginalWebSocket;
    });

    // The exported singleton is constructed with no URL, so its socket address
    // comes from the transport config at connect time.
    it('derives the socket URL from config registered after construction', () => {
        const conn = new ProviderConnection();
        setTransportConfig({
            apiBaseUrl: 'https://api.example.com',
            supabaseUrl: 'https://p.supabase.co',
            supabaseAnonKey: 'anon',
        });

        expect((conn as any).getWebSocketUrl()).toBe('wss://api.example.com/api/v1/agents/beaver/provider');
    });

    it('answers a serialized provider action once it settles', async () => {
        const dataProvider = {
            agent_action_execute: {
                handle: vi.fn().mockResolvedValue({
                    type: 'agent_action_execute_response',
                    request_id: 'req-1',
                    success: true,
                }),
                errorResponse: vi.fn(),
                serialize: true,
            },
        };
        const conn = new ProviderConnection('https://api.example.com', dataProvider);
        const sent = installFakeSocket(conn);

        await dispatchProviderMessage(conn, {
            event: 'agent_action_execute',
            request_id: 'req-1',
        });

        expect(dataProvider.agent_action_execute.handle).toHaveBeenCalledTimes(1);
        expect(JSON.parse(sent[0])).toMatchObject({
            type: 'agent_action_execute_response',
            request_id: 'req-1',
            success: true,
        });
    });

    it('answers a provider request that is not serialized', async () => {
        const dataProvider = {
            list_items_request: {
                handle: vi.fn().mockResolvedValue({
                    type: 'list_items',
                    request_id: 'req-1',
                    items: [],
                    total_count: 0,
                }),
                errorResponse: vi.fn(),
            },
        };
        const conn = new ProviderConnection('https://api.example.com', dataProvider);
        const sent = installFakeSocket(conn);

        await dispatchProviderMessage(conn, {
            event: 'list_items_request',
            request_id: 'req-1',
        });
        await Promise.resolve();

        expect(dataProvider.list_items_request.handle).toHaveBeenCalledTimes(1);
        expect(JSON.parse(sent[0])).toMatchObject({
            type: 'list_items',
            request_id: 'req-1',
        });
    });

    it('keeps shared artifact operations on the provider and omits payloads from logs', async () => {
        const reply = { type: 'artifact_response', request_id: 'id', op: 'read', data: 'private result' };
        const handle = vi.fn().mockResolvedValue(reply);
        const conn = new ProviderConnection(undefined, { artifact_request: { handle, errorResponse: vi.fn() } });
        const sent = installFakeSocket(conn);
        await dispatchProviderMessage(conn, { event: 'artifact_request', request_id: 'id', op: 'read', key: 'private' });
        expect(handle).toHaveBeenCalledOnce();
        expect(JSON.parse(sent[0])).toMatchObject(reply);
        expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
    });

    it('sends prepared citations only to the requesting socket and never logs the payload', async () => {
        const reply = { type: 'prepare_citation', request_id: 'id', data: { field_code: 'private' } };
        const handle = vi.fn().mockResolvedValue(reply);
        const conn = new ProviderConnection(undefined, {
            prepare_citation_request: { handle, errorResponse: vi.fn() },
        });
        const sent = installFakeSocket(conn);
        const request = { event: 'prepare_citation_request', request_id: 'id', params: { locator: 'private' } };
        await dispatchProviderMessage(conn, request);
        expect(JSON.parse(sent[0])).toMatchObject(reply);

        let settle!: (result: typeof reply) => void;
        handle.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
        await dispatchProviderMessage(conn, request);
        (conn as any).resetConnectionState();
        const next = installFakeSocket(conn);
        settle(reply);
        await Promise.resolve();
        expect(next).toEqual([]);
        expect(JSON.stringify(vi.mocked(logger).mock.calls)).not.toContain('private');
    });

    describe('auth handshake identity', () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it('advertises citation preparation without mutating shared chat features', async () => {
            const clientFeatures = ['portable_ids'];
            setClientIdentityProvider(() => ({ frontendVersion: '0.32.0', clientType: 'zotero-plugin', clientFeatures }));
            const conn = new ProviderConnection('http://localhost', {
                prepare_citation_request: { handle: vi.fn(), errorResponse: vi.fn() },
            });
            const auth = await captureAuthMessage(() => conn.connect());
            expect(auth.client_features).toEqual(['portable_ids', 'prepare_citation_v1']);
            expect(clientFeatures).toEqual(['portable_ids']);
        });

        it.each([true, false])('derives guarded reads from the provider guard (present: %s)', async guarded => {
            const clientFeatures = ['portable_ids', 'guarded_library_reads_v1'];
            setClientIdentityProvider(() => ({
                frontendVersion: '1', clientType: 'zotero-plugin', clientFeatures,
                isProviderCurrent: guarded ? () => true : undefined,
            }));
            const conn = new ProviderConnection('http://localhost', {});
            const auth = await captureAuthMessage(() => conn.connect());
            expect(auth.client_features).toEqual(guarded ? ['portable_ids', 'guarded_library_reads_v1'] : ['portable_ids']);
            expect(clientFeatures).toEqual(['portable_ids', 'guarded_library_reads_v1']);
            conn.close();
        });

        it.each(['read', 'search'])('never dispatches %s on a provider socket', async op => {
            const clientFeatures = ['portable_ids'];
            setClientIdentityProvider(() => ({ frontendVersion: '1', clientType: 'editor', clientFeatures }));
            const handle = vi.fn();
            const conn = new ProviderConnection('http://localhost', { editor_request: { handle, errorResponse: vi.fn() } });
            const auth = await captureAuthMessage(() => conn.connect());
            expect(auth.client_features).toEqual(['portable_ids']);
            await dispatchProviderMessage(conn, { event: 'editor_request', request_id: 'req', op });
            expect(handle).not.toHaveBeenCalled();
            expect(JSON.parse(TestWebSocket.instances[0].send.mock.calls.at(-1)![0])).toMatchObject({
                type: 'editor_response', request_id: 'req', op, error_code: 'access_denied',
                error: 'Document access is unavailable for this run.',
            });
        });

        it('builds the auth message from the registered client identity provider', async () => {
            const identity: ClientIdentity = {
                frontendVersion: '0.22.5',
                clientType: 'zotero-plugin',
                clientFeatures: ['note_support', 'view_page_images'],
                zoteroInstance: { local_user_key: 'user-key-1', account_name: 'test-account' },
            };
            setClientIdentityProvider(() => identity);

            const conn = new ProviderConnection('https://api.example.com', {});
            const auth = await captureAuthMessage(() => conn.connect());

            expect(auth.type).toBe('auth');
            expect(auth.token).toBe('token');
            expect(auth.frontend_version).toBe('0.22.5');
            expect(auth.client_type).toBe('zotero-plugin');
            expect(auth.client_features).toEqual(['note_support', 'view_page_images']);
            expect(auth.zotero_instance).toEqual({ local_user_key: 'user-key-1', account_name: 'test-account' });
            expect(auth.connect_attempts).toBe(1);
            expect(auth).not.toHaveProperty('extract_schema_versions');
        });

        it('declares the extraction schema versions the provider serves documents in', async () => {
            const extractSchemaVersions = {
                pdf: { current: '4', producible: ['4'] },
                epub: { current: '2', producible: ['2'] },
            };
            setClientIdentityProvider(() => ({
                frontendVersion: '0.22.5',
                clientType: 'zotero-plugin',
                clientFeatures: [],
                extractSchemaVersions,
            }));

            const conn = new ProviderConnection('https://api.example.com', {});
            const auth = await captureAuthMessage(() => conn.connect());

            expect(auth.extract_schema_versions).toEqual(extractSchemaVersions);
        });

        it('keeps a retained URI ID unconfirmed when reconnecting during an account switch', async ({ onTestFinished }) => {
            const runner = { enabled: true };
            const Notifier = { registerObserver: vi.fn(), unregisterObserver: vi.fn() };
            const Prefs = { registerObserver: vi.fn(), unregisterObserver: vi.fn() };
            const account: { zoteroSyncIdentity?: ReturnType<typeof observeZoteroSyncIdentity> } = {};
            vi.stubGlobal('Zotero', {
                Beaver: { account }, Sync: { Runner: runner }, Notifier, Prefs,
                Users: { getLocalUserKey: () => 'install', getCurrentUserID: () => 42, getCurrentUsername: () => 'old' },
            });
            const identity = account.zoteroSyncIdentity = observeZoteroSyncIdentity();
            const { notify } = Notifier.registerObserver.mock.calls[0][0];
            setClientIdentityProvider(() => ({
                frontendVersion: '1', clientType: 'zotero-plugin', clientFeatures: [],
                zoteroInstance: buildZoteroInstanceWire([]),
            }), watchZoteroInstance);
            const conn = new ProviderConnection('https://api.example.com', {});
            onTestFinished(() => {
                conn.close();
                identity.dispose();
                vi.unstubAllGlobals();
            });

            const auth = await captureAuthMessage(() => conn.connect());
            expect(auth.zotero_instance).toMatchObject({ user_id: '42', sync_enabled: true, account_name: 'old' });
            const first = TestWebSocket.instances[0];
            first.onmessage?.({ data: JSON.stringify({ event: 'ready' }) });
            await vi.advanceTimersByTimeAsync(0);

            runner.enabled = false;
            notify('delete', 'api-key', []);
            expect(first.close).toHaveBeenCalledTimes(1);
            // Before the reconnect, the new login sets credentials and waits
            // for confirmation while the library still has its prior user ID.
            runner.enabled = true;
            notify('modify', 'api-key', []);
            await vi.advanceTimersByTimeAsync(2000);
            const second = TestWebSocket.instances[1];
            second.emitOpen();
            await vi.advanceTimersByTimeAsync(50);
            const next = JSON.parse(second.send.mock.calls[0][0]).zotero_instance;
            expect(next).toMatchObject({ local_user_key: 'install', user_id: '42', sync_enabled: false });
            expect(next).not.toHaveProperty('account_name');

            runner.enabled = false;
            notify('delete', 'api-key', []);
            expect(second.close).not.toHaveBeenCalled();
        });

        it.for(['account', 'scope', 'local key', 'stored user', 'sync', 'unavailable'])(
            'drops simultaneous reads and final lookups after a change to %s even before notification',
            async (change, { onTestFinished }) => {
                const state = { generation: 1, local: 'ABCD1234', user: 42, confirmed: true };
                const Beaver = {
                    account: {
                        getGeneration: () => state.generation,
                        zoteroSyncIdentity: { confirmed: () => state.confirmed, subscribe: () => vi.fn() },
                    },
                    searchableLibraryIds: [], libraryScopeInitialized: true, libraryRevocations: 0,
                };
                vi.stubGlobal('Zotero', {
                    Beaver, Users: { getLocalUserKey: () => state.local, getCurrentUserID: () => state.user },
                });
                registerZoteroClientIdentity();
                const pending = Promise.withResolvers<{ type: string; request_id: string }>();
                const handle = vi.fn(() => pending.promise);
                const entry = { handle, errorResponse: vi.fn() };
                const conn = new ProviderConnection('http://localhost', {
                    zotero_document_request: entry, get_metadata_request: entry, zotero_data_request: entry,
                });
                onTestFinished(() => { conn.close(); vi.unstubAllGlobals(); });
                const auth = await captureAuthMessage(() => conn.connect());
                expect(auth.client_features).toContain('guarded_library_reads_v1');
                expect(auth.zotero_instance).toMatchObject({ local_user_key: 'ABCD1234', user_id: '42', sync_enabled: true });
                const first = TestWebSocket.instances[0];
                const emit = (event: string) => first.onmessage?.({ data: JSON.stringify({ event, request_id: event }) });
                emit('ready');
                emit('zotero_document_request');
                emit('get_metadata_request');
                emit('zotero_data_request');
                await vi.advanceTimersByTimeAsync(0);
                expect(handle).toHaveBeenCalledTimes(3);
                switch (change) {
                    case 'account': state.generation++; break;
                    case 'scope': Beaver.libraryRevocations++; break;
                    case 'local key': state.local = 'WXYZ1234'; break;
                    case 'stored user': state.user = 0; break;
                    case 'sync': state.confirmed = false; break;
                    case 'unavailable': Beaver.libraryScopeInitialized = false; break;
                }
                pending.resolve({ type: 'zotero_data', request_id: 'private' });
                await vi.advanceTimersByTimeAsync(0);
                emit('zotero_data_request');
                await vi.advanceTimersByTimeAsync(0);
                expect(handle).toHaveBeenCalledTimes(3);
                expect(first.close).toHaveBeenCalledOnce();
                expect(first.send).toHaveBeenCalledOnce();
            },
        );

        it('checks live provider permission before starting a fresh request', async () => {
            let allowed = true;
            setClientIdentityProvider(() => ({
                frontendVersion: '1', clientType: 'zotero-plugin', clientFeatures: [], isProviderCurrent: () => allowed,
            }));
            const handle = vi.fn();
            const conn = new ProviderConnection('http://localhost', { zotero_data_request: { handle, errorResponse: vi.fn() } });
            await captureAuthMessage(() => conn.connect());
            const socket = TestWebSocket.instances[0];
            socket.onmessage?.({ data: JSON.stringify({ event: 'ready' }) });
            await vi.advanceTimersByTimeAsync(0);
            allowed = false;
            socket.onmessage?.({ data: JSON.stringify({ event: 'zotero_data_request', request_id: 'lookup' }) });
            await vi.advanceTimersByTimeAsync(0);
            expect(handle).not.toHaveBeenCalled();
            expect(socket.close).toHaveBeenCalledOnce();
        });

        it('re-resolves the identity provider on a second connect attempt', async () => {
            const provider = vi.fn<() => ClientIdentity>()
                .mockReturnValueOnce({
                    frontendVersion: '0.22.5',
                    clientType: 'zotero-plugin',
                    clientFeatures: ['a'],
                    zoteroInstance: { local_user_key: 'first-install' },
                })
                .mockReturnValueOnce({
                    frontendVersion: '0.22.6',
                    clientType: 'zotero-plugin',
                    clientFeatures: ['b'],
                    zoteroInstance: { local_user_key: 'second-install' },
                });
            setClientIdentityProvider(provider);

            const conn = new ProviderConnection('https://api.example.com', {});
            const firstAuth = await captureAuthMessage(() => conn.connect());
            expect(firstAuth.zotero_instance).toEqual({ local_user_key: 'first-install' });

            // Force the connect() promise to settle so the second connect()
            // is not ignored as a duplicate in-flight attempt.
            conn.close();

            const secondAuth = await captureAuthMessage(() => conn.connect());
            expect(secondAuth.zotero_instance).toEqual({ local_user_key: 'second-install' });

            expect(provider).toHaveBeenCalledTimes(2);
        });
    });

    it('replies with an error for an unmatched *_request so the backend does not time out', async () => {
        const conn = new ProviderConnection('https://api.example.com', {});
        const sent = installFakeSocket(conn);

        await dispatchProviderMessage(conn, {
            event: 'resolve_population_request',
            request_id: 'req-1',
        });

        expect(JSON.parse(sent[0])).toMatchObject({
            type: 'resolve_population',
            request_id: 'req-1',
            error: 'Unknown event type: resolve_population_request. Do not try this operation again.',
            error_code: 'internal_error',
        });
    });
});

describe('ProviderConnection request keepalives', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('sends keepalives for a running request when the backend advertises support', async () => {
        let resolveHandler: (value: Record<string, any>) => void = () => {};
        const provider = {
            zotero_data_request: {
                handle: vi.fn(() => new Promise<Record<string, any>>((resolve) => { resolveHandler = resolve; })),
                errorResponse: () => ({ type: 'zotero_data', request_id: 'req-1', error: 'x' }),
            },
        };
        const conn = new ProviderConnection('https://api.example.com', provider);
        const sent = installFakeSocket(conn);
        (conn as any).serverSupportsRequestKeepalive = true;

        // Mirror onmessage: keepalives start on receipt, before dispatch.
        const request = { event: 'zotero_data_request', request_id: 'req-1' };
        (conn as any).maybeStartKeepalive(request, Date.now());
        await (conn as any).handleMessage(JSON.stringify(request), Date.now(), vi.fn());
        const [, context] = provider.zotero_data_request.handle.mock.calls[0] as any[];
        expect(typeof context.receivedAt).toBe('number');

        await vi.advanceTimersByTimeAsync(5_000);
        const parsed = () => sent.map((raw) => JSON.parse(raw));
        expect(parsed().filter((m) => m.type === 'request_keepalive')).toEqual([
            expect.objectContaining({ request_id: 'req-1', phase: 'running' }),
        ]);

        resolveHandler({ type: 'zotero_data', request_id: 'req-1', items: [] });
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(parsed().filter((m) => m.type === 'request_keepalive')).toHaveLength(1);
        expect(parsed().find((m) => m.type === 'zotero_data')).toBeTruthy();
    });

    it('stops keepalives when the connection state is reset', async () => {
        const provider = {
            zotero_data_request: {
                handle: vi.fn(() => new Promise<Record<string, any>>(() => {})),
                errorResponse: () => ({ type: 'zotero_data', request_id: 'req-1', error: 'x' }),
            },
        };
        const conn = new ProviderConnection('https://api.example.com', provider);
        const sent = installFakeSocket(conn);
        (conn as any).serverSupportsRequestKeepalive = true;

        // Mirror onmessage: keepalives start on receipt, before dispatch.
        const request = { event: 'zotero_data_request', request_id: 'req-1' };
        (conn as any).maybeStartKeepalive(request, Date.now());
        await (conn as any).handleMessage(JSON.stringify(request), Date.now(), vi.fn());
        await vi.advanceTimersByTimeAsync(5_000);
        const keepalives = () => sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'request_keepalive');
        expect(keepalives()).toHaveLength(1);

        (conn as any).resetConnectionState();
        // Re-arm a fake socket so a leaked timer would have somewhere to send to
        const after = installFakeSocket(conn);
        await vi.advanceTimersByTimeAsync(20_000);
        expect(keepalives()).toHaveLength(1);
        expect(after).toHaveLength(0);
    });

    it('stays silent when the backend does not advertise keepalives', async () => {
        const provider = {
            zotero_data_request: {
                handle: vi.fn(() => new Promise<Record<string, any>>(() => {})),
                errorResponse: () => ({ type: 'zotero_data', request_id: 'req-1', error: 'x' }),
            },
        };
        const conn = new ProviderConnection('https://api.example.com', provider);
        const sent = installFakeSocket(conn);

        // Mirror onmessage: keepalives start on receipt, before dispatch.
        const request = { event: 'zotero_data_request', request_id: 'req-1' };
        (conn as any).maybeStartKeepalive(request, Date.now());
        await (conn as any).handleMessage(JSON.stringify(request), Date.now(), vi.fn());
        await vi.advanceTimersByTimeAsync(20_000);
        expect(sent.map((raw) => JSON.parse(raw)).filter((m) => m.type === 'request_keepalive')).toHaveLength(0);
    });
});
