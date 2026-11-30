/**
 * The chat side of table fills against a fake fill service: the answers a
 * job call sends.
 */
import { describe, expect, it } from "vitest";
import type { TableFillJobSnapshot, TableFillResult } from "@beaver/agent-core/protocol/tableFillProtocol";
import type { WSJobWaitResponse } from "@beaver/agent-core/protocol/jobCallProtocol";
import { AgentTableFills } from "../../../src/services/tableFills/agentFill";
import type { InstanceTableFills } from "../../../src/services/tableFills/service";

function result(overrides: Partial<TableFillResult> = {}): TableFillResult {
    return {
        rows_answered: 2,
        answered: 4,
        not_reported: 0,
        from_title_abstract: 0,
        documents_read: 2,
        credits_charged: 3,
        row_failures: { extraction_failed: 1 },
        failed_row_ids: ["row-3"],
        not_started: {},
        not_written: 0,
        skipped_cells: {},
        pending: { columns: [], rows: 1 } as any,
        ...overrides,
    };
}

function snapshot(jobId: string, overrides: Partial<TableFillJobSnapshot> = {}): TableFillJobSnapshot {
    return {
        job_id: jobId,
        plan_id: "plan-1",
        table: { libraryID: 1, key: "TABLE001", title: "Papers" },
        origin: "chat",
        state: "done",
        rows_total: 3,
        rows_done: 3,
        rows_failed: 1,
        in_flight: 0,
        credits_charged: 3,
        credits_planned: 3,
        balance: null,
        started_at: 0,
        seconds_left: null,
        result: result(),
        ...overrides,
    } as TableFillJobSnapshot;
}

function agent(jobs: Record<string, TableFillJobSnapshot>, refusal: string | null = null): AgentTableFills {
    const fills = {
        getJob: (jobId: string) => jobs[jobId] ?? null,
        sendable: () => true,
        tableRefusal: () => refusal,
    } as unknown as InstanceTableFills;
    return new AgentTableFills(fills);
}

/** The `done` answer the client sent when the job ended, as the thread stores it. */
function storedAnswer(jobId: string): WSJobWaitResponse {
    return agent({}).doneAnswer(snapshot(jobId), "resume-tc-1");
}

describe("resending a stored fill answer", () => {
    it("rebuilds it from the job while this device knows it", () => {
        const known = snapshot("job-1", { result: result({ rows_answered: 9 }) });

        const answer = agent({ "job-1": known }).resendAnswer(storedAnswer("job-1"));

        expect(answer.request_id).toBe("resume-tc-1");
        expect(answer.result?.result.rows_answered).toBe(9);
        expect(answer.result?.result.failed_row_ids).toEqual(["row-3"]);
    });

    it("sends only counts for a job whose table's library was excluded since", () => {
        const answer = agent({ "job-1": snapshot("job-1") }, "library_excluded").resendAnswer(storedAnswer("job-1"));

        expect(answer.result?.result.failed_row_ids).toEqual([]);
        expect(answer.result?.result.pending).toBeNull();
        expect(answer.result?.result.rows_answered).toBe(2);
    });

    it("sends only counts for a job this device no longer knows", () => {
        const answer = agent({}).resendAnswer(storedAnswer("job-gone"));

        expect(answer.job_id).toBe("job-gone");
        expect(answer.result?.result.failed_row_ids).toEqual([]);
        expect(answer.result?.result.pending).toBeNull();
        expect(answer.result?.result.credits_charged).toBe(3);
    });
});
