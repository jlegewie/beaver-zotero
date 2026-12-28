/**
 * Helpers derived from a tool-call's request side (`ToolCallPart.args`): arg
 * parsing, the base per-tool labels, and the item references an in-flight call
 * names before any result exists.
 *
 * Kept apart from `toolLabels`, which composes a finished header out of a
 * result view model and host-resolved display data, so a caller that only needs
 * the request side (e.g. the generic agent-action fallback) does not pull that
 * machinery in.
 */

import { ToolCallPart } from '../agents/types';
import { ZoteroItemReference } from '../types/zotero';
import { resolveObjectIdReference } from '../identity/libraryRef';

/**
 * Parse args from a {@link ToolCallPart} — handles both string and object formats.
 */
export function parseArgs(part: ToolCallPart): Record<string, unknown> {
    if (!part.args) return {};
    if (typeof part.args === 'string') {
        try {
            const parsed = JSON.parse(part.args);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }
    return part.args as Record<string, unknown>;
}

function zoteroReferenceFromCompoundId(id: string): ZoteroItemReference | null {
    // Portable ("u-KEY" / "g<groupID>-KEY") or legacy numeric compound id.
    return typeof id === 'string' ? resolveObjectIdReference(id) : null;
}

/**
 * Extract Zotero item references from a tool call part.
 * Looks for attachment_id parameters in tool call arguments.
 * Returns an array of ZoteroItemReference, or empty array if none found.
 */
export function extractZoteroReferencesFromToolCall(part: ToolCallPart): ZoteroItemReference[] {
    const args = parseArgs(part);
    const references: ZoteroItemReference[] = [];

    // Extract attachment_id if present (used by read_pages, add_highlight_annotations,
    // add_note_annotations, search_in_attachment, view_pages, view_page_images, etc.)
    const attachmentId = args.attachment_id as string | undefined;
    if (attachmentId) {
        const ref = zoteroReferenceFromCompoundId(attachmentId);
        if (ref) references.push(ref);
    }

    // Extract file id if present (used by read). Zotero attachment ids use the
    // portable or legacy compound form; external file ids ('ext-1') carry no
    // Zotero reference and parse to null.
    const file = args.file as string | undefined;
    if (file) {
        const ref = zoteroReferenceFromCompoundId(file);
        if (ref) references.push(ref);
    }

    // Extract note_id if present (used by read_note, edit_note)
    const noteId = args.note_id as string | undefined;
    if (noteId) {
        const ref = zoteroReferenceFromCompoundId(noteId);
        if (ref) references.push(ref);
    }

    // Extract attachment_ids array if present (for tools that accept multiple attachments)
    const attachmentIds = args.attachment_ids as string[] | undefined;
    if (Array.isArray(attachmentIds)) {
        for (const id of attachmentIds) {
            const ref = zoteroReferenceFromCompoundId(id);
            if (ref) references.push(ref);
        }
    }

    return references;
}

/**
 * Every tool this client knows by name, with its display label. Maps that give
 * each tool an icon or another presentation are typed by `KnownToolName`, so
 * adding a tool here fails the typecheck until those maps cover it too.
 */
const KNOWN_TOOLS = {
    create_table: 'Create Table',
    read_table: 'Read table',
    edit_table: 'Edit Table',
    fill_table: 'Fill Table',
    // Search tools
    item_search: 'Item search',
    item_search_by_topic: 'Item search',
    item_search_by_metadata: 'Item search',
    fulltext_search: 'Fulltext search',
    fulltext_search_keywords: 'Keyword search',

    // List tools
    list_items: 'List items',
    list_collections: 'List collections',
    list_tags: 'List tags',
    list_libraries: 'List libraries',
    zotero_search: 'Zotero search',

    // Metadata tools
    get_metadata: 'Get metadata',
    edit_metadata: 'Edit metadata',

    // Annotation tools
    get_annotations: 'Get annotations',
    find_annotations: 'Find annotations',
    edit_annotations: 'Edit annotations',
    delete_annotations: 'Delete annotations',

    // Note tools
    read_note: 'Reading note',
    edit_note: 'Edit note',
    create_note: 'Create note',

    // Organization tools
    organize_items: 'Organize items',
    edit_item_tags: 'Tag items',
    edit_item_collections: 'File items',
    create_collection: 'Create collection',

    // Duplicate tools
    find_duplicates: 'Find duplicates',
    merge_items: 'Merge duplicates',

    // Tag tools
    manage_tags: 'Manage tags',
    manage_collections: 'Manage collections',

    // Reading tools
    read: 'Reading',
    read_pages: 'Reading',
    read_attachment: 'Reading',
    search_in_documents: 'Search in documents',
    search_in_attachment: 'Search in attachment',
    search_in_attachments: 'Search in attachments',
    find_in_attachments: 'Find in attachments',
    read_file: 'Retrieving data',
    read_documentation: 'Reading documentation',
    load_tool_results: 'Loading tool results',
    view_pages: 'Viewing pages',
    view_page_images: 'Viewing pages',
    view: 'Viewing',
    capture_figure: 'Looking at',

    // Extract tool
    extract: 'Extracting',

    // Annotations
    add_highlight_annotations: 'Highlight annotations',
    add_note_annotations: 'Note annotations',
    create_highlight_annotations: 'Creating highlight annotations',
    create_note_annotations: 'Creating sticky notes',
    find_highlight_passages: 'Finding passages',

    // Suggestions
    return_suggestions: 'Suggestions',

    // User interaction
    ask_user_question: 'Asking a question',

    // External search
    search_external_references: 'Web search',
    create_zotero_item: 'Add item',
    create_items: 'Import items',
    external_search: 'Web search',
    web_search: 'Web search',
    lookup_work: 'Lookup work',
    find_related_works: 'Related works',
    find_book_chapters: 'Book chapters',
    pubmed_search: 'PubMed search',
    openalex_search_by_topic: 'Literature search',
    openalex_search_by_keywords: 'Literature search',
    openalex_resolve_names: 'Name lookup',
    trials_search: 'ClinicalTrials.gov search',
    search_trials: 'ClinicalTrials.gov search',
    get_trial: 'ClinicalTrials.gov record',

    // Batch jobs
    batch_start: 'Batch job',
    batch_resolve: 'Working through items',
    batch_digest: 'Recording findings',
    batch_results: 'Examine batch results',

    // Framework tools
    load_capability: 'Loading tools',
    search_tools: 'Finding tools',
} satisfies Record<string, string>;

export type KnownToolName = keyof typeof KNOWN_TOOLS;

/** Labels by any tool name: the backend can send tools added after this client shipped. */
export const TOOL_BASE_LABELS: Record<string, string> = KNOWN_TOOLS;

let clientToolLabels = new Map<string, string>();

/** Register display names at host startup. Never interpolate tool arguments into a label. */
export function setClientToolLabels(labels: Record<string, string>): void {
    clientToolLabels = new Map(Object.entries(labels));
}

/**
 * Base label for a tool call. Tools without an entry in TOOL_BASE_LABELS (e.g.
 * tools the backend added after this client shipped) get a humanized tool name
 * ("find_book_chapters" → "Find book chapters").
 */
export function getToolBaseLabel(toolName: string): string {
    const known = Object.prototype.hasOwnProperty.call(TOOL_BASE_LABELS, toolName)
        ? TOOL_BASE_LABELS[toolName] : clientToolLabels.get(toolName);
    if (known) return known;
    const spaced = toolName.replace(/[_-]+/g, ' ').trim();
    return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : 'Calling function';
}
