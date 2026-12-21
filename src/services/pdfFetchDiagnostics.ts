/**
 * Records why a background PDF fetch failed.
 *
 * `Zotero.Attachments.downloadFirstAvailableFile` walks resolver entries and
 * reports progress only through callbacks. The tracker turns those callbacks
 * into one attempt per entry (the access method, the host where the outcome was
 * decided, and an outcome) plus a single failure reason for the whole task.
 *
 * Esbuild-safe: no `react/*` imports, no bare `addon`.
 */

import type { LibraryFailureDetail } from './pdfRecovery/library/types';

/** Message of the error raised when the fetch budget elapses or the task is aborted. */
export const PDF_FETCH_CANCELLED_MESSAGE = 'PDF fetch cancelled or timed out';

/**
 * Access method of a download through the user's library. Its checks are
 * met in the library's own cookie container, so they say nothing about the
 * site in Zotero's: they never count as challenged hosts.
 */
export const LIBRARY_ACCESS_METHOD = 'library';

/** Most attempts reported for one fetch. */
export const MAX_PDF_FETCH_ATTEMPTS = 12;

/**
 * Failure outcomes, most informative first. When several entries failed in
 * different ways the earliest item here is reported as the task's reason.
 * `bot_challenge` outranks `captcha_skipped`, so a host that served a challenge
 * is never reported as merely skipped.
 *
 * - `not_pdf`: an HTML page came back instead of the file, usually a paywall or
 *   access page.
 * - `no_pdf_found`: a page loaded but had no PDF link.
 * - `already_tried`: a DOI redirected to a page an earlier entry already tried,
 *   so Zotero skipped it. It is last so it never stands in for a real failure.
 *   Only a skip on the first hop from doi.org is detected; a skip further along
 *   a redirect chain still reads `no_pdf_found`.
 */
export const PDF_FAILURE_PRIORITY = [
    'bot_challenge',
    'captcha_skipped',
    'rate_limited',
    'forbidden',
    'not_pdf',
    'no_pdf_found',
    'not_found',
    'server_error',
    'http_error',
    'network_error',
    'cancelled',
    'error',
    'already_tried',
] as const;

export type PdfFailureOutcome = (typeof PDF_FAILURE_PRIORITY)[number];

/** What happened to one resolver entry. */
export type PdfFetchOutcome = 'ok' | PdfFailureOutcome;

/** One resolver entry Zotero tried. Never carries a full URL. */
export interface PdfFetchAttempt {
    accessMethod?: string;
    /**
     * Lowercase host of the entry's last request, where its outcome was decided:
     * usually the publisher after redirects; `doi.org` when the DOI itself failed
     * or its redirect was skipped.
     */
    host?: string;
    /** What happened; for the user's library (`LIBRARY_ACCESS_METHOD`), its own reason when it gave one. */
    outcome: PdfFetchOutcome | LibraryFailureDetail;
    /** The request was held back by local pacing. */
    skipped?: boolean;
    /** HTTP status of the error that decided the outcome, when it had one. */
    status?: number;
}

/** Why the task failed: an attempt outcome, one of the task-level reasons, or the library's (`LibraryFailure`). */
export type PdfFetchFailureReason =
    | PdfFailureOutcome
    | 'no_sources'
    | 'timeout'
    | 'unsupported_type'
    | 'no_attempts'
    | 'needs_sign_in'
    | 'sign_in_failed'
    | 'needs_check'
    | 'no_pdf'
    | 'library_limit';

/**
 * A failure a source outside Zotero's resolver cascade has classified
 * itself: it saw the page, so it knows what stopped it.
 */
export class PdfFetchFailure extends Error {
    /** @param url The page that answered this way, when it says more than the site's host (a check on another host). */
    constructor(readonly outcome: PdfFailureOutcome, message: string, readonly url?: string, readonly httpStatus?: number) {
        super(message);
        this.name = 'PdfFetchFailure';
    }
}

interface ClassifiedError {
    skipped?: boolean;
    outcome: PdfFailureOutcome;
    status?: number;
}

/** Highest priority first. For equal outcomes prefer an actual response over a pacing skip. */
function mostInformative<T extends ClassifiedError>(errors: T[]): T | undefined {
    let best: T | undefined;
    for (const error of errors) {
        if (!best || (best.skipped && !error.skipped && best.outcome === error.outcome)
            || PDF_FAILURE_PRIORITY.indexOf(error.outcome) < PDF_FAILURE_PRIORITY.indexOf(best.outcome)) {
            best = error;
        }
    }
    return best;
}

/**
 * Whether a response is a bot check a person can pass: Cloudflare marks every
 * challenge page it serves (`cf-mitigated: challenge`). A 403 from Cloudflare
 * without the mark is often the site's own refusal, such as a paywall.
 * `response` is anything with `getResponseHeader` (an XHR, an HTTP channel)
 * or `headers.get`.
 */
export function isMarkedChallenge(response: unknown): boolean {
    return readHeader(response, 'cf-mitigated').includes('challenge');
}

/** The outcome an HTTP error status names, if it names one. */
export function outcomeOfStatus(status: number): PdfFailureOutcome | undefined {
    if (status === 429) return 'rate_limited';
    if (status === 401 || status === 403) return 'forbidden';
    if (status === 404 || status === 410) return 'not_found';
    if (status >= 500) return 'server_error';
    return undefined;
}

/**
 * Read a response header, lowercased, from an XHR or a Gecko channel
 * (`getResponseHeader`) or a fetch `Response` (`headers.get`); '' when it
 * has none.
 */
export function readHeader(response: any, name: string): string {
    try {
        const value = typeof response?.getResponseHeader === 'function'
            ? response.getResponseHeader(name)
            : response?.headers?.get?.(name);
        return typeof value === 'string' ? value.toLowerCase() : '';
    } catch {
        return '';
    }
}

function isInstance(error: unknown, ctor: unknown): boolean {
    return typeof ctor === 'function' && error instanceof (ctor as new () => unknown);
}

/**
 * Map an error from a Zotero download or page request to an outcome.
 *
 * Matches by shape and message so it works without Zotero's exception classes:
 * those carry no `name`, and the hidden-browser fallback throws plain errors.
 */
export function classifyRequestError(error: unknown): ClassifiedError {
    const e = error as any;
    const message = String(e?.message ?? '');

    if (e?.name === 'PdfFetchFailure' && PDF_FAILURE_PRIORITY.includes(e.outcome)) return { outcome: e.outcome };
    if (e?.name === 'ChallengeUrlSkipped') return { outcome: 'captcha_skipped' };
    // Beaver's own pacing held the request back (`SiteBusySkipped`).
    if (e?.name === 'SiteBusySkipped') return { outcome: 'rate_limited', skipped: true };
    if (message.startsWith('BrowserRequest:')) return { outcome: 'bot_challenge' };
    if (message === PDF_FETCH_CANCELLED_MESSAGE) return { outcome: 'cancelled' };

    const zotero = (globalThis as any).Zotero;
    if (isInstance(e, zotero?.Attachments?.InvalidPDFException)
        || /not a supported type/i.test(message)) {
        return { outcome: 'not_pdf' };
    }

    // Zotero reports a connection that never got a response (DNS, TLS, reset) as status 0.
    if (e?.status === 0 && e?.xmlhttp) return { outcome: 'network_error' };

    const status = typeof e?.status === 'number' && e.status > 0 ? e.status : undefined;
    if (status !== undefined) {
        // A 403 or 503 from Cloudflare without the mark is the site's own refusal, such as a paywall.
        if (isMarkedChallenge(e.xmlhttp)) return { outcome: 'bot_challenge', status };
        return { outcome: outcomeOfStatus(status) ?? 'http_error', status };
    }

    if (isInstance(e, zotero?.HTTP?.TimeoutException)
        || isInstance(e, zotero?.HTTP?.BrowserOfflineException)
        || /timed out|offline|NS_ERROR_|NetworkError|Failed to fetch/i.test(message)) {
        return { outcome: 'network_error' };
    }
    return { outcome: 'error' };
}

function hostOf(url: string): string | undefined {
    try {
        return new URL(url).host.toLowerCase() || undefined;
    } catch {
        return undefined;
    }
}

/**
 * URL of the response an error carries: a fetch `Response` (`url`) or an XHR
 * (`responseURL`). Both are the final URL after redirects, which Zotero follows
 * without another `onBeforeRequest`.
 */
export function responseUrlOf(error: unknown): string | undefined {
    const response = (error as any)?.xmlhttp;
    try {
        const url = response?.responseURL || response?.url;
        return typeof url === 'string' && url ? url : undefined;
    } catch {
        return undefined;
    }
}

function responseHostOf(error: unknown): string | undefined {
    const url = responseUrlOf(error);
    return url ? hostOf(url) : undefined;
}

function isDoiResolverHost(host?: string): boolean {
    return host === 'doi.org' || host === 'dx.doi.org';
}

interface Entry {
    accessMethod?: string;
    host?: string;
    requests: number;
    /** Additional response evidence private to retrieval history. */
    responseHost?: string;
    httpStatus?: number;
    /** Each error with the host of the request it belongs to. */
    errors: Array<ClassifiedError & { host?: string }>;
    /** Set once the entry's outcome is known beyond what its errors say. */
    final?: PdfFetchOutcome;
    /** The user's library's own account of its failure, classified separately. */
    libraryDetail?: LibraryFailureDetail;
}

export interface PdfFetchDiagnostics {
    /** Hooks for `downloadFirstAvailableFile`; compose them with other hooks. */
    onAccessMethodStart(accessMethod?: string): void;
    onBeforeRequest(url: string): void;
    /** Records the error and returns false, so Zotero skips the URL rather than retrying. */
    onRequestError(error: unknown): false;
    /** The fetch budget elapsed. Later callbacks are ignored. */
    markTimeout(): void;
    /** The fetch was cancelled or abandoned. Later callbacks are ignored. */
    stop(): void;
    /** A file was downloaded by the latest entry. */
    markSucceeded(url?: string): void;
    /** The downloaded file's type cannot be attached. */
    markUnsupportedType(): void;
    /**
     * Record one request to a source outside Zotero's resolver cascade as a
     * finished attempt: a success without `error`, otherwise a failure
     * classified like a cascade error. Recorded even after the cascade
     * stopped, since such a source runs on its own budget.
     */
    recordSourceAttempt(accessMethod: string, host: string, error?: unknown, libraryDetail?: LibraryFailureDetail): void;
    /**
     * Resolver attempts in order, capped at {@link MAX_PDF_FETCH_ATTEMPTS}.
     * Over the cap the last attempt is kept, so a fallback source that runs
     * after a long cascade is still reported.
     */
    attempts(): PdfFetchAttempt[];
    /** Library attempts are captured separately, including any session fallback. */
    history(threw: boolean): { attempts: PdfFetchAttempt[]; failure: string };
    /**
     * Hosts any request was challenged on (`bot_challenge`) or skipped at for
     * a challenge (`captcha_skipped`). Unlike `attempts()`, which keeps one
     * error per entry, this counts every error of every entry.
     */
    challengedHosts(): Set<string>;
    /**
     * Why the task failed.
     *
     * Checked in order: no resolvers (`resolverCount === 0`), budget timeout,
     * unsupported file type, a failure after the file was downloaded (`error`),
     * the highest-priority attempt outcome, then `error` if the task threw or
     * `no_attempts` if Zotero tried nothing. A throw before or after the
     * download therefore never borrows an attempt's reason. Leave
     * `resolverCount` undefined when resolvers were never built.
     */
    failureReason(state: { resolverCount?: number; threw: boolean }): PdfFetchFailureReason;
}

/** Create a tracker for one PDF fetch: Zotero's resolver cascade and any other sources. */
export function createPdfFetchDiagnostics(): PdfFetchDiagnostics {
    const entries: Entry[] = [];
    let timedOut = false;
    let stopped = false;
    let succeeded = false;
    let unsupportedType = false;

    const latest = (): Entry | undefined => entries[entries.length - 1];
    const startEntry = (accessMethod?: string): Entry => {
        const entry: Entry = { accessMethod, requests: 0, errors: [] };
        entries.push(entry);
        return entry;
    };

    // An entry can fail more than once (a page hop, then its file link; Zotero
    // also re-requests a refused redirect target), so it reports its most
    // informative error, with that error's status and host. An entry that made
    // requests without error and produced nothing is a page with no PDF link,
    // unless the run was cut off while it was in flight, or its last request
    // was the DOI resolver: doi.org almost always redirects or errors, so
    // ending there means Zotero skipped the redirect target as already tried.
    // Zotero gives no signal when it skips, so a skip after a second redirect
    // or a meta refresh ends on another host and still reads `no_pdf_found`,
    // and a DOI that doi.org answers with a page of its own (several registered
    // destinations) reads `already_tried`. Both are rare.
    const resolve = (history = false): PdfFetchAttempt[] => entries
        .filter(entry => entry.requests > 0)
        .map((entry) => {
            const worst = entry.final ? undefined : mostInformative(entry.errors);
            const outcome: PdfFetchOutcome = entry.final
                ?? worst?.outcome
                ?? (isDoiResolverHost(entry.host) ? 'already_tried' : 'no_pdf_found');
            const host = (history && entry.responseHost) || worst?.host || entry.host;
            const status = history ? entry.httpStatus ?? worst?.status : worst?.status;
            return {
                ...(entry.accessMethod ? { accessMethod: entry.accessMethod } : {}),
                ...(host ? { host } : {}),
                outcome: entry.libraryDetail ?? outcome,
                ...(worst?.skipped ? { skipped: true } : {}),
                ...(status !== undefined ? { status } : {}),
            };
        });

    // The cascade entry in flight when the cascade stops was cut off, not
    // finished: report it as cancelled unless an error already explains it.
    const stop = () => {
        const inFlight = stopped ? undefined : latest();
        if (inFlight && !inFlight.final && inFlight.errors.length === 0) inFlight.final = 'cancelled';
        stopped = true;
    };

    const cap = (all: PdfFetchAttempt[]) => all.length <= MAX_PDF_FETCH_ATTEMPTS
        ? all
        : [...all.slice(0, MAX_PDF_FETCH_ATTEMPTS - 1), all[all.length - 1]];

    return {
        onAccessMethodStart(accessMethod) {
            if (!stopped) startEntry(accessMethod);
        },
        onBeforeRequest(url) {
            if (stopped) return;
            const entry = latest() ?? startEntry();
            entry.requests++;
            // Requests within an entry are sequential, so the latest one is the
            // one an error or a missing file link belongs to.
            entry.host = hostOf(url) ?? entry.host;
        },
        onRequestError(error) {
            if (stopped) return false;
            const entry = latest() ?? startEntry();
            entry.errors.push({ ...classifyRequestError(error), host: responseHostOf(error) ?? entry.host });
            return false;
        },
        markTimeout() {
            timedOut = true;
            stop();
        },
        stop,
        markSucceeded(url) {
            succeeded = true;
            const entry = latest();
            if (entry) {
                entry.final = 'ok';
                if (url) entry.responseHost = hostOf(url);
            }
        },
        markUnsupportedType() {
            unsupportedType = true;
            const entry = latest();
            if (entry) entry.final = 'not_pdf';
        },
        recordSourceAttempt(accessMethod, host, error, libraryDetail) {
            const entry: Entry = { accessMethod, host, requests: 1, errors: [] };
            if (error === undefined) {
                entry.final = 'ok';
                succeeded = true;
            } else {
                entry.errors.push({ ...classifyRequestError(error), host });
                if (error instanceof PdfFetchFailure) entry.httpStatus = error.httpStatus;
                if (libraryDetail) entry.libraryDetail = libraryDetail;
            }
            entries.push(entry);
        },
        challengedHosts() {
            const hosts = new Set<string>();
            for (const entry of entries) {
                if (entry.accessMethod === LIBRARY_ACCESS_METHOD) continue;
                for (const error of entry.errors) {
                    if (error.host && (error.outcome === 'bot_challenge' || error.outcome === 'captcha_skipped')) hosts.add(error.host);
                }
            }
            return hosts;
        },
        attempts() {
            return cap(resolve());
        },
        history(threw) {
            const attempts = resolve(true).filter(a => a.accessMethod !== LIBRARY_ACCESS_METHOD);
            const outcomes = new Set(attempts.map(a => a.outcome));
            const failure = outcomes.has('ok') ? 'not_saved' : timedOut ? 'timeout' : unsupportedType ? 'unsupported_type'
                : PDF_FAILURE_PRIORITY.find(outcome => outcomes.has(outcome)) ?? (threw ? 'error' : 'no_attempts');
            return { attempts, failure };
        },
        failureReason({ resolverCount, threw }) {
            if (resolverCount === 0) return 'no_sources';
            if (timedOut) return 'timeout';
            if (unsupportedType) return 'unsupported_type';
            if (succeeded) return 'error';
            const outcomes = new Set(resolve().map(attempt => attempt.outcome));
            const reported = PDF_FAILURE_PRIORITY.find(outcome => outcomes.has(outcome));
            if (reported) return reported;
            return threw ? 'error' : 'no_attempts';
        },
    };
}
