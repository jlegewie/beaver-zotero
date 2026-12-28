/**
 * The annotation search's SQL, run by a real SQLite engine on Zotero's tables.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockDBConnection } from '../../mocks/mockDBConnection';

const collection = vi.hoisted(() => ({
    id: 5,
    libraryID: 1,
    // Zotero loads a group library's items only once it is opened.
    getChildItems: () => { throw new Error('UnloadedDataException'); },
    getChildCollections: () => [],
    loadDataType: async () => undefined,
}));

vi.mock('../../../src/services/agentDataProvider/utils.ts', () => ({
    checkLibraryExcluded: () => null,
    validateLibraryAccess: () => ({ valid: true, library: { libraryID: 1, name: 'My Library' } }),
    getCollectionByIdOrName: () => ({ collection, libraryID: 1 }),
    getSearchableLibraries: () => [],
    isLibrarySearchable: () => true,
}));
vi.mock('../../../src/utils/zoteroSerializers', () => ({
    formatZoteroCreatorsString: () => '',
    getCreatorsFromItem: () => [],
    getYearFromItem: () => null,
    serializeAnnotation: (annotation: { key: string }) => ({ annotation_id: annotation.key }),
}));

import { handleFindAnnotationsRequest } from '../../../src/services/agentDataProvider/handleFindAnnotationsRequest';

const HIGHLIGHT = 1;
const ATTACHMENT = 10;
const OTHER_ATTACHMENT = 11;

let db: MockDBConnection;
let items: Map<number, Record<string, unknown>>;

async function addAnnotation(id: number, color: string, parent = ATTACHMENT) {
    await db.queryAsync('INSERT INTO items VALUES (?, 1, ?, ?)', [id, '2026-01-01', '2026-01-01']);
    await db.queryAsync('INSERT INTO itemAnnotations (itemID, parentItemID, type, authorName, color, sortIndex) VALUES (?, ?, ?, ?, ?, ?)', [id, parent, HIGHLIGHT, '', color, String(id)]);
    items.set(id, { id, key: `ANN${id}`, libraryID: 1, parentID: parent, annotationType: 'highlight', annotationColor: color, dateModified: '2026-01-01' });
}

const find = async (filters: Record<string, unknown>) => {
    const response = await handleFindAnnotationsRequest({
        event: 'find_annotations_request', request_id: 'r', recursive: true,
        sort_by: 'date_modified', sort_order: 'asc', limit: 50, offset: 0, ...filters,
    } as never);
    expect(response.error).toBeUndefined();
    return response.annotations.map((a) => a.annotation_id).sort();
};

beforeEach(async () => {
    db = new MockDBConnection();
    items = new Map();
    for (const sql of [
        'CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INT, dateAdded TEXT, dateModified TEXT)',
        'CREATE TABLE itemAnnotations (itemID INTEGER PRIMARY KEY, parentItemID INT, type INT, authorName TEXT, color TEXT, sortIndex TEXT, text TEXT, comment TEXT)',
        'CREATE TABLE itemTags (itemID INT, tagID INT)',
        'CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT)',
        'CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INT)',
        'CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)',
        'CREATE TABLE collectionItems (collectionID INT, itemID INT)',
        `INSERT INTO itemAttachments VALUES (${ATTACHMENT}, 20), (${OTHER_ATTACHMENT}, 21)`,
        'INSERT INTO collectionItems VALUES (5, 20)',
    ]) await db.queryAsync(sql);
    for (const [id, parentID] of [[ATTACHMENT, 20], [OTHER_ATTACHMENT, 21]]) items.set(id, { id, key: `ATT${id}`, libraryID: 1, parentID });

    const zotero = (globalThis as any).Zotero;
    zotero.DB = db;
    zotero.Items = {
        getAsync: async (ids: number | number[]) => (Array.isArray(ids) ? ids.map((id) => items.get(id) ?? false) : items.get(ids) ?? false),
        loadDataTypes: async () => undefined,
    };
    zotero.Search = function (this: any) {
        this.addCondition = () => undefined;
        this.search = async () => [...items.values()].filter((item) => item.annotationType).map((item) => item.id);
    };
    zotero.Libraries = { ...zotero.Libraries, get: () => ({ libraryID: 1, name: 'My Library' }) };
});

describe('annotation search SQL', () => {
    describe('Zotero 7', () => {
        beforeEach(() => {
            vi.stubGlobal('Zotero', { ...Zotero, platformMajorVersion: 115, Search: class {
                addCondition() {}
                async search() { return [ATTACHMENT, OTHER_ATTACHMENT]; }
            } });
        });
        afterEach(() => vi.unstubAllGlobals());

        it('matches only the annotation carrying every filter, including within a collection', async () => {
            await addAnnotation(101, '#ff6666');
            await addAnnotation(102, '#ff6666');
            await addAnnotation(103, '#ff6666', OTHER_ATTACHMENT);
            await db.queryAsync("UPDATE itemAnnotations SET text = '50%_off', comment = 'Review'");
            await db.queryAsync("UPDATE itemAnnotations SET text = '5000off' WHERE itemID = 102");
            await db.queryAsync("INSERT INTO tags VALUES (1, 'methods')");
            await db.queryAsync("INSERT INTO itemTags VALUES (102, 1), (103, 1)");
            expect(await find({ text_contains: '50%_off' })).toEqual(['ANN101', 'ANN103']);
            expect(await find({ comment_contains: 'view', tag: 'methods' })).toEqual(['ANN102', 'ANN103']);
            expect(await find({ collection: 'Methods', text_contains: '50%_off', tag: 'methods' })).toEqual([]);
            expect(await find({ collection: 'Methods' })).toEqual(['ANN101', 'ANN102']);
        });

        it('excludes trashed parents, other libraries and stale rows from recent comment matches', async () => {
            for (const id of [101, 102, 103, 104, 105]) await addAnnotation(id, '#ff6666', id === 103 ? OTHER_ATTACHMENT : ATTACHMENT);
            await db.queryAsync("UPDATE itemAnnotations SET comment = 'Review' WHERE itemID <> 105");
            await db.queryAsync("UPDATE items SET dateModified = datetime('now', '-2 days')");
            await db.queryAsync("UPDATE items SET dateModified = datetime('now', '-10 days') WHERE itemID = 102");
            await db.queryAsync('UPDATE items SET libraryID = 2 WHERE itemID = 104');
            await db.queryAsync('INSERT INTO deletedItems VALUES (21)');
            expect(await find({ comment_contains: 'review', modified_in_last: '1 week' })).toEqual(['ANN101']);
        });
    });

    it('matches a color however it was stored', async () => {
        await addAnnotation(101, '#ff6666');
        await addAnnotation(102, '#FF6666');
        await addAnnotation(103, 'ff6666');
        await addAnnotation(104, '#f66');
        await addAnnotation(105, '#2ea8e5');
        await addAnnotation(106, 'not a color');
        expect(await find({ color: 'red' })).toEqual(['ANN101', 'ANN102', 'ANN103', 'ANN104']);
    });

    it('finds a collection\'s annotations without loading the library\'s items', async () => {
        await addAnnotation(101, '#ff6666');
        await addAnnotation(102, '#ff6666', OTHER_ATTACHMENT);
        expect(await find({ collection: 'Methods' })).toEqual(['ANN101']);
    });
});
