import { captureAccountGuard } from '../accountGuard';
import { buildUntagJobInput } from './utils';

/**
 * Purge local derived state. Keep known cleanup intents in the durable outbox
 * for re-inclusion. Both a remote listing and a deletion would disclose refs.
 */
export async function purgeExcludedLibraries(
    libraryIds: number[],
    isCancelled: () => boolean,
): Promise<Set<number>> {
    const completed = new Set<number>();
    const db = Zotero.Beaver?.db;
    const accountId = Zotero.Beaver?.account?.getSnapshot().session?.user.id;
    if (!db || !accountId) return completed;
    const accountIsCurrent = captureAccountGuard(accountId);
    const cancelled = () => isCancelled() || !accountIsCurrent();

    for (const libraryId of libraryIds) {
        const isStillExcluded = () =>
            !(Zotero.Beaver?.searchableLibraryIds ?? []).includes(libraryId);
        if (cancelled()) return completed;
        if (!isStillExcluded()) continue;
        const rows = await db.getAttachmentProcessingStatesByLibrary(libraryId);
        const ledgerWasEmpty = rows.length === 0;
        const jobs = rows.filter((row) => row.structuredDocumentHash && row.upsertRemoteIdentity)
            .map((row) => buildUntagJobInput(row, Date.now(), { reason: 'exclusion' }));

        if (cancelled() || !isStillExcluded()) continue;
        await db.deleteBackgroundJobsByLibrary(libraryId);
        if (jobs.length) await db.enqueueBackgroundJobs(jobs);

        if (cancelled() || !isStillExcluded()) continue;
        // OCR text stays on this device: exclusion governs what leaves it,
        // and re-inclusion would otherwise need the OCR service again.
        await Zotero.Beaver?.documentCache?.invalidateByLibrary(libraryId, { retainProtectedOcr: true });
        await db.deleteAttachmentProcessingStatesByLibrary(libraryId);
        await db.deleteProcessingIndexState(libraryId);
        Zotero.Beaver?.backgroundExtractor?.notify();
        if (ledgerWasEmpty) {
            completed.add(libraryId);
        }
    }
    return completed;
}
