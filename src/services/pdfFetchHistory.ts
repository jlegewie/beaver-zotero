import { isApiError } from '@beaver/agent-core/types/apiErrors';
import { agentActionsService, type PdfFetchReport } from '@beaver/agent-core/transport/clients/agentActionsService';
import { attachmentDocumentType } from '../utils/attachmentFiles';
import { libraryRefForLibraryID } from '../utils/libraryIdentity';
import { systemDelay } from '../utils/systemTimers';
import { REPORT_RETRY_DELAYS_MS } from './attachmentResolved';
import { MAX_PDF_FETCH_ATTEMPTS, type PdfFetchDiagnostics } from './pdfFetchDiagnostics';
import type { LibraryAccess, LibraryFetchResult } from './pdfRecovery/library/access';
import { isOpenAthensHost, isTwoFactorHost } from './pdfRecovery/library/chain';
import { libraryName } from './pdfRecovery/library/link';

export const PDF_FETCH_SAVED_EVENT = 'pdf-fetch:saved';

type Attempt = PdfFetchReport['attempts'][number];
type Paper = { actionId?: string; publisherHost?: string | null; libraryId: number; itemKey: string };
const METHODS = new Set(['doi', 'url', 'oa', 'custom', 'openalex', 'web', 'translator', 'record', 'site_browser', 'openalex_content']);

// Resolver names can be user-defined. Only the dedicated library source knows the institution.
function method(value?: string): string {
    return value && METHODS.has(value) ? value : 'unknown';
}

function contentHost(value?: string | null): string | undefined {
    if (typeof value !== 'string') return;
    const host = value.toLowerCase();
    if (!host || host.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)
        || /proxy|\.idm\.oclc\.org$|(?:^|[.-])(?:ezp|openathens|login|signin|auth|sso|idp|saml|shib|shibboleth|vpn|localhost|local|internal|intranet|duosecurity|okta|adfs|cas|wayf|oauth|accounts|microsoftonline)\d*(?:[.-]|$)/.test(host)
        || isOpenAthensHost(host) || isTwoFactorHost(host)) return;
    return host;
}

function httpStatus(status?: number): number | undefined {
    return status && Number.isInteger(status) && status >= 100 && status <= 599 ? status : undefined;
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
    private readonly started = Date.now();
    private readonly attempts: Attempt[] = [];
    private saved?: { attachment_key: string; access_method: string };
    private failure?: string;
    private publisher?: string;
    private truncated = false;
    private finished = false;
    private readonly ref: string | null;

    constructor(
        private readonly paper: Paper,
        private readonly trigger: PdfFetchReport['trigger'],
        private readonly generation: number | undefined,
    ) {
        this.ref = libraryRefForLibraryID(paper.libraryId);
        this.publisher = contentHost(paper.publisherHost);
    }

    /** Snapshot the connection before any await. Keep library details off attachment_resolved. */
    library(library: LibraryAccess) {
        const kind = library.kind?.();
        const name = libraryName(library.name?.() ?? '');
        const sensitive = /[@=?#/\\]|\w\.[a-z]{2,}\b|\b(?:bearer|password|passwd|token|secret|cookie|authorization|ezproxy|login|api[_ -]?key)\b|\b(?:sk-|ghp_|eyJ)[\w-]{8,}/i;
        const identity = kind && kind !== 'vpn' ? {
            library_config_id: library.settings?.activeId,
            library_method: kind,
            library_name: name && /^[\p{L}\p{N}_ .,'’&()–—-]+$/u.test(name) && !sensitive.test(name) ? name : undefined,
        } : {};
        let requested = false;
        const record = (result: LibraryFetchResult) => {
            const outcome = result.status === 'pdf' ? 'ok' : result.status === 'cancelled' ? 'cancelled'
                : result.reason === 'library_limit' && library.dailyLimitReached?.() ? 'daily_limit' : result.reason;
            const detail = result.status === 'failed' ? result.detail : undefined;
            const host = result.status === 'cancelled' || outcome === 'needs_sign_in' || outcome === 'sign_in_failed'
                ? undefined : contentHost(result.host);
            this.publisher ??= host;
            this.attempts.push({
                access_method: 'library', ...identity, outcome, detail, host,
                status: result.status !== 'cancelled' ? httpStatus(result.httpStatus) : undefined,
                skipped: !requested && result.status !== 'pdf' || undefined,
            });
            this.failure = outcome === 'ok' || detail === 'not_saved' ? 'not_saved' : outcome;
        };
        return { record, hooks: {
            onPublisher: (host: string) => { this.publisher ??= contentHost(host); },
            onRequest: () => { requested = true; },
            onFallback: record,
        } };
    }

    /** Resolver diagnostics precede the automatic library fallback, and follow earlier manual attempts. */
    sources(diagnostics: PdfFetchDiagnostics, threw: boolean): void {
        const { attempts, truncated } = diagnostics.history();
        this.truncated ||= truncated;
        const sources = attempts.map(a => ({
            access_method: method(a.accessMethod),
            host: contentHost(a.host),
            outcome: a.outcome,
            status: httpStatus(a.status),
            skipped: a.skipped || a.outcome === 'captcha_skipped' || a.outcome === 'already_tried' || undefined,
        }));
        // A DOI redirect may have reached the article before a repository fallback.
        this.publisher ??= sources.find(a => a.access_method === 'doi' && !a.skipped
            && a.host && a.host !== 'doi.org' && a.host !== 'dx.doi.org')?.host;
        const failure = sources.some(a => a.outcome === 'ok') ? 'not_saved' : diagnostics.failureReason({ threw });
        if (this.trigger === 'automatic' && this.attempts.some(a => a.access_method === 'library')) {
            this.attempts.unshift(...sources);
            // Losing a queued library session doesn't cancel the enclosing fetch.
            if (this.failure === 'cancelled') this.failure = failure;
            return;
        }
        this.attempts.push(...sources);
        // A later missing file doesn't erase a failed save of an earlier file.
        if (this.failure !== 'not_saved') this.failure = failure;
    }

    attachment(attachment: Zotero.Item, created: boolean, accessMethod?: string): void {
        if (!this.paper.actionId) return;
        try {
            if (created && !attachmentDocumentType(attachment)) {
                this.failure = 'unsupported_type';
                return;
            }
            this.resolved(attachment.key, created, accessMethod);
        } catch {
            this.failure = 'error';
        }
    }

    resolved(key: string, created: boolean, accessMethod?: string): void {
        if (!created) {
            this.failure = 'attachment_present';
            return;
        }
        const viaLibrary = accessMethod === 'library' && this.attempts.some(a => a.access_method === 'library' && a.outcome === 'ok');
        this.saved ??= { attachment_key: key, access_method: viaLibrary ? 'library' : method(accessMethod) };
    }

    finish(cancelled: boolean): void {
        // Reporting must never hold up a download, a job's next paper or the tool result.
        if (this.finished) return;
        this.finished = true;
        void this.send(cancelled).catch(() => {});
    }

    private async send(cancelled: boolean): Promise<void> {
        const { actionId, libraryId, itemKey } = this.paper;
        if (!actionId || (!this.failure && !this.saved)) return;
        const ref = this.ref;
        if (!ref) return;
        const inScope = () => this.generation !== undefined && this.generation === Zotero.Beaver?.account?.getGeneration()
            && Zotero.Beaver.libraryScopeInitialized && Zotero.Beaver.searchableLibraryIds?.includes(libraryId)
            && libraryRefForLibraryID(libraryId) === ref;
        if (!inScope()) return;
        const status = this.saved ? 'saved' : cancelled || this.failure === 'cancelled' ? 'cancelled' : 'failed';
        const finished = Date.now();
        const report: PdfFetchReport = {
            id: crypto.randomUUID(), action_id: actionId, trigger: this.trigger,
            library_id: libraryId, library_ref: ref, zotero_key: itemKey,
            status, ...this.saved,
            failure_reason: this.saved ? undefined : cancelled ? 'cancelled' : this.failure,
            elapsed_ms: Math.max(0, Math.min(2147483647, finished - this.started)),
            finished_at: new Date(finished).toISOString(),
            publisher_host: this.publisher,
            attempts_truncated: this.truncated || this.attempts.length > MAX_PDF_FETCH_ATTEMPTS,
            attempts: boundedAttempts(this.attempts),
        };
        const assertDispatch = () => {
            if (!inScope()) throw new Error('PDF fetch out of scope');
        };
        for (let i = 0; inScope(); i++) {
            let outcome;
            try {
                ({ outcome } = await agentActionsService.reportPdfFetch(report, { assertDispatch, timeoutMs: 15000 }));
            } catch (error) {
                const code = isApiError(error) ? error.status : undefined;
                if (code && code < 500 && code !== 429 && code !== 408) return;
            }
            if (outcome && outcome !== 'pending' && !(outcome === 'not_found' && i < 3)) {
                if (inScope() && report.access_method === 'library' && (outcome === 'recorded' || outcome === 'resolved')) {
                    Zotero.Beaver.runtime.publish(PDF_FETCH_SAVED_EVENT, actionId);
                }
                return;
            }
            const delay = REPORT_RETRY_DELAYS_MS[i];
            if (delay === undefined) return;
            await systemDelay(delay);
        }
    }
}
