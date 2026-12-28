import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

import type { ZoteroSearchCondition } from '@beaver/agent-core/protocol/agentProtocol';
import { addSearchCondition } from '../../../src/services/agentDataProvider/searchConditions';
import { MockDBConnection } from '../../mocks/mockDBConnection';

const LOG_LABEL = 'testHandler';

describe('addSearchCondition: itemType value validation', () => {
    let warnings: string[];
    let addCondition: ReturnType<typeof vi.fn>;

    /** Run one condition through the shared translator. */
    const add = (condition: ZoteroSearchCondition) =>
        addSearchCondition({ addCondition } as any, condition, warnings, LOG_LABEL);

    /** Conditions handed to the search, as [field, operator, value]. */
    const addedConditions = () => addCondition.mock.calls.map(call => call.slice(0, 3));

    /**
     * Swap in a Zotero.ItemTypes member for one case and restore it after.
     * Used to simulate item type data that is not loaded yet.
     */
    const withItemTypesMember = <T>(name: 'getID' | 'getAll', impl: () => never, run: () => T): T => {
        const itemTypes = (globalThis as any).Zotero.ItemTypes;
        const original = itemTypes[name];
        itemTypes[name] = vi.fn(impl);
        try {
            return run();
        } finally {
            itemTypes[name] = original;
        }
    };

    beforeEach(() => {
        vi.clearAllMocks();
        warnings = [];
        addCondition = vi.fn(() => 0);
    });

    it('adds a condition naming an item type that exists', () => {
        const added = add({ field: 'itemType', operator: 'is', value: 'journalArticle' });

        expect(added).toBe(true);
        expect(addedConditions()).toEqual([['itemType', 'is', 'journalArticle']]);
        expect(warnings).toEqual([]);
    });

    it('drops an unknown item type and names the rejected value', () => {
        const added = add({ field: 'itemType', operator: 'is', value: 'article' });

        expect(added).toBe(false);
        expect(addCondition).not.toHaveBeenCalled();
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("field='itemType'");
        expect(warnings[0]).toContain("value='article'");
    });

    it('names real item types in the warning so the model can correct itself', () => {
        add({ field: 'itemType', operator: 'is', value: 'paper' });

        expect(warnings[0]).toContain('journalArticle');
        expect(warnings[0]).toContain('get_metadata');
    });

    it('does not reject an empty itemType value', () => {
        const added = add({ field: 'itemType', operator: 'is', value: '' });

        // An empty "is" becomes the doesNotContain form Zotero needs.
        expect(added).toBe(true);
        expect(addedConditions()).toEqual([['itemType', 'doesNotContain', '']]);
        expect(warnings).toEqual([]);
    });

    it('leaves other fields unvalidated', () => {
        const added = add({ field: 'title', operator: 'contains', value: 'article' });

        expect(added).toBe(true);
        expect(addedConditions()).toEqual([['title', 'contains', 'article']]);
        expect(warnings).toEqual([]);
    });

    it('adds the condition unchanged when the item type lookup throws', () => {
        const added = withItemTypesMember('getID', () => {
            throw new Error('Item type data not yet loaded');
        }, () => add({ field: 'itemType', operator: 'is', value: 'article' }));

        expect(added).toBe(true);
        expect(addedConditions()).toEqual([['itemType', 'is', 'article']]);
        expect(warnings).toEqual([]);
    });

    it('adds the condition unchanged when listing item types throws', () => {
        const added = withItemTypesMember('getAll', () => {
            throw new Error('Item type data not yet loaded');
        }, () => add({ field: 'itemType', operator: 'is', value: 'article' }));

        expect(added).toBe(true);
        expect(addedConditions()).toEqual([['itemType', 'is', 'article']]);
        expect(warnings).toEqual([]);
    });
});

describe('addSearchCondition: collection value validation', () => {
    let warnings: string[];
    let addCondition: ReturnType<typeof vi.fn>;
    const add = (value: string, operator = 'is', libraryID: number | undefined = 1) =>
        addSearchCondition({ addCondition } as any, { field: 'collection', operator, value } as any, warnings, LOG_LABEL, libraryID);

    beforeEach(() => {
        warnings = [];
        addCondition = vi.fn();
        (globalThis as any).Zotero.Beaver = { libraryScopeInitialized: true, searchableLibraryIds: [1] };
        (globalThis as any).Zotero.Libraries.userLibraryID = 1;
        (globalThis as any).Zotero.Collections = {
            getByLibraryAndKey: vi.fn((libraryID: number, key: string) => key === 'ABCD2345'
                ? { id: 77, name: 'Methods', libraryID, key } : false),
            getByLibrary: () => [],
        };
    });

    it.each(['ABCD2345', 'u-ABCD2345', '1-ABCD2345', '1_ABCD2345'])('normalizes %s to a native scoped key', value => {
        expect(add(value)).toBe(true);
        expect(addCondition).toHaveBeenCalledWith('collection', 'is', 'ABCD2345');
        expect(warnings).toEqual([]);
    });

    it.each(['is', 'isNot'])('fails an unresolved %s predicate instead of dropping it', operator => {
        expect(() => add('ZZZZ9999', operator)).toThrow(/Collection not found/);
        expect(addCondition).not.toHaveBeenCalled();
    });

    it('retains a negative operator while normalizing the identity', () => {
        expect(add('u-ABCD2345', 'isNot')).toBe(true);
        expect(addCondition).toHaveBeenCalledWith('collection', 'isNot', 'ABCD2345');
    });

    it('explains a native predicate rejection without losing the original reference', () => {
        addCondition.mockImplementation(() => { throw new Error('Unsupported condition'); });
        expect(() => add('u-ABCD2345', 'isNot')).toThrow(/operator="isNot".*u-ABCD2345.*Unsupported condition.*list_collections.*Do not remove/);
    });

    it('checks the library embedded in a legacy native condition', () => {
        expect(() => add('2_ABCD2345')).toThrow(/different library/);
    });

    it('refuses a missing library, invalid operator, or cold collection cache', () => {
        expect(() => addSearchCondition({ addCondition } as any,
            { field: 'collection', operator: 'is', value: 'ABCD2345' } as any, warnings, LOG_LABEL)).toThrow();
        expect(() => add('ABCD2345', 'contains')).toThrow();
        (globalThis as any).Zotero.Collections.getByLibraryAndKey.mockImplementation(() => { throw new Error('Cold cache'); });
        expect(() => add('ABCD2345')).toThrow('Cold cache');
        expect(addCondition).not.toHaveBeenCalled();
    });
});

describe('addSearchCondition: the value checks wait on the operator', () => {
    let warnings: string[];
    let addCondition: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.clearAllMocks();
        warnings = [];
        addCondition = vi.fn(() => { throw new Error('Invalid operator'); });
    });

    it('reports a refused operator rather than the item type name', () => {
        const added = addSearchCondition(
            { addCondition } as any,
            { field: 'itemType', operator: 'contains', value: 'boook' } as any,
            warnings,
            LOG_LABEL,
        );
        expect(added).toBe(false);
        expect(warnings[0]).toContain("operator='contains'");
        expect(warnings[0]).not.toContain('no item type has that name');
    });
});

describe('addSearchCondition: savedSearch validation', () => {
    let warnings: string[];
    let addCondition: ReturnType<typeof vi.fn>;
    const savedSearches = new Map<string, { deleted?: boolean }>();

    const add = (condition: ZoteroSearchCondition, libraryID: number | undefined = 1) =>
        addSearchCondition({ addCondition } as any, condition, warnings, LOG_LABEL, libraryID);

    beforeEach(() => {
        vi.clearAllMocks();
        warnings = [];
        addCondition = vi.fn(() => 0);
        savedSearches.clear();
        (globalThis as any).Zotero.Searches = {
            getByLibraryAndKey: vi.fn((libraryID: number, key: string) => savedSearches.get(`${libraryID}/${key}`) ?? false),
        };
    });

    it('adds a condition naming a saved search in the searched library', () => {
        savedSearches.set('1/SRCH0001', {});

        expect(add({ field: 'savedSearch', operator: 'is', value: 'SRCH0001' })).toBe(true);
        expect(addCondition).toHaveBeenCalledWith('savedSearch', 'is', 'SRCH0001');
        expect(warnings).toEqual([]);
    });

    it('drops an unknown saved search key and names it', () => {
        expect(add({ field: 'savedSearch', operator: 'is', value: 'MISSING1' })).toBe(false);
        expect(addCondition).not.toHaveBeenCalled();
        expect(warnings[0]).toContain("field='savedSearch'");
        expect(warnings[0]).toContain("value='MISSING1'");
    });

    it('drops a saved search that is in the trash', () => {
        savedSearches.set('1/SRCH0001', { deleted: true });

        expect(add({ field: 'savedSearch', operator: 'isNot', value: 'SRCH0001' })).toBe(false);
        expect(warnings).toHaveLength(1);
    });

    it('accepts Zotero\'s legacy library-prefixed spelling', () => {
        savedSearches.set('1/SRCH0001', {});

        expect(add({ field: 'savedSearch', operator: 'is', value: '1_SRCH0001' })).toBe(true);
    });

    it('lets the condition through when the lookup itself fails', () => {
        (globalThis as any).Zotero.Searches.getByLibraryAndKey = vi.fn(() => { throw new Error('not loaded'); });

        expect(add({ field: 'savedSearch', operator: 'is', value: 'SRCH0001' })).toBe(true);
        expect(warnings).toEqual([]);
    });
});

describe('addSearchCondition: publications library check', () => {
    let warnings: string[];
    let addCondition: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.clearAllMocks();
        warnings = [];
        addCondition = vi.fn(() => 0);
        (globalThis as any).Zotero.Libraries.userLibraryID = 1;
    });

    const add = (libraryID: number | undefined) => addSearchCondition(
        { addCondition } as any,
        { field: 'publications', operator: 'true' } as ZoteroSearchCondition,
        warnings,
        LOG_LABEL,
        libraryID,
    );

    it('adds the condition in the personal library', () => {
        expect(add(1)).toBe(true);
        expect(warnings).toEqual([]);
    });

    it('refuses the condition in a group library instead of matching nothing', () => {
        expect(add(5)).toBe(false);
        expect(addCondition).not.toHaveBeenCalled();
        expect(warnings[0]).toContain('personal library');
    });
});

describe('addSearchCondition: filename', () => {
    const { LINK_MODE_EMBEDDED_IMAGE, LINK_MODE_IMPORTED_FILE, LINK_MODE_LINKED_FILE, LINK_MODE_LINKED_URL } = Zotero.Attachments;
    /** Attachments by item id. Item 100 is a regular item. */
    const ATTACHMENTS: Record<number, { linkMode: number; path: string | null }> = {
        1: { linkMode: LINK_MODE_IMPORTED_FILE, path: 'storage:Smith 2020.pdf' },
        2: { linkMode: LINK_MODE_LINKED_FILE, path: '/Users/me/smith/report.pdf' },
        3: { linkMode: LINK_MODE_LINKED_FILE, path: 'attachments:smith/data_100%.csv' },
        4: { linkMode: LINK_MODE_LINKED_FILE, path: 'C:\\smith\\dataX100Y.csv' },
        5: { linkMode: LINK_MODE_LINKED_URL, path: null },
        6: { linkMode: LINK_MODE_LINKED_URL, path: 'smith.html' },
        7: { linkMode: LINK_MODE_IMPORTED_FILE, path: "storage:what's new? 'draft'.txt" },
        8: { linkMode: LINK_MODE_LINKED_FILE, path: '/smith/notes\\final.txt' },
        9: { linkMode: LINK_MODE_IMPORTED_FILE, path: null },
        10: { linkMode: LINK_MODE_IMPORTED_FILE, path: 'storage:Müller.epub'.normalize('NFC') },
        11: { linkMode: LINK_MODE_LINKED_FILE, path: '/Users/me/Müller.epub'.normalize('NFD') },
        12: { linkMode: LINK_MODE_EMBEDDED_IMAGE, path: 'storage:image.png' },
    };
    const ALL = Object.keys(ATTACHMENTS).map(Number);
    let db: MockDBConnection;
    let warnings: string[];

    /** Ids the condition selects, run the way Zotero builds a `tempTable` condition into its query. */
    const matches = async (operator: string, value: string): Promise<number[]> => {
        const addCondition = vi.fn();
        expect(addSearchCondition({ addCondition } as any, { field: 'filename', operator, value }, warnings, LOG_LABEL)).toBe(true);
        expect(addCondition).toHaveBeenCalledTimes(1);
        const [condition, zoteroOperator, table] = addCondition.mock.calls[0];
        expect([condition, zoteroOperator]).toEqual(['tempTable', 'is']);
        const ids: number[] = [];
        await db.queryAsync(
            `SELECT itemID FROM items WHERE itemID IN (SELECT id FROM ${table}) ORDER BY itemID`,
            [],
            { onRow: (row: any) => ids.push(row.getResultByIndex(0)) },
        );
        return ids;
    };

    beforeEach(async () => {
        warnings = [];
        db = new MockDBConnection();
        await db.queryAsync('CREATE TABLE items (itemID INTEGER PRIMARY KEY)');
        await db.queryAsync('CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, linkMode INT, path TEXT)');
        await db.queryAsync('INSERT INTO items VALUES (100)');
        for (const id of ALL) {
            const { linkMode, path } = ATTACHMENTS[id];
            await db.queryAsync('INSERT INTO items VALUES (?)', [id]);
            await db.queryAsync(
                `INSERT INTO itemAttachments VALUES (?, ?, ${path === null ? 'NULL' : '?'})`,
                path === null ? [id, linkMode] : [id, linkMode, path],
            );
        }
    });
    afterEach(async () => { await db.closeDatabase(); });

    it('matches part of a file name in any letter case', async () => {
        expect(await matches('contains', 'SMITH')).toEqual([1]);
        expect(await matches('contains', '.pdf')).toEqual([1, 2]);
    });

    it('matches a whole file name with its extension', async () => {
        expect(await matches('is', 'smith 2020.PDF')).toEqual([1]);
        expect(await matches('is', 'smith 2020')).toEqual([]);
        expect(await matches('is', 'report.pdf')).toEqual([2]);
    });

    it('does not match the folder of a linked file', async () => {
        expect(await matches('contains', 'users')).toEqual([]);
        expect(await matches('contains', 'smith/')).toEqual([]);
        expect(await matches('is', 'data_100%.csv')).toEqual([3]);
        expect(await matches('is', 'dataX100Y.csv')).toEqual([4]);
        expect(await matches('is', 'notes\\final.txt')).toEqual([8]);
    });

    it('matches accents in composed and decomposed form', async () => {
        for (const form of ['NFC', 'NFD']) {
            expect(await matches('contains', 'müller'.normalize(form))).toEqual([10, 11]);
            expect(await matches('is', 'müller.epub'.normalize(form))).toEqual([10, 11]);
            expect(await matches('isNot', 'müller.epub'.normalize(form))).toEqual(ALL.filter(id => id !== 10 && id !== 11));
        }
    });

    it('does not match images embedded in notes', async () => {
        expect(await matches('contains', 'image')).toEqual([]);
    });

    it('takes % and _ literally', async () => {
        expect(await matches('contains', 'a_100%')).toEqual([3]);
        expect(await matches('is', 'data_100_.csv')).toEqual([]);
        expect(await matches('contains', '%')).toEqual([3]);
    });

    it('takes quotes and question marks literally', async () => {
        expect(await matches('contains', "what's new? 'd")).toEqual([7]);
        expect(await matches('contains', "') OR 1=1 --")).toEqual([]);
    });

    it('negates among attachments only, including those without a file', async () => {
        expect(await matches('doesNotContain', '.pdf')).toEqual(ALL.filter(id => ![1, 2].includes(id)));
        expect(await matches('isNot', 'report.pdf')).toEqual(ALL.filter(id => id !== 2));
    });

    it('throws instead of dropping a condition it cannot apply', () => {
        const addCondition = vi.fn();
        for (const condition of [
            { field: 'filename', operator: 'beginsWith', value: 'smith' },
            { field: 'filename', operator: 'is', value: '' },
            { field: 'filename', operator: 'contains', value: null },
        ]) {
            expect(() => addSearchCondition({ addCondition } as any, condition, warnings, LOG_LABEL))
                .toThrow('Invalid filename condition');
        }
        expect(addCondition).not.toHaveBeenCalled();
    });
});
