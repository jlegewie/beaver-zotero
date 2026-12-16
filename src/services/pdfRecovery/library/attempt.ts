/**
 * One paper's attempt through the library, in a browser in the library's
 * cookie container: a hidden one, or the library's window (`attended`).
 *
 * 1. Load the paper's library link, reading the redirect chain as it goes
 *    (`RedirectChain`). An unattended attempt cancels the first response from the
 *    university's sign-in (or from an EZproxy server's own sign-in page)
 *    before the page renders, and blocks every request
 *    to a two-factor host outright (`blockRequests`), so no Duo or Microsoft
 *    push can fire. The chain sees top-level network responses only: a
 *    sign-in page in a frame, or behind a redirect served from the cache,
 *    can still render, but nothing is typed into it.
 * 2. Wait until a page stays put; redirector, SAML and Cloudflare pages that
 *    clear by themselves don't count. A publisher's consent page (sharing the
 *    sign-in with it) needs the user: an unattended attempt hands the paper to the
 *    window, where the attempt waits for the user to confirm. A page of an
 *    EZproxy server's own that doesn't ask for the sign-in means the library
 *    doesn't proxy the publisher's site.
 * 3. On the paper's article, open its PDF links in turn (`libraryPdfLinks`)
 *    and take the file off the browser's own response (`catchFile`). A link
 *    that answers with a page asking the user to confirm first (terms of use)
 *    goes to the window the same way as a consent page.
 *
 * A university sign-in's direct link that stays on the publisher's pages without
 * ever reaching the university (the publisher's own institution picker, an
 * error page) means the publisher isn't set up for that university's sign-in
 * (`not_set_up`). One whose university turns the publisher away, with an error
 * page on its sign-on host, ends at once (`sign_in_refused`): no sign-in
 * follows. A publisher whose sign-in returns to its homepage has the
 * article loaded after it (`next`).
 *
 * A failed attempt says why in `detail`, for diagnostics.
 *
 * Never logs a URL: the library link and the sign-in hosts stay private.
 * Esbuild-safe; Zotero's browser is created by the caller.
 */

import { systemDelay } from '../../../utils/systemTimers';
import { looksLikePdfBytes } from '../../itemImport/pdfLinkImport';
import { blockRequests, isCheckPage, watchPageResponses, type PageResponse } from '../pageResponses';
import { catchFile, openPdfLink, type SiteBrowser } from '../siteBrowserSource';
import type { LibraryAttemptResult } from './access';
import type { LibraryFailureDetail, LibraryPageType, LibraryStep } from './types';
import {
    asksToConfirmPdf, isArticlePage, isCheckPageHtml, isConsentPage, isOpenAthensAccessDenied, isSignInForm,
    libraryPageRecord, libraryPageType, libraryPdfLinks, pageFailureDetail,
} from './article';
import { baseDomain, hostOf, isTwoFactorHost, OPENATHENS_SIGN_IN_HOST, RedirectChain, type LibraryGateway } from './chain';

/** How long a page must stay put to count as where the chain settled. */
const SETTLE_MS = 3_000;
/** How long a check may stay up in an attempt that asks nothing of the user before it counts as one it can't pass. */
const CHECK_TIMEOUT_MS = 10_000;
/** Give a ScienceDirect check a minute in the window without using the whole sign-in timeout. */
const SCIENCEDIRECT_CHECK_MS = 60_000;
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
/**
 * How long the settled page's HTML may take to read. The page answers only
 * once the browser has parsed it, and a publisher's own scripts (ads,
 * trackers) can hold that up well past one read's timeout.
 */
const PAGE_READ_MS = 30_000;
/**
 * How long a university sign-in's hand-off page may stay put on the
 * publisher's side, never reaching the university, before the publisher counts
 * as not set up for it. Some publishers take many seconds to hand off.
 */
const NOT_SET_UP_MS = 15_000;

/**
 * Pages on the way that don't count as where the chain settled: the
 * redirector, SAML and SSO hand-offs. One that stays put is read once, in
 * case it is a publisher's consent page waiting for the user.
 *
 * Read from the path only: a sign-in page's query can name the hand-off it
 * returns to (OpenAthens's `?t=%2Fsaml%2F2%2Fsso%2F…`), and a sign-in page
 * taken for a hand-off never settles. Cambridge's own hand-off
 * (`/CJOShibb2/…`) can take seconds before it forwards.
 */
function isTransitPage(url: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    return parsed.hostname === 'go.openathens.net' || /saml|ssostart|shibboleth\.sso|\/sso\/|wayf|\/cjoshibb\d*\//i.test(parsed.pathname);
}

export interface LibraryAttemptOptions {
    /** The paper's link through the library. */
    url: string;
    /** The library link's sign-in service, for reading the chain and proxied hosts. */
    gateway: LibraryGateway;
    /** Where to go once a university sign-in returned to the publisher's homepage: the article. */
    next?: string;
    doi: string;
    /** The base domain of the DOI's registered target. */
    targetBase: string | null;
    /** The library's container: every page of the attempt loads there. */
    userContextId: number;
    /** Ends the attempt: its budget, or the window going. */
    signal: AbortSignal;
    /** Checked right before each navigation: the link is still the library's, the paper still allowed to leave the computer. */
    mayLoad(): boolean;
    /** Told each step the attempt observes its page take, for the library's window to show. */
    onStep?(step: LibraryStep, details: LibraryStepDetails): void;
}

/** What a step is about: the publisher's host, once known, and the PDF link being opened. */
export interface LibraryStepDetails {
    host: string | null;
    link?: { index: number; count: number };
}

/** Run one paper's attempt in `browser`. Resolves; never throws for what a page did. */
export async function runLibraryAttempt(browser: SiteBrowser, options: LibraryAttemptOptions): Promise<LibraryAttemptResult> {
    const { signal, gateway } = options;
    /** The document the browser shows: a new one each time a page commits, even at the same address. */
    const currentDocument = (): unknown => {
        try {
            return browser.element.browsingContext?.currentWindowGlobal ?? null;
        } catch {
            return null;
        }
    };
    const attended = browser.attended;
    const chain = new RedirectChain(gateway, options.targetBase);
    const target = { userContextId: options.userContextId };
    /** The paper's article page, once the chain settled there. */
    let article = '';
    let blocked: 'sign_in' | 'pdf_redirect' | null = null;
    let file: { bytes: Uint8Array; url: string } | 'not_pdf' | null = null;
    /** `file` as the file watcher last set it. */
    const fileNow = (): typeof file => file;
    let lastResponse: PageResponse | null = null;
    /** When the latest document response came, and when the site last answered (a response, or file data). */
    let responseAt = 0;
    let answeredAt = Date.now();

    let shown: { step: LibraryStep; key: string } | null = null;
    /** Report a step once, when it (or its host or link) changes. */
    const step = (next: LibraryStep, details: LibraryStepDetails = { host: null }) => {
        const key = `${details.host ?? ''}|${details.link?.index ?? ''}`;
        if (shown?.step === next && shown.key === key) return;
        shown = { step: next, key };
        try { options.onStep?.(next, details); } catch { /* the window's display only */ }
    };

    // Unattended, no two-factor page loads at all, wherever it shows up: in a
    // frame, or behind a redirect read from the cache that the chain never sees.
    // Nor, while an EZproxy server is still at its sign-in, does any request
    // leave for the university's (`blocksRequest`), whether a redirect or a
    // form the proxy's page submits.
    const stopBlocking = attended ? () => {} : blockRequests(
        options.userContextId,
        (host, topLevel) => isTwoFactorHost(host) || chain.blocksRequest(host, topLevel),
        (host, topLevel) => {
            if (topLevel && article && gateway.kind === 'saml' && !gateway.isServiceHost(host) && !isTwoFactorHost(host)) {
                // An unfamiliar PDF redirect needs the window. It doesn't establish that the session ended.
                blocked = 'pdf_redirect';
            } else if (topLevel || isTwoFactorHost(host)) blocked = 'sign_in';
        },
    );
    const stopChain = watchPageResponses(target, (response, channel) => {
        if (response.file) return;
        const phase = chain.push(response.url, response);
        // Before the page renders: nothing of the university's sign-in runs in the background.
        if (!attended && phase === 'idp') {
            blocked = 'sign_in';
            try { channel.cancel(Cr.NS_BINDING_ABORTED); } catch { /* already done */ }
            return;
        }
        // Only on the way to the article: a PDF link that goes back through the sign-in isn't waited on.
        if (article) return;
        if (phase === 'service') step('library');
        else if (phase === 'idp' && gateway.kind !== 'saml') step('sign_in');
        // Back at the publisher after the sign-in service: its own hand-off pages lead to the article.
        else if (phase === 'returned') step('opening', { host: gateway.publisherHost(hostOf(response.url)) });
    // Cached pages too: a sign-in page or redirect read from the cache is read, and stopped, like one from the network.
    }, { cached: true });
    // Cached responses too: until a page answers, the attempt doesn't read the
    // browser's address, so a page shown from the cache would never settle.
    const stopFile = catchFile(target, (bytes, url) => {
        if (!file) file = looksLikePdfBytes(bytes) ? { bytes, url } : 'not_pdf';
    }, (response) => {
        lastResponse = response;
        responseAt = Date.now();
        answeredAt = responseAt;
    }, () => { answeredAt = Date.now(); }, { cached: true });

    /**
     * The publisher's host an outcome reports: the article's, once it loaded,
     * whatever host a PDF link went on to (a redirect may leave the publisher).
     * Before that, a page on the way may be the university's own, which never
     * leaves the computer: only the DOI's registered target (from doi.org, not
     * the page) is reported, when the page is on it.
     */
    const reportedHost = (location: string) => {
        const host = gateway.publisherHost(hostOf(article || location));
        if (article || !host) return host;
        return options.targetBase && baseDomain(host) === options.targetBase ? options.targetBase : null;
    };
    const responseStatus = () => lastResponse && lastResponse.status >= 100 ? { httpStatus: lastResponse.status } : {};
    const stopStalledScienceDirectCheck = (location: string, elapsed: number): boolean => {
        if (!attended || elapsed < SCIENCEDIRECT_CHECK_MS) return false;
        const raw = hostOf(location);
        if (!raw || gateway.isServiceHost(raw)) return false;
        // SAML recognises the asset host only for file delivery after the article.
        const host = gateway.publisherHost(raw) ?? raw;
        if (host !== 'www.sciencedirect.com' && host !== 'sciencedirect.com' && !(article && host === 'pdf.sciencedirectassets.com')) return false;
        // Stop the check from forwarding to a file during the next paper's turn.
        browser.load('about:blank');
        return true;
    };
    /**
     * A failed outcome. With the page it ended on (`location`), that page for
     * the attempt record: `pageType` when known, else the article once it
     * loaded, else unknown.
     */
    const failed = (
        reason: Extract<LibraryAttemptResult, { status: 'failed' }>['reason'],
        location = '',
        detail?: LibraryFailureDetail,
        pageType?: LibraryPageType,
    ): LibraryAttemptResult => ({
        status: 'failed',
        reason,
        host: reportedHost(location),
        ...(location && detail !== 'pdf_link_no_answer' ? responseStatus() : {}),
        ...(detail ? { detail } : {}),
        ...(location ? { page: libraryPageRecord(location, pageType ?? (article ? 'article' : 'unknown'), gateway) } : {}),
    });
    /** The article still to load after a sign-in that returns to the publisher's homepage. */
    let next = options.next ?? '';
    /**
     * Whether a page on `host` is a university sign-in's direct link kept on the
     * publisher's side: the chain never reached the university. Not once the
     * article is loaded after a sign-in that returns to the homepage: a
     * publisher session still alive skips the university.
     */
    const notSetUp = (host: string | null): boolean =>
        gateway.kind === 'saml' && !(options.next && !next) && !!host && chain.bypassedSignIn(host);
    /** The document the browser showed before this attempt: a reused window's previous paper. */
    const shownBefore = currentDocument();
    const read = (): { location: string; title: string } => {
        try {
            // Until this attempt's first response, and its first page, the window still shows the previous page.
            return responseAt && (!shownBefore || currentDocument() !== shownBefore)
                ? { location: String(browser.element.currentURI?.spec ?? ''), title: String(browser.element.contentTitle ?? '') }
                : { location: '', title: '' };
        } catch {
            return { location: '', title: '' };
        }
    };
    /** The outcome that ends the attempt now, if one does. */
    const decided = (location: string): LibraryAttemptResult | null => {
        const got = file as typeof file;
        if (got === 'not_pdf') return failed('no_pdf', location, 'pdf_link_not_pdf');
        if (got) return { status: 'pdf', bytes: got.bytes, url: got.url, host: reportedHost(got.url), ...responseStatus() };
        if (blocked === 'sign_in') return failed('needs_sign_in');
        if (blocked === 'pdf_redirect') return failed('needs_check', location, 'check_on_pdf_link');
        if (chain.looping) return failed('sign_in_failed');
        if (signal.aborted) return failed('no_pdf', location, 'timed_out');
        return null;
    };

    let loadAt = 0;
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

    /** Wait until a page stays put: where the chain settled, or the outcome that ended the attempt first. */
    const settle = async (): Promise<{ location: string } | LibraryAttemptResult> => {
        let location = '';
        let since = Date.now();
        let checkSince: number | null = null;
        /** The hand-off page last read for a consent form, so each is read once. */
        let probed = '';
        for (;;) {
            const now = Date.now();
            const current = read();
            const early = decided(current.location);
            // Time ran out on a check: one the library's window can pass.
            if (early && signal.aborted && checkSince !== null && early.status === 'failed' && early.reason === 'no_pdf') {
                return failed('needs_check', current.location, 'check_not_cleared', 'check');
            }
            if (early) return early;
            if (current.location !== location) {
                location = current.location;
                since = now;
            }
            const host = hostOf(location);
            if (isCheckPage(lastResponse, location, current.title)) {
                checkSince ??= now;
                step('check', { host: gateway.publisherHost(host) });
                if ((!attended && now - checkSince > CHECK_TIMEOUT_MS) || stopStalledScienceDirectCheck(location, now - checkSince)) {
                    return failed('needs_check', location, 'check_not_cleared', 'check');
                }
            } else {
                // The check cleared: the page goes on loading.
                if (checkSince !== null) step('opening', { host: gateway.publisherHost(host) });
                checkSince = null;
                const quiet = Math.min(now - since, now - responseAt);
                // The university turned the publisher away, once its error page shows, stayed up and isn't a
                // check. Only in the window: unattended, no request reaches the university's sign-on hosts.
                if (chain.refusedSignIn && (lastResponse as PageResponse | null)?.url === location && quiet >= SETTLE_MS) {
                    return failed('no_pdf', location, 'sign_in_refused');
                }
                // A SAML hand-off can return automatically. Only a settled sign-in should release queued imports.
                // Not while a refusal waits for its page to show: no sign-in follows it.
                if (attended && gateway.kind === 'saml' && chain.phase === 'idp' && !chain.refusedSignIn && host && quiet >= SETTLE_MS) step('sign_in');
                const transit = !host || isTransitPage(location) || !!(lastResponse as PageResponse | null)?.file;
                // A hand-off that stays put may be the publisher's consent page (Atypon's `saml2post`),
                // and a page of OpenAthens's its message that the library doesn't give access.
                const openAthens = host === OPENATHENS_SIGN_IN_HOST;
                if ((transit || openAthens) && host && quiet >= SETTLE_MS && location !== probed) {
                    const html = await browser.html();
                    // A read that timed out ('') is tried again on a later turn.
                    if (html) probed = location;
                    if (openAthens && isOpenAthensAccessDenied(html)) return failed('no_pdf', location, 'not_provided', 'library');
                    // A publisher asks for consent once the sign-in comes back: before a university sign-in
                    // reached the university, its page is the publisher's picker (it doesn't know the sign-in).
                    if (transit && isConsentPage(html) && !notSetUp(host)) return { location };
                }
                // A university sign-in's hand-off that never got to the university.
                if (transit && notSetUp(host) && probed === location && quiet >= NOT_SET_UP_MS) {
                    return failed('no_pdf', location, 'not_set_up');
                }
                // A hand-off back at the publisher that stays put is the publisher's own page (its
                // message that the sign-in failed), not a step on the way.
                if (gateway.kind === 'saml' && transit && host && chain.phase === 'returned' && probed === location && quiet >= NOT_SET_UP_MS) {
                    return { location };
                }
                if (!transit && quiet >= SETTLE_MS) {
                    // OpenAthens's own sign-in or organisation chooser, once read and not its access-denied page:
                    // a page that couldn't be read is read again until the attempt's time runs out.
                    if (openAthens) {
                        if (!attended && probed === location) return failed('needs_sign_in');
                    // In the window, the user is signing in.
                    } else if (!(attended && chain.phase === 'idp')) {
                        return { location };
                    }
                }
            }
            if (stalled() && now - loadAt > LOAD_STALL_MS) {
                if (reloaded || !options.mayLoad()) return failed('no_pdf', '', 'load_stalled');
                reloaded = true;
                loadAt = now;
                browser.load(options.url);
            }
            await systemDelay(POLL_MS);
        }
    };

    /**
     * Open one of the article's PDF links and wait for its file: the attempt's
     * outcome, or why the link gave no file, when the next one may be tried.
     */
    const tryLink = async (link: string, article: string, index: number, count: number): Promise<LibraryAttemptResult | { detail: LibraryFailureDetail }> => {
        // A page the previous link answered with is not this link's.
        if (file === 'not_pdf') file = null;
        const host = reportedHost(article);
        step('pdf', { host, link: { index, count } });
        const linkAt = Date.now();
        lastResponse = null;
        answeredAt = linkAt;
        /**
         * The page the link answered with that the user deals with in the window
         * while it stays: a check, or a page asking to confirm first. Its
         * response, the document read, and what it ends as if the window closes.
         */
        let holding: { response: PageResponse; document: unknown; detail: 'consent_page' | 'check_on_pdf_link' } | null = null;
        let checkSince: number | null = null;
        openPdfLink(browser.element, link, article);
        for (;;) {
            await systemDelay(POLL_MS);
            const now = Date.now();
            const current = read();
            const response = lastResponse as PageResponse | null;
            if (fileNow() === 'not_pdf') return { detail: 'pdf_link_not_pdf' };
            const done = decided(current.location || article);
            // The window closed while the page waited for the user: one the window can still get.
            if (done && holding && done.status === 'failed' && done.reason === 'no_pdf') {
                return failed('needs_check', current.location, holding.detail, holding.detail === 'consent_page' ? 'consent' : 'check');
            }
            // Time ran out on a check the PDF link led to: one the library's window can pass.
            if (done && signal.aborted && done.status === 'failed' && done.reason === 'no_pdf'
                && response && responseAt >= linkAt && !response.file
                // The check's own response, before the page shows its address.
                && (response.challenged || isCheckPage(response, current.location, current.title))) {
                return failed('needs_check', current.location, 'check_on_pdf_link', 'check');
            }
            if (done) return done;
            if (holding) {
                // Until a new response, or a new document at the same address, replaces it.
                if (response === holding.response && currentDocument() === holding.document) {
                    answeredAt = now;
                    continue;
                }
                // The page went on: toward the PDF, or to an answer read like any other.
                holding = null;
            }
            if (now - answeredAt > ANSWER_TIMEOUT_MS) return { detail: 'pdf_link_no_answer' };
            // A file keeps coming as long as its data flows.
            if (response?.file && responseAt >= linkAt) step('downloading', { host });
            if (response?.file || !response || responseAt < linkAt) continue;
            if (isCheckPage(response, current.location, current.title)) {
                step('check', { host });
                checkSince ??= now;
                if (!attended || stopStalledScienceDirectCheck(current.location, now - checkSince)) {
                    return failed('needs_check', current.location, 'check_on_pdf_link', 'check');
                }
                // The user passes it in the window, and the PDF follows.
                answeredAt = now;
                continue;
            }
            // Not (or no longer) a check: the link's own answer, unless it went back through the sign-in.
            checkSince = null;
            if (chain.phase !== 'service' && chain.phase !== 'idp') step('pdf', { host, link: { index, count } });
            if (now - responseAt > PAGE_INSTEAD_GRACE_MS) {
                if (current.location) {
                    const document = currentDocument();
                    const html = await browser.html();
                    // The page moved on, or the file came, while it was read: the next turn reads what is there now.
                    if ((lastResponse as PageResponse | null) !== response || fileNow() || currentDocument() !== document) continue;
                    // A check whose title and headers don't say so, whatever its status.
                    const check = isCheckPageHtml(html);
                    // A page that asks the user to confirm before the file comes (a publisher's terms of use).
                    const consent = !check && response.status < 400 && asksToConfirmPdf(html, link, current.location);
                    if (check || consent) {
                        const detail = check ? 'check_on_pdf_link' : 'consent_page';
                        if (!attended) return failed('needs_check', current.location, detail, check ? 'check' : 'consent');
                        holding = { response, document, detail };
                        step(check ? 'check' : 'consent', { host });
                        answeredAt = Date.now();
                        continue;
                    }
                }
                return { detail: response.status >= 400 ? 'pdf_link_refused' : 'pdf_link_not_pdf' };
            }
        }
    };

    /**
     * The settled page's HTML, read again while a read times out ('') and the
     * page stays put, up to `PAGE_READ_MS`; '' when it couldn't be read.
     */
    const readPage = async (location: string): Promise<string> => {
        const readBy = Date.now() + PAGE_READ_MS;
        for (;;) {
            const html = await browser.html();
            if (html || Date.now() >= readBy || decided(location) || read().location !== location) return html;
            await systemDelay(POLL_MS);
        }
    };

    /** When the settled page's markup first showed a bot check this attempt, before the article. */
    let checkMarkupSince: number | null = null;
    /**
     * Wait on a settled page whose markup is a bot check: true once the page
     * moves on (a new address or document), else the outcome. Unattended, a
     * check that hasn't cleared `CHECK_TIMEOUT_MS` after this attempt first
     * met one is one only the library's window can pass.
     */
    const waitOutCheck = async (location: string): Promise<true | LibraryAttemptResult> => {
        const shown = currentDocument();
        checkMarkupSince ??= Date.now();
        step('check', { host: gateway.publisherHost(hostOf(location)) });
        for (;;) {
            const done = decided(location);
            if (done) {
                return signal.aborted && done.status === 'failed' && done.reason === 'no_pdf'
                    ? failed('needs_check', location, 'check_not_cleared', 'check') : done;
            }
            if (read().location !== location || currentDocument() !== shown) {
                step('opening', { host: gateway.publisherHost(hostOf(read().location)) });
                return true;
            }
            if (!attended && Date.now() - checkMarkupSince > CHECK_TIMEOUT_MS) return failed('needs_check', location, 'check_not_cleared', 'check');
            await systemDelay(POLL_MS);
        }
    };

    /**
     * Settle, then read the settled page: past a bot check whose markup gives
     * it away when its title and headers don't (a check served with status
     * 200, Cloudflare's "Verification successful. Waiting…").
     */
    const settleAndRead = async (): Promise<{ location: string; html: string } | LibraryAttemptResult> => {
        for (;;) {
            const settled = await settle();
            if ('status' in settled) return settled;
            const html = await readPage(settled.location);
            const early = decided(settled.location);
            if (early) return early;
            if (!html) {
                // It moved on while being read: settle on where it went.
                if (read().location !== settled.location) continue;
                // Never read: whether it has a PDF link is unknown.
                return failed('no_pdf', settled.location, 'page_not_loaded');
            }
            if (!isCheckPageHtml(html)) return { location: settled.location, html };
            const cleared = await waitOutCheck(settled.location);
            if (cleared !== true) return cleared;
        }
    };

    try {
        if (!options.mayLoad()) return failed('no_pdf');
        step('opening');
        browser.load(options.url);
        loadAt = Date.now();

        // Settle on the article, past a publisher's consent page.
        let page: { location: string };
        let html: string;
        for (;;) {
            const settled = await settleAndRead();
            if ('status' in settled) return settled;
            page = settled;
            html = settled.html;
            const pageHost = hostOf(page.location);
            const onService = !!pageHost && gateway.isServiceHost(pageHost);
            // An EZproxy server whose session ended asks for the sign-in on its own host.
            const signIn = onService && isSignInForm(html);
            if (!signIn && !isConsentPage(html)) break;
            if (!attended) return signIn ? failed('needs_sign_in') : failed('needs_check', page.location, 'consent_page', 'consent');
            if (signIn) step('sign_in');
            else step('consent', { host: gateway.publisherHost(pageHost) });
            // The user signs in or confirms in the window, and the page goes on to the article.
            while (read().location === page.location) {
                const done = decided(page.location);
                if (done) {
                    return !signIn && done.status === 'failed' && done.reason === 'no_pdf' ? failed('needs_check', page.location, 'consent_page', 'consent') : done;
                }
                await systemDelay(POLL_MS);
            }
            step('opening', { host: gateway.publisherHost(hostOf(read().location)) });
        }

        // The article, and its PDF links: each tried in turn while one gives no file.
        let sitePage = { url: page.location, doi: options.doi, html };
        // Back on the publisher's homepage after its sign-in: now the article. The
        // homepage is on the article's site, so only a page that names the paper is it.
        // Only from the article's own site: an error or hand-off page elsewhere is the sign-in's outcome.
        const siteOf = (url: string) => hostOf(url)?.replace(/^www\./, '') ?? null;
        if (next && siteOf(page.location) === siteOf(next) && !isArticlePage(sitePage, null, gateway)) {
            // Stopped before the article could load: its time ran out, or the paper may no longer leave.
            if (!options.mayLoad()) return failed('no_pdf', page.location, 'timed_out');
            const articleUrl = next;
            next = '';
            step('opening', { host: reportedHost(articleUrl) });
            const home = currentDocument();
            const asked = Date.now();
            browser.load(articleUrl);
            // Not the homepage still shown: settle once the article answered (or its document committed).
            // The article's own document, once it commits; a redirect's answer isn't it. Without a
            // readable document, its first response.
            const waiting = () => (home ? currentDocument() === home : responseAt < asked);
            while (waiting() && !decided(page.location) && Date.now() - asked < LOAD_STALL_MS) await systemDelay(POLL_MS);
            // Still the homepage: not the article.
            if (waiting() && !decided(page.location)) return failed('no_pdf', page.location, 'load_stalled');
            const settled = await settleAndRead();
            if ('status' in settled) return settled;
            page = settled;
            html = settled.html;
            sitePage = { url: page.location, doi: options.doi, html };
        }
        // Before a university sign-in reached the university, a page on the publisher's site is its
        // institution picker or error page unless it names the paper.
        // Nor, while the article is still to be loaded after the sign-in, is a page of the publisher's sign-in.
        const unsigned = gateway.kind === 'saml' && (!chain.enteredService || !!next);
        const pageType = libraryPageType(sitePage, options.targetBase, gateway, { domainIsArticle: !unsigned });
        if (pageType !== 'article') {
            const pageHost = hostOf(page.location);
            // A page of the EZproxy server's own: it didn't pass the link on, as the library doesn't proxy the site.
            if (pageHost && gateway.isServiceHost(pageHost)) return failed('no_pdf', page.location, 'not_provided', 'library');
            if (notSetUp(pageHost)) return failed('no_pdf', page.location, 'not_set_up');
            if (pageType === 'check') return failed('needs_check', page.location, 'check_not_cleared', 'check');
            return failed('no_pdf', page.location, pageFailureDetail(pageType, options.targetBase), pageType);
        }
        article = page.location;
        chain.reachedArticle(article);
        step('article', { host: reportedHost(article) });
        const links = libraryPdfLinks(sitePage, gateway);
        if (links.length === 0) return failed('no_pdf', page.location, 'no_pdf_link');
        let detail: LibraryFailureDetail = 'pdf_link_not_pdf';
        for (const [index, link] of links.entries()) {
            if (!options.mayLoad()) return failed('no_pdf', page.location, signal.aborted ? 'timed_out' : detail);
            const tried = await tryLink(link, page.location, index + 1, links.length);
            if ('status' in tried) return tried;
            detail = tried.detail;
        }
        return failed('no_pdf', page.location, detail);
    } finally {
        stopBlocking();
        stopChain();
        stopFile();
    }
}
