# Thread state across windows

The plugin instance owns `threads` (metadata and query cache) and `presence`
(active writers, deleted chats, and history invalidation). Each renderer subscribes
before mounting and projects plain snapshots into its own atom graph. Drafts and
attachments stay local to that renderer.

Runs execute in the plugin realm, in run sessions `addon.agentRuns` keeps, one per
chat that a window shows or that has a run going. A session holds the chat's run
history, streamed parts, cards, agent actions and transport in a private store. Each window views
the session of the chat it shows and projects that state onto its own atoms,
applying streamed text once per animation frame; several windows can view one
session. What a window passes in (a message it assembled, a command) is copied
into the session, which owns the run.

Switching chats, or closing a window, only changes what is viewed: a run goes on
in its session, with or without a window, and the session leaves the registry once
nothing views it and it is idle. A session also waits on the table fills its runs
start and resumes the run when one ends. At most four chats work at once: a chat
waiting on the user (a card, live or parked) or on a fill does not count, and an
answer or a fill's result always continues its run. Only starting a new response
(a send, retry, edit or continuation) is refused at the limit,
and a refused send keeps the draft.

Activity does not move a chat out of its usual place in the list. Each row
shows at most one mark. A chat waiting for input, live or parked, gets an
attention dot. A responding chat gets a spinner. Stop is available in the
chat and on live cards in the closed-sidebar popup.
If a response ends while no window shows the chat, its row shows a dot for a
new response or an alert for a failure or interruption until the chat is
opened. The row tooltip and accessible label describe the mark. The lists
and history button follow session activity (`agent-runs:activity`) and unseen
responses (`agent-runs:unseen`, kept in a preference per account).

The account changing, or a library leaving the searchable scope, stops every
session's run; the cause stays on the session until it works again, so a session
that settles late is told apart: nothing of a previous account's chats is listed,
counted or marked, and a run a scope change stopped while it waited only on cards
parks on the server and is listed as needing input. Quitting Zotero or disabling
or updating Beaver parks runs that wait only on cards a person can answer later
(not a credit confirmation) and closes the others, recording them as
interrupted; the chats the closing windows showed are not marked unseen, and a
chat whose run or fill was cut off with no window showing it is marked
"Response interrupted". One routine does it for every entry point
(`endRuns` in `src/hooks.ts`): the sockets close at once (with 1000, so the
server ends each run while the network is up), except the socket of a run
whose library write is executing, which closes once that write settled; each
chat's record and mark are decided as its socket closes. That wait is bounded
(8 s), and at a quit an AsyncShutdown blocker holds Zotero's quit for it
(Zotero closes its own database only after the plugins' APP_SHUTDOWN, which
waits for it too); the account is disposed only afterwards. A write result the server did not
acknowledge is kept by the instance and stored in a preference, bounded and
per account, and sent after the next start once that account is signed in.

The repository retains normalized entities, scoped query identities, pagination,
pin reconciliation and error backoff. Reads share in-flight requests; metadata
mutations execute in order in the plugin realm. Account generations reject old
responses, per-entity revisions protect newer mutations, and deletion tombstones
prevent late fetches from recreating deleted entries. Network continuations
belong to the instance, so closing their original caller cannot strand them.
Subscriber snapshots do not expose mutable cache objects.

There is no server push for thread metadata. Every window mutates through the
repository, so a rename, pin, or deletion in one window reaches the others
synchronously. Changes made on another device surface through the view TTL, and
a deletion through a 404 (a stale fetch, or the metadata check of a chat whose
history came back empty, which the history request returns for a chat the server
no longer has). A chat deleted here and one found deleted go down one path
(`markThreadDeleted`): the chat leaves every list, every viewer blocks further
operations on it, the run registry drops what it kept of it (its session's work,
fill wait, kept message, card records, unrecorded write results and unseen mark),
and every window that shows it opens a new chat.

A window that could not load a chat's history shows the failure in its place,
with Try again, rather than an empty chat a message could continue.

A writer claim contains an account generation, its owner (the run session that
holds it), thread identity and unique token. A session's claim ends with the
session, not with a window. Send (including slash-command preparation),
continuation, retry and regeneration claim before work begins. Deletion reserves
the chat in the instance instead: from then on no session claims it, the
deletion goes on when the window that asked for it closes, and it waits for a
stopped response, or a retry committing, to give up its claim. New chats use
provisional identities and bind to server thread ids without sharing a draft.
Claims cover preparation, connection, streaming, user-input waits, automatic
replacement and finalization. Socket callbacks are also bound to a connection
epoch; a stale completion cannot mutate or release a successor. Closing a
renderer revokes its subscriptions and removes its viewer record; its sessions go
on.

Every window that shows a chat shows its one session, so any of them can stop
the run or answer its cards; a card answered in one window is gone in the others.
An action applied, undone or rejected in one window shows so in all of them, and
a load of the chat keeps the session's copy of an action changed after its read
began, or still on its way to the server.
A chat whose history changed in this instance outside the session shown (a
deletion, say) must be refreshed before another send. Refreshing reads persisted
history without clearing the composer or attachments; an invalidation arriving
during the refresh requires another refresh. Deletion immediately blocks further
operations in every viewer.

Interrupted runs are retained in a bounded, account-scoped preference list,
keyed by thread/run; when it is full, presented records go before any record
still waiting. Synchronous consumption assigns an offer to one surface;
presented records suppress duplicate offers. A window takes no record while the
instance shuts down: it is closing and would show nothing. The list accepts older single-record
preferences. Reopening loads saved history; continuation is offered only when
supported by that history.

Local claims are not a backend concurrency guarantee. A closed socket may still
have terminal persistence in flight. Another device's run shows as busy through
server admission only.
