/**
 * The window where the user passes a site's human check.
 *
 * One paper's page opens in Zotero's basic viewer under a plain Firefox
 * identity: Cloudflare's widget loops when the user agent names Zotero. The
 * window says when its page looks like the site's own (`looksClear`): the
 * check, if the site showed one, is passed; or when the paper's page led to
 * another site instead (`landedElsewhere`). A page counts as a check by what
 * the site answered (`isCheckPage`), not only by its title, which the site
 * words in the user's language. A recovery job then moves the
 * window on to its next site (`show`), or has it download a site's PDFs
 * itself (its `browser`) when only the window gets past that site's check.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { getSystemTimers, systemDelay } from '../../utils/systemTimers';
import { isCheckPage, watchPageResponses, type PageResponse } from './pageResponses';
import { isOtherSitePage, isSitePage, OFF_SITE_MS, type PdfRecoverySite } from './sites';

/** How long the user has to pass a check, or the window to make progress. */
export const CHECK_TIMEOUT_MS = 3 * 60_000;
const POLL_MS = 500;
/** How often a new window is looked at until the viewer has set it up. */
const READY_POLL_MS = 50;
/** How long the site's page must stay put without a challenge to look clear. */
const SETTLE_MS = 1_000;

export interface CheckWindow {
    /** Aborts when the window goes (the user closed it, its time ran out, or Beaver closed it): it ends the downloads in it. */
    signal: AbortSignal;
    /** Whether the window shows the site's own page, not a challenge, and has for a moment. */
    looksClear(): boolean;
    /** Whether the page the window was sent to led to another site's page, and has stayed there for a while. */
    landedElsewhere(): boolean;
    /** Show another site's page, for its check. */
    show(url: string, site: PdfRecoverySite): void;
    /** The page the window shows now ('' between loads). */
    location(): string;
    /** The page's title now. */
    title(): string;
    /** The latest top-level response the window got. */
    lastResponse(): PageResponse | null;
    /** How long the window has shown the same page, with no new top-level response. */
    quietFor(): number;
    /** Why the window went: the user closed it, its time ran out, or Beaver closed it. Null while open. */
    endedBy(): 'user' | 'timeout' | 'beaver' | null;
    /** The window's `<browser>` to download in, once the window is set up; null once it is gone. */
    browser(): Promise<any>;
    /** Give the window its full time again: it is making progress. */
    keepOpen(): void;
    /** Bring the window back to the front. */
    focus(): void;
    /** Close the window. */
    close(): void;
}

/** Whether this Zotero can show a check under a plain browser identity (Zotero 9 and later). */
export function canOpenCheckWindow(): boolean {
    return typeof (Zotero as any).VersionHeader?.getPlainFirefoxUA === 'function'
        && typeof (Zotero as any).openInViewer === 'function';
}

export interface CheckWindowOptions {
    /** The cookie container the window's pages load in; the default store without it. */
    userContextId?: number;
    /** How long the window waits without progress; `CHECK_TIMEOUT_MS` without it. */
    timeoutMs?: number;
    /** Told every top-level response the window's pages get, redirects included. */
    onResponse?: (response: PageResponse, channel: any) => void;
    /** Names the window's pages in the log instead of their URLs, which must not be logged. */
    logLabel?: string;
}

/**
 * Open `url` for the user to pass `site`'s check. Without a site, the window
 * only shows its pages and reports where they are (`location`, `quietFor`):
 * its caller decides when it is done.
 */
export function openCheckWindow(url: string, firstSite: PdfRecoverySite | null, options: CheckWindowOptions = {}): CheckWindow {
    const timers = getSystemTimers();
    const timeoutMs = options.timeoutMs ?? CHECK_TIMEOUT_MS;
    let site = firstSite;
    const gone = new AbortController();
    let done = false;
    let win: Window | null = null;
    let clearSince: number | null = null;
    let elsewhereSince: number | null = null;
    /** The page shown when `show` was called: it is the previous site's, not where the new page leads. */
    let staleLocation: string | null = null;
    /** The page's location and title at the last look. */
    let lastLocation = '';
    let lastTitle = '';
    /** The latest top-level response the window's browser got. */
    let lastResponse: PageResponse | null = null;
    let stopWatching: (() => void) | null = null;
    /** When the window last showed a new page or got a new top-level response. */
    let changedAt = Date.now();
    let endedBy: 'user' | 'timeout' | 'beaver' | null = null;

    const finish = (by: 'user' | 'timeout' | 'beaver' = 'beaver') => {
        if (done) return;
        done = true;
        endedBy = by;
        timers.clearTimeout(deadline);
        stopWatching?.();
        try {
            if (win && !win.closed) win.close();
        } catch { /* already gone */ }
        gone.abort();
    };
    let deadline = timers.setTimeout(() => finish('timeout'), timeoutMs);
    const keepOpen = () => {
        if (done) return;
        timers.clearTimeout(deadline);
        deadline = timers.setTimeout(() => finish('timeout'), timeoutMs);
    };
    const element = (): any => {
        // A window the user closed ends at once, not at the next look.
        if (!done && win?.closed) finish('user');
        return done || !win ? null : win.document?.querySelector('browser') ?? null;
    };

    try {
        win = (Zotero as any).openInViewer(url, {
            customUserAgent: (Zotero as any).VersionHeader.getPlainFirefoxUA(),
            ...(options.userContextId ? { userContextId: options.userContextId } : {}),
        }) as Window;
    } catch (error) {
        logger(`pdfRecovery: could not open the check window: ${error}`, 1);
        finish();
    }

    // The viewer sets its browser up (identity, then its first page) in its
    // load handler, which marks the window with `viewerOriginalURI`. Nothing
    // else may load into that browser before: it would go under Zotero's identity.
    // Its responses are watched from the moment the browser exists, so the
    // answer to the first page counts too.
    const onResponse = (response: PageResponse, channel: any) => {
        lastResponse = response;
        changedAt = Date.now();
        options.onResponse?.(response, channel);
    };
    // In a container, the viewer replaces its `<browser>` element as it opens:
    // its responses are watched by container, from the start.
    if (options.userContextId) stopWatching = watchPageResponses({ userContextId: options.userContextId }, onResponse);
    const watch = () => {
        const page = stopWatching ? null : element();
        if (page) stopWatching = watchPageResponses(page, onResponse);
    };
    const ready = (async () => {
        while (!done && !(win && (win as any).viewerOriginalURI !== undefined && element())) {
            watch();
            if (!win || win.closed) finish('user');
            else await systemDelay(READY_POLL_MS);
        }
        watch();
    })();
    const browser = async (): Promise<any> => {
        await ready;
        return element();
    };

    const focus = () => {
        if (done || !win || win.closed) return;
        try {
            const activate = (Zotero as any).Utilities?.Internal?.activate;
            if (typeof activate === 'function') activate(win);
            else win.focus();
        } catch (error) {
            logger(`pdfRecovery: could not focus the check window: ${error}`, 2);
        }
    };

    void (async () => {
        // Its first page is the viewer's to load.
        await ready;
        while (!done) {
            await systemDelay(POLL_MS);
            if (done) return;
            if (!win || win.closed) {
                finish('user');
                return;
            }
            const page = element();
            let location = '';
            let title = '';
            try {
                location = page?.currentURI?.spec ?? '';
                title = page?.contentTitle ?? '';
            } catch { /* the page is between loads */ }
            lastTitle = title;
            if (location !== lastLocation) {
                lastLocation = location;
                changedAt = Date.now();
                clearSince = null;
                elsewhereSince = null;
                continue;
            }
            if (!site) continue;
            const check = isCheckPage(lastResponse, location, title);
            if (!check && isSitePage(site, location, title)) {
                elsewhereSince = null;
                clearSince ??= Date.now();
            } else {
                clearSince = null;
                elsewhereSince = !check && location !== staleLocation && isOtherSitePage(site, location, title)
                    ? elsewhereSince ?? Date.now()
                    : null;
            }
        }
    })().catch((error) => {
        logger(`pdfRecovery: check window polling failed: ${error}`, 1);
        finish();
    });

    const show = (next: string, nextSite: PdfRecoverySite) => {
        site = nextSite;
        clearSince = null;
        elsewhereSince = null;
        staleLocation = lastLocation;
        keepOpen();
        // Not before the viewer loaded its own first page, which would replace this one.
        void ready.then(() => {
            const page = element();
            if (!page) return;
            try {
                page.loadURI(Services.io.newURI(next), {
                    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
                });
            } catch (error) {
                logger(`pdfRecovery: could not show ${options.logLabel ?? next} in the check window: ${error}`, 1);
                finish();
            }
        });
    };

    focus();
    return {
        signal: gone.signal,
        looksClear: () => !done && clearSince !== null && Date.now() - clearSince >= SETTLE_MS,
        landedElsewhere: () => !done && elsewhereSince !== null && Date.now() - elsewhereSince >= OFF_SITE_MS,
        show,
        location: () => lastLocation,
        title: () => lastTitle,
        lastResponse: () => lastResponse,
        quietFor: () => Date.now() - changedAt,
        endedBy: () => endedBy,
        browser,
        keepOpen,
        focus,
        close: () => finish('beaver'),
    };
}
