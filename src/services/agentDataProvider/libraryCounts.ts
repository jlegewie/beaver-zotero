import type { LibrarySummary } from '@beaver/agent-core/protocol/agentProtocol';
import { logger } from '@beaver/agent-core/platform/logger';
import { libraryRefForLibraryID } from '../../utils/libraryIdentity';
import { getLibraryVersions } from './libraryVersions';
import { tableAttachmentSql } from '../artifacts/tableItemIdentity';

async function countRegularItems(libraryId: number): Promise<number> {
    try {
        const sql = `
            SELECT COUNT(*) as cnt
            FROM items A
            LEFT JOIN itemNotes B USING (itemID)
            LEFT JOIN itemAttachments C USING (itemID)
            LEFT JOIN itemAnnotations D USING (itemID)
            WHERE A.libraryID = ?
            AND B.itemID IS NULL
            AND C.itemID IS NULL
            AND D.itemID IS NULL
            AND A.itemID NOT IN (SELECT itemID FROM deletedItems)
        `;
        let count = 0;
        await Zotero.DB.queryAsync(sql, [libraryId], {
            onRow: (row: any) => {
                count = row.getResultByIndex(0) as number;
            }
        });
        return count;
    } catch (error) {
        logger(
            `getLibrarySummaries: Error counting items for library ${libraryId}: ${error}`,
            2
        );
        return 0;
    }
}

/**
 * Count attachments that sit at the top level of the library rather than under
 * a parent item.
 *
 * Loose files are counted separately from {@link countRegularItems} because a
 * library can consist entirely of them — reporting only regular items would
 * make such a library look empty. Beaver tables are not files of the library
 * and are left out.
 */
async function countStandaloneAttachments(libraryId: number): Promise<number> {
    try {
        const sql = `
            SELECT COUNT(*) as cnt
            FROM items I
            JOIN itemAttachments IA ON I.itemID = IA.itemID
            WHERE I.libraryID = ?
            AND IA.parentItemID IS NULL
            AND NOT ${tableAttachmentSql('IA')}
            AND I.itemID NOT IN (SELECT itemID FROM deletedItems)
        `;
        let count = 0;
        await Zotero.DB.queryAsync(sql, [libraryId], {
            onRow: (row: any) => {
                count = row.getResultByIndex(0) as number;
            }
        });
        return count;
    } catch (error) {
        logger(
            `getLibrarySummaries: Error counting standalone attachments for library ${libraryId}: ${error}`,
            2
        );
        return 0;
    }
}

/**
 * Count every non-trashed note in the library, both standalone notes and notes
 * attached to an item.
 *
 * This is a library-wide total, so unlike the per-collection note count it is
 * not restricted to standalone notes.
 */
async function countNotes(libraryId: number): Promise<number> {
    try {
        const sql = `
            SELECT COUNT(*) as cnt
            FROM items I
            JOIN itemNotes N ON I.itemID = N.itemID
            WHERE I.libraryID = ?
            AND I.itemID NOT IN (SELECT itemID FROM deletedItems)
            AND (
                N.parentItemID IS NULL
                OR N.parentItemID NOT IN (SELECT itemID FROM deletedItems)
            )
        `;
        let count = 0;
        await Zotero.DB.queryAsync(sql, [libraryId], {
            onRow: (row: any) => {
                count = row.getResultByIndex(0) as number;
            }
        });
        return count;
    } catch (error) {
        logger(
            `getLibrarySummaries: Error counting notes for library ${libraryId}: ${error}`,
            2
        );
        return 0;
    }
}

async function countCollections(libraryId: number): Promise<number> {
    try {
        const sql = `
            SELECT COUNT(*) as cnt
            FROM collections
            WHERE libraryID = ?
            AND collectionID NOT IN (SELECT collectionID FROM deletedCollections)
        `;
        let count = 0;
        await Zotero.DB.queryAsync(sql, [libraryId], {
            onRow: (row: any) => {
                count = row.getResultByIndex(0) as number;
            }
        });
        return count;
    } catch (error) {
        logger(
            `getLibrarySummaries: Error counting collections for library ${libraryId}: ${error}`,
            2
        );
        return 0;
    }
}

async function countTags(libraryId: number): Promise<number> {
    try {
        let count = 0;
        await Zotero.DB.queryAsync(`
            SELECT COUNT(DISTINCT IT.tagID)
            FROM itemTags IT JOIN items I ON I.itemID = IT.itemID
            WHERE I.libraryID = ? AND I.itemID NOT IN (SELECT itemID FROM deletedItems)
        `, [libraryId], { onRow: (row: any) => { count = row.getResultByIndex(0); } });
        return count;
    } catch (error) {
        logger(
            `getLibrarySummaries: Error counting tags for library ${libraryId}: ${error}`,
            2
        );
        return 0;
    }
}

async function getLibrarySummary(library: any, includeVersions: boolean): Promise<LibrarySummary | null> {
    try {
        const [itemCount, attachmentCount, noteCount, collectionCount, tagCount, versions] = await Promise.all([
            countRegularItems(library.libraryID),
            countStandaloneAttachments(library.libraryID),
            countNotes(library.libraryID),
            countCollections(library.libraryID),
            countTags(library.libraryID),
            includeVersions ? getLibraryVersions(library.libraryID) : undefined,
        ]);

        return {
            library_id: library.libraryID,
            library_ref: libraryRefForLibraryID(library.libraryID) ?? undefined,
            name: library.name,
            is_group: library.isGroup,
            read_only: !library.editable || !library.filesEditable,
            item_count: itemCount,
            standalone_attachment_count: attachmentCount,
            note_count: noteCount,
            collection_count: collectionCount,
            tag_count: tagCount,
            versions,
        };
    } catch (error) {
        logger(
            `getLibrarySummaries: Error summarizing library ${library?.libraryID}: ${error}`,
            2
        );
        return null;
    }
}

/**
 * Summarize the permitted libraries still present in one local snapshot.
 * A deleted group can linger in the permitted IDs. Only a failure to enumerate
 * or summarize a present library makes the snapshot unknown (undefined).
 *
 * @param includeVersions - Also compute the per-scope cache-freshness markers.
 * Off by default: they exist for a client caching a library between calls
 * (`list_libraries`), and the application-state snapshot this also feeds runs
 * on every message, where they would be two extra aggregate queries per library
 * and an opaque string in the model's context for no one's benefit.
 */
export async function getLibrarySummaries(
    libraryIds: number[],
    includeVersions = false
): Promise<LibrarySummary[] | undefined> {
    if (libraryIds.length === 0) {
        return [];
    }

    try {
        const searchableIds = new Set(libraryIds);
        const libraries = Zotero.Libraries.getAll()
            .filter((lib: any) => searchableIds.has(lib.libraryID));

        const summaries = await Promise.all(
            libraries.map((library: any) => getLibrarySummary(library, includeVersions))
        );
        if (!summaries.every((summary): summary is LibrarySummary => summary !== null)) return undefined;
        return summaries.sort((a, b) => a.library_id - b.library_id);
    } catch (error) {
        logger(`getLibrarySummaries: Error building library summaries: ${error}`, 2);
        return undefined;
    }
}
