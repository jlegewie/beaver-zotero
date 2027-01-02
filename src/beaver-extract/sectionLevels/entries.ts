/** The headings as the heading-level model reads them: places as shares of the page, style, number. */

import { count, round, roundTo, squeeze } from "./python";
import { parseNumbering, type Numbering } from "./numbering";
import { Comparable, normalize } from "./text";

export type Box = readonly number[];

/** A heading of the structured result (a row of the hierarchy export has these fields). */
export interface LevelHeading {
    /** Page index. */
    page: number;
    /** Left, top, right, bottom on the upright page, in points. */
    bbox: Box;
    /** `bbox` widened to its text column; null where no wider text shows the column. */
    column_bbox: Box | null;
    text: string;
    lines: number;
    style: { font: string; size: number; bold: number; italic: number; upper: number | null };
    /** Item-type probabilities. */
    probs: readonly number[] | null;
}

export interface PageSize {
    index: number;
    width: number;
    height: number;
}

export interface Entry {
    page: number;
    text: string;
    /** Shares of the page. */
    bbox: Box;
    size: number;
    /** Size over the document's body size. */
    sizeRatio: number | null;
    font: string;
    bold: boolean;
    italic: boolean;
    caps: boolean;
    centered: boolean;
    numbering: Numbering | null;
    /** The item-type model's heading probability. */
    score: number | null;
    /** Whole points; headings of a style share it. */
    points: number;
    /** Names the style: headings that look alike have the same. */
    style: string;
    normalized: Comparable;
}

/** Share of upper-case letters from which a heading counts as set in capitals. */
const CAPS_SHARE = 0.8;
/** Centered in the column: middles this close, and no wider than this (shares of the column). */
const COLUMN_OFFSET = 0.02;
const COLUMN_WIDTH = 0.9;
/**
 * Without a column, centered on the page: middles this close, no wider than
 * this and clearly to the right of the usual left edge (shares of the page).
 */
const PAGE_OFFSET = 0.03;
const PAGE_WIDTH = 0.7;
const PAGE_INDENT = 0.03;

/** The left edge most headings share. */
function usualLeftEdge(boxes: readonly Box[]): number {
    const edges = new Map<number, number>();
    for (const box of boxes) count(edges, roundTo(box[0], 2));
    let best = 0;
    let most = 0;
    for (const [edge, n] of edges) {
        if (n > most || (n === most && edge < best)) [best, most] = [edge, n];
    }
    return best;
}

function centeredInColumn(box: Box, column: Box): boolean {
    // Sideways text widens its box up and down.
    const a = column[2] - column[0] > box[2] - box[0] || (column[1] === box[1] && column[3] === box[3]) ? 0 : 1;
    const width = column[a + 2] - column[a];
    if (width <= 0) return false;
    const offset = Math.abs(box[a] + box[a + 2] - (column[a] + column[a + 2])) / 2;
    return offset <= COLUMN_OFFSET * width && box[a + 2] - box[a] <= COLUMN_WIDTH * width;
}

function centeredOnPage(box: Box, leftEdge: number): boolean {
    const middle = (box[0] + box[2]) / 2;
    return Math.abs(middle - 0.5) <= PAGE_OFFSET && box[2] - box[0] <= PAGE_WIDTH && box[0] - leftEdge >= PAGE_INDENT;
}

export function headingEntries(
    headings: readonly LevelHeading[],
    pages: readonly PageSize[],
    bodySize: number | null,
    headingClass: number,
): Entry[] {
    const sizes = new Map(pages.map((page) => [page.index, page]));
    const boxes = headings.map(({ page, bbox }) => {
        const size = sizes.get(page);
        if (!size) throw new Error(`no size for page ${page}`);
        return bbox.map((v, k) => roundTo(v / (k % 2 === 0 ? size.width : size.height), 5));
    });
    const leftEdge = usualLeftEdge(boxes);
    return headings.map((heading, i) => {
        const { style } = heading;
        const text = squeeze(heading.text);
        const bold = style.bold >= 0.5;
        const italic = style.italic >= 0.5;
        const caps = (style.upper ?? 0) >= CAPS_SHARE;
        const points = round(style.size);
        return {
            page: heading.page,
            text,
            bbox: boxes[i],
            size: style.size,
            sizeRatio: bodySize ? roundTo(style.size / bodySize, 3) : null,
            font: style.font,
            bold,
            italic,
            caps,
            centered: heading.column_bbox ? centeredInColumn(heading.bbox, heading.column_bbox) : centeredOnPage(boxes[i], leftEdge),
            numbering: parseNumbering(text),
            score: heading.probs && headingClass >= 0 ? heading.probs[headingClass] : null,
            points,
            // Font names differ between subsets ("ABCDEF+Times").
            style: `${points}|${+bold}${+italic}${+caps}|${style.font.slice(style.font.lastIndexOf("+") + 1)}`,
            normalized: new Comparable(normalize(text)),
        };
    });
}
