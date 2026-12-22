/** Per-connection progress, separate from the shared client's background work. */
export interface AuthCheck {
    stage: 'get_session' | 'refresh_session';
    reason?: 'session_error' | 'no_session' | 'refresh_failed';
    errorType?: AuthEvidence['auth_error_type'];
}

type Activity = 'storage_read' | 'storage_write' | 'storage_remove' | 'other_auth_fetch';
type RefreshFailure = 'timeout' | 'network' | 'http' | 'aborted' | 'body';

/** Only fixed categories, counts and elapsed times may leave the auth client. */
export interface AuthEvidence {
    auth_stage: AuthCheck['stage'];
    auth_failure_reason: NonNullable<AuthCheck['reason']> | 'account_changed' | 'timeout' | 'unexpected';
    auth_error_type?: 'retryable_fetch' | 'auth_api' | 'session_missing' | 'refresh_discarded' | 'lock_timeout' | 'other';
    auth_activity?: Activity | 'refresh_fetch' | 'refresh_body';
    auth_lock_held_ms?: number;
    auth_lock_waiters?: number;
    refresh_in_flight_ms?: number;
    refresh_attempt_count?: number;
    last_refresh_http_status?: number;
    last_refresh_failure?: RefreshFailure;
    last_refresh_failure_age_ms?: number;
}

export function authErrorType(error: unknown): AuthEvidence['auth_error_type'] {
    switch ((error as { name?: string } | null)?.name) {
        case 'AuthRetryableFetchError': return 'retryable_fetch';
        case 'AuthApiError': return 'auth_api';
        case 'AuthSessionMissingError': return 'session_missing';
        case 'AuthRefreshDiscardedError': return 'refresh_discarded';
        case 'LockAcquireTimeoutError': return 'lock_timeout';
        default: return 'other';
    }
}

// A single SDK client owns these operations. Same-client callers can also
// queue inside auth-js, so an empty outer queue does not imply an idle SDK.
let lock: { since: number; queue: readonly unknown[]; attempts: number } | undefined;
let refresh: { since: number; status?: number } | undefined;
let failure: { at: number; kind: RefreshFailure; status?: number; attempts: number } | undefined;
const activities = new Set<{ kind: Activity }>();

export function authLockAcquired(queue: readonly unknown[]): void {
    lock = { since: Date.now(), queue, attempts: 0 };
}

export function authLockReleased(): void {
    lock = undefined;
}

export async function trackAuthActivity<T>(kind: Activity, work: () => T | Promise<T>): Promise<T> {
    const entry = { kind };
    activities.add(entry);
    try {
        return await work();
    } finally {
        activities.delete(entry);
    }
}

export function beginRefreshRequest() {
    const request: { since: number; status?: number } = { since: Date.now() };
    refresh = request;
    const attempts = lock ? ++lock.attempts : 1;
    return {
        headers(status: number) { request.status = status; },
        finish(kind?: RefreshFailure) {
            if (refresh !== request) return;
            refresh = undefined;
            failure = kind ? { at: Date.now(), kind, status: request.status, attempts } : undefined;
        },
    };
}

/** Capture synchronously, before the diagnostic POST makes its own session lookup. */
export function authSnapshot(check: AuthCheck, reason: AuthEvidence['auth_failure_reason']): AuthEvidence {
    const now = Date.now();
    const age = (at: number) => Math.min(2_147_483_647, Math.max(0, now - at));
    const result: AuthEvidence = {
        auth_stage: check.stage,
        auth_failure_reason: reason,
        auth_error_type: check.errorType,
    };
    if (lock) {
        result.auth_lock_held_ms = age(lock.since);
        result.auth_lock_waiters = Math.min(10_000, lock.queue.length);
    }
    // Keep the preceding failed request across SDK backoff and its 60 s cooldown.
    if (failure && age(failure.at) < 120_000) {
        result.last_refresh_failure = failure.kind;
        result.last_refresh_failure_age_ms = age(failure.at);
        result.last_refresh_http_status = failure.status;
        result.refresh_attempt_count = Math.min(10_000, failure.attempts);
    }
    if (refresh) {
        result.auth_activity = refresh.status === undefined ? 'refresh_fetch' : 'refresh_body';
        result.refresh_in_flight_ms = age(refresh.since);
        result.refresh_attempt_count = Math.min(10_000, lock?.attempts ?? 1);
        if (refresh.status !== undefined) result.last_refresh_http_status = refresh.status;
    } else {
        for (const activity of activities) result.auth_activity = activity.kind;
    }
    return result;
}
