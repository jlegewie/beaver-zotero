import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { noticeRows } from "../../../src/beaver-extract/itemTypes/notices";
import { extractPdf } from "../../../src/beaver-extract/node/api";
import { pdfExtractionPreset } from "../../../src/beaver-extract/schema";
import { buildPdf } from "../../helpers/syntheticRegionPdf";

/** Examples shared with the training repo. */
interface NoticeCase {
    name: string;
    rows: { text: string; box: [number, number, number, number]; class: string; side: boolean }[];
    removed: number[];
}

const CASES = JSON.parse(readFileSync(join(__dirname, "fixtures/itemTypeNotices.json"), "utf8")) as NoticeCase[];

/** The bands of the item pass: a row at the top or bottom of the page is not at its side. */
const isBeside = ({ box: [l, t, r, b], side }: NoticeCase["rows"][number]) =>
    side || (b > 0.14 && t < 0.86 && (r <= 0.1 || l >= 0.9));

describe("notice rule", () => {
    it.each(CASES.map((c) => [c.name, c] as const))("%s", (_name, { rows, removed }) => {
        const input = rows.map((row) => ({ text: row.text, box: row.box, side: isBeside(row), open: row.class === "text" || row.class === "footnote" }));
        expect([...noticeRows(input)].sort((a, b) => a - b)).toEqual(removed);
    });

    it("runs in schema 6 only", () => {
        expect(["4", "5", "6"].map((version) => pdfExtractionPreset(version)!.noticeRule)).toEqual([false, false, true]);
    });

    it("takes a notice out of the reading order of schema 6", async () => {
        const body = Array.from({ length: 24 }, (_, n) => `BT /F1 11 Tf 72 ${700 - 15 * n} Td (Line ${n} of a paragraph that fills the width of the page with words.) Tj ET`);
        const notice = "BT /F1 8 Tf 72 50 Td (0123-4567 Copyright 2019 Example Press Ltd. All rights reserved.) Tj ET";
        const pdfData = buildPdf([...body, notice].join("\n"), false);
        const texts = async (schemaVersion: string) => {
            const result = await extractPdf({ pdfData: pdfData.slice(), mode: "structured", schemaVersion, settings: { checkTextLayer: false } });
            if (result.mode !== "structured") throw new Error("expected structured");
            return result.document.pages[0].items.map((item) => ("text" in item ? item.text : "")).join(" ");
        };
        const text = await texts("6");
        expect(text).toContain("Line 23");
        expect(text).not.toContain("Example Press");
    }, 60_000);
});
