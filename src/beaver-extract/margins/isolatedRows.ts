/**
 * Isolated margin rows: rows in a page's margins set apart from its text.
 *
 * Running heads, folios, stamps and line numbers stand in the margins with a
 * gap between them and the text. Whether a row is one of them or belongs to
 * the text is for the item-type model to say, so no row is deleted here. But
 * rows set apart would mislead region and column detection, which read the page
 * by its geometry, and would merge with the text they stand over. So they are
 * held back from both (`findIsolatedRows`), reach the item passes as draft
 * items of their own (`addIsolatedItems`), and the ones the model reads as
 * content take their place in the reading order (`isolatedRowsPass`).
 *
 * The test is geometric only: the row stands in the margin, outside the area
 * the document's body text usually fills, with more than line spacing between
 * it and the text next to it. A row at line spacing to the text is never
 * isolated. Nor is a row close beside the text that lines up with text elsewhere
 * in the document: the numbers of a reference list can stand wholly in a side
 * margin, but start where other text starts.
 *
 * Each row becomes an item, since heads and notices stand line over line. Only
 * a line of running text that wraps into the row below shares its item: the
 * last lines of a page, a caption or a footnote can stand apart from the text.
 */

import type { MarginSettings, RawLine } from "@beaver/agent-core/extract/types";
import { CJK_LETTERS } from "../features/text";
import { rowPageLine } from "../LineDetector";
import { joinItemLines, type ParagraphDetectionSettings } from "../ParagraphDetector";
import type { DraftItem, DraftPage } from "../pipeline/draftItems";
import type { ItemPass } from "../pipeline/itemPasses";
import {
    SET_APART_EMS,
    groupIntoRows,
    isWordy,
    rowText,
    unionOf,
    uprightSizeKey,
    type Box,
    type MarginStudy,
    type StudiedPage,
    type StudyLine,
    type StudyRow,
} from "./marginStudy";

export type IsolatedSide = "top" | "bottom" | "left" | "right";

/** An isolated row of a page. */
export interface IsolatedRow {
    side: IsolatedSide;
    /**
     * Rows of one side at line spacing to each other share a block; other
     * rows have a block of their own.
     */
    block: number;
    /** The row above, of the same block, wraps into this one: both belong to one item. */
    continues?: boolean;
    lines: StudyLine[];
    box: Box;
    em: number;
}

export interface IsolatedRows {
    /** Top to bottom per side: top, bottom, left, right. */
    rows: IsolatedRow[];
    /** Text placed wholly outside the page, which no reader sees. */
    offPage: RawLine[];
}

/** How a draft item made from an isolated row stands in the margin (`DraftItem.isolated`). */
export interface IsolatedPlace {
    side: IsolatedSide;
    block: number;
}

/** The top and bottom margins hold at least this share of the page's height. */
const MIN_BAND = 0.1;
/** ...and reach to the usual body area, at most this share of the height. */
const MAX_BAND = 0.2;
/** Pages of one size whose body area sets how far the margins reach. */
const BAND_AREA_PAGES = 3;
/** Isolated rows may reach this far into the usual body area, in em: line boxes vary with the font. */
const AREA_SLACK_EMS = 0.25;
/** A row beside the text stands at least this far from it, in em. */
const SIDE_GAP_EMS = 1;
/** A list's numbers stand less than this far from their entries, in em; heads and notes further out line up with text by chance. */
const LIST_GAP_EMS = 3;
/** Text that starts (or ends) up to this many em further out than a row beside it still lines up with it: numbers are often right-aligned. */
const ALIGN_EMS = 1;
/** A row beside the text lines up with the document's text when lines on this many pages, and this share of them, do. */
const ALIGN_PAGES = 2;
const ALIGN_SHARE = 0.01;
/** A line that wraps ends within this distance, in em, of where the next word would no longer fit. */
const WRAP_SLACK_EMS = 0.75;
/** A wrapped line starts at most this far left of the line above (a first-line indent)... */
const WRAP_INDENT_EMS = 3;
/** ...or this far right of it. */
const WRAP_OUTDENT_EMS = 0.5;
/** Pieces of a line of running text stand closer than this, in em. */
const PIECE_GAP_EMS = 1.5;
/** Lines of running text that end at one position make it an edge of a column. */
const EDGE_LINES = 3;
/** Rows of one block are set in sizes at most this far apart. */
const BLOCK_SIZE_RATIO = 1.15;

/** A word broken at the end of a line, and the start of its rest. */
const BROKEN_WORD_RE = /\p{L}[-\u00AD\u2010]$/u;
const LOWER_START_RE = /^\p{Ll}/u;
const CJK_START_RE = new RegExp(`^[${CJK_LETTERS}]`, "u");

const overlapsX = (a: Box, b: Box) => Math.min(a.r, b.r) > Math.max(a.l, b.l);
const overlapsY = (a: Box, b: Box) => Math.min(a.b, b.b) > Math.max(a.t, b.t);

/**
 * The page's isolated rows. `study` must cover the page.
 */
export function findIsolatedRows(study: MarginStudy, pageIndex: number, zone: MarginSettings): IsolatedRows {
    const page = study.pages.get(pageIndex);
    if (!page) return { rows: [], offPage: [] };
    const area = study.areas.get(uprightSizeKey(page));
    const outside = ({ l, t, r, b }: Box) => r <= 0 || b <= 0 || l >= page.width || t >= page.height;
    const offPage: RawLine[] = [];
    const onPage = (line: StudyLine) => {
        if (!outside(line.upright.bbox)) return true;
        offPage.push(line.source);
        return false;
    };
    const sideways = page.sideways.filter(onPage);
    const lines = page.rows.flatMap((row) => row.lines);
    const kept = lines.filter(onPage);
    const rows = kept.length === lines.length ? page.rows : groupIntoRows(kept);
    // A head's or foot's number can stand in a side margin, so whole rows are taken first.
    const top = edgeRows(page, rows, area, zone, "top");
    const bottom = edgeRows(page, rows, area, zone, "bottom").filter((row) => !top.includes(row));
    const taken = new Set([...top, ...bottom].flatMap((row) => row.lines));
    const beside = sideRows(study, page, taken.size > 0 ? kept.filter((line) => !taken.has(line)) : kept, sideways, area, zone);
    return {
        rows: numberBlocks(page, rightEdges(page, area), [
            ...top.map((row) => ({ ...row, side: "top" as const })),
            ...bottom.map((row) => ({ ...row, side: "bottom" as const })),
            ...beside,
        ]),
        offPage,
    };
}

/**
 * Rows at the top or bottom of the page: every row outward of the innermost
 * gap wider than line spacing, as long as the rows stand in the margin and
 * outside the usual body area.
 */
function edgeRows(page: StudiedPage, rows: readonly StudyRow[], area: (Box & { pages: number }) | undefined, zone: MarginSettings, side: "top" | "bottom"): StudyRow[] {
    // Distances are measured from the edge, so both sides read alike.
    const near = (box: Box) => (side === "top" ? box.t : page.height - box.b);
    const far = (box: Box) => (side === "top" ? box.b : page.height - box.t);
    const areaEdge = area && near(area);
    const band = Math.max(
        zone[side],
        MIN_BAND * page.height,
        area && area.pages >= BAND_AREA_PAGES ? Math.min(areaEdge!, MAX_BAND * page.height) : 0,
    );
    const ordered = [...rows].sort((a, b) => near(a.box) - near(b.box));
    let isolated = 0;
    let outer = -Infinity;
    for (let k = 0; k < ordered.length; k++) {
        const { box, em } = ordered[k];
        if (far(box) > band) break;
        if (areaEdge !== undefined && far(box) > areaEdge + AREA_SLACK_EMS * page.em) break;
        outer = Math.max(outer, far(box));
        const rest = ordered.slice(k + 1);
        // Without a body area or other text, nothing shows the row to be margin text.
        if (rest.length === 0 && areaEdge === undefined) break;
        const reach = unionOf(ordered.slice(0, k + 1).map((row) => row.box));
        const facing = rest.flatMap((row) => row.lines.map((line) => line.upright.bbox)).filter((b) => overlapsX(b, reach));
        const next = Math.min(...(facing.length > 0 ? facing : rest.map((row) => row.box)).map(near));
        if (next - outer >= page.lineGap + SET_APART_EMS * Math.min(em, page.em)) isolated = k + 1;
    }
    return ordered.slice(0, isolated).sort((a, b) => a.box.t - b.box.t);
}

/**
 * Rows in the left and right margins, beside the text or set sideways: line
 * numbers, margin notes, stamps. They stand wholly in the margin, outside the
 * usual body area, and apart from any text on their height. Upright ones are
 * neither at line spacing to text above or below nor the numbers of a list.
 */
function sideRows(study: MarginStudy, page: StudiedPage, lines: readonly StudyLine[], sideways: readonly StudyLine[], area: Box | undefined, zone: MarginSettings): IsolatedRow[] {
    const slack = AREA_SLACK_EMS * page.em;
    const leftEdge = area ? Math.min(zone.left, area.l + slack) : zone.left;
    const rightEdge = page.width - (area ? Math.min(zone.right, page.width - area.r + slack) : zone.right);
    const out: IsolatedRow[] = [];
    for (const side of ["left", "right"] as const) {
        const inMargin = ({ upright: { bbox } }: StudyLine) => (side === "left" ? bbox.r <= leftEdge : bbox.l >= rightEdge);
        const inner = lines.filter((line) => !inMargin(line)).map((line) => line.upright.bbox);
        const apart = ({ upright: { bbox } }: StudyLine) => {
            const facing = inner.filter((b) => overlapsY(b, bbox));
            return facing.every((b) => (side === "left" ? b.l - bbox.r : bbox.l - b.r) >= SIDE_GAP_EMS * page.em) && (facing.length > 0 || area !== undefined);
        };
        const atLineSpacing = ({ upright: { bbox } }: StudyLine) =>
            inner.some((b) => overlapsX(b, bbox) && Math.max(b.t, bbox.t) - Math.min(b.b, bbox.b) < page.lineGap + SET_APART_EMS * page.em);
        const isListNumber = ({ upright: { bbox } }: StudyLine) =>
            inner.some((b) => overlapsY(b, bbox) && (side === "left" ? b.l - bbox.r : bbox.l - b.r) < LIST_GAP_EMS * page.em) &&
            linesUp(study, page, bbox, side, side === "left" ? leftEdge : rightEdge);
        const candidates = lines.filter((line) => inMargin(line) && apart(line) && !atLineSpacing(line) && !isListNumber(line));
        // A line in a corner of the page with no text beside it is a head's or a foot's.
        const upright = candidates.filter(({ upright: { bbox } }) => inner.some((b) => overlapsY(b, bbox)));
        for (const row of groupIntoRows(upright)) out.push({ ...row, side, block: 0 });
        for (const line of sideways) {
            if (inMargin(line) && apart(line)) out.push({ side, block: 0, lines: [line], box: line.upright.bbox, em: page.em });
        }
    }
    return out;
}

/**
 * Whether a line in a side margin starts (left) or ends (right) where lines of
 * the text do that reach in from the margin, whose inner edge is `edge`: on its
 * own page, or on enough others, and on no fewer pages than lines that stay in
 * the margin (a journal's mark on every page, where a table happens to start).
 */
function linesUp(study: MarginStudy, page: StudiedPage, box: Box, side: "left" | "right", edge: number): boolean {
    const ends = study.lineEnds.get(uprightSizeKey(page))?.[side];
    if (!ends) return false;
    const slack = AREA_SLACK_EMS * page.em;
    const reach = ALIGN_EMS * page.em;
    const [from, to] = side === "left" ? [box.l - reach, box.l + slack] : [box.r - slack, box.r + reach];
    const text = new Set<number>();
    const all = new Set<number>();
    for (let at = Math.round(from); at <= Math.round(to); at++) {
        ends.get(at)?.forEach((other, pageIndex) => {
            all.add(pageIndex);
            if (side === "left" ? other > edge : other < edge) text.add(pageIndex);
        });
    }
    return text.has(page.pageIndex) || text.size >= Math.max(ALIGN_PAGES, ALIGN_SHARE * study.pages.size, all.size - text.size);
}

/** Where the page's columns of text end on the right: the usual body area, and positions several lines of running text share. */
function rightEdges(page: StudiedPage, area: Box | undefined): number[] {
    const ends = new Map<number, number>();
    for (const row of page.rows) {
        for (const { upright } of row.lines) {
            if (!isWordy(upright)) continue;
            const at = Math.round(upright.bbox.r);
            ends.set(at, (ends.get(at) ?? 0) + 1);
        }
    }
    const edges = [...ends].filter(([, count]) => count >= EDGE_LINES).map(([at]) => at);
    return area ? [...edges, area.r] : edges;
}

/**
 * Whether the text of `upper` wraps into `lower`, the row at line spacing below
 * it: a line of running text that breaks a word, or that ends at a column's
 * edge because the first word below did not fit and stands over the start of
 * the line below. A title in capitals doesn't wrap into text that isn't.
 */
function wrapsInto(upper: Omit<IsolatedRow, "block">, lower: Omit<IsolatedRow, "block">, edges: readonly number[]): boolean {
    if (!upper.lines.some(({ upright }) => isWordy(upright))) return false;
    const { em } = upper;
    const inPieces = (row: Omit<IsolatedRow, "block">) =>
        row.lines.some(({ upright: { bbox } }, i) => i > 0 && bbox.l - row.lines[i - 1].upright.bbox.r > PIECE_GAP_EMS * em);
    if (inPieces(upper) || inPieces(lower)) return false;
    const above = rowText(upper);
    const words = rowText(lower);
    if (BROKEN_WORD_RE.test(above) && LOWER_START_RE.test(words)) return true;
    const isCapitals = (value: string) => value !== value.toLowerCase() && value === value.toUpperCase();
    if (isCapitals(above) && words !== words.toUpperCase()) return false;
    const indent = lower.box.l - upper.box.l;
    if (indent < -WRAP_INDENT_EMS * em || indent > WRAP_OUTDENT_EMS * em) return false;
    // Text without word spaces breaks after any letter.
    const first = CJK_START_RE.test(words) ? 1 : words.search(/\s|$/u);
    const width = (first / Math.max(words.length, 1)) * (lower.box.r - lower.box.l);
    const slack = WRAP_SLACK_EMS * em;
    return edges.some((edge) => upper.box.r <= edge + slack && upper.box.r + width >= edge - slack);
}

function numberBlocks(page: StudiedPage, edges: readonly number[], rows: Omit<IsolatedRow, "block">[]): IsolatedRow[] {
    let block = -1;
    let last: Omit<IsolatedRow, "block"> | undefined;
    return rows.map((row) => {
        const follows =
            last !== undefined &&
            last.side === row.side &&
            overlapsX(last.box, row.box) &&
            row.box.t > last.box.t &&
            row.box.t - last.box.b < page.lineGap + SET_APART_EMS * Math.min(row.em, page.em) &&
            Math.max(row.em, last.em) <= BLOCK_SIZE_RATIO * Math.min(row.em, last.em);
        if (!follows) block++;
        const upright = row.side === "top" || row.side === "bottom";
        const continues = follows && upright && wrapsInto(last!, row, edges);
        last = row;
        return { ...row, block, ...(continues ? { continues } : {}) };
    });
}

/**
 * Adds a draft item per isolated row to the page, or per run of rows that wrap
 * into each other: rows above the text first, rows below it last, then rows
 * beside it, which keep out of the text's order until the item-type model has
 * read them (`isolatedRowsPass`).
 */
export function addIsolatedItems(draft: DraftPage, rows: readonly IsolatedRow[], rotation: number, settings: ParagraphDetectionSettings = {}): void {
    if (rows.length === 0) return;
    const columns = draft.columns ?? [];
    const itemOf = (group: readonly IsolatedRow[]): DraftItem => {
        const [row] = group;
        const lines = group.map(({ lines }) => rowPageLine(lines.map(({ upright }) => upright), rotation));
        return {
            kind: "text",
            lines,
            roles: lines.map(() => null),
            columnIndex: nearestColumn(row, columns),
            bbox: lines.length > 1 ? { ...lines[0].bbox, ...unionOf(lines.map(({ bbox }) => bbox)) } : lines[0].bbox,
            text: lines.length > 1 ? joinItemLines(lines, settings) : lines[0].text,
            isolated: { side: row.side, block: row.block },
        };
    };
    const at = (side: IsolatedSide) => {
        const groups: IsolatedRow[][] = [];
        let last: IsolatedRow | undefined;
        for (const row of rows) {
            if (row.side !== side) continue;
            if (row.continues && last?.block === row.block) groups[groups.length - 1].push(row);
            else groups.push([row]);
            last = row;
        }
        return groups.map(itemOf);
    };
    draft.items = [...at("top"), ...draft.items, ...at("bottom"), ...at("left"), ...at("right")];
}

/**
 * The column a row belongs to: the first or last of the page for a row above
 * or below the text (columns are in reading order), the nearest for one beside it.
 */
function nearestColumn(row: IsolatedRow, columns: readonly Box[]): number {
    if (columns.length === 0) return 0;
    if (row.side === "top") return 0;
    if (row.side === "bottom") return columns.length - 1;
    const distance = (c: Box) => {
        const dx = Math.max(c.l - row.box.r, row.box.l - c.r, 0);
        const dy = Math.max(c.t - row.box.b, row.box.t - c.b, 0);
        return dx + 2 * dy;
    };
    return columns.reduce((best, c, i) => (distance(c) < distance(columns[best]) ? i : best), 0);
}

export const ISOLATED_ROWS_PASS = "isolatedRows";

/**
 * Item pass that puts the isolated rows the item-type model read as content
 * in their place: rows of one block with the same kind become one item again,
 * and rows beside the text move from the end of the page to the height they
 * stand at. Rows read as furniture are `margin` items, which leave the
 * reading order.
 */
export function isolatedRowsPass(): ItemPass {
    return {
        name: ISOLATED_ROWS_PASS,
        run(doc, ctx) {
            doc.pages.forEach((page) => {
                if (!page.items.some((item) => item.isolated && item.kind !== "margin")) return;
                const joined: DraftItem[] = [];
                for (const item of page.items) {
                    const last = joined[joined.length - 1];
                    if (
                        last?.isolated && item.isolated && item.kind !== "margin" &&
                        last.kind === item.kind && last.isolated.block === item.isolated.block
                    ) {
                        const lines = [...last.lines, ...item.lines];
                        joined[joined.length - 1] = {
                            ...last,
                            lines,
                            roles: [...last.roles, ...item.roles],
                            bbox: { ...last.bbox, ...unionOf([last.bbox, item.bbox]) },
                            text: ctx.paragraphSettings ? joinItemLines(lines, ctx.paragraphSettings) : `${last.text} ${item.text}`,
                        };
                    } else {
                        joined.push(item);
                    }
                }
                const isBeside = (item: DraftItem) =>
                    item.kind !== "margin" && (item.isolated?.side === "left" || item.isolated?.side === "right");
                const items = joined.filter((item) => !isBeside(item));
                for (const item of joined.filter(isBeside)) items.splice(besidePosition(items, item), 0, item);
                page.items = items;
            });
        },
    };
}

/** Where an item beside the text goes: after the last item of its column that starts above it. */
function besidePosition(items: readonly DraftItem[], item: DraftItem): number {
    const middle = (item.bbox.t + item.bbox.b) / 2;
    let after = -1;
    let first = -1;
    items.forEach((other, i) => {
        if (other.kind === "margin" || other.columnIndex !== item.columnIndex || other.isolated?.side === "top" || other.isolated?.side === "bottom") return;
        if (first < 0) first = i;
        if (other.bbox.t <= middle) after = i;
    });
    if (after >= 0) return after + 1;
    if (first >= 0) return first;
    const bottom = items.findIndex((other) => other.isolated?.side === "bottom");
    return bottom >= 0 ? bottom : items.length;
}
