import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import webpack from "webpack";
import makeConfig from "../../../webpack.config.js";

it("reuses only React across plugin reloads, scoped to one host window", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "react-runtime-"));
    vi.stubEnv("NODE_ENV", undefined);
    vi.stubEnv("BUILD_ENV", "test");
    try {
        const config = makeConfig({}, { mode: "development" });
        const entry = path.join(dir, "app.js");
        writeFileSync(entry, `
            export { createElement } from 'react';
            export { createRoot } from 'react-dom/client';
            export { createPortal } from 'react-dom';
            export const store = {};
        `);
        await new Promise<void>((resolve, reject) => {
            webpack({ ...config, entry, output: { ...config.output, path: dir } }, (error, stats) => {
                if (error || stats?.hasErrors()) reject(error ?? new Error(stats?.toString("errors-only")));
                else resolve();
            });
        });
        const script = readFileSync(path.join(dir, config.output.filename), "utf8");
        const load = (win: object) => {
            const scope = { window: win, setTimeout, clearTimeout };
            runInNewContext(script, scope);
            return (scope as any).BeaverReact;
        };
        const win = {};
        const first = load(win);
        const next = load(win);
        for (const method of ["createRoot", "createElement", "createPortal"]) {
            expect(typeof first[method]).toBe("function");
            expect(next[method]).toBe(first[method]);
        }
        expect(next.store).not.toBe(first.store);
        expect(load({}).createRoot).not.toBe(first.createRoot);
    } finally {
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
    }
});
