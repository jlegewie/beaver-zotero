import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
    store: undefined as any,
    session: undefined as any,
    cleanup: undefined as any,
    history: vi.fn(),
    activity: vi.fn(),
    generation: 0,
    writer: undefined as unknown,
}));
vi.mock("../../../react/store", () => ({
    store: {
        get: (...a: any[]) => state.store.get(...a),
        set: (...a: any[]) => state.store.set(...a),
        sub: (...a: any[]) => state.store.sub(...a),
    },
}));
vi.mock("../../../react/atoms/profile", async () => ({
    accountGenerationAtom: (await import("jotai")).atom(0),
}));
vi.mock("../../../src/services/agentRuns/threadWriter", () => ({
    currentWriter: () => state.writer,
}));
vi.mock("../../../react/agents/toolResultProcessing", () => ({
    processToolReturnResults: vi.fn(),
}));
vi.mock("../../../react/compat/legacyToolResults", () => ({
    upgradeToolReturn: vi.fn(),
}));
vi.mock("@beaver/agent-core/transport/credentials", () => ({
    getCredentialGeneration: () => state.generation,
}));
vi.mock("@beaver/agent-core/run-state/loadThreadRuns", () => ({
    loadThreadRuns: state.history,
}));
vi.mock("@beaver/agent-core/platform/logger", () => ({ logger: vi.fn() }));
vi.mock("@beaver/agent-core/transport/agentService", () => ({
    agentRunService: { getThreadActivity: state.activity },
}));
import { admissionUnreachableAtom, attachThreadAdmission, describeAdmissionWait, refreshThreadAdmission, UNREACHABLE_AFTER_FAILURES } from "../../../react/runtime/threadAdmission";
import { beginAgentActionsReadAtom, historyReadSupersededAtom } from "../../../src/services/agentRuns/chatAgentActions";
import { keepLocalFailuresOnSettle, threadAdmissionAtom, serverThreadBlockedAtom } from "../../../src/services/agentRuns/threadAdmission";
import {
    activeRunAtom,
    currentThreadIdAtom,
    threadRunsAtom,
} from "@beaver/agent-core/run-state/atoms";
import {
    reattachResolutionAtom,
    runReplacementNotesAtom,
} from "@beaver/agent-core/run-state/runResolution";
import {
    RUN_FINISHED_BEFORE_STOP_NOTE,
    RUN_FINISHED_WHILE_DISCONNECTED_NOTE,
} from "@beaver/agent-core/transport/connectionFailure";
import { threadNavigationSeqAtom } from "../../../react/atoms/threadNavigation";
import { accountGenerationAtom } from "../../../react/atoms/profile";
import { installSessionPort } from "../../../src/services/agentRuns/runSession";
import { idleTransport, openChatSession } from "../../helpers/windowRunSession";

beforeEach(() => {
    vi.useFakeTimers();
    state.session = openChatSession({ agentService: idleTransport() });
    state.store = state.session.store;
    state.generation = 0;
    state.writer = undefined;
    state.history.mockReset();
    state.activity.mockReset();
    (Zotero as any).Beaver = {
        runtime: {
            publish: vi.fn(),
            addWindowCleanup: (runtime: any, fn: any) => {
                state.cleanup = () => {
                    runtime.status = "closing";
                    fn();
                };
            },
        },
        presence: { getSnapshot: () => ({ history: {} }) },
    };
    attachThreadAdmission({
        id: "test",
        status: "ready",
        hostWindow: { setTimeout, clearTimeout },
    } as any);
    state.store.set(currentThreadIdAtom, "thread");
    state.store.set(threadAdmissionAtom, {
        threadId: "thread",
        tailRunId: "old",
        activity: { state: "active", run_id: "reserved" },
    });
});
afterEach(() => {
    state.cleanup();
    vi.useRealTimers();
});
const busy = { tail_run_id: "old", activity: { state: "active", run_id: "reserved" } };
const settled = {
    runs: [],
    citations: [],
    agentActions: [],
    tailRunId: "new",
    activity: { state: "idle", run_id: null },
};
it("polls activity with backoff and loads the history once after settlement", async () => {
    state.activity
        .mockResolvedValueOnce(busy)
        .mockResolvedValueOnce({ tail_run_id: "new", activity: { state: "idle", run_id: null } });
    state.history.mockResolvedValueOnce(settled);
    await vi.advanceTimersByTimeAsync(500);
    expect(state.activity).toHaveBeenCalledWith("thread", 5000);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(true);
    expect(state.history).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(999);
    expect(state.activity).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.activity).toHaveBeenCalledTimes(2);
    expect(state.history).toHaveBeenCalledTimes(1);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(false);
    expect(state.store.get(threadAdmissionAtom).tailRunId).toBe("new");
    await vi.advanceTimersByTimeAsync(10000);
    expect(state.activity).toHaveBeenCalledTimes(2);
    expect(state.history).toHaveBeenCalledTimes(1);
});
it("records the busy tail without loading history and supersedes older reads", async () => {
    const earlier = state.store.set(beginAgentActionsReadAtom);
    state.activity.mockResolvedValueOnce({ ...busy, tail_run_id: "running" });
    await vi.advanceTimersByTimeAsync(500);
    expect(state.store.get(threadAdmissionAtom)).toMatchObject({
        threadId: "thread",
        tailRunId: "running",
        activity: { state: "active", run_id: "reserved" },
    });
    expect(state.history).not.toHaveBeenCalled();
    expect(state.store.set(historyReadSupersededAtom, earlier)).toBe(true);
});
it("does not block a chat again with an active read that another window's settle overtook", async () => {
    let finish!: (data: any) => void;
    state.activity.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(500);
    // Another window that shows the chat settles it while this read is out.
    state.store.set(threadAdmissionAtom, { threadId: "thread", tailRunId: "new", activity: { state: "idle", run_id: null } });
    finish(busy);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(false);
    expect(state.store.get(threadAdmissionAtom).tailRunId).toBe("new");
});
it("keeps polling when the history load finds the thread active again", async () => {
    state.activity.mockResolvedValue({ tail_run_id: "old", activity: { state: "idle", run_id: null } });
    state.history
        .mockResolvedValueOnce({ ...settled, tailRunId: "old", activity: { state: "active", run_id: "next" } })
        .mockResolvedValueOnce(settled);
    await vi.advanceTimersByTimeAsync(500);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.history).toHaveBeenCalledTimes(2);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(false);
});
it("does not treat a failed read as idle and stops all timers on detach", async () => {
    state.activity.mockRejectedValue(new Error("offline"));
    await vi.advanceTimersByTimeAsync(500);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(true);
    expect(state.history).not.toHaveBeenCalled();
    state.cleanup();
    await vi.advanceTimersByTimeAsync(20000);
    expect(state.activity).toHaveBeenCalledTimes(1);
});
it("finishes an in-flight poll after disposal without reading the released port or restarting", async () => {
    let finish!: (data: typeof busy) => void;
    state.activity.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const poll = refreshThreadAdmission();
    state.cleanup();
    installSessionPort(null);
    finish(busy);
    await poll;
    await vi.advanceTimersByTimeAsync(20000);
    expect(state.activity).toHaveBeenCalledTimes(1);
    expect(state.history).not.toHaveBeenCalled();
});
it("treats a server without admission metadata as unsettled", async () => {
    state.activity.mockResolvedValue({});
    await vi.advanceTimersByTimeAsync(500);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(true);
    expect(state.history).not.toHaveBeenCalled();
});
it.each(["navigation", "account"])(
    "ignores a late activity read after %s changes",
    async (change) => {
        let finish!: (data: any) => void;
        state.activity.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        await vi.advanceTimersByTimeAsync(500);
        if (change === "navigation")
            state.store.set(threadNavigationSeqAtom, 1);
        else state.generation++;
        finish({ tail_run_id: "late", activity: { state: "active", run_id: "late" } });
        await vi.advanceTimersByTimeAsync(0);
        expect(state.history).not.toHaveBeenCalled();
        expect(state.store.get(threadAdmissionAtom)?.tailRunId).not.toBe(
            "late",
        );
    },
);
it.each(["navigation", "account"])(
    "applies a late history response after %s changes only while the session's chat and account stand",
    async (change) => {
        state.activity.mockResolvedValue({ tail_run_id: "old", activity: { state: "idle", run_id: null } });
        let finish!: (data: any) => void;
        state.history.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        await vi.advanceTimersByTimeAsync(500);
        // The settle is the session's: the window opening another chat
        // leaves it to finish for the windows that still show the chat.
        if (change === "navigation")
            state.store.set(threadNavigationSeqAtom, 1);
        else state.generation++;
        finish({
            runs: [{ id: "late" }],
            citations: [],
            agentActions: [],
            tailRunId: "late",
            activity: { state: "idle", run_id: null },
        });
        await vi.advanceTimersByTimeAsync(0);
        const settled = change === "navigation";
        expect(state.store.get(threadRunsAtom)).toEqual(settled ? [{ id: "late" }] : []);
        expect(state.store.get(threadAdmissionAtom)?.tailRunId === "late").toBe(settled);
    },
);

/** Fail every read until the chat is reported unreachable; returns the reads made. */
async function failUntilUnreachable(): Promise<number> {
    state.activity.mockRejectedValue(new Error("offline"));
    // 500 ms, then doubling to the 5 s cap: 0.5 + 1 + 2 + 4 + 5 s.
    await vi.advanceTimersByTimeAsync(12500);
    return state.activity.mock.calls.length;
}

it("reports the server unreachable after repeated failed reads, and keeps the chat blocked", async () => {
    state.activity.mockRejectedValue(new Error("offline"));
    await vi.advanceTimersByTimeAsync(7500);
    expect(state.activity).toHaveBeenCalledTimes(UNREACHABLE_AFTER_FAILURES - 1);
    expect(state.store.get(admissionUnreachableAtom)).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.activity).toHaveBeenCalledTimes(UNREACHABLE_AFTER_FAILURES);
    expect(state.store.get(admissionUnreachableAtom)).toBe(true);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(true);
    // Polling goes on in the background.
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.activity).toHaveBeenCalledTimes(UNREACHABLE_AFTER_FAILURES + 1);
});
it("reports a server that never answers as unreachable, one bounded read at a time", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    // Each read hangs until the deadline the poller gives it expires.
    state.activity.mockImplementation((_id: string, timeoutMs: number) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise((_, reject) =>
            setTimeout(() => {
                inFlight--;
                reject(new Error("timed out"));
            }, timeoutMs),
        );
    });
    // Five reads of 5 s each, with the backoff between them.
    await vi.advanceTimersByTimeAsync(5 * 5000 + 12500);
    expect(state.activity.mock.calls.length).toBeGreaterThanOrEqual(UNREACHABLE_AFTER_FAILURES);
    expect(state.activity.mock.calls.every(([, timeoutMs]) => timeoutMs === 5000)).toBe(true);
    expect(maxInFlight).toBe(1);
    expect(state.store.get(admissionUnreachableAtom)).toBe(true);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(true);
});
it("restores the normal state on the first successful read", async () => {
    await failUntilUnreachable();
    expect(state.store.get(admissionUnreachableAtom)).toBe(true);
    state.activity.mockResolvedValue(busy);
    await vi.advanceTimersByTimeAsync(5000);
    expect(state.store.get(admissionUnreachableAtom)).toBe(false);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(true);
});
it("re-reads at once on refresh and restarts the backoff", async () => {
    const reads = await failUntilUnreachable();
    state.activity.mockResolvedValue(busy);
    await refreshThreadAdmission();
    expect(state.activity).toHaveBeenCalledTimes(reads + 1);
    expect(state.store.get(admissionUnreachableAtom)).toBe(false);
    // The next read follows the first backoff step, not the 5 s cap.
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.activity).toHaveBeenCalledTimes(reads + 2);
});
it("keeps reporting the server unreachable when a refresh fails too", async () => {
    const reads = await failUntilUnreachable();
    await refreshThreadAdmission();
    expect(state.activity).toHaveBeenCalledTimes(reads + 1);
    expect(state.store.get(admissionUnreachableAtom)).toBe(true);
});
it("forgets failed reads when the account changes", async () => {
    await failUntilUnreachable();
    state.store.set(accountGenerationAtom, 1);
    expect(state.store.get(admissionUnreachableAtom)).toBe(false);
});
it("leaves the chat's admission to its session when the window opens another chat", async () => {
    await failUntilUnreachable();
    // The chat left goes on in its session, which other windows may show.
    state.store.set(threadNavigationSeqAtom, 1);
    expect(state.store.get(admissionUnreachableAtom)).toBe(true);
});
it("keeps the reason while the server still reports the run active, and drops it once idle", async () => {
    state.store.set(threadAdmissionAtom, {
        threadId: "thread",
        tailRunId: "old",
        activity: { state: "unknown", run_id: null },
        reason: "stop_unconfirmed",
    });
    state.activity
        .mockResolvedValueOnce(busy)
        .mockResolvedValueOnce({ tail_run_id: "new", activity: { state: "idle", run_id: null } });
    state.history.mockResolvedValueOnce(settled);
    await vi.advanceTimersByTimeAsync(500);
    expect(state.store.get(threadAdmissionAtom)).toMatchObject({
        activity: { state: "active" },
        reason: "stop_unconfirmed",
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.store.get(serverThreadBlockedAtom)).toBe(false);
    expect(state.store.get(threadAdmissionAtom).reason).toBeUndefined();
});
describe("presence bar wording", () => {
    const unknown = { state: "unknown", run_id: null } as const;
    const active = { state: "active", run_id: "r" } as const;
    it.each([
        [unknown, "reattach_failed", "Checking what happened to this response…"],
        [active, "reattach_failed", "A response is still running in this chat"],
        [unknown, "stop_unconfirmed", "Confirming the stop with Beaver…"],
        [active, "stop_unconfirmed", "Confirming the stop with Beaver…"],
        [unknown, "stopping_previous", "Stopping the previous response…"],
        [active, undefined, "A response is still running in this chat"],
        [unknown, undefined, "Checking whether a response is still running…"],
    ] as const)("%o with reason %s reads %s", (activity, reason, text) => {
        expect(describeAdmissionWait({ activity, reason })).toBe(text);
    });
    it("never says a response is running before the server reported it active", () => {
        for (const reason of [undefined, "reattach_failed", "stop_unconfirmed", "stopping_previous"] as const)
            expect(describeAdmissionWait({ activity: unknown, reason })).not.toMatch(/still running in/);
    });
    it("names an unreachable server whatever the reason", () => {
        expect(describeAdmissionWait({ activity: active, reason: "stop_unconfirmed" }, true)).toBe(
            "Beaver can't be reached. Check your connection.",
        );
    });
});
it("keeps polling after a round skipped while this window writes to the chat", async () => {
    state.writer = {};
    await vi.advanceTimersByTimeAsync(500);
    expect(state.activity).not.toHaveBeenCalled();
    state.writer = undefined;
    state.activity.mockResolvedValue(busy);
    await vi.advanceTimersByTimeAsync(1000);
    expect(state.activity).toHaveBeenCalledTimes(1);
    // A refresh still reads at once.
    await refreshThreadAdmission();
    expect(state.activity).toHaveBeenCalledTimes(2);
});
describe("settling a run this window lost track of", () => {
    const settleWith = async (runs: unknown[]) => {
        state.store.set(threadAdmissionAtom, {
            threadId: "thread",
            tailRunId: "old",
            activity: { state: "unknown", run_id: null },
            reason: "reattach_failed",
        });
        state.activity.mockResolvedValueOnce({ tail_run_id: "run", activity: { state: "idle", run_id: null } });
        state.history.mockResolvedValueOnce({ ...settled, runs });
        await vi.advanceTimersByTimeAsync(500);
    };

    it("notes a run shown as disconnected that the server completed, and ends the resolution", async () => {
        state.store.set(activeRunAtom, {
            id: "run",
            status: "error",
            error: { type: "connection_error", message: "lost" },
        } as any);
        state.store.set(reattachResolutionAtom, { threadId: "thread", runId: "run", since: Date.now() });
        keepLocalFailuresOnSettle(state.session, "thread");
        await settleWith([{ id: "run", status: "completed" }]);
        expect(state.store.get(activeRunAtom)).toBeNull();
        expect(state.store.get(runReplacementNotesAtom).get("run")).toBe(RUN_FINISHED_WHILE_DISCONNECTED_NOTE);
        expect(state.store.get(reattachResolutionAtom)).toBeNull();
    });

    it("notes a stopped run the server completed before the stop arrived", async () => {
        state.store.set(threadRunsAtom, [{ id: "run", status: "canceled" }] as any);
        keepLocalFailuresOnSettle(state.session, "thread");
        await settleWith([{ id: "run", status: "completed" }]);
        expect(state.store.get(runReplacementNotesAtom).get("run")).toBe(RUN_FINISHED_BEFORE_STOP_NOTE);
    });

    it("adds no note to an ordinary reload, and forgets notes when the account changes", async () => {
        state.store.set(threadRunsAtom, [{ id: "run", status: "canceled" }] as any);
        await settleWith([{ id: "run", status: "completed" }]);
        expect(state.store.get(runReplacementNotesAtom).size).toBe(0);
        state.store.set(runReplacementNotesAtom, new Map([["run", "note"]]));
        state.store.set(reattachResolutionAtom, { threadId: "thread", runId: "run", since: 0 });
        state.store.set(accountGenerationAtom, 1);
        expect(state.store.get(runReplacementNotesAtom).size).toBe(0);
        expect(state.store.get(reattachResolutionAtom)).toBeNull();
    });

    it("keeps resolving while the server reports the run still active", async () => {
        state.store.set(reattachResolutionAtom, { threadId: "thread", runId: "run", since: Date.now() });
        state.store.set(threadAdmissionAtom, {
            threadId: "thread",
            tailRunId: "old",
            activity: { state: "unknown", run_id: null },
            reason: "reattach_failed",
        });
        state.activity.mockResolvedValueOnce(busy);
        await vi.advanceTimersByTimeAsync(500);
        expect(state.store.get(reattachResolutionAtom)).not.toBeNull();
        expect(state.history).not.toHaveBeenCalled();
    });
});
it("reports the server unreachable on the first failed read after a failed reattach stops checking", async () => {
    state.store.set(reattachResolutionAtom, { threadId: "thread", runId: "run", since: Date.now() });
    state.store.set(threadAdmissionAtom, {
        threadId: "thread",
        tailRunId: "old",
        activity: { state: "unknown", run_id: null },
        reason: "reattach_failed",
    });
    state.activity.mockRejectedValue(new Error("offline"));
    // Reads at 0.5, 1.5 and 3.5 s fail inside the checking window.
    await vi.advanceTimersByTimeAsync(3500);
    expect(state.activity).toHaveBeenCalledTimes(3);
    expect(state.store.get(admissionUnreachableAtom)).toBe(false);
    // The window has passed by the next read, the fourth.
    state.store.set(reattachResolutionAtom, { threadId: "thread", runId: "run", since: Date.now() - 20_000 });
    await vi.advanceTimersByTimeAsync(4000);
    expect(state.activity).toHaveBeenCalledTimes(4);
    expect(UNREACHABLE_AFTER_FAILURES).toBeGreaterThan(4);
    expect(state.store.get(admissionUnreachableAtom)).toBe(true);
});
