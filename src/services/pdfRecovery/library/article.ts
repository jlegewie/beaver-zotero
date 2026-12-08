/**
 * Reading a publisher's page that the library led to: whether it is the
 * paper's article, and where its PDF is.
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

import { citationPdfUrl, pdfRecoverySite, type SitePage } from '../sites';
import { baseDomain, hostOf, type LibraryGateway } from './chain';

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

/**
 * Whether a settled page is the paper's article: it names the paper's DOI
 * (`citation_doi`, `dc.identifier`), even with a sign-in box in its header,
 * or it is on the base domain of the DOI's registered target
 * (`targetBase`) and has no password field. A proxied page stands for its
 * publisher's host (`gateway`).
 */
export function isArticlePage(page: SitePage, targetBase: string | null, gateway: LibraryGateway): boolean {
    const doi = page.doi ? normalizeDoi(page.doi) : null;
    const named = metaValues(page.html, /^(citation_doi|dc\.identifier)$/i).map(normalizeDoi);
    if (doi && named.includes(doi)) return true;
    // Another paper's page, such as the previous paper's still shown in a reused window.
    if (doi && named.some((value) => /^10\.\d{4,9}(?:\.\d+)*\//.test(value))) return false;
    const host = gateway.publisherHost(hostOf(page.url));
    return !!host && !!targetBase && baseDomain(host) === targetBase && !hasPasswordField(page.html);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * An Atypon platform's file links to the paper (`/doi/<kind>/<doi>`), in page
 * order, as the files' own links (`?download=true`); a reader is swapped for `pdf`.
 */
function atyponLinks(page: SitePage, kinds: string): string[] {
    if (!page.doi) return [];
    // The DOI in the link's own path, not in a query or fragment that names another link.
    const pattern = new RegExp(`href\\s*=\\s*["']([^"'?#]*/doi/(${kinds})/${escapeRegExp(page.doi)})(?:[?#][^"']*)?["']`, 'gi');
    const links: string[] = [];
    for (const match of page.html.matchAll(pattern)) {
        try {
            const kind = match[2].toLowerCase() === 'pdfdirect' ? 'pdfdirect' : 'pdf';
            const url = new URL(match[1].replace(/\/doi\/[a-z]+\//i, `/doi/${kind}/`), page.url);
            url.search = '?download=true';
            links.push(url.href);
        } catch { /* not a link */ }
    }
    return links;
}

/** Most PDF links one attempt tries. */
const MAX_PDF_LINKS = 3;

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
 * not the file), `citation_pdf_url`, the Atypon file links to the paper's
 * DOI, then its Atypon reader (SAGE's only link). A proxied page uses the
 * rules of the publisher it stands for (`gateway`), and its links stay on
 * the proxy.
 */
export function libraryPdfLinks(page: SitePage, gateway: LibraryGateway): string[] {
    const publisher = gateway.publisherHost(hostOf(page.url));
    const links = [
        pdfRecoverySite(publisher)?.pdfLink?.(page),
        citationPdfUrl(page),
        ...atyponLinks(page, 'pdf|pdfdirect|epdf'),
        ...atyponLinks(page, 'reader'),
    ].filter((link): link is string => !!link).map((link) => throughProxy(link, page.url, publisher));
    return [...new Set(links)].slice(0, MAX_PDF_LINKS);
}

/**
 * Whether the page asks the user to confirm sharing their sign-in with the
 * publisher, as Atypon sites do once per publisher, at whichever address
 * (`/action/authenticateSharedSP`, `/action/saml2post`): its consent form.
 */
export function isConsentPage(html: string): boolean {
    return /\bsaml__consent__form\b/.test(html);
}
