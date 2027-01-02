import { isApiError } from '@beaver/agent-core/types/apiErrors';
import { agentActionsService, type AutomaticPdfDiagnostics, type PdfFetchReport } from '@beaver/agent-core/transport/clients/agentActionsService';
import { attachmentDocumentType } from '../utils/attachmentFiles';
import { currentPdfTarget, pdfTarget, type PdfParent, type PdfTarget } from './pdfHistoryStore';
import { systemDelay } from '../utils/systemTimers';
import { REPORT_RETRY_DELAYS_MS } from './attachmentResolved';
import { MAX_PDF_FETCH_ATTEMPTS, PDF_FAILURE_PRIORITY, type PdfFetchDiagnostics } from './pdfFetchDiagnostics';
import type { LibraryAccess, LibraryFetchResult } from './pdfRecovery/library/access';
import { isOpenAthensHost, isTwoFactorHost } from './pdfRecovery/library/chain';
import { libraryName } from './pdfRecovery/library/link';
import type { LibraryFailureDetail, LibraryPage, LibraryPageType } from './pdfRecovery/library/types';

export const PDF_FETCH_SAVED_EVENT = 'pdf-fetch:saved';

type Paper = PdfParent & { publisherHost?: string | null };
type Attempt = Readonly<{
    access_method: string;
    host?: string;
    outcome: string;
    detail?: string;
    status?: number;
    skipped?: boolean;
    library_config_id?: string;
    library_name?: string;
    library_method?: PdfFetchReport['library_method'];
    /** A failed library attempt's final page. Local only: never reported. */
    page?: Readonly<{ type: LibraryPageType; host?: string; path?: string }>;
}>;

export type PdfRetrieval = Readonly<Omit<PdfFetchReport, 'action_id' | 'library_id' | 'library_ref' | 'zotero_key'> & {
    attempts: readonly Attempt[];
    attempts_truncated: boolean;
    /** A library outcome can mask a timeout or other failure of the free search. Local only. */
    free_failure?: string;
    elapsed_ms: number;
    client_version?: string;
}>;

export type PdfEvidence = { target: PdfTarget; result: PdfRetrieval };

const METHODS = new Set(['doi', 'url', 'oa', 'custom', 'openalex', 'web', 'translator', 'record', 'site_browser', 'openalex_content']);

// Resolver names can be user-defined. Only the dedicated library source knows the institution.
export function pdfSourceMethod(value?: string): string {
    return value && METHODS.has(value) ? value : 'unknown';
}

export function diagnosticInstitution(value?: string): string | undefined {
    const name = libraryName(value ?? '');
    const sensitive = /[@=?#/\\]|\w\.[a-z]{2,}\b|\b(?:bearer|password|passwd|token|secret|cookie|authorization|ezproxy|login|api[_ -]?key)\b|\b(?:sk-|ghp_|eyJ)[\w-]{8,}/i;
    return name && /^[\p{L}\p{N}_ .,'’&()–—-]+$/u.test(name) && !sensitive.test(name) ? name : undefined;
}

export function contentHost(value?: string | null): string | undefined {
    if (typeof value !== 'string') return;
    const host = value.toLowerCase();
    if (!host || host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
        || /proxy|\.idm\.oclc\.org$|(?:^|[.-])(?:ezp|openathens|login|signin|auth|sso|idp|saml|shib|shibboleth|vpn|localhost|local|internal|intranet|duosecurity|okta|adfs|cas|wayf|oauth|accounts|microsoftonline|auth0)\d*(?:[.-]|$)/.test(host)
        || isOpenAthensHost(host) || isTwoFactorHost(host)) return;
    return host;
}

/**
 * A failed attempt's final page for the local record: its type, and its host
 * and path only on a public content host (never the library's or a sign-in
 * service's, which can name the institution).
 */
function recordedPage(page: LibraryPage | undefined, publisher: string | undefined): Attempt['page'] {
    if (!page) return;
    const host = contentHost(page.host);
    const verified = publisher && (host === publisher || host?.endsWith(`.${publisher}`));
    return verified && host && page.path ? { type: page.type, host, path: page.path } : { type: page.type };
}

const PAGE_DETAILS = [
    'publisher_sign_in', 'other_article', 'off_publisher', 'publisher_page', 'page_unverified',
] as const satisfies readonly LibraryFailureDetail[];

/**
 * The library details the server accepts. A newer one is reported without a
 * detail until it does: an unknown value would get the whole report refused.
 */
const REPORTED_LIBRARY_DETAILS: ReadonlySet<string> = new Set<LibraryFailureDetail>([
    'check_not_cleared', 'check_on_pdf_link', 'consent_page', 'check_site', 'not_provided', 'not_set_up',
    'no_direct_link', 'doi_lookup_failed', 'not_article', 'no_pdf_link', 'pdf_link_not_pdf', 'pdf_link_refused',
    'pdf_link_no_answer', 'load_stalled', 'page_not_loaded', 'timed_out', 'not_saved',
    ...PAGE_DETAILS,
]);

export function reportedLibraryDetail(detail?: string): string | undefined {
    return detail && REPORTED_LIBRARY_DETAILS.has(detail) ? detail : undefined;
}

export function httpStatus(status?: number): number | undefined {
    return status && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
}

// Exact public hosts only. A subdomain can identify a subscriber or a sign-in service.
const DIAGNOSTIC_HOSTS = new Set([
    'www.sciencedirect.com', 'www.thelancet.com', 'papers.ssrn.com', 'academic.oup.com',
    'onlinelibrary.wiley.com', 'www.tandfonline.com', 'doi.org', 'dx.doi.org', 'arxiv.org',
    'pmc.ncbi.nlm.nih.gov', 'link.springer.com', 'www.nature.com', 'content.openalex.org',
]);
export function diagnosticHost(host?: string): string | undefined {
    return host && DIAGNOSTIC_HOSTS.has(host) ? host : undefined;
}

const DIAGNOSTIC_OUTCOMES = new Set<string>(['ok', ...PDF_FAILURE_PRIORITY]);

/** Project the bounded local result before it crosses the import completion callback. */
export function automaticPdfDiagnostics(result?: PdfRetrieval): AutomaticPdfDiagnostics | undefined {
    if (result?.trigger !== 'automatic' || result.status === 'cancelled' || !result.attempts.length) return;
    return {
        elapsed_ms: result.elapsed_ms <= 3_600_000 ? result.elapsed_ms : undefined,
        access_method: result.access_method,
        attempts_truncated: result.attempts_truncated || undefined,
        attempts: result.attempts.map(({ access_method, outcome, skipped, host, status }) => {
            if (access_method === 'library') {
                const bypassed = skipped || outcome === 'cancelled';
                return { access_method, outcome: outcome === 'ok' ? 'ok' : bypassed ? 'skipped' : 'failed' };
            }
            return {
                access_method,
                outcome: DIAGNOSTIC_OUTCOMES.has(outcome) ? outcome : 'failed',
                host: diagnosticHost(host),
                status,
            };
        }),
    };
}

/** Keep the final outcome, then the latest library steps, then the earliest free sources, in order. */
function boundedAttempts(attempts: Attempt[]): Attempt[] {
    if (attempts.length <= MAX_PDF_FETCH_ATTEMPTS) return attempts;
    const keep = new Set([attempts.length - 1]);
    for (let i = attempts.length - 2; i >= 0 && keep.size < MAX_PDF_FETCH_ATTEMPTS; i--) {
        if (attempts[i].access_method === 'library') keep.add(i);
    }
    for (let i = 0; keep.size < MAX_PDF_FETCH_ATTEMPTS; i++) keep.add(i);
    return attempts.filter((_, i) => keep.has(i));
}

/** A single paper's fetch, spanning any number of site retries within one click. */
export class PdfFetchHistory {
    readonly id = crypto.randomUUID();
    private readonly started = Date.now();
    private readonly attempts: Attempt[] = [];
    private saved?: { attachment_key: string; access_method: string };
    private failure?: string;
    private attachmentFailure?: 'unsupported_type' | 'error' | 'attachment_present';
    private publisher?: string;
    private result?: PdfRetrieval | null;
    private readonly target?: PdfTarget;

    constructor(
        paper: Paper,
        private readonly trigger: PdfFetchReport['trigger'],
        generation: number | undefined,
        private readonly onComplete?: (target: PdfTarget, result: PdfRetrieval) => Promise<void>,
    ) {
        this.target = pdfTarget(paper, generation);
        this.publisher = contentHost(paper.publisherHost);
    }

    /** Opening a publisher check starts work even if the window closes before download. */
    beginCheck(): void {
        this.failure ??= 'no_attempts';
    }

    alreadyAttached(): void {
        if (this.failure || this.attempts.length) this.attachmentFailure = 'attachment_present';
    }

    /** Snapshot the connection before any await. Keep library details off attachment_resolved. */
    library(library: LibraryAccess) {
        const kind = library.kind?.();
        const route = library.settings?.activeId;
        const identity = kind && kind !== 'vpn' ? {
            library_config_id: route && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(route) ? route : undefined,
            library_method: kind,
            library_name: diagnosticInstitution(library.name?.() ?? undefined),
        } : {};
        let requested = false;
        const record = (result: LibraryFetchResult) => {
            const outcome = result.status === 'pdf' ? 'ok' : result.status === 'cancelled' ? 'cancelled'
                : result.reason === 'library_limit' && library.dailyLimitReached?.() ? 'daily_limit' : result.reason;
            const detail = result.status === 'failed' ? result.detail : undefined;
            const host = result.status === 'cancelled' || outcome === 'needs_sign_in' || outcome === 'sign_in_failed'
                ? undefined : contentHost(result.host);
            if (result.status === 'pdf') this.publisher ??= host;
            const page = result.status === 'failed' ? recordedPage(result.page, host) : undefined;
            this.attempts.push({
                access_method: 'library', ...identity, outcome, detail, host,
                status: result.status !== 'cancelled' ? httpStatus(result.httpStatus) : undefined,
                skipped: !requested && result.status !== 'pdf' || undefined,
                ...(page ? { page } : {}),
            });
            requested = false;
        };
        return { record, hooks: {
            onPublisher: (host: string) => { this.publisher ??= contentHost(host); },
            onRequest: () => { requested = true; },
            onFallback: record,
        } };
    }

    /** Resolver diagnostics precede the automatic library fallback, and follow earlier manual attempts. */
    sources(diagnostics: PdfFetchDiagnostics, threw: boolean): void {
        const { attempts, failure } = diagnostics.history(threw);
        const sources = attempts.map(a => ({
            access_method: pdfSourceMethod(a.accessMethod),
            host: contentHost(a.host),
            outcome: a.outcome,
            status: httpStatus(a.status),
            skipped: a.skipped || a.outcome === 'captcha_skipped' || a.outcome === 'already_tried' || undefined,
        }));
        // A DOI redirect may have reached the article before a repository fallback.
        this.publisher ??= sources.find(a => a.access_method === 'doi' && !a.skipped
            && a.host && a.host !== 'doi.org' && a.host !== 'dx.doi.org')?.host;
        if (this.trigger === 'automatic' && this.attempts.some(a => a.access_method === 'library')) {
            this.attempts.unshift(...sources);
        } else {
            this.attempts.push(...sources);
        }
        // A later missing file doesn't erase a failed save of an earlier file.
        if (this.failure !== 'not_saved') this.failure = failure;
    }

    attachment(attachment: Zotero.Item, created: boolean, accessMethod?: string): void {
        try {
            if (created && !attachmentDocumentType(attachment)) {
                this.attachmentFailure = 'unsupported_type';
                return;
            }
            this.resolved(attachment.key, created, accessMethod);
        } catch {
            this.attachmentFailure = 'error';
        }
    }

    resolved(key: string, created: boolean, accessMethod?: string): void {
        if (!created) {
            this.attachmentFailure = 'attachment_present';
            return;
        }
        const viaLibrary = accessMethod === 'library' && this.attempts.some(a => a.access_method === 'library' && a.outcome === 'ok');
        this.saved ??= { attachment_key: key, access_method: viaLibrary ? 'library' : pdfSourceMethod(accessMethod) };
    }

    /** Keep the exact result and its original scope together for the results window. */
    finishForReview(cancelled: boolean) {
        const result = this.finish(cancelled);
        if (result && this.target) return { target: this.target, result };
    }

    finish(cancelled: boolean): PdfRetrieval | undefined {
        if (this.result !== undefined) return this.result ?? undefined;
        // The completion callback can also publish diagnostics. All consumers share this check.
        const target = this.target;
        if (!target || !currentPdfTarget(target)
            || (!this.attachmentFailure && !this.failure && !this.saved && !this.attempts.length)) {
            this.result = null;
            return;
        }
        // A cancelled wait says nothing about a library. A gate alone cannot erase a free failure.
        const library = this.attempts.filter(a => a.access_method === 'library' && a.outcome !== 'cancelled');
        const actual = library.filter(a => !a.skipped);
        const route = (this.saved?.access_method === 'library' && actual.find(a => a.outcome === 'ok'))
            || actual.at(-1) || library.at(-1);
        // A later source can fail for a different reason from an earlier library attempt.
        const lastSource = this.attempts.filter(a => !a.skipped && a.outcome !== 'cancelled').at(-1);
        const failure = this.attachmentFailure ? this.attachmentFailure
            : route?.outcome === 'ok' || route?.detail === 'not_saved' || this.failure === 'not_saved' ? 'not_saved'
            : lastSource && lastSource.access_method !== 'library' && this.failure && this.failure !== 'no_attempts' ? this.failure
            : route && (!route.skipped || !this.failure || this.failure === 'no_attempts') ? route.outcome
            : this.failure ?? 'cancelled';
        const status = this.saved ? 'saved' : cancelled || failure === 'cancelled' ? 'cancelled' : 'failed';
        const finished = Date.now();
        const result: PdfRetrieval = Object.freeze({
            id: this.id, trigger: this.trigger, status, ...this.saved,
            failure_reason: status === 'saved' ? undefined : status === 'cancelled' ? 'cancelled' : failure,
            free_failure: status === 'failed' && route?.outcome === failure && this.failure !== failure ? this.failure : undefined,
            finished_at: new Date(finished).toISOString(),
            elapsed_ms: Math.max(0, finished - this.started),
            client_version: Zotero.Beaver?.pluginVersion,
            publisher_host: this.publisher,
            library_config_id: route?.library_config_id,
            library_method: route?.library_method,
            library_name: route?.library_name,
            library_outcome: route?.outcome,
            library_detail: route?.detail,
            library_skipped: route && !!route.skipped,
            attempts_truncated: this.attempts.length > MAX_PDF_FETCH_ATTEMPTS,
            attempts: Object.freeze(boundedAttempts(this.attempts).map(a => Object.freeze(a))),
        });
        this.result = result;
        void Zotero.Beaver?.db?.pdfHistory?.save(target, result).catch(() => {});
        void this.onComplete?.(target, result).catch(() => {});
        return result;
    }
}

/** Only callers handling an import or its card bind a server destination. */
export function importPdfHistory(paper: Paper, trigger: PdfFetchReport['trigger'], generation: number | undefined, actionId?: string) {
    return new PdfFetchHistory(paper, trigger, generation, actionId
        ? (target, result) => reportImport(target, actionId, result) : undefined);
}

async function reportImport(target: PdfTarget, actionId: string, result: PdfRetrieval): Promise<void> {
    let report: PdfFetchReport = {
        id: result.id, action_id: actionId, library_ref: target.ref, library_id: target.libraryId, zotero_key: target.itemKey,
        trigger: result.trigger, finished_at: result.finished_at, publisher_host: result.publisher_host,
        status: result.status, attachment_key: result.attachment_key, access_method: result.access_method,
        failure_reason: result.failure_reason, failure_detail: reportedLibraryDetail(result.failure_detail),
        library_config_id: result.library_config_id, library_method: result.library_method, library_name: result.library_name,
        library_outcome: result.library_outcome, library_detail: reportedLibraryDetail(result.library_detail),
        library_skipped: result.library_skipped,
    };
    const inScope = () => currentPdfTarget(target);
    const assertDispatch = () => {
        if (!inScope()) throw new Error('PDF fetch out of scope');
    };
    for (let i = 0; inScope();) {
        let outcome;
        try {
            ({ outcome } = await agentActionsService.reportPdfFetch(report, { assertDispatch, timeoutMs: 15000 }));
        } catch (error) {
            const code = isApiError(error) ? error.status : undefined;
            // A server from before page classification rejects the whole report
            // for a new detail. Retry the same ID once without that optional field.
            if (code === 422 && PAGE_DETAILS.some(detail => detail === report.library_detail)) {
                report = { ...report, library_detail: undefined };
                continue;
            }
            if (code && code < 500 && code !== 429 && code !== 408) return;
        }
        // An automatic fetch can finish before its batch's actions are inserted.
        // Give not_found the full pending window in that case. Keep manual retries short.
        const waitingForImport = outcome === 'not_found' && (result.trigger === 'automatic' || i < 3);
        if (outcome && outcome !== 'pending' && !waitingForImport) {
            if (inScope() && (outcome === 'recorded' || outcome === 'resolved')) {
                Zotero.Beaver?.runtime.publish(PDF_FETCH_SAVED_EVENT, actionId);
            }
            return;
        }
        const delay = REPORT_RETRY_DELAYS_MS[i++];
        if (delay === undefined) return;
        await systemDelay(delay);
    }
}
