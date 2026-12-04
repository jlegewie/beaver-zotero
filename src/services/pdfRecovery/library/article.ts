/**
 * Reading a publisher's page that the library led to: whether it is the
 * paper's article, and where its PDF is.
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

import { citationPdfUrl, pdfRecoverySite, type SitePage } from '../sites';
import { baseDomain, hostOf, publisherHost } from './chain';

/** A DOI as pages write it, compared without case or prefix. */
export function normalizeDoi(value: string): string {
    return value.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '').toLowerCase();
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
 * (`targetBase`) and has no password field.
 */
export function isArticlePage(page: SitePage, targetBase: string | null): boolean {
    const doi = page.doi ? normalizeDoi(page.doi) : null;
    if (doi && metaValues(page.html, /^(citation_doi|dc\.identifier)$/i).some((value) => normalizeDoi(value) === doi)) return true;
    // A managed-proxy page stands for its publisher's host.
    const host = publisherHost(hostOf(page.url));
    return !!host && !!targetBase && baseDomain(host) === targetBase && !hasPasswordField(page.html);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A link on the page to the paper's file on an Atypon platform
 * (`/doi/pdf|pdfdirect|epdf/<doi>`), else SAGE's reader (`/doi/reader/<doi>`),
 * as the file's own link (`/doi/pdf…/<doi>?download=true`); a reader is
 * swapped for `pdf`.
 */
function atyponPdfLink(page: SitePage): string | null {
    if (!page.doi) return null;
    const linkTo = (kinds: string) => new RegExp(`href\\s*=\\s*["']([^"']*/doi/(${kinds})/${escapeRegExp(page.doi!)})(?:[?#][^"']*)?["']`, 'i');
    const match = linkTo('pdf|pdfdirect|epdf').exec(page.html) ?? linkTo('reader').exec(page.html);
    if (!match) return null;
    try {
        const kind = match[2].toLowerCase() === 'pdfdirect' ? 'pdfdirect' : 'pdf';
        const url = new URL(match[1].replace(/\/doi\/(?:pdf|pdfdirect|epdf|reader)\//i, `/doi/${kind}/`), page.url);
        url.search = '?download=true';
        return url.href;
    } catch {
        return null;
    }
}

/**
 * The PDF link on the paper's article page: a recovery site's own rule when
 * the page is on one (Wiley's `citation_pdf_url` opens its reader, not the
 * file), else `citation_pdf_url`, else an Atypon file link.
 */
export function libraryPdfLink(page: SitePage): string | null {
    const siteLink = pdfRecoverySite(hostOf(page.url))?.pdfLink;
    return (siteLink && siteLink(page)) || citationPdfUrl(page) || atyponPdfLink(page);
}
