import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentService, getWSAuthToken } from '@beaver/agent-core/transport/agentService';
import { reportConnectionFailure } from '@beaver/agent-core/transport/clients/diagnosticsService';
import { setTransportConfig } from '@beaver/agent-core/transport/config';
import { allowStalledRefreshRetry } from '@beaver/agent-core/transport/tokenRefreshFetch';
import {
    disposeSupabaseClient,
    setSupabaseAuthPolicy,
    setSupabaseFetchAdapter,
    setSupabaseStorageAdapter,
    supabase,
} from '@beaver/agent-core/transport/supabaseClient';
import type { AgentRunRequest, WSCallbacks } from '@beaver/agent-core/protocol/agentProtocol';

afterEach(async () => {
    await disposeSupabaseClient();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('sign-in failure evidence with the installed auth SDK', () => {
    it('captures a shared refresh at chat timeout and a cached failure before recovery', async () => {
        vi.useFakeTimers();
        const values = new Map<string, string>();
        const sessionKey = 'sb-example-auth-token';
        const grant = vi.fn<typeof fetch>(() => new Promise(() => {}));
        const post = vi.fn<typeof fetch>(async () => new Response(null, { status: 202 }));
        vi.stubGlobal('fetch', post);
        setTransportConfig({
            apiBaseUrl: 'https://backend.invalid',
            supabaseUrl: 'https://example.invalid',
            supabaseAnonKey: 'mock',
        });
        setSupabaseAuthPolicy({ forceAutoRefresh: false });
        setSupabaseFetchAdapter(grant);
        setSupabaseStorageAdapter({
            getItem: key => values.get(key) ?? null,
            setItem: (key, value) => { values.set(key, value); },
            removeItem: key => { values.delete(key); },
        });
        await supabase.auth.initialize();
        await vi.advanceTimersByTimeAsync(0);
        await supabase.auth.stopAutoRefresh();
        const saved = {
            access_token: 'private-access', refresh_token: 'private-refresh', token_type: 'bearer',
            expires_at: Date.now() / 1000 - 1, expires_in: 3600, user: { id: 'private-user' },
        };
        values.set(sessionKey, JSON.stringify(saved));

        const connect = () => new AgentService('https://backend.invalid')
            .connect({ type: 'chat' } as AgentRunRequest, {} as WSCallbacks)
            .catch(error => error.evidence);
        // A background read already holds the SDK lock when the chat starts.
        const background = supabase.auth.getSession();
        await vi.advanceTimersByTimeAsync(1_000);
        const first = connect();
        await vi.advanceTimersByTimeAsync(20_000);
        const evidence = await first;
        expect(evidence).toMatchObject({
            stage: 'auth', timedOut: true,
            auth: {
                auth_failure_reason: 'timeout', auth_stage: 'get_session',
                auth_activity: 'refresh_fetch', auth_lock_held_ms: 21_000, auth_lock_waiters: 0,
                refresh_in_flight_ms: 400, refresh_attempt_count: 3,
                last_refresh_failure: 'timeout', last_refresh_failure_age_ms: 800,
            },
        });
        expect(grant.mock.calls[0][1]?.signal?.aborted).toBe(true);
        await vi.advanceTimersByTimeAsync(10_000);
        expect((await background).error?.name).toBe('AuthRetryableFetchError');
        expect(values.has(sessionKey)).toBe(true);

        const cached = await connect();
        expect(cached.auth).toMatchObject({
            auth_stage: 'get_session', auth_failure_reason: 'session_error',
            auth_error_type: 'retryable_fetch', last_refresh_failure: 'timeout',
            last_refresh_failure_age_ms: 400, refresh_attempt_count: 3,
        });
        expect(cached.auth.auth_lock_held_ms).toBeUndefined();
        expect(grant).toHaveBeenCalledTimes(3);

        // The POST's own auth lookup must not overwrite the timeout snapshot.
        await reportConnectionFailure({ evidence });
        const body = post.mock.calls[0][1]?.body as string;
        expect(JSON.parse(body)).toMatchObject({
            auth_failure_reason: 'timeout', refresh_in_flight_ms: 400, auth_lock_held_ms: 21_000,
        });
        expect(body).not.toContain('private-');
        const restored = () => Response.json({
            ...saved, access_token: 'fresh', refresh_token: 'rotated', expires_at: Date.now() / 1000 + 3600,
        });
        grant.mockResolvedValueOnce(restored());
        allowStalledRefreshRetry(supabase.auth);
        await expect(getWSAuthToken()).resolves.toBe('fresh');
        expect(grant).toHaveBeenCalledTimes(4);
        expect(JSON.parse(values.get(sessionKey)!).refresh_token).toBe('rotated');

        // Retry while the final stalled grant still holds the SDK lock.
        values.set(sessionKey, JSON.stringify(saved));
        const stalled = connect();
        await vi.advanceTimersByTimeAsync(21_000);
        expect(await stalled).toMatchObject({ stage: 'auth', timedOut: true });
        expect(grant).toHaveBeenCalledTimes(7);
        grant.mockResolvedValueOnce(restored());
        allowStalledRefreshRetry(supabase.auth);
        const retry = getWSAuthToken();
        await vi.advanceTimersByTimeAsync(10_000);
        await expect(retry).resolves.toBe('fresh');
        expect(grant).toHaveBeenCalledTimes(8);
    });
});
