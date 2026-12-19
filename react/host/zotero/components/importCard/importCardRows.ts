import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { externalWorkKeys, webPageId } from '@beaver/agent-core/citations/externalRecords';
import {
    isItemCreatingAgentAction,
    itemActionExternalId,
    isUnconfirmedAction,
    type AgentAction,
    type ItemCreatingAgentAction,
} from '@beaver/agent-core/agents/agentActionTypes';
import { LIBRARY_TARGET_ID } from '../../../../../src/services/pdfRecovery/library/link';
import { lastText } from '../../../../../src/services/pdfRecovery/library/panelView';
import { LIBRARY_FALLBACK_NAME, type LibraryFailureDetail } from '../../../../../src/services/pdfRecovery/library/types';
import { paperNeedsSignIn, type PaperPdfState, type PdfRecoveryPaper } from '../pdfRecovery/pdfRecoveryCardModel';
import type { pdfHistoryEvidence } from '../../../../../src/services/pdfRecovery/historyEvidence';
import type { ItemPdf } from './useImportedPdfs';

/** Tool-call id of the imports an answer offers for the works it cited. */
export const CITATIONS_TOOLCALL_ID = 'citations';

/**
 * Where an import stands, as its row and the card's header report it:
 * - `pending`: proposed, not decided (every citation until the user acts).
 * - `failed`: the import failed and can be tried again.
 * - `unconfirmed`: the outcome never came back; the item may be in the library.
 * - `imported`: in the library (an undo that failed leaves it there too).
 * - `in_library`: the work was already in the library, so nothing was imported.
 * - `skipped`: rejected, or imported and then undone.
 */
export type ImportStatus = 'pending' | 'failed' | 'unconfirmed' | 'imported' | 'in_library' | 'skipped';

export function importStatus(action: ItemCreatingAgentAction): ImportStatus {
    switch (action.status) {
        case 'pending':
            return 'pending';
        case 'applied':
            return 'imported';
        case 'rejected':
        case 'undone':
            return 'skipped';
        default:
            if (action.error_details?.error_code === 'already_in_library') return 'in_library';
            if (isUnconfirmedAction(action)) return 'unconfirmed';
            // A failed undo or an unrecorded import leaves the item in the library.
            return action.result_data?.zotero_key ? 'imported' : 'failed';
    }
}

/**
 * One import per work: a pending import of a web page that is a paper (its
 * record names a DOI, arXiv id or PMID) is left out when the answer also cites
 * that work's own record, as the sources list merges the two.
 */
export function withoutDuplicateWebPages(
    actions: ItemCreatingAgentAction[],
    references: Record<string, ExternalReference>,
): ItemCreatingAgentAction[] {
    const keysOf = (action: ItemCreatingAgentAction) => {
        const id = itemActionExternalId(action);
        return id ? externalWorkKeys(references[id]) : [];
    };
    const isWebPage = (action: ItemCreatingAgentAction) => !!webPageId(itemActionExternalId(action));
    const works = new Set(actions.filter((action) => !isWebPage(action)).flatMap(keysOf));
    return actions.filter((action) => !(isWebPage(action) && action.status === 'pending' && keysOf(action).some((key) => works.has(key))));
}

/** Rows that still ask for a decision lead, then what is in the library, then what was skipped. */
const STATUS_RANK: Record<ImportStatus, number> = {
    pending: 0,
    failed: 0,
    unconfirmed: 0,
    imported: 1,
    in_library: 1,
    skipped: 2,
};

export interface BuildImportActionsOptions {
    /** Action ids with a live approval: the in-stream card owns their whole tool call. */
    liveApprovalActionIds?: ReadonlySet<string>;
    /** The thread's external references, for web-page duplicates. */
    references: Record<string, ExternalReference>;
    /** A work's citation count, for the order within a status. */
    citationCount: (action: ItemCreatingAgentAction) => number;
}

/**
 * Every item import of one answer, from every run it spans and every tool call
 * (the `create_items` calls and the cited works), for the import card: rows
 * that still ask for a decision first, then the imported ones, then the
 * skipped ones, each by citation count. Skipped imports stay listed, so
 * they can be imported after all; the card has no dismiss.
 */
export function buildImportActions(
    actionsByRun: AgentAction[][],
    { liveApprovalActionIds, references, citationCount }: BuildImportActionsOptions,
): ItemCreatingAgentAction[] {
    const imports = actionsByRun.flat().filter(isItemCreatingAgentAction);
    // A live approval claims its whole tool call, as the in-stream card renders
    // and applies the call as one unit.
    const claimed = new Set(imports
        .filter((action) => liveApprovalActionIds?.has(action.id) && action.toolcall_id)
        .map((action) => `${action.run_id}:${action.toolcall_id}`));
    // An import without a tool call is the card's unless a live approval names it.
    const unclaimed = imports.filter((action) => action.toolcall_id
        ? !claimed.has(`${action.run_id}:${action.toolcall_id}`)
        : !liveApprovalActionIds?.has(action.id));
    // Web-page duplicates are merged among the cited works only: a tool call's
    // import was asked for by name.
    const isCited = (action: ItemCreatingAgentAction) => action.toolcall_id === CITATIONS_TOOLCALL_ID;
    const cited = new Set(withoutDuplicateWebPages(unclaimed.filter(isCited), references));
    const actions = unclaimed.filter((action) => !isCited(action) || cited.has(action));
    const rank = (action: ItemCreatingAgentAction) => STATUS_RANK[importStatus(action)];
    return actions
        .map((action, index) => ({ action, index, count: citationCount(action) }))
        .sort((a, b) => rank(a.action) - rank(b.action) || b.count - a.count || a.index - b.index)
        .map(({ action }) => action);
}

/** The counts the card's header reports. */
export interface ImportCounts {
    total: number;
    pending: number;
    failed: number;
    unconfirmed: number;
    imported: number;
    inLibrary: number;
    unavailable: number;
    skipped: number;
    /** Of the pending ones, those the answer cited (the rest a `create_items` call proposed). */
    pendingCited: number;
}

export function countImports(actions: ItemCreatingAgentAction[], matches?: ReadonlyMap<string, unknown>, unavailable?: ReadonlyMap<string, string>): ImportCounts {
    const counts: ImportCounts = { total: actions.length, pending: 0, failed: 0, unconfirmed: 0, imported: 0, inLibrary: 0, unavailable: 0, skipped: 0, pendingCited: 0 };
    for (const action of actions) {
        const status = importStatus(action);
        if (unavailable?.has(action.id)) {
            counts.unavailable += 1;
        } else if ((status === 'pending' || status === 'skipped') && matches?.has(action.id)) {
            counts.inLibrary += 1;
        } else if (status === 'pending') {
            counts.pending += 1;
            if (action.toolcall_id === CITATIONS_TOOLCALL_ID) counts.pendingCited += 1;
        } else if (status === 'failed') counts.failed += 1;
        else if (status === 'unconfirmed') counts.unconfirmed += 1;
        else if (status === 'imported') counts.imported += 1;
        else if (status === 'in_library') counts.inLibrary += 1;
        else counts.skipped += 1;
    }
    return counts;
}

export interface ImportCardHeading {
    headline: string;
    condition?: string;
    warning?: string;
}

/** Whether the imported items have their PDFs, as the library has them now. */
export interface ImportedPdfs {
    /** Imported items (or ones already in the library) found in the library. */
    items: number;
    /** Of those, the ones with a PDF. */
    withPdf: number;
    /** A PDF download for one of them is still running. */
    fetching: boolean;
}

const items = (count: number) => `${count} ${count === 1 ? 'item' : 'items'}`;

/** "All with PDFs", "4 of 6 with PDFs", "No PDFs", or the downloads still running. */
function pdfSummary(pdfs: ImportedPdfs | undefined, imported: number): string | undefined {
    if (!pdfs || pdfs.items === 0) return undefined;
    if (pdfs.fetching) return 'Getting PDFs…';
    // Out of every item the headline counts: one no longer in the library (trashed) has no PDF here.
    const of = Math.max(imported, pdfs.items);
    if (pdfs.withPdf === of) return of === 1 ? 'With PDF' : 'All with PDFs';
    if (pdfs.withPdf === 0) return of === 1 ? 'No PDF' : 'No PDFs';
    return `${pdfs.withPdf} of ${of} with PDFs`;
}

export interface ImportCardHeadingOptions {
    /** Items an import started from the card is writing now. */
    importing?: number;
    checking?: boolean;
    /** Whether the imported items have PDFs; reported once some are imported. */
    pdfs?: ImportedPdfs;
}

/**
 * The card's two lines. Line one says where the answer's imports stand. Line
 * two holds one plain clause (where the items came from, or whether the
 * imported items have PDFs) and at most one problem, in the warning. Skipped items and items that were already in the library
 * are shown on their rows only; an item already in the library counts as
 * imported, since it is there either way.
 */
export function importCardHeading(counts: ImportCounts, { importing = 0, checking, pdfs }: ImportCardHeadingOptions = {}): ImportCardHeading {
    const { total, pending, failed, unconfirmed, imported, inLibrary, skipped, pendingCited } = counts;
    const done = imported + inLibrary;
    const outcome = inLibrary > 0 ? 'in Zotero' : 'imported';
    const toImport = pending + failed;
    // An import whose outcome never came back: the item may be in the library.
    const notConfirmed = unconfirmed > 0 ? `${unconfirmed} not confirmed` : undefined;

    if (importing > 0) {
        return {
            headline: `Importing ${items(importing)}…`,
            condition: done > 0 ? `${done} of ${total} ${outcome}` : undefined,
        };
    }
    if (checking) {
        if (done) return { headline: `${done} of ${items(total)} in Zotero`, condition: 'Checking Zotero…' };
        if (toImport) return { headline: `${items(toImport)} to import`, condition: 'Checking Zotero…' };
        return { headline: 'Checking Zotero…' };
    }
    if (counts.unavailable > 0) {
        return {
            headline: done > 0 ? `${done} of ${items(total)} in Zotero`
                : toImport > 0 ? `${items(toImport)} to import` : `${items(counts.unavailable)} unavailable`,
            condition: pdfSummary(pdfs, done),
            warning: done || toImport ? `${counts.unavailable} unavailable` : undefined,
        };
    }
    if (done === 0 && toImport > 0) {
        const origin = pending === 0 ? undefined
            : pendingCited === pending ? 'Cited in this answer'
            : pendingCited === 0 ? 'Suggested by Beaver'
            : 'Not in your library yet';
        return {
            headline: `${items(toImport)} to import`,
            condition: origin,
            warning: failed > 0 ? (pending === 0 ? 'Import failed' : `${failed} failed`) : notConfirmed,
        };
    }
    if (done === 0 && unconfirmed > 0) {
        return { headline: `${items(unconfirmed)} not confirmed`, condition: `Check ${unconfirmed === 1 ? 'it' : 'them'} in Zotero` };
    }
    if (done === 0) {
        return { headline: `${items(skipped)} skipped` };
    }
    if (toImport > 0 || unconfirmed > 0) {
        return {
            headline: `${done} of ${items(total)} ${outcome}`,
            condition: pdfSummary(pdfs, done),
            warning: failed > 0 ? `${failed} failed` : notConfirmed,
        };
    }
    if (imported === 0) {
        return { headline: 'Already in your library', condition: [items(inLibrary), pdfSummary(pdfs, done)].filter(Boolean).join(' · ') };
    }
    return { headline: `${items(done)} ${outcome}`, condition: pdfSummary(pdfs, done) };
}

/**
 * The source of a row’s PDF status and its possible action.
 */
export type RowPdfView =
    | { kind: 'open'; attachmentId: number; retrievedThrough?: string }
    | { kind: 'online'; url: string }
    | { kind: 'get'; paper: PdfRecoveryPaper; tooltip?: string; action?: string; label?: string }
    | { kind: 'retry'; paper: PdfRecoveryPaper; label?: string }
    /** The library gave no PDF: why, as the library's window says it, and the paper's article through the library. */
    | { kind: 'article'; paper: PdfRecoveryPaper; label: string; status?: string }
    | { kind: 'status'; label: string; busy?: boolean };

// A refused or misdirected library link would return the reader to the same page.
const DIRECT_DETAILS = [
    'not_provided', 'not_article', 'other_article', 'off_publisher', 'no_direct_link',
    'not_set_up', 'sign_in_refused',
] as const satisfies readonly LibraryFailureDetail[];

export function opensArticleDirectly(detail?: string | null): detail is typeof DIRECT_DETAILS[number] {
    return DIRECT_DETAILS.some(value => value === detail);
}

/**
 * Where a row's PDF stands. A paper a site's check blocked follows its
 * recovery (get it, waiting, downloading, failed); an item in the library
 * otherwise opens its PDF or shows its download. Without a PDF in the
 * library, the work links to its open-access copy, if it has one; an item in
 * the library with neither says "No PDF". Null: nothing to show.
 */
export function rowPdfView({ recovery, library, onlineUrl, history, needsSignIn, libraryName = LIBRARY_FALLBACK_NAME }: {
    /** The paper's state in the PDF recovery, if a site's check stopped it or the library may have it. */
    recovery?: PaperPdfState;
    /** The item's PDF, when the item is in the library. */
    library?: ItemPdf;
    history?: ReturnType<typeof pdfHistoryEvidence>;
    needsSignIn?: boolean;
    /** The work's open-access PDF online. */
    onlineUrl?: string | null;
    /** The connected library's name. */
    libraryName?: string;
}): RowPdfView | null {
    if (library?.problem) {
        const label = library.problem === 'unknown' ? 'Couldn’t check PDF'
            : library.problem === 'linked' ? 'Linked file missing' : 'File not on this device';
        return { kind: 'status', label };
    }
    if (library?.attachmentId != null) return { kind: 'open', attachmentId: library.attachmentId, retrievedThrough: history?.retrievedThrough };
    if (library?.fetching) return { kind: 'status', label: 'Getting PDF…', busy: true };
    switch (recovery?.state) {
        case 'added':
            // Keep the current progress label until Zotero's attachment refresh arrives.
            if (recovery.paper.needsPdf) return { kind: 'status', label: 'Getting PDF…', busy: true };
            break;
        case 'waiting':
            return { kind: 'status', label: 'Waiting…' };
        case 'downloading':
            return { kind: 'status', label: 'Getting PDF…', busy: true };
        case 'library_waiting':
            return { kind: 'status', label: 'Waiting for library…' };
        case 'library_ended':
            return { kind: 'article', paper: recovery.paper, label: libraryEndedText(recovery.paper, libraryName) };
        case 'blocked':
        case 'failed': {
            if (!recovery.actionable) break;
            const { paper } = recovery;
            const previous = history?.previous;
            if (paper.library && !paper.library.outcome && !needsSignIn) {
                const tooltip = `Get the PDF through ${libraryName}`;
                if (history?.newRoute) {
                    const action = /^[a-z0-9 ]{1,6}$/i.test(libraryName) ? `Try ${libraryName}` : 'Find PDF';
                    return { kind: 'get', paper, tooltip, action };
                }
                // A page on the right publisher may be the article without DOI metadata. Keep its library route.
                if (previous?.outcome === 'no_pdf' && !history?.removedSave
                    && (previous.detail === 'publisher_page' || opensArticleDirectly(previous.detail))) {
                    const restored: PdfRecoveryPaper = {
                        ...paper, library: { ...paper.library, outcome: 'no_pdf', detail: previous.detail },
                    };
                    return { kind: 'article', paper: restored, label: libraryEndedText(restored, libraryName) };
                }
                if (previous?.detail === 'no_pdf_link') {
                    return { kind: 'article', paper, status: 'No PDF link found', label: 'Beaver couldn’t find a PDF link on the article page.' };
                }
                if (previous?.outcome === 'needs_check') {
                    return { kind: 'get', paper, tooltip, label: 'Site check needed' };
                }
                const label = failureText(previous?.detail ?? previous?.outcome) ?? failureText(history?.failure?.reason);
                if (label) return { kind: 'retry', paper, label };
            }
            if (recovery.state === 'failed') return { kind: 'retry', paper };
            const viaLibrary = paper.library ? { tooltip: `Get the PDF through ${libraryName}` } : {};
            return { kind: 'get', paper, ...viaLibrary };
        }
    }
    if (onlineUrl) return { kind: 'online', url: onlineUrl };
    return library ? { kind: 'status', label: failureText(history?.failure?.reason) ?? 'No PDF' } : null;
}

function failureText(reason?: string | null): string | undefined {
    switch (reason) {
        case 'timeout':
        case 'pdf_link_no_answer':
        case 'timed_out': return 'Request timed out';
        case 'network_error': return 'Connection failed';
        case 'server_error':
        case 'load_stalled':
        case 'page_not_loaded': return 'Page failed to load';
        case 'not_saved': return 'Couldn’t save PDF';
        case 'doi_lookup_failed': return 'DOI lookup failed';
        case 'publisher_sign_in': return 'Publisher sign-in page';
        case 'page_unverified': return 'Article not confirmed';
    }
}

/**
 * Why the library gave a paper no PDF, in the words of the library's window,
 * without the final period (the row's tooltip goes on). An attempt that
 * doesn't say why names the library.
 */
function libraryEndedText(paper: PdfRecoveryPaper, libraryName: string): string {
    const outcome = paper.library?.outcome;
    if (paper.library?.detail === 'not_provided' && outcome !== 'daily_limit') return `The link through ${libraryName} didn’t reach the publisher`;
    if (!outcome || (outcome === 'no_pdf' && !paper.library?.detail)) return `Couldn't get the PDF through ${libraryName}`;
    return lastText(outcome, paper.library?.detail, libraryName).replace(/\.$/, '');
}

/** Short enough to read alongside the action in a narrow sidebar. */
function libraryReason(paper: PdfRecoveryPaper): string {
    const attempt = paper.library;
    if (attempt?.detail === 'not_set_up' && attempt.outcome !== 'daily_limit') return 'Publisher didn’t start sign-in';
    switch (attempt?.outcome) {
        case 'daily_limit': return 'Daily limit reached';
        case 'sign_in_failed': return 'Sign-in loop';
        case 'needs_sign_in': return 'Sign-in required';
        case 'needs_check': return attempt.detail === 'consent_page' ? 'Review consent' : 'Site check needed';
    }
    switch (attempt?.detail) {
        case 'no_direct_link': return 'No university sign-in link';
        case 'sign_in_refused': return 'Sign-in refused publisher';
        case 'not_provided': return 'Library link failed';
        case 'no_pdf_link': return 'No PDF link found';
        case 'other_article': return 'Led to another paper';
        case 'off_publisher': return 'Outside publisher’s site';
        case 'publisher_page': return 'Reached publisher’s site';
        case 'check_site':
        case 'check_not_cleared':
        case 'check_on_pdf_link': return 'Site check blocked PDF';
        case 'consent_page': return 'Consent required';
        case 'pdf_link_refused':
        case 'pdf_link_not_pdf': return 'Publisher sent no PDF';
        default: return failureText(attempt?.detail) ?? 'No PDF from library';
    }
}

export function rowPdfStatus(
    view: RowPdfView | null,
    vpn: boolean,
    needsSignIn: boolean,
): { status: string; action?: string; description?: string } {
    if (!view) return { status: 'PDF status unknown' };
    switch (view.kind) {
        case 'open': return {
            status: 'PDF saved', action: 'Open PDF',
            description: view.retrievedThrough ? `Beaver retrieved the PDF through ${view.retrievedThrough}` : undefined,
        };
        case 'online': return { status: 'Available online', action: 'Open online', description: 'Open PDF online' };
        case 'status': return { status: view.label };
        case 'article': return { status: view.status ?? libraryReason(view.paper), action: 'Open article', description: view.label };
        case 'get':
        case 'retry': {
            const { paper } = view;
            if (paper.siteHost === LIBRARY_TARGET_ID) {
                if (vpn) return { status: 'VPN needed', action: view.kind === 'retry' ? 'Try again' : 'Find PDF' };
                if (paperNeedsSignIn(paper, needsSignIn)) return { status: 'Sign-in needed', action: 'Sign in' };
                if (paper.library?.outcome === 'no_pdf') return { status: libraryReason(paper), action: 'Try again' };
                if (paper.library?.outcome === 'needs_check') return { status: libraryReason(paper), action: 'Find PDF' };
            }
            if (view.kind === 'retry') return { status: view.label ?? 'No PDF yet', action: 'Try again' };
            return {
                status: view.label ?? (paper.library ? 'No PDF yet' : 'Site check needed'),
                action: view.action ?? 'Find PDF', description: view.tooltip,
            };
        }
    }
}
