# Beaver MCP Server

Beaver exposes an [MCP (Model Context Protocol)](https://modelcontextprotocol.io/) server on Zotero's built-in HTTP server. This lets any MCP-compatible client (Claude Code, Claude Desktop, Cursor, etc.) call Beaver tools — like searching your Zotero library by topic — directly from an AI coding or writing tool.

## Setup

In Beaver Settings → Advanced, turn on **Enable MCP Server**. Copy the HTTP configuration for clients that can connect directly, or the stdio configuration for clients that launch a command. Sign in to Beaver in Zotero before calling a tool. Discovery needs no sign-in. Only enable MCP for trusted local apps. Local processes with access to the endpoint can use the tools you enable.

The 16 default tools are read-only. **Enable Write Tools** adds note creation, highlights and sticky notes. Configure approval in the MCP app. Some apps can run tools automatically. Beaver’s chat approval preferences do not apply. Refresh the client’s tool list after changing this switch. The server checks the switch on every new call.

Excluded libraries stay out of results. If access changes while a write completes, Beaver returns counts and a warning and withholds the details. Check Zotero before retrying. Duplicate requests can create duplicate notes and annotations.

## Protocol

Zotero serves JSON-RPC over HTTP POST at `/beaver/mcp`. No persistent stream is required. Legacy clients negotiate `2025-11-25`, `2025-06-18` or `2024-11-05` with [initialize](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle).

[Stateless HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) clients can start with `server/discover` or call tools directly. For example, to list tools on the default port use

```sh
curl http://127.0.0.1:23119/beaver/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2026-07-28' -H 'Mcp-Method: tools/list' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"example","version":"1"}}}}'
```

Repeat the metadata on each request. Client info is optional. For `tools/call` also send `Mcp-Name` matching `params.name`. Successful stateless responses carry `resultType: "complete"`. JSON tool text omits missing optional fields. Empty result lists, zero counts and false flags remain meaningful.

Beaver keeps local aggregate call counts by tool, recognized client and outcome. Unrecognized names and legacy HTTP clients without per-call identification are grouped under `unknown`. Counts contain no arguments, content or item IDs.

## Client Configuration

### Claude Code

Add to your project's `.mcp.json` or `~/.claude.json`:

```json
{
  "mcpServers": {
    "beaver-zotero": {
      "type": "http",
      "url": "http://localhost:PORT/beaver/mcp"
    }
  }
}
```

Replace `PORT` with your Zotero HTTP server port (check `extensions.zotero.httpServer.port` in Zotero's Config Editor, default is `23119`).

> **`http` vs `streamable-http`**: Both name the same MCP Streamable HTTP transport. `http` is the value VS Code, Claude Code, and recent Cursor all accept; `streamable-http` is the spec's longer name and works as an alias on clients that recognize it (e.g. Claude Code). Prefer `http`. Some clients can also infer the transport from `url` alone and let you omit `type`.

### Cursor

Add to `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "beaver-zotero": {
      "type": "http",
      "url": "http://localhost:PORT/beaver/mcp"
    }
  }
}
```

> Some clients log a one-time `Failed to open SSE stream` warning on connect. This is expected — Beaver doesn't offer the optional SSE stream and returns `405` for it. Tool discovery and tool calls still work over `POST`, so the warning is safe to ignore.

### Claude Desktop / Other stdio-only clients

Install Node.js and use the copied configuration, which points to `beaver-mcp-stdio.mjs` in this profile’s Zotero data directory. Keep it beside the plugin-generated `beaver-mcp.json`. This file contains the port, instance route and public discovery information. Existing configurations with an extra port argument still work. The file takes precedence so configurations follow port changes. For multiple profiles copy each profile’s own script path.

If Zotero is closed or still starting, the bridge can answer initialization, discovery and tool listing from the last published catalog. Open the matching profile before using a tool. The bridge reconnects automatically. If MCP is disabled or the plugin is missing, enable it in Zotero. If signed out, sign in to Beaver. The bridge never starts Zotero. If library access is still loading, check Beaver’s connection and try again once it loads. The bridge waits up to ten minutes for writes and three minutes for reads. Your client may time out sooner. Check Zotero before retrying a timed-out write.

## Testing

```bash
# Check if the endpoint is alive (replace PORT)
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"initialize","id":1}'

# List available tools
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":2}'

# Semantic search
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search_by_topic","arguments":{"topic_query":"machine learning"}},"id":3}'

# Metadata search
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search_by_metadata","arguments":{"author_query":"Acemoglu"}},"id":4}'

# Read attachment
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"read_attachment","arguments":{"attachment_id":"1-ABC12345","start_page":1,"end_page":5}},"id":5}'

# Read note
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"read_note","arguments":{"note_id":"1-ABC12345","offset":1,"limit":50}},"id":6}'

# Create note
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"create_note","arguments":{"title":"Short note","content":"A claim. <citation id=\"1-ABC12345\" loc=\"page5\"/>","parent_id":"1-DEF67890"}},"id":7}'

# Get item details
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"get_item_details","arguments":{"item_ids":["1-ABC12345"],"include_attachments":true}},"id":8}'

# List collections
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"list_collections","arguments":{}},"id":9}'

# List tags
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"list_tags","arguments":{"min_item_count":3}},"id":10}'

# List items in a collection
curl -X POST http://localhost:PORT/beaver/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"list_items","arguments":{"collection":"DEF456","sort_by":"year","sort_order":"desc"}},"id":11}'
```

## Available Tools

Item and attachment IDs use portable library references (e.g. `u-ABC12345` or `g12345-ABC12345`). A bare eight-character key refers to My Library. Legacy numeric IDs such as `1-ABC12345` are also accepted.

### `search_by_topic`

Semantic (meaning-based) search across the user's Zotero library. The most important tool for research discovery.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `topic_query` | `string` | Yes | Concise topic phrase (2-8 words). Use canonical academic terms. |
| `author_filter` | `string[]` | No | Creator names (first, last, full, or institutional) (OR logic). |
| `min_year` | `integer` | No | Earliest publication year (inclusive). |
| `max_year` | `integer` | No | Latest publication year (inclusive). |
| `libraries_filter` | `string[]` | No | Library names or IDs. |
| `tags_filter` | `string[]` | No | Tags (OR logic). |
| `collections_filter` | `string[]` | No | Collection names or keys. |
| `limit` | `integer` | No | Max results per page (default 5, max 25). |
| `offset` | `integer` | No | Results to skip for pagination (default 0). |

**Response**: JSON with `has_more`, `next_offset`, and `results[]`. Each result has `item_id`, `item_type`, `title`, `authors`, `year`, `publication`, `similarity`, `abstract` (truncated ~300 chars), `tags`, and `attachments[]` (with `attachment_id`, `filename`, `page_count`, `status`).

**Underlying handler**: `handleItemSearchByTopicRequest` from `src/services/agentDataProvider/`.

---

### `search_by_metadata`

Find specific papers when you know bibliographic details (author name, title keywords, journal). At least one of `author_query`, `title_query`, or `publication_query` is required.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `author_query` | `string` | No* | Creator name tokens (first, last, full, or institutional); case-insensitive within one creator. |
| `title_query` | `string` | No* | Keyword or phrase from the title. |
| `publication_query` | `string` | No* | Journal or publication name. |
| `min_year` | `integer` | No | Earliest publication year (inclusive). |
| `max_year` | `integer` | No | Latest publication year (inclusive). |
| `libraries_filter` | `string[]` | No | Library names or IDs. |
| `tags_filter` | `string[]` | No | Tags (OR logic). |
| `collections_filter` | `string[]` | No | Collection names or keys. |
| `limit` | `integer` | No | Max results per page (default 5, max 25). |
| `offset` | `integer` | No | Results to skip for pagination (default 0). |

**Response**: JSON with `has_more`, `next_offset`, and `results[]`. Same structure as `search_by_topic` but without the `similarity` field.

**Underlying handler**: `handleItemSearchByMetadataRequest` from `src/services/agentDataProvider/`.

---

### `search_by_conditions`

Filter records with Zotero Advanced Search. Supply a nonempty `conditions` array. For example, use `[{"field":"DOI","operator":"is","value":""}]` for missing DOIs, `[{"field":"unfiled","operator":"true"}]` for unfiled items, or `[{"field":"note","operator":"contains","value":"follow up"}]` for note text. Note titles are the first line. Use `contains` or `doesNotContain` on `note`. Text matches are literal. For dates use `isBefore`, `isAfter` or `isInTheLast` with a duration like `30 days`.

Use one `join_mode` (`all` or `any`) for all conditions. The category restricts the combined result even for `any`. Use `all` for empty tag presence checks. Use `all` with unfiled, retracted or publications filters. Collection conditions take an ID and `is` or `isNot`. For child notes or attachments use `is` with `join_mode: "all"`. Saved searches are unsupported. Rejected conditions fail the request. Correct the filter before retrying. Results use the same rows, sort and offset paging as `list_items`.

### `find_in_attachments`

Pass `query` and one to five `attachment_ids`. For each file the tool returns up to `limit` keyword matches (default 5, maximum 20) ranked by BM25, or a file-specific error. Snippets center on the sentence or line with the most matching words. `truncated: true` means the snippet omits surrounding text or cuts a long sentence or line. The `loc` range covers the sentences represented in the snippet. Text files return line ranges. Use `read_attachment` to check the surrounding page or lines.

### `view_attachment`

Pass `attachment_id` to see an image file or one PDF page, including scans. For PDFs, pass inclusive `start_page` and `end_page` for up to five consecutive physical pages. Each image follows a text label in MCP content.

### `get_context`

The selection contains up to 100 accessible items. `total_selected` gives the accessible count for a nonempty selection.

Takes no arguments. If a separate reader is the frontmost Zotero window, the tool returns its attachment and one-based page when available. Otherwise it uses the most recent main window, reporting the selected items and collections or the open file, note tab or table. The view is `none` if neither window is available or the open item is inaccessible.

### `find_duplicates`

Review possible duplicates in a `library` or `collection`. Groups include members, differing fields and a recommended item to keep. No records change. Use `limit` (default 10, maximum 25), then pass `next_offset` as `offset` with the same `snapshot_id`. Restart at zero if the snapshot expires.

### `read_table`

Pass the `item_id` of a Beaver table. Use `offset` and `limit` (default 20) for rows. Answers include citations with attachment IDs and locators. Set `include_evidence` for quotes and reasoning. Tables referencing inaccessible libraries are withheld. Discover tables with `list_items(item_category="table")`. Tag counts separate `table_count` from files. Standalone attachment counts in collections exclude tables.

### `read_attachment`

Read supported attachment text from the user's Zotero library. Maximum 30 pages per request; EPUB page windows use extraction pages, not section ordinals.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `attachment_id` | `string` | Yes | Attachment ID in `<library_id>-<zotero_key>` format. |
| `start_page` | `integer` | No | Starting page number (1-indexed). Default: 1. |
| `end_page` | `integer` | No | Ending page number (inclusive). Default: last page (up to 30). |
| `max_chars` | `integer` | No | Approximate character budget, default 40,000. Returns whole pages or lines, at least one. Continue with `next_page` or `next_line`. |
| `start_line`, `end_line` | `integer` | No | Inclusive one-based plain text or Markdown lines. Use instead of pages. |
| `include_sentence_ids` | `boolean` | No | Return structured passages with extracted sentence IDs where available. |
| `include_annotation_locations` | `boolean` | No | Return structured source passages and copyable annotation locators. Default: false. |

**Response**: Text files return JSON with `content` and line numbers. With either structured option, JSON discriminated by `content_kind`: PDF uses `pages[].passages[]`, while EPUB and snapshots use `passages[]`. Otherwise, plain text with page content wrapped in `<pageN>...</pageN>` XML tags. Includes a header with attachment ID, total page count, and the page range shown.

**Underlying handler**: `handleZoteroDocumentRequest` from `src/services/agentDataProvider/`, sliced to the requested page window.

---

### `read_note`

Read a Zotero note as simplified HTML. Citation, annotation, and image nodes are represented as compact self-closing tags.

Citations Beaver wrote read back as they were written: the same attachment or annotation ID and the same locator (for example a sentence locator such as `loc="s5.6-s5.9"`), even though the note shows the cited item with a page number. Beaver keeps this in private metadata on the citation; editing the citation in Zotero's citation dialog removes it, and the citation then reads back as the item and page the note shows. A cited work that is not in the library reads back as `<citation external_id="…"/>` with a `label` (authors, year and title) and the `url` it is cited by.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `note_id` | `string` | Yes | Note ID in `<library_id>-<zotero_key>` format. Get this from `get_item_details` with `include_notes: true`, search, or `list_items` with note categories. |
| `offset` | `integer` | No | 1-indexed start line for paging through long notes. |
| `limit` | `integer` | No | Maximum number of lines to return. |

**Response**: JSON with `note_id`, `title`, `parent_item_id`, `parent_title`, `total_lines`, `lines_returned`, `has_more`, `next_offset`, `content` (simplified HTML), and `cited_items[]` with `item_id`, `item_type`, and `title`.

**Underlying handler**: `handleReadNoteRequest` from `src/services/agentDataProvider/`.

---

### `create_note`

Create a Zotero note from markdown. This is a mutating tool: it is advertised only when **Write Tools** is enabled (`extensions.zotero.beaver.mcpCreateNoteToolEnabled`, default `false`), and MCP clients should apply their own approval policy before calling it.

Citation tags use the unified format `<citation id="libraryID-zoteroKey"/>`. Use a sentence ID or range from the cited attachment, such as `loc="s5.6-s5.9"`. Add page locators with `loc`, for example `loc="page5"` or `loc="page5-page6"`. Use the 1-based page numbers from `read_attachment` `<pageN>` tags (physical page index, not printed labels). Use only IDs returned by tool results in the current session, copy citation tags and their locators verbatim from `read_note` when reusing them, omit `loc` for metadata-only citations, and do not use legacy attributes such as `item_id`, `att_id`, `page`, or `sid`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `title` | `string` | Yes | Concise note title. |
| `content` | `string` | Yes | Markdown content with `<citation>` tags. |
| `parent_id` | `string` | No | Parent item ID in `<library_id>-<zotero_key>` format. Creates a child note. |
| `library` | `string` | No | Target library name or ID. Omit to use the default user library. |
| `collection` | `string` | No | Collection name or key for standalone notes. Ignored when `parent_id` is set. |

**Response**: JSON with `note_id`, `parent_item_id`, `related_item_id`, `collection_key`, `note_content` (rendered simplified HTML), `warning`, and `citation_issues` containing `invalid_keys[]` and `errors[]`, which report non-fatal problems resolving cited items after the note is written.

Every citation is checked before the note is written. A citation that cannot be stored (an unknown, malformed or excluded item ID) returns an MCP error naming it, and no note is created. Citation tags inside code examples are not checked.

**Underlying handlers**: `validateCreateNoteAction` and `executeCreateNoteAction` from `src/services/agentDataProvider/actions/createNote.ts`.

---

### `get_item_details`

Retrieve full Zotero metadata for one or more items.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `item_ids` | `string[]` | Yes | Item IDs in `<library_id>-<zotero_key>` format. Maximum 25 items. |
| `include_attachments` | `boolean` | No | Include attachment metadata. Default: false. |
| `include_notes` | `boolean` | No | Include child notes. Default: false. |

**Response**: JSON with `items[]` (full Zotero metadata per item) and optional `not_found[]` (IDs that couldn't be found). When `include_attachments` is true, each item includes `attachments[]` with `attachment_id`, `filename`, `content_type`, `page_count`, `status`, and `status_reason` for unreadable attachments. When `include_notes` is true, each item includes `notes[]` with `item_id`, `title`, `parent_item_id`, `parent_title`, and `date_modified`.

**Underlying handler**: `handleGetMetadataRequest` from `src/services/agentDataProvider/`.

---

### `list_collections`

List collections (folders) in the user's Zotero library.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `library` | `string` | No | Library name or ID. Default: user's library. |
| `parent_collection` | `string` | No | Collection key to list subcollections within. |
| `recursive` | `boolean` | No | Include every descendant instead of direct children only. Default: false. |
| `include_item_counts` | `boolean` | No | Include item counts. Default: true. Counts are omitted when false. |
| `limit` | `integer` | No | Max results per page (default 50, max 100). |
| `offset` | `integer` | No | Results to skip for pagination (default 0). |

**Response**: JSON with `total_count`, `has_more`, `next_offset`, and `collections[]`. Each collection has `collection_key`, `name`, `item_count`, and `subcollection_count`.

**Underlying handler**: `handleListCollectionsRequest` from `src/services/agentDataProvider/`.

---

### `list_tags`

List tags in the user's Zotero library.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `library` | `string` | No | Library name or ID. Default: user's library. |
| `collection` | `string` | No | Collection key to list tags within. |
| `name_query` | `string` | No | Case-insensitive tag-name substring. |
| `tag_type` | `string` | No | `manual` (default), `automatic`, or `all`. Mixed tags count as manual. |
| `min_item_count` | `integer` | No | Minimum tagged objects (regular items, attachments, notes, and annotations). Default: 1. |
| `limit` | `integer` | No | Max results per page (default 50, max 100). |
| `offset` | `integer` | No | Results to skip for pagination (default 0). |

**Response**: JSON with `total_count`, `has_more`, `next_offset`, and `tags[]`. Each tag has `name`, `tag_type`, per-object-type counts, and optionally `color`. `manual_count` and `automatic_count` apply after `name_query` and `min_item_count`, before `tag_type` and pagination.

**Underlying handler**: `handleListTagsRequest` from `src/services/agentDataProvider/`.

---

### `list_items`

Browse items in the library, optionally filtered by collection or tag.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `library` | `string` | No | Library name or ID. Default: user's library. |
| `collection` | `string` | No | Collection name or key. |
| `tag` | `string` | No | Tag to filter by. |
| `include_attachments` | `boolean` | No | Add `attachment_ids` to regular rows. |
| `item_category` | `string` | No | Item type to return: "regular", "note", "attachment", "standalone_attachment" (attachments with no parent item, other than Beaver tables), "table", or "all"; use `find_annotations` for annotations. Default: "regular". |
| `recursive` | `boolean` | No | Include subcollection items. Default: true. |
| `sort_by` | `string` | No | Sort field: "dateAdded", "dateModified", "title", "creator", "year". Default: "dateModified". |
| `sort_order` | `string` | No | "asc" or "desc". Default: "desc". |
| `limit` | `integer` | No | Max results per page (default 20, max 100). |
| `offset` | `integer` | No | Results to skip for pagination (default 0). |

**Response**: JSON with `total_count`, `has_more`, `next_offset`, and `items[]`. Item shape depends on `item_category`: regular items have `item_id`, `item_type`, `title`, `authors`, `year`, `date_added`, `date_modified` and optionally `attachment_ids`; notes have `parent_item_id`, `parent_title`, `date_modified`; attachments have `filename`, `content_type`, `parent_item_id`, `parent_title`, `annotations_count`, `date_modified`, and file status. Tables have `item_type: "table"`, `is_table: true` and `item_id`. The `attachment` and `standalone_attachment` categories leave tables out.

**Underlying handler**: `handleListItemsRequest` from `src/services/agentDataProvider/`.

---

### `list_libraries`

Lists only libraries available to Beaver. Returns `libraries` and `total_count`;
rows include `library_ref` (`u` or `g<groupID>`), the local `library_id`, name,
read-only status, and item/note/collection/tag counts. Takes no arguments.
Use `library_ref` in the `library` argument of library-scoped tools.

### `find_annotations`

Searches annotation text and comments, with optional `tag`, `color`,
`annotation_type` (`highlight`, `underline`, `note`), `author`, `attachment_id`,
`collection`, `library`, and `modified_in_last` (e.g. `7 days`) filters.
Omit filters to browse all annotations with pagination. Filters combine with AND. `author` matches the annotation creator (for example, `Beaver`), not the paper author. `attachment_id` requires an actual file attachment ID; resolve parent items with `get_item_details(include_attachments=true)` first.
The personal library is the default. Collection searches recurse by default.

Results include annotation IDs, text, comments, source IDs, tags, and Zotero links.
`limit` defaults to 25 (maximum 50); `offset` defaults to zero. Responses include
`total_count`, `has_more`, `next_offset`, and any scan-limit note from the search.
Sort with `sort_by` (`date_modified`, `date_added`, `reading_order`) and
`sort_order` (`asc`, `desc`).

### `create_highlight_annotations` and `create_note_annotations`

Enable **Write Tools** in Beaver's advanced preferences
(`extensions.zotero.beaver.mcpCreateNoteToolEnabled`, default `false`) and refresh
the MCP client's tool list. The same setting gates `create_note`.
The tools create reader annotations on a single local PDF, EPUB, or HTML snapshot;
`create_note_annotations` creates sticky notes on the attachment.

Both accept `attachment_id`, an `items` array (1–50 entries), and optional `tags`
applied to every annotation. Each item accepts an optional `color` (one of Zotero's
eight palette names; default yellow). Highlights require `loc` or exact `text` with a location. Notes require
`comment`. Highlight comments are optional.

For a passage you just read, use `loc` alone with a single sentence ID or a range
such as `{"loc":"s5.6-s5.9"}`. Use one range per paragraph in EPUBs and snapshots.

Sentence IDs identify positions in the extracted text. Restarting Zotero clears
Beaver's record of the file version it saw. If the file was replaced and a client
has already read the replacement after restart, an old ID can point to different
text without triggering a warning. When reusing a saved ID, include the original
passage in `text` so Beaver can check the match. If the check fails or the file
version is uncertain, call `read_attachment` with `include_sentence_ids: true`,
verify the intended passage, and submit its current `loc` and exact `text`.

To supply exact geometry for PDFs, call `read_attachment` with `include_annotation_locations: true` and a
page range. Its structured `pages[].passages[]` output includes exact source
`text`, `page_locations`, and `note_position`. Copy these locations into the
creation request; do not invent coordinates. Page indices in locations are
zero-based; the read tool's page range is one-based. Highlight boxes are PDF
points in Beaver's extraction frame with an explicit `coord_origin` (`t` for
top-left, `b` for bottom-left). A highlight can span two consecutive pages and creates one annotation. Note positions use `page_index`, `x`, `y`, `side`, and `coord_origin`. Copy the passage's `page_label` too; when omitted, PDF note creation resolves it from document metadata. Physical `page` is one-based and distinct from the printed `page_label`.

For EPUBs, provide `section_href` or a one-based `section_ordinal`, plus `text` or
`anchor_id` to locate the passage. Snapshots use `text` or `anchor_id`. The same
`read_attachment` option returns these as copyable `passages` for EPUBs and
snapshots; section ordinals are separate from the read tool’s page window.

The MCP client owns approval. Beaver validates library access, editability, and
attachment availability, then executes directly. Responses include `created`
(with `annotation_id` and `zotero_uri`), `failed`, `total_created`, and
`total_failed`. Failed batches, including partial failures, set MCP `isError`;
any successful writes are still returned. Retry only failed entries to avoid
duplicates. Each result's zero-based `index` identifies the original input item.

---

## Maintaining tools

Add the schema, hints, handler and group in `src/services/localEndpoints/mcp/catalog.ts`. Keep adapters in their domain module. The instance endpoint registers the enabled subset with `MCPService`, which validates arguments before dispatch. The bridge cache comes from that same subset. Update the coverage test when adding a known agent tool.

### Argument and identity rules

All MCP calls validate types, enums, required fields, and unknown properties before executing. For example, `list_items(tags_filter=[...])` is rejected; its filter is `tag`. Omitted parameters receive documented defaults; invalid categories never fall back to regular items.

Publication-year bounds are inclusive and exclude undated items. Collection names must be unambiguous within the requested scope; ambiguity errors list accessible collection IDs and paths for retrying. Successful metadata results emit portable IDs even when requested with legacy numeric IDs.

`read_note.cited_items` describes resolved citations in the returned line slice, including directly cited attachments. Deleted, excluded, and unresolved targets are omitted.

`list_libraries.tag_count` counts distinct tag names on non-deleted objects, merging manual/automatic uses of the same name. It matches an unfiltered `list_tags(tag_type="all", min_item_count=0)` scope.
