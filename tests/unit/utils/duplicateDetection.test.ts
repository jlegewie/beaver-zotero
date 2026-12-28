import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { areItemsDuplicates, deduplicateItems, deduplicateRankedItems } from '../../../src/utils/zoteroUtils';
import { createMockItem } from '../../helpers/factories';
import { MockDBConnection } from '../../mocks/mockDBConnection';

const VALID_ISBN = '978-0-306-40615-7';
const OTHER_ISBN = '0-306-40615-2';

beforeEach(() => {
    vi.stubGlobal('Zotero', { ...Zotero, CreatorTypes: { getPrimaryIDForType: () => 1 } });
});

afterEach(() => vi.unstubAllGlobals());

/** A regular item with the fields duplicate detection reads: a book when it has an ISBN, unless told otherwise. */
function item(opts: {
    id: number;
    libraryID?: number;
    itemTypeID?: number;
    title?: string;
    date?: string;
    doi?: string;
    isbn?: string;
    creators?: Array<{ firstName?: string; lastName?: string; creatorType: string }>;
    itemType?: string;
}) {
    const mock = createMockItem({
        id: opts.id,
        libraryID: opts.libraryID ?? 1,
        itemType: opts.itemType ?? (opts.isbn !== undefined ? 'book' : 'journalArticle'),
        fields: {
            ...(opts.title !== undefined ? { title: opts.title } : {}),
            ...(opts.date !== undefined ? { date: opts.date } : {}),
            ...(opts.doi !== undefined ? { DOI: opts.doi } : {}),
            ...(opts.isbn !== undefined ? { ISBN: opts.isbn } : {}),
        },
        creators: opts.creators?.map(c => ({ ...c, creatorTypeID: c.creatorType === 'author' ? 1 : 2 })) ?? [],
    });
    return Object.assign(mock, { itemTypeID: opts.itemTypeID ?? 2 }) as unknown as Zotero.Item;
}

describe('areItemsDuplicates', () => {
    it('treats the same item as a duplicate of itself', () => {
        const a = item({ id: 1, title: 'Paper' });
        expect(areItemsDuplicates(a, a)).toBe(true);
    });

    it('never matches items of different types', () => {
        const a = item({ id: 1, itemTypeID: 2, title: 'Paper', date: '2020' });
        const b = item({ id: 2, itemTypeID: 7, title: 'Paper', date: '2020' });
        expect(areItemsDuplicates(a, b)).toBe(false);
    });

    describe('identifier rules', () => {
        it('matches on an equal DOI even across publication years', () => {
            const a = item({ id: 1, doi: '10.1/AbC', title: 'One', date: '2022' });
            const b = item({ id: 2, doi: '10.1/abc', title: 'Two', date: '2023' });
            expect(areItemsDuplicates(a, b)).toBe(true);
        });

        it('rejects differing DOIs even when the rest of the metadata agrees', () => {
            const a = item({ id: 1, doi: '10.1/aaa', title: 'Paper', date: '2020' });
            const b = item({ id: 2, doi: '10.1/bbb', title: 'Paper', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(false);
        });

        it('matches on an equal ISBN regardless of hyphenation', () => {
            const a = item({ id: 1, isbn: VALID_ISBN, title: 'One' });
            const b = item({ id: 2, isbn: VALID_ISBN.replace(/-/g, ''), title: 'Two' });
            expect(areItemsDuplicates(a, b)).toBe(true);
        });

        it('does not match parts of one volume by its ISBN', () => {
            const a = item({ id: 1, itemType: 'bookSection', isbn: VALID_ISBN, title: 'One', date: '2020' });
            const b = item({ id: 2, itemType: 'bookSection', isbn: VALID_ISBN, title: 'Two', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(false);
        });

        it('matches parts of one volume by title, but not across volumes', () => {
            const part = (id: number, isbn: string) =>
                item({ id, itemType: 'bookSection', isbn, title: 'Introduction', date: '2020' });
            expect(areItemsDuplicates(part(1, VALID_ISBN), part(2, VALID_ISBN))).toBe(true);
            expect(areItemsDuplicates(part(1, VALID_ISBN), part(2, '978-1-4028-9462-6'))).toBe(false);
        });

        it('rejects differing ISBNs even when the rest of the metadata agrees', () => {
            const a = item({ id: 1, isbn: VALID_ISBN, title: 'Book', date: '2020' });
            const b = item({ id: 2, isbn: OTHER_ISBN, title: 'Book', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(false);
        });

        it('keeps a valid identifier authoritative against unparseable text', () => {
            const a = item({ id: 1, isbn: VALID_ISBN, title: 'Book', date: '2020' });
            const b = item({ id: 2, isbn: 'unknown', title: 'Book', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(false);
        });

        it('falls back to title and year when neither identifier parses', () => {
            const a = item({ id: 1, isbn: 'unknown', title: 'Book', date: '2020' });
            const b = item({ id: 2, isbn: 'n/a', title: 'Book', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(true);
        });

        it('does not treat two unparseable identifiers as a match on their own', () => {
            const a = item({ id: 1, isbn: 'unknown', title: 'One Thing', date: '1990' });
            const b = item({ id: 2, isbn: 'n/a', title: 'Another Thing', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(false);
        });

        it('falls back to title and year when only one item has an identifier', () => {
            const a = item({ id: 1, isbn: VALID_ISBN, title: 'Book', date: '2020' });
            const b = item({ id: 2, title: 'Book', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(true);
        });
    });

    describe('title fallback', () => {
        it('matches on normalized title and the same year', () => {
            const a = item({ id: 1, title: 'Climate Policy', date: '2020' });
            const b = item({ id: 2, title: 'climate  policy!', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(true);
        });

        it('rejects a matching title even one year apart', () => {
            const a = item({ id: 1, title: 'Climate Policy', date: '2019' });
            const b = item({ id: 2, title: 'Climate Policy', date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(false);
        });

        it('matches on title plus a shared creator when the years are unusable', () => {
            const creators = [{ lastName: 'Müller', firstName: 'Anna', creatorType: 'author' }];
            const a = item({ id: 1, title: 'Climate Policy', creators });
            const b = item({ id: 2, title: 'Climate Policy', creators: [{ lastName: 'Muller', firstName: 'A.', creatorType: 'author' }] });
            expect(areItemsDuplicates(a, b)).toBe(true);
        });

        it('never matches items without a title', () => {
            const a = item({ id: 1, date: '2020' });
            const b = item({ id: 2, date: '2020' });
            expect(areItemsDuplicates(a, b)).toBe(false);
        });
    });
});

describe('deduplicateItems', () => {
    const { LINK_MODE_IMPORTED_FILE, LINK_MODE_IMPORTED_URL, LINK_MODE_LINKED_URL } = Zotero.Attachments;
    const PDF = { contentType: 'application/pdf', linkMode: LINK_MODE_IMPORTED_FILE, path: 'storage:paper.pdf' };
    const EPUB = { contentType: 'application/epub+zip', linkMode: LINK_MODE_IMPORTED_FILE, path: 'storage:book.epub' };
    const SNAPSHOT = { contentType: 'text/html', linkMode: LINK_MODE_IMPORTED_URL, path: 'storage:page.html' };
    const PDF_LINK = { contentType: 'application/pdf', linkMode: LINK_MODE_LINKED_URL, path: null };

    let db: MockDBConnection;
    let queryAsync: ReturnType<typeof vi.fn>;
    let originalDB: unknown;

    /** Give a record an attachment. */
    const attach = async (parentId: number, file: { contentType: string; linkMode: number; path: string | null }, trashed = false) => {
        await db.queryAsync(
            `INSERT INTO itemAttachments (parentItemID, linkMode, contentType, path) VALUES (?, ?, ?, ${file.path ? '?' : 'NULL'})`,
            [parentId, file.linkMode, file.contentType, ...(file.path ? [file.path] : [])],
        );
        if (trashed) await db.queryAsync('INSERT INTO deletedItems SELECT MAX(itemID) FROM itemAttachments');
    };
    /** Copies of one work in one library. */
    const copies = (ids: number[], libraryID = 1) => ids.map(id => item({ id, libraryID, doi: '10.1/x', title: 'Paper' }));

    beforeEach(async () => {
        db = new MockDBConnection();
        await db.queryAsync(`CREATE TABLE itemAttachments (itemID INTEGER PRIMARY KEY,
            parentItemID INTEGER, linkMode INTEGER, contentType TEXT, path TEXT)`);
        await db.queryAsync('CREATE TABLE deletedItems (itemID INTEGER PRIMARY KEY)');
        queryAsync = vi.fn(db.queryAsync.bind(db));
        originalDB = (globalThis as any).Zotero.DB;
        (globalThis as any).Zotero.DB = { queryAsync };
    });
    afterEach(async () => {
        (globalThis as any).Zotero.DB = originalDB;
        await db.closeDatabase();
    });

    it('keeps the copy from the preferred library', async () => {
        const group = item({ id: 1, libraryID: 3, doi: '10.1/x', title: 'Paper' });
        const personal = item({ id: 2, libraryID: 1, doi: '10.1/x', title: 'Paper' });
        expect(await deduplicateItems([group, personal], 1)).toEqual([personal]);
    });

    it('keeps the record with a file over one without in the same library', async () => {
        const records = copies([1, 2, 3]);
        await attach(2, SNAPSHOT);
        await attach(3, SNAPSHOT);
        expect(await deduplicateItems(records, 1)).toEqual([records[1]]);
        // The same holds in a library that is not the preferred one.
        const inGroup = copies([5, 6], 3);
        await attach(6, PDF);
        expect(await deduplicateItems(inGroup, 1)).toEqual([inGroup[1]]);
    });

    it('keeps same-year chapters by different authors even with a shared editor', async () => {
        const editorial = (id: number, lastName: string) => item({
            id, itemType: 'bookSection', title: 'Introduction', date: '2020', isbn: VALID_ISBN,
            creators: [{ lastName, creatorType: 'author' }, { lastName: 'Gray', creatorType: 'editor' }],
        });
        const records = [editorial(1, 'Marsh'), editorial(2, 'Marshall')];
        await attach(2, PDF);
        expect(await deduplicateItems(records, 1)).toEqual(records);
    });

    it('does not replace an annual report with a different year’s PDF, even through an undated copy', async () => {
        const report = (id: number, date: string) => item({
            id, date, title: 'Annual Report', creators: [{ lastName: 'Smith', creatorType: 'author' }],
        });
        const current = report(1, '2023');
        const older = report(2, '2022');
        const undated = report(3, '0000-00-00');
        await attach(2, PDF);
        expect(await deduplicateItems([current, older], 1)).toEqual([current, older]);
        expect(await deduplicateItems([undated, current, older], 1)).toEqual([undated, older]);
    });

    it('keeps distinct identifiers separate even when the first result lacks one', async () => {
        const record = (id: number, doi?: string) => item({ id, doi, title: 'Editorial', date: '2020' });
        const records = [record(1), record(2, '10.1/a'), record(3, '10.1/b')];
        await attach(3, PDF);
        expect(await deduplicateItems(records, 1)).toEqual([records[0], records[2]]);
    });

    it.each([['PDF', PDF], ['EPUB', EPUB]])('keeps the record with a %s over one with a snapshot', async (_name, file) => {
        const records = copies([1, 2, 3]);
        await attach(1, SNAPSHOT);
        // The document counts next to a snapshot of the same record too.
        await attach(2, SNAPSHOT);
        await attach(2, file);
        await attach(3, file);
        expect(await deduplicateItems(records, 1)).toEqual([records[1]]);
    });

    it('recognizes a PDF stored with a generic content type', async () => {
        const records = copies([1, 2]);
        await attach(1, SNAPSHOT);
        await attach(2, { ...PDF, contentType: 'application/octet-stream' });
        expect(await deduplicateItems(records, 1)).toEqual([records[1]]);
    });

    it('does not count a web link, a trashed attachment or one without a path as a file', async () => {
        const records = copies([1, 2, 3, 4, 5]);
        await attach(2, PDF_LINK);
        await attach(3, PDF, true);
        await attach(4, { ...PDF, path: null });
        await attach(5, SNAPSHOT);
        expect(await deduplicateItems(records, 1)).toEqual([records[4]]);
    });

    it.each([['bookSection'], ['conferencePaper']])('keeps every %s of a volume, whichever has a file', async (itemType) => {
        const records = [
            item({ id: 1, itemType, isbn: VALID_ISBN, title: 'Redlining', date: '2020' }),
            item({ id: 2, itemType, isbn: VALID_ISBN, title: 'School Finance', date: '2020' }),
        ];
        await attach(2, PDF);
        expect(await deduplicateItems(records, 1)).toEqual(records);
    });

    it('still collapses copies of one book section, keeping the one with a file', async () => {
        const records = [1, 2].map(id =>
            item({ id, itemType: 'bookSection', isbn: VALID_ISBN, title: 'Redlining', date: '2020' }));
        await attach(2, PDF);
        expect(await deduplicateItems(records, 1)).toEqual([records[1]]);
    });

    it('keeps the first record when files do not tell the copies apart', async () => {
        const records = copies([1, 2]);
        expect(await deduplicateItems(records, 1)).toEqual([records[0]]);
        await attach(2, EPUB);
        await attach(1, PDF);
        expect(await deduplicateItems(records, 1)).toEqual([records[0]]);
    });

    it('prefers a personal record without a file over a group record with one', async () => {
        const [group] = copies([1], 3);
        const [personal] = copies([2]);
        await attach(1, PDF);
        expect(await deduplicateItems([group, personal], 1)).toEqual([personal]);
    });

    it('does not let a file decide between two group libraries', async () => {
        const [first] = copies([1], 3);
        const [second] = copies([2], 4);
        await attach(2, PDF);
        expect(await deduplicateItems([first, second], 1)).toEqual([first]);
    });

    it('puts the kept record in the place of the first copy', async () => {
        const [bare, withFile] = copies([1, 3]);
        const other = item({ id: 2, doi: '10.1/y', title: 'Other' });
        await attach(3, PDF);
        expect(await deduplicateItems([bare, other, withFile], 1)).toEqual([withFile, other]);
        expect(await deduplicateRankedItems([bare, other, withFile], 1))
            .toEqual([{ kept: withFile, copies: [bare, withFile] }, { kept: other, copies: [other] }]);
    });

    it('looks up files only for the records that files can decide between', async () => {
        const unique = item({ id: 2, doi: '10.1/unique', title: 'Unique' });
        await deduplicateItems([...copies([1]), unique, ...copies([3]), ...copies([4], 3)], 1);
        expect(queryAsync.mock.calls.map(call => call[1])).toEqual([[1, 3]]);

        queryAsync.mockClear();
        await deduplicateItems([...copies([1]), unique], 1);
        expect(queryAsync).not.toHaveBeenCalled();
    });

    it('leaves distinct items untouched and preserves their order', async () => {
        const a = item({ id: 1, doi: '10.1/a', title: 'A' });
        const b = item({ id: 2, doi: '10.1/b', title: 'B' });
        expect(await deduplicateItems([a, b], 1)).toEqual([a, b]);
    });

    it('does not compare every pair of same-titled items an identifier separates', async () => {
        // The worst case for bucketing is a title thousands of items share
        // ("Editorial" in a large library). None of them pair, so nothing is
        // ever marked processed and every pass sees the whole bucket.
        //
        // Splitting the title bucket by DOI is what makes the common form of
        // that case cheap: a pair that both carry a live DOI is settled by the
        // DOI outright, and equal DOIs are already paired by the DOI bucket, so
        // those pairs never need to be drawn from the title bucket.
        //
        // Only timing can observe this from outside — the result is identical
        // either way — so the two shapes are measured against each other rather
        // than against a wall-clock budget, which keeps the assertion about
        // complexity instead of machine speed. Measured at n=4000: ~30ms
        // separated vs ~255ms unseparated; without the split the two are equal.
        // The cheap shape runs once untimed first (a cold first run carries the
        // JIT warm-up), then each shape is timed twice, alternating, and its
        // fastest run counts: a single run absorbs scheduler noise on a loaded
        // CI runner.
        const size = 4000;
        const once = async (items: Zotero.Item[]): Promise<number> => {
            const startedAt = performance.now();
            const deduplicated = await deduplicateItems(items, 1);
            // Nothing collapses in either shape, so any drop means the
            // partition lost a real match rather than a wasted comparison.
            expect(deduplicated).toHaveLength(items.length);
            return performance.now() - startedAt;
        };

        // Distinct DOIs: the DOI rule settles every pair, so the split applies.
        const separated = Array.from({ length: size }, (_, index) =>
            item({ id: index + 1, doi: `10.1/unique-${index}`, title: 'Editorial', date: String(1000 + index * 3) })
        );
        // No identifiers and years far enough apart to never corroborate: the
        // DOI rule never applies, so this shape keeps the all-pairs cost and
        // calibrates what "quadratic on this machine" means.
        const unseparated = Array.from({ length: size }, (_, index) =>
            item({ id: index + 1, title: 'Editorial', date: String(1000 + index * 3) })
        );

        await once(separated);
        let separatedMs = Infinity;
        let unseparatedMs = Infinity;
        for (let round = 0; round < 2; round++) {
            separatedMs = Math.min(separatedMs, await once(separated));
            unseparatedMs = Math.min(unseparatedMs, await once(unseparated));
        }

        expect(separatedMs * 3).toBeLessThan(unseparatedMs);
    }, 30_000);

    it('matches an exhaustive all-pairs scan on adversarial inputs', async () => {
        // deduplicateItems buckets candidates by id/DOI/ISBN/title instead of
        // comparing every pair, because a broad multi-library search otherwise
        // does tens of millions of comparisons on Zotero's main thread. The
        // bucketing is only sound because every match rule needs an exact hit
        // on one of those keys, so this pins it against the scan it replaces.
        //
        // The fixtures below are picked for the cases where bucketing could
        // plausibly diverge: values that survive on one side and normalize away
        // on the other, pairs that agree on a title but are split by their
        // identifiers, and rows carrying no bucketable key at all.
        const reference = (items: Zotero.Item[], preferredLibraryId: number): Zotero.Item[] => {
            const out: Zotero.Item[] = [];
            const processed = new Set<number>();
            for (let i = 0; i < items.length; i++) {
                if (processed.has(i)) continue;
                let best = items[i];
                for (let j = i + 1; j < items.length; j++) {
                    if (processed.has(j)) continue;
                    if (areItemsDuplicates(items[i], items[j])) {
                        processed.add(j);
                        if (items[j].libraryID === preferredLibraryId && best.libraryID !== preferredLibraryId) {
                            best = items[j];
                        }
                    }
                }
                out.push(best);
            }
            return out;
        };

        const fixtures: Zotero.Item[] = [
            item({ id: 1, libraryID: 3, doi: '10.1/x', title: 'Shared Title', date: '2020' }),
            item({ id: 2, libraryID: 1, doi: '10.1/X', title: 'shared title', date: '2021' }),
            // Same title, differing DOIs — the identifier rule must still split them.
            item({ id: 3, libraryID: 1, doi: '10.1/other', title: 'Shared Title', date: '2020' }),
            // Whitespace-only DOIs normalize away, so these fall back to title.
            item({ id: 4, libraryID: 2, doi: '   ', title: 'Whitespace Doi', date: '2019' }),
            item({ id: 5, libraryID: 1, doi: '  ', title: 'Whitespace Doi', date: '2019' }),
            // One real DOI against one that normalizes away: not a duplicate.
            item({ id: 6, libraryID: 1, doi: '10.1/real', title: 'Whitespace Doi', date: '2019' }),
            item({ id: 7, libraryID: 1, isbn: VALID_ISBN, title: 'Book' }),
            item({ id: 8, libraryID: 3, isbn: VALID_ISBN.replace(/-/g, ''), title: 'Other Book' }),
            item({ id: 9, libraryID: 1, isbn: OTHER_ISBN, title: 'Book' }),
            // Unparseable ISBNs clean to nothing, so the title rule decides.
            item({ id: 10, libraryID: 1, isbn: 'not-an-isbn', title: 'Book', date: '2001' }),
            // No bucketable key at all: no title, no identifiers.
            item({ id: 11, libraryID: 1, date: '2020' }),
            item({ id: 12, libraryID: 1, date: '2020' }),
            // Title match corroborated by a creator rather than a year.
            item({ id: 13, libraryID: 3, title: 'Creator Match', creators: [{ lastName: 'Müller', firstName: 'Anna', creatorType: 'author' }] }),
            item({ id: 14, libraryID: 1, title: 'Creator Match', creators: [{ lastName: 'Muller', firstName: 'A.', creatorType: 'author' }] }),
            // Parts of one volume: only the ones with the same title pair.
            item({ id: 16, libraryID: 3, itemTypeID: 8, itemType: 'bookSection', isbn: VALID_ISBN, title: 'Part One', date: '2020' }),
            item({ id: 17, libraryID: 1, itemTypeID: 8, itemType: 'bookSection', isbn: VALID_ISBN, title: 'Part Two', date: '2020' }),
            item({ id: 18, libraryID: 1, itemTypeID: 8, itemType: 'bookSection', isbn: VALID_ISBN, title: 'Part One', date: '2020' }),
            // Same title, different item type — never a duplicate.
            item({ id: 15, libraryID: 1, itemTypeID: 7, title: 'Shared Title', date: '2020' }),
        ];

        // Order decides which copy survives, so check several orderings rather
        // than only the one the fixtures happen to be written in.
        const orderings: Zotero.Item[][] = [
            fixtures,
            [...fixtures].reverse(),
            [...fixtures].filter((_, i) => i % 2 === 0).concat(fixtures.filter((_, i) => i % 2 === 1)),
        ];

        for (const ordering of orderings) {
            for (const preferred of [1, 3]) {
                expect(await deduplicateItems(ordering, preferred)).toEqual(reference(ordering, preferred));
            }
        }
    });
});
