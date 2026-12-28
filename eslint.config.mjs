// @ts-check Let TS check this config file

import path from "node:path";
import { fileURLToPath } from "node:url";

import eslint from "@eslint/js";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";
import beaver from "./eslint-rules/index.mjs";

/** Resolves ambiguous project roots when nested copies (e.g. .claude/worktrees) exist. */
const tsconfigRootDir = path.dirname(fileURLToPath(import.meta.url));

/** Globals banned everywhere — use the Zotero-aware accessors instead. */
const restrictedGlobals = [
    { message: "Use the originating surface host or explicit runtime context window.", name: "window" },
    { message: "Use the rendered element ownerDocument or surface host document.", name: "document" },
    { message: "Use `Zotero.getActiveZoteroPane()` instead.", name: "ZoteroPane" },
    "Zotero_Tabs",
];

/**
 * Firefox 153 (Zotero 11) regressions that must keep working on Zotero 7-10 too.
 * Flat config replaces rule options instead of merging them, so every block
 * that sets its own `no-restricted-syntax` spreads these in as well.
 */
const firefox153SyntaxBans = [
    {
        // Before Firefox 153, ="false" meant off. Firefox 153 treats these as
        // presence-based, so ="false" turns them on.
        selector:
            "CallExpression[callee.property.name='setAttribute'][arguments.0.value=/^(hidden|collapsed|selected|disabled|checked)$/][arguments.1.value='false']",
        message: "Boolean XUL attributes are presence-based on Firefox 153: use removeAttribute() or toggleAttribute().",
    },
    {
        selector: "CallExpression[callee.property.name='setAttribute'][arguments.0.value=/^on[a-z]+$/i]",
        message: "Inline event handlers are blocked by the chrome CSP on Firefox 153: use addEventListener().",
    },
];
/**
 * `Zotero.logError` reads `this`: passed by reference (`.catch(Zotero.logError)`)
 * it throws "this.log is not a function" instead of logging.
 */
const unboundZoteroLogErrorBan = {
    selector:
        "MemberExpression[object.name='Zotero'][property.name='logError']:not(CallExpression > MemberExpression.callee, UnaryExpression[operator='typeof'] > MemberExpression, AssignmentExpression > MemberExpression.left)",
    message: "Call Zotero.logError instead of passing it: unbound, it throws. Use `(error) => Zotero.logError(error)`.",
};
/** Everything shipped in the plugin. Tests, tooling and the Node-only extraction CLI are not. */
const productFiles = ["src/**/*.{ts,tsx}", "react/**/*.{ts,tsx}", "packages/*/src/**/*.{ts,tsx}"];
const nodeOnlyFiles = ["src/beaver-extract/node/**", "src/beaver-extract/cli/**"];

/** `item.fileExists()` throws on linked-URL attachments, which have no file. */
const unsafeFileExistsBan = {
    selector: "CallExpression[callee.property.name='fileExists'][arguments.length=0]",
    message: "item.fileExists() throws on linked-URL attachments. Use safeFileExists(item) from src/utils/attachmentFiles.",
};
/** The class `flex`: in a className attribute or variable, or beside other layout classes in any string. */
const flexClass = "(^|\\s)flex(\\s|$)";
const flexInClassList = `^(?=.*${flexClass}).*(^|\\s)(flex|gap|items|justify|min-w|min-h)-`;
/** JSX that renders without an error and looks or behaves wrong. */
const jsxTraps = [
    {
        selector: [
            `:matches(JSXAttribute[name.name=/[cC]lassName$/], VariableDeclarator[id.name=/class(es|Name)?$/i]) :matches(Literal[value=/${flexClass}/], TemplateElement[value.raw=/${flexClass}/])`,
            `:matches(Literal[value=/${flexInClassList}/s], TemplateElement[value.raw=/${flexInClassList}/s])`,
        ].join(", "),
        message: "Zotero owns the class 'flex': it sets flex: 1, not display: flex, so gap, items-* and flex-col do nothing. Use 'display-flex' to lay the element out, 'flex-1' to let it grow, or neither for a plain block. They look different: check the result.",
    },
    {
        selector: "JSXAttribute[name.name=/^(stroke|fill|clip|stop|text|font|color|dominant|alignment)-/]",
        message: "React needs the camelCase SVG attribute here (strokeWidth, fillRule, clipRule).",
    },
    {
        selector:
            ":matches(CallExpression[callee.property.name='map'] > :function > JSXElement, CallExpression[callee.property.name='map'] > :function > BlockStatement > ReturnStatement > JSXElement) > JSXOpeningElement:not(:has(JSXAttribute[name.name='key'])):not(:has(JSXSpreadAttribute)), CallExpression[callee.property.name='map'] > :function > JSXFragment, CallExpression[callee.property.name='map'] > :function > BlockStatement > ReturnStatement > JSXFragment",
        message: "Give each element of a mapped list a stable key. Without one React reuses the wrong element's state when the list changes.",
    },
];
/** For every file outside the packages, which add their own bans to these. */
const baseSyntaxBans = [...firefox153SyntaxBans, unboundZoteroLogErrorBan, unsafeFileExistsBan, ...jsxTraps];
const firefox153PropertyBans = [
    {
        property: "ownerGlobal",
        message: "Firefox 153 renamed ownerGlobal (it reads as undefined): use ownerDocument.defaultView.",
    },
];

const l1CoreGlobals = [
    ...restrictedGlobals,
    {
        name: "Zotero",
        message:
            "L1 core must stay client-agnostic — Zotero specifics belong behind an adapter module, not here.",
    },
    {
        name: "process",
        message:
            "L1 core must not read build-time config — not every host has a bundler that substitutes it. Register it with setTransportConfig() (transport/config) and read it there.",
    },
];

/**
 * Import bans for the L1 core. The `react/` specifiers are matched with a
 * `**` prefix because the package always reaches the app graph through a
 * path that carries a `react/` segment.
 */
/**
 * Packages the L1 core must never import by bare name. `jotai` is allowed only
 * through `jotai/vanilla`: its default entry re-exports the React bindings, and
 * the core has to run in clients that have no React.
 */
const l1CorePackageBans = [
    {
        name: "jotai",
        message: "L1 core must import from 'jotai/vanilla', not the React-bearing default entry.",
    },
    {
        name: "react",
        message: "L1 core must not import React — it has to run in clients that have no React.",
    },
    {
        name: "react-dom",
        message: "L1 core must not import React — it has to run in clients that have no React.",
    },
];

const l1CoreImportBans = [
    {
        group: ["**/agentDataProvider*", "**/agentDataProvider/**"],
        message: "L1 core must not import the Zotero data-provider handlers (agentDataProvider).",
    },
    {
        group: [
            "**/zoteroDataProvider",
            "**/zoteroClientIdentity",
            "**/zoteroSupabaseStorage",
            "**/zoteroRuntime",
            "**/EncryptedStorage",
            "**/zoteroUtils",
            "**/zoteroInstanceWire",
            "**/busyContext",
            "**/syncPause",
            "**/libraryIdentity",
            "**/utils/prefs",
            "**/host/zotero",
            "**/host/zotero/**",
        ],
        message:
            "L1 core must not import Zotero adapter modules directly — these exist to keep this layer client-agnostic.",
    },
    {
        group: ["**/react/atoms/*", "**/react/atoms/**"],
        message: "L1 core must not import Jotai atoms (react/atoms).",
    },
    {
        group: ["jotai/react", "jotai/react/**"],
        message:
            "L1 core must import from 'jotai/vanilla' — jotai's React entries pull in React, which the core must not require.",
    },
    {
        group: ["**/react/store"],
        message: "L1 core must not import the Jotai store (react/store).",
    },
    {
        group: ["**/react/utils/*", "**/react/utils/**"],
        message: "L1 core must not import react/utils — that pulls in the app graph.",
    },
    {
        group: ["**/react/hooks/*", "**/react/hooks/**"],
        message: "L1 core must not import React hooks (react/hooks).",
    },
    {
        group: ["**/react/components/*", "**/react/components/**"],
        message: "L1 core must not import React components (react/components).",
    },
];

/**
 * The `Zotero` global ban covers value references but not `zotero-types`
 * ambient TYPE namespaces, which are equally unavailable once the L1 core is
 * typechecked outside the Zotero plugin host.
 */
const l1CoreAmbientTypeBan = [
    {
        selector: 'Identifier[name="_ZoteroTypes"]',
        message:
            "L1 core must not use ambient Zotero types — it has to typecheck without zotero-types.",
    },
];

/**
 * Globals banned in the shared React layer (`packages/agent-ui`).
 *
 * Derived from `restrictedGlobals`, minus its `window` / `document` entries.
 * Those are banned repo-wide because Zotero plugin code runs across several
 * windows and must use its originating host/context window — reasoning
 * that does not transfer here, since a shared component has no Zotero to ask.
 * The rule this package follows instead, which lint cannot express: derive the
 * window and document from an element (`ownerDocument` /
 * `ownerDocument.defaultView`) or from a prop, never from a global. A bare
 * `window` reference inside a component is a bug in a client that renders into
 * a second window — review for it.
 */
const l2UiGlobals = [
    { message: "Use `Zotero.getActiveZoteroPane()` instead.", name: "ZoteroPane" },
    "Zotero_Tabs",
    {
        name: "Zotero",
        message:
            "The shared React layer must stay client-agnostic — Zotero specifics belong behind the host registry, not here.",
    },
    {
        name: "Office",
        message:
            "The shared React layer must stay client-agnostic — Office specifics belong in the Word add-in, behind the host registry.",
    },
    {
        name: "Word",
        message:
            "The shared React layer must stay client-agnostic — Word specifics belong in the Word add-in, behind the host registry.",
    },
];

/**
 * The `Zotero` global ban above covers value references but not `zotero-types`
 * ambient TYPE namespaces, which are equally unavailable once the shared React
 * layer is typechecked outside the Zotero plugin host.
 */
const l2UiAmbientTypeBan = [
    {
        selector: 'Identifier[name="_ZoteroTypes"]',
        message:
            "The shared React layer must not use ambient Zotero types — it has to typecheck without zotero-types.",
    },
    // `no-restricted-globals` only sees a bare identifier reference, so
    // `(globalThis as unknown as { Zotero: … }).Zotero` slips past it while
    // reaching the same host surface. Screening the property name does not help —
    // a cast, a temporary or a computed key defeats any access-shape match — so
    // the identifier itself is banned. A shared component has no use for it.
    // `verify-program.mjs` rejects this too; this block is the fast local signal.
    {
        selector: 'Identifier[name="globalThis"]',
        message:
            "The shared React layer must not name `globalThis` — derive window/document from an element's ownerDocument, and reach host behavior through the host registry.",
    },
    // A `declare global` block inside the package hands it a host global while
    // every other check stays green.
    {
        selector: 'TSModuleDeclaration[global=true]',
        message:
            "The shared React layer must not declare a global — a global it declares is one the other client does not have.",
    },
];

/**
 * Import bans for the shared React layer. The `react` / `react-dom` / `jotai`
 * bans that apply to the L1 core are deliberately absent: this package is React
 * by definition. What it must not reach is either client's own graph — the
 * matched specifiers are all relative escapes out of `packages/agent-ui`, which
 * `verify-program.mjs` also rejects; this block is the fast local signal.
 */
const l2UiImportBans = [
    {
        // The registry itself lives in this package (`src/host/`), so any
        // specifier naming a `host/zotero` path from here is necessarily a
        // relative escape into the plugin's implementation of it.
        group: ["**/host/zotero", "**/host/zotero/**"],
        message:
            "The shared React layer defines the host registry; it must not import a client's implementation of it (react/host/zotero).",
    },
    {
        group: ["**/utils/prefs"],
        message:
            "The shared React layer must read config through the host registry, not Zotero prefs.",
    },
    {
        group: ["**/react/atoms/*", "**/react/atoms/**"],
        message:
            "The shared React layer must not import the Zotero plugin's Jotai atoms (react/atoms) — client-agnostic state belongs in @beaver/agent-core.",
    },
    {
        group: ["**/react/utils/*", "**/react/utils/**"],
        message:
            "The shared React layer must not import the Zotero plugin's react/utils — that pulls in the app graph.",
    },
    {
        group: ["**/src/services/*", "**/src/services/**"],
        message:
            "The shared React layer must not import the Zotero plugin's services (src/services).",
    },
];

export default tseslint.config(
    {
        ignores: [
            "build/**",
            ".scaffold/**",
            "node_modules/**",
            "scripts/",
            // Generated third-party WASM glue, checked in as-is.
            "addon/content/lib/mupdf-wasm.mjs",
            "addon/content/lib/sentencex/sentencex_wasm.js",
            "addon/content/lib/sentencex/sentencex_wasm.d.ts",
            // Generated webpack output (entry + chunks), present only after a build.
            "addon/content/*reactBundle.js",
            // Nested worktree checkouts (local dev only).
            ".claude/",
        ],
    },
    {
        extends: [eslint.configs.recommended, ...tseslint.configs.recommended],
        languageOptions: {
            parserOptions: {
                tsconfigRootDir,
            },
        },
        rules: {
            "no-restricted-globals": ["error", ...restrictedGlobals],
            "no-restricted-syntax": ["error", ...baseSyntaxBans],
            "no-restricted-properties": ["error", ...firefox153PropertyBans],

            "@typescript-eslint/ban-ts-comment": [
                "warn",
                {
                    "ts-expect-error": "allow-with-description",
                    "ts-ignore": "allow-with-description",
                    "ts-nocheck": "allow-with-description",
                    "ts-check": "allow-with-description",
                },
            ],
            "@typescript-eslint/no-unused-vars": "off",
            "@typescript-eslint/no-explicit-any": [
                "off",
                {
                    ignoreRestArgs: true,
                },
            ],
            "@typescript-eslint/no-non-null-assertion": "off",
        },
    },
    // Mistakes that have broken Beaver before. Each rule here pointed at real
    // bugs when run on the code before their fix, or found live ones. See
    // docs/regression-guardrails.md before adding one. Violations older than a
    // rule are counted in eslint-suppressions.json.
    {
        files: productFiles,
        ignores: [...nodeOnlyFiles, "**/*.d.ts"],
        languageOptions: { parserOptions: { projectService: true } },
        plugins: { beaver },
        rules: {
            "beaver/base-field": "error",
            "beaver/ime-keys": "error",
            "beaver/loaded-item-data": "error",
            "beaver/note-schema": "error",
            "beaver/observer-lifetime": "error",
            "beaver/query-rows": "error",
            "beaver/sync-item-lookup": "error",

            // A dropped promise loses its error and its place in the order of writes.
            "@typescript-eslint/no-floating-promises": "error",
            // `return promise` inside try skips the catch meant to handle it.
            "@typescript-eslint/return-await": ["error", "error-handling-correctness-only"],
        },
    },
    {
        files: ["react/**/*.{ts,tsx}", "packages/agent-ui/src/**/*.{ts,tsx}"],
        plugins: { "react-hooks": reactHooks },
        rules: {
            "react-hooks/rules-of-hooks": "error",
            "react-hooks/exhaustive-deps": "error",
        },
    },
    // Text extraction has to work in every script. [A-Za-z] made Cyrillic and
    // CJK papers look unreadable.
    {
        files: ["src/beaver-extract/**/*.ts"],
        ignores: nodeOnlyFiles,
        rules: {
            "no-restricted-syntax": [
                "error",
                ...baseSyntaxBans,
                {
                    selector: "Literal[regex.pattern=/\\[\\^?[^\\]]*(a-zA-Z|A-Za-z)/]:not([regex.pattern=/\\\\p\\{/])",
                    message: "[A-Za-z] matches only unaccented Latin letters. Use \\p{L} with the u flag, or disable this line and say why the text is always Latin.",
                },
            ],
        },
    },
    // Tests run under node with stubbed globals, so the Zotero-window bans on
    // `window`/`document` do not apply, and bare property access is a
    // legitimate way to trigger the lazy getters under test.
    {
        files: ["tests/**/*.ts"],
        rules: {
            "no-restricted-globals": "off",
            "@typescript-eslint/no-unused-expressions": "off",
        },
    },
    // Manual-test scripts execute inside Zotero's chrome context, where these
    // are real globals and running in the window is the point.
    {
        files: ["tests/manual/scripts/**/*.js"],
        languageOptions: {
            globals: {
                Zotero: "readonly",
                IOUtils: "readonly",
                window: "readonly",
                setTimeout: "readonly",
                fetch: "readonly",
            },
        },
        rules: {
            "no-restricted-globals": "off",
        },
    },
    // The MuPDF worker bundle is a separate execution context: no DOM, no
    // window, no Zotero. It must not import the BeaverExtract index barrel (re-exports
    // BeaverExtractor, MuPDFService, the logger — none of which are
    // worker-safe) or any Beaver app utilities. Worker-safe internals
    // (analyzers, mappers) are still allowed via direct subpath imports like
    // `../StyleAnalyzer`, and the extract types via
    // `@beaver/agent-core/extract/*`.
    //
    // The structured pipeline (`src/beaver-extract/pipeline/`) runs in the
    // worker too, at the same depth, so the same rules apply.
    //
    // Path math reminder — relative specifiers from a file at
    // `src/beaver-extract/worker/<file>.ts`:
    //   ../X            → src/beaver-extract/X    (package internals — OK)
    //   ../../X         → src/X                   (Beaver app dirs)
    //   ../../../X      → repo-root/X             (e.g. `react/`)
    //   ../../../../X   → one level above repo root
    // Bare `@beaver/agent-core/...` specifiers also leave the directory; only
    // its extract/* subpaths are worker-safe (enforced below).
    {
        files: ["src/beaver-extract/worker/**/*.ts", "src/beaver-extract/pipeline/**/*.ts"],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    paths: [
                        {
                            name: "../index",
                            message:
                                "Worker code must not import the PDF barrel.",
                        },
                        {
                            name: "../index.ts",
                            message:
                                "Worker code must not import the PDF barrel.",
                        },
                    ],
                    patterns: [
                        {
                            // src/utils/* — Beaver app utilities (logger, prefs, …).
                            group: ["../../utils/*"],
                            message:
                                "Worker code must not import Beaver app utilities (src/utils).",
                        },
                        {
                            // Anything reachable via `../..` leaves the
                            // package. Package internals are still allowed
                            // via `./X` and `../X`.
                            group: ["../../*", "../../**"],
                            message:
                                "Worker code must not leave src/beaver-extract. Use `./X` or `../X` for PDF-package internals only.",
                        },
                        {
                            // react/* — webpack-only bundle (DOM/Zotero APIs).
                            group: ["../../../react/*"],
                            message:
                                "Worker code must not import the webpack-only React bundle.",
                        },
                        {
                            // From agent-core, only the extract types are
                            // worker-safe; the protocol/transport layers are
                            // backend-facing app code.
                            group: [
                                "@beaver/agent-core/*",
                                "@beaver/agent-core/**",
                                "!@beaver/agent-core/extract",
                                "!@beaver/agent-core/extract/**",
                            ],
                            message:
                                "Worker code may import only @beaver/agent-core/extract/* from agent-core.",
                        },
                    ],
                },
            ],
        },
    },
    // The shared render layer must stay client-agnostic so it can be reused
    // across clients. It may use the host registry (`@beaver/agent-ui/host`) but
    // must NOT touch the `Zotero` global or import the Zotero host implementation
    // / prefs directly — those couplings go through `getHost()`.
    // See docs-zotero/client-host-architecture.md.
    {
        files: [
            // The citation stack (Citation, useCitationViewModel, CitedSourcesList)
            // graduated into packages/agent-ui and is covered by that package's own
            // block below, which is stricter.
            "react/components/agentRuns/toolResultViews/**/*.{ts,tsx}",
            // The tool-result dispatcher: renders only from hydrated view models and
            // a generic fallback (dev-mode check via getHost().config), no Zotero global.
            "react/components/agentRuns/ToolResultView.tsx",
            // Shared agent-run dispatchers + the request-side action fallback.
            "react/components/agentRuns/ModelResponseView.tsx",
            "react/components/agentRuns/AgentRunView.tsx",
            "react/components/agentRuns/RunResolutionNotices.tsx",
            "react/components/agentRuns/RunContinueDisplay.tsx",
            "react/components/agentRuns/GenericAgentActionView.tsx",
            "react/components/agentRuns/AgentRunFooter.tsx",
            "react/components/agentRuns/UserRequestView.tsx",
            "react/components/agentRuns/requestChips/**/*.{ts,tsx}",
            "react/components/messages/NoteDisplay.tsx",
            // The markdown body renderer and the pure item-link grammar it
            // uses: links are followed through getHost().navigation.
            "react/components/messages/MarkdownRenderer.tsx",
            "react/utils/itemLinks.ts",
            // ToolCallPartView resolves request-side display names through
            // getHost(), not the Zotero global. The label layer it calls lives in
            // the core and is covered by the stricter block below.
            "react/components/agentRuns/ToolCallPartView.tsx",
            // The table write card: opens tables through getHost().navigation.
            "react/components/agentRuns/TableToolCallView.tsx",
            // Column type tags, option chips and source icons, shared by the
            // table card and the table tool card body.
            "react/components/tables/columnTypes.tsx",
            "react/components/tables/sourceKinds.ts",
            // Request-side label name resolution (extracted from ToolCallPartView):
            // goes through getHost().itemData, never the Zotero global.
            "react/utils/toolCallLabelEnrich.ts",
            // Pure thread-list helpers incl. the instance-mismatch check —
            // identities are passed in, never read from the Zotero global.
            "react/utils/threadMatches.ts",
        ],
        rules: {
            "no-restricted-globals": [
                "error",
                ...restrictedGlobals,
                {
                    name: "Zotero",
                    message:
                        "The citation render layer must stay client-agnostic — use getHost() (@beaver/agent-ui/host) for Zotero-specific behavior.",
                },
            ],
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: ["**/host/zotero/*", "**/host/zotero"],
                            message:
                                "Render layer must use the host registry (@beaver/agent-ui/host), not the Zotero implementation (react/host/zotero).",
                        },
                        {
                            group: ["**/utils/prefs"],
                            message:
                                "Render layer must read config via getHost().config, not Zotero prefs.",
                        },
                    ],
                },
            ],
        },
    },
    // The stored-table subsystem is compiled into BOTH bundles, so it obeys the
    // esbuild bundle's rules: no React, no Jotai store, no `process`. Reaching
    // any of those from here does not fail a build or a typecheck — the plugin
    // simply throws `process is not defined` while loading `beaver.js` and does
    // not start at all, with `Zotero.Beaver` undefined and no endpoints
    // registered. See CLAUDE.md, "Shared code across bundles".
    //
    // This is not a blanket rule for `src/`: `hooks.ts` imports `react/eventBus`
    // and `react/ui/UIManager` deliberately, and those are esbuild-safe.
    {
        files: [
            "src/services/artifacts/**/*.ts",
            "src/ui/openTable.ts",
            "src/ui/tableTab.ts",
            "src/ui/tableTabTypes.ts",
            "src/ui/tableTabProbe.ts",
        ],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: ["**/react/*", "**/react/**"],
                            message:
                                "The stored-table subsystem is reachable from the esbuild bundle, where React, the Jotai store and `process` do not exist. A direct react/ import makes beaver.js throw on load and the plugin never starts.",
                        },
                        {
                            group: ["**/store", "**/react/store"],
                            message:
                                "The stored-table subsystem is reachable from the esbuild bundle, which has no Jotai store — that global lives on the webpack side (Zotero.__beaverJotaiStore).",
                        },
                    ],
                },
            ],
        },
    },
    // The half of that subsystem `src/hooks.ts` actually pulls in has a second
    // constraint the pattern above cannot express: an import that *reaches*
    // `react/` transitively is just as fatal as a direct one, and it is how this
    // broke the first time — `tableItem.ts` imports `checkLibraryExcluded`, and
    // `agentDataProvider/utils` imports the Jotai store, the profile atoms and
    // the popup helpers, i.e. effectively the whole app graph.
    //
    // `tableItem.ts` is deliberately absent from this list: it owns creation and
    // may keep that import, because only the webpack side and the store call it.
    // Anything esbuild-side wanting identification or reading imports
    // `tableItemIdentity.ts` instead.
    {
        files: [
            "src/services/artifacts/tableItemIdentity.ts",
            "src/services/artifacts/tableDocument.ts",
            // The recovery shadow: `tablesApiHost.ts` publishes its inspection
            // from the esbuild bundle, so it has to be esbuild-safe too.
            "src/services/artifacts/recoveryShadow.ts",
            "src/services/artifacts/view/**/*.ts",
            "src/ui/openTable.ts",
            "src/ui/tableTab.ts",
            "src/ui/tableTabTypes.ts",
            "src/ui/tableTabProbe.ts",
        ],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: ["**/react/*", "**/react/**"],
                            message:
                                "This module is compiled into the esbuild bundle, where React, the Jotai store and `process` do not exist.",
                        },
                        {
                            group: [
                                "**/agentDataProvider",
                                "**/agentDataProvider/**",
                            ],
                            message:
                                "agentDataProvider reaches react/store and react/atoms/profile, so importing it here drags the whole React graph into the esbuild bundle and the plugin fails to load. Library exclusion gates writes and indexing — identification and reading are not gated, so this module does not need it.",
                        },
                        {
                            group: ["**/tableItem", "**/tableStore"],
                            message:
                                "tableItem.ts and tableStore.ts import the library-exclusion check and through it the React graph. Import ./tableItemIdentity for identification, paths, addressing and reading — it owns readTable(), which tableStore re-exports.",
                        },
                    ],
                },
            ],
        },
    },
    // The stored-table surfaces are compiled into the esbuild bundle by
    // `src/hooks.ts`. Importing one from the webpack bundle does not fail
    // anything; it silently creates a SECOND copy of whatever state it keeps.
    // The esbuild copy does the real work while the webpack copy stays empty,
    // so a dev endpoint reports no tabs that are demonstrably open, and a
    // listener registered through the webpack copy is invisible to the cleanup
    // `hooks.ts` runs — leaking the window realm it closes over.
    //
    // `openTable.ts` keeps no state of its own and is listed for the other half
    // of the rule: `Zotero.__beaverTables` is the single seam every caller of a
    // table surface goes through, so a torn-down bundle reports "not up"
    // instead of running a dead realm's closure.
    //
    // Reach them through `Zotero.__beaverTables` instead: see
    // `src/services/artifacts/tablesApi.ts`. Stateless helpers are fine and stay
    // importable (`tableLinks.ts`, `tableDocument.ts`, `tableItemIdentity.ts`).
    {
        files: [
            "react/**/*.ts",
            "react/**/*.tsx",
            // The webpack-only half of the subsystem, which reaches the React
            // graph through the library-exclusion check and so can never be in
            // the esbuild bundle either.
            "src/services/artifacts/tableItem.ts",
            "src/services/artifacts/tableStore.ts",
        ],
        rules: {
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            group: [
                                "**/ui/openTable",
                                "**/ui/tableTab",
                                "**/ui/tableTabProbe",
                                "**/artifacts/view/readerTableView",
                                "**/artifacts/tablesApiHost",
                            ],
                            allowTypeImports: true,
                            message:
                                "This module owns stored-table runtime state and is compiled into the esbuild bundle. Importing it here creates a second, permanently empty copy of that state (empty registries, leaked listeners). Use `getTablesApi()` from src/services/artifacts/tablesApi.ts; import stateless helpers from artifacts/view/tableLinks.ts instead.",
                        },
                    ],
                },
            ],
        },
    },
    // The L1 core (wire protocol, transport, backend clients) stays free of the
    // Zotero global and the React/Jotai app graph, so it can be consumed by a
    // non-Zotero client. Zotero behavior reaches it through the injectable
    // adapter modules rather than a direct import. See
    // docs-zotero/client-decoupling-plan.md.
    //
    // The core lives in packages/agent-core/src, so one path covers it.
    {
        files: ["packages/agent-core/src/**/*.ts"],
        rules: {
            "no-restricted-globals": ["error", ...l1CoreGlobals],
            "no-restricted-imports": [
                "error",
                { paths: l1CorePackageBans, patterns: l1CoreImportBans },
            ],
            "no-restricted-syntax": ["error", ...l1CoreAmbientTypeBan, ...firefox153SyntaxBans],
        },
    },
    // The export pipeline (source building, parsing, citation data, writers)
    // is client-agnostic like the core: no Zotero, no React, no app graph, and
    // no agent-ui. Zotero specifics (citation lookup and formatting, files) are
    // implemented by the host in src/services/export. `npm run typecheck:export`
    // is the stronger gate; this block covers every file as you write it.
    {
        files: ["packages/agent-export/src/**/*.ts"],
        rules: {
            "no-restricted-globals": ["error", ...l1CoreGlobals],
            "no-restricted-imports": [
                "error",
                {
                    paths: l1CorePackageBans,
                    patterns: [
                        ...l1CoreImportBans,
                        {
                            group: ["@beaver/agent-ui", "@beaver/agent-ui/**"],
                            message: "The export pipeline must not import the shared React layer.",
                        },
                    ],
                },
            ],
            "no-restricted-syntax": ["error", ...l1CoreAmbientTypeBan, ...firefox153SyntaxBans],
        },
    },
    // The shared React layer (theme, icons, primitives, render components) is
    // consumed by the Zotero plugin and the Word add-in from the same source, so
    // it must not name either host. Client behavior reaches it through the host
    // registry or a prop. `npm run typecheck:ui` is the stronger gate — it
    // typechecks the package standalone with no Zotero and no Office types and
    // verifies its whole import closure stays inside the package — but it only
    // sees files in the tsconfig `files` list; this block covers every file in
    // the package as you write it. See docs-zotero/client-host-architecture.md.
    {
        files: ["packages/agent-ui/src/**/*.{ts,tsx}"],
        rules: {
            "no-restricted-globals": ["error", ...l2UiGlobals],
            "no-restricted-imports": ["error", { patterns: l2UiImportBans }],
            "no-restricted-syntax": ["error", ...l2UiAmbientTypeBan, ...firefox153SyntaxBans, ...jsxTraps],
        },
    },
);
