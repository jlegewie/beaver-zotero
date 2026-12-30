import { describe, expect, it } from "vitest";

import { DEFAULT_MARGIN_ZONE, bboxFromXYWH, type RawLine, type RawPageData, type StyleProfile } from "@beaver/agent-core/extract/types";
import { findPageNumbering, numberingLabels, pageEdgeRowObservations, printedPageNumbers } from "../../../src/beaver-extract/derivedPageLabels";
import { FEATURES, FEATURES_V3, FEATURE_VERSION, MARGIN_FEATURES, itemTypeFeatureNames, itemTypeFeatures } from "../../../src/beaver-extract/itemTypes/features";
import { buildTypedDocument } from "../../../src/beaver-extract/itemTypes/input";
import { rowPageLine } from "../../../src/beaver-extract/LineDetector";
import { marginEvidence } from "../../../src/beaver-extract/margins/marginEvidence";
import { studyMargins } from "../../../src/beaver-extract/margins/marginStudy";
import type { DraftItem } from "../../../src/beaver-extract/pipeline/draftItems";
import type { DraftDocument } from "../../../src/beaver-extract/pipeline/itemPasses";

const PAGES = 12;

const line = (text: string, x: number, y: number, w = text.length * 5): RawLine => ({
    text,
    bbox: bboxFromXYWH(x, y, w, 12, "top-left"),
    wmode: 0,
    x,
    y,
    rotation: 0,
    font: { name: "Test", family: "Test", size: 10, weight: "normal", style: "normal" },
});

const LETTERS = "abcdefghijklmnopqrstuvwxyz";
/** Prose that no other line repeats. */
const prose = (page: number, row: number) =>
    `Running text ${LETTERS[page]}${LETTERS[row % 26]}${LETTERS[Math.floor(row / 26)]} that fills a line of the page from one edge to the other`;

/** Lines of each page: an alternating head with the page number in its row, and body text. */
function pageLines(p: number): RawLine[][] {
    const even = p % 2 === 0;
    const number = String(p + 31);
    const head = even
        ? [line(number, 72, 40), line("The Whole Book", 200, 40)]
        : [line(`Chapter ${LETTERS[p]}`, 72, 40), line(number, 500, 40)];
    return [head, ...Array.from({ length: 40 }, (_, i) => [line(prose(p, i), 72, 90 + i * 14, 440)])];
}

function document(): DraftDocument {
    const pages = Array.from({ length: PAGES }, (_, p) => pageLines(p));
    const raw = pages.map((rows, pageIndex) => ({
        pageIndex,
        pageNumber: pageIndex + 1,
        width: 612,
        height: 792,
        blocks: rows.flat().map((l) => ({ type: "text", bbox: l.bbox, lines: [l] })),
    })) as unknown as RawPageData[];
    const itemOf = (lines: RawLine[], isolated?: DraftItem["isolated"]): DraftItem => {
        const row = rowPageLine(lines, 0);
        return { kind: "text", lines: [row], roles: [null], columnIndex: 0, bbox: row.bbox, text: row.text, ...(isolated ? { isolated } : {}) };
    };
    return {
        pages: pages.map(([head, ...body], pageIndex) => ({
            pageIndex,
            width: 612,
            height: 792,
            // The number and the head's text as two items, then the body.
            items: [...head.map((l) => itemOf([l], { side: "top", block: 0 })), ...body.map((l) => itemOf(l))],
            columns: [bboxFromXYWH(72, 90, 440, 560, "top-left")],
        })),
        pageCount: PAGES,
        styleProfile: { primaryBodyStyle: { size: 10, font: "Test", bold: false, italic: false } } as unknown as StyleProfile,
        marginAnalysis: { elements: new Map(), counts: {} } as unknown as DraftDocument["marginAnalysis"],
        analysisPageIndices: raw.map((page) => page.pageIndex),
        marginStudy: studyMargins({ pages: raw, rotationOf: () => 0 }),
        numbering: findPageNumbering(pageEdgeRowObservations(raw, undefined, DEFAULT_MARGIN_ZONE), PAGES),
    };
}

describe("printed page numbers", () => {
    it("lists the numbers of the run that labels the pages", () => {
        const { numbering } = document();
        const numbers = printedPageNumbers(numbering!);
        expect([...numbers.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: PAGES }, (_, p) => p));
        for (const [p, found] of numbers) {
            expect(found.every((n) => n.text === String(p + 31) && n.runPages === PAGES && n.labels)).toBe(true);
        }
        expect(numberingLabels(numbering!)[3]).toBe("34");
    });
});

describe("margin evidence", () => {
    it("tells the page number from the text beside it", () => {
        const [first] = marginEvidence(document())!;
        expect(first.items[0]).toMatchObject({ isolated: true, number: { start: true, end: true, runPages: PAGES, labels: true }, besideNumber: false });
        expect(first.items[1]).toMatchObject({ isolated: true, besideNumber: true });
        expect(first.items[1].number).toBeUndefined();
        expect(first.items[2]).toMatchObject({ isolated: false, besideNumber: false, repeatPages: 0 });
    });

    it("counts a head that alternates between left and right pages", () => {
        const evidence = marginEvidence(document())!;
        // Page 4: the head stands on pages 0, 2, 6, 8 and 10 as well.
        expect(evidence[4].items[1]).toMatchObject({ repeatPages: 5, repeatNear: 2, repeatAlternate: 5 });
    });

    it("needs a margin study", () => {
        expect(marginEvidence({ ...document(), marginStudy: undefined })).toBeUndefined();
    });
});

describe("item-type features version 3", () => {
    const column = (name: string) => FEATURES_V3.indexOf(name);

    it("adds its group after version 2's columns, which keep their values", () => {
        expect(itemTypeFeatureNames(FEATURE_VERSION)).toBe(FEATURES);
        expect(itemTypeFeatureNames(3)).toEqual([...FEATURES, ...MARGIN_FEATURES]);
        expect(() => itemTypeFeatureNames(4)).toThrow(/version 4/);
        const doc = document();
        const v2 = itemTypeFeatures(buildTypedDocument(doc));
        const v3 = itemTypeFeatures(buildTypedDocument(doc, { margin: true }), 3);
        expect(v3.map((page) => page.map((row) => row.slice(0, FEATURES.length)))).toEqual(v2);
        expect(v3[0][0]).toHaveLength(FEATURES_V3.length);
    });

    it("describes a margin row and a body line", () => {
        const rows = itemTypeFeatures(buildTypedDocument(document(), { margin: true }), 3);
        const [number, head, body] = rows[4];
        expect([number[column("isolated")], number[column("numberRun")], number[column("numberFirst")], number[column("numberLast")]]).toEqual([1, 1, 1, 1]);
        expect([head[column("numberRun")], head[column("besideNumber")]]).toEqual([0, 1]);
        expect(head[column("bandRepeat")]).toBeCloseTo(5 / 11, 3);
        expect(head[column("bandRepeatAlternate")]).toBe(1);
        // The head ends 38 pt above the body area; line gap 2 pt.
        expect(head[column("aboveArea")]).toBeCloseTo(3.8 / 20, 3);
        expect(head[column("spaceBelow")]).toBeCloseTo(0.36, 3);
        expect(body[column("aboveArea")]).toBeLessThan(0);
        expect(body[column("spaceBelow")]).toBe(0);
        expect([body[column("isolated")], body[column("bandRepeat")], body[column("topRank")]]).toEqual([0, 0, 0.2]);
    });

    it("leaves the margin features missing without a margin study", () => {
        const rows = itemTypeFeatures(buildTypedDocument({ ...document(), marginStudy: undefined }, { margin: true }), 3);
        expect(rows[0][0].slice(-MARGIN_FEATURES.length).every(Number.isNaN)).toBe(true);
    });

    it.each(["2. 2 膜分离法", "（一）背景", "三、方法", "第三章 方法", "1．方法", "제2장 이론"])("reads %s as a numbered title in version 3 only", (text) => {
        const doc = document();
        doc.pages[0].items[2].text = text;
        const v2 = itemTypeFeatures(buildTypedDocument(doc));
        const v3 = itemTypeFeatures(buildTypedDocument(doc, { margin: true }), 3);
        expect([v2[0][2][column("sectionNumber")], v3[0][2][column("sectionNumber")]]).toEqual([0, 1]);
    });

    it("doesn't read a count of months as a numbered title", () => {
        const doc = document();
        doc.pages[0].items[2].text = "12月的结果";
        expect(itemTypeFeatures(buildTypedDocument(doc, { margin: true }), 3)[0][2][column("sectionNumber")]).toBe(0);
    });
});
