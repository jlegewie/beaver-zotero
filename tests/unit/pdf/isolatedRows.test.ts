import { describe, expect, it } from "vitest";

import { DEFAULT_MARGIN_ZONE, bboxFromXYWH, type RawLine, type RawPageData } from "@beaver/agent-core/extract/types";
import { addIsolatedItems, findIsolatedRows, isolatedRowsPass, type IsolatedRows } from "../../../src/beaver-extract/margins/isolatedRows";
import { maskedKey, studyMargins, uprightSizeKey } from "../../../src/beaver-extract/margins/marginStudy";
import type { DraftItem, DraftItemKind, DraftPage } from "../../../src/beaver-extract/pipeline/draftItems";
import type { DraftDocument, PassContext } from "../../../src/beaver-extract/pipeline/itemPasses";

const PROSE = "Ordinary running text that fills a line of the page from edge to edge";
const EM = 10;

interface Placed {
    text: string;
    x?: number;
    y: number;
    w?: number;
    h?: number;
    rotation?: 0 | 90 | 180 | 270;
    size?: number;
}

const line = ({ text, x = 72, y, w = text.length * 5, h = 12, rotation = 0, size = EM }: Placed): RawLine => ({
    text,
    bbox: bboxFromXYWH(x, y, w, h, "top-left"),
    wmode: 0,
    x,
    y,
    rotation,
    font: { name: "Test", family: "Test", size, weight: "normal", style: "normal" },
});

/** A page with one text block per line. */
const page = (pageIndex: number, lines: readonly Placed[], width = 612, height = 792): RawPageData => ({
    pageIndex,
    pageNumber: pageIndex + 1,
    width,
    height,
    blocks: lines.map((spec) => {
        const l = line(spec);
        return { type: "text", bbox: l.bbox, lines: [l] };
    }),
}) as unknown as RawPageData;

/** A word no other line has: text that repeats from page to page is no body text. */
let serial = 0;
const word = () => `w${(serial++).toString(26).replace(/\d/g, (d) => "qrstuvwxyz"[Number(d)])}w`;

/** `count` lines of prose from `top`, a line every `step` points. */
const prose = (top: number, count: number, step = 14): Placed[] =>
    Array.from({ length: count }, (_, i) => ({ text: `${PROSE} ${word()}`, y: top + i * step, w: 440 }));

function isolate(pages: RawPageData[], pageIndex = 0, rotation: 0 | 90 | 180 | 270 = 0): IsolatedRows {
    return findIsolatedRows(studyMargins({ pages, rotationOf: () => rotation }), pageIndex, DEFAULT_MARGIN_ZONE);
}

const texts = (found: IsolatedRows) => found.rows.map((row) => `${row.side}: ${row.lines.map((l) => l.source.text).join(" | ")}`);

describe("isolated margin rows", () => {
    it("isolates a running head and a page number set apart from the text", () => {
        const pages = [0, 1, 2].map((i) => page(i, [{ text: "Running head", y: 40 }, ...prose(90, 45), { text: String(i + 1), x: 300, y: 750 }]));
        expect(texts(isolate(pages, 1))).toEqual(["top: Running head", "bottom: 2"]);
    });

    it.each([14, 18, 26])("never isolates a body line %i points under the line above it", (step) => {
        // The body starts and ends deep in the margins on every page.
        const pages = [0, 1, 2, 3].map((i) => page(i, prose(24, Math.floor(740 / step), step)));
        for (let i = 0; i < pages.length; i++) expect(isolate(pages, i).rows).toEqual([]);
    });

    it("never isolates a short body line at line spacing, on pages where the text runs further than usual", () => {
        const usual = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => page(i, prose(90, 40)));
        const long = page(11, [{ text: "retreat", y: 34 }, ...prose(48, 48), { text: "end.", y: 48 + 48 * 14 }]);
        expect(isolate([...usual, long], 11).rows).toEqual([]);
    });

    it("keeps a paragraph's last line under a gap when it stands where body text usually does", () => {
        const usual = [0, 1, 2, 3].map((i) => page(i, prose(60, 48)));
        const short = page(4, [...prose(60, 44), { text: "A closing line.", y: 60 + 46 * 14 }]);
        expect(isolate([...usual, short], 4).rows).toEqual([]);
    });

    it("isolates two rows of a head as one block, and rows a gap apart as two", () => {
        const pages = [0, 1, 2].map((i) => page(i, [
            { text: "Journal of Tests", y: 24 },
            { text: "Volume twelve", y: 38 },
            ...prose(90, 42),
            { text: "A notice", y: 720 },
            { text: "7", y: 760 },
        ]));
        expect(isolate(pages).rows.map((row) => [row.side, row.block])).toEqual([["top", 0], ["top", 0], ["bottom", 1], ["bottom", 2]]);
    });

    it("joins lines side by side into one row", () => {
        const pages = [0, 1, 2].map((i) => page(i, [{ text: "12", y: 40 }, { text: "Author", x: 400, y: 41 }, ...prose(90, 45)]));
        expect(texts(isolate(pages))).toEqual(["top: 12 | Author"]);
    });

    it("isolates numbers beside the text, and sideways text in a side margin", () => {
        const numbers = Array.from({ length: 5 }, (_, i) => ({ text: String(5 * (i + 1)), x: 40, y: 90 + 5 * i * 14 }));
        const stamp: Placed = { text: "Downloaded today", x: 590, y: 200, w: 10, h: 200, rotation: 90 };
        const pages = [0, 1, 2].map((i) => page(i, [...prose(90, 40), ...numbers, stamp]));
        const found = isolate(pages);
        expect(texts(found)).toEqual(["left: 5", "left: 10", "left: 15", "left: 20", "left: 25", "right: Downloaded today"]);
    });

    it("never isolates the short last line of a sidebar at line spacing to the lines above it", () => {
        const usual = [0, 1, 2, 3].map((i) => page(i, prose(90, 40).map((l) => ({ ...l, x: 160 }))));
        const sidebar = [{ text: `Citation ${word()}`, y: 300, w: 100 }, { text: `${word()}`, y: 314, w: 95 }, { text: "ends.", y: 328, w: 20 }].map((l) => ({ ...l, x: 36 }));
        const first = page(4, [...prose(90, 40).map((l) => ({ ...l, x: 160 })), ...sidebar]);
        expect(isolate([...usual, first], 4).rows).toEqual([]);
    });

    it("leaves the numbers of a reference list with their entries", () => {
        // Numbers in the margin, as wide as the text of the list's first page and its heading.
        const usual = [0, 1, 2, 3].map((i) => page(i, prose(90, 40).map((l) => ({ ...l, x: 160 }))));
        const entries = (from: number, top: number, count: number): Placed[] =>
            Array.from({ length: count }, (_, i) => [
                { text: `${from + i}.`, x: from + i < 10 ? 41 : 36, y: top + i * 28, w: from + i < 10 ? 8 : 13 },
                { text: `${PROSE} ${word()}`, x: 64, y: top + i * 28, w: 480 },
                { text: `${PROSE} ${word()}`, x: 64, y: top + i * 28 + 14, w: 300 },
            ]).flat();
        const heading = (text: string) => ({ text, x: 36, y: 120, w: 70 });
        const pages = [
            ...usual,
            page(4, [{ text: `${PROSE} ${word()}`, x: 36, y: 90, w: 480 }, heading("References"), ...entries(1, 150, 20)]),
            page(5, [{ text: `${PROSE} ${word()}`, x: 36, y: 90, w: 480 }, ...entries(21, 150, 20)]),
            page(6, entries(41, 90, 20)),
        ];
        for (const i of [4, 5, 6]) expect(texts(isolate(pages, i))).toEqual([]);
    });

    it("isolates line numbers on a page whose table reaches as far out as they do", () => {
        const numbered = (i: number, extra: Placed[] = []) => page(i, [
            ...prose(90, 30),
            ...Array.from({ length: 30 }, (_, k) => ({ text: String(i * 30 + k + 1), x: 36, y: 90 + k * 14, w: 14 })),
            ...extra,
        ]);
        const pages = [0, 1, 2].map((i) => numbered(i));
        pages.push(numbered(3, [{ text: `${PROSE} ${word()}`, x: 20, y: 600, w: 570 }]));
        for (const i of [0, 3]) expect(isolate(pages, i).rows.filter((row) => row.side === "left")).toHaveLength(30);
    });

    it.each([[110, 1], [66, 5]])("isolates a mark beside text that starts at %i, where tables from page %i on start too", (x, from) => {
        const pages = [0, 1, 2, 3, 4, 5, 6].map((i) => page(i, [
            ...prose(90, 30).map((l) => ({ ...l, x })),
            i >= from ? { text: `${PROSE} ${word()}`, x: 20, y: 600, w: 500 } : { text: "19,2", x: 20, y: 146, w: 20 },
        ]));
        for (let i = 0; i < from; i++) expect(texts(isolate(pages, i))).toEqual(["left: 19,2"]);
    });

    it("doesn't take the first letters of the text for a side margin", () => {
        const pages = [0, 1, 2].map((i) => page(i, [...prose(90, 40), { text: "(a)", x: 58, y: 90, w: 10 }]));
        expect(isolate(pages).rows).toEqual([]);
    });

    it("reads a page set sideways in its text's own frame", () => {
        // Text writes downward: the head stands at the page's right edge.
        const turned = (pageIndex: number) => page(pageIndex, [
            { text: "Running head", x: 560, y: 72, w: 12, h: 60, rotation: 90 },
            ...Array.from({ length: 30 }, (_, i): Placed => ({ text: `${PROSE} ${word()}`, x: 500 - 14 * i, y: 72, w: 12, h: 440, rotation: 90 })),
        ]);
        const found = isolate([turned(0), turned(1), turned(2)], 0, 90);
        expect(texts(found)).toEqual(["top: Running head"]);
    });

    it("sets text outside the page aside", () => {
        const pages = [0, 1, 2].map((i) => page(i, [{ text: "Printer's mark", y: -40 }, ...prose(90, 45)]));
        const found = isolate(pages);
        expect(found.rows).toEqual([]);
        expect(found.offPage.map((l) => l.text)).toEqual(["Printer's mark"]);
    });

    it("isolates nothing on a page without other text or a known body area", () => {
        expect(isolate([page(0, [{ text: "Alone", y: 40 }])]).rows).toEqual([]);
    });
});

describe("isolated rows that wrap", () => {
    /** The rows under a gap below the text of a page, whose usual body area ends above them. */
    const below = (lines: readonly Placed[]) => {
        const usual = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((i) => page(i, prose(90, 40)));
        return isolate([...usual, page(11, [...prose(90, 40), ...lines])], 11).rows.map((row) => [row.lines[0].source.text.split(" ")[0], row.continues ?? false]);
    };
    const full = (first: string, y: number, over: Partial<Placed> = {}): Placed => ({ text: `${first} ${PROSE}`, y, w: 440, ...over });

    it("runs a line on that fills the column", () => {
        expect(below([full("Opening", 700), full("middle", 714), { text: "closing words.", y: 728 }]))
            .toEqual([["Opening", false], ["middle", true], ["closing", true]]);
    });

    it("runs a broken word on wherever its line ends", () => {
        expect(below([{ text: "A caption that ends in a com-", y: 700, w: 200 }, { text: "pound word", x: 110, y: 714 }]))
            .toEqual([["A", false], ["pound", true]]);
    });

    it.each<[string, Placed, Placed]>([
        ["a line that ends short of the column", full("Short", 700, { w: 300 }), { text: "next words", y: 714 }],
        ["a title in capitals", { text: "A TITLE THAT FILLS THE WHOLE COLUMN", y: 700, w: 440 }, { text: "Subtitle", y: 714 }],
        ["a line that starts further in", full("Opening", 700), { text: "indented words", x: 140, y: 714 }],
        ["a line under a gap", full("Opening", 700), { text: "another text", y: 726 }],
    ])("keeps apart %s and the line below", (_, upper, lower) => {
        expect(below([upper, lower]).map(([, continues]) => continues)).toEqual([false, false]);
    });
});

describe("margin study", () => {
    it("finds the usual body area without heads and page numbers", () => {
        const pages = [0, 1, 2, 3].map((i) => page(i, [{ text: `Chapter ${i + 1}`, y: 60 }, ...prose(76, 40), { text: String(i + 9), y: 76 + 40 * 14 }]));
        const study = studyMargins({ pages, rotationOf: () => 0 });
        const area = study.areas.get(uprightSizeKey(pages[0]))!;
        expect(area).toMatchObject({ t: 76, b: 76 + 39 * 14 + 12, pages: 4 });
    });

    it("keeps an area per page size", () => {
        const pages = [page(0, prose(90, 30)), page(1, prose(50, 20), 420, 595)];
        const study = studyMargins({ pages, rotationOf: () => 0 });
        expect([...study.areas].map(([key, area]) => [key, area.t])).toEqual([["612x792", 90], ["420x595", 50]]);
    });

    it("masks digits and roman numerals, but no words", () => {
        expect(maskedKey("Chapter XIV  12")).toBe(maskedKey("CHAPTER ii 9"));
        expect(maskedKey("A mild civic mix")).toBe("amildcivic#");
        expect(maskedKey("- 12 -")).toBeNull();
    });
});

describe("isolated rows as draft items", () => {
    const ctx: PassContext = { paragraphSettings: undefined, addPageMs: () => {}, addPagePartMs: () => {} };
    const item = (text: string, y: number, columnIndex = 0): DraftItem => ({
        kind: "text",
        lines: [],
        roles: [],
        columnIndex,
        bbox: bboxFromXYWH(columnIndex === 0 ? 72 : 320, y, 200, 12, "top-left"),
        text,
    });
    const draft = (items: DraftItem[]): DraftPage => ({
        pageIndex: 0,
        width: 612,
        height: 792,
        items,
        columns: [bboxFromXYWH(72, 90, 200, 600, "top-left"), bboxFromXYWH(320, 90, 200, 600, "top-left")],
    });
    const run = (page: DraftPage, kinds: Record<string, DraftItemKind>) => {
        page.items = page.items.map((it) => ({ ...it, kind: kinds[it.text] ?? it.kind }));
        isolatedRowsPass().run({ pages: [page] } as unknown as DraftDocument, ctx);
        return page.items.map((it) => `${it.kind}: ${it.text}`);
    };
    const rows = (specs: { side: "top" | "bottom" | "left" | "right"; block: number; line: Placed }[]): IsolatedRows["rows"] =>
        specs.map(({ side, block, line: spec }) => {
            const l = line(spec);
            return { side, block, lines: [{ source: l, upright: l }], box: l.bbox, em: EM };
        });

    it("puts rows above and below the text around it, in its first and last column", () => {
        const page = draft([item("left", 100), item("right", 100, 1)]);
        addIsolatedItems(page, rows([
            { side: "top", block: 0, line: { text: "head", y: 30 } },
            { side: "bottom", block: 1, line: { text: "foot", y: 760 } },
        ]), 0);
        expect(page.items.map((it) => [it.text, it.columnIndex])).toEqual([["head", 0], ["left", 0], ["right", 1], ["foot", 1]]);
    });

    it("joins rows of one block that are the same kind of content", () => {
        const page = draft([item("body", 100)]);
        addIsolatedItems(page, rows([
            { side: "top", block: 0, line: { text: "A title over", y: 30 } },
            { side: "top", block: 0, line: { text: "two lines", y: 44 } },
            { side: "top", block: 1, line: { text: "Another", y: 70 } },
        ]), 0);
        expect(run(page, { "A title over": "section_header", "two lines": "section_header", Another: "section_header" }))
            .toEqual(["section_header: A title over two lines", "section_header: Another", "text: body"]);
    });

    it("makes one item of rows that wrap into each other", () => {
        const page = draft([item("body", 100)]);
        const [first, second, third] = rows([
            { side: "bottom", block: 0, line: { text: "A note on the com-", y: 740 } },
            { side: "bottom", block: 0, line: { text: "pound of two", y: 754 } },
            { side: "bottom", block: 0, line: { text: "Journal", y: 768 } },
        ]);
        addIsolatedItems(page, [first, { ...second, continues: true }, third], 0, { lineJoins: true });
        expect(page.items.map((it) => [it.text, it.lines.length, it.roles.length])).toEqual([["body", 0, 0], ["A note on the compound of two", 2, 2], ["Journal", 1, 1]]);
        expect(page.items[1].bbox).toMatchObject({ t: 740, b: 766 });
    });

    it("keeps furniture rows apart", () => {
        const page = draft([item("body", 100)]);
        addIsolatedItems(page, rows([
            { side: "top", block: 0, line: { text: "Journal", y: 30 } },
            { side: "top", block: 0, line: { text: "Volume", y: 44 } },
        ]), 0);
        expect(run(page, { Journal: "margin", Volume: "margin" })).toEqual(["margin: Journal", "margin: Volume", "text: body"]);
    });

    it("moves a note beside the text to its height in the nearest column, and leaves furniture at the end", () => {
        const page = draft([item("one", 100), item("two", 200), item("three", 300), item("four", 100, 1)]);
        addIsolatedItems(page, rows([
            { side: "left", block: 0, line: { text: "note", x: 20, y: 205, w: 30 } },
            { side: "left", block: 1, line: { text: "15", x: 20, y: 305, w: 10 } },
        ]), 0);
        expect(run(page, { "15": "margin" })).toEqual(["text: one", "text: two", "text: note", "text: three", "text: four", "margin: 15"]);
    });
});
