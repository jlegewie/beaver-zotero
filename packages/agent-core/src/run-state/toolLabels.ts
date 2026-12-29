import { ToolCallStatus } from './atoms';
import { ToolCallPart } from '../agents/types';
import { getToolBaseLabel, parseArgs } from './toolCallRequest';
import { textAnnotationStyle } from '../types/agentActions/createAnnotations';
import { countItemEditTargets, isExternalReferenceListView, isItemRow, openAlexFilterName, relatedWorksViewInfo, searchViewInfo, type ToolResultView } from './toolResultViews';
import { figureSourceLabel } from './figures';
import { authorLastNames, webPageDetails, type ExternalReference } from '../types/externalReferences';
import { LISTABLE_SPECIAL_COLLECTION_NAMES } from '../protocol/agentProtocol';

// The request-side reference extraction lives in `toolCallRequest`; re-exported
// here so label consumers can take it from this module.
export { extractZoteroReferencesFromToolCall } from './toolCallRequest';

/**
 * Host-resolved display data folded into a tool-call header label for calls that
 * have no view model yet (pending / failed). Resolved by the caller via the
 * `itemData` host slice; absent on clients without that capability.
 */
export interface ToolCallLabelEnrich {
    /** Bibliographic name for a content/note/annotation reference ("Smith 2005"). */
    itemDisplayName?: string;
    /** Library scope name for list_* tools. */
    libraryName?: string;
    /** Collection scope name for list_* tools. */
    collectionName?: string;
}

export interface ToolCallLabelOptions {
    /** Hydrated tool-result view model — present once the call has returned. */
    view?: ToolResultView | null;
    /** Host-resolved request-side display data (used when there is no `view`). */
    enrich?: ToolCallLabelEnrich | null;
    /**
     * The write tool returned successfully but produced no agent action, so it
     * changed nothing (e.g. the item already held the requested value). The
     * label reports that instead of naming an edit that never happened.
     */
    noChange?: boolean;
    /** With `noChange`, distinguishes tag spelling guidance from an applied result. */
    plainTextReturn?: boolean;
    /** With `noChange`: the target did not exist (see isNotFoundWriteReturn). */
    notFound?: boolean;
}

const CAPABILITY_LABELS: Record<string, string> = {
    zotero_library_management: 'Library Management',
    zotero_metadata_editing: 'Metadata Editing',
    zotero_note_editing: 'Note Editing',
    zotero_annotations: 'Annotations',
    external_literature: 'External Literature',
    beaver_help: 'Beaver Help',
    citation_graph: 'Citation Graph',
    openalex: 'Literature Search',
    pubmed_search: 'PubMed Search',
    clinical_trials: 'Clinical Trials',
    web_search: 'Web Search',
};

function humanizeCapabilityId(id: string): string {
    const spaced = id.replace(/[_-]+/g, ' ').trim();
    return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : 'capability';
}

function capabilityLabel(id: string): string {
    return CAPABILITY_LABELS[id] ?? humanizeCapabilityId(id);
}

/** Tools whose label headlines a single item's bibliographic name. */
const SINGLE_ITEM_NAME_TOOLS = new Set([
    'read', 'read_pages', 'read_attachment', 'view', 'read_note',
]);

/** Annotation tools whose label headlines the annotation source name. */
const ANNOTATION_NAME_TOOLS = new Set(['get_annotations', 'find_annotations']);

/** List tools whose label shows a host-resolved library/collection scope name. */
const LIST_SCOPE_TOOLS = new Set(['list_items', 'list_collections', 'list_tags']);

/**
 * What host-resolved display data a tool-call label needs *beyond* its view
 * model. The caller (e.g. `ToolCallPartView`) uses this to decide whether to run
 * the `itemData` host resolution effect, and skips it otherwise.
 *
 * - `itemName` — a content/note/annotation reference whose name the view does not
 *   already supply (pending/failed, or an empty annotation view).
 * - `scope` — a `list_*` library/collection scope name (never carried by the view).
 */
export function getLabelEnrichmentNeeds(
    part: ToolCallPart,
    view: ToolResultView | null | undefined,
): { itemName: boolean; scope: boolean } {
    const toolName = part.tool_name;
    const itemName =
        (SINGLE_ITEM_NAME_TOOLS.has(toolName) || ANNOTATION_NAME_TOOLS.has(toolName)) &&
        getViewDisplayName(view, toolName) === null;
    return { itemName, scope: LIST_SCOPE_TOOLS.has(toolName) };
}

/**
 * The headline display name a completed view supplies for a tool-call label, or
 * null when the view carries none (the label then falls back to the host-resolved
 * request-side name, or the base label). Pure — derived from the view model only.
 */
export function getViewDisplayName(
    view: ToolResultView | null | undefined,
    toolName: string,
): string | null {
    if (!view) return null;
    if (SINGLE_ITEM_NAME_TOOLS.has(toolName) && view.view_type === 'item_list') {
        const row = view.items[0];
        return row && isItemRow(row) ? (row.display_name ?? null) : null;
    }
    if (toolName === 'read' && isExternalReferenceListView(view)) {
        // A web page read: the backend serves the page, so the view carries its record.
        const page = view.references[0];
        if (!page) return null;
        const details = webPageDetails(page);
        return details?.site_name || details?.site || page.title || null;
    }
    if (ANNOTATION_NAME_TOOLS.has(toolName) && view.view_type === 'annotation_list') {
        // Scoped (single distinct source) → that source name; unscoped
        // multi-source → null (label falls back to base + count suffix).
        const sources = new Set(
            view.annotations
                .map(a => a.source_display_name)
                .filter((s): s is string => !!s),
        );
        return sources.size === 1 ? [...sources][0] : null;
    }
    return null;
}

/** The completed view's locator badge for a single-item tool ("Page 1-3" / "Lines 10-20"). */
function getViewLocationLabel(view: ToolResultView | null | undefined, toolName: string): string | null {
    if (!view || view.view_type !== 'item_list' || !SINGLE_ITEM_NAME_TOOLS.has(toolName)) return null;
    const row = view.items[0];
    if (!row || !isItemRow(row)) return null;
    // Snapshot attachments have no meaningful location label.
    if (row.content_kind === 'snapshot') return null;
    return row.location_label ?? null;
}

/**
 * Parenthetical count suffix for a completed tool-call label, derived from the
 * view model. Per-tool wording (not a single number): read/view/read_note carry
 * their locator inline and get no suffix; search/list use "(N results/collections/
 * tags)"; attachment_search uses match count; lookup_work uses "(N found)";
 * batch_operation carries the batch's population line, or how it stopped.
 * Returns null when there is nothing to append.
 */
export function getToolResultLabelSuffix(
    view: ToolResultView | null | undefined,
    toolName: string,
): string | null {
    if (!view) return null;
    // Single-item read/view/read_note carry the locator inline — no count suffix.
    if (SINGLE_ITEM_NAME_TOOLS.has(toolName)) return null;
    const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
    switch (view.view_type) {
        case 'item_list': {
            // A row the tool failed on (a missing file, an unreadable page) is
            // listed but was not read, so it does not count.
            const n = view.items.filter((row) => !('status' in row && row.status === 'error')).length;
            // The passage finder's rows are the documents it read, not passages.
            if (toolName === 'find_highlight_passages') {
                if (n) return ` (${plural(n, 'document')})`;
                return view.items.length ? ' (no documents read)' : null;
            }
            return n ? ` (${plural(n, 'result')})` : null;
        }
        case 'collection_list': {
            const n = view.total_count;
            return n ? ` (${plural(n, 'collection')})` : null;
        }
        case 'tag_list': {
            const n = view.total_count;
            return n ? ` (${plural(n, 'tag')})` : null;
        }
        case 'attachment_search': {
            const n = view.total_matches;
            return n ? ` (${n} match${n === 1 ? '' : 'es'})` : null;
        }
        case 'annotation_list': {
            const n = view.annotations.length;
            return n ? ` (${plural(n, 'annotation')})` : null;
        }
        case 'external_reference_list': {
            if (toolName === 'lookup_work' || toolName === 'get_trial') {
                const n = view.found_count ?? view.references.length;
                return n != null ? ` (${n} found)` : null;
            }
            if (toolName === 'find_book_chapters') {
                const n = view.found_count ?? view.references.length;
                return n ? ` (${plural(n, 'chapter')})` : null;
            }
            // find_related_works and source searches: the page is a window
            // into a larger set. Empty pages (not_found, page beyond the end)
            // get no count; a reranked list (OpenAlex topic search) has no total.
            const shown = view.references.length;
            if (!shown) return null;
            const total = (relatedWorksViewInfo(view) ?? searchViewInfo(view))?.total_count || shown;
            return total > shown ? ` (${shown} of ${total})` : ` (${plural(total, 'result')})`;
        }
        case 'openalex_names': {
            const results = view.results;
            if (results.length === 1) {
                const n = results[0].candidates?.length ?? 0;
                return n ? ` (${plural(n, 'candidate')})` : ' (not found)';
            }
            const found = results.filter((result) => (result.candidates?.length ?? 0) > 0).length;
            return results.length ? ` (${found} of ${results.length} found)` : null;
        }
        case 'batch_operation': {
            // A batch that has ended says how; one still running says how big
            // it is. Both strings are backend copy, appended verbatim.
            if (view.status && view.status !== 'active' && view.status_label) {
                return ` (${view.status_label})`;
            }
            return view.scope_primary ? ` (${view.scope_primary})` : null;
        }
        case 'duplicates': {
            const shown = view.groups.length;
            const total = view.total_count;
            if (!shown) return null;
            if (total <= shown) return ` (${plural(shown, 'group')})`;
            // The view carries no offset; recover it from where the page ends.
            const start = (view.next_offset ?? total) - shown + 1;
            return ` (groups ${start}–${start + shown - 1} of ${total})`;
        }
        case 'user_question': {
            // The backend omits the default status — treat absent as answered.
            const status = view.status ?? 'answered';
            if (status === 'cancelled') return ' (skipped)';
            if (status === 'no_response') return ' (no response)';
            return ' (answered)';
        }
        default:
            return null;
    }
}

/**
 * Labels for skill names.
 */
const SKILL_NAME_LABELS: Record<string, string> = {
    'library-management': 'Library management',
};

/**
 * Detect the type of file being read by the read_file tool.
 * 
 * Categorizes files according to:
 * - Tool results: Storage ref paths (agent_runs/.../tool_results/...) or .json.gz files (legacy)
 * - Agent Skills: Files in /skills/{skill-name}/ directory
 * - Skill resources: Bundled resources in /skills/{skill-name}/{scripts|references|assets}/
 * - Documentation: Files in /docs/ directory
 * 
 * Agent Skills specification: https://agentskills.io/specification
 */
function detectReadFileType(path: string): 'tool_result' | 'skill' | 'skill_resource' | 'documentation' | 'unknown' {
    const trimmedPath = path.trim();
    const pathLower = trimmedPath.toLowerCase();

    // Tool results: storage_ref format (new) or .json.gz files (legacy)
    if (/^agent_runs\/[^/]+\/tool_results\//.test(trimmedPath)) {
        return 'tool_result';
    }
    if (pathLower.endsWith('.json.gz')) {
        return 'tool_result';
    }
    
    // Agent Skills: files in /skills/ directory
    if (pathLower.includes('/skills/')) {
        // Agent Skills main file: SKILL.md (case-insensitive per spec)
        const fileName = trimmedPath.split('/').pop()?.toUpperCase();
        if (fileName === 'SKILL.MD') {
            return 'skill';
        }
        
        // Agent Skills bundled resources (per agentskills.io specification)
        const parts = pathLower.split('/skills/');
        if (parts.length > 1) {
            const skillPath = parts[1];
            const pathSegments = skillPath.split('/');
            // Check for standard skill resource directories (scripts/, references/, assets/)
            if (pathSegments.length > 1 && ['scripts', 'references', 'assets'].includes(pathSegments[1])) {
                return 'skill_resource';
            }
        }
        
        // Other files in skills directory default to skill
        return 'skill';
    }
    
    // Documentation: files in /docs/ directory
    if (pathLower.includes('/docs/')) {
        return 'documentation';
    }
    
    return 'unknown';
}

/**
 * Display name for a skill file path (`/skills/{skill-name}/...`): the mapped
 * label, else the directory name title-cased.
 */
function skillNameFromPath(path: string): string {
    const skillKey = path.match(/\/skills\/([^/]+)/i)?.[1];
    if (!skillKey) return 'skill';
    return (
        SKILL_NAME_LABELS[skillKey] ??
        skillKey
            .replace(/-/g, ' ')
            .split(' ')
            .map(word => word.charAt(0).toUpperCase() + word.slice(1))
            .join(' ')
    );
}

/**
 * Truncate a string to a maximum length, adding ellipsis if needed.
 */
/** Compact citation-style label for a work: "Vaswani et al. 2017". */
function relatedWorkShortLabel(work: ExternalReference): string {
    const lastNames = authorLastNames(work);
    const first = lastNames[0];
    const name = first ? (lastNames.length > 1 ? `${first} et al.` : first) : null;
    if (name) return work.year ? `${name} ${work.year}` : name;
    if (work.title) return truncate(work.title, 40);
    return 'work';
}

/**
 * Search tools whose in-progress label comes from their arguments: their
 * progress line repeats the source and the query.
 */
const ARG_LABELED_SEARCH_TOOLS = new Set([
    'openalex_search_by_topic',
    'openalex_search_by_keywords',
    'openalex_resolve_names',
    'pubmed_search',
    'trials_search',
    'web_search',
]);

/** Search tools whose calls in older threads carry a model-written `search_label`. */
const LEGACY_SEARCH_LABEL_TOOLS = new Set(['external_search', 'pubmed_search', 'search_trials']);

/**
 * The progress label the model wrote for a search in threads from before
 * search tools dropped `search_label`; null for every other tool. Current
 * tools are labelled from their query.
 */
function legacySearchLabel(toolName: string, args: Record<string, unknown>): string | null {
    const label = LEGACY_SEARCH_LABEL_TOOLS.has(toolName) ? args.search_label : null;
    return typeof label === 'string' && label.trim() ? label.trim() : null;
}

/**
 * Label for an OpenAlex keyword search without a query, which lists works by
 * its filters: "Works by Katrin Wisniewski in Nature, 2020–2024". Names come
 * from the completed view, which resolves the ids; until then (or when the
 * call failed) the label shows the arguments: names, or ids (`author_ids` /
 * `venue_ids` in older calls).
 */
function openAlexListingLabel(args: Record<string, unknown>, view: ToolResultView | null): string | null {
    const info = view && isExternalReferenceListView(view) ? searchViewInfo(view) : null;
    const filters = info?.filters ?? null;
    const entities = (resolved: unknown, ids: unknown): string | null => {
        const names = (Array.isArray(resolved) ? resolved : normalizeListParam(ids) ?? [])
            .map(openAlexFilterName)
            .filter((name): name is string => !!name);
        return names.length ? names.join(', ') : null;
    };
    const authors = entities(filters?.authors, args.authors ?? args.author_ids);
    const venues = entities(filters?.venues, args.venues ?? args.venue_ids);
    const minYear = typeof args.min_year === 'number' ? args.min_year : null;
    const maxYear = typeof args.max_year === 'number' ? args.max_year : null;
    const years = minYear !== null && maxYear !== null
        ? (minYear === maxYear ? String(minYear) : `${minYear}–${maxYear}`)
        : minYear !== null ? `since ${minYear}` : maxYear !== null ? `until ${maxYear}` : null;
    const other = [
        ...(normalizeListParam(args.work_types) ?? []),
        typeof args.language === 'string' && args.language.trim() ? args.language.trim().toLowerCase() : null,
        args.open_access_only === true ? 'open access' : null,
    ].filter(Boolean);
    if (!authors && !venues && !years && !other.length) return null;
    let label = 'Works';
    if (authors) label += ` by ${authors}`;
    if (venues) label += ` in ${venues}`;
    if (years) label += authors || venues ? `, ${years}` : ` ${years}`;
    if (other.length) label += ` (${other.join(', ')})`;
    return label;
}

const TRIAL_TERM_KEYS = ['query', 'condition', 'intervention', 'sponsor', 'location'] as const;

function resolveNamesArg(args: Record<string, unknown>): string[] {
    return (normalizeListParam(args.names) ?? []).map((name) => name.trim()).filter(Boolean);
}

/**
 * The full search a database search or name lookup ran, as its label shows
 * it before truncation: an old thread's `search_label`, else the query (trial
 * searches join their terms with " · "), a filter-only OpenAlex listing
 * ("Works by …"), or a lookup's names. Null for every other tool. Copied
 * text uses it whole where the label is cut.
 */
export function toolCallSearchText(part: ToolCallPart, view?: ToolResultView | null): string | null {
    const args = parseArgs(part);
    const toolName = part.tool_name;
    const legacy = legacySearchLabel(toolName, args);
    if (legacy) return legacy;
    const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
    switch (toolName) {
        case 'search_trials':
        case 'trials_search':
            return TRIAL_TERM_KEYS.map((key) => text(args[key])).filter(Boolean).join(' · ') || null;
        case 'pubmed_search':
        case 'external_search':
            return text(args.query) || null;
        case 'web_search':
            // The prefix steers the search engine toward official pages; it isn't what the user asked.
            return text(args.query).replace(OFFICIAL_ANSWER_PREFIX, '').trim() || null;
        case 'openalex_search_by_topic':
        case 'openalex_search_by_keywords':
            return text(args.query) || openAlexListingLabel(args, view ?? null);
        case 'openalex_resolve_names':
            return resolveNamesArg(args).join(', ') || null;
        default:
            return null;
    }
}

/** The sentence Exa recommends opening an official-answer query with. */
const OFFICIAL_ANSWER_PREFIX = /^prefer a specific primary or official answer page\.\s*/i;

function truncate(str: string, maxLength: number): string {
    if (str.length <= maxLength) return str;
    return str.slice(0, maxLength) + '...';
}

/**
 * Build year filter label from year_filter object.
 */
function formatYearFilter(yearFilter: unknown): string | null {
    if (!yearFilter || typeof yearFilter !== 'object') return null;
    const filter = yearFilter as { exact?: number; min?: number; max?: number };

    if (filter.exact !== undefined) {
        return `(${filter.exact})`;
    }
    if (filter.min !== undefined && filter.max !== undefined) {
        return `(${filter.min}-${filter.max})`;
    }
    if (filter.min !== undefined) {
        return `(>=${filter.min})`;
    }
    if (filter.max !== undefined) {
        return `(<=${filter.max})`;
    }
    return null;
}

/**
 * Normalize a list parameter that might be passed as a JSON string.
 * 
 * Handles cases where the LLM passes a JSON string instead of a proper list.
 * This matches the backend validator behavior.
 * 
 * @param value Either a list, a JSON string representation of a list, or null/undefined
 * @returns A list of strings, or null if value is invalid
 */
function normalizeListParam(value: unknown): string[] | null {
    if (value === null || value === undefined) {
        return null;
    }
    
    // If it's already a list, validate items are strings
    if (Array.isArray(value)) {
        for (const item of value) {
            if (typeof item !== 'string') {
                return null; // Invalid: non-string item in array
            }
        }
        return value;
    }
    
    // If it's a string, try to parse as JSON
    if (typeof value === 'string') {
        try {
            const parsed = JSON.parse(value);
            
            // Parsed successfully - validate the result
            if (Array.isArray(parsed)) {
                for (const item of parsed) {
                    if (typeof item !== 'string') {
                        return null; // Invalid: non-string item in parsed array
                    }
                }
                return parsed;
            } else if (typeof parsed === 'string') {
                // JSON string that decoded to a string (e.g., '"hello"')
                return [parsed];
            } else {
                // Parsed to something else (dict, number, etc.) - invalid
                return null;
            }
        } catch {
            // Not valid JSON - treat as a single item
            // This handles cases like passing "Attention Is All You Need" as a single title
            return [value];
        }
    }
    
    // Any other type is invalid
    return null;
}

/**
 * Generate a display label for a tool call.
 *
 * Creates human-readable labels like:
 * - "Fulltext search: social capital"
 * - "Metadata search: Smith (2020)"
 * - "Reading: Smith 2020, p. 5-10"
 * - "Retrieving previous results" (for read_file with .json.gz files)
 * - "Reading skill: pdf-processing" (for any Agent Skills file)
 * - "Reading documentation" (for any file in /docs/)
 * 
 * If the tool has a progress message, it takes precedence over the default label.
 */
export function getToolCallLabel(
    part: ToolCallPart,
    status: ToolCallStatus,
    opts?: ToolCallLabelOptions,
): string {
    const { main, suffix } = getToolCallLabelParts(part, status, opts);
    return suffix ? `${main}${suffix}` : main;
}

/**
 * The label in two parts: the text, and the count suffix (" (3 of 24)") or
 * null. A one-line header shortens the text and keeps the count whole.
 */
export function getToolCallLabelParts(
    part: ToolCallPart,
    status: ToolCallStatus,
    opts?: ToolCallLabelOptions,
): { main: string; suffix: string | null } {
    return {
        main: computeMainLabel(part, status, opts),
        suffix: getToolResultLabelSuffix(opts?.view ?? null, part.tool_name),
    };
}

/**
 * Build the inline part of the label (base + arg-derived qualifier + headline
 * name + locator), without the view-derived count suffix. Pure: any Zotero
 * resolved names/locators arrive via `opts.enrich` / `opts.view`.
 */
function computeMainLabel(
    part: ToolCallPart,
    status: ToolCallStatus,
    opts?: ToolCallLabelOptions,
): string {
    const toolName = part.tool_name;
    const args = parseArgs(part);
    const baseLabel = toolName === 'create_highlight_annotations'
        && textAnnotationStyle(args.style) === 'underline'
        ? 'Creating underline annotations'
        : getToolBaseLabel(toolName);

    // Progress messages take precedence when present, except where the
    // backend's progress line only repeats the query the label already
    // shows ("Searching OpenAlex: …").
    if (status === 'in_progress' && part.progress && !ARG_LABELED_SEARCH_TOOLS.has(toolName)) {
        return `${baseLabel}: ${part.progress}`;
    }

    // A write that changed nothing: the return holds guidance written for the
    // model, so the label is the whole story the row can tell.
    if (opts?.noChange) {
        if (toolName === 'edit_item_tags' && opts.plainTextReturn) return 'Checked similar tags';
        return opts.notFound
            ? `${baseLabel}: nothing found to change`
            : `${baseLabel}: no change needed`;
    }

    const view = opts?.view ?? null;

    // Headline name (item/note/annotation tools): prefer the hydrated view, else
    // the host-resolved request-side name. Not length-capped here — the label
    // renders on a single line and the whole string ellipsis-truncates responsively
    // to the available width (see ToolCallPartView).
    const resolvedName = getViewDisplayName(view, toolName) ?? opts?.enrich?.itemDisplayName ?? null;
    // Actual locator from the completed view (overrides the requested range).
    const viewLocator = getViewLocationLabel(view, toolName);

    switch (toolName) {
        // === Item import (create_items v2: `items` is one entry per input) ===
        case 'create_items': {
            const items = Array.isArray(args.items) ? args.items : null;
            if (items && items.length > 0 && status === 'in_progress') {
                return `${baseLabel}: looking up ${items.length} source${items.length === 1 ? '' : 's'}…`;
            }
            return baseLabel;
        }

        // === Fulltext search tools ===
        case 'fulltext_search': {
            const query = args.query_semantic as string | undefined;
            if (query) {
                return `${baseLabel}: "${truncate(query, 40)}"`;
            }
            return baseLabel;
        }

        case 'fulltext_search_keywords': {
            const queries = args.query_primary as string[] | undefined;
            if (queries && queries.length > 0) {
                return `${baseLabel}: "${truncate(queries[0], 40)}"`;
            }
            return baseLabel;
        }

        // === Item search tools ===
        case 'item_search':
        case 'item_search_by_topic': {
            const topic = args.topic_query as string | undefined;
            if (topic) {
                return `${baseLabel}: "${truncate(topic, 40)}"`;
            }
            return baseLabel;
        }

        case 'item_search_by_metadata': {
            const parts: string[] = [];
            if (args.author_query) parts.push(args.author_query as string);
            if (args.title_query) parts.push(args.title_query as string);
            if (args.publication_query) parts.push(`in ${args.publication_query}`);
            const yearLabel = formatYearFilter(args.year_filter);
            if (yearLabel) parts.push(yearLabel);

            if (parts.length > 0) {
                return `${baseLabel}: ${truncate(parts.join(' '), 50)}`;
            }
            return baseLabel;
        }

        // === List tools ===
        case 'list_items': {
            // Library/collection scope names are host-resolved into opts.enrich.
            const parts: string[] = [];
            const libraryParam = args.library as string | number | undefined;

            // Collection scope (host-resolved name)
            if (opts?.enrich?.collectionName) {
                parts.push(`"${opts.enrich.collectionName}"`);
            }

            // Built-in view scope (Unfiled Items, My Publications, ...)
            const specialCollectionName = typeof args.special_collection === 'string'
                ? LISTABLE_SPECIAL_COLLECTION_NAMES[args.special_collection as keyof typeof LISTABLE_SPECIAL_COLLECTION_NAMES]
                : undefined;
            if (specialCollectionName) {
                parts.push(`"${specialCollectionName}"`);
            }

            // Tag parameter (pure, arg-derived)
            const tag = args.tag as string | undefined;
            if (tag) {
                parts.push(`tag "${truncate(tag, 20)}"`);
            }

            // Show library name only when no collection/tag filter and library is specified
            if (parts.length === 0 && libraryParam != null) {
                parts.push(opts?.enrich?.libraryName
                    ? `"${opts.enrich.libraryName}"`
                    : `"${libraryParam}"`);
            }

            if (parts.length > 0) {
                return `${baseLabel}: ${truncate(parts.join(' '), 50)}`;
            }
            return `${baseLabel}`;
        }

        // === Reading tools ===
        case 'search_in_documents': {
            const description = args.description as string | undefined;
            const query = args.query as string | undefined;
            const label = description || (query ? truncate(query, 50) : null);
            if (label) {
                return `${baseLabel}: ${label}`;
            }
            return baseLabel;
        }

        case 'search_in_attachment':
        case 'find_in_attachments': {
            const query = args.query as string | undefined;
            if (query) {
                return `${baseLabel}: "${truncate(query, 40)}"`;
            }
            return baseLabel;
        }
        
        case 'read_file': {
            const path = args.path as string | undefined;
            if (path) {
                const fileType = detectReadFileType(path);
                switch (fileType) {
                    case 'tool_result':
                        return 'Retrieving previous results';
                    case 'skill':
                    case 'skill_resource':
                        return `Loading skill: ${truncate(skillNameFromPath(path), 30)}`;
                    case 'documentation':
                        return 'Reading documentation';
                    case 'unknown':
                    default:
                        return `${baseLabel}: ${truncate(path, 40)}`;
                }
            }
            return baseLabel;
        }

        // The documentation reader also serves the skill files that markers in
        // older threads ask to re-read, so those calls read as a skill load
        // rather than as documentation. A documentation path wins: the skill
        // test matches "/skills/" anywhere, which a docs page is allowed to
        // contain.
        case 'read_documentation': {
            const path = args.path as string | undefined;
            if (path && !/^\/?docs\//i.test(path.trim())) {
                const fileType = detectReadFileType(path);
                if (fileType === 'skill' || fileType === 'skill_resource') {
                    return `Loading skill: ${truncate(skillNameFromPath(path), 30)}`;
                }
            }
            return baseLabel;
        }

        case 'read_attachment':
        case 'read_pages': {
            const startPage = args.start_page as number | undefined;
            const endPage = args.end_page as number | undefined;

            // Requested page range from args (fallback when no completed view)
            let argRange = '';
            if (startPage !== undefined && endPage !== undefined) {
                argRange = startPage === endPage ? `p. ${startPage}` : `p. ${startPage}-${endPage}`;
            } else if (startPage !== undefined) {
                argRange = `p. ${startPage}+`;
            } else if (endPage !== undefined) {
                argRange = `p. 1-${endPage}`;
            }

            // Prefer the completed view's actual locator; the locator is shown only
            // alongside a resolved item name (never a bare page range).
            const locator = viewLocator ?? argRange;
            if (resolvedName) {
                return locator ? `${baseLabel}: ${resolvedName}, ${locator}` : `${baseLabel}: ${resolvedName}`;
            }
            return baseLabel;
        }

        case 'read': {
            const pagesArg = args.pages as string | undefined;
            const linesArg = args.lines as string | undefined;

            // Range args are contiguous 1-indexed range strings like "3" or "1-10"
            const normalizeRange = (value: string | undefined): string | null => {
                if (typeof value !== 'string') return null;
                const trimmed = value.trim();
                return /^\d+(-\d+)?$/.test(trimmed) ? trimmed : null;
            };

            const pageRangeValue = normalizeRange(pagesArg);
            const lineRangeValue = normalizeRange(linesArg);

            // Requested locator from args (fallback when no completed view).
            let argRange = '';
            if (pageRangeValue) {
                argRange = `p. ${pageRangeValue}`;
            } else if (lineRangeValue) {
                argRange = lineRangeValue.includes('-') ? `lines ${lineRangeValue}` : `line ${lineRangeValue}`;
            }

            // The completed view's actual locator wins over the requested range;
            // the locator is shown only alongside a resolved item name. A web
            // page's pages are synthetic, like a snapshot's: no locator.
            const webPage = !!view && isExternalReferenceListView(view);
            const locator = webPage ? '' : viewLocator ?? argRange;
            if (resolvedName) {
                return locator ? `${baseLabel}: ${resolvedName}, ${locator}` : `${baseLabel}: ${resolvedName}`;
            }
            return baseLabel;
        }

        case 'view': {
            const pagesArg = args.pages as string | undefined;

            // `pages` is a contiguous 1-indexed range string like "3" or "1-5";
            // absent for image attachments.
            const pageRangeValue =
                typeof pagesArg === 'string' && /^\d+(-\d+)?$/.test(pagesArg.trim())
                    ? pagesArg.trim()
                    : null;
            const argRange = pageRangeValue ? `p. ${pageRangeValue}` : '';

            const locator = viewLocator ?? argRange;
            if (resolvedName) {
                return locator ? `${baseLabel}: ${resolvedName}, ${locator}` : `${baseLabel}: ${resolvedName}`;
            }
            return baseLabel;
        }

        case 'capture_figure': {
            const figure = view?.view_type === 'figure' ? view : null;
            const label = figure?.label ?? (typeof args.figure === 'string' ? truncate(args.figure, 40) : null);
            if (!label) return baseLabel;
            return figure?.display_name ? `${baseLabel} ${label}: ${figureSourceLabel(figure)}` : `${baseLabel} ${label}`;
        }

        // === Annotation tools ===
        case 'get_annotations': {
            if (resolvedName) {
                return `${baseLabel}: ${resolvedName}`;
            }
            return baseLabel;
        }

        case 'find_annotations': {
            // Scoped (single-source) calls headline the source name.
            if (resolvedName) {
                return `${baseLabel}: ${resolvedName}`;
            }

            const color = args.color as string | undefined;
            const annotationType = args.annotation_type as string | undefined;
            if (color || annotationType) {
                const label = [color, annotationType ? `${annotationType}s` : 'annotations']
                    .filter(Boolean)
                    .join(' ');
                return `${baseLabel}: ${truncate(label, 40)}`;
            }

            const tag = args.tag as string | undefined;
            if (tag) {
                return `${baseLabel}: tagged "${truncate(tag, 30)}"`;
            }

            const text = args.text_contains as string | undefined;
            if (text) {
                return `${baseLabel}: "${truncate(text, 40)}"`;
            }

            const collection = (args.collection_id ?? args.collection) as string | undefined;
            if (collection) {
                return `${baseLabel}: ${truncate(collection, 40)}`;
            }

            return baseLabel;
        }

        // === Extract and passage finder (both fan out over attachments) ===
        case 'extract':
        case 'find_highlight_passages': {
            const attachmentIds = args.attachment_ids as string[] | undefined;
            const count = Array.isArray(attachmentIds) ? attachmentIds.length : 0;
            const label = args.label as string | undefined;
            if (label) {
                return `${baseLabel}: ${truncate(label, 60)}`;
            }
            if (count > 0) {
                return `${baseLabel}: ${count} paper${count === 1 ? '' : 's'}`;
            }
            return baseLabel;
        }

        case 'find_related_works': {
            const relation = args.relation as string | undefined;
            const work =
                view && isExternalReferenceListView(view) ? (relatedWorksViewInfo(view)?.work ?? null) : null;
            const workLabel = work ? relatedWorkShortLabel(work) : null;
            if (relation === 'references') {
                if (workLabel) return `References in ${workLabel}`;
                return view ? 'References' : 'Finding references';
            }
            if (relation === 'cited_by') {
                if (workLabel) return `Citations to ${workLabel}`;
                return view ? 'Citations' : 'Finding citing works';
            }
            return baseLabel;
        }

        // === External search tools ===
        case 'pubmed_search':
        case 'search_trials':
        case 'trials_search':
        case 'external_search':
        case 'web_search':
        case 'openalex_search_by_topic':
        case 'openalex_search_by_keywords': {
            // Not cut here: the header shortens it to its width, and copied text keeps it whole.
            const text = toolCallSearchText(part, view);
            return text ? `${baseLabel}: ${text}` : baseLabel;
        }

        case 'openalex_resolve_names': {
            const kindLabel = args.kind === 'author'
                ? 'Author lookup'
                : args.kind === 'venue' ? 'Journal lookup' : baseLabel;
            const text = toolCallSearchText(part, view);
            return text ? `${kindLabel}: ${text}` : kindLabel;
        }

        case 'get_trial': {
            const ids = normalizeListParam(args.nct_ids) ?? [];
            if (ids.length === 1) return `${baseLabel}: ${truncate(ids[0], 40)}`;
            if (ids.length > 1 && status !== 'completed') return `${baseLabel}: ${ids.length} trials`;
            return baseLabel;
        }

        case 'lookup_work': {
            // Normalize list parameters (handles JSON strings like "['title']")
            const identifiers = normalizeListParam(args.identifiers);
            const titles = normalizeListParam(args.titles);
            
            // Handle old singular parameter formats
            const identifier = args.identifier as string | undefined;
            const title = args.title as string | undefined;
            
            // Check for invalid parameters
            const hasInvalidIdentifiers = args.identifiers !== undefined && identifiers === null;
            const hasInvalidTitles = args.titles !== undefined && titles === null;
            if (hasInvalidIdentifiers || hasInvalidTitles) {
                return `${baseLabel}: Invalid query`;
            }
            
            // Count total queries
            const idCount = identifiers?.length ?? (identifier ? 1 : 0);
            const titleCount = titles?.length ?? (title ? 1 : 0);
            const totalCount = idCount + titleCount;
            
            // Single item lookup: show the identifier or title
            if (totalCount === 1) {
                const singleLabel = identifier || title || identifiers?.[0] || titles?.[0];
                if (singleLabel) {
                    return `${baseLabel}: ${truncate(singleLabel, 40)}`;
                }
            }
            
            // Multiple items: show query count while the lookup is running
            if (totalCount > 1) {
                return status === 'completed'
                    ? baseLabel
                    : `${baseLabel}: ${totalCount} queries`;
            }
            
            return baseLabel;
        }

        // === Library management tools ===
        case 'zotero_search': {
            const conditions = args.conditions as Array<{ 
                field?: string; 
                value?: string | null; 
                operator?: string 
            }> | undefined;
            
            if (conditions && conditions.length > 0) {
                // Show first condition as summary
                const firstCond = conditions[0];
                const field = firstCond.field || 'any';
                const operator = firstCond.operator || 'is';
                const value = firstCond.value ?? '';
                
                // Map operators to readable symbols/text
                const operatorLabels: Record<string, string> = {
                    'is': '=',
                    'isNot': '≠',
                    'contains': 'contains',
                    'doesNotContain': 'does not contain',
                    'beginsWith': 'begins with',
                    'isLessThan': '<',
                    'isGreaterThan': '>',
                    'isBefore': 'before',
                    'isAfter': 'after',
                    'isInTheLast': 'in the last',
                };
                
                const operatorLabel = operatorLabels[operator] || operator;
                
                // Format the condition based on operator type
                if (value === '' && (operator === 'doesNotContain' || operator === 'is')) {
                    // Special case: empty field search
                    return `${baseLabel}: ${field} is empty`;
                } else if (['<', '>', '=', '≠'].includes(operatorLabel)) {
                    // Symbolic operators
                    return `${baseLabel}: ${field} ${operatorLabel} "${truncate(value, 25)}"`;
                } else {
                    // Text operators
                    return `${baseLabel}: "${field}" ${operatorLabel} "${truncate(value, 20)}"`;
                }
            }
            return baseLabel;
        }

        case 'list_collections': {
            const libraryParam = args.library as string | number | undefined;

            const parentKey = (args.parent_collection_id ?? args.parent_collection) as string | undefined;
            if (parentKey) {
                if (opts?.enrich?.collectionName) {
                    return `${baseLabel} in "${opts.enrich.collectionName}"`;
                }
                return `${baseLabel}: subcollections`;
            }

            // Show library name when listing top-level collections
            if (libraryParam != null) {
                return opts?.enrich?.libraryName
                    ? `${baseLabel}: "${opts.enrich.libraryName}"`
                    : `${baseLabel}: "${libraryParam}"`;
            }
            return `${baseLabel}`;
        }

        case 'list_tags': {
            const libraryParam = args.library as string | number | undefined;

            const collectionKey = (args.collection_id ?? args.collection_key) as string | undefined;
            if (collectionKey) {
                if (opts?.enrich?.collectionName) {
                    return `${baseLabel} in "${opts.enrich.collectionName}"`;
                }
                return `${baseLabel} in collection`;
            }

            // Show library name when listing all tags in a library
            if (libraryParam != null) {
                return opts?.enrich?.libraryName
                    ? `${baseLabel}: "${opts.enrich.libraryName}"`
                    : `${baseLabel}: "${libraryParam}"`;
            }
            return `${baseLabel}`;
        }

        case 'manage_tags': {
            const tag = args.name as string | undefined;
            if (tag) {
                return `${baseLabel}: "${truncate(tag, 20)}"`;
            }
            return baseLabel;
        }

        case 'manage_collections': {
            const collection = (args.collection_id ?? args.collection) as string | undefined;
            if (collection) {
                return `${baseLabel}: "${truncate(collection, 20)}"`;
            }
            return baseLabel;
        }

        // === Note tools ===
        case 'read_note': {
            // resolvedName is the note title (from the view, or host-resolved).
            if (resolvedName) {
                return `${baseLabel}: "${truncate(resolvedName, 30)}"`;
            }
            return baseLabel;
        }

        // === Tool results ===
        case 'load_tool_results': {
            return baseLabel;
        }

        // Progressive disclosure tools
        case 'load_capability': {
            // args.id is the stable, persisted capability id (e.g. "zotero_annotations").
            const id = args.id as string | undefined;
            if (id) {
                return `Loading tools: ${truncate(capabilityLabel(id), 30)}`;
            }
            return 'Loading tools';
        }

        case 'search_tools': {
            // args.queries is a list of strings (older builds used args.keywords).
            const queries = normalizeListParam(args.queries)
                ?? (typeof args.keywords === 'string' ? [args.keywords] : null);
            if (queries && queries[0]) {
                return `${baseLabel}: "${truncate(queries[0], 40)}"`;
            }
            return baseLabel;
        }

        case 'edit_item_tags':
        case 'edit_item_collections': {
            const count = countItemEditTargets(args);
            return count ? `${baseLabel}: ${count} ${count === 1 ? 'item' : 'items'}` : baseLabel;
        }

        // === Tools without dynamic labels ===
        case 'view_page_images':
        case 'add_highlight_annotations':
        case 'add_note_annotations':
        case 'create_zotero_item':
        case 'list_libraries':
        default:
            return baseLabel;
    }
}
