/**
 * Levels by rule, an input of the heading-level model:
 *
 * 1. The title is the largest text of the first pages, with the headings that
 *    follow at once in the same style.
 * 2. No heading: text at a page's edge that comes back on several pages, and
 *    the entries of a contents page (their text comes back later).
 * 3. A number that states its depth sets the level; roman numerals and letters
 *    count in the order in which they first appear.
 * 4. Any other heading takes its style's last level. A new style goes below the
 *    nearest heading before it that stands out more.
 * 5. No heading is more than one level below the one before it.
 */

import type { Entry } from "./entries";
import { count } from "./python";
import { TEXT } from "./patterns";

/** A rule's value: a level from 1, or one of these. */
export const NOT_A_HEADING = 0;
export const TITLE = -1;

export const MAX_LEVEL = 8;
/** Middles above and below these shares of the page are at its edge. */
export const PAGE_TOP = 0.08;
export const PAGE_BOTTOM = 0.92;

const TITLE_PAGES = 3;
const RUNNING_PAGES = 3;
const MAX_CONTENTS_PAGES = 12;
/** Share of a contents page's entries that come back later. */
const CONTENTS_SHARE = 0.4;

/** How much a style stands out: larger, then capitals, then bold. */
export const prominence = (e: Entry): number => e.points * 4 + (e.caps ? 2 : 0) + (e.bold ? 1 : 0);

export const middle = (e: Entry): number => (e.bbox[1] + e.bbox[3]) / 2;

/** Entry indexes by page. */
export function entriesByPage(entries: readonly Entry[]): Map<number, number[]> {
    const pages = new Map<number, number[]>();
    entries.forEach((e, i) => {
        const on = pages.get(e.page);
        if (on) on.push(i);
        else pages.set(e.page, [i]);
    });
    return pages;
}

function markRunning(entries: readonly Entry[], masked: readonly string[], values: (number | null)[]): void {
    const pages = new Map<string, Set<number>>();
    entries.forEach((e, i) => {
        const on = pages.get(masked[i]);
        if (on) on.add(e.page);
        else pages.set(masked[i], new Set([e.page]));
    });
    entries.forEach((e, i) => {
        const y = middle(e);
        if ((y < PAGE_TOP || y > PAGE_BOTTOM) && pages.get(masked[i])!.size >= RUNNING_PAGES) values[i] = NOT_A_HEADING;
    });
}

function markContents(entries: readonly Entry[], masked: readonly string[], values: (number | null)[]): void {
    const start = entries.find((e) => TEXT.contents.test(e.text))?.page;
    if (start === undefined) return;
    const pages = entriesByPage(entries);
    const lastPage = new Map<string, number>();
    entries.forEach((e, i) => lastPage.set(masked[i], Math.max(e.page, lastPage.get(masked[i]) ?? 0)));
    for (let p = start; p < start + MAX_CONTENTS_PAGES; p++) {
        const on = (pages.get(p) ?? []).filter((i) => !TEXT.contents.test(entries[i].text));
        if (on.length === 0) {
            if (p > start) return;
            continue;
        }
        const back = on.filter((i) => lastPage.get(masked[i])! > p).length;
        if (back / on.length < CONTENTS_SHARE) return;
        for (const i of on) values[i] = NOT_A_HEADING;
    }
}

function markTitle(entries: readonly Entry[], values: (number | null)[]): void {
    let top = -1;
    entries.forEach((e, i) => {
        if (e.page < TITLE_PAGES && values[i] === null && (top < 0 || e.size > entries[top].size)) top = i;
    });
    if (top < 0) return;
    const { style, page, size } = entries[top];
    if (page !== 0 && entries.some((e) => e.style !== style && e.size >= size)) return;
    for (let i = top; i < entries.length && values[i] === null && entries[i].style === style && entries[i].page === page; i++) {
        values[i] = TITLE;
    }
}

/** The levels that numbers state, for the entries in `open`. */
function numberedLevels(entries: readonly Entry[], open: readonly number[]): Map<number, number> {
    const divisions = new Map<string | undefined, number>();
    const order: string[] = [];
    for (const i of open) {
        const n = entries[i].numbering;
        count(divisions, n?.word);
        if (n && n.scheme !== "word" && n.depth === undefined && !order.includes(n.scheme)) order.push(n.scheme);
    }
    const parts = (divisions.get("part") ?? 0) >= 2 ? 1 : 0;
    const chapters = (divisions.get("chapter") ?? 0) >= 2 ? 1 : 0;
    const levels = new Map<number, number>();
    for (const i of open) {
        const n = entries[i].numbering;
        if (!n) continue;
        if (n.scheme === "word") {
            if (n.word === "part") levels.set(i, 1);
            else if (n.word === "chapter" || n.word === "appendix" || n.word === "article") levels.set(i, 1 + parts);
            else levels.set(i, 1 + parts + chapters);
        } else if (n.depth !== undefined) {
            // "3.2" inside chapter 3 is one below it: the first number is the chapter's.
            levels.set(i, n.depth + (n.depth > 1 && chapters ? parts : parts + chapters));
        } else {
            levels.set(i, order.indexOf(n.scheme) + 1 + parts + chapters);
        }
    }
    return levels;
}

/** A level, `TITLE` or `NOT_A_HEADING` per entry. `masked`: normalized texts without digits. */
export function ruleLevels(entries: readonly Entry[], masked: readonly string[]): number[] {
    const values: (number | null)[] = entries.map(() => null);
    markRunning(entries, masked, values);
    markContents(entries, masked, values);
    markTitle(entries, values);
    const open = entries.flatMap((_, i) => (values[i] === null ? [i] : []));
    const byNumber = numberedLevels(entries, open);
    const last = new Map<string, number>();
    const above: { level: number; prominence: number }[] = [];
    for (const i of open) {
        const e = entries[i];
        const own = prominence(e);
        let level = byNumber.get(i) ?? last.get(e.style);
        if (level === undefined) {
            level = 1;
            for (let k = above.length - 1; k >= 0; k--) {
                if (above[k].prominence <= own) continue;
                level = above[k].level + 1;
                break;
            }
        }
        level = Math.min(level, (above[above.length - 1]?.level ?? 0) + 1, MAX_LEVEL);
        while (above.length > 0 && above[above.length - 1].level >= level) above.pop();
        above.push({ level, prominence: own });
        last.set(e.style, level);
        values[i] = level;
    }
    return values.map((v) => v ?? NOT_A_HEADING);
}
