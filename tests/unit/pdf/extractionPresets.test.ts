import { describe, expect, it } from "vitest";

import { SCHEMA_VERSION } from "@beaver/agent-core/extract/schema";
import {
    CURRENT_PDF_EXTRACTION_PRESET,
    PRODUCIBLE_PDF_SCHEMA_VERSIONS,
    applyPresetOverrides,
    pdfExtractionPreset,
    type PresetOverrides,
} from "../../../src/beaver-extract/schema/presets";
import { detailedStructuredTextOptions } from "../../../src/beaver-extract/worker/docHelpers";

describe("PDF extraction presets", () => {
    it("keeps text repair, style runs, hanging-indent blocks, heading label filters, isolated headings, page body styles, caption labels, margin text rows, item passes, regions, page-number runs, exclusive column lines, line joins, note markers, learned boundaries, table row evidence, grid table candidates and derived page labels off and ids document-wide for schema 4", () => {
        expect(pdfExtractionPreset("4")).toEqual({
            schemaVersion: "4",
            textRepair: false,
            styleRuns: false,
            hangingIndentBlocks: false,
            headingLabelFilters: false,
            isolatedHeadings: false,
            pageBodyStyles: false,
            captionLabels: false,
            marginTextRows: false,
            itemPasses: [],
            itemTypeModel: "m3",
            noticeRule: false,
            idScheme: "document",
            regions: false,
            pageNumberRuns: false,
            exclusiveColumnLines: false,
            lineJoins: false,
            noteMarkers: false,
            learnedBoundaries: false,
            tableRowEvidence: false,
            gridTableCandidates: false,
            derivedPageLabels: false,
            isolatedMarginRows: false,
            displayHeadings: false,
        });
    });

    it("turns text repair, style runs, hanging-indent blocks, heading label filters, isolated headings, page body styles, caption labels, margin text rows, the item-type and reference passes, regions, page-number runs, exclusive column lines, line joins, note markers, learned boundaries, table row evidence, grid table candidates and derived page labels on and ids page-scoped for schema 5", () => {
        expect(pdfExtractionPreset("5")).toEqual({
            schemaVersion: "5",
            textRepair: true,
            styleRuns: true,
            hangingIndentBlocks: true,
            headingLabelFilters: true,
            isolatedHeadings: true,
            pageBodyStyles: true,
            captionLabels: true,
            marginTextRows: true,
            itemPasses: ["itemTypes", "references"],
            itemTypeModel: "m3",
            noticeRule: false,
            idScheme: "page",
            regions: true,
            pageNumberRuns: true,
            exclusiveColumnLines: true,
            lineJoins: true,
            noteMarkers: true,
            learnedBoundaries: true,
            tableRowEvidence: true,
            gridTableCandidates: true,
            derivedPageLabels: true,
            isolatedMarginRows: false,
            displayHeadings: false,
        });
    });

    it("isolates margin rows, ends display headings before the text, runs the item-type model trained on them with the notice rule and gives headings levels in schema 6 and otherwise extracts like schema 5", () => {
        expect(pdfExtractionPreset("6")).toEqual({
            ...pdfExtractionPreset("5"),
            schemaVersion: "6",
            isolatedMarginRows: true,
            displayHeadings: true,
            itemPasses: ["itemTypes", "isolatedRows", "references", "headingLevels"],
            itemTypeModel: "m6",
            noticeRule: true,
        });
    });

    it("has a preset for schema 6 without producing it", () => {
        expect(PRODUCIBLE_PDF_SCHEMA_VERSIONS).not.toContain("6");
    });

    it("returns undefined for a version it can't produce", () => {
        expect(pdfExtractionPreset("3")).toBeUndefined();
    });

    it("uses the preset of the current schema version", () => {
        expect(CURRENT_PDF_EXTRACTION_PRESET.schemaVersion).toBe(SCHEMA_VERSION);
        expect(CURRENT_PDF_EXTRACTION_PRESET.textRepair).toBe(true);
        expect(CURRENT_PDF_EXTRACTION_PRESET.idScheme).toBe("page");
    });

    it("declares schema 4 and the current version producible, and every producible version has a preset", () => {
        expect(SCHEMA_VERSION).toBe("5");
        expect(PRODUCIBLE_PDF_SCHEMA_VERSIONS).toEqual(["4", "5"]);
        for (const version of PRODUCIBLE_PDF_SCHEMA_VERSIONS) {
            expect(pdfExtractionPreset(version)).toBeDefined();
        }
    });
});

describe("preset overrides", () => {
    it("turns an overridable switch off without touching the preset", () => {
        const preset = pdfExtractionPreset("5")!;
        expect(applyPresetOverrides(preset, { learnedBoundaries: false })).toEqual({ ...preset, learnedBoundaries: false });
        expect(preset.learnedBoundaries).toBe(true);
        expect(applyPresetOverrides(preset, undefined)).toBe(preset);
    });

    it("turns grid table candidates off for a development run", () => {
        const preset = pdfExtractionPreset("5")!;
        expect(applyPresetOverrides(preset, { gridTableCandidates: false }).gridTableCandidates).toBe(false);
        expect(preset.gridTableCandidates).toBe(true);
    });

    it("rejects switches that can't be overridden", () => {
        const preset = pdfExtractionPreset("5")!;
        expect(() => applyPresetOverrides(preset, { regions: false } as unknown as PresetOverrides)).toThrow(/can't be overridden/);
    });
});

describe("detailed structured-text options", () => {
    const options = (includeImages: boolean, version: string) =>
        detailedStructuredTextOptions(includeImages, pdfExtractionPreset(version)!.textRepair).split(",");

    it("keeps ligatures as single characters for schema 4", () => {
        expect(options(false, "4")).toEqual(["preserve-whitespace", "preserve-ligatures"]);
        expect(options(true, "4")).toEqual([
            "preserve-whitespace",
            "preserve-images",
            "preserve-ligatures",
        ]);
    });

    it("lets MuPDF expand ligatures into letters for schema 5", () => {
        for (const includeImages of [false, true]) {
            const opts = options(includeImages, "5");
            expect(opts).not.toContain("preserve-ligatures");
            expect(opts).toContain("use-known-glyph-outlines");
            expect(opts).toContain("map-symbol-private-use");
            expect(opts).toContain("use-glyph-name-for-garbage");
            expect(opts).toContain("space-after-symbols");
            expect(opts.includes("preserve-images")).toBe(includeImages);
        }
    });
});
