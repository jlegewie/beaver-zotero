/**
 * Reading a publisher's page that the library led to: whether it is the
 * paper's article, and where its PDF is.
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

import { citationPdfUrl, pdfRecoverySite, SAGE_HOST, type SitePage } from '../sites';
import { baseDomain, hostOf, publisherRoute, type LibraryGateway } from './chain';
import type { LibraryFailureDetail, LibraryPage, LibraryPageType } from './types';

/** A DOI as pages write it (a resolver link, percent-encoded or not, `doi:`, `info:doi/`), compared without case or prefix. */
export function normalizeDoi(value: string): string {
    const doi = value.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*|info:doi\/)/i, '');
    try {
        return decodeURIComponent(doi).toLowerCase();
    } catch {
        return doi.toLowerCase();
    }
}

/** The values of a page's `<meta name="…">` tags among `names`. */
function metaValues(html: string, names: RegExp): string[] {
    const values: string[] = [];
    for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
        const name = /\bname\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
        if (!name || !names.test(name)) continue;
        const content = /\bcontent\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
        if (content) values.push(content.replace(/&amp;/g, '&'));
    }
    return values;
}

/** Whether the page has a password field: a sign-in page, not an article. */
export function hasPasswordField(html: string): boolean {
    return /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html);
}

/** Institutional hand-offs. Match whole segments so an article slug like "wayfinding" doesn't qualify. */
export const SIGN_IN_PATH = /\/(?:saml|saml2|saml2post|ssostart|shibboleth\.sso|sso|wayf|wayf\.jsp|cjoshibb\d*)(?:\/|$)/i;

/** A page's forms: each one's attributes and what it holds. */
function forms(html: string): Array<{ attributes: string; body: string }> {
    return [...html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)].map(([, attributes, body]) => ({ attributes, body }));
}

/** A form's `action`, as written, entities decoded. */
function formAction(attributes: string): string | null {
    const match = /(?:^|\s)action\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(attributes);
    const action = match?.[1] ?? match?.[2] ?? match?.[3];
    return action ? action.replace(/&amp;/g, '&') : null;
}

/**
 * Whether a page on an EZproxy server's own host asks the user to sign in: a
 * password field, a form that posts a sign-in request on to the university,
 * or EZproxy's own login form, a form sent to `/login` with a `user` or
 * `pass` field (some libraries ask only for a card number). A server whose
 * session ended shows one of these.
 */
export function isSignInForm(html: string): boolean {
    if (hasPasswordField(html) || /\bname\s*=\s*["']?SAMLRequest\b/i.test(html)) return true;
    return forms(html).some(({ attributes, body }) =>
        /^(?:https?:\/\/[^/]*)?\/login(?:\?|$)/i.test(formAction(attributes) ?? '')
        && /<input\b[^>]*\sname\s*=\s*["']?(?:user|pass)(?=["'\s/>])/i.test(body));
}

/**
 * Whether the page a PDF link answered with asks the user to confirm before
 * the file comes: a form, posted, with no password field, that sends the user
 * on to that same PDF link: its action, or a return address in its query
 * (JSTOR's terms of use post to `/tc/verify?origin=/stable/pdf/….pdf`).
 */
export function asksToConfirmPdf(html: string, link: string, pageUrl: string): boolean {
    let pdf: URL;
    try {
        pdf = new URL(link);
    } catch {
        return false;
    }
    const leadsToPdf = (value: string) => (value === pdf.pathname && value.length > 1) || value === pdf.href;
    return forms(html).some(({ attributes, body }) => {
        const action = formAction(attributes);
        if (!action || !/(?:^|\s)method\s*=\s*["']?post\b/i.test(attributes) || hasPasswordField(body)) return false;
        try {
            const target = new URL(action, pageUrl);
            return leadsToPdf(target.pathname) || [...target.searchParams.values()].some(leadsToPdf);
        } catch {
            return false;
        }
    });
}

/**
 * Markup only a bot check's interstitial page carries, whatever its title
 * and status: Cloudflare's challenge (also while it says "Verification
 * successful. Waiting for … to respond"), DataDome, PerimeterX (HUMAN),
 * Imperva, AWS WAF and Akamai. Not the scripts these services put on
 * ordinary pages too (Cloudflare's `/cdn-cgi/challenge-platform/…/jsd/`).
 */
const CHECK_MARKUP = [
    /\bwindow\._cf_chl_opt\b/,
    /\bid\s*=\s*["']challenge-error-text["']/,
    /\/\/geo\.captcha-delivery\.com\/captcha\//,
    /\bid\s*=\s*["']px-captcha["']/,
    /<iframe\b[^>]*\ssrc\s*=\s*["'][^"'?]*\/_Incapsula_Resource\?(?:SW|CW)UDNSAI=/i,
    /\bwindow\.gokuProps\b/,
    /\bid\s*=\s*["']sec-if-cpt-container["']/,
];

/** Whether a page's HTML is a bot check's interstitial (`CHECK_MARKUP`). */
export function isCheckPageHtml(html: string): boolean {
    return CHECK_MARKUP.some((pattern) => pattern.test(html));
}

/** A DOI as a page's meta tags write one. */
const DOI_VALUE = /^10\.\d{4,9}(?:\.\d+)*\//;

/**
 * Only a matching DOI identifies the article. A publisher domain identifies
 * the site, even when a sign-in or an error page shares the article's URL.
 * A proxied page stands for its publisher's host.
 */
export function libraryPageType(
    page: SitePage,
    targetBase: string | null,
    gateway: LibraryGateway,
): Exclude<LibraryPageType, 'consent' | 'library'> {
    const doi = page.doi ? normalizeDoi(page.doi) : null;
    const named = metaValues(page.html, /^(citation_doi|dc\.identifier)$/i).map(normalizeDoi);
    if (doi && named.includes(doi)) return 'article';
    if (isCheckPageHtml(page.html)) return 'check';
    if (doi && named.some((value) => DOI_VALUE.test(value))) return 'other_article';
    const signIn = hasPasswordField(page.html);
    if (!targetBase) return signIn ? 'sign_in' : 'unknown';
    const raw = hostOf(page.url);
    if (!raw) return 'unknown';
    const host = gateway.publisherHost(raw);
    if (!host && gateway.isProxiedHost(raw)) return 'unknown';
    if (!host || baseDomain(host) !== targetBase) return 'off_domain';
    if (signIn) return 'sign_in';
    return 'publisher';
}

/**
 * The failure detail of a settled page that isn't the article. A sign-in
 * form is the publisher's only once its site is known.
 */
export function pageFailureDetail(
    type: 'sign_in' | 'other_article' | 'off_domain' | 'publisher' | 'unknown',
    targetBase: string | null,
): LibraryFailureDetail {
    switch (type) {
        case 'other_article': return 'other_article';
        case 'off_domain': return 'off_publisher';
        case 'publisher': return 'publisher_page';
        case 'sign_in': return targetBase ? 'publisher_sign_in' : 'page_unverified';
        case 'unknown': return 'page_unverified';
    }
}

/**
 * The page at `url` for the local attempt record: its type, and its
 * publisher host and path, without query, fragment or path parameters
 * (`;jsessionid=…`), and capped in length.
 */
export function libraryPageRecord(url: string, type: LibraryPageType, gateway: LibraryGateway, targetBase: string | null): LibraryPage {
    try {
        const parsed = new URL(url);
        if (!/^https?:$/.test(parsed.protocol)) return { type, host: null, path: null };
        const host = gateway.publisherHost(parsed.hostname.toLowerCase());
        if (!host || !targetBase || baseDomain(host) !== targetBase || gateway.isServiceHost(parsed.hostname)) {
            return { type, host: null, path: null };
        }
        const path = parsed.pathname.split('/').map((segment) => segment.replace(/;.*$/, '')).join('/').slice(0, 200);
        return { type, host, path: path || '/' };
    } catch {
        return { type, host: null, path: null };
    }
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * An Atypon platform's file links to the paper (`/doi/<kind>/<doi>`), in page
 * order. SAGE and INFORMS can supply their own download parameters. A
 * reader is swapped for `pdf` with the download flag.
 */
function atyponLinks(page: SitePage, kinds: string, fileHost: string | null): string[] {
    if (!page.doi) return [];
    // The DOI in the link's own path, not in a query or fragment that names another link.
    const pattern = new RegExp(`href\\s*=\\s*["']([^"'?#]*/doi/(${kinds})/${escapeRegExp(page.doi)})(\\?[^"'#]*)?(?:#[^"']*)?["']`, 'gi');
    const links: string[] = [];
    for (const match of page.html.matchAll(pattern)) {
        try {
            const kind = match[2].toLowerCase() === 'pdfdirect' ? 'pdfdirect' : 'pdf';
            const url = new URL(match[1].replace(/\/doi\/[a-z]+\//i, `/doi/${kind}/`), page.url);
            if (fileHost && url.hostname !== fileHost && new URL(overHttps(url.href, page.url)).origin !== new URL(page.url).origin) continue;
            url.search = fileHost && /^(pdf|pdfdirect)$/i.test(match[2]) ? match[3]?.replace(/&amp;/g, '&') ?? '' : '?download=true';
            links.push(url.href);
        } catch { /* not a link */ }
    }
    return links;
}

/**
 * File links that publishers' article pages don't write out as links, read
 * off the article's address on the publisher's host (`path`, its id
 * captured) and built on the page's own origin, so a proxied page stays on
 * the proxy.
 */
const ADDRESS_PDF_LINKS: ReadonlyArray<{ host: string; path: RegExp; file(id: string): string }> = [
    // JSTOR's stable address: its Download button is drawn by a script.
    { host: 'www.jstor.org', path: /^\/stable\/(?!pdf\/)([^?#]+?)\/?$/, file: (id) => `/stable/pdf/${id}.pdf` },
    // IEEE Xplore: the file behind its PDF viewer (`/stamp/stamp.jsp`).
    { host: 'ieeexplore.ieee.org', path: /^\/document\/(\d+)\/?$/, file: (id) => `/stampPDF/getPDF.jsp?tp=&arnumber=${id}&ref=` },
    // APA PsycNet: a record's full text; its page draws the link with a script.
    { host: 'psycnet.apa.org', path: /^\/record\/(\d{4}-\d{5}-\d{3})\/?$/, file: (id) => `/fulltext/${id}.pdf` },
    // Project MUSE: an article's PDF, at its own address.
    { host: 'muse.jhu.edu', path: /^\/(?:pub\/\d+\/)?article\/(\d+)\/?$/, file: (id) => `/article/${id}/pdf` },
];

/** PII in a ScienceDirect article or file address. */
function scienceDirectPii(url: string): string | undefined {
    return /^\/science\/article\/(?:abs\/)?pii\/([a-z0-9]+)(?:\/|$)/i.exec(new URL(url).pathname)?.[1].toUpperCase();
}

/** Read ScienceDirect's download metadata only for the article on screen. */
function scienceDirectPdfLink(page: SitePage, pii: string): string | null {
    const url = new URL(page.url);
    const path = `/science/article/pii/${pii}/pdfft`;
    // The state can be embedded in JavaScript. Decode just the metadata and its query parameters.
    const metadata = /"pdfDownload"\s*:\s*\{[^{}]*"urlMetadata"\s*:\s*(\{(?:[^{}]|\{[^{}]*\})*\})/g;
    for (const [, json] of page.html.matchAll(metadata)) {
        try {
            const data = JSON.parse(json);
            if (data.pii?.toUpperCase() !== pii || data.path !== 'science/article/pii' || data.pdfExtension !== '/pdfft') continue;
            const { md5, pid } = data.queryParams ?? {};
            if (typeof md5 === 'string' && /^[0-9a-f]+$/i.test(md5) && typeof pid === 'string' && pid) {
                return `${url.origin}${path}?md5=${md5}&pid=${encodeURIComponent(pid)}`;
            }
        } catch { /* malformed download metadata */ }
    }
    // Some pages render the download as a link instead.
    for (const [, href] of page.html.matchAll(/<a\b[^>]*?\shref\s*=\s*["']([^"']*\/pdfft[^"']*)["']/gi)) {
        try {
            const link = new URL(href.replace(/&amp;/g, '&'), url);
            if (link.pathname.toLowerCase() !== path.toLowerCase()) continue;
            if (link.origin === url.origin || link.origin === 'https://www.sciencedirect.com') return url.origin + path + link.search;
        } catch { /* not a link */ }
    }
    return null;
}

/** The publisher's own file link from `ADDRESS_PDF_LINKS`. */
function sitePdfLink(page: SitePage, publisher: string | null): string | null {
    try {
        const url = new URL(page.url);
        const rule = ADDRESS_PDF_LINKS.find((entry) => entry.host === publisher);
        const id = rule?.path.exec(url.pathname)?.[1];
        return rule && id ? `${url.origin}${rule.file(id)}` : null;
    } catch {
        return null;
    }
}

/**
 * Links and form actions to the paper's file that platforms write without
 * naming it in a meta tag: a journal's `/<journal>/pdf/<doi>` (APS), and
 * Ingenta Edify's `/deliver/fulltext/….pdf?…mimeType=pdf` (Annual Reviews),
 * which its page posts from a form, and whose `itemId` names the paper. Only
 * links on the page's own site.
 */
function platformPdfLinks(page: SitePage): string[] {
    if (!page.doi) return [];
    const doi = normalizeDoi(page.doi);
    const found = (pattern: RegExp) => [...page.html.matchAll(pattern)].flatMap((match) => {
        try {
            return [new URL(match[1].replace(/&amp;/g, '&'), page.url)];
        } catch {
            return [];
        }
    // Only on the page's own origin, once an http link is taken over https.
    }).filter((url) => new URL(overHttps(url.href, page.url)).origin === new URL(page.url).origin);
    const journal = found(new RegExp(`(?:href|action)\\s*=\\s*["']([^"'?#]*/(?!doi/)[\\w-]+/pdf/${escapeRegExp(page.doi)}(?:\\.pdf)?)["'?#]`, 'gi'));
    // Ingenta's `itemId` (`/content/journals/<doi>`) names the paper exactly.
    const ingenta = found(/(?:href|action)\s*=\s*["']([^"'\s]*\/deliver\/fulltext\/[^"'\s?]+\.pdf\?[^"'\s]*mimeType=pdf[^"'\s]*)["']/gi)
        .filter((url) => normalizeDoi(/\/(10\.\d{4,9}\/.+)$/.exec(url.searchParams.get('itemId') ?? '')?.[1] ?? '') === doi);
    return [...journal, ...ingenta].map((url) => url.href);
}

/**
 * `link` over https when the page is: a site's meta tag may still name its
 * file over http, and a browser sends its sign-in cookies (`Secure`) only
 * over https, so the site would answer as if no one signed in.
 */
function overHttps(link: string, pageUrl: string): string {
    try {
        const url = new URL(link);
        const page = new URL(pageUrl);
        if (url.protocol !== 'http:' || page.protocol !== 'https:' || baseDomain(url.hostname) !== baseDomain(page.hostname)) return link;
        url.protocol = 'https:';
        return url.href;
    } catch {
        return link;
    }
}

/** Most PDF links one attempt tries. */
export const MAX_PDF_LINKS = 3;

// Keep the file namespace narrower than a university, shared platform or sign-in service.
// A matching registrable domain alone doesn't establish control of a sibling host.
const DOI_FILE_DOMAINS = new Map([
    ['science.org', 'science.org'],
    ['tandfonline.com', 'tandfonline.com'],
    ['journals.sagepub.com', 'sagepub.com'],
    ['pubsonline.informs.org', 'informs.org'],
    ['pubs.acs.org', 'acs.org'],
    ['journals.uchicago.edu', 'journals.uchicago.edu'],
    ['onlinelibrary.wiley.com', 'onlinelibrary.wiley.com'],
]);

/** A file on another host must stay with the registered publisher and the same library. */
function publisherFile(menu: URL, file: URL, gateway: LibraryGateway, targetHost: string | null, doi: string, kind: string): boolean {
    const source = publisherRoute(gateway, menu.hostname);
    const destination = publisherRoute(gateway, file.hostname);
    if (!source || !destination || menu.port !== file.port || source.proxy !== destination.proxy) return false;
    // AEA's specific institutional download also works without a DOI lookup.
    if (source.publisher === 'www.aeaweb.org') {
        return (!targetHost || baseDomain(targetHost) === 'aeaweb.org') && destination.publisher === 'pubs.aeaweb.org'
            && menu.pathname.toLowerCase() === `/articles/pdf/doi/${doi}` && kind === 'pdfplus';
    }
    const site = source.publisher.replace(/^www\./, '');
    if (targetHost?.replace(/^www\./, '') !== site || !DOI_VALUE.test(doi)) return false;
    const domain = DOI_FILE_DOMAINS.get(site);
    return destination.publisher === domain || destination.publisher.replace(/^(?:www|journals|pubs|pdf|files|download)\./, '') === domain;
}

/** Some download buttons open an access menu. Take only an explicit file anchor for this DOI. */
export function accessPagePdfLink(
    page: SitePage, article: string, gateway: LibraryGateway, links: readonly string[], targetHost: string | null,
): string | null {
    if (!page.doi || isSignInForm(page.html) || isConsentPage(page.html) || isCheckPageHtml(page.html)) return null;
    const menu = new URL(page.url);
    if (menu.protocol !== 'https:' || menu.username || menu.password || menu.origin !== new URL(article).origin) return null;
    // A hand-off can repeat a file link, even on the same origin. Skipping a menu needs
    // less evidence than retrying a session, so also exclude publisher login and consent pages.
    const path = menu.pathname.replace(/;[^/]*/g, '');
    if (SIGN_IN_PATH.test(path) || /\/(?:login|showLogin|sign-?in|saml\w*|consent|authenticateSharedSP)(?:\.\w+)?(?:\/|$)/i.test(path)
        || /\bname\s*=\s*["']?SAMLResponse\b/i.test(page.html)) return null;
    const doi = normalizeDoi(page.doi);
    const document = new DOMParser().parseFromString(page.html, 'text/html');
    for (const anchor of Array.from(document.querySelectorAll('a[href]')) as Element[]) {
        try {
            const file = new URL(anchor.getAttribute('href')!, menu);
            if (file.protocol !== 'https:' || file.username || file.password || file.search || file.hash) continue;
            const match = /^\/doi\/(pdf|pdfdirect|pdfplus)\/(.+)$/i.exec(file.pathname);
            if (!match || decodeURIComponent(match[2]).toLowerCase() !== doi) continue;
            if (file.origin !== menu.origin && !publisherFile(menu, file, gateway, targetHost, doi, match[1])) continue;
            if (file.pathname === menu.pathname && file.origin === menu.origin) continue;
            if (!links.includes(file.href) && !links.includes(file.href + '?download=true')) return file.href;
        } catch { /* not a link */ }
    }
    return null;
}

/**
 * `link` on the proxied page's own origin when it names the publisher's host
 * (`publisher`) outright: a site rule or a meta tag that writes the
 * publisher's address leaves the proxy, where the library's access doesn't
 * reach. The page's scheme and port come along: a proxy may serve on its own.
 */
function throughProxy(link: string, pageUrl: string, publisher: string | null): string {
    try {
        const page = new URL(pageUrl);
        const url = new URL(link);
        if (!publisher || page.hostname.toLowerCase() === publisher || url.hostname.toLowerCase() !== publisher) return link;
        url.protocol = page.protocol;
        url.hostname = page.hostname;
        // Explicitly: setting a host without a port keeps the link's own.
        url.port = page.port;
        return url.href;
    } catch {
        return link;
    }
}

/**
 * The article page's PDF links, most likely first: a recovery site's own
 * rule when the page is on one (Wiley's `citation_pdf_url` opens its reader,
 * not the file), a publisher's (`sitePdfLink`), `citation_pdf_url`, the
 * Atypon file links to the paper's DOI, other platforms' file links, then
 * the Atypon reader (SAGE's only link). A proxied page uses the rules of the
 * publisher it stands for (`gateway`), and its links stay on the proxy. A
 * link on the page's site goes over https when the page does.
 */
export function libraryPdfLinks(page: SitePage, gateway: LibraryGateway): string[] {
    const publisher = gateway.publisherHost(hostOf(page.url));
    const fileHost = publisher === SAGE_HOST || publisher === 'pubsonline.informs.org' ? publisher : null;
    const pii = publisher === 'www.sciencedirect.com' || publisher === 'sciencedirect.com' ? scienceDirectPii(page.url) : undefined;
    const citation = citationPdfUrl(page);
    const citedPii = pii && citation && scienceDirectPii(citation);
    const links = [
        // Keep institutional file links ahead of SAGE's public reader fallback.
        publisher === SAGE_HOST ? null : pdfRecoverySite(publisher)?.pdfLink?.(page),
        pii ? scienceDirectPdfLink(page, pii) : sitePdfLink(page, publisher),
        citedPii && citedPii !== pii ? null : citation,
        ...atyponLinks(page, 'pdf|pdfdirect|epdf', fileHost),
        ...platformPdfLinks(page),
        ...atyponLinks(page, 'reader', fileHost),
    ].filter((link): link is string => !!link).map((link) => throughProxy(overHttps(link, page.url), page.url, publisher));
    const unique = new Set(links);
    // A bare file link and the download link derived from its reader name the same file.
    if (fileHost) {
        for (const link of unique) {
            if (!link.includes('?')) unique.delete(`${link}?download=true`);
        }
    }
    return [...unique].slice(0, MAX_PDF_LINKS);
}

/** Atypon asks to share the sign-in at either /action/authenticateSharedSP or /action/saml2post. */
export function isSamlConsentPage(html: string): boolean {
    return /\bsaml__consent__form\b/.test(html);
}

/** Consent to share the sign-in or accept the publisher's terms before the article. */
export function isConsentPage(html: string): boolean {
    return isSamlConsentPage(html) || /\bid\s*=\s*["']acceptTermsCheckbox["']/.test(html);
}

/**
 * Whether a page of OpenAthens's says the organisation doesn't give its
 * members this resource (error `OA-AP-4032`, "Access denied"): the library
 * doesn't provide the publisher, however the user signs in.
 */
export function isOpenAthensAccessDenied(html: string): boolean {
    return /\bOA-AP-4032-\d+\b/.test(html);
}

/**
 * Whether a page of Elsevier's sign-in says it can't use the university's
 * sign-in (error `ID-702`: details about the user are missing). It answers
 * with status 200 and leads nowhere.
 */
export function isElsevierSignInError(html: string): boolean {
    return /\bID-7\d\d\b/.test(html);
}
