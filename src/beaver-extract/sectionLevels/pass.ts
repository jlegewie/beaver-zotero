/**
 * The heading-level model as an item pass: gives every heading of the document
 * its level (`levelHeadings`).
 *
 * It runs last in step 3, on the finished headings. All levels of a document
 * come from one run over the whole of it. If that isn't possible, every heading
 * keeps level 1 and the result says so (`DraftDocument.headingLevels` is null),
 * so that it can't be taken for a document without subsections.
 */

import type { RawPageDataDetailed } from "@beaver/agent-core/extract/types";
import type { DraftItem } from "../pipeline/draftItems";
import type { DraftDocument, ItemPass } from "../pipeline/itemPasses";
import { publicPageSize, sectionHeading } from "../pipeline/sectionHeading";
import { isFatalWasmError, isHeapExhaustionError } from "../wasmFatal";
import { postLog } from "../worker/errors";
import { frontPageCount, type FrontLine } from "./contents";
import { levelHeadings, type HeadingLevels, type LevelValue } from "./levelHeadings";
import type { OutlineItem } from "./outline";
import { roundTo, WS } from "./python";
import { MAX_LEVEL } from "./rules";

export const HEADING_LEVELS_PASS = "headingLevels";

/** Decimals of the boxes the model is trained on. */
const BBOX_PRECISION = 2;

const VISIBLE = new RegExp(`[^${WS}]`, "u");

/** A page's text lines as the PDF has them, with the size and weight of their longest font run. */
export function frontLines(page: RawPageDataDetailed): FrontLine[] {
    const out: FrontLine[] = [];
    for (const block of page.blocks) {
        if (block.type !== "text") continue;
        for (const line of block.lines ?? []) {
            if (!VISIBLE.test(line.text)) continue;
            const { chars, spans = [], bbox } = line;
            let main = spans[0]?.font;
            if (spans.length > 1) {
                let longest = 0;
                spans.forEach(({ start, font }, k) => {
                    const end = spans[k + 1]?.start ?? chars.length;
                    if (end - start <= longest) return;
                    let at = start;
                    while (at < end && !VISIBLE.test(chars[at].c)) at++;
                    if (at === end) return;
                    longest = end - start;
                    main = font;
                });
            }
            out.push({
                text: line.text,
                bbox: [bbox.l, bbox.t, bbox.r, bbox.b],
                size: roundTo(main?.size ?? 0, 1),
                bold: main?.weight === "bold",
            });
        }
    }
    return out;
}

/**
 * How the structured result says a heading's value. Text that may be no heading
 * stays one, a level below the last heading, and is marked: a reader of the
 * headings as an outline can leave it out.
 */
export function publicLevels(values: readonly LevelValue[]): Pick<DraftItem, "level" | "role">[] {
    let last = 1;
    return values.map((value) => {
        if (value === "title") return { level: 1, role: "title" };
        if (value === "none") return { level: Math.min(last + 1, MAX_LEVEL), role: "doubtful" };
        last = Number(value);
        return { level: last };
    });
}

/** The PDF's outline; empty if it can't be read. */
function readOutline(doc: DraftDocument): OutlineItem[] {
    try {
        return doc.source?.outline() ?? [];
    } catch (err) {
        // These leave the PDF engine unusable, so they end the extraction like anywhere else.
        if (isFatalWasmError(err) || isHeapExhaustionError(err)) throw err;
        postLog("warn", `[mupdf-worker] heading levels: the outline can't be read: ${String(err)}`);
        return [];
    }
}

function readFront(doc: DraftDocument): FrontLine[][] {
    try {
        return doc.pages.slice(0, frontPageCount(doc.pageCount)).map(({ pageIndex }) => {
            const page = doc.source?.page(pageIndex);
            return page ? frontLines(page) : [];
        });
    } catch (err) {
        postLog("warn", `[mupdf-worker] heading levels: the first pages can't be read: ${String(err)}`);
        return [];
    }
}

/** A result that can be used: a level for each heading, and finite numbers. */
function assertComplete({ values, poor }: HeadingLevels, headings: number): void {
    const valid = (value: LevelValue) => value === "title" || value === "none" || (Number(value) >= 1 && Number(value) <= MAX_LEVEL);
    if (values.length !== headings || !values.every(valid) || !Number.isFinite(poor)) throw new Error("incomplete result");
}

/** @param level the model; replaced in tests */
export function headingLevelsPass(level: typeof levelHeadings = levelHeadings): ItemPass {
    return {
        name: HEADING_LEVELS_PASS,
        run(doc, ctx) {
            const t0 = performance.now();
            doc.headingLevels = null;
            const outline = readOutline(doc);
            try {
                if (doc.pages.length !== doc.pageCount) throw new Error(`only ${doc.pages.length} of ${doc.pageCount} pages were read`);
                const found = doc.pages.flatMap((page) =>
                    page.items.flatMap((item, index) => (item.kind === "section_header" ? [{ page, item, index }] : [])),
                );
                const result = level({
                    page_count: doc.pageCount,
                    body_size: doc.styleProfile.primaryBodyStyle?.size ?? null,
                    classes: doc.itemClasses ?? [],
                    pages: doc.pages.map((page) => ({ index: page.pageIndex, ...publicPageSize(page) })),
                    headings: found.map(({ page, item }) => ({
                        page: page.pageIndex,
                        ...sectionHeading(item, page, doc.headingProbabilities, BBOX_PRECISION),
                    })),
                    outline,
                    front: readFront(doc),
                });
                assertComplete(result, found.length);
                // Nothing is written before everything is known.
                publicLevels(result.values).forEach((value, k) => {
                    const { page, item, index } = found[k];
                    page.items[index] = { ...item, ...value };
                });
                doc.headingLevels = { poor: result.poor };
            } catch (err) {
                postLog("warn", `[mupdf-worker] heading levels failed, every heading keeps level 1: ${String(err)}`);
            }
            const ms = (performance.now() - t0) / doc.pages.length;
            doc.pages.forEach((_, k) => ctx.addPageMs(k, ms));
        },
    };
}
