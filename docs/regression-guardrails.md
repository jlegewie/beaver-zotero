# Regression guardrails

CI checks for mistakes that have broken Beaver before. This page says what each
one stops, how to fix a failure, and how to decide whether a new rule is worth
adding.

## What runs

| Check | Command | Stops |
|---|---|---|
| Typecheck (app and packages) | `npx tsc --noEmit`, `npm run typecheck:*` | Wrong names, shapes and imports; a tool added without an icon (`KnownToolName`) |
| Plugin bundle | `npm run check:bundle` | React or `process` in the plugin bundle, and globals its sandbox does not have |
| Production build | `build` job in `ci.yml` | A build that only fails at release time |
| Lint | `npx eslint .` | The rules below |
| Unit tests | `npm test` | Everything with behavior; every bug fix adds one |

## Lint rules

| Rule | Why |
|---|---|
| `beaver/loaded-item-data` | `Zotero.Items.getAsync()` loads primary data only. Reading a title, or storing the item for a render that will, throws for items the session has not opened |
| `beaver/sync-item-lookup` | `Zotero.Items.get()` throws for items of a library that was not opened yet |
| `beaver/base-field` | `getField('title')` is empty for a legal case, whose title is `caseName`. Fixable with `--fix` |
| `beaver/query-rows` | Rows returned by `queryAsync()` read as empty outside the main window. Use `onRow` |
| `beaver/note-schema` | The note editor upgrades a note by its schema version; without one, new HTML is treated as an old note |
| `beaver/observer-lifetime` | A Zotero observer whose id is dropped can never be removed |
| `beaver/ime-keys` | Enter and Escape belong to the input method while it composes text |
| `@typescript-eslint/no-floating-promises` | A dropped promise loses its error and its place in the order of writes |
| `@typescript-eslint/return-await` | `return promise` inside `try` skips the `catch` |
| `react-hooks/*` | Conditional hooks and stale closures |
| `no-restricted-syntax` | Raw `fileExists()`, the class `flex`, hyphenated SVG attributes, list items without a key, `[A-Za-z]` in text extraction |

The rules in `eslint-rules/` have tests in `tests/unit/lint/beaverRules.test.ts`.

## Old violations

`eslint-suppressions.json` counts the violations that are older than their rule,
per file and rule. A file may not go above its count. After you fix one, run
`npm run lint:prune` and commit the smaller count; CI fails until you do. Never
raise a count by hand. When a line is right as it is, disable the rule on that
line and say why.

## Adding a rule

A rule that fires on harmless code teaches people to ignore it. Before adding one:

1. **Replay it.** Run it on the code just before past fixes of that kind. A
   catch reports a line the fix changed and is silent after the fix.
2. **Read the catches.** A line that a fix touches often has unrelated findings,
   and so do lines changed by commits that fixed nothing. Count only a finding
   that names the mistake. `strict-boolean-expressions` and
   `prefer-nullish-coalescing` had many hits and almost no real catches;
   `switch-exhaustiveness-check` had none.
3. **Prefer the simplest form that works:** a type, then a config selector, then
   a custom rule, then a script.

Most past bugs were wrong logic, ordering or parsing, which no lint rule can see.
For those the guardrail is a unit test that fails without the fix.
