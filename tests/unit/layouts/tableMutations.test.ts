/**
 * The mutation vocabulary, checked against the shared fixture corpus.
 *
 * The corpus is the point: a second implementation of these semantics (the
 * backend, in Python) has to agree with this one, and the only thing that can
 * hold two implementations to the same rules is a language-neutral set of
 * before / mutations / after triples. So this file is mostly a runner over
 * `tests/fixtures/artifacts/table-*` — a new `.json` there is picked up with no
 * change here — plus the few checks a fixture cannot express, above all that
 * the input spec comes back untouched.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import type {
    CellValue,
    Column,
    TableSpec,
} from "@beaver/agent-core/layouts/table";
import {
    addColumnBlockedReason,
    applyMutations,
    carryColumnRevisions,
    summarize,
    type ApplyErrorCode,
    type SkippedCell,
    type TableMutation,
    type TableSummary,
} from "@beaver/agent-core/layouts/tableMutations";
import {
    isStale,
    questionHash,
    staleReason,
} from "@beaver/agent-core/layouts/table";

interface MutationFixture {
    name: string;
    before: TableSpec;
    mutations: TableMutation[];
    after?: TableSpec;
    skipped?: SkippedCell[];
    error?: { code: ApplyErrorCode };
    /** `edit` applies as the provider's `edit`; absent, a guarded `write`. */
    operation?: "write" | "edit";
}

interface SummaryFixture {
    name: string;
    spec: TableSpec;
    summary: TableSummary;
}

/** `stale` lists every `[row, column]` cell {@link isStale} reports, in table order. */
interface StalenessFixture {
    name: string;
    spec: TableSpec;
    stale: [string, string][];
}

const fixturesDir = fileURLToPath(
    new URL("../../fixtures/artifacts/", import.meta.url),
);

function loadFixtures<T>(directory: string): { file: string; fixture: T }[] {
    const dir = path.join(fixturesDir, directory);
    return readdirSync(dir)
        .filter((file) => file.endsWith(".json"))
        .sort()
        .map((file) => ({
            file,
            fixture: JSON.parse(
                readFileSync(path.join(dir, file), "utf8"),
            ) as T,
        }));
}

/**
 * Cells whose select label is not one of their column's options — the state
 * add-only options (D27) exist to make unreachable. Named so a failure says
 * which cell and which label broke it.
 */
function unknownSelectLabels(spec: TableSpec): string[] {
    const columns = new Map(spec.columns.map((column) => [column.id, column]));
    const unknown: string[] = [];
    for (const row of spec.rows) {
        for (const [columnId, cell] of Object.entries(row.cells)) {
            const value = cell.value;
            if (value?.kind !== "select") continue;
            const options = columns.get(columnId)?.options ?? [];
            if (!options.some((option) => option.label === value.label))
                unknown.push(`${row.id}/${columnId}: "${value.label}"`);
        }
    }
    return unknown;
}

/**
 * The spec without the column revisions `expected` does not state. The
 * backend's engine, which runs the same corpus, keeps a column's `revision`
 * but does not count it; so a shared case is compared without the revisions
 * it does not name, and the revision rules are tested on their own below.
 */
function withoutUnstatedRevisions(spec: TableSpec, expected: TableSpec): TableSpec {
    const stated = new Set(
        expected.columns
            .filter((column) => column.revision !== undefined)
            .map((column) => column.id),
    );
    return {
        ...spec,
        columns: spec.columns.map((column) => {
            if (column.revision === undefined || stated.has(column.id)) return column;
            const { revision: _revision, ...rest } = column;
            return rest;
        }),
    };
}

/** Freezes an object graph, so any write into it throws under ES module strict mode. */
function deepFreeze<T>(value: T): T {
    if (value === null || typeof value !== "object") return value;
    Object.freeze(value);
    for (const nested of Object.values(value)) deepFreeze(nested);
    return value;
}

const mutationFixtures = loadFixtures<MutationFixture>("table-mutations");
const summaryFixtures = loadFixtures<SummaryFixture>("table-summaries");
const stalenessFixtures = loadFixtures<StalenessFixture>("table-staleness");

describe("the table-mutation fixture corpus", () => {
    // A glob that matched nothing would otherwise make this whole file pass by
    // running no cases at all.
    it("is not empty", () => {
        expect(mutationFixtures.length).toBeGreaterThan(0);
    });

    for (const { file, fixture } of mutationFixtures) {
        it(`${file}: ${fixture.name}`, () => {
            expect(
                fixture.after !== undefined || fixture.error !== undefined,
                `${file} declares neither an "after" spec nor an expected "error"`,
            ).toBe(true);

            // A corpus that started from a broken spec could not prove the
            // invariant below survives a mutation.
            expect(
                unknownSelectLabels(fixture.before),
                `${file} starts from cells whose select label is not among their column's options`,
            ).toEqual([]);

            const before = structuredClone(fixture.before);
            const result = applyMutations(fixture.before, fixture.mutations, {
                skipMissing: fixture.operation === "edit",
            });

            if (fixture.error) {
                if (result.ok) {
                    throw new Error(
                        `${file} expected error ${fixture.error.code}, but the mutations applied`,
                    );
                }
                expect(result.error.code).toBe(fixture.error.code);
                // The message is what a caller shows, so it has to name what
                // was wrong rather than be empty.
                expect(result.error.message.length).toBeGreaterThan(0);
            } else {
                if (!result.ok) {
                    throw new Error(`${file} failed: ${result.error.message}`);
                }
                expect(
                    withoutUnstatedRevisions(result.spec, fixture.after!),
                ).toEqual(fixture.after);
                expect(result.skipped).toEqual(fixture.skipped ?? []);
                // The invariant add-only options buy: no mutation can leave a
                // cell holding a label its column does not offer, so a renderer
                // never has to decide what a colourless, unfilterable category
                // looks like.
                expect(unknownSelectLabels(result.spec)).toEqual([]);
            }

            // Every case doubles as a purity check: a rejected list must leave
            // the table exactly as it was, and an applied one must not have
            // edited the caller's spec on the way to producing a new one.
            expect(fixture.before).toEqual(before);
        });
    }
});

describe("the table-summary fixture corpus", () => {
    it("is not empty", () => {
        expect(summaryFixtures.length).toBeGreaterThan(0);
    });

    for (const { file, fixture } of summaryFixtures) {
        it(`${file}: ${fixture.name}`, () => {
            expect(summarize(fixture.spec)).toEqual(fixture.summary);
        });
    }
});

describe("the table-staleness fixture corpus", () => {
    it("is not empty", () => {
        expect(stalenessFixtures.length).toBeGreaterThan(0);
    });

    for (const { file, fixture } of stalenessFixtures) {
        it(`${file}: ${fixture.name}`, () => {
            const stale: [string, string][] = [];
            for (const row of fixture.spec.rows)
                for (const column of fixture.spec.columns)
                    if (isStale(row, row.cells[column.id]))
                        stale.push([row.id, column.id]);
            expect(stale).toEqual(fixture.stale);
        });
    }

    it("says whether the question or the row's document changed", () => {
        const read = {
            outcome: "answered",
            provenance: "model",
            value: { kind: "text", text: "Survey" },
            documents: ["u-A"],
        } as const;
        expect(staleReason({ documents: ["u-A"] }, read)).toBeUndefined();
        expect(staleReason({ documents: ["u-B"] }, read)).toBe("document");
        expect(staleReason({ documents: ["u-A"] }, { ...read, stale: true })).toBe(
            "question",
        );
        expect(
            staleReason(
                { documents: ["u-B"] },
                { outcome: "answered", provenance: "user", value: read.value },
            ),
        ).toBeUndefined();
    });
});

describe("questionHash", () => {
    // Pinned: the backend computes the same digests.
    it("matches the backend's digests", () => {
        expect(
            questionHash({
                type: "text",
                description: "What method does the paper use?",
            }),
        ).toBe("5765cec3bb59ae1b");
        expect(questionHash({ type: "text" })).toBe("6baca648789c851c");
        expect(
            questionHash({ type: "date", description: "Größe — n?" }),
        ).toBe("436d71d9618fdb43");
    });

    it("follows the type and the description", () => {
        const column = { type: "text" as const, description: "Q?" };
        expect(questionHash({ ...column, description: "Q2?" })).not.toBe(
            questionHash(column),
        );
        expect(questionHash({ ...column, type: "date" })).not.toBe(
            questionHash(column),
        );
    });

    const design = {
        type: "select" as const,
        description: "What is the study design?",
        options: [
            {
                label: "RCT",
                color: "blue" as const,
                description: "Units are randomly assigned to arms.",
            },
            { label: "Observational" },
            {
                label: "Quasi-experimental",
                description: "Assignment follows an external rule.",
            },
        ],
    };

    it("matches the backend's digests for option definitions", () => {
        expect(questionHash(design)).toBe("7dc398c2ee79acd0");
        expect(
            questionHash({
                type: "select",
                description: "Studiendesign?",
                options: [
                    {
                        label: "Größe",
                        description: 'Zeile eins\nZeile — zwei "zitiert"',
                    },
                    { label: "Ära 𝔸", description: "日本語の定義" },
                ],
            }),
        ).toBe("e752f6b8da55d15c");
    });

    it("hashes a column without definitions exactly as before options counted", () => {
        const plain = {
            type: "select" as const,
            description: "What method does the paper use?",
        };
        expect(
            questionHash({
                ...plain,
                options: [{ label: "Survey", color: "blue" }],
            }),
        ).toBe(questionHash(plain));
    });

    it("ignores option order, colour, spelling and undefined labels", () => {
        const hash = questionHash(design);
        expect(
            questionHash({ ...design, options: [...design.options].reverse() }),
        ).toBe(hash);
        expect(
            questionHash({
                ...design,
                options: [
                    { ...design.options[0], label: "rct.", color: "red" },
                    ...design.options.slice(1),
                    { label: "Case study" },
                ],
            }),
        ).toBe(hash);
        expect(
            questionHash({
                ...design,
                options: [
                    { ...design.options[0], description: "Lottery." },
                    ...design.options.slice(1),
                ],
            }),
        ).not.toBe(hash);
    });
});

describe("applyMutations", () => {
    const spec: TableSpec = {
        id: "t",
        anchor_column_id: "paper",
        columns: [
            { id: "paper", header: "Paper", type: "reference" },
            {
                id: "method",
                header: "Method",
                type: "text",
                description: "What method does the paper use?",
            },
        ],
        rows: [
            {
                id: "r1",
                cells: {
                    paper: {
                        outcome: "answered",
                        value: { kind: "reference", display_name: "Alpha" },
                        provenance: "system",
                    },
                },
            },
            {
                id: "r2",
                cells: {
                    paper: {
                        outcome: "answered",
                        value: { kind: "reference", display_name: "Beta" },
                        provenance: "system",
                    },
                },
            },
        ],
    };

    it("does not write into the spec it was given", () => {
        const frozen = deepFreeze(structuredClone(spec));

        const result = applyMutations(frozen, [
            {
                op: "add_columns",
                columns: [{ id: "notes", header: "Notes", type: "text" }],
            },
            {
                op: "set_cells",
                cells: [
                    {
                        row: "r1",
                        column: "notes",
                        cell: {
                            outcome: "answered",
                            value: { kind: "text", text: "Worth reading" },
                            provenance: "user",
                        },
                    },
                ],
            },
            { op: "update_column", column: "method", description: "Restated" },
            { op: "set_meta", title: "Frozen" },
        ]);

        expect(result.ok).toBe(true);
        expect(frozen).toEqual(spec);
    });

    it("shares the rows and columns it did not touch with the input spec", () => {
        const result = applyMutations(spec, [
            {
                op: "set_cells",
                cells: [
                    {
                        row: "r1",
                        column: "method",
                        cell: {
                            outcome: "answered",
                            value: { kind: "text", text: "Survey" },
                            provenance: "model",
                        },
                    },
                ],
            },
        ]);

        if (!result.ok) throw new Error(result.error.message);
        // Copy on write: the untouched row is the same object, so applying a
        // mutation to a megabyte of spec costs the rows it actually changes.
        expect(result.spec.rows[1]).toBe(spec.rows[1]);
        expect(result.spec.columns).toBe(spec.columns);
        expect(result.spec.rows[0]).not.toBe(spec.rows[0]);
    });

    it("names the offending cell when it rejects a mutation", () => {
        const result = applyMutations(spec, [
            {
                op: "set_cells",
                cells: [
                    {
                        row: "ghost",
                        column: "method",
                        cell: {
                            outcome: "answered",
                            value: { kind: "text", text: "Survey" },
                            provenance: "model",
                        },
                    },
                ],
            },
        ]);

        if (result.ok)
            throw new Error("expected the unknown row to be refused");
        expect(result.error.code).toBe("unknown_row");
        expect(result.error.message).toContain("ghost");
    });

    it("re-spells a label written earlier in the same mutation list", () => {
        const result = applyMutations(spec, [
            {
                op: "add_columns",
                columns: [{ id: "design", header: "Design", type: "select" }],
            },
            {
                op: "set_cells",
                cells: [
                    {
                        row: "r1",
                        column: "design",
                        cell: {
                            outcome: "answered",
                            value: { kind: "select", label: "RCT" },
                            provenance: "model",
                        },
                    },
                ],
            },
            {
                op: "update_column",
                column: "design",
                options: [{ label: "rct" }],
            },
        ]);

        if (!result.ok) throw new Error(result.error.message);
        // The options update sees the cell the earlier write appended an option
        // for, so the two rules compose instead of leaving an orphan.
        expect(result.spec.rows[0].cells.design.value).toEqual({
            kind: "select",
            label: "rct",
        });
        expect(result.spec.columns[2].options).toEqual([
            { label: "rct", color: "blue" },
        ]);
    });

    it("applies an empty mutation list as a no-op", () => {
        const result = applyMutations(spec, []);

        if (!result.ok) throw new Error(result.error.message);
        expect(result.spec).toEqual(spec);
        expect(result.skipped).toEqual([]);
    });

    it("refuses a date question column, added or changed to, but adds the system Year column", () => {
        const added = applyMutations(spec, [
            {
                op: "add_columns",
                columns: [{ id: "end", header: "Data end", type: "date", description: "In which year does the data end?" }],
            },
        ]);
        if (added.ok) throw new Error("a date question column was added");
        expect(added.error.code).toBe("invalid_mutation");
        expect(added.error.message).toContain("a date is a text column that asks for a year or a range");

        const changed = applyMutations(spec, [{ op: "update_column", column: "method", type: "date" }]);
        if (changed.ok) throw new Error("a column became a date question column");
        expect(changed.error.code).toBe("invalid_mutation");
        expect(changed.error.message).toContain("a date is a text column");

        const year = applyMutations(spec, [
            { op: "add_columns", columns: [{ id: "_year", header: "Year", type: "date", system: true }] },
        ]);
        expect(year.ok).toBe(true);
    });

    it("refuses to grow a table past the row cap but lets it shrink", () => {
        const rows = Array.from({ length: 1001 }, (_, i) => ({
            id: `r${i}`,
            cells: {},
        }));
        const grown = applyMutations(
            { ...spec, rows: rows.slice(0, 1000) },
            [{ op: "add_rows", rows: [rows[1000]] }],
        );
        expect(grown.ok ? null : grown.error.code).toBe("too_large");
        const shrunk = applyMutations({ ...spec, rows }, [
            { op: "remove_rows", rows: ["r0"] },
        ]);
        expect(shrunk.ok).toBe(true);
    });

    it("refuses to grow past the question-cell cap by rows or by columns, but lets it shrink", () => {
        const questions = (n: number): Column[] =>
            Array.from({ length: n }, (_, i) => ({ id: `q${i}`, header: `Q${i}`, type: "text" }));
        const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${i}`, cells: {} }));
        // 10 questions × 500 rows is exactly the cap.
        const atCap: TableSpec = { id: "t", columns: questions(10), rows: rows(500) };
        const byColumn = applyMutations(atCap, [
            { op: "add_columns", columns: [{ id: "q10", header: "Q10", type: "text" }] },
        ]);
        expect(byColumn.ok ? null : byColumn.error.code).toBe("too_large");
        const byRow = applyMutations({ ...atCap, rows: rows(499) }, [{ op: "add_rows", rows: [{ id: "r499", cells: {} }] }]);
        expect(byRow.ok).toBe(true);
        const wide: TableSpec = { id: "t", columns: questions(20), rows: rows(250) };
        const grown = applyMutations(wide, [{ op: "add_rows", rows: [{ id: "r250", cells: {} }] }]);
        expect(grown.ok ? null : grown.error.message).toMatch(/251 rows × 20 manual and question columns = 5020 cells/);
        // A table already over the cap (written under older limits) may still shrink.
        const over: TableSpec = { id: "t", columns: questions(20), rows: rows(300) };
        expect(applyMutations(over, [{ op: "remove_rows", rows: ["r0"] }]).ok).toBe(true);
    });
});

describe("reorder_columns", () => {
    const spec = (): TableSpec => ({
        id: "t",
        anchor_column_id: "paper",
        columns: [
            { id: "paper", header: "Paper", type: "reference" },
            { id: "a", header: "A", type: "text" },
            { id: "b", header: "B", type: "text" },
        ],
        rows: [],
    });
    const order = (result: ReturnType<typeof applyMutations>) => (result.ok ? result.spec.columns.map((c) => c.id) : result);

    it("puts the columns in the order given without writing into the spec it was given, and later mutations see it", () => {
        const frozen = deepFreeze(spec());
        expect(order(applyMutations(frozen, [{ op: "reorder_columns", columns: ["paper", "b", "a"] }]))).toEqual(["paper", "b", "a"]);
        expect(
            order(
                applyMutations(frozen, [
                    { op: "reorder_columns", columns: ["paper", "b", "a"] },
                    { op: "add_columns", columns: [{ id: "c", header: "C", type: "text" }], after: "b" },
                ]),
            ),
        ).toEqual(["paper", "b", "c", "a"]);
    });

    it("refuses a list that misses, repeats or invents a column", () => {
        for (const columns of [["paper", "a"], ["paper", "a", "a"], ["paper", "a", "x"], ["paper", "a", "b", "x"]])
            expect(applyMutations(spec(), [{ op: "reorder_columns", columns }])).toMatchObject({ ok: false, error: { code: "invalid_mutation" } });
    });
});

describe("addColumnBlockedReason", () => {
    const sized = (columns: number, rows: number): TableSpec => ({
        id: "t",
        columns: [
            { id: "_reference", header: "Reference", type: "reference", system: true },
            ...Array.from({ length: columns }, (_, i) => ({ id: `q${i}`, header: `Q${i}`, type: "text" }) as Column),
        ],
        rows: Array.from({ length: rows }, (_, i) => ({ id: `r${i}`, cells: {} })),
    });

    it("leaves room while another question column stays within both limits", () => {
        expect(addColumnBlockedReason(sized(19, 250))).toBeUndefined();
        expect(addColumnBlockedReason(sized(9, 500))).toBeUndefined();
    });

    it("names the column limit once the table has 20 question columns, not counting system columns", () => {
        expect(addColumnBlockedReason(sized(20, 1))).toBe(
            "A table holds at most 20 manual and question columns combined. Remove a column to add another.",
        );
    });

    it("names the question-cell limit another column would cross", () => {
        expect(addColumnBlockedReason(sized(10, 500))).toContain("more than 5000 cells");
    });

    it("agrees with the write: a column the check allows is not refused as too large", () => {
        for (const spec of [sized(19, 250), sized(9, 500), sized(0, 0)]) {
            const result = applyMutations(spec, [
                { op: "add_columns", columns: [{ id: "new", header: "New", type: "text", description: "New?" }] },
            ] as TableMutation[]);
            expect(result.ok ? undefined : result.error.code).not.toBe("too_large");
        }
        for (const spec of [sized(20, 1), sized(10, 500)]) {
            const result = applyMutations(spec, [
                { op: "add_columns", columns: [{ id: "new", header: "New", type: "text", description: "New?" }] },
            ] as TableMutation[]);
            expect(result.ok ? undefined : result.error.code).toBe("too_large");
        }
    });
});

describe("column revision", () => {
    const base = (): TableSpec => ({
        id: "t",
        columns: [
            {
                id: "design",
                header: "Design",
                type: "select",
                description: "What is the study design?",
                options: [
                    { label: "RCT", color: "blue" },
                    { label: "Observational", color: "green", description: "No assignment." },
                ],
            },
        ],
        rows: [
            {
                id: "r1",
                documents: ["u-PDF1"],
                cells: {
                    design: {
                        outcome: "answered",
                        provenance: "model",
                        value: { kind: "select", label: "RCT" },
                        documents: ["u-PDF1"],
                    },
                },
            },
        ],
    });
    const revisionAfter = (mutation: TableMutation): number | undefined => {
        const result = applyMutations(base(), [mutation]);
        if (!result.ok) throw new Error(result.error.message);
        return result.spec.columns[0].revision;
    };

    it("increments on a changed question", () => {
        expect(
            revisionAfter({ op: "update_column", column: "design", description: "Which design?" }),
        ).toBe(1);
    });

    it("increments on every option edit: a rename, an addition, a definition", () => {
        expect(
            revisionAfter({
                op: "update_column",
                column: "design",
                options: [{ label: "rct" }, { label: "Observational" }],
            }),
        ).toBe(1);
        expect(
            revisionAfter({
                op: "update_column",
                column: "design",
                options: [{ label: "RCT" }, { label: "Observational" }, { label: "Quasi" }],
            }),
        ).toBe(1);
        expect(
            revisionAfter({
                op: "update_column",
                column: "design",
                options: [{ label: "RCT", description: "Random assignment." }, { label: "Observational" }],
            }),
        ).toBe(1);
    });

    it("does not move on a header, a colour or a reorder", () => {
        expect(revisionAfter({ op: "update_column", column: "design", header: "Study design" })).toBeUndefined();
        expect(
            revisionAfter({
                op: "update_column",
                column: "design",
                options: [{ label: "Observational" }, { label: "RCT", color: "red" }],
            }),
        ).toBeUndefined();
        expect(
            revisionAfter({ op: "update_column", column: "design", description: "What is the study design?" }),
        ).toBeUndefined();
    });

    it("counts from the stored revision", () => {
        const spec = base();
        spec.columns[0].revision = 4;
        const result = applyMutations(spec, [{ op: "update_column", column: "design", description: "Which design?" }]);
        expect(result.ok && result.spec.columns[0].revision).toBe(5);
    });

    it("skips a write planned against an earlier revision as column_changed", () => {
        const spec = base();
        // The row is unanswered, so its label can be renamed away.
        spec.rows[0].cells = {};
        const planned = { revision: 0, hash: questionHash(spec.columns[0]) };
        // While the answer is in flight, RCT is renamed: the hash ignores a
        // label without a definition, the revision does not.
        const renamed = applyMutations(spec, [
            {
                op: "update_column",
                column: "design",
                options: [{ label: "Randomized trial" }, { label: "Observational" }],
            },
        ]);
        if (!renamed.ok) throw new Error(renamed.error.message);
        expect(questionHash(renamed.spec.columns[0])).toBe(planned.hash);
        const late = applyMutations(
            renamed.spec,
            [
                {
                    op: "set_cells",
                    cells: [
                        {
                            row: "r1",
                            column: "design",
                            cell: {
                                outcome: "answered",
                                provenance: "model",
                                value: { kind: "select", label: "RCT" },
                                documents: ["u-PDF1"],
                            },
                            question_hash: planned.hash,
                            revision: planned.revision,
                            expected_documents: ["u-PDF1"],
                        },
                    ],
                },
            ],
            { skipMissing: true },
        );
        if (!late.ok) throw new Error(late.error.message);
        expect(late.skipped).toEqual([{ row: "r1", column: "design", reason: "column_changed" }]);
        // The old label is never written back into the options.
        expect(late.spec.columns[0].options!.map((o) => o.label)).toEqual(["Randomized trial", "Observational"]);
        expect(late.spec.rows[0].cells.design).toBeUndefined();
        // Without the revision the same write would land and restore it.
        const unguarded = applyMutations(renamed.spec, [
            {
                op: "set_cells",
                cells: [
                    {
                        row: "r1",
                        column: "design",
                        cell: {
                            outcome: "answered",
                            provenance: "model",
                            value: { kind: "select", label: "RCT" },
                            documents: ["u-PDF1"],
                        },
                        question_hash: planned.hash,
                    },
                ],
            },
        ]);
        expect(unguarded.ok && unguarded.spec.columns[0].options!.map((o) => o.label)).toContain("RCT");
    });

    it("lands a write planned against the current revision", () => {
        const spec = base();
        spec.columns[0].revision = 2;
        const result = applyMutations(spec, [
            {
                op: "set_cells",
                cells: [
                    {
                        row: "r1",
                        column: "design",
                        cell: { outcome: "answered", provenance: "model", value: { kind: "select", label: "Observational" }, documents: ["u-PDF1"] },
                        revision: 2,
                    },
                ],
            },
        ]);
        expect(result.ok && result.skipped).toEqual([]);
    });

    it("is carried and advanced across a whole-spec write that changed the vocabulary", () => {
        const before = base();
        before.columns[0].revision = 3;
        const after = base();
        after.columns[0].options = [{ label: "Randomized trial" }, { label: "Observational", description: "No assignment." }];
        expect(carryColumnRevisions(before, after).columns[0].revision).toBe(4);
        const unchanged = base();
        unchanged.columns[0].header = "Study design";
        expect(carryColumnRevisions(before, unchanged).columns[0].revision).toBe(3);
        const ahead = base();
        ahead.columns[0].revision = 7;
        expect(carryColumnRevisions(before, ahead).columns[0].revision).toBe(7);
    });

    it("refuses a revision that is not a whole number from 0", () => {
        const spec = base();
        spec.columns[0].revision = -1;
        const result = applyMutations(spec, [{ op: "set_meta", title: "x" }]);
        expect(result.ok).toBe(false);
    });
});
