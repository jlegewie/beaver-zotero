import { handleCreateHighlightAnnotations, handleCreateNoteAnnotations, handleFindAnnotations, handleListLibraries } from './libraryAnnotationTools';
import { handleSearchByTopic, handleSearchByMetadata } from './search';
import { handleReadNote, handleCreateNote } from './notes';
import { handleReadAttachment } from './readAttachment';
import { handleListCollections, handleListTags, handleListItems } from './listing';
import { handleGetItemDetails } from './metadata';

const readHints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const writeHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const colors = ['yellow', 'red', 'green', 'blue', 'purple', 'magenta', 'orange', 'gray'];
const string = { type: 'string', minLength: 1 };
const pageIndex = { type: 'integer', minimum: 0 };
const origin = { type: 'string', enum: ['t', 'b'], description: 't = top-left, b = bottom-left.' };
const boxSchema = {
    type: 'object', additionalProperties: false, required: ['l', 't', 'r', 'b', 'coord_origin'],
    properties: { l: { type: 'number' }, t: { type: 'number' }, r: { type: 'number' }, b: { type: 'number' }, coord_origin: origin },
};
const locationSchema = {
    type: 'object', additionalProperties: false, required: ['page_idx', 'boxes'],
    properties: {
        page_idx: pageIndex,
        boxes: { type: 'array', minItems: 1, maxItems: 1000, items: boxSchema },
        page_label: string,
        reading_order_offset: pageIndex,
    },
};
const notePositionSchema = {
    type: 'object', additionalProperties: false, required: ['page_index', 'x', 'y', 'side', 'coord_origin'],
    properties: {
        page_index: pageIndex, x: { type: 'number' }, y: { type: 'number' },
        side: { type: 'string', enum: ['left', 'right'] }, coord_origin: origin,
    },
};

const LIST_LIBRARIES_TOOL = {
    name: 'list_libraries', annotations: { title: 'List Libraries', ...readHints },
    description: 'List Zotero libraries available to Beaver, with portable library_ref, name, read-only status, and item, note, collection, and tag counts. Excluded libraries are omitted. Use library_ref as the library argument of other tools.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

const FIND_ANNOTATIONS_TOOL = {
    name: 'find_annotations', annotations: { title: 'Find Annotations', ...readHints },
    description: 'Find highlights, underlines, and note annotations in a Zotero library. Filters are combined with AND. Omit filters to browse all annotations with pagination. Returns annotation text, comments, tags, source IDs, and pagination. Defaults to the personal library; use list_libraries for other libraries.',
    inputSchema: {
        type: 'object', additionalProperties: false,
        properties: {
            text_contains: { ...string, description: 'Substring in highlighted text.' },
            comment_contains: { ...string, description: 'Substring in annotation comments.' },
            tag: string, color: { ...string, description: 'Zotero color name or hex color (matched to nearest palette color).' },
            annotation_type: { type: 'string', enum: ['highlight', 'underline', 'note'] },
            author: { ...string, description: 'Annotation creator name substring, not the paper author. Beaver-created annotations have creator "Beaver".' },
            attachment_id: { ...string, description: 'File attachment ID from another tool. Parent item IDs are not supported; use get_item_details with include_attachments=true to find attachment IDs.' },
            collection: { ...string, description: 'Collection ID or name.' },
            library: { type: ['string', 'integer'], description: 'Library ref (u or g<groupID>), numeric ID, or name.' },
            recursive: { type: 'boolean', default: true },
            modified_in_last: { ...string, description: 'Relative duration, e.g. "7 days" or "2 months".' },
            sort_by: { type: 'string', enum: ['date_modified', 'date_added', 'reading_order'], default: 'date_modified' },
            sort_order: { type: 'string', enum: ['asc', 'desc'], default: 'desc' },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
            offset: { type: 'integer', minimum: 0, default: 0 },
        },
    },
};

function creationTool(highlight: boolean) {
    return {
        name: highlight ? 'create_highlight_annotations' : 'create_note_annotations',
        annotations: { title: highlight ? 'Create Highlight Annotations' : 'Create Note Annotations', ...writeHints },
        description: `Create a batch of ${highlight ? 'highlights' : 'sticky-note annotations (not standalone Zotero notes)'} on one local PDF, EPUB, or HTML snapshot attachment. ` +
            'For PDFs, copy exact page_locations or note_position from read_attachment with include_annotation_locations=true; never guess coordinates. ' +
            'The same read option returns EPUB section and text/anchor locators; snapshots use text or anchor_id. ' +
            'Writes immediately after validation; the MCP client handles approval. Returns created annotation IDs and per-item failures. ' +
            'A highlight covers at most two consecutive pages and is always one annotation. Retrying successful items creates duplicates; retry only failed items.',
        inputSchema: {
            type: 'object', additionalProperties: false, required: ['attachment_id', 'items'],
            properties: {
                attachment_id: { ...string, description: 'Attachment ID from search or get_item_details, e.g. u-ABC12345.' },
                tags: { type: 'array', maxItems: 100, items: string },
                ...(highlight ? { style: { type: 'string', enum: ['highlight', 'underline'], default: 'highlight', description: "Use 'underline' only when the user asks for underlines." } } : {}),
                items: {
                    type: 'array', minItems: 1, maxItems: 50,
                    items: {
                        type: 'object', additionalProperties: false, required: [highlight ? 'text' : 'comment'],
                        properties: {
                            text: { ...string, description: 'Exact source passage. Required for highlights; optional anchor for notes.' },
                            comment: { type: 'string', ...(highlight ? {} : { minLength: 1 }) },
                            color: { type: 'string', enum: colors, default: 'yellow' },
                            page_label: string,
                            ...(highlight ? { page_locations: { type: 'array', minItems: 1, maxItems: 30, items: locationSchema, description: 'Boxes to highlight, on one page or two consecutive pages.' } }
                                : { note_position: notePositionSchema, reading_order_offset: pageIndex }),
                            section_href: string,
                            section_ordinal: { type: 'integer', minimum: 1 },
                            anchor_id: string,
                        },
                    },
                },
            },
        },
    };
}
const CREATE_HIGHLIGHT_ANNOTATIONS_TOOL = creationTool(true);
const CREATE_NOTE_ANNOTATIONS_TOOL = creationTool(false);

const SEARCH_BY_TOPIC_TOOL = {
    name: 'search_by_topic',
    annotations: {
        title: 'Search Library by Topic',
        ...readHints,
    },
    description:
        "Search the user's Zotero reference library by research topic using semantic similarity. " +
        'Returns papers whose content is conceptually related to the query, ranked by relevance. ' +
        'Use this to explore what the user has collected on a subject, build literature reviews, or find relevant background reading. ' +
        'Each result includes an item ID and attachment IDs that can be used with `read_attachment` to read full-text content. ' +
        'Only attachments with `status: "available"` can be read.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            topic_query: {
                type: 'string',
                description:
                    'A concise topic phrase (2–8 words) describing the research concept. Use canonical academic terms. ' +
                    'Examples: "gender gap in STEM", "institutions and economic development", "climate-induced migration".',
            },
            author_filter: {
                type: 'array',
                items: { type: 'string' },
                description: 'Creator name tokens (first, last, full, or institutional), matched case-insensitively within one creator (OR across filters). Example: ["Acemoglu", "Robinson"].',
            },
            min_year: {
                type: 'integer',
                description: 'Earliest publication year (inclusive).',
            },
            max_year: {
                type: 'integer',
                description: 'Latest publication year (inclusive).',
            },
            libraries_filter: {
                type: 'array',
                items: { type: 'string' },
                description: 'Library names or IDs to restrict the search scope.',
            },
            tags_filter: {
                type: 'array',
                items: { type: 'string' },
                description:
                    'Zotero tags to filter results (OR logic). Matched ignoring case; ' +
                    'a tag the library does not have is reported as an error, so use ' +
                    '`list_tags` to discover them.',
            },
            collections_filter: {
                type: 'array',
                items: { type: 'string' },
                description:
                    'Collection names or keys to filter results (OR logic). ' +
                    'Each collection includes its subcollections.',
            },
            limit: {
                type: 'integer',
                description: 'Max results per page (default 5, max 25).',
                default: 5,
            },
            offset: {
                type: 'integer',
                description: 'Results to skip for pagination (default 0).',
                default: 0,
            },
        },
        required: ['topic_query'],
    },
};

const SEARCH_BY_METADATA_TOOL = {
    name: 'search_by_metadata',
    annotations: {
        title: 'Search Library by Metadata',
        ...readHints,
    },
    description:
        "Search the user's Zotero reference library by bibliographic metadata: author name, title keywords, " +
        'or publication/journal name. At least one search field must be provided. Use this when you know specific ' +
        'details about the paper(s) you\'re looking for, such as an author name or title fragment. ' +
        'For conceptual/topic-based discovery, use `search_by_topic` instead. ' +
        'Each result includes attachment IDs that can be used with `read_attachment` to read full-text content. ' +
        'Only attachments with `status: "available"` can be read.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            author_query: {
                type: 'string',
                description: 'Creator name tokens (first, last, full, or institutional), matched case-insensitively within one creator.',
            },
            title_query: {
                type: 'string',
                description: 'Keyword or phrase from the title (e.g., "colonial origins").',
            },
            publication_query: {
                type: 'string',
                description: 'Journal or publication name (e.g., "American Economic Review").',
            },
            min_year: {
                type: 'integer',
                description: 'Earliest publication year (inclusive).',
            },
            max_year: {
                type: 'integer',
                description: 'Latest publication year (inclusive).',
            },
            libraries_filter: {
                type: 'array',
                items: { type: 'string' },
                description: 'Library names or IDs to restrict the search scope.',
            },
            tags_filter: {
                type: 'array',
                items: { type: 'string' },
                description:
                    'Zotero tags to filter results (OR logic). Matched ignoring case; ' +
                    'a tag the library does not have is reported as an error, so use ' +
                    '`list_tags` to discover them.',
            },
            collections_filter: {
                type: 'array',
                items: { type: 'string' },
                description:
                    'Collection names or keys to filter results (OR logic). ' +
                    'Each collection includes its subcollections.',
            },
            limit: {
                type: 'integer',
                description: 'Max results per page (default 5, max 25).',
                default: 5,
            },
            offset: {
                type: 'integer',
                description: 'Results to skip for pagination (default 0).',
                default: 0,
            },
        },
        required: [],
    },
};

const READ_ATTACHMENT_TOOL = {
    name: 'read_attachment',
    annotations: {
        title: 'Read Attachment',
        ...readHints,
    },
    description:
        "Read the text content of a PDF, EPUB or HTML snapshot from the user's Zotero library. " +
        'Extracts and returns text from specified pages (or the first 30 if no range is given). ' +
        'The `attachment_id` must be obtained from another tool: use `search_by_topic` or `search_by_metadata` ' +
        '(which include attachment IDs in results), or call `get_item_details` with `include_attachments: true`. ' +
        'For PDFs, “p. N” is the printed label. “PDF p. N”, page arguments and <pageN> tags use 1-based physical pages. ' +
        'Cite the printed label when supplied, otherwise identify the PDF page. ' +
        'For long documents, read progressively by specifying page ranges. EPUBs use physical or synthetic extraction pages. ' +
        'Use attachments with `status: "available"`.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            attachment_id: {
                type: 'string',
                description:
                    'The attachment ID as returned by other tools, in the form `<library>-<zotero_key>` (e.g., "u-ABC12345"; legacy numeric ids like "1-ABC12345" are also accepted). Obtain this from search results.',
            },
            include_annotation_locations: {
                type: 'boolean', default: false,
                description: 'Return structured passages with exact annotation locators: PDF page_locations and note_position, or EPUB/snapshot text and section/anchor identifiers.',
            },
            start_page: {
                type: 'integer',
                description: 'Starting page number (1-indexed). For EPUBs, use extraction pages. Defaults to page 1.',
            },
            end_page: {
                type: 'integer',
                description: 'Ending page number (inclusive). For EPUBs, use extraction pages. Defaults to the last page. Maximum 30 pages per request.',
            },
        },
        required: ['attachment_id'],
    },
};

const READ_NOTE_TOOL = {
    name: 'read_note',
    annotations: {
        title: 'Read Note',
        ...readHints,
    },
    description:
        "Read a Zotero note's content from the user's library as simplified HTML. " +
        'Use note IDs returned by `get_item_details` with `include_notes: true`, or by search/list tools. ' +
        'The simplified format represents citations, annotations, and images as self-closing tags. ' +
        'Use `offset` and `limit` to page through long notes by line.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            note_id: {
                type: 'string',
                description:
                    'The note ID as returned by other tools, in the form `<library>-<zotero_key>` (e.g., "u-ABC12345"; legacy numeric ids are also accepted). Obtain this from tool results.',
            },
            offset: {
                type: 'integer',
                description: 'Optional 1-indexed start line. Defaults to the beginning of the note.',
            },
            limit: {
                type: 'integer',
                description: 'Optional maximum number of lines to return.',
            },
        },
        required: ['note_id'],
    },
};

const CREATE_NOTE_TOOL = {
    name: 'create_note',
    annotations: {
        title: 'Create Zotero Note',
        ...writeHints,
    },
    description:
        "Create a Zotero note from markdown in the user's library. " +
        'Content supports `<citation>` tags: use `<citation id="libraryID-zoteroKey"/>`, optionally with page locators such as `loc="page5"` or `loc="page5-page6"`. ' +
        'Use the 1-based page numbers from `read_attachment` `<pageN>` tags (physical page index, not printed labels). ' +
        'Only use citation IDs returned by this session\'s tool results; never construct or guess IDs. ' +
        'Copy citation tags and their locators verbatim from `read_note` when reusing them; omit `loc` for metadata-only citations. ' +
        'Do not use legacy citation attributes such as `item_id`, `att_id`, `page`, or `sid`.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            title: {
                type: 'string',
                description: 'Concise note title. Prefer short titles, roughly 35 characters or fewer.',
            },
            content: {
                type: 'string',
                description:
                    'Markdown content with `<citation>` tags, e.g. `<citation id="u-ABC12345" loc="page5"/>`. Use IDs and locators from tool results only.',
            },
            parent_id: {
                type: 'string',
                description:
                    'Optional parent item ID in `<library>-<zotero_key>` form as returned by other tools. Creates the note as a child of that item.',
            },
            library: {
                type: 'string',
                description: 'Optional target library name or ID. Omit to use the default user library.',
            },
            collection: {
                type: 'string',
                description:
                    'Optional collection name or key for standalone notes. Ignored when `parent_id` is set because child notes inherit the parent item location.',
            },
        },
        required: ['title', 'content'],
    },
};

const GET_ITEM_DETAILS_TOOL = {
    name: 'get_item_details',
    annotations: {
        title: 'Get Item Details',
        ...readHints,
    },
    description:
        "Get complete bibliographic metadata for specific items in the user's Zotero library. " +
        'Returns all Zotero fields for each item (title, authors, abstract, DOI, journal, volume, issue, pages, date, etc.), ' +
        'along with tags and collection memberships. Use this to get detailed metadata after finding items via search, ' +
        'or to look up specific fields like DOI or abstract. ' +
        'Set `include_attachments` to true to also see which files are attached and their availability status. ' +
        'Set `include_notes` to true to also fetch the child notes attached to each item.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            item_ids: {
                type: 'array',
                items: { type: 'string' },
                description:
                    'Item IDs in `<library>-<zotero_key>` form as returned by other tools (e.g., ["u-ABC12345"]; legacy numeric ids are also accepted). Maximum 25 items.',
            },
            include_attachments: {
                type: 'boolean',
                description: 'Whether to include attachment metadata (filenames, types, availability). Default: false.',
                default: false,
            },
            include_notes: {
                type: 'boolean',
                description: 'Whether to include child notes (title, parent item, last modified) for each item. Default: false.',
                default: false,
            },
        },
        required: ['item_ids'],
    },
};

const LIST_COLLECTIONS_TOOL = {
    name: 'list_collections',
    annotations: {
        title: 'List Collections',
        ...readHints,
    },
    description:
        "List collections (folders) in the user's Zotero library to understand how their references are organized. " +
        'Returns collection names, keys, item counts, and subcollection counts. ' +
        'item_count covers regular items only; files and notes stored without a parent item ' +
        'are reported separately as standalone_attachment_count and standalone_note_count. ' +
        'Use the collection keys or names as filters in search tools (`collections_filter`), ' +
        'or set `parent_collection` to explore nested subcollections. ' +
        'Useful for understanding the scope and organization of the library before searching.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            library: {
                type: ['string', 'integer'],
                description: "Library name or ID. Omit to use the user's default library.",
            },
            parent_collection: {
                type: 'string',
                description: 'Collection key to list subcollections within. Omit for top-level collections.',
            },
            recursive: {
                type: 'boolean',
                description:
                    'Whether to list every descendant collection instead of direct children only. '
                    + 'Each result carries parent_key, so the tree can be reconstructed. Default: false.',
                default: false,
            },
            include_item_counts: {
                type: 'boolean',
                description: 'Whether to include the number of items in each collection. Default: true.',
                default: true,
            },
            limit: {
                type: 'integer',
                description: 'Max results per page (default 50, max 100).',
                default: 50,
            },
            offset: {
                type: 'integer',
                description: 'Results to skip for pagination (default 0).',
                default: 0,
            },
        },
        required: [],
    },
};

const LIST_TAGS_TOOL = {
    name: 'list_tags',
    annotations: {
        title: 'List Tags',
        ...readHints,
    },
    description:
        "List tags in the user's Zotero library. " +
        'Tags are user-defined labels attached to references (e.g., "to-read", "methods", "key-paper"). ' +
        'Returns tag names with per-type counts: item_count (regular items), attachment_count, note_count, and annotation_count. ' +
        'Use this to discover available tags before using them as filters in `search_by_topic` or `search_by_metadata` (`tags_filter`). ' +
        'Set `min_item_count` to filter out rarely-used tags (counts all tagged objects, not just regular items). ' +
        'Set `name_query` to search tag names in a library with too many tags to list. ' +
        'Each tag reports a `tag_type`: "manual" when the user added it, "automatic" when it was imported ' +
        'with an item\'s metadata (publisher keywords, MeSH terms). `tag_type` selects which kind to list: ' +
        '"manual" (default, the user\'s own vocabulary), "automatic" (imported keywords only) or "all". ' +
        'The response always reports `manual_count` and `automatic_count` after name_query and min_item_count, before tag_type and pagination.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            library: {
                type: ['string', 'integer'],
                description: "Library name or ID. Omit to use the user's default library.",
            },
            collection: {
                type: 'string',
                description: 'Collection key to list tags within that collection only.',
            },
            name_query: {
                type: 'string',
                description: 'Only return tags whose name contains this text (case-insensitive).',
            },
            min_item_count: {
                type: 'integer',
                description: 'Minimum number of items a tag must have to be included. Default: 1.',
                default: 1,
            },
            tag_type: {
                type: 'string',
                enum: ['manual', 'automatic', 'all'],
                description:
                    'Which tags to list: "manual" (added by the user), "automatic" (imported with an item\'s metadata) or "all". Default: "manual".',
                default: 'manual',
            },
            limit: {
                type: 'integer',
                description: 'Max results per page (default 50, max 100).',
                default: 50,
            },
            offset: {
                type: 'integer',
                description: 'Results to skip for pagination (default 0).',
                default: 0,
            },
        },
        required: [],
    },
};

const LIST_ITEMS_TOOL = {
    name: 'list_items',
    annotations: {
        title: 'List Items',
        ...readHints,
    },
    description:
        "Browse items in the user's Zotero library, optionally filtered by collection and/or tag. " +
        'Unlike the search tools, this does not require a query — it simply lists items matching the given filters, ' +
        'sorted by the specified field. Use this to enumerate what\'s in a specific collection, find recently added items, ' +
        'or get an overview of items with a particular tag. ' +
        'Filters are cumulative: specifying both collection and tag returns only items matching both criteria. ' +
        'By default only regular bibliographic items are returned; use `item_category` to list notes, attachments, ' +
        'or all supported item types instead. ' +
        'Note: for regular items this tool returns lightweight metadata without attachment IDs. ' +
        'To read an item\'s PDF, EPUB or snapshot, first call `get_item_details` with `include_attachments: true` to obtain the attachment ID, ' +
        'then call `read_attachment`.',
    inputSchema: {
        type: 'object' as const,
        properties: {
            library: {
                type: ['string', 'integer'],
                description: "Library name or ID. Omit to use the user's default library.",
            },
            collection: {
                type: 'string',
                description: 'Collection name or key to list items from.',
            },
            tag: {
                type: 'string',
                description: 'Tag to filter items by.',
            },
            item_category: {
                type: 'string',
                enum: ['regular', 'note', 'attachment', 'standalone_attachment', 'all'],
                description:
                    'Item type to return: "regular" (bibliographic items), "note", "attachment", "standalone_attachment" (attachments with no parent item, other than Beaver tables), or "all" (regular items, notes, and attachments). Default: "regular".',
                default: 'regular',
            },
            recursive: {
                type: 'boolean',
                description: 'Include items from subcollections. Default: true.',
                default: true,
            },
            sort_by: {
                type: 'string',
                description:
                    'Sort field: "dateAdded", "dateModified", "title", "creator", or "year". Default: "dateModified".',
                default: 'dateModified',
            },
            sort_order: {
                type: 'string',
                description: '"asc" or "desc". Default: "desc".',
                default: 'desc',
            },
            limit: {
                type: 'integer',
                description: 'Max results per page (default 20, max 100).',
                default: 20,
            },
            offset: {
                type: 'integer',
                description: 'Results to skip for pagination (default 0).',
                default: 0,
            },
        },
        required: [],
    },
};

// Only the creation group requires the write preference.
export const catalog = [
    { group: 'research', def: SEARCH_BY_TOPIC_TOOL, handler: handleSearchByTopic },
    { group: 'research', def: SEARCH_BY_METADATA_TOOL, handler: handleSearchByMetadata },
    { group: 'research', def: READ_ATTACHMENT_TOOL, handler: handleReadAttachment },
    { group: 'research', def: READ_NOTE_TOOL, handler: handleReadNote },
    { group: 'research', def: GET_ITEM_DETAILS_TOOL, handler: handleGetItemDetails },
    { group: 'research', def: LIST_COLLECTIONS_TOOL, handler: handleListCollections },
    { group: 'research', def: LIST_TAGS_TOOL, handler: handleListTags },
    { group: 'research', def: LIST_ITEMS_TOOL, handler: handleListItems },
    { group: 'research', def: LIST_LIBRARIES_TOOL, handler: handleListLibraries },
    { group: 'research', def: FIND_ANNOTATIONS_TOOL, handler: handleFindAnnotations },
    { group: 'create', def: CREATE_NOTE_TOOL, handler: handleCreateNote },
    { group: 'create', def: CREATE_HIGHLIGHT_ANNOTATIONS_TOOL, handler: handleCreateHighlightAnnotations },
    { group: 'create', def: CREATE_NOTE_ANNOTATIONS_TOOL, handler: handleCreateNoteAnnotations },
] as const;
