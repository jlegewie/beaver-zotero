import { describe, expect, it } from "vitest";

import { extractPdf } from "../../../src/beaver-extract/node/api";
import { buildPagesPdf } from "../../helpers/syntheticRegionPdf";

const show = (x: number, y: number, size: number, s: string) => `BT /F1 ${size} Tf ${x} ${y} Td (${s}) Tj ET`;
const WORDS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta", "theta", "kappa", "lambda", "sigma"];

/**
 * Pages whose text runs from 40 pt below the top edge to near the bottom, at
 * line spacing throughout, with a short word alone on its last line. A running
 * head and a page number stand apart from it.
 */
function pagesPdf(): Uint8Array {
    return buildPagesPdf(Array.from({ length: 6 }, (_, p) => {
        const ops = [show(72, 772, 9, "A Study of Margins"), show(500, 772, 9, String(p + 11))];
        for (let i = 0; i < 52; i++) {
            const w = (k: number) => WORDS[(p * 7 + i * 3 + k * (p + 2)) % WORDS.length];
            ops.push(show(72, 740 - i * 13, 11, `The ${w(0)} of the ${w(1)} was compared with that of the ${w(2)} and the ${w(3)} on every`));
        }
        ops.push(show(72, 740 - 52 * 13, 11, `${WORDS[p]}.`));
        return ops.join("\n");
    }));
}

async function pageTexts(schemaVersion: string): Promise<string[]> {
    const result = await extractPdf({ pdfData: pagesPdf(), mode: "structured", schemaVersion, settings: { checkTextLayer: false } });
    if (result.mode !== "structured") throw new Error("expected a structured result");
    expect(result.schemaVersion).toBe(schemaVersion);
    return result.document.pages.map((page) => page.items.map((item) => ("text" in item ? item.text : "")).join("\n"));
}

describe("schema 6 extraction", () => {
    it("keeps the whole text of a page that runs into its margins, without its head and page number", async () => {
        const pages = await pageTexts("6");
        pages.forEach((text, p) => {
            expect(text.startsWith("The ")).toBe(true);
            expect(text.match(/was compared with/g)).toHaveLength(52);
            expect(text.endsWith(`${WORDS[p]}.`)).toBe(true);
            expect(text).not.toContain("Margins");
            expect(text).not.toContain(String(p + 11));
        });
    }, 60_000);
});
