/**
 * Unit tests for MarginFilter.
 *
 * Tests are written against the public API only — no private helper
 * exports. Behavior split: bare-digit / bare-roman fixtures must reach
 * `page_number`; same-template prefix fixtures must reach `repeat`.
 */

import { describe, it, expect, test } from "vitest";
import {
    MarginFilter,
    getEffectiveRepeatThreshold,
    isPageCounter,
    normalizeDigits,
    pageNumberObservations,
    parseCounter,
    parsePrefixedFolio,
    spacedRowNumber,
    splitEdgeFolio,
} from "../../../src/beaver-extract/MarginFilter";
import {
    bboxFromXYWH,
    type MarginAnalysis,
    type MarginElement,
    type MarginPosition,
    type MarginRemovalResult,
    type RawBlock,
    type RawLine,
    type RawPageData,
    type TextStyle,
} from "@beaver/agent-core/extract/types";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const PAGE_W = 612;
const PAGE_H = 792;

/** Minimal RawLine used as filler for MarginElement.line. */
function makeLine(text: string, x: number, y: number): RawLine {
    return {
        wmode: 0,
        bbox: bboxFromXYWH(x, y, Math.max(1, text.length * 6), 10, "top-left"),
        font: {
            name: "T",
            family: "T",
            weight: "normal",
            style: "normal",
            size: 8,
        },
        x,
        y,
        text,
    };
}

/**
 * Build a MarginAnalysis where each entry in `texts` is placed in the
 * top-right margin on a unique page (pageIndex 0..N-1).
 *
 * Position: top, near the top-right corner so margin classification is
 * unambiguous regardless of which margin zone constant is used.
 */
function oneTextPerPage(
    texts: string[],
    position: MarginPosition = "top",
): MarginAnalysis {
    const elements = new Map<MarginPosition, MarginElement[]>([
        ["top", []],
        ["bottom", []],
        ["left", []],
        ["right", []],
    ]);
    const x = position === "right" ? PAGE_W - 80 : 100;
    const y = position === "bottom" ? PAGE_H - 30 : 30;
    texts.forEach((text, pageIndex) => {
        const line = makeLine(text, x, y);
        elements.get(position)!.push({
            text,
            position,
            bbox: line.bbox,
            pageIndex,
            line,
        });
    });
    const counts = {
        top: elements.get("top")!.length,
        bottom: elements.get("bottom")!.length,
        left: elements.get("left")!.length,
        right: elements.get("right")!.length,
    };
    return { elements, counts };
}

// ---------------------------------------------------------------------------
// Step 1 + Step 4: parser coverage via the sequence path
// ---------------------------------------------------------------------------

describe("sequence detection — bare digits and romans (parser-only path)", () => {
    const fixtures: { name: string; pages: string[] }[] = [
        { name: "ascending bare digits", pages: ["1", "2", "3", "4", "5"] },
        { name: "ascending bare digits, 100s", pages: ["100", "101", "102", "103", "104"] },
        { name: "lowercase romans 1-5", pages: ["i", "ii", "iii", "iv", "v"] },
        { name: "uppercase romans 11-15", pages: ["XI", "XII", "XIII", "XIV", "XV"] },
        { name: "romans past 20 (Step 4 expansion)", pages: ["xxi", "xxii", "xxiii", "xxiv", "xxv"] },
    ];
    test.each(fixtures)("$name → page_number", ({ pages }) => {
        const analysis = oneTextPerPage(pages);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
    });

    it("Roman parser rejects single-letter glyphs (M, D, C) above bound", () => {
        // ROMAN_MAX = 50; M=1000, D=500, C=100 all exceed and must NOT
        // become page numbers.
        const analysis = oneTextPerPage(["M", "MM", "MMM"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        // No sequence candidate (none parse).
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
    });

    it("Roman parser rejects malformed strings", () => {
        const analysis = oneTextPerPage(["iiii", "vx", "xxxx"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// Two valid page-number runs in the same margin position, split by numeral
// system (Roman preface + Arabic body — standard dissertation/book layout).
// Concatenating their parsed values would produce a non-monotone list, so
// the sequence detector must validate each numeral system independently.
// ---------------------------------------------------------------------------

describe("two page-number runs in the same margin position split by numeral system", () => {
    it("detects both Roman and Arabic sequences when concatenation would fail", () => {
        // Pages 0–4: iii, iv, v, vi, vii (Roman, parsed values 3,4,5,6,7).
        // Pages 5–9: 1, 2, 3, 4, 5 (Arabic). Concatenated values are
        // [3,4,5,6,7,1,2,3,4,5] — NOT strictly increasing — so a single-
        // bucket validator would reject the whole thing. Per-script
        // bucketing detects both runs.
        const out = MarginFilter.identifyElementsToRemove(
            oneTextPerPage(
                ["iii", "iv", "v", "vi", "vii", "1", "2", "3", "4", "5"],
                "bottom",
            ),
            3,
            true,
        );

        const pageNumberTexts = out.candidates
            .filter((c) => c.reason === "page_number")
            .map((c) => c.text);
        expect(pageNumberTexts).toContain("iii");
        expect(pageNumberTexts).toContain("vii");
        expect(pageNumberTexts).toContain("1");
        expect(pageNumberTexts).toContain("5");

        expect(out.textsToRemove.has("iii")).toBe(true);
        expect(out.textsToRemove.has("vii")).toBe(true);
        expect(out.textsToRemove.has("1")).toBe(true);
        expect(out.textsToRemove.has("5")).toBe(true);

        expect(out.removalsByPage.get(0)?.has("iii")).toBe(true);
        expect(out.removalsByPage.get(4)?.has("vii")).toBe(true);
        expect(out.removalsByPage.get(5)?.has("1")).toBe(true);
        expect(out.removalsByPage.get(9)?.has("5")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Step 1: the original bug — "X of 13"
// ---------------------------------------------------------------------------

describe("'X of N' indicators — the original bug", () => {
    it("filters 'X of N' via the sequence path", () => {
        // Bare connector forms are NOT templated — they go through the
        // sequence path. parsePageNumber("3 of 13") = 3 (Step 1 fix), so
        // the values 1..5 strictly increase and page_number fires.
        const analysis = oneTextPerPage([
            "1 of 13", "2 of 13", "3 of 13", "4 of 13", "5 of 13",
        ]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
        // Every variant lands in textsToRemove so the per-page filter
        // and external debug consumers can match against exact text.
        expect(out.textsToRemove.has("3 of 13")).toBe(true);
        expect(out.textsToRemove.has("1 of 13")).toBe(true);
        expect(out.textsToRemove.has("5 of 13")).toBe(true);
    });

    it("filters 'X/N' via the sequence path", () => {
        const analysis = oneTextPerPage(["1/13", "2/13", "3/13", "4/13", "5/13"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
    });

    it("filters 'Page X of N' via templating (prefix-anchored)", () => {
        const analysis = oneTextPerPage([
            "Page 1 of 13", "Page 2 of 13", "Page 3 of 13",
            "Page 4 of 13", "Page 5 of 13",
        ]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
        expect(out.textsToRemove.has("page 3 of 13")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Step 2: multilingual coverage
// ---------------------------------------------------------------------------

describe("multilingual parser coverage — varied templates exercise sequence path", () => {
    it("structured forms with varied templates trigger page_number", () => {
        // Each entry templates to a different key (page §N, p. §N, §N/§N,
        // §N of §N, §N von §N), so templated-repeat never groups ≥3 of
        // them. Sequence path sees parsed values 1,2,3,4,5 → strictly
        // increasing → page_number.
        const pages = ["page 1", "p. 2", "3/10", "4 of 10", "5 von 10"];
        const out = MarginFilter.identifyElementsToRemove(
            oneTextPerPage(pages), 3, true,
        );
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
    });
});

describe("multilingual same-template repeats (templated branch)", () => {
    const sameTemplateFixtures: { name: string; pages: string[] }[] = [
        { name: "Seite N", pages: ["Seite 1", "Seite 2", "Seite 3", "Seite 4", "Seite 5"] },
        { name: "página N", pages: ["página 1", "página 2", "página 3", "página 4", "página 5"] },
        { name: "第 K 页", pages: ["第 1 页", "第 2 页", "第 3 页", "第 4 页", "第 5 页"] },
        { name: "K쪽", pages: ["1쪽", "2쪽", "3쪽", "4쪽", "5쪽"] },
        { name: "p. K", pages: ["p. 1", "p. 2", "p. 3", "p. 4", "p. 5"] },
    ];
    test.each(sameTemplateFixtures)("$name → repeat (templated)", ({ pages }) => {
        const out = MarginFilter.identifyElementsToRemove(
            oneTextPerPage(pages), 3, true,
        );
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
    });
});

describe("standalone external identifiers in margin zones", () => {
    it("removes a singleton URL from a margin zone", () => {
        const out = MarginFilter.identifyElementsToRemove(
            oneTextPerPage(["www.rsc.org/advances"], "bottom"),
            3,
            true,
        );

        expect(out.candidates).toContainEqual({
            text: "www.rsc.org/advances",
            originalText: "www.rsc.org/advances",
            pageIndices: [0],
            reason: "identifier",
            position: "bottom",
        });
        expect(
            out.removalsByPage.get(0)?.has("www.rsc.org/advances"),
        ).toBe(true);
    });

    it("removes a singleton arXiv side identifier from a margin zone", () => {
        const text = "arXiv:1706.05678v1  [stat.AP]  18 Jun 2017";
        const out = MarginFilter.identifyElementsToRemove(
            oneTextPerPage([text], "left"),
            3,
            true,
        );

        expect(out.candidates).toContainEqual({
            text: text.toLowerCase(),
            originalText: text,
            pageIndices: [0],
            reason: "identifier",
            position: "left",
        });
        expect(out.removalsByPage.get(0)?.has(text.toLowerCase())).toBe(true);
    });

    it("does not remove prose that merely contains a URL or email", () => {
        const out = MarginFilter.identifyElementsToRemove(
            oneTextPerPage([
                "All data and analysis code are available at https://openpolicing.stanford.edu.",
                "Correspondence may be addressed to Sharad Goel at scgoel@stanford.edu.",
            ], "bottom"),
            3,
            true,
        );

        expect(out.candidates.some((c) => c.reason === "identifier")).toBe(false);
        expect(out.textsToRemove.size).toBe(0);
    });
});

describe("non-ASCII digit normalization", () => {
    it("Arabic-Indic digits in 'X of Y' form parse correctly", () => {
        // ١=1 ٢=2 ٣=3 ٤=4 ٥=5 (Arabic-Indic). Page indicator "K of ١٣".
        const analysis = oneTextPerPage([
            "١ of ١٣", "٢ of ١٣", "٣ of ١٣", "٤ of ١٣", "٥ of ١٣",
        ]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
    });

    it("full-width digits fold to ASCII via NFKC", () => {
        // １=1, ２=2, ３=3 etc. Pure full-width digits.
        const analysis = oneTextPerPage(["１", "２", "３", "４", "５"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Two co-located page-number families in the same margin zone
// ---------------------------------------------------------------------------

describe("co-located page-number families in the same zone", () => {
    it("removes BOTH 'Page K' and 'K of 13' when they share a zone", () => {
        // 5 pages × 2 elements per page in the top zone:
        //   - "Page K"   → templated repeat (tpl:page §N)
        //   - "K of 13"  → sequence path (parses to K)
        // Without the textsToRemove dedup, sequence collection sees the
        // interleaved values [1,1,2,2,3,3,4,4,5,5] and isIncreasingSequence
        // fails — silently dropping the "K of 13" family.
        const elements: MarginElement[] = [];
        for (let pageIndex = 0; pageIndex < 5; pageIndex++) {
            const k = pageIndex + 1;
            for (const text of [`Page ${k}`, `${k} of 13`]) {
                const line = makeLine(text, 100 + (text.length * 10), 30);
                elements.push({
                    text,
                    position: "top",
                    bbox: line.bbox,
                    pageIndex,
                    line,
                });
            }
        }
        const analysis: MarginAnalysis = {
            elements: new Map<MarginPosition, MarginElement[]>([
                ["top", elements],
                ["bottom", []],
                ["left", []],
                ["right", []],
            ]),
            counts: { top: elements.length, bottom: 0, left: 0, right: 0 },
        };
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        // Page K family → repeat
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
        // K of 13 family → page_number (sequence path, post-dedup)
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
        // Both variants land in textsToRemove
        expect(out.textsToRemove.has("page 3")).toBe(true);
        expect(out.textsToRemove.has("3 of 13")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Step 3: templating gate behavior — positives and negatives
// ---------------------------------------------------------------------------

describe("templating gate — positives", () => {
    it("collapses 'Page N' across pages to one repeat candidate", () => {
        const analysis = oneTextPerPage([
            "Page 1", "Page 2", "Page 3", "Page 4", "Page 5",
        ]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        const repeats = out.candidates.filter((c) => c.reason === "repeat");
        expect(repeats.length).toBe(1);
        // Variants from every page land in textsToRemove.
        expect(out.textsToRemove.has("page 1")).toBe(true);
        expect(out.textsToRemove.has("page 5")).toBe(true);
    });

    it("variantPages: removalsByPage only contains variants from that page", () => {
        const analysis = oneTextPerPage(["Page 1", "Page 2", "Page 3"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        // Page 0 saw "page 1", not "page 2" or "page 3".
        const page0 = out.removalsByPage.get(0);
        expect(page0?.has("page 1")).toBe(true);
        expect(page0?.has("page 2")).toBe(false);
        expect(page0?.has("page 3")).toBe(false);
        const page2 = out.removalsByPage.get(2);
        expect(page2?.has("page 3")).toBe(true);
        expect(page2?.has("page 1")).toBe(false);
    });
});

describe("templating gate — negatives (no over-removal)", () => {
    it("does NOT remove hyphenated numeric codes via either path", () => {
        // "2024-05" / "2025-06" / "2026-07" — bare hyphen is excluded
        // from PAGE_NUMBER_PATTERNS entirely. Neither sequence (no
        // parsed values) nor templating (gate is false) engages, and
        // exact-text repeats don't fire because all three texts differ.
        const analysis = oneTextPerPage(["2024-05", "2025-06", "2026-07"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.length).toBe(0);
    });

    it("does NOT remove plain '3-15' style ranges (no prefix, no page-marker)", () => {
        const analysis = oneTextPerPage(["3-15", "4-16", "5-17"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.length).toBe(0);
    });

    it("does NOT template year-like sequences (templating not responsible for year false-positives)", () => {
        const analysis = oneTextPerPage(["2024", "2025", "2026"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        // Pin: templating must NOT collapse years.
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(false);
        // (The sequence path may still flag these as page_number — a
        // pre-existing limitation independent of this plan.)
    });

    it("does NOT template 'Chapter N' across pages", () => {
        const analysis = oneTextPerPage(["Chapter 1", "Chapter 2", "Chapter 3"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(false);
    });

    it("does NOT template 'Table N' across pages", () => {
        const analysis = oneTextPerPage(["Table 1", "Table 2", "Table 3"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(false);
    });
});

// ---------------------------------------------------------------------------
// Side-margin substance gate: body edge words vs. real side marginalia
//
// In justified multi-column layouts the trailing/leading word of a body
// column pokes into the wide left/right margin zone. Common function words
// recur across pages, so the cross-page repeat detector would delete real
// body text unless single short words are gated out of side-margin repeats.
// ---------------------------------------------------------------------------

describe("side-margin substance gate (left/right repeats)", () => {
    it("does NOT remove a common short word recurring in the right zone", () => {
        const analysis = oneTextPerPage(["the", "the", "the", "the"], "right");
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(false);
        expect(out.textsToRemove.has("the")).toBe(false);
    });

    it("does NOT remove a short two-letter word recurring in the right zone", () => {
        const analysis = oneTextPerPage(["of", "of", "of", "of"], "right");
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(false);
    });

    it("does NOT remove a short word recurring in the left zone", () => {
        const analysis = oneTextPerPage(["age", "age", "age", "age"], "left");
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(false);
    });

    it("STILL removes a genuine multi-word side watermark", () => {
        const analysis = oneTextPerPage(
            ["Downloaded from journal", "Downloaded from journal", "Downloaded from journal"],
            "right",
        );
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
        expect(out.textsToRemove.has("downloaded from journal")).toBe(true);
    });

    it("STILL removes a long single-token side watermark (≥8 alnum chars)", () => {
        const analysis = oneTextPerPage(
            ["PREPRINTv2", "PREPRINTv2", "PREPRINTv2"],
            "left",
        );
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
    });

    it("does NOT gate top/bottom running headers (short surnames stay removable)", () => {
        const analysis = oneTextPerPage(["Lee", "Lee", "Lee"], "top");
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Repeat-vs-sequence behavior split (renamed from the misleading "42" test)
// ---------------------------------------------------------------------------

describe("repeated identical numeric text", () => {
    it("is flagged as repeat (not sequence) — exact-text grouping path", () => {
        const analysis = oneTextPerPage(["42", "42", "42"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        // Same number on every page → not strictly increasing → no page_number.
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
        // But it IS the same exact text on ≥3 pages → flagged as repeat.
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Threshold behavior
// ---------------------------------------------------------------------------

describe("requiredCount threshold", () => {
    it("does not flag a 2-page templated group when requiredCount=3", () => {
        const analysis = oneTextPerPage(["Page 1", "Page 2"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(false);
    });

    it("flags a 2-page templated group when requiredCount=2", () => {
        const analysis = oneTextPerPage(["Page 1", "Page 2"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 2, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Fix 4a: middot-wrapped page numbers (Chinese journal stripe `·NNNN·`)
// ---------------------------------------------------------------------------

describe("middot-wrapped page numbers", () => {
    const middotFixtures: { name: string; pages: string[] }[] = [
        { name: "U+00B7 wrap", pages: ["·2466·", "·2467·", "·2468·"] },
        { name: "U+30FB wrap", pages: ["・100・", "・101・", "・102・"] },
        { name: "U+2027 wrap", pages: ["‧42‧", "‧43‧", "‧44‧"] },
    ];
    test.each(middotFixtures)(
        "$name on 3 pages → caught via templating (single repeat candidate)",
        ({ pages }) => {
            const analysis = oneTextPerPage(pages);
            const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
            // Templated → one repeat candidate, not three separate ones.
            const repeatCandidates = out.candidates.filter((c) => c.reason === "repeat");
            expect(repeatCandidates).toHaveLength(1);
            expect(repeatCandidates[0].pageIndices).toEqual([0, 1, 2]);
        },
    );

    it("rejects bare middot with no digits", () => {
        const analysis = oneTextPerPage(["·", "·", "·"]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
    });

    it("relaxed top-margin threshold (=2) catches ·NNNN· on 2 pages via templating", () => {
        const analysis = oneTextPerPage(["·2466·", "·2467·"]);
        const out = MarginFilter.identifyElementsToRemove(
            analysis,
            { topBottom: 2, leftRight: 3 },
            true,
        );
        const repeatCandidates = out.candidates.filter((c) => c.reason === "repeat");
        expect(repeatCandidates).toHaveLength(1);
        expect(repeatCandidates[0].pageIndices).toEqual([0, 1]);
    });
});

// ---------------------------------------------------------------------------
// Fix 4b: getEffectiveRepeatThreshold helper
// ---------------------------------------------------------------------------

describe("getEffectiveRepeatThreshold", () => {
    it("uses adaptive default for short docs (≤6 pages): top/bottom=2, left/right=3", () => {
        const t = getEffectiveRepeatThreshold({ analysisPageCount: 5 });
        expect(t).toEqual({ topBottom: 2, leftRight: 3 });
    });

    it("uses default 3 everywhere for longer docs", () => {
        const t = getEffectiveRepeatThreshold({ analysisPageCount: 20 });
        expect(t).toEqual({ topBottom: 3, leftRight: 3 });
    });

    it("respects explicit caller value (applied to both positions)", () => {
        const t = getEffectiveRepeatThreshold({
            requested: 5,
            analysisPageCount: 4, // short doc
        });
        expect(t).toEqual({ topBottom: 5, leftRight: 5 });
    });

    it("explicit value of 3 overrides relaxation on a short doc", () => {
        const t = getEffectiveRepeatThreshold({
            requested: 3,
            analysisPageCount: 4,
        });
        expect(t).toEqual({ topBottom: 3, leftRight: 3 });
    });

    it("ignores invalid requested values (0, negative, NaN, non-integer)", () => {
        // analysisPageCount=4 (short doc) → should fall back to adaptive.
        for (const requested of [0, -1, NaN, 2.5]) {
            const t = getEffectiveRepeatThreshold({
                requested,
                analysisPageCount: 4,
            });
            expect(t).toEqual({ topBottom: 2, leftRight: 3 });
        }
    });

    it("undefined analysisPageCount=0 falls back to default 3", () => {
        const t = getEffectiveRepeatThreshold({ analysisPageCount: 0 });
        expect(t).toEqual({ topBottom: 3, leftRight: 3 });
    });

    it("boundary: 6-page doc (≤6) gets relaxed, 7-page doc (>6) does not", () => {
        expect(getEffectiveRepeatThreshold({ analysisPageCount: 6 }))
            .toEqual({ topBottom: 2, leftRight: 3 });
        expect(getEffectiveRepeatThreshold({ analysisPageCount: 7 }))
            .toEqual({ topBottom: 3, leftRight: 3 });
    });

    // totalPageCount is the authoritative signal — a 5-page subset of a
    // 100-page paper should NOT relax.
    it("totalPageCount=100 with analysisPageCount=5 does NOT relax", () => {
        const t = getEffectiveRepeatThreshold({
            totalPageCount: 100,
            analysisPageCount: 5,
        });
        expect(t).toEqual({ topBottom: 3, leftRight: 3 });
    });

    it("totalPageCount=4 with analysisPageCount=4 DOES relax (genuinely short doc)", () => {
        const t = getEffectiveRepeatThreshold({
            totalPageCount: 4,
            analysisPageCount: 4,
        });
        expect(t).toEqual({ topBottom: 2, leftRight: 3 });
    });

    it("totalPageCount missing falls back to analysisPageCount (best-effort)", () => {
        const t = getEffectiveRepeatThreshold({ analysisPageCount: 5 });
        expect(t).toEqual({ topBottom: 2, leftRight: 3 });
    });

    it("totalPageCount=0 (invalid) falls back to analysisPageCount", () => {
        const t = getEffectiveRepeatThreshold({
            totalPageCount: 0,
            analysisPageCount: 5,
        });
        expect(t).toEqual({ topBottom: 2, leftRight: 3 });
    });
});

// ---------------------------------------------------------------------------
// Fix 4b: per-position threshold inside identifyElementsToRemove
// ---------------------------------------------------------------------------

describe("per-position threshold object", () => {
    it("top-margin candidate on 2 pages: caught with topBottom=2, missed with topBottom=3", () => {
        const analysis = oneTextPerPage(["recto title", "recto title"], "top");
        const caught = MarginFilter.identifyElementsToRemove(
            analysis,
            { topBottom: 2, leftRight: 3 },
            true,
        );
        expect(caught.candidates.some((c) => c.reason === "repeat")).toBe(true);

        const missed = MarginFilter.identifyElementsToRemove(
            analysis,
            { topBottom: 3, leftRight: 3 },
            true,
        );
        expect(missed.candidates.some((c) => c.reason === "repeat")).toBe(false);
    });

    it("left-margin candidate on 2 pages: NOT caught even when topBottom=2 (leftRight stays 3)", () => {
        const analysis = oneTextPerPage(["sidebar text", "sidebar text"], "left");
        const out = MarginFilter.identifyElementsToRemove(
            analysis,
            { topBottom: 2, leftRight: 3 },
            true,
        );
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(false);
    });

    it("numeric form preserves single-threshold backward compat", () => {
        const analysis = oneTextPerPage(["repeating", "repeating", "repeating"]);
        // numeric 3 → same as { topBottom: 3, leftRight: 3 }.
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(out.candidates.some((c) => c.reason === "repeat")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Fix 4b: distinct-page guard on page-number-sequence path
// ---------------------------------------------------------------------------

describe("page-number-sequence distinct-page guard", () => {
    it("does not flag a single page that emits two numeric margin elements as a sequence", () => {
        // Two separate elements on page 0 only. Old code would compare
        // pageNumberElements.length (2) >= requiredForPosition (2) and try
        // to build a sequence from `[1, 2]` → falsely detect.
        const elements = new Map<MarginPosition, MarginElement[]>([
            ["top", []],
            ["bottom", []],
            ["left", []],
            ["right", []],
        ]);
        for (const value of ["1", "2"]) {
            const line = makeLine(value, 100, 30);
            elements.get("top")!.push({
                text: value,
                position: "top",
                bbox: line.bbox,
                pageIndex: 0, // both on the SAME page
                line,
            });
        }
        const analysis: MarginAnalysis = {
            elements,
            counts: { top: 2, bottom: 0, left: 0, right: 0 },
        };
        const out = MarginFilter.identifyElementsToRemove(
            analysis,
            { topBottom: 2, leftRight: 3 },
            true,
        );
        // Only 1 distinct page → guard fails → no page_number candidate.
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
    });

    it("still flags page numbers when distinct pages reach the threshold", () => {
        const analysis = oneTextPerPage(["1", "2"]);
        const out = MarginFilter.identifyElementsToRemove(
            analysis,
            { topBottom: 2, leftRight: 3 },
            true,
        );
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
    });

    it("collapses to one element per page before the increasing-sequence check", () => {
        // Each page emits TWO numeric margin elements (e.g. left+right
        // headers both showing the same page number). Raw value list
        // would be `[1, 1, 2, 2, 3, 3]` which is NOT strictly
        // increasing; the per-page collapse picks one per page and
        // tests `[1, 2, 3]` which IS increasing.
        const elements = new Map<MarginPosition, MarginElement[]>([
            ["top", []],
            ["bottom", []],
            ["left", []],
            ["right", []],
        ]);
        for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
            // Two elements on each page with the same numeric value.
            const value = String(pageIndex + 1);
            for (let slot = 0; slot < 2; slot++) {
                const line = makeLine(value, 100 + slot * 200, 30);
                elements.get("top")!.push({
                    text: value,
                    position: "top",
                    bbox: line.bbox,
                    pageIndex,
                    line,
                });
            }
        }
        const analysis: MarginAnalysis = {
            elements,
            counts: { top: 6, bottom: 0, left: 0, right: 0 },
        };
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        // Sequence detected → page_number candidates emitted.
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Page-number runs: a page number advances with the page index, so stray
// numerals in the same zone or a numbering restart must not hide it.
// ---------------------------------------------------------------------------

/** Build a MarginAnalysis from explicit `[pageIndex, text, position]` entries. */
function textsOnPages(
    entries: [number, string, MarginPosition?][],
): MarginAnalysis {
    const elements = new Map<MarginPosition, MarginElement[]>([
        ["top", []],
        ["bottom", []],
        ["left", []],
        ["right", []],
    ]);
    for (const [pageIndex, text, position = "bottom"] of entries) {
        const line = makeLine(text, 100, position === "bottom" ? PAGE_H - 30 : 30);
        elements.get(position)!.push({ text, position, bbox: line.bbox, pageIndex, line });
    }
    const counts = {
        top: elements.get("top")!.length,
        bottom: elements.get("bottom")!.length,
        left: elements.get("left")!.length,
        right: elements.get("right")!.length,
    };
    return { elements, counts };
}

/** Footer page numbers `first..first+count-1` on pages `startPage..`. */
function footerNumbers(startPage: number, first: number, count: number): [number, string][] {
    return Array.from({ length: count }, (_, k) => [startPage + k, String(first + k)]);
}

function pageNumberRemovals(out: MarginRemovalResult, pageIndex: number): string[] {
    return Array.from(out.removalsByPage.get(pageIndex) ?? []).sort();
}

describe("page-number runs that advance with the page index", () => {
    it("removes footer page numbers when stray numerals elsewhere in the zone break the sequence", () => {
        // Footer numbers 1..20 on pages 2..21; a reference list reaching the
        // footer zone on later pages leaves a wrapped DOI tail and a
        // "1177/1098611116658875" fragment that parses as an "X/Y" page
        // range. Their values are not increasing in page order.
        const out = MarginFilter.identifyElementsToRemove(
            textsOnPages([
                ...footerNumbers(2, 1, 20),
                [30, "1078087418774641"],
                [31, "1177/1098611116658875"],
            ]),
            3,
            true,
        );
        expect(pageNumberRemovals(out, 2)).toEqual(["1"]);
        expect(pageNumberRemovals(out, 21)).toEqual(["20"]);
        expect(out.removalsByPage.has(30)).toBe(false);
        expect(out.removalsByPage.has(31)).toBe(false);
    });

    it("removes both runs when page numbering restarts", () => {
        // A compiled thesis: the frame numbered 1..6, then a reprinted part
        // with its own pagination 1..6.
        const out = MarginFilter.identifyElementsToRemove(
            textsOnPages([...footerNumbers(0, 1, 6), ...footerNumbers(8, 1, 6)]),
            3,
            true,
        );
        for (const pageIndex of [0, 5, 8, 13]) {
            expect(out.removalsByPage.get(pageIndex)?.size).toBe(1);
        }
    });

    it("keeps a stray numeral that shares a page with a run's page number", () => {
        const out = MarginFilter.identifyElementsToRemove(
            textsOnPages([...footerNumbers(0, 1, 8), [3, "1999"], [9, "2"]]),
            3,
            true,
        );
        expect(pageNumberRemovals(out, 3)).toEqual(["4"]);
    });

    it("does not treat numerals that do not track the page index as page numbers", () => {
        const out = MarginFilter.identifyElementsToRemove(
            textsOnPages([[0, "17"], [1, "3"], [2, "42"], [3, "8"], [4, "25"], [5, "11"]]),
            3,
            true,
        );
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
    });

    it("needs three pages for a run even under the short-document threshold", () => {
        // [5, 6] tracks the page index on two pages; the leading "9" breaks
        // the whole-zone sequence, so only a run could match.
        const out = MarginFilter.identifyElementsToRemove(
            textsOnPages([[0, "9"], [1, "5"], [2, "6"]]),
            { topBottom: 2, leftRight: 3 },
            true,
        );
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
    });

    it("finds footer page numbers whose texts a header sequence elsewhere already removed", () => {
        // Footer numbers 1..8 on pages 0..7; a reprinted article later in the
        // document carries its own header numbers 2..5 on pages 20..23.
        const analysis = textsOnPages([
            ...footerNumbers(0, 1, 8),
            ...([[20, "2"], [21, "3"], [22, "4"], [23, "5"]] as [number, string][]).map(
                ([pageIndex, text]): [number, string, MarginPosition] => [pageIndex, text, "top"],
            ),
        ]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(pageNumberRemovals(out, 1)).toEqual(["2"]);
        expect(pageNumberRemovals(out, 4)).toEqual(["5"]);
        expect(pageNumberRemovals(out, 20)).toEqual(["2"]);
    });

    it("keeps chapter numbers that do not advance with the page index", () => {
        // Header page numbers 1..30 on pages 0..29; chapter-opening pages
        // carry a large chapter number in the right zone. The header
        // sequence already accounts for the texts "1", "2", "3", which
        // keeps them out of the right zone's increasing-sequence check,
        // and they form no run.
        const analysis = textsOnPages([
            ...Array.from({ length: 30 }, (_, k): [number, string, MarginPosition] => [k, String(k + 1), "top"]),
            [0, "1", "right"],
            [9, "2", "right"],
            [21, "3", "right"],
        ]);
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(pageNumberRemovals(out, 9)).toEqual(["10"]);
        expect(pageNumberRemovals(out, 21)).toEqual(["22"]);
    });

    it("does not read side-zone numerals that advance one per page as page numbers", () => {
        // Footnote markers at the left text edge, one footnote per page,
        // numbered 2, 3, 4, … at varying heights; a stray "17" keeps the
        // whole-zone sequence check from matching.
        const elements = new Map<MarginPosition, MarginElement[]>([
            ["top", []],
            ["bottom", []],
            ["left", []],
            ["right", []],
        ]);
        const markers: [number, string, number][] = [[0, "17", 300], [4, "2", 450], [5, "3", 210], [6, "4", 380]];
        for (const [pageIndex, text, y] of markers) {
            const line = makeLine(text, 20, y);
            elements.get("left")!.push({ text, position: "left", bbox: line.bbox, pageIndex, line });
        }
        const out = MarginFilter.identifyElementsToRemove(
            { elements, counts: { top: 0, bottom: 0, left: markers.length, right: 0 } },
            3,
            true,
        );
        expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
    });

    describe("schema 4 (pageNumberRuns off)", () => {
        it("keeps the whole-zone sequence check all-or-nothing", () => {
            const out = MarginFilter.identifyElementsToRemove(
                textsOnPages([...footerNumbers(2, 1, 20), [30, "1078087418774641"], [31, "1177/1098611116658875"]]),
                3,
                true,
                false,
            );
            expect(out.candidates.some((c) => c.reason === "page_number")).toBe(false);
        });

        it("skips texts any zone already removed", () => {
            const analysis = textsOnPages([
                ...footerNumbers(0, 1, 8),
                ...([[20, "2"], [21, "3"], [22, "4"], [23, "5"]] as [number, string][]).map(
                    ([pageIndex, text]): [number, string, MarginPosition] => [pageIndex, text, "top"],
                ),
            ]);
            const out = MarginFilter.identifyElementsToRemove(analysis, 3, true, false);
            expect(pageNumberRemovals(out, 0)).toEqual(["1"]);
            expect(out.removalsByPage.has(1)).toBe(false);
            expect(pageNumberRemovals(out, 5)).toEqual(["6"]);
        });
    });
});

// ---------------------------------------------------------------------------
// Fix 4: end-to-end split-line alternating recto/verso headers
// ---------------------------------------------------------------------------

describe("split-line alternating headers (5I23IGRY shape)", () => {
    /**
     * Build a 4-page synthetic fixture mirroring the shape of the
     * 5I23IGRY journal:
     *   - even pages (0, 2): three top-margin elements per page —
     *     `·NNNN·` (left), `化工进展` (center), `2012年第31卷` (right)
     *   - odd pages (1, 3): three top-margin elements per page —
     *     `第11期` (left), `李磊等：Beta沸石合成研究进展` (center), `·NNNN·` (right)
     *
     * MuPDF emits each text run as its own raw line, so the cross-page
     * grouping sees 4 distinct verso lines and 4 distinct recto lines
     * with the page-number stripe varying per page.
     */
    function build4PageHeaders(): MarginAnalysis {
        const elements = new Map<MarginPosition, MarginElement[]>([
            ["top", []],
            ["bottom", []],
            ["left", []],
            ["right", []],
        ]);
        const top = elements.get("top")!;

        const versoCenter = "化工进展";
        const versoRight = "2012年第31卷";
        const rectoLeft = "第11期";
        const rectoCenter = "李磊等：Beta沸石合成研究进展";

        const pageNumbers = ["·2466·", "·2467·", "·2468·", "·2469·"];

        for (let pageIndex = 0; pageIndex < 4; pageIndex++) {
            const pn = pageNumbers[pageIndex];
            if (pageIndex % 2 === 0) {
                // verso: pn (left) + journal title (center) + volume (right)
                for (const text of [pn, versoCenter, versoRight]) {
                    const line = makeLine(text, 100, 30);
                    top.push({ text, position: "top", bbox: line.bbox, pageIndex, line });
                }
            } else {
                // recto: 第11期 (left) + author/title (center) + pn (right)
                for (const text of [rectoLeft, rectoCenter, pn]) {
                    const line = makeLine(text, 100, 30);
                    top.push({ text, position: "top", bbox: line.bbox, pageIndex, line });
                }
            }
        }

        const counts = { top: top.length, bottom: 0, left: 0, right: 0 };
        return { elements, counts };
    }

    it("relaxed threshold (4-page short doc) catches both verso and recto text repeats AND middot stripe", () => {
        const analysis = build4PageHeaders();
        const thresholds = getEffectiveRepeatThreshold({ analysisPageCount: 4 });
        // Sanity: helper relaxed top to 2.
        expect(thresholds.topBottom).toBe(2);

        const out = MarginFilter.identifyElementsToRemove(analysis, thresholds, true);
        const texts = out.candidates
            .filter((c) => c.reason === "repeat")
            .map((c) => c.text);
        // Verso text-heavy parts (each on 2 pages):
        expect(texts).toContain("化工进展");
        expect(texts).toContain("2012年第31卷");
        // Recto text-heavy parts (each on 2 pages):
        expect(texts).toContain("第11期");
        expect(texts).toContain("李磊等：beta沸石合成研究进展"); // normalized lowercase
        // Middot-wrapped page numbers grouped by templating — `·2466·`,
        // `·2467·`, `·2468·`, `·2469·` collapse to one template family
        // covering all 4 pages.
        const middotCandidate = out.candidates.find(
            (c) => c.reason === "repeat" && /·\d+·/.test(c.originalText),
        );
        expect(middotCandidate).toBeDefined();
        expect(middotCandidate!.pageIndices).toEqual([0, 1, 2, 3]);
    });

    it("default threshold of 3 misses the alternating verso/recto headers (regression baseline)", () => {
        const analysis = build4PageHeaders();
        const out = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        const texts = out.candidates
            .filter((c) => c.reason === "repeat")
            .map((c) => c.text);
        // 化工进展 only on 2 pages → not enough.
        expect(texts).not.toContain("化工进展");
        expect(texts).not.toContain("第11期");
        // The middot family still hits 4 pages → still caught.
        expect(out.candidates.some(
            (c) => c.reason === "repeat" && /·\d+·/.test(c.originalText),
        )).toBe(true);
    });
});

// ---------------------------------------------------------------------------
// Body-style spare — tight-margin layouts
// ---------------------------------------------------------------------------

const BODY_STYLE: TextStyle = {
    size: 9,
    font: "MinionPro-Regular",
    bold: false,
    italic: false,
};

function makeStyledLine(
    text: string,
    x: number,
    y: number,
    w: number,
    fontName: string,
    fontSize: number,
): RawLine {
    return {
        wmode: 0,
        bbox: bboxFromXYWH(x, y, w, 9, "top-left"),
        font: {
            name: fontName,
            family: fontName,
            weight: "normal",
            style: "normal",
            size: fontSize,
        },
        x,
        y,
        text,
    };
}

function makePageWithLines(lines: RawLine[]): RawPageData {
    const block: RawBlock = {
        type: "text",
        bbox: bboxFromXYWH(
            Math.min(...lines.map((L) => L.bbox.l)),
            Math.min(...lines.map((L) => L.bbox.t)),
            400,
            PAGE_H,
            "top-left",
        ),
        lines,
    };
    return {
        pageIndex: 0,
        pageNumber: 1,
        width: PAGE_W,
        height: PAGE_H,
        blocks: [block],
    };
}

const EMPTY_REMOVAL: MarginRemovalResult = {
    candidates: [],
    textsToRemove: new Set(),
    removalsByPage: new Map(),
};

describe("filterPageWithSmartRemoval — body-style spare", () => {
    it("spares a body-styled line that is entirely in the bottom-margin band", () => {
        // Page 792pt tall, simple bottom margin 40pt → margin band starts at y=752.
        // Body line at y=755 is entirely in the bottom margin.
        const bodyLine = makeStyledLine(
            "ture must be understood within the larger",
            45,
            755,
            300,
            "MinionPro-Regular",
            9,
        );
        const page = makePageWithLines([bodyLine]);
        const margins = { left: 25, top: 40, right: 25, bottom: 40 };
        const zone = { left: 60, top: 80, right: 60, bottom: 80 };

        const without = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            EMPTY_REMOVAL,
        );
        // No bodyStyles → simple filter drops the line as before.
        expect(without.blocks).toHaveLength(0);

        const withBody = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            EMPTY_REMOVAL,
            [BODY_STYLE],
        );
        expect(withBody.blocks).toHaveLength(1);
        expect(withBody.blocks[0].lines).toHaveLength(1);
        expect(withBody.blocks[0].lines![0].text).toBe(
            "ture must be understood within the larger",
        );
    });

    it("still drops non-body-styled marginalia (smaller font / different style) from the margin band", () => {
        // "index.html" footnote-style line in the bottom margin, smaller
        // font than body — typical for hyperlink footers / running URLs.
        const marginaliaLine = makeStyledLine(
            "index.html",
            45,
            755,
            60,
            "MinionPro-Regular",
            7, // ≠ body size 9
        );
        const page = makePageWithLines([marginaliaLine]);
        const margins = { left: 25, top: 40, right: 25, bottom: 40 };
        const zone = { left: 60, top: 80, right: 60, bottom: 80 };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            EMPTY_REMOVAL,
            [BODY_STYLE],
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("drops a body-font page number from the margin band (style match alone isn't enough — substance check)", () => {
        // Page number "17" rendered in the body font size in the bottom-
        // margin band. Style alone would falsely spare this; the substance
        // gate (≥2 words AND ≥8 alnum chars) keeps it out of extraction.
        // Mirrors the DPKD3QHI page-17 regression where smart-removal's
        // page-number sequence detector missed the bottom-margin sequence.
        const pageNumberLine = makeStyledLine(
            "17",
            292,
            760,
            10,
            "MinionPro-Regular",
            9, // body size + body font
        );
        const page = makePageWithLines([pageNumberLine]);
        const margins = { left: 25, top: 40, right: 25, bottom: 40 };
        const zone = { left: 60, top: 80, right: 60, bottom: 80 };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            EMPTY_REMOVAL,
            [BODY_STYLE],
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("drops a single-token body-font label like 'ESSAY' from the margin band (1 word fails the substance gate)", () => {
        const labelLine = makeStyledLine(
            "ESSAY",
            528,
            760,
            32,
            "MinionPro-Regular",
            9,
        );
        const page = makePageWithLines([labelLine]);
        const margins = { left: 25, top: 40, right: 25, bottom: 40 };
        const zone = { left: 60, top: 80, right: 60, bottom: 80 };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            EMPTY_REMOVAL,
            [BODY_STYLE],
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("smart-removal still beats the body-style spare (repeating body-styled header)", () => {
        // Body-styled line that ALSO matches a smart-removal candidate
        // (e.g. a section header that repeats across pages). The smart-
        // removal pass should still drop it.
        const repeatingHeader = makeStyledLine(
            "Repeating Header",
            45,
            755,
            120,
            "MinionPro-Regular",
            9,
        );
        const page = makePageWithLines([repeatingHeader]);
        const margins = { left: 25, top: 40, right: 25, bottom: 40 };
        const zone = { left: 60, top: 80, right: 60, bottom: 80 };

        const removal: MarginRemovalResult = {
            candidates: [
                {
                    text: "repeating header",
                    originalText: "Repeating Header",
                    reason: "repeat",
                    position: "bottom",
                    pageIndices: [0, 1, 2],
                },
            ],
            textsToRemove: new Set(["repeating header"]),
            removalsByPage: new Map([[0, new Set(["repeating header"])]]),
        };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            [BODY_STYLE],
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("keeps body-styled content normally inside the content area (regression: spare doesn't change in-content behavior)", () => {
        const inBody = makeStyledLine(
            "Inside the content area",
            45,
            400,
            200,
            "MinionPro-Regular",
            9,
        );
        const page = makePageWithLines([inBody]);
        const margins = { left: 25, top: 40, right: 25, bottom: 40 };
        const zone = { left: 60, top: 80, right: 60, bottom: 80 };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            EMPTY_REMOVAL,
            [BODY_STYLE],
        );
        expect(filtered.blocks).toHaveLength(1);
        expect(filtered.blocks[0].lines).toHaveLength(1);
    });
});

// ---------------------------------------------------------------------------
// Heading-size spare — smart-removal must not drop a heading-sized line
// just because the same text appears as a small-font running header on
// other pages. Mirrors the article-title vs running-head case (DK paper):
// title rendered at 17pt on p0 and as a 7-9pt running head on later pages
// share a normalized text key, so the cross-page repeat candidate covers
// both — but only the body-sized copies on later pages are real marginalia.
// ---------------------------------------------------------------------------

describe("filterPageWithSmartRemoval — heading-size spare", () => {
    const PRIMARY_BODY: TextStyle = {
        size: 9,
        font: "MinionPro-Regular",
        bold: false,
        italic: false,
    };

    // Helper to build a synthetic page where one heading-shaped line sits
    // in the upper smart zone (below the simple margin, above the zone
    // edge), so the smart-removal text-match path is the only thing that
    // could drop it.
    function pageWithTopLine(line: RawLine): RawPageData {
        return makePageWithLines([line]);
    }

    const margins = { left: 25, top: 40, right: 25, bottom: 40 };
    const zone = { left: 60, top: 80, right: 60, bottom: 80 };

    function removalFor(text: string): MarginRemovalResult {
        const normalized = text.toLowerCase();
        return {
            candidates: [
                {
                    text: normalized,
                    originalText: text,
                    reason: "repeat",
                    position: "top",
                    pageIndices: [0, 2, 4, 6, 8],
                },
            ],
            textsToRemove: new Set([normalized]),
            removalsByPage: new Map([[0, new Set([normalized])]]),
        };
    }

    it("spares a heading-sized line whose text matches a smart-removal candidate", () => {
        // Title-sized 17pt vs 9pt body → ratio 1.89× → heading.
        const titleLine = makeStyledLine(
            "Administrative Records Mask Racially Biased Policing",
            48,
            60,
            385,
            "AdvOT-Heading.B",
            17,
        );
        const page = pageWithTopLine(titleLine);
        const removal = removalFor(
            "Administrative Records Mask Racially Biased Policing",
        );

        // Without primaryBodyStyle the smart-removal still drops the line —
        // this is the pre-fix regression baseline.
        const dropped = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
        );
        expect(dropped.blocks).toHaveLength(0);

        // With primaryBodyStyle supplied, the heading-size spare keeps it.
        const kept = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            PRIMARY_BODY,
        );
        expect(kept.blocks).toHaveLength(1);
        expect(kept.blocks[0].lines).toHaveLength(1);
        expect(kept.blocks[0].lines![0].text).toBe(
            "Administrative Records Mask Racially Biased Policing",
        );
    });

    it("still drops a body-sized running header whose text matches the same candidate", () => {
        // Same text but rendered at 9pt body size → not a heading → drop.
        const runningHead = makeStyledLine(
            "Administrative Records Mask Racially Biased Policing",
            48,
            30,
            350,
            "MinionPro-Regular",
            9,
        );
        const page = pageWithTopLine(runningHead);
        const removal = removalFor(
            "Administrative Records Mask Racially Biased Policing",
        );

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            PRIMARY_BODY,
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("does not spare a marginally-larger running header (≤ 1.5× body)", () => {
        // Bold-italic running heads in books often render at body × ~1.2:
        // technically "heading-styled" by `classifyRole`, but in practice
        // running marginalia. The spare's stricter 1.5× cutoff keeps
        // these from leaking into extraction. 11pt vs 9pt body → 1.22×.
        const runningHead = makeStyledLine(
            "Chapter 1: What We Know About Police Use of Force",
            70,
            44,
            330,
            "Times-BoldItalic",
            11,
        );
        const page = pageWithTopLine(runningHead);
        const removal = removalFor(
            "Chapter 1: What We Know About Police Use of Force",
        );

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            PRIMARY_BODY,
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("does not protect non-heading marginalia like watermarks or page-number stripes", () => {
        // Body-sized stripe in the left margin zone — same physics as a
        // "Downloaded from cambridge.org" vertical watermark. Smart-removal
        // already covers this; the heading spare must not interfere.
        const stripe: RawLine = {
            wmode: 0,
            bbox: bboxFromXYWH(7, 522, 8, 260, "top-left"),
            font: {
                name: "MinionPro-Regular",
                family: "MinionPro-Regular",
                weight: "normal",
                style: "normal",
                size: 7,
            },
            x: 7,
            y: 522,
            text: "Downloaded from cambridge.org",
        };
        const page = makePageWithLines([stripe]);
        const removal: MarginRemovalResult = {
            candidates: [
                {
                    text: "downloaded from cambridge.org",
                    originalText: "Downloaded from cambridge.org",
                    reason: "repeat",
                    position: "left",
                    pageIndices: [0, 1, 2, 3, 4],
                },
            ],
            textsToRemove: new Set(["downloaded from cambridge.org"]),
            removalsByPage: new Map([
                [0, new Set(["downloaded from cambridge.org"])],
            ]),
        };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            PRIMARY_BODY,
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("does not spare 2-word journal-category chrome at heading size (e.g. `RESEARCH ARTICLE`)", () => {
        // Science / Nature / journal layouts often print a category
        // label ("RESEARCH ARTICLE", "REVIEW", "PERSPECTIVE",
        // "ORIGINAL RESEARCH") at the top of every page in a font
        // bigger than body. The label clears the size gate but is
        // still page chrome — keep it out of extraction. The ≥ 3-token
        // substance gate handles the common 1–2-word forms.
        const journalLabel = makeStyledLine(
            "RESEARCH ARTICLE",
            41,
            53,
            120,
            "AdvOT-Heading.B",
            13, // 13pt vs 8pt body → 1.625× → passes size gate
        );
        const page = pageWithTopLine(journalLabel);
        const removal: MarginRemovalResult = {
            candidates: [
                {
                    text: "research article",
                    originalText: "RESEARCH ARTICLE",
                    reason: "repeat",
                    position: "top",
                    pageIndices: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
                },
            ],
            textsToRemove: new Set(["research article"]),
            removalsByPage: new Map([[0, new Set(["research article"])]]),
        };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            { size: 8, font: "AdvTT-Body", bold: false, italic: false },
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("does not spare short large-font chrome (e.g. publisher volume marker `1 3`) even at heading size", () => {
        // Publishers sometimes stamp a 2–3 char volume/issue marker
        // ("1 3", "13", "Vol. 4") in a font that's larger than body but
        // is clearly not a real heading. Smart-removal sees the same
        // text repeat on every page → `repeat` candidate. The spare's
        // substance gate (≥ 2 word tokens AND ≥ 8 alnum chars) keeps
        // these out of extracted text.
        const volMarker = makeStyledLine(
            "1 3",
            52,
            736,
            41,
            "Springnew-Regular",
            15, // 15pt vs 10pt body → 1.5× → would pass size gate alone
        );
        const page = makePageWithLines([volMarker]);
        const removal: MarginRemovalResult = {
            candidates: [
                {
                    text: "1 3",
                    originalText: "1 3",
                    reason: "repeat",
                    position: "bottom",
                    pageIndices: [0, 1, 2, 3, 4],
                },
            ],
            textsToRemove: new Set(["1 3"]),
            removalsByPage: new Map([[0, new Set(["1 3"])]]),
        };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            { size: 10, font: "STIX-Regular", bold: false, italic: false },
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("still drops a heading-sized line when the matching candidate is a page_number (structural classifier wins)", () => {
        // Some publishers stamp the running page number in a slightly
        // larger font than body. The heading-spare must NOT bypass the
        // page-number sequence classifier — page numbers are reliably
        // identified by their increasing sequence, regardless of size.
        const bigPageNumber = makeStyledLine(
            "13",
            300,
            760,
            16,
            "AdvOT-Heading.B",
            14, // 14pt vs 9pt body → 1.55× → would trigger the heading-spare
        );
        const page = makePageWithLines([bigPageNumber]);
        const removal: MarginRemovalResult = {
            candidates: [
                {
                    text: "13",
                    originalText: "13",
                    reason: "page_number",
                    position: "bottom",
                    pageIndices: [12],
                },
            ],
            textsToRemove: new Set(["13"]),
            removalsByPage: new Map([[0, new Set(["13"])]]),
        };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            PRIMARY_BODY,
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("still drops a heading-sized line when the matching candidate is an identifier", () => {
        // Symmetric guard for the identifier branch — DOIs / URLs in
        // margins are removed regardless of font size.
        const bigDoi = makeStyledLine(
            "doi:10.1017/S0003055420000039",
            300,
            30,
            220,
            "AdvOT-Heading.B",
            13,
        );
        const page = makePageWithLines([bigDoi]);
        const removal: MarginRemovalResult = {
            candidates: [
                {
                    text: "doi:10.1017/s0003055420000039",
                    originalText: "doi:10.1017/S0003055420000039",
                    reason: "identifier",
                    position: "top",
                    pageIndices: [0],
                },
            ],
            textsToRemove: new Set(["doi:10.1017/s0003055420000039"]),
            removalsByPage: new Map([
                [0, new Set(["doi:10.1017/s0003055420000039"])],
            ]),
        };

        const filtered = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            PRIMARY_BODY,
        );
        expect(filtered.blocks).toHaveLength(0);
    });

    it("falls back to drop when primaryBodyStyle is undefined or has non-positive size", () => {
        const titleLine = makeStyledLine(
            "Repeating Title",
            48,
            60,
            120,
            "AdvOT-Heading.B",
            17,
        );
        const page = pageWithTopLine(titleLine);
        const removal = removalFor("Repeating Title");

        const noStyle = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
        );
        expect(noStyle.blocks).toHaveLength(0);

        const badSize = MarginFilter.filterPageWithSmartRemoval(
            page,
            margins,
            zone,
            removal,
            undefined,
            { size: 0, font: "x", bold: false, italic: false },
        );
        expect(badSize.blocks).toHaveLength(0);
    });
});

describe("filterPageByMargins — body-style spare", () => {
    it("spares a body-styled line in the simple-margin band", () => {
        const bodyLine = makeStyledLine(
            "As a case study, we utilize the Charlie Hebdo attack",
            45,
            760,
            350,
            "MinionPro-Regular",
            9,
        );
        const page = makePageWithLines([bodyLine]);
        const margins = { left: 25, top: 40, right: 25, bottom: 40 };

        const without = MarginFilter.filterPageByMargins(page, margins);
        expect(without.blocks).toHaveLength(0);

        const withBody = MarginFilter.filterPageByMargins(page, margins, [
            BODY_STYLE,
        ]);
        expect(withBody.blocks).toHaveLength(1);
    });
});

describe("smart removal on word-split rows", () => {
    // Some PDFs draw text word by word, so MuPDF emits every word as its own
    // line. Smart removal joins them back into rows: a running head repeats
    // as a whole, while common words of body rows that reach into a margin
    // zone do not count on their own.
    const margins = { left: 25, top: 40, right: 25, bottom: 40 };
    const zone = { left: 60, top: 80, right: 60, bottom: 80 };

    /** One line per word, glued left to right starting at `x`. */
    function row(words: string[], x: number, y: number): RawLine[] {
        let cursor = x;
        return words.map((word) => {
            const w = word.trim().length * 5 + (word.startsWith(" ") ? 2 : 0);
            const line = makeStyledLine(word, cursor, y, w, "Times-Roman", 9);
            cursor += w;
            return line;
        });
    }

    function buildPages(): RawPageData[] {
        const animals = ["lion", "tiger", "zebra", "otter"];
        return animals.map((animal, pageIndex) => ({
            ...makePageWithLines([
                // Running head, alone on its row.
                ...row(["Journal", " and", " Things"], 200, 48),
                // A body row inside the top zone; most of its words recur on
                // every page, one does not.
                ...row(["the", " quick", ` ${animal}`, " and", " the"], 100, 64),
                // A body row whose opening word sits in the left zone.
                ...row(["and", " in", " subjects", " under", " stress"], 45, 300),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
    }

    function analyze(pages: RawPageData[]): MarginRemovalResult {
        return MarginFilter.identifyElementsToRemove(
            MarginFilter.collectMarginElements(pages, zone),
            3,
        );
    }

    function keptText(page: RawPageData, removal: MarginRemovalResult): string[] {
        const filtered = MarginFilter.filterPageWithSmartRemoval(page, margins, zone, removal);
        return filtered.blocks.flatMap((b) => (b.lines ?? []).map((l) => l.text.trim()));
    }

    it("removes a running head split into one line per word", () => {
        const pages = buildPages();
        const removal = analyze(pages);
        expect(removal.candidates.map((c) => c.text)).toEqual(["journal and things"]);
        const kept = keptText(pages[1], removal);
        expect(kept).not.toContain("Journal");
        expect(kept).not.toContain("Things");
    });

    it("keeps body words that recur in the margin zone or match running-head words", () => {
        const pages = buildPages();
        const removal = analyze(pages);
        const kept = keptText(pages[2], removal);
        expect(kept.filter((t) => t === "and")).toHaveLength(2);
        expect(kept.filter((t) => t === "the")).toHaveLength(2);
        expect(kept).toEqual(expect.arrayContaining(["quick", "zebra", "in", "subjects"]));
    });

    it("matches a running head joined to its page number, digits aside", () => {
        const pages = buildPages();
        pages.forEach((page, pageIndex) => {
            page.blocks.push({
                type: "text",
                bbox: bboxFromXYWH(300, 735, 120, 9, "top-left"),
                lines: [
                    makeStyledLine(`${166 + pageIndex}`, 300, 735, 15, "Times-Roman", 9),
                    makeStyledLine("| Elegies of Diaspora", 317, 735, 100, "Times-Roman", 9),
                ],
            });
        });
        const removal = analyze(pages);
        const kept = keptText(pages[2], removal);
        expect(kept).not.toContain("168");
        expect(kept).not.toContain("| Elegies of Diaspora");
    });

    it("matches the parts of a corner row that spans two zones one by one", () => {
        // The running head sits in the top zone; its page number, set a word
        // space away, reaches below the top zone into the right zone.
        const pages = buildPages();
        pages.forEach((page, pageIndex) => {
            page.blocks.push({
                type: "text",
                bbox: bboxFromXYWH(400, 68, 190, 16, "top-left"),
                lines: [
                    makeStyledLine("Med Ultrason 2020; 22(2): 203-210", 400, 70, 150, "Times-Roman", 9),
                    { ...makeStyledLine(`${205 + 2 * pageIndex}`, 552, 68, 18, "Times-Roman", 9),
                        bbox: bboxFromXYWH(552, 68, 18, 16, "top-left") },
                ],
            });
        });
        const removal = analyze(pages);
        const kept = keptText(pages[1], removal);
        expect(kept).not.toContain("Med Ultrason 2020; 22(2): 203-210");
        expect(kept).not.toContain("207");
    });

    it("removes a running head that shares its row with other text", () => {
        const pages = buildPages();
        // On the last page a photo credit is set right before the running head.
        const credit = makeStyledLine("[Courtesy F. Vitart]", 140, 48, 58, "Times-Roman", 9);
        pages[3].blocks[0].lines!.push(credit);
        const removal = analyze(pages);
        const kept = keptText(pages[3], removal);
        expect(kept).toContain("[Courtesy F. Vitart]");
        expect(kept).not.toContain("Journal");
        expect(kept).not.toContain("Things");
    });

    it("matches the end of a row only against running heads of the same zone", () => {
        const pages = buildPages();
        // A footer opens with the running head's words.
        pages[2].blocks.push({
            type: "text",
            bbox: bboxFromXYWH(100, 735, 300, 9, "top-left"),
            lines: row(["Journal", " and", " Things", " Division,", " an", " American", " Company"], 100, 735),
        });
        const removal = analyze(pages);
        const kept = keptText(pages[2], removal);
        expect(kept).toEqual(expect.arrayContaining(["Journal", "Things", "Division,"]));
    });

    it("matches line by line with text rows off (PDF schema 4)", () => {
        const pages = buildPages();
        const removal = MarginFilter.identifyElementsToRemove(
            MarginFilter.collectMarginElements(pages, zone, false),
            3,
        );
        expect(removal.candidates.map((c) => c.text)).toEqual(
            expect.arrayContaining(["journal", "things"]),
        );
        const kept = MarginFilter.filterPageWithSmartRemoval(
            pages[1], margins, zone, removal, undefined, undefined, false,
        ).blocks.flatMap((b) => (b.lines ?? []).map((l) => l.text.trim()));
        expect(kept).not.toContain("Journal");
    });

    it("spares a heading-sized joined row whose running head differs only by digits", () => {
        const pages = [0, 1, 2, 3].map((pageIndex) => {
            const size = pageIndex === 2 ? 17 : 9;
            let x = 200;
            const lines = ["Chapter", ` ${pageIndex + 1}`, " Results"].map((word) => {
                const w = word.trim().length * (size / 2) + 2;
                const line = makeStyledLine(word, x, 48, w, "Times-Roman", size);
                x += w;
                return line;
            });
            return { ...makePageWithLines(lines), pageIndex, pageNumber: pageIndex + 1 };
        });
        const removal = analyze(pages);
        const primaryBody: TextStyle = { size: 9, font: "Times-Roman", bold: false, italic: false };
        const keep = (page: RawPageData) =>
            MarginFilter.filterPageWithSmartRemoval(page, margins, zone, removal, undefined, primaryBody)
                .blocks.flatMap((b) => (b.lines ?? []).map((l) => l.text.trim()));
        expect(keep(pages[1])).not.toContain("Results");
        expect(keep(pages[2])).toEqual(["Chapter", "3", "Results"]);
    });

    it("counts a running head emitted as one line on some pages and as several on others together", () => {
        const pages = [0, 1, 2, 3].map((pageIndex) => ({
            ...makePageWithLines(
                pageIndex < 2
                    ? [makeStyledLine("Journal of Things", 200, 48, 85, "Times-Roman", 9)]
                    : row(["Journal", " of", " Things"], 200, 48),
            ),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(removal.candidates.map((c) => c.text)).toEqual(["journal of things"]);
        expect(removal.candidates[0].pageIndices).toEqual([0, 1, 2, 3]);
        for (const page of pages) expect(keptText(page, removal)).toEqual([]);
    });

    it("finds a page-number sequence set beside a running head that changes per page", () => {
        const titles = ["Introduction", "Methods", "Results", "Discussion"];
        const pages = titles.map((title, pageIndex) => ({
            ...makePageWithLines(row([`${pageIndex + 1}`, ` ${title}`], 60, 48)),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(
            removal.candidates.filter((c) => c.reason === "page_number").map((c) => c.text),
        ).toEqual(["1", "2", "3", "4"]);
        expect(keptText(pages[1], removal)).toEqual(["Methods"]);
    });

    it("counts standalone page numbers toward a run that also sits beside running heads", () => {
        // Pages 0 and 1 set the number apart from the head; pages 2 and 3
        // set it a word space away from section titles that change.
        const titles = ["Introduction", "Methods", "Results", "Discussion"];
        const pages = titles.map((title, pageIndex) => ({
            ...makePageWithLines(
                pageIndex < 2
                    ? [
                        makeStyledLine(`${pageIndex + 1}`, 60, 48, 6, "Times-Roman", 9),
                        makeStyledLine(title, 120, 48, 60, "Times-Roman", 9),
                    ]
                    : row([`${pageIndex + 1}`, ` ${title}`], 60, 48),
            ),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(
            removal.candidates.filter((c) => c.reason === "page_number").map((c) => c.text).sort(),
        ).toEqual(["1", "2", "3", "4"]);
        for (const [i, page] of pages.entries()) {
            expect(keptText(page, removal)).toEqual([titles[i]]);
        }
    });

    it("keeps rows of bare numbers whose values differ from page to page", () => {
        const values = [["12", "80", "37"], ["99", "4", "63"], ["8", "26", "51"]];
        const pages = values.map((cells, pageIndex) => ({
            ...makePageWithLines(row([cells[0], ` ${cells[1]}`, ` ${cells[2]}`], 200, 735)),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(removal.candidates).toEqual([]);
        expect(keptText(pages[1], removal)).toEqual(["99", "4", "63"]);
    });

    it("still removes a page number split from its ornament", () => {
        // "-119-" emitted as "-119" and "-", one word space apart.
        const pages = [0, 1, 2].map((pageIndex) => ({
            ...makePageWithLines(row([`-${119 + pageIndex}`, "-"], 500, 735)),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(keptText(pages[1], removal)).toEqual([]);
    });

    it("counts page numbers the sequence already removes toward a run beside running heads", () => {
        // Three pages set the number apart, which the page-number sequence
        // removes; the last two set it a word space from changing titles.
        const titles = ["Introduction", "Data", "Methods", "Results", "Discussion"];
        const pages = titles.map((title, pageIndex) => ({
            ...makePageWithLines(
                pageIndex < 3
                    ? [
                        makeStyledLine(`${pageIndex + 1}`, 60, 48, 6, "Times-Roman", 9),
                        makeStyledLine(title, 120, 48, 60, "Times-Roman", 9),
                    ]
                    : row([`${pageIndex + 1}`, ` ${title}`], 60, 48),
            ),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        for (const [i, page] of pages.entries()) {
            expect(keptText(page, removal)).toEqual([titles[i]]);
        }
        const numbers = removal.candidates.filter((c) => c.reason === "page_number").map((c) => c.text);
        expect([...numbers].sort()).toEqual(["1", "2", "3", "4", "5"]);
    });

    it("ignores standalone numbers on pages crowded with them, such as figure ticks", () => {
        // Joined-row numbers step with the pages on two pages only; the other
        // pages' stepping numbers sit among many tick labels.
        const titles = ["Introduction", "Methods", "Results", "Discussion"];
        const pages = titles.map((title, pageIndex) => ({
            ...makePageWithLines(
                pageIndex < 2
                    ? row([`${pageIndex + 1}`, ` ${title}`], 60, 48)
                    : [0, 1, 2, 3, 4].map((k) =>
                        makeStyledLine(`${pageIndex + 1 - 2 + k}`, 300 + 30 * k, 30 + 20 * (k % 2) + 18, 6, "Times-Roman", 9),
                    ),
            ),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(removal.candidates.filter((c) => c.reason === "page_number")).toEqual([]);
    });

    it("leaves numbers that end running text unless they step with the pages", () => {
        const values = [3, 7, 8, 15];
        const nouns = ["lions", "tigers", "zebras", "otters"];
        const pages = values.map((value, pageIndex) => ({
            ...makePageWithLines(row(["the", ` ${nouns[pageIndex]}`, " grow", " with", ` ${value}`], 100, 735)),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(removal.candidates.filter((c) => c.reason === "page_number")).toEqual([]);
        expect(keptText(pages[2], removal)).toContain("8");
    });

    it("still matches lines that stand alone on their row", () => {
        const pages = buildPages();
        for (const page of pages) {
            page.blocks.push({
                type: "text",
                bbox: bboxFromXYWH(300, 735, 40, 9, "top-left"),
                lines: [makeStyledLine("Working Paper", 300, 735, 40, "Times-Roman", 9)],
            });
        }
        const removal = analyze(pages);
        expect(keptText(pages[3], removal)).not.toContain("Working Paper");
    });
});

describe("pageNumberObservations — margin numerals that may be printed page numbers", () => {
    function analysisOf(entries: { pageIndex: number; text: string; position?: MarginPosition; x?: number; width?: number; rowEndNumber?: boolean; lineCount?: number }[]): MarginAnalysis {
        const elements = new Map<MarginPosition, MarginElement[]>([
            ["top", []], ["bottom", []], ["left", []], ["right", []],
        ]);
        for (const { pageIndex, text, position = "top", x = 100, width, rowEndNumber, lineCount } of entries) {
            const line = makeLine(text, x, position === "bottom" ? PAGE_H - 30 : 30);
            const bbox = width ? bboxFromXYWH(x, line.bbox.t, width, 10, "top-left") : line.bbox;
            elements.get(position)!.push({
                text, position, bbox, pageIndex, line,
                ...(rowEndNumber ? { rowEndNumber } : {}),
                ...(lineCount ? { lineCount } : {}),
            });
        }
        const counts = {
            top: elements.get("top")!.length,
            bottom: elements.get("bottom")!.length,
            left: elements.get("left")!.length,
            right: elements.get("right")!.length,
        };
        return { elements, counts };
    }
    /** Observations after removal, with `pages` for footnote markers. */
    const observe = (analysis: MarginAnalysis, pages: readonly RawPageData[] = []) =>
        pageNumberObservations(
            analysis,
            MarginFilter.identifyElementsToRemove(analysis, 3, true).removalsByPage,
            new Map(pages.map((page) => [page.pageIndex, page])),
        );
    const values = (out: ReturnType<typeof observe>) =>
        out.map((o) => [o.pageIndex, o.value, o.edge ?? false]);

    it("reports removed page numbers with their values", () => {
        const out = observe(oneTextPerPage(["1", "2", "3", "4"], "bottom"));
        expect(values(out)).toEqual([[0, 1, false], [1, 2, false], [2, 3, false], [3, 4, false]]);
    });

    it("reports bare numbers the repeat pass removed", () => {
        // A numbering that restarts: "1".."3" recur on enough pages to be
        // removed as repeats before the page-number passes see them.
        const texts = ["1", "2", "3", "1", "2", "3", "1", "2", "3"];
        const out = observe(oneTextPerPage(texts, "bottom"));
        expect(out.map((o) => o.value)).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3]);
    });

    it("reports the page number at either end of a running head as an edge word", () => {
        const analysis = analysisOf([
            { pageIndex: 0, text: "644 R. Allen and A. Vignoles" },
            { pageIndex: 1, text: "Index of school segregation 645" },
        ]);
        const out = observe(analysis);
        expect(values(out)).toEqual([[0, 644, true], [1, 645, true]]);
    });

    it("reads letter-spaced digits as one number and drops their row-end digits", () => {
        const entries = [0, 1, 2, 3].flatMap((pageIndex) => {
            const digits = String(21 + pageIndex).split("");
            return [
                { pageIndex, text: digits.join(" "), lineCount: 2, width: 14 },
                { pageIndex, text: digits[1], rowEndNumber: true },
            ];
        });
        const out = observe(analysisOf(entries));
        expect(values(out)).toEqual([[0, 21, true], [1, 22, true], [2, 23, true], [3, 24, true]]);
    });

    it("keeps a removed page number's evidence when the same number is also an edge word", () => {
        // A footer row ("1 Journal of Things") and its standalone number, which
        // the page-number sequence removes.
        const entries = [0, 1, 2, 3].flatMap((pageIndex) => [
            { pageIndex, text: `${pageIndex + 1} Journal of Things`, position: "bottom" as const, x: 100, lineCount: 2 },
            { pageIndex, text: String(pageIndex + 1), position: "bottom" as const, x: 300 },
        ]);
        const out = observe(analysisOf(entries));
        expect(values(out)).toEqual([[0, 1, false], [1, 2, false], [2, 3, false], [3, 4, false]]);
    });

    it("reports page numbers set between dashes without removing them", () => {
        const analysis = oneTextPerPage(["- 1 -", "-2-", "— 3 —"], "bottom");
        expect(observe(analysis).map((o) => o.value)).toEqual([1, 2, 3]);
        const removal = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(removal.candidates.some((c) => c.reason === "page_number")).toBe(false);
    });

    it("reads letter-spaced digits between middle dots or dashes as one number", () => {
        // Full-width digits set glyph by glyph between two marks ("· ９ ３ ·",
        // "— １ ０ ０ —"), and the same in ASCII. The marks and their gaps make
        // the row about two ems wider than its digits.
        const rows = [
            ["· ９ ３ ·", "・ ９ ４ ・", "— ９ ５ —", "－ ９ ６ －", "— １ ０ ０ —"],
            ["· 9 3 ·", "‧ 9 4 ‧", "- 9 5 -", "– 9 6 –", "- 1 0 0 -"],
        ];
        for (const texts of rows) {
            const entries = texts.flatMap((text, pageIndex) => {
                const digits = normalizeDigits(text).replace(/\D/gu, "");
                return [
                    { pageIndex, text, position: "bottom" as const, lineCount: digits.length + 2, width: (digits.length + 2.2) * 8 },
                    { pageIndex, text: digits[digits.length - 1], position: "bottom" as const, rowEndNumber: true },
                ];
            });
            const out = observe(analysisOf(entries));
            expect(values(out)).toEqual([[0, 93, true], [1, 94, true], [2, 95, true], [3, 96, true], [4, 100, true]]);
            expect(out.every((o) => o.spaced)).toBe(true);
            // Read as the same folio set solid: "·93·", "—100—".
            expect(out[0].text).toMatch(/^.93.$/u);
        }
    });

    it("does not read a wrapped spaced number wider than its digits and marks", () => {
        const entries = ["· ９ ３ ·", "— １ ０ ０ —"].map((text, pageIndex) => (
            { pageIndex, text, position: "bottom" as const, lineCount: 4, width: 41 + 8 * pageIndex }
        ));
        expect(observe(analysisOf(entries))).toEqual([]);
    });

    it("does not read spaced digits with a mark on one side only as one number", () => {
        const texts = ["· ９ ３", "９ ３ ·", "— １ ０ ０", "１ ０ ０ —", "· ９ ３ —"];
        const entries = texts.map((text, pageIndex) => (
            { pageIndex, text, position: "bottom" as const, lineCount: 4, width: 32 }
        ));
        const out = observe(analysisOf(entries));
        expect(out.some((o) => o.value > 10 || o.spaced)).toBe(false);
    });

    it("does not join the same digit printed at both ends of a row between marks", () => {
        const entries = [4, 5, 6].map((n, pageIndex) => (
            { pageIndex, text: `· ${n} ${n} ·`, lineCount: 4, width: 400 }
        ));
        const out = observe(analysisOf(entries));
        expect(out.some((o) => o.value > 10)).toBe(false);
    });

    it("leaves margin removal of wrapped spaced numbers as it was", () => {
        // Label derivation alone reads them: removal sees text that matches
        // no page-number pattern, whatever its width.
        const analysis = analysisOf(["· ９ ３ ·", "· ９ ４ ·", "· ９ ５ ·", "· ９ ６ ·"].map((text, pageIndex) => (
            { pageIndex, text, position: "bottom" as const, lineCount: 4, width: 32 }
        )));
        const removal = MarginFilter.identifyElementsToRemove(analysis, 3, true);
        expect(removal.candidates.some((c) => c.reason === "page_number")).toBe(false);
        expect(observe(analysis).map((o) => o.value)).toEqual([93, 94, 95, 96]);
    });

    it("reports prefixed folios at a row's end with their prefix", () => {
        const analysis = analysisOf([
            { pageIndex: 0, text: "Cell Reports 40, 111280, August 23, 2022 e1", position: "bottom" },
            { pageIndex: 1, text: "S2 | Nature | Supplement", position: "bottom" },
            { pageIndex: 2, text: "Phys. Rev. B 96, 014105 (2017) 014105-3" },
            { pageIndex: 3, text: "212:4 F. Trujillo-Romero" },
        ]);
        const out = observe(analysis);
        expect(out.map((o) => [o.pageIndex, o.prefix, o.value])).toEqual([
            [0, "e", 1], [1, "S", 2], [2, "014105-", 3], [3, "212:", 4],
        ]);
    });

    it("does not read a year and month as a prefixed folio", () => {
        for (const pad of [true, false]) {
            const analysis = analysisOf([0, 1, 2].map((pageIndex) => ({
                pageIndex,
                text: `Issued: 2024-${pad ? "0" : ""}${pageIndex + 1}`,
                position: "bottom" as const,
            })));
            const out = observe(analysis);
            expect(out.filter((o) => o.prefix)).toEqual([]);
        }
        expect(parsePrefixedFolio("2024-3")).toBeNull();
        expect(parsePrefixedFolio("1043-5")).toEqual({ value: 5, prefix: "1043-" });
    });

    it("reads a prefixed folio after a bar but not after a caption's word", () => {
        const analysis = analysisOf([
            { pageIndex: 0, text: "Supplementary Information | S1", position: "bottom" },
            { pageIndex: 1, text: "see Figure S2", position: "bottom" },
        ]);
        const out = observe(analysis);
        expect(out.map((o) => [o.pageIndex, o.prefix, o.value])).toEqual([
            [0, "S", 1],
        ]);
    });

    it("splits a header's words at U+FFFD", () => {
        const analysis = analysisOf([
            { pageIndex: 0, text: "x�ACKNOWLEDGMENTS" },
            { pageIndex: 1, text: "-�2�-", position: "bottom" },
        ]);
        const out = observe(analysis);
        expect(values(out)).toEqual([[0, 10, true], [1, 2, true]]);
    });

    it("reads letter-spaced digits with wider gaps as one number", () => {
        const entries = [0, 1, 2, 3].map((pageIndex) => (
            { pageIndex, text: String(21 + pageIndex).split("").join("  "), lineCount: 2, width: 14 }
        ));
        const out = observe(analysisOf(entries));
        expect(out.map((o) => o.value)).toEqual([21, 22, 23, 24]);
    });

    it("does not join the same digit printed at both ends of a row", () => {
        const entries = [4, 5, 6].map((n, pageIndex) => (
            { pageIndex, text: `${n} ${n}`, lineCount: 2, width: 400 }
        ));
        const out = observe(analysisOf(entries));
        expect(out.some((o) => o.value > 10)).toBe(false);
    });

    it("counts a numeral printed twice on a page", () => {
        // A fixed volume number 16 in every footer, and page numbers 16-17.
        const analysis = analysisOf([
            { pageIndex: 0, text: "16", position: "bottom", x: 60 },
            { pageIndex: 0, text: "16", position: "bottom", x: 500 },
            { pageIndex: 1, text: "16", position: "bottom", x: 60 },
            { pageIndex: 1, text: "17", position: "bottom", x: 500 },
            { pageIndex: 2, text: "16 Journal of Things 16", position: "bottom", lineCount: 3 },
        ]);
        const out = observe(analysis);
        const counts = out.filter((o) => o.text === "16").map((o) => [o.pageIndex, o.occurrences ?? 1]);
        expect(counts).toEqual([[0, 2], [1, 1], [2, 2]]);
    });

    it("counts the characters of broken-up text once", () => {
        const analysis = analysisOf([{ pageIndex: 0, text: "2 1 0 7 i 2", position: "bottom", lineCount: 6 }]);
        const out = observe(analysis);
        expect(out.map((o) => [o.text, o.occurrences ?? 1])).toEqual([["2", 1]]);
    });

    it("does not report footnote markers as page numbers", () => {
        // Each page's footnote area opens with a small marker beside larger
        // text: "1", "2", "3" step one per page like page numbers.
        const sized = (text: string, x: number, size: number): RawLine => {
            const line = makeLine(text, x, PAGE_H - 40);
            return { ...line, bbox: bboxFromXYWH(x, PAGE_H - 40, Math.max(1, text.length * 0.6 * size), size, "top-left"), font: { ...line.font, size } };
        };
        const pages: RawPageData[] = [0, 1, 2, 3].map((pageIndex) => ({
            pageIndex,
            pageNumber: pageIndex + 1,
            width: PAGE_W,
            height: PAGE_H,
            viewBox: [0, 0, PAGE_W, PAGE_H],
            rotation: 0,
            blocks: [{
                type: "text",
                bbox: bboxFromXYWH(0, 0, PAGE_W, PAGE_H, "top-left"),
                lines: [sized(String(pageIndex + 1), 100, 5), sized("See the appendix for details.", 104, 9)],
            }],
        }));
        const analysis = MarginFilter.collectMarginElements(pages, { left: 60, top: 80, right: 60, bottom: 80 });
        expect(observe(analysis, pages)).toEqual([]);
    });
});

describe("spacedRowNumber", () => {
    it("reads bare letter-spaced digits as narrow as their digits", () => {
        expect(spacedRowNumber("2 1", 16, 8)).toBe("21");
        expect(spacedRowNumber("２ １", 16, 8)).toBe("21");
        expect(spacedRowNumber("2 1", 17, 8)).toBeNull();
    });

    it("sets a number between marks solid, keeping its marks", () => {
        expect(spacedRowNumber("· ９ ３ ·", 35.9, 9)).toBe("·93·");
        expect(spacedRowNumber("・ ９ ３ ・", 35.9, 9)).toBe("・93・");
        expect(spacedRowNumber("－ ９ ３ －", 35.9, 9)).toBe("-93-");
        expect(spacedRowNumber("— １ ０ ０ —", 47, 10)).toBe("—100—");
    });

    it("allows three ems for a mark on each side", () => {
        expect(spacedRowNumber("— ９ ９ —", 41.7, 10)).toBe("—99—");
        expect(spacedRowNumber("· ９ ３ ·", 45, 9)).toBe("·93·");
        expect(spacedRowNumber("· ９ ３ ·", 45.1, 9)).toBeNull();
        expect(spacedRowNumber("— １ ０ ０ —", 60.1, 10)).toBeNull();
    });

    it("reads U+FFFD as a space between the marks only", () => {
        expect(spacedRowNumber("-\uFFFD9\uFFFD3\uFFFD-", 30, 8)).toBe("-93-");
        expect(spacedRowNumber("9\uFFFD3", 16, 8)).toBeNull();
    });

    it("rejects one-sided, mismatched or non-mark wrappers and unspaced numbers", () => {
        for (const text of ["· 9 3", "9 3 ·", "· 9 3 —", "• 9 3 •", "( 9 3 )", "· 93 ·", "— 100 —", "· 9 ·"]) {
            expect(spacedRowNumber(text, 30, 8)).toBeNull();
        }
    });
});

describe("normalizeDigits", () => {
    it("returns ASCII text as it is", () => {
        const text = "Page 12 of 30 | S1 - 7 -";
        expect(normalizeDigits(text)).toBe(text);
    });

    it("folds compatibility and non-Latin digits to ASCII", () => {
        expect(normalizeDigits("\uFF11\uFF12")).toBe("12");
        expect(normalizeDigits("\u0663\u0664")).toBe("34");
        expect(normalizeDigits("Seite \u0967\u0968")).toBe("Seite 12");
        expect(normalizeDigits("p. \u00B2")).toBe("p. 2");
    });
});

describe("parseCounter — page counters", () => {
    it("reads the page and total of bare and page-word counters", () => {
        expect(parseCounter("3 of 12")).toEqual({ page: 3, total: 12 });
        expect(parseCounter("3/12")).toEqual({ page: 3, total: 12 });
        expect(parseCounter("Page 3 of 12")).toEqual({ page: 3, total: 12 });
        expect(parseCounter("Seite \uFF13 von \uFF13")).toEqual({ page: 3, total: 3 });
        expect(parseCounter("Page 3")).toBeNull();
        expect(parseCounter("2024-05")).toBeNull();
    });

    it("counts a bare counter only when the page is within the total", () => {
        expect(isPageCounter("3 из 12")).toBe(true);
        expect(isPageCounter("12 of 3")).toBe(false);
    });
});

describe("justified prose rows split word by word (PDF schema 5)", () => {
    // A justified line stretches its word spaces, and some PDFs come out of
    // MuPDF with each word as a line of its own, too far apart to join into a
    // row. Common words of such rows in a margin zone recur like a running
    // head would.
    const margins = { left: 25, top: 40, right: 25, bottom: 40 };
    const zone = { left: 60, top: 80, right: 60, bottom: 80 };

    /** Words two em (18pt at 9pt) apart, starting at `x`. */
    function justified(words: string[], x: number, y: number): RawLine[] {
        let cursor = x;
        return words.map((word) => {
            const w = word.length * 5;
            const line = makeStyledLine(word, cursor, y, w, "Times-Roman", 9);
            cursor += w + 18;
            return line;
        });
    }

    function buildPages(): RawPageData[] {
        const subjects = ["climate", "water", "heat", "health"];
        return subjects.map((subject, pageIndex) => ({
            ...makePageWithLines([
                makeStyledLine("Review", 280, 30, 30, "Times-Roman", 9),
                ...justified(["how", subject, "is", "impacting", "the"], 100, 60),
                // A row with a single word, as the last line of a paragraph.
                makeStyledLine("the", 100, 72, 15, "Times-Roman", 9),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
    }

    function keptText(page: RawPageData, removal: MarginRemovalResult, proseRows: boolean): string[] {
        return MarginFilter.filterPageWithSmartRemoval(page, margins, zone, removal, undefined, undefined, true, proseRows)
            .blocks.flatMap((b) => (b.lines ?? []).map((l) => l.text.trim()));
    }

    it("does not count the words of a justified prose row as margin elements", () => {
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(buildPages(), zone), 3);
        expect(removal.candidates.map((c) => c.text)).toEqual(["review"]);
    });

    it("keeps the words of a justified prose row and removes the running head", () => {
        const pages = buildPages();
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3);
        const kept = keptText(pages[1], removal, true);
        expect(kept).not.toContain("Review");
        expect(kept).toEqual(["how", "water", "is", "impacting", "the", "the"]);
    });

    it("spares a prose word that matches a running head elsewhere", () => {
        const pages = buildPages();
        // "is" is a repeat candidate from the other pages' single-word rows.
        const removal: MarginRemovalResult = {
            candidates: [{ text: "is", originalText: "is", pageIndices: [0, 2, 3], reason: "repeat", position: "top" }],
            textsToRemove: new Set(["is"]),
            removalsByPage: new Map([[1, new Set(["is"])]]),
        };
        expect(keptText(pages[1], removal, true)).toContain("is");
    });

    it("removes a running head whose narrow word gaps join some of its words into one row", () => {
        // "journal of" join into one row; "social" and "psychology" stand apart.
        const head = (): RawLine[] => [
            makeStyledLine("journal", 300, 45, 35, "Times-Roman", 9),
            makeStyledLine("of", 337, 45, 10, "Times-Roman", 9),
            ...justified(["social", "psychology"], 365, 45),
        ];
        const pages = buildPages().map((page) => ({
            ...page,
            blocks: [...page.blocks, { type: "text" as const, bbox: bboxFromXYWH(300, 45, 200, 9, "top-left"), lines: head() }],
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3);
        expect(removal.candidates.map((c) => c.text)).toContain("journal of");
        const kept = keptText(pages[1], removal, true);
        for (const word of ["journal", "of", "social", "psychology"]) expect(kept).not.toContain(word);
        expect(kept).toContain("impacting");
    });

    it("spares a body row's word that a running head repeats when the row's other lines are not removals", () => {
        const page = {
            ...makePageWithLines([
                ...justified(["in these examples binaural", "inhibition", "was observed in neurons"], 100, 60),
                makeStyledLine("the", 100, 72, 15, "Times-Roman", 9),
            ]),
            pageIndex: 1,
            pageNumber: 2,
        };
        const removal: MarginRemovalResult = {
            candidates: [{ text: "inhibition", originalText: "Inhibition", pageIndices: [0, 2, 3], reason: "repeat", position: "top" }],
            textsToRemove: new Set(["inhibition"]),
            removalsByPage: new Map([[1, new Set(["inhibition"])]]),
        };
        expect(keptText(page, removal, true)).toContain("inhibition");
    });

    it("still removes a lowercase running head set in a block of its own", () => {
        const pages = buildPages().map((page) => ({
            ...page,
            blocks: [
                ...page.blocks,
                { type: "text" as const, bbox: bboxFromXYWH(500, 30, 30, 9, "top-left"), lines: [makeStyledLine("nature", 500, 30, 30, "Times-Roman", 9)] },
            ],
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3);
        expect(removal.candidates.map((c) => c.text)).toContain("nature");
        expect(keptText(pages[1], removal, true)).not.toContain("nature");
    });

    it("removes a lowercase running head that MuPDF put in a paragraph's block", () => {
        const pages = ["climate", "water", "heat", "health"].map((subject, pageIndex) => ({
            ...makePageWithLines([
                makeStyledLine("nature", 280, 45, 30, "Times-Roman", 9),
                ...[`how ${subject} is changing the`, "rows of a paragraph set in", "the body of the page"].map((text, k) =>
                    makeStyledLine(text, 100, 300 + 12 * k, 300, "Times-Roman", 9),
                ),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3);
        expect(removal.candidates.map((c) => c.text)).toContain("nature");
        expect(keptText(pages[1], removal, true)).not.toContain("nature");
    });

    it("removes a lowercase running head with wide word spaces set in a block of its own", () => {
        const pages = buildPages().map((page) => ({
            ...page,
            blocks: [
                ...page.blocks,
                {
                    type: "text" as const,
                    bbox: bboxFromXYWH(300, 45, 200, 9, "top-left"),
                    lines: justified(["journal", "of", "social", "psychology"], 300, 45),
                },
            ],
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3);
        const kept = keptText(pages[1], removal, true);
        for (const word of ["journal", "of", "social", "psychology"]) expect(kept).not.toContain(word);
        expect(kept).toContain("impacting");
    });

    it("leaves single-line matching as it was with text rows off (PDF schema 4)", () => {
        const removal = MarginFilter.identifyElementsToRemove(
            MarginFilter.collectMarginElements(buildPages(), zone, false),
            3,
        );
        expect(removal.candidates.map((c) => c.text)).toEqual(expect.arrayContaining(["the", "is", "how"]));
    });
});

describe("Roman page numbers in a paragraph block (PDF schema 5)", () => {
    // MuPDF can put the page number in the block of the body rows above it;
    // the number is collected even though it reads as a lone lowercase word.
    const zone = { left: 60, top: 80, right: 60, bottom: 80 };

    it("removes the Roman page-number sequence", () => {
        const numerals = ["iii", "iv", "v", "vi"];
        const pages = numerals.map((numeral, pageIndex) => ({
            ...makePageWithLines([
                ...["the preface goes on with", "an account of sources", "and methods for"].map((text, k) =>
                    makeStyledLine(`${text} ${["maps", "towns", "rivers", "roads"][pageIndex]}`, 100, PAGE_H - 76 + 12 * k, 300, "Times-Roman", 9),
                ),
                makeStyledLine(numeral, 300, PAGE_H - 40, 10, "Times-Roman", 9),
            ]),
            pageIndex,
            pageNumber: pageIndex + 3,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        expect(numerals.map((_, pageIndex) => [...(removal.removalsByPage.get(pageIndex) ?? [])])).toEqual(
            numerals.map((numeral) => [numeral]),
        );
    });
});

describe("manuscript line numbers in the left margin (PDF schema 5)", () => {
    const zone = { left: 60, top: 80, right: 60, bottom: 80 };

    it("removes line numbers that run on from page to page", () => {
        let next = 1;
        const pages = [0, 1, 2].map((pageIndex) => ({
            ...makePageWithLines(
                Array.from({ length: 20 }, (_, k) => [
                    makeStyledLine(`${next++}`, 40, 100 + 28 * k, 10, "Times-Roman", 9),
                    makeStyledLine(`body text row ${k} on page ${pageIndex}`, 100, 100 + 28 * k, 400, "Times-Roman", 9),
                ]).flat(),
            ),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        expect(removal.removalsByPage.get(1)?.size).toBe(20);
        expect(removal.removalsByPage.get(1)?.has("21")).toBe(true);
    });

    it("removes line numbers that start below a title page's front matter", () => {
        let next = 1;
        const pages = [0, 1, 2].map((pageIndex) => ({
            ...makePageWithLines([
                ...(pageIndex === 0
                    ? ["A Title", "An Author", "A University", "Key words: lines"].map((text, k) =>
                        makeStyledLine(text, 100, 100 + 28 * k, 200, "Times-Roman", 9))
                    : []),
                ...Array.from({ length: pageIndex === 0 ? 12 : 20 }, (_, k) => {
                    const y = (pageIndex === 0 ? 224 : 100) + 28 * k;
                    return [
                        makeStyledLine(`${next++}`, 40, y, 10, "Times-Roman", 9),
                        makeStyledLine(`body text row ${k} on page ${pageIndex}`, 100, y, 400, "Times-Roman", 9),
                    ];
                }).flat(),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        expect(removal.removalsByPage.get(0)?.size).toBe(12);
        expect(removal.removalsByPage.get(2)?.size).toBe(20);
    });

    it("removes the line numbers of rows in the header and footer zones", () => {
        // 24 rows from y=70: each page's first row is in the header zone and
        // its last in the footer zone, so their numbers sit in the corners.
        let next = 1;
        const pages = [0, 1, 2].map((pageIndex) => ({
            ...makePageWithLines([
                // A page number in the top-left corner continues no line numbers.
                makeStyledLine(`${101 + pageIndex}`, 40, 30, 15, "Times-Roman", 9),
                ...Array.from({ length: 24 }, (_, k) => [
                    makeStyledLine(`${next++}`, 40, 70 + 28 * k, 10, "Times-Roman", 9),
                    makeStyledLine(`body text row ${k} on page ${pageIndex}`, 100, 70 + 28 * k, 400, "Times-Roman", 9),
                ]).flat(),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        for (const pageIndex of [0, 1, 2]) {
            const removed = removal.removalsByPage.get(pageIndex) ?? new Set();
            for (let n = 24 * pageIndex + 1; n <= 24 * (pageIndex + 1); n++) expect(removed.has(`${n}`)).toBe(true);
        }
    });

    it("removes line numbers on analysed pages that skip pages between them", () => {
        // Pages 0, 2 and 4 of a manuscript numbering 20 rows a page.
        const pages = [0, 2, 4].map((pageIndex) => ({
            ...makePageWithLines(
                Array.from({ length: 20 }, (_, k) => [
                    makeStyledLine(`${20 * pageIndex + k + 1}`, 40, 100 + 28 * k, 10, "Times-Roman", 9),
                    makeStyledLine(`body text row ${k} on page ${pageIndex}`, 100, 100 + 28 * k, 400, "Times-Roman", 9),
                ]).flat(),
            ),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        expect(removal.removalsByPage.get(2)?.has("41")).toBe(true);
        expect(removal.removalsByPage.get(4)?.size).toBe(20);
    });

    it("keeps numbers that go back down on a later analysed page", () => {
        const pages = [0, 2].map((pageIndex) => ({
            ...makePageWithLines(
                Array.from({ length: 20 }, (_, k) => [
                    makeStyledLine(`${k + 1}`, 40, 100 + 28 * k, 10, "Times-Roman", 9),
                    makeStyledLine(`item ${k} on page ${pageIndex}`, 100, 100 + 28 * k, 400, "Times-Roman", 9),
                ]).flat(),
            ),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        expect([...removal.removalsByPage.values()].flatMap((texts) => [...texts])).toEqual([]);
    });

    /** Pages of left-margin numbers 1, 2, … running on across pages, one per body row. */
    function numberedPages(pageCount: number, perPage: number, extra: (pageIndex: number) => RawLine[] = () => []): RawPageData[] {
        let next = 1;
        return Array.from({ length: pageCount }, (_, pageIndex) => ({
            ...makePageWithLines([
                ...Array.from({ length: perPage }, (_, k) => [
                    makeStyledLine(`${next++}`, 40, 100 + 28 * k, 10, "Times-Roman", 9),
                    makeStyledLine(`row ${k} on page ${pageIndex}`, 100, 100 + 28 * k, 400, "Times-Roman", 9),
                ]).flat(),
                ...extra(pageIndex),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
    }
    const removedTexts = (removal: MarginRemovalResult) => [...removal.removalsByPage.values()].flatMap((texts) => [...texts]);

    it("counts pages without margin text toward the pages a numbering must cover", () => {
        const prosePages = Array.from({ length: 7 }, (_, k) => ({
            ...makePageWithLines([makeStyledLine(`a page of prose ${k}`, 100, 300, 400, "Times-Roman", 9)]),
            pageIndex: 3 + k,
            pageNumber: 4 + k,
        }));
        const removal = MarginFilter.identifyElementsToRemove(
            MarginFilter.collectMarginElements([...numberedPages(3, 10), ...prosePages], zone),
            3,
            true,
            true,
        );
        expect(removedTexts(removal)).toEqual([]);
    });

    it("reads no line numbers without text rows", () => {
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(numberedPages(3, 20), zone, false), 3, true, true);
        expect(removedTexts(removal)).toEqual([]);
    });

    it("removes line numbers that another zone's page numbers repeat", () => {
        const pages = numberedPages(3, 20, (pageIndex) => [makeStyledLine(`${pageIndex + 1}`, 300, PAGE_H - 40, 10, "Times-Roman", 9)]);
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        expect(removal.removalsByPage.get(0)?.size).toBe(20);
        expect(removal.removalsByPage.get(2)?.has("3")).toBe(true);
    });

    it("keeps the numbers of a list set between paragraphs", () => {
        let next = 1;
        const prose = (pageIndex: number, y: number) =>
            Array.from({ length: 3 }, (_, k) => makeStyledLine(`prose row ${k} at ${y} on page ${pageIndex}`, 100, y + 28 * k, 400, "Times-Roman", 9));
        const pages = [0, 1, 2].map((pageIndex) => ({
            ...makePageWithLines([
                ...prose(pageIndex, 100),
                ...Array.from({ length: 10 }, (_, k) => [
                    makeStyledLine(`${next++}`, 40, 184 + 28 * k, 10, "Times-Roman", 9),
                    makeStyledLine(`item ${k} on page ${pageIndex}`, 100, 184 + 28 * k, 300, "Times-Roman", 9),
                ]).flat(),
                ...prose(pageIndex, 464),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        expect([...removal.removalsByPage.values()].flatMap((texts) => [...texts])).toEqual([]);
    });

    it("keeps the numbers of a list whose items wrap", () => {
        let next = 1;
        const pages = [0, 1, 2].map((pageIndex) => ({
            ...makePageWithLines(
                Array.from({ length: 10 }, (_, k) => [
                    makeStyledLine(`${next++}`, 40, 100 + 56 * k, 10, "Times-Roman", 9),
                    makeStyledLine(`item ${k} on page ${pageIndex} starts here and`, 100, 100 + 56 * k, 400, "Times-Roman", 9),
                    makeStyledLine(`wraps onto a second row`, 100, 128 + 56 * k, 200, "Times-Roman", 9),
                ]).flat(),
            ),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(pages, zone), 3, true, true);
        expect([...removal.removalsByPage.values()].flatMap((texts) => [...texts])).toEqual([]);
    });

    it("keeps contents references to consecutive pages", () => {
        for (const perPage of [5, 10]) {
            const contents = [0, 1, 2].map((pageIndex) => ({
                ...makePageWithLines(
                    Array.from({ length: perPage }, (_, k) => [
                        makeStyledLine(`Section ${pageIndex}.${k} title`, 100, 100 + 28 * k, 300, "Times-Roman", 9),
                        makeStyledLine(`${100 + perPage * pageIndex + k}`, PAGE_W - 40, 100 + 28 * k, 15, "Times-Roman", 9),
                    ]).flat(),
                ),
                pageIndex,
                pageNumber: pageIndex + 1,
            }));
            const removal = MarginFilter.identifyElementsToRemove(MarginFilter.collectMarginElements(contents, zone), 3, true, true);
            expect([...removal.removalsByPage.values()].flatMap((texts) => [...texts])).toEqual([]);
        }
    });
});

describe("page numbers that advance with the pages (PDF schema 5)", () => {
    // A contents page lists page references in its margin; they increase
    // from page to page too, but by far more than one per page.
    const zone = { left: 60, top: 80, right: 60, bottom: 80 };

    function buildPages(): RawPageData[] {
        const references = [[15, 19, 22], [95, 102, 137], [255, 260, 264], [351, 352, 358]];
        return references.map((refs, pageIndex) => ({
            ...makePageWithLines([
                makeStyledLine(`${pageIndex + 8}`, 20, 20, 10, "Times-Roman", 9),
                // A contents entry high on the page, its page reference in the top zone.
                makeStyledLine(["Introduction", "Methods", "Results", "Discussion"][pageIndex], 100, 50, 60, "Times-Roman", 9),
                makeStyledLine(`${refs[0] - 2}`, 300, 50, 12, "Times-Roman", 9),
                ...refs.map((ref, k) => makeStyledLine(`${ref}`, PAGE_W - 40, 200 + 20 * k, 15, "Times-Roman", 9)),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
    }

    function removed(pageNumberRuns: boolean): string[] {
        const removal = MarginFilter.identifyElementsToRemove(
            // Schema 4 has neither page-number runs nor running heads.
            MarginFilter.collectMarginElements(buildPages(), zone, true, pageNumberRuns),
            3,
            true,
            pageNumberRuns,
        );
        return [...(removal.removalsByPage.get(1) ?? [])].sort();
    }

    it("removes each page's own number and keeps the contents page references", () => {
        expect(removed(true)).toEqual(["9"]);
    });

    it("removes every number of the zone with page-number runs off (PDF schema 4)", () => {
        expect(removed(false)).toEqual(["102", "137", "9", "93", "95"]);
    });
});

describe("running heads that change from page to page (PDF schema 5)", () => {
    const margins = { left: 25, top: 40, right: 25, bottom: 40 };
    const zone = { left: 60, top: 80, right: 60, bottom: 80 };
    const line = (text: string, x: number, y: number, w = text.length * 5) =>
        makeStyledLine(text, x, y, w, "Times-Roman", 10);
    /** Rows of a paragraph 12pt apart from `y` (line boxes are 9pt tall). */
    const paragraph = (y: number, pageIndex: number, rows = 4) =>
        Array.from({ length: rows }, (_, k) => line(`Row ${k} of the body text on page ${pageIndex}, which runs across`, 72, y + 12 * k, 460));

    function buildPages(top: (pageIndex: number) => RawLine[], count = 6, bodyTop = 100): RawPageData[] {
        return Array.from({ length: count }, (_, pageIndex) => ({
            ...makePageWithLines([...top(pageIndex), ...paragraph(bodyTop, pageIndex)]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
    }

    function analyze(pages: RawPageData[], runningHeads = true): MarginRemovalResult {
        return MarginFilter.identifyElementsToRemove(
            MarginFilter.collectMarginElements(pages, zone, true, runningHeads),
            3,
        );
    }

    function keptText(page: RawPageData, removal: MarginRemovalResult): string[] {
        return MarginFilter.filterPageWithSmartRemoval(page, margins, zone, removal)
            .blocks.flatMap((b) => (b.lines ?? []).map((l) => l.text.trim()))
            .filter((text) => !text.startsWith("Row "));
    }

    it("counts a row as in the header zone when it starts there and its middle is there", () => {
        const box = bboxFromXYWH(100, 74, 200, 9, "top-left");
        expect(MarginFilter.getMarginPosition(box, PAGE_W, PAGE_H, zone)).toBeNull();
        expect(MarginFilter.getMarginPosition(box, PAGE_W, PAGE_H, zone, true)).toBe("top");
        const lower = bboxFromXYWH(100, 77, 200, 9, "top-left");
        expect(MarginFilter.getMarginPosition(lower, PAGE_W, PAGE_H, zone, true)).toBeNull();
    });

    it("removes a running head whose line box reaches past the header zone", () => {
        const pages = buildPages(() => [line("The Public and Its Policies", 200, 74)]);
        const removal = analyze(pages);
        expect(removal.runningHeads).toBe(true);
        for (const page of pages) expect(keptText(page, removal)).toEqual([]);
        // Schema 4 reads only rows entirely in the zone.
        const schema4 = analyze(pages, false);
        expect(keptText(pages[2], schema4)).toEqual(["The Public and Its Policies"]);
    });

    it("keeps a repeated first body row that reaches past the header zone", () => {
        // The paragraph's next row follows at its line spacing, so the row
        // does not stand apart.
        const pages = buildPages(() => [line("Continued from the previous page", 72, 74, 460)], 6, 86);
        const removal = analyze(pages);
        expect(removal.candidates).toEqual([]);
        expect(keptText(pages[1], removal)).toEqual(["Continued from the previous page"]);
    });

    it("does not count a running head's word across the zone edge toward the body's", () => {
        // A word-split PDF: "2000" is a word of the running head (reaching past
        // the zone's edge) on two pages, and of the first body row on another.
        const pages = buildPages((pageIndex) => (pageIndex === 1
            ? [line("2000", 194, 64), line("The most read article during", 72, 64, 110)]
            : [line("Scientometrics", 200, 74), line("2000", 300, 74)]), 3);
        const removal = analyze(pages);
        expect(keptText(pages[1], removal)).toContain("2000");
    });

    it("does not read a display-size chapter number across the header zone's edge", () => {
        // A 40pt "4" opening a chapter, its box from 60 to 100; the page
        // numbers are the footer's.
        const pages = Array.from({ length: 6 }, (_, pageIndex) => ({
            ...makePageWithLines([
                ...(pageIndex === 0 ? [{ ...makeStyledLine("4", 44, 60, 26, "Times-Roman", 40), bbox: bboxFromXYWH(44, 60, 26, 40, "top-left") }] : []),
                ...paragraph(110, pageIndex),
                line(`${pageIndex + 4}`, 300, 750, 6),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const analysis = MarginFilter.collectMarginElements(pages, zone, true, true);
        expect(analysis.elements.get("top")!.map((el) => el.text)).toEqual([]);
        expect(keptText(pages[0], analyze(pages))).toEqual(["4"]);
    });

    it("needs three pages for a repeat across the header zone's edge, also in a short document", () => {
        // A five-page paper repeats its "Method" heading on two pages; the
        // short-document threshold is two.
        const pages = buildPages((pageIndex) => (pageIndex === 1 || pageIndex === 3 ? [line("Method", 72, 74)] : []), 5);
        const removal = MarginFilter.identifyElementsToRemove(
            MarginFilter.collectMarginElements(pages, zone, true, true),
            getEffectiveRepeatThreshold({ totalPageCount: 5, analysisPageCount: 5 }),
        );
        expect(keptText(pages[3], removal)).toEqual(["Method"]);
    });

    it("keeps a caption's first line that reaches past the header zone on several pages", () => {
        // MuPDF splits the caption's label from its text: one joined row, read
        // with its numbers aside.
        const pages = buildPages((pageIndex) => [
            line(`Table ${pageIndex + 1}.`, 72, 74, 40),
            line("Estimated positions of parties", 113, 74, 150),
        ]);
        const removal = analyze(pages);
        expect(keptText(pages[2], removal)).toEqual(["Table 3.", "Estimated positions of parties"]);
    });

    it("keeps a lone lowercase word that reaches past the header zone", () => {
        const pages = buildPages(() => [line("the", 72, 74)]);
        const removal = analyze(pages);
        expect(keptText(pages[1], removal)).toEqual(["the"]);
    });

    it("keeps a heading set beside the page number", () => {
        const titles = ["Introduction", "Background", "Methods", "Results", "Discussion", "References"];
        const pages = buildPages((pageIndex) => [
            line(`${pageIndex + 20}`, 520, 40, 12),
            line(titles[pageIndex], 200, 40),
        ]);
        const removal = analyze(pages);
        expect(keptText(pages[1], removal)).toEqual(["Background"]);
    });

    it("does not take a footer's page number for a number in the header", () => {
        // "2 Background": the section number reaches past the header zone's
        // edge; the page number "2" is the footer's.
        const pages = Array.from({ length: 6 }, (_, pageIndex) => ({
            ...makePageWithLines([
                ...(pageIndex === 1 ? [line("2", 72, 74, 8), line("Background", 96, 74)] : []),
                ...paragraph(100, pageIndex),
                line(`${pageIndex + 1}`, 300, 750, 6),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(keptText(pages[1], removal)).toEqual(["2", "Background"]);
    });

    it("keeps a body row set beside the page number in the header zone", () => {
        const pages = buildPages((pageIndex) => [
            line(`${pageIndex + 20}`, 540, 48, 12),
            line(`An opening row of the body on page ${pageIndex}`, 72, 48, 400),
        ], 6, 60);
        const removal = analyze(pages);
        expect(removal.candidates.map((c) => c.reason)).not.toContain("running_head");
        expect(keptText(pages[1], removal)).toEqual(["An opening row of the body on page 1"]);
    });

    it("leaves text on the page number's row in the footer zone", () => {
        const notes = ["1 See Smith.", "2 See Jones.", "3 See Brown.", "4 See Green.", "5 See White.", "6 See Black."];
        const pages = Array.from({ length: 6 }, (_, pageIndex) => ({
            ...makePageWithLines([
                ...paragraph(100, pageIndex),
                line(notes[pageIndex], 72, 750),
                line(`${pageIndex + 20}`, 540, 750, 12),
            ]),
            pageIndex,
            pageNumber: pageIndex + 1,
        }));
        const removal = analyze(pages);
        expect(keptText(pages[1], removal)).toEqual(["2 See Jones."]);
    });

    it("removes lines that carry a page number stepping with the pages", () => {
        const numbers = ["xi", "xii", "xiii", "xiv", "xv", "xvi"];
        const heads = numbers.map((n, k) => (k % 2 === 0 ? `Contributors ${n}` : `${n}    Contributors`));
        const pages = buildPages((pageIndex) => [line(heads[pageIndex], 200, 40)]);
        // The text changes with the number: no repeat removes it.
        expect(analyze(pages, false).candidates).toEqual([]);
        const removal = analyze(pages);
        for (const page of pages) expect(keptText(page, removal)).toEqual([]);
    });

    it("keeps numbered entries at the top of the page whose text never recurs", () => {
        const topics = ["apples", "pears", "plums", "figs", "dates", "limes"];
        const pages = buildPages((pageIndex) => [line(`${pageIndex + 5} Notes on ${topics[pageIndex]}`, 72, 40)]);
        const removal = analyze(pages);
        expect(keptText(pages[2], removal)).toEqual(["7 Notes on plums"]);
    });

    it("keeps numbered captions at the top of the page", () => {
        // "Exhibit 3" on page 2, "Exhibit 4" on page 3: the number steps with
        // the pages, and some sit on the page number's row.
        const pages = buildPages((pageIndex) => [
            line(`${pageIndex + 20}`, 520, 40, 12),
            line(`Exhibit ${pageIndex + 1}`, 200, 40),
        ]);
        const removal = analyze(pages);
        expect(keptText(pages[2], removal)).toEqual(["Exhibit 3"]);
    });

    it("keeps a web address that reaches past the header zone", () => {
        const pages = buildPages((pageIndex) =>
            pageIndex === 1 ? [line("https://github.com/example/project", 72, 74)] : []);
        const removal = analyze(pages);
        expect(keptText(pages[1], removal)).toEqual(["https://github.com/example/project"]);
    });
});

describe("splitEdgeFolio", () => {
    it.each([
        ["xiv Preface", { value: 14, roman: true, title: "preface" }],
        ["Notes on Contributors xiii", { value: 13, roman: true, title: "notes on contributors" }],
        ["22 Tensors", { value: 22, roman: false, title: "tensors" }],
        ["24 | Author Name", { value: 24, roman: false, title: "author name" }],
        ["Contributors    \u00adxiii", { value: 13, roman: true, title: "contributors" }],
        ["94 • GLOSSARY", { value: 94, roman: false, title: "glossary" }],
    ])("reads %j", (text, expected) => {
        expect(splitEdgeFolio(text)).toEqual(expected);
    });

    it.each(["2. Data and Measurement", "Chapter", "12 34", "mix of things"])("finds no page number in %j", (text) => {
        expect(splitEdgeFolio(text)).toBeNull();
    });
});
