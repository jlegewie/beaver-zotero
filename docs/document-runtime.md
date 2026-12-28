# Document and background runtime

`addon.documents` owns shared document extraction and MuPDF client construction.
Every renderer routes whole-document requests to this instance. The two worker
slots, `hot` and `background`, use separate WASM heaps; their module workers are
constructed in a system module and have no main-window owner. Closing or focusing
a window neither replaces a worker nor unregisters a background lane.

Each worker admits one operation at a time, with at most 32 waiting operations.
Excess admission fails with `WorkerQueueFullError`. Queued cancellation removes
only that request; active cancellation and watchdog recovery use the worker's
existing termination and retry rules. Cache single-flight shares cold extraction
for matching source identities and modes. Each cache waiter has its own
cancellation signal; losing the last waiter cancels the shared operation. Request
keepalives remain owned by the request dispatcher while work waits for admission.

One plugin-owned deadline covers attachment resolution and PDF extraction.
Account or scope revocation rejects stale results; background extraction treats
that rejection as cancellation and releases the job without consuming a retry.

`addon.background` registers OCR (3 local jobs), cloud fulltext upsert, and untag
(1 job) alongside the extraction lane (1 job). The upsert lane follows the per-user
limit that `/index/requirements` advertises (4 when absent, at most 8), and keeps
up to 4 jobs running while the user is active; the other lanes take backlog work
only while the system is idle. Backend OCR waits release their local slots; when
the backend finishes, the job is claimed ahead of waiting jobs of the same
priority, so results are not held back by scans still to be uploaded. A
shared background MuPDF mutex orders OCR re-extraction and document extraction at whole-job granularity; the bounded worker queue orders
individual operations within those jobs and interactive requests. The existing
idle, sync, priority, startup-delay, busy,
preference, access and entitlement gates still apply with zero main windows.

A read that finds a scan starts OCR itself; background OCR is off. Whether
OCR may read a scan is one rule (`scanOcrEligibility`): the OCR offer on the
profile (`ocr`: its page limit, and `included` for the entitlement), the OCR
upload consent the backend stores (`ocr_consent`), and the library scope. Attachment
status reports an eligible scan as readable. The read queues (or joins) the
attachment's on-demand OCR ticket, marked `on_read`, and waits on the
attachment's completion signal (`addon.ocrCompletions`), which the dispatcher
settles when the job leaves the queue or fails transiently. The wait holds no
MuPDF worker, MuPDF lane or queue slot. With `ocr_wait: 'handoff'` the read
answers at once with `ocr_pending` and the backend waits through
`ocr_wait_request`, outside the document request and its PDF permit, then
fetches again with `ocr_wait: 'none'`. Without `ocr_wait` (older backends, table
fills) the read waits itself, up to `OCR_READ_WAIT_BUDGET_MS` and before its own
deadline. The OCR job keeps running when a wait ends.

The instance also owns metadata embedding scans and their item observer,
remote-reference sweeps, exclusion cleanup, notification claims and background
status reads. Renderers subscribe to embedding/status changes and issue explicit
rebuild commands. A rebuild restarts only embedding work, leaving the other
background lanes registered. Account generations and scope changes cancel stale work;
same-account refreshes with unchanged access do not restart lanes or indexing.
Debounced embedding events stay with the instance across generation changes;
the next generation drains them using its current searchable-library scope.
Upgrade flags are set before background initialization.

The agent's PDF requests (document reads, page images, views and searches) are
routed per request between the two workers. A request uses the hot worker when it
is idle and otherwise the background worker, if that worker is warm and no
background job is using it. When neither can take it, the request waits in a
first-in-first-out queue that the workers claim from as they free up; the first
request that finds the background worker cold starts its warm-up. Every operation
of a request stays on one worker. While interactive requests run or wait, new
background jobs are not claimed; running jobs are never interrupted. The
`pdf.backgroundOverflow` preference turns the background worker's share off.

`Start now` opens the dispatcher’s idle gate for pending work. It does not force
a library-wide source recheck or retry settled failures; those are handled by
explicit problem retries, source-change notifications, and scheduled safety checks.

Transient cloud-index failures and protocol waits remain in the durable queue
without consuming document failure attempts. Service-wide errors pause new upsert
claims briefly; document contention delays only its job. Start now and priority
promotion respect the lane cooldown, while extraction, OCR and cleanup continue.
Status counts paused jobs as waiting and labels settled activity as processing
finished. Indexing failures appear separately with a Problems action, only while
the account has search-index access. Cooldowns belong to the executor registration; delayed queue rows
survive a restart independently of that in-memory deadline.

Attachment progress belongs to `addon.background`, with current-run membership
stored in SQLite. Admission triggers record each attachment alongside its ledger
or queue write, so work that starts and finishes between status reads is counted.
Only the current run is retained. Its pending set is the union of entitled queue
work and unfinished required ledger stages, deduplicated by library and attachment
key. Extraction, OCR and search indexing settle one attachment; terminal problems
and attachments removed from scope are reported separately from success.

Discovery holds a run open across empty queue intervals. Pauses, remote waits and
renderer closure do not end it. The next admission after a settled run starts a new
run. A reopened attachment within an active run becomes pending again; its identity
is still counted once. Restarting Zotero resumes the same account's run, while an
account replacement discards its membership. Unknown authentication disables
admission and hides progress until scope is available.

The instance coalesces database and dispatcher changes into status notifications
and settles runs even with no windows open. Renderers subscribe with polling as a
fallback. Cloud coverage is refreshed separately and cannot delay local progress.

Window detach removes only renderer subscriptions. Instance shutdown closes
admission, cancels document requests and background generations, settles protected
work, stops the dispatcher and producers, and disposes workers before closing the
database. UI endpoints remain subject to their existing window/auth lifecycle.

The document worker requires Gecko module-worker and WASM support. Text/EPUB/HTML
parsing uses plugin-realm DOMParser and TextDecoder; no background operation opens
a main window to obtain a parser. Image or UI operations outside this service
must still provide their required rendering capability explicitly.

## Verification

Run the document queue, instance background/document, cross-bundle error and MuPDF
unit suites, plus the live worker, document-cache, background processing and EPUB
suites against an isolated profile.

The [system-module lifecycle harness](../tests/helpers/documentRuntime.sys.mjs)
accepts the Zotero singleton and PDF bytes. Register its directory under a temporary
`resource://` substitution, import it with `ChromeUtils.importESModule`, and call
`void run(Zotero, bytes)` from a privileged debugger. It closes both main windows,
so the harness itself must run in a system module. Inspect
`Zotero.__beaverDocumentRuntimeCheck` after the main window reopens; `finished`
must be true with no `error`. Use a text-bearing PDF and an idle isolated profile.
The check covers independent main runtimes, focus changes, first-window closure
with a pending extraction, zero-window structured extraction, a cold background
worker, idle reaping and respawn. It restores the hot worker's normal idle timeout.

Also verify real account/entitlement transitions during cloud OCR and fulltext
work, notification presentation across windows, plugin disable, and zero-window
quit on each supported Zotero release. Unit cancellation and account fixtures do
not establish those cross-version or remote-service behaviors.
