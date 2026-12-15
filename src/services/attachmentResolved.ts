import { logger } from '@beaver/agent-core/platform/logger';
import { agentActionsService, type AttachmentResolvedReport } from '@beaver/agent-core/transport/clients/agentActionsService';
import { libraryRefForLibraryID } from '../utils/libraryIdentity';
import { systemDelay } from '../utils/systemTimers';
import { currentPdfTarget, pdfTarget } from './pdfHistoryStore';

export interface AttachmentResolvedPayload {
    threadId?: string;
    actionId?: string;
    libraryId: number;
    zoteroKey: string;
    attachmentStatus: 'available' | 'failed';
    attachmentKey?: string;
    /** Why a `failed` fetch failed (e.g. `bot_challenge`, `forbidden`, `timeout`); absent when available. */
    failureReason?: string;
    /**
     * Host of the PDF recovery site whose human check stopped a `failed`
     * fetch (`www.sciencedirect.com`), from every request error, not just the
     * attempt trail. The backend stores it on the import for the recovery card.
     */
    blockedHost?: string;
    pdfDiagnostics?: AttachmentResolvedReport['pdf_diagnostics'];
}

/** The outcome as the backend takes it, over a run's socket or over HTTP. */
export function attachmentResolvedReport(payload: AttachmentResolvedPayload): AttachmentResolvedReport {
    return {
        thread_id: payload.threadId,
        action_id: payload.actionId,
        library_id: payload.libraryId,
        zotero_key: payload.zoteroKey,
        library_ref: libraryRefForLibraryID(payload.libraryId) ?? undefined,
        attachment_status: payload.attachmentStatus,
        attachment_key: payload.attachmentKey,
        failure_reason: payload.failureReason,
        blocked_host: payload.blockedHost,
        pdf_diagnostics: payload.pdfDiagnostics,
    };
}

/**
 * How long to wait before each further report of an outcome the backend
 * cannot store yet. A single import's acknowledgement lands within a second
 * or two of its fetch settling, but an Import all acknowledges every paper
 * only once the whole batch is written: about five minutes in all.
 */
export const REPORT_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, ...Array<number>(9).fill(30_000)];

/**
 * Store the outcome of the background PDF fetch of an import the user
 * applied outside a run (the cited-items card, a result row's proposal, an
 * Apply after the run) on its action, so the PDF recovery card still finds
 * the paper when the thread loads again. No run is there to take it.
 *
 * The fetch usually settles before the import's acknowledgement, which
 * replaces the action's stored result; until that has landed the backend
 * answers `pending`, and the outcome is sent again, a few times at most.
 * Dropped once the account changes or the library leaves the searchable
 * scope meanwhile. An import with no action (a result row's own Import) has
 * nowhere to store it.
 */
export async function reportAttachmentResolved(payload: AttachmentResolvedPayload): Promise<void> {
    const actionId = payload.actionId;
    if (!actionId) return;
    const generation = Zotero.Beaver?.account?.getGeneration();
    const target = payload.pdfDiagnostics && pdfTarget({ libraryId: payload.libraryId, itemKey: payload.zoteroKey }, generation);
    const reportable = () => generation === Zotero.Beaver?.account?.getGeneration()
        && !!Zotero.Beaver?.searchableLibraryIds?.includes(payload.libraryId);
    const staleDiagnostics = new Error('PDF diagnostics no longer in scope');
    let report = { ...attachmentResolvedReport(payload), action_id: actionId };
    let attempt = 0;
    while (reportable()) {
        let outcome: string;
        try {
            outcome = (await agentActionsService.reportAttachmentResolved(report, {
                assertDispatch: () => {
                    if (!reportable()) throw new Error('Library or account no longer in scope');
                    if (report.pdf_diagnostics && (!target || !currentPdfTarget(target))) throw staleDiagnostics;
                },
            })).outcome;
        } catch (error) {
            // The HTTP body was serialized before waiting for credentials. Rebuild it
            // without optional diagnostics and preserve the original resolution.
            if (error === staleDiagnostics) {
                report = { ...report, pdf_diagnostics: undefined };
                continue;
            }
            logger('reportAttachmentResolved: could not report attachment status', 2);
            return;
        }
        if (outcome !== 'pending') return;
        const delay = REPORT_RETRY_DELAYS_MS[attempt++];
        if (delay === undefined) {
            logger('reportAttachmentResolved: import still pending, dropping attachment event', 2);
            return;
        }
        await systemDelay(delay);
    }
}
