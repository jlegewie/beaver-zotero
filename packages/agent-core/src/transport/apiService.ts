import { AuthApiError, AuthError, AuthSessionMissingError, isAuthRetryableFetchError } from '@supabase/supabase-js';
import { isApiError, isSessionExpiredError, isSessionRefreshError, ApiError, CredentialsBlockedError, RequestTimeoutError, ServerError, SessionExpiredError, SessionRefreshError } from '../types/apiErrors';
import { logger } from '../platform/logger';
import { credentials, getCredentialGeneration, assertCredentialGeneration, reportSessionRejected } from './credentials';
import { recordBackendHttpSuccess } from './backendReachability';
import { getApiBaseUrl, getTransportConfigurationError } from './config';
import { getRuntimeAdapter } from '../platform/runtime';

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * The 403 details the backend's bearer scheme emits when a request arrives
 * without a usable `Authorization` header.
 *
 * Reaching one of these proves the header was lost in transit rather than
 * rejected: `getAuthHeaders` throws instead of dispatching a request without a
 * token, so every request this class sends carries one.
 */
const CREDENTIALS_BLOCKED_DETAILS = new Set([
    'Not authenticated',
    'Invalid authentication credentials',
]);

/** Per-request overrides. */
export interface RequestOptions {
    /**
     * Give up this many milliseconds after the call starts. Off by default, so
     * a request runs until the connection settles. Set it when a caller blocks
     * UI on the result and a stalled backend would leave it stuck.
     *
     * This is a deadline for the whole call, not per attempt: it spans the auth
     * lookup, the connection, a 401 refresh-and-retry, and reading the response
     * body. Exceeding it always surfaces as `SessionRefreshError`, which callers
     * treat as retryable.
     *
     * The deadline races the call rather than cancelling it, so it only stops
     * the caller from waiting — it does not stop work already in flight. Parts
     * of the call that don't observe the abort signal (a stalled Supabase auth
     * lookup or token refresh) keep running in the background until they
     * settle on their own.
     */
    timeoutMs?: number;
    /**
     * Called just before each dispatch, including the retry after a token
     * refresh; throwing stops the request. For a request whose permission can
     * change while it waits on authentication.
     */
    assertDispatch?: () => void;
    /**
     * Enable conditional GET caching via `ETag` / `If-None-Match` scoped to the
     * current credential generation. On HTTP 304, returns a fresh parse of the
     * cached body without re-downloading it.
     */
    etagCache?: boolean;
}

export interface PostOptions extends RequestOptions {
    /** A non-idempotent submission must never be replayed on redirects or a 401. */
    singleAttempt?: boolean;
    /** Bind both the initial token and any refreshed token to the originating account. */
    expectedAccountId?: string;
    /** Withhold even malformed response bodies from diagnostics. */
    sensitiveResponse?: boolean;
    /** Discard error details that may echo private request data. */
    privateErrors?: boolean;
}

interface DispatchOptions extends PostOptions {
    rawBody?: Uint8Array;
    headers?: Record<string, string>;
    acceptNotModified?: boolean;
}

function checkAccount(expected: string | undefined, actual: string | undefined): void {
    if (expected !== undefined && actual !== expected) {
        throw Object.assign(new Error('The account changed during this operation'), { code: 'ACCOUNT_CHANGED' });
    }
}

export const MAX_ETAG_CACHE_ENTRIES = 64;
/** Maximum UTF-16 byte budget held across all ETag entries per ApiService instance. */
export const MAX_ETAG_CACHE_BYTES = 4 * 1024 * 1024;
/** Maximum UTF-16 byte size of a single cached ETag response body. */
export const MAX_ETAG_CACHE_ENTRY_BYTES = 1 * 1024 * 1024;

interface EtagCacheEntry {
    etag: string;
    bodyText: string;
    bytes: number;
}

/** An in-flight call's abort controller plus the deadline that armed it. */
interface RequestDeadline {
    controller: AbortController;
    timeoutMs: number;
}

/**
 * Runs `call` under a deadline when one is requested.
 *
 * `fetch` resolves as soon as response headers arrive, so a timer cleared at
 * that point leaves a stalled body read unbounded. The timer stays armed until
 * the race below settles, which covers `call` through parsing the body.
 *
 * Not every step inside `call` observes the abort signal (a stalled Supabase
 * auth lookup or token refresh never sees it — only `fetch` does). Racing
 * `call` against a promise that rejects on abort lets this function settle
 * even when `call` itself never will; `call`'s own work is left running in
 * the background rather than cancelled.
 */
async function withDeadline<T>(
    options: RequestOptions | undefined,
    call: (deadline?: RequestDeadline) => Promise<T>,
): Promise<T> {
    const timeoutMs = options?.timeoutMs;
    if (!timeoutMs) return call();

    const deadline: RequestDeadline = { controller: new AbortController(), timeoutMs };
    // Built once so both the timeout race and the abort-reclassification
    // below throw the exact same error.
    const timeoutError = new RequestTimeoutError(`Request timed out after ${timeoutMs}ms`);

    let onAbort: () => void = () => {};
    const timedOut = new Promise<never>((_, reject) => {
        onAbort = () => reject(timeoutError);
        deadline.controller.signal.addEventListener('abort', onAbort);
    });

    const timer = setTimeout(() => deadline.controller.abort(), timeoutMs);
    try {
        return await Promise.race([call(deadline), timedOut]);
    } catch (error) {
        // Classify here rather than at the fetch: an expired deadline can also
        // surface while reading the body, or while `call` is stuck somewhere
        // that ignores the signal entirely — either way the abort would
        // otherwise escape raw or be mistaken for a status that arrived with
        // it. Callers treat `SessionRefreshError` as retryable, which a
        // timeout is.
        if (deadline.controller.signal.aborted) {
            throw timeoutError;
        }
        throw error;
    } finally {
        clearTimeout(timer);
        deadline.controller.signal.removeEventListener('abort', onAbort);
    }
}

/**
* Base API service that handles authentication and common HTTP methods
*/
export class ApiService {
    /** Set only when a caller pins this instance to a specific backend. */
    private overrideBaseUrl?: string;
    private responseGenerations = new WeakMap<Response, number>();
    private etagCache = new Map<string, EtagCacheEntry>();
    private etagCacheBytes = 0;
    private etagCacheGeneration: number | undefined;

    constructor(baseUrl?: string) {
        this.overrideBaseUrl = baseUrl;
    }

    /**
    * Resolved per use rather than captured at construction, so a host can
    * register its transport config after this module has loaded.
    */
    protected get baseUrl(): string {
        return this.overrideBaseUrl ?? getApiBaseUrl();
    }

    /**
    * Sets the base URL for API requests
    * @param baseUrl The new base URL
    */
    setBaseUrl(baseUrl: string): void {
        this.overrideBaseUrl = baseUrl;
    }

    private buildAuthHeaders(token: string): Record<string, string> {
        return {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`,
            ...this.getVersionHeaders()
        };
    }

    private createSessionRefreshError(message?: string, status?: number): SessionRefreshError {
        const normalizedStatus = status && status > 0 ? status : 503;
        const statusText = normalizedStatus === 429
            ? 'Too Many Requests'
            : 'Service Unavailable';

        return new SessionRefreshError(message, normalizedStatus, statusText);
    }

    private classifyRefreshError(error: unknown): SessionExpiredError | SessionRefreshError {
        const e = error as { name?: string; message?: string; status?: number } | null | undefined;
        // When the OS reports we're offline, no supabase classification can prove the session
        // is permanently gone. Always treat as transient so callers don't trigger logout.
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
            return this.createSessionRefreshError('Offline', 0);
        }

        if (isAuthRetryableFetchError(error)) {
            return this.createSessionRefreshError(e?.message, e?.status);
        }

        if ((error instanceof AuthSessionMissingError || e?.name === 'AuthSessionMissingError')) {
            return new SessionExpiredError('User not authenticated');
        }

        if ((error instanceof AuthApiError || e?.name === 'AuthApiError')) {
            if (e?.status === 429 || (e?.status ?? 0) >= 500) {
                return this.createSessionRefreshError(e?.message, e?.status);
            }

            return new SessionExpiredError('Session expired and refresh failed');
        }

        if (error instanceof AuthError) {
            return this.createSessionRefreshError(e?.message, e?.status);
        }

        // Defense-in-depth for auth errors that may lose their prototype
        // across boundaries and arrive as plain Error-like objects.
        if (
            typeof error === 'object' &&
            error !== null &&
            'message' in error &&
            typeof e?.message === 'string' &&
            e?.message.includes('Invalid Refresh Token')
        ) {
            return new SessionExpiredError('Session expired and refresh failed');
        }

        return this.createSessionRefreshError('Session refresh failed');
    }

    private async refreshAccessToken(context: string, expectedAccountId?: string): Promise<string> {
        try {
            const refreshResult = await credentials.refreshSession();

            if (refreshResult.error) {
                logger(`${context}: session refresh failed: ${refreshResult.error?.message}`, 2);
                throw this.classifyRefreshError(refreshResult.error);
            }

            const token = refreshResult.data.session?.access_token;
            if (!token) {
                logger(`${context}: session refresh returned no access token`, 2);
                throw new SessionExpiredError('Session expired and refresh failed');
            }

            checkAccount(expectedAccountId, refreshResult.data.session?.user?.id);
            return token;
        } catch (error) {
            if ((error as any)?.code === 'ACCOUNT_CHANGED') throw error;
            if (isSessionExpiredError(error) || isSessionRefreshError(error)) {
                throw error;
            }

            logger(`${context}: unexpected error during session refresh: ${error}`, 2);
            throw this.createSessionRefreshError('Session refresh failed');
        }
    }

    private async request(
        endpoint: string,
        method: HttpMethod,
        body?: unknown,
        deadline?: RequestDeadline,
        options?: DispatchOptions,
    ): Promise<Response> {
        const generation = getCredentialGeneration();
        const configurationError = getTransportConfigurationError();
        if (configurationError) throw new Error(configurationError);
        try {
            return await this.performRequest(endpoint, method, body, deadline, options);
        } catch (error) {
            assertCredentialGeneration(generation);
            if (!deadline?.controller.signal.aborted && isSessionExpiredError(error)) {
                reportSessionRejected(generation);
            }
            throw error;
        }
    }

    private async performRequest(
        endpoint: string,
        method: HttpMethod,
        body?: unknown,
        deadline?: RequestDeadline,
        options?: DispatchOptions,
    ): Promise<Response> {
        const generation = getCredentialGeneration();
        const bodyText = body === undefined ? undefined : JSON.stringify(body);
        const requestBody = options?.rawBody ?? bodyText;
        const logMessage = `${method}: ${endpoint}`;

        // Supabase auth calls do not accept our AbortSignal. Do not let one
        // that finishes after the caller's deadline dispatch a request late.
        const throwIfDeadlineExpired = () => {
            assertCredentialGeneration(generation);
            if (deadline?.controller.signal.aborted) {
                throw new RequestTimeoutError(`Request timed out after ${deadline.timeoutMs}ms`);
            }
        };

        const makeRequest = async (headers: Record<string, string>): Promise<Response> => {
            try {
                throwIfDeadlineExpired();
                options?.assertDispatch?.();
                return await fetch(`${this.baseUrl}${endpoint}`, {
                    method,
                    ...(options?.singleAttempt ? { redirect: 'error' as const, credentials: 'omit' as const } : {}),
                    headers: { ...headers, ...options?.headers },
                    // `ArrayBufferLike`-backed views do not satisfy the DOM's
                    // `BodyInit`; the bytes a caller hands `postRaw` are always
                    // ArrayBuffer-backed, so narrow rather than widen.
                    body: requestBody as string | Uint8Array<ArrayBuffer> | undefined,
                    ...(deadline ? { signal: deadline.controller.signal } : {}),
                });
            } catch (e) {
                assertCredentialGeneration(generation);
                // An expired deadline aborts the fetch; `withDeadline` owns that
                // classification, so leave it alone here.
                if (deadline?.controller.signal.aborted) throw e;
                // fetch throws TypeError on network failure (offline, DNS, TLS, aborted).
                // We reuse SessionRefreshError as the typed transient signal even though
                // this isn't actually a session-refresh path — callers (useProfileSync,
                // sync.ts) treat SessionRefreshError as retryable, which is the desired
                // behavior here. If the type-name mismatch becomes confusing, introduce
                // a generic TransientNetworkError class and update isTransientNetworkError.
                if (e instanceof TypeError) {
                    throw new SessionRefreshError(e.message || 'Network request failed', 0, 'Network Error');
                }
                throw e;
            }
        };

        let headers = await this.getAuthHeaders(options?.expectedAccountId);
        throwIfDeadlineExpired();
        logger(logMessage);

        let response = await makeRequest(headers);
        throwIfDeadlineExpired();
        if (response.status === 401 && !options?.singleAttempt) {
            logger(`${method}: Received 401 for ${endpoint}. Refreshing session and retrying once.`, 2);
            const refreshedToken = await this.refreshAccessToken(`${method} ${endpoint}`, options?.expectedAccountId);
            throwIfDeadlineExpired();
            headers = this.buildAuthHeaders(refreshedToken);
            response = await makeRequest(headers);
            throwIfDeadlineExpired();

            if (response.status === 401) {
                logger(`${method}: Received 401 again for ${endpoint} after refresh.`, 2);
                throw new SessionExpiredError('Session expired after retry');
            }
        }

        throwIfDeadlineExpired();
        if (!response.ok && !(options?.acceptNotModified && response.status === 304)) {
            await this.handleApiError(response, generation, options);
        }

        // Every successful REST call proves Beaver's regular HTTPS API was
        // reachable; connection-failure diagnostics report how recent that
        // proof is. The recorder normalizes the path so no query strings or
        // dynamic identifiers (thread/run ids, item keys) reach telemetry.
        recordBackendHttpSuccess(endpoint);

        this.responseGenerations.set(response, generation);
        return response;
    }

    private async parseJsonResponse<T>(response: Response, method: HttpMethod, sensitive = false): Promise<T> {
        const responseText = await response.text();
        const generation = this.responseGenerations.get(response);
        if (generation !== undefined) assertCredentialGeneration(generation);
        return this.parseJsonText<T>(responseText, method, sensitive);
    }

    private parseJsonText<T>(responseText: string, method: HttpMethod, sensitive = false): T {
        try {
            return JSON.parse(responseText) as T;
        } catch {
            if (sensitive) throw new Error('Invalid JSON response.');
            // Native parse errors can include excerpts of private response data.
            logger(`${method}: JSON parse error`, 2);
            throw new SyntaxError('Invalid API response');
        }
    }
    
    /**
    * Gets authentication headers with JWT token if user is signed in.
    * This method leverages credentials.getSession() to ensure a valid
    * access token is available, automatically handling token refreshes.
    */
    async getAuthHeaders(expectedAccountId?: string): Promise<Record<string, string>> {
        const { data, error } = await credentials.getSession();

        if (error) {
            logger(`Error getting session: ${(error as any).message}`, 2);
            throw this.classifyRefreshError(error);
        }

        if (!data.session) {
            throw new SessionExpiredError('User not authenticated');
        }

        checkAccount(expectedAccountId, data.session.user?.id);
        // Defense-in-depth: refresh if the token expires within 30s
        const expiresAt = data.session.expires_at;
        if (expiresAt && expiresAt - Math.floor(Date.now() / 1000) < 30) {
            logger('Access token expired or near-expiry, refreshing session');
            const refreshedToken = await this.refreshAccessToken('getAuthHeaders', expectedAccountId);
            return this.buildAuthHeaders(refreshedToken);
        }
        
        const token = data.session.access_token;
        if (!token) {
            throw new SessionExpiredError('No access token available');
        }

        return this.buildAuthHeaders(token);
    }

    /**
    * Adds host and plugin version identifiers to outgoing headers when available.
    *
    * These headers are diagnostic, so a host adapter that cannot report them
    * must not fail the request: a throwing adapter degrades to no headers.
    */
    private getVersionHeaders(): Record<string, string> {
        try {
            return getRuntimeAdapter().getVersionHeaders?.() ?? {};
        } catch (error) {
            logger(`ApiService: version headers unavailable: ${error}`, 2);
            return {};
        }
    }
    
    /**
    * Handles API response errors and throws appropriate custom errors
    */
    private async handleApiError(response: Response, generation: number, options?: PostOptions): Promise<never> {
        const privateErrors = options?.privateErrors;
        const sensitive = privateErrors || options?.sensitiveResponse;
        // Private requests may echo sensitive fields. Read only for blocked credentials.
        if (privateErrors && response.status !== 403) {
            assertCredentialGeneration(generation);
            if (response.status >= 500) throw new ServerError();
            throw new ApiError(response.status, response.statusText);
        }
        if (!sensitive) logger(`API error ${response.status}`, 2);
        try {
            const errorBody = await response.text();
            assertCredentialGeneration(generation);
            const errorJson = JSON.parse(errorBody);
            const detail = errorJson.detail;
            if (response.status === 403 && typeof detail === 'string' && CREDENTIALS_BLOCKED_DETAILS.has(detail)) {
                throw new CredentialsBlockedError();
            }
            if (privateErrors) throw new ApiError(response.status, response.statusText);
            if (typeof detail === 'object' && detail !== null && !Array.isArray(detail)) {
                throw new ApiError(
                    response.status,
                    response.statusText,
                    detail.message || response.statusText,
                    detail.code,
                    detail,
                );
            }
            throw new ApiError(
                response.status,
                response.statusText,
                detail || errorJson.message || response.statusText,
            );
        } catch (e) {
            assertCredentialGeneration(generation);
            if (isApiError(e)) throw e;
            if (response.status >= 500) {
                throw new ServerError(`Server error: ${response.status} - ${response.statusText}`);
            }
            throw new ApiError(response.status, response.statusText);
        }
    }
    
    private etagCacheFor(generation: number): Map<string, EtagCacheEntry> {
        if (this.etagCacheGeneration !== generation) {
            this.etagCache.clear();
            this.etagCacheBytes = 0;
            this.etagCacheGeneration = generation;
        }
        return this.etagCache;
    }

    private readEtagCache(generation: number, cacheKey: string): EtagCacheEntry | undefined {
        const cache = this.etagCacheFor(generation);
        const entry = cache.get(cacheKey);
        if (!entry) return undefined;
        // Refresh insertion order for LRU eviction.
        cache.delete(cacheKey);
        cache.set(cacheKey, entry);
        return entry;
    }

    private writeEtagCache(generation: number, cacheKey: string, etag: string, bodyText: string): void {
        const cache = this.etagCacheFor(generation);
        const prev = cache.get(cacheKey);
        if (prev) {
            this.etagCacheBytes -= prev.bytes;
            cache.delete(cacheKey);
        }
        const bytes = bodyText.length * 2;
        if (bytes > MAX_ETAG_CACHE_ENTRY_BYTES) {
            return;
        }
        cache.set(cacheKey, { etag, bodyText, bytes });
        this.etagCacheBytes += bytes;
        while (cache.size > MAX_ETAG_CACHE_ENTRIES || this.etagCacheBytes > MAX_ETAG_CACHE_BYTES) {
            const oldest = cache.entries().next().value;
            if (!oldest) break;
            cache.delete(oldest[0]);
            this.etagCacheBytes -= oldest[1].bytes;
        }
    }

    /**
    * Performs a GET request
    */
    async get<T>(endpoint: string, options?: RequestOptions): Promise<T> {
        return withDeadline(options, async (deadline) => {
            if (!options?.etagCache) {
                const response = await this.request(endpoint, 'GET', undefined, deadline, { assertDispatch: options?.assertDispatch });
                return await this.parseJsonResponse<T>(response, 'GET');
            }
            const generation = getCredentialGeneration();
            const cacheKey = `${this.baseUrl}${endpoint}`;
            const cached = this.readEtagCache(generation, cacheKey);
            const response = await this.request(endpoint, 'GET', undefined, deadline, {
                assertDispatch: options.assertDispatch,
                ...(cached ? { headers: { 'If-None-Match': cached.etag }, acceptNotModified: true } : {}),
            });
            if (response.status === 304 && cached) {
                assertCredentialGeneration(generation);
                return this.parseJsonText<T>(cached.bodyText, 'GET');
            }
            const responseText = await response.text();
            const responseGen = this.responseGenerations.get(response) ?? generation;
            assertCredentialGeneration(responseGen);
            const data = this.parseJsonText<T>(responseText, 'GET');
            const etag = response.headers?.get?.('etag') ?? response.headers?.get?.('ETag');
            if (etag) {
                this.writeEtagCache(responseGen, cacheKey, etag, responseText);
            }
            return data;
        });
    }

    /**
    * Performs a POST request
    */
    async post<T>(endpoint: string, body: any, options?: PostOptions): Promise<T> {
        return withDeadline(options, async (deadline) => {
            const response = await this.request(endpoint, 'POST', body, deadline, {
                singleAttempt: options?.singleAttempt,
                privateErrors: options?.privateErrors,
                assertDispatch: options?.assertDispatch,
                expectedAccountId: options?.expectedAccountId,
                sensitiveResponse: options?.sensitiveResponse,
            });
            return await this.parseJsonResponse<T>(response, 'POST', options?.sensitiveResponse);
        });
    }

    /**
     * POST an already-encoded body (e.g. gzip-compressed JSON) through the
     * normal auth/retry path. `headers` must carry the encoding the bytes are
     * in — nothing here inspects or re-encodes them.
     */
    protected async postRaw<T>(
        endpoint: string,
        rawBody: Uint8Array,
        headers: Record<string, string>,
        options?: RequestOptions,
    ): Promise<T> {
        return withDeadline(options, async (deadline) => {
            const response = await this.request(endpoint, 'POST', undefined, deadline, {
                rawBody,
                headers,
                assertDispatch: options?.assertDispatch,
            });
            return await this.parseJsonResponse<T>(response, 'POST');
        });
    }
    
    /**
     * POST a JSON body and return the response's raw bytes and headers, for
     * endpoints that answer with a file instead of JSON. Errors are handled
     * like any other request.
     */
    protected async postForBytes(
        endpoint: string,
        body: unknown,
        options?: RequestOptions,
    ): Promise<{ bytes: Uint8Array; headers: Response['headers'] }> {
        return withDeadline(options, async (deadline) => {
            const response = await this.request(endpoint, 'POST', body, deadline, {
                assertDispatch: options?.assertDispatch,
            });
            const bytes = new Uint8Array(await response.arrayBuffer());
            const generation = this.responseGenerations.get(response);
            if (generation !== undefined) assertCredentialGeneration(generation);
            return { bytes, headers: response.headers };
        });
    }

    protected async put<T>(endpoint: string, body: unknown, options?: RequestOptions): Promise<T> {
        return withDeadline(options, async (deadline) => {
            const response = await this.request(endpoint, 'PUT', body, deadline, { assertDispatch: options?.assertDispatch });
            return await this.parseJsonResponse<T>(response, 'PUT');
        });
    }

    /**
    * Performs a PATCH request
    */
    async patch<T>(endpoint: string, body: any, options?: RequestOptions): Promise<T> {
        return withDeadline(options, async (deadline) => {
            const response = await this.request(endpoint, 'PATCH', body, deadline, { assertDispatch: options?.assertDispatch });
            return await this.parseJsonResponse<T>(response, 'PATCH');
        });
    }
    
    /**
    * Performs a DELETE request
    */
    async delete(endpoint: string, options?: Pick<RequestOptions, 'timeoutMs'>): Promise<void> {
        await withDeadline(options, (deadline) => this.request(endpoint, 'DELETE', undefined, deadline));
    }
}
