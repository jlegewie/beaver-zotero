import type { DuplicatesResultView } from '../protocol/duplicates';
import type { BatchProgressEntry } from "./batchProgress";
import type { TableRecord } from "../protocol/artifactProtocol";
export { tableResultMessages } from './tableResults';

/**
 * Tool-result view models.
 *
 * These are the client-agnostic, render-ready data models that carry *all* data
 * needed to render a successful tool call's expanded body, so the shared render
 * layer never loads Zotero data at render time. They mirror the backend view
 * models that ship on `ToolReturnMetadata.view`.
 */

import type { ContentKind, PartLocation } from "../types/citations";
import type { ExternalReference } from "../types/externalReferences";

// ---------------------------------------------------------------------------
// Shared row sub-models
// ---------------------------------------------------------------------------

/**
 * One row in an {@link ItemListView}.
 *
 * Reference invariant: `library_id`/`zotero_key` ALWAYS identify the resolved
 * *main* item the row is about — for read/view/fulltext that is the specific
 * attachment actually read/searched, never the bibliographic parent.
 * `display_name` describes that item's bibliographic identity (the regular item
 * itself, or its parent for an attachment/note). When the displayed identity is
 * the parent (the parent-centric tools), `attachment_label` names which
 * attachment the reference points at; for attachment-centric rows it stays
 * absent.
 */
export interface ItemRowView {
    /** Row discriminator (vs {@link AnnotationRowView}). */
    kind: "item";
    /** ALWAYS the resolved main item (e.g. the attachment read), never the parent. */
    library_id: number;
    zotero_key: string;
    /** Device-portable library identity ("u" | "g<groupID>"). */
    library_ref?: string;
    /** Row's primary identity — see "Row display conventions" (R/P/A/N). */
    display_name: string;
    /** The bib identity NOT shown by display_name: title (R/P), or "Smith 2004. Title" (A/N). */
    subtitle?: string | null;
    /**
     * The resolved attachment's own name ("supplement.pdf"); set ONLY when
     * display_name describes a different (parent) item — absent for
     * attachment-centric rows.
     */
    attachment_label?: string | null;
    /**
     * Zotero item type: "journalArticle", "book", "attachment", "note", ...,
     * or "table" for a Beaver table (a standalone snapshot opened in its table view).
     * Optional: some tools can't resolve it → the frontend falls back to a
     * generic icon via `itemTypeToIconName(undefined, ...)`.
     */
    item_type?: string | null;
    /**
     * Attachments only, icon disambiguation. A free string, BROADER than the
     * readable {@link ContentKind} (item lists can hold word/spreadsheet/audio/…).
     */
    content_kind?: string | null;
    /** Right-aligned locator badge: "PDF p. 1-3", "Lines 10-20" — LOCATION only (no status). */
    location_label?: string | null;
    /** Row outcome; the frontend maps it to styling (e.g. dim / error icon). */
    status?: "ok" | "error";
}

/**
 * One annotation row. Replaces the live `resolveAnnotationRef()` lookup.
 *
 * The annotation icon is derived from `annotation_type`
 * (highlight/underline/note/image/text), NOT from the `item_type` path used by
 * {@link ItemRowView}.
 *
 * Used both as the element type of {@link AnnotationListView} and as a row
 * variant of {@link ItemListView} (an item-list tool — e.g. get_metadata — can
 * reference an annotation, rendered as a colored annotation row).
 */
export interface AnnotationRowView {
    /** Row discriminator (vs {@link ItemRowView}). */
    kind: "annotation";
    library_id: number;
    zotero_key: string;
    /** Device-portable library identity ("u" | "g<groupID>"). */
    library_ref?: string;
    /** highlight | underline | note | image | text */
    annotation_type?: string | null;
    /** annotationText */
    text?: string;
    /** annotationComment */
    comment?: string;
    /** hex / CSS var; tints the icon */
    color?: string | null;
    /** Legacy display label, possibly the physical page. */
    page_label?: string;
    /** 1-based physical PDF page. */
    page_number?: number | null;
    printed_page_label?: string | null;
    /** bibliographic parent: "Smith 2020" */
    source_display_name?: string;
    /** resolved; not rendered today, kept for parity */
    tags?: string[];
}

/**
 * Row element of an {@link ItemListView}: an item, or (for tools like
 * get_metadata that can reference an annotation) an annotation. Discriminated
 * by `kind`.
 */
/**
 * A web page row (a `web-` id the tool read, e.g. in `extract`). Self-contained:
 * the click opens `url`; there is no library item to reveal.
 */
export interface WebPageRowView {
    kind: "web_page";
    /** The page's `web-` id. */
    web_id: string;
    /** The page's URL, opened on click. */
    url?: string;
    /** The page title, or its site when it has none. */
    display_name: string;
    /** The page's site, e.g. "who.int". */
    site?: string;
    /** Key of the site's icon in the view's `site_icons`, when one was fetched. */
    icon_host?: string;
    /** "error" when the tool failed on this page; absent or "ok" otherwise. */
    status?: "ok" | "error";
}

export type ItemListRow = ItemRowView | AnnotationRowView | WebPageRowView;

export interface CollectionRowView {
    collection_id?: string;
    /** Used by the reveal click. */
    library_id?: number;
    /** Device-portable library identity ("u" | "g<groupID>"). */
    library_ref?: string;
    /** Collection key (NOT an item key); the frontend maps it to a CollectionReference. */
    collection_key?: string;
    name: string;
}

export interface TagRowView {
    name: string;
    /** Number of top-level regular items carrying this tag. */
    item_count: number;
    /** Number of attachments carrying this tag. Absent on older results. */
    attachment_count?: number;
    /** Number of notes carrying this tag. Absent on older results. */
    note_count?: number;
    /** Number of annotations carrying this tag. Absent on older results. */
    annotation_count?: number;
    /** `manual` if any occurrence is user-added, otherwise `automatic`. Absent on older results. */
    tag_type?: 'manual' | 'automatic';
}

/** One find_in_attachments match (snippet + click-to-highlight target). */
export interface AttachmentMatchView {
    snippet: string;
    page_number?: number | null;
    /** Printed label for PDF matches, explicit marker for EPUB matches. */
    page_label?: string | null;
    /** Same compact shape Citation.locations uses. */
    target?: PartLocation | null;
}

export interface AttachmentSearchRowView {
    library_id: number;
    zotero_key: string;
    /** Device-portable library identity ("u" | "g<groupID>"). */
    library_ref?: string;
    /** Parent "Smith 2024" or external filename. */
    display_name: string;
    /** Zotero item type for the icon (itemTypeToIconName); null when unresolved. */
    item_type?: string | null;
    /** Also disambiguates the attachment icon. */
    content_kind: "pdf" | "epub" | "text" | "snapshot";
    /**
     * Per-attachment search outcome. The backend omits this when it is the
     * default `"ok"` (only `no_matches`/`error` rows carry it), so a missing
     * value means a successful search — treat absent as `"ok"`.
     */
    status?: "ok" | "no_matches" | "error";
    match_count: number;
    pages: number[];
    /** Omitted by the backend for `no_matches`/`error` rows; treat absent as empty. */
    matches?: AttachmentMatchView[];
    error?: string | null;
    /** External-file ref; filename/availability resolved client-side. */
    is_external: boolean;
}

// ---------------------------------------------------------------------------
// Top-level views (discriminated by `view_type`)
// ---------------------------------------------------------------------------

export interface ItemListView {
    view_type: "item_list";
    tool_name: string;
    items: ItemListRow[];
    /** Web page rows' site icons (small image data URIs) by the rows' `icon_host`. */
    site_icons?: Record<string, string> | null;
}

export interface AnnotationListView {
    view_type: "annotation_list";
    tool_name: "get_annotations" | "find_annotations";
    annotations: AnnotationRowView[];
    /**
     * "with-parent" → source name + page on a 2nd line; "compact" → page inline.
     * Derived from tool_name + whether the query was scoped to one attachment.
     */
    variant: "with-parent" | "compact";
}

/** find_related_works view data */
export interface RelatedWorksViewInfo {
    /**
     * Discriminator for tool-specific view data. Rows stored before the
     * discriminator existed lack it; read them with {@link relatedWorksViewInfo}.
     */
    info_type?: "related_works";
    /** "references" = works the work cites; "cited_by" = works citing it. */
    relation: "references" | "cited_by";
    /** Full result count across all pages (after filters). */
    total_count: number;
    /** The work whose graph is listed; absent when it could not be resolved. */
    work?: ExternalReference | null;
}

/**
 * Search-tool view data (the OpenAlex searches, pubmed_search, trials_search):
 * the searched source,
 * the executed query or filters, counts, and a link that reproduces the
 * search on the source's own site.
 */
export interface SearchViewInfo {
    info_type: "search";
    /** Searched source, e.g. "pubmed", "clinicaltrials". */
    source: string;
    source_label: string;
    query?: string | null;
    /** The query as the source executed it (PubMed "Search details"). */
    query_translation?: string | null;
    filters?: Record<string, unknown> | null;
    total_count?: number | null;
    returned?: number;
    offset?: number | null;
    /** Source data timestamp, in the source's terms. */
    data_as_of?: string | null;
    /** e.g. "Source: ClinicalTrials.gov". */
    attribution?: string | null;
    search_url?: string | null;
}

/** View data of an `info_type` this client does not know; never rendered. */
export interface UnknownViewInfo {
    info_type?: string | null;
    [field: string]: unknown;
}

export type ExternalReferenceViewInfo = RelatedWorksViewInfo | SearchViewInfo | UnknownViewInfo;

export interface ExternalReferenceListView {
    view_type: "external_reference_list";
    tool_name: string;
    /** Already fully hydrated; one row each, in result order. */
    references: ExternalReference[];
    /**
     * Other-source snapshots for ids in `references` (PubMed's OpenAlex
     * enrichment). Never rendered as rows: a row renders its reference
     * combined with the snapshots that share its id.
     */
    extra_snapshots?: ExternalReference[];
    // lookup_work-only extras (absent/empty for external_search):
    found_count?: number | null;
    not_found_queries?: string[];
    /** temporarily_unchecked_queries */
    unavailable_queries?: string[];
    message?: string | null;
    /** Optional tool-specific extension; render per `info_type`. */
    tool_info?: ExternalReferenceViewInfo | null;
    /**
     * Web pages' `site_icons` keys by `source_id`, for pages whose site icon
     * was fetched. Beside the references, which are cached as records.
     */
    icon_hosts?: Record<string, string> | null;
    /** Site icons (small image data URIs) by host, one per site. */
    site_icons?: Record<string, string> | null;
}

/** The related-works info of a view (rows without `info_type` predate the discriminator). */
export function relatedWorksViewInfo(view: Pick<ExternalReferenceListView, "tool_info">): RelatedWorksViewInfo | null {
    const info = view.tool_info;
    if (!info || typeof info !== "object") return null;
    if (info.info_type === "related_works") return info as RelatedWorksViewInfo;
    if (info.info_type === undefined || info.info_type === null) {
        return "relation" in info || "total_count" in info ? info as RelatedWorksViewInfo : null;
    }
    return null;
}

/**
 * Whether a search carries details worth showing: its query, filters, the
 * query as the source ran it, or a link that runs it on the source's site.
 */
export function searchHasDetails(info: SearchViewInfo): boolean {
    const hasFilters = !!info.filters && Object.values(info.filters).some((value) =>
        value !== null && value !== undefined && value !== '' && !(Array.isArray(value) && value.length === 0));
    return !!info.query?.trim() || hasFilters || !!info.query_translation?.trim() || !!info.search_url;
}

/** "Open in PubMed", "Open on ClinicalTrials.gov": the link that runs a search on the source's site. */
export function searchSiteLabel(info: SearchViewInfo): string {
    const label = info.source_label || info.source;
    return info.source === 'pubmed' ? `Open in ${label}` : `Open on ${label}`;
}

/** The search info of a view, or null for any other kind. */
export function searchViewInfo(view: Pick<ExternalReferenceListView, "tool_info">): SearchViewInfo | null {
    const info = view.tool_info;
    return info && typeof info === "object" && info.info_type === "search" && typeof info.source === "string"
        ? info as SearchViewInfo
        : null;
}

export interface CollectionListView {
    view_type: "collection_list";
    tool_name: "list_collections";
    collections: CollectionRowView[];
    /** Rendered: "Showing X of Y collections". */
    total_count: number;
}

export interface TagListView {
    view_type: "tag_list";
    tool_name: "list_tags";
    tags: TagRowView[];
    /** Rendered: "Showing X of Y tags". */
    total_count: number;
}

export interface AttachmentSearchView {
    view_type: "attachment_search";
    tool_name: "find_in_attachments" | "fulltext_search";
    query: string;
    /**
     * Phrases to mark in match previews (lowercase words, matched at word
     * boundaries). Absent/null: derive single terms from `query` (legacy
     * producers). Empty: mark nothing and show each preview from its start.
     */
    highlight_phrases?: string[] | null;
    total_matches: number;
    attachment_count: number;
    attachments: AttachmentSearchRowView[];
}

/** One question + resolved answer of a {@link UserQuestionView}. Selections
 * are option *labels* (already resolved server-side), not option ids. */
export interface UserQuestionAnswerView {
    question: string;
    /** Labels of the options the user selected; empty when skipped/unanswered. */
    selected?: string[];
    /** Free-text 'Other' answer the user typed, if any. */
    custom_text?: string | null;
}

export interface UserQuestionView {
    view_type: "user_question";
    tool_name: "ask_user_question";
    /**
     * Outcome of the question card. The backend default is `"answered"` —
     * treat an absent value as answered and gate only on the NON-default
     * states (`cancelled` / `no_response`).
     */
    status?: "answered" | "no_response" | "cancelled";
    title?: string | null;
    /** One entry per question asked (present in every status). */
    answers: UserQuestionAnswerView[];
}

/**
 * A batch job as it stands after a `batch_start` call — the read-only
 * counterpart of the batch approval card.
 *
 * Every user-facing string is composed by the backend and rendered verbatim,
 * exactly as on the approval card, so the two never drift apart in wording.
 * The client must not derive prose of its own from these fields; it owns only
 * its slot headings.
 */
export interface BatchJobView {
    view_type: "batch_operation";
    tool_name: "batch_start";
    /** Id of the batch this call wrote. */
    batch_id: string;
    /** Card title, rendered verbatim. */
    title: string;
    /**
     * Where the batch stands after the call; drives styling only. "completed"
     * is derived from the ledger (every item decided), not claimed.
     */
    status?: "active" | "completed" | "cancelled";
    /** How the batch ended ("Completed" / "Cancelled"); empty while running. */
    status_label?: string;
    /** The population's size ("23 items") — the emphasised half of the scope line. */
    scope_primary: string;
    /** Where that population lives ("in Methods"); empty when it cannot be stated. */
    scope_secondary?: string;
    /** The batch goal, rendered verbatim. */
    goal: string;
    /** What the batch removes or overwrites; empty when it declared nothing. */
    destructive_warning?: string;
    /** What the user typed on the approval card; empty when they added none. */
    user_instructions?: string;
    /** How far the batch has got ("12 of 23 done"); empty before anything is recorded. */
    progress_label?: string;
    /**
     * The same entry the live progress bar renders, so the card the user reads
     * back shows the counts and the distribution exactly as they watched them.
     * Absent on cards written before it existed — the card then renders as it
     * always did.
     */
    progress?: BatchProgressEntry;
}

/** The general discriminated union — discriminated by `view_type`. */
export interface TableView {
    view_type: "table";
    record: TableRecord;
}

/** An OpenAlex author found for a name. The backend omits empty fields. */
export interface OpenAlexAuthorCandidate {
    /** OpenAlex author id ("A5012345678"), the value of the search tools' `author_ids`. */
    id: string;
    name: string;
    alternative_names?: string[];
    /** Last known institutions. */
    institutions?: string[];
    /** "2012–2024", or one year. */
    active_years?: string | null;
    works_count?: number | null;
    cited_by_count?: number | null;
    h_index?: number | null;
    topics?: string[];
    orcid?: string | null;
}

/** An OpenAlex venue (journal, conference, repository, book series) found for a name. */
export interface OpenAlexVenueCandidate {
    /** OpenAlex source id ("S137773608"), the value of the search tools' `venue_ids`. */
    id: string;
    name: string;
    abbreviation?: string | null;
    type?: string | null;
    publisher?: string | null;
    issn_l?: string | null;
    works_count?: number | null;
}

/** The candidates found for one name; an empty list means not found. */
export interface OpenAlexNameResult {
    query: string;
    candidates: Array<OpenAlexAuthorCandidate | OpenAlexVenueCandidate>;
    /** Set when the lookup for this name failed. */
    error?: string | null;
}

/**
 * The name in an OpenAlex search's resolved `authors` / `venues` filter:
 * "Katrin Wisniewski (A5012345678)" → "Katrin Wisniewski". An id the backend
 * could not name stays as it is.
 */
export function openAlexFilterName(value: unknown): string | null {
    if (typeof value !== "string" || !value.trim()) return null;
    return value.replace(/\s*\([AS]\d+\)$/i, "").trim();
}

/** openalex_resolve_names: the author or venue candidates for each name, in input order. */
export interface OpenAlexNamesView {
    view_type: "openalex_names";
    kind: "author" | "venue";
    results: OpenAlexNameResult[];
}

// ---------------------------------------------------------------------------
// Figures (capture_figure)
// ---------------------------------------------------------------------------

/** A rectangle in fractions (0–1) of the rendered page, from its top-left corner. */
export interface FigureBox {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

/** A rectangle like {@link FigureBox} that may reach into a margin around the page. */
export type FigureArea = FigureBox;

/** Yellow is that of a marker pen, for highlights without a label only. */
export type FigureMarkColor = "yellow" | "red" | "blue" | "green" | "orange" | "purple";

/** One mark, laid out and ready to draw. Positions are fractions of the page. */
export interface FigureMark {
    /** What links name it by, from 1. Marks of one target share it. No link can name a mark without one. */
    number?: number | null;
    kind: "rectangle" | "ellipse" | "highlight" | "arrow";
    /** What it marks, in words. */
    target: string;
    color: FigureMarkColor;
    /** The marked area. Absent for an arrow. */
    box?: FigureBox | null;
    /** The label, broken into lines. Empty without a label. */
    lines?: string[];
    label_box?: FigureArea | null;
    /** Start of the arrow, or of the line that ties a label to its area. */
    start?: { x: number; y: number } | null;
    end?: { x: number; y: number } | null;
}

/** Marks that the client draws over its own render of a figure. */
export interface FigureMarks {
    /** The area to show: the figure's box, plus white margins that hold labels. */
    frame: FigureArea;
    /** Label size as a fraction of the page height. */
    font_size: number;
    items: FigureMark[];
}

/** A figure or table of a PDF page. Holds where it is, not its pixels: the client renders it. */
export interface FigureView {
    view_type: "figure";
    /** Named by the figure tags of the thread. */
    figure_id: string;
    /** Printed label, e.g. "Figure 2". */
    label: string;
    caption?: string | null;
    library_id: number;
    zotero_key: string;
    library_ref?: string | null;
    /** The source as "Author Year". */
    display_name?: string | null;
    /** 1-based physical page. */
    page_number: number;
    page_label?: string | null;
    box: FigureBox;
    /** Size of the cut-out, in pixels at the resolution it was captured in. */
    width: number;
    height: number;
    /** Darkness of the cut-out in a 16 × 16 grid, one hex digit per cell. See `showsSameFigure`. */
    fingerprint?: string | null;
    marks?: FigureMarks | null;
}

// ---------------------------------------------------------------------------
// Item edits (edit_item_tags, edit_item_collections)
// ---------------------------------------------------------------------------

/** What happened to an item of an item-edit card that does not change. */
export type ItemEditOutcome = "unchanged" | "failed" | "skipped";

/** One item of an item-edit card. */
export interface ItemEditRowView {
    item: ItemRowView;
    /** Tag names, or portable collection ids. The effective changes: no-ops are removed. */
    add?: string[];
    remove?: string[];
    /** Absent when the item changes (applied) or would change (pending, rejected). */
    outcome?: ItemEditOutcome;
    /** With outcome "failed". */
    error?: string;
}

/** Status the backend built an item-edit view in; the host's live action status wins. */
export type ItemEditsViewStatus = "pending" | "applied" | "rejected";

/** One tag of an `edit_item_tags` card. */
export interface TagEditRowView {
    name: string;
    /** Items that gain it. */
    added?: number;
    /** Items that lose it. */
    removed?: number;
    /** Did not exist in (one of) the libraries it is added in. */
    new?: boolean;
    /** Existing spellings it nearly matches. */
    similar_to?: string[];
}

export interface ItemTagEditsView {
    view_type: "item_tag_edits";
    tool_name: "edit_item_tags";
    status: ItemEditsViewStatus;
    /** Items changed (applied) or that would change (pending, rejected). */
    item_count: number;
    /** By added desc, then removed desc, then name. */
    tags: TagEditRowView[];
    /** Call order. */
    items: ItemEditRowView[];
}

/** One collection of an `edit_item_collections` card. */
export interface CollectionEditRowView {
    collection: CollectionRowView;
    /** "Parent / Child", including the name; only for nested collections. */
    path?: string;
    added?: number;
    removed?: number;
}

export interface ItemCollectionEditsView {
    view_type: "item_collection_edits";
    tool_name: "edit_item_collections";
    status: ItemEditsViewStatus;
    item_count: number;
    /** Destinations first, then sources; by count desc. */
    collections: CollectionEditRowView[];
    /** Rows' add/remove hold portable collection ids that appear in `collections`. */
    items: ItemEditRowView[];
}

export type ItemEditsView = ItemTagEditsView | ItemCollectionEditsView;

export type ToolResultView =
    | DuplicatesResultView
    | ItemTagEditsView
    | ItemCollectionEditsView
    | TableView
    | ItemListView
    | AnnotationListView
    | ExternalReferenceListView
    | CollectionListView
    | TagListView
    | AttachmentSearchView
    | UserQuestionView
    | BatchJobView
    | OpenAlexNamesView
    | FigureView;

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

/** Narrow an unknown metadata value to a {@link ToolResultView}. */
export function isToolResultView(value: unknown): value is ToolResultView {
    if (!value || typeof value !== "object") return false;
    const viewType = (value as { view_type?: unknown }).view_type;
    if (viewType === 'table') {
        const record = (value as TableView).record;
        return !!record && record.reference?.kind === 'table'
            && typeof record.reference.key === 'string'
            && /^(?:u|g[1-9]\d*)-[A-Z0-9]{8}$/.test(record.reference.key)
            && typeof record.reference.title === 'string'
            && typeof record.change === 'string'
            && !!record.summary && typeof record.summary === 'object';
    }
    if (viewType === 'openalex_names') {
        return Array.isArray((value as OpenAlexNamesView).results);
    }
    if (viewType === 'figure') {
        const view = value as FigureView;
        return typeof view.figure_id === 'string' && typeof view.label === 'string'
            && typeof view.page_number === 'number' && view.width > 0 && view.height > 0
            && !!view.box && view.box.right > view.box.left && view.box.bottom > view.box.top;
    }
    if (viewType === 'item_tag_edits') {
        const view = value as ItemTagEditsView;
        return Array.isArray(view.items) && Array.isArray(view.tags);
    }
    if (viewType === 'item_collection_edits') {
        const view = value as ItemCollectionEditsView;
        return Array.isArray(view.items) && Array.isArray(view.collections);
    }
    return (
        viewType === "duplicates" ||
        viewType === "item_list" ||
        viewType === "annotation_list" ||
        viewType === "external_reference_list" ||
        viewType === "collection_list" ||
        viewType === "tag_list" ||
        viewType === "attachment_search" ||
        viewType === "user_question" ||
        viewType === "batch_operation"
    );
}

export function isItemListView(view: ToolResultView): view is ItemListView {
    return view.view_type === "item_list";
}

export function isAnnotationListView(view: ToolResultView): view is AnnotationListView {
    return view.view_type === "annotation_list";
}

export function isExternalReferenceListView(view: ToolResultView): view is ExternalReferenceListView {
    return view.view_type === "external_reference_list";
}

export function isCollectionListView(view: ToolResultView): view is CollectionListView {
    return view.view_type === "collection_list";
}

export function isTagListView(view: ToolResultView): view is TagListView {
    return view.view_type === "tag_list";
}

export function isAttachmentSearchView(view: ToolResultView): view is AttachmentSearchView {
    return view.view_type === "attachment_search";
}

export function isUserQuestionView(view: ToolResultView): view is UserQuestionView {
    return view.view_type === "user_question";
}

export function isBatchJobView(view: ToolResultView): view is BatchJobView {
    return view.view_type === "batch_operation";
}

export function isItemTagEditsView(view: ToolResultView): view is ItemTagEditsView {
    return view.view_type === "item_tag_edits";
}

export function isItemCollectionEditsView(view: ToolResultView): view is ItemCollectionEditsView {
    return view.view_type === "item_collection_edits";
}

/** The item-edit view of an unknown value (a tool return's `metadata.view`, an approval request's `view`). */
export function asItemEditsView(value: unknown): ItemEditsView | null {
    return isToolResultView(value) && (isItemTagEditsView(value) || isItemCollectionEditsView(value)) ? value : null;
}

/** The item-edit tool names; each stores an action of the same type. */
export const ITEM_EDIT_TOOL_NAMES: ReadonlySet<string> = new Set(['edit_item_tags', 'edit_item_collections']);

/**
 * Distinct items an item-edit call names: from the model's `edits[].item_ids`
 * (tool-call arguments, possibly still streaming) or the plan's
 * `items[].item_id` (action data). Null when neither is present yet.
 */
export function countItemEditTargets(data: Record<string, unknown> | null | undefined): number | null {
    if (!data) return null;
    if (Array.isArray(data.items)) {
        return new Set(data.items.map((entry: any) => entry?.item_id).filter((id: unknown) => typeof id === 'string')).size;
    }
    if (Array.isArray(data.edits)) {
        const ids = new Set<string>();
        for (const entry of data.edits as any[]) {
            for (const id of Array.isArray(entry?.item_ids) ? entry.item_ids : []) {
                if (typeof id === 'string') ids.add(id);
            }
        }
        return ids.size;
    }
    return null;
}

const countNoun = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/**
 * The card headline after its verb: "24 items · 9 tags (2 new)",
 * "41 items · 4 collections". Counts items that change (or would).
 */
export function itemEditsHeadline(view: ItemEditsView): string {
    const items = countNoun(view.item_count, 'item');
    if (isItemTagEditsView(view)) {
        const fresh = view.tags.filter((tag) => tag.new).length;
        return `${items} · ${countNoun(view.tags.length, 'tag')}${fresh > 0 ? ` (${fresh} new)` : ''}`;
    }
    return `${items} · ${countNoun(view.collections.length, 'collection')}`;
}

export function isItemRow(row: ItemListRow): row is ItemRowView {
    return row.kind === "item";
}

export function isAnnotationRow(row: ItemListRow): row is AnnotationRowView {
    return row.kind === "annotation";
}

export function isWebPageRow(row: ItemListRow): row is WebPageRowView {
    return row.kind === "web_page";
}

/**
 * Number of renderable rows/results a view represents, used **for expansion
 * gating only** (a tool call with a zero count isn't worth expanding).
 *
 * This is deliberately NOT a label-formatting helper — labels need per-tool,
 * per-view-type wording (locator text vs "N matches" vs "N found"), which lives
 * in the client's `getToolResultLabelSuffix`. Returns null when the view has no
 * meaningful count (don't block expansion).
 */
export function getToolResultRenderableCount(view: ToolResultView): number | null {
    switch (view.view_type) {
        case "duplicates": return view.groups.length;
        case "item_list":
            return view.items.length;
        case "annotation_list":
            return view.annotations.length;
        case "collection_list":
            return view.total_count;
        case "tag_list":
            return view.total_count;
        case "attachment_search":
            return view.attachment_count;
        case "external_reference_list":
            return view.found_count ?? view.references.length;
        case "user_question":
            return view.answers.length;
        case "openalex_names":
            // A name without candidates still shows its "not found" line.
            return view.results.length;
        case "item_tag_edits":
        case "item_collection_edits":
            return view.items.length;
        case "batch_operation":
            // A batch card always has something to show (goal + population),
            // so it must not be gated on a count.
            return null;
        default:
            return null;
    }
}

export type { ContentKind };
