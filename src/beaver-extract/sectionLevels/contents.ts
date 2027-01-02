/**
 * The printed contents page, read from the text lines of the first pages and
 * matched to the headings. It says which texts are headings and, by indent,
 * style and number, how deep they are.
 *
 * - Lines on one baseline form a row. A row that ends in a page number (or
 *   starts with one, in lists that print it first) is a contents row; a row
 *   without a number joins the row below it (a title over two lines).
 * - A page belongs to the contents if enough of its rows have a number and the
 *   numbers rise; a contents goes on over consecutive pages.
 * - A row's heading stands after the contents and has the same text; where
 *   several do, the one on the page its number points to.
 * - The contents is `reliable` if enough rows match headings, in order.
 */

import type { Entry } from "./entries";
import { parseNumbering, romanValue } from "./numbering";
import { count, int, length, maxBy, pattern, round, roundTo, slice, squeeze, strip, stripChars } from "./python";
import { Comparable, normalize, same } from "./text";

/** A text line of a page. */
export interface FrontLine {
    text: string;
    bbox: readonly number[];
    size: number;
    bold: boolean;
}

export interface ContentsRow {
    title: string;
    /** Page number as printed; a roman one is negative. */
    printed: number;
    page: number;
    left: number;
    size: number;
    bold: boolean;
    /** Rank of the row's look, from 1. */
    depth: number;
    /** Its heading. */
    entry: number | null;
}

export interface Contents {
    rows: ContentsRow[];
    pages: number[];
    /** Page index minus printed number. */
    shift: number | null;
    matched: number;
    reliable: boolean;
}

/** The pages searched: this many or this share of the document, whichever is more, up to a limit. */
const FRONT_PAGES = 30;
const FRONT_SHARE = 0.15;
const MAX_FRONT_PAGES = 60;
/** A page of the contents has this many rows with a number, and this share of its rows. */
const MIN_ROWS = 4;
const MIN_ROWS_AFTER_FIRST = 2;
const ROW_SHARE = 0.25;
/** Share of the steps between page numbers that go up. */
const RISING = 0.85;
/** Reliable: this many matched rows, this share of the rows and of the steps in order. */
const MIN_MATCHED = 4;
const MATCH_SHARE = 0.4;
const ORDER_SHARE = 0.9;
/** With many matches a smaller share is enough: the headings may miss a whole kind. */
const MANY_MATCHED = 10;
const MANY_SHARE = 0.2;
/** Left edges that differ on more than this share of the rows say that the rows are centered. */
const CENTERED_SHARE = 0.5;
/** A heading may stand this many pages from where its number points. */
const PAGE_SLACK = 3;
/** Rows of a title closer than this share of the type size belong together. */
const ROW_GAP = 0.6;
const MAX_TITLE = 200;

const NUMBER = "\\d{1,4}|[ivxlc]{1,7}";
const ROW = pattern(`^(.*?\\S)[\\s.·•…_\\-–—]*?[\\s.·•…]+(${NUMBER})\\s*$`, "i");
/** What every `ROW` ends in; most lines fail it at once. */
const ROW_END = pattern(`[\\s.·•…](?:${NUMBER})$`, "i");
const LONE_NUMBER = pattern(`^(?:${NUMBER})$`, "i");

/** How many of a document's first pages are searched for the contents. */
export const frontPageCount = (pageCount: number): number =>
    Math.min(pageCount, Math.max(FRONT_PAGES, Math.floor(FRONT_SHARE * pageCount)), MAX_FRONT_PAGES);

const printedNumber = (text: string): number | null => {
    if (/^\p{Nd}+$/u.test(text)) return int(text);
    const roman = romanValue(text);
    return roman === null ? null : -roman;
};

/** Lines side by side, from top to bottom: a title, its leaders and its number may be apart. */
function baselines(lines: readonly FrontLine[]): FrontLine[][] {
    const middle = (line: FrontLine) => (line.bbox[1] + line.bbox[3]) / 2;
    const out: FrontLine[][] = [];
    for (const line of [...lines].sort((a, b) => middle(a) - middle(b) || a.bbox[0] - b.bbox[0])) {
        const y = middle(line);
        const row = out[out.length - 1];
        if (row && row[0].bbox[1] <= y && y <= row[0].bbox[3]) row.push(line);
        else out.push([line]);
    }
    return out.map((row) => (row.length > 1 ? row.sort((a, b) => a.bbox[0] - b.bbox[0]) : row));
}

/** Title and printed page number of a row, the number after the title or before it. */
function numberedRow(texts: readonly string[], leading: boolean): { title: string; printed: number } | null {
    let title: string;
    let number: string;
    if (leading) {
        if (texts.length < 2 || !LONE_NUMBER.test(texts[0])) return null;
        title = texts.slice(1).join(" ");
        number = texts[0];
    } else {
        const text = texts.join(" ");
        const found = ROW_END.test(text) ? ROW.exec(text) : null;
        if (!found) return null;
        [, title, number] = found;
    }
    const printed = printedNumber(number);
    title = stripChars(title, " .·•…");
    return printed !== null && normalize(title) !== "" ? { title, printed } : null;
}

interface PageRow {
    lines: FrontLine[];
    texts: string[];
}

function contentsRows(page: readonly PageRow[], pageIndex: number, leading: boolean): ContentsRow[] {
    const rows: ContentsRow[] = [];
    /** A row without a number that may go on below: its text, first and last line. */
    let held: { text: string; first: FrontLine; last: FrontLine } | null = null;
    for (const { lines, texts } of page) {
        let first = leading && lines.length > 1 && LONE_NUMBER.test(strip(lines[0].text)) ? lines[1] : lines[0];
        const near: boolean = held !== null && first.bbox[1] - held.last.bbox[3] < ROW_GAP * first.size;
        const found = numberedRow(texts, leading);
        if (!found) {
            const text = texts.join(" ");
            held = held && near && length(held.text) < MAX_TITLE
                ? { text: `${held.text} ${text}`, first: held.first, last: first }
                : { text, first, last: first };
            continue;
        }
        let { title } = found;
        if (held && near && parseNumbering(title) === null && held.first.size === first.size) {
            title = `${held.text} ${title}`;
            first = held.first;
        }
        held = null;
        rows.push({
            title, printed: found.printed, page: pageIndex, left: roundTo(first.bbox[0], 1), size: first.size, bold: first.bold,
            depth: 1, entry: null,
        });
    }
    return rows;
}

function rises(rows: readonly ContentsRow[]): boolean {
    let steps = 0;
    let up = 0;
    for (let i = 1; i < rows.length; i++) {
        const [a, b] = [rows[i - 1].printed, rows[i].printed];
        if (a > 0 !== b > 0) continue;
        steps++;
        if (Math.abs(b) >= Math.abs(a)) up++;
    }
    return up >= RISING * steps;
}

/**
 * Sets each row's depth, the rank of its look: parts above everything, then
 * the indent, a number's own depth, larger and bolder type first.
 */
function rankLooks(rows: readonly ContentsRow[]): void {
    const indents = rows.map((row) => round(row.left / 3));
    const centered = new Set(indents).size > CENTERED_SHARE * rows.length;
    const looks = rows.map((row, i) => {
        const number = parseNumbering(row.title);
        return [number?.word === "part" ? 0 : 1, centered ? 0 : indents[i], number?.depth ?? 0, -round(row.size), row.bold ? 0 : 1];
    });
    const compare = (a: readonly number[], b: readonly number[]) => {
        for (let k = 0; k < a.length; k++) if (a[k] !== b[k]) return a[k] - b[k];
        return 0;
    };
    const ranks = new Map<string, number>();
    for (const look of [...looks].sort(compare)) if (!ranks.has(look.join())) ranks.set(look.join(), ranks.size + 1);
    rows.forEach((row, i) => (row.depth = ranks.get(looks[i].join())!));
}

/** Sets each row's heading, the page shift and whether the contents is reliable. */
function matchHeadings(contents: Contents, entries: readonly Entry[]): void {
    const last = contents.pages[contents.pages.length - 1] ?? -1;
    const after: { index: number; page: number; text: Comparable; bare: string; bareLong: boolean }[] = [];
    entries.forEach(({ page, text, numbering, normalized }, index) => {
        if (page <= last) return;
        const bare = numbering ? normalize(slice(text, length(numbering.text))) : "";
        after.push({ index, page, text: normalized, bare, bareLong: length(bare) > 3 });
    });
    const shifts = new Map<number, number>();
    const options = contents.rows.map((row) => {
        const title = new Comparable(normalize(row.title));
        const number = parseNumbering(row.title);
        const plain = number ? normalize(slice(row.title, length(number.text))) : "";
        const plainLong = length(plain) > 3;
        const hits = after.filter(
            (e) => same(title, e.text) || (plainLong && (plain === e.text.text || plain === e.bare)) || (e.bareLong && title.text === e.bare),
        );
        // A page counts once per row.
        if (row.printed > 0) for (const shift of new Set(hits.map((e) => e.page - row.printed))) count(shifts, shift);
        return hits;
    });
    let shift: number | undefined;
    for (const [value, n] of shifts) {
        const best = shift === undefined ? -1 : shifts.get(shift)!;
        if (n > best || (n === best && Math.abs(value) < Math.abs(shift!))) shift = value;
    }
    contents.shift = shift ?? null;
    const used = new Set<number>();
    contents.rows.forEach((row, k) => {
        const free = options[k].filter((e) => !used.has(e.index));
        if (free.length === 0) return;
        let best = free[0];
        if (shift !== undefined && row.printed > 0) {
            const off = (e: { page: number }) => Math.abs(e.page - (row.printed + shift));
            best = maxBy(free, (e) => -off(e))!;
            if (off(best) > PAGE_SLACK) return;
        }
        row.entry = best.index;
        used.add(best.index);
    });
    const found = contents.rows.flatMap((row) => (row.entry === null ? [] : [row.entry]));
    const inOrder = found.filter((entry, i) => i > 0 && entry > found[i - 1]).length;
    contents.matched = found.length;
    contents.reliable =
        found.length >= MIN_MATCHED &&
        found.length >= (found.length >= MANY_MATCHED ? MANY_SHARE : MATCH_SHARE) * contents.rows.length &&
        inOrder >= ORDER_SHARE * (found.length - 1);
}

/**
 * The contents in the document's first pages (`pages`: their text lines). Of
 * several lists with page numbers (figures, references) the one that matches
 * most headings.
 */
export function findContents(pages: readonly (readonly FrontLine[])[], entries: readonly Entry[]): Contents {
    const runs: { page: number; rows: ContentsRow[] }[][] = [[]];
    pages.forEach((lines, p) => {
        const page = baselines(lines.filter((line) => strip(line.text) !== "")).map((row) => ({
            lines: row,
            texts: row.map((line) => squeeze(line.text)),
        }));
        const behind = contentsRows(page, p, false);
        const before = contentsRows(page, p, true);
        const rows = before.length > behind.length ? before : behind;
        const run = runs[runs.length - 1];
        const fits = rows.length >= ROW_SHARE * page.length && rises(rows);
        if (fits && rows.length >= (run.length > 0 ? MIN_ROWS_AFTER_FIRST : MIN_ROWS)) run.push({ page: p, rows });
        else if (run.length > 0) runs.push([]);
    });
    let best: Contents | undefined;
    for (const run of runs) {
        const contents: Contents = { rows: run.flatMap(({ rows }) => rows), pages: run.map(({ page }) => page), shift: null, matched: 0, reliable: false };
        if (contents.rows.length > 0) {
            rankLooks(contents.rows);
            matchHeadings(contents, entries);
        }
        if (!best || compareContents(contents, best) > 0) best = contents;
    }
    return best!;
}

const compareContents = (a: Contents, b: Contents): number =>
    +a.reliable - +b.reliable || a.matched - b.matched || a.rows.length - b.rows.length;
