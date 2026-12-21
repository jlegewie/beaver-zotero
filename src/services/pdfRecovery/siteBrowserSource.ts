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
 * browser's own response (`catchFile`).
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
import { hostOfUrl, isCheckPage, watchPageResponses, type PageResponse, type PageTarget } from './pageResponses';
import {
    doiOfLink,
    isOtherSitePage,
    isSitePage,
    OFF_SITE_MS,
    pdfRecoverySite,
    SAGE_HOST,
    sagePdfUrl,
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
/**
 * Longest the PDF link may go without answering: no response at all, or no
 * data while its file arrives. A large file keeps coming as long as it flows.
 */
const ANSWER_TIMEOUT_MS = 10_000;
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
export interface SiteBrowser {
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
 * Take the files `target` loads, and only its, before Firefox shows or
 * saves them: a response that carries a file (`PageResponse.file`, a PDF
 * whatever its type says) goes to `onFile` instead. Zotero's MIME handler
 * would take every PDF document Zotero loads while registered. Every
 * top-level response also goes to `onResponse`, and each piece of a file to
 * `onData`. With `cached`, responses read from the cache count too. Returns
 * the function that stops watching.
 */
export function catchFile(
    target: PageTarget,
    onFile: (bytes: Uint8Array, url: string) => void,
    onResponse: (response: PageResponse) => void,
    onData: () => void,
    options: { cached?: boolean } = {},
): () => void {
    const BinaryInputStream = Components.Constructor('@mozilla.org/binaryinputstream;1', 'nsIBinaryInputStream', 'setInputStream') as any;
    return watchPageResponses(target, (response, channel) => {
        onResponse(response);
        if (!response.file) return;
        const chunks: Uint8Array[] = [];
        const listener = {
            onStartRequest() {},
            onDataAvailable(_request: unknown, stream: unknown, _offset: number, count: number) {
                const buffer = new ArrayBuffer(count);
                new BinaryInputStream(stream).readArrayBuffer(count, buffer);
                chunks.push(new Uint8Array(buffer));
                onData();
            },
            onStopRequest(_request: unknown, status: number) {
                if (!Components.isSuccessCode(status)) return;
                const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0));
                let at = 0;
                for (const chunk of chunks) {
                    bytes.set(chunk, at);
                    at += chunk.length;
                }
                onFile(bytes, response.url);
            },
            QueryInterface: ChromeUtils.generateQI(['nsIStreamListener', 'nsIRequestObserver']),
        };
        try {
            const original = channel.QueryInterface(Ci.nsITraceableChannel).setNewListener(listener);
            // As Zotero's MIME handler does: the page's own listener sees the load end.
            original.onStopRequest(channel, Components.results.NS_BINDING_ABORTED);
        } catch (error) {
            logger('siteBrowserSource: could not take the file response', 2);
        }
    }, options);
}

/**
 * Outcomes by which a site turned Beaver's downloads down, rather than one
 * paper's: a refusal (`forbidden`) is most often that paper's paywall.
 */
const SITE_REFUSALS: ReadonlySet<PdfFailureOutcome> = new Set(['bot_challenge', 'rate_limited', 'not_pdf']);

/** The URL without its fragment, to compare pages. */
const withoutHash = (url: string) => url.split('#')[0];

/** A file the site began to send and then stopped sending. */
const stalledFile = (site: PdfRecoverySite) => new PdfFetchFailure('network_error', `${site.name} stopped sending the PDF`);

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
    // Before the page: a file shows none, so the page still up says nothing about it.
    if (response?.file) return stalledFile(site);
    if (isCheckPage(response, location, title)) {
        return new PdfFetchFailure('bot_challenge', `${site.name} challenged the PDF link`, response?.challenged ? response.url : location, response?.status);
    }
    if (!response) return new PdfFetchFailure('network_error', `${site.name} did not answer the PDF link`);
    const status = response.status;
    const outcome = outcomeOfStatus(status) ?? (timedOut ? 'network_error' : 'not_pdf');
    const answer = location && withoutHash(location) === withoutHash(page)
        ? 'sent the PDF link back to the paper\'s page'
        : `answered the PDF link with a page (HTTP ${status})`;
    return new PdfFetchFailure(outcome, `${site.name} ${answer}, not the PDF`, undefined, status);
}

/** What a download has seen so far, which both of its waits read. */
interface DownloadState {
    /** The PDF the site sent and the host it came from, or why the file it sent is none. */
    result: { bytes: Uint8Array; host: string | null } | PdfFetchFailure | null;
    /**
     * When the latest top-level document loaded: a reused browser (the check
     * window) shows the previous paper's page until the next one loads.
     */
    loadedAt: number | null;
    /** The latest top-level response, to tell a check or a refusal from the site's page. */
    lastResponse: PageResponse | null;
    /** When the site last answered: a response, or a piece of a file. */
    answeredAt: number;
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
    const state: DownloadState = { result: null, loadedAt: null, lastResponse: null, answeredAt: 0 };
    let stopCatching: (() => void) | null = null;
    let progress: { remove(): void } | null = null;
    // Before each request: the library may have left the scope meanwhile.
    const assertCurrent = () => {
        if (signal.aborted) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
        assertAccess();
    };
    const target = browser.element;
    try {
        assertCurrent();
        const listener = {
            onLocationChange(webProgress: any, _request: unknown, _location: unknown, flags: number) {
                if (!webProgress?.isTopLevel || (flags & (Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT ?? 1))) return;
                state.loadedAt = Date.now();
            },
            QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
        };
        target.webProgress.addProgressListener(listener, Ci.nsIWebProgress.NOTIFY_LOCATION);
        progress = { remove: () => target.webProgress?.removeProgressListener(listener) };
        // Before the page loads: a site may answer the page link with the PDF itself.
        stopCatching = catchFile(target, (bytes, url) => {
            if (state.result) return;
            // A direct response or a redirect can skip the article's reader link.
            if (site.host === SAGE_HOST && url.split(/[?#]/, 1)[0].toLowerCase() !== sagePdfUrl(paper.doi)?.toLowerCase()) {
                state.result = new PdfFetchFailure('no_pdf_found', 'SAGE file URL did not match the requested DOI');
                return;
            }
            state.result = looksLikePdfBytes(bytes)
                ? { bytes, host: hostOfUrl(url) }
                : new PdfFetchFailure('not_pdf', `${site.name} sent a file that is not a PDF`);
        }, (response) => {
            state.lastResponse = response;
            state.answeredAt = Date.now();
        }, () => { state.answeredAt = Date.now(); });

        browser.load(paper.pageUrl);
        const page = await waitForSitePage(target, site, signal, state, onHost, browser.attended);
        const early = state.result;
        if (early instanceof PdfFetchFailure) throw early;
        if (early) {
            // The link led straight to a PDF, maybe on another host: the
            // attempt is that host's, not proof that the site let it through.
            if (early.host) onHost(early.host);
            return { bytes: early.bytes, url: page };
        }

        // The page's own scripts may still set what its PDF link needs.
        await systemDelay(PAGE_SETTLE_MS);
        assertCurrent();
        // Most rules build the link from the page's URL; a page that never
        // finishes loading leaves them the empty HTML.
        const html = await browser.html();
        const link = pdfLink({ url: page, doi: paper.doi, html });
        if (!link) throw new PdfFetchFailure('no_pdf_found', `${site.name} page has no PDF link`, undefined, state.lastResponse?.status);
        assertCurrent();

        // A document that loads after the link opens is a page, not the PDF.
        state.loadedAt = null;
        state.lastResponse = null;
        openPdfLink(target, link, page);

        state.answeredAt = Date.now();
        for (;;) {
            // Read through `view`: the callbacks above set these between polls.
            const view: Readonly<DownloadState> = state;
            const { result, loadedAt, lastResponse } = view;
            if (result instanceof PdfFetchFailure) throw result;
            // The link opened, not where it redirected: that is often a one-time file URL.
            if (result) return { bytes: result.bytes, url: link };
            assertCurrent();
            const now = Date.now();
            const title = String(target.contentTitle ?? '');
            let location = '';
            try { location = loadedAt === null ? '' : String(target.currentURI?.spec ?? ''); } catch { /* between loads */ }
            const silent = now - view.answeredAt > ANSWER_TIMEOUT_MS;
            // A file loads no document of its own: the page still shown (a check
            // the user passed, say) says nothing while its data arrives.
            const file = !!lastResponse?.file;
            // The link showed a check: in the window, the user passes it and the PDF follows.
            if (!file && browser.attended && loadedAt !== null && isCheckPage(lastResponse, location, title)) {
                state.answeredAt = now;
                state.loadedAt = now;
            } else if (silent || (!file && loadedAt !== null && now - loadedAt > PAGE_INSTEAD_GRACE_MS)) {
                throw noPdfFailure(site, lastResponse, location, title, page, silent);
            }
            await systemDelay(POLL_MS);
        }
    } finally {
        progress?.remove();
        stopCatching?.();
    }
}

/**
 * Some sites send a request without a referrer back to the page. Library
 * attempts restrict what crosses origins, including on redirects.
 */
export function openPdfLink(
    target: any, link: string, page: string,
    policy: 'UNSAFE_URL' | 'STRICT_ORIGIN_WHEN_CROSS_ORIGIN' | 'SAME_ORIGIN' = 'UNSAFE_URL',
): void {
    const pageUri = Services.io.newURI(page);
    const ReferrerInfo = Components.Constructor('@mozilla.org/referrer-info;1', 'nsIReferrerInfo', 'init') as any;
    // The page's own container, so a library link keeps its sign-in.
    const userContextId = Number(target.getAttribute?.('usercontextid')) || 0;
    target.loadURI(Services.io.newURI(link), {
        triggeringPrincipal: Services.scriptSecurityManager.createContentPrincipal(pageUri, userContextId ? { userContextId } : {}),
        referrerInfo: new ReferrerInfo(Ci.nsIReferrerInfo[policy], true, pageUri),
        // From the network: unless asked, `catchFile` doesn't see a PDF
        // served from the cache, and it would never arrive.
        loadFlags: Ci.nsIWebNavigation.LOAD_FLAGS_BYPASS_CACHE,
    });
}

/**
 * A hidden browser of the download's own, under a plain Firefox identity,
 * in the default cookie store or `userContextId`'s container.
 */
export async function hiddenSiteBrowser(options: { userContextId?: number } = {}): Promise<SiteBrowser & { destroy(): void }> {
    const { HiddenBrowser } = ChromeUtils.importESModule('chrome://zotero/content/HiddenBrowser.mjs') as any;
    const browser: HiddenBrowserLike = new HiddenBrowser({
        customUserAgent: (Zotero as any).VersionHeader.getPlainFirefoxUA(),
        ...(options.userContextId ? { userContextId: options.userContextId } : {}),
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
        // In a container (the user's library), straight into the element:
        // `HiddenBrowser.load` writes the URL, which names the library, to
        // Zotero's debug output.
        load: options.userContextId
            ? (url) => {
                browser._browser.loadURI(Services.io.newURI(url), {
                    triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),
                });
            }
            : (url) => { void browser.load(url).catch(() => {}); },
        html: () => withTimeout(browser.getPageData(['documentHTML']), PAGE_HTML_TIMEOUT_MS, 'Reading the page')
            .then((data) => String(data?.documentHTML ?? ''), () => ''),
        attended: false,
        destroy: () => browser.destroy(),
    };
}

/** A window's browser, which keeps the plain Firefox identity (and the container) it was set up with. */
export function windowSiteBrowser(element: any): SiteBrowser {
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
 * @throws PdfFetchFailure: `bot_challenge` when a challenge stays up, the
 * status's outcome (`outcomeOfStatus`) when the site answers the paper's
 * page with an error, `network_error` when a file it answers with stops
 * arriving, `no_pdf_found` when the paper's page never comes or leads to
 * another site.
 */
async function waitForSitePage(
    target: any,
    site: PdfRecoverySite,
    signal: AbortSignal,
    state: Readonly<DownloadState>,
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
            if (state.loadedAt !== null) {
                location = target.currentURI?.spec ?? '';
                title = String(target.contentTitle ?? '');
            }
        } catch { /* between loads */ }
        // The PDF, or a file that is not one, arrived.
        if (state.result) return location;
        const response = state.lastResponse;
        // The paper's link answered with a file. It loads no document of its own,
        // so the browser still shows what it had (a check, say): only its data
        // counts, with no deadline while it keeps arriving.
        if (response?.file) {
            if (Date.now() - state.answeredAt > ANSWER_TIMEOUT_MS) throw stalledFile(site);
            await systemDelay(POLL_MS);
            continue;
        }
        const host = hostOfUrl(location);
        const onSite = !!host && pdfRecoverySite(host) === site;
        if (onSite) onHost(host!);
        const check = isCheckPage(response, location, title);
        // The site answered the paper's page with an error, which it may word as its own page.
        const failed = !check && response && onSite && hostOfUrl(response.url) === host
            ? outcomeOfStatus(response.status)
            : undefined;
        if (failed) throw new PdfFetchFailure(failed, `${site.name} answered the paper's page with HTTP ${response!.status}`, undefined, response!.status);
        if (!check && isSitePage(site, location, title)) return location;
        const now = Date.now();
        // Only the site's own check blocks it: another site's is where the page led instead.
        if (check && (!host || onSite)) {
            challengedSince ??= now;
            if (attended) started = now;
            else if (now - challengedSince > CHALLENGE_TIMEOUT_MS) {
                throw new PdfFetchFailure('bot_challenge', `${site.name} kept its check up`, location, response?.status);
            }
        } else {
            challengedSince = null;
        }
        if (check || !isOtherSitePage(site, location, title)) elsewhere = null;
        else if (elsewhere?.location !== location) elsewhere = { location, since: now };
        else if (now - elsewhere.since > OFF_SITE_MS) {
            throw new PdfFetchFailure('no_pdf_found', `The paper's page left ${site.name}`);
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
export async function storeFile(
    bytes: Uint8Array,
    url: string,
    version?: string,
    accessMethod = SITE_BROWSER_ACCESS_METHOD,
): Promise<DownloadedFile> {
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
        accessMethod,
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
        // A SAGE candidate must match the requested article, even when given a publisher page.
        const useItemDoi = !options.pageUrl || site.host === SAGE_HOST;
        if (useItemDoi) await item.loadDataType('itemData');
        const pageUrl = options.pageUrl ?? itemPageUrl(item);
        if (!pageUrl) return null;
        // A repository's copy can have its own DOI.
        const paper = { pageUrl, doi: useItemDoi ? itemDoi(item) : doiOfLink(pageUrl) };
        if (site.host === SAGE_HOST && !sagePdfUrl(paper.doi)) return null;
        let host = site.host;
        try {
            assertAccess();
            await Zotero.Beaver?.pdfRecovery?.reserveSiteTurn(site);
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
            const file = await storeFile(bytes, url || pageUrl, options.version);
            diagnostics?.recordSourceAttempt(SITE_BROWSER_ACCESS_METHOD, host);
            return file;
        } catch (error) {
            diagnostics?.recordSourceAttempt(SITE_BROWSER_ACCESS_METHOD, host, error);
            if (signal.aborted) throw error;
            assertAccess();
            logger(`siteBrowserSource: download failed: ${error instanceof PdfFetchFailure ? error.message : 'error'}`, 2);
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
