import type { PdfFetchSummary } from '@beaver/agent-core/transport/clients/agentActionsService';

interface CurrentPaper {
    id: string;
    ref: string;
    item: string;
    /** Undefined while checking, null when checked and missing. */
    key?: string | null;
    libraryConfigId?: string;
    active?: boolean;
    canRetry?: boolean;
    session?: { outcome: string; detail?: string | null };
}

const temporary = new Set(['network_error', 'timeout', 'server_error', 'rate_limited', 'not_saved',
    'timed_out', 'load_stalled', 'page_not_loaded', 'pdf_link_no_answer', 'doi_lookup_failed']);

/** Advice only. The caller checks current attachment state, access and limits on this device. */
export function pdfHistoryEvidence(paper: CurrentPaper, summary?: PdfFetchSummary) {
    const history = summary?.action_id === paper.id && summary.library_ref === paper.ref
        && summary.zotero_key === paper.item ? summary : undefined;
    const saved = history?.saved_attachments.find(file => file?.attachment_key === paper.key);
    const attempt = history?.last_library_attempt;
    const sameRoute = !!paper.libraryConfigId && attempt?.library_config_id === paper.libraryConfigId;
    const tried = sameRoute && !attempt.skipped && attempt.outcome !== 'cancelled';
    const prior = tried ? attempt : undefined;
    const failure = history?.last_failure;
    const eligible = paper.key === null && !paper.active && paper.canRetry;
    // The summary describes one route only. A different one may have been tried earlier.
    const newRoute = paper.libraryConfigId && !paper.session && !sameRoute && !history?.saved_attachments.length
        && (attempt ? !!attempt.library_config_id : !!failure);
    // A successful source can still leave a failed retrieval when Zotero cannot save the file.
    const suggest = paper.session
        ? temporary.has(paper.session.outcome) || temporary.has(paper.session.detail ?? '')
        : newRoute || [prior?.outcome, prior?.detail, failure?.reason, failure?.detail]
            .some(value => value && temporary.has(value));
    return {
        known: !!history,
        newRoute: !!newRoute,
        // With no source identity, a library failure cannot describe the active route.
        failure: !paper.session && !history?.saved_attachments.length && (!attempt || tried) ? failure : undefined,
        retrievedThrough: saved?.access_method === 'library' ? saved.library_name ?? undefined : undefined,
        tried: sameRoute ? tried : undefined,
        previous: paper.session ? undefined : prior,
        retry: !eligible ? undefined : suggest ? 'suggest' : 'manual',
    } as const;
}
