/**
 * Keep Zotero's CAPTCHA window out of unattended PDF fetches.
 *
 * Some hosts answer an automated request with a bot challenge. Zotero then
 * opens a real window and waits for a human to solve it — fine for "Find Full
 * Text", wrong when an agent is adding items in the background.
 *
 * Refuse those URLs via `onBeforeRequest` (a throw skips the URL). Only
 * challenge-table entries with a `captchaLocator` can open a window; hosts
 * without one (PMC, WorldCat) stay in the hidden browser and are left alone.
 * A PDF recovery site (`services/pdfRecovery/sites.ts`) that a download
 * recently got through to is let through, spaced out, to Zotero's hidden
 * browser.
 *
 * Any other host that answered an unattended download with a bot check is
 * skipped for a while (`noteRefusedRequest`), so downloads stop asking a
 * host that is challenging them.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { classifyRequestError, isMarkedChallenge, responseUrlOf } from '../services/pdfFetchDiagnostics';
import { pdfRecoverySiteForUrl } from '../services/pdfRecovery/sites';

/** Thrown to cancel a request; `downloadFirstAvailableFile` skips the URL. */
export class ChallengeUrlSkipped extends Error {
    constructor(url: string, reason = 'would open a CAPTCHA window') {
        super(`Skipped bot-challenge URL that ${reason}: ${url}`);
        this.name = 'ChallengeUrlSkipped';
    }
}

/**
 * Thrown to skip a URL on a PDF recovery site whose queue is full: Beaver
 * itself held the request back, so it says nothing about the site's check.
 */
export class SiteBusySkipped extends Error {
    constructor(url: string) {
        super(`Skipped a request to a busy site: ${url}`);
        this.name = 'SiteBusySkipped';
    }
}

/**
 * Would Zotero open a CAPTCHA window for this URL if the download failed?
 *
 * Uses Zotero's own challenge table (`BrowserRequest`, or the older
 * `BrowserDownload`) so we track the current list. Returns false if neither
 * is present — an unknown build should fetch normally, not refuse every URL.
 */
export function isCaptchaChallengeUrl(url: string): boolean {
    const api = (Zotero as any).BrowserRequest ?? (Zotero as any).BrowserDownload;
    if (!api) return false;
    try {
        if (typeof api.getEntryForURL === 'function') {
            return !!api.getEntryForURL(url)?.captchaLocator;
        }
        // Older shape: a separate predicate and locator lookup.
        return !!(api.shouldAttemptDownloadViaBrowser?.(url) && api.getCaptchaLocator?.(url));
    } catch (e) {
        logger(`pdfChallengeUrls: could not classify ${url}: ${e}`, 2);
        return false;
    }
}

/**
 * `onBeforeRequest` hook for `addFileFromURLs`. Throws to skip URLs that
 * would open a CAPTCHA window, including ones from Zotero's own resolvers.
 */
export function refuseCaptchaChallengeUrls(url: string): void {
    if (isCaptchaChallengeUrl(url)) {
        logger(`pdfChallengeUrls: skipping ${url} — it would open a CAPTCHA window`, 2);
        throw new ChallengeUrlSkipped(url);
    }
}

/**
 * `onBeforeRequest` hook for unattended downloads that never open a window
 * (`shouldDisplayCaptcha: false`): like {@link refuseCaptchaChallengeUrls},
 * except that a PDF recovery site a download recently got through to goes
 * through, the download's first request to it after waiting its turn there.
 * A URL on a host that recently challenged a download is skipped.
 *
 * @param pacedHosts One per download: the sites it already waited for.
 */
export async function admitChallengeUrl(url: string, pacedHosts?: Set<string>): Promise<void> {
    if (!isCaptchaChallengeUrl(url)) {
        if (Zotero.Beaver?.pdfRecovery?.recentlyChallenged(url)) {
            logger(`pdfChallengeUrls: skipping ${url} — its host challenged a download lately`, 3);
            throw new ChallengeUrlSkipped(url, 'is on a host that challenged a download lately');
        }
        return;
    }
    // Throws when no download got through to the site lately, or it is busy.
    if (await Zotero.Beaver?.pdfRecovery?.reserveSiteRequest(url, pacedHosts)) return;
    refuseCaptchaChallengeUrls(url);
}

/**
 * `onRequestError` companion of {@link admitChallengeUrl}: a response that
 * was a bot check makes later unattended downloads skip its host for a while
 * (`noteChallenge`), and a recovery site Zotero downloads from itself that
 * answered with a rate limit is no longer counted open. `requestedUrl` names the host when the error
 * carries no response.
 */
export function noteRefusedRequest(error: unknown, requestedUrl: string): void {
    const recovery = Zotero.Beaver?.pdfRecovery;
    if (!recovery) return;
    const url = responseUrlOf(error) ?? requestedUrl;
    if (!url) return;
    const { outcome, status } = classifyRequestError(error);
    // A check Zotero's browser met (no status), or a response Cloudflare
    // marked as one: a 403 from Cloudflare alone may be a paywall.
    if (outcome === 'bot_challenge' && (status === undefined || isMarkedChallenge((error as any)?.xmlhttp))) {
        recovery.noteChallenge(url);
    } else if (status === 429) {
        // A real response, not Beaver's own pacing (`SiteBusySkipped`). A
        // site with a `pdfLink` refuses plain requests anyway: its own download decides.
        const site = pdfRecoverySiteForUrl(url);
        if (site && !site.pdfLink) recovery.closeSite(site);
    }
}
