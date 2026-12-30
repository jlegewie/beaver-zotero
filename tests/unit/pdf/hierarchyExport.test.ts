import { describe, expect, it } from "vitest";

import { extractPdf, hierarchyExport, itemsExport } from "../../../src/beaver-extract/node/api";
import { FEATURES, FEATURES_V3, FEATURE_VERSION } from "../../../src/beaver-extract/itemTypes/features";
import { buildPagesPdf } from "../../helpers/syntheticRegionPdf";

const show = (x: number, y: number, size: number, s: string) => `BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET`;
const WORDS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "theta", "kappa", "lambda", "sigma"];

/** Five pages with a running head, a page number, and a large numbered heading over two paragraphs. */
function headingsPdf(): Uint8Array {
    return buildPagesPdf(Array.from({ length: 5 }, (_, p) => {
        const prose = (y: number, k: number) => {
            const w = (j: number) => WORDS[(p * 3 + k * 7 + j * (p + 1)) % WORDS.length];
            return show(72, y, 10, `The ${w(0)} of the ${w(1)} was compared with that of the ${w(2)} and the ${w(3)} on every page of it`);
        };
        const ops = [show(72, 770, 8, "A Study of Headings"), show(520, 770, 8, String(p + 21))];
        ops.push(show(72, 690, 16, `${p + 1}. About ${WORDS[p]} and ${WORDS[p + 1]}`));
        for (let i = 0; i < 14; i++) ops.push(prose(660 - i * 12, i));
        for (let i = 0; i < 14; i++) ops.push(prose(470 - i * 12, i + 20));
        return ops.join("\n");
    }));
}

describe("hierarchy export", () => {
    it.each(["5", "6"])("lists the headings of the structured result in schema %s", async (schemaVersion) => {
        const row = await hierarchyExport({ pdfData: headingsPdf(), schemaVersion, bboxPrecision: 1 });
        const result = await extractPdf({ pdfData: headingsPdf(), mode: "structured", schemaVersion, structured: { bboxPrecision: 1 } });
        if (result.mode !== "structured") throw new Error("expected a structured result");
        const headings = result.document.pages.flatMap((page) =>
            page.items.flatMap((item) => (item.kind === "section_header" ? [{ id: item.id, page: page.index, bbox: item.bbox, text: item.text.replace(/^## /, "") }] : [])),
        );
        expect(headings.length).toBeGreaterThanOrEqual(5);
        expect(row.headings.map(({ id, page, bbox, text }) => ({ id, page, bbox, text }))).toEqual(headings);
        expect(row).toMatchObject({ format: "beaver-headings-v1", task: "hierarchy", schema_version: schemaVersion, page_count: 5, body: { size: 10 } });
        expect(row.pages).toHaveLength(5);
        const third = row.headings.find((heading) => heading.page === 2)!;
        expect(third).toMatchObject({ lines: 1, style: { size: 16 }, number: { kind: "decimal", path: [3], label: "3." } });
        expect(third.probs).toHaveLength(row.classes.length);
        expect(third.probs!.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 2);
        expect(third.probs!.indexOf(Math.max(...third.probs!))).toBe(row.classes.indexOf("heading"));
    }, 60_000);

    it("needs a schema with the item-type model", async () => {
        await expect(hierarchyExport({ pdfData: headingsPdf(), schemaVersion: "4" })).rejects.toThrow(/no item-type model/);
    });
});

describe("item-type export of isolated margin rows", () => {
    it("lists them as units with features version 3 in schema 6", async () => {
        const row = await itemsExport({ pdfData: headingsPdf(), task: "item-type", schemaVersion: "6" });
        expect(row.feature_version).toBe(3);
        const column = (name: string) => FEATURES_V3.indexOf(name);
        for (const page of row.pages) {
            const isolated = page.units.filter((unit) => unit.isolated);
            // The heading stands apart from the text as well; the model tells it from the running head.
            expect(isolated.map((unit) => [unit.isolated, unit.text])).toEqual([
                ["top", `A Study of Headings ${page.index + 21}`],
                ["top", `${page.index + 1}. About ${WORDS[page.index]} and ${WORDS[page.index + 1]}`],
            ]);
            expect(page.items[0]).toMatchObject({ kind: "section_header", units: [1] });
            const { features } = isolated[0];
            expect(features).toHaveLength(FEATURES_V3.length);
            expect([features[column("isolated")], features[column("numberRun")], features[column("numberFirst")], features[column("numberLast")], features[column("bandRepeat")]])
                .toEqual([1, 1, 0, 1, 1]);
        }
    }, 60_000);

    it("keeps features version 2 in schema 5", async () => {
        const row = await itemsExport({ pdfData: headingsPdf(), task: "item-type", schemaVersion: "5" });
        expect(row.feature_version).toBe(FEATURE_VERSION);
        expect(row.pages.every((page) => page.units.every((unit) => unit.features.length === FEATURES.length && !("isolated" in unit)))).toBe(true);
    }, 60_000);
});
