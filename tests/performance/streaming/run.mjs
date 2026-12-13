/* global process, console, setTimeout, clearTimeout */
import { execFileSync, spawn } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { cpus, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { build, install } from "./build.mjs";
import { replayServer, fixture, charsPerMs } from "./replay.mjs";
import { scenarios, summarize } from "./metrics.mjs";

const { values } = parseArgs({
    options: {
        quick: { type: "boolean" },
        release: { type: "boolean" },
        rounds: { type: "string", default: "1" },
        output: { type: "string" },
    },
});
const rounds = Number(values.rounds);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 20)
    throw Error("Use --rounds 1 through 20");
const mode = values.release ? "production" : "development";
const binary =
    process.env.ZOTERO_BIN || "/Applications/Zotero.app/Contents/MacOS/zotero";
if (!existsSync(binary)) throw Error("Set ZOTERO_BIN to the Zotero executable");
if (values.output && existsSync(values.output))
    throw Error("Choose a new --output file");
const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
}).trim();
const dirty = !!execFileSync("git", ["status", "--porcelain"], {
    encoding: "utf8",
}).trim();
const dir = mkdtempSync(join(tmpdir(), "beaver-stream-"));
const profile = join(dir, "profile"),
    data = join(dir, "data"),
    result = join(dir, "result.json");
let server, child;
let interrupted = false;
const stop = () => {
    interrupted = true;
    child?.kill();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
try {
    server = await replayServer();
    const cwd = build(dir, server.origin, mode);
    const fixtures = Object.fromEntries(
        ["list", "mixed", "long"].map((k) => [k, fixture(k)]),
    );
    const plan = scenarios(rounds, values.quick);
    install(cwd, profile, {
        origin: server.origin,
        result,
        scenarios: plan,
        fixtures,
        charsPerMs,
    });
    mkdirSync(data);
    const prefs = {
        "extensions.autoDisableScopes": 0,
        "extensions.enabledScopes": 15,
        "extensions.zotero.firstRun2": false,
        "extensions.zotero.firstRun.skipFirefoxProfileAccessCheck": true,
        "extensions.zotero.sync.autoSync": false,
        "extensions.zotero.sync.reminder.setUp.enabled": false,
        "extensions.zotero.automaticScraperUpdates": false,
        "extensions.zotero.retractions.enabled": false,
        "extensions.zotero.httpServer.enabled": false,
        "extensions.zotero.useDataDir": true,
        "extensions.zotero.dataDir": data,
        "app.update.enabled": false,
        "app.update.auto": false,
        "extensions.update.enabled": false,
    };
    writeFileSync(
        join(profile, "prefs.js"),
        Object.entries(prefs)
            .map(
                ([key, value]) =>
                    `user_pref("${key}",${JSON.stringify(value)});\n`,
            )
            .join(""),
    );
    child = spawn(
        binary,
        ["-profile", profile, "-no-remote", "-datadir", data],
        { stdio: "ignore" },
    );
    const exited = new Promise((resolve) =>
        child.once("exit", resolve).once("error", resolve),
    );
    try {
        console.log("Running in disposable Zotero. Keep both windows visible.");
        const deadline = Date.now() + 60000 + plan.length * 30000;
        while (!existsSync(result)) {
            if (
                interrupted ||
                !child.pid ||
                child.exitCode !== null ||
                child.signalCode
            )
                throw Error("Zotero stopped");
            if (Date.now() > deadline)
                throw Error("Timed out waiting for Zotero");
            await sleep(250);
        }
        const report = JSON.parse(readFileSync(result, "utf8"));
        if (report.error) throw Error(report.error);
        const summary = plan
            .map((scenario, i) => summarize(scenario, report.trials[i]))
            .slice(1);
        const output = {
            revision,
            dirty,
            mode,
            os: platform() + " " + release(),
            cpu: cpus()[0].model,
            memory: totalmem(),
            summary,
            ...report,
        };
        console.log(revision, report.zotero, report.width + "px sidebar");
        console.table(summary);
        console.log(
            "After closing the second window and idling 5s:",
            Math.round(report.idle.memory),
            "MiB",
        );
        if (values.output)
            writeFileSync(
                values.output,
                JSON.stringify(output, null, 2) + "\n",
                { flag: "wx", mode: 0o600 },
            );
    } finally {
        child.kill();
        const force = setTimeout(() => child.kill("SIGKILL"), 10000);
        await exited;
        clearTimeout(force);
    }
} finally {
    server?.close();
    rmSync(dir, { recursive: true, force: true });
}
