import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { MockDBConnection } from '../../mocks/mockDBConnection';
import { getCollectionItemCounts } from '../../../src/services/agentDataProvider/collectionCounts';
import { getSpecialCollectionItemCounts } from '../../../src/services/agentDataProvider/specialCollectionCounts';
import { TABLE_URL_PREFIX } from '../../../src/services/artifacts/tableItemIdentity';

/**
 * Standalone attachment counts against real SQLite: a Beaver table is not a
 * file of the library, so it is not counted; every other loose file is.
 */
describe('standalone attachment counts leave Beaver tables out', () => {
    let db: MockDBConnection;
    const COLLECTION = 10;

    beforeEach(async () => {
        db = new MockDBConnection();
        for (const sql of [
            'CREATE TABLE items (itemID INTEGER PRIMARY KEY, libraryID INT)',
            'CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY, parentItemID INT, linkMode INT, contentType TEXT)',
            'CREATE TABLE itemNotes (itemID INTEGER PRIMARY KEY, parentItemID INT)',
            'CREATE TABLE itemAnnotations (itemID INTEGER PRIMARY KEY, parentItemID INT)',
            'CREATE TABLE fields (fieldID INTEGER PRIMARY KEY, fieldName TEXT)',
            'CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value)',
            'CREATE TABLE itemData (itemID INT, fieldID INT, valueID INT)',
            'CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)',
            'CREATE TABLE collectionItems (collectionID INT, itemID INT)',
            'CREATE TABLE deletedCollections (collectionID INTEGER PRIMARY KEY)',
            'CREATE TABLE publicationsItems (itemID INTEGER PRIMARY KEY)',
            "INSERT INTO fields VALUES (1, 'url')",
        ]) await db.queryAsync(sql);

        let valueID = 0;
        const attachment = async (itemID: number, linkMode: number, contentType: string, url: string | null, filed: boolean) => {
            await db.queryAsync('INSERT INTO items VALUES (?, 1)', [itemID]);
            await db.queryAsync('INSERT INTO itemAttachments VALUES (?, NULL, ?, ?)', [itemID, linkMode, contentType]);
            if (url) {
                valueID += 1;
                await db.queryAsync('INSERT INTO itemDataValues VALUES (?, ?)', [valueID, url]);
                await db.queryAsync('INSERT INTO itemData VALUES (?, 1, ?)', [itemID, valueID]);
            }
            if (filed) await db.queryAsync('INSERT INTO collectionItems VALUES (?, ?)', [COLLECTION, itemID]);
        };
        // Filed in the collection: a PDF, a web snapshot and a table.
        await attachment(1, 0, 'application/pdf', null, true);
        await attachment(2, 1, 'text/html', 'https://example.org/page', true);
        await attachment(3, 1, 'text/html', `${TABLE_URL_PREFIX}one`, true);
        // Unfiled: a PDF and a table.
        await attachment(4, 0, 'application/pdf', null, false);
        await attachment(5, 1, 'text/html', `${TABLE_URL_PREFIX}two`, false);

        (globalThis as any).Zotero.DB = { queryAsync: db.queryAsync.bind(db) };
    });
    afterEach(async () => { await db.closeDatabase(); });

    it('counts a collection\'s loose files but not its tables', async () => {
        const counts = await getCollectionItemCounts([COLLECTION]);

        expect(counts.get(COLLECTION)?.standaloneAttachmentCount).toBe(2);
    });

    it('counts Unfiled Items\' loose files but not its tables', async () => {
        const counts = await getSpecialCollectionItemCounts('unfiled', 1);

        expect(counts?.standaloneAttachmentCount).toBe(1);
    });
});
