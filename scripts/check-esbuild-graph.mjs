#!/usr/bin/env node
/**
 * Guards what the esbuild bundle is allowed to pull out of `react/`.
 *
 * `src/index.ts` is bundled by esbuild into `content/scripts/beaver.js` and
 * loaded into a plain Zotero subscript scope: no `process`, no React, no Jotai
 * store. A `src/` module that imports — directly or, far more easily, through
 * three hops of "shared" helper — anything that reaches `react/store`,
 * `react/atoms/*`, `supabaseClient` or `process.env` makes that file throw
 * while it is being evaluated. The plugin then does not load *at all*:
 * `Zotero.Beaver` stays undefined, no panes mount, no `/beaver/test/*` endpoint
 * is registered.
 *
 * Nothing else catches it. `tsc --noEmit`, both package gates, every unit test
 * and `zotero-plugin build` all pass, because the import is perfectly valid
 * TypeScript and perfectly valid for the *webpack* bundle. The only signal is a
 * dead plugin at runtime. So the graph itself is asserted here, against a
 * checked-in allowlist, and any change to it has to be a deliberate edit to
 * this file.
 *
 * Run: `npm run check:bundle`.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { build, transform } from 'esbuild';
import { Linter } from 'eslint';
import { loadBuildEnvironment } from '../build-env.mjs';

const { mode, definitions } = loadBuildEnvironment();

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Every `react/` module the esbuild bundle is allowed to contain.
 *
 * These are the deliberate, esbuild-safe exceptions `src/hooks.ts` imports —
 * plain data and constant modules.
 * Adding a line here is a claim that the module and its whole import closure
 * are free of React, the Jotai store and `process`. Verify that before you
 * add one; a wrong entry here is exactly the failure this script exists for.
 */
const ALLOWED_REACT_INPUTS = [
    'react/constants/versionUpdateMessages.ts',
    'react/types/archivedActions.ts',
    'react/types/builtinActions.ts',
];

/**
 * Modules whose presence proves the React graph got in, named individually so
 * the failure message can point at the actual problem rather than at a diff of
 * a hundred file names. Kept alongside the allowlist because a future
 * allowlist edit could hide the general check while these stay damning.
 */
const FORBIDDEN_INPUTS = [
    'react/store.ts',
    'react/atoms/agentRunAtoms.ts',
    'react/atoms/profile.ts',
];

/** Legacy sync orchestration still depends on renderer state. */
const WEBPACK_ONLY_INPUTS = [
    'src/utils/sync.ts',
];

/**
 * Every global first-party code may name in the plugin realm. The bundle runs
 * in the sandbox Zotero builds in `xpcom/plugins.js`, not in a window, so a web
 * API missing from this list is a ReferenceError at runtime even though
 * TypeScript's DOM lib and Node's test runner both provide it.
 *
 * Each group says where the name comes from in every supported Zotero (7-11).
 * Before adding one, find it in that sandbox definition at the oldest supported
 * tag, or provide it in `prepareServiceRealm()` (src/runtime/realm.ts).
 */
const PLUGIN_REALM_GLOBALS = new Set([
    // Sandbox `wantGlobalProperties`.
    'atob', 'btoa', 'Blob', 'crypto', 'CSS', 'ChromeUtils', 'DOMParser', 'fetch', 'File', 'FileReader',
    'TextDecoder', 'TextEncoder', 'URL', 'URLSearchParams', 'XMLHttpRequest',
    // Assigned to the sandbox by Zotero.
    'Zotero', 'ChromeWorker', 'IOUtils', 'Localization', 'PathUtils', 'Services', 'Worker', 'XMLSerializer',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestIdleCallback', 'cancelIdleCallback',
    // Present in every system-principal sandbox.
    'Components', 'Cc', 'Ci', 'Cu', 'Cr', 'WebAssembly',
    // Installed by prepareServiceRealm() before any service is constructed.
    'WebSocket', 'AbortController', 'console',
    // Set up by bootstrap.js and src/index.ts.
    'rootURI', '_globalThis', 'addon', 'ztoolkit',
]);

/** Modules that name another realm's global on purpose: they test for it first or run only where it exists. */
const REALM_EXCEPTIONS = {
    'packages/agent-core/src/transport/apiService.ts': ['navigator'],
    'packages/agent-core/src/transport/connectionFailure.ts': ['navigator'],
    'packages/agent-core/src/transport/clients/diagnosticsService.ts': ['navigator'],
    'src/beaver-extract/FilteredParagraphPipeline.ts': ['performance'], // runs in the MuPDF worker
    'src/beaver-extract/MuPDFWorkerClient.ts': ['window'],
    'src/prosemirror/dom.ts': ['document'],
    'src/services/annotations/snapshot/vendor/readerSelectors.ts': ['navigator'],
    'src/services/busyContext.ts': ['window'],
    'src/services/threads/chatLoadError.ts': ['navigator'],
};

/** Undeclared names in each first-party module, after types are stripped and dead branches removed. */
async function undeclaredGlobals(paths, define) {
    const linter = new Linter({ configType: 'flat' });
    const config = [{
        languageOptions: { ecmaVersion: 2023, sourceType: 'module' },
        linterOptions: { noInlineConfig: true },
        rules: { 'no-undef': 'error' },
    }];
    const uses = await Promise.all(paths.map(async (path) => {
        const { code } = await transform(readFileSync(resolve(root, path), 'utf8'), {
            loader: path.endsWith('x') ? 'tsx' : 'ts', define, minifySyntax: true, target: 'firefox115',
        });
        const messages = linter.verify(code, config);
        const fatal = messages.find((message) => message.fatal);
        if (fatal) throw new Error(`check:bundle could not parse ${path}: ${fatal.message}`);
        return [...new Set(messages.map((message) => /^'(.+?)'/.exec(message.message)[1]))].map((name) => ({ path, name }));
    }));
    return uses.flat();
}

const HELP = `
What this means in practice:

  The plugin does not load. \`beaver.js\` throws while being evaluated
  (typically \`process is not defined\` or a missing React/Jotai global),
  so \`Zotero.Beaver\` is undefined, the React panes never mount and no
  /beaver/test/* endpoint is registered. Nothing else in CI catches this:
  tsc, typecheck:core, typecheck:ui, the unit tests and the build all pass.

How to fix it:

  1. Find the import chain:
       npx esbuild src/index.ts --bundle --metafile=/tmp/meta.json \\
         --outfile=/dev/null --target=firefox115
     then look up the offending file's \`imports\` in /tmp/meta.json to see
     which \`src/\` module pulled it in.
  2. Break the chain. Usually the fix is to split the react-reaching part
     out of the shared module (as \`tableItem.ts\` /
     \`tableItemIdentity.ts\` do) and have the esbuild-side caller import
     the react-free half.
     A global that does not exist in the plugin realm: use Zotero's own API,
     or provide it in prepareServiceRealm() and list it in PLUGIN_REALM_GLOBALS.
  3. Only if the new module is genuinely react-free — no React, no Jotai
     store, no \`process\`, nothing transitively reaching them — add it to
     ALLOWED_REACT_INPUTS in scripts/check-esbuild-graph.mjs.
`;

function fail(lines) {
    console.error(`\n\u2716 check:bundle — esbuild bundle checks failed.\n`);
    for (const line of lines) console.error(`  ${line}`);
    console.error(HELP);
    process.exit(1);
}

const define = {
    ...definitions,
    __env__: JSON.stringify(mode),
    'process.env.NODE_ENV': JSON.stringify(mode),
    'process.env.BUILD_ENV': JSON.stringify(process.env.BUILD_ENV ?? ''),
};

const result = await build({
    entryPoints: [resolve(root, 'src/index.ts')],
    absWorkingDir: root,
    bundle: true,
    write: false,
    metafile: true,
    minifyWhitespace: true, // Remove dependency documentation before checking executable output.
    // Mirrors the main esbuild entry in zotero-plugin.config.ts. `NODE_ENV`
    // matters: a `process.env.NODE_ENV` branch that survives undefined is the
    // very thing this checks for.
    target: 'firefox115',
    define,
    outfile: resolve(root, '.scaffold/check-bundle/beaver.js'),
    logLevel: 'error',
});

const inputs = Object.keys(result.metafile.inputs).map((p) => p.split('\\').join('/'));
const reactInputs = inputs.filter((p) => p.startsWith('react/')).sort();

const allowed = new Set(ALLOWED_REACT_INPUTS);
const added = reactInputs.filter((p) => !allowed.has(p));
const removed = ALLOWED_REACT_INPUTS.filter((p) => !reactInputs.includes(p));
const forbidden = FORBIDDEN_INPUTS.filter((p) => inputs.includes(p));

// A surviving `process.env` in the emitted bundle is the failure itself, not a
// proxy for it: `process` does not exist in the subscript scope, so evaluating
// that line throws and the plugin never starts. The `NODE_ENV` reads are
// substituted by `define` above, so anything left is a genuine escape. This is
// a raw text scan; a source string that merely *mentions* `process.env` would
// trip it, which is a fine trade for a check nothing else performs.
const bundleText = result.outputFiles?.[0]?.text ?? '';
const processEnvHits = [...bundleText.matchAll(/process\.env/g)].map((match) =>
    bundleText.slice(Math.max(0, match.index - 80), match.index + 40).replace(/\s+/g, ' ')
);

const ownInputs = inputs.filter((p) => /^(src|react|packages)\/.*\.tsx?$/.test(p));
const globalUses = await undeclaredGlobals(ownInputs, define);
const unknownGlobals = globalUses.filter(
    ({ path, name }) => !PLUGIN_REALM_GLOBALS.has(name) && !REALM_EXCEPTIONS[path]?.includes(name)
);
const staleExceptions = Object.entries(REALM_EXCEPTIONS).flatMap(([path, names]) =>
    names.filter((name) => !globalUses.some((use) => use.path === path && use.name === name)).map((name) => `${path}: ${name}`)
);

const webpackOnly = WEBPACK_ONLY_INPUTS.filter((p) => inputs.includes(p));

const problems = [];
if (webpackOnly.length) {
    problems.push('Webpack-only module(s) reached the esbuild bundle:');
    for (const p of webpackOnly) problems.push(`  - ${p}`);
    problems.push(
        '  These import the library-exclusion check and through it the whole React'
    );
    problems.push(
        '  graph, so beaver.js throws on load. Import ./tableItemIdentity instead.'
    );
    problems.push('');
}
if (unknownGlobals.length) {
    problems.push('Global(s) that do not exist in the plugin realm:');
    for (const { path, name } of unknownGlobals) problems.push(`  - ${name} in ${path}`);
    problems.push('');
}
if (staleExceptions.length) {
    problems.push('REALM_EXCEPTIONS entries no longer needed (remove them):');
    for (const entry of staleExceptions) problems.push(`  - ${entry}`);
    problems.push('');
}
if (processEnvHits.length) {
    problems.push(
        `${processEnvHits.length} \`process.env\` reference(s) survived into beaver.js:`
    );
    for (const hit of processEnvHits.slice(0, 5)) problems.push(`  … ${hit}`);
    problems.push('');
}
if (forbidden.length) {
    problems.push('The React app graph is in the esbuild bundle. Marker modules found:');
    for (const p of forbidden) problems.push(`  - ${p}`);
    problems.push('');
}
if (added.length) {
    problems.push(`${added.length} react/ module(s) entered the bundle:`);
    for (const p of added) problems.push(`  + ${p}`);
    problems.push('');
}
if (removed.length) {
    problems.push(
        `${removed.length} allowlisted react/ module(s) are no longer in the bundle ` +
            '(good news — remove them from ALLOWED_REACT_INPUTS):'
    );
    for (const p of removed) problems.push(`  - ${p}`);
}

if (problems.length) fail(problems);

console.log(
    `\u2713 check:bundle — esbuild bundle contains exactly the ${reactInputs.length} allowlisted ` +
        'react/ modules, no surviving `process.env`, no webpack-only module, and only globals the plugin realm has.'
);
