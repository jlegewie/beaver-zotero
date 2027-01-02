/**
 * Margin evidence of draft items: what the document study says about each
 * item as page furniture. A printed page number it holds or stands beside,
 * how often its text repeats once numbers are masked, whether it was isolated,
 * and how it stands to the usual body area and line spacing. The item-type
 * features read it (`itemTypes/features.ts`, group `margin`); it decides
 * nothing by itself.
 *
 * Coordinates are in the upright working frame.
 */

import { printedPageNumbers, type PrintedPageNumber } from "../derivedPageLabels";
import { normalizeDigits } from "../MarginFilter";
import { rotateBBox } from "../PageRotationNormalizer";
import type { DraftItem, DraftPage } from "../pipeline/draftItems";
import type { DraftDocument } from "../pipeline/itemPasses";
import { maskedKey, repeatBands, repeatId, uprightSizeKey, type Box, type MarginStudy } from "./marginStudy";

/** A page number an item's line holds. */
export interface HeldPageNumber {
    /** Numbered pages of its run. */
    runPages: number;
    /** The run labels the document's pages. */
    labels: boolean;
    /** The number opens the line, ends it, or both (it stands alone). */
    start: boolean;
    end: boolean;
}

export interface ItemMarginEvidence {
    /** Made from an isolated margin row. */
    isolated: boolean;
    /** The page number the item's first or last line holds. */
    number?: HeldPageNumber;
    /** The item holds no page number but stands in a row with one. */
    besideNumber: boolean;
    /**
     * Other pages with the first line's text, numbers masked, in the same
     * margin band: anywhere, at most `NEAR_PAGES` away, and an even number of
     * pages away (heads of left and right pages alternate), up to
     * `ALTERNATE_PAGES`.
     */
    repeatPages: number;
    repeatNear: number;
    repeatAlternate: number;
}

export interface PageMarginEvidence {
    /** Usual body area of pages of this size, [l, t, r, b]; null when unknown. */
    area: [number, number, number, number] | null;
    /** Usual gap between the page's lines of text. */
    lineGap: number;
    /** Aligned with the page's items. */
    items: ItemMarginEvidence[];
}

/** Pages on either side that `repeatNear` counts. */
export const NEAR_PAGES = 3;
/** Even page distances that `repeatAlternate` counts, on either side. */
export const ALTERNATE_PAGES = [2, 4, 6] as const;

/** A page number is at most this many words of a line ("Page 3 of 12"). */
const NUMBER_WORDS = 4;

interface PlacedNumber {
    text: string;
    box: Box;
    runPages: number;
    labels: boolean;
}

/** Text as page numbers are compared: digits normalized, spacing and outer marks dropped. */
const numberKey = (text: string) =>
    normalizeDigits(text).toLowerCase().replace(/\s+/gu, "").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");

/** Whether two boxes stand in one row: they share half the lower one's height. */
const inRow = (a: Box, b: Box) =>
    Math.min(a.b, b.b) - Math.max(a.t, b.t) >= 0.5 * Math.min(a.b - a.t, b.b - b.t);

/** Whether the first or last words of `text` are the number. */
function placeInText(text: string, key: string): { start: boolean; end: boolean } {
    const words = text.trim().split(/\s+/u);
    const at = (part: string[]) => numberKey(part.join("")) === key;
    let start = false;
    let end = false;
    for (let n = 1; n <= Math.min(NUMBER_WORDS, words.length); n++) {
        start ||= at(words.slice(0, n));
        end ||= at(words.slice(-n));
    }
    return { start, end };
}

/** The page's printed page numbers, upright. */
function placeNumbers(page: DraftPage, numbers: readonly PrintedPageNumber[]): PlacedNumber[] {
    const { rotation, sourceWidth, sourceHeight } = page.frame ?? { rotation: 0 as const, sourceWidth: page.width, sourceHeight: page.height };
    return numbers.flatMap(({ text, bbox, runPages, labels }) => {
        const key = numberKey(text);
        return key ? [{ text: key, box: rotateBBox(bbox, rotation, sourceWidth, sourceHeight), runPages, labels }] : [];
    });
}

function numberEvidence(item: DraftItem, numbers: readonly PlacedNumber[]): Pick<ItemMarginEvidence, "number" | "besideNumber"> {
    let held: HeldPageNumber | undefined;
    let beside = false;
    const lines = item.lines.length > 1 ? [item.lines[0], item.lines[item.lines.length - 1]] : item.lines;
    for (const number of numbers) {
        for (const line of lines) {
            if (!inRow(line.bbox, number.box)) continue;
            beside = true;
            const place = placeInText(line.text, number.text);
            if (!place.start && !place.end) continue;
            // A number of the run that labels pages counts before others, then one of the longer run.
            const better = !held || (number.labels !== held.labels ? number.labels : number.runPages > held.runPages);
            if (better) held = { runPages: number.runPages, labels: number.labels, ...place };
        }
    }
    return { ...(held ? { number: held } : {}), besideNumber: beside && !held };
}

function repeatEvidence(item: DraftItem, page: DraftPage, study: MarginStudy): Pick<ItemMarginEvidence, "repeatPages" | "repeatNear" | "repeatAlternate"> {
    const none = { repeatPages: 0, repeatNear: 0, repeatAlternate: 0 };
    const first = item.lines[0];
    if (!first) return none;
    const bands = repeatBands(first.bbox, page);
    const key = bands.length > 0 ? maskedKey(first.text) : null;
    if (key === null) return none;
    let best = none;
    for (const band of bands) {
        const pages = study.repeats.get(repeatId(band, key));
        if (!pages) continue;
        const others = pages.filter((p) => p !== page.pageIndex);
        if (others.length <= best.repeatPages) continue;
        const distances = others.map((p) => Math.abs(p - page.pageIndex));
        best = {
            repeatPages: others.length,
            repeatNear: distances.filter((d) => d <= NEAR_PAGES).length,
            repeatAlternate: distances.filter((d) => (ALTERNATE_PAGES as readonly number[]).includes(d)).length,
        };
    }
    return best;
}

/** Margin evidence of every page of a document, or undefined without a margin study. */
export function marginEvidence(doc: DraftDocument): PageMarginEvidence[] | undefined {
    const study = doc.marginStudy;
    if (!study) return undefined;
    const numbers = doc.numbering ? printedPageNumbers(doc.numbering) : undefined;
    return doc.pages.map((page) => {
        const area = study.areas.get(uprightSizeKey(page));
        const placed = placeNumbers(page, numbers?.get(page.pageIndex) ?? []);
        return {
            area: area ? [area.l, area.t, area.r, area.b] : null,
            lineGap: study.pages.get(page.pageIndex)?.lineGap ?? 0,
            items: page.items.map((item) => ({
                isolated: item.isolated !== undefined,
                ...numberEvidence(item, placed),
                ...repeatEvidence(item, page, study),
            })),
        };
    });
}
