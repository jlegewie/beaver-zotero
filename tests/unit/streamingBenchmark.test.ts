import { expect, it } from "vitest";
import { scenarios, summarize } from "../performance/streaming/metrics.mjs";
import { fixture } from "../performance/streaming/replay.mjs";

const scenario = { name: "list-4-main", count: 4, kind: "list", view: "main" };

function trial() {
    const chunks = Math.ceil(fixture("list").length / 4);
    return {
        name: scenario.name,
        arrivals: [0, 10, 20, 30].map((offset) =>
            Array.from({ length: chunks }, (_, i) => offset + (i * 1000) / 150),
        ),
        samples: [
            { at: 0, cpu: 0, memory: 80, heap: 50 },
            { at: 100, cpu: 80, memory: 100, heap: 80 },
            { at: 300, cpu: 180, memory: 90, heap: 60 },
        ],
        after: { at: 7700, cpu: 3000, memory: 82, heap: 55 },
        frames: [
            [20, 90],
            [40, 16],
            [60, 52],
            [10000, 120],
        ],
        ticks: [[50, 10]],
        inputs: [
            [10, 80],
            [90, 35],
        ],
    };
}

it("uses the common delivery interval for interactions, frames and CPU", () => {
    expect(summarize(scenario, trial())).toMatchObject({
        cpuPct: 50,
        stalls: 1,
        maxFrame: 52,
        frameP95: 52,
        editsOrClicks: 1,
        editP95: 35,
        peakMiB: 20,
        heapPeakMiB: 30,
        afterMiB: 2,
    });
});

it("rejects a missing update, inadequate overlap or missing input samples", () => {
    const dropped = trial();
    dropped.arrivals[2].pop();
    expect(() => summarize(scenario, dropped)).toThrow(/update count/);
    const late = trial();
    late.arrivals[2] = late.arrivals[2].map((at) => at + 1500);
    expect(() => summarize(scenario, late)).toThrow(/overlap/);
    expect(() => summarize(scenario, { ...trial(), inputs: [] })).toThrow(
        /observations/,
    );
});

it("keeps the second window out of all single-window rounds", () => {
    const plan = scenarios(2, false);
    expect(plan.filter(({ name }) => name === "warmup")).toHaveLength(1);
    expect(plan.slice(-4).map(({ name }) => name)).toEqual([
        "list-4-dual",
        "long-4-dual",
        "list-4-dual",
        "long-4-dual",
    ]);
    expect(plan.slice(0, -4).every(({ view }) => view !== "dual")).toBe(true);
});
