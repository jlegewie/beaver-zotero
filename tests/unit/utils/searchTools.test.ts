import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    loadMetadataMatches,
    searchItemIDsByMetadataInLibraries,
    searchItemsByMetadata,
} from "../../../react/utils/searchTools";

type Condition = [condition: string, operator: string, value?: string];

describe("searchItemsByMetadata", () => {
    const executedSearches: Array<{ conditions: Condition[] }> = [];
    const resultsByTag: Record<string, number[]> = {
        policing: [7, 3],
        education: [9, 3, 1],
    };
    const resultsByCollection: Record<string, number[]> = {
        AAAAAAAA: [7, 3],
        BBBBBBBB: [9, 3],
    };
    const itemsByID = new Map([1, 3, 7, 9].map((id) => [id, { id }] as const));

    beforeEach(() => {
        executedSearches.length = 0;

        class MockSearch {
            conditions: Condition[] = [];

            addCondition(condition: string, operator: string, value?: string) {
                this.conditions.push([condition, operator, value]);
            }

            clone(): MockSearch {
                const cloned = new MockSearch();
                cloned.conditions = this.conditions.slice();
                return cloned;
            }

            async search(): Promise<number[]> {
                executedSearches.push(this);
                const collectionKey = this.conditions.find(
                    ([condition]) => condition === "collection",
                )?.[2];
                if (collectionKey) return resultsByCollection[collectionKey] ?? [];
                const tag = this.conditions.find(
                    ([condition]) => condition === "tag",
                )?.[2];
                return tag ? (resultsByTag[tag] ?? []) : [];
            }
        }

        (globalThis as any).Zotero.Search = MockSearch;
        (globalThis as any).Zotero.Items = {
            getAsync: vi.fn(async (ids: number[]) =>
                ids.map((id) => itemsByID.get(id)),
            ),
            loadDataTypes: vi.fn(async () => undefined),
        };
    });

    it('requires every title and creator term but allows different coauthors to match', async () => {
        const items = await searchItemsByMetadata(4, {
            title_terms: ['trial', 'maple'],
            creator_terms: ['Ames', 'Lee'],
            tags: ['policing'],
        });
        const conditions = executedSearches[0].conditions;
        expect(conditions.filter(([name]) => name === 'title' || name === 'creator')).toEqual([
            ['title', 'contains', 'trial'],
            ['title', 'contains', 'maple'],
            ['creator', 'contains', 'Ames'],
            ['creator', 'contains', 'Lee'],
        ]);
        expect(conditions).not.toContainEqual(['joinMode', 'any', undefined]);
        expect(items.map(item => item.id)).toEqual([3, 7]);
    });

    it("ORs tags using separate library-scoped AND searches before sorting and limiting", async () => {
        const items = await searchItemsByMetadata(4, {
            title_query: "schools",
            tags: ["policing", "education"],
            limit: 3,
        });

        expect(executedSearches).toHaveLength(2);
        expect(executedSearches.map((search) => search.conditions)).toEqual([
            [
                ["libraryID", "is", "4"],
                ["title", "contains", "schools"],
                ["itemType", "isNot", "attachment"],
                ["itemType", "isNot", "note"],
                ["itemType", "isNot", "annotation"],
                ["tag", "is", "policing"],
            ],
            [
                ["libraryID", "is", "4"],
                ["title", "contains", "schools"],
                ["itemType", "isNot", "attachment"],
                ["itemType", "isNot", "note"],
                ["itemType", "isNot", "annotation"],
                ["tag", "is", "education"],
            ],
        ]);
        expect(
            executedSearches.flatMap((search) => search.conditions),
        ).not.toContainEqual(["joinMode", "any", undefined]);
        expect((globalThis as any).Zotero.Items.getAsync).toHaveBeenCalledWith([
            1, 3, 7,
        ]);
        expect(items).toEqual([{ id: 1 }, { id: 3 }, { id: 7 }]);
    });

    it.each([
        ['Hepatitis C', 'Hepatitis Care with vitamin C', 'Hepatitis C: care'],
        ['Hepatitis C', 'Hépatitis Care', 'Hépatitis C'],
        ['Y chromosome', 'Study chromosome', 'The Y chromosome'],
        ['Vitamin A', 'Vitamin Absorption', 'Vitamin A in adults'],
        ['Plan B', 'Plan Beta', 'Plan B’s cost'],
        ['ビタミン C', 'ビタミン Care', 'ビタミン Cの効果'],
        ['C 型肝炎', 'AC 型肝炎', '慢性C 型肝炎'],
        ['TGF-β', 'TGF-βeta', 'TGF-β response'],
        ['e-learning', 'online-learning', 'Using e-learning'],
        ['(test) C', '(test) Care', '(test) C'],
        ['Atlas Volume II', 'Atlas Volume III, Part II', 'Atlas Volume Ⅱ'],
        ['ii trial', 'III trial', 'II trial'],
        ['Series B1', 'Series B12', 'Series Ｂ１'],
        ['２B study', '12B study', '2B study'],
        ['Volume ６', 'Volume ６１', 'Volume 6'],
        ['emissions of CO2', 'emissions of CO<sub>20</sub>', 'emissions of CO<sub>2</sub>'],
        ['微积分II', '微积分III', '微积分II入門'],
        ['卷6', '卷60', '卷６上'],
        ['19感染', '119感染', 'COVID19感染2020年'],
    ])('checks the boundaries of %s before limiting results', async (query, other, target) => {
        const fixtures = [other, target].map((title, id) => ({ id, getField: () => title }));
        vi.mocked(Zotero.Items.getAsync).mockResolvedValue(fixtures as any);
        expect(await loadMetadataMatches([0, 1], { title_query: query, limit: 1 })).toEqual([fixtures[1]]);
    });

    it.each([
        ['E. coli infection', 'SE. coli infection', '<i>E. coli</i> infection in calves'],
        ['T-cell exhaustion', 'CT-cell exhaustion', 'Study of T‑cell exhaustion'],
        ['Vitamin A', 'Vitamin Absorption', 'Vitamin A in adults'],
        ['Y chromosome', 'Study chromosome', 'The Y chromosome'],
        ['ビタミン C', 'ビタミン Care', 'ビタミン C と健康'],
        ['ビタミン C', 'ビタミン Care', 'ビタミン Cの効果'],
        ['维生素 C', '维生素 Care', '维生素 C对健康的影响'],
        ['비타민 C', '비타민 Cα', '비타민 C의 효과'],
        ['C 型肝炎', 'AC 型肝炎', '慢性C 型肝炎'],
        ['วิตามิน C', 'วิตามิน Care', 'วิตามิน C และสุขภาพ'],
        ['วิตามิน C', 'วิตามิน Care', 'วิตามิน Cและสุขภาพ'],
        ['विटामिन C', 'विटामिन Care', 'विटामिन C का प्रभाव'],
    ])('keeps normalized Zotero matches for %s while rejecting embedded letters', async (query, other, title) => {
        const normalizeForSearch = (value: string) => value.toLowerCase().replace(/<\/?i>/g, '').replace(/‑/g, '-');
        vi.stubGlobal('Zotero', { ...Zotero, Utilities: { ...Zotero.Utilities, Internal: { normalizeForSearch } } });
        try {
            const fixtures = [other, title].map(value => ({ getField: () => value }));
            vi.mocked(Zotero.Items.getAsync).mockResolvedValue(fixtures as any);
            expect(await loadMetadataMatches([1, 2], { title_query: query })).toEqual([fixtures[1]]);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it.each([
        [['Volume', '2'], 'Handbook Volume 12', 'Handbook Volume 2'],
        [['C', '6'], 'Care 6', '6: <i>C</i>'],
        [['C', '6'], 'C 16', '6: Cの効果'],
        [['D'], 'Vitamin 3D', 'Vitamin D3'],
        [['S'], 'The trader’s handbook', 'The trader’s handbook, Part S'],
        [['L'], "L'art", "L'art, Part L"],
        [['Volume', 'II'], 'Volume III', 'Volume Ⅱ'],
        [['xiv'], 'XIVe', 'XIVa'],
        [['B1'], 'B12', 'Ｂ１'],
        [['Ｂ１'], 'B１２', 'B₁'],
        [['6'], '第６０巻', '第６巻'],
        [['C'], 'ビタミン３Ｃ', 'ビタミンＣ３'],
        [['H1N1'], 'H1N12', 'H1N1'],
        [['2B'], '12B', '2B'],
        [['CO2'], 'CO<sub>20</sub>', 'CO<sub>2</sub>'],
        [['B1'], 'B<sup>12</sup>', 'B<span class="nocase">1</span>'],
        [['微积分II'], '微积分III', '微积分II入門'],
        [['卷6'], '卷60', '卷６上'],
        [['19感染'], '119感染', 'COVID19感染2020年'],
    ] as const)('checks whole labels in %j before limiting candidates', async (terms, other, target) => {
        const fixtures = [other, target].map(title => ({ getField: () => title }));
        vi.mocked(Zotero.Items.getAsync).mockResolvedValue(fixtures as any);
        expect(await loadMetadataMatches([0, 1], { title_terms: [...terms], limit: 1 })).toEqual([fixtures[1]]);
    });

    it.each([
        ['p53 mutations', 'TP53 mutations in carcinoma'],
        ['A1c targets', 'HbA1c targets'],
        ['CO2 emissions', 'XCO<sub>2</sub> emissions'],
        ['Ｂ１ study', 'AB1 study'],
        ['COVID19感染', 'ACOVID19感染'],
        ['CD', 'CD8 T cells'],
    ])('keeps Zotero matches for %s inside longer words', async (query, title) => {
        const fixture = { getField: () => title };
        vi.mocked(Zotero.Items.getAsync).mockResolvedValue([fixture] as any);
        expect(await loadMetadataMatches([1], { title_query: query })).toEqual([fixture]);
        expect(await loadMetadataMatches([1], { title_terms: query.split(' ') })).toEqual([fixture]);
    });

    it('checks the mapped title of a statute', async () => {
        const statute = { getField: (field: string, _: boolean, base: boolean) =>
            field === 'title' && base ? 'Education Amendments, Title X' : '' };
        vi.mocked(Zotero.Items.getAsync).mockResolvedValue([statute] as any);
        expect(await loadMetadataMatches([1], { title_query: 'Title X' })).toEqual([statute]);
    });

    it.each(['a', 'y', '学', 'mix', 'civil', 'trial'])('leaves ordinary substring hits for %s alone', async query => {
        const fixture = { id: 1 };
        vi.mocked(Zotero.Items.getAsync).mockResolvedValue([fixture] as any);
        expect(await loadMetadataMatches([1], { title_query: query })).toEqual([fixture]);
        expect(await loadMetadataMatches([1], { title_terms: [query] })).toEqual([fixture]);
    });

    it('loads another batch when early substring hits are all false positives', async () => {
        const ids = Array.from({ length: 600 }, (_, i) => i);
        vi.mocked(Zotero.Items.getAsync).mockImplementation(async batch =>
            batch.map(id => ({ id, getField: () => id === 230 ? 'Hepatitis C' : 'Hepatitis Care' })) as any);
        const items = await loadMetadataMatches(ids, { title_query: 'Hepatitis C', limit: 1 });
        expect(items.map(item => item.id)).toEqual([230]);
        expect(Zotero.Items.getAsync).toHaveBeenCalledTimes(2);
    });

    it('filters years and full creator names before applying the result limit', async () => {
        const fixtures = [
            { id: 1, date: '2016', firstName: 'Joscha', lastName: 'Legewie' },
            { id: 3, date: '', firstName: 'Joscha', lastName: 'Legewie' },
            { id: 9, date: '2015-00-00', firstName: 'Joscha', lastName: 'Legewie' },
        ].map(({ date, firstName, lastName, ...item }) => ({ ...item, getField: () => date, getCreators: () => [{ firstName, lastName }] }));
        vi.mocked(Zotero.Items.getAsync).mockImplementation(async () => fixtures as any);
        const items = await searchItemsByMetadata(4, { tags: ['education'], author_query: 'Joscha Legewie', year_max: 2015, limit: 1 });
        expect(items.map(item => item.id)).toEqual([9]);
    });

    it("unions one recursive search per collection key", async () => {
        const items = await searchItemsByMetadata(4, {
            title_query: "schools",
            collection_keys: ["AAAAAAAA", "BBBBBBBB"],
        });

        expect(executedSearches).toHaveLength(2);
        expect(executedSearches.map((search) => search.conditions)).toEqual([
            [
                ["libraryID", "is", "4"],
                ["title", "contains", "schools"],
                ["itemType", "isNot", "attachment"],
                ["itemType", "isNot", "note"],
                ["itemType", "isNot", "annotation"],
                ["collection", "is", "AAAAAAAA"],
                ["recursive", "true", undefined],
            ],
            [
                ["libraryID", "is", "4"],
                ["title", "contains", "schools"],
                ["itemType", "isNot", "attachment"],
                ["itemType", "isNot", "note"],
                ["itemType", "isNot", "annotation"],
                ["collection", "is", "BBBBBBBB"],
                ["recursive", "true", undefined],
            ],
        ]);
        // Union of both collections, ascending — not just the first key's hits.
        expect(items).toEqual([{ id: 3 }, { id: 7 }, { id: 9 }]);
    });

    it("does not repeat a search for duplicate tag values", async () => {
        await searchItemsByMetadata(4, {
            tags: ["policing", "policing"],
        });

        expect(executedSearches).toHaveLength(1);
    });

    it("treats a null tags value as no tag filter", async () => {
        // Callers forward `tags` straight from a request payload, where an unset
        // optional field arrives as an explicit null.
        await searchItemsByMetadata(4, {
            collection_keys: ["AAAAAAAA"],
            tags: null,
        });

        expect(executedSearches).toHaveLength(1);
        expect(executedSearches[0].conditions).not.toContainEqual([
            "tag",
            "is",
            expect.anything(),
        ]);
    });
});

describe("searchItemIDsByMetadataInLibraries", () => {
    const executedSearches: Array<{ conditions: Condition[] }> = [];

    beforeEach(() => {
        executedSearches.length = 0;

        class MockSearch {
            conditions: Condition[] = [];

            addCondition(condition: string, operator: string, value?: string) {
                this.conditions.push([condition, operator, value]);
            }

            clone(): MockSearch {
                // Zotero's clone() throws for a search without a library.
                throw new Error("libraryID not provided");
            }

            async search(): Promise<number[]> {
                executedSearches.push(this);
                const tag = this.conditions.find(([condition]) => condition === "tag")?.[2];
                if (tag === "policing") return [10, 4];
                if (tag === "education") return [7, 4, 1];
                return [9, 404, 5, 3, 1, 4];
            }
        }

        (globalThis as any).Zotero.Search = MockSearch;
        (globalThis as any).Zotero.Items = {
            // Item n lives in library n % 3; 404 is unknown to Zotero.
            getLibraryAndKeyFromID: vi.fn((id: number) =>
                id === 404 ? false : { libraryID: id % 3, key: `K${id}` }),
        };
    });

    it("runs one search without a library condition and splits its matches by library", async () => {
        const idsByLibrary = await searchItemIDsByMetadataInLibraries([1, 2], {
            title_query: "schools",
        });

        expect(executedSearches).toHaveLength(1);
        expect(executedSearches[0].conditions).toEqual([
            ["title", "contains", "schools"],
            ["itemType", "isNot", "attachment"],
            ["itemType", "isNot", "note"],
            ["itemType", "isNot", "annotation"],
        ]);
        // Ascending per library; library 0's item 9 and 3 and the unknown 404
        // are not requested.
        expect(idsByLibrary).toEqual(new Map([
            [1, [1, 4]],
            [2, [5]],
        ]));
    });

    it("ORs tags with one search per tag across all libraries", async () => {
        const idsByLibrary = await searchItemIDsByMetadataInLibraries([1], {
            tags: ["policing", "education", "policing"],
        });

        expect(executedSearches.map((search) => search.conditions.at(-1))).toEqual([
            ["tag", "is", "policing"],
            ["tag", "is", "education"],
        ]);
        expect(idsByLibrary).toEqual(new Map([[1, [1, 4, 7, 10]]]));
    });
});
