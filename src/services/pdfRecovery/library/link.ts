/**
 * The user's library link: OpenAthens's redirector, which signs the user in
 * through their institution and forwards them to the article.
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

/** The library's id in a recovery job (`siteHost`), beside the sites' hosts. */
export const LIBRARY_TARGET_ID = 'library';

/** A library link that was understood, or why it was not. */
export type ParsedLibraryLink =
    | {
        ok: true;
        /** The link's prefix, to which an encoded article link is appended. */
        prefix: string;
        /** A name for the library, from the link (`library.harvard.edu` → "Harvard Library"). */
        name: string;
    }
    | { ok: false; reason: 'empty' | 'ezproxy' | 'invalid' };

const REDIRECTOR = /^https?:\/\/go\.openathens\.net\/redirector\/([a-z0-9][a-z0-9.-]*[a-z0-9])\/?(?:[?#]|$)/i;

/** Parts of an organisation's domain that don't name it. */
const GENERIC_LABELS = new Set([
    'www', 'library', 'libraries', 'lib', 'libguides', 'login', 'proxy', 'ezproxy', 'idp', 'sso',
    'edu', 'ac', 'com', 'org', 'net', 'gov', 'co', 'uni',
]);

/** A library name from the organisation domain in its link: `library.harvard.edu` → "Harvard Library". */
export function libraryNameFromDomain(domain: string): string {
    const labels = domain.toLowerCase().split('.').filter(Boolean);
    // The last label is the country or top-level domain.
    const named = labels.slice(0, -1).filter((label) => !GENERIC_LABELS.has(label));
    const word = named[named.length - 1] ?? labels[0] ?? '';
    if (!word) return 'Library';
    const title = word.length <= 4 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1);
    return `${title} Library`;
}

/**
 * Read a library link the user pasted: an OpenAthens redirector prefix
 * (`https://go.openathens.net/redirector/<org>?url=`), or any whole link in
 * that form, which is cut down to the prefix.
 */
export function parseLibraryLink(input: string): ParsedLibraryLink {
    const text = input.trim();
    if (!text) return { ok: false, reason: 'empty' };
    const match = REDIRECTOR.exec(text);
    if (match) {
        const domain = match[1].toLowerCase();
        return { ok: true, prefix: `https://go.openathens.net/redirector/${domain}?url=`, name: libraryNameFromDomain(domain) };
    }
    if (/ezproxy|\/login\?(?:q?url)=|[?&]qurl=/i.test(text)) return { ok: false, reason: 'ezproxy' };
    return { ok: false, reason: 'invalid' };
}

/** The article link through the library for a DOI. */
export function libraryArticleLink(prefix: string, doi: string): string {
    return `${prefix}${encodeURIComponent(`https://doi.org/${doi}`)}`;
}
