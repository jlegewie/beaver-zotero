/**
 * University sign-in (SAML): publishers' "direct links", which start the
 * publisher's institutional sign-in at a given identity provider (IdP) and
 * return to the article. Unlike an OpenAthens or EZproxy link, there is no
 * prefix that wraps any article: each publisher has its own form, so a paper
 * at a publisher without one has no link through the university.
 *
 * `entityId` is the IdP's SAML entityID, from federation metadata. A direct
 * link names it, so keep these links out of logs.
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

/** A paper's direct link: where to start, and which publisher's sign-in it is. */
export interface SamlDirectLink {
    url: string;
    /** The publisher, for per-publisher memory (`SAML_PUBLISHERS` key). */
    site: string;
    /** Where to go once the sign-in returned to the publisher's homepage, for a publisher that only returns there. */
    next?: string;
    /** The paper's page at the publisher, for a publisher whose own session is already signed in. */
    article: string;
}

interface Publisher {
    /** For the user. */
    name: string;
    /** Domains (with their subdomains) of every host the publisher's sign-in and article pages use. */
    bases: readonly string[];
    /** Exact off-site hosts that deliver this publisher's PDFs after the article loads. */
    pdfHosts?: readonly string[];
    /** Whether a DOI's registered target on `host` is the publisher's article page. */
    articleHost(host: string): boolean;
    /** The article's address from the DOI alone, by DOI prefix, where it is predictable. */
    fromDoi?: Readonly<Record<string, (doi: string) => string>>;
    /** The direct link to `article` (the paper's page on the publisher's site) through `idp`. */
    link(idp: string, article: URL): Omit<SamlDirectLink, 'site' | 'article'>;
}

const enc = encodeURIComponent;
const path = (article: URL) => `${article.pathname}${article.search}`;
/** One host, with or without `www.`. */
const site = (host: string) => (candidate: string) => candidate === host || candidate === `www.${host}`;
/** `/doi/<doi>` under `origin`. */
const doiPath = (origin: string, kind = '') => (doi: string) => `${origin}/doi/${kind}${doi}`;

/** Atypon's single sign-on start on the publisher's own site. */
function atypon(
    name: string,
    host: string,
    target: 'path' | 'full',
    fromDoi: Record<string, (doi: string) => string>,
    articleHost: (host: string) => boolean = site(host),
    domain = host.split('.').slice(-2).join('.'),
): Publisher {
    return {
        name,
        // Atypon's own account service (`<publisher>.scienceconnect.io`) sits between some sites' sign-on start and the IdP.
        bases: [domain, 'atypon.com', 'scienceconnect.io'],
        articleHost,
        fromDoi,
        link: (idp, article) => ({
            url: `https://${article.host}/action/ssostart?idp=${enc(idp)}&redirectUri=${enc(target === 'full' ? article.href : path(article))}`,
        }),
    };
}

const WILEY = doiPath('https://onlinelibrary.wiley.com');

/**
 * The publishers Beaver has a direct link for, by id.
 */
export const SAML_PUBLISHERS: Readonly<Record<string, Publisher>> = {
    elsevier: {
        name: 'Elsevier',
        bases: ['elsevier.com', 'sciencedirect.com'],
        pdfHosts: ['pdf.sciencedirectassets.com'],
        articleHost: site('sciencedirect.com'),
        // A ScienceDirect page: a doi.org target loses the sign-in.
        link: (idp, article) => ({
            url: `https://auth.elsevier.com/ShibAuth/institutionLogin?entityID=${enc(idp)}&appReturnURL=${enc(article.href)}`,
        }),
    },
    // Society journals on Wiley Online Library have their own subdomains.
    wiley: atypon('Wiley', 'onlinelibrary.wiley.com', 'path', { '10.1111': WILEY, '10.1002': WILEY }, (host) => host.endsWith('onlinelibrary.wiley.com')),
    tandf: atypon('Taylor & Francis', 'tandfonline.com', 'path', { '10.1080': doiPath('https://www.tandfonline.com', 'full/') }),
    sage: atypon('SAGE', 'journals.sagepub.com', 'full', { '10.1177': doiPath('https://journals.sagepub.com') }),
    informs: atypon('INFORMS', 'pubsonline.informs.org', 'path', { '10.1287': doiPath('https://pubsonline.informs.org') }),
    science: atypon('Science', 'science.org', 'path', { '10.1126': doiPath('https://www.science.org') }),
    // On a university's own domain: only the press's host is the publisher's, never the university's sign-in.
    uchicago: atypon(
        'University of Chicago Press', 'journals.uchicago.edu', 'path', { '10.1086': doiPath('https://www.journals.uchicago.edu') },
        undefined, 'journals.uchicago.edu',
    ),
    acs: atypon('ACS', 'pubs.acs.org', 'full', { '10.1021': doiPath('https://pubs.acs.org') }),
    springer: {
        name: 'Springer Nature',
        bases: ['springer.com', 'springernature.com', 'nature.com'],
        articleHost: (host) => host === 'link.springer.com' || site('nature.com')(host),
        fromDoi: {
            '10.1007': (doi) => `https://link.springer.com/${doi}`,
            '10.1038': (doi) => `https://www.nature.com/articles/${doi.slice(doi.indexOf('/') + 1)}`,
        },
        link: (idp, article) => ({ url: `https://fsso.springer.com/saml/login?idp=${enc(idp)}&targetUrl=${enc(article.href)}` }),
    },
    oup: {
        name: 'Oxford University Press',
        bases: ['oup.com', 'sams-sigma.com'],
        pdfHosts: ['watermark.silverchair.com'],
        articleHost: site('academic.oup.com'),
        link: (idp, article) => {
            const back = `https://oup-sp.sams-sigma.com/shib?dest=${enc(`https://academic.oup.com/SHIBBOLETH?dest=${enc(path(article))}`)}`;
            return { url: `https://oup-sp.sams-sigma.com/Shibboleth.sso/Login?entityID=${enc(idp)}&target=${enc(back)}` };
        },
    },
    jstor: {
        name: 'JSTOR',
        bases: ['jstor.org'],
        articleHost: site('jstor.org'),
        link: (idp, article) => ({
            url: `https://shibbolethsp.jstor.org/start?entityID=${enc(idp)}&site=jstor&dest=${enc(article.pathname)}`,
        }),
    },
    ieee: {
        name: 'IEEE',
        bases: ['ieee.org'],
        articleHost: site('ieeexplore.ieee.org'),
        link: (idp, article) => ({ url: `https://ieeexplore.ieee.org/servlet/wayf.jsp?entityId=${enc(idp)}&url=${enc(article.href)}` }),
    },
    cambridge: {
        name: 'Cambridge University Press',
        bases: ['cambridge.org'],
        articleHost: site('cambridge.org'),
        // Its sign-in returns to the homepage only: the article is loaded after it.
        link: (idp, article) => ({
            url: `https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=${enc(idp)}&target=${
                enc('https://shibboleth.cambridge.org/CJOShibb2/index?app=https://www.cambridge.org/core/shibboleth')}`,
            next: article.href,
        }),
    },
};

/** Every domain of the publishers' sign-in and article pages (subdomains included), and doi.org. */
export const SAML_PUBLISHER_BASES: ReadonlySet<string> = new Set([
    'doi.org',
    ...Object.values(SAML_PUBLISHERS).flatMap((publisher) => publisher.bases),
]);

/**
 * The full article address for a ScienceDirect page or Elsevier PII link. The resolver
 * sends a reader on to a journal's own site (cell.com, thelancet.com), where
 * a library's ScienceDirect licence often doesn't reach; ScienceDirect holds
 * every Elsevier article.
 */
export function scienceDirectArticle(target: string | null | undefined): string | null {
    const pii = target && /^https?:\/\/(?:linkinghub\.elsevier\.com\/retrieve|(?:www\.)?sciencedirect\.com\/science\/article(?:\/abs)?)\/pii\/([A-Z0-9]+)\/?(?:[?#]|$)/i.exec(target)?.[1];
    return pii ? `https://www.sciencedirect.com/science/article/pii/${pii.toUpperCase()}` : null;
}

/** Hosts that only forward a DOI to the publisher's site: the DOI says where. */
const DOI_FORWARDERS = new Set(['doi.wiley.com']);

/** The paper's page at its publisher, and the publisher's id: from the DOI's registered target, else its prefix. */
function publisherArticle(doi: string, target: string | null | undefined): { site: string; article: URL } | null {
    let url: URL | null = null;
    try {
        url = target ? new URL(scienceDirectArticle(target) ?? target) : null;
    } catch {
        url = null;
    }
    const entries = Object.entries(SAML_PUBLISHERS);
    if (url && /^https?:$/.test(url.protocol) && !DOI_FORWARDERS.has(url.hostname.toLowerCase())) {
        url.protocol = 'https:';
        url.hash = '';
        const host = url.hostname.toLowerCase();
        const found = entries.find(([, publisher]) => publisher.articleHost(host));
        return found ? { site: found[0], article: url } : null;
    }
    // Without a target, only where the DOI alone gives the article's address.
    const prefix = doi.split('/', 1)[0];
    if (!doi.slice(prefix.length + 1)) return null;
    for (const [id, publisher] of entries) {
        const address = publisher.fromDoi?.[prefix];
        if (address) return { site: id, article: new URL(address(doi)) };
    }
    return null;
}

/** The paper's direct link through the IdP `entityId`; null when Beaver has none for its publisher. */
export function samlDirectLink(entityId: string, doi: string, target?: string | null): SamlDirectLink | null {
    const found = publisherArticle(doi, target);
    if (!found) return null;
    return { ...SAML_PUBLISHERS[found.site].link(entityId, found.article), site: found.site, article: found.article.href };
}

/** The publishers' names, for the user: the ones whose papers Beaver users add most first. */
export function samlPublisherNames(): string[] {
    const first = ['elsevier', 'springer', 'wiley', 'tandf', 'oup', 'sage'];
    const ids = [...first, ...Object.keys(SAML_PUBLISHERS).filter((id) => !first.includes(id))];
    return ids.map((id) => SAML_PUBLISHERS[id].name);
}
