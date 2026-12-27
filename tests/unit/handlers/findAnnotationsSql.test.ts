/**
 * The annotation search's SQL, run by a real SQLite engine on Zotero's tables.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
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
    await db.queryAsync('INSERT INTO itemAnnotations VALUES (?, ?, ?, ?, ?, ?)', [id, parent, HIGHLIGHT, '', color, String(id)]);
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
        'CREATE TABLE itemAnnotations (itemID INTEGER PRIMARY KEY, parentItemID INT, type INT, authorName TEXT, color TEXT, sortIndex TEXT)',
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
