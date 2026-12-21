# Library mutation ownership

`Zotero.Beaver.libraryOperations` executes named operations in the plugin realm;
renderers send data rather than async write callbacks.
`Zotero.Beaver.mutations` is the plugin-owned queue for complete library
read/modify/write operations. Chat, provider, HTTP/MCP actions, manual apply/undo,
item imports and table writes/restores enter this queue before acquiring any
resource-specific lock. Internal helpers called by an already coordinated operation
must not re-enter the queue.

An operation captures its account generation, source identity, grants and citation
context at entry. Admission rechecks that identity after waiting. Provider handlers
and their transitive imports stay React-free; UI notifications arrive through
explicit context. Note writes render their Markdown inside the operation, through the
plugin's synchronous `exporter.renderNoteMarkdown`; an edit renders only when its
Markdown fallback runs. Preview restoration promises also belong to the plugin realm.
Originless requests do not inherit a local chat's grants or citations. The provider
bundle-closure unit test enforces this boundary.

Item imports resolve an omitted target from the caller's context before admission.
An explicit unavailable, excluded or read-only library is rejected at execution;
imports never silently redirect that target to the personal library. This keeps
execution within the selected library even when access changes after validation.

Background PDF tasks publish their state through `addon.backgroundTasks`. Renderer hooks
read snapshots and subscribe to that plugin-owned source, releasing subscriptions when
unmounted. Manual imports carry the originating session and thread IDs. The plugin records
the imported item for that chat even if its window leaves. Attachment callbacks to the
window stop when it closes or the account changes.

The chat session owns external reference metadata, library lookups and their results
(`src/services/agentRuns/citationMatches.ts`). Windows submit observations and render
the projected results. A single plugin observer refreshes affected matches, including
for runs with no viewers. When an idle session ends, the instance retains only keys of
created items, explicit links and group copies until account change, deletion or shutdown.
Reopening verifies these keys against Zotero and searches again for personal matches.

Closing a window cancels that window's waiting jobs. A chat run's operations are owned
by its session (`run:<sessionId>`), not by a window: they go on when windows close, and
stop, account revocation and shutdown cancel them. When an account or library-scope
change stops a session's runs while its chat stays open, the session takes a new owner
(`run:<sessionId>:<n>`): what was queued or captured for the stopped runs stays
cancelled, and the chat's next runs write as before. An executing job retains the
queue and its sync-pause token until its actual work settles. Timeouts and cancellation
must not race a still-running save and release the lock early. Plugin disposal and a quit
close admission and await active work for a bounded time (`endRuns` in `src/hooks.ts`)
before disposing shared resources; the account is disposed only after.

A chat's agent actions belong to its run session (`src/services/agentRuns/chatAgentActions.ts`).
Apply, Undo, Reject and a merge refresh run as operations of that session
(`src/services/agentRuns/agentActionOperations.ts`): the window that starts one passes data
(the merge choices it reviewed and an item's target). Each note write reads its
citation mappings from the session. The operation writes the library and records
the result in the plugin realm. Every surface
that applies, undoes or rejects an action goes through them; the only write a window
makes is the one the older per-annotation types need from its PDF reader, which the
operation asks of the window that pressed Apply (`RunHost.writeAnnotations`) while it
holds the actions, and then records as any other. Its writes are
owned by that window, so a write still queued when the window closes is cancelled and the
action stays as it was; a write that started settles and is recorded. While an operation
runs, the session holds the action's id: another Apply, Undo or Reject, from any window,
leaves it alone, every window shows it in progress, and the session does not end before the
operation does. None starts once the instance shuts down, or while a retry of the chat commits;
a retry or edited message that would remove a run with an action in progress is refused, in
the window that pressed it, before anything changes. An operation closes a note preview
opened for one of its actions in every window that shows the chat.

A first Apply works offline. Beaver retries only its acknowledgement while the server
still considers the action undecided. Re-applying an undone, rejected or failed action
requires a current server record before writing to Zotero. Beaver tries to acknowledge
that change once. If confirmation fails, the card shows a warning and keeps Undo on
this computer across chat reloads and restarts, within the storage limits of
`unrecordedResults.ts`. Another computer may still offer Apply.

Only the original account sees a kept result. Local history stays visible when a
library is excluded. Undo checks access to the libraries it would change. Excluding
an unrelated library leaves Undo available. Restoring access never resends a re-apply.
A live server result seen in history or during Undo takes precedence. Otherwise Undo
removes the local change without updating the server. Deleting the chat drops its
kept results.

If Undo would overwrite fields the user has since edited, Beaver asks for confirmation
in the window that requested Undo. If the window has closed, Beaver preserves the edits.

`syncPause` owns independent tokens for chat runs and executing mutations. A run's
token is released once its run is no longer pending, and when its session ends; window
cleanup releases only that window's own tokens. A token whose owner has not renewed
it for five minutes lapses, a stuck write's too, so sync is never held by a bug for
longer. While any token is held, no Zotero sync starts; a sync that waited starts as
soon as the last token is released. Beaver holds sync only through
`Zotero.Sync.Runner.delayIndefinite` and never touches Zotero's auto-sync timer or
`delaySync` (`src/services/syncPause.ts` explains why).

`notePreviews` claims individual editor instances. A write awaits restoration of all
previews for its target note before reading live editor state; another editor's preview
is not implicitly replaced. New previews cannot start during a mutation. Conflicting
live editor snapshots fail explicitly instead of choosing whichever editor has focus.

Table operations acquire locks in this order: instance mutation queue, table creation
lock when needed, then the table's own lock. Recovery and shadow restoration use the
same outer queue as ordinary edits.

Run `npm test` for queue lifetime, sync ownership, preview claims, rendering-context
isolation and provider import-closure coverage. With an authenticated development
instance and two main windows, enable `BEAVER_MULTI_WINDOW_TEST=1` and run
`tests/live/multiWindowMutations.live.test.ts` using that instance's `ZOTERO_HTTP_PORT`.
The live test creates a temporary note, edits it through both renderer runtimes, undoes
an edit through the other renderer and removes its fixture.
