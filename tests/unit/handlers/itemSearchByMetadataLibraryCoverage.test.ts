import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LibrariesFilterResolution, TagsFilterResolution } from '../../../src/services/agentDataProvider/utils';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

vi.mock('../../../src/utils/zoteroUtils', () => ({
    // Identity: this suite is about which libraries reach the search, not about
    // duplicate collapsing.
    deduplicateItems: vi.fn(async (items: any[]) => items),
}));

vi.mock('../../../src/utils/agentItemSupport', () => ({
    agentItemFilter: vi.fn(() => true),
}));

vi.mock('../../../src/utils/zoteroSerializers', () => ({
    serializeItem: vi.fn(async (item: any) => ({
        zotero_key: item.key,
        library_id: item.libraryID,
    })),
}));

const mocks = vi.hoisted(() => ({
    searchItemsByMetadata: vi.fn(),
    searchItemIDsByMetadataInLibraries: vi.fn(),
    loadMetadataMatches: vi.fn(),
    getSearchableLibraryIds: vi.fn(() => [3, 1]),
    resolveLibrariesFilter: vi.fn((): LibrariesFilterResolution => ({ libraryIds: [3, 1], unresolved: [], excluded: [] })),
    resolveTagsFilter: vi.fn(async (): Promise<TagsFilterResolution> => ({ tags: [], unresolved: [] })),
}));
const {
    searchItemsByMetadata,
    searchItemIDsByMetadataInLibraries,
    loadMetadataMatches,
    getSearchableLibraryIds,
    resolveLibrariesFilter,
    resolveTagsFilter,
} = mocks;

vi.mock('../../../src/utils/searchTools', () => ({
    searchItemsByMetadata: mocks.searchItemsByMetadata,
    searchItemIDsByMetadataInLibraries: mocks.searchItemIDsByMetadataInLibraries,
    loadMetadataMatches: mocks.loadMetadataMatches,
}));

vi.mock('../../../src/services/agentDataProvider/utils', () => ({
    getSearchableLibraryIds: mocks.getSearchableLibraryIds,
    resolveLibrariesFilter: mocks.resolveLibrariesFilter,
    librariesFilterError: vi.fn(() => null),
    resolveCollectionsFilter: vi.fn(() => ({ collections: [], unresolved: [], outOfScope: [] })),
    collectionsFilterError: vi.fn(() => null),
    resolveTagsFilter: mocks.resolveTagsFilter,
    tagsFilterError: vi.fn(() => null),
    prepareAttachmentInfoBatchData: vi.fn(async () => ({})),
    processAttachmentInfoBatch: vi.fn(async () => []),
}));

import { librariesFilterError, tagsFilterError } from '../../../src/services/agentDataProvider/utils';
import { handleItemSearchByMetadataRequest } from '../../../src/services/agentDataProvider/handleItemSearchByMetadataRequest';
import { deduplicateItems } from '../../../src/utils/zoteroUtils';
import { agentItemFilter } from '../../../src/utils/agentItemSupport';
import { serializeItem } from '../../../src/utils/zoteroSerializers';

/** A regular, non-trashed item the handler will accept. */
function searchHit(libraryID: number, n: number) {
    return {
        id: libraryID * 10000 + n,
        key: `L${libraryID}K${String(n).padStart(4, '0')}`,
        libraryID,
        deleted: false,
        isRegularItem: () => true,
    };
}

function hits(libraryID: number, count: number) {
    return Array.from({ length: count }, (_, i) => searchHit(libraryID, i));
}

/** Make the shared search find `count` items in each library. */
function matchCounts(counts: Record<number, number>) {
    searchItemIDsByMetadataInLibraries.mockResolvedValue(new Map(
        Object.entries(counts).map(([libraryID, count]) =>
            [Number(libraryID), hits(Number(libraryID), count).map((hit) => hit.id)]),
    ));
}

beforeEach(() => {
    vi.clearAllMocks();
    getSearchableLibraryIds.mockReturnValue([3, 1]);
    resolveLibrariesFilter.mockReturnValue({ libraryIds: [3, 1], unresolved: [], excluded: [] });
    resolveTagsFilter.mockResolvedValue({ tags: [], unresolved: [] });
    // clearAllMocks() drops calls but keeps a mockReturnValue set by a prior test.
    vi.mocked(librariesFilterError).mockReturnValue(null);
    vi.mocked(tagsFilterError).mockReturnValue(null);
    const zotero = (globalThis as any).Zotero;
    zotero.Items = { ...(zotero.Items ?? {}), loadDataTypes: vi.fn(async () => {}) };
    matchCounts({});
    loadMetadataMatches.mockImplementation(async (ids: number[]) =>
        ids.map((id) => searchHit(Math.floor(id / 10000), id % 10000)));
});

describe('handleItemSearchByMetadataRequest library coverage', () => {
    it('resumes at the first unreturned candidate after a skipped row and backfill', async () => {
        matchCounts({ 3: 6 });
        const request = {
            event: 'item_search_by_metadata_request' as const,
            request_id: 'resume',
            title_query: 'trial',
            limit: 2,
        };
        // The first candidate is ineligible, and the first eligible one is on an earlier page.
        vi.mocked(agentItemFilter).mockReturnValueOnce(false);
        vi.mocked(serializeItem).mockRejectedValueOnce(new Error('unreadable item'));
        const page = await handleItemSearchByMetadataRequest({ ...request, offset: 1 });
        expect(page.items.map(row => row.item.zotero_key)).toEqual(['L3K0003', 'L3K0004']);
        expect(page.item_offsets).toEqual([2, 3]);
        expect(page.incomplete).toBe(true);

        vi.mocked(agentItemFilter).mockReturnValueOnce(false);
        const next = await handleItemSearchByMetadataRequest({ ...request, offset: page.item_offsets![1] });
        expect(next.items.map(row => row.item.zotero_key)).toEqual(['L3K0004', 'L3K0005']);
        expect(next.item_offsets).toBeUndefined();
    });

    it.each([1, 2])('reports a skipped result even with %i candidate(s) for a one-item page', async count => {
        matchCounts({ 3: count });
        vi.mocked(serializeItem).mockRejectedValueOnce(new Error('unreadable item'));
        const result = await handleItemSearchByMetadataRequest({
            event: 'item_search_by_metadata_request',
            request_id: 'unreadable',
            title_query: 'trial',
            limit: 1,
        });
        expect(result.items.map(row => row.item.zotero_key)).toEqual(count === 1 ? [] : ['L3K0001']);
        expect(result.incomplete).toBe(true);
    });

    it.each([{ title_terms: ['trial', 'maple'] }, { creator_terms: ['Ames', 'Lee'] }])(
        'deduplicates term matches across libraries before taking a page for %o', async terms => {
            matchCounts({ 3: 1, 1: 1 });
            vi.mocked(deduplicateItems).mockImplementationOnce(async items => items.slice(1));
            const result = await handleItemSearchByMetadataRequest({
                event: 'item_search_by_metadata_request',
                request_id: 'terms',
                ...terms,
                limit: 1,
            });
            expect(searchItemIDsByMetadataInLibraries).toHaveBeenCalledWith([3, 1], expect.objectContaining(terms));
            expect(result.items.map(row => row.item.library_id)).toEqual([1]);
        },
    );

    it('keeps the same candidates as the requested prefix grows across duplicate-heavy libraries', async () => {
        matchCounts({ 3: 8, 1: 1 });
        for (const limit of [2, 3]) {
            vi.mocked(deduplicateItems).mockImplementationOnce(async items =>
                items.filter((_, index) => index === 0 || index >= 5));
            const result = await handleItemSearchByMetadataRequest({
                event: 'item_search_by_metadata_request',
                request_id: 'terms',
                title_terms: ['trial', 'maple'],
                limit,
            });
            expect(result.items.map(row => row.item.zotero_key)).toEqual(
                ['L3K0000', 'L3K0005', 'L3K0006'].slice(0, limit));
        }
    });

    it('reports a truncated term search even when the requested page is full', async () => {
        matchCounts({ 3: 201 });
        const result = await handleItemSearchByMetadataRequest({
            event: 'item_search_by_metadata_request',
            request_id: 'terms',
            title_terms: ['volume', 'II'],
            limit: 1,
        });
        expect(result.items).toHaveLength(1);
        expect(result.incomplete).toBe(true);
    });

    it('rejects blank terms even when a library filter would otherwise list everything', async () => {
        const result = await handleItemSearchByMetadataRequest({
            event: 'item_search_by_metadata_request',
            request_id: 'blank',
            libraries_filter: [1],
            title_terms: ['  '],
            limit: 1,
        });
        expect(result.error_code).toBe('invalid_request');
        expect(searchItemIDsByMetadataInLibraries).not.toHaveBeenCalled();
        expect(searchItemsByMetadata).not.toHaveBeenCalled();
    });

    it('searches every requested library with one shared search', async () => {
        matchCounts({ 3: 9, 1: 30 });

        await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r1',
            title_query: 'the',
            limit: 4,
        } as any);

        expect(searchItemIDsByMetadataInLibraries).toHaveBeenCalledTimes(1);
        expect(searchItemIDsByMetadataInLibraries.mock.calls[0][0]).toEqual([3, 1]);
        expect(searchItemsByMetadata).not.toHaveBeenCalled();
        // Each library's matches are loaded, even after library 3 alone
        // exceeds the per-library budget of (0 + 4) * 2.
        expect(loadMetadataMatches.mock.calls.map((c) => c[0].length)).toEqual([9, 30]);
    });

    it('gives every library the same over-fetch budget', async () => {
        await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r2',
            title_query: 'the',
            limit: 10,
            offset: 5,
        } as any);

        const limits = loadMetadataMatches.mock.calls.map((c) => c[1].limit);
        expect(limits).toEqual([31, 31]); // (5 + 10) * 2 plus a truncation check
    });

    it('caps the per-library budget so a deep offset cannot ask for unbounded rows', async () => {
        await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r3',
            title_query: 'the',
            limit: 25,
            offset: 5000,
        } as any);

        const limits = loadMetadataMatches.mock.calls.map((c) => c[1].limit);
        expect(limits).toEqual([1001, 1001]);
    });

    it.each([
        [1000, 1000, 0, false],
        [1001, 1000, 0, true],
        [1001, 999, 1, true],
        [1001, 0, 25, false],
    ])('reports a cap only when it can hide results (%i hits at offset %i)', async (count, offset, size, incomplete) => {
        matchCounts({ 3: count });
        const result = await handleItemSearchByMetadataRequest({
            event: 'item_search_by_metadata_request',
            request_id: 'capped',
            title_query: 'the',
            limit: 25,
            offset,
        });
        expect(result.items).toHaveLength(size);
        expect(!!result.incomplete).toBe(incomplete);
    });

    it('passes a non-positive limit through as unlimited', async () => {
        await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r4',
            title_query: 'the',
            limit: 0,
        } as any);

        const limits = loadMetadataMatches.mock.calls.map((c) => c[1].limit);
        expect(limits).toEqual([0, 0]);
    });

    it('forwards an unset tags_filter as undefined rather than the payload null', async () => {
        await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r6',
            author_query: 'Dean',
            tags_filter: null,
            limit: 10,
        } as any);

        expect(searchItemIDsByMetadataInLibraries.mock.calls[0][1].tags).toBeUndefined();
    });

    it('searches the stored tag spelling and treats absent alternatives as zero hits', async () => {
        // The Zotero search matches tags case-sensitively, so only the stored
        // spelling finds anything.
        resolveTagsFilter.mockResolvedValue({ tags: ['Economics'], unresolved: [{ input: 'absent', suggestions: [] }] });

        const result = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r6a',
            author_query: 'Dean',
            tags_filter: ['economics', 'absent'],
            limit: 10,
        } as any);

        expect(result.incomplete).toBeUndefined();
        expect(resolveTagsFilter).toHaveBeenCalledWith(['economics', 'absent'], [3, 1]);
        expect(searchItemIDsByMetadataInLibraries.mock.calls[0][1].tags).toEqual(['Economics']);
    });

    it('reports an unusable tags_filter as an error rather than an empty result', async () => {
        // A tag the library doesn't have must not read as "no item carries it".
        resolveTagsFilter.mockResolvedValue({
            tags: [],
            unresolved: [{ input: 'econimics', suggestions: ['Economics'] }],
        });
        vi.mocked(tagsFilterError).mockReturnValue({
            message: 'Tag not found: "econimics" (did you mean "Economics"?).',
            error_code: 'tag_not_found',
        });

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r6b',
            author_query: 'Dean',
            tags_filter: ['econimics'],
            limit: 10,
        } as any);

        expect(res.items).toEqual([]);
        expect(res.error_code).toBe('tag_not_found');
        expect(res.error).toContain('did you mean "Economics"');
        // The search must never run unfiltered after an unusable filter.
        expect(searchItemIDsByMetadataInLibraries).not.toHaveBeenCalled();
    });

    it('returns no results rather than dropping a tags_filter that resolved to nothing', async () => {
        // No error to report (no library in scope yet), but searching without the
        // requested tag would answer a different question.
        resolveTagsFilter.mockResolvedValue({ tags: [], unresolved: [] });

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r6c',
            author_query: 'Dean',
            tags_filter: ['economics'],
            limit: 10,
        } as any);

        expect(res.items).toEqual([]);
        expect(res.error).toBeUndefined();
        expect(searchItemIDsByMetadataInLibraries).not.toHaveBeenCalled();
    });

    it('reports an error when the search failed', async () => {
        searchItemIDsByMetadataInLibraries.mockRejectedValue(new Error('boom'));

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r7',
            author_query: 'Dean',
            limit: 10,
        } as any);

        // A failed search must not read as "this library has nothing".
        expect(res.items).toEqual([]);
        expect(res.error_code).toBe('internal_error');
        expect(res.error).toBeTruthy();
        expect(loadMetadataMatches).not.toHaveBeenCalled();
    });

    it('reports an error when every library failed to load its matches', async () => {
        matchCounts({ 3: 1, 1: 1 });
        loadMetadataMatches.mockRejectedValue(new Error('boom'));

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r7a',
            author_query: 'Dean',
            limit: 10,
        } as any);

        expect(res.items).toEqual([]);
        expect(res.error_code).toBe('internal_error');
    });

    it('returns the libraries that answered when only some failed', async () => {
        matchCounts({ 3: 1, 1: 2 });
        loadMetadataMatches.mockImplementation(async (ids: number[]) => {
            if (ids.some((id) => Math.floor(id / 10000) === 3)) throw new Error('boom');
            return ids.map((id) => searchHit(1, id % 10000));
        });

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r8',
            author_query: 'Dean',
            limit: 10,
        } as any);

        expect(res.error).toBeUndefined();
        expect(res.incomplete).toBe(true);
        expect(res.items.map((i: any) => i.item.library_id)).toEqual([1, 1]);
    });

    it('does not search when no library is searchable', async () => {
        getSearchableLibraryIds.mockReturnValue([]);

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r8a',
            title_query: 'the',
            limit: 10,
        } as any);

        expect(res.items).toEqual([]);
        expect(res.error).toBeUndefined();
        expect(searchItemIDsByMetadataInLibraries).not.toHaveBeenCalled();
    });

    it('reports an unusable libraries_filter as an error rather than an empty result', async () => {
        // A bad library reference must not read as "those libraries hold nothing".
        resolveLibrariesFilter.mockReturnValue({
            libraryIds: [],
            unresolved: ['g999999'],
            excluded: [],
        });
        vi.mocked(librariesFilterError).mockReturnValue({
            message: 'Library not found: "g999999".',
            error_code: 'library_not_found',
        });

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r9',
            title_query: 'the',
            libraries_filter: ['g999999'],
            limit: 10,
        } as any);

        expect(res.items).toEqual([]);
        expect(res.error_code).toBe('library_not_found');
        expect(res.error).toBe('Library not found: "g999999".');
        // The search must never run library-wide after an unusable filter.
        expect(searchItemIDsByMetadataInLibraries).not.toHaveBeenCalled();
    });

    it('searches only the libraries a partially resolvable filter found', async () => {
        resolveLibrariesFilter.mockReturnValue({
            libraryIds: [3, 1],
            unresolved: ['g999999'],
            excluded: [],
        });
        matchCounts({ 3: 1, 1: 2 });

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r10',
            title_query: 'the',
            libraries_filter: ['g3', 'u', 'g999999'],
            limit: 10,
        } as any);

        expect(res.error).toBeUndefined();
        expect(searchItemIDsByMetadataInLibraries.mock.calls[0][0]).toEqual([3, 1]);
        expect(res.items).toHaveLength(3);
        expect(res.incomplete).toBe(true);
    });

    it('keeps the library-scoped search when only one library is searched', async () => {
        // An unscoped search would cost the same and return every library's IDs.
        resolveLibrariesFilter.mockReturnValue({ libraryIds: [1], unresolved: [], excluded: [] });
        searchItemsByMetadata.mockResolvedValue(hits(1, 2));

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r11',
            title_query: 'the',
            libraries_filter: ['u'],
            limit: 10,
        } as any);

        expect(searchItemIDsByMetadataInLibraries).not.toHaveBeenCalled();
        expect(searchItemsByMetadata.mock.calls.map((c) => [c[0], c[1].collection_keys])).toEqual([[1, undefined]]);
        expect(res.items).toHaveLength(2);
    });

    it('keeps loading later libraries so their items can fill a later page', async () => {
        matchCounts({ 3: 9, 1: 30 });

        const res = await handleItemSearchByMetadataRequest({
            type: 'item_search_by_metadata_request',
            request_id: 'r5',
            title_query: 'the',
            limit: 4,
            offset: 8,
        } as any);

        // Positions 8.. span library 3's last hit and then library 1's.
        const libraryIds = res.items.map((i: any) => i.item.library_id);
        expect(libraryIds).toEqual([3, 1, 1, 1]);
    });
});
