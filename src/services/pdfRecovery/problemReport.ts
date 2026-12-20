import { isApiError } from '@beaver/agent-core/types/apiErrors';
import { accountService } from '@beaver/agent-core/transport/clients/accountService';
import { MAX_PDF_FETCH_ATTEMPTS, PDF_FAILURE_PRIORITY } from '../pdfFetchDiagnostics';
import { contentHost, diagnosticHost, diagnosticInstitution, httpStatus, pdfSourceMethod, reportedLibraryDetail, type PdfEvidence, type PdfRetrieval } from '../pdfFetchHistory';
import { currentPdfTarget } from '../pdfHistoryStore';
import { publicBaseDomain } from './library/chain';
import type { LibraryPageType } from './library/types';
import { LIBRARY_LINK_KINDS } from './library/link';
import { accessIssue, type Paper } from './selection';

const MAX_REPORT_ITEMS = 2000;
export const MAX_REPORT_NOTE = 500;

const outcomes = new Set<string>([
    ...PDF_FAILURE_PRIORITY, 'ok', 'no_sources', 'timeout', 'unsupported_type', 'no_attempts',
    'needs_sign_in', 'sign_in_failed', 'needs_check', 'no_pdf', 'library_limit', 'daily_limit',
    'not_saved', 'attachment_present',
]);

// Additional publisher hosts for an explicit support report only.
const publishers = new Set([
    'www.science.org', 'journals.sagepub.com', 'journals.plos.org', 'www.jstor.org', 'www.cambridge.org',
    'www.mdpi.com', 'www.frontiersin.org', 'www.cell.com', 'www.pnas.org', 'ieeexplore.ieee.org', 'dl.acm.org',
    'pubs.acs.org', 'www.degruyter.com', 'www.degruyterbrill.com', 'www.karger.com', 'karger.com', 'www.bmj.com',
    'www.nejm.org', 'rd.springer.com', 'www.springer.com', 'nature.com', 'www.emerald.com', 'journals.aps.org',
    'www.biorxiv.org', 'www.medrxiv.org', 'www.researchgate.net',
]);

function knownHost(host?: string) {
    return host && publishers.has(host) ? host : diagnosticHost(host);
}

const sensitive = /(?:\b(?:bearer|authorization|password|passwd|passwort|kennwort|cookie|set-cookie|token|secret|api[ _-]?key|samlresponse|relaystate|access_token|refresh_token|sessionid)\b["']?\s*[:=]|\b(?:bearer|samlresponse|relaystate)\s+\S+|\b(?:sk-|gh[pousr]_|github_pat_|eyJ)[\w-]{8,}|-----BEGIN [A-Z ]*PRIVATE KEY|[a-z][a-z0-9+.-]*:\/\/|[?&][\w.-]+=)/i;

const webPath = /(?:\/\/|\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?\/)\S/i;

export function noteIssue(note: string): string | undefined {
    if (note.length > MAX_REPORT_NOTE) return 'Shorten your note to 500 characters.';
    // eslint-disable-next-line no-control-regex -- reject pasted controls except tab and newline
    if (sensitive.test(note) || webPath.test(note) || /[\x00-\x08\x0b-\x1f\x7f]/.test(note)) {
        return 'Remove links or private sign-in details before sending.';
    }
}

// Never expand an unfamiliar publisher to include tenant, proxy or sign-in subdomains.
const privateLabel = /(?:^|[.-])(?:private|lan|home|corp|test|invalid|example|onion|arpa|alt|localdomain|localhost|oclc|onelogin|pingidentity|pingone|authn|identity|account|shibboleth|mfa|duo|password|passwd|token|secret|session|cookie|bearer|api-?key|signin|sign-in|log-in)\d*(?:[.-]|$)/;

function publisherDomain(value?: string) {
    const host = contentHost(value);
    if (!host || privateLabel.test(host) || sensitive.test(host) || host.includes('xn--')) return;
    const domain = publicBaseDomain(host);
    return domain && !/^\d+\./.test(domain) ? domain : undefined;
}

const pages = new Set<LibraryPageType>([
    'article', 'check', 'consent', 'sign_in', 'other_article', 'off_domain', 'publisher', 'library', 'unknown',
]);

function finishedAt(value: string) {
    if (typeof value !== 'string' || value.startsWith('0000') || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString() === value ? value : undefined;
}

/** Current and stored runs share one projection. Never copy page locations or local identifiers. */
function retrieval(result: PdfRetrieval) {
    const version = result.client_version;
    const domain = publisherDomain(result.publisher_host);
    const savedBy = result.status === 'saved' ? result.access_method : undefined;
    return {
        trigger: result.trigger === 'automatic' || result.trigger === 'manual' ? result.trigger : undefined,
        finished_at: finishedAt(result.finished_at),
        access_method: savedBy === 'library' ? 'library' : savedBy ? pdfSourceMethod(savedBy) : undefined,
        free_failure: result.free_failure && result.free_failure !== 'ok' && outcomes.has(result.free_failure) ? result.free_failure : undefined,
        status: ['saved', 'failed', 'cancelled'].includes(result.status) ? result.status : 'unknown',
        reason: result.failure_reason && outcomes.has(result.failure_reason) ? result.failure_reason : undefined,
        publisher: knownHost(result.publisher_host) ?? domain,
        elapsed_ms: Number.isInteger(result.elapsed_ms) && result.elapsed_ms >= 0 && result.elapsed_ms <= 3_600_000
            ? result.elapsed_ms : undefined,
        version: typeof version === 'string' && /^\d{1,3}\.\d{1,3}\.\d{1,3}(?:-(?:alpha|beta|rc)\.\d{1,4})?$/.test(version) ? version : undefined,
        truncated: result.attempts_truncated === true || result.attempts.length > MAX_PDF_FETCH_ATTEMPTS,
        attempts: result.attempts.slice(0, MAX_PDF_FETCH_ATTEMPTS).map(attempt => {
            const library = attempt.access_method === 'library';
            const method = attempt.library_method;
            const institution = library && typeof attempt.library_name === 'string' && diagnosticInstitution(attempt.library_name);
            const page = library && attempt.page?.type;
            return {
                institution: institution && !sensitive.test(institution) ? institution : undefined,
                source: library ? 'library' : pdfSourceMethod(attempt.access_method),
                method: library && method && LIBRARY_LINK_KINDS.has(method) ? method : undefined,
                host: knownHost(attempt.host) ?? (domain && publisherDomain(attempt.host) === domain ? domain : undefined),
                page_type: page && pages.has(page) ? page : undefined,
                outcome: outcomes.has(attempt.outcome) ? attempt.outcome : 'unknown',
                detail: library && attempt.detail === 'sign_in_refused' ? attempt.detail
                    : library ? reportedLibraryDetail(attempt.detail) : undefined,
                http_status: httpStatus(attempt.status),
                skipped: attempt.skipped === true || undefined,
            };
        }),
    };
}

function canReport(targets: PdfEvidence['target'][]): boolean {
    const profile = Zotero.Beaver.account?.getSnapshot().data?.profile;
    if (!profile || !(profile.has_authorized_access || profile.has_authorized_free_access)) return false;
    const libraries = new Set<number>();
    for (const target of targets) {
        if (profile.user_id !== target.account || !currentPdfTarget(target)) return false;
        if (!libraries.has(target.libraryId) && accessIssue(target.libraryId, target.generation)) return false;
        libraries.add(target.libraryId);
    }
    return true;
}

export async function previewReport(papers: readonly Paper[]) {
    const items = papers.flatMap(({ evidence, doi }) => evidence ? [{ ...evidence, doi }] : []);
    const targets = items.map(item => item.target);
    const tooLarge = 'This search is too large to send in one report.';
    const unavailable = 'Check that you’re signed in and still have access to all items.';
    if (targets.length > MAX_REPORT_ITEMS) return tooLarge;
    if (!targets.length || !canReport(targets)) return unavailable;

    // A just-finished run may still be saving. Always use the on-screen result once.
    const stored = await Zotero.Beaver.db?.pdfHistory?.read(targets, targets[0].generation).catch(() => undefined);
    if (!canReport(targets)) return unavailable;
    const retrievals = items.map(({ result, doi }) => ({
        doi: /^10\.[0-9]{4,9}\/[-._;()/:a-zA-Z0-9+]{1,240}$/.test(doi) && !sensitive.test(doi) ? doi : undefined,
        ...retrieval(result),
        previous: undefined as ReturnType<typeof retrieval>[] | undefined,
    }));
    // Every current result and even a fully escaped note take priority over history.
    const encoder = new TextEncoder();
    const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).length;
    let remaining = 1024 * 1024 - bytes({ retrievals }) - MAX_REPORT_NOTE * 6 - 10;
    if (remaining < 0) return tooLarge;

    let historyUnavailable = false;
    let historyOmitted = false;
    const earlier: { index: number; run: ReturnType<typeof retrieval> }[] = [];
    items.forEach(({ target, result }, index) => {
        const rows = stored?.get(`${target.libraryId}-${target.itemKey}`);
        if (!rows) historyUnavailable = true;
        const seen = new Set([result.id]);
        for (const row of rows ?? []) {
            if (typeof row?.id !== 'string' || !Array.isArray(row.attempts) || row.attempts.some(a => !a)) {
                historyUnavailable = true;
                continue;
            }
            if (seen.has(row.id)) continue;
            if (seen.size > 5) {
                historyOmitted = true;
                break;
            }
            seen.add(row.id);
            earlier.push({ index, run: retrieval(row) });
        }
    });
    // Prefer newer searches across the entire batch, regardless of paper order.
    earlier.sort((a, b) => (b.run.finished_at ?? '').localeCompare(a.run.finished_at ?? ''));
    for (const { index, run } of earlier) {
        const item = retrievals[index];
        remaining -= bytes(run) + (item.previous ? 1 : ',"previous":[]'.length);
        if (remaining < 0) {
            historyOmitted = true;
            break;
        }
        (item.previous ??= []).push(run);
    }
    let attempted = false;
    return {
        retrievals, historyUnavailable, historyOmitted,
        async send(note: string, active: () => boolean): Promise<'sent' | 'blocked' | 'rejected' | 'uncertain'> {
            if (attempted || noteIssue(note) || !active() || !canReport(targets)) return 'blocked';
            attempted = true;
            let dispatched = false;
            try {
                const response = await accountService.post<{ accepted: boolean }>('/api/v1/account/pdf-retrieval-report', {
                    note: note.trim() || undefined, retrievals,
                }, {
                    expectedAccountId: targets[0].account,
                    singleAttempt: true,
                    privateErrors: true,
                    sensitiveResponse: true,
                    timeoutMs: 15_000,
                    assertDispatch: () => {
                        if (!active() || !canReport(targets)) throw new Error('Report access changed');
                        dispatched = true;
                    },
                });
                return response.accepted === true ? 'sent' : 'uncertain';
            } catch (error) {
                if (!dispatched) return 'blocked';
                if (isApiError(error) && [400, 401, 403, 404, 413, 415, 422, 429].includes(error.status)) return 'rejected';
                return 'uncertain';
            }
        },
    };
}
