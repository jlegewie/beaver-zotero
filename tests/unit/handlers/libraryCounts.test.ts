import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    getSearchableLibraryIds: vi.fn(),
    isLibraryAccessReady: vi.fn(() => true),
}));

import { getSearchableLibraryIds, isLibraryAccessReady } from '../../../src/services/agentDataProvider/utils';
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

    it('isolates count failures to the failed count', async () => {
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
            async (
                sql: string,
                _params: number[],
                options?: { onRow?: (row: any) => void }
            ) => {
                if (sql.includes('COUNT(DISTINCT IT.tagID)')) throw new Error('tags failed');
                if (sql.includes('JOIN itemNotes N')) {
                    throw new Error('notes failed');
                }
                if (sql.includes('JOIN itemAttachments IA')) {
                    throw new Error('attachments failed');
                }
                if (sql.includes('LEFT JOIN itemNotes')) {
                    options?.onRow?.(rowWithCount(12));
                    return;
                }
                options?.onRow?.(rowWithCount(3));
            }
        );
        getAllTags.mockRejectedValue(new Error('tags failed'));

        await expect(getLibrarySummaries([1])).resolves.toEqual([
            {
                library_id: 1,
                name: 'My Library',
                is_group: false,
                read_only: false,
                item_count: 12,
                standalone_attachment_count: 0,
                note_count: 0,
                collection_count: 3,
                tag_count: 0,
            },
        ]);
        expect(logger).toHaveBeenCalledWith(
            expect.stringContaining('Error counting notes'),
            2
        );
        expect(logger).toHaveBeenCalledWith(
            expect.stringContaining('Error counting standalone attachments'),
            2
        );
        expect(logger).toHaveBeenCalledWith(
            expect.stringContaining('Error counting tags'),
            2
        );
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
        zotero.DB = { queryAsync: vi.fn().mockResolvedValue(undefined) };
        zotero.Tags = { getColors: () => new Map() };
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
