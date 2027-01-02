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
import type { StructuredExtractResult } from "../schema";
import type { DraftItem, DraftPage } from "./draftItems";
import type { ItemPass } from "./itemPasses";
import { pairDraftItems } from "./itemsExport";
import { sectionHeading, type SectionHeading } from "./sectionHeading";

export const HIERARCHY_EXPORT_TASK = "hierarchy";
export const HIERARCHY_EXPORT_FORMAT = "beaver-headings-v1";

export interface HierarchyExportHeading extends SectionHeading {
    id: string;
    /** Page index. */
    page: number;
    column: number;
    /** The numbering the text opens with; null without one. */
    number: HeadingNumber | null;
}

export interface HierarchyExportRow {
    format: typeof HIERARCHY_EXPORT_FORMAT;
    task: typeof HIERARCHY_EXPORT_TASK;
    schema_version: string;
    page_count: number;
    /** Order of `probs`. */
    classes: readonly string[];
    /** The document's primary body style. */
    body: { font: string; size: number; bold: boolean; italic: boolean } | null;
    /** Every extracted page, headings or not. */
    pages: { index: number; width: number; height: number }[];
    /** In reading order. */
    headings: HierarchyExportHeading[];
}

/** Collects what the hierarchy export needs from the item passes of one run. */
export class HierarchyExportCollector {
    private probabilities: ReadonlyMap<PageLine, readonly number[]> | undefined;
    private classes: readonly string[] = [];
    /** Per page: its items after every pass, without margin items. */
    private finalItems: DraftItem[][] = [];
    private pages: DraftPage[] = [];

    /** The passes to run: the preset's own and a collector after them. */
    passes(presetPasses: readonly ItemPass[]): ItemPass[] {
        return [
            ...presetPasses,
            {
                name: "hierarchyExportItems",
                run: (doc) => {
                    this.pages = doc.pages;
                    this.classes = doc.itemClasses ?? [];
                    this.probabilities = doc.headingProbabilities;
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
                const { bbox, column_bbox, text, lines, style, probs } = sectionHeading(draft, this.pages[k], this.probabilities, bboxPrecision);
                return [{
                    id: item.id,
                    page: publicPage.index,
                    bbox,
                    column: published[j].columnIndex,
                    column_bbox,
                    text,
                    lines,
                    style,
                    number: parseHeadingNumber(text),
                    probs,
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
}
