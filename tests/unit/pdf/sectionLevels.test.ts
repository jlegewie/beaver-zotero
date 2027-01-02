import { afterEach, describe, expect, it, vi } from "vitest";

import { extractPdf, hierarchyExport } from "../../../src/beaver-extract/node/api";
import { ensureMuPDFNode } from "../../../src/beaver-extract/node/bootstrap";
import type { DraftItem, DraftPage } from "../../../src/beaver-extract/pipeline/draftItems";
import type { DraftDocument, PassContext } from "../../../src/beaver-extract/pipeline/itemPasses";
import { sectionHeading } from "../../../src/beaver-extract/pipeline/sectionHeading";
import { KIND_COLUMNS } from "../../../src/beaver-extract/sectionLevels/kindInputs";
import { LEVEL_COLUMNS } from "../../../src/beaver-extract/sectionLevels/levelInputs";
import { levelHeadings as level, type LevelInput, type LevelValue } from "../../../src/beaver-extract/sectionLevels/levelHeadings";
import { headingLevelsPass, publicLevels } from "../../../src/beaver-extract/sectionLevels/pass";
import { int, round, roundTo } from "../../../src/beaver-extract/sectionLevels/python";
import { SURE_COLUMNS } from "../../../src/beaver-extract/sectionLevels/sureInputs";
import { SECTION_LEVEL_MODEL } from "../../../src/beaver-extract/sectionLevels/weights";
import { getCachedApi } from "../../../src/beaver-extract/worker/apiCache";
import { levelHeadings } from "../../helpers/sectionLevelSteps";
import { buildPagesPdf, type OutlineNode } from "../../helpers/syntheticRegionPdf";
import parity from "./fixtures/sectionLevelParity.json";

/** Path and values of the first place where `got` isn't `expected`; numbers may differ by 1e-9, NaN is null, true is 1. */
function difference(expected: unknown, got: unknown, path = ""): string | null {
    const plain = (v: unknown) => (v === undefined || Number.isNaN(v) ? null : typeof v === "boolean" ? Number(v) : v);
    const a = plain(expected);
    const b = plain(got instanceof Map ? Object.fromEntries(got) : got);
    if (typeof a === "number" && typeof b === "number") {
        return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)) ? null : `${path}: expected ${a}, got ${b}`;
    }
    if (a === null || typeof a !== "object") return a === b ? null : `${path}: expected ${JSON.stringify(a)}, got ${JSON.stringify(b)}`;
    if (b === null || typeof b !== "object") return `${path}: expected an object, got ${JSON.stringify(b)}`;
    if (Array.isArray(a) && a.length !== (b as unknown[]).length) return `${path}: expected ${a.length} entries, got ${(b as unknown[]).length}`;
    if (Object.keys(b).some((key) => !(key in a) && plain(b[key as keyof typeof b]) !== null && /^\d+$/.test(key))) return `${path}: too many entries`;
    for (const [key, value] of Object.entries(a)) {
        const found = difference(value, b[key as keyof typeof b], `${path}.${key}`);
        if (found) return found;
    }
    return null;
}

describe("heading-level model", () => {
    it.each(parity.cases.map((c) => [c.name, c] as const))("repeats every step of the training code: %s", (_, { input, steps, output }) => {
        const got = levelHeadings(input as unknown as LevelInput, { trace: true });
        for (const [step, expected] of Object.entries(steps)) {
            expect(difference(expected, got.steps![step as keyof typeof got.steps], step)).toBeNull();
        }
        expect(difference(output, got.output)).toBeNull();
    });

    it("computes the columns the weights are trained on", () => {
        expect(SECTION_LEVEL_MODEL.kind.features).toEqual(KIND_COLUMNS);
        expect(SECTION_LEVEL_MODEL.level.features).toEqual(LEVEL_COLUMNS);
        expect(SECTION_LEVEL_MODEL.sure.features).toEqual(SURE_COLUMNS);
    });

    it("rounds exact ties to the even digit and reads digits of any script", () => {
        expect([0.5, 1.5, 10.5, 11.5, 2.4].map(round)).toEqual([0, 2, 10, 12, 2]);
        expect([roundTo(0.015625, 5), roundTo(0.046875, 5), roundTo(2.675, 2), roundTo(0.125, 2)]).toEqual([0.01562, 0.04688, 2.67, 0.12]);
        expect([int("207"), int("٤٢"), int("１０")]).toEqual([207, 42, 10]);
    });
});

describe("levels in the structured result", () => {
    it("puts a doubtful heading one below the last one and the title on level 1, both marked", () => {
        const values: LevelValue[] = ["title", "none", "1", "2", "none", "none", "8", "none"];
        expect(publicLevels(values)).toEqual([
            { level: 1, role: "title" }, { level: 2, role: "doubtful" }, { level: 1 }, { level: 2 },
            { level: 3, role: "doubtful" }, { level: 3, role: "doubtful" }, { level: 8 }, { level: 8, role: "doubtful" },
        ]);
    });

    const heading = (text: string): DraftItem => ({
        kind: "section_header", lines: [], roles: [], columnIndex: 0, text, bbox: { l: 60, t: 100, r: 200, b: 112, origin: "top-left" },
    });
    /** Two pages with two headings each and a paragraph. */
    const draft = (overrides: Partial<DraftDocument> = {}) => ({
        pages: [0, 1].map((pageIndex): DraftPage => ({
            pageIndex, width: 600, height: 800,
            items: [heading(`${pageIndex + 1} Part`), { ...heading("Some text."), kind: "text" }, heading(`${pageIndex + 1}.1 Detail`)],
        })),
        pageCount: 2,
        styleProfile: { primaryBodyStyle: { size: 10 } },
        source: { outline: () => [], page: () => undefined },
        ...overrides,
    }) as unknown as DraftDocument;
    const context = { addPageMs: () => {}, addPagePartMs: () => {} } as unknown as PassContext;
    const levels = (doc: DraftDocument) => doc.pages.flatMap((page) => page.items.map(({ level, role }) => (role ? [level, role] : level)));
    const run = (doc: DraftDocument, model?: typeof level) => {
        headingLevelsPass(model).run(doc, context);
        return levels(doc);
    };

    it("gives each heading its level and leaves other items alone", () => {
        const doc = draft();
        expect(run(doc)).toEqual([1, undefined, 2, 1, undefined, 2]);
        expect(doc.headingLevels).toEqual({ poor: expect.any(Number) });
    });

    const flat = Array.from({ length: 6 }, () => undefined);
    it.each<[string, Partial<DraftDocument>, typeof level | undefined]>([
        ["the model throws", {}, () => { throw new Error("broken"); }],
        ["a heading has no value", {}, () => ({ values: ["1", "2", "1"], poor: 0.1 })],
        ["a level is no number", {}, () => ({ values: ["1", "2", "NaN", "1"], poor: 0.1 })],
        ["the result isn't finite", {}, () => ({ values: ["1", "2", "1", "2"], poor: NaN })],
        ["a page is missing", { pageCount: 3 }, undefined],
    ])("keeps every heading of the document on level 1 and says so if %s", (_, overrides, model) => {
        const doc = draft(overrides);
        expect(run(doc, model)).toEqual(flat);
        expect(doc.headingLevels).toBeNull();
    });

    it("goes on without an outline or first pages that can't be read", () => {
        const seen: LevelInput[] = [];
        const doc = draft({ source: { outline: () => { throw new Error("bad outline"); }, page: () => { throw new Error("bad page"); } } });
        expect(run(doc, (input) => (seen.push(input), level(input)))).toEqual([1, undefined, 2, 1, undefined, 2]);
        expect(seen[0]).toMatchObject({ outline: [], front: [] });
    });

    it("ends the extraction if reading the outline breaks the PDF engine", () => {
        const doc = draft({ source: { outline: () => { throw new Error("RuntimeError: memory access out of bounds"); }, page: () => undefined } });
        expect(() => run(doc)).toThrow(/memory access/);
    });

    it("reads the box of a heading as it is published: clipped to the page", () => {
        const item = { ...heading("Wide"), bbox: { l: -20, t: 100, r: 640, b: 112, origin: "top-left" as const } };
        const page = draft().pages[0];
        expect(sectionHeading(item, page, undefined, 2).bbox).toEqual([0, 100, 600, 112]);
    });
});

const show = (x: number, y: number, size: number, s: string) => `BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET`;
const WORDS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "theta", "kappa", "lambda", "sigma"];

/** Six pages, each with a chapter and a numbered section over paragraphs. */
function chaptersPdf(outline: readonly OutlineNode[] = []): Uint8Array {
    return buildPagesPdf(Array.from({ length: 6 }, (_, p) => {
        const prose = (y: number, k: number) => {
            const w = (j: number) => WORDS[(p * 3 + k * 7 + j * (p + 1)) % WORDS.length];
            return show(72, y, 10, `The ${w(0)} of the ${w(1)} was compared with that of the ${w(2)} and the ${w(3)} on every page of it`);
        };
        const ops = [show(72, 690, 18, `${p + 1} About ${WORDS[p]}`)];
        for (let i = 0; i < 14; i++) ops.push(prose(660 - i * 12, i));
        ops.push(show(72, 466, 13, `${p + 1}.1 More on ${WORDS[p]}`));
        for (let i = 0; i < 14; i++) ops.push(prose(440 - i * 12, i + 20));
        return ops.join("\n");
    }), outline);
}

async function extracted(schemaVersion: string, includeDiagnostics = false) {
    const result = await extractPdf({ pdfData: chaptersPdf(), mode: "structured", schemaVersion, settings: { checkTextLayer: false }, includeDiagnostics });
    if (result.mode !== "structured") throw new Error("expected a structured result");
    return result;
}

describe("heading levels of an extraction", () => {
    afterEach(() => vi.restoreAllMocks());

    it("come from the model in schema 6, and its doubt stays in the diagnostics", async () => {
        const result = await extracted("6", true);
        const headings = result.document.pages.flatMap((page) => page.items.filter((item) => item.kind === "section_header"));
        expect(headings.map((item) => [item.text, item.level])).toEqual(
            WORDS.slice(0, 6).flatMap((word, p) => [[`## ${p + 1} About ${word}`, 1], [`## ${p + 1}.1 More on ${word}`, 2]]),
        );
        expect(result.diagnostics!.headingLevels!.poor).toBeLessThan(0.5);
        expect(result.diagnostics!.timings!.perPagePhases![0].headingLevelsMs).toBeGreaterThan(0);
        expect(JSON.stringify(result.document)).not.toMatch(/poor|headingLevelsMissing/);
    }, 60_000);

    it.each(["4", "5"])("are all 1 and unmarked in schema %s", async (schemaVersion) => {
        const result = await extracted(schemaVersion, true);
        const headings = result.document.pages.flatMap((page) => page.items.filter((item) => item.kind === "section_header"));
        expect(headings.length).toBeGreaterThan(5);
        expect(headings.every((item) => item.level === 1 && !("role" in item))).toBe(true);
        expect(JSON.stringify(result)).not.toMatch(/headingLevels/);
    }, 60_000);

    it("are marked as missing in a result whose levels could not be worked out", async () => {
        // The last step fails, when all levels are known.
        vi.spyOn(SECTION_LEVEL_MODEL, "sure", "get").mockImplementation(() => { throw new Error("broken"); });
        const result = await extracted("6", true);
        const headings = result.document.pages.flatMap((page) => page.items.filter((item) => item.kind === "section_header"));
        expect(headings).toHaveLength(12);
        expect(headings.every((item) => item.level === 1 && !("role" in item))).toBe(true);
        expect(result.document.headingLevelsMissing).toBe(true);
        expect(result.diagnostics!.headingLevels).toBeUndefined();
    }, 60_000);

    it("read the headings the hierarchy export writes", async () => {
        const row = await hierarchyExport({ pdfData: chaptersPdf(), schemaVersion: "6", settings: { checkTextLayer: false }, bboxPrecision: 1 });
        const { document } = await extracted("6");
        const published = document.pages.flatMap((page) => page.items.filter((item) => item.kind === "section_header"));
        expect(row.headings.map(({ id, bbox }) => ({ id, bbox }))).toEqual(published.map(({ id, bbox }) => ({ id, bbox })));
        expect(row.headings.every((heading) => heading.probs?.length === row.classes.length)).toBe(true);
    }, 60_000);
});

describe("reading the PDF's outline", () => {
    const read = async (outline: readonly OutlineNode[]) => {
        await ensureMuPDFNode();
        const doc = getCachedApi()!.Document.openDocument(chaptersPdf(outline));
        try {
            return doc.loadOutline();
        } finally {
            doc.destroy();
        }
    };

    it("lists its rows in document order with depth and page", async () => {
        expect(await read([
            { title: "One", page: 0, children: [{ title: "One A", page: 1, children: [{ title: "Deep", page: 1 }] }, { title: "One B", page: 2 }] },
            { title: "Two", page: 4 },
        ])).toEqual([[1, "One", 1], [2, "One A", 2], [3, "Deep", 2], [2, "One B", 3], [1, "Two", 5]]);
    });

    it("gives rows without a page in the document one below 1", async () => {
        const rows = await read([
            { title: "No target" },
            { title: "Web", target: "/A << /S /URI /URI (https://example.org/) >>" },
            { title: "Lost", target: "/Dest (nowhere)" },
            { title: "Found", page: 3 },
        ]);
        expect(rows.map(([, title]) => title)).toEqual(["No target", "Web", "Lost", "Found"]);
        expect(rows.slice(0, 3).every(([, , page]) => page < 1)).toBe(true);
        expect(rows[3]).toEqual([1, "Found", 4]);
    });

    it("is empty without one", async () => {
        expect(await read([])).toEqual([]);
    });
});
