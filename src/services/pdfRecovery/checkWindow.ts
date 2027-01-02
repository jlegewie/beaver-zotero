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

/** A window Beaver shows a site's pages in, for the user. */
export interface PageWindow {
    /** Aborts when the window goes (the user closed it, its time ran out, or Beaver closed it): it ends the downloads in it. */
    signal: AbortSignal;
    /** The window's `<browser>` to download in, once the window is set up; null once it is gone. */
    browser(): Promise<any>;
    /** Give the window its full time again: it is making progress. */
    keepOpen(): void;
    /** Bring the window back to the front. */
    focus(): void;
    /** Close the window. */
    close(): void;
}

export interface CheckWindow extends PageWindow {
    /** Whether the window shows the site's own page, not a challenge, and has for a moment. */
    looksClear(): boolean;
    /** Whether the page the window was sent to led to another site's page, and has stayed there for a while. */
    landedElsewhere(): boolean;
    /** Show another site's page, for its check. */
    show(url: string, site: PdfRecoverySite): void;
}

/** Whether this Zotero can show a check under a plain browser identity (Zotero 9 and later). */
export function canOpenCheckWindow(): boolean {
    return typeof (Zotero as any).VersionHeader?.getPlainFirefoxUA === 'function'
        && typeof (Zotero as any).openInViewer === 'function';
}

/** Open `url` for the user to pass `site`'s check. */
export function openCheckWindow(url: string, firstSite: PdfRecoverySite, embedded?: { win: Window; browser: any; close(): void }): CheckWindow {
    const timers = getSystemTimers();
    let site = firstSite;
    const gone = new AbortController();
    let done = false;
    let win: Window | null = null;
    let clearSince: number | null = null;
    let elsewhereSince: number | null = null;
    /** The page shown when `show` was called: it is the previous site's, not where the new page leads. */
    let staleLocation: string | null = null;
    /** The page's location at the last look. */
    let lastLocation = '';
    /** The latest top-level response the window's browser got. */
    let lastResponse: PageResponse | null = null;
    let stopWatching: (() => void) | null = null;

    const finish = () => {
        if (done) return;
        done = true;
        timers.clearTimeout(deadline);
        stopWatching?.();
        try {
            if (embedded) embedded.close();
            else if (win && !win.closed) win.close();
        } catch { /* already gone */ }
        gone.abort();
    };
    let deadline = timers.setTimeout(() => finish(), CHECK_TIMEOUT_MS);
    const keepOpen = () => {
        if (done) return;
        timers.clearTimeout(deadline);
        deadline = timers.setTimeout(() => finish(), CHECK_TIMEOUT_MS);
    };
    const element = (): any => {
        // A window the user closed ends at once, not at the next look.
        if (!done && win?.closed) finish();
        return done || !win ? null : embedded?.browser ?? win.document?.querySelector('browser') ?? null;
    };

    try {
        win = embedded?.win ?? (Zotero as any).openInViewer(url, {
            customUserAgent: (Zotero as any).VersionHeader.getPlainFirefoxUA(),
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
    const watch = () => {
        const page = stopWatching ? null : element();
        if (page) stopWatching = watchPageResponses(page, (response) => { lastResponse = response; });
    };
    const ready = (async () => {
        while (!done && !embedded && !(win && (win as any).viewerOriginalURI !== undefined && element())) {
            watch();
            if (!win || win.closed) finish();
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
                finish();
                return;
            }
            const page = element();
            let location = '';
            let title = '';
            try {
                location = page?.currentURI?.spec ?? '';
                title = page?.contentTitle ?? '';
            } catch { /* the page is between loads */ }
            if (location !== lastLocation) {
                lastLocation = location;
                clearSince = null;
                elsewhereSince = null;
                continue;
            }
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
                logger(`pdfRecovery: could not show ${next} in the check window: ${error}`, 1);
                finish();
            }
        });
    };

    if (embedded) show(url, firstSite);
    else focus();
    return {
        signal: gone.signal,
        looksClear: () => !done && clearSince !== null && Date.now() - clearSince >= SETTLE_MS,
        landedElsewhere: () => !done && elsewhereSince !== null && Date.now() - elsewhereSince >= OFF_SITE_MS,
        show,
        browser,
        keepOpen,
        focus,
        close: () => finish(),
    };
}
