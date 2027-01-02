import { SCHEMA_VERSION } from "@beaver/agent-core/extract/schema";
import type { ExtractIdScheme } from "@beaver/agent-core/extract/ids";
import type { ParagraphDetectionSettings } from "../ParagraphDetector";
import type { RegionItemSettings } from "../regions/regionItems";

/**
 * Extraction switches selected by PDF schema version. Anything that changes
 * extracted text or ids belongs in a preset, so that every producible schema
 * version can still be extracted with the same WASM.
 */
export interface PdfExtractionPreset {
    schemaVersion: string;
    /**
     * Text repair: ligature expansion in the detailed walk, the fork-local
     * stext options `use-known-glyph-outlines`, `map-symbol-private-use`,
     * `use-glyph-name-for-garbage` and `space-after-symbols`, and
     * control-character replacement on the final result.
     */
    textRepair: boolean;
    /**
     * Record per-glyph style runs in the detailed walk (`RawLine.styleRuns`),
     * so heading detection judges a line by its majority styling rather than
     * by its first glyph.
     */
    styleRuns: boolean;
    /**
     * Read hanging-indent blocks (reference lists, footnotes, lists whose
     * wrapped lines sit at an inner edge) as entries with continuations
     * (`ParagraphDetectionSettings.hangingIndentBlocks`).
     */
    hangingIndentBlocks: boolean;
    /**
     * Heading detection demotes run-in label lines ("Keywords: …",
     * "Received: …"), display equations, bare web addresses and
     * supplementary / extended-data figure and table captions
     * (`ParagraphDetectionSettings.headingLabelFilters`).
     */
    headingLabelFilters: boolean;
    /**
     * Isolated headings: two same-style headings stacked a paragraph gap apart
     * are separate headings, and heading gaps are left out of a short column's
     * leading (`ParagraphDetectionSettings.isolatedHeadings`).
     */
    isolatedHeadings: boolean;
    /**
     * A page whose text is mostly set in a style other than the document's
     * body adds that style to its body styles, so lines in it are not
     * headings (`ParagraphDetectionSettings.pageBodyStyles`).
     */
    pageBodyStyles: boolean;
    /**
     * Sentence splitting keeps appendix / supplement-prefixed, panel-suffixed
     * and roman-numeral caption labels ("Table A1.", "Fig. S2", "Table IV.")
     * with their caption (`PostProcessContext.captionLabels`).
     */
    captionLabels: boolean;
    /**
     * Smart margin removal matches text rows rather than single MuPDF lines,
     * and keeps the words of justified prose rows on the page being filtered
     * (`MarginFilter.collectMarginElements`, `filterPageWithSmartRemoval`).
     */
    marginTextRows: boolean;
    /**
     * Item passes of structured extraction, in order (step 3, see
     * `pipeline/itemPasses.ts`). `itemTypes` runs the item-type model
     * (`itemTypes/pass.ts`): headings, footnotes, references and page
     * furniture come from the model instead of the paragraph detector's
     * heading heuristic. `references` splits and joins the reference items
     * into one item per entry (`references/pass.ts`); it reads the kinds
     * `itemTypes` gave. `isolatedRows` puts the isolated margin rows that
     * `itemTypes` read as content in their place (see `isolatedMarginRows`).
     * `headingLevels` gives the headings their levels, marks the document's
     * title and what may be no heading (`sectionLevels/pass.ts`); without it
     * every heading has level 1. It reads the finished headings, so it is last.
     */
    itemPasses: readonly ("itemTypes" | "isolatedRows" | "references" | "headingLevels")[];
    /**
     * Weights the `itemTypes` pass runs (`itemTypes/models.ts`). `m6` is
     * trained on the units of `isolatedMarginRows` and reads their margin
     * evidence (features version 3), so the two belong together.
     */
    itemTypeModel: "m3" | "m6";
    /**
     * The `itemTypes` pass also removes notices printed once (copyright,
     * license and DOI lines at the bottom of a first page), which `m6` keeps
     * as text (`itemTypes/notices.ts`).
     */
    noticeRule: boolean;
    /** How item and sentence ids are numbered (see `ExtractIdScheme`). */
    idScheme: ExtractIdScheme;
    /**
     * Region detection in structured extraction: tables, figures and display
     * equations become `table` / `picture` / `formula` items, and the text
     * lines they absorb leave the prose (see `regions/regionItems.ts`).
     */
    regions: boolean;
    /**
     * Margin page-number detection also accepts runs of page numbers that
     * advance with the page index, so stray numerals in the zone, numbering
     * restarts, or another zone's matching page numbers don't hide them; and a
     * zone's increasing numbers count as page numbers only when they advance
     * with the pages, removing only each page's own number (a contents page
     * keeps its page references). See `MarginFilter.identifyElementsToRemove`.
     */
    pageNumberRuns: boolean;
    /**
     * Line detection reads each raw line in one column only, so text inside
     * two overlapping column boxes is not emitted twice
     * (`ParagraphDetectionSettings.exclusiveColumnLines`).
     */
    exclusiveColumnLines: boolean;
    /**
     * Line breaks inside an item follow `decideLineJoin` (`lineJoins.ts`) in
     * both the structured and the markdown text: line-end hyphens decided
     * from the document's spelling and the word's shape, URLs, DOIs, number
     * ranges and CJK text joined without a space, soft hyphens removed
     * (`ParagraphDetectionSettings.lineJoins`).
     */
    lineJoins: boolean;
    /**
     * Footnote markers glued to text: a footnote's raised lead marker is set
     * off from its text ("1AI" → "1 AI"), a raised marker glued to a word in
     * body text is dropped ("context53"), and a body sentence continues past
     * the footnotes that sit between columns
     * (`ParagraphDetectionSettings.noteMarkers`).
     */
    noteMarkers: boolean;
    /**
     * Item boundaries from the learned boundary model instead of the
     * paragraph detector's line rules, and joins of blocks the column
     * detector cut out of one printed column
     * (`ParagraphDetectionSettings.learnedBoundaries`).
     */
    learnedBoundaries: boolean;
    /**
     * A heading in a style of its own ends before the paragraph below it,
     * also where the boundary model continues the item
     * (`ParagraphDetectionSettings.displayHeadings`).
     */
    displayHeadings: boolean;
    /**
     * Table rows read from the drawing and layout first: row rules and fill bands, an anchor
     * column; then the text, cell by cell. Column headers are read in levels (spanning headers
     * above the headings under them). Changes how a table's lines form rows, not which tables
     * are emitted (`RegionItemSettings.tableRowEvidence`).
     */
    tableRowEvidence: boolean;
    /**
     * Region detection also proposes grid candidates: blocks of lines whose
     * column gutters stay aligned over several rows, running text included
     * (`regions/gridCandidates.ts`), for text-heavy tables without rules.
     * Needs region weights trained on them (`REGION_GRID_FEATURES`).
     */
    gridTableCandidates: boolean;
    /**
     * Structured extraction reports the page numbers printed in the margins
     * as `document.derivedPageLabels` (see `derivedPageLabels.ts`).
     */
    derivedPageLabels: boolean;
    /**
     * Structured extraction deletes no margin text. Margin rows set apart from
     * the text are held back from region and column detection and reach the item
     * passes as items of their own (`margins/isolatedRows.ts`); other text in
     * the margins stays with the text it stands by. Needs `regions` and the
     * `isolatedRows` pass. The markdown engines, which have no item types, keep
     * the margin filter.
     */
    isolatedMarginRows: boolean;
}

const SCHEMA_5_PRESET: PdfExtractionPreset = { schemaVersion: "5", textRepair: true, styleRuns: true, hangingIndentBlocks: true, headingLabelFilters: true, isolatedHeadings: true, pageBodyStyles: true, captionLabels: true, marginTextRows: true, itemPasses: ["itemTypes", "references"], itemTypeModel: "m3", noticeRule: false, idScheme: "page", regions: true, pageNumberRuns: true, exclusiveColumnLines: true, lineJoins: true, noteMarkers: true, learnedBoundaries: true, tableRowEvidence: true, gridTableCandidates: true, derivedPageLabels: true, isolatedMarginRows: false, displayHeadings: false };

const PDF_EXTRACTION_PRESETS: Record<string, PdfExtractionPreset> = {
    "4": { schemaVersion: "4", textRepair: false, styleRuns: false, hangingIndentBlocks: false, headingLabelFilters: false, isolatedHeadings: false, pageBodyStyles: false, captionLabels: false, marginTextRows: false, itemPasses: [], itemTypeModel: "m3", noticeRule: false, idScheme: "document", regions: false, pageNumberRuns: false, exclusiveColumnLines: false, lineJoins: false, noteMarkers: false, learnedBoundaries: false, tableRowEvidence: false, gridTableCandidates: false, derivedPageLabels: false, isolatedMarginRows: false, displayHeadings: false },
    "5": SCHEMA_5_PRESET,
    // In development: the CLI can extract with it, the plugin does not produce it
    // (`PRODUCIBLE_PDF_SCHEMA_VERSIONS`), and its output may change at any time.
    "6": { ...SCHEMA_5_PRESET, schemaVersion: "6", isolatedMarginRows: true, displayHeadings: true, itemPasses: ["itemTypes", "isolatedRows", "references", "headingLevels"], itemTypeModel: "m6", noticeRule: true },
};

/** Preset for a PDF schema version, or `undefined` when it can't be produced. */
export function pdfExtractionPreset(schemaVersion: string): PdfExtractionPreset | undefined {
    return PDF_EXTRACTION_PRESETS[schemaVersion];
}

/**
 * Paragraph detection settings with the preset's switches applied. The caller
 * may override `hangingIndentBlocks`; `headingLabelFilters`,
 * `isolatedHeadings`, `pageBodyStyles`, `exclusiveColumnLines`, `lineJoins`,
 * `noteMarkers`, `learnedBoundaries` and `displayHeadings` always follow the
 * preset.
 */
export function presetParagraphSettings(
    preset: PdfExtractionPreset,
    settings?: ParagraphDetectionSettings,
): ParagraphDetectionSettings {
    return {
        hangingIndentBlocks: preset.hangingIndentBlocks,
        ...settings,
        headingLabelFilters: preset.headingLabelFilters,
        isolatedHeadings: preset.isolatedHeadings,
        pageBodyStyles: preset.pageBodyStyles,
        exclusiveColumnLines: preset.exclusiveColumnLines,
        lineJoins: preset.lineJoins,
        noteMarkers: preset.noteMarkers,
        learnedBoundaries: preset.learnedBoundaries,
        displayHeadings: preset.displayHeadings,
    };
}

/** Settings of the region pass's items (`regionItemsForPage`) for the preset. */
export function presetRegionSettings(preset: PdfExtractionPreset): RegionItemSettings {
    return { tableRowEvidence: preset.tableRowEvidence };
}

/**
 * Preset switches a development caller (the CLI) may override, to compare a
 * switch against its schema's setting (training exports, evaluation). The
 * plugin never overrides presets: the output is no longer the schema version
 * it names.
 */
export const OVERRIDABLE_PRESET_SWITCHES = ["learnedBoundaries", "displayHeadings", "tableRowEvidence", "gridTableCandidates"] as const;

export type PresetOverrides = Partial<Pick<PdfExtractionPreset, (typeof OVERRIDABLE_PRESET_SWITCHES)[number]>>;

/** `preset` with `overrides` applied; throws on a switch that can't be overridden. */
export function applyPresetOverrides(preset: PdfExtractionPreset, overrides: PresetOverrides | undefined): PdfExtractionPreset {
    if (!overrides) return preset;
    for (const [key, value] of Object.entries(overrides)) {
        if (!(OVERRIDABLE_PRESET_SWITCHES as readonly string[]).includes(key) || typeof value !== "boolean") {
            throw new Error(`Preset switch "${key}" can't be overridden (overridable: ${OVERRIDABLE_PRESET_SWITCHES.join(", ")})`);
        }
    }
    return { ...preset, ...overrides };
}

/** Preset for the current PDF schema version (`SCHEMA_VERSION`). */
export const CURRENT_PDF_EXTRACTION_PRESET: PdfExtractionPreset = (() => {
    const preset = pdfExtractionPreset(SCHEMA_VERSION);
    if (!preset) throw new Error(`No extraction preset for PDF schema ${SCHEMA_VERSION}`);
    return preset;
})();

/**
 * PDF schema versions the plugin serves on request and declares to the
 * backend. Every entry needs a preset; a preset alone does not make a version
 * producible.
 *
 * Schema 4 is served on demand so document-wide ids from earlier threads
 * (`s243`) still resolve; it is never cached or background-processed.
 */
export const PRODUCIBLE_PDF_SCHEMA_VERSIONS: readonly string[] = ["4", SCHEMA_VERSION];
