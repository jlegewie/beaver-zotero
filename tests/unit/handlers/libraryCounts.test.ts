import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    getLibraryRevocations: vi.fn(() => 0),
    getSearchableLibraryIds: vi.fn(),
    isLibraryAccessReady: vi.fn(() => true),
}));

const diffCheck = vi.hoisted(() => vi.fn());
vi.mock('../../../src/services/embeddingIndexer', () => ({
    EmbeddingIndexer: class { shouldRunFullDiff = diffCheck; },
}));

import { getLibraryRevocations, getSearchableLibraryIds, isLibraryAccessReady } from '../../../src/services/agentDataProvider/utils';
import { handleListLibrariesRequest } from '../../../src/services/agentDataProvider/handleListLibrariesRequest';
import { getLibrarySummaries } from '../../../src/services/agentDataProvider/libraryCounts';
import { logger } from '@beaver/agent-core/platform/logger';

function rowWithCount(count: number) {
    return {
        getResultByIndex: vi.fn(() => count),
    };
}

/**
 * True for the fingerprint queries behind `versions`, which run alongside the
 * counts: the ordered collection rows and the grouped tag rows.
 */
function isVersionQuery(sql: string): boolean {
    return sql.includes('ORDER BY collectionID') || sql.includes('ORDER BY T.tagID');
}

describe('getLibrarySummaries', () => {
    const queryAsync = vi.fn();
    const getAllLibraries = vi.fn();
    const getAllTags = vi.fn();
    const getColors = vi.fn();

    beforeEach(() => {
        vi.clearAllMocks();

        const zotero = (globalThis as any).Zotero;
        zotero.DB = { queryAsync };
        zotero.Tags = { getAll: getAllTags, getColors };
        zotero.Libraries.getAll = getAllLibraries;
        getColors.mockReturnValue(new Map());
    });

    it('returns sorted count summaries for requested libraries', async () => {
        const noteCountSql: string[] = [];
        const attachmentCountSql: string[] = [];
        getAllLibraries.mockReturnValue([
            {
                libraryID: 2,
                name: 'Group Library',
                isGroup: true,
                editable: true,
                filesEditable: false,
            },
            {
                libraryID: 1,
                name: 'My Library',
                isGroup: false,
                editable: true,
                filesEditable: true,
            },
            {
                libraryID: 3,
                name: 'Skipped Library',
                isGroup: false,
                editable: true,
                filesEditable: true,
            },
        ]);
        queryAsync.mockImplementation(
            async (
                sql: string,
                params: number[],
                options?: { onRow?: (row: any) => void }
            ) => {
                const libraryId = params[0];
                let count = 0;
                if (isVersionQuery(sql)) {
                    options?.onRow?.(rowWithCount(libraryId));
                    return;
                }
                if (sql.includes('LEFT JOIN itemNotes')) {
                    count = libraryId === 1 ? 12 : 4;
                } else if (sql.includes('JOIN itemAttachments IA')) {
                    attachmentCountSql.push(sql);
                    count = libraryId === 1 ? 8 : 0;
                } else if (sql.includes('JOIN itemNotes N')) {
                    noteCountSql.push(sql);
                    count = libraryId === 1 ? 5 : 1;
                } else if (sql.includes('COUNT(DISTINCT IT.tagID)')) {
                    count = libraryId === 1 ? 2 : 1;
                } else if (sql.includes('FROM collections')) {
                    count = libraryId === 1 ? 3 : 2;
                }
                options?.onRow?.(rowWithCount(count));
            }
        );
        getAllTags.mockImplementation(async (libraryId: number) => (
            libraryId === 1 ? [{ tag: 'a' }, { tag: 'b' }] : [{ tag: 'c' }]
        ));

        await expect(getLibrarySummaries([1, 2])).resolves.toEqual([
            {
                library_id: 1,
                name: 'My Library',
                is_group: false,
                read_only: false,
                item_count: 12,
                standalone_attachment_count: 8,
                note_count: 5,
                collection_count: 3,
                tag_count: 2,
            },
            {
                library_id: 2,
                name: 'Group Library',
                is_group: true,
                read_only: true,
                item_count: 4,
                standalone_attachment_count: 0,
                note_count: 1,
                collection_count: 2,
                tag_count: 1,
            },
        ]);
        expect(noteCountSql).toHaveLength(2);
        for (const sql of noteCountSql) {
            expect(sql).toContain('N.parentItemID IS NULL');
            expect(sql).toContain(
                'N.parentItemID NOT IN (SELECT itemID FROM deletedItems)'
            );
        }
        // Only top-level files count: an attachment under an item is reached
        // through that item, and is already covered by its parent's row.
        expect(attachmentCountSql).toHaveLength(2);
        for (const sql of attachmentCountSql) {
            expect(sql).toContain('IA.parentItemID IS NULL');
            expect(sql).toContain('NOT IN (SELECT itemID FROM deletedItems)');
            // Beaver tables are left out (the condition is checked against SQLite in tableCounts.test.ts).
            expect(sql).toContain("AND NOT (IA.parentItemID IS NULL AND IA.linkMode = 1");
        }
    });

    it('computes the cache-freshness markers only when they are asked for', async () => {
        // The application-state snapshot shares this helper and runs on every
        // message, where the markers would be pure cost.
        getAllLibraries.mockReturnValue([
            {
                libraryID: 1,
                name: 'My Library',
                isGroup: false,
                editable: true,
                filesEditable: true,
            },
        ]);
        queryAsync.mockImplementation(
            async (_sql: string, params: number[], options?: { onRow?: (row: any) => void }) => {
                options?.onRow?.(rowWithCount(params[0]));
            }
        );
        getAllTags.mockResolvedValue([]);

        const [withoutVersions] = (await getLibrarySummaries([1]))!;
        expect(withoutVersions.versions).toBeUndefined();
        expect(queryAsync.mock.calls.some(([sql]) => isVersionQuery(sql))).toBe(false);

        const [withVersions] = (await getLibrarySummaries([1], true))!;
        expect(withVersions.versions?.collections).toBeTruthy();
        expect(withVersions.versions?.tags).toBeTruthy();
    });

    it('reports a library holding only loose files as non-empty', async () => {
        getAllLibraries.mockReturnValue([
            {
                libraryID: 1,
                name: 'Unfiled PDFs',
                isGroup: false,
                editable: true,
                filesEditable: true,
            },
        ]);
        queryAsync.mockImplementation(
            async (
                sql: string,
                _params: number[],
                options?: { onRow?: (row: any) => void }
            ) => {
                options?.onRow?.(
                    rowWithCount(sql.includes('JOIN itemAttachments IA') ? 40 : 0)
                );
            }
        );
        getAllTags.mockResolvedValue([]);

        const [summary] = (await getLibrarySummaries([1]))!;

        expect(summary.item_count).toBe(0);
        expect(summary.standalone_attachment_count).toBe(40);
    });

    it('preserves genuine zero counts', async () => {
        getAllLibraries.mockReturnValue([{ libraryID: 1 }]);
        queryAsync.mockImplementation(async (_sql, _params, options) => options.onRow(rowWithCount(0)));
        await expect(getLibrarySummaries([1])).resolves.toMatchObject([{
            library_id: 1, item_count: 0, standalone_attachment_count: 0, note_count: 0, collection_count: 0, tag_count: 0,
        }]);
    });

    it('reports a missing count row as an unknown snapshot', async () => {
        getAllLibraries.mockReturnValue([{ libraryID: 1 }]);
        queryAsync.mockResolvedValue(undefined);
        await expect(getLibrarySummaries([1])).resolves.toBeUndefined();
    });

    it.each([
        'LEFT JOIN itemNotes B', 'JOIN itemAttachments IA', 'JOIN itemNotes N', 'FROM collections', 'COUNT(DISTINCT IT.tagID)',
    ])('invalidates the full snapshot when a count fails (%s)', async statement => {
        getAllLibraries.mockReturnValue([{ libraryID: 1 }, { libraryID: 2 }]);
        queryAsync.mockImplementation(async (sql, [id], options) => {
            if (id === 2 && sql.includes(statement)) throw new Error('count failed');
            options.onRow(rowWithCount(12));
        });
        await expect(getLibrarySummaries([1, 2])).resolves.toBeUndefined();
        expect(logger).toHaveBeenCalledWith(expect.stringContaining('count failed'), 2);
    });
});

describe('handleListLibrariesRequest', () => {
    const getAllLibraries = vi.fn();
    const request = { event: 'list_libraries_request', request_id: 'list' } as const;
    const failed = {
        type: 'list_libraries', request_id: 'list', libraries: [], total_count: 0,
        error_code: 'list_failed', error: expect.any(String),
    };

    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(isLibraryAccessReady).mockReturnValue(true);
        vi.mocked(getSearchableLibraryIds).mockReturnValue([1, 2]);
        const zotero = (globalThis as any).Zotero;
        zotero.Libraries.getAll = getAllLibraries;
        zotero.DB = { queryAsync: vi.fn(async (sql: string, _params, options) => {
            if (!isVersionQuery(sql)) options.onRow(rowWithCount(0));
        }) };
        zotero.Tags = { getColors: () => new Map() };
    });

    it('reports live index progress and probes only listed libraries', async ({ onTestFinished }) => {
        const original = Zotero.Beaver;
        onTestFinished(() => { (Zotero as any).Beaver = original; });
        const state = { phase: 'initial', totalItems: 4, indexedItems: 3, failedItems: 1 };
        (Zotero as any).Beaver = { db: {}, background: { getSnapshot: () => state } };
        getAllLibraries.mockReturnValue([{ libraryID: 1 }, { libraryID: 3 }]);
        diffCheck.mockResolvedValue({ needsDiff: true });
        await expect(handleListLibrariesRequest(request)).resolves.toMatchObject({
            libraries: [{ library_id: 1 }],
            indexing_status: { is_complete: false, percent_complete: 75, total_items: 4, items_pending: 1, items_failed: 1 },
        });
        expect(diffCheck.mock.calls).toEqual([[1]]);
        state.phase = 'incremental';
        await expect(handleListLibrariesRequest(request)).resolves.toMatchObject({
            indexing_status: { is_complete: true, items_failed: 1 },
        });
        getAllLibraries.mockReturnValue([{ libraryID: 3 }]);
        expect(await handleListLibrariesRequest(request)).not.toHaveProperty('indexing_status');
    });

    it('discards the listing and progress when access was revoked during the read', async () => {
        getAllLibraries.mockReturnValue([{ libraryID: 1 }]);
        vi.mocked(getLibraryRevocations).mockReturnValueOnce(0).mockReturnValueOnce(1);
        await expect(handleListLibrariesRequest(request)).resolves.toEqual(failed);
    });

    it('reports a failed count as list_failed even when other libraries can be summarized', async () => {
        getAllLibraries.mockReturnValue([{ libraryID: 1 }, { libraryID: 2 }]);
        vi.mocked(Zotero.DB.queryAsync).mockRejectedValueOnce(new Error('count failed'));
        await expect(handleListLibrariesRequest(request)).resolves.toEqual(failed);
    });

    it('reports an enumeration failure even when the summary helper catches it', async () => {
        getAllLibraries.mockImplementation(() => { throw new Error('unavailable'); });
        await expect(handleListLibrariesRequest(request)).resolves.toEqual(failed);
    });

    it('lists only live permitted libraries when a group disappears and an excluded group remains', async () => {
        getAllLibraries.mockReturnValue([{ libraryID: 1, name: 'Library' }, { libraryID: 3, name: 'Excluded' }]);
        await expect(handleListLibrariesRequest(request)).resolves.toEqual({
            type: 'list_libraries', request_id: 'list', total_count: 1,
            libraries: [expect.objectContaining({ library_id: 1, name: 'Library' })],
        });
        expect(getAllLibraries).toHaveBeenCalledOnce();
        expect(vi.mocked(Zotero.DB.queryAsync).mock.calls.every(([, ids]) => Array.isArray(ids) && ids[0] === 1)).toBe(true);
    });

    it('returns a known empty list if all permitted libraries disappeared', async () => {
        getAllLibraries.mockReturnValue([{ libraryID: 3, name: 'Excluded' }]);
        await expect(handleListLibrariesRequest(request)).resolves.toEqual({
            type: 'list_libraries', request_id: 'list', libraries: [], total_count: 0,
        });
        expect(getAllLibraries).toHaveBeenCalledOnce();
        expect(Zotero.DB.queryAsync).not.toHaveBeenCalled();
    });

    it('rejects a partial snapshot if a present permitted library cannot be summarized', async () => {
        getAllLibraries.mockReturnValue([
            { libraryID: 1, name: 'Library' },
            { libraryID: 2, get name() { throw new Error('unavailable'); } },
        ]);
        await expect(handleListLibrariesRequest(request)).resolves.toEqual(failed);
        expect(getAllLibraries).toHaveBeenCalledOnce();
    });

    it('distinguishes a loading scope from a known empty one', async () => {
        vi.mocked(getSearchableLibraryIds).mockReturnValue([]);
        vi.mocked(isLibraryAccessReady).mockReturnValueOnce(false);
        await expect(handleListLibrariesRequest(request)).resolves.toEqual(failed);
        await expect(handleListLibrariesRequest(request)).resolves.toEqual({
            type: 'list_libraries', request_id: 'list', libraries: [], total_count: 0,
        });
        expect(Zotero.Libraries.getAll).not.toHaveBeenCalled();
    });

    it('returns every searchable library on success', async () => {
        getAllLibraries.mockReturnValue([1, 2, 3].map(libraryID => ({ libraryID })));
        await expect(handleListLibrariesRequest(request)).resolves.toEqual({
            type: 'list_libraries', request_id: 'list', total_count: 2,
            libraries: [1, 2].map(library_id => expect.objectContaining({ library_id })),
        });
    });
});
