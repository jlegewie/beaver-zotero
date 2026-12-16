/**
 * The library service wired to Zotero: its saved method, its cookie container,
 * its hidden browser for attempts that ask nothing of the user, and its window (`LibraryPanel`) for the user's.
 */

import { openLibrarySettings } from '../../../ui/openPreferencesWindow';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref, setPref } from '../../../utils/prefs';
import { systemDelay } from '../../../utils/systemTimers';
import { canOpenCheckWindow } from '../checkWindow';
import { hiddenSiteBrowser } from '../siteBrowserSource';
import {
    LIBRARY_USER_CONTEXT_ID,
    LibraryAccess,
    SIGN_IN_TIMEOUT_MS,
    type LibraryAttemptInput,
    type LibraryAttemptResult,
    type LibraryWindow,
} from './access';
import { runLibraryAttempt } from './attempt';
import { baseDomain, displayHost, hostOf, libraryGateway, RedirectChain, type LibraryGateway } from './chain';
import { LibrarySettings } from './settings';
import { scienceDirectArticle } from './link';
import { LibraryPanel } from './panel';
import { LIBRARY_ACCESS_CHANGED_EVENT } from './types';

/** Remove everything the library's container holds, its cookies first among them. */
function clearContainer(): void {
    const pattern = { userContextId: LIBRARY_USER_CONTEXT_ID };
    try {
        (Services as any).cookies.removeCookiesWithOriginAttributes(JSON.stringify(pattern));
    } catch (error) {
        logger(`libraryAccess: could not clear the container's cookies: ${error}`, 1);
    }
    try {
        (Services as any).clearData?.deleteDataFromOriginAttributesPattern?.(pattern);
    } catch (error) {
        logger(`libraryAccess: could not clear the container's data: ${error}`, 2);
    }
}

/** Each DOI's registered target, as doi.org gave it; null when it didn't. */
const targets = new Map<string, { url: string; base: string } | null>();

/**
 * The base domain of the DOI's registered target, from doi.org's handle API,
 * which does not contact the publisher; for an Elsevier article,
 * ScienceDirect's, where its library link leads (`scienceDirectArticle`).
 * Cache a completed lookup, including a missing handle. Let a failed
 * request reject so a later attempt can look up the same DOI again.
 */
async function targetBase(doi: string): Promise<string | null> {
    const key = doi.toLowerCase();
    if (targets.has(key)) return targets.get(key)?.base ?? null;
    const xhr = await Zotero.HTTP.request('GET', `https://doi.org/api/handles/${doi.split("/").map(encodeURIComponent).join("/")}?type=URL`, {
        responseType: 'json',
        timeout: 10_000,
        anon: true,
        // Handle statuses here so Zotero can't retry without a fresh access check.
        successCodes: false,
    } as any);
    if (xhr.status !== 200 && xhr.status !== 400 && xhr.status !== 404) throw new Error('DOI lookup failed');
    const body = (xhr as any).response;
    // Handle protocol code 200 means "Values Not Found" even though the HTTP request succeeded.
    const missing = xhr.status === 400 || xhr.status === 404 || body?.responseCode === 200;
    const values = missing ? [] : body?.values;
    if (!Array.isArray(values)) throw new Error('Invalid DOI lookup response');
    const url = values.find((value: any) => value?.type === 'URL')?.data?.value;
    const host = typeof url === 'string' && /^https?:\/\//i.test(url) ? hostOf(url) : null;
    const target = host ? { url, base: baseDomain(hostOf(scienceDirectArticle(url) ?? url) ?? host) } : null;
    targets.set(key, target);
    return target?.base ?? null;
}

/**
 * One paper's attempt in a hidden browser of its own, in the library's
 * container: nothing the user would see. It ends at the university's sign-in
 * and at a check that doesn't clear.
 */
async function attempt(input: LibraryAttemptInput): Promise<LibraryAttemptResult> {
    const browser = await hiddenSiteBrowser({ userContextId: LIBRARY_USER_CONTEXT_ID });
    try {
        return await runLibraryAttempt(browser, {
            url: input.url,
            next: input.next,
            gateway: input.gateway,
            doi: input.doi,
            targetBase: input.targetBase,
            userContextId: LIBRARY_USER_CONTEXT_ID,
            signal: input.signal,
            mayLoad: input.mayLoad,
        });
    } finally {
        browser.destroy();
    }
}

/** The library's window for the user, reading its redirect chain; each new page gives it its full time again. */
function openWindow(panel: LibraryPanel, url: string, gateway: LibraryGateway): LibraryWindow {
    const chain = new RedirectChain(gateway);
    const window = panel.hold({
        // The window shows what it showed until an attempt loads the paper.
        url: url === 'about:blank' ? undefined : url,
        timeoutMs: SIGN_IN_TIMEOUT_MS,
        onResponse: (response) => {
            if (!response.file) chain.push(response.url, response);
            window.keepOpen();
        },
    });
    return { window, chain };
}

/** Today's local date, `YYYY-MM-DD`. */
function today(): string {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

export function createLibraryAccess() {
    const account = Zotero.Beaver.account;
    const settings = account && canOpenCheckWindow() ? new LibrarySettings(account) : undefined;
    // The window shows the library's state: created first, it reads the library once both exist.
    let library: LibraryAccess | null = null;
    const makePanel = () => new LibraryPanel({
        userContextId: LIBRARY_USER_CONTEXT_ID,
        userAgent: () => (Zotero as any).VersionHeader?.getPlainFirefoxUA?.() ?? '',
        snapshot: () => library!.snapshot(),
        // A proxied page shows as its publisher's.
        displayHost: (host) => {
            const prefix = settings?.config?.prefix;
            return prefix ? displayHost(libraryGateway(prefix), host) : host;
        },
        resetSession: () => library?.resetSession(),
    });
    const standard = makePanel();
    const selection = makePanel();
    let panel = standard;
    library = new LibraryAccess({
        config: () => settings?.config ?? null,
        saveConfig: config => settings?.saveLocal(config),
        attempt,
        targetBase,
        targetUrl: (doi) => targets.get(doi.toLowerCase())?.url ?? null,
        openWindow: (url, gateway) => openWindow(panel, url, gateway),
        closeAllWindows: () => {
            standard.close();
            if (panel === selection) selection.clearPage();
        },
        clearContainer,
        readDaily: () => {
            try {
                const value = JSON.parse(String(getPref('libraryAccessDaily') || 'null'));
                return value && typeof value.date === 'string' && typeof value.count === 'number' ? value : null;
            } catch {
                return null;
            }
        },
        writeDaily: (value) => setPref('libraryAccessDaily', JSON.stringify(value)),
        today,
        publish: (snapshot) => {
            panel.render(snapshot);
            Zotero.Beaver.runtime.publish(LIBRARY_ACCESS_CHANGED_EVENT, snapshot);
        },
        now: () => Date.now(),
        delay: systemDelay,
    }, settings);
    settings?.start(library);
    const access = library;
    return Object.assign(access, {
        standard, selection, openLibrarySettings,
        /** Only the owner of the library queue can direct sign-in to its own window. */
        useSelectionPanel: (run: () => Promise<void>, signal?: AbortSignal) => access.exclusive(async () => {
            if (signal?.aborted || standard.focusIfOpen()) return;
            panel = selection;
            try {
                await run();
            } finally {
                panel = standard;
                access.resetSession();
            }
        }),
    });
}
