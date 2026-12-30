/**
 * `items export --task hierarchy`: one row per document with its headings in
 * reading order. Training repos read it to label and train heading levels.
 *
 * A heading is a `section_header` item of the structured result: its id, box
 * and text are the result's, so labels match by id. Next to them stand the
 * typography of its lines, the numbering its text opens with
 * (`parseHeadingNumber`) and the item-type model's class probabilities, which
 * tell sure headings from doubtful ones.
 */

import type { InternalExtractionResult } from "@beaver/agent-core/extract/types";
import type { PageLine } from "../LineDetector";
import { parseHeadingNumber, type HeadingNumber } from "../features/headingNumber";
import { lineFace, lineSize, visibleLength } from "../features/style";
import type { ItemTypeClass } from "../itemTypes/model";
import type { ItemTypeObserver } from "../itemTypes/pass";
import type { Rect, StructuredExtractResult } from "../schema";
import type { DraftItem, DraftPage } from "./draftItems";
import type { ItemPass } from "./itemPasses";
import { pairDraftItems, publicRect } from "./itemsExport";

export const HIERARCHY_EXPORT_TASK = "hierarchy";
export const HIERARCHY_EXPORT_FORMAT = "beaver-headings-v1";

export interface HierarchyExportStyle {
    /** Font and size most glyphs are set in. */
    font: string;
    size: number;
    /** Shares of glyphs set bold and italic, 0–1. */
    bold: number;
    italic: number;
    /** Share of the cased letters that are capitals, 0–1; null without any. */
    upper: number | null;
}

export interface HierarchyExportHeading {
    id: string;
    /** Page index. */
    page: number;
    bbox: Rect;
    column: number;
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
    style: HierarchyExportStyle;
    /** The numbering the text opens with; null without one. */
    number: HeadingNumber | null;
    /**
     * The item-type model's probabilities (`classes` order); the mean over the
     * lines of a heading joined from several units.
     */
    probs: number[] | null;
}

export interface HierarchyExportRow {
    format: typeof HIERARCHY_EXPORT_FORMAT;
    task: typeof HIERARCHY_EXPORT_TASK;
    schema_version: string;
    page_count: number;
    /** Order of `probs`. */
    classes: readonly ItemTypeClass[];
    /** The document's primary body style. */
    body: { font: string; size: number; bold: boolean; italic: boolean } | null;
    /** Every extracted page, headings or not. */
    pages: { index: number; width: number; height: number }[];
    /** In reading order. */
    headings: HierarchyExportHeading[];
}

const round = (v: number, digits: number) => Math.round(v * 10 ** digits) / 10 ** digits;

function headingStyle(lines: readonly PageLine[]): HierarchyExportStyle {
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

/** Collects what the hierarchy export needs from the item passes of one run. */
export class HierarchyExportCollector {
    private readonly probsByLine = new Map<PageLine, readonly number[]>();
    private classes: readonly ItemTypeClass[] = [];
    /** Per page: its items after every pass, without margin items. */
    private finalItems: DraftItem[][] = [];
    private pages: DraftPage[] = [];

    /** Observer for the run's item-type pass. */
    readonly itemTypes: ItemTypeObserver = {
        page: (items, probs, classes) => {
            this.classes = classes;
            items.forEach((item, i) => {
                for (const line of item.lines) this.probsByLine.set(line, probs[i]);
            });
        },
    };

    /** The passes to run: the preset's own and a collector after them. */
    passes(presetPasses: readonly ItemPass[]): ItemPass[] {
        return [
            ...presetPasses,
            {
                name: "hierarchyExportItems",
                run: (doc) => {
                    this.pages = doc.pages;
                    this.finalItems = doc.pages.map((page) => page.items.filter((item) => item.kind !== "margin"));
                },
            },
        ];
    }

    /** The export row of a finished run and its public projection, which assigns the ids. */
    row(internal: InternalExtractionResult, projected: StructuredExtractResult, bboxPrecision: number): HierarchyExportRow {
        const headings = projected.document.pages.flatMap((publicPage, k) => {
            const { published, draftOf } = pairDraftItems(internal.pages[k], publicPage, this.finalItems[k] ?? []);
            return publicPage.items.flatMap((item, j): HierarchyExportHeading[] => {
                const draft = draftOf.get(published[j]);
                if (item.kind !== "section_header" || !draft) return [];
                const edges = columnEdges(draft, this.pages[k]);
                return [{
                    id: item.id,
                    page: publicPage.index,
                    bbox: item.bbox,
                    column: published[j].columnIndex,
                    column_bbox: edges && publicRect({ ...draft.bbox, l: edges.l, r: edges.r }, this.pages[k], bboxPrecision),
                    text: draft.text,
                    lines: draft.lines.length,
                    style: headingStyle(draft.lines),
                    number: parseHeadingNumber(draft.text),
                    probs: this.probabilities(draft),
                }];
            });
        });
        const body = internal.analysis.styleProfile.primaryBodyStyle;
        return {
            format: HIERARCHY_EXPORT_FORMAT,
            task: HIERARCHY_EXPORT_TASK,
            schema_version: projected.schemaVersion,
            page_count: projected.document.pageCount,
            classes: this.classes,
            body: body ? { font: body.font, size: body.size, bold: body.bold, italic: body.italic } : null,
            pages: projected.document.pages.map(({ index, width, height }) => ({ index, width, height })),
            headings,
        };
    }

    private probabilities(item: DraftItem): number[] | null {
        const rows = item.lines.flatMap((line) => {
            const probs = this.probsByLine.get(line);
            return probs ? [probs] : [];
        });
        if (rows.length === 0) return null;
        return rows[0].map((_, c) => round(rows.reduce((sum, row) => sum + row[c], 0) / rows.length, 4));
    }
}
