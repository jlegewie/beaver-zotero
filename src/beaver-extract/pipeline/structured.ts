/**
 * Structured extraction pipeline, one function per phase:
 *
 *  1. `analyzeDocument` — detailed walk of every target page, then the
 *     cross-page study of the analysis window (body style, repeating margin
 *     text).
 *  2. `segmentPages` — per page: region detection, rotation, margin filter,
 *     columns, lines and items. An optional `RegionPassObserver` sees what the
 *     region pass saw and did on each page (training export).
 *  3. `runItemPasses` — ordered document-level passes over the draft items
 *     of every page (`itemPasses.ts`); each preset lists its passes
 *     (`createItemPasses`).
 *  4. `mapSentences` — per page: sentence mapping, region item placement and
 *     margin items.
 *  5. `project` — the public structured result: projection and ids.
 *
 * `runExtraction` (`extract.ts`) runs steps 1–4; the op wrappers run step 5
 * on its result.
 *
 * Worker code: import package internals directly, never the `../index`
 * barrel (see `worker/ops.ts`).
 */

import { getEffectiveRepeatThreshold, pageNumberObservations } from "../MarginFilter";
import { findPageNumbering, pageEdgeRowObservations, type PageNumbering } from "../derivedPageLabels";
import { logColumnDetection, type ColumnDetectionResult } from "../ColumnDetector";
import { documentBodyExtents, regionFurnitureLines, runningMarginLines } from "../FilteredParagraphPipeline";
import { detectDominantTextOrientation, rotateBBox, type RotationAngle } from "../PageRotationNormalizer";
import type { BoundaryCapture, ParagraphDetectionSettings } from "../ParagraphDetector";
import type { SentenceSplitter } from "../SentenceMapper";
import type {
    DegradationSummary,
    InternalExtractionResult,
    InternalProcessedPage,
    RawLine,
    RawPageData,
    RawPageDataDetailed,
    StructuredPagePhaseTimings,
    StyleProfile,
} from "@beaver/agent-core/extract/types";
import { DEFAULT_MARGIN_ZONE } from "@beaver/agent-core/extract/types";
import {
    ITEM_KINDS,
    assignDocumentIds,
    presetRegionSettings,
    projectStructuredPage,
    type ExtractionDebug,
    type PdfExtractionPreset,
    type StructuredExtractResult,
} from "../schema";
import { findIsolatedRows, isolatedRowsPass, type IsolatedRow } from "../margins/isolatedRows";
import { studyMargins, type MarginStudy } from "../margins/marginStudy";
import { ITEM_TYPE_MODELS } from "../itemTypes/models";
import { ITEM_TYPE_PASS, itemTypePass } from "../itemTypes/pass";
import { REFERENCE_PASS, referencePass } from "../references/pass";
import { HEADING_LEVELS_PASS, headingLevelsPass } from "../sectionLevels/pass";
import { detectRegions, type RegionDetection } from "../regions/RegionDetector";
import { pageImageHashes, pageRegionDocContext } from "../regions/docContext";
import type { RegionDocContext } from "../regions/features";
import { regionItemsForPage, withoutLines, type PageRegionItems, type RegionItemDraft, type RegionItemSettings } from "../regions/regionItems";
import { REGION_MODEL } from "../regions/weights";
import { postLog } from "../worker/errors";
import type { DocumentLike } from "../worker/mupdfApi";
import type { GraphicsSummary } from "../worker/graphicsSummary";
import { DEFAULT_REGION_CONTEXT_PAGES } from "../worker/regionOps";
import {
    detectPageParagraphs,
    mapPageSentences,
    type PageParagraphs,
    type PageSentenceArgs,
} from "../worker/sentenceExtraction";
import {
    buildAnalysisFromDoc,
    type DocumentAnalysisContext,
    type DocumentStudyInput,
    type PageWalkCache,
    type ResolvedExtractionSettings,
} from "./documentAnalysis";
import { runPasses, type DraftDocument, type ItemPass, type PagePassTimings } from "./itemPasses";
import { pageLabelsToStringKeys, projectColumnRect, replaceControlCharsInResult } from "./output";

/** Item pass factories, by the name presets list them under. */
const ITEM_PASSES: Record<ItemPassName, (preset: PdfExtractionPreset) => ItemPass> = {
    itemTypes: (preset) => itemTypePass({ model: ITEM_TYPE_MODELS[preset.itemTypeModel], noticeRule: preset.noticeRule }),
    isolatedRows: () => isolatedRowsPass(),
    references: () => referencePass(),
    headingLevels: () => headingLevelsPass(),
};

export type ItemPassName = PdfExtractionPreset["itemPasses"][number];

/** The item passes of a preset, in order. */
export function createItemPasses(preset: PdfExtractionPreset): ItemPass[] {
    return preset.itemPasses.map((name) => ITEM_PASSES[name](preset));
}

/** Inputs shared by the per-page phases of one structured run. */
export interface StructuredRunContext {
    doc: DocumentLike;
    /** The schema preset; selects regions, grid candidates and margin matching. */
    preset: PdfExtractionPreset;
    opts: ResolvedExtractionSettings;
    requestedRepeatThreshold: number | undefined;
    pageCount: number;
    pageCache: PageWalkCache;
    /** Paragraph settings with the preset's switches applied (`presetParagraphSettings`). */
    paragraphSettings: ParagraphDetectionSettings;
    splitter: SentenceSplitter;
    /** Receives each page's region pass; absent in production. */
    regionObserver?: RegionPassObserver;
    /** Receives each page's item-boundary input; absent in production. */
    boundaryObserver?: BoundaryObserver;
}

/**
 * Observes the item-boundary input of every page of a structured run, as the
 * paragraph detector builds it (`BoundaryCapture.page`), during segmentation.
 * It must not modify what it is given.
 */
export type BoundaryObserver = BoundaryCapture;

/** Observers of a structured run (training exports); none in production. */
export interface StructuredRunObservers {
    region?: RegionPassObserver;
    boundaries?: BoundaryObserver;
}

/** What the region pass saw and did on one page (`RegionPassObserver`). */
export interface RegionPassPage {
    pageIndex: number;
    /** The walked page before regions removed any line (MuPDF frame). */
    page: RawPageDataDetailed;
    graphics: GraphicsSummary;
    /** Dominant text orientation: the page's reading frame. */
    textRotation: RotationAngle;
    /** Lines the document's margin analysis removes (`LINE_MARGIN`). */
    margin: ReadonlySet<RawLine>;
    /** The detector's document context for this page. */
    doc: RegionDocContext;
    /** The detection with its line routing; absent when the detector failed. */
    detection?: RegionDetection;
    /** The page's region items and the lines they absorbed. */
    result: PageRegionItems;
    /** The detector's error; the page then keeps its text as prose. */
    error?: string;
    /**
     * Column detection's split of the region items
     * (`ColumnDetectionResult.regionPieces`, `splitRegionItems`).
     */
    regionPieces: ColumnDetectionResult["regionPieces"];
    /** The page's detailed walk (with the graphics summary). */
    walkMs: number;
    /** Region detection, routing and items (orientation and margin lines included). */
    regionsMs: number;
}

/**
 * Observes the region pass of a structured run, page by page, after the page's
 * segmentation. It must not modify what it is given.
 */
export interface RegionPassObserver {
    page(page: RegionPassPage): void;
}

/** Step 1 result: the analysis context plus the detailed target walks. */
export interface StructuredDocumentStudy extends DocumentAnalysisContext {
    /** Detailed walk of every target page. */
    detailedTargets: Map<number, RawPageDataDetailed>;
    /** Time each target's detailed walk took, attributed to that page. */
    detailedMsByTarget: Map<number, number>;
    /** Where the document's pages keep their text and margins, with the preset's `isolatedMarginRows`. */
    marginStudy?: MarginStudy;
    /**
     * The page numbers the document prints, with the preset's
     * `derivedPageLabels`. Needs the margins of every page, so it is absent
     * when the analysis read only some.
     */
    numbering?: PageNumbering;
}

/** Step 2 result for one page. */
export interface SegmentedPage {
    rawPage: RawPageData;
    paragraphs: PageParagraphs;
    regions?: Pick<PageSentenceArgs, "regionItems" | "regionMargin" | "regionsMs">;
    /** Page time so far: its detailed walk and segmentation. */
    ms: number;
}

/** Step 3 result; the passes edit the draft items in place. */
export interface ItemPassResult {
    /** Each page's pass timings. */
    timings: PagePassTimings[];
    headingLevels?: InternalExtractionResult["headingLevels"];
}

/** Step 4 result. */
export interface MappedPages {
    pages: InternalProcessedPage[];
    perPageMs: number[];
    perPagePhases: StructuredPagePhaseTimings[];
}

/**
 * Step 1. Walks every target page in detailed mode first, so the
 * analysis-window step can reuse those walks instead of duplicating them
 * with a JSON walk.
 *
 * The detailed walk carries every field a JSON walk produces (line bbox,
 * font family/weight/style/size — the WASM `_wasm_font_*` helpers populate
 * the line font directly, so no separate `RawFontBridge` pass is needed for
 * the target page). Target pages therefore incur exactly one walk even when
 * they also live in the analysis window (the `analysisWindow=0` default).
 *
 * `walkMs` folds the detailed walks into the same counter the markdown
 * engines use, so profilers see a single "walk" total.
 */
export function analyzeDocument(
    input: DocumentStudyInput,
    targetIndices: number[],
): StructuredDocumentStudy {
    const { pageCache } = input;
    if (!pageCache.fontApi) {
        throw new Error(
            "runExtraction: engine='structured' requires a page cache with a `fontApi` so the detailed walker can populate line fonts",
        );
    }
    const tPreWalk = performance.now();
    const detailedTargets = new Map<number, RawPageDataDetailed>();
    const detailedMsByTarget = new Map<number, number>();
    const preWalkedTargets = new Map<number, RawPageData>();
    for (const i of targetIndices) {
        const tTargetPreWalk = performance.now();
        // Reuse the OCR gate's walk of this page when it sampled it. The
        // pipeline never needs image blocks, so a page the gate did not
        // sample is walked without them. Structured extraction is
        // full-document canonical output, so a page that fails to walk
        // fails the extraction.
        const detailed = pageCache.getDetailed(i, false);
        detailedMsByTarget.set(i, performance.now() - tTargetPreWalk);
        detailedTargets.set(i, detailed);
        // `RawPageDataDetailed` is structurally a `RawPageData` (readonly
        // arrays make blocks/lines covariant). Reusing the same object keeps
        // `pagesForFilterWithBridgedFonts` a no-op for the target page later on.
        preWalkedTargets.set(i, detailed as unknown as RawPageData);
    }
    const preWalkMs = performance.now() - tPreWalk;

    const analysis = buildAnalysisFromDoc(input, preWalkedTargets);
    const tStudy = performance.now();
    const marginStudy = input.preset.isolatedMarginRows
        ? studyMargins({
              pages: analysis.analysisPages,
              rotationOf: (page) => detectDominantTextOrientation(page, input.opts.marginZone ?? DEFAULT_MARGIN_ZONE),
          })
        : undefined;
    const { analysisPages, analysisPageByIndex, marginAnalysis, marginRemoval } = analysis;
    const numbering = input.preset.derivedPageLabels && analysisPageByIndex.size === input.pageCount
        ? findPageNumbering(
              [
                  ...pageNumberObservations(marginAnalysis, marginRemoval.removalsByPage, analysisPageByIndex),
                  ...pageEdgeRowObservations(analysisPages, undefined, input.opts.marginZone),
              ],
              input.pageCount,
          )
        : undefined;
    return {
        ...analysis,
        analysisMs: analysis.analysisMs + (performance.now() - tStudy),
        ...(marginStudy ? { marginStudy } : {}),
        ...(numbering ? { numbering } : {}),
        walkMs: analysis.walkMs + preWalkMs,
        detailedTargets,
        detailedMsByTarget,
    };
}

/**
 * Step 2. Region detection (with the preset's `regions`) and paragraph
 * detection for every target page, before any document-level item pass.
 */
export function segmentPages(
    ctx: StructuredRunContext,
    study: StructuredDocumentStudy,
    targetIndices: number[],
): SegmentedPage[] {
    const { opts, preset, pageCache, pageCount } = ctx;
    const { marginTextRows } = preset;
    const { analysisPages, analysisPageByIndex, marginRemoval, marginAnalysis, styleProfile, compoundVocabulary } = study;
    const regionImages = preset.regions ? new Map<number, Set<number>>() : undefined;
    const regionSettings = presetRegionSettings(preset);
    // Region detection keeps the document's running headers and footers out of regions.
    const bodyExtents = regionImages
        ? documentBodyExtents(analysisPages, { marginRemoval, styleProfile, margins: opts.margins, marginZone: opts.marginZone, marginTextRows })
        : new Map<string, { top: number; bottom: number }>();
    const runningRepeat = getEffectiveRepeatThreshold({
        requested: ctx.requestedRepeatThreshold,
        totalPageCount: pageCount,
        analysisPageCount: analysisPages.length,
    }).topBottom;
    if (regionImages) {
        for (const i of targetIndices) {
            const graphics = pageCache.graphicsFor(i);
            if (graphics) regionImages.set(i, pageImageHashes(graphics));
        }
    }
    const segmented: SegmentedPage[] = [];
    for (const i of targetIndices) {
        const tPage = performance.now();
        const rawPage = analysisPageByIndex.get(i)!;
        const preWalkedDetailedMs = study.detailedMsByTarget.get(i) ?? 0;
        let detailed = study.detailedTargets.get(i);
        let regionItems: RegionItemDraft[] | undefined;
        let regionMargin: RawLine[] | undefined;
        let regionsMs: number | undefined;
        let pageRotation: RotationAngle | undefined;
        let pagesForTarget = analysisPages;
        let observed: Omit<RegionPassPage, "regionPieces"> | undefined;
        let isolatedRows: IsolatedRow[] | undefined;
        if (regionImages && detailed) {
            const tRegions = performance.now();
            // Orientation is read from the full page: removing region text can
            // leave too little text to detect it.
            const rotation = detectDominantTextOrientation(detailed, opts.marginZone);
            const isolated = study.marginStudy ? findIsolatedRows(study.marginStudy, i, opts.marginZone) : undefined;
            const isolatedLines = isolated && new Set([...isolated.offPage, ...isolated.rows.flatMap((row) => row.lines.map((line) => line.source))]);
            // Running headers, footers and page numbers stay page furniture.
            const margin = isolatedLines ?? regionFurnitureLines(detailed, {
                marginRemoval,
                marginAnalysis,
                styleProfile,
                margins: opts.margins,
                marginZone: opts.marginZone,
                marginTextRows,
                pageRotation: rotation,
                repeat: runningRepeat,
                bodyExtents,
            });
            // Grid candidates end their rows at running headers and footers.
            const running = preset.gridTableCandidates
                ? runningMarginLines(detailed, {
                      marginAnalysis,
                      marginZone: opts.marginZone,
                      marginTextRows,
                      pageRotation: rotation,
                      repeat: runningRepeat,
                      bodyExtents,
                  })
                : undefined;
            const graphics = pageCache.graphicsFor(i);
            const pass = pageRegions(detailed, graphics, regionImages, pageCount, compoundVocabulary, margin, regionSettings, preset.gridTableCandidates, !!ctx.regionObserver, running);
            const regions = pass.result;
            if (regions.page !== detailed) {
                // The target without absorbed lines replaces the walked page, so
                // paragraph detection never sees them (and no font bridge runs).
                pageRotation = rotation;
                const stripped = regions.page;
                pagesForTarget = analysisPages.map((p) =>
                    p.pageIndex === i ? (stripped as unknown as RawPageData) : p,
                );
                detailed = stripped;
            }
            regionItems = regions.items;
            regionMargin = regions.margin;
            if (isolated) {
                // A table can take the isolated rows that run on into it, and text
                // no reader sees is set aside.
                const left = new Set<RawLine>(detailed.blocks.flatMap((block) => (block.type === "text" ? (block.lines ?? []) : [])));
                isolatedRows = isolated.rows.flatMap((row) => {
                    const lines = row.lines.filter((line) => left.has(line.source));
                    return lines.length > 0 ? [{ ...row, lines }] : [];
                });
                const offPage = isolated.offPage.filter((line) => left.has(line));
                if (offPage.length > 0) {
                    detailed = withoutLines(detailed, new Set(offPage));
                    regionMargin = [...regionMargin, ...offPage];
                }
                pageRotation = rotation;
            }
            regionsMs = performance.now() - tRegions;
            if (ctx.regionObserver) {
                observed = {
                    pageIndex: i,
                    page: study.detailedTargets.get(i)!,
                    graphics: graphics!,
                    textRotation: rotation,
                    margin,
                    ...pass,
                    walkMs: preWalkedDetailedMs,
                    regionsMs,
                };
            }
        }
        const paragraphs = detectPageParagraphs({
            doc: ctx.doc,
            pageIndex: rawPage.pageIndex,
            analysisPages: pagesForTarget,
            splitter: ctx.splitter,
            paragraphSettings: ctx.paragraphSettings,
            marginRemoval,
            styleProfile,
            compoundVocabulary,
            margins: opts.margins,
            marginZone: opts.marginZone,
            // The target page's margin text is matched by rows in every
            // schema, even where the analysis matched single lines (schema 4):
            // its output depends on it.
            marginTextRows: true,
            marginProseRows: marginTextRows,
            graphicsLayerMode: opts.graphicsLayerMode,
            // Reuse the detailed walk done in `analyzeDocument` so we don't pay
            // a second walk per target page.
            preWalkedDetailed: detailed!,
            preWalkedDetailedMs,
            regionItems,
            regionMargin,
            regionsMs,
            pageRotation,
            isolatedRows,
            ...(ctx.boundaryObserver ? { boundaries: ctx.boundaryObserver } : {}),
        });
        const { pageRotation: rotation, sourceWidth, sourceHeight, columnResult } = paragraphs.filteredResult;
        paragraphs.draft.frame = { rotation, sourceWidth, sourceHeight };
        if (regionItems) {
            paragraphs.draft.regions = regionItems.map((region) => ({
                kind: region.kind,
                bbox: rotation !== 0 ? rotateBBox(region.bbox, rotation, sourceWidth, sourceHeight) : region.bbox,
            }));
        }
        segmented.push({
            rawPage,
            paragraphs,
            regions: regionItems !== undefined ? { regionItems, regionMargin, regionsMs } : undefined,
            ms: preWalkedDetailedMs + (performance.now() - tPage),
        });
        if (observed) ctx.regionObserver!.page({ ...observed, regionPieces: columnResult.regionPieces });
    }
    return segmented;
}

/**
 * Step 3. Runs the item passes in order over the draft items of every page;
 * they edit them in place, and join the lines of items they rebuild with the
 * document's line-break vocabulary.
 */
export function runItemPasses(
    source: Pick<DocumentLike, "loadOutline">,
    pages: SegmentedPage[],
    study: StructuredDocumentStudy,
    pageCount: number,
    passes: readonly ItemPass[],
    paragraphSettings: ParagraphDetectionSettings,
): ItemPassResult {
    const doc: DraftDocument = {
        pages: pages.map(({ paragraphs }) => paragraphs.draft),
        pageCount,
        styleProfile: study.styleProfile,
        marginAnalysis: study.marginAnalysis,
        analysisPageIndices: study.analysisPages.map((page) => page.pageIndex),
        ...(study.marginStudy ? { marginStudy: study.marginStudy } : {}),
        ...(study.numbering ? { numbering: study.numbering } : {}),
        source: {
            outline: () => source.loadOutline(),
            page: (pageIndex) => study.detailedTargets.get(pageIndex),
        },
    };
    const timings = runPasses(passes, doc, { ...paragraphSettings, lineJoinVocabulary: study.compoundVocabulary });
    return { timings, ...(doc.headingLevels !== undefined ? { headingLevels: doc.headingLevels } : {}) };
}

/**
 * Step 4. Maps each page's paragraphs to sentences and assembles the internal
 * page. `content` is the paragraph detector's markdown, so structured-mode
 * `fullText` matches paragraph-engine markdown for the same pages.
 */
export function mapSentences(
    ctx: StructuredRunContext,
    pages: SegmentedPage[],
    passes: PagePassTimings[],
    compoundVocabulary: ReadonlySet<string>,
): MappedPages {
    const sentenceArgs = { paragraphSettings: ctx.paragraphSettings, splitter: ctx.splitter, compoundVocabulary };
    const out: MappedPages = { pages: [], perPageMs: [], perPagePhases: [] };
    pages.forEach(({ rawPage, paragraphs, regions, ms }, k) => {
        const tPage = performance.now();
        const { filteredResult } = paragraphs;
        const { passes: byPass, parts } = passes[k];
        let passMs = 0;
        for (const ms of Object.values(byPass)) passMs += ms;
        const passTimings: Partial<StructuredPagePhaseTimings> = {
            ...(byPass[REFERENCE_PASS] !== undefined ? { referencesMs: byPass[REFERENCE_PASS] } : {}),
            ...(byPass[ITEM_TYPE_PASS] !== undefined ? { itemTypesMs: byPass[ITEM_TYPE_PASS], ...parts } : {}),
            ...(byPass[HEADING_LEVELS_PASS] !== undefined ? { headingLevelsMs: byPass[HEADING_LEVELS_PASS] } : {}),
        };
        const { sentenceResult, phaseTimings } = mapPageSentences(
            { ...sentenceArgs, ...regions },
            paragraphs,
            passTimings,
        );
        logColumnDetection(rawPage.pageIndex, filteredResult.columnResult);
        out.pages.push({
            index: sentenceResult.pageIndex,
            label: rawPage.label,
            // sentenceResult.width/height are already in MuPDF
            // frame (the mapper reports source dims).
            width: sentenceResult.width,
            height: sentenceResult.height,
            viewBox: rawPage.viewBox,
            rotation: rawPage.rotation,
            content: filteredResult.paragraphResult.pageContent,
            columns: filteredResult.columnResult.columns.map((col) =>
                projectColumnRect(
                    col,
                    filteredResult.pageRotation,
                    filteredResult.sourceWidth,
                    filteredResult.sourceHeight,
                ),
            ),
            items: sentenceResult.items,
            sentences: sentenceResult.sentences,
            degradation: sentenceResult.degradation,
        } as InternalProcessedPage);
        out.perPageMs.push(ms + passMs + (performance.now() - tPage));
        out.perPagePhases.push(phaseTimings);
    });
    return out;
}

/**
 * Step 5. The public structured result of an internal result.
 *
 * Only citable kinds are published. Margin items stay internal: no consumer
 * reads them, and watermarks drawn glyph by glyph can make them a large share
 * of a document. They are appended after all other items, so dropping them
 * leaves the other items' order and ids unchanged. Debug output keeps them as
 * `marginDecisions`.
 */
export function project(
    result: InternalExtractionResult,
    preset: PdfExtractionPreset,
    bboxPrecision: number,
    includeDiagnostics = false,
    debug?: ExtractionDebug,
): StructuredExtractResult {
    replaceControlCharsInResult(result, preset);
    const pages = result.pages.map((page) =>
        projectStructuredPage(
            { ...page, items: page.items.filter((item) => ITEM_KINDS[item.kind].citable) },
            bboxPrecision,
        ),
    );
    assignDocumentIds(pages, preset.idScheme);
    const degradation = degradationSummary(result);
    const pageDegradation = degradationByPage(result);
    const mergedDebug: ExtractionDebug | undefined = pageDegradation
        ? {
            ...(debug ?? {}),
            degradation: {
                ...pageDegradation,
                ...(debug?.degradation ?? {}),
            },
        }
        : debug;
    return {
        mode: "structured",
        schemaVersion: preset.schemaVersion,
        createdAt: result.metadata.extractedAt,
        // Profiling/diagnostics payload is opt-in.
        ...(includeDiagnostics
            ? {
                diagnostics: {
                    settings: result.metadata.settings,
                    engine: "structured",
                    timings: result.metadata.timings,
                    ...(degradation ? { degradation } : {}),
                    ...(result.headingLevels ? { headingLevels: result.headingLevels } : {}),
                },
            }
            : {}),
        document: {
            pageCount: result.analysis.pageCount,
            pageLabels: pageLabelsToStringKeys(result.pageLabels),
            ...(result.derivedPageLabels
                ? { derivedPageLabels: pageLabelsToStringKeys(result.derivedPageLabels) }
                : {}),
            ...(result.headingLevels === null ? { headingLevelsMissing: true as const } : {}),
            bboxOrigin: "top-left",
            bboxPrecision,
            pages,
        },
        ...(mergedDebug ? { debug: mergedDebug } : {}),
    };
}

/**
 * Region items of one page and the page without the lines they absorb, with
 * the detection they come from. A page the detector fails on keeps its text
 * as prose; the failure is logged.
 */
function pageRegions(
    page: RawPageDataDetailed,
    graphics: GraphicsSummary | undefined,
    imagesByPage: ReadonlyMap<number, ReadonlySet<number>>,
    pageCount: number,
    vocabulary: ReadonlySet<string>,
    margin: ReadonlySet<RawLine>,
    settings: RegionItemSettings,
    gridCandidates: boolean,
    allGridFeatures: boolean,
    running?: ReadonlySet<RawLine>,
): Pick<RegionPassPage, "doc" | "detection" | "result" | "error"> {
    if (!graphics || !REGION_MODEL) {
        throw new Error(`Region detection needs a graphics summary and a model (page ${page.pageIndex})`);
    }
    const doc = pageRegionDocContext(page.pageIndex, imagesByPage, pageCount, DEFAULT_REGION_CONTEXT_PAGES);
    let detection: RegionDetection | undefined;
    try {
        detection = detectRegions(page, graphics, {
            pageIndex: page.pageIndex,
            doc,
            model: REGION_MODEL,
            route: true,
            margin,
            gridCandidates,
            allGridFeatures,
            ...(running ? { running } : {}),
        });
        return { doc, detection, result: regionItemsForPage(page, detection, vocabulary, settings) };
    } catch (err) {
        postLog("warn", `[mupdf-worker] region detection failed on page ${page.pageIndex}: ${String(err)}`);
        return { doc, detection, result: { page, items: [], margin: [] }, error: String(err) };
    }
}

function degradationSummary(result: InternalExtractionResult):
    | { totalCount: number; pageCount: number }
    | undefined {
    let totalCount = 0;
    let pageCount = 0;
    for (const page of result.pages) {
        const count = page.degradation?.count ?? 0;
        if (count > 0) {
            totalCount += count;
            pageCount += 1;
        }
    }
    return totalCount > 0 ? { totalCount, pageCount } : undefined;
}

function degradationByPage(
    result: InternalExtractionResult,
): Record<string, DegradationSummary> | undefined {
    const byPage: Record<string, DegradationSummary> = {};
    for (const page of result.pages) {
        if (!page.degradation || page.degradation.count <= 0) continue;
        byPage[String(page.index)] = page.degradation;
    }
    return Object.keys(byPage).length > 0 ? byPage : undefined;
}
