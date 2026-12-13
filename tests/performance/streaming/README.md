# Streaming replay

Use this opt-in desktop benchmark before a release or when changing chat rendering, session state or window handling. It exercises a real Zotero process with deterministic WebSocket traffic. Timing is **report-only**. A failed correctness check exits nonzero.

Run from the repository root after `npm ci`, with a graphical session and a recent Zotero executable. Set `ZOTERO_BIN` to its absolute path outside the standard macOS installation. Keep the windows visible and avoid interacting with the app during the run.

```sh
npm run bench:streaming -- --quick
npm run bench:streaming:release -- --rounds 3 --output /tmp/stream-candidate.json
```

The default is one round. Use a new output filename each time. The release command runs the production bundlers on a temporary copy of the current sources. Both bundles use an ephemeral loopback server for account, history and agent requests. Only the temporary XPI gets the startup probe. The runner creates a fresh profile and data directory with sync and the connector server disabled, then shuts down its process and removes the temporary tree. No Beaver account, model, development server or existing profile is needed. This tests the optimized client, excluding release packaging and signing.

The fixture handles Beaver traffic only. Zotero can still perform its own application update checks. The benchmark disables automatic retraction-list downloads in its temporary profile.

## Comparing builds

Run the same command and benchmark version on both revisions, on the same machine with the same Zotero version, sidebar width and display settings. Keep the two JSON reports with the local release evidence. Record any uncommitted code, background load or throttling. Compare the median and spread of each metric across like-named trials. Repeat in reverse order to investigate a difference before attributing it to a code change.

- An unreported warmup precedes the measured trials. `--quick` runs one and four list streams, then four with a second main window viewing the same reply. In ordinary trials only the last chat is visible.
- Full runs also cover 172-item lists in one and two windows, chats with no viewers, switching via history, and mixed Markdown with tables, math and synthetic citation markup. Single-window pairs alternate order between rounds. Dual-window trials run last.
- Once every writer is connected, the fixture delivers four characters per update at 150 updates/s per chat. The probe checks viewer counts, complete text, rendered content and session cleanup. Every stream must deliver all updates with at least 90% of the scheduled duration in common.

## Reading the report

The summary uses only the common text-delivery interval for responsiveness and CPU. Raw `trials` include warmup. Times are in milliseconds on the first window’s monotonic clock.

- `editP95` measures a Lexical insertion through two animation frames with verified text. `switchP95` measures a history-row click through the target prompt and rendered response plus one frame. Single-stream switches start from a blank chat. These are synthetic UI measurements and exclude physical keyboard and display latency.
- `frameP95`, `maxFrame` and `stalls` describe first-window animation-frame gaps (stalls ≥50 ms). `tickP95` is the interval between 10 ms timer callbacks. `cpuPct` uses Zotero main-process CPU time, with one core at 100%.
- `peakMiB` and `heapPeakMiB` are sampled process memory and allocated heap growth over the pre-send reading. Sampling runs every 250 ms. `afterMiB` is process growth one second after detaching the chats. `idle` is an absolute sample five seconds after closing the second window. Garbage collection, allocator reuse, the probe and Zotero itself contribute. A positive delta by itself does not establish a leak.
