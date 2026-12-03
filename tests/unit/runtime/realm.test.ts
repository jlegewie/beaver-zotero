import { afterEach, describe, expect, it, vi } from "vitest";
import { BasicTool } from "zotero-plugin-toolkit";
import { prepareServiceRealm } from "../../../src/runtime/realm";

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("service realm console", () => {
    it("installs the native console and lets the real toolkit logger reach Zotero.debug", () => {
        const nativeConsole = {
            group: vi.fn(),
            trace: vi.fn(),
            groupEnd: vi.fn(),
        };
        const ConsoleAPI = vi.fn(function () {
            return nativeConsole;
        });
        const importESModule = vi.fn(() => ({ ConsoleAPI }));
        vi.stubGlobal("ChromeUtils", { importESModule });
        vi.stubGlobal("Cu", { importGlobalProperties: vi.fn() });
        const toolkit = new BasicTool();
        const debug = vi.spyOn(Zotero, "debug").mockImplementation(() => {});
        const logError = vi.fn();
        vi.stubGlobal("Zotero", { ...Zotero, logError });
        vi.stubGlobal("console", undefined);
        prepareServiceRealm();
        toolkit.log("BEAVER_REALM_LOG_TEST");
        expect(globalThis.console).toBe(nativeConsole);
        expect(importESModule).toHaveBeenCalledWith(
            "resource://gre/modules/Console.sys.mjs",
        );
        expect(ConsoleAPI).toHaveBeenCalledWith({ consoleID: "beaver" });
        expect(nativeConsole.group).toHaveBeenCalledWith(
            "BEAVER_REALM_LOG_TEST",
        );
        expect(nativeConsole.trace).toHaveBeenCalledOnce();
        expect(nativeConsole.groupEnd).toHaveBeenCalledOnce();
        expect(debug).toHaveBeenCalledWith("BEAVER_REALM_LOG_TEST");
        expect(logError).not.toHaveBeenCalled();
    });

    it("preserves an existing console on repeated preparation", () => {
        const existing = globalThis.console;
        const importGlobalProperties = vi.fn();
        const importESModule = vi.fn();
        vi.stubGlobal("Cu", { importGlobalProperties });
        vi.stubGlobal("ChromeUtils", { importESModule });
        prepareServiceRealm();
        prepareServiceRealm();
        expect(globalThis.console).toBe(existing);
        expect(importESModule).not.toHaveBeenCalled();
        expect(importGlobalProperties).toHaveBeenCalledWith([
            "WebSocket",
            "AbortController",
            "DOMParser",
            "TextDecoder",
        ]);
    });
});

describe("backend sockets", () => {
    type Realm = typeof import("../../../src/runtime/realm");

    class HostSocket {
        constructor(readonly url: string) {}
    }
    class SandboxSocket {
        constructor(readonly url: string) {}
    }

    function windowlessBrowser(options: { system: boolean; legacyViewer?: boolean; socket?: boolean }) {
        const doc = {
            nodePrincipal: { isSystemPrincipal: options.system },
            defaultView: options.socket === false ? {} : { WebSocket: HostSocket },
        };
        const createViewer = vi.fn(() => {
            doc.nodePrincipal = { isSystemPrincipal: true };
        });
        const docShell = options.legacyViewer
            ? { createAboutBlankContentViewer: createViewer }
            : { createAboutBlankDocumentViewer: createViewer };
        const browser = {
            document: doc,
            docShell,
            close: vi.fn(),
        };
        return { browser, createViewer };
    }

    /** Module state holds the windowless document, so each test loads a fresh copy. */
    async function load(browser: unknown): Promise<{ realm: Realm; create: ReturnType<typeof vi.fn>; logError: ReturnType<typeof vi.fn> }> {
        vi.resetModules();
        const create = vi.fn(() => {
            if (browser instanceof Error) throw browser;
            return browser;
        });
        const logError = vi.fn();
        vi.stubGlobal("Services", {
            appShell: { createWindowlessBrowser: create },
            scriptSecurityManager: { getSystemPrincipal: () => ({ system: true }) },
        });
        vi.stubGlobal("WebSocket", SandboxSocket);
        vi.stubGlobal("Zotero", { ...Zotero, logError });
        const realm = await import("../../../src/runtime/realm");
        return { realm, create, logError };
    }

    it("opens every socket in one windowless chrome document", async () => {
        const { browser, createViewer } = windowlessBrowser({ system: true });
        const { realm, create } = await load(browser);

        const first = realm.openCookieSocket("wss://api.example.com/a");
        const second = realm.openCookieSocket("wss://api.example.com/b");

        expect(first).toBeInstanceOf(HostSocket);
        expect(second).toBeInstanceOf(HostSocket);
        expect((first as unknown as HostSocket).url).toBe("wss://api.example.com/a");
        expect(create).toHaveBeenCalledOnce();
        expect(create).toHaveBeenCalledWith(true);
        expect(createViewer).not.toHaveBeenCalled();
    });

    it.each([
        ["createAboutBlankDocumentViewer", false],
        ["createAboutBlankContentViewer", true],
    ])("gives a non-system document the system principal with %s", async (_name, legacyViewer) => {
        const { browser, createViewer } = windowlessBrowser({ system: false, legacyViewer });
        const { realm } = await load(browser);

        expect(realm.openCookieSocket("wss://api.example.com/a")).toBeInstanceOf(HostSocket);
        expect(createViewer).toHaveBeenCalledWith({ system: true }, { system: true });
    });

    it("falls back to the sandbox socket once, and closes a document without a WebSocket", async () => {
        const { browser } = windowlessBrowser({ system: true, socket: false });
        const { realm, create, logError } = await load(browser);

        expect(realm.openCookieSocket("wss://api.example.com/a")).toBeInstanceOf(SandboxSocket);
        expect(realm.openCookieSocket("wss://api.example.com/b")).toBeInstanceOf(SandboxSocket);
        expect(browser.close).toHaveBeenCalledOnce();
        expect(create).toHaveBeenCalledOnce();
        expect(logError).toHaveBeenCalledOnce();
    });

    it("falls back to the sandbox socket when no windowless browser can be created", async () => {
        const { realm, logError } = await load(new Error("no appshell"));

        expect(realm.openCookieSocket("wss://api.example.com/a")).toBeInstanceOf(SandboxSocket);
        expect(logError).toHaveBeenCalledOnce();
    });

    it("closes the document on disposal and opens no socket afterwards", async () => {
        const { browser } = windowlessBrowser({ system: true });
        const { realm, create } = await load(browser);
        realm.openCookieSocket("wss://api.example.com/a");

        realm.disposeBackendSockets();
        realm.disposeBackendSockets();

        expect(browser.close).toHaveBeenCalledOnce();
        expect(() => realm.openCookieSocket("wss://api.example.com/b")).toThrow("Backend sockets are shut down");
        expect(create).toHaveBeenCalledOnce();
    });

    it("disposes cleanly when no socket was ever opened", async () => {
        const { browser } = windowlessBrowser({ system: true });
        const { realm, create } = await load(browser);

        realm.disposeBackendSockets();

        expect(create).not.toHaveBeenCalled();
    });
});
