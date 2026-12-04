import { describe, expect, it, vi } from 'vitest';

let selectedCollection: { id: number } | null = { id: 20 };
let finishLookup!: () => void;

vi.mock('../../../react/runtime/windowRuntime', () => ({ getContextWindow: () => ({}) }));
vi.mock('../../../react/runtime/libraryMutation', () => ({ captureWindowMutationOptions: vi.fn(), runWindowOperation: vi.fn() }));
vi.mock('../../../react/runtime/attachmentCompletion', () => ({ captureAttachmentCompletion: vi.fn() }));
vi.mock('../../../src/services/manualActions/importItemActions', () => ({}));
vi.mock('../../../react/utils/zoteroTargetContext', () => ({
    getLibraryViewCollection: () => selectedCollection,
    // A reader or table tab looks its item up before it knows the library.
    getZoteroTargetContext: () => new Promise((resolve) => {
        finishLookup = () => resolve({ targetLibraryId: 7, parentReference: null, collectionToAddTo: null });
    }),
}));

import { captureImportTarget } from '../../../react/utils/importItemActions';

describe('captureImportTarget', () => {
    it('takes the collection shown at the call, not one selected while the library is looked up', async () => {
        vi.stubGlobal('Zotero', { Libraries: { userLibraryID: 1 } });
        try {
            const target = captureImportTarget();
            selectedCollection = { id: 99 };
            finishLookup();
            await expect(target).resolves.toEqual({ libraryId: 7, collectionId: 20 });
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
