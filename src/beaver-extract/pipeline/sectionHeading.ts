/**
 * What the structured result's headings look like: box, column, text and
 * typography. The heading-level model reads it, and the hierarchy export writes
 * it for training, so both see the same headings.
 */

import { bboxToRect, clipRect } from "../schema/bbox";
import type { PageLine } from "../LineDetector";
import { inverseRotateBBox } from "../PageRotationNormalizer";
import { lineFace, lineSize, visibleLength } from "../features/style";
import type { Rect } from "../schema";
import type { DraftItem, DraftPage } from "./draftItems";

export interface SectionHeadingStyle {
    /** Font and size most glyphs are set in. */
    font: string;
    size: number;
    /** Shares of glyphs set bold and italic, 0–1. */
    bold: number;
    italic: number;
    /** Share of the cased letters that are capitals, 0–1; null without any. */
    upper: number | null;
}

export interface SectionHeading {
    /** As the structured result has it: clipped to the page. */
    bbox: Rect;
    /**
     * `bbox` widened to the left and right edge of the text column it stands
     * in (on a page set sideways, along its lines), which tells a centered
     * heading; null where no wider text shows the column.
     */
    column_bbox: Rect | null;
    /** Text without the "## " marker of the structured result. */
    text: string;
    /** Printed lines. */
    lines: number;
    style: SectionHeadingStyle;
    /**
     * The item-type model's probabilities; the mean over the lines of a heading
     * joined from several units.
     */
    probs: number[] | null;
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

function headingStyle(lines: readonly PageLine[]): SectionHeadingStyle {
    let total = 0;
    let bold = 0;
    let italic = 0;
    const weights = new Map<string, { font: string; size: number; chars: number }>();
    for (const line of lines) {
        const chars = visibleLength(line.text);
        const face = lineFace(line);
        const size = lineSize(line);
        total += chars;
        bold += face.bold * chars;
        italic += face.italic * chars;
        const key = `${face.font}|${size}`;
        const seen = weights.get(key);
        if (seen) seen.chars += chars;
        else weights.set(key, { font: face.font, size, chars });
    }
    const main = [...weights.values()].reduce((a, b) => (b.chars > a.chars ? b : a), { font: "", size: 0, chars: -1 });
    const text = lines.map((line) => line.text).join("");
    const upper = text.match(/\p{Lu}/gu)?.length ?? 0;
    const cased = upper + (text.match(/\p{Ll}/gu)?.length ?? 0);
    return {
        font: main.font,
        size: round(main.size, 2),
        bold: total > 0 ? round(bold / total, 2) : 0,
        italic: total > 0 ? round(italic / total, 2) : 0,
        upper: cased > 0 ? round(upper / cased, 2) : null,
    };
}

/** A block of text wider than the heading by this many points shows its column. */
const COLUMN_MARGIN = 6;
/** Column edges may cut this many points into a heading. */
const COLUMN_SLACK = 2;

/**
 * The left and right edge of the column a heading stands in. A heading apart
 * from the text is a block of its own, so the nearest block above or below that
 * spans it shows the column then.
 */
function columnEdges({ bbox, columnIndex }: DraftItem, { columns = [] }: DraftPage): { l: number; r: number } | null {
    const wider = columns.filter(
        (block) => block.l <= bbox.l + COLUMN_SLACK && block.r >= bbox.r - COLUMN_SLACK && block.r - block.l >= bbox.r - bbox.l + COLUMN_MARGIN,
    );
    const own = columns[columnIndex];
    if (wider.includes(own)) return own;
    const distance = (block: { t: number; b: number }) => Math.max(block.t - bbox.b, bbox.t - block.b, 0);
    return wider.length > 0 ? wider.reduce((best, block) => (distance(block) < distance(best) ? block : best)) : null;
}

/** A box of a draft page in the page's public frame. */
export function publicRect(bbox: DraftItem["bbox"], { frame }: DraftPage, bboxPrecision: number): Rect {
    const turned = frame && frame.rotation !== 0
        ? inverseRotateBBox(bbox, frame.rotation, frame.sourceWidth, frame.sourceHeight)
        : bbox;
    return bboxToRect(turned, bboxPrecision);
}

/** Size of a draft page in its public frame. */
export const publicPageSize = ({ frame, width, height }: DraftPage): { width: number; height: number } => ({
    width: frame?.sourceWidth ?? width,
    height: frame?.sourceHeight ?? height,
});

/**
 * @param page the draft page the heading is on
 * @param probabilities the item-type model's, by line (`DraftDocument.headingProbabilities`)
 */
export function sectionHeading(
    item: DraftItem,
    page: DraftPage,
    probabilities: ReadonlyMap<PageLine, readonly number[]> | undefined,
    bboxPrecision: number,
): SectionHeading {
    const edges = columnEdges(item, page);
    const rows = item.lines.flatMap((line) => {
        const probs = probabilities?.get(line);
        return probs ? [probs] : [];
    });
    return {
        bbox: clipRect(publicRect(item.bbox, page, bboxPrecision), publicPageSize(page)),
        column_bbox: edges && publicRect({ ...item.bbox, l: edges.l, r: edges.r }, page, bboxPrecision),
        text: item.text,
        lines: item.lines.length,
        style: headingStyle(item.lines),
        probs: rows.length > 0 ? rows[0].map((_, c) => round(rows.reduce((sum, row) => sum + row[c], 0) / rows.length, 4)) : null,
    };
}
