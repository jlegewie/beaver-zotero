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
 *    clear by themselves don't count. When reusing a session, a settled sign-in
 *    hand-off sends the paper back through the library link. On that link,
 *    a publisher's consent page needs the user. An unattended attempt hands
 *    the paper to the window, which waits for confirmation. A page of an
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
    accessPagePdfLink, asksToConfirmPdf, isConsentPage, isOpenAthensAccessDenied, isSamlConsentPage, isSignInForm,
    libraryPageRecord, libraryPageType, libraryPdfLinks, MAX_PDF_LINKS, pageFailureDetail, SIGN_IN_PATH,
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
 * On a library link, pages that don't count as where the chain settled: the
 * redirector, SAML and SSO hand-offs. One that stays put is read once, in
 * case it is a publisher's consent page waiting for the user, or a server
 * error.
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

/** Ignore presentation and tracking changes. Other query parameters can identify the paper. */
function articleAddress(url: string): string {
    const address = new URL(url);
    address.hash = '';
    address.pathname = address.pathname.replace(/\/$/, '');
    for (const key of [...address.searchParams.keys()]) {
        if (/^(?:utm_|tracking$)/i.test(key)) address.searchParams.delete(key);
    }
    return address.href;
}

export interface LibraryAttemptOptions {
    /** The library link, or the article itself when reusing a publisher session. */
    url: string;
    /** Open the article using a previous SAML download's publisher session. */
    viaSession: boolean;
    /** The library link's sign-in service, for reading the chain and proxied hosts. */
    gateway: LibraryGateway;
    /** Where to go once a university sign-in returned to the publisher's homepage: the article. */
    next?: string;
    doi: string;
    /** The base domain of the DOI's registered target. */
    targetBase: string | null;
    /** The exact host from the DOI record, before any redirects or proxy rewriting. */
    targetHost: string | null;
    /** The library's container: every page of the attempt loads there. */
    userContextId: number;
    /** Ends the attempt: its budget, or the window going. */
    signal: AbortSignal;
    /** Checked right before each navigation: the link is still the library's, the paper still allowed to leave the computer. */
    mayLoad(): boolean;
    /** Told each step the attempt observes its page take, for the library's window to show. */
    onStep?(step: LibraryStep, details: LibraryStepDetails): void;
    /** Optional diagnostics for the prepared library test. Never pass a page address. */
    onResponse?(host: string | null, status: number): void;
    onMenuLink?(host: string | null): void;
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
    const samlSignIn = gateway.kind === 'saml' && !options.viaSession;
    const chain = new RedirectChain(gateway, options.targetBase);
    const target = { userContextId: options.userContextId };
    /** Empty while finding the article, then its URL for the rest of the attempt. */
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
    // Reloads can rotate the query. The deadline follows the path, but each
    // confirmed document can exempt only the very next response from loop counting.
    const checkPath = (location: string) => location.split(/[?#]/, 1)[0];
    let activeCheck: { path: string; since: number; document: unknown; canReload: boolean } | null = null;
    const clearCheck = (location?: string) => {
        if (activeCheck && !article && location !== undefined) {
            step('opening', { host: gateway.publisherHost(hostOf(location)) });
        }
        activeCheck = null;
    };
    const leaveCheckIfMoved = (location: string) => {
        if (activeCheck && checkPath(location) !== activeCheck.path) clearCheck(location);
    };
    const confirmCheck = (location: string) => {
        // A redirect leaves the old document and its title visible until the next page commits.
        if (lastResponse && [301, 302, 303, 307, 308].includes(lastResponse.status)) return;
        const path = checkPath(location);
        const document = currentDocument() ?? lastResponse;
        if (activeCheck?.path === path && activeCheck.document === document) return;
        const since = activeCheck?.path === path ? activeCheck.since : Date.now();
        activeCheck = { path, since, document, canReload: !!lastResponse && checkPath(lastResponse.url) === path };
    };
    const isScienceDirect = (location: string) => {
        const raw = hostOf(location);
        if (!raw || gateway.isServiceHost(raw)) return false;
        const host = gateway.publisherHost(raw) ?? raw;
        return host === 'www.sciencedirect.com' || host === 'sciencedirect.com' || (!!article && host === 'pdf.sciencedirectassets.com');
    };
    const stopStalledCheck = (now: number, confirmed: boolean) => {
        if (!activeCheck || lastResponse?.file) return false;
        const elapsed = now - activeCheck.since;
        if (!attended) return confirmed && elapsed > CHECK_TIMEOUT_MS;
        if (elapsed < SCIENCEDIRECT_CHECK_MS || !isScienceDirect(activeCheck.path)) return false;
        // A new response can arrive while the old check is still visible.
        // Give the replacement at most one settling interval beyond the deadline.
        if (now - responseAt < SETTLE_MS && elapsed < SCIENCEDIRECT_CHECK_MS + SETTLE_MS) return false;
        // Stop the check from forwarding to a file during the next paper's turn.
        browser.load('about:blank');
        return true;
    };
    const stopChain = watchPageResponses(target, (response, channel) => {
        const checkReload = activeCheck?.canReload && checkPath(response.url) === activeCheck.path && isScienceDirect(response.url);
        if (activeCheck) activeCheck.canReload = false;
        if (response.file) return;
        const phase = chain.push(response.url, checkReload ? { ...response, checkReload } : response);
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
    let probeReload = false;
    const stopFile = catchFile(target, (bytes, url) => {
        if (!file) file = looksLikePdfBytes(bytes) ? { bytes, url } : 'not_pdf';
    }, (response) => {
        // A fast reload may never stay quiet long enough for the normal HTML read.
        // A redirect may take the check through another path before returning.
        const path = checkPath(response.url);
        probeReload = !response.file && (path === activeCheck?.path || (!!lastResponse && path === checkPath(lastResponse.url)))
            && isScienceDirect(response.url);
        lastResponse = response;
        if (options.onResponse) options.onResponse(gateway.publisherHost(hostOf(response.url)), response.status);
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
        ...(location ? { page: libraryPageRecord(location, pageType ?? 'unknown', gateway, options.targetBase) } : {}),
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
        samlSignIn && !(options.next && !next) && !!host && chain.bypassedSignIn(host);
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

    const observePage = () => {
        const { location, title } = read();
        const response = lastResponse;
        return { location, response, challenged: isCheckPage(response, location, title) };
    };
    // A fast reload can reveal a challenge before the page is ready for other decisions.
    const shouldInspect = (settled: boolean, quiet: number) => settled || (probeReload && quiet >= POLL_MS);

    interface SettledPage {
        location: string;
        html: string;
        type: Exclude<ReturnType<typeof libraryPageType>, 'check'>;
        current: () => boolean;
    }
    /** Tie HTML and pending user actions to one document, even across same-URL reloads. */
    const snapshot = (location: string) => {
        const document = currentDocument();
        const response = lastResponse;
        const current = () => read().location === location && currentDocument() === document && lastResponse === response;
        /** Apply the HTML read to this document. A null result leaves the next decision to the polling loop. */
        const inspect = (html: string, settled: boolean): SettledPage | 'check' | 'empty' | null => {
            // The article attempt may have ended during the read. On a PDF link,
            // a file takes precedence and the link handles its own cancellation.
            if (!current() || (article ? fileNow() : decided(location))) return null;
            if (!html) return 'empty';
            // Markup can reveal a check even when the title and response headers don't.
            const type = libraryPageType({ url: location, doi: options.doi, html }, options.targetBase, gateway);
            if (type === 'check') return 'check';
            // An early read can clear a check while the replacement page is still loading.
            probeReload = false;
            clearCheck(location);
            return settled ? { location, html, type, current } : null;
        };
        return { current, inspect };
    };
    /** Read each settled document once, including hand-offs that can themselves show a check. */
    const settleAndRead = async (): Promise<SettledPage | LibraryAttemptResult> => {
        let document: ReturnType<typeof snapshot> | undefined;
        let since = Date.now();
        // A reload invalidates the HTML, but a new check at the same path
        // continues the existing wait. Only the current document proves a check.
        clearCheck();
        let markupCheck = false;
        let page: SettledPage | undefined;
        let readBy = 0;
        for (;;) {
            const now = Date.now();
            const { location, response, challenged } = observePage();
            if (!document?.current()) {
                document = snapshot(location);
                since = now;
                page = undefined;
                markupCheck = false;
                readBy = 0;
            }
            const host = hostOf(location);
            const openAthens = host === OPENATHENS_SIGN_IN_HOST;
            const transit = !options.viaSession && isTransitPage(location);
            const quiet = Math.min(now - since, now - responseAt);
            const check = challenged || markupCheck;
            const early = decided(location);
            if (early) {
                return check && signal.aborted && early.status === 'failed' && early.reason === 'no_pdf'
                    ? failed('needs_check', location, 'check_not_cleared', 'check') : early;
            }
            leaveCheckIfMoved(location);
            if (check) {
                confirmCheck(location);
                step('check', { host: gateway.publisherHost(host) });
            }
            if (stopStalledCheck(now, check)) return failed('needs_check', location, 'check_not_cleared', 'check');
            const settled = quiet >= SETTLE_MS;
            if (!check && host && !response?.file && shouldInspect(settled, quiet)) {
                // A hub's error status may be a challenge. Check the document
                // before treating the response as a refusal for this publisher.
                const refusal = chain.refusedSignIn && response?.url === location;
                const signingIn = attended && chain.phase === 'idp';
                // A library link's hand-off that answered with a server error
                // doesn't forward any more: the publisher's sign-in is down. On
                // a university sign-in's direct link, the error can also mean
                // that the publisher doesn't know the university (`not_set_up`).
                const handOffDown = transit && !signingIn && gateway.kind !== 'saml'
                    && response?.url === location && response.status >= 500;
                if (!page && (refusal || !signingIn || transit || openAthens)) {
                    if (settled) readBy ||= now + PAGE_READ_MS;
                    const observed = document.inspect(await browser.html(), settled);
                    if (!observed) continue;
                    if (observed === 'check') {
                        markupCheck = true;
                        continue;
                    }
                    if (observed !== 'empty') {
                        page = observed;
                        if (openAthens && isOpenAthensAccessDenied(page.html)) return failed('no_pdf', location, 'not_provided', 'library');
                    } else if (readBy && (refusal || handOffDown || (!transit && !openAthens)) && Date.now() >= readBy) {
                        return failed('no_pdf', location, 'page_not_loaded');
                    }
                }
                if (refusal && page) return failed('no_pdf', location, 'sign_in_refused');
                if (handOffDown && page) return failed('no_pdf', location, 'page_not_loaded');
                if (signingIn && gateway.kind === 'saml' && !chain.refusedSignIn) step('sign_in');
                if (page) {
                    if (options.viaSession && page.type === 'publisher') {
                        const signInRedirect = SIGN_IN_PATH.test(new URL(location).pathname)
                            && articleAddress(location) !== articleAddress(options.url);
                        if (signInRedirect || isSamlConsentPage(page.html)) {
                            return failed('no_pdf', location, 'publisher_sign_in', 'sign_in');
                        }
                    }
                    if (transit) {
                        if (isConsentPage(page.html) && !notSetUp(host)) return page;
                        if (quiet >= NOT_SET_UP_MS) {
                            if (notSetUp(host)) return failed('no_pdf', location, 'not_set_up');
                            if (samlSignIn && chain.phase === 'returned') return page;
                        }
                    } else if (openAthens) {
                        if (!attended) return failed('needs_sign_in');
                    } else if (!signingIn) return page;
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

    type LinkFailure = { detail: LibraryFailureDetail; location?: string; nextLink?: string };
    /**
     * Open one of the article's PDF links and wait for its file: the attempt's
     * outcome, or why the link gave no file, when the next one may be tried.
     */
    const tryLink = async (link: string, index: number, links: readonly string[]): Promise<LibraryAttemptResult | LinkFailure> => {
        const count = links.length;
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
        let holding: { current: () => boolean; detail: 'consent_page' | 'check_on_pdf_link' } | null = null;
        clearCheck();
        const before = currentDocument();
        // Only a direct publisher origin can travel to another host. A proxy origin identifies the library.
        const direct = host && host === hostOf(article) && baseDomain(host) === options.targetBase;
        openPdfLink(browser.element, link, article, direct ? 'STRICT_ORIGIN_WHEN_CROSS_ORIGIN' : 'SAME_ORIGIN');
        for (;;) {
            await systemDelay(POLL_MS);
            const now = Date.now();
            const { location: visible, response, challenged } = observePage();
            if (fileNow() === 'not_pdf') return { detail: 'pdf_link_not_pdf', location: response?.url };
            const location = response && !response.file && (!before || before !== currentDocument())
                && (visible !== article || response.url === article) ? visible : '';
            if (holding && !holding.current()) holding = null;
            const done = decided(location);
            // The window closed while the page waited for the user: one the window can still get.
            if (done && holding && done.status === 'failed' && done.reason === 'no_pdf') {
                return failed('needs_check', location || response?.url, holding.detail, holding.detail === 'consent_page' ? 'consent' : 'check');
            }
            // Time ran out on a check the PDF link led to: one the library's window can pass.
            if (done && signal.aborted && done.status === 'failed' && done.reason === 'no_pdf'
                && response && responseAt >= linkAt && !response.file
                // The check's own response, before the page shows its address.
                && (response.challenged || challenged)) {
                return failed('needs_check', location || response?.url, 'check_on_pdf_link', 'check');
            }
            if (done) return done;
            leaveCheckIfMoved(visible);
            if (stopStalledCheck(now, challenged || holding?.detail === 'check_on_pdf_link')) {
                return failed('needs_check', location || response?.url, 'check_on_pdf_link', 'check');
            }
            if (holding) {
                answeredAt = now;
                continue;
            }
            if (now - answeredAt > ANSWER_TIMEOUT_MS) return { detail: 'pdf_link_no_answer' };
            // A file keeps coming as long as its data flows.
            if (response?.file && responseAt >= linkAt) step('downloading', { host });
            if (response?.file || !response || responseAt < linkAt) continue;
            if (challenged) {
                confirmCheck(visible);
                step('check', { host });
                if (!attended) {
                    return failed('needs_check', location || response?.url, 'check_on_pdf_link', 'check');
                }
                // The user passes it in the window, and the PDF follows.
                answeredAt = now;
                continue;
            }
            // Do not announce a cleared check during a same-address reload.
            if (!activeCheck && chain.phase !== 'service' && chain.phase !== 'idp') step('pdf', { host, link: { index, count } });
            const quiet = now - responseAt;
            const settled = quiet > PAGE_INSTEAD_GRACE_MS;
            if (!shouldInspect(settled, quiet)) continue;
            if (visible && (!before || before !== currentDocument())) {
                const document = snapshot(visible);
                const observed = document.inspect(await browser.html(), settled);
                if (!observed) continue;
                const check = observed === 'check';
                // Some publishers ask the user to accept terms before sending the file.
                const consent = !check && observed !== 'empty' && response.status < 400 && asksToConfirmPdf(observed.html, link, visible);
                if (check || consent) {
                    const detail = check ? 'check_on_pdf_link' : 'consent_page';
                    if (!attended) return failed('needs_check', location || response.url, detail, check ? 'check' : 'consent');
                    if (check) confirmCheck(visible);
                    holding = { current: document.current, detail };
                    step(check ? 'check' : 'consent', { host });
                    answeredAt = Date.now();
                    continue;
                }
                // An access menu can repeat the article's citation metadata.
                if (response.status === 200 && count < MAX_PDF_LINKS && observed !== 'empty'
                    && (observed.type === 'publisher' || observed.type === 'article')) {
                    const nextLink = accessPagePdfLink({ url: visible, html: observed.html, doi: options.doi }, article, gateway, links, options.targetHost);
                    if (nextLink) {
                        options.onMenuLink?.(gateway.publisherHost(hostOf(nextLink)));
                        return { detail: 'pdf_link_not_pdf', location: visible, nextLink };
                    }
                }
            }
            if (settled) return { location: location || response.url, detail: response.status >= 400 ? 'pdf_link_refused' : 'pdf_link_not_pdf' };
        }
    };

    try {
        if (!options.mayLoad()) return failed('no_pdf');
        step('opening');
        browser.load(options.url);
        loadAt = Date.now();

        // Settle on the article, past a publisher's consent page.
        let page: SettledPage;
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
            while (page.current()) {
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
        if (next && siteOf(page.location) === siteOf(next) && page.type !== 'article') {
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
        // Without a matching DOI, trust links from a reused session only at the requested
        // article address. A redirect can land on an unrelated page at the same publisher.
        const canUsePublisherPage = options.viaSession
            ? articleAddress(page.location) === articleAddress(options.url)
            : !samlSignIn || (chain.enteredService && !next);
        const pageType = page.type;
        // On the registered site we can still try a publisher's file link
        // without claiming the page identified this paper.
        const links = pageType === 'article' || (pageType === 'publisher' && canUsePublisherPage)
            ? libraryPdfLinks(sitePage, gateway) : [];
        if (pageType !== 'article' && !links.length) {
            const pageHost = hostOf(page.location);
            // A page of the EZproxy server's own: it didn't pass the link on, as the library doesn't proxy the site.
            if (pageHost && gateway.isServiceHost(pageHost)) return failed('no_pdf', page.location, 'not_provided', 'library');
            if (notSetUp(pageHost)) return failed('no_pdf', page.location, 'not_set_up');
            return failed('no_pdf', page.location, pageFailureDetail(pageType, options.targetBase), pageType);
        }
        article = page.location;
        chain.reachedArticle(article);
        if (pageType === 'article') step('article', { host: reportedHost(article) });
        if (!links.length) return failed('no_pdf', page.location, 'no_pdf_link', 'article');
        const originalCount = links.length;
        let last: LinkFailure | undefined;
        for (const [index, link] of links.entries()) {
            if (signal.aborted || !options.mayLoad()) return signal.aborted ? failed('no_pdf', '', 'timed_out') : failed('no_pdf', last?.location, last?.detail);
            const tried = await tryLink(link, index + 1, links);
            if ('status' in tried) return tried;
            // At most one extra file, never another round of discovery.
            if (tried.nextLink && links.length === originalCount) links.splice(index + 1, 0, tried.nextLink);
            last = tried;
        }
        return failed('no_pdf', last?.location, last?.detail);
    } finally {
        stopBlocking();
        stopChain();
        stopFile();
    }
}
