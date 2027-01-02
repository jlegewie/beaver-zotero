/**
 * The fill job against fake dependencies: an in-memory table changed by the
 * real mutation engine, a scripted endpoint, a fake account.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { isFillableColumn, type Cell, type Row, type TableSpec } from "@beaver/agent-core/layouts/table";
import { filledWithoutDocument, rowBlocked, rowFailure } from "@beaver/agent-core/layouts/tableFill";
import { applyMutations, type TableMutation } from "@beaver/agent-core/layouts/tableMutations";
import { ApiError, SessionRefreshError } from "@beaver/agent-core/types/apiErrors";
import type {
    TableFillJobSnapshot,
    TableFillRequest,
    TableFillResponse,
} from "@beaver/agent-core/protocol/tableFillProtocol";
import {
    DEFAULT_TABLE_FILL_SETTINGS,
    InstanceTableFills,
    type TableFillDeps,
    type TableFillDocumentRead,
    type TableFillReadOptions,
} from "../../../src/services/tableFills/service";
import { foundDocuments, type RowLookup } from "../../../src/services/tableFills/planner";
import type { ArtifactRequest } from "@beaver/agent-core/protocol/artifactProtocol";
import type { AgentDataRequestContext } from "@beaver/agent-core/transport/agentDataDispatch";

vi.mock("@beaver/agent-core/platform/logger", () => ({ logger: vi.fn() }));

const TARGET = { libraryID: 1, key: "TABLE001" };

function itemRow(id: string, extra: Partial<Row> = {}): Row {
    return {
        id,
        ref: { kind: "item", library_ref: "u", zotero_key: `K${id.toUpperCase()}`.padEnd(8, "X") },
        ...extra,
        cells: {
            _reference: { outcome: "answered", provenance: "system", value: { kind: "reference", display_name: id, title: `Paper ${id}` } },
            ...(extra.cells ?? {}),
        },
    };
}

function makeTable(rows: Row[]): TableSpec {
    return {
        id: "t",
        title: "Trials",
        columns: [
            { id: "_reference", header: "Reference", type: "reference", system: true },
            { id: "method", header: "Method", type: "text", description: "What method?" },
            {
                id: "design",
                header: "Design",
                type: "select",
                description: "Which design?",
                options: [{ label: "RCT", color: "blue" }, { label: "Observational", color: "green" }],
            },
        ],
        rows,
    };
}

interface Deferred<T> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

/** A model answer for every column a request asks. */
function answer(request: TableFillRequest): TableFillResponse {
    const cells: Record<string, Cell> = {};
    for (const column of request.columns) {
        const value = column.type === "select" ? ({ kind: "select", label: "RCT" } as const) : ({ kind: "text", text: `answer ${request.row_id}` } as const);
        cells[column.id] = request.document
            ? { outcome: "answered", provenance: "model", value, documents: [request.document.id] }
            : { outcome: "answered", provenance: "model", value };
    }
    return { cells, row_failure: null, charged: request.price };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function until(check: () => boolean, label = "condition"): Promise<void> {
    for (let i = 0; i < 200; i++) {
        if (check()) return;
        await flush();
    }
    throw new Error(`timed out waiting for ${label}`);
}

function harness(
    rows: Row[],
    options: { lookups?: Record<string, RowLookup>; balance?: number | null; agentWaitMs?: () => number; now?: () => number } = {},
) {
    const state = {
        table: makeTable(rows),
        generation: 1,
        requests: [] as TableFillRequest[],
        bodies: [] as string[],
        commits: [] as { mutations: TableMutation[]; meta: Record<string, unknown> }[],
        /** The number of commits that had landed at each render. */
        renders: [] as number[],
        snapshots: [] as TableFillJobSnapshot[],
        excluded: new Set<string>(),
        signedIn: true,
        documents: {} as Record<string, TableFillDocumentRead>,
        respond: (request: TableFillRequest): Promise<TableFillResponse> => Promise.resolve(answer(request)),
    };
    const listeners = new Set<() => void>();
    let id = 0;
    const deps: TableFillDeps = {
        readTable: async () => ({ spec: structuredClone(state.table), version: 1 }),
        writeRefusal: () => null,
        lookupRows: async (looked) => {
            const map = new Map<string, RowLookup>();
            for (const row of looked) {
                map.set(row.id, options.lookups?.[row.id] ?? { documents: [{ id: `u-PDF${row.id}`, kind: "pdf", primary: true }], abstract: "An abstract." });
            }
            return map;
        },
        rowSendable: (row) => !(row.ref?.kind === "item" && state.excluded.has(row.ref.zotero_key)),
        documentSendable: (documentId) => !state.excluded.has(documentId),
        // Text naming an item of an excluded library, by its key.
        contextSendable: (value) => ![...state.excluded].some((key) => JSON.stringify(value).includes(key)),
        readDocument: async (documentId) => state.documents[documentId] ?? { ok: true, json: `{"doc":"${documentId}"}`, contentKind: "pdf" },
        pricing: async () => ({ document: 0.2, title_abstract: 0.05 }),
        fill: async (body, assertDispatch) => {
            assertDispatch();
            const request = JSON.parse(body) as TableFillRequest;
            state.requests.push(request);
            state.bodies.push(body);
            return state.respond(request);
        },
        commit: async (_target, commit, meta, assertCurrent) => {
            assertCurrent();
            const result = applyMutations(state.table, commit.mutations, { skipMissing: true });
            state.commits.push({ ...commit, meta });
            if (!result.ok) return { ok: false, error: result.error };
            state.table = result.spec;
            return { ok: true, skipped: result.skipped };
        },
        render: async () => {
            state.renders.push(state.commits.length);
        },
        account: {
            generation: () => state.generation,
            signedIn: () => state.signedIn,
            balance: () => (options.balance === undefined ? 10 : options.balance),
            subscribe: (listener) => {
                listeners.add(listener);
                return () => listeners.delete(listener);
            },
            refreshProfile: vi.fn(),
            applyBalance: vi.fn(),
        },
        publish: (snapshot) => state.snapshots.push(snapshot),
        newId: () => `id-${++id}`,
        now: options.now ?? (() => Date.now()),
    };
    const fills = new InstanceTableFills(
        deps,
        {
            ...DEFAULT_TABLE_FILL_SETTINGS,
            concurrency: 1,
            commitSeconds: 3600,
            retryDelayMs: () => 0,
        },
        options.agentWaitMs,
    );
    const switchAccount = () => {
        state.generation += 1;
        for (const listener of [...listeners]) listener();
    };
    return { state, deps, fills, switchAccount };
}

async function planAndStart(fills: InstanceTableFills) {
    const planned = await fills.plan(TARGET);
    if (!planned.ok) throw new Error(planned.message);
    const started = await fills.start(planned.plan.plan_id);
    if (!started.ok) throw new Error(started.message);
    return { plan: planned.plan, job: started.job };
}

describe("planning", () => {
    it("prices the plan per row, from the document or from title and abstract", async () => {
        const { fills } = harness([itemRow("a"), itemRow("b"), itemRow("c")], {
            lookups: {
                b: { documents: [], abstract: "Only an abstract." },
                c: { documents: [], abstract: "" },
            },
        });
        const planned = await fills.plan(TARGET);
        expect(planned.ok && planned.plan).toMatchObject({
            rows: 3,
            documents: 1,
            title_abstract: 1,
            no_input: 1,
            credits: 0.25,
            prices: { document: 0.2, title_abstract: 0.05 },
            balance: 10,
            document_kinds: { pdf: 1 },
        });
    });

    it("never sends a row from an excluded library: it gets the failure, at no cost", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("b")]);
        state.excluded.add(state.table.rows[1].ref!.kind === "item" ? (state.table.rows[1].ref as { zotero_key: string }).zotero_key : "");
        const { plan, job } = await planAndStart(fills);
        expect(plan).toMatchObject({ rows: 2, documents: 1, unavailable: 1, credits: 0.2 });
        const done = await fills.wait(job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["a"]);
        expect(state.table.rows[1].failure?.code).toBe("library_excluded");
        expect(done?.result?.row_failures).toEqual({ library_excluded: 1 });
    });
});

describe("documents found for rows filled without one", () => {
    const fromAbstract: Cell = { outcome: "answered", provenance: "model", value: { kind: "text", text: "From the abstract" } };
    const userCell: Cell = { outcome: "answered", provenance: "user", value: { kind: "text", text: "Mine" } };

    it("finds them, and refilling them reads each from its document and keeps the user's cells", async () => {
        const { state, deps, fills } = harness(
            [
                itemRow("a", { cells: { method: fromAbstract, design: userCell } }),
                itemRow("b", { cells: { method: fromAbstract } }),
                itemRow("c", { documents: ["u-PDFc"], cells: { method: { ...fromAbstract, documents: ["u-PDFc"] } } }),
            ],
            { lookups: { b: { documents: [], abstract: "Still only an abstract." } } },
        );
        const candidates = () => state.table.rows.filter((row) => filledWithoutDocument(row, state.table.columns.filter(isFillableColumn)));
        expect(candidates().map((row) => row.id)).toEqual(["a", "b"]);
        expect(foundDocuments(candidates(), await deps.lookupRows(candidates()))).toEqual([{ row: "a", document: "u-PDFa", kind: "pdf" }]);

        const planned = await fills.plan(TARGET, { kind: "cells", rows: ["a"] });
        expect(planned.ok && planned.plan).toMatchObject({ rows: 1, documents: 1, documents_found: 1, new_rows: 0, credits: 0.2 });
        if (!planned.ok) return;
        const started = await fills.start(planned.plan.plan_id);
        if (!started.ok) throw new Error(started.message);
        await fills.wait(started.job.job_id);
        expect(state.requests.map((request) => [request.row_id, request.document?.id, request.columns.map((c) => c.id)])).toEqual([
            ["a", "u-PDFa", ["method"]],
        ]);
        const row = state.table.rows[0];
        expect(row.documents).toEqual(["u-PDFa"]);
        expect(row.cells.method).toMatchObject({ provenance: "model", documents: ["u-PDFa"] });
        expect(row.cells.design).toEqual(userCell);
        // Filled from it now: it is no longer a row filled without a document.
        expect(candidates().map((row) => row.id)).toEqual(["b"]);
    });

    it("counts them in a default plan, which already reads them from it", async () => {
        const { fills } = harness([itemRow("a", { cells: { method: fromAbstract, design: fromAbstract } })]);
        const planned = await fills.plan(TARGET);
        expect(planned.ok && planned.plan).toMatchObject({ rows: 1, documents_found: 1 });
    });

    it("counts a row never filled as a new item, not as a document found", async () => {
        const { fills } = harness(
            [
                itemRow("a"),
                itemRow("b", { cells: { method: fromAbstract } }),
                // Failed for having nothing to read: a document found, not a new item.
                itemRow("c", { failure: rowFailure("no_source") }),
                // New, with nothing to read: still a new item, marked and not charged.
                itemRow("d"),
            ],
            { lookups: { d: { documents: [], abstract: "" } } },
        );
        const planned = await fills.plan(TARGET, { kind: "cells", rows: ["a", "b", "c", "d"] });
        expect(planned.ok && planned.plan).toMatchObject({ rows: 4, documents: 3, no_input: 1, documents_found: 2, new_rows: 2 });
    });
});

describe("the Fill menu's scopes", () => {
    const userCell: Cell = { outcome: "answered", provenance: "user", value: { kind: "text", text: "Mine" } };
    const modelCell: Cell = { outcome: "answered", provenance: "model", value: { kind: "text", text: "Beaver's" }, documents: ["u-PDFa"] };

    it("tries the first five rows with work to do, in table order, and starts only those", async () => {
        const rows = ["a", "b", "c", "d", "e", "f", "g"].map((id) => itemRow(id));
        const { state, fills } = harness(rows);
        const planned = await fills.plan(TARGET, { kind: "pending", limit: 5 });
        if (!planned.ok) throw new Error(planned.message);
        expect(planned.plan).toMatchObject({ rows: 5, cells: 10, credits: 1 });
        const started = await fills.start(planned.plan.plan_id);
        if (!started.ok) throw new Error(started.message);
        await fills.wait(started.job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["a", "b", "c", "d", "e"]);
        expect(state.table.rows[5].cells.method).toBeUndefined();
    });

    it("refills a row's answers but never the user's cell in it", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"], cells: { method: modelCell, design: userCell } })]);
        const planned = await fills.plan(TARGET, { kind: "cells", rows: ["a"] });
        if (!planned.ok) throw new Error(planned.message);
        expect(planned.plan).toMatchObject({ rows: 1, cells: 1 });
        const started = await fills.start(planned.plan.plan_id);
        if (!started.ok) throw new Error(started.message);
        await fills.wait(started.job.job_id);
        expect(state.requests[0].columns.map((c) => c.id)).toEqual(["method"]);
        expect(state.table.rows[0].cells.method).toMatchObject({ provenance: "model", value: { text: "answer a" } });
        expect(state.table.rows[0].cells.design).toEqual(userCell);
    });

    it("fills a column's pending cells only, leaving its answers and the user's cells", async () => {
        const { fills } = harness([
            itemRow("a", { documents: ["u-PDFa"], cells: { method: modelCell } }),
            itemRow("b", { cells: { method: userCell } }),
            itemRow("c"),
        ]);
        const planned = await fills.plan(TARGET, { kind: "cells", columns: ["method"] });
        if (!planned.ok) throw new Error(planned.message);
        expect(planned.plan).toMatchObject({ rows: 1, cells: 1 });
    });
});

describe("a trial of a plan", () => {
    const answered = (id: string): Cell => ({ outcome: "answered", provenance: "model", value: { kind: "text", text: "x" }, documents: [`u-PDF${id}`] });
    /** Rows answered in Method, with Design added since. */
    const filled = (ids: string[]) => ids.map((id) => itemRow(id, { documents: [`u-PDF${id}`], cells: { method: answered(id) } }));

    it("counts the answered rows a new column reads again, and none on a first fill", async () => {
        const first = harness(["a", "b"].map((id) => itemRow(id)));
        const fresh = await first.fills.plan(TARGET);
        expect(fresh.ok && fresh.plan.rereads).toBe(0);
        const { fills } = harness([...filled(["a", "b", "c"]), itemRow("d")]);
        const planned = await fills.plan(TARGET);
        expect(planned.ok && planned.plan).toMatchObject({ rows: 4, rereads: 3 });
    });

    it("counts the answered rows of a fill of named rows or of one column", async () => {
        const { fills } = harness(filled(["a", "b", "c"]));
        const planned = await fills.plan(TARGET, { kind: "cells", rows: ["a"], columns: ["design"] });
        expect(planned.ok && planned.plan).toMatchObject({ rows: 1, rereads: 1 });
        const column = await fills.plan(TARGET, { kind: "cells", columns: ["design"] });
        expect(column.ok && column.plan).toMatchObject({ rows: 3, rereads: 3 });
    });

    it("does not count an answered row the fill cannot read: it is only marked", async () => {
        const { state, fills } = harness(filled(["a", "b"]));
        // Row b's item is in an excluded library: planned as unavailable, never read.
        state.excluded.add("KBXXXXXX");
        const planned = await fills.plan(TARGET);
        expect(planned.ok && planned.plan).toMatchObject({ rows: 2, unavailable: 1, rereads: 1 });
    });

    it("plans the first rows of a kept plan at its prices, and starts only those", async () => {
        const { state, fills } = harness(filled(["a", "b", "c", "d", "e", "f", "g"]));
        const planned = await fills.plan(TARGET);
        if (!planned.ok) throw new Error(planned.message);
        expect(planned.plan).toMatchObject({ rows: 7, credits: 1.4, rereads: 7 });
        const trial = fills.trial(planned.plan.plan_id, 5);
        if (!trial.ok) throw new Error(trial.message);
        expect(trial.plan).toMatchObject({ rows: 5, cells: 5, credits: 1, rereads: 5, scope: { kind: "pending", limit: 5 } });
        expect(trial.plan.plan_id).not.toBe(planned.plan.plan_id);
        expect(fills.plannedColumns(trial.plan.plan_id)).toEqual(["design"]);
        const started = await fills.start(trial.plan.plan_id);
        if (!started.ok) throw new Error(started.message);
        await fills.wait(started.job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["a", "b", "c", "d", "e"]);
        expect(state.table.rows[5].cells.design).toBeUndefined();
    });

    it("keeps an explicit selection's scope, and refuses a plan no longer kept", async () => {
        const { fills } = harness(filled(["a", "b", "c", "d", "e", "f", "g"]));
        const planned = await fills.plan(TARGET, { kind: "cells", columns: ["design"] });
        if (!planned.ok) throw new Error(planned.message);
        const trial = fills.trial(planned.plan.plan_id, 5);
        expect(trial.ok && trial.plan).toMatchObject({ rows: 5, scope: { kind: "cells", columns: ["design"] } });
        expect(fills.trial("gone", 5)).toMatchObject({ ok: false, code: "plan_not_found" });
    });
});

describe("a fill", () => {
    it("writes each answer with the planned revision, question hash and documents, and charges per row", async () => {
        const { state, fills, deps } = harness([itemRow("a"), itemRow("b")]);
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(done?.state).toBe("done");
        expect(done?.result).toMatchObject({ rows_answered: 2, answered: 4, documents_read: 2, credits_charged: 0.4, not_written: 0 });
        expect(done?.balance).toBe(9.6);
        expect(state.table.rows.map((row) => row.documents)).toEqual([["u-PDFa"], ["u-PDFb"]]);
        expect(state.table.rows[0].cells.method?.value).toEqual({ kind: "text", text: "answer a" });
        // The start commit records the documents, expecting the previous ones.
        expect(state.commits[0].mutations).toEqual([
            { op: "update_row", row: "a", documents: ["u-PDFa"], expected_documents: [] },
            { op: "update_row", row: "b", documents: ["u-PDFb"], expected_documents: [] },
        ]);
        const write = (state.commits[1].mutations[0] as Extract<TableMutation, { op: "set_cells" }>).cells[0];
        expect(write).toMatchObject({ row: "a", column: "method", revision: 0, expected_documents: ["u-PDFa"] });
        expect(write.question_hash).toMatch(/^[0-9a-f]{16}$/);
        // Every commit collapses under the job's key.
        expect(new Set(state.commits.map((c) => c.meta.collapse_key))).toEqual(new Set([job.job_id]));
        expect(state.commits).toHaveLength(2);
        expect(state.requests[0]).toMatchObject({ job_id: job.job_id, row_id: "a", price: 0.2, table: { title: "Trials" }, document: { id: "u-PDFa", kind: "pdf", content: { doc: "u-PDFa" } } });
        expect(deps.account.refreshProfile).toHaveBeenCalledTimes(1);
        // The lease is released.
        expect(fills.jobForTable(TARGET)?.state).toBe("done");
    });

    it("commits every ten answered rows, and the rest at the end", async () => {
        const rows = Array.from({ length: 23 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        const sizes = state.commits.map((c) => c.mutations.filter((m) => m.op === "update_row").length);
        expect(sizes).toEqual([10, 10, 3]);
    });

    it("answers a row without a document from its title and abstract at that price", async () => {
        const { state, fills } = harness([itemRow("a")], { lookups: { a: { documents: [], abstract: "We study meals." } } });
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests[0]).toMatchObject({ price: 0.05, row: { abstract: "We study meals." } });
        expect(state.requests[0].document).toBeUndefined();
        expect(done?.result).toMatchObject({ from_title_abstract: 2, documents_read: 0 });
    });

    it("fails a row whose document cannot be read, without a request or a charge", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("b")]);
        state.documents["u-PDFa"] = { ok: false, code: "encrypted", contentKind: "pdf" };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["b"]);
        expect(state.table.rows[0].failure).toEqual({ code: "encrypted", message: "The PDF is password-protected." });
        expect(done?.result).toMatchObject({ row_failures: { encrypted: 1 }, credits_charged: 0.2, failed_row_ids: ["a"] });
    });

    it.each([
        ["off", "ocr_off", "Enable Read scanned PDFs in Beaver Settings → Libraries & Files (or Search & Files)."],
        ["not_available", "ocr_unavailable", "This scanned PDF can't be read: OCR is not available for it."],
        ["too_many_pages", "ocr_unavailable", "This scanned PDF can't be read: OCR is not available for it."],
        ["failed", "ocr_failed", "OCR could not read this scanned PDF. Try again later."],
    ] as const)("fails a scan row by why OCR gave no text (%s), retryable", async (ocrReason, code, message) => {
        const { state, fills } = harness([itemRow("a")]);
        state.documents["u-PDFa"] = { ok: false, code: "no_text_layer", contentKind: "pdf", ocrReason };
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(0);
        expect(state.table.rows[0].failure).toEqual({ code, message });
        expect(rowBlocked(state.table.rows[0])).toBe(false);
    });

    it("leaves a row whose document was waiting for OCR not started when the job stops, without paying", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        let waitSignal: AbortSignal | undefined;
        deps.readDocument = (_id, { signal }) => new Promise((resolve) => {
            waitSignal = signal;
            signal?.addEventListener("abort", () => resolve({ ok: false, code: "no_text_layer", contentKind: "pdf" }));
        });
        const { job } = await planAndStart(fills);
        await until(() => waitSignal !== undefined, "document read waiting for OCR");
        expect(fills.stop(job.job_id)).toBe(true);
        const done = await fills.wait(job.job_id);
        expect(waitSignal?.aborted).toBe(true);
        expect(state.requests).toHaveLength(0);
        expect(state.table.rows[0].failure).toBeUndefined();
        expect(done?.result).toMatchObject({ credits_charged: 0, stopped_by: "stopped", not_started: { stopped: 1 } });
    });

    it("still fails an empty EPUB read when the job stops meanwhile", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-EPUBa"] })]);
        let finish!: () => void;
        deps.readDocument = () => new Promise((resolve) => {
            finish = () => resolve({ ok: false, code: "no_text_layer", contentKind: "epub" });
        });
        const { job } = await planAndStart(fills);
        await until(() => finish !== undefined, "document read started");
        fills.stop(job.job_id);
        finish();
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(0);
        expect(state.table.rows[0].failure?.code).toBe("no_text");
        expect(done?.result?.not_started.stopped).toBeUndefined();
    });

    it("reads with the job's download budget", async () => {
        const { fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const seen: TableFillReadOptions[] = [];
        const read = deps.readDocument;
        deps.readDocument = async (id, options) => {
            seen.push(options);
            return read(id, options);
        };
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        expect(seen).toEqual([{ compact: false, jobId: job.job_id, signal: expect.any(AbortSignal) }]);
    });

    it("fails a row whose document read throws, so it is reported and retried", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        deps.readDocument = async () => {
            throw new Error("database is locked");
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(0);
        expect(state.table.rows[0].failure?.code).toBe("read_failed");
        expect(done).toMatchObject({ rows_done: 1, rows_failed: 1, result: { row_failures: { read_failed: 1 }, failed_row_ids: ["a"] } });
    });

    it("writes the backend's row failure and clears an earlier one on an answer", async () => {
        const { state, fills } = harness([itemRow("a", { failure: { code: "deadline", message: "x" } }), itemRow("b")]);
        state.respond = async (request) =>
            request.row_id === "b" ? { cells: {}, row_failure: { code: "no_answer", message: "No answer could be produced." }, charged: 0 } : answer(request);
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        expect(state.table.rows[0].failure).toBeUndefined();
        expect(state.table.rows[1].failure?.code).toBe("no_answer");
    });
});

describe("rendering the snapshot", () => {
    it("renders once, after the job's last commit and before the job reads as done", async () => {
        const rows = Array.from({ length: 23 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(done?.state).toBe("done");
        expect(state.commits.length).toBeGreaterThan(1);
        expect(state.renders).toEqual([state.commits.length]);
    });

    it("renders nothing when no commit landed", async () => {
        const { state, fills, deps } = harness([itemRow("a")]);
        deps.commit = async () => ({ ok: false, error: { code: "invalid_mutation", message: "refused" } });
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        expect(state.renders).toEqual([]);
    });

    it("still finishes the job when the render fails", async () => {
        const { state, fills, deps } = harness([itemRow("a"), itemRow("b")]);
        deps.render = async () => {
            throw new Error("library is read-only");
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(done).toMatchObject({ state: "done", result: { rows_answered: 2, not_written: 0 } });
        expect(state.table.rows[1].cells.method).toBeDefined();
    });
});

describe("committing", () => {
    it("commits row by row when the table refuses a batch, so one bad answer costs only its row", async () => {
        const rows = Array.from({ length: 3 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        fills.settings.commitRows = 3;
        state.respond = async (request) => {
            const response = answer(request);
            // A cell the table cannot hold: evidence from a document the cell does not name.
            if (request.row_id === "r1")
                response.cells.method = { ...response.cells.method, evidence: [{ document: "u-ELSEWHERE", locator: "s1", quote: "q" }] } as Cell;
            return response;
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.table.rows.map((row) => !!row.cells.method)).toEqual([true, false, true]);
        expect(done?.result).toMatchObject({ not_written: 1, rows_answered: 2 });
    });
});

describe("exclusions", () => {
    it("rechecks the row's library at dispatch: one excluded during extraction is never sent", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const key = (state.table.rows[0].ref as { zotero_key: string }).zotero_key;
        const read = deps.readDocument;
        deps.readDocument = async (id, options) => {
            state.excluded.add(key);
            return read(id, options);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(0);
        expect(state.table.rows[0].failure?.code).toBe("library_excluded");
        expect(done?.result).toMatchObject({ rows_answered: 0, credits_charged: 0 });
    });
});

describe("exclusions of a document", () => {
    it("never sends a document whose library was excluded, even when the row's is not", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const read = deps.readDocument;
        deps.readDocument = async (id, options) => {
            state.excluded.add("u-PDFa");
            return read(id, options);
        };
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(0);
        expect(state.table.rows[0].failure?.code).toBe("library_excluded");
    });
});

describe("shutdown during a start", () => {
    it("admits no job once disposal began while the table was read", async () => {
        const { fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const planned = await fills.plan(TARGET);
        if (!planned.ok) throw new Error(planned.message);
        const read = deps.readTable;
        const gate = deferred<void>();
        deps.readTable = async (target) => {
            await gate.promise;
            return read(target);
        };
        const starting = fills.start(planned.plan.plan_id);
        await fills.dispose();
        gate.resolve();
        expect(await starting).toMatchObject({ ok: false });
        expect(fills.jobForTable(TARGET)).toBeNull();
    });
});

describe("the send and commit checks", () => {
    it("sends nothing more once the user is signed out, even before the account generation moves", async () => {
        const rows = Array.from({ length: 3 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        state.respond = async (request) => {
            state.signedIn = false;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(1);
        // The answer that arrived is not committed for a signed-out account.
        expect(state.table.rows.every((row) => !row.cells.method)).toBe(true);
        expect(done?.result).toMatchObject({ stopped_by: "account_changed", not_written: 1 });
    });

    it("commits nothing once the table's library became read-only, and stops", async () => {
        const rows = Array.from({ length: 3 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills, deps } = harness(rows);
        fills.settings.commitRows = 1;
        let readOnly = false;
        deps.writeRefusal = () => (readOnly ? "read_only" : null);
        state.respond = async (request) => {
            readOnly = true;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        // No further row is sent once its answer could not be saved.
        expect(state.requests).toHaveLength(1);
        expect(state.table.rows.every((row) => !row.cells.method)).toBe(true);
        expect(done?.result).toMatchObject({ stopped_by: "read_only", not_written: 1, not_started: { read_only: 2 } });
    });

    it("stops as the table no longer available when it cannot be read mid-fill, not as a server failure", async () => {
        const rows = Array.from({ length: 3 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills, deps } = harness(rows);
        const read = deps.readTable;
        let gone = false;
        deps.readTable = async (target) => {
            if (gone) throw new Error("The table was deleted.");
            return read(target);
        };
        state.respond = async (request) => {
            gone = true;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(1);
        expect(done?.result).toMatchObject({ stopped_by: "table_unavailable" });
        expect(done?.result?.not_started.unavailable).toBeUndefined();
    });

    it("runs the commit check inside the store, after the queue admitted the commit", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const commit = deps.commit;
        deps.commit = async (target, request, meta, mayCommit) => {
            // The account changes while the commit waits in the queue.
            if (request.mutations.some((m) => m.op === "set_cells")) state.generation += 1;
            return commit(target, request, meta, mayCommit);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.table.rows[0].cells.method).toBeUndefined();
        expect(done?.result).toMatchObject({ stopped_by: "account_changed", not_written: 1 });
    });
});

describe("the table context bound for the backend", () => {
    it("refuses to plan a table whose questions name an item of an excluded library", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        state.table.columns[1].description = "Compare with u-EXCLUDED.";
        state.excluded.add("u-EXCLUDED");
        expect(await fills.plan(TARGET)).toMatchObject({ ok: false, code: "table_unavailable" });
    });

    it("stops sending once the table's context names an item of a library excluded mid-fill", async () => {
        const rows = Array.from({ length: 3 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        state.table.description = "Builds on u-LATERXCL.";
        state.respond = async (request) => {
            state.excluded.add("u-LATERXCL");
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(1);
        expect(done?.result).toMatchObject({ stopped_by: "library_excluded" });
    });

    it("never sends a row whose own fields name an item of an excluded library", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] }), itemRow("b", { documents: ["u-PDFb"] })]);
        (state.table.rows[0].cells._reference!.value as { title?: string }).title = "A reply to u-EXCLROW1";
        state.excluded.add("u-EXCLROW1");
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["b"]);
        expect(state.table.rows[0].failure?.code).toBe("library_excluded");
    });
});

describe("results", () => {
    it("counts a row as filled only when an answer of it was saved", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        state.respond = async (request) => {
            const response = answer(request);
            response.cells.method = { ...response.cells.method, evidence: [{ document: "u-ELSEWHERE", locator: "s1", quote: "q" }] } as Cell;
            return response;
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(done?.result).toMatchObject({ rows_answered: 0, answered: 0, not_written: 1 });
    });

    it("counts only the answers a commit wrote", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const gate = deferred<void>();
        state.respond = async (request) => {
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        await until(() => state.requests.length === 1, "the request");
        const edited = applyMutations(state.table, [{ op: "update_column", column: "method", description: "Another question" }]);
        if (!edited.ok) throw new Error(edited.error.message);
        state.table = edited.spec;
        gate.resolve();
        const done = await fills.wait(job.job_id);
        expect(done?.result).toMatchObject({ answered: 1, skipped_cells: { column_changed: 1 } });
    });

    it("keeps only the table's last result, so a dismissed one does not bring back an older one", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] }), itemRow("b", { documents: ["u-PDFb"] })]);
        const first = await planAndStart(fills);
        await fills.wait(first.job.job_id);
        const edited = applyMutations(state.table, [{ op: "update_column", column: "method", description: "Again?" }]);
        if (!edited.ok) throw new Error(edited.error.message);
        state.table = edited.spec;
        const second = await planAndStart(fills);
        await fills.wait(second.job.job_id);
        expect(fills.getJob(first.job.job_id)).toBeNull();
        fills.dismiss(second.job.job_id);
        expect(fills.jobForTable(TARGET)).toBeNull();
    });
});

describe("starting a plan", () => {
    it("drops cells another fill answered after the plan was made", async () => {
        const { fills } = harness([itemRow("a", { documents: ["u-PDFa"] }), itemRow("b", { documents: ["u-PDFb"] })]);
        const stale = await fills.plan(TARGET);
        if (!stale.ok) throw new Error(stale.message);
        const other = await planAndStart(fills);
        await fills.wait(other.job.job_id);
        expect(await fills.start(stale.plan.plan_id)).toMatchObject({ ok: false, code: "nothing_to_fill" });
    });

    it("drops a row removed and a question changed after planning, and never adds a row", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] }), itemRow("b", { documents: ["u-PDFb"] })]);
        const planned = await fills.plan(TARGET);
        if (!planned.ok) throw new Error(planned.message);
        const edited = applyMutations(state.table, [
            { op: "remove_rows", rows: ["b"] },
            { op: "update_column", column: "method", description: "Which method, exactly?" },
            { op: "add_rows", rows: [itemRow("c", { documents: ["u-PDFc"] })] },
        ]);
        if (!edited.ok) throw new Error(edited.error.message);
        state.table = edited.spec;
        const started = await fills.start(planned.plan.plan_id);
        if (!started.ok) throw new Error(started.message);
        const done = await fills.wait(started.job.job_id);
        expect(state.requests.map((r) => [r.row_id, r.columns.map((c) => c.id)])).toEqual([["a", ["design"]]]);
        expect(done?.result?.not_started).toEqual({ changed: 1 });
        expect(state.table.rows.find((row) => row.id === "c")!.cells.design).toBeUndefined();
    });

    it("runs a plan once and refuses a second fill of the same table", async () => {
        const { state, fills } = harness([itemRow("a")]);
        const gate = deferred<TableFillResponse>();
        state.respond = () => gate.promise;
        const first = await fills.plan(TARGET);
        const second = await fills.plan(TARGET);
        if (!first.ok || !second.ok) throw new Error("plan failed");
        const started = await fills.start(first.plan.plan_id);
        expect(started.ok).toBe(true);
        expect(await fills.start(first.plan.plan_id)).toMatchObject({ ok: false, code: "plan_not_found" });
        const refused = await fills.start(second.plan.plan_id);
        expect(refused).toMatchObject({ ok: false, code: "fill_in_progress", job_id: started.ok ? started.job.job_id : "" });
        await until(() => state.requests.length === 1, "the request");
        gate.resolve(answer(state.requests[0]));
        await fills.wait(started.ok ? started.job.job_id : "");
    });
});

describe("edits during a fill", () => {
    it("skips a row removed mid-fill and lands the rest", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] }), itemRow("b", { documents: ["u-PDFb"] })]);
        const gate = deferred<void>();
        state.respond = async (request) => {
            if (request.row_id === "a") await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        await until(() => state.requests.length === 1, "the first request");
        const edited = applyMutations(state.table, [{ op: "remove_rows", rows: ["a"] }]);
        if (!edited.ok) throw new Error(edited.error.message);
        state.table = edited.spec;
        gate.resolve();
        const done = await fills.wait(job.job_id);
        expect(state.table.rows.map((row) => row.id)).toEqual(["b"]);
        expect(state.table.rows[0].cells.method).toBeDefined();
        expect(done?.result?.skipped_cells).toEqual({ row_removed: 2 });
    });

    it("sends no queued row with a question changed while the fill ran", async () => {
        const rows = Array.from({ length: 4 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        state.respond = async (request) => {
            if (state.requests.length === 1) {
                const edited = applyMutations(state.table, [{ op: "update_column", column: "method", description: "A new question?" }]);
                if (!edited.ok) throw new Error(edited.error.message);
                state.table = edited.spec;
            }
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        // The rows still queued ask only the unchanged column.
        expect(state.requests.map((r) => r.columns.map((c) => c.id))).toEqual([["method", "design"], ["design"], ["design"], ["design"]]);
        expect(done?.result?.skipped_cells).toEqual({ column_changed: 1 });
    });

    it("sends nothing for a row removed while its document was being read", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] }), itemRow("b", { documents: ["u-PDFb"] })]);
        const read = deps.readDocument;
        deps.readDocument = async (id, options) => {
            if (id === "u-PDFa") {
                const edited = applyMutations(state.table, [{ op: "remove_rows", rows: ["a"] }]);
                if (!edited.ok) throw new Error(edited.error.message);
                state.table = edited.spec;
            }
            return read(id, options);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["b"]);
        expect(done?.result).toMatchObject({ credits_charged: 0.2, not_started: { changed: 1 } });
    });

    it("never writes an answer back after its option was renamed (column_changed)", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const gate = deferred<void>();
        state.respond = async (request) => {
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        await until(() => state.requests.length === 1, "the request");
        const renamed = applyMutations(state.table, [
            { op: "update_column", column: "design", options: [{ label: "Randomized trial" }, { label: "Observational" }] },
        ]);
        if (!renamed.ok) throw new Error(renamed.error.message);
        state.table = renamed.spec;
        gate.resolve();
        const done = await fills.wait(job.job_id);
        const design = state.table.columns.find((c) => c.id === "design")!;
        expect(design.options!.map((o) => o.label)).toEqual(["Randomized trial", "Observational"]);
        expect(state.table.rows[0].cells.design).toBeUndefined();
        expect(state.table.rows[0].cells.method).toBeDefined();
        expect(done?.result?.skipped_cells).toEqual({ column_changed: 1 });
    });

    it("skips an answer for a row whose document changed meanwhile", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const gate = deferred<void>();
        state.respond = async (request) => {
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        await until(() => state.requests.length === 1, "the request");
        const moved = applyMutations(state.table, [{ op: "update_row", row: "a", documents: ["u-OTHER"] }]);
        if (!moved.ok) throw new Error(moved.error.message);
        state.table = moved.spec;
        gate.resolve();
        const done = await fills.wait(job.job_id);
        expect(state.table.rows[0].cells.method).toBeUndefined();
        expect(done?.result?.skipped_cells).toEqual({ documents_changed: 2 });
    });
});

describe("stopping", () => {
    it("starts no new rows and writes the rows in flight", async () => {
        const rows = Array.from({ length: 6 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        fills.settings.concurrency = 3;
        const gates: Deferred<void>[] = [];
        state.respond = async (request) => {
            const gate = deferred<void>();
            gates.push(gate);
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        await until(() => state.requests.length === 3, "three rows in flight");
        expect(fills.stop(job.job_id)).toBe(true);
        expect(fills.getJob(job.job_id)?.state).toBe("stopping");
        for (const gate of gates) gate.resolve();
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(3);
        expect(done?.result).toMatchObject({ rows_answered: 3, credits_charged: 0.6, stopped_by: "stopped", not_started: { stopped: 3 } });
        expect(state.table.rows.filter((row) => row.cells.method).length).toBe(3);
    });
});

describe("the cells a job is filling", () => {
    const last = (snapshots: TableFillJobSnapshot[]) => snapshots[snapshots.length - 1];
    const userCell: Cell = { outcome: "answered", provenance: "user", value: { kind: "text", text: "Mine" } };

    it("lists rows queued, then active until their answers are saved, grouped by the columns they fill", async () => {
        const rows = [
            itemRow("a", { documents: ["u-PDFa"] }),
            itemRow("b", { documents: ["u-PDFb"], cells: { design: userCell } }),
            itemRow("c", { documents: ["u-PDFc"] }),
        ];
        const { state, fills } = harness(rows);
        const gates: Deferred<void>[] = [];
        state.respond = async (request) => {
            const gate = deferred<void>();
            gates.push(gate);
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        await until(() => state.requests.length === 1, "the first row in flight");
        expect(last(state.snapshots).cells).toEqual([
            { columns: ["method", "design"], queued: ["c"], active: ["a"] },
            { columns: ["method"], queued: ["b"], active: [] },
        ]);
        // Answered, but not saved yet: still active.
        gates[0].resolve();
        await until(() => state.requests.length === 2, "the second row in flight");
        expect(last(state.snapshots).cells).toEqual([
            { columns: ["method", "design"], queued: ["c"], active: ["a"] },
            { columns: ["method"], queued: [], active: ["b"] },
        ]);
        gates[1].resolve();
        await until(() => gates.length === 3, "the last row in flight");
        gates[2].resolve();
        const done = await fills.wait(job.job_id);
        // The last commit lets every row go before the job reads as done.
        const settled = state.snapshots.filter((snapshot) => snapshot.state === "running").pop();
        expect(settled?.cells).toEqual([]);
        expect(done?.cells).toBeUndefined();
    });

    it("drops the queued rows on Stop and keeps a row in flight until it is written", async () => {
        const rows = Array.from({ length: 4 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        const gate = deferred<void>();
        state.respond = async (request) => {
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        await until(() => state.requests.length === 1, "a row in flight");
        fills.stop(job.job_id);
        expect(last(state.snapshots).cells).toEqual([{ columns: ["method", "design"], queued: [], active: ["r0"] }]);
        gate.resolve();
        await fills.wait(job.job_id);
        expect(state.table.rows[0].cells.method).toBeDefined();
    });

    it("lets a row go when it is not sent after all", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        state.documents["u-PDFa"] = { ok: false, code: "file_missing" };
        let seen = false;
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        for (const snapshot of state.snapshots) if (snapshot.cells?.some((group) => group.active.includes("a"))) seen = true;
        expect(seen).toBe(true);
        const running = state.snapshots.filter((snapshot) => snapshot.state === "running").pop();
        expect(running?.cells).toEqual([]);
    });
});

describe("failed requests", () => {
    it("retries a network error and a 429 with the same key and the same body", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        let calls = 0;
        state.respond = async (request) => {
            calls += 1;
            if (calls === 1) throw new SessionRefreshError("Network request failed", 0, "Network Error");
            if (calls === 2) throw new ApiError(429, "Too Many Requests", "rate_limited", "rate_limited");
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.bodies).toHaveLength(3);
        expect(new Set(state.bodies).size).toBe(1);
        expect(done?.result).toMatchObject({ rows_answered: 1, credits_charged: 0.2 });
    });

    it("retries a 503, and stops the job when the server stays unavailable", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] }), itemRow("b", { documents: ["u-PDFb"] })]);
        fills.settings.maxRetries = 2;
        state.respond = async () => {
            throw new ApiError(503, "Service Unavailable", "unavailable", "unavailable");
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["a", "a", "a"]);
        expect(done?.result).toMatchObject({ stopped_by: "unavailable", not_started: { unavailable: 2 } });
        expect(state.table.rows.every((row) => !row.failure)).toBe(true);
    });

    it("stops on 402: rows in flight finish, the rest stay pending", async () => {
        const rows = Array.from({ length: 5 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        fills.settings.concurrency = 2;
        const held = deferred<void>();
        state.respond = async (request) => {
            if (request.row_id === "r0") {
                await held.promise;
                return answer(request);
            }
            throw new ApiError(402, "Payment Required", "insufficient_credits", "insufficient_credits");
        };
        const { job } = await planAndStart(fills);
        await until(() => fills.getJob(job.job_id)?.state === "stopping", "the stop");
        held.resolve();
        const done = await fills.wait(job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["r0", "r1"]);
        expect(done?.result).toMatchObject({ rows_answered: 1, stopped_by: "insufficient_credits", not_started: { insufficient_credits: 4 } });
        expect(state.table.rows[0].cells.method).toBeDefined();
        expect(state.table.rows.slice(1).every((row) => !row.cells.method && !row.failure)).toBe(true);
    });

    it("refreshes the balance after a refusal for credits that charged nothing", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        state.respond = async () => {
            throw new ApiError(402, "Payment Required", "insufficient_credits", "insufficient_credits");
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(done?.result).toMatchObject({ rows_answered: 0, credits_charged: 0, stopped_by: "insufficient_credits" });
        expect(deps.account.refreshProfile).toHaveBeenCalledTimes(1);
    });

    it("stops on price_changed before anything is charged", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] }), itemRow("b", { documents: ["u-PDFb"] })]);
        state.respond = async () => {
            throw new ApiError(409, "Conflict", "price_changed", "price_changed");
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(1);
        expect(done?.result).toMatchObject({ credits_charged: 0, stopped_by: "price_changed", not_started: { price_changed: 2 } });
    });

    it("asks for the prices again after the endpoint refused them as changed", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const pricing = vi.spyOn(deps, "pricing");
        state.respond = async () => {
            throw new ApiError(409, "Conflict", "price_changed", "price_changed");
        };
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        await fills.plan(TARGET);
        expect(pricing).toHaveBeenCalledTimes(2);
    });

    it("stops before sending more rows once the table's own library is excluded, and writes nothing more to it", async () => {
        const rows = Array.from({ length: 3 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills, deps } = harness(rows);
        let refused = false;
        deps.writeRefusal = () => (refused ? "library_excluded" : null);
        state.respond = async (request) => {
            refused = true;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(1);
        // The answer that arrived after the exclusion is not written to the excluded library.
        expect(state.table.rows.every((row) => !row.cells.method)).toBe(true);
        expect(done?.result).toMatchObject({ stopped_by: "library_excluded", not_written: 1, not_started: { library_excluded: 2 } });
        expect(done?.result?.not_started.unavailable).toBeUndefined();
    });

    it("counts a row whose document read the exclusion cut off as stopped by it, not as failed", async () => {
        const rows = Array.from({ length: 3 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills, deps } = harness(rows);
        let excluded = false;
        deps.writeRefusal = () => (excluded ? "library_excluded" : null);
        const read = deps.readDocument;
        deps.readDocument = async (documentId, options) => {
            if (documentId === "u-PDFr1") {
                excluded = true;
                throw new Error("DocumentAccessRevokedError: Document access was revoked");
            }
            return read(documentId, options);
        };
        const { job } = await planAndStart(fills);
        const done = await fills.wait(job.job_id);
        expect(state.requests.map((r) => r.row_id)).toEqual(["r0"]);
        expect(done?.result).toMatchObject({ stopped_by: "library_excluded", row_failures: {}, failed_row_ids: [], not_started: { library_excluded: 2 } });
    });

    it("fails the row on 413 as a document too large", async () => {
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        state.respond = async () => {
            throw new ApiError(413, "Payload Too Large", "too_large", "too_large");
        };
        const { job } = await planAndStart(fills);
        await fills.wait(job.job_id);
        expect(state.table.rows[0].failure?.code).toBe("document_too_large");
    });
});

describe("account replacement", () => {
    it("stops the job and writes nothing the old account's requests return", async () => {
        const rows = Array.from({ length: 4 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills, switchAccount } = harness(rows);
        fills.settings.concurrency = 2;
        const gate = deferred<void>();
        state.respond = async (request) => {
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(fills);
        await until(() => state.requests.length === 2, "two rows in flight");
        switchAccount();
        gate.resolve();
        const done = await fills.wait(job.job_id);
        expect(state.requests).toHaveLength(2);
        expect(state.table.rows.every((row) => !row.cells.method)).toBe(true);
        expect(done?.result).toMatchObject({ stopped_by: "account_changed", not_written: 2 });
    });

    it("refuses to start a plan made for another account", async () => {
        const { fills, switchAccount } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const planned = await fills.plan(TARGET);
        if (!planned.ok) throw new Error(planned.message);
        switchAccount();
        expect(await fills.start(planned.plan.plan_id)).toMatchObject({ ok: false });
    });
});

describe("an abandoned job", () => {
    it("writes nothing that settles after shutdown, a late read failure included", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const gate = deferred<void>();
        deps.readDocument = async () => {
            await gate.promise;
            throw new Error("read failed late");
        };
        await planAndStart(fills);
        await until(() => fills.jobForTable(TARGET)?.in_flight === 1, "the row in flight");
        const commits = state.commits.length;
        await fills.dispose();
        gate.resolve();
        await flush();
        await flush();
        expect(state.commits.length).toBe(commits);
        expect(state.table.rows[0].failure).toBeUndefined();
    });
});

describe("shutdown before dispatch", () => {
    it("sends no request once shutdown began while the body was being prepared", async () => {
        const { state, fills, deps } = harness([itemRow("a", { documents: ["u-PDFa"] })]);
        const fill = deps.fill;
        const gate = deferred<void>();
        let dispatched = false;
        deps.fill = async (body, assertDispatch) => {
            await gate.promise;
            assertDispatch();
            dispatched = true;
            return fill(body, () => {});
        };
        await planAndStart(fills);
        await until(() => fills.jobForTable(TARGET)?.in_flight === 1, "the row in flight");
        const disposing = fills.dispose();
        gate.resolve();
        await disposing;
        await flush();
        expect(dispatched).toBe(false);
        expect(state.requests).toHaveLength(0);
    });
});

describe("shutdown", () => {
    it("flushes the answers received and abandons requests in flight", async () => {
        const rows = Array.from({ length: 3 }, (_, i) => itemRow(`r${i}`, { documents: [`u-PDFr${i}`] }));
        const { state, fills } = harness(rows);
        fills.settings.concurrency = 2;
        const held = deferred<void>();
        state.respond = async (request) => {
            if (request.row_id === "r1") await held.promise;
            return answer(request);
        };
        await planAndStart(fills);
        await until(() => state.requests.length >= 2 && !!state.table.rows[0].documents, "requests out");
        await until(() => state.snapshots.some((s) => s.rows_done >= 1), "the first answer");
        await fills.dispose();
        expect(state.table.rows[0].cells.method).toBeDefined();
        const published = state.snapshots.length;
        held.resolve();
        await flush();
        await flush();
        expect(state.table.rows[1].cells.method).toBeUndefined();
        // Nothing of the abandoned job reaches a plugin that may have reloaded.
        expect(state.snapshots.length).toBe(published);
        // Not even a render: the next open of the table catches the snapshot up.
        expect(state.renders).toEqual([]);
    });
});

beforeEach(() => {
    vi.clearAllMocks();
});

describe("a chat run's fill_plan and fill", () => {
    const RUN = { runId: "run-1", threadId: "thread-1" };

    function request(op: "fill_plan" | "fill", fields: Record<string, unknown>): ArtifactRequest {
        return { event: "artifact_request", request_id: `${op}-${Math.random()}`, op, ...fields } as ArtifactRequest;
    }

    function context(overrides: Partial<AgentDataRequestContext> = {}): AgentDataRequestContext {
        return { receivedAt: Date.now(), reportPhase: vi.fn(), run: RUN, ...overrides };
    }

    async function plan(fills: InstanceTableFills, fields: Record<string, unknown> = {}) {
        const answer = await fills.agent.plan(request("fill_plan", { key: "u-TABLE001", ...fields }), TARGET);
        if (!answer.ok || !answer.plan) throw new Error(answer.error);
        return answer.plan;
    }

    it("answers a plan without the plugin's local identity, with the columns it answers", async () => {
        const { fills } = harness([itemRow("a"), itemRow("b", { cells: { method: { outcome: "answered", provenance: "model", value: { kind: "text", text: "x" }, documents: ["u-PDFb"] } }, documents: ["u-PDFb"] })]);
        const wire = await plan(fills, { columns: ["method"] });
        expect(wire).toMatchObject({ rows: 1, documents: 1, columns: ["method"], credits: 0.2, prices: { document: 0.2, title_abstract: 0.05 } });
        expect(wire).not.toHaveProperty("table");
        expect(wire).not.toHaveProperty("scope");
    });

    it("answers the trial of a plan it showed: its first rows, with the answered rows it reads again", async () => {
        const cell = (id: string): Cell => ({ outcome: "answered", provenance: "model", value: { kind: "text", text: "x" }, documents: [`u-PDF${id}`] });
        const rows = ["a", "b", "c", "d", "e", "f", "g"].map((id) => itemRow(id, { documents: [`u-PDF${id}`], cells: { method: cell(id) } }));
        const { fills } = harness(rows);
        const whole = await plan(fills);
        expect(whole).toMatchObject({ rows: 7, rereads: 7 });
        const trial = await plan(fills, { plan_id: whole.plan_id, limit: 5 });
        expect(trial).toMatchObject({ rows: 5, credits: 1, columns: ["design"], rereads: 5 });
        expect(trial.plan_id).not.toBe(whole.plan_id);
        // A plan of another table is not one this table can try.
        const other = await fills.agent.plan(request("fill_plan", { key: "u-TABLE002", plan_id: whole.plan_id, limit: 5 }), { libraryID: 1, key: "TABLE002" });
        expect(other).toMatchObject({ ok: false, error_code: "plan_not_found" });
    });

    it("answers a refused plan with its code", async () => {
        const { fills } = harness([itemRow("a")]);
        const answer = await fills.agent.plan(request("fill_plan", { key: "u-TABLE001", columns: ["nope"] }), TARGET);
        expect(answer).toMatchObject({ ok: false, error_code: "unknown_column" });
    });

    it("with wait, answers done with the result once the job ends, and starts it as the run's", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("b")]);
        const wire = await plan(fills);
        const answer = await fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }), context());
        expect(answer).toMatchObject({ ok: true, status: "done", progress: { state: "done", rows_total: 2, rows_done: 2 } });
        expect(answer.result).toMatchObject({ rows_answered: 2, credits_charged: 0.4 });
        expect(state.requests[0].run).toEqual({ run_id: "run-1", thread_id: "thread-1", tool_call_id: "call-1" });
        expect(state.snapshots.at(-1)?.origin).toEqual({ kind: "agent", run: { run_id: "run-1", thread_id: "thread-1", tool_call_id: "call-1" } });
    });

    it("without wait, answers running as soon as the job has started", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("b")]);
        const held = deferred<void>();
        state.respond = async (r) => {
            await held.promise;
            return answer(r);
        };
        const wire = await plan(fills);
        const answered = await fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: false }), context());
        expect(answered).toMatchObject({ ok: true, status: "running", progress: { rows_total: 2 } });
        expect(answered.result).toBeUndefined();
        held.resolve();
        await fills.wait(answered.job_id!);
    });

    it("stops the running jobs a deleted chat's runs started, and no other", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("b")]);
        const held = deferred<void>();
        state.respond = async (r) => {
            await held.promise;
            return answer(r);
        };
        const wire = await plan(fills);
        const answered = await fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: false }), context());

        expect(fills.stopForChat("thread-2")).toBe(0);
        expect(fills.getJob(answered.job_id!)?.state).toBe("running");
        expect(fills.stopForChat("thread-1")).toBe(1);
        expect(fills.getJob(answered.job_id!)?.state).toBe("stopping");
        held.resolve();
        const done = await fills.wait(answered.job_id!);
        expect(done?.result).toMatchObject({ stopped_by: "stopped" });
        expect(fills.stopForChat("thread-1")).toBe(0);
    });

    it("answers running at the safety deadline, counted from the first arrival, and the job goes on", async () => {
        let now = 1_000_000;
        const { state, fills } = harness([itemRow("a")], { agentWaitMs: () => 60_000, now: () => now });
        const held = deferred<void>();
        state.respond = async (r) => {
            await held.promise;
            return answer(r);
        };
        const wire = await plan(fills);
        // The request first arrived 59.99 s ago on this clock: little of the wait is left.
        const answered = await fills.agent.fill(
            request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }),
            context({ receivedAt: now - 59_990 }),
        );
        expect(answered).toMatchObject({ ok: true, status: "running" });
        expect(fills.getJob(answered.job_id!)?.state).toBe("running");
        // A re-sent request after a reattach keeps the first arrival: past the deadline, it answers at once.
        now += 30_000;
        const again = await fills.agent.fill(
            request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }),
            context({ receivedAt: now }),
        );
        expect(again).toMatchObject({ ok: true, status: "running", job_id: answered.job_id });
        held.resolve();
        const done = await fills.wait(answered.job_id!);
        expect(done?.state).toBe("done");
    });

    it("one tool call is one job: a re-sent fill answers from it and never starts another", async () => {
        const { state, fills } = harness([itemRow("a")]);
        const wire = await plan(fills);
        const fill = request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true });
        const [first, second] = await Promise.all([fills.agent.fill(fill, context()), fills.agent.fill({ ...fill, request_id: "again" }, context())]);
        expect(first.job_id).toBe(second.job_id);
        expect(first).toMatchObject({ status: "done" });
        expect(second).toMatchObject({ status: "done" });
        expect(state.requests).toHaveLength(1);
        // Even after the job ended.
        const third = await fills.agent.fill({ ...fill, request_id: "later" }, context());
        expect(third).toMatchObject({ ok: true, status: "done", job_id: first.job_id });
    });

    it("answers a refused start with its code, and fill_in_progress with the holder", async () => {
        const { state, fills } = harness([itemRow("a")]);
        const held = deferred<void>();
        state.respond = async (r) => {
            await held.promise;
            return answer(r);
        };
        const first = await plan(fills);
        const second = await plan(fills);
        const running = await fills.agent.fill(request("fill", { plan_id: first.plan_id, tool_call_id: "call-1", wait: false }), context());
        const refused = await fills.agent.fill(request("fill", { plan_id: second.plan_id, tool_call_id: "call-2", wait: true }), context());
        expect(refused).toMatchObject({ ok: false, error_code: "fill_in_progress", job_id: running.job_id });
        const missing = await fills.agent.fill(request("fill", { plan_id: "gone", tool_call_id: "call-3", wait: true }), context());
        expect(missing).toMatchObject({ ok: false, error_code: "plan_not_found" });
        held.resolve();
        await fills.wait(running.job_id!);
    });

    it("never answers pending work naming an excluded library's item, even of a column it does not fill", async () => {
        const answered = { outcome: "answered", provenance: "model", value: { kind: "text", text: "x" }, documents: ["u-PDFa"] } as const;
        // Row a is answered, so a column added since is pending work by name.
        const { state, fills } = harness([itemRow("a", { documents: ["u-PDFa"], cells: { method: answered } }), itemRow("b")]);
        state.table.columns.push({ id: "other", header: "Cited in u-SECRET22", type: "text", description: "?" });
        state.excluded.add("SECRET22");
        const refused = await fills.agent.plan(request("fill_plan", { key: "u-TABLE001", columns: ["method"] }), TARGET);
        expect(refused).toMatchObject({ ok: false, error_code: "table_unavailable" });
        expect(JSON.stringify(refused)).not.toContain("SECRET22");
    });

    it("keeps an excluded library's item out of a finished fill's pending work", async () => {
        const { state, fills } = harness([itemRow("a")]);
        const wire = await plan(fills);
        // A column naming an excluded item is added while the fill runs.
        state.table.columns.push({ id: "other", header: "Cited in u-SECRET22", type: "text", description: "?" });
        state.excluded.add("SECRET22");
        const answered = await fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }), context());
        expect(answered).toMatchObject({ ok: true, status: "done" });
        expect(answered.result?.pending).toBeNull();
        expect(JSON.stringify(answered)).not.toContain("SECRET22");
    });

    it("keeps a failed row id naming an excluded library's item on the device", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("u-SECRET22")]);
        state.respond = async (r) => (r.row_id === "a" ? answer(r) : { cells: {}, row_failure: { code: "no_answer", message: "No answer." }, charged: 0 });
        const wire = await plan(fills);
        state.excluded.add("SECRET22");
        const answered = await fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }), context());
        expect(answered).toMatchObject({ ok: true, status: "done" });
        expect(JSON.stringify(answered)).not.toContain("SECRET22");
    });

    it("answers a replayed fill from its result after the tab dismissed the job", async () => {
        const { fills } = harness([itemRow("a")]);
        const wire = await plan(fills);
        const fill = request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true });
        const first = await fills.agent.fill(fill, context());
        fills.dismiss(first.job_id!);
        expect(fills.getJob(first.job_id!)).toBeNull();
        const replay = await fills.agent.fill({ ...fill, request_id: "replay" }, context());
        expect(replay).toMatchObject({ ok: true, status: "done", job_id: first.job_id, request_id: "replay" });
        expect(replay.result).toEqual(first.result);
    });

    it("answers a replayed background fill from its result after the tab dismissed the job", async () => {
        const { state, fills } = harness([itemRow("a")]);
        const held = deferred<void>();
        state.respond = async (r) => {
            await held.promise;
            return answer(r);
        };
        const wire = await plan(fills);
        const fill = request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: false });
        const first = await fills.agent.fill(fill, context());
        expect(first).toMatchObject({ ok: true, status: "running" });
        held.resolve();
        await fills.wait(first.job_id!);
        fills.dismiss(first.job_id!);
        expect(fills.getJob(first.job_id!)).toBeNull();
        const replay = await fills.agent.fill({ ...fill, request_id: "replay" }, context());
        expect(replay).toMatchObject({ ok: true, status: "done", job_id: first.job_id, result: { rows_answered: 1 } });
        expect(state.requests).toHaveLength(1);
    });

    it("sends refusals with fixed text, never the service's own message", async () => {
        const { deps, fills } = harness([itemRow("a")]);
        deps.readTable = async () => {
            throw new Error('row "g42-ABCDEFGH" has no cells map');
        };
        const refused = await fills.agent.plan(request("fill_plan", { key: "u-TABLE001" }), TARGET);
        expect(refused).toMatchObject({ ok: false, error_code: "table_unavailable", error: "The table is not available for filling." });
    });

    it("sends no plan of a table whose library was excluded while it was planned", async () => {
        const { deps, fills } = harness([itemRow("a")]);
        const lookup = deps.lookupRows;
        deps.lookupRows = async (rows) => {
            deps.writeRefusal = (target) => (target.key === TARGET.key ? "library_excluded" : null);
            return lookup(rows);
        };
        // The service's own check ran before the lookup; the handler checks again after.
        const answered = await fills.agent.plan(request("fill_plan", { key: "u-TABLE001" }), TARGET);
        expect(answered).toMatchObject({ ok: false, error_code: "library_excluded" });
        expect(answered.plan).toBeUndefined();
    });

    it("sends nothing of a table whose library was excluded while it filled", async () => {
        const { deps, fills } = harness([itemRow("a")]);
        const wire = await plan(fills);
        const fill = request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true });
        await fills.agent.fill(fill, context());
        deps.writeRefusal = () => "library_excluded";
        const replay = await fills.agent.fill({ ...fill, request_id: "replay" }, context());
        expect(replay).toMatchObject({
            ok: false,
            error_code: "library_excluded",
            error: "This table is in a library Beaver cannot access.",
        });
        expect(replay.result).toBeUndefined();
    });

    it("answers a fill whose table was deleted while it filled as unavailable, with nothing of it", async () => {
        const { deps, fills } = harness([itemRow("a")]);
        const wire = await plan(fills);
        const fill = request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true });
        await fills.agent.fill(fill, context());
        deps.writeRefusal = () => "table_unavailable";
        const replay = await fills.agent.fill({ ...fill, request_id: "replay" }, context());
        expect(replay).toMatchObject({ ok: false, error_code: "table_unavailable" });
        expect(replay.result).toBeUndefined();
    });

    it("tells the model a fill stopped because the library became read-only", async () => {
        const { state, deps, fills } = harness([itemRow("a"), itemRow("b"), itemRow("c")]);
        fills.settings.commitRows = 1;
        let readOnly = false;
        deps.writeRefusal = () => (readOnly ? "read_only" : null);
        state.respond = async (r) => {
            readOnly = true;
            return answer(r);
        };
        const wire = await plan(fills);
        const answered = await fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }), context());
        expect(answered).toMatchObject({
            ok: true,
            status: "done",
            result: { stopped_by: "read_only", not_written: 1, not_started: { read_only: 2 } },
        });
    });

    it("starts each approved plan even when a model reuses the tool call id", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("b")]);
        const first = await plan(fills, { rows: ["a"] });
        const one = await fills.agent.fill(request("fill", { plan_id: first.plan_id, tool_call_id: "functions.fill_table:0", wait: true }), context());
        const second = await plan(fills, { rows: ["b"] });
        const two = await fills.agent.fill(
            request("fill", { plan_id: second.plan_id, tool_call_id: "functions.fill_table:0", wait: true }),
            context({ run: { runId: "run-2", threadId: "thread-1" } }),
        );
        expect(two.job_id).not.toBe(one.job_id);
        expect(two).toMatchObject({ ok: true, status: "done", result: { rows_answered: 1 } });
        expect(state.requests.map((r) => r.row_id)).toEqual(["a", "b"]);
    });

    it("answers a refused start shared by two arrivals with each request's own id", async () => {
        const { fills } = harness([itemRow("a")]);
        const fill = request("fill", { plan_id: "gone", tool_call_id: "call-1", wait: true });
        const [first, second] = await Promise.all([
            fills.agent.fill(fill, context()),
            fills.agent.fill({ ...fill, request_id: "again" }, context()),
        ]);
        expect(first).toMatchObject({ ok: false, error_code: "plan_not_found", request_id: fill.request_id });
        expect(second).toMatchObject({ ok: false, error_code: "plan_not_found", request_id: "again" });
    });

    it("never starts a fill whose run was stopped before the job existed", async () => {
        const { state, fills } = harness([itemRow("a")]);
        const wire = await plan(fills);
        const stopped = new AbortController();
        stopped.abort();
        const answered = await fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }), context({ runStopped: stopped.signal }));
        expect(answered).toMatchObject({ ok: false, error_code: "stopped" });
        expect(state.requests).toHaveLength(0);
        expect(fills.listJobs()).toHaveLength(0);
    });

    it("Stop response stops the fill the run waits on; rows in flight finish", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("b"), itemRow("c")]);
        const held = deferred<void>();
        state.respond = async (r) => {
            await held.promise;
            return answer(r);
        };
        const wire = await plan(fills);
        const stopped = new AbortController();
        const pending = fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }), context({ runStopped: stopped.signal }));
        await until(() => state.requests.length === 1, "the first row in flight");
        stopped.abort();
        held.resolve();
        const answered = await pending;
        expect(answered).toMatchObject({ status: "done" });
        expect(answered.result).toMatchObject({ rows_answered: 1, stopped_by: "stopped", not_started: { stopped: 2 } });
        expect(state.requests).toHaveLength(1);
    });

    it("Stop fill ends the job and a waiting fill answers done with the partial result", async () => {
        const { state, fills } = harness([itemRow("a"), itemRow("b")]);
        const held = deferred<void>();
        state.respond = async (r) => {
            await held.promise;
            return answer(r);
        };
        const wire = await plan(fills);
        const pending = fills.agent.fill(request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: true }), context());
        await until(() => state.requests.length === 1, "the first row in flight");
        const job = fills.listJobs()[0];
        fills.stop(job.job_id);
        held.resolve();
        const answered = await pending;
        expect(answered).toMatchObject({ status: "done", result: { rows_answered: 1, stopped_by: "stopped" } });
    });
});


describe("job calls", () => {
    const RUN = { runId: "run-1", threadId: "thread-1" };

    function request(op: "fill_plan" | "fill", fields: Record<string, unknown>): ArtifactRequest {
        return { event: "artifact_request", request_id: `${op}-${Math.random()}`, op, ...fields } as ArtifactRequest;
    }

    function context(overrides: Partial<AgentDataRequestContext> = {}): AgentDataRequestContext {
        return { receivedAt: Date.now(), reportPhase: vi.fn(), run: RUN, ...overrides };
    }

    async function plan(fills: InstanceTableFills) {
        const answer = await fills.agent.plan(request("fill_plan", { key: "u-TABLE001" }), TARGET);
        if (!answer.ok || !answer.plan) throw new Error(answer.error);
        return answer.plan;
    }

    function jobWait(jobId: string, timeoutSeconds = 90) {
        return {
            event: "job_wait_request" as const,
            request_id: `wait-${Math.random()}`,
            kind: "table_fill" as const,
            job_id: jobId,
            tool_call_id: "call-1",
            timeout_seconds: timeoutSeconds,
        };
    }

    /** A job started without waiting, its rows held until `held` resolves. */
    async function startHeld(h: ReturnType<typeof harness>) {
        const held = deferred<void>();
        h.state.respond = async (r) => {
            await held.promise;
            return answer(r);
        };
        const wire = await plan(h.fills);
        const started = await h.fills.agent.fill(
            request("fill", { plan_id: wire.plan_id, tool_call_id: "call-1", wait: false }),
            context(),
        );
        expect(started).toMatchObject({ ok: true, status: "running" });
        return { held, jobId: started.job_id! };
    }

    it("job_wait answers done with the job's result once the job ends", async () => {
        const h = harness([itemRow("a"), itemRow("b")]);
        const { held, jobId } = await startHeld(h);
        const waiting = h.fills.agent.waitJob(jobWait(jobId), context());
        held.resolve();
        const answered = await waiting;
        expect(answered).toMatchObject({
            type: "job_wait_response",
            job_id: jobId,
            status: "done",
            result: { kind: "table_fill", status: "done", progress: { state: "done", rows_total: 2 }, result: { rows_answered: 2 } },
        });
    });

    it("job_wait answers running at its deadline and leaves the job running", async () => {
        const now = 1_000_000;
        const h = harness([itemRow("a")], { now: () => now });
        const { held, jobId } = await startHeld(h);
        // Arrived 89.99 s ago: almost none of the 90 s wait is left.
        const answered = await h.fills.agent.waitJob(jobWait(jobId), context({ receivedAt: now - 89_990 }));
        expect(answered).toMatchObject({ status: "running" });
        expect(answered.result).toBeUndefined();
        expect(h.fills.getJob(jobId)?.state).toBe("running");
        held.resolve();
        await h.fills.wait(jobId);
    });

    it("job_wait answers not_found for a job this device does not know", async () => {
        const h = harness([itemRow("a")]);
        expect(await h.fills.agent.waitJob(jobWait("nope"), context())).toMatchObject({ status: "not_found" });
    });

    it("stopping the run during job_wait stops the job and answers once it has ended", async () => {
        const h = harness([itemRow("a"), itemRow("b"), itemRow("c")]);
        const { held, jobId } = await startHeld(h);
        const stopped = new AbortController();
        const waiting = h.fills.agent.waitJob(jobWait(jobId), context({ runStopped: stopped.signal }));
        await until(() => h.state.requests.length === 1, "the first row in flight");
        stopped.abort();
        held.resolve();
        const answered = await waiting;
        expect(answered).toMatchObject({ status: "done", result: { result: { stopped_by: "stopped", rows_answered: 1 } } });
    });

    it("a job left to its open table survives the run that waits on it being stopped", async () => {
        const h = harness([itemRow("a"), itemRow("b"), itemRow("c")]);
        const { held, jobId } = await startHeld(h);
        const stopped = new AbortController();
        const waiting = h.fills.agent.waitJob(jobWait(jobId), context({ runStopped: stopped.signal }));
        await until(() => h.state.requests.length === 1, "the first row in flight");
        h.fills.agent.release(jobId);
        stopped.abort();
        expect(h.fills.getJob(jobId)?.state).toBe("running");
        held.resolve();
        const ended = await h.fills.wait(jobId);
        expect(ended?.result).toMatchObject({ rows_answered: 3 });
        expect(ended?.result?.stopped_by ?? null).toBeNull();
        await waiting;
    });

    it("keeps an excluded library's row ids out of the job's result", async () => {
        const h = harness([itemRow("a"), itemRow("u-SECRET22")]);
        h.state.respond = async (r) => (r.row_id === "a" ? answer(r) : { cells: {}, row_failure: { code: "no_answer", message: "No answer." }, charged: 0 });
        const { job } = await planAndStart(h.fills);
        const ended = (await h.fills.wait(job.job_id))!;
        expect(JSON.stringify(h.fills.agent.jobResult(ended))).toContain("SECRET22");
        // Excluded since the job ended: the waiting window's resume sends nothing of it.
        h.state.excluded.add("SECRET22");
        expect(JSON.stringify(h.fills.agent.jobResult(ended))).not.toContain("SECRET22");
        h.deps.writeRefusal = () => "library_excluded";
        expect(h.fills.agent.jobResult(ended).result).toMatchObject({ failed_row_ids: [], pending: null });
    });
});

describe("credits a fill holds", () => {
    it("holds its plan while it runs and nothing once it ends", async () => {
        const h = harness([itemRow("a"), itemRow("b")]);
        const gate = deferred<void>();
        h.state.respond = async (request) => {
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(h.fills);
        expect(h.fills.committedCredits()).toBeCloseTo(0.4);

        // Another table planned meanwhile sees the balance less what the running fill holds.
        const other = await h.fills.plan({ libraryID: 1, key: "TABLE002" });
        expect(other.ok && other.plan.balance).toBeCloseTo(9.6);

        gate.resolve();
        const done = await h.fills.wait(job.job_id);
        // The profile is read again when the fill ends: it holds nothing more.
        expect(done?.state).toBe("done");
        expect(h.fills.committedCredits()).toBe(0);
        expect(h.deps.account.refreshProfile).toHaveBeenCalled();
    });

    it("holds nothing of a new account's balance after an account switch", async () => {
        const h = harness([itemRow("a"), itemRow("b")]);
        const gate = deferred<void>();
        h.state.respond = async (request) => {
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(h.fills);
        await until(() => h.state.requests.length === 1, "first request");
        h.switchAccount();
        // The row in flight is the old account's.
        expect(h.fills.committedCredits()).toBe(0);
        gate.resolve();
        await h.fills.wait(job.job_id);
    });

    it("drops the queued rows a stop discards", async () => {
        const h = harness([itemRow("a"), itemRow("b"), itemRow("c")]);
        const gate = deferred<void>();
        h.state.respond = async (request) => {
            await gate.promise;
            return answer(request);
        };
        const { job } = await planAndStart(h.fills);
        await until(() => h.state.requests.length === 1, "first request");
        expect(h.fills.committedCredits()).toBeCloseTo(0.6);
        h.fills.stop(job.job_id);
        // Only the row in flight can still be charged.
        expect(h.fills.committedCredits()).toBeCloseTo(0.2);
        gate.resolve();
        await h.fills.wait(job.job_id);
    });
});

describe("the balance each answered row reports", () => {
    it("updates the account and holds only the rows still to come", async () => {
        const h = harness([itemRow("a"), itemRow("b")]);
        const second = deferred<void>();
        let left = 9.8;
        h.state.respond = async (request) => {
            if (request.row_id === "b") await second.promise;
            const response = { ...answer(request), available_subscription_credits: left, available_purchased_credits: 0 };
            left -= 0.2;
            return response;
        };
        const { job } = await planAndStart(h.fills);
        await until(() => h.state.requests.length === 2, "second request");
        expect(h.deps.account.applyBalance).toHaveBeenCalledWith({ subscription: 9.8, purchased: 0 }, 1);
        // Row a's charge is in the account's balance now: only row b is held.
        expect(h.fills.committedCredits()).toBeCloseTo(0.2);
        second.resolve();
        await h.fills.wait(job.job_id);
        expect(h.fills.committedCredits()).toBe(0);
    });

    it("holds a charge whose response reported no balance (an older backend)", async () => {
        const h = harness([itemRow("a"), itemRow("b")]);
        const second = deferred<void>();
        h.state.respond = async (request) => {
            if (request.row_id === "b") await second.promise;
            return answer(request);
        };
        const { job } = await planAndStart(h.fills);
        await until(() => h.state.requests.length === 2, "second request");
        expect(h.deps.account.applyBalance).not.toHaveBeenCalled();
        expect(h.fills.committedCredits()).toBeCloseTo(0.4);
        second.resolve();
        await h.fills.wait(job.job_id);
    });
});
