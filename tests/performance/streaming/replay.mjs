/* global performance, setTimeout */
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";

export const chunkSize = 4;
export const updatesPerSecond = 150;
export const charsPerMs = (chunkSize * updatesPerSecond) / 1000;

const user = {
    id: randomUUID(),
    email: "benchmark@example.invalid",
    app_metadata: {},
    user_metadata: {},
};
const model = {
    id: randomUUID(),
    name: "Replay",
    snapshot: "replay",
    provider: "openai",
    is_default: true,
    allow_app_key: true,
    allow_byok: false,
    credit_cost: 0,
};
const profile = {
    user_id: user.id,
    data_version: 1,
    excluded_libraries: [],
    has_completed_onboarding: true,
    first_run_completed_at: new Date().toISOString(),
    has_authorized_free_access: true,
    credit_plan: "plus",
    credit_plan_status: "active",
    credit_plan_monthly_credits: 120,
    subscription_credit_limit: 120,
    available_subscription_credits: 120,
    available_purchased_credits: 0,
    ocr_consent: "declined",
};

export function fixture(kind) {
    const list = Array.from(
        { length: kind === "long" ? 172 : 76 },
        (_, i) => i + 1 + ". **Iris** grows by the pond beside the willow.",
    ).join("\n");
    const mixed = Array.from({ length: 12 }, (_, i) =>
        [
            "### Plot " + (i + 1),
            'The measured height was $x^2 + 1$ centimeters. See <citation id="u-ABCD1234"/> for observations.',
            "| Day | Height |\n|---|---|\n| Monday | 12 |\n| Tuesday | 16 |",
        ].join("\n\n"),
    ).join("\n\n");
    return (kind === "mixed" ? mixed : list) + "\n\nReplay complete.";
}

function stream(group, text) {
    let offset = 0;
    const start = performance.now();
    // Catch up against a monotonic clock, without accumulating timer drift.
    function tick() {
        if (group.some(({ ws }) => ws.readyState !== 1)) return;
        const due = performance.now() - start;
        while (offset < text.length && offset / charsPerMs <= due) {
            const chunk = text.slice(offset, offset + chunkSize);
            for (const { send } of group) {
                const indices = { message_index: 0, part_index: 0 };
                if (!offset)
                    send("part", {
                        ...indices,
                        part: { part_kind: "text", content: chunk },
                    });
                else
                    send("part_delta", {
                        ...indices,
                        part_kind: "text",
                        content_delta: chunk,
                    });
            }
            offset += chunkSize;
        }
        if (offset < text.length)
            setTimeout(tick, Math.max(1, offset / charsPerMs - due));
        else
            for (const { send } of group) {
                send("streaming_done");
                send("run_complete", {
                    usage: null,
                    cost: null,
                    citations: [],
                    agent_actions: [],
                });
                send("done");
            }
    }
    tick();
}

// Only synthetic account, history and agent traffic. No upstream fallback.
export async function replayServer() {
    const threads = [];
    const admission = {
        tail_run_id: null,
        activity: { state: "idle", run_id: null },
    };
    let group = [];
    const server = createServer((req, res) => {
        const path = req.url.split("?")[0];
        res.setHeader("Content-Type", "application/json");
        const reply = (value) => res.end(JSON.stringify(value));
        if (path === "/auth/v1/verify")
            return reply({
                user,
                access_token: "fixture",
                refresh_token: "fixture",
                expires_in: 7200,
                token_type: "bearer",
            });
        if (path === "/api/v1/account/profile")
            return reply({
                profile,
                required_data_version: 1,
                minimum_frontend_version: "0.0.0",
                model_configs: [model],
            });
        if (path === "/api/v1/threads/paginated")
            return reply({ data: threads, next_cursor: null, has_more: false });
        if (path === "/api/v1/threads/starred") return reply([]);
        if (path === "/api/v1/threads/claim-instance")
            return reply({ claimed: 0 });
        const thread = threads.find((t) => path === "/api/v1/threads/" + t.id);
        if (thread) return reply(thread);
        const route = path.match(
            /^\/api\/v1\/agents\/beaver\/threads\/[^/]+\/(runs|activity)$/,
        );
        if (route)
            return reply(
                route[1] === "runs"
                    ? { ...admission, runs: [], agent_actions: [] }
                    : admission,
            );
        const play = path.match(/^\/play\/(list|mixed|long)\/(1|4)$/);
        if (req.method === "POST" && play && group.length === Number(play[2])) {
            const ready = group;
            group = [];
            reply({});
            stream(ready, fixture(play[1]));
            return;
        }
        res.statusCode = 404;
        reply({});
    });
    // Handle bind failures before ws starts forwarding server errors.
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const sockets = new WebSocketServer({
        server,
        path: "/api/v1/agents/beaver/run",
    });
    sockets.on("connection", (ws) => {
        let ready = false;
        ws.on("error", () => ws.terminate());
        ws.on("message", (raw) => {
            let data;
            try {
                data = JSON.parse(raw.toString());
            } catch {
                return ws.close();
            }
            if (data?.type === "auth" && data.token === "fixture") {
                ready = true;
                return ws.send(
                    JSON.stringify({
                        event: "ready",
                        thread_admission_version: 1,
                    }),
                );
            }
            if (!ready || !data?.run_id || group.length >= 4) return ws.close();
            ready = false;
            const send = (event, fields) =>
                ws.send(
                    JSON.stringify({ event, run_id: data.run_id, ...fields }),
                );
            send("request_ack", {
                model_id: model.id,
                model_name: model.name,
                charge_type: "subscription_credit",
            });
            // Each trial starts fresh, even when the history UI has cached rows.
            if (!group.length) threads.length = 0;
            const id = randomUUID();
            const time = new Date().toISOString();
            threads.push({
                id,
                user_id: user.id,
                name: "Replay " + (group.length + 1),
                starred: false,
                created_at: time,
                updated_at: time,
            });
            send("thread", { thread_id: id });
            group.push({ ws, send });
        });
    });
    return {
        origin: "http://127.0.0.1:" + server.address().port,
        close() {
            for (const ws of sockets.clients) ws.terminate();
            sockets.close();
            server.close();
            server.closeAllConnections();
        },
    };
}
