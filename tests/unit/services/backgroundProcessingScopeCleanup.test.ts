import { describe, expect, it, vi } from 'vitest';

import { purgeExcludedLibraries } from '../../../src/services/backgroundProcessing/exclusionCleanup';

describe('background processing scope cleanup', () => {
    it('retains known ownership for later cleanup and purges local state', async () => {
        const db = {
            getAttachmentProcessingStatesByLibrary: vi.fn(async () => [{
                libraryId: 1,
                zoteroKey: 'LOCAL001',
                itemId: 10,
                contentKind: 'pdf',
                structuredDocumentHash: 'a'.repeat(64),
                upsertStatus: 'done',
                upsertRemoteIdentity: { index_account_id: 'account-b', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' },
            }]),
            deleteBackgroundJobsByLibrary: vi.fn(async () => undefined),
            enqueueBackgroundJobs: vi.fn(async () => []),
            deleteAttachmentProcessingStatesByLibrary: vi.fn(async () => undefined),
            deleteProcessingIndexState: vi.fn(async () => undefined),
        };
        const invalidateByLibrary = vi.fn(async () => undefined);
        (globalThis as any).Zotero.Beaver = {
            db,
            account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'account-a' } } }) },
            searchableLibraryIds: [],
            documentCache: { invalidateByLibrary },
            backgroundExtractor: { notify: vi.fn() },
        };

        await purgeExcludedLibraries([1], () => false);

        expect(db.deleteBackgroundJobsByLibrary).toHaveBeenCalledWith(1);
        expect(db.enqueueBackgroundJobs).toHaveBeenCalledWith([
            expect.objectContaining({
                jobType: 'fulltext_untag',
                zoteroKey: 'LOCAL001',
                payload: expect.objectContaining({ doc_hash: 'a'.repeat(64), index_account_id: 'account-b', index_scope_ref: 'g123', index_local_id: 'OLDDEVICE' }),
            }),
        ]);
        expect(invalidateByLibrary).toHaveBeenCalledWith(1, { retainProtectedOcr: true });
        expect(db.deleteAttachmentProcessingStatesByLibrary).toHaveBeenCalledWith(1);
        expect(db.deleteProcessingIndexState).toHaveBeenCalledWith(1);
    });

    it('finishes with an empty local ledger without listing remote refs', async () => {
        const db = {
            getAttachmentProcessingStatesByLibrary: vi.fn(async () => []),
            deleteBackgroundJobsByLibrary: vi.fn(async () => undefined),
            enqueueBackgroundJobs: vi.fn(async () => []),
            deleteAttachmentProcessingStatesByLibrary: vi.fn(async () => undefined),
            deleteProcessingIndexState: vi.fn(async () => undefined),
        };
        (globalThis as any).Zotero.Beaver = {
            db,
            account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'account-a' } } }) },
            searchableLibraryIds: [],
            documentCache: { invalidateByLibrary: vi.fn(async () => undefined) },
            backgroundExtractor: { notify: vi.fn() },
        };

        const completed = await purgeExcludedLibraries([1], () => false);

        expect(completed).toEqual(new Set([1]));
        expect(db.enqueueBackgroundJobs).not.toHaveBeenCalled();
    });
});
