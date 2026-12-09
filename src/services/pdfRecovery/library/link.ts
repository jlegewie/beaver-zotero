/**
 * The user's library link: OpenAthens's redirector, or an EZproxy server's
 * login link. Either signs the user in through their institution and
 * forwards them to the article.
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

/** The library's id in a recovery job (`siteHost`), beside the sites' hosts. */
export const LIBRARY_TARGET_ID = 'library';

export type LibraryLinkKind = 'openathens' | 'ezproxy';

/** The sign-in services by name, for the user. */
export const LIBRARY_SERVICE_NAMES: Record<LibraryLinkKind, string> = { openathens: 'OpenAthens', ezproxy: 'EZproxy' };

/** A library link that was understood, or why it was not. */
export type ParsedLibraryLink =
    | {
        ok: true;
        kind: LibraryLinkKind;
        /** The link's prefix, to which an encoded article link is appended. */
        prefix: string;
        /** A name for the library, from the link (`library.harvard.edu` → "Harvard Library"). */
        name: string;
    }
    | { ok: false; reason: 'empty' | 'invalid' };

const REDIRECTOR = /^https?:\/\/go\.openathens\.net\/redirector\/([a-z0-9][a-z0-9.-]*[a-z0-9])\/?(?:[?#]|$)/i;
const DOMAIN = /^(?=.{4,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** A bare host that names a proxy, when no login path was given. */
const PROXY_HOST = /(^|[.-])(ezproxy|ezp|proxy|libproxy)\d*([.-]|$)|\.idm\.oclc\.org$/;
/** OCLC's hosted EZproxy: the institution's label comes before this. */
const OCLC_HOSTED = /\.idm\.oclc\.org$/;

/** Parts of an organisation's domain that don't name it. */
const GENERIC_LABELS = new Set([
    'www', 'library', 'libraries', 'lib', 'libguides', 'login', 'proxy', 'ezproxy', 'ezp', 'libproxy', 'idp', 'sso',
    'edu', 'ac', 'com', 'org', 'net', 'gov', 'co', 'uni',
]);

/** A library name from the organisation domain in its link: `library.harvard.edu` → "Harvard Library". */
export function libraryNameFromDomain(domain: string): string {
    // An OCLC-hosted proxy is named after its first labels: `ucl.idm.oclc.org` → "UCL Library".
    const labels = domain.toLowerCase().replace(OCLC_HOSTED, '.org').split('.').filter(Boolean);
    // The last label is the country or top-level domain.
    const named = labels.slice(0, -1).filter((label) => !GENERIC_LABELS.has(label) && !/^ezproxy\d*$/.test(label));
    const word = named[named.length - 1] ?? labels[0] ?? '';
    if (!word) return 'Library';
    const title = word.length <= 4 ? word.toUpperCase() : word[0].toUpperCase() + word.slice(1);
    return `${title} Library`;
}

/**
 * An EZproxy login link cut to its prefix, `<scheme>://<host>[:port]/login?url=`
 * (or `qurl=`), as the lookup's backend returns it: a login link with or
 * without its article link, a `$@` template, or a bare proxy host.
 */
function ezproxyPrefix(input: string): string | null {
    let text = input.replace(/^[<"']+|[>"']+$/g, '').replace(/\$@|\{url\}|<url>/g, '');
    if (!text.includes('://')) text = `https://${text}`;
    let url: URL;
    try {
        url = new URL(text);
    } catch {
        return null;
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return null;
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (!DOMAIN.test(host) || host.endsWith('openathens.net')) return null;
    // `URL` drops a scheme's default port.
    const origin = `${url.protocol}//${host}${url.port ? `:${url.port}` : ''}`;
    const path = url.pathname.replace(/\/+$/, '').toLowerCase();
    if (path === '/login') {
        const params = [...url.searchParams.keys()].map((key) => key.toLowerCase());
        const param = params.find((key) => key === 'url' || key === 'qurl');
        if (!param && url.search) return null;
        return `${origin}/login?${param ?? 'url'}=`;
    }
    if (!path && !url.search && PROXY_HOST.test(host)) return `${origin}/login?url=`;
    return null;
}

/**
 * Read a library link the user pasted: an OpenAthens redirector prefix
 * (`https://go.openathens.net/redirector/<org>?url=`), an EZproxy login link
 * (`https://ezproxy.lib.example.edu/login?url=`), or any whole link in either
 * form, which is cut down to the prefix.
 */
export function parseLibraryLink(input: string): ParsedLibraryLink {
    const text = input.trim();
    if (!text) return { ok: false, reason: 'empty' };
    const match = REDIRECTOR.exec(text);
    if (match) {
        const domain = match[1].toLowerCase();
        return { ok: true, kind: 'openathens', prefix: `https://go.openathens.net/redirector/${domain}?url=`, name: libraryNameFromDomain(domain) };
    }
    const prefix = ezproxyPrefix(text);
    if (prefix) return { ok: true, kind: 'ezproxy', prefix, name: libraryNameFromDomain(new URL(prefix).hostname) };
    return { ok: false, reason: 'invalid' };
}

/** What kind of link a saved prefix is. */
export function libraryLinkKind(prefix: string): LibraryLinkKind {
    return REDIRECTOR.test(prefix) ? 'openathens' : 'ezproxy';
}

/**
 * Where a link's sign-in takes place, to show the user: an OpenAthens
 * link's organisation (`harvard.edu`), an EZproxy server's host and port
 * (`ezproxy.lib.example.edu`).
 */
export function libraryLinkPlace(prefix: string): string {
    const domain = REDIRECTOR.exec(prefix)?.[1];
    if (domain) return domain.toLowerCase();
    try {
        return new URL(prefix).host;
    } catch {
        return prefix;
    }
}

/**
 * Elsevier's article on ScienceDirect, for a DOI registered to Elsevier's
 * link resolver (`linkinghub.elsevier.com/retrieve/pii/<PII>`). The resolver
 * sends a reader on to a journal's own site (cell.com, thelancet.com), where
 * a library's ScienceDirect licence often doesn't reach; ScienceDirect holds
 * every Elsevier article.
 */
export function scienceDirectArticle(target: string | null | undefined): string | null {
    const pii = target && /^https?:\/\/linkinghub\.elsevier\.com\/retrieve\/pii\/([A-Z0-9]+)\/?$/i.exec(target)?.[1];
    return pii ? `https://www.sciencedirect.com/science/article/pii/${pii.toUpperCase()}` : null;
}

/**
 * The paper's link through the library. OpenAthens takes the DOI link. An
 * EZproxy server is given the DOI's registered target (`target`) when it is
 * known: it proxies only the sites its library configured, and doi.org is
 * often not one of them. Either is given ScienceDirect's page for an
 * Elsevier article (`scienceDirectArticle`).
 *
 * EZproxy's `url=` takes the address as is, to the end of the link: a server
 * may not decode an encoded one, and then shows its menu instead of the
 * article. `qurl=` and the OpenAthens redirector take it encoded.
 */
export function libraryArticleLink(prefix: string, doi: string, target?: string | null): string {
    const ezproxy = libraryLinkKind(prefix) === 'ezproxy';
    const article = scienceDirectArticle(target) ?? (target && ezproxy ? target : `https://doi.org/${doi}`);
    if (ezproxy && /[?&]url=$/i.test(prefix)) {
        let url: URL;
        try {
            url = new URL(article);
        } catch {
            url = new URL(`https://doi.org/${doi}`);
        }
        url.hash = '';
        return `${prefix}${url.href}`;
    }
    return `${prefix}${encodeURIComponent(article)}`;
}
