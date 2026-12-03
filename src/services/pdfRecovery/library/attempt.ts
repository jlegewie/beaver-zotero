/**
 * One paper's attempt through the library, in a browser in the library's
 * cookie container: a hidden one, or the library's window (`attended`).
 *
 * 1. Load the paper's library link, reading the redirect chain as it goes
 *    (`RedirectChain`). A hidden attempt cancels the first response from the
 *    university's sign-in before the page renders, so no identity-provider
 *    page runs in the background and no Duo or Microsoft push can fire.
 * 2. Wait until a page stays put; redirector, SAML and Cloudflare pages that
 *    clear by themselves don't count.
 * 3. On the paper's article, open its PDF link and take the file off the
 *    browser's own response (`catchFile`).
 *
 * Never logs a URL: the library link and the sign-in hosts stay private.
 * Esbuild-safe; Zotero's browser is created by the caller.
 */

import { systemDelay } from '../../../utils/systemTimers';
import { looksLikePdfBytes } from '../../itemImport/pdfLinkImport';
import { isCheckPage, watchPageResponses, type PageResponse } from '../pageResponses';
import { catchFile, openPdfLink, type SiteBrowser } from '../siteBrowserSource';
import type { LibraryAttemptResult } from './access';
import { isArticlePage, libraryPdfLink } from './article';
import { hostOf, OPENATHENS_SIGN_IN_HOST, publisherHost, RedirectChain } from './chain';

/** How long a page must stay put to count as where the chain settled. */
const SETTLE_MS = 3_000;
/** How long a check may stay up in a hidden attempt before it counts as one the browser can't pass. */
const CHECK_TIMEOUT_MS = 10_000;
/** Longest the PDF link may go without answering, or a file without new data. */
const ANSWER_TIMEOUT_MS = 10_000;
/** How long a page that loaded instead of the PDF may still lead to it. */
const PAGE_INSTEAD_GRACE_MS = 3_000;
const POLL_MS = 250;
/**
 * How long the paper's link may go without any sign of loading before it is
 * loaded once more, and then before the attempt ends. A browser still setting
 * itself up (a new window's, changing process) can drop a load.
 */
const LOAD_STALL_MS = 10_000;

/** Pages on the way that don't count as where the chain settled: the redirector, SAML and SSO hand-offs. */
function isTransitPage(url: string): boolean {
    const host = hostOf(url);
    return host === 'go.openathens.net' || /saml|ssostart|shibboleth\.sso|\/sso\/|wayf/i.test(url);
}

export interface LibraryAttemptOptions {
    /** The paper's link through the library. */
    url: string;
    doi: string;
    /** The base domain of the DOI's registered target. */
    targetBase: string | null;
    /** The library's container: every page of the attempt loads there. */
    userContextId: number;
    /** Ends the attempt: its budget, or the window going. */
    signal: AbortSignal;
    /** Checked right before each navigation: the link is still the library's, the paper still allowed to leave the computer. */
    mayLoad(): boolean;
}

/** Run one paper's attempt in `browser`. Resolves; never throws for what a page did. */
export async function runLibraryAttempt(browser: SiteBrowser, options: LibraryAttemptOptions): Promise<LibraryAttemptResult> {
    const { signal } = options;
    const attended = browser.attended;
    const chain = new RedirectChain();
    const target = { userContextId: options.userContextId };
    let signInReached = false;
    let file: { bytes: Uint8Array; url: string } | 'not_pdf' | null = null;
    let lastResponse: PageResponse | null = null;
    /** When the latest document response came, and when the site last answered (a response, or file data). */
    let responseAt = 0;
    let answeredAt = Date.now();

    const stopChain = watchPageResponses(target, (response, channel) => {
        if (response.file) return;
        const phase = chain.push(response.url, response.challenged);
        // Before the page renders: nothing of the university's sign-in runs in the background.
        if (!attended && phase === 'idp') {
            signInReached = true;
            try { channel.cancel(Cr.NS_BINDING_ABORTED); } catch { /* already done */ }
        }
    });
    const stopFile = catchFile(target, (bytes, url) => {
        if (!file) file = looksLikePdfBytes(bytes) ? { bytes, url } : 'not_pdf';
    }, (response) => {
        lastResponse = response;
        responseAt = Date.now();
        answeredAt = responseAt;
    }, () => { answeredAt = Date.now(); });

    const failed = (reason: Extract<LibraryAttemptResult, { status: 'failed' }>['reason'], location = ''): LibraryAttemptResult => (
        { status: 'failed', reason, host: publisherHost(hostOf(location)) }
    );
    const read = (): { location: string; title: string } => {
        try {
            return { location: responseAt ? String(browser.element.currentURI?.spec ?? '') : '', title: String(browser.element.contentTitle ?? '') };
        } catch {
            return { location: '', title: '' };
        }
    };
    /** The outcome that ends the attempt now, if one does. */
    const decided = (location: string): LibraryAttemptResult | null => {
        const got = file as typeof file;
        if (got === 'not_pdf') return failed('no_pdf', location);
        if (got) return { status: 'pdf', bytes: got.bytes, url: got.url, host: publisherHost(hostOf(got.url)) };
        if (signInReached) return failed('needs_sign_in');
        if (chain.looping) return failed('sign_in_failed');
        if (signal.aborted) return failed('no_pdf', location);
        return null;
    };

    try {
        if (!options.mayLoad()) return failed('no_pdf');
        browser.load(options.url);
        let loadAt = Date.now();
        let reloaded = false;
        /** Nothing came back for the link and the browser still shows no page. */
        const stalled = (): boolean => {
            if (responseAt) return false;
            try {
                const spec = String(browser.element.currentURI?.spec ?? '');
                return !spec || spec === 'about:blank';
            } catch {
                return true;
            }
        };

        // Settle.
        let location = '';
        let since = Date.now();
        let checkSince: number | null = null;
        let page: { location: string } | null = null;
        while (!page) {
            const now = Date.now();
            const current = read();
            const early = decided(current.location);
            // Time ran out on a check: one the library's window can pass.
            if (early && signal.aborted && checkSince !== null && early.status === 'failed' && early.reason === 'no_pdf') {
                return failed('needs_check', current.location);
            }
            if (early) return early;
            if (current.location !== location) {
                location = current.location;
                since = now;
            }
            const host = hostOf(location);
            if (isCheckPage(lastResponse, location, current.title)) {
                checkSince ??= now;
                if (!attended && now - checkSince > CHECK_TIMEOUT_MS) return failed('needs_check', location);
            } else {
                checkSince = null;
                const quiet = Math.min(now - since, now - responseAt);
                const transit = !host || isTransitPage(location) || !!(lastResponse as PageResponse | null)?.file;
                if (!transit && quiet >= SETTLE_MS) {
                    // OpenAthens's own sign-in or organisation chooser.
                    if (host === OPENATHENS_SIGN_IN_HOST) {
                        if (!attended) return failed('needs_sign_in');
                    // In the window, the user is signing in.
                    } else if (!(attended && chain.phase === 'idp')) {
                        page = { location };
                    }
                }
            }
            if (!page && stalled() && now - loadAt > LOAD_STALL_MS) {
                if (reloaded || !options.mayLoad()) return failed('no_pdf');
                reloaded = true;
                loadAt = now;
                browser.load(options.url);
            }
            if (!page) await systemDelay(POLL_MS);
        }

        // The article, and its PDF link.
        const html = await browser.html();
        const early = decided(page.location);
        if (early) return early;
        const sitePage = { url: page.location, doi: options.doi, html };
        if (!isArticlePage(sitePage, options.targetBase)) return failed('no_pdf', page.location);
        const link = libraryPdfLink(sitePage);
        if (!link) return failed('no_pdf', page.location);

        if (!options.mayLoad()) return failed('no_pdf', page.location);
        const linkAt = Date.now();
        lastResponse = null;
        answeredAt = linkAt;
        openPdfLink(browser.element, link, page.location);
        for (;;) {
            await systemDelay(POLL_MS);
            const now = Date.now();
            const current = read();
            const response = lastResponse as PageResponse | null;
            const done = decided(current.location || page.location);
            // Time ran out on a check the PDF link led to: one the library's window can pass.
            if (done && signal.aborted && done.status === 'failed' && done.reason === 'no_pdf'
                && response && responseAt >= linkAt && !response.file
                // The check's own response, before the page shows its address.
                && (response.challenged || isCheckPage(response, current.location, current.title))) {
                return failed('needs_check', current.location);
            }
            if (done) return done;
            if (now - answeredAt > ANSWER_TIMEOUT_MS) return failed('no_pdf', page.location);
            // A file keeps coming as long as its data flows.
            if (response?.file || !response || responseAt < linkAt) continue;
            if (isCheckPage(response, current.location, current.title)) {
                if (!attended) return failed('needs_check', current.location);
                // The user passes it in the window, and the PDF follows.
                answeredAt = now;
            } else if (now - responseAt > PAGE_INSTEAD_GRACE_MS) {
                return failed('no_pdf', page.location);
            }
        }
    } finally {
        stopChain();
        stopFile();
    }
}
