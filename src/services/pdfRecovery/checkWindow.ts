/**
 * The window where the user passes a site's human check.
 *
 * One paper's page opens in Zotero's basic viewer under a plain Firefox
 * identity: Cloudflare's widget loops when the user agent names Zotero. The
 * window does not decide whether the check is passed. It only says when its
 * page looks like the site's own (`looksClear`), which is the recovery job's
 * cue to try a download: a download that goes through is the proof.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { getSystemTimers, systemDelay } from '../../utils/systemTimers';
import type { PdfRecoverySite } from './sites';

/** How long the user has to pass the check. */
export const CHECK_TIMEOUT_MS = 3 * 60_000;
const POLL_MS = 500;
/** How long the site's page must stay put without a challenge to look clear. */
const SETTLE_MS = 2_000;

/** Titles of challenge pages (Cloudflare, the site's own robot check). */
const CHALLENGE_TITLE = /just a moment|are you a robot|attention required|verify you are human|security check/i;

/** How a check window ended: the user closed it, its time ran out, or Beaver closed it. */
export type CheckWindowEnd = 'closed' | 'timeout' | 'done';

export interface CheckWindow {
    /** Settles when the window goes, for whichever reason. */
    ended: Promise<CheckWindowEnd>;
    /** Whether the window shows the site's own page, not a challenge, and has for a moment. */
    looksClear(): boolean;
    /** Bring the window back to the front. */
    focus(): void;
    /** Close the window; `ended` settles as `done`. */
    close(): void;
}

/** Whether this Zotero can show a check under a plain browser identity (Zotero 9 and later). */
export function canOpenCheckWindow(): boolean {
    return typeof (Zotero as any).VersionHeader?.getPlainFirefoxUA === 'function'
        && typeof (Zotero as any).openInViewer === 'function';
}

/** Whether a page at `location` titled `title` is `site`'s own page, not a challenge. */
export function isSitePage(site: PdfRecoverySite, location: string, title: string): boolean {
    let host = '';
    try { host = new URL(location).hostname; } catch { /* about:blank */ }
    return host === site.host && !!title && !CHALLENGE_TITLE.test(title);
}

/** Open `url` for the user to pass `site`'s check. */
export function openCheckWindow(url: string, site: PdfRecoverySite): CheckWindow {
    const timers = getSystemTimers();
    let settle!: (end: CheckWindowEnd) => void;
    const ended = new Promise<CheckWindowEnd>((resolve) => { settle = resolve; });
    let done = false;
    let win: Window | null = null;
    let clearSince: number | null = null;

    const finish = (end: CheckWindowEnd) => {
        if (done) return;
        done = true;
        timers.clearTimeout(deadline);
        try {
            if (win && !win.closed) win.close();
        } catch { /* already gone */ }
        settle(end);
    };
    const deadline = timers.setTimeout(() => finish('timeout'), CHECK_TIMEOUT_MS);

    try {
        win = (Zotero as any).openInViewer(url, {
            customUserAgent: (Zotero as any).VersionHeader.getPlainFirefoxUA(),
        }) as Window;
    } catch (error) {
        logger(`pdfRecovery: could not open the check window: ${error}`, 1);
        finish('closed');
    }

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
        let lastLocation = '';
        while (!done) {
            await systemDelay(POLL_MS);
            if (done) return;
            if (!win || win.closed) {
                finish('closed');
                return;
            }
            const browser = win.document?.querySelector('browser') as any;
            let location = '';
            let title = '';
            try {
                location = browser?.currentURI?.spec ?? '';
                title = browser?.contentTitle ?? '';
            } catch { /* the page is between loads */ }
            if (location !== lastLocation || !isSitePage(site, location, title)) {
                lastLocation = location;
                clearSince = null;
                continue;
            }
            clearSince ??= Date.now();
        }
    })().catch((error) => {
        logger(`pdfRecovery: check window polling failed: ${error}`, 1);
        finish('closed');
    });

    focus();
    return {
        ended,
        looksClear: () => !done && clearSince !== null && Date.now() - clearSince >= SETTLE_MS,
        focus,
        close: () => finish('done'),
    };
}
