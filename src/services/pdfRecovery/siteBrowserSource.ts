/**
 * Beaver's download from a recovery site that turns away every plain request
 * (one with a `pdfLink` in `sites.ts`), such as a site behind
 * Cloudflare's bot check.
 *
 * Zotero's resolvers request pages and files with plain HTTP requests, which
 * such a site refuses even after the user passed its check. A browser under
 * a plain Firefox identity gets through: a hidden one, once a check window
 * has loaded the site (it runs the check's script with the cookies the
 * window left), or the check window itself, where the user passes any check
 * the site shows. So this download loads the paper's page in one of them,
 * waits for the site's own page, takes the PDF link the site's rule names
 * (`pdfLink`), and opens it with the page as referrer: some sites send a
 * request without one back to the page. The file is taken off that
 * browser's own response (`catchPdf`).
 *
 * Esbuild-safe; Zotero's browser module is loaded when a download starts.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { systemDelay } from '../../utils/systemTimers';
import { looksLikePdfBytes } from '../itemImport/pdfLinkImport';
import { withTimeout } from '../itemImport/zoteroApis';
import { removeDirectory, type DownloadedFile, type PdfSource } from '../pdfAttachmentFetch';
import { outcomeOfStatus, PDF_FETCH_CANCELLED_MESSAGE, PdfFetchFailure, type PdfFailureOutcome } from '../pdfFetchDiagnostics';
import { itemDoi, itemPageUrl } from './itemPage';
import { hostOfUrl, isCheckPage, watchPageResponses, type PageResponse } from './pageResponses';
import {
    doiOfLink,
    isOtherSitePage,
    isSitePage,
    OFF_SITE_MS,
    pdfRecoverySite,
    type PdfRecoverySite,
    type SitePage,
} from './sites';

/** Access method this download reports in the attempt trail. */
export const SITE_BROWSER_ACCESS_METHOD = 'site_browser';

/** Longest wait for the site's own page to appear in the hidden browser. */
const PAGE_TIMEOUT_MS = 20_000;
/** The same in the check window, where the user sees a slow page load. */
const WINDOW_PAGE_TIMEOUT_MS = 60_000;
/**
 * Longest a challenge page may stay up before the site counts as blocking:
 * a check the browser may pass clears in a few seconds.
 */
const CHALLENGE_TIMEOUT_MS = 8_000;
/** Longest wait for the page's HTML. */
const PAGE_HTML_TIMEOUT_MS = 10_000;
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
    load(url: string): Promise<boolean>;
    getPageData(props: string[]): Promise<Record<string, any>>;
    destroy(): void;
}

/** The browser a download runs in: a hidden one of its own, or the check window's. */
interface SiteBrowser {
    /** The `<browser>` element. */
    element: any;
    /** Start loading the paper's page. */
    load(url: string): void;
    /** The page's HTML, '' when it cannot be read. */
    html(): Promise<string>;
    /** The user is there to pass a check the site shows: wait for them, not a few seconds. */
    attended: boolean;
}

/**
 * Take the PDF pages `target` loads, and only its, before Firefox shows
 * or saves them: their response goes to `onPdf` instead. Zotero's MIME
 * handler would take every PDF document Zotero loads while registered.
 * Every top-level response also goes to `onResponse`. Returns the function
 * that stops watching.
 */
function catchPdf(
    target: unknown,
    onPdf: (bytes: Uint8Array, url: string) => void,
    onResponse: (response: PageResponse) => void,
): () => void {
    const BinaryInputStream = Components.Constructor('@mozilla.org/binaryinputstream;1', 'nsIBinaryInputStream', 'setInputStream') as any;
    return watchPageResponses(target, (response, channel) => {
        onResponse(response);
        if (response.contentType !== 'application/pdf') return;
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
                onPdf(bytes, response.url);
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
    });
}

/**
 * Outcomes by which a site turned a download down, rather than lacking the
 * paper's PDF or leading elsewhere.
 */
const SITE_REFUSALS: ReadonlySet<PdfFailureOutcome> = new Set(['bot_challenge', 'rate_limited', 'forbidden', 'not_pdf']);

/** The URL without its fragment, to compare pages. */
const withoutHash = (url: string) => url.split('#')[0];

/**
 * Why the PDF link gave no PDF, from what the site answered (`response`,
 * its latest page) and where the browser ended up.
 */
function noPdfFailure(
    site: PdfRecoverySite,
    response: PageResponse | null,
    location: string,
    title: string,
    page: string,
    timedOut: boolean,
): PdfFetchFailure {
    if (isCheckPage(response, location, title)) {
        return new PdfFetchFailure('bot_challenge', `${site.name} challenged the PDF link`, response?.challenged ? response.url : location);
    }
    if (!response) return new PdfFetchFailure('network_error', `${site.name} did not answer the PDF link`);
    const status = response.status;
    const outcome = outcomeOfStatus(status) ?? (timedOut ? 'network_error' : 'not_pdf');
    const answer = location && withoutHash(location) === withoutHash(page)
        ? 'sent the PDF link back to the paper\'s page'
        : `answered the PDF link with a page (HTTP ${status})`;
    return new PdfFetchFailure(outcome, `${site.name} ${answer}, not the PDF`);
}

/**
 * Load the paper's page in `browser` and return its PDF from `site`.
 *
 * @param onHost Told the host the download reached, for the attempt trail.
 * @throws PdfFetchFailure naming what stopped it, or the cancellation error.
 */
async function downloadFromSite(
    site: PdfRecoverySite,
    pdfLink: (page: SitePage) => string | null,
    paper: { pageUrl: string; doi: string | null },
    browser: SiteBrowser,
    signal: AbortSignal,
    assertAccess: () => void,
    onHost: (host: string) => void,
): Promise<{ bytes: Uint8Array; url: string }> {
    // Set by `catchPdf`; typed so the checks below are not narrowed away.
    let pdf = null as Uint8Array | null;
    let stopCatching: (() => void) | null = null;
    let progress: { remove(): void } | null = null;
    // Before each request: the library may have left the scope meanwhile.
    const assertCurrent = () => {
        if (signal.aborted) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
        assertAccess();
    };
    const target = browser.element;
    // When the last top-level document loaded: a reused browser (the check
    // window) shows the previous paper's page until the next one loads.
    let loadedAt: number | null = null;
    /** The latest top-level response, to tell a check or a refusal from the site's page. */
    let lastResponse: PageResponse | null = null;
    try {
        assertCurrent();
        const listener = {
            onLocationChange(webProgress: any, _request: unknown, _location: unknown, flags: number) {
                if (!webProgress?.isTopLevel || (flags & (Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT ?? 1))) return;
                loadedAt = Date.now();
            },
            QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
        };
        target.webProgress.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_LOCATION);
        progress = { remove: () => target.webProgress?.removeProgressListener(listener) };
        // Before the page loads: a site may answer the page link with the PDF itself.
        let pdfHost: string | null = null;
        stopCatching = catchPdf(target, (bytes, url) => {
            if (pdf) return;
            pdf = bytes;
            pdfHost = hostOfUrl(url);
        }, (response) => { lastResponse = response; });

        browser.load(paper.pageUrl);
        const page = await waitForSitePage(target, site, signal, () => !!pdf, () => loadedAt !== null, () => lastResponse, onHost, browser.attended);
        if (pdf) {
            // The link led straight to a PDF, maybe on another host: the
            // attempt is that host's, not proof that the site let it through.
            if (pdfHost) onHost(pdfHost);
            return { bytes: pdf, url: page };
        }

        // The page's own scripts may still set what its PDF link needs.
        await systemDelay(PAGE_SETTLE_MS);
        assertCurrent();
        // Most rules build the link from the page's URL; a page that never
        // finishes loading leaves them the empty HTML.
        const html = await browser.html();
        const link = pdfLink({ url: page, doi: paper.doi, html });
        if (!link) throw new PdfFetchFailure('no_pdf_found', `${site.name} page has no PDF link`);
        assertCurrent();

        // A document that loads after the link opens is a page, not the PDF.
        loadedAt = null;
        lastResponse = null;
        const pageUri = Services.io.newURI(page);
        const ReferrerInfo = Components.Constructor('@mozilla.org/referrer-info;1', 'nsIReferrerInfo', 'init') as any;
        target.loadURI(Services.io.newURI(link), {
            triggeringPrincipal: Services.scriptSecurityManager.createContentPrincipal(pageUri, {}),
            referrerInfo: new ReferrerInfo(Ci.nsIReferrerInfo.UNSAFE_URL, true, pageUri),
            // `catchPdf` sees only responses from the network: a PDF served
            // from the cache would never arrive.
            loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE,
        });

        let deadline = Date.now() + PDF_TIMEOUT_MS;
        while (!pdf) {
            assertCurrent();
            const now = Date.now();
            const title = String(target.contentTitle ?? '');
            let location = '';
            try { location = loadedAt === null ? '' : String(target.currentURI?.spec ?? ''); } catch { /* between loads */ }
            // The link showed a check: in the window, the user passes it and the PDF follows.
            if (browser.attended && loadedAt !== null && isCheckPage(lastResponse, location, title)) {
                deadline = Math.max(deadline, now + PDF_TIMEOUT_MS);
                loadedAt = now;
            } else if (now > deadline || (loadedAt !== null && now - loadedAt > PAGE_INSTEAD_GRACE_MS)) {
                throw noPdfFailure(site, lastResponse, location, title, page, now > deadline);
            }
            await systemDelay(POLL_MS);
        }
        // The link opened, not where it redirected: that is often a one-time file URL.
        return { bytes: pdf, url: link };
    } finally {
        progress?.remove();
        stopCatching?.();
    }
}

/** A hidden browser of the download's own, under a plain Firefox identity. */
async function hiddenSiteBrowser(): Promise<SiteBrowser & { destroy(): void }> {
    const { HiddenBrowser } = ChromeUtils.importESModule('chrome://zotero/content/HiddenBrowser.mjs') as any;
    const browser: HiddenBrowserLike = new HiddenBrowser({
        customUserAgent: (Zotero as any).VersionHeader.getPlainFirefoxUA(),
    });
    try {
        await browser._createdPromise;
    } catch (error) {
        browser.destroy();
        throw error;
    }
    return {
        element: browser._browser,
        // Not awaited: it settles at the first document, often a challenge.
        load: (url) => { void browser.load(url).catch(() => {}); },
        html: () => withTimeout(browser.getPageData(['documentHTML']), PAGE_HTML_TIMEOUT_MS, 'Reading the page')
            .then((data) => String(data?.documentHTML ?? ''), () => ''),
        attended: false,
        destroy: () => browser.destroy(),
    };
}

/** The check window's browser, which keeps the plain Firefox identity the window opened with. */
function windowSiteBrowser(element: any): SiteBrowser {
    return {
        element,
        load: (url) => {
            element.loadURI(Services.io.newURI(url), {
                triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
            });
        },
        // Zotero's page-data actor, as a hidden browser reads its page.
        html: () => withTimeout(
            Promise.resolve().then(() => element.browsingContext.currentWindowGlobal.getActor('PageData').sendQuery('documentHTML')),
            PAGE_HTML_TIMEOUT_MS,
            'Reading the page',
        ).then((html) => String(html ?? ''), () => ''),
        attended: true,
    };
}

/**
 * Wait until `target` shows `site`'s own page, in a document loaded since
 * the download began (`pageLoaded`). Returns its URL. While
 * `attended`, a challenge stays up as long as the user takes with it (the
 * window's end cancels the download).
 *
 * @throws PdfFetchFailure: `bot_challenge` when a challenge stays up,
 * `no_pdf_found` when the paper's page never comes or leads to another site.
 */
async function waitForSitePage(
    target: any,
    site: PdfRecoverySite,
    signal: AbortSignal,
    pdfArrived: () => boolean,
    pageLoaded: () => boolean,
    lastResponse: () => PageResponse | null,
    onHost: (host: string) => void,
    attended: boolean,
): Promise<string> {
    let started = Date.now();
    let challengedSince: number | null = null;
    /** Another site's page the paper's page led to, and since when it is up. */
    let elsewhere = null as { location: string; since: number } | null;
    for (;;) {
        if (signal.aborted) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
        let location = '';
        let title = '';
        try {
            // Until a document loads, the browser still shows what it had.
            if (pageLoaded()) {
                location = target.currentURI?.spec ?? '';
                title = String(target.contentTitle ?? '');
            }
        } catch { /* between loads */ }
        if (pdfArrived()) return location;
        const host = hostOfUrl(location);
        if (host && pdfRecoverySite(host) === site) onHost(host);
        const response = lastResponse();
        // The site's rate limit, which it may word as its own page.
        if (response?.status === 429 && host && pdfRecoverySite(host) === site && hostOfUrl(response.url) === host) {
            throw new PdfFetchFailure('rate_limited', `${site.name} limited its requests`);
        }
        const check = isCheckPage(response, location, title);
        if (!check && isSitePage(site, location, title)) return location;
        const now = Date.now();
        // Only the site's own check blocks it: another site's is where the page led instead.
        if (check && (!host || pdfRecoverySite(host) === site)) {
            challengedSince ??= now;
            if (attended) started = now;
            else if (now - challengedSince > CHALLENGE_TIMEOUT_MS) {
                throw new PdfFetchFailure('bot_challenge', `${site.name} kept its check up`, location);
            }
        } else {
            challengedSince = null;
        }
        if (check || !isOtherSitePage(site, location, title)) elsewhere = null;
        else if (elsewhere?.location !== location) elsewhere = { location, since: now };
        else if (now - elsewhere.since > OFF_SITE_MS) {
            throw new PdfFetchFailure('no_pdf_found', `The paper's page led to ${host}, not ${site.name}`);
        }
        if (now - started > (attended ? WINDOW_PAGE_TIMEOUT_MS : PAGE_TIMEOUT_MS)) {
            throw new PdfFetchFailure('no_pdf_found', `The paper's page on ${site.name} did not load`);
        }
        await systemDelay(POLL_MS);
    }
}

/**
 * Keep a downloaded PDF in a private temporary directory, as Zotero's
 * downloads are kept. `version` names the attachment, as a resolver's
 * `articleVersion` does.
 */
async function storeFile(bytes: Uint8Array, url: string, version?: string): Promise<DownloadedFile> {
    const directory = (await (Zotero.Attachments as any).createTemporaryStorageDirectory()).path as string;
    const path = PathUtils.join(directory, 'file.pdf');
    try {
        await IOUtils.write(path, bytes);
    } catch (error) {
        await removeDirectory(directory);
        throw error;
    }
    return {
        directory,
        path,
        url,
        mimeType: 'application/pdf',
        accessMethod: SITE_BROWSER_ACCESS_METHOD,
        ...(version ? { props: { articleVersion: version } } : {}),
    };
}

/**
 * A recovery site's PDF for the item, from its page on the site (`pageUrl`,
 * else its DOI link or URL), as a PDF source. Null without a page, or for a
 * site without a `pdfLink`. Takes
 * the site's turn first (`reserveSiteTurn`): it goes only while a check
 * window or a recent download opened the site, and spaced out. Records one
 * attempt; a failure leaves the next source to try.
 *
 * @param options.window The check window's `<browser>` to download in, instead of a hidden one.
 * @param options.pageUrl The paper's page on the site, when the item's own DOI does not lead there.
 * @param options.version The version of the paper there (`submittedVersion`, ...), which names the attachment.
 */
export function siteBrowserSource(
    site: PdfRecoverySite,
    options: { window?: any; pageUrl?: string; version?: string } = {},
): PdfSource {
    return async ({ item, signal, assertAccess, diagnostics }) => {
        const pdfLink = site.pdfLink;
        if (!pdfLink) return null;
        if (!options.pageUrl) await item.loadDataType('itemData');
        const pageUrl = options.pageUrl ?? itemPageUrl(item);
        if (!pageUrl) return null;
        let host = site.host;
        try {
            assertAccess();
            await Zotero.Beaver?.pdfRecovery?.reserveSiteTurn(site);
            // The page's DOI: a repository's copy has its own.
            const paper = { pageUrl, doi: options.pageUrl ? doiOfLink(options.pageUrl) : itemDoi(item) };
            const onHost = (reached: string) => { host = reached; };
            let downloaded: { bytes: Uint8Array; url: string };
            if (options.window) {
                downloaded = await downloadFromSite(site, pdfLink, paper, windowSiteBrowser(options.window), signal, assertAccess, onHost);
            } else {
                const browser = await hiddenSiteBrowser();
                try {
                    downloaded = await downloadFromSite(site, pdfLink, paper, browser, signal, assertAccess, onHost);
                } finally {
                    browser.destroy();
                }
            }
            const { bytes, url } = downloaded;
            if (signal.aborted) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
            assertAccess();
            if (!looksLikePdfBytes(bytes)) throw new PdfFetchFailure('not_pdf', `${site.name} sent a file that is not a PDF`);
            const file = await storeFile(bytes, url || pageUrl, options.version);
            diagnostics?.recordSourceAttempt(SITE_BROWSER_ACCESS_METHOD, host);
            return file;
        } catch (error) {
            diagnostics?.recordSourceAttempt(SITE_BROWSER_ACCESS_METHOD, host, error);
            if (signal.aborted) throw error;
            assertAccess();
            logger(`siteBrowserSource: ${site.name} download of ${pageUrl} failed: ${error}`, 2);
            // The site turned an unattended download down: chat runs stop
            // counting on it until a download gets through again, and skip
            // the host that showed a check, as they do after Zotero's requests.
            if (!options.window && error instanceof PdfFetchFailure && SITE_REFUSALS.has(error.outcome)) {
                if (error.outcome === 'bot_challenge') Zotero.Beaver?.pdfRecovery?.noteChallenge(error.url || `https://${host}/`);
                Zotero.Beaver?.pdfRecovery?.closeSite(site);
            }
            return null;
        }
    };
}
