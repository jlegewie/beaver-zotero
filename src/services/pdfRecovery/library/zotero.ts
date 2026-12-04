/**
 * The library service wired to Zotero: its saved link (local preferences
 * only), its cookie container, its hidden browser for attempts that ask
 * nothing of the user, and its window (`LibraryPanel`) for the user's.
 */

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
    type LibraryConfig,
    type LibraryWindow,
} from './access';
import { runLibraryAttempt } from './attempt';
import { baseDomain, hostOf, RedirectChain } from './chain';
import { libraryArticleLink, parseLibraryLink } from './link';
import { LibraryPanel } from './panel';
import { LIBRARY_ACCESS_CHANGED_EVENT } from './types';

/** The saved link, when it is one Beaver can use on this Zotero (9 and later). */
function readConfig(): LibraryConfig | null {
    if (!canOpenCheckWindow()) return null;
    const parsed = parseLibraryLink(String(getPref('libraryAccessLink') ?? ''));
    if (!parsed.ok) return null;
    const name = String(getPref('libraryAccessName') ?? '').trim() || parsed.name;
    return { prefix: parsed.prefix, name, confirmed: getPref('libraryAccessConfirmed') === true };
}

function saveConfig(config: LibraryConfig | null): void {
    setPref('libraryAccessLink', config?.prefix ?? '');
    setPref('libraryAccessName', config?.name ?? '');
    setPref('libraryAccessConfirmed', !!config?.confirmed);
}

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

const targetBases = new Map<string, string | null>();

/**
 * The base domain of the DOI's registered target, from doi.org's handle API,
 * which does not contact the publisher. Null when doi.org doesn't say.
 */
async function targetBase(doi: string): Promise<string | null> {
    const key = doi.toLowerCase();
    if (targetBases.has(key)) return targetBases.get(key)!;
    let base: string | null = null;
    try {
        const xhr = await Zotero.HTTP.request('GET', `https://doi.org/api/handles/${doi.split("/").map(encodeURIComponent).join("/")}?type=URL`, {
            responseType: 'json',
            timeout: 10_000,
            successCodes: [200],
        } as any);
        const values = (xhr as any).response?.values;
        const url = Array.isArray(values) ? values.find((value: any) => value?.type === 'URL')?.data?.value : null;
        const host = typeof url === 'string' ? hostOf(url) : null;
        base = host ? baseDomain(host) : null;
    } catch { /* recognised by its DOI alone */ }
    targetBases.set(key, base);
    return base;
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
            url: libraryArticleLink(input.prefix, input.doi),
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
function openWindow(panel: LibraryPanel, url: string): LibraryWindow {
    const chain = new RedirectChain();
    const window = panel.hold({
        // The window shows what it showed until an attempt loads the paper.
        url: url === 'about:blank' ? undefined : url,
        timeoutMs: SIGN_IN_TIMEOUT_MS,
        onResponse: (response) => {
            if (!response.file) chain.push(response.url);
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

export function createLibraryAccess(): LibraryAccess {
    // The window shows the library's state: created first, it reads the library once both exist.
    let library: LibraryAccess | null = null;
    const panel = new LibraryPanel({
        userContextId: LIBRARY_USER_CONTEXT_ID,
        userAgent: () => (Zotero as any).VersionHeader.getPlainFirefoxUA(),
        snapshot: () => library!.snapshot(),
        resetSession: () => library?.resetSession(),
    });
    library = new LibraryAccess({
        config: readConfig,
        saveConfig,
        attempt,
        targetBase,
        openWindow: (url) => openWindow(panel, url),
        closeAllWindows: () => panel.close(),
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
    });
    return library;
}
