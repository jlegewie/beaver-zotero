/* global process, console, URL */
import {
    cpSync,
    mkdirSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";

// Run the normal bundlers away from the working tree. No .env files, real
// credentials, or built artifacts are shared with the distributable XPI.
export function build(dir, origin, mode) {
    const cwd = join(dir, "build");
    mkdirSync(cwd);
    for (const name of [
        ".gitignore",
        "package.json",
        "tsconfig.json",
        "webpack.config.js",
        "zotero-plugin.config.ts",
        "build-env.mjs",
        "addon",
        "react",
        "src",
        "packages",
        "scripts/copy-agent-ui-css.mjs",
        "scripts/pack-xpi.mjs",
    ]) {
        cpSync(name, join(cwd, name), {
            recursive: true,
            filter: (path) => !path.includes("reactBundle.js"),
        });
    }
    symlinkSync(resolve("node_modules"), join(cwd, "node_modules"), "dir");
    const env = {
        ...process.env,
        NODE_ENV: mode,
        BUILD_ENV: mode,
        BEAVER_DEV_BACKEND_URL: "",
        SUPABASE_URL: origin,
        SUPABASE_ANON_KEY: "fixture",
        API_BASE_URL: origin,
        WEBAPP_BASE_URL: origin,
    };
    const run = (...args) =>
        execFileSync(process.execPath, args, {
            cwd,
            env,
            stdio: ["ignore", "inherit", "inherit"],
        });
    console.log("Building isolated " + mode + " bundles");
    run("scripts/copy-agent-ui-css.mjs");
    run("node_modules/.bin/webpack", "--mode=" + mode);
    run(
        "node_modules/.bin/zotero-plugin",
        "build",
        ...(mode === "development" ? ["--dev"] : []),
    );
    const addon = join(cwd, ".scaffold/build/addon");
    for (const path of [
        "content/scripts/beaver.js",
        "content/reactBundle.js",
    ]) {
        if (!readFileSync(join(addon, path), "utf8").includes(origin))
            throw Error("Missing loopback configuration in " + path);
    }
    return cwd;
}

export function install(cwd, profile, config) {
    const bootstrap = join(cwd, ".scaffold/build/addon/bootstrap.js");
    const original = readFileSync(bootstrap, "utf8");
    const hook = "await Zotero.Beaver.hooks.onStartup();";
    if (!original.includes(hook)) throw Error("Unknown startup hook");
    const probe = readFileSync(new URL("./probe.js", import.meta.url), "utf8");
    const startup = `${hook}\nvoid (${probe})(${JSON.stringify(config)});`;
    writeFileSync(
        bootstrap,
        original.replace(hook, () => startup),
    );
    execFileSync(process.execPath, ["scripts/pack-xpi.mjs"], {
        cwd,
        env: { ...process.env, XPI_NAME: "beaver" },
    });
    mkdirSync(join(profile, "extensions"), { recursive: true });
    cpSync(
        join(cwd, ".scaffold/build/beaver.xpi"),
        join(profile, "extensions/beaver@jlegewie.com.xpi"),
    );
}
