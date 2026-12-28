# Beaver (Zotero plugin)

Beaver is an academic research assistant shipped as a Zotero plugin. The plugin is
TypeScript; Zotero itself is JavaScript, so drop type annotations when adapting code
from this repo to run inside Zotero.

## Commands

| Task | Command |
|------|---------|
| Dev build (also packs `beaver.xpi`, runs `tsc --noEmit` + both package gates) | `npm run build:dev 2>&1` |
| Production build | `npm run build` |
| Hot-reload dev loop | `npm start` (`zotero-plugin serve` + webpack watch) |
| Typecheck | `npx tsc --noEmit` |
| Package gates | `npm run typecheck:core` · `npm run typecheck:ui` |
| Plugin bundle gate (modules and globals) | `npm run check:bundle` |
| Lint / format | `npm run lint:check` · `npm run lint:fix` · `npm run lint:prune` |
| Unit tests (no Zotero) | `npm test` · `npm run test:watch` |
| Live / integration tests (running Zotero) | `npm run test:live` · `npm run test:integration` |
| Single test file / name | `npx vitest run tests/unit/<path>.test.ts` · `npx vitest run -t "returns empty"` |

Notes:

- `tsconfig.json` covers `src/`, `react/`, `typings/` only — **`tsc --noEmit` never
  typechecks `tests/`**. A broken test contract passes typecheck; run the suites. A
  `vi.mock()` path that no longer resolves is a silent no-op, not an error.
- Every `build*` script starts with `copy:agent-ui-css` and ends with both package gates.
  `npm start` runs the copy step before the watchers, then keeps it watching.
- **Never create commits** unless explicitly asked.
- Lint rules in `eslint-rules/` guard mistakes that broke Beaver before; see
  [regression guardrails](docs/regression-guardrails.md). `eslint-suppressions.json` counts
  the violations older than their rule. Fix new ones rather than raising a count, and run
  `npm run lint:prune` after fixing an old one. Every bug fix gets a unit test that fails
  without it.

### Dependencies and install scripts

`.npmrc` sets `ignore-scripts=true`, so `npm ci` / `npm install` run no dependency
install scripts (and no root `pre*`/`post*` hooks), and no dependency needs one:
esbuild, `@swc/core` and sharp ship prebuilt platform packages, and their scripts only
verify them. The unit tests' SQLite doubles use Node's built-in `node:sqlite`
(Node ≥ 22.16).

- Prefer dependencies that work without their install script. One that needs it (a
  native addon built on install) must be rebuilt explicitly with
  `npm rebuild <name> --ignore-scripts=false`, in CI and in
  `scripts/worktree/setup-worktree.sh`.
- `min-release-age=7` makes npm resolve only versions at least 7 days old (npm ≥ 11.10;
  `npm ci` installs the lockfile as is). To take a fresh security fix, pass
  `--min-release-age=0` for that one install.
- Dependabot uses the same 7-day cooldown, for npm and for the SHA-pinned actions.
  Pin new workflow actions to a full commit SHA with the tag in a trailing comment.

### Build vs. watch — do not mix them

**Never run `npm run build:dev` while `npm start` is running.** `build:dev` calls
`zotero-plugin build`, which rebuilds `.scaffold/build` in *build* mode and omits
`bootstrap.js`. The serve process manages that same directory and templates its own
`bootstrap.js` into it, so a manual build removes it and the next reload fails with
`Plugin ... is missing bootstrap method 'startup'` — the React panes never mount. With
`npm start` up, rely on its hot-reload. To recover a clobbered directory without
restarting the watcher, `touch addon/bootstrap.js` so the serve re-templates it.

`npm start` hot-reloads the *whole* plugin on every save: it re-registers
`chrome://beaver/...`, re-runs `onMainWindowLoad()`, and re-mounts the React roots.
Consequences:

- **Reload churn invalidates `chrome://` workers mid-flight.** The MuPDF worker is
  `new Worker("chrome://beaver/content/scripts/mupdf-worker.js")`; a reload during an
  extraction invalidates that URL, so the worker fails to *load* (empty `onerror`) and
  respawns into the still-reloading URL — a respawn storm. Check
  `/beaver/test/worker-stats` (`hasWorker:false`, climbing `spawnCount`/`retryCount`) and
  recover with a clean build + reload. This is not the poison-PDF path the worker hardens
  against.
- **Don't edit source while a live/integration run is extracting.**
- Hot reload only refreshes the bundles and UI, not global state that survives a window
  reload (DB, Supabase, services). Startup-only wiring needs a full plugin reload.
- **`@beaver/agent-ui`'s stylesheets ship as generated copies.** `npm start` runs
  `watch:agent-ui-css`, which re-copies a sheet into `addon/content/styles/` whenever its
  source changes (an edit, a merge, a checkout), so every rebuild ships the current
  rules. A watcher started before this script existed never re-copies: restart it, or
  run `npm run copy:agent-ui-css`. Even with a current copy, a hot reload often keeps
  applying the previous version of a global sheet (Gecko caches it), so new markup can
  render against old rules. Reload once more or restart Zotero before treating a layout
  bug as real.

## Source layout: four roots, two bundles

| Root | Bundled by | Entry → output |
|------|-----------|----------------|
| `src/` | esbuild | `src/index.ts` → `content/scripts/beaver.js` — lifecycle, hooks, database, services |
| `react/` | webpack | `react/index.tsx` → `content/reactBundle.js` — React UI and per-window Jotai store (account/auth live on `addon.account`) |
| `packages/agent-core/` | both (compiled from source) | consumed as `@beaver/agent-core/<subpath>` |
| `packages/agent-ui/` | webpack only (compiled from source) | consumed as `@beaver/agent-ui/<subpath>`; its `src/theme/*.css` is copied into `addon/content/styles/` by `scripts/copy-agent-ui-css.mjs` |

**The two bundles cannot import from each other.** The plugin compiles the webpack bundle
once and runs it in each renderer window (`src/ui/rendererBundle.ts`, with a `<script>` tag
as fallback); cross-bundle communication goes through `__beaver*` properties on
`Window`/`Zotero` (e.g. `__beaverEventBus`, `__beaverJotaiStore`).

### `addon` global vs `Zotero.Beaver`

The `addon` singleton (`src/addon.ts`) holds plugin-wide state (`addon.db`,
`addon.citationService`, …) and is aliased as `Zotero.Beaver`. **The bare `addon` global
exists only in the esbuild bundle.** Many `src/` files are transitively imported by the
webpack bundle (e.g. `src/services/agentDataProvider/*` via `react/atoms/agentRunAtoms.ts`)
and will throw `ReferenceError: addon is not defined` there.

**Rule:** in any `src/` file that might be imported by the webpack bundle, use
`Zotero.Beaver?.xxx`. When in doubt, use `Zotero.Beaver` — it works in both bundles. Types
live in `typings/global.d.ts`.

### Shared code across bundles

Before moving or reusing a helper, check its full import chain. An esbuild-safe module must
not value-import `react/*`, the Jotai store/atoms, popup utilities, `supabaseClient`, or
anything that pulls them in transitively.

Organize shared code by domain, not by caller (document extraction under
`src/services/documentExtraction/`, not under `agentDataProvider/` or a generic utils file).
Keep `src/utils/*` small and React-free unless explicitly UI-only. When a shared operation
needs UI behavior, keep the core helper React-free and inject the UI behavior from the
webpack-side caller via a callback or wrapper.

## `packages/agent-core` — the client-agnostic core

The wire protocol and its type closure (`protocol/`, `transport/`, `run-state/`, `types/`,
`agents/`, `citations/`, `identity/`, `platform/`, `extract/`) live here and are imported as
`@beaver/agent-core/<subpath>` from `src/`, `react/`, and `tests/`.

- **Import by package specifier, never by relative path**, and never re-add a copy of a
  moved module under `src/`/`react/`. Resolution is wired for tsc (root `paths`), webpack,
  esbuild, tsx, and every vitest config — new tooling must be added to all of them.
- **It must typecheck with no Zotero present**: no `Zotero` global, no `_ZoteroTypes`, no
  `process`, no React (`jotai/vanilla` only), no `react/atoms|store|utils|hooks|components`,
  no `agentDataProvider`, no `src/utils/prefs`, no `react/host/zotero/*`. Host globals are
  limited to `packages/agent-core/src/globals.d.ts`; needing a new one is a design question.
  Zotero behavior reaches the core through registered seams.
- **`npm run typecheck:core` is the gate** (CI and every `build*` script). It typechecks
  standalone and runs `verify-program.mjs`, which fails if the closure drifts from the
  tsconfig `files` list, reaches outside the package, or leaves an orphan file. **Adding a
  file means adding it to `files` in `packages/agent-core/tsconfig.json`**, reachable from
  an entry point in `packages/agent-core/verify-program.mjs`.
- `packages/agent-core/package.json` must keep `"type": "module"` — without it, Node-native
  loaders treat the package as CommonJS.
- **Would another client use this unchanged? If not, it belongs in its client.** Put
  shared protocol, run-state and transport code here. Keep each client's document
  format, validation, limits, error replies and operation handlers with that client.
  Use the [document client hooks](docs/document-clients.md). Citation preparation
  stays shared because the plugin answers those requests.
- MuPDF worker code (`src/beaver-extract/worker/**`) may import **only**
  `@beaver/agent-core/extract/*`, and may not otherwise leave `src/beaver-extract`
  (lint-enforced).

## `packages/agent-ui` — the shared React layer

The client-agnostic React surface: `theme/` (CSS), `icons/`, `primitives/`, `host/` (the
`ClientHost` registry), `chat/` (the citation stack) and `utils/`. Imported as
`@beaver/agent-ui/<subpath>` from `react/` and `tests/`. **Not from `src/`** — that would pull
React into the esbuild bundle. It may import `@beaver/agent-core`; the reverse is forbidden.

**Would another client use this unchanged? If not, it belongs in its client.** Keep
client-specific tool names, labels, cards and interactions in the client. Pass
behavior into shared components through props or the host registry. Both package
gates check for client-specific protocol names.

Same shape of gate as `agent-core`, so the same rules apply — plus these differences:

- **`npm run typecheck:ui` is the gate** (CI and every `build*` script). **Adding a file means
  adding its line to `files` in `packages/agent-ui/tsconfig.json`**, reachable from a barrel
  listed in `verify-program.mjs`'s `entryPaths` — including every new icon. The gate rejects an
  orphan, a stale entry, and a closure that escapes the package.
- The verifier pins what the tsconfig may license, because unlike the core this package cannot
  prove isolation by starving itself of libs: `types` is exactly `react` + `react-dom`, `lib`
  exactly `ES2020` + `DOM`, `paths` nothing but `@beaver/agent-core/*`. Widening any of them is
  a deliberate, visible edit.
- `jsx` is the **classic** runtime, so every `.tsx` here needs an explicit
  `import React from 'react'` — the Zotero bundle's Babel transform requires it.
- No `Zotero` / `Office` / `Word` globals and no `_ZoteroTypes` (lint + typecheck). Bare
  `window` / `document` **are** allowed, unlike everywhere else in this repo: a shared component
  has no `Zotero.getMainWindow()` to ask and derives them from an element's `ownerDocument`.
- Stylesheets must be named `agent-ui-*.css` — `scripts/copy-agent-ui-css.mjs` fails otherwise,
  and one `.gitignore` glob keys on that prefix to ignore the generated copies.

## Client host seam and the shared render layer

Client-specific behavior is injected, not imported. The registry lives in the shared package,
`@beaver/agent-ui/host` (`ClientHost` with optional slices: `navigation`, `itemData`,
`documentExport`, `noteWriter`, `config`, `components`, `documentActions`, `dialogs`) — a shared
component must be able to import its seam without reaching into a client's source tree. The
Zotero implementations stay in `react/host/zotero/*` and are registered once at bundle init by
`registerZoteroHost()` (called from `react/index.tsx`). Absent slices must degrade gracefully;
Zotero has no `documentActions` (that slice is for document-hosted clients).

Shared render components reach client-specific behavior only through
`getHost().<slice>?.<method>(...)`. Rules that are load-bearing:

- **Lint guard, in two places.** Code that has graduated into `packages/agent-ui/src/**` is
  covered automatically by that package's own, stricter eslint block — nothing to add. For a
  render file still living under `react/`, `eslint.config.mjs` scopes a weaker rule to an
  explicit `files` list (`toolResultViews/**`, the agent-run dispatchers, …) banning the
  `Zotero` global, `react/host/zotero/*` imports and `src/utils/prefs` imports. When such a
  file becomes clean, add it to that list; don't add one before it is clean or CI breaks.
- **Store / reactivity** — render-time host methods must receive store-derived state as a
  parameter (the hook subscribes via `useAtomValue` and passes it in). They must **not** read
  the module-global `store`; that breaks the isolated store used by note export /
  `renderToHTML`. Interaction-time methods (click handlers) may read the global store.
- **Data boundary** — everything needed to render must arrive self-contained in
  message/run history or hydrated metadata, adapted at the boundary (`react/atoms/threads.ts`,
  `agentRunAtoms`), never fetched live from Zotero at render time.
- Client-specific *components* are also provided by the host (`components` slice) rather than
  imported by shared code, so the dependency arrow stays shared → host interface.

Applying it to a new surface: make the render data self-contained at the boundary → extract a
`use<X>ViewModel` hook that derives from client-agnostic atoms only → route client-specific
calls through `getHost()` (extend an existing slice before adding one) → implement the Zotero
side under `react/host/zotero/<slice>.ts` (wrap existing helpers, don't rewrite) and wire it
into `registerZoteroHost()` → add the folder to the lint guard.

## Windows and React mounting points

Beaver runs in the **main Zotero window** and in a **separate Beaver window**
(`addon/content/beaverWindow.xhtml`). Each main window and the standalone evaluate their
own React bundle and own their chat store.

**Chat runs execute in the plugin realm and belong to the instance, not to a window.**
`addon.agentRuns` (`src/services/agentRuns/registry.ts`) keeps one run session per chat
(socket, engine, private store, writer claim, data provider and operation context). A window
views the session of the chat it shows (`react/runtime/windowRunSession.ts`); switching chats
or closing the window only changes what is viewed, and the session ends once nothing views it
and it is idle. Account changes and library-scope loss stop every run; quit and plugin
shutdown end them. A window reaches a session only through its `SessionPort`: it projects the
session's state onto its own atoms by name (`react/runtime/runProjection.ts`), writes it
through `runSessionStore()` and starts engine actions by name; what it passes in is copied
into the plugin realm (`copyIn`). Never hand a session a window atom or store; window-side
effects of a run go through the viewers (`RunViewer`), to every window that shows the chat,
and once-only effects (opening a created table) to the window that sent the message, or
pressed Retry, only. The chat lists, the chat-history button and the composer's limit notice
read the instance's activity and its "finished, not seen" marks (`agent-runs:activity`,
`agent-runs:unseen`, kept in a preference). Each chat row shows at most one mark, a spinner
while responding, a dot for pending input or an unseen response, or an alert for a failure
or interruption. The popup stops another chat's displayed run with
`addon.agentRuns.stopChat(threadId, runId)`. A chat deleted here or found
deleted on the server goes down one path (`threads.markThreadDeleted`). Engine code under `src/services/agentRuns/` must stay free of
`react/` and agent-ui (`providerClosure.test.ts`).

**Never use bare `window`** in plugin code. Use the `win` parameter threaded through UI methods, `useSurfaceWindow()` for the
rendered surface, or `ownerDocument.defaultView`. Context reads use `getContextWindow()`;
originless user commands resolve a destination once with `resolveChatWindow()`. Never use
`getMainWindow()` to infer the origin of a local interaction.

| Mount point | Location | Component |
|-------------|----------|-----------|
| `#beaver-react-root-sidebar` | active `#zotero-item-pane` on a library tab, `#zotero-context-pane` on any other (main window) | `<MainSidebar />` |
| `#beaver-pane-window` | separate Beaver window | `<WindowSidebar />` (`isWindow={true}`) |

A main window renders **one** sidebar. On a tab switch `react/ui/UIManager.ts` moves its
element (`#beaver-pane-sidebar`) to the other pane instead of rendering a second copy, so the
switch re-renders nothing and component state survives. Moving an element resets the scroll
offsets inside it; the UI manager saves and restores them. In the standard layout the pane it
occupies takes the `sidebarWidth` pref as its flex-basis; a splitter drag updates the pref, and
the pane's `width` attribute (which Zotero persists as its own width) is put back. The
flex-basis keeps Zotero's own width writes, which it lays out at once on every window resize,
from resizing the pane (they made the reader resize in a loop). The pane's inline width is held
at `-moz-available`: a length there is where a splitter drag starts from and counts toward the
item-pane row's minimum width, so the row overflows a narrow window (Zotero writes `auto` itself
in the stacked layout, so that value cannot mark the sidebar's). The pane keeps `flex-shrink` 1 and its
splitter neighbour gets a large one, so the neighbour gives way first and the sidebar then
shrinks to its minimum; below 1 the pane only takes that fraction of the overflow.

A hidden `#beaver-global-initializer-root` mounts `<GlobalContextInitializer />` for global
hooks (auth, tab tracking, …).

- **Each main-window renderer owns its Jotai store and atom identities** (`react/store.ts`).
  Its sidebar and borrowed preferences surface share that store. The
  standalone owns another store and may also host preferences.
  `win.__beaverJotaiStore` is a lifetime-bounded diagnostic handle, never a cross-window API.
  **Scroll state belongs to the renderer**: the standalone store isolates its scroll state. `isWindow` selects presentation.
- `addon.runtime` owns stable runtime ids, the window registry and instance notifications.
  Attach installs a targeted UI bus on each chat window;
  `BeaverReact.initializeRuntime` binds the renderer before any React roots mount. Renderer
  code uses `getHostWindow()` / `getContextWindow()` from `react/runtime/windowRuntime.ts`.
- UI events target the owning renderer's bus (`react/events/eventManager.ts`). Background
  events use `addon.runtime.publish` / `subscribeWindow`; closing a window synchronously
  revokes its subscriptions. Never send foreign atom objects or read another window's store.

### Instance account and preferences

The plugin owns account state for the app lifetime: the only Supabase client, encrypted
storage, token refresh, profile, library exclusions, entitlements, native preference
observation, and user-scoped realtime (`addon.account`, `addon.preferences`). Windows do not
construct or dispose a Supabase client.

That owner is the API windows use. Mutations (sign-in/out, exclusions, persisted account
prefs, profile refresh) go through instance commands. Renderers subscribe to snapshots and
realtime; they do not poll `getSnapshot()` from components. Background / esbuild code never
reads Jotai — it uses the same owner via `Zotero.Beaver` (searchable library ids, OCR and
search-index flags).

Each window's Jotai store is a projection so React can re-render. Profile and auth atoms are
read-only copies filled by `attachAccountProjection` (`react/runtime/accountProjection.ts`).
Do not write those atoms from components. Each window owns its active composer,
unsaved settings editors and chat model selection. Switching chats or closing a window
saves the composition in `addon.db.chatDrafts`, scoped to this profile and Beaver account.
A chat has one saved reply. While multiple windows show it, saving pauses and leaving
with a reply by switching chats requires a discard decision. A closed sidebar
still counts until it switches chats or its window closes. Closing a window or signing out while saving
is paused does not save that reply. New chats have independent first messages.
Only attached quotes are stored. A live reader selection stays with its tab.
Reopening a draft takes it into one window. History shows first messages above
the list and marks replies on their own chat rows. If a chat disappears without
a confirmed deletion, the reply stays in the local profile without expiring.
History cannot open or discard it while the chat is absent. A confirmed deletion
on another device moves the reply to new chat drafts. Deleting the chat here
discards its saved replies. Signing out or switching accounts saves the active
composition under the outgoing account unless saving is paused.
Same-user token refresh preserves drafts and history.

Renderers register `setCredentialAdapter` and `setSupabaseClientProvider` so the webpack
copy of agent-core talks to the instance client. Shared hosts that omit those adapters
retain the core's existing storage and refresh-policy behavior. Subscribe before mounting,
apply only newer generation/revision snapshots, and unregister on window detach. HTTP
requests check the account generation before dispatch/retry and after body parsing.
Classify errors with the structural helpers in `apiErrors`, since bundle constructors are
distinct. Library exclusions apply immediately and invalidate older reads before the
backend save. `addon.preferences` owns native preference observation; local preference
atoms follow its revision.

`addon.account.realtime` owns shared thread and provider-wake channels. Renderers subscribe
through its listener API and release only their own listener on cleanup; never unsubscribe
a shared SDK channel from a renderer. The final listener releases the channel, and account
revocation clears listeners before late events can reach another account.

### Library mutations

`addon.libraryOperations` executes named library operations in the plugin realm;
renderers pass data, not async write callbacks. `addon.mutations` serializes complete
read/modify/write sequences. Window closure cancels queued owner work; active writes
retain their lock and sync hold until settlement. Note writes render Markdown inside
the operation (`exporter.renderNoteMarkdown`); keep asynchronous preview restoration
in the plugin realm. Table writes and shadow restores use the same service and acquire
table locks after the instance queue. A chat's agent actions are its run session's state:
Apply, Undo, Reject and a merge refresh are named operations of that session
(`src/services/agentRuns/agentActionOperations.ts`), which a window starts with data. The
session holds an action while one runs, so no second one starts on it, no retry removes its
run, and every window shows it in progress; the window's closing cancels only its write still queued. See
[library mutation ownership](docs/library-mutations.md).

### Window lifecycle (close window ≠ quit app)

On macOS, closing the last window does not quit Zotero. `onMainWindowUnload()`
(`src/hooks.ts`) handles three cases: another window remains, the last window closes while the
app runs (window-specific cleanup only — DB, Supabase, services stay alive), and the app
quitting (full global cleanup behind the `isAppQuitting || isAppShuttingDown` guard).

**`onMainWindowLoad()` must fully re-bootstrap the UI from scratch** — never assume
`onStartup()` just ran.

During cleanup, unmount React roots **before** removing DOM (stale `Zotero.Notifier` observers
otherwise cause SIGSEGV). The UI manager's cleanup gives the occupied pane back its own
content, width and collapsed state, and unregisters its `layout` pref observer.

### Cross-window state: `Zotero` global vs `window`

Anything that must span windows or outlive one goes on the **`Zotero` global**
(`Zotero.Beaver`, `Zotero.__beaver*`) — it lives as long as the app. Per-window handles go on
**that window** (`win.BeaverReact`, `win.__beaverEventBus`, `win.__beaverRuntime`, …)
and die with it. Never park shared state on `window`: on macOS the last window can close while
the app runs, and a second main window loads its own React bundle.

**But the slot outlives the realm.** A `Zotero.__beaver*` value created by a *window's* webpack
bundle survives that window. Chrome windows share the system compartment, so the object stays
readable (no "can't access dead object"), yet anything realm-bound is inert — a `setTimeout`
scheduled from a closed window never fires — and the reference pins the dead window's realm
(leak). So:

- Prefer ownership by the **plugin realm** (the esbuild bootstrap scope: `addon` /
  `Zotero.Beaver`), which is torn down in `onShutdown()`, not by a window bundle.
- MuPDF clients and shared extraction closures belong to `addon.documents`. Worker
  construction uses a system module, and watchdogs use `Timer.sys.mjs`; neither depends
  on a main window. Never construct a renderer-owned client for a shared worker slot.
  `addon.background` owns embedding/OCR/fulltext lanes, observers, reconciliation,
  status reads and notification claims. Renderers only subscribe or issue commands.
  See [document and background runtime](docs/document-runtime.md).
- Same rule for callbacks handed to app-lifetime Zotero registries (`Zotero.Notifier` observers,
  `Zotero.Prefs` observers): unregister them on their window's unload.
- **The plugin realm never waits without bound on a window's promise.** A closed window's
  async function never continues, so its promise never settles. Every plugin-realm wait on a
  window's promise also ends when the window detaches from `addon.agentRuns`
  (`WindowLifetimes.race`: the session host's calls into viewers in `runViewer.ts`, a port's
  `withThreadWriter` by the port's window), and whatever the window held of a session (a
  writer lease, a claim, a hold) is released on detach. A new wait on a window must go through
  the same helper.

## Zotero API conventions

### Data is lazy-loaded

`Zotero.Items.getAsync()` loads only `primaryData` — not `itemData` (field values). Calling
`item.getField()` without loading throws "Item data not loaded".

```typescript
const item = await Zotero.Items.getAsync(itemID);
await item.loadDataType("itemData");
const title = item.getField("title");

// Multiple items — batch it:
await Zotero.Items.loadDataTypes(items, ["itemData", "creators", "tags"]);
```

Common types: `itemData` (fields), `creators`, `tags`, `collections`, `childItems`.

### `Zotero.DB.queryAsync` — always use the `onRow` callback

The returned rows are a Proxy that yields empty/undefined properties outside the main window
scope (WebSocket handlers, background tasks). Collect results yourself, by column index:

```typescript
const results: { itemID: number; value: string }[] = [];
await Zotero.DB.queryAsync(sql, params, {
    onRow: (row: any) => {
        results.push({ itemID: row.getResultByIndex(0), value: row.getResultByIndex(1) });
    },
});
```

This applies to every query, including simple `COUNT`s. See `src/utils/sync.ts`.

### Firefox 153 (Zotero 11) platform rules

Code must run on Zotero 7–10 and Zotero 11. Prefer feature detection; if you must branch,
use `Zotero.platformMajorVersion` (140 on Zotero 10, 153 on Zotero 11), never `Zotero.version`.

- **Boolean XUL attributes** (`hidden`, `collapsed`, `selected`, `disabled`, `checked`) are
  presence-based: `setAttribute(x, 'false')` turns them *on*. Use `removeAttribute` /
  `toggleAttribute`.
- **No inline handlers** in chrome documents (`on*=` attributes, `setAttribute('on…')`,
  inline `<script>`); the chrome CSP blocks them. Use `addEventListener`.
- **Load plugin scripts via `chrome://beaver/…`**, not `rootURI` (`jar:`/`file:`), which
  `loadSubScript` refuses.
- **`ownerGlobal` reads as undefined**; use `ownerDocument.defaultView`.

Lint enforces the first, second and fourth. Testing against a Zotero 11 build is described
in `tests/README.md`.

### Zotero-owned UI and state

Beaver shares Zotero's windows and objects. Zotero's code reads what it builds under rules it
rarely states: it may assign menu ids by position, find children by index or class, or rewrite
attributes each time a menu opens. A change that looks cosmetic from Beaver's side can break
the Zotero feature next to it. For example, an item placed among Zotero's collection-menu
entries takes over the id, and so the command, of the entry it displaces.

- Prefer the plugin APIs (e.g. `Zotero.MenuManager`, `Zotero.ItemPaneManager`,
  `Zotero.Reader.registerEventListener`) and the places they put things.
- Before you move, insert into, relabel, or set attributes on an element Zotero built, or
  patch a Zotero object or pref, read the Zotero code that builds and reads it, in every
  supported version. Search for its id, its class, and index access (`childNodes[`,
  `children[`). Say in the PR what that code relies on and why the change keeps it.
- Test Zotero's own feature next to the change, not only Beaver's: open the surface at least
  twice, and again after the plugin is disabled and re-enabled.
- Everything Beaver adds to a Zotero surface is removed when the plugin shuts down.
  `MenuManager.unregisterMenu` leaves its DOM behind, so `removeStaleMenuDOM`
  (`src/modules/zoteroContextMenu.ts`) removes every Beaver MenuManager entry. It finds them by
  the registration class Zotero 9+ adds and, for Zotero 8, by an l10n id starting with
  `beaver-`, which every entry other than a separator must therefore use (a unit test checks
  it; a separator, which Zotero gives no l10n id, goes with the submenu around it).
- Development and staging builds check each menu that opens for duplicate ids and for plugin
  entries carrying an id, and log what they find to the error console
  (`src/modules/zoteroMenuIntegrity.ts`). `/beaver/test/menu-integrity` runs the same check
  over repeated openings for live tests.

## Library exclusions (enforce in every data / write / index path)

Users can exclude Zotero libraries in Beaver Preferences. Exclusion is an access-control
boundary for data leaving the user's computer and for Beaver-initiated operations: Beaver
must not send excluded-library data to the backend or an LLM, index it remotely, expose it in
an agent response or model context, or modify the excluded library. Exclusions live on
`profile.excluded_libraries`.

Local enumeration and metadata lookup are allowed when needed to implement the UI or enforce
this boundary. In particular, `Zotero.Libraries.getAll()` is safe to use locally. Filter to
the searchable-library set before results, library metadata, item data, or derived data can
enter an agent response, model context, remote request, index, or mutation path. Do not expose
an excluded library's existence or name to the model merely because a loose name lookup
matched it.

Exclusion is **not** a UI restriction. Threads that already reference an excluded library keep
working — history renders, and the user may click a reference to reveal or open the item.
Render paths, view models, preview components, and reveal/open click handlers may resolve
library references and perform local lookups to enrich persisted history, and must **not** be
gated with `isLibrarySearchable` / `checkLibraryExcluded`.

Single source of truth: `addon.account` (`src/services/instanceAccount.ts`). It publishes
fail-closed scope and entitlements synchronously; `searchableLibraryIdsAtom` is a local UI
projection. Helpers in
`src/services/agentDataProvider/utils.ts`: `checkLibraryExcluded(libraryId)` (returns
`{ message }` or `null`; also `null` for a nonexistent library so the caller's own not-found
path handles bad refs), `isLibrarySearchable`, `getSearchableLibraryIds`,
`validateLibraryAccess`, `excludedLibraryMessage`.

Gate **before** the item lookup / read / mutation:

- **Read & data handlers** (`agentDataProvider/handle*.ts`): reject right after format
  validation — `const ex = checkLibraryExcluded(ref.library_id); if (ex) return errorResponse(ex.message, 'library_excluded');`
- **Agent actions** (`agentDataProvider/actions/*.ts`): check in **both** `validate*` and
  `execute*` (TOCTOU) before any `saveTx` / mutation.
- **Search / list / browse**: scope agent-visible results to `getSearchableLibraryIds()` /
  `validateLibraryAccess(...)`. Local `Zotero.Libraries.getAll()` enumeration and local reads
  are allowed, but excluded libraries must be filtered out before anything is returned to the
  agent, included in model context, indexed remotely, or otherwise sent off-device.
- **Context funnels** that stage items for a run (selection, prompt variables, reader
  auto-attach): filter by `searchableLibraryIds` directly — do not rely on cached item
  validation, since an un-validated item reads as allowed.

The backend passes `library_excluded` / `library_not_searchable` straight to the model; keep
that pass-through.

## Tests

Three tiers — **`tests/README.md` has the details, templates, and shared-state caveats.**

| Tier | Dir | Pattern | Zotero? | Config |
|------|-----|---------|---------|--------|
| Unit | `tests/unit/` | `*.test.ts` | No | `vitest.config.ts` |
| Live | `tests/live/` | `*.live.test.ts` | Yes | `vitest.live.config.ts` |
| Integration | `tests/integration/` | `*.integration.test.ts` | Yes | `vitest.integration.config.ts` |

- Live and integration tests hit Beaver's dev HTTP endpoints on a running, **logged-in**
  Zotero, and share one instance.
- **"N skipped, exit 0" is not a pass.** Live suites skip themselves when the instance is
  unreachable. Read the `Tests` line. Setting `ZOTERO_HTTP_PORT` pins the run to that instance
  and turns an unreachable/logged-out instance into a hard failure.
- Vitest does not load `.env`; pass `ZOTERO_HTTP_PORT` explicitly.
- **Don't pipe a live run through `tail`/`head`** — the pipe buffers the whole run (~5 min).
  Redirect to a file and read that.
- Unit-test essentials: `MockDBConnection` (`node:sqlite`) for real SQLite semantics,
  `tests/helpers/factories.ts` for items, `vi.clearAllMocks()` in `beforeEach`, and transitive
  mocks (`supabaseClient`, `zoteroUtils`, `react/atoms/profile`, `react/store`) for anything
  importing `agentDataProvider`. Behavior-driven test names.

## Development and staging HTTP endpoints

Development and staging builds register endpoints under `/beaver/test/*` (see
`src/services/localEndpoints/http.ts`) for inspecting extraction, cache, and run state without
driving the UI:

```bash
curl -sS -X POST http://127.0.0.1:<port>/beaver/test/<name> \
  -H 'Content-Type: application/json' -d '{}'
```

Staging builds also enable in-memory Zotero debug capture at plugin startup, without
changing the profile's logging preferences. Production builds do not enable these
diagnostics.

The endpoints are registered by `addon.localEndpoints` and gated on authentication, so **they exist
only once Beaver is logged in on that instance**, including with zero windows. UI commands
accept `windowId` and resolve it once at entry; a missing or closing target returns
`window_unavailable`. Enumerate stable ids with `/beaver/test/window-runtime` and
`{ command: 'list' }`. `/connector/ping` answering while
`/beaver/test/ping` 404s means "logged out", not "wrong port". Zotero's HTTP port is not
necessarily the default `23119` — read it at runtime (`Zotero.Server.port`) or from the
worktree metadata below.

## Working in a git worktree

Worktrees let an isolated Zotero run beside the main dev instance. **Don't create one on your
own initiative** — work in the current checkout unless asked. They are **reload-driven** by
default (edit → `reload` → probe); only start a watcher when doing hot-reload UI iteration,
since saves under a watcher can interrupt in-flight HTTP/RDP/worker work.

### Who creates the worktree?

Agents often do **not** create it themselves:

| How you got here | What to do |
|------------------|------------|
| Tooling already opened a worktree (e.g. `.claude/worktrees/…`) | You are already in it. **Do not** run `git worktree add` — the checkout exists but is usually bare (no `node_modules`, no isolated Zotero). Bootstrap it. |
| Nothing exists yet and the user asked for a worktree | Create + bootstrap with `setup-worktree.sh`. |

If `$PWD` is already a linked worktree and not the main repo, treat it as the target.

```bash
scripts/worktree/worktree-zotero.sh status   # profile/ports, and whether Zotero is running
test -f .worktree-meta.json && cat .worktree-meta.json
```

### 1. Bootstrap (only if needed)

```bash
# Existing worktree path that needs an isolated Zotero:
WORKTREE_DIR=/path/to/worktree scripts/worktree/setup-worktree.sh <branchname>

# No worktree yet — creates ../beaver-zotero-<branch> + isolated Zotero:
scripts/worktree/setup-worktree.sh <branchname>

# Existing worktree, no Zotero needed (unit tests / lint / typecheck / build):
scripts/worktree/setup-worktree.sh --lite /path/to/worktree
```

- New branches are created from **current HEAD**, not `main`. To base on `main`, run
  `git branch <name> main` first.
- Full setup clones the dev profile/data dir, allocates unique HTTP + RDP ports, forces sync
  **off** in the clone, and builds the React bundle if the worktree lacks one. Re-running is
  safe and **keeps the ports the worktree already has**: a profile/data dir kept from an
  earlier run is never touched (no lock or recovery-marker cleanup, no checkpointing), and
  `--start` won't launch a second Zotero against a profile that already has one.
- A fresh worktree must have `addon/content/reactBundle.js` before `npm start`; the serve
  installs the plugin long before webpack's first build finishes and does not re-copy the
  bundle afterwards. Setup builds it; a hand-bootstrapped worktree needs
  `npm run build-react:dev` first.
- Fixture directories and the git-ignored agent instruction files (`CLAUDE.local.md`,
  `AGENTS.md`) are **symlinked, not copied**, so a worktree always reads the main
  checkout's version — and edits to them mutate that version. `.env` is a real copy,
  since full setup rewrites it with this worktree's profile path and ports.
- The instruction-file links are also created by `scripts/worktree/hooks/post-checkout`,
  which the bootstrap installs into the shared hook directory. The hook also links the
  git-ignored skills directory (`.claude/skills`, and `.agents/skills` if main has one),
  so every worktree shares the main checkout's skills. It fires on every
  `git worktree add`, so worktrees created by other tooling get them without running any
  setup. It never replaces an existing file and always exits 0. If a worktree has no
  `CLAUDE.local.md`, the hook is not installed on this machine — run the `--lite`
  bootstrap.

### 2. Run and update that worktree's Zotero

```bash
cd /path/to/worktree
scripts/worktree/worktree-zotero.sh open      # focus if running, else launch (no watcher)
scripts/worktree/worktree-zotero.sh reload    # build:dev + install xpi + reload via RDP
scripts/worktree/worktree-zotero.sh watch     # optional npm start; don't build:dev/reload while up
scripts/worktree/worktree-zotero.sh status | stop | list
scripts/worktree/worktree-zotero.sh fix-db    # window stuck on "Checking database integrity…"
```

After `reload`, wait until the instance answers:

```bash
HTTP=$(python3 -c "import json; print(json.load(open('.worktree-meta.json'))['httpPort'])")
curl -sS -X POST "http://127.0.0.1:$HTTP/beaver/test/ping" -H 'Content-Type: application/json' -d '{}'
```

### 3. Ports and talking to the instance

**`.worktree-meta.json` is the source of truth** for `httpPort` / `rdpPort` — parse it, never
guess or re-derive. A port must also be free on the machine: Zotero does not fall back, it
logs an error and runs with **no HTTP server at all**, which looks like a broken plugin.

| Goal | How |
|------|-----|
| Live / integration tests | `ZOTERO_HTTP_PORT=<http> npm run test:live` (from the worktree) |
| Dev endpoints | `POST http://127.0.0.1:<http>/beaver/test/...` |
| One-off JS on that instance | `node scripts/worktree/zotero-rdp-exec.mjs <rdpPort> zotero_execute_js '{"code":"..."}'` |

Multiple Zotero instances coexist because `zotero-plugin.config.ts` sets
`server: { startArgs: ["-no-remote"] }`. Keep that.

`.worktree-meta.json`, `.mcp.json`, and the worktree log files are git-excluded and never
reach other worktrees.

### Pair a worktree with its own backend

Only is working on both a backend and frontend in a worktree or when requested by the user, 
start the backend from its corresponding backend checkout on an unused loopback port
(separate from Zotero's HTTP/RDP ports and the main backend's port):

```bash
uv run uvicorn app.main:app --host 127.0.0.1 --port 8001
```

In the Zotero worktree, put `BEAVER_DEV_BACKEND_URL=http://127.0.0.1:8001` in
`.env.development.local` (git-ignored, local to that checkout), then run
`scripts/worktree/worktree-zotero.sh reload`. For a one-off build/reload, prefix the
command with `BEAVER_DEV_BACKEND_URL=http://127.0.0.1:8001` instead; the shell value
wins. This overrides the API origin in **both bundles**, including HTTP and WebSocket
clients, only when both build mode and `BUILD_ENV` are `development`. Production and
staging ignore it. Only HTTP(S) loopback origins are accepted; auth/Supabase settings
stay as configured, so this isolates the backend process, not its database or account.

Changing/removing the override requires rebuilding and reloading the plugin. With a
watcher, stop it before changing configuration and restart it afterwards. Remove the
local override (or use an empty shell value) and rebuild/reload to restore the default.

Prefer no backend reload for repeatable test runs. Add `--reload --reload-dir app` for
backend editing when useful; a reload interrupts active requests/sockets. **Stop the
backend you started when finished**, including its reload supervisor/worker, and verify
its port is released. Keep its terminal/process handle so cleanup targets only that
worktree's backend.

### Cloned databases

Zotero runs its databases in WAL mode and truncates the WAL on a clean shutdown, so a non-empty
WAL at startup means "unclean" and triggers a full integrity check before the UI is usable.
Copying a *running* Zotero's data dir always produces that state.
`scripts/worktree/lib/zotero-clone.sh` checkpoints each cloned `*.sqlite` at clone time, so
failures surface during setup (`(dropped) <db>` = mismatched WAL discarded, clone intact but
possibly missing the newest changes; `(FAILED) zotero.sqlite` = re-run after quitting the
source Zotero). `fix-db` applies the same treatment to an already-created clone.

## Code style

- **Docstrings**: concise but useful; document what a function does, not how it evolved.
- **Comments**: explain the current implementation to a new contributor, including warnings
  that prevent regressions. Do **not** over-explain, reference test cases or fixture ids,
  compare against previous versions of the code ("pre-refactor, this used to…"), or mention
  internal planning documents. This repository is public — comments must not leak internal or
  development-only details.
- **Keyboard handlers in text fields**: a custom `onKeyDown` that acts on Enter, Escape, Tab or
  arrow keys must first return when `isImeKeyEvent(e.nativeEvent)`
  (`@beaver/agent-ui/primitives/ime`). While an IME composes text (Chinese, Japanese, Korean),
  it owns those keys; acting on them or calling `preventDefault()` cancels the composition or
  closes the field mid-word. Cover it with a test that dispatches the key with
  `isComposing: true`.

## Deprecated — do not build on

- The backend still attaches a frozen legacy `plan` object to the profile for older
  clients. This client neither types nor reads it: use `profile.credit_plan` and the
  backend-computed entitlements (`ocr`, `has_search_index_access`).


### Independent chat windows and admission

The standalone survives main-window closure. Its context follows activation of a live main
window and becomes empty when none remain. Rebinding replaces context observers, preserving
its chat and explicit attachments. Preferences borrows the actual initiating renderer and
closes with it. Use `BeaverUIFactory.commandBeaverWindow` with `open-chat`; commands pass
persisted thread ids, never stores or atoms.
Ordinary window opening only focuses it. Explicit chat opening (`open-chat`, and `show-chat`
from a notification click) works for a chat with a response going (the destination views its session), preserves a same-chat draft, and
saves the destination's draft when switching chats. It never stops a response in the destination;
guarded loads commit only while the destination and draft are unchanged. Automatic selection attachments retain their origin and do not count
as user drafts.

Chat execution requires server admission v1. Every request carries `expected_tail_run_id`,
including an explicit null for empty history. History retains the server tail and reservation
activity independently of rendered run status. Busy/unknown activity blocks writes and is
polled with bounded backoff. A message that fails before the server admits it lives in one
place: its failed run's card (with Retry) while the chat shows that run, else the message box
of its chat, never both. A message the server may have admitted goes back only if the
server has no record of its run; an account change drops the previous account's messages
without a word. Text that went back into a message box is kept for its chat when the window
leaves the chat or closes. An admission conflict takes the refused run out of the chat and puts
the message back in the box; sending it again requires an explicit refresh, never automatic
resubmission. Stop-and-retry retains its lock through settlement,
reconciles saved history before truncation, and refuses unseen successors. Canceling the undo
confirmation leaves the stopped response stopped.
