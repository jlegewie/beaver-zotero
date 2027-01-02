import type {
    DegradationSummary,
    ExtractionSettings,
    ExtractionTimings,
    PageGeometry,
} from "./types";

export const SCHEMA_VERSION = "5";

export type Rect = [number, number, number, number];
export type BBoxOrigin = "top-left";

export interface ExtractResultBase {
    schemaVersion: string;
    createdAt?: string;
    diagnostics?: ExtractionDiagnostics;
}

export interface ExtractionDiagnostics {
    timings?: ExtractionTimings;
    settings?: ExtractionSettings;
    engine?: "block" | "paragraph" | "structured";
    degradation?: {
        totalCount: number;
        pageCount: number;
    };
    /** `poor`: the chance, 0–1, that under 70% of the headings have their right place. */
    headingLevels?: { poor: number };
}

export interface MarkdownExtractResult extends ExtractResultBase {
    mode: "markdown";
    document: MarkdownDocument;
}

export interface StructuredExtractResult extends ExtractResultBase {
    mode: "structured";
    document: StructuredDocument;
    debug?: ExtractionDebug;
}

export interface StructuredExtractWithDebugResult {
    result: StructuredExtractResult;
    debug: ExtractionDebug;
}

export type BeaverExtractResult =
    | MarkdownExtractResult
    | StructuredExtractResult;

export interface SerializedExtractCacheMetadata {
    pageCount: number;
    pageLabels: Record<string, string>;
    /** See `CachedDocumentMetadata.derivedPageLabels`. */
    derivedPageLabels?: Record<string, string> | null;
    pages: (PageGeometry | null)[];
}

export interface SerializedBeaverExtractResult {
    mode: BeaverExtractResult["mode"];
    schemaVersion: string;
    pageCount: number;
    byteLength: number;
    jsonBytes: Uint8Array;
    cacheMetadata: SerializedExtractCacheMetadata;
}

export interface MarkdownDocument {
    pageCount: number;
    pageLabels?: Record<string, string>;
    pages: MarkdownPage[];
}

export interface MarkdownPage {
    index: number;
    label?: string;
    width: number;
    height: number;
    viewBox: Rect;
    rotation: 0 | 90 | 180 | 270;
    markdown: string;
}

export interface StructuredDocument {
    pageCount: number;
    /** Page labels the PDF declares (its `/PageLabels`), keyed by page index. */
    pageLabels?: Record<string, string>;
    /**
     * Page numbers printed in the page margins, keyed by page index. Derived
     * from the text, independent of `pageLabels`: pages inside a run of
     * printed numbers are labeled even when unnumbered; pages outside one are
     * absent. Omitted when derivation found nothing. Source of the printed
     * page labels (`resolvePrintedPageLabels`).
     */
    derivedPageLabels?: Record<string, string>;
    /**
     * The heading levels could not be worked out: every heading has level 1,
     * which says nothing about the document. Absent otherwise. PDF schema 6 on.
     */
    headingLevelsMissing?: true;
    /**
     * Origin for all public extraction rects on `pages[].items[].bbox` and
     * `pages[].items[].sentences[].bboxes`.
     */
    bboxOrigin: BBoxOrigin;
    bboxPrecision: number;
    /**
     * Citable content in reading order. PDF `margin` items (running heads,
     * page numbers, watermarks) are not part of the public document; the
     * extractor uses them internally and reports them only in debug output.
     * Citation ids resolve through an index derived from these pages.
     */
    pages: StructuredPage[];
}

export interface StructuredPage {
    index: number;
    label?: string;
    /**
     * `width`/`height` define the public extraction bbox frame for this page.
     * On rotated PDF pages, this frame may differ from the unrotated PDF user
     * space in `viewBox`. `rotation` is the normalized raw `/Rotate` value.
     */
    width: number;
    height: number;
    /** Effective CropBox intersected with MediaBox in unrotated PDF user space. */
    viewBox: Rect;
    rotation: 0 | 90 | 180 | 270;
    items: DocumentItem[];
}

export type DocumentItemKind =
    | "text"
    | "section_header"
    | "list_item"
    | "caption"
    | "footnote"
    | "formula"
    | "table"
    | "picture"
    | "reference"
    | "margin";

export const ID_PREFIXES = {
    sentence: "s",
    line: "l",
    text: "p",
    section_header: "heading",
    list_item: "list",
    caption: "caption",
    footnote: "footnote",
    formula: "eq",
    table: "table",
    picture: "fig",
    reference: "ref",
    margin: "margin",
} as const satisfies Record<DocumentItemKind | "sentence" | "line", string>;

export interface DocumentItemBase {
    id: string;
    kind: DocumentItemKind;
    pageIndex: number;
    order: number;
    /** Rect in the document's public extraction bbox frame. */
    bbox: Rect;
}

export interface TextBearingItem extends DocumentItemBase {
    /**
     * Exact paragraph reconstruction in reading order. For sentence-bearing
     * kinds (`text` / `caption` / `footnote` / `list_item`) this overlaps with
     * `sentences[].text` but is NOT byte-equal to `sentences.map(s => s.text).join(' ')`:
     * the splitter only emits ranges over the sentence-bearing characters, so
     * inter-sentence whitespace and inter-line filler (footnote runs, etc.)
     * live on `text` only. Use `text` for the canonical paragraph string and
     * `sentences[].text` for citation-aligned spans.
     */
    text: string;
}

export interface TextItem extends TextBearingItem {
    kind: "text";
    sentences?: Sentence[];
}

export interface SectionHeaderItem extends TextBearingItem {
    kind: "section_header";
    /** 1 is the document's largest division. PDF schemas before 6 give every heading level 1. */
    level: number;
    /**
     * `title`: the title of the document, not one of its sections. `doubtful`:
     * probably no heading (a running head, a byline, a label). An outline can
     * leave both out. Absent for section headings. PDF schema 6 on.
     */
    role?: "title" | "doubtful";
}

export interface ListItem extends TextBearingItem {
    kind: "list_item";
    sentences?: Sentence[];
}

export interface CaptionItem extends TextBearingItem {
    kind: "caption";
    sentences?: Sentence[];
}

export interface FootnoteItem extends TextBearingItem {
    kind: "footnote";
    sentences?: Sentence[];
}

/**
 * A display equation. `text` is the equation's extracted text, one row per
 * line; an equation number stays at the end of its row. Cited as the item,
 * never split into sentences. Empty when the equation has no text layer.
 */
export interface FormulaItem extends TextBearingItem {
    kind: "formula";
}

export interface MarginItem extends TextBearingItem {
    kind: "margin";
}

/**
 * One entry of a bibliographic reference list (or a piece of one that a
 * column or page break split off). Cited as a whole; never split into
 * sentences.
 */
export interface ReferenceItem extends TextBearingItem {
    kind: "reference";
}

/**
 * A table. `text` holds its rows, one per line, cells joined by " | "; each
 * row is one sentence, so rows are citable on their own.
 */
export interface TableItem extends TextBearingItem {
    kind: "table";
    sentences?: Sentence[];
}

export interface PictureItem extends DocumentItemBase {
    kind: "picture";
    /**
     * Text labels inside the figure (axis titles, legends, diagram boxes), one
     * row per line. Fragments, not sentences; rows of bare numbers are left
     * out. Absent when the figure has no labels.
     */
    text?: string;
}

export type DocumentItem =
    | TextItem
    | SectionHeaderItem
    | ListItem
    | CaptionItem
    | FootnoteItem
    | FormulaItem
    | TableItem
    | PictureItem
    | ReferenceItem
    | MarginItem;

export interface Sentence {
    id: string;
    order: number;
    text: string;
    /** Sentence fragment rects in the document's public extraction bbox frame. */
    bboxes: Rect[];
    /**
     * The sentence continues in the first sentence of the next `text` item in
     * reading order; items of other kinds between the two (footnotes,
     * captions, tables, figures, display equations) don't count.
     */
    joinWithNext?: boolean;
}

export interface DebugSentence extends Sentence {
    itemId: string;
    fragments?: DebugSentenceFragment[];
}

export type CitationKind = "item" | "sentence";

export interface CitationIndexEntry {
    id: string;
    kind: CitationKind;
    pageIndex: number;
    pageLabel?: string;
    itemId: string;
    sentenceId?: string;
}

export type CitationIndex = Record<string, CitationIndexEntry>;

export interface ExtractionDebug {
    pages?: Record<string, PageDebugData>;
    degradation?: Record<string, DegradationSummary>;
}

export interface PageDebugData {
    pageIndex: number;
    pageLabel?: string;
    width: number;
    height: number;
    counts: {
        items: number;
        sentences: number;
        columns?: number;
        lines?: number;
    };
    columns?: Rect[];
    lines?: DebugLine[];
    items?: DocumentItem[];
    sentences?: DebugSentence[];
    sentenceFragments?: DebugSentenceFragment[];
    droppedLineIds?: string[];
    marginCandidates?: unknown[];
    styleProfile?: unknown;
    marginDecisions?: unknown[];
    degradation?: DegradationSummary;
}

export interface DebugLine {
    id?: string;
    text?: string;
    bbox: Rect;
    columnIndex?: number;
}

export interface DebugSentenceFragment {
    lineIndex: number;
    text: string;
    bbox: Rect;
}
