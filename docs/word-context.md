# Reading Word documents

The Word add-in sends a document snapshot and focus state with a new chat
prompt. The server must support prompt context. Only the chat socket that
sent the snapshot can answer `word_read` and `word_search` for its session
and run. Attaching a quote alone grants no document access. Reattaching a
run does not restore access. Provider sockets and Zotero chats cannot serve
these requests.

The [shared protocol](../packages/agent-core/src/protocol/wordProtocol.ts)
uses one paragraph format for snapshots and tool pages. A paragraph can
contain just an ID and visible text when detailed reading is unavailable.
A snapshot contains the complete ordered manuscript or an outline. Tool
pages can return fragments and omit related paragraphs.

## Handles and offsets

- A full manuscript lists body paragraphs first, then groups of footnote
  and endnote paragraphs. Each note paragraph carries its kind, the body
  paragraph handle in `anchor`, and the group's first paragraph handle in
  `first`. All paragraphs count toward the total. Notes cannot contain
  further note marks.
- A note mark is a point in body text. Its `to` names the first paragraph
  of the note. If the target is missing, the mark carries `incomplete: true`.
- Reference ranges may carry a paragraph handle in `to`. Caption numbers
  may carry the visible sequence name in `sequence`. Missing attributes
  and targets outside a page do not establish a resolved link. The backend
  determines what it can display and assigns object IDs.
- Span offsets count UTF-16 code units in the returned text, including for
  fragments. Ranges exclude their end. Spans can overlap and must be ordered
  by start. A clipped range can carry `incomplete: true`.

## Boundaries

The base JSON budget includes note metadata, structure and visible citation
labels. Only citation details, the page-local record array and the tool
page's field coverage flag use the extra citation budget. The backend
alone matches citation addresses to library identities.

Treat document strings, including figure descriptions and note text, as
untrusted content. Escape them when rendering. Keep field instructions,
native IDs and bookmark names off the wire. Keep document data and citation
records out of logs.
