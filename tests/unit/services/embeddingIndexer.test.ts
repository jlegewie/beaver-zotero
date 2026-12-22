import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/clients/embeddingsService', () => ({
    embeddingsService: {
        generateEmbeddingsWithRetry: vi.fn(),
    },
}));

vi.mock('../../../src/utils/zoteroUtils', () => ({
    getClientDateModifiedAsISOString: vi.fn(),
    getClientDateModifiedBatch: vi.fn(),
}));

import { BeaverDB } from '../../../src/services/database';
import { EmbeddingIndexer } from '../../../src/services/embeddingIndexer';
import { getClientDateModifiedBatch } from '../../../src/utils/zoteroUtils';

describe('EmbeddingIndexer - incomplete batch recovery', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).Zotero.Items = {
            getAsync: vi.fn(),
            loadDataTypes: vi.fn().mockResolvedValue(undefined),
        };
    });

    it('distinguishes changed and new items from short and deleted items across batches', async () => {
        const hashes = new Map([[1, 'Unchanged'], [2, 'Old title'], [3, 'Formerly long'], [5, 'Removed']]);
        const indexer = new EmbeddingIndexer({ getEmbeddingContentHashMap: async () => hashes } as BeaverDB);
        vi.spyOn(indexer, 'getItemMetadataForLibrary').mockResolvedValue(
            [1, 2, 3, 4].map(itemId => ({ itemId, libraryId: 7, clientDateModified: '' })),
        );
        const titles = ['', 'Unchanged', 'Updated title', 'Tiny', 'New item'];
        const getAsync = vi.fn(async (ids: number[]) => ids.map(id => ({
            id, isRegularItem: () => true,
            getField: (field: string) => field === 'title' ? titles[id] : '',
        })));
        Object.assign(Zotero.Items, { getAsync });
        const hash = vi.spyOn(BeaverDB, 'computeContentHash').mockImplementation(text => text);
        try {
            expect(await indexer.computeIndexingDiff(7, 5, 2)).toEqual({
                toIndex: [2, 4], toDelete: [3, 5], totalIndexable: 3,
            });
            expect(getAsync.mock.calls).toEqual([[[1, 2]], [[3, 4]]]);
        } finally {
            hash.mockRestore();
        }
    });

    it('queues only items that passed the content-length gate after a pre-API failure', async () => {
        const longItem = {
            id: 11,
            libraryID: 7,
            key: 'LONG0001',
            version: 3,
            isRegularItem: () => true,
            getField: (field: string) => {
                if (field === 'title') return 'A long enough title';
                if (field === 'abstractNote')
                    return 'This abstract is long enough to exceed the minimum content threshold.';
                return '';
            },
        };
        const shortItem = {
            id: 12,
            libraryID: 7,
            key: 'SHORT001',
            version: 3,
            isRegularItem: () => true,
            getField: (field: string) => {
                if (field === 'title') return 'Tiny';
                if (field === 'abstractNote') return '';
                return '';
            },
        };

        (globalThis as any).Zotero.Items.getAsync.mockResolvedValue([
            longItem,
            shortItem,
        ]);
        vi.mocked(getClientDateModifiedBatch).mockResolvedValue(
            new Map([
                [11, '2026-01-01T00:00:00.000Z'],
                [12, '2026-01-01T00:00:00.000Z'],
            ]),
        );

        const db = {
            getContentHashes: vi
                .fn()
                .mockRejectedValue(new Error('hash lookup failed')),
            recordFailedEmbeddingsBatch: vi.fn().mockResolvedValue(undefined),
        };

        const indexer = new EmbeddingIndexer(db as any);
        const result = await indexer.indexItemIdsBatch([11, 12], {
            skipUnchanged: true,
            batchSize: 2,
        });

        expect(result.incomplete).toBe(true);
        expect(result.skipped).toBe(1);
        expect(db.recordFailedEmbeddingsBatch).toHaveBeenCalledWith(
            [{ itemId: 11, libraryId: 7 }],
            'hash lookup failed',
            { incrementExisting: false },
        );
    });
});
