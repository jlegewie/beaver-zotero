import type { PdfFetchSummary } from '@beaver/agent-core/transport/clients/agentActionsService';
import type { PdfRetrieval } from '../pdfFetchHistory';

interface CurrentPaper {
    /** Undefined while checking, null when checked and missing. */
    key?: string | null;
    libraryConfigId?: string;
    active?: boolean;
    canRetry?: boolean;
    /** The live device check confirmed that a previous gate has cleared. */
    gateResolved?: boolean;
    session?: { outcome: string; detail?: string | null };
}

type Evidence = Pick<PdfFetchSummary, 'saved_attachments' | 'last_failure' | 'last_library_attempt'>;
const temporary = new Set(['network_error', 'timeout', 'server_error', 'rate_limited', 'not_saved',
    'timed_out', 'load_stalled', 'page_not_loaded', 'pdf_link_no_answer', 'doi_lookup_failed']);
const gates = new Set(['needs_sign_in', 'needs_check', 'daily_limit', 'library_limit', 'captcha_skipped']);

function actual(attempt: NonNullable<Evidence['last_library_attempt']>) {
    return !attempt.skipped && attempt.outcome !== 'cancelled';
}

/** An unavailable local read cannot establish that this is a fresh option. */
export function triedLocally(rows: readonly PdfRetrieval[] | undefined, configId?: string) {
    if (!configId) return false;
    return rows?.some(row => row.attempts.some(a =>
        a.access_method === 'library' && a.library_config_id === configId && actual(a)));
}

export function pdfHistoryEvidence(
    paper: CurrentPaper & { id: string; ref: string; item: string; localAttempt?: boolean | null },
    summary?: PdfFetchSummary,
) {
    const history = summary?.action_id === paper.id && summary.library_ref === paper.ref
        && summary.zotero_key === paper.item ? summary : undefined;
    return interpret(paper, history, paper.localAttempt === true || paper.localAttempt === null);
}

/** Rows from PdfHistoryStore.read, newest retrieval first, for one verified parent. */
export function localPdfHistoryEvidence(paper: CurrentPaper, rows?: readonly PdfRetrieval[]) {
    if (!rows) return interpret(paper);
    const attempts = rows.flatMap(row => [...row.attempts].reverse()
        .filter(a => a.access_method === 'library' && a.outcome !== 'cancelled'));
    const failure = rows.find(row => row.status === 'failed' && row.failure_reason !== 'attachment_present'
        && row.failure_reason !== 'no_attempts' && !(row.library_skipped && row.failure_reason === row.library_outcome));
    const history: Evidence = {
        saved_attachments: rows.flatMap(row => row.status === 'saved' && row.attachment_key
            ? [{ attachment_key: row.attachment_key, access_method: row.access_method, library_name: row.library_name }] : []),
        last_failure: failure?.failure_reason ? {
            reason: failure.failure_reason,
            detail: failure.failure_detail ?? (failure.library_outcome === failure.failure_reason ? failure.library_detail : undefined),
        } : undefined,
        last_library_attempt: attempts.find(actual) ?? attempts[0],
    };
    return interpret(paper, history, triedLocally(rows, paper.libraryConfigId));
}

/** Advice only. The caller checks current attachment state, access and limits on this device. */
function interpret(paper: CurrentPaper, history?: Evidence, suppressNewRoute = false) {
    const saved = history?.saved_attachments.find(file => file.attachment_key === paper.key);
    const removedSave = paper.key === null && !!history?.saved_attachments.length;
    const attempt = history?.last_library_attempt;
    const sameRoute = !!paper.libraryConfigId && attempt?.library_config_id === paper.libraryConfigId;
    const tried = sameRoute && actual(attempt);
    const prior = tried ? attempt : undefined;
    const failure = history?.last_failure;
    const missing = paper.key === null && !paper.active;
    const newRoute = missing && !suppressNewRoute && !!paper.libraryConfigId && !paper.session && !sameRoute && !removedSave
        && (attempt ? !!attempt.library_config_id && actual(attempt) : !!failure);
    const reasons = paper.session ? [paper.session.outcome, paper.session.detail]
        : [prior?.outcome, prior?.detail, failure?.reason, failure?.detail];
    const gate = paper.session?.outcome ?? (sameRoute ? attempt.outcome : failure?.reason);
    const suggest = !removedSave && (newRoute || reasons.some(value => value && temporary.has(value))
        || (paper.gateResolved && gate && gates.has(gate)));
    return {
        known: !!history,
        newRoute,
        removedSave,
        failure: !paper.session && !history?.saved_attachments.length && (!attempt || tried) ? failure : undefined,
        retrievedThrough: saved?.access_method === 'library' ? saved.library_name ?? undefined : undefined,
        tried: sameRoute ? tried : undefined,
        previous: paper.session ? undefined : prior,
        retry: !missing || !paper.canRetry ? undefined : suggest ? 'suggest' : 'manual',
    } as const;
}
