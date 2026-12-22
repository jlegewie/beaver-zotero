import type { SupabaseClient } from '@supabase/supabase-js';
import { authErrorType, beginRefreshRequest, trackAuthActivity } from './authTelemetry';

const REFRESH_TIMEOUT_MS = 10_000;
const REFRESH_TIMEOUT_MESSAGE = 'Token refresh timed out';

/**
 * Let a user retry a stalled refresh through the normal SDK lock. auth-js
 * caches failures for a minute, even for refreshSession(). It preserves our
 * fetch error's message, so leave server responses and other failures alone.
 * These protected fields are optional for SDKs without this cache.
 */
export function allowStalledRefreshRetry(auth: SupabaseClient['auth']): void {
    const client = auth as unknown as {
        lastRefreshFailure?: { result: { error: Error }; expiresAt: number } | null;
        refreshingDeferred?: { promise: Promise<unknown> } | null;
    };
    const expireTimeout = () => {
        const failure = client.lastRefreshFailure;
        const error = failure?.result?.error;
        if (failure && error?.message === REFRESH_TIMEOUT_MESSAGE && authErrorType(error) === 'retryable_fetch') {
            failure.expiresAt = 0;
        }
    };
    expireTimeout();
    // The chat deadline can fire before the SDK's last attempt finishes.
    // Expire its timeout before the queued session lookup takes the lock.
    void client.refreshingDeferred?.promise.then(expireTimeout, () => {});
}

/** Statuses that say nothing about the refresh token: retry them. */
const RETRYABLE_CLIENT_STATUSES = new Set([408, 425, 429]);

function requestUrl(input: unknown): string {
    if (typeof input === 'string') return input;
    if (input && typeof input === 'object') {
        const candidate = input as { url?: unknown; href?: unknown };
        if (typeof candidate.url === 'string') return candidate.url;
        if (typeof candidate.href === 'string') return candidate.href;
    }
    return String(input);
}

/** Whether `input` is an auth-js refresh-token grant. */
export function isTokenRefreshRequest(input: unknown): boolean {
    const url = requestUrl(input);
    return url.includes('/auth/v1/token') && url.includes('grant_type=refresh_token');
}

/**
 * Whether a failed refresh response is the auth server's own verdict on the
 * refresh token: a JSON 4xx error. Anything else may be transient or may not
 * come from the auth server at all.
 */
export function isAuthServerRejection(response: Response): boolean {
    if (response.status < 400 || response.status >= 500) return false;
    if (RETRYABLE_CLIENT_STATUSES.has(response.status)) return false;
    const contentType = response.headers.get('content-type') ?? '';
    return contentType.toLowerCase().includes('json');
}

/**
 * Bound the complete refresh grant, including a response that stalls after
 * headers. Reject inside fetch so auth-js keeps the saved session and owns
 * retries. Only a JSON rejection goes through its invalid-token handling.
 */
export function guardTokenRefreshFetch(baseFetch: typeof fetch, lifetime?: AbortSignal): typeof fetch {
    return async (url, init) => {
        if (!isTokenRefreshRequest(url)) {
            const send = () => baseFetch(url, lifetime && !init?.signal ? { ...init, signal: lifetime } : init);
            return requestUrl(url).includes('/auth/v1/') ? trackAuthActivity('other_auth_fetch', send) : send();
        }

        const controller = new AbortController();
        const request = beginRefreshRequest();
        let timedOut = false;
        let failure: 'network' | 'body' | 'http' = 'network';
        const abort = () => controller.abort();
        const caller = init?.signal ?? (url as { signal?: AbortSignal }).signal;
        const signals = [caller, lifetime];
        const cancelled = new Promise<never>((_, reject) => {
            controller.signal.addEventListener('abort', () =>
                reject(new TypeError(timedOut ? REFRESH_TIMEOUT_MESSAGE : 'Token refresh aborted')));
        });
        for (const signal of signals) {
            if (signal?.aborted) abort();
            else signal?.addEventListener('abort', abort);
        }
        const timer = setTimeout(() => {
            timedOut = true;
            abort();
        }, REFRESH_TIMEOUT_MS);
        try {
            if (controller.signal.aborted) return await cancelled;
            const response = await Promise.race([baseFetch(url, { ...init, signal: controller.signal }), cancelled]);
            request.headers(response.status);
            if (!response.ok && !isAuthServerRejection(response)) {
                failure = 'http';
                throw new TypeError(`Token refresh failed with HTTP ${response.status}`);
            }
            // Drain a copy of the small grant so the SDK can still read the original.
            failure = 'body';
            await Promise.race([response.clone().arrayBuffer(), cancelled]);
            request.finish(response.ok ? undefined : 'http');
            return response;
        } catch (error) {
            request.finish(timedOut ? 'timeout' : controller.signal.aborted ? 'aborted' : failure);
            throw error;
        } finally {
            clearTimeout(timer);
            for (const signal of signals) signal?.removeEventListener('abort', abort);
        }
    };
}
