/**
 * The user's library link: OpenAthens's redirector, or an EZproxy server's
 * login link. Either signs the user in through their institution and
 * forwards them to the article. Or the university's own sign-in (SAML),
 * which has no such link: each publisher's direct link names the university's
 * identity provider (`saml.ts`).
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

import { samlDirectLink, scienceDirectArticle } from './saml';

export { scienceDirectArticle };

/** The library's id in a recovery job (`siteHost`), beside the sites' hosts. */
export const LIBRARY_TARGET_ID = 'library';

export type LibraryLinkKind = 'openathens' | 'ezproxy' | 'saml';

/** The kinds of library link Beaver can sign in with. */
export const LIBRARY_LINK_KINDS: ReadonlySet<string> = new Set<LibraryLinkKind>(['openathens', 'ezproxy', 'saml']);

/** The account stores a printable display name, never a link. */
export function libraryName(input: string): string | null {
    const name = input.trim().replace(/[^\S ]/gu, ' ');
    return name && [...name].length <= 200 && !name.includes('://') && !/\p{C}/u.test(name) ? name : null;
}

/** Only a provider identifier can sync, never sign-in parameters or a session. */
export function canSyncLink(prefix: string): boolean {
    if ([...prefix].length > 4096) return false;
    const provider = parseSamlLink(prefix);
    return !provider || !/[@?#;=\\|\p{C}]/u.test(provider.entityId);
}

/** A university sign-in as saved: its identity provider's entityID and the hosts its sign-in starts on. */
export interface SamlIdentityProvider {
    entityId: string;
    ssoHosts: string[];
}

const SAML_LINK = /^saml:([a-z0-9.,-]+)\|(\S{1,1024})$/i;
const HOST = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * A university sign-in in the form the library's link is saved in,
 * `saml:<sso host>,<sso host>|<entityID>`, so it is saved, connected and
 * compared like a link. Null when it can't be one.
 */
export function samlLink(idp: SamlIdentityProvider): string | null {
    const hosts = [...new Set(idp.ssoHosts.map((host) => host.trim().toLowerCase()))].filter((host) => HOST.test(host));
    const entityId = idp.entityId.trim();
    if (!hosts.length || !entityId || /\s/.test(entityId) || entityId.length > 1024) return null;
    return `saml:${hosts.join(',')}|${entityId}`;
}

/** The identity provider a saved university sign-in names; null for any other link. */
export function parseSamlLink(link: string): SamlIdentityProvider | null {
    const match = SAML_LINK.exec(link.trim());
    if (!match) return null;
    const ssoHosts = match[1].toLowerCase().split(',').filter((host) => HOST.test(host));
    return ssoHosts.length ? { entityId: match[2], ssoHosts } : null;
}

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
    if (url.port === '0' || !DOMAIN.test(host) || host.endsWith('openathens.net')) return null;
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

/**
 * A saved library link: one the user could paste, or a university sign-in
 * (which is never pasted, only connected from a lookup).
 */
export function parseSavedLink(saved: string): ParsedLibraryLink {
    const idp = parseSamlLink(saved);
    if (idp) return { ok: true, kind: 'saml', prefix: samlLink(idp)!, name: 'Your university' };
    return parseLibraryLink(saved);
}

/** What kind of link a saved prefix is. */
export function libraryLinkKind(prefix: string): LibraryLinkKind {
    return REDIRECTOR.test(prefix) ? 'openathens' : parseSamlLink(prefix) ? 'saml' : 'ezproxy';
}

/**
 * Where a link's sign-in takes place, to show the user: an OpenAthens
 * link's organisation (`harvard.edu`), an EZproxy server's host and port
 * (`ezproxy.lib.example.edu`), a university sign-in's first host.
 */
export function libraryLinkPlace(prefix: string): string {
    const domain = REDIRECTOR.exec(prefix)?.[1];
    if (domain) return domain.toLowerCase();
    const idp = parseSamlLink(prefix);
    if (idp) return idp.ssoHosts[0];
    try {
        return new URL(prefix).host;
    } catch {
        return prefix;
    }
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

/**
 * A paper's link through the library, and for a university sign-in the
 * publisher whose sign-in it starts (`site`) and where to go once it returned
 * (`next`). Null when the library has no link for the paper: a university
 * sign-in at a publisher without a direct link.
 */
export function libraryPaperLink(
    prefix: string,
    doi: string,
    target?: string | null,
): { url: string; site: string | null; next?: string; article?: string } | null {
    const idp = parseSamlLink(prefix);
    if (idp) return samlDirectLink(idp.entityId, doi, target);
    return { url: libraryArticleLink(prefix, doi, target), site: null };
}
