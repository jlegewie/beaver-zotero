/**
 * Beaver's download from a recovery site that turns away every plain request
 * (one with a `pdfLink` in `sites.ts`), such as a site behind
 * Cloudflare's bot check.
 *
 * Zotero's resolvers request pages and files with plain HTTP requests, which
 * such a site refuses even after the user passed its check. A hidden browser
 * under a plain Firefox identity gets through once a check window has loaded
 * the site: it runs the check's script with the cookies the window left.
 * Started cold, it stays on the challenge page. So this download loads the
 * paper's page in a hidden browser, waits for the site's own page, takes the
 * PDF link the site's rule names (`pdfLink`), and opens it with the page as
 * referrer: some sites send a request without one back to the page. The file
 * is taken off this browser's own response (`catchPdf`).
 *
 * Esbuild-safe; Zotero's browser module is loaded when a download starts.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { getSystemTimers, systemDelay } from '../../utils/systemTimers';
import { looksLikePdfBytes } from '../itemImport/pdfLinkImport';
import { removeDirectory, type DownloadedFile, type PdfSource } from '../pdfAttachmentFetch';
import { PDF_FETCH_CANCELLED_MESSAGE, PdfFetchFailure } from '../pdfFetchDiagnostics';
import { itemDoi, itemPageUrl } from './itemPage';
import { isChallengeTitle, isSitePage, pdfRecoverySite, type PdfRecoverySite, type SitePage } from './sites';

/** Access method this download reports in the attempt trail. */
export const SITE_BROWSER_ACCESS_METHOD = 'site_browser';

/** Longest wait for the site's own page to appear in the hidden browser. */
const PAGE_TIMEOUT_MS = 20_000;
/**
 * Longest a challenge page may stay up before the site counts as blocking:
 * a check the browser may pass clears in a few seconds.
 */
const CHALLENGE_TIMEOUT_MS = 8_000;
/** How long the site's page runs before its PDF link is opened. */
const PAGE_SETTLE_MS = 2_000;
/** Longest wait for the PDF once its link is opened. */
const PDF_TIMEOUT_MS = 30_000;
/** How long a page that loaded instead of the PDF may still lead to it. */
const PAGE_INSTEAD_GRACE_MS = 3_000;
const POLL_MS = 250;

interface HiddenBrowserLike {
    _createdPromise: Promise<void>;
    _browser: any;
    currentURI?: { spec: string };
    load(url: string): Promise<boolean>;
    getPageData(props: string[]): Promise<Record<string, any>>;
    destroy(): void;
}

function hostOf(url: string): string | null {
    try {
        return new URL(url).hostname.toLowerCase() || null;
    } catch {
        return null;
    }
}

/** The `<browser>` element a network channel loads into. */
function channelBrowser(channel: any): unknown {
    for (const callbacks of [channel?.notificationCallbacks, channel?.loadGroup?.notificationCallbacks]) {
        try {
            const element = callbacks?.getInterface(Ci.nsILoadContext)?.topFrameElement;
            if (element) return element;
        } catch { /* not a browser load */ }
    }
    return null;
}

/**
 * Take the PDF pages `target` loads, and only its, before Firefox shows
 * or saves them: their response goes to `onPdf` instead. Zotero's MIME
 * handler would take every PDF document Zotero loads while registered.
 * Returns the function that stops watching.
 */
function catchPdf(target: unknown, onPdf: (bytes: Uint8Array) => void): () => void {
    const BinaryInputStream = Components.Constructor('@mozilla.org/binaryinputstream;1', 'nsIBinaryInputStream', 'setInputStream') as any;
    const observer = {
        observe(subject: any) {
            let channel: any;
            try {
                channel = subject.QueryInterface(Ci.nsIHttpChannel);
                // The page itself, not a frame in it: a framed PDF is not the paper.
                if (!channel.isDocument || !channel.loadInfo?.isTopLevelLoad || channelBrowser(channel) !== target) return;
                const type = String(channel.getResponseHeader('Content-Type')).split(';')[0].trim().toLowerCase();
                if (type !== 'application/pdf') return;
            } catch {
                return;
            }
            const chunks: Uint8Array[] = [];
            const listener = {
                onStartRequest() {},
                onDataAvailable(_request: unknown, stream: unknown, _offset: number, count: number) {
                    const buffer = new ArrayBuffer(count);
                    new BinaryInputStream(stream).readArrayBuffer(count, buffer);
                    chunks.push(new Uint8Array(buffer));
                },
                onStopRequest(_request: unknown, status: number) {
                    if (!Components.isSuccessCode(status)) return;
                    const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
                    let at = 0;
                    for (const chunk of chunks) {
                        bytes.set(chunk, at);
                        at += chunk.length;
                    }
                    onPdf(bytes);
                },
                QueryInterface: ChromeUtils.generateQI(['nsIStreamListener', 'nsIRequestObserver']),
            };
            try {
                const original = channel.QueryInterface(Ci.nsITraceableChannel).setNewListener(listener);
                // As Zotero's MIME handler does: the page's own listener sees the load end.
                original.onStopRequest(channel, Components.results.NS_BINDING_ABORTED);
            } catch (error) {
                logger(`siteBrowserSource: could not take the PDF response: ${error}`, 2);
            }
        },
    };
    Services.obs.addObserver(observer, 'http-on-examine-response');
    return () => Services.obs.removeObserver(observer, 'http-on-examine-response');
}

/** `promise`, or a rejection after `ms`. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
    const timers = getSystemTimers();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = timers.setTimeout(() => reject(new PdfFetchFailure('network_error', `Timed out ${what}`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => timers.clearTimeout(timer));
}

/**
 * Load the paper's page in a hidden browser and return its PDF from `site`.
 *
 * @param onHost Told the host the download reached, for the attempt trail.
 * @throws PdfFetchFailure naming what stopped it, or the cancellation error.
 */
async function downloadThroughBrowser(
    site: PdfRecoverySite,
    pdfLink: (page: SitePage) => string | null,
    paper: { pageUrl: string; doi: string | null },
    signal: AbortSignal,
    assertAccess: () => void,
    onHost: (host: string) => void,
): Promise<{ bytes: Uint8Array; url: string }> {
    const { HiddenBrowser } = ChromeUtils.importESModule('chrome://zotero/content/HiddenBrowser.mjs') as any;
    const browser: HiddenBrowserLike = new HiddenBrowser({
        customUserAgent: (Zotero as any).VersionHeader.getPlainFirefoxUA(),
    });
    // Set by `catchPdf`; typed so the checks below are not narrowed away.
    let pdf = null as Uint8Array | null;
    let stopCatching: (() => void) | null = null;
    let progress: { remove(): void } | null = null;
    // Before each request: the library may have left the scope meanwhile.
    const assertCurrent = () => {
        if (signal.aborted) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
        assertAccess();
    };
    try {
        await browser._createdPromise;
        assertCurrent();
        const target = browser._browser;
        // Before the page loads: a site may answer the page link with the PDF itself.
        stopCatching = catchPdf(target, (bytes) => { pdf ??= bytes; });

        // The page. Not awaited: it settles at the first document, often a challenge.
        void browser.load(paper.pageUrl).catch(() => {});
        const page = await waitForSitePage(browser, site, signal, () => !!pdf, onHost);
        if (pdf) return { bytes: pdf, url: page };

        // The page's own scripts may still set what its PDF link needs.
        await systemDelay(PAGE_SETTLE_MS);
        assertCurrent();
        // Most rules build the link from the page's URL; a page that never
        // finishes loading leaves them the empty HTML.
        const html = await within(browser.getPageData(['documentHTML']), 10_000, 'reading the page')
            .then((data) => String(data?.documentHTML ?? ''), () => '');
        const link = pdfLink({ url: page, doi: paper.doi, html });
        if (!link) throw new PdfFetchFailure('no_pdf_found', `${site.name} page has no PDF link`);
        assertCurrent();

        // A document that loads after the link opens is a page, not the PDF.
        let pageLoadedAt: number | null = null;
        const listener = {
            onLocationChange(webProgress: any, _request: unknown, _location: unknown, flags: number) {
                if (!webProgress?.isTopLevel || (flags & (Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT ?? 1))) return;
                pageLoadedAt = Date.now();
            },
            QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
        };
        target.webProgress.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_LOCATION);
        progress = { remove: () => target.webProgress?.removeProgressListener(listener) };

        const pageUri = Services.io.newURI(page);
        const ReferrerInfo = Components.Constructor('@mozilla.org/referrer-info;1', 'nsIReferrerInfo', 'init') as any;
        target.loadURI(Services.io.newURI(link), {
            triggeringPrincipal: Services.scriptSecurityManager.createContentPrincipal(pageUri, {}),
            referrerInfo: new ReferrerInfo(Ci.nsIReferrerInfo.UNSAFE_URL, true, pageUri),
            // `catchPdf` sees only responses from the network: a PDF served
            // from the cache would never arrive.
            loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE,
        });

        const deadline = Date.now() + PDF_TIMEOUT_MS;
        while (!pdf) {
            assertCurrent();
            const now = Date.now();
            if (now > deadline || (pageLoadedAt !== null && now - pageLoadedAt > PAGE_INSTEAD_GRACE_MS)) {
                const title = String(target.contentTitle ?? '');
                if (isChallengeTitle(title)) throw new PdfFetchFailure('bot_challenge', `${site.name} challenged the PDF link`);
                throw new PdfFetchFailure(now > deadline ? 'network_error' : 'not_pdf', `${site.name} sent no PDF`);
            }
            await systemDelay(POLL_MS);
        }
        // The link opened, not where it redirected: that is often a one-time file URL.
        return { bytes: pdf, url: link };
    } finally {
        progress?.remove();
        stopCatching?.();
        browser.destroy();
    }
}

/**
 * Wait until the hidden browser shows `site`'s own page. Returns its URL.
 *
 * @throws PdfFetchFailure: `bot_challenge` when a challenge stays up,
 * `no_pdf_found` when the paper's page never comes.
 */
async function waitForSitePage(
    browser: HiddenBrowserLike,
    site: PdfRecoverySite,
    signal: AbortSignal,
    pdfArrived: () => boolean,
    onHost: (host: string) => void,
): Promise<string> {
    const started = Date.now();
    let challengedSince: number | null = null;
    for (;;) {
        if (signal.aborted) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
        if (pdfArrived()) return browser.currentURI?.spec ?? '';
        let location = '';
        let title = '';
        try {
            location = browser.currentURI?.spec ?? '';
            title = String(browser._browser?.contentTitle ?? '');
        } catch { /* between loads */ }
        const host = hostOf(location);
        if (host && pdfRecoverySite(host) === site) onHost(host);
        if (isSitePage(site, location, title)) return location;
        const now = Date.now();
        if (isChallengeTitle(title)) {
            challengedSince ??= now;
            if (now - challengedSince > CHALLENGE_TIMEOUT_MS) {
                throw new PdfFetchFailure('bot_challenge', `${site.name} kept its check up`);
            }
        } else {
            challengedSince = null;
        }
        if (now - started > PAGE_TIMEOUT_MS) {
            throw new PdfFetchFailure('no_pdf_found', `The paper's page on ${site.name} did not load`);
        }
        await systemDelay(POLL_MS);
    }
}

/** Keep a downloaded PDF in a private temporary directory, as Zotero's downloads are kept. */
async function storeFile(bytes: Uint8Array, url: string): Promise<DownloadedFile> {
    const directory = (await (Zotero.Attachments as any).createTemporaryStorageDirectory()).path as string;
    const path = PathUtils.join(directory, 'file.pdf');
    try {
        await IOUtils.write(path, bytes);
    } catch (error) {
        await removeDirectory(directory);
        throw error;
    }
    return { directory, path, url, mimeType: 'application/pdf', accessMethod: SITE_BROWSER_ACCESS_METHOD };
}

/**
 * A recovery site's PDF for the item, from its page (DOI link or URL), as a
 * PDF source. Null without a page, or for a site without a `pdfLink`. Takes
 * the site's turn first (`reserveSiteTurn`): it goes only while a check
 * window or a recent download opened the site, and spaced out. Records one
 * attempt; a failure leaves the next source to try.
 *
 * @param options.pacedHosts Sites the caller already took this download's turn at.
 */
export function siteBrowserSource(site: PdfRecoverySite, options: { pacedHosts?: string[] } = {}): PdfSource {
    return async ({ item, signal, assertAccess, diagnostics }) => {
        const pdfLink = site.pdfLink;
        if (!pdfLink) return null;
        await item.loadDataType('itemData');
        const pageUrl = itemPageUrl(item);
        if (!pageUrl) return null;
        let host = site.host;
        try {
            assertAccess();
            await Zotero.Beaver?.pdfRecovery?.reserveSiteTurn(site, new Set(options.pacedHosts));
            const { bytes, url } = await downloadThroughBrowser(
                site, pdfLink, { pageUrl, doi: itemDoi(item) }, signal, assertAccess, (reached) => { host = reached; },
            );
            if (signal.aborted) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
            assertAccess();
            if (!looksLikePdfBytes(bytes)) throw new PdfFetchFailure('not_pdf', `${site.name} sent a file that is not a PDF`);
            const file = await storeFile(bytes, url || pageUrl);
            diagnostics?.recordSourceAttempt(SITE_BROWSER_ACCESS_METHOD, host);
            return file;
        } catch (error) {
            diagnostics?.recordSourceAttempt(SITE_BROWSER_ACCESS_METHOD, host, error);
            if (signal.aborted) throw error;
            assertAccess();
            logger(`siteBrowserSource: ${site.name} download of ${pageUrl} failed: ${error}`, 2);
            return null;
        }
    };
}
