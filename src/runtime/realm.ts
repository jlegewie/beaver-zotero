/** Prepare web primitives before constructing app-lifetime network services. */
export function prepareServiceRealm(): void {
    Cu.importGlobalProperties(["WebSocket", "AbortController", "DOMParser", "TextDecoder"]);
    if (typeof console === "undefined") {
        // Use a complete console API that survives closing every main window.
        const { ConsoleAPI } = ChromeUtils.importESModule(
            "resource://gre/modules/Console.sys.mjs",
        );
        Object.assign(globalThis, {
            console: new ConsoleAPI({ consoleID: "beaver" }),
        });
    }
}

/*
 * Backend sockets that keep cookies.
 *
 * Gecko gives a socket created in a global without a document, such as this
 * sandbox, a cookie policy that rejects every cookie: its handshake neither
 * sends nor stores one. The backend's load balancer keeps a client on one
 * instance through a cookie, and a run lives only on the instance that runs
 * it, so without the cookie a reconnect can reach an instance that does not
 * know the run. Backend sockets are therefore created in a windowless chrome
 * document owned by the plugin realm. It uses the profile's cookie jar as a
 * window does, exists on every platform (unlike the hidden window, which only
 * macOS has), and outlives every window.
 */

let socketHost: { browser: nsIWindowlessBrowser; WebSocket: typeof WebSocket } | null = null;
let socketHostUnavailable = false;
let socketsDisposed = false;

function createSocketHost(): NonNullable<typeof socketHost> {
    const browser = Services.appShell.createWindowlessBrowser(true);
    try {
        if (!browser.document?.nodePrincipal?.isSystemPrincipal) {
            // A content principal would make the backend a third party,
            // whose cookies are partitioned or blocked.
            const system = Services.scriptSecurityManager.getSystemPrincipal();
            // Renamed from `createAboutBlankContentViewer` in Firefox 120.
            const docShell = browser.docShell as unknown as Record<
                "createAboutBlankDocumentViewer" | "createAboutBlankContentViewer",
                ((principal: nsIPrincipal, partitioned: nsIPrincipal) => void) | undefined
            >;
            if (typeof docShell.createAboutBlankDocumentViewer === "function") {
                docShell.createAboutBlankDocumentViewer(system, system);
            } else {
                docShell.createAboutBlankContentViewer?.(system, system);
            }
        }
        const doc = browser.document;
        const Ctor = (doc?.defaultView as { WebSocket?: typeof WebSocket } | null)?.WebSocket;
        if (!doc?.nodePrincipal?.isSystemPrincipal || typeof Ctor !== "function") {
            throw new Error("the windowless document has no system-principal WebSocket");
        }
        return { browser, WebSocket: Ctor };
    } catch (error) {
        browser.close();
        throw error;
    }
}

/**
 * Open a backend socket whose handshake sends and stores cookies. Falls back
 * to the sandbox's own `WebSocket` (no cookies, no instance affinity) when the
 * windowless document cannot be created. Throws after `disposeBackendSockets`.
 */
export function openCookieSocket(url: string): WebSocket {
    if (socketsDisposed) throw new Error("Backend sockets are shut down");
    if (!socketHost && !socketHostUnavailable) {
        try {
            socketHost = createSocketHost();
        } catch (error) {
            socketHostUnavailable = true;
            Zotero.logError(new Error(`Beaver: backend sockets cannot keep cookies: ${error}`));
        }
    }
    const Ctor = socketHost?.WebSocket ?? WebSocket;
    return new Ctor(url);
}

/**
 * Close the windowless document, and with it any socket still open in it.
 * Call once the services that own backend sockets are disposed.
 */
export function disposeBackendSockets(): void {
    const host = socketHost;
    socketHost = null;
    socketsDisposed = true;
    try {
        host?.browser.close();
    } catch (error) {
        Zotero.logError(error as Error);
    }
}
