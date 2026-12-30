/**
 * Margin study: what a document's pages have in common around their text.
 *
 * One pass over the pages, before any page is segmented, finds where the body
 * text usually stands on pages of each size (`BodyArea`), how far apart its
 * lines are set, and which margin texts repeat from page to page once their
 * numbers are masked. `isolatedRows.ts` reads it to tell margin rows that
 * stand apart from the text, and the item-type features describe rows by it.
 *
 * Geometry is in each page's upright working frame (`PageRotationNormalizer`).
 *
 * Worker-safe: imports only sibling modules and agent-core types.
 */

import type { RawLine, RawPageData } from "@beaver/agent-core/extract/types";
import { median } from "../features/geometry";
import { CJK_LETTERS } from "../features/text";
import { emOf, normalizeDigits } from "../MarginFilter";
import { rotateRawPage, type RotationAngle } from "../PageRotationNormalizer";

export interface Box {
    l: number;
    t: number;
    r: number;
    b: number;
}

/** A line of a page: the page's own (`source`) and in the upright frame. */
export interface StudyLine {
    source: RawLine;
    upright: RawLine;
}

/** Lines standing side by side, left to right. */
export interface StudyRow {
    lines: StudyLine[];
    box: Box;
    /** The row's type size. */
    em: number;
}

/** Where body text usually stands on pages of one size. */
export interface BodyArea extends Box {
    /** Pages it was read from. */
    pages: number;
}

/** One page of the study. */
export interface StudiedPage {
    pageIndex: number;
    rotation: RotationAngle;
    /** Size of the upright frame. */
    width: number;
    height: number;
    /** Rows of upright text, top to bottom. */
    rows: StudyRow[];
    /** Text set sideways in the upright frame. */
    sideways: StudyLine[];
    /** Usual gap between the page's lines of text, in points (at least the document's where the page has few). */
    lineGap: number;
    /** Type size of the page's text (the document's where the page has none). */
    em: number;
}

/**
 * Where a document's lines start or end: for each position across the page, in
 * whole points, the pages with a line there and how far the longest of them
 * reaches (its other end).
 */
export type LineEnds = ReadonlyMap<number, ReadonlyMap<number, number>>;

export interface MarginStudy {
    pages: ReadonlyMap<number, StudiedPage>;
    /** By `uprightSizeKey`; absent for sizes without a page of running text. */
    areas: ReadonlyMap<string, BodyArea>;
    /** Left and right ends of the upright lines, by `uprightSizeKey`. */
    lineEnds: ReadonlyMap<string, { left: LineEnds; right: LineEnds }>;
    /**
     * Pages each masked margin text stands on, ascending (`repeatId`): the texts
     * of rows, and of the lines of rows with several.
     */
    repeats: ReadonlyMap<string, readonly number[]>;
}

/** The part of a page a repeated text is counted in. */
export type RepeatBand = "top" | "bottom" | "left" | "right";

/** Text taller than this many of its ems is no line of text (a watermark set across the page). */
const MAX_LINE_EMS = 4;
/** A line of running text holds this many characters, or this many of a script without word spaces. */
const WORDY_CHARS = 20;
const WORDY_CJK_CHARS = 10;
const CJK_RE = new RegExp(`[${CJK_LETTERS}]`, "u");
/** Lines of running text are at most this many line heights apart. */
const MAX_LINE_GAP = 2;
/** Line gaps a page needs for a line gap of its own. */
const MIN_PAGE_GAPS = 5;
/** Rows at line spacing that make a block of body text, and how many of them run on. */
const BLOCK_ROWS = 3;
const BLOCK_WORDY_ROWS = 2;
/** Share of pages whose text may reach past the usual body area. */
const AREA_QUANTILE = 0.1;
/** A margin text on this many pages is no body text. */
export const REPEAT_PAGES = 3;
/** Repeated margin text is looked for in this share of the page's height and width. */
const REPEAT_BAND = 0.18;
/** Longest masked text compared across pages. */
const REPEAT_MAX_CHARS = 200;
/** Text this much further apart than the page's lines, in em, is set apart from them. */
export const SET_APART_EMS = 0.3;

const ROMAN_WORD_RE = /(?<![\p{L}\p{N}])m{0,3}(?:cm|cd|d?c{0,3})(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})(?![\p{L}\p{N}])/gu;

/** Pages with one upright size share a body area. */
export function uprightSizeKey(page: { width: number; height: number }): string {
    return `${Math.round(page.width)}x${Math.round(page.height)}`;
}

/**
 * Text as it is compared from page to page: case and spacing dropped, digits
 * and roman numerals masked. Null for text without letters besides its numbers,
 * which says nothing about repetition, and for long text.
 */
export function maskedKey(text: string): string | null {
    if (text.length > REPEAT_MAX_CHARS) return null;
    const key = normalizeDigits(text)
        .toLowerCase()
        .replace(ROMAN_WORD_RE, (word) => (word ? "#" : ""))
        .replace(/\d+/gu, "#")
        .replace(/\s+/gu, "");
    return /\p{L}{2}|\p{Lo}/u.test(key) ? key : null;
}

/** A number standing alone, whatever marks it is set between: a page number in a margin. */
export function isBareNumber(text: string): boolean {
    return text.length <= 12 && /^[^\p{L}\p{N}]*(?:\p{N}+|[ivxlcdm]+)[^\p{L}\p{N}]*$/iu.test(text);
}

export const repeatId = (band: RepeatBand, key: string): string => `${band}|${key}`;

/** The bands of `page` that `box` stands in, for counting repeated text. */
export function repeatBands(box: Box, page: { width: number; height: number }): RepeatBand[] {
    const bands: RepeatBand[] = [];
    if (box.b <= REPEAT_BAND * page.height) bands.push("top");
    if (box.t >= (1 - REPEAT_BAND) * page.height) bands.push("bottom");
    if (box.r <= REPEAT_BAND * page.width) bands.push("left");
    if (box.l >= (1 - REPEAT_BAND) * page.width) bands.push("right");
    return bands;
}

export function rowText(row: StudyRow): string {
    return row.lines.map(({ upright }) => upright.text.trim()).join(" ").replace(/\s+/gu, " ").trim();
}

export function unionOf(boxes: readonly Box[]): Box {
    const out = { l: Infinity, t: Infinity, r: -Infinity, b: -Infinity };
    for (const box of boxes) {
        out.l = Math.min(out.l, box.l);
        out.t = Math.min(out.t, box.t);
        out.r = Math.max(out.r, box.r);
        out.b = Math.max(out.b, box.b);
    }
    return out;
}

/** Lines grouped into rows: a line joins the row it shares at least half its height with. */
export function groupIntoRows(lines: readonly StudyLine[]): StudyRow[] {
    const sorted = [...lines].sort((a, b) => a.upright.bbox.t - b.upright.bbox.t);
    const rows: StudyRow[] = [];
    for (const line of sorted) {
        const { bbox } = line.upright;
        const row = rows[rows.length - 1];
        if (row) {
            const overlap = Math.min(row.box.b, bbox.b) - Math.max(row.box.t, bbox.t);
            if (overlap >= 0.5 * Math.min(bbox.b - bbox.t, row.box.b - row.box.t)) {
                row.lines.push(line);
                row.box = unionOf([row.box, bbox]);
                continue;
            }
        }
        rows.push({ lines: [line], box: { l: bbox.l, t: bbox.t, r: bbox.r, b: bbox.b }, em: 0 });
    }
    for (const row of rows) {
        row.lines.sort((a, b) => a.upright.bbox.l - b.upright.bbox.l);
        row.em = median(row.lines.map(({ upright }) => emOf(upright)));
    }
    return rows;
}

/** A line of running text rather than a label, a number or a head. */
export function isWordy(line: RawLine): boolean {
    const n = line.text.trim().length;
    return n >= WORDY_CHARS || (n >= WORDY_CJK_CHARS && CJK_RE.test(line.text));
}

/**
 * Gaps between lines of running text and the next line below each. Lines are
 * paired by position: a loosely set page has a text block per line.
 */
function runningLineGaps(rows: readonly StudyRow[]): number[] {
    const gaps: number[] = [];
    rows.forEach((row, k) => {
        for (const { upright: line } of row.lines) {
            if (!isWordy(line)) continue;
            const a = line.bbox;
            for (let j = k + 1; j < rows.length; j++) {
                const below = rows[j].lines.filter(({ upright: { bbox: b } }) => Math.min(a.r, b.r) - Math.max(a.l, b.l) >= 0.5 * Math.min(a.r - a.l, b.r - b.l));
                if (below.length === 0) continue;
                const gap = Math.min(...below.map(({ upright }) => upright.bbox.t)) - a.b;
                if (gap <= MAX_LINE_GAP * (a.b - a.t)) gaps.push(gap);
                break;
            }
        }
    });
    return gaps;
}

/**
 * Blocks of body text of a page: rows at line spacing, enough of them running
 * on, without the margin rows `isRepeated` names (page numbers, repeated text).
 */
function bodyBlocks(page: StudiedPage, isRepeated: (row: StudyRow) => boolean): StudyRow[][] {
    const blocks: StudyRow[][] = [];
    let current: StudyRow[] = [];
    let bottom = -Infinity;
    const close = () => {
        if (current.length >= BLOCK_ROWS && current.filter((row) => row.lines.some(({ upright }) => isWordy(upright))).length >= BLOCK_WORDY_ROWS) {
            blocks.push(current);
        }
        current = [];
    };
    for (const row of page.rows) {
        if (isRepeated(row)) continue;
        if (row.box.t - bottom > page.lineGap + SET_APART_EMS * page.em) close();
        current.push(row);
        bottom = Math.max(bottom, row.box.b);
    }
    close();
    return blocks;
}

/** `MarginStudy.lineEnds` of the pages. */
function findLineEnds(pages: Iterable<StudiedPage>): Map<string, { left: LineEnds; right: LineEnds }> {
    const sizes = new Map<string, { left: Map<number, Map<number, number>>; right: Map<number, Map<number, number>> }>();
    for (const page of pages) {
        const key = uprightSizeKey(page);
        let ends = sizes.get(key);
        if (!ends) sizes.set(key, (ends = { left: new Map(), right: new Map() }));
        const add = (side: Map<number, Map<number, number>>, end: number, reach: number, longest: (a: number, b: number) => number) => {
            const at = Math.round(end);
            let reaches = side.get(at);
            if (!reaches) side.set(at, (reaches = new Map()));
            reaches.set(page.pageIndex, longest(reaches.get(page.pageIndex) ?? reach, reach));
        };
        for (const row of page.rows) {
            for (const { upright: { bbox } } of row.lines) {
                add(ends.left, bbox.l, bbox.r, Math.max);
                add(ends.right, bbox.r, bbox.l, Math.min);
            }
        }
    }
    return sizes;
}

/** The `share` smallest value of `values`. */
function quantile(values: readonly number[], share: number): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(share * (sorted.length - 1))];
}

export interface MarginStudyInput {
    pages: readonly RawPageData[];
    /** Each page's text orientation (`detectDominantTextOrientation`). */
    rotationOf(page: RawPageData): RotationAngle;
}

export function studyMargins({ pages, rotationOf }: MarginStudyInput): MarginStudy {
    const studied = new Map<number, StudiedPage>();
    const ownGaps = new Map<number, number[]>();
    const allGaps: number[] = [];
    const allEms: number[] = [];
    const ems = new Map<number, number[]>();
    for (const page of pages) {
        const rotation = rotationOf(page);
        const upright = rotateRawPage(page, rotation).page;
        const lines: StudyLine[] = [];
        const sideways: StudyLine[] = [];
        const pageEms: number[] = [];
        page.blocks.forEach((block, b) => {
            if (block.type !== "text") return;
            const turned = upright.blocks[b].lines ?? [];
            (block.lines ?? []).forEach((source, k) => {
                const line = turned[k];
                if (!line.text.trim() || !(line.bbox.b > line.bbox.t)) return;
                if ((line.rotation ?? 0) !== rotation || line.wmode === 1) {
                    sideways.push({ source, upright: line });
                    return;
                }
                const em = emOf(line);
                if (line.bbox.b - line.bbox.t > MAX_LINE_EMS * em) return;
                lines.push({ source, upright: line });
                if (isWordy(line)) pageEms.push(em);
            });
        });
        const rows = groupIntoRows(lines);
        const gaps = runningLineGaps(rows);
        ownGaps.set(page.pageIndex, gaps);
        ems.set(page.pageIndex, pageEms);
        for (const gap of gaps) allGaps.push(gap);
        for (const em of pageEms) allEms.push(em);
        studied.set(page.pageIndex, {
            pageIndex: page.pageIndex,
            rotation,
            width: upright.width,
            height: upright.height,
            rows,
            sideways,
            lineGap: 0,
            em: 0,
        });
    }
    const documentGap = median(allGaps);
    const documentEm = median(allEms) || 10;
    const repeats = new Map<string, number[]>();
    for (const page of studied.values()) {
        const gaps = ownGaps.get(page.pageIndex)!;
        // A page with few lines may be set as loosely as they are, or as the document is.
        page.lineGap = gaps.length >= MIN_PAGE_GAPS ? median(gaps) : gaps.length > 0 ? Math.max(median(gaps), documentGap) : documentGap;
        page.em = median(ems.get(page.pageIndex)!) || documentEm;
        const count = (box: Box, text: string) => {
            const bands = repeatBands(box, page);
            const key = bands.length > 0 ? maskedKey(text) : null;
            if (key === null) return;
            for (const band of bands) {
                const id = repeatId(band, key);
                const seen = repeats.get(id);
                if (!seen) repeats.set(id, [page.pageIndex]);
                else if (seen[seen.length - 1] !== page.pageIndex) seen.push(page.pageIndex);
            }
        };
        for (const row of page.rows) {
            if (repeatBands(row.box, page).length === 0) continue;
            count(row.box, rowText(row));
            // A head can share its row with other text on some pages.
            if (row.lines.length > 1) for (const { upright } of row.lines) count(row.box, upright.text);
        }
        for (const { upright } of page.sideways) count(upright.bbox, upright.text);
    }
    const isRepeated = (page: StudiedPage) => (row: StudyRow) => {
        const bands = repeatBands(row.box, page);
        if (bands.length === 0) return false;
        const text = rowText(row);
        if (isBareNumber(text)) return true;
        const onOtherPages = (part: string) => {
            const key = maskedKey(part);
            return key !== null && bands.some((band) => (repeats.get(repeatId(band, key))?.length ?? 0) >= REPEAT_PAGES);
        };
        return onOtherPages(text) || (row.lines.length > 1 && row.lines.some(({ upright }) => isWordy(upright) && onOtherPages(upright.text)));
    };
    const extents = new Map<string, Box[]>();
    for (const page of studied.values()) {
        const blocks = bodyBlocks(page, isRepeated(page)).flat();
        if (blocks.length === 0) continue;
        const { t, b } = unionOf(blocks.map((row) => row.box));
        const { l, r } = unionOf(blocks.flatMap((row) => row.lines.filter(({ upright }) => isWordy(upright)).map(({ upright }) => upright.bbox)));
        const key = uprightSizeKey(page);
        const seen = extents.get(key);
        if (seen) seen.push({ l, t, r, b });
        else extents.set(key, [{ l, t, r, b }]);
    }
    const areas = new Map<string, BodyArea>();
    for (const [key, boxes] of extents) {
        areas.set(key, {
            l: quantile(boxes.map((box) => box.l), AREA_QUANTILE),
            t: quantile(boxes.map((box) => box.t), AREA_QUANTILE),
            r: -quantile(boxes.map((box) => -box.r), AREA_QUANTILE),
            b: -quantile(boxes.map((box) => -box.b), AREA_QUANTILE),
            pages: boxes.length,
        });
    }
    return { pages: studied, areas, lineEnds: findLineEnds(studied.values()), repeats };
}
