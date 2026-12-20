import { withTimeout } from '../itemImport/zoteroApis';
import { LIBRARY_DAILY_LIMIT } from './library/types';
import { accessIssue, discover, paperTypes, type Discovery, type Paper } from './selection';
import { selectedItems } from './selectionInput';

// A full page fits a fresh allowance even if no free copies are found.
const pageSize = LIBRARY_DAILY_LIMIT;
const batchSize = 50;
const scanLimit = 1000;
interface Cursor { added: string; id: number }
export type PageChange = Cursor | 'newer' | 'toggleHistory';

export interface LibraryPage {
    previous: boolean;
    newer: boolean;
    older?: Cursor;
    omitted: number;
    hasHistory?: boolean;
    downloading?: boolean;
    historyUnavailable?: boolean;
    incomplete?: boolean;
    error?: string;
}

/** Continue toward older papers first. At the end, keep the other review choices reachable. */
export function nextReview(page: LibraryPage, partial: boolean): PageChange | undefined {
    if (page.older) return page.older;
    if (page.previous) return 'toggleHistory';
    if (partial) return;
    if (page.newer) return 'newer';
    if (page.omitted) return 'toggleHistory';
}

/** Restrict the input, leaving DOI and document classification to the selection check. */
async function readIds(libraryId: number, before?: Cursor) {
    const types = paperTypes.map(type => Zotero.ItemTypes.getID(type)).filter((id): id is number => !!id);
    const params: (number | string)[] = [libraryId, ...types];
    if (before) params.push(before.added, before.id);
    const rows: Cursor[] = [];
    await Zotero.DB.queryAsync(`SELECT itemID, dateAdded FROM items
        WHERE libraryID = ? AND itemTypeID IN (${types.map(() => '?').join(',')})
        AND itemID NOT IN (SELECT itemID FROM deletedItems)
        ${before ? 'AND (dateAdded, itemID) < (?, ?)' : ''}
        ORDER BY dateAdded DESC, itemID DESC LIMIT ?`, [...params, scanLimit + 1], {
        onRow: (row: any) => rows.push({ id: row.getResultByIndex(0), added: row.getResultByIndex(1) }),
    });
    return rows;
}

/** Keep a place in each list only for the lifetime of this review. */
export class LibraryDiscovery {
    readonly intent = 'batch';
    readonly label = 'My Library · Recently added first';
    readonly choices = new Map<string, boolean>();
    private previous = false;
    private readonly main: Cursor[] = [];
    private readonly history: Cursor[] = [];

    private get boundaries() {
        return this.previous ? this.history : this.main;
    }

    change(action: PageChange) {
        if (action === 'toggleHistory') this.previous = !this.previous;
        else if (action === 'newer') this.boundaries.pop();
        else this.boundaries.push(action);
    }

    async load(generation: number | undefined, signal: AbortSignal,
        defaults: (papers: Paper[]) => Promise<boolean>): Promise<Discovery> {
        const page: LibraryPage = { previous: this.previous, newer: !!this.boundaries.length, omitted: 0 };
        const found: Discovery = { papers: [], skipped: new Map(), skippedItems: [], canRetry: false, page };
        const fail = (error: string): Discovery => ({
            ...found, papers: [], page: { previous: page.previous, newer: page.newer, omitted: 0, error },
        });
        try {
            const libraryId = Zotero.Libraries.userLibraryID;
            const issue = () => accessIssue(libraryId, generation);
            const denied = issue();
            if (denied) return fail(denied);
            const before = this.boundaries.at(-1);
            const rows = await withTimeout(readIds(libraryId, before), 15_000, 'Library');
            if (signal.aborted || issue()) return fail('Library access changed');
            const end = Math.min(scanLimit, rows.length);
            if (rows.length > end) page.older = rows[end - 1];
            batches: for (let i = 0; i < end; i += batchSize) {
                const batch = rows.slice(i, Math.min(i + batchSize, end));
                const items = await withTimeout(Zotero.Items.getAsync(batch.map(row => row.id)), 15_000, 'Papers');
                if (signal.aborted || issue()) return fail('Library access changed');
                const checked = await discover(selectedItems(items), generation, signal);
                if (signal.aborted || issue()) return fail('Library access changed');
                if (checked.canRetry || items.length !== batch.length) page.incomplete = true;
                if (checked.skipped.has('Download in progress')) page.downloading = true;
                if (!await defaults(checked.papers)) page.historyUnavailable = true;
                if (signal.aborted || issue()) return fail('Library access changed');
                // getAsync can return cached items first. Page in query order, even for tied dates.
                const keys = new Map(items.map(item => [item.id, item.key]));
                const papers = new Map(checked.papers.map(paper => [paper.itemKey, paper]));
                for (const [index, row] of batch.entries()) {
                    const paper = papers.get(keys.get(row.id) ?? '');
                    if (!paper) continue;
                    const setAside = paper.review?.checked === false;
                    if (setAside !== page.previous) {
                        if (setAside) page.omitted++;
                        continue;
                    }
                    found.papers.push(paper);
                    if (found.papers.length === pageSize) {
                        if (i + index + 1 < rows.length) page.older = row;
                        break batches;
                    }
                }
            }
            if (!page.previous && !page.omitted && (page.older || page.newer) && generation !== undefined) {
                page.hasHistory = await Zotero.Beaver.db?.pdfHistory?.hasHistory(libraryId, generation).catch(() => false);
                if (signal.aborted || issue()) return fail('Library access changed');
            }
            return found;
        } catch {
            return fail('Could not check My Library');
        }
    }
}
