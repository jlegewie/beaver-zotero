/* global Zotero, IOUtils, ChromeUtils, Components, Services */
// Runs only inside the benchmark's disposable bootstrap scope.
async function benchmark({ origin, result, scenarios, fixtures, charsPerMs }) {
    const b = Zotero.Beaver,
        runs = b.agentRuns;
    const w = Zotero.getMainWindow();
    const now = () => w.performance.now();
    const sleep = (ms) => new Promise((resolve) => w.setTimeout(resolve, ms));
    const frame = () =>
        new Promise((resolve, reject) => {
            const timer = w.setTimeout(
                () =>
                    reject(
                        Error(
                            "No animation frame for 8s. Keep Zotero visible.",
                        ),
                    ),
                8000,
            );
            w.requestAnimationFrame(() => {
                w.clearTimeout(timer);
                resolve(now());
            });
        });
    const root = (win) => win.document.querySelector("#beaver-pane-sidebar");
    const editor = () => root(w).querySelector("[contenteditable=true]");
    const command = (win, name, body = {}) =>
        b.runtime.dispatchWindowCommand("/beaver/test/" + name, {
            windowId: b.runtime.getWindow(win).id,
            ...body,
        });
    const save = (data) =>
        IOUtils.writeUTF8(result, JSON.stringify(data), {
            tmpPath: result + ".tmp",
        });
    async function wait(test, label) {
        const end = now() + 8000;
        while (!test()) {
            if (now() > end) throw Error("Timed out waiting for " + label);
            await frame();
        }
    }
    async function open(win) {
        await wait(
            () => b.runtime.getWindow(win)?.status === "ready",
            "window",
        );
        if (!root(win)?.clientWidth)
            win.document.getElementById("zotero-beaver-tb-chat-toggle").click();
        await wait(
            () => root(win)?.querySelector("[contenteditable=true]"),
            "chat editor",
        );
    }
    async function sample() {
        const info = await ChromeUtils.requestProcInfo();
        return {
            at: now(),
            cpu: info.cpuTime / 1e6,
            memory: info.memory / 1048576,
            heap:
                Components.classes[
                    "@mozilla.org/memory-reporter-manager;1"
                ].getService(Components.interfaces.nsIMemoryReporterManager)
                    .heapAllocated / 1048576,
        };
    }
    async function edit(letter) {
        const input = editor(),
            lex = input.__lexicalEditor,
            expected = input.textContent + letter;
        const key = [...lex._commands.keys()].find(
            (k) => k.type === "CONTROLLED_TEXT_INSERTION_COMMAND",
        );
        const start = now();
        if (!key || !lex.dispatchCommand(key, letter))
            throw Error("Composer rejected insertion");
        await frame();
        const end = await frame();
        if (input.textContent !== expected || !input.isConnected)
            throw Error("Composer did not render insertion");
        return [start, end - start];
    }
    async function switchChat(id, label, solo) {
        if (solo) {
            root(w).querySelector('[aria-label="New chat"]').click();
            await wait(
                () =>
                    !root(w).querySelector(".markdown.chat-prose") && editor(),
                "blank chat",
            );
        }
        root(w).querySelector('[aria-label^="Show chat history"]').click();
        const row = () =>
            root(w).querySelector(
                '.history-row-detailed[data-thread-id="' +
                    id +
                    '"] .history-row-main',
            );
        await wait(row, "history row");
        const start = now();
        row().click();
        await wait(
            () =>
                !row() &&
                editor() &&
                root(w).textContent.includes(label) &&
                root(w).querySelector(".markdown.chat-prose"),
            "selected response",
        );
        return [start, (await frame()) - start];
    }
    async function trial({ name, count, kind, view }, second) {
        const text = fixtures[kind],
            windows = second ? [w, second] : [w];
        const before = await sample();
        const streams = [];
        for (let i = 0; i < count; i++) {
            const label = "Stream " + (i + 1);
            const reply = await command(w, "chat-send", {
                text: label,
                newThread: true,
                waitForDone: false,
            });
            if (!reply.sent) throw Error("Send failed: " + reply.error);
            const session = () =>
                runs.list().find((s) => s.activeRunId === reply.activeRunId);
            await wait(() => session()?.threadId, "admission");
            const { threadId, sessionId } = session();
            const port = runs.portOf(sessionId);
            const times = [];
            let length = 0;
            const unsub = port.sub("activeRun", () => {
                const content =
                    port.get("activeRun")?.model_messages[0]?.parts[0]?.content;
                if (content?.length > length) {
                    length = content.length;
                    times.push(now());
                }
            });
            streams.push({ threadId, label, port, unsub, times });
        }
        if (view === "hidden") await command(w, "new-thread");
        if (second)
            await command(second, "load-thread", {
                threadId: streams.at(-1).threadId,
            });
        await sleep(250);
        const active = runs.list().filter((s) => s.busy);
        const viewers = view === "hidden" ? 0 : windows.length;
        if (
            active.length !== count ||
            !active.every(
                (s) =>
                    s.connected &&
                    s.writer &&
                    s.viewers.length ===
                        (s.threadId === streams.at(-1).threadId ? viewers : 0),
            )
        )
            throw Error("Unexpected overlap or viewers");
        if (view !== "switch") editor().__lexicalEditor.focus();
        const frames = [],
            ticks = [],
            inputs = [],
            switches = [],
            samples = [before];
        let previous = now(),
            lastTick = previous;
        function paint() {
            const at = now();
            frames.push([at, at - previous]);
            previous = at;
            raf = w.requestAnimationFrame(paint);
        }
        let raf = w.requestAnimationFrame(paint);
        const tick = w.setInterval(() => {
            const at = now();
            ticks.push([at, at - lastTick]);
            lastTick = at;
        }, 10);
        const timer = w.setInterval(
            async () => samples.push(await sample()),
            250,
        );
        try {
            await Zotero.HTTP.request(
                "POST",
                origin + "/play/" + kind + "/" + count,
                { body: "{}" },
            );
            await wait(
                () => streams.every((s) => s.times.length),
                "first text",
            );
            const start = now();
            let index = 0;
            while (runs.list().some((s) => s.busy)) {
                if (now() - start > 40000) throw Error("Stream did not settle");
                if (view === "switch") {
                    if (now() - start < text.length / charsPerMs - 500) {
                        const s = streams[index % count];
                        switches.push(
                            await switchChat(s.threadId, s.label, count === 1),
                        );
                    }
                    await sleep(600);
                } else {
                    inputs.push(
                        await edit(String.fromCharCode(97 + (index % 26))),
                    );
                    await sleep(180);
                }
                index++;
            }
            for (const { port } of streams) {
                const run = port.get("threadRuns").at(-1);
                if (
                    run?.status !== "completed" ||
                    run.model_messages[0]?.parts[0]?.content !== text
                )
                    throw Error("Incomplete reply");
            }
        } finally {
            w.cancelAnimationFrame(raf);
            w.clearInterval(tick);
            w.clearInterval(timer);
            for (const stream of streams) stream.unsub();
        }
        const arrivals = streams.map((s) => s.times);
        streams.length = 0;
        for (const win of windows) {
            if (view === "hidden") {
                if (root(win).querySelector(".markdown.chat-prose"))
                    throw Error("Unviewed chat rendered");
            } else {
                await wait(
                    () =>
                        root(win)
                            .querySelector(".markdown.chat-prose")
                            ?.textContent.includes("Replay complete."),
                    "last text",
                );
                const prose = root(win).querySelector(".markdown.chat-prose");
                if (
                    kind === "mixed"
                        ? !prose.querySelector(".katex") ||
                          prose.querySelectorAll("table").length !== 12
                        : prose.querySelectorAll("li").length !==
                          text.match(/\*\*Iris\*\*/g).length
                )
                    throw Error("Incorrect Markdown rendering");
            }
            await command(win, "new-thread");
        }
        await sleep(1000);
        if (
            runs.list().length !== windows.length ||
            runs.list().some((s) => s.connected || s.writer || s.busy)
        )
            throw Error("Session cleanup failed");
        return {
            name,
            arrivals,
            frames,
            ticks,
            inputs,
            switches,
            samples,
            after: await sample(),
        };
    }
    let current = "startup";
    try {
        await wait(
            () =>
                b.account.getSnapshot().initialized &&
                b.runtime.getWindow(w)?.status === "ready",
            "initialization",
        );
        if (
            b.account.client.supabaseUrl !== origin ||
            Zotero.Prefs.get("sync.autoSync") !== false
        )
            throw Error("Unexpected account or profile configuration");
        const login = await b.account.auth.verifyOtp({
            email: "benchmark@example.invalid",
            type: "email",
            token: "000000",
        });
        if (login.error)
            throw Error("Fixture login failed: " + login.error.message);
        await wait(() => b.account.getSnapshot().data?.profile, "profile");
        await open(w);
        await sleep(500);
        const trials = [];
        let second;
        for (const scenario of scenarios) {
            current = scenario.name;
            if (scenario.view === "dual" && !second) {
                Zotero.openMainWindow();
                await wait(
                    () => Zotero.getMainWindows().length === 2,
                    "second window",
                );
                second = Zotero.getMainWindows().find((win) => win !== w);
                await open(second);
                await sleep(750);
            }
            trials.push(await trial(scenario, second));
        }
        if (second) {
            second.close();
            second = null;
            await wait(
                () => Zotero.getMainWindows().length === 1,
                "second window close",
            );
        }
        await sleep(5000);
        await save({
            zotero: Zotero.version,
            gecko: Services.appinfo.platformVersion,
            width: root(w).clientWidth,
            trials,
            idle: await sample(),
        });
    } catch (error) {
        await save({
            error:
                current +
                " " +
                String(error) +
                " " +
                error.stack?.slice(0, 550),
        });
    }
}
