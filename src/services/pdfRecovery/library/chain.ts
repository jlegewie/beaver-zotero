/**
 * Where a page sits in a library sign-in's redirect chain.
 *
 * An article loaded through the library's link passes through up to four
 * phases, read from the order of the chain's top-level documents rather than
 * from lists of sign-in hosts or from page content:
 *
 * 1. `before`: for OpenAthens, the redirector, doi.org, and the publisher's
 *    hosts that send the user to OpenAthens (the attempt's sender hosts).
 * 2. `service`: the library's sign-in service: `login.openathens.net`, or the
 *    EZproxy server's own hosts handing the user on.
 * 3. `idp`: the university's sign-in, two-factor pages (Duo, Microsoft, Okta).
 *    For OpenAthens, the first host after it that is not OpenAthens, not a
 *    sender host and not on a sender host's base domain. For EZproxy, its own
 *    sign-in page (a page its server renders for a browser without a
 *    session), or any host outside the proxy before it hands over.
 * 4. `returned`: the publisher's pages after the service: for OpenAthens, a
 *    sender host, a host on a sender host's base domain, or a host of its
 *    managed proxy; for EZproxy, a publisher's page served on a proxied host.
 *    The service hands back only once the identity provider is done.
 *
 * A university sign-in (SAML) has no service between the publisher and the
 * university: the publisher's direct link goes straight to the identity
 * provider. Its chain goes `before` → `idp` → `returned` (`samlGateway`).
 * Its sign-in can also turn the publisher away (`refusedSignIn`).
 *
 * The service is the library link's `LibraryGateway`, which also maps a
 * proxied host back to the publisher's.
 *
 * Esbuild- and webpack-safe: plain functions, no Zotero.
 */

import { parseSamlLink, type LibraryLinkKind } from './link';
import { SAML_PUBLISHER_BASES, SAML_PUBLISHERS } from './saml';

export type ChainPhase = 'before' | 'service' | 'idp' | 'returned';

/** OpenAthens's sign-in service. A page that settles there is its sign-in or organisation chooser. */
export const OPENATHENS_SIGN_IN_HOST = 'login.openathens.net';
const OPENATHENS_REDIRECTOR_HOST = 'go.openathens.net';

/** Second-level labels under which a country domain registers names (`ac.uk`, `com.au`). */
const SECOND_LEVEL = new Set(['ac', 'co', 'com', 'edu', 'gov', 'net', 'org', 'or', 'ne', 'go', 'gc', 'nhs']);

/**
 * The registrable domain of a host (`sp.publisher.co.uk` → `publisher.co.uk`),
 * from Firefox's public suffix list when it is there, else by rule.
 */
export function baseDomain(host: string): string {
    const lower = host.toLowerCase();
    try {
        const etld = (globalThis as any).Services?.eTLD;
        if (etld) return etld.getBaseDomainFromHost(lower);
    } catch { /* an IP address or a bare name */ }
    return fallbackDomain(lower);
}

function fallbackDomain(lower: string): string {
    const labels = lower.split('.');
    if (labels.length <= 2) return lower;
    const tld = labels[labels.length - 1];
    const sld = labels[labels.length - 2];
    const keep = tld.length === 2 && SECOND_LEVEL.has(sld) ? 3 : 2;
    return labels.slice(-keep).join('.');
}

/** Share only a registrable domain that the public suffix list and the portable rule agree on. */
export function publicBaseDomain(host: string): string | undefined {
    if (!readsAsHost(host)) return;
    const domain = baseDomain(host);
    // Prefix a label so bare compound suffixes like co.uk fail the check too.
    return domain === fallbackDomain('www.' + host) ? domain : undefined;
}

/** Lowercase host of `url`, or null. */
export function hostOf(url: string): string | null {
    try {
        return new URL(url).hostname.toLowerCase() || null;
    } catch {
        return null;
    }
}

const isUnder = (host: string, domain: string) => host === domain || host.endsWith(`.${domain}`);

/** Any OpenAthens host. */
export function isOpenAthensHost(host: string): boolean {
    return isUnder(host, 'openathens.net');
}

/**
 * A host of OpenAthens's managed proxy, which serves a publisher's article
 * from its own host: one under `proxy.openathens.net`, or a strict subdomain
 * of `go.openathens.net`. Never the redirector itself.
 */
export function isProxyHost(host: string): boolean {
    return host.endsWith('.proxy.openathens.net') || host.endsWith('.go.openathens.net');
}

/**
 * The host a proxy writes into one label of its own hosts, with `-` for `.`
 * and `--` for `-` (`www-sage--pub-com` → `www.sage-pub.com`), as OpenAthens's
 * managed proxy and EZproxy (`HttpsHyphens`) do. Null when the label does not
 * read as a host.
 */
function unwrapLabel(label: string): string | null {
    const unwrapped = label.split('--').map((part) => part.replace(/-/g, '.')).join('-');
    return readsAsHost(unwrapped) ? unwrapped : null;
}

/**
 * Whether `host` reads as a site's host: dotted labels ending in a known
 * public suffix (`www.nature.com`, not `sso.login`), from Firefox's public
 * suffix list when it is there.
 */
function readsAsHost(host: string): boolean {
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return false;
    try {
        const etld = (globalThis as any).Services?.eTLD;
        if (etld?.hasKnownPublicSuffixFromHost) return etld.hasKnownPublicSuffixFromHost(host);
    } catch { /* not a host the list reads */ }
    const tld = host.slice(host.lastIndexOf('.') + 1);
    return /^[a-z]{2}$/.test(tld) || COMMON_TLDS.has(tld);
}

/** Generic top-level domains, for reading a host without the public suffix list. */
const COMMON_TLDS = new Set(['com', 'org', 'net', 'edu', 'gov', 'mil', 'int', 'info', 'io', 'biz', 'science', 'online', 'academy', 'press']);

/**
 * The publisher's host an OpenAthens proxy host stands for, where it can be
 * read off its first label (`www-nature-com.proxy.openathens.net` →
 * `www.nature.com`). Null when it is not a proxy host or the label does not
 * read as a host.
 */
export function unwrapProxyHost(host: string): string | null {
    return isProxyHost(host) ? unwrapLabel(host.split('.')[0]) : null;
}

/**
 * Two-factor and identity hosts whose pages never load in the background,
 * wherever they show up in a chain: loading one can send the user a push.
 */
export function isTwoFactorHost(host: string): boolean {
    return isUnder(host, 'duosecurity.com') || host === 'login.microsoftonline.com' || isUnder(host, 'okta.com');
}

/**
 * The library's sign-in service as a redirect chain meets it, read from the
 * library link: which hosts are the service's own, which serve publishers'
 * pages through it, and which publisher such a host stands for.
 */
export interface LibraryGateway {
    kind: LibraryLinkKind;
    /** The service's own host: OpenAthens's sign-in, or one of the EZproxy server's own names. */
    isServiceHost(host: string): boolean;
    /** A host that serves a publisher's pages through the library: a proxied host. */
    isProxiedHost(host: string): boolean;
    /**
     * The publisher's host behind `host`: itself, a proxied host unwrapped, or
     * null for the service's own hosts and a proxied host that can't be read.
     */
    publisherHost(host: string | null): string | null;
    /** University sign-in only: whether `host` is on a publisher's side of the sign-in. */
    isPublisherSide?(host: string): boolean;
}

/**
 * Keep the institution and proxy spelling when comparing two publisher hosts.
 * EZproxy can write the host out in full. Otherwise a single label encodes it.
 */
export function publisherRoute(gateway: LibraryGateway, host: string): { publisher: string; proxy: string } | null {
    const publisher = gateway.publisherHost(host);
    if (!publisher) return null;
    if (!gateway.isProxiedHost(host)) return { publisher, proxy: '' };
    const proxy = host.startsWith(publisher + '.')
        ? 'dotted' + host.slice(publisher.length)
        : 'encoded' + host.slice(host.indexOf('.'));
    return { publisher, proxy };
}

/** OpenAthens: its sign-in service, and the hosts of its managed proxy. */
export const OPENATHENS_GATEWAY: LibraryGateway = {
    kind: 'openathens',
    isServiceHost: (host) => host === OPENATHENS_SIGN_IN_HOST,
    isProxiedHost: isProxyHost,
    publisherHost(host) {
        if (!host) return null;
        if (isProxyHost(host)) return unwrapProxyHost(host);
        return isOpenAthensHost(host) ? null : host;
    },
};

/**
 * An EZproxy server, from its login link's host (`ezproxy.lib.example.edu`).
 *
 * The server answers under a few names of its own: the link's host, the same
 * without a leading `login.` or `www.`, and `login.` before either (many send
 * `/login` on to `login.<proxy>`). A host under one of those names serves a
 * publisher's pages when what comes before the name reads as the publisher's
 * host: `www-wiley-com.ezproxy.lib.example.edu` for `www.wiley.com`, or
 * `www.wiley.com.ezproxy.lib.example.edu` in the older dotted form. Any other
 * host under it (a sign-in service the institution runs there) is not the
 * proxy's. A server that proxies by port serves publishers on its own name,
 * so their host can't be read off the page.
 *
 * The root drops `www.` only when what is left is more than an institution's
 * registered domain: there, every host of the institution, its sign-in
 * included, would read as proxied.
 */
export function ezproxyGateway(linkHost: string): LibraryGateway {
    const host = linkHost.toLowerCase();
    const bare = host.replace(/^login\./, '');
    const withoutWww = bare.replace(/^www\./, '');
    const root = withoutWww !== bare && withoutWww !== baseDomain(withoutWww) ? withoutWww : bare;
    const own = new Set([host, bare, root].flatMap((name) => [name, `login.${name}`]));
    // Longest first: `www-nature-com.www.remote.uwosh.edu` is under `www.remote.uwosh.edu`.
    const names = [...own].sort((a, b) => b.length - a.length);
    /** The publisher's host a proxied host stands for; null for any other host. */
    const unwrap = (candidate: string): string | null => {
        const name = names.find((own) => candidate.endsWith(`.${own}`));
        if (!name) return null;
        const written = candidate.slice(0, -(name.length + 1));
        // One label carries the host with hyphens; the dotted form writes it out.
        return written.includes('.') ? (readsAsHost(written) ? written : null) : unwrapLabel(written);
    };
    return {
        kind: 'ezproxy',
        isServiceHost: (candidate) => own.has(candidate),
        isProxiedHost: (candidate) => !own.has(candidate) && unwrap(candidate) !== null,
        publisherHost(candidate) {
            if (!candidate || own.has(candidate)) return null;
            return unwrap(candidate) ?? candidate;
        },
    };
}

/**
 * A university's identity provider (SAML), from the hosts its metadata says
 * its sign-in starts on (`ssoHosts`).
 *
 * - The service's hosts are the IdP's sign-on hosts: the university's sign-in
 *   itself, so its chain phase is `idp`.
 * - A host on a publisher's side (`SAML_PUBLISHER_BASES`: the publishers Beaver
 *   has direct links for, and doi.org) is the publisher's: before the sign-in,
 *   and once it returned.
 * - Any other host before the publisher has the browser back is the
 *   university's too, wherever it is hosted (CAS, ADFS, a federation hub,
 *   Microsoft): the chain fails closed. An SSO host comes first, so an IdP on
 *   a publisher's domain (a university press's own university) is the sign-in.
 * - `publisherHost` is null off the publisher's side: no university host is reported.
 */
export function samlGateway(ssoHosts: readonly string[]): LibraryGateway {
    const sso = new Set(ssoHosts.map((host) => host.toLowerCase()));
    const publisherSide = (host: string) => !sso.has(host) && [...SAML_PUBLISHER_BASES].some((domain) => isUnder(host, domain));
    return {
        kind: 'saml',
        isServiceHost: (host) => sso.has(host),
        isProxiedHost: () => false,
        isPublisherSide: publisherSide,
        publisherHost: (host) => (host && publisherSide(host) ? host : null),
    };
}

/** The gateway of a library link: OpenAthens's redirector, an EZproxy server's login link, or a university sign-in. */
export function libraryGateway(link: string): LibraryGateway {
    const idp = parseSamlLink(link);
    if (idp) return samlGateway(idp.ssoHosts);
    const host = hostOf(link);
    return !host || host === OPENATHENS_REDIRECTOR_HOST ? OPENATHENS_GATEWAY : ezproxyGateway(host);
}

/**
 * Whether a page is OpenAthens's redirector turning the link away: its 403
 * "The redirector is not enabled for the specified customer domain", given
 * to an organisation it doesn't know or whose library hasn't enabled it.
 */
export function isRedirectorRefusal(response: { url: string; status: number; challenged?: boolean } | null): boolean {
    if (!response || response.challenged || hostOf(response.url) !== OPENATHENS_REDIRECTOR_HOST) return false;
    return response.status === 403 && new URL(response.url).pathname.startsWith('/redirector/');
}

/** The host to show the user for a page: a proxied host as the publisher's own, when it can be read. */
export function displayHost(gateway: LibraryGateway, host: string): string {
    return gateway.isProxiedHost(host) ? gateway.publisherHost(host) ?? host : host;
}

/**
 * EZproxy's session cookies: `ezproxy`, and its SameSite variants `ezproxyl`
 * and `ezproxyn`. A server can rename them; then its sign-in is read from the
 * chain's hosts alone.
 */
const EZPROXY_SESSION_COOKIE = /^ezproxy[ln]?$/i;

/** What the chain reads off a document response besides its address. */
export interface ChainResponse {
    status?: number;
    /** A bot check (`challenged`): not a step of a loop. */
    challenged?: boolean;
    /** A confirmed check reloaded its own path with a fresh query. */
    checkReload?: boolean;
    /** The names of the cookies the request sent, and of those the response set. */
    cookies?: { sent: readonly string[]; set: readonly string[] };
}

/**
 * Error statuses that don't refuse a sign-in: an authentication challenge
 * (the browser asks for the password itself), a request timeout, a rate limit
 * and a gateway that couldn't reach the server are temporary.
 */
const NOT_A_REFUSAL = new Set([401, 407, 408, 429, 502, 503, 504]);

/** Most documents a chain may load before it counts as a loop. */
const MAX_DOCUMENTS = 25;
/** How often one URL may load before the chain counts as a loop. */
const MAX_REPEATS = 3;

/** Reads one attempt's redirect chain, a document response at a time. */
export class RedirectChain {
    private senders = new Set<string>();
    private senderBases = new Set<string>();
    private seen = new Map<string, number>();
    private count = 0;
    private last: string | null = null;
    /** A SAML callback can redirect or fail before the publisher serves a page. */
    private samlPage = false;
    private pdfHosts: readonly string[] = [];
    /** The chain went through the library's sign-in service. */
    enteredService = false;
    /** An EZproxy server started a session in this chain: it set its session cookie. */
    sessionStarted = false;
    /** The latest document's phase. */
    phase: ChainPhase = 'before';
    /** The chain reached the identity provider at some point. */
    reachedIdp = false;
    /** One URL reached three times from elsewhere, or too many documents: a sign-in loop. */
    looping = false;
    /** The university's sign-in showed a page (a 2xx document): the user may be signing in. */
    private signInShown = false;
    /** The chain came back to the publisher after the university's sign-in. */
    private returned = false;
    /**
     * A university sign-in (SAML) turned the publisher away: the latest
     * document is one of its sign-on hosts' error documents, before it showed
     * any page and before the chain came back to the publisher. A bot check
     * known only by its page title can look the same: the page decides. A federation hub
     * (SURFconext, WAYF, Feide) does so for a publisher that it, or the
     * university, hasn't connected; no sign-in follows.
     */
    refusedSignIn = false;
    /**
     * The latest document, when it is a page of the EZproxy server's own for a
     * browser that has a session: the server's message about the link (a site
     * it doesn't proxy), or, for a session that ended, its sign-in form. A new
     * object for each such response.
     */
    sessionPage: { url: string } | null = null;

    /**
     * `exitBase`: the base domain of the paper's registered target. An EZproxy
     * server may send a link for a site it doesn't proxy straight on to it
     * (`RedirectSafe`): that site, or doi.org, is the link leaving the
     * library's path, not the university's sign-in.
     */
    constructor(readonly gateway: LibraryGateway = OPENATHENS_GATEWAY, private readonly exitBase: string | null = null) {}

    private isExit(host: string): boolean {
        return host === 'doi.org' || host === 'dx.doi.org' || (!!this.exitBase && baseDomain(host) === this.exitBase);
    }

    /**
     * Whether a request to `host` must not go out at all: an EZproxy server is
     * handing the browser on without a session yet, and `host` is neither the
     * proxy's nor the paper's. That is the university's sign-in, which an
     * attempt that asks nothing of the user never contacts. The proxy's hosts
     * are known from its link, so this holds before any request is sent, also
     * for a form the proxy's own page submits.
     *
     * Block a university's sign-in hosts on every request. A top-level
     * redirect can go to an unlisted sign-in host even after the article
     * loads. Only allow known off-site PDF delivery on the return trip.
     */
    blocksRequest(host: string, topLevel = false): boolean {
        if (this.gateway.kind === 'saml') {
            if (this.gateway.isServiceHost(host)) return true;
            if (!topLevel || this.gateway.isPublisherSide?.(host)) return false;
            return this.phase !== 'returned' || !this.pdfHosts.includes(host);
        }
        if (this.gateway.kind !== 'ezproxy' || this.sessionStarted) return false;
        // From the link's first request, until the proxy hands over or the link leaves it for the paper's site.
        if (this.enteredService && this.phase !== 'service' && this.phase !== 'idp') return false;
        return !this.gateway.isServiceHost(host) && !this.gateway.isProxiedHost(host) && !this.isExit(host);
    }

    /**
     * The paper's article loaded: the publisher has the browser, signed in
     * already (its own session skipped the university), so what it loads next
     * (a PDF on another host) is its own. A university sign-in only.
     */
    reachedArticle(url = this.last): void {
        if (this.gateway.kind !== 'saml' || this.phase === 'idp') return;
        this.phase = 'returned';
        this.returned = true;
        const host = url && hostOf(url);
        this.pdfHosts = Object.values(SAML_PUBLISHERS).find((publisher) => host && publisher.articleHost(host))?.pdfHosts ?? [];
    }

    /** Whether `url` loaded as a document in this chain. */
    saw(url: string): boolean {
        return this.seen.has(url) || url === this.last;
    }

    /**
     * Whether the sign-in went through: the chain came back from the service
     * to the publisher (an EZproxy server serves a proxied page only to a
     * session), or an EZproxy server started a session and the chain isn't
     * at a sign-in.
     */
    get signedIn(): boolean {
        if (this.gateway.kind === 'saml') return this.reachedIdp && this.phase === 'returned' && this.samlPage;
        return this.phase === 'returned' || (this.phase !== 'idp' && this.sessionStarted);
    }

    /**
     * Whether a page on `host` that stays put shows that the link led to the
     * article without the library's sign-in: OpenAthens never entered, or a
     * publisher kept a university sign-in's direct link on its own pages. An
     * EZproxy server's chain starts at the service, so it can't tell.
     */
    bypassedSignIn(host: string): boolean {
        if (this.gateway.kind === 'saml') return !this.enteredService && !!this.gateway.isPublisherSide?.(host);
        return this.gateway.kind === 'openathens' && !this.enteredService && !isOpenAthensHost(host);
    }

    /**
     * Record the next document response and return its phase. A bot check
     * (`challenged`) and a page loading itself again, as a check does once it
     * clears, are not steps of a loop and don't count toward one.
     */
    push(url: string, response: ChainResponse = {}): ChainPhase {
        const reload = url === this.last;
        this.last = url;
        if (!response.challenged && !response.checkReload && !reload) {
            this.count += 1;
            const repeats = (this.seen.get(url) ?? 0) + 1;
            this.seen.set(url, repeats);
            if (repeats >= MAX_REPEATS || this.count > MAX_DOCUMENTS) this.looping = true;
        }
        this.sessionPage = null;
        this.samlPage = false;
        this.refusedSignIn = false;
        const host = hostOf(url);
        if (!host) return this.phase;
        this.phase = isTwoFactorHost(host) ? 'idp'
            : this.gateway.kind === 'openathens' ? this.openAthensPhase(host)
            : this.gateway.kind === 'saml' ? this.samlPhase(host, response)
            : this.ezproxyPhase(host, response, url);
        if (this.phase === 'idp') {
            this.reachedIdp = true;
            // A university sign-in may start on a two-factor host (Microsoft, Okta): it entered the sign-in all the same.
            if (this.gateway.kind === 'saml') {
                this.enteredService = true;
                this.readSignIn(host, response);
            }
        } else if (this.phase === 'returned') this.returned = true;
        return this.phase;
    }

    private openAthensPhase(host: string): ChainPhase {
        if (host === OPENATHENS_SIGN_IN_HOST) {
            this.enteredService = true;
            return 'service';
        }
        if (!this.enteredService) {
            // OpenAthens's own hosts never make another host a return.
            if (!isOpenAthensHost(host)) {
                this.senders.add(host);
                this.senderBases.add(baseDomain(host));
            }
            return 'before';
        }
        if (isProxyHost(host) || this.senders.has(host) || this.senderBases.has(baseDomain(host))) return 'returned';
        if (isOpenAthensHost(host)) return this.phase === 'returned' ? 'returned' : 'service';
        // After the return, the publisher's pages are its own, sign-in or not.
        return this.phase === 'returned' ? 'returned' : 'idp';
    }

    /** A university sign-in's document: whether it showed a page, or turned the publisher away first. */
    private readSignIn(host: string, response: ChainResponse): void {
        const status = response.status ?? 0;
        if (response.challenged || this.signInShown || this.returned) return;
        if (status >= 200 && status < 300) this.signInShown = true;
        else if (status >= 400 && !NOT_A_REFUSAL.has(status) && this.gateway.isServiceHost(host)) this.refusedSignIn = true;
    }

    private samlPhase(host: string, response: ChainResponse): ChainPhase {
        if (this.gateway.isServiceHost(host)) {
            this.enteredService = true;
            return 'idp';
        }
        if (this.gateway.isPublisherSide?.(host)) {
            this.samlPage = response.status === 200 && !response.challenged
                && Object.values(SAML_PUBLISHERS).some((publisher) => publisher.articleHost(host));
            return this.enteredService || this.phase === 'returned' ? 'returned' : 'before';
        }
        // Once the publisher has the browser, a redirect elsewhere is on the way to its PDF (a
        // file, which the chain doesn't read); a page elsewhere may be a university's sign-in on
        // a host the saved sign-in doesn't know (one it moved to since).
        const status = response.status ?? 0;
        if (this.phase === 'returned' && status >= 300 && status < 400) return 'returned';
        this.enteredService = true;
        return 'idp';
    }

    private ezproxyPhase(host: string, response: ChainResponse, url: string): ChainPhase {
        const status = response.status ?? 0;
        const page = status >= 200 && status < 300;
        const onProxy = this.gateway.isServiceHost(host) || this.gateway.isProxiedHost(host);
        if (onProxy && response.cookies?.set.some((name) => EZPROXY_SESSION_COOKIE.test(name))) this.sessionStarted = true;
        if (this.gateway.isProxiedHost(host)) {
            this.enteredService = true;
            // Only a session gets a proxied page; without one, the host sends the browser to the sign-in.
            // A redirect after the publisher's page (to its PDF) stays with the publisher.
            return page || this.phase === 'returned' ? 'returned' : 'service';
        }
        if (this.gateway.isServiceHost(host)) {
            this.enteredService = true;
            // A page of the server's own, for a browser that has no session: its sign-in form, or the
            // form that posts the user on to the university's sign-in. With a session, it is the
            // server's message about the link (a database it doesn't proxy), or a session it ended.
            const session = this.sessionStarted || !!response.cookies?.sent.some((name) => EZPROXY_SESSION_COOKIE.test(name));
            if (page && session) this.sessionPage = { url };
            return page && !session ? 'idp' : 'service';
        }
        // Before the proxy, or once the link left it for the paper's own site: outside the library's path.
        if (this.phase === 'before') return 'before';
        // The link left the library's path for the paper's own site: not a sign-in, and not through the library.
        if (this.phase !== 'returned' && !this.sessionStarted && this.isExit(host)) return 'before';
        // Once the server handed over, a page elsewhere is the publisher's own.
        if (this.phase === 'returned' || this.sessionStarted) return 'returned';
        return 'idp';
    }
}
