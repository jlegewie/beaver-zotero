/**
 * The PDF's own outline, matched to the headings. Outlines skip levels, list
 * figures or hang everything under the title, so one is only `trusted` if it
 * passes every check of `outlineProblem`.
 */

import type { Entry } from "./entries";
import { count, strip } from "./python";
import { MAX_LEVEL, TITLE } from "./rules";
import { Comparable, normalize, same } from "./text";

/** Depth from 1, title, page from 1 (below 1 without a target page). */
export type OutlineItem = readonly [depth: number, title: string, page: number];

export interface OutlineRow {
    level: number;
    title: string;
    /** Page index; negative without a target page. */
    page: number;
    /** The heading it names. */
    entry: number | null;
}

/** Fewest rows of an outline and fewest headings it gives a level. */
const MIN_OUTLINE = 3;
/** Share of the rows with a page that match a heading. */
const USABLE_SHARE = 0.8;
/** Share of the matched rows in the order of the headings. */
const ORDER_SHARE = 0.95;
/** Share of the numbered headings whose depth fits their number. */
const NUMBER_SHARE = 0.9;

/** The outline's rows with their headings: the same text on the target page, else on the next or previous one. */
export function matchOutline(outline: readonly OutlineItem[], entries: readonly Entry[], pages: ReadonlyMap<number, readonly number[]>): OutlineRow[] {
    const used = new Set<number>();
    return outline.map(([level, title, page]) => {
        const text = new Comparable(normalize(title));
        let best: number | null = null;
        for (const at of [page - 1, page, page - 2]) {
            for (const i of pages.get(at) ?? []) {
                const candidate = entries[i].normalized;
                if (used.has(i) || !same(text, candidate)) continue;
                if (best === null) {
                    best = i;
                    continue;
                }
                // The same text first, then the longer one.
                const current = entries[best].normalized;
                const better = +(candidate.text === text.text) - +(current.text === text.text) || candidate.codes.length - current.codes.length;
                if (better > 0) best = i;
            }
            if (best !== null) break;
        }
        if (best !== null) used.add(best);
        return { level, title: strip(title), page: page - 1, entry: best };
    });
}

/** Enough rows, and enough of them match a heading. */
export function isUsable(rows: readonly OutlineRow[]): boolean {
    const placed = rows.filter((row) => row.page >= 0);
    const matched = placed.filter((row) => row.entry !== null).length;
    return rows.length >= MIN_OUTLINE && placed.length > 0 && matched >= USABLE_SHARE * placed.length;
}

/** The outline without the one row everything else hangs under (usually the title). */
function withoutRoot(rows: readonly OutlineRow[]): readonly OutlineRow[] {
    const top = Math.min(...rows.map((row) => row.level));
    const alone = rows.filter((row) => row.level === top).length === 1;
    return alone && rows[0].level === top && rows.length > 2 ? rows.slice(1) : rows;
}

/** The first check the outline fails, or null if it can be trusted. `rules`: `ruleLevels`. */
export function outlineProblem(all: readonly OutlineRow[], entries: readonly Entry[], rules: readonly number[]): string | null {
    if (all.length < MIN_OUTLINE) return "too short";
    if (!isUsable(all)) return "not matched";
    const rows = withoutRoot(all);
    // Outlines may leave out depths (1, 3, 3): what counts is their order.
    const depths = [...new Set(rows.map((row) => row.level))].sort((a, b) => a - b);
    if (depths.length < 2) return "one level";
    const found = rows.flatMap(({ entry, level }) => (entry === null ? [] : [{ entry, level: depths.indexOf(level) + 1 }]));
    const inOrder = found.filter(({ entry }, i) => i > 0 && entry > found[i - 1].entry).length;
    if (inOrder < ORDER_SHARE * (found.length - 1)) return "out of order";
    // One shift for the document: its numbers may start below a part or chapter.
    const shifts = new Map<number, number>();
    let numbered = 0;
    for (const { entry, level } of found) {
        const depth = entries[entry].numbering?.depth;
        if (!depth) continue;
        count(shifts, level - depth);
        numbered++;
    }
    if (numbered > 0 && Math.max(...shifts.values()) < NUMBER_SHARE * numbered) return "against the numbers";
    const leveled = found.filter(({ entry, level }) => level <= MAX_LEVEL && rules[entry] !== TITLE).length;
    return leveled < MIN_OUTLINE ? "too few left" : null;
}

/**
 * `rules` with the levels of a usable outline: a matched heading takes the
 * outline's level, the others keep their usual distance to the matched ones and
 * stay below the matched heading above them.
 */
export function rulesWithOutline(all: readonly OutlineRow[], rules: readonly number[]): readonly number[] {
    if (!isUsable(all)) return rules;
    let rows = all.flatMap((row) => (row.entry === null ? [] : [{ entry: row.entry, level: row.level }]));
    const highest = Math.min(...rows.map((row) => row.level));
    if (
        rows.filter((row) => row.level === highest).length === 1 &&
        (rules[rows[0].entry] === TITLE || rows.length > 2) &&
        rows[0].level === highest
    ) {
        rows = rows.slice(1);
    }
    if (rows.length === 0) return rules;
    const top = Math.min(...rows.map((row) => row.level));
    const fixed = new Map(rows.map((row) => [row.entry, Math.min(row.level - top + 1, MAX_LEVEL)]));
    const shifts = new Map<number, number>();
    for (const [i, level] of fixed) if (rules[i] > 0) count(shifts, level - rules[i]);
    let shift = 0;
    let most = 0;
    for (const [value, n] of shifts) if (n > most) [shift, most] = [value, n];
    let above = 0;
    return rules.map((level, i) => {
        const own = fixed.get(i);
        if (own !== undefined) return (above = own);
        return level > 0 ? Math.min(Math.max(level + shift, above + 1), MAX_LEVEL) : level;
    });
}
