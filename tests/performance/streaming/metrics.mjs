import { fixture, chunkSize, updatesPerSecond } from "./replay.mjs";

export function scenarios(rounds, quick) {
    const plan = [{ name: "warmup", count: 1, kind: "list", view: "main" }];
    function add(count, kind = "list", view = "main") {
        plan.push({ name: [kind, count, view].join("-"), count, kind, view });
    }
    for (let i = 0; i < rounds; i++) {
        const counts = i % 2 ? [4, 1] : [1, 4];
        for (const n of counts) add(n);
        if (quick) continue;
        for (const n of counts) add(n, "long");
        for (const n of counts) add(n, "list", "hidden");
        for (const n of counts) add(n, "list", "switch");
        add(4, "mixed");
    }
    // Opening another window changes resident memory and frame scheduling.
    for (let i = 0; i < rounds; i++) {
        add(4, "list", "dual");
        if (!quick) add(4, "long", "dual");
    }
    return plan;
}

const round = (n) => Math.round(n * 100) / 100;
function p95(values) {
    if (!values.length)
        throw Error("Missing observations during simultaneous text delivery");
    return round(
        values.sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1],
    );
}

export function summarize(scenario, trial) {
    const { kind, name, count, view } = scenario;
    const { arrivals, samples, after } = trial;
    const chunks = Math.ceil(fixture(kind).length / chunkSize);
    if (
        trial.name !== name ||
        arrivals.length !== count ||
        arrivals.some((a) => a.length !== chunks)
    )
        throw Error("Unexpected stream or update count for " + name);
    const start = Math.max(...arrivals.map((a) => a[0]));
    const end = Math.min(...arrivals.map((a) => a.at(-1)));
    if (end - start < (0.9 * (chunks - 1) * 1000) / updatesPerSecond)
        throw Error("Insufficient overlap for " + name);
    const active = samples.filter((s) => s.at >= start && s.at <= end);
    if (active.length < 2) throw Error("Insufficient CPU samples");
    if (
        !samples
            .concat(after)
            .every((s) =>
                [s.at, s.cpu, s.memory, s.heap].every(Number.isFinite),
            )
    )
        throw Error("Missing process measurements");
    const first = active[0],
        last = active.at(-1);
    const during = (entries) =>
        entries
            .filter(([t]) => t >= start && t <= end)
            .map(([, value]) => value);
    const frames = during(trial.frames);
    const interactions = during(
        view === "switch" ? trial.switches : trial.inputs,
    );
    const growth = (key) =>
        round(Math.max(...samples.map((s) => s[key])) - samples[0][key]);
    return {
        name,
        overlapMs: round(end - start),
        cpuPct: round((100 * (last.cpu - first.cpu)) / (last.at - first.at)),
        frameP95: p95(frames),
        maxFrame: round(Math.max(...frames)),
        stalls: frames.filter((t) => t >= 50).length,
        tickP95: p95(during(trial.ticks)),
        editsOrClicks: interactions.length,
        editP95: view === "switch" ? null : p95(interactions),
        switchP95: view === "switch" ? p95(interactions) : null,
        peakMiB: growth("memory"),
        heapPeakMiB: growth("heap"),
        afterMiB: round(after.memory - samples[0].memory),
    };
}
