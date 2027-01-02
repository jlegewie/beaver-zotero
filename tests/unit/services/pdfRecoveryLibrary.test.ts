import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import {
    LIBRARY_ATTEMPT_BUDGET_MS,
    LIBRARY_PACE_MS,
    LIBRARY_FALLBACK_TEST_DOI,
    LIBRARY_FALLBACK_TEST_URL,
    LIBRARY_ELSEVIER_TEST_DOI,
    LIBRARY_ELSEVIER_TEST_URL,
    LIBRARY_TEST_DOI,
    LIBRARY_TEST_URL,
    LibraryAccess,
    type LibraryAccessDeps,
    type LibraryAttemptInput,
    type LibraryAttemptResult,
    type LibraryConfig,
    type LibraryWindow,
} from '../../../src/services/pdfRecovery/library/access';
import { asksToConfirmPdf, libraryPageType, isConsentPage, isOpenAthensAccessDenied, libraryPdfLinks, normalizeDoi } from '../../../src/services/pdfRecovery/library/article';
import {
    OPENATHENS_GATEWAY,
    RedirectChain,
    baseDomain,
    displayHost,
    ezproxyGateway,
    isProxyHost,
    isRedirectorRefusal,
    libraryGateway,
    unwrapProxyHost,
    type LibraryGateway,
} from '../../../src/services/pdfRecovery/library/chain';
import {
    libraryArticleLink,
    libraryLinkKind,
    libraryLinkPlace,
    libraryNameFromDomain,
    libraryPaperLink,
    parseLibraryLink,
    parseSamlLink,
    parseSavedLink,
    samlLink,
} from '../../../src/services/pdfRecovery/library/link';
import { samlDirectLink } from '../../../src/services/pdfRecovery/library/saml';
import { LIBRARY_DAILY_LIMIT, LIBRARY_RUN_LIMIT, type LibraryAccessSnapshot } from '../../../src/services/pdfRecovery/library/types';

const PREFIX = 'https://go.openathens.net/redirector/example.edu?url=';
const OA: LibraryGateway = OPENATHENS_GATEWAY;
const DOI = '10.1000/xyz123';

describe('library link', () => {
    it('reads a redirector link and cuts a whole article link down to its prefix', () => {
        expect(parseLibraryLink(' https://go.openathens.net/redirector/harvard.edu?url= ')).toEqual({
            ok: true, kind: 'openathens', prefix: 'https://go.openathens.net/redirector/harvard.edu?url=', name: 'Harvard Library',
        });
        const whole = parseLibraryLink('https://go.openathens.net/redirector/Example.AC.UK?url=https%3A%2F%2Fdoi.org%2F10.1%2Fx');
        expect(whole).toMatchObject({ ok: true, prefix: 'https://go.openathens.net/redirector/example.ac.uk?url=' });
        expect(parseLibraryLink('https://go.openathens.net/redirector/mit.edu')).toMatchObject({ ok: true, name: 'MIT Library' });
    });

    it('reads an EZproxy login link and cuts it down to its prefix', () => {
        expect(parseLibraryLink('https://ezproxy.example.edu/login?url=https://doi.org/10.1/x')).toEqual({
            ok: true, kind: 'ezproxy', prefix: 'https://ezproxy.example.edu/login?url=', name: 'Example Library',
        });
        expect(parseLibraryLink('https://proxy.example.edu/login?qurl=x')).toMatchObject({ ok: true, prefix: 'https://proxy.example.edu/login?qurl=' });
        // Its port, scheme and a `$@` template as the library's pages write them; a default port is dropped.
        expect(parseLibraryLink('http://ezproxy.acadiau.ca:2048/login?url=$@')).toMatchObject({ ok: true, prefix: 'http://ezproxy.acadiau.ca:2048/login?url=', name: 'Acadiau Library' });
        expect(parseLibraryLink('https://login.ezproxy.example.edu:443/Login/?url=')).toMatchObject({ prefix: 'https://login.ezproxy.example.edu/login?url=' });
        // Another parameter before the article link stays out of the prefix.
        expect(parseLibraryLink('https://holycross.idm.oclc.org/login?auth=cas&url=x')).toMatchObject({ prefix: 'https://holycross.idm.oclc.org/login?url=', name: 'Holycross Library' });
        // A bare proxy host.
        expect(parseLibraryLink('ezproxy.lib.ucl.ac.uk')).toMatchObject({ ok: true, prefix: 'https://ezproxy.lib.ucl.ac.uk/login?url=', name: 'UCL Library' });
    });

    it('refuses what is not a library link', () => {
        expect(parseLibraryLink('   ')).toEqual({ ok: false, reason: 'empty' });
        for (const link of [
            'https://example.edu/library',
            'https://go.openathens.net/redirector/',
            'https://www.example.edu/login?next=/home',
            'ftp://ezproxy.example.edu/login?url=',
            'https://user:pass@ezproxy.example.edu/login?url=',
            'https://192.168.1.1/login?url=',
            'https://x.openathens.net/login?url=',
            'https://www.example.edu',
        ]) expect(parseLibraryLink(link)).toEqual({ ok: false, reason: 'invalid' });
    });

    it('says where a link signs in, and what kind it is', () => {
        expect(libraryLinkPlace('https://go.openathens.net/redirector/harvard.edu?url=')).toBe('harvard.edu');
        expect(libraryLinkPlace('http://ezproxy.acadiau.ca:2048/login?url=')).toBe('ezproxy.acadiau.ca:2048');
        expect(libraryLinkKind('https://go.openathens.net/redirector/harvard.edu?url=')).toBe('openathens');
        expect(libraryLinkKind('https://ezproxy.example.edu/login?url=')).toBe('ezproxy');
    });

    it('names a library from its organisation domain', () => {
        expect(libraryNameFromDomain('library.harvard.edu')).toBe('Harvard Library');
        expect(libraryNameFromDomain('ox.ac.uk')).toBe('OX Library');
        expect(libraryNameFromDomain('www.manchester.ac.uk')).toBe('Manchester Library');
    });

    it('appends the encoded doi.org link to the prefix', () => {
        expect(libraryArticleLink(PREFIX, '10.1000/a?b')).toBe(`${PREFIX}https%3A%2F%2Fdoi.org%2F10.1000%2Fa%3Fb`);
        // OpenAthens always takes the DOI link.
        expect(libraryArticleLink(PREFIX, '10.1/x', 'https://www.publisher.com/x')).toBe(`${PREFIX}https%3A%2F%2Fdoi.org%2F10.1%2Fx`);
    });

    it("gives an EZproxy server the DOI's registered target when it is known", () => {
        const prefix = 'https://ezproxy.example.edu/login?qurl=';
        expect(libraryArticleLink(prefix, '10.1/x', 'https://www.publisher.com/x?a=1')).toBe(`${prefix}https%3A%2F%2Fwww.publisher.com%2Fx%3Fa%3D1`);
        expect(libraryArticleLink(prefix, '10.1/x', null)).toBe(`${prefix}https%3A%2F%2Fdoi.org%2F10.1%2Fx`);
    });

    it("sends an Elsevier article to ScienceDirect, whatever site Elsevier's resolver would choose", () => {
        const target = 'https://linkinghub.elsevier.com/retrieve/pii/S0092867426004605';
        const article = 'https://www.sciencedirect.com/science/article/pii/S0092867426004605';
        expect(libraryArticleLink(PREFIX, '10.1016/j.cell.2026.04.025', target)).toBe(`${PREFIX}${encodeURIComponent(article)}`);
        expect(libraryArticleLink('https://ezproxy.example.edu/login?url=', '10.1016/j.cell.2026.04.025', target))
            .toBe(`https://ezproxy.example.edu/login?url=${article}`);
        for (const address of [target + '?via=ihub', article.replace('/pii/', '/abs/pii/')]) {
            expect(libraryArticleLink(PREFIX, '10.1016/x', address)).toBe(PREFIX + encodeURIComponent(article));
        }
        // Any other resolver address, or none, keeps the DOI link.
        expect(libraryArticleLink(PREFIX, '10.1016/x', 'https://linkinghub.elsevier.com/retrieve/articleSelectSinglePerm?pii=S1'))
            .toBe(`${PREFIX}https%3A%2F%2Fdoi.org%2F10.1016%2Fx`);
    });

    it("gives an EZproxy server's url= the address unencoded, as its starting point links do", () => {
        const prefix = 'https://ezproxy.example.edu/login?url=';
        expect(libraryArticleLink(prefix, '10.2307/1', 'https://www.jstor.org/stable/1?origin=crossref&a=b#top'))
            .toBe(`${prefix}https://www.jstor.org/stable/1?origin=crossref&a=b`);
        expect(libraryArticleLink(prefix, '10.1/x', null)).toBe(`${prefix}https://doi.org/10.1/x`);
        // An address with spaces or non-ASCII letters goes as a browser would send it.
        expect(libraryArticleLink(prefix, '10.1/x', 'https://www.publisher.com/a b/é')).toBe(`${prefix}https://www.publisher.com/a%20b/%C3%A9`);
    });
});

describe('redirect chain', () => {
    const chainOf = (urls: string[]) => {
        const chain = new RedirectChain();
        const phases = urls.map((url) => chain.push(url));
        return { chain, phases };
    };

    it('reads a SAML sign-in that returns to the publisher', () => {
        const { chain, phases } = chainOf([
            `${PREFIX}x`,
            'https://doi.org/10.1038/x',
            'https://www.nature.com/articles/x',
            'https://idp.nature.com/authorize?client_id=1',
            'https://login.openathens.net/saml/2/sso/example.edu',
            'https://sso.example.edu/idp/profile/SAML2/Redirect/SSO',
            'https://api-1234.duosecurity.com/frame/web/v1/auth',
            'https://sso.example.edu/idp/profile/SAML2/Redirect/SSO?execution=e1s2',
            'https://login.openathens.net/saml/2/response',
            'https://idp.nature.com/saml/response',
            'https://www.nature.com/articles/x',
        ]);
        expect(phases).toEqual([
            'before', 'before', 'before', 'before', 'service', 'idp', 'idp', 'idp', 'service', 'returned', 'returned',
        ]);
        expect(chain.enteredService).toBe(true);
        expect(chain.signedIn).toBe(true);
        expect(chain.reachedIdp).toBe(true);
        expect(chain.looping).toBe(false);
    });

    it('counts the managed proxy as the return', () => {
        const { chain } = chainOf([
            `${PREFIX}x`,
            'https://login.openathens.net/auth/example.edu/o/1',
            'https://login.microsoftonline.com/common/saml2',
            'https://www-nature-com.proxy.openathens.net/articles/x',
        ]);
        expect(chain.phase).toBe('returned');
        expect(chain.reachedIdp).toBe(true);
    });

    it('stays before the sign-in when the chain never enters OpenAthens', () => {
        const { chain } = chainOf([`${PREFIX}x`, 'https://doi.org/10.1/x', 'https://www.publisher.com/doi/10.1/x']);
        expect(chain.phase).toBe('before');
        expect(chain.enteredService).toBe(false);
        expect(chain.bypassedSignIn('www.publisher.com')).toBe(true);
    });

    it('treats two-factor hosts as the identity provider even before OpenAthens', () => {
        const { chain } = chainOf([`${PREFIX}x`, 'https://example.okta.com/app/sso']);
        expect(chain.phase).toBe('idp');
    });

    it('keeps a publisher sign-in page after the return as the publisher', () => {
        const { chain } = chainOf([
            'https://www.wiley.com/x',
            'https://login.openathens.net/saml',
            'https://onlinelibrary.wiley.com/doi/10.1/x',
            'https://auth.elsevier.com/login',
        ]);
        expect(chain.phase).toBe('returned');
        expect(chain.reachedIdp).toBe(false);
    });

    it('marks a host on a sender base domain as the return', () => {
        const { chain } = chainOf(['https://www.example.co.uk/a', 'https://login.openathens.net/x', 'https://sso.example.co.uk/b']);
        expect(chain.phase).toBe('returned');
    });

    it('flags a loop when one link loads three times', () => {
        const { chain } = chainOf([
            'https://login.openathens.net/a', 'https://idp.example.edu/x', 'https://login.openathens.net/a',
            'https://idp.example.edu/x', 'https://login.openathens.net/a',
        ]);
        expect(chain.looping).toBe(true);
    });

    it('does not count a bot check reloading the article as a loop', () => {
        const chain = new RedirectChain();
        const article = 'https://onlinelibrary.wiley.com/doi/10.1/x';
        for (const url of [`${PREFIX}x`, 'https://doi.org/10.1/x']) chain.push(url);
        chain.push(article, true);
        chain.push(article, true);
        chain.push(article);
        chain.push(article);
        expect(chain.looping).toBe(false);
        chain.push('https://onlinelibrary.wiley.com/action/ssostart');
        chain.push(article);
        expect(chain.looping).toBe(false);
    });

    it('flags a loop after too many documents', () => {
        const { chain } = chainOf(Array.from({ length: 26 }, (_, n) => `https://idp.example.edu/step/${n}`));
        expect(chain.looping).toBe(true);
    });

    it('unwraps proxy hosts', () => {
        expect(isProxyHost('www-nature-com.proxy.openathens.net')).toBe(true);
        expect(isProxyHost('go.openathens.net')).toBe(false);
        expect(isProxyHost('x.go.openathens.net')).toBe(true);
        expect(unwrapProxyHost('www-nature-com.proxy.openathens.net')).toBe('www.nature.com');
        expect(unwrapProxyHost('www-sage--pub-com.proxy.openathens.net')).toBe('www.sage-pub.com');
        expect(unwrapProxyHost('abc.proxy.openathens.net')).toBeNull();
        expect(OPENATHENS_GATEWAY.publisherHost('login.openathens.net')).toBeNull();
        expect(OPENATHENS_GATEWAY.publisherHost('www-nature-com.proxy.openathens.net')).toBe('www.nature.com');
        expect(OPENATHENS_GATEWAY.publisherHost('www.nature.com')).toBe('www.nature.com');
        expect(OPENATHENS_GATEWAY.publisherHost(null)).toBeNull();
    });

    it('finds base domains without the public suffix list', () => {
        expect(baseDomain('sp.publisher.co.uk')).toBe('publisher.co.uk');
        expect(baseDomain('onlinelibrary.wiley.com')).toBe('wiley.com');
        expect(baseDomain('wiley.com')).toBe('wiley.com');
    });
});

describe('EZproxy', () => {
    it("loads a paper through an EZproxy server at the DOI's registered target", async () => {
        const ez = 'https://ezproxy.lib.example.edu/login?qurl=';
        const target = 'https://www.publisher.com/doi/10.1000/xyz123';
        const { library, attempts, setConfig } = setup({ targetUrl: (doi) => (doi === DOI ? target : null) });
        setConfig({ kind: 'ezproxy', prefix: ez, name: 'Example Library', confirmed: true });
        await library.fetch(ref('A'), fetchOptions());
        expect(attempts[0]).toMatchObject({ url: `${ez}${encodeURIComponent(target)}`, gateway: expect.objectContaining({ kind: 'ezproxy' }) });
        expect(await library.articleLink(DOI)).toBe(`${ez}${encodeURIComponent(target)}`);
    });

    it("looks up an EZproxy paper's registered target before giving its link", async () => {
        const ez = 'https://ezproxy.lib.example.edu/login?qurl=';
        const target = 'https://www.publisher.com/doi/10.1000/xyz123';
        const known = new Map<string, string>();
        const { library, deps, setConfig } = setup({
            targetBase: vi.fn(async (doi: string) => { known.set(doi, target); return 'publisher.com'; }),
            targetUrl: (doi) => known.get(doi) ?? null,
        });
        setConfig({ kind: 'ezproxy', prefix: ez, name: 'Example Library', confirmed: true });
        expect(await library.articleLink(DOI)).toBe(`${ez}${encodeURIComponent(target)}`);
        expect(deps.targetBase).toHaveBeenCalledWith(DOI);
        expect(library.signInLink()).toBe(`${ez}${encodeURIComponent(LIBRARY_TEST_URL)}`);
    });

    const EZ = 'https://login.ezproxy.lib.example.edu/login?url=';
    const gateway = ezproxyGateway('login.ezproxy.lib.example.edu');
    const page = (status = 200, sent: string[] = [], set: string[] = []) => ({ status, cookies: { sent, set } });
    const chainOf = (steps: Array<[string, ReturnType<typeof page>]>) => {
        const chain = new RedirectChain(gateway);
        const phases = steps.map(([url, response]) => chain.push(url, response));
        return { chain, phases };
    };

    it("tells the proxy's own hosts from the publishers' it serves", () => {
        for (const host of ['ezproxy.lib.example.edu', 'login.ezproxy.lib.example.edu']) {
            expect(gateway.isServiceHost(host)).toBe(true);
            expect(gateway.isProxiedHost(host)).toBe(false);
            expect(gateway.publisherHost(host)).toBeNull();
        }
        expect(gateway.isProxiedHost('www-wiley-com.ezproxy.lib.example.edu')).toBe(true);
        expect(gateway.publisherHost('www-wiley-com.ezproxy.lib.example.edu')).toBe('www.wiley.com');
        expect(gateway.publisherHost('pubs-acs--org-org.ezproxy.lib.example.edu')).toBe('pubs.acs-org.org');
        // The older dotted form.
        expect(gateway.publisherHost('www.wiley.com.ezproxy.lib.example.edu')).toBe('www.wiley.com');
        // A host under the proxy that doesn't read as a publisher's is not proxied: the institution may sign in there.
        expect(gateway.isProxiedHost('sso.ezproxy.lib.example.edu')).toBe(false);
        expect(gateway.isProxiedHost('sso-login.ezproxy.lib.example.edu')).toBe(false);
        expect(gateway.publisherHost('sso.ezproxy.lib.example.edu')).toBe('sso.ezproxy.lib.example.edu');
        // The dotted form keeps a publisher's own hyphens.
        expect(gateway.publisherHost('sub-domain.publisher.org.ezproxy.lib.example.edu')).toBe('sub-domain.publisher.org');
        // Hosts elsewhere stand for themselves: the institution's sign-in is not the proxy's.
        expect(gateway.isServiceHost('idp.example.edu')).toBe(false);
        expect(gateway.isProxiedHost('idp.example.edu')).toBe(false);
        expect(gateway.publisherHost('www.wiley.com')).toBe('www.wiley.com');
    });

    it('roots a proxy under its name without `www.`, unless that is the institution itself', () => {
        // `www.ezproxy.uca.fr` sends its sign-in to `login.ezproxy.uca.fr`.
        const uca = ezproxyGateway('www.ezproxy.uca.fr');
        expect(uca.isServiceHost('login.ezproxy.uca.fr')).toBe(true);
        expect(uca.publisherHost('onlinelibrary-wiley-com.ezproxy.uca.fr')).toBe('onlinelibrary.wiley.com');
        // `www.remote.uwosh.edu` sends it to `login.www.remote.uwosh.edu`.
        const uwosh = ezproxyGateway('www.remote.uwosh.edu');
        expect(uwosh.isServiceHost('login.www.remote.uwosh.edu')).toBe(true);
        expect(uwosh.publisherHost('www-nature-com.www.remote.uwosh.edu')).toBe('www.nature.com');
        // `www.example.edu` is the institution's own name: its sign-in host is not proxied.
        const bare = ezproxyGateway('www.example.edu');
        expect(bare.isProxiedHost('idp.example.edu')).toBe(false);
        expect(bare.isServiceHost('login.www.example.edu')).toBe(true);
        // OCLC's hosted proxies.
        const oclc = ezproxyGateway('login.dcu.idm.oclc.org');
        expect(oclc.isServiceHost('dcu.idm.oclc.org')).toBe(true);
        expect(oclc.publisherHost('www-nature-com.dcu.idm.oclc.org')).toBe('www.nature.com');
        expect(oclc.isProxiedHost('www-nature-com.other.idm.oclc.org')).toBe(false);
    });

    it("picks a link's gateway from its host", () => {
        expect(libraryGateway(PREFIX)).toBe(OPENATHENS_GATEWAY);
        expect(libraryGateway(EZ).kind).toBe('ezproxy');
        expect(libraryGateway(EZ).isProxiedHost('www-wiley-com.ezproxy.lib.example.edu')).toBe(true);
    });

    it("shows a proxied page as its publisher's, and the proxy's own sign-in as itself", () => {
        expect(displayHost(gateway, 'www-wiley-com.ezproxy.lib.example.edu')).toBe('www.wiley.com');
        expect(displayHost(gateway, 'login.ezproxy.lib.example.edu')).toBe('login.ezproxy.lib.example.edu');
        expect(displayHost(gateway, 'idp.example.edu')).toBe('idp.example.edu');
        expect(displayHost(OPENATHENS_GATEWAY, 'www-nature-com.proxy.openathens.net')).toBe('www.nature.com');
    });

    it('goes straight to the article with a live session', () => {
        const { chain, phases } = chainOf([
            [`${EZ}x`, page(302, ['ezproxy'])],
            ['https://www-nature-com.ezproxy.lib.example.edu/articles/x', page(200, ['ezproxy'])],
        ]);
        expect(phases).toEqual(['service', 'returned']);
        expect(chain.signedIn).toBe(true);
        expect(chain.reachedIdp).toBe(false);
    });

    it("reads the proxy's own sign-in form, without a session, as the sign-in", () => {
        const { chain, phases } = chainOf([
            ['http://ezproxy.lib.example.edu/login?url=x', page(302)],
            [`${EZ}x`, page(200)],
        ]);
        expect(phases).toEqual(['service', 'idp']);
        expect(chain.signedIn).toBe(false);
        // The user signs in: the server starts a session and hands over.
        chain.push(`${EZ}x`, page(302, [], ['ezproxy', 'ezproxyl', 'ezproxyn']));
        expect(chain.phase).toBe('service');
        expect(chain.signedIn).toBe(true);
        chain.push('https://www-nature-com.ezproxy.lib.example.edu/articles/x', page(200, ['ezproxy']));
        expect(chain.phase).toBe('returned');
        expect(chain.signedIn).toBe(true);
    });

    it('reads a SAML sign-in through the university', () => {
        const { chain, phases } = chainOf([
            [`${EZ}x`, page(200)],
            ['https://idp.example.edu/idp/profile/SAML2/POST/SSO', page(200)],
            ['https://api-1.duosecurity.com/frame', page(200)],
            ['https://login.ezproxy.lib.example.edu/Shibboleth.sso/SAML2/POST', page(302, [], ['ezproxy'])],
            ['https://login.ezproxy.lib.example.edu/connect?session=s1&url=x', page(302, ['ezproxy'])],
            ['https://www-nature-com.ezproxy.lib.example.edu/articles/x', page(200, ['ezproxy'])],
        ]);
        expect(phases).toEqual(['idp', 'idp', 'idp', 'service', 'service', 'returned']);
        expect(chain.reachedIdp).toBe(true);
        expect(chain.signedIn).toBe(true);
    });

    it('reads a redirect to the university, and a proxied host sending a browser without a session to sign in', () => {
        const { chain, phases } = chainOf([
            ['https://www-nature-com.ezproxy.lib.example.edu/articles/x', page(302)],
            ['https://login.ezproxy.lib.example.edu/login?qurl=x', page(302)],
            ['https://engine.surfconext.nl/authentication/idp/single-sign-on', page(200)],
        ]);
        expect(phases).toEqual(['service', 'service', 'idp']);
        expect(chain.signedIn).toBe(false);
    });

    it("lets the server's page about a link, for a browser with a session, through: it isn't a sign-in", () => {
        const { chain } = chainOf([[`${EZ}x`, page(200, ['ezproxy'])]]);
        expect(chain.phase).toBe('service');
        expect(chain.reachedIdp).toBe(false);
        // A session that ended still sends the user on to the university: that is the sign-in.
        chain.push('https://idp.example.edu/idp/profile/SAML2/POST/SSO', page(200));
        expect(chain.phase).toBe('idp');
    });

    it('signs in by address on campus without a sign-in page', () => {
        const { chain } = chainOf([
            [`${EZ}x`, page(302, [], ['ezproxy'])],
            ['https://www-nature-com.ezproxy.lib.example.edu/articles/x', page(200, ['ezproxy'])],
        ]);
        expect(chain.signedIn).toBe(true);
        expect(chain.reachedIdp).toBe(false);
    });

    it("keeps a publisher's own pages after the hand-over as the publisher's", () => {
        const { chain } = chainOf([
            [`${EZ}x`, page(302, ['ezproxy'])],
            ['https://www-nature-com.ezproxy.lib.example.edu/articles/x', page(200, ['ezproxy'])],
            ['https://static.publisher-cdn.com/x', page(200)],
        ]);
        expect(chain.phase).toBe('returned');
    });

    it("never takes a renamed or other site's cookie for the proxy's session", () => {
        const { chain } = chainOf([[`${EZ}x`, page(200, ['JSESSIONID', 'ezproxyx'], ['__cf_bm'])]]);
        expect(chain.phase).toBe('idp');
        // A cookie set by the university's sign-in is not the proxy's session.
        chain.push('https://idp.example.edu/x', page(302, [], ['ezproxy']));
        expect(chain.sessionStarted).toBe(false);
    });

    it("reads a host under the proxy that isn't a publisher's, after its hand-off, as the university's sign-in", () => {
        const { chain } = chainOf([[`${EZ}x`, page(302)], ['https://sso.ezproxy.lib.example.edu/login', page(200)]]);
        expect(chain.phase).toBe('idp');
        expect(chain.signedIn).toBe(false);
    });

    it("lets no request leave for the university's sign-in while the proxy is still at its sign-in", () => {
        const chain = new RedirectChain(gateway, 'publisher.com');
        // From the link's first request: a redirect read from the cache is never seen before it goes on.
        expect(chain.blocksRequest('idp.example.edu')).toBe(true);
        expect(chain.blocksRequest('login.ezproxy.lib.example.edu')).toBe(false);
        chain.push(`${EZ}x`, page(200, ['ezproxy']));
        expect(chain.blocksRequest('idp.example.edu')).toBe(true);
        expect(chain.blocksRequest('sso.ezproxy.lib.example.edu')).toBe(true);
        expect(chain.blocksRequest('login.ezproxy.lib.example.edu')).toBe(false);
        expect(chain.blocksRequest('www-publisher-com.ezproxy.lib.example.edu')).toBe(false);
        // The paper's own site and doi.org may follow: the proxy sent the link past itself.
        expect(chain.blocksRequest('www.publisher.com')).toBe(false);
        expect(chain.blocksRequest('doi.org')).toBe(false);
        // Once the proxy serves the publisher, the publisher's pages are its own.
        chain.push('https://www-publisher-com.ezproxy.lib.example.edu/a', page(200, ['ezproxy']));
        expect(chain.blocksRequest('cdn.publisher-assets.net')).toBe(false);
        // An OpenAthens chain holds nothing back this way.
        const openAthens = new RedirectChain(OPENATHENS_GATEWAY);
        openAthens.push('https://login.openathens.net/x');
        expect(openAthens.blocksRequest('idp.example.edu')).toBe(false);
    });

    it("reads the proxy sending a link straight on to the paper's site as leaving the library's path, not a sign-in", () => {
        const chain = new RedirectChain(gateway, 'publisher.com');
        chain.push(`${EZ}x`, page(302, ['ezproxy']));
        expect(chain.push('https://www.publisher.com/doi/10.1/x', page(302))).toBe('before');
        // The paper's site sends it on to another of its domains: still outside, nothing held back.
        expect(chain.push('https://www.publisher-journals.org/x', page(200))).toBe('before');
        expect(chain.blocksRequest('cdn.publisher-assets.net')).toBe(false);
        expect(chain.reachedIdp).toBe(false);
        expect(chain.signedIn).toBe(false);
        // Back at the proxy, its sign-in is read again.
        chain.push(`${EZ}y`, page(200));
        expect(chain.phase).toBe('idp');
        expect(chain.blocksRequest('idp.example.edu')).toBe(true);
    });

    it("keeps a proxied article's redirect to its PDF with the publisher", () => {
        const chain = new RedirectChain(gateway, 'publisher.com');
        chain.push(`${EZ}x`, page(302, ['ezproxy']));
        chain.push('https://www-publisher-com.ezproxy.lib.example.edu/a', page(200, ['ezproxy']));
        expect(chain.push('https://www-publisher-com.ezproxy.lib.example.edu/a/pdf', page(302, ['ezproxy']))).toBe('returned');
        expect(chain.blocksRequest('pdfs.publisher-cdn.net')).toBe(false);
        expect(chain.push('https://pdfs.publisher-cdn.net/a.pdf', page(200))).toBe('returned');
    });

    it("is never confirmed by an article reached without the sign-in: the chain starts at the proxy", () => {
        const { chain } = chainOf([[`${EZ}x`, page(302)]]);
        expect(chain.bypassedSignIn('www.nature.com')).toBe(false);
    });

    it("keeps a publisher's PDF links on the proxy even without article metadata", () => {
        const article = { url: 'https://www-tandfonline-com.ezproxy.lib.example.edu/doi/full/10.1/x', doi: '10.1/x', html: '<p>Abstract</p>' };
        expect(libraryPageType(article, 'tandfonline.com', gateway)).not.toBe('article');
        expect(libraryPageType({ ...article, url: `${EZ}x` }, 'tandfonline.com', gateway)).not.toBe('article');
        // The site's own rule writes the publisher's address: the link stays on the proxy.
        expect(libraryPdfLinks(article, gateway)[0]).toBe('https://www-tandfonline-com.ezproxy.lib.example.edu/doi/pdf/10.1/x?download=true');
        // On a proxy with a port of its own, over http, the link keeps the page's scheme and port.
        const ported = { ...article, url: 'http://www-tandfonline-com.ezproxy.lib.example.edu:2048/doi/full/10.1/x' };
        expect(libraryPdfLinks(ported, gateway)[0]).toBe('http://www-tandfonline-com.ezproxy.lib.example.edu:2048/doi/pdf/10.1/x?download=true');
        // A publisher link with a port of its own takes the proxy's (here, none).
        const publisherPort = { ...article, html: '<meta name="citation_pdf_url" content="https://www.tandfonline.com:8443/doi/pdf/10.1/y">' };
        expect(libraryPdfLinks(publisherPort, gateway)).toContain('https://www-tandfonline-com.ezproxy.lib.example.edu/doi/pdf/10.1/y');
        // A link on another host is left alone.
        const elsewhere = { ...article, html: '<meta name="citation_pdf_url" content="https://cdn.example.org/x.pdf">' };
        expect(libraryPdfLinks(elsewhere, gateway)).toContain('https://cdn.example.org/x.pdf');
        // A meta tag that already names the proxied host is kept as it is.
        const sage = { url: 'https://journals-sagepub-com.ezproxy.lib.example.edu/doi/10.1/x', doi: '10.1/x', html: '<meta name="citation_pdf_url" content="https://journals-sagepub-com.ezproxy.lib.example.edu/doi/pdf/10.1/x">' };
        expect(libraryPdfLinks(sage, gateway)).toContain('https://journals-sagepub-com.ezproxy.lib.example.edu/doi/pdf/10.1/x');
    });
});

describe('EZproxy session page', () => {
    it("marks only the proxy's own page for a browser with a session, and forgets it on the next page", () => {
        const chain = new RedirectChain(ezproxyGateway('ezproxy.lib.example.edu'), 'publisher.com');
        chain.push('https://ezproxy.lib.example.edu/login?url=x', { status: 200, cookies: { sent: [], set: [] } });
        expect(chain.sessionPage).toBeNull();
        chain.push('https://ezproxy.lib.example.edu/login?url=y', { status: 200, cookies: { sent: ['ezproxy'], set: [] } });
        expect(chain.sessionPage).toEqual({ url: 'https://ezproxy.lib.example.edu/login?url=y' });
        chain.push('https://api-1.duosecurity.com/frame', { status: 200 });
        expect(chain.sessionPage).toBeNull();
    });
});

describe('article page', () => {
    const page = (url: string, html: string, doi: string | null = DOI) => ({ url, html, doi });

    it("builds JSTOR's file link from the article's stable address, on the proxy when it is proxied", () => {
        const ez = ezproxyGateway('ezproxy.lib.example.edu');
        expect(libraryPdfLinks(page('https://www-jstor-org.ezproxy.lib.example.edu/stable/2975974?origin=crossref', '<p>Article</p>', '10.2307/2975974'), ez))
            .toEqual(['https://www-jstor-org.ezproxy.lib.example.edu/stable/pdf/2975974.pdf']);
        expect(libraryPdfLinks(page('https://www.jstor.org/stable/10.5325/x.8.0001', '<p>Article</p>', '10.5325/x.8.0001'), OA))
            .toEqual(['https://www.jstor.org/stable/pdf/10.5325/x.8.0001.pdf']);
        // Not JSTOR, or not an article's stable address.
        expect(libraryPdfLinks(page('https://www.example.org/stable/1', '<p>Article</p>'), OA)).toEqual([]);
        expect(libraryPdfLinks(page('https://www.jstor.org/action/doBasicSearch', '<p>Search</p>'), OA)).toEqual([]);
    });

    it('reads a page that asks to confirm before the PDF from a posted, password-free form that leads on to it', () => {
        const link = 'https://www-jstor-org.ezproxy.lib.example.edu/stable/pdf/1.pdf';
        const at = 'https://www-jstor-org.ezproxy.lib.example.edu/tc/accept?origin=%2Fstable%2Fpdf%2F1.pdf';
        expect(asksToConfirmPdf('<form action="/tc/verify?origin=/stable/pdf/1.pdf" method="POST"><button>Accept</button></form>', link, at)).toBe(true);
        expect(asksToConfirmPdf("<form method=post action='/tc/verify?origin=%2Fstable%2Fpdf%2F1.pdf'></form>", link, at)).toBe(true);
        expect(asksToConfirmPdf('<form method="post" action="/stable/pdf/1.pdf"><input type="hidden" name="accept" value="1"></form>', link, at)).toBe(true);
        // A sign-in that returns to the PDF, a form that isn't posted, a near miss, a form elsewhere, no form.
        expect(asksToConfirmPdf('<form method="post" action="/login?redirect=/stable/pdf/1.pdf"><input type="password" name="p"></form>', link, at)).toBe(false);
        expect(asksToConfirmPdf('<form action="/tc/verify?origin=/stable/pdf/1.pdf"></form>', link, at)).toBe(false);
        expect(asksToConfirmPdf('<form method="post" action="/tc/verify?origin=/stable/pdf/1.pdf.bak"></form>', link, at)).toBe(false);
        expect(asksToConfirmPdf('<form method="post" action="/action/doBasicSearch"><input name="q"></form>', link, at)).toBe(false);
        expect(asksToConfirmPdf('<p>Accept the terms at /stable/pdf/1.pdf</p>', link, at)).toBe(false);
    });

    it('recognises the article by its DOI, even with a sign-in box', () => {
        const html = `<meta name="citation_doi" content="doi:${DOI.toUpperCase()}"><input type="password">`;
        expect(libraryPageType(page('https://other.org/a', html), null, OA)).toBe('article');
        expect(libraryPageType(page('https://other.org/a', '<meta name="dc.identifier" content="https://doi.org/10.1000/other">'), null, OA)).not.toBe('article');
    });

    it('does not infer the article from its domain alone', () => {
        expect(libraryPageType(page('https://www.publisher.com/a', '<p>Abstract</p>'), 'publisher.com', OA)).not.toBe('article');
        expect(libraryPageType(page('https://www.publisher.com/login', '<input type=password>'), 'publisher.com', OA)).not.toBe('article');
        expect(libraryPageType(page('https://www.elsewhere.com/a', '<p>Abstract</p>'), 'publisher.com', OA)).not.toBe('article');
    });

    it("rejects another paper's page on the DOI target domain, by either DOI field", () => {
        const other = (name: string) => `<meta name="${name}" content="10.1000/other"><p>Abstract</p>`;
        expect(libraryPageType(page('https://www.publisher.com/b', other('citation_doi')), 'publisher.com', OA)).not.toBe('article');
        expect(libraryPageType(page('https://www.publisher.com/b', other('dc.identifier')), 'publisher.com', OA)).not.toBe('article');
        expect(libraryPageType(page('https://www.publisher.com/b', '<meta name="dc.identifier" content="info:doi/10.1000/other">'), 'publisher.com', OA)).not.toBe('article');
        expect(libraryPageType(page('https://www.publisher.com/b', '<meta name="citation_doi" content="10.1000.10/other">'), 'publisher.com', OA)).not.toBe('article');
        // The paper's own DOI as a percent-encoded resolver link is still the paper's.
        expect(libraryPageType(page('https://www.publisher.com/a', '<meta name="dc.identifier" content="https://doi.org/10.1000/a%28b%29">', '10.1000/a(b)'), 'publisher.com', OA)).toBe('article');
        // An identifier that isn't a DOI says nothing about which paper it is.
        expect(libraryPageType(page('https://www.publisher.com/a', '<meta name="dc.identifier" content="ISSN 1234-5678">'), 'publisher.com', OA)).not.toBe('article');
    });

    it("does not infer the article from a managed proxy host", () => {
        expect(libraryPageType(page('https://www-publisher-com.proxy.openathens.net/a', '<p>Abstract</p>'), 'publisher.com', OA)).not.toBe('article');
        expect(libraryPageType(page('https://login.openathens.net/a', '<p>Choose</p>'), 'openathens.net', OA)).not.toBe('article');
    });

    it('normalises DOIs', () => {
        expect(normalizeDoi(' https://dx.doi.org/10.1/AB ')).toBe('10.1/ab');
        expect(normalizeDoi('doi: 10.1/x')).toBe('10.1/x');
    });

    it('takes citation_pdf_url, else an Atypon file link', () => {
        expect(libraryPdfLinks(page('https://www.publisher.com/a', '<meta name="citation_pdf_url" content="/pdf/a.pdf">'), OA)).toEqual(['https://www.publisher.com/pdf/a.pdf']);
        expect(libraryPdfLinks(page('https://journals.example.org/doi/10.1000/xyz123', `<a href="/doi/epdf/${DOI}?src=x">Read</a>`), OA))
            .toEqual([`https://journals.example.org/doi/pdf/${DOI}?download=true`]);
        expect(libraryPdfLinks(page('https://www.publisher.com/a', '<p>No file</p>'), OA)).toEqual([]);
    });

    it('takes the file behind SAGE\'s eReader link', () => {
        const html = `<a href="/doi/suppl/${DOI}/suppl_file/s1.pdf">Supplement</a><a href="/doi/reader/${DOI}" class="btn btn--pdf">View PDF/EPUB</a>`;
        expect(libraryPdfLinks(page(`https://journals.sagepub.com/doi/${DOI}`, html), OA)[0]).toBe(`https://journals.sagepub.com/doi/pdf/${DOI}?download=true`);
    });

    it.each(['journals.sagepub.com', 'pubsonline.informs.org'])('keeps the file links supplied by %s on the library proxy', (host) => {
        const origin = `https://${host.replaceAll('.', '-')}.ezproxy.lib.example.edu`;
        const html = `<a href="${origin.replace('https:', 'http:')}/doi/pdf/${DOI}">PDF</a>
            <a href="/doi/reader/${DOI}">Reader</a>
            <a href="https://${host}/doi/pdfdirect/${DOI}?a=1&amp;b=2#page=1">Download</a>
            <a href="https://other.org/doi/reader/${DOI}">Another site</a>
            <a href="/doi/pdf/10.1000/other">Other paper</a>`;
        expect(libraryPdfLinks(page(`${origin}/doi/${DOI}`, html), ezproxyGateway('ezproxy.lib.example.edu'))).toEqual([
            `${origin}/doi/pdf/${DOI}`, `${origin}/doi/pdfdirect/${DOI}?a=1&b=2`,
        ]);
    });

    it('lists the page\'s PDF links in order, at most three, without repeats, and no other "PDF" links', () => {
        const html = [
            '<meta name="citation_pdf_url" content="/content/a.pdf">',
            `<a href="/doi/reader/${DOI}">Read online</a>`,
            `<a href="/doi/pdf/${DOI}">Download</a>`,
            `<a href="/doi/pdf/${DOI}">Download PDF</a>`,
            '<a href="/doi/pdf/10.1000/related">PDF</a>',
            '<a href="/asset/s1.pdf">Supporting Information (PDF)</a>',
        ].join('');
        expect(libraryPdfLinks(page(`https://journals.example.org/doi/${DOI}`, html), OA)).toEqual([
            'https://journals.example.org/content/a.pdf',
            `https://journals.example.org/doi/pdf/${DOI}?download=true`,
        ]);
    });

    it('recognises a publisher\'s consent page for sharing the sign-in', () => {
        const form = '<form action="/action/authenticateSharedSP" class="saml__consent__form" method="post"></form>';
        expect(isConsentPage(form)).toBe(true);
        expect(isConsentPage('<form action="/action/saml2post" class="saml__consent__form" method="post"></form>')).toBe(true);
        expect(isConsentPage('<p>Redirecting…</p>')).toBe(false);
    });

    it('ignores a link to another paper whose query names this paper\'s file', () => {
        const html = `<a href="/doi/pdf/10.1000/related?next=/doi/pdf/${DOI}">PDF</a>`;
        expect(libraryPdfLinks(page(`https://journals.example.org/doi/${DOI}`, html), OA)).toEqual([]);
    });

    it('keeps each distinct Atypon file link, in page order', () => {
        const html = `<a href="/doi/pdf/${DOI}">Download</a><a href="/doi/pdfdirect/${DOI}">Download</a>`;
        expect(libraryPdfLinks(page(`https://journals.example.org/doi/${DOI}`, html), OA)).toEqual([
            `https://journals.example.org/doi/pdf/${DOI}?download=true`,
            `https://journals.example.org/doi/pdfdirect/${DOI}?download=true`,
        ]);
    });

    it("builds ScienceDirect's file link from the page's download data, on the proxy when it is proxied", () => {
        const data = '<script>window.__PRELOADED_STATE__ = {"article":{"pdfDownload":{"isPdfFullText":false,"urlMetadata":{"queryParams":{"md5":"aa87bd","pid":"1-s2.0-S0049089X06000135-main.pdf"},"pii":"S0049089X06000135","pdfExtension":"/pdfft","path":"science/article/pii"}}}}</script>';
        expect(libraryPdfLinks(page('https://www.sciencedirect.com/science/article/pii/S0049089X06000135', data), OA)[0])
            .toBe('https://www.sciencedirect.com/science/article/pii/S0049089X06000135/pdfft?md5=aa87bd&pid=1-s2.0-S0049089X06000135-main.pdf');
        const ez = ezproxyGateway('ezproxy.lib.example.edu');
        expect(libraryPdfLinks(page('https://www-sciencedirect-com.ezproxy.lib.example.edu/science/article/pii/S0049089X06000135', data), ez)[0])
            .toBe('https://www-sciencedirect-com.ezproxy.lib.example.edu/science/article/pii/S0049089X06000135/pdfft?md5=aa87bd&pid=1-s2.0-S0049089X06000135-main.pdf');
        // A page without it has no file link of its own.
        expect(libraryPdfLinks(page('https://www.sciencedirect.com/science/article/pii/S1', '<p>Abstract</p>'), OA)).toEqual([]);
    });

    it("reads reordered ScienceDirect metadata or a rendered link for the same PII only", () => {
        const origin = 'https://www-sciencedirect-com.ezproxy.lib.example.edu';
        const ez = ezproxyGateway('ezproxy.lib.example.edu');
        const article = `${origin}/science/article/abs/pii/s123`;
        const urlMetadata = { pdfExtension: '/pdfft', path: 'science/article/pii', pii: 'S123', queryParams: { pid: 'A+B', md5: 'a123' } };
        const state = JSON.stringify({ article: { pdfDownload: { urlMetadata } } }, null, 2);
        expect(libraryPdfLinks(page(article, state), ez)).toEqual([`${origin}/science/article/pii/S123/pdfft?md5=a123&pid=A%2BB`]);
        const others = state.replace('S123', 'S124') + '<a href="/science/article/pii/S124/pdfft">Related</a>'
            + '<meta name="citation_pdf_url" content="/science/article/pii/S124/pdfft">'
            + '<a href="https://other.org/science/article/pii/S123/pdfft">Other</a>';
        expect(libraryPdfLinks(page(article, others), ez)).toEqual([]);
        const link = '<a href="https://www.sciencedirect.com/science/article/pii/S123/pdfft?a=b&amp;c=d">PDF</a>';
        expect(libraryPdfLinks(page(article, others + link), ez)).toEqual([`${origin}/science/article/pii/S123/pdfft?a=b&c=d`]);
    });

    it("builds IEEE Xplore's, APA PsycNet's and Project MUSE's file links from the article's address", () => {
        expect(libraryPdfLinks(page('https://ieeexplore.ieee.org/document/4160265/', '<p>Abstract</p>'), OA))
            .toEqual(['https://ieeexplore.ieee.org/stampPDF/getPDF.jsp?tp=&arnumber=4160265&ref=']);
        expect(libraryPdfLinks(page('https://psycnet.apa.org/record/2021-98816-001?doi=1', '<p>Abstract</p>'), OA))
            .toEqual(['https://psycnet.apa.org/fulltext/2021-98816-001.pdf']);
        expect(libraryPdfLinks(page('https://muse.jhu.edu/pub/1/article/907693', '<p>Abstract</p>'), OA))
            .toEqual(['https://muse.jhu.edu/article/907693/pdf']);
        // Another page on the same site.
        expect(libraryPdfLinks(page('https://ieeexplore.ieee.org/search/searchresult.jsp', '<p>Results</p>'), OA)).toEqual([]);
        expect(libraryPdfLinks(page('https://psycnet.apa.org/buy/2021-98816-001', '<p>Buy</p>'), OA)).toEqual([]);
    });

    it("takes Ingenta Edify's file form and a journal's /pdf/<doi> link", () => {
        const annual = '<form method="POST" action="/deliver/fulltext/clinpsy/18/1/annurev-clinpsy-1.pdf?itemId=%2Fcontent%2Fjournals%2F10.1146%2Fannurev-clinpsy-1&amp;mimeType=pdf&amp;containerItemId=content/journals/clinpsy"></form>'
            + '<a href="/deliver/fulltext/clinpsy/18/1/annurev-clinpsy-1.html?itemId=x&amp;mimeType=html">HTML</a>';
        expect(libraryPdfLinks(page('https://www.annualreviews.org/content/journals/10.1146/annurev-clinpsy-1', annual, '10.1146/annurev-clinpsy-1'), OA)).toEqual([
            'https://www.annualreviews.org/deliver/fulltext/clinpsy/18/1/annurev-clinpsy-1.pdf?itemId=%2Fcontent%2Fjournals%2F10.1146%2Fannurev-clinpsy-1&mimeType=pdf&containerItemId=content/journals/clinpsy',
        ]);
        const aps = '<a href="/prl/export/10.1103/PhysRevLett.130.216701?type=bibtex">BibTeX</a><a href="/prl/pdf/10.1103/PhysRevLett.130.216701">PDF</a>';
        expect(libraryPdfLinks(page('https://journals.aps.org/prl/abstract/10.1103/PhysRevLett.130.216701', aps, '10.1103/physrevlett.130.216701'), OA))
            .toEqual(['https://journals.aps.org/prl/pdf/10.1103/PhysRevLett.130.216701']);
        // Another paper's file, or another site's.
        expect(libraryPdfLinks(page('https://journals.aps.org/prl/abstract/10.1103/a', '<a href="/prl/pdf/10.1103/b">PDF</a>', '10.1103/a'), OA)).toEqual([]);
        const other = '<form method="POST" action="/deliver/fulltext/clinpsy/18/1/annurev-clinpsy-2.pdf?itemId=%2Fcontent%2Fjournals%2F10.1146%2Fannurev-clinpsy-2&amp;mimeType=pdf"></form>'
            + '<a href="/deliver/fulltext/clinpsy/18/1/annurev-clinpsy-10.pdf?itemId=%2Fcontent%2Fjournals%2F10.1146%2Fannurev-clinpsy-10&amp;mimeType=pdf">PDF</a>'
            + '<a href="https://elsewhere.example.org/deliver/fulltext/x/annurev-clinpsy-1.pdf?itemId=%2Fcontent%2Fjournals%2F10.1146%2Fannurev-clinpsy-1&amp;mimeType=pdf">PDF</a>';
        expect(libraryPdfLinks(page('https://www.annualreviews.org/content/journals/10.1146/annurev-clinpsy-1', other, '10.1146/annurev-clinpsy-1'), OA)).toEqual([]);
    });

    it("asks for a file on the page's own site over https when the page is", () => {
        const html = '<meta name="citation_pdf_url" content="http://link.aps.org/pdf/10.1103/x">';
        expect(libraryPdfLinks(page('https://journals.aps.org/prl/abstract/10.1103/x', html, '10.1103/x'), OA)[0]).toBe('https://link.aps.org/pdf/10.1103/x');
        // A journal's own file link written over http, on the page's host.
        expect(libraryPdfLinks(page('https://journals.aps.org/prl/abstract/10.1103/x', '<a href="http://journals.aps.org/prl/pdf/10.1103/x">PDF</a>', '10.1103/x'), OA))
            .toEqual(['https://journals.aps.org/prl/pdf/10.1103/x']);
        // The same host on another port is another site: a proxy serving on its own port.
        expect(libraryPdfLinks(page('https://ezproxy.example.edu:2443/prl/abstract/10.1103/x', '<a href="https://ezproxy.example.edu:9443/prl/pdf/10.1103/x">PDF</a>', '10.1103/x'), OA))
            .toEqual([]);
        // Another site's link, or a page that is itself on http, stays as written.
        expect(libraryPdfLinks(page('https://www.publisher.com/a', '<meta name="citation_pdf_url" content="http://files.example.net/a.pdf">'), OA)[0])
            .toBe('http://files.example.net/a.pdf');
        expect(libraryPdfLinks(page('http://www.publisher.com/a', '<meta name="citation_pdf_url" content="http://www.publisher.com/a.pdf">'), OA)[0])
            .toBe('http://www.publisher.com/a.pdf');
    });

    it("recognises Taylor & Francis's terms page as one to agree to, and OpenAthens's access-denied page", () => {
        expect(isConsentPage('<input _ngcontent-ng-c1="" id="acceptTermsCheckbox" type="checkbox" class="accept-terms-checkbox">')).toBe(true);
        expect(isConsentPage('<input id="acceptTermsCheckboxLabel">')).toBe(false);
        expect(isOpenAthensAccessDenied('<p>Error OA-AP-4032-01: Access denied</p>')).toBe(true);
        // Another of its errors, or its sign-in.
        expect(isOpenAthensAccessDenied('<p>Error OA-AP-4001-11: Expected OpenAthens cookie not present</p>')).toBe(false);
        expect(isOpenAthensAccessDenied('<form><input type="password"></form>')).toBe(false);
    });

    it('prefers a file link on the page to a reader link before it', () => {
        const html = `<a href="/doi/reader/${DOI}">Read</a><a href="/doi/pdfdirect/${DOI}">Download PDF</a>`;
        expect(libraryPdfLinks(page(`https://journals.example.org/doi/${DOI}`, html), OA)[0]).toBe(`https://journals.example.org/doi/pdfdirect/${DOI}?download=true`);
    });
});

/** A sign-in window the test drives through its chain. */
function signInWindow(gateway: LibraryGateway = OPENATHENS_GATEWAY) {
    const state = { location: '', title: '', quiet: 0, html: gateway.kind === 'saml' ? '<html></html>' : '', response: null as { url: string; status: number } | null };
    const gone = new AbortController();
    let ended: 'user' | 'timeout' | 'beaver' | null = null;
    const window = {
        signal: gone.signal,
        location: () => state.location,
        title: () => state.title,
        lastResponse: () => state.response,
        quietFor: () => state.quiet,
        html: async () => state.html,
        endedBy: () => ended,
        focus: vi.fn(),
        close: vi.fn(() => { ended ??= 'beaver'; gone.abort(); }),
    } as unknown as LibraryWindow['window'];
    const chain = new RedirectChain(gateway);
    const libraryWindow: LibraryWindow = { window, chain };
    return {
        libraryWindow,
        state,
        visit(urls: Array<string | [string, Parameters<RedirectChain['push']>[1]]>, quiet = 2_000) {
            for (const entry of urls) {
                if (typeof entry === 'string') chain.push(entry);
                else chain.push(...entry);
            }
            const last = urls[urls.length - 1];
            state.location = typeof last === 'string' ? last : last[0];
            state.response = typeof last === 'string' ? null : { url: last[0], status: 0, ...last[1] };
            state.quiet = quiet;
        },
        end(by: 'user' | 'timeout') { ended = by; gone.abort(); },
    };
}

function setup(overrides: Partial<LibraryAccessDeps> = {}) {
    let config: LibraryConfig | null = { kind: 'openathens', prefix: PREFIX, name: 'Example Library', confirmed: true };
    let daily: { date: string; count: number } | null = null;
    let clock = 0;
    const published: LibraryAccessSnapshot[] = [];
    const attempts: { doi: string; targetBase: string | null; signal: AbortSignal; at: number }[] = [];
    let respond: (input: { doi: string }) => Promise<LibraryAttemptResult> = async () => ({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'www.publisher.com' });
    const windows: ReturnType<typeof signInWindow>[] = [];
    const deps: LibraryAccessDeps = {
        config: () => config,
        saveConfig: vi.fn((next) => { config = next; }),
        attempt: vi.fn(async (input) => {
            attempts.push({ ...input, at: clock });
            return respond(input);
        }),
        targetBase: vi.fn(async () => 'publisher.com'),
        closeAllWindows: vi.fn(),
        openWindow: vi.fn((_url: string, gateway: LibraryGateway) => {
            const next = signInWindow(gateway);
            windows.push(next);
            return next.libraryWindow;
        }),
        clearContainer: vi.fn(),
        readDaily: () => daily,
        writeDaily: (value) => { daily = value; },
        today: () => '2026-12-03',
        publish: (snapshot) => published.push(snapshot),
        now: () => clock,
        // Pacing waits move the clock; the attempt budget never runs out unless a test says so.
        delay: vi.fn(async (ms: number) => {
            if (ms === LIBRARY_ATTEMPT_BUDGET_MS) return new Promise<void>(() => {});
            clock += ms;
        }),
        ...overrides,
    };
    const library = new LibraryAccess(deps);
    return {
        library,
        deps,
        attempts,
        published,
        windows,
        setRespond(next: typeof respond) { respond = next; },
        setConfig(next: LibraryConfig | null) { config = next; },
        setDaily(next: typeof daily) { daily = next; },
        daily: () => daily,
        advance(ms: number) { clock += ms; },
    };
}

const ref = (itemKey: string) => ({ libraryId: 1, itemKey });
const fetchOptions = (overrides: Partial<{ runId: string; signal: AbortSignal; doi: string }> = {}) => ({
    doi: DOI, runId: 'run-1', signal: new AbortController().signal, ...overrides,
});
/** A click on the card: no run. */
const clickOptions = () => ({ doi: DOI, signal: new AbortController().signal });

/** Let queued promise chains run. */
const flush = async () => { for (let n = 0; n < 20; n++) await Promise.resolve(); };

describe('LibraryAccess', () => {
    beforeEach(() => vi.clearAllMocks());

    it('is not connected until a sign-in confirmed the link', async () => {
        const { library, setConfig } = setup();
        expect(library.connected()).toBe(true);
        expect(await library.articleLink(DOI)).toBe(libraryArticleLink(PREFIX, DOI));
        setConfig({ kind: 'openathens', prefix: PREFIX, name: 'X', confirmed: false });
        expect(library.connected()).toBe(false);
        expect(await library.articleLink(DOI)).toBeNull();
    });

    it('fetches a paper and records it as added', async () => {
        const { library, attempts } = setup({ targetUrl: () => 'https://journal.publisher.com/article' });
        const onPublisher = vi.fn();
        const result = await library.fetch(ref('A'), { ...fetchOptions(), onPublisher });
        expect(onPublisher).toHaveBeenCalledWith('journal.publisher.com');
        expect(result.status).toBe('pdf');
        expect(attempts[0]).toMatchObject({ doi: DOI, targetBase: 'publisher.com', targetHost: 'journal.publisher.com' });
        expect(library.outcome(ref('A'))).toBe('added');
        expect(library.state()).toBe('live');
    });

    it('runs one attempt at a time and spaces a publisher\'s attempts', async () => {
        const { library, attempts } = setup();
        await Promise.all([library.fetch(ref('A'), fetchOptions()), library.fetch(ref('B'), fetchOptions())]);
        expect(attempts.map((a) => a.at)).toEqual([0, LIBRARY_PACE_MS]);
    });

    it('does not space attempts at different publishers', async () => {
        const targetBase = vi.fn(async (doi: string) => (doi === 'a' ? 'one.com' : 'two.com'));
        const { library, attempts } = setup({ targetBase });
        await Promise.all([library.fetch(ref('A'), fetchOptions({ doi: 'a' })), library.fetch(ref('B'), fetchOptions({ doi: 'b' }))]);
        expect(attempts.map((a) => a.at)).toEqual([0, 0]);
    });

    it.each([
        { kind: 'openathens', prefix: PREFIX },
        { kind: 'ezproxy', prefix: 'https://ezproxy.lib.example.edu/login?url=' },
    ] as const)('keeps imports queued before and during a $kind sign-in handoff in the window', async ({ kind, prefix }) => {
        const { library, attempts, setConfig } = setup();
        setConfig({ kind, prefix, name: 'Example Library', confirmed: true });
        await library.fetch(ref('warm'), fetchOptions({ doi: '10.1000/warm' }));
        expect(library.state()).toBe('live');

        let step!: LibraryAttemptInput['onStep'];
        let finish!: () => void;
        const running = library.exclusive(() => library.attemptHere(ref('A'), clickOptions(), ({ onStep }) =>
            new Promise<LibraryAttemptResult>((resolve) => {
                step = onStep;
                finish = () => resolve({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'www.publisher.com' });
            })));
        const before = library.fetch(ref('B'), fetchOptions({ doi: '10.1000/b' }));
        await flush();
        expect(library.snapshot().waiting).toEqual(['1-B']);
        step('sign_in', { host: null });
        const during = library.fetch(ref('C'), fetchOptions({ doi: '10.1000/c' }));
        await flush();
        expect(library.snapshot().waiting).toEqual(['1-B', '1-C']);
        expect(attempts).toHaveLength(1);

        step('opening', { host: 'www.publisher.com' });
        finish();
        const results = await Promise.all([running, before, during]);
        expect(results.map((result) => result.status)).toEqual(['pdf', 'pdf', 'pdf']);
        expect(attempts.map((attempt) => attempt.doi)).toEqual(['10.1000/warm', '10.1000/b', '10.1000/c']);
        expect(library.snapshot().outcomes).toMatchObject({ '1-B': 'added', '1-C': 'added' });
    });

    it('ends every waiting paper when an attempt reaches the sign-in, and refuses new ones', async () => {
        const { library, setRespond, attempts } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'needs_sign_in', host: null }));
        const results = await Promise.all([
            library.fetch(ref('A'), fetchOptions()),
            library.fetch(ref('B'), fetchOptions()),
            library.fetch(ref('C'), fetchOptions()),
        ]);
        expect(attempts).toHaveLength(1);
        expect(results.map((r) => r.status === 'failed' && r.reason)).toEqual(['needs_sign_in', 'needs_sign_in', 'needs_sign_in']);
        expect(library.state()).toBe('needs_sign_in');
        expect(library.outcome(ref('C'))).toBe('needs_sign_in');
        const later = await library.fetch(ref('D'), fetchOptions());
        expect(later).toMatchObject({ status: 'failed', reason: 'needs_sign_in' });
        expect(attempts).toHaveLength(1);
    });

    it('limits a run\'s unattended attempts but not clicks', async () => {
        const { library, attempts } = setup();
        for (let n = 0; n < LIBRARY_RUN_LIMIT; n++) await library.fetch(ref(`K${n}`), fetchOptions());
        const over = await library.fetch(ref('OVER'), fetchOptions());
        expect(over).toMatchObject({ status: 'failed', reason: 'library_limit' });
        expect(library.outcome(ref('OVER'))).toBe('library_limit');
        expect((await library.fetch(ref('OTHER-RUN'), fetchOptions({ runId: 'run-2' }))).status).toBe('pdf');
        expect((await library.fetch(ref('CLICK'), clickOptions())).status).toBe('pdf');
        expect(attempts).toHaveLength(LIBRARY_RUN_LIMIT + 2);
    });

    it('keeps a publisher on its check list when the window never heard from it', async () => {
        const { library, setRespond, attempts } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'needs_check', host: 'www.publisher.com', detail: 'check_not_cleared' }));
        await library.fetch(ref('A'), fetchOptions());
        const browse = vi.fn(async () => ({ status: 'failed' as const, reason: 'no_pdf' as const, host: null, detail: 'load_stalled' as const }));
        await library.exclusive(() => library.attemptHere(ref('B'), { doi: DOI, signal: new AbortController().signal }, browse));
        expect(await library.fetch(ref('C'), fetchOptions())).toMatchObject({ detail: 'check_site' });
        expect(attempts).toHaveLength(1);
    });

    it('lets unattended attempts try a publisher again once the window got past its check, PDF or not', async () => {
        const { library, setRespond, attempts } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'needs_check', host: 'www.publisher.com', detail: 'check_not_cleared' }));
        await library.fetch(ref('A'), fetchOptions());
        expect(await library.fetch(ref('B'), fetchOptions())).toMatchObject({ detail: 'check_site' });
        const browse = vi.fn(async () => ({ status: 'failed' as const, reason: 'no_pdf' as const, host: 'www.publisher.com', detail: 'pdf_link_not_pdf' as const }));
        await library.exclusive(() => library.attemptHere(ref('B'), { doi: DOI, signal: new AbortController().signal }, browse));
        setRespond(async () => ({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'www.publisher.com' }));
        expect((await library.fetch(ref('C'), fetchOptions())).status).toBe('pdf');
        expect(attempts).toHaveLength(2);
    });

    it('sends a publisher\'s later papers to the window once its check stopped a hidden attempt, until the window gets one', async () => {
        const { library, setRespond, attempts } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'needs_check', host: 'www.publisher.com', detail: 'check_not_cleared' }));
        expect(await library.fetch(ref('A'), fetchOptions())).toMatchObject({ reason: 'needs_check', detail: 'check_not_cleared' });
        expect(await library.fetch(ref('B'), fetchOptions())).toMatchObject({ reason: 'needs_check', detail: 'check_site' });
        expect(attempts).toHaveLength(1);
        expect(library.outcome(ref('B'))).toBe('needs_check');

        const browse = vi.fn(async () => ({ status: 'pdf' as const, bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'www.publisher.com' }));
        expect((await library.exclusive(() => library.attemptHere(ref('B'), { doi: DOI, signal: new AbortController().signal }, browse))).status).toBe('pdf');
        setRespond(async () => ({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'www.publisher.com' }));
        expect((await library.fetch(ref('C'), fetchOptions())).status).toBe('pdf');
        expect(attempts).toHaveLength(2);
    });

    it('does not try a paper already waiting when its publisher\'s check stops the attempt ahead of it', async () => {
        const { library, setRespond, attempts } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'needs_check', host: 'www.publisher.com' }));
        const results = await Promise.all([library.fetch(ref('A'), fetchOptions()), library.fetch(ref('B'), fetchOptions())]);
        expect(attempts).toHaveLength(1);
        expect(results[1]).toMatchObject({ reason: 'needs_check', detail: 'check_site' });
    });

    it('sends a check publisher\'s papers to the window rather than refusing them at the run\'s limit', async () => {
        const targetBase = vi.fn(async (doi: string) => (doi === 'checked' ? 'checked.com' : 'open.com'));
        const { library, setRespond } = setup({ targetBase });
        setRespond(async ({ doi }) => (doi === 'checked'
            ? { status: 'failed', reason: 'needs_check', host: 'www.checked.com' }
            : { status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'www.open.com' }));
        await library.fetch(ref('C0'), fetchOptions({ doi: 'checked' }));
        for (let n = 1; n < LIBRARY_RUN_LIMIT; n++) await library.fetch(ref(`K${n}`), fetchOptions({ doi: `open-${n}` }));
        expect(await library.fetch(ref('OVER'), fetchOptions({ doi: 'open-over' }))).toMatchObject({ reason: 'library_limit' });
        expect(await library.fetch(ref('C1'), fetchOptions({ doi: 'checked' }))).toMatchObject({ reason: 'needs_check', detail: 'check_site' });
    });

    it('applies the publisher memory to a card\'s background downloads too', async () => {
        const { library, setRespond, attempts } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'needs_check', host: 'www.publisher.com' }));
        await library.fetch(ref('A'), clickOptions());
        expect(await library.fetch(ref('B'), clickOptions())).toMatchObject({ reason: 'needs_check', detail: 'check_site' });
        expect(attempts).toHaveLength(1);
    });

    it('shows the window\'s paper and its steps as its activity, and counts the session', async () => {
        const { library, published } = setup();
        library.expect([ref('W1'), ref('W2')]);
        const browse = vi.fn(async (input: any) => {
            input.onStep('check', { host: 'www.publisher.com' });
            return { status: 'pdf' as const, bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'www.publisher.com' };
        });
        const signal = new AbortController().signal;
        await library.exclusive(() => library.attemptHere(ref('W1'), { doi: DOI, title: 'Paper 1', signal }, browse));
        const activities = published.map((snapshot) => snapshot.activity).filter(Boolean);
        expect(activities[0]).toMatchObject({ title: 'Paper 1', step: 'opening' });
        expect(activities).toContainEqual(expect.objectContaining({ title: 'Paper 1', step: 'check', host: 'www.publisher.com' }));
        expect(published.find((snapshot) => snapshot.activity?.title === 'Paper 1')?.session).toMatchObject({ results: [], total: 2 });
        expect(library.snapshot()).toMatchObject({ activity: null, session: { total: 2, results: [{ title: 'Paper 1', outcome: 'added' }] } });
        library.unexpect([ref('W1'), ref('W2')]);
        expect(library.snapshot().session.total).toBe(1);
        library.resetSession();
        expect(library.snapshot().session).toEqual({ total: 0, results: [], signedIn: false });
    });

    it('leaves a paper still finishing in a closed window out of the next window\'s session', async () => {
        const { library } = setup();
        let finish!: () => void;
        const browse = vi.fn(() => new Promise<LibraryAttemptResult>((resolve) => {
            finish = () => resolve({ status: 'failed', reason: 'no_pdf', host: null });
        }));
        const running = library.exclusive(() => library.attemptHere(ref('W'), { doi: DOI, title: 'Stopped paper', signal: new AbortController().signal }, browse));
        await flush();
        library.resetSession();
        finish();
        await running;
        expect(library.snapshot()).toMatchObject({ activity: null, session: { total: 0, results: [] } });
    });

    it('does not count a stopped paper as done in the window', async () => {
        const { library } = setup();
        const stop = new AbortController();
        const browse = vi.fn(async () => {
            stop.abort();
            return { status: 'failed' as const, reason: 'no_pdf' as const, host: null };
        });
        expect(await library.exclusive(() => library.attemptHere(ref('W'), { doi: DOI, signal: stop.signal }, browse))).toEqual({ status: 'cancelled' });
        expect(library.snapshot().session).toMatchObject({ results: [] });
    });

    it('shows nothing in the window for attempts that ask nothing of the user', async () => {
        const { library, published } = setup();
        await library.fetch(ref('A'), fetchOptions());
        expect(published.every((snapshot) => snapshot.activity === null && snapshot.session.total === 0)).toBe(true);
    });

    it('forgets the publishers whose check stopped it when the link is disconnected', async () => {
        const { library, setRespond, attempts, setConfig } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'needs_check', host: 'www.publisher.com' }));
        await library.fetch(ref('A'), fetchOptions());
        library.disconnect();
        setConfig({ kind: 'openathens', prefix: PREFIX, name: 'Example Library', confirmed: true });
        await library.fetch(ref('B'), fetchOptions());
        expect(attempts).toHaveLength(2);
    });

    it('keeps a paper retryable when the library gave its PDF but Zotero could not save it', async () => {
        const { library } = setup();
        const browse = vi.fn(async () => ({ status: 'failed' as const, reason: 'no_pdf' as const, host: null, detail: 'not_saved' as const }));
        await library.exclusive(() => library.attemptHere(ref('S'), { doi: DOI, signal: new AbortController().signal }, browse));
        expect(library.outcome(ref('S'))).toBe('no_pdf');
        expect(library.snapshot().details['1-S']).toBe('not_saved');
    });

    it('stops at the daily limit, clicked or not, and starts again the next day', async () => {
        const { library, setDaily, daily } = setup();
        setDaily({ date: '2026-12-03', count: LIBRARY_DAILY_LIMIT - 1 });
        expect((await library.fetch(ref('A'), clickOptions())).status).toBe('pdf');
        expect(daily()).toEqual({ date: '2026-12-03', count: LIBRARY_DAILY_LIMIT });
        expect(library.dailyLimitReached()).toBe(true);
        const refused = await library.fetch(ref('B'), clickOptions());
        expect(refused).toMatchObject({ status: 'failed', reason: 'library_limit' });
        expect(library.outcome(ref('B'))).toBe('daily_limit');
        expect(library.snapshot().outcomes).toHaveProperty('1-B', 'daily_limit');

        setDaily({ date: '2026-12-02', count: LIBRARY_DAILY_LIMIT });
        expect(library.dailyLimitReached()).toBe(false);
        expect(library.outcome(ref('B'))).toBeUndefined();
        expect(library.snapshot().outcomes).not.toHaveProperty('1-B');
        expect((await library.fetch(ref('C'), fetchOptions())).status).toBe('pdf');
    });

    it('cancels a waiting paper whose import stops', async () => {
        let release!: () => void;
        const { library, setRespond } = setup();
        setRespond(() => new Promise((resolve) => { release = () => resolve({ status: 'pdf', bytes: new Uint8Array(), url: 'u', host: null }); }));
        const first = library.fetch(ref('A'), fetchOptions());
        const stop = new AbortController();
        const second = library.fetch(ref('B'), fetchOptions({ signal: stop.signal }));
        await flush();
        expect(library.snapshot().waiting).toEqual(['1-B']);
        expect(library.snapshot().running).toBe('1-A');
        stop.abort();
        expect(await second).toEqual({ status: 'cancelled' });
        release();
        expect((await first).status).toBe('pdf');
        expect(library.snapshot().waiting).toEqual([]);
    });

    it('keeps a check that was still up when the time ran out, for the window', async () => {
        let expire!: () => void;
        const delay = vi.fn(async (ms: number) => {
            if (ms === LIBRARY_ATTEMPT_BUDGET_MS) return new Promise<void>((resolve) => { expire = resolve; });
        });
        const { library, setRespond } = setup({ delay });
        setRespond(({ signal }: any) => new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ status: 'failed', reason: 'needs_check', host: 'www.publisher.com' }));
        }));
        const result = library.fetch(ref('A'), fetchOptions());
        await flush();
        expire();
        expect(await result).toEqual({ status: 'failed', reason: 'needs_check', host: 'www.publisher.com' });
    });

    it('ends a running attempt unused when the library is disconnected, and clears what it left', async () => {
        const { library, setRespond, deps } = setup();
        let finish!: () => void;
        setRespond(({ signal }: any) => new Promise((resolve) => {
            finish = () => resolve({ status: 'pdf', bytes: new Uint8Array([1]), url: 'u', host: null });
            signal.addEventListener('abort', () => finish());
        }));
        const result = library.fetch(ref('A'), fetchOptions());
        await flush();
        library.disconnect();
        expect(await result).toEqual({ status: 'cancelled' });
        expect(deps.clearContainer).toHaveBeenCalledTimes(2);
        expect(library.state()).toBe('unknown');
    });

    it("sends no DOI anywhere once the paper's Zotero library is out of scope", async () => {
        const { library, attempts, deps } = setup();
        const assertAccess = () => { throw new Error('library_excluded'); };
        expect(await library.fetch(ref('A'), fetchOptions({ assertAccess } as any))).toEqual({ status: 'cancelled' });
        expect(deps.targetBase).not.toHaveBeenCalled();
        // Excluded while it waited for its turn.
        let allowed = true;
        const later = library.fetch(ref('B'), fetchOptions({ assertAccess: () => { if (!allowed) throw new Error('x'); } } as any));
        allowed = false;
        expect(await later).toEqual({ status: 'cancelled' });
        expect(attempts).toHaveLength(0);
    });

    it('lets an attempt navigate only while the link and the paper are still allowed', async () => {
        const { library, setRespond } = setup();
        let allowed = true;
        const seen: boolean[] = [];
        setRespond(async (input: any) => {
            seen.push(input.mayLoad());
            allowed = false;
            seen.push(input.mayLoad());
            library.disconnect();
            seen.push(input.mayLoad());
            return { status: 'pdf', bytes: new Uint8Array([1]), url: 'u', host: null };
        });
        const result = await library.fetch(ref('A'), fetchOptions({ assertAccess: () => { if (!allowed) throw new Error('x'); } } as any));
        expect(seen).toEqual([true, false, false]);
        expect(result).toEqual({ status: 'cancelled' });
    });

    it('limits only imports of a run, not imports without one', async () => {
        const { library, attempts } = setup();
        for (let n = 0; n < LIBRARY_RUN_LIMIT + 1; n++) await library.fetch(ref(`K${n}`), fetchOptions({ runId: undefined } as any));
        expect(attempts).toHaveLength(LIBRARY_RUN_LIMIT + 1);
    });

    it('reports an attempt that ran out of time as no PDF', async () => {
        let expire!: () => void;
        const delay = vi.fn(async (ms: number) => {
            if (ms === LIBRARY_ATTEMPT_BUDGET_MS) return new Promise<void>((resolve) => { expire = resolve; });
        });
        const { library, setRespond } = setup({ delay });
        setRespond(({ signal }: any) => new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve({ status: 'failed', reason: 'sign_in_failed', host: 'www.publisher.com' }));
        }));
        const result = library.fetch(ref('A'), fetchOptions());
        await flush();
        expire();
        expect(await result).toEqual({ status: 'failed', reason: 'no_pdf', host: 'www.publisher.com', detail: 'timed_out' });
    });

    it('turns a failing attempt into no PDF', async () => {
        const { library, setRespond } = setup();
        setRespond(async () => { throw new Error('boom'); });
        expect(await library.fetch(ref('A'), fetchOptions())).toEqual({ status: 'failed', reason: 'no_pdf', host: null });
    });

    it("runs a window's attempt in the caller's browser, counted, paced and within the daily limit", async () => {
        const { library, attempts, setDaily, daily, deps } = setup();
        const browse = vi.fn(async () => ({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/a.pdf', host: null }) as LibraryAttemptResult);
        await library.fetch(ref('A'), fetchOptions());
        vi.mocked(deps.delay).mockClear();
        const result = await library.exclusive(() => library.attemptHere(ref('W'), { doi: DOI, signal: new AbortController().signal }, browse));
        expect(result.status).toBe('pdf');
        expect(attempts).toHaveLength(1);
        expect(browse).toHaveBeenCalledWith(expect.objectContaining({ url: libraryArticleLink(PREFIX, DOI), gateway: OPENATHENS_GATEWAY, doi: DOI, targetBase: 'publisher.com' }));
        // Spaced after the hidden attempt at the same publisher, and with no budget of its own.
        expect(deps.delay).toHaveBeenCalledWith(LIBRARY_PACE_MS);
        expect(deps.delay).not.toHaveBeenCalledWith(LIBRARY_ATTEMPT_BUDGET_MS);
        expect(daily()?.count).toBe(2);
        expect(library.outcome(ref('W'))).toBe('added');

        setDaily({ date: '2026-12-03', count: LIBRARY_DAILY_LIMIT });
        browse.mockClear();
        const refused = await library.attemptHere(ref('X'), { doi: DOI, signal: new AbortController().signal }, browse);
        expect(refused).toMatchObject({ status: 'failed', reason: 'library_limit' });
        expect(browse).not.toHaveBeenCalled();
        expect(library.outcome(ref('X'))).toBe('daily_limit');
        // The window counts both: the refused paper with why it wasn't tried; each without a title goes by its DOI.
        expect(library.snapshot().session.results).toEqual([
            { title: DOI, outcome: 'added' },
            { title: DOI, outcome: 'daily_limit' },
        ]);
    });

    it('stops listening to a paper whose wait the sign-in ended', async () => {
        const { library, setRespond } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'needs_sign_in', host: null }));
        const signal = new AbortController().signal;
        const remove = vi.spyOn(signal, 'removeEventListener');
        await Promise.all([library.fetch(ref('A'), fetchOptions()), library.fetch(ref('B'), fetchOptions({ signal }))]);
        expect(remove).toHaveBeenCalledWith('abort', expect.any(Function));
    });

    it('does nothing for a library that is not connected', async () => {
        const { library, setConfig, attempts } = setup();
        setConfig(null);
        expect(await library.fetch(ref('A'), fetchOptions())).toEqual({ status: 'cancelled' });
        expect(attempts).toHaveLength(0);
    });

    describe('VPN', () => {
        it('saves a VPN in place of the connected link, ending its session', async () => {
            const { library, deps } = setup();
            library.saveVpn('  Humboldt-Universität zu Berlin ');
            expect(deps.saveConfig).toHaveBeenLastCalledWith({ kind: 'vpn', prefix: '', name: 'Humboldt-Universität zu Berlin', confirmed: false });
            expect(deps.clearContainer).toHaveBeenCalled();
            expect(deps.closeAllWindows).toHaveBeenCalled();
            expect(library.snapshot()).toMatchObject({ connected: false, kind: 'vpn', name: 'Humboldt-Universität zu Berlin', state: 'unknown' });
            expect(library.kind()).toBe('vpn');
        });

        it('makes no library attempts and has no links through a VPN', async () => {
            const { library, attempts } = setup();
            library.saveVpn('Example University');
            expect(await library.fetch(ref('A'), fetchOptions())).toEqual({ status: 'cancelled' });
            expect(await library.articleLink(DOI)).toBeNull();
            expect(library.signInLink()).toBeNull();
            expect(attempts).toHaveLength(0);
        });

        it('ignores a VPN without a name', () => {
            const { library, deps } = setup();
            library.saveVpn('   ');
            expect(deps.saveConfig).not.toHaveBeenCalled();
            expect(library.kind()).toBe('openathens');
        });

        it('replaces a VPN with a link on Connect', async () => {
            const { library, deps, windows } = setup();
            library.saveVpn('Example University');
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            expect(deps.saveConfig).toHaveBeenLastCalledWith({ kind: 'openathens', prefix: PREFIX, name: 'Example Library', confirmed: false });
            windows[0].end('user');
            await connecting;
            expect(library.kind()).toBe('openathens');
        });
    });

    describe('sign-in', () => {
        it('confirms a connection once the window returns through OpenAthens', async () => {
            const { library, deps, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            expect(deps.clearContainer).toHaveBeenCalled();
            expect(deps.openWindow).toHaveBeenCalledWith(libraryArticleLink(PREFIX, LIBRARY_TEST_DOI), OPENATHENS_GATEWAY);
            windows[0].visit([
                `${PREFIX}x`, 'https://www.nature.com/articles/x', 'https://login.openathens.net/saml',
                'https://sso.example.edu/login', 'https://login.openathens.net/saml/response', 'https://www.nature.com/articles/x',
            ]);
            expect(await connecting).toBe('signed_in');
            expect(library.connected()).toBe(true);
            expect(library.state()).toBe('live');
            expect(windows[0].libraryWindow.window.close).toHaveBeenCalled();
        });

        it('leaves the link unconfirmed when the article loads without OpenAthens', async () => {
            const { library, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            windows[0].visit([`${PREFIX}x`, 'https://www.nature.com/articles/x'], 3_000);
            expect(await connecting).toBe('unconfirmed');
            expect(library.connected()).toBe(false);
        });

        it('ends Connect at once when the library doesn\'t provide the test article\'s publisher', async () => {
            const { library, deps, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            windows[0].state.html = '<p>Error OA-AP-4032-01: Access denied</p>';
            windows[0].visit([`${PREFIX}x`, 'https://sp.nature.com/saml/login', 'https://login.openathens.net/saml/x']);
            await flush();
            if (library.snapshot().activity) windows[0].end('timeout');
            expect(await connecting).toBe('unconfirmed');
            expect(deps.openWindow).toHaveBeenCalledTimes(1);
        });

        describe('while the test article\'s publisher is down', () => {
            const down: [string, { status: number }] = ['https://secure.nature.com/saml2/authenticate/x', { status: 500 }];
            const connectWhileDown = async () => {
                const harness = setup();
                harness.setConfig(null);
                const connecting = harness.library.connect(PREFIX, 'Example Library');
                await flush();
                harness.windows[0].visit([`${PREFIX}x`, down], 3_000);
                await flush();
                return { ...harness, connecting };
            };

            it('confirms the link at a second publisher', async () => {
                const { library, deps, windows, connecting } = await connectWhileDown();
                expect(deps.openWindow).toHaveBeenLastCalledWith(libraryArticleLink(PREFIX, LIBRARY_FALLBACK_TEST_DOI), OPENATHENS_GATEWAY);
                expect(library.connected()).toBe(false);
                windows[1].visit([
                    `${PREFIX}y`, 'https://oup-sp.sams-sigma.com/Shibboleth.sso/Login', 'https://login.openathens.net/saml',
                    'https://sso.example.edu/login', 'https://login.openathens.net/saml/response', 'https://oup-sp.sams-sigma.com/Shibboleth.sso/SAML2/POST',
                ]);
                expect(await connecting).toBe('signed_in');
                expect(library.snapshot()).toMatchObject({ connected: true, state: 'live', connectOutcome: null });
            });

            it.each([
                ['is down too', 503],
                ['opens without a sign-in', 200],
            ])('reports the outage, not the link, when the second publisher %s', async (_case, status) => {
                const { library, deps, windows, connecting } = await connectWhileDown();
                windows[1].visit([`${PREFIX}y`, [LIBRARY_FALLBACK_TEST_URL, { status }]], 3_000);
                expect(await connecting).toBe('publisher_down');
                expect(deps.openWindow).toHaveBeenCalledTimes(2);
                expect(deps.config()).toMatchObject({ prefix: PREFIX, confirmed: false });
                expect(library.snapshot()).toMatchObject({ connected: false, connectOutcome: 'publisher_down', activity: null });
            });

            it('reports the outage when the library doesn\'t provide the second publisher', async () => {
                const { library, windows, connecting } = await connectWhileDown();
                const page = windows[1];
                page.visit([`${PREFIX}y`, 'https://oup-sp.sams-sigma.com/Shibboleth.sso/Login', 'https://login.openathens.net/saml/x']);
                await flush();
                // OpenAthens's own sign-in: the user may be at it.
                expect(library.snapshot()).toMatchObject({ activity: { step: 'sign_in' } });
                page.state.html = '<p>Error OA-AP-4032-01: Access denied</p>';
                await flush();
                if (library.snapshot().activity) page.end('timeout');
                expect(await connecting).toBe('publisher_down');
            });

            it('keeps the user\'s own closing of the second window as the result', async () => {
                const { windows, connecting } = await connectWhileDown();
                windows[1].end('user');
                expect(await connecting).toBe('closed');
            });

            it('waits for a bot check that answers with a server error', async () => {
                const { library, deps, windows, setConfig } = setup();
                setConfig(null);
                const connecting = library.connect(PREFIX, 'Example Library');
                await flush();
                windows[0].visit([`${PREFIX}x`, [down[0], { status: 503 }]], 60_000);
                windows[0].state.title = 'Just a moment...';
                await flush();
                expect(deps.openWindow).toHaveBeenCalledTimes(1);
                expect(library.snapshot()).toMatchObject({ activity: { step: 'sign_in' } });
                windows[0].end('user');
                expect(await connecting).toBe('closed');
            });

            it('forgets a sign-in prompt, so papers try their own publishers', async () => {
                const { library, windows, setRespond } = setup();
                setRespond(async () => ({ status: 'failed', reason: 'needs_sign_in', host: null }));
                await library.fetch(ref('A'), fetchOptions());
                expect(library.state()).toBe('needs_sign_in');
                const signingIn = library.signIn(library.signInLink()!);
                await flush();
                windows[0].visit([`${PREFIX}x`, down], 3_000);
                expect(await signingIn).toBe('publisher_down');
                expect(library.state()).toBe('unknown');
                expect(library.connected()).toBe(true);
            });
        });

        it('stops using a previously confirmed link when the redirector disables it', async () => {
            const { library, windows, attempts } = setup();
            const signingIn = library.signIn(library.signInLink()!);
            await flush();
            windows[0].visit([`${PREFIX}x`], 2_000);
            windows[0].state.response = { url: `${PREFIX}x`, status: 403 };
            expect(await signingIn).toBe('not_enabled');
            expect(library.snapshot()).toMatchObject({ connected: false, connectOutcome: 'not_enabled', state: 'unknown' });
            expect(library.signInLink()).toBeNull();
            expect(await library.fetch(ref('A'), fetchOptions())).toMatchObject({ status: 'cancelled' });
            expect(attempts).toHaveLength(0);
            library.disconnect();
            expect(library.snapshot().connectOutcome).toBeNull();
        });

        it('drops a queued sign-in when the saved library changes before the window opens', async () => {
            const { library, windows } = setup();
            const signingIn = library.signIn(library.signInLink()!);
            library.saveVpn('New University');
            expect(await signingIn).toBe('closed');
            expect(windows).toHaveLength(0);
            expect(library.snapshot()).toMatchObject({ kind: 'vpn', connectOutcome: null });
        });

        it('releasing an older job never admits papers behind a newer queued sign-in', async () => {
            const { library } = setup();
            const older = library.holdForSignIn();
            const newer = library.holdForSignIn();
            library.releaseSignIn(older);
            library.releaseSignIn(older);
            expect(await library.fetch(ref('A'), clickOptions())).toMatchObject({ status: 'failed', reason: 'needs_sign_in' });
            library.releaseSignIn(newer);
            expect((await library.fetch(ref('B'), fetchOptions())).status).toBe('pdf');
        });

        it('keeps a replacement sign-in on hold while the stale one leaves the queue', async () => {
            const { library, windows } = setup();
            const first = library.signIn(library.signInLink()!);
            const next = library.connect(PREFIX, 'New library');
            expect(await first).toBe('closed');
            await flush();
            expect(windows).toHaveLength(1);
            windows[0].end('timeout');
            expect(await next).toBe('timed_out');
            expect(library.snapshot()).toMatchObject({ name: 'New library', connectOutcome: 'timed_out' });
        });

        it('ends a Connect that OpenAthens\'s redirector turns away, and keeps that result', async () => {
            const { library, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            // "The redirector is not enabled for the specified customer domain."
            windows[0].visit([`${PREFIX}x`], 2_000);
            windows[0].state.response = { url: `${PREFIX}x`, status: 403 };
            expect(await connecting).toBe('not_enabled');
            expect(library.connected()).toBe(false);
            expect(library.snapshot().connectOutcome).toBe('not_enabled');
            expect(windows[0].libraryWindow.window.close).toHaveBeenCalled();
        });

        it('reads only the redirector\'s own refusal as one', () => {
            expect(isRedirectorRefusal({ url: `${PREFIX}x`, status: 403 })).toBe(true);
            expect(isRedirectorRefusal({ url: `${PREFIX}x`, status: 302 })).toBe(false);
            expect(isRedirectorRefusal({ url: `${PREFIX}x`, status: 404 })).toBe(false);
            // A bot check in front of the redirector says nothing about the organisation.
            expect(isRedirectorRefusal({ url: `${PREFIX}x`, status: 403, challenged: true })).toBe(false);
            expect(isRedirectorRefusal({ url: 'https://ezproxy.lib.example.edu/login?url=x', status: 403 })).toBe(false);
            expect(isRedirectorRefusal({ url: 'https://login.openathens.net/auth', status: 403 })).toBe(false);
            expect(isRedirectorRefusal(null)).toBe(false);
        });

        it('waits on a redirector page that is still loading or answered as usual', async () => {
            const { library, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            windows[0].visit([`${PREFIX}x`], 500);
            windows[0].state.response = { url: `${PREFIX}x`, status: 403 };
            await flush();
            // A bot check in front of the redirector, known by its title.
            windows[0].state.quiet = 2_000;
            windows[0].state.title = 'Just a moment...';
            await flush();
            windows[0].state.title = '';
            windows[0].state.quiet = 2_000;
            windows[0].state.response = { url: `${PREFIX}x`, status: 200 };
            await flush();
            windows[0].end('user');
            expect(await connecting).toBe('closed');
        });

        it('does not take a page this sign-in did not load as the sign-in\'s result', async () => {
            const { library, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            // A reused window still shows the previous publisher page; the new chain has only reached the redirector.
            windows[0].visit([`${PREFIX}x`], 3_000);
            windows[0].state.location = 'https://www.publisher.com/previous';
            await flush();
            windows[0].end('user');
            expect(await connecting).toBe('closed');
        });

        it('waits while the window sits at the university sign-in, until the user closes it', async () => {
            const { library, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            windows[0].visit([`${PREFIX}x`, 'https://login.openathens.net/saml', 'https://sso.example.edu/login'], 60_000);
            await flush();
            windows[0].end('user');
            expect(await connecting).toBe('closed');
            expect(library.connected()).toBe(false);
        });

        it('keeps how a Connect ended until the next Connect or a disconnect, for Settings reopened later', async () => {
            const { library, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            expect(library.snapshot().connectOutcome).toBeNull();
            windows[0].end('user');
            expect(await connecting).toBe('closed');
            expect(library.snapshot().connectOutcome).toBe('closed');

            const again = library.connect(PREFIX, 'Example Library');
            await flush();
            // A new Connect starts without the old result.
            expect(library.snapshot().connectOutcome).toBeNull();
            windows[1].visit([
                `${PREFIX}x`, 'https://www.nature.com/articles/x', 'https://login.openathens.net/saml',
                'https://sso.example.edu/login', 'https://login.openathens.net/saml/response', 'https://www.nature.com/articles/x',
            ]);
            expect(await again).toBe('signed_in');
            expect(library.snapshot().connectOutcome).toBeNull();

            const third = library.connect(PREFIX, 'Example Library');
            await flush();
            windows[2].end('user');
            await third;
            library.disconnect();
            expect(library.snapshot().connectOutcome).toBeNull();
        });

        it('reports a window whose time ran out', async () => {
            const { library, windows } = setup();
            const signingIn = library.signIn('https://go.openathens.net/x');
            await flush();
            windows[0].end('timeout');
            expect(await signingIn).toBe('timed_out');
        });

        it('refuses papers while a sign-in holds the queue, then lets them through', async () => {
            const { library, windows } = setup();
            const signingIn = library.signIn('https://go.openathens.net/x');
            expect(await library.fetch(ref('A'), clickOptions())).toMatchObject({ status: 'failed', reason: 'needs_sign_in' });
            await flush();
            windows[0].visit(['https://www.nature.com/a', 'https://login.openathens.net/x', 'https://www.nature.com/a']);
            expect(await signingIn).toBe('signed_in');
            expect(library.outcome(ref('A'))).toBeUndefined();
            expect((await library.fetch(ref('B'), fetchOptions())).status).toBe('pdf');
        });

        it('connects an EZproxy link once the proxy starts a session, on the test article\'s own address', async () => {
            const ez = 'https://login.ezproxy.lib.example.edu/login?url=';
            const { library, deps, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(ez, 'Example Library');
            await flush();
            expect(deps.openWindow).toHaveBeenCalledWith(`${ez}${LIBRARY_TEST_URL}`, expect.objectContaining({ kind: 'ezproxy' }));
            windows[0].visit([[`${ez}x`, { status: 200, cookies: { sent: [], set: [] } }]], 60_000);
            await flush();
            expect(library.connected()).toBe(false);
            windows[0].visit([
                [`${ez}x`, { status: 302, cookies: { sent: [], set: ['ezproxy'] } }],
                ['https://www-nature-com.ezproxy.lib.example.edu/articles/x', { status: 200, cookies: { sent: ['ezproxy'], set: [] } }],
            ]);
            expect(await connecting).toBe('signed_in');
            expect(library.connected()).toBe(true);
            expect(library.snapshot().kind).toBe('ezproxy');
        });

        it('does not take an EZproxy session that ended as signed in while its sign-in form shows', async () => {
            const ez = 'https://login.ezproxy.lib.example.edu/login?url=';
            const { library, windows, setConfig } = setup();
            setConfig({ kind: 'ezproxy', prefix: ez, name: 'Example Library', confirmed: true });
            const signingIn = library.signIn(library.signInLink()!);
            await flush();
            // A proxied host sends the browser to the sign-in; the old session cookie still goes along.
            windows[0].state.html = '<form action="/login" method="post"><input type="text" name="user"></form>';
            windows[0].visit([
                ['https://www-nature-com.ezproxy.lib.example.edu/articles/x', { status: 302, cookies: { sent: ['ezproxy'], set: [] } }],
                [`${ez}x`, { status: 200, cookies: { sent: ['ezproxy'], set: [] } }],
            ], 60_000);
            await flush();
            windows[0].end('user');
            expect(await signingIn).toBe('closed');
        });

        it("takes an EZproxy session that is still good as signed in on the proxy's page about a site it doesn't proxy", async () => {
            const ez = 'https://login.ezproxy.lib.example.edu/login?url=';
            const { library, windows, setConfig } = setup();
            setConfig({ kind: 'ezproxy', prefix: ez, name: 'Example Library', confirmed: true });
            const signingIn = library.signIn(library.signInLink()!);
            await flush();
            windows[0].state.html = '<title>Host Needed</title><p>To allow this site, the administrator must add it.</p>';
            windows[0].visit([[`${ez}x`, { status: 200, cookies: { sent: ['ezproxy'], set: [] } }]]);
            expect(await signingIn).toBe('signed_in');
            expect(library.state()).toBe('live');
        });

        it.each([true, false])('preserves who closed sign-in before the next poll (user first=%s)', async (userFirst) => {
            const { library, windows } = setup();
            const result = library.signInHere('https://go.openathens.net/x');
            if (userFirst) windows[0].end('user');
            library.closeWindow();
            expect(await result).toMatchObject({ outcome: 'closed', closedByBeaver: !userFirst });
        });

        it('keeps the window open after signInHere succeeds, for the caller', async () => {
            const { library, windows } = setup();
            const result = library.exclusive(() => library.signInHere('https://go.openathens.net/x'));
            await flush();
            windows[0].visit(['https://www.nature.com/a', 'https://login.openathens.net/x', 'https://www.nature.com/a']);
            const { outcome, window } = await result;
            expect(outcome).toBe('signed_in');
            expect(library.snapshot().session.signedIn).toBe(true);
            expect(window).toBe(windows[0].libraryWindow);
            expect(windows[0].libraryWindow.window.close).not.toHaveBeenCalled();
        });
    });

    it('forgets the link, the session and the outcomes on disconnect', async () => {
        const { library, deps } = setup();
        await library.fetch(ref('A'), fetchOptions());
        library.disconnect();
        expect(deps.saveConfig).toHaveBeenLastCalledWith(null);
        expect(deps.clearContainer).toHaveBeenCalled();
        expect(library.outcome(ref('A'))).toBeUndefined();
        expect(library.connected()).toBe(false);
    });

    it('closes the library window at once on disconnect, before clearing the container', async () => {
        const { library, deps } = setup();
        library.openWindow('about:blank');
        library.disconnect();
        expect(deps.closeAllWindows).toHaveBeenCalledTimes(1);
        expect((deps.closeAllWindows as any).mock.invocationCallOrder[0])
            .toBeLessThan((deps.clearContainer as any).mock.invocationCallOrder[0]);
    });

    it('publishes why a paper got no PDF, until its next attempt says otherwise', async () => {
        const { library, setRespond } = setup();
        setRespond(async () => ({ status: 'failed', reason: 'no_pdf', host: 'www.publisher.com', detail: 'pdf_link_refused' }));
        await library.fetch(ref('A'), fetchOptions());
        expect(library.snapshot()).toMatchObject({ outcomes: { '1-A': 'no_pdf' }, details: { '1-A': 'pdf_link_refused' } });

        setRespond(async () => ({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'www.publisher.com' }));
        await library.fetch(ref('A'), fetchOptions());
        expect(library.snapshot().details).toEqual({});
    });

    it('publishes its queue and outcomes', async () => {
        const { library, published } = setup();
        await library.fetch(ref('A'), fetchOptions());
        expect(published.some((s) => s.running === '1-A')).toBe(true);
        expect(published[published.length - 1]).toMatchObject({ connected: true, name: 'Example Library', state: 'live', outcomes: { '1-A': 'added' } });
    });
});

describe('university sign-in (SAML)', () => {
    const IDP = 'https://shib-idp.cms.hu-berlin.de/idp/shibboleth';
    const SSO = 'shib-idp.cms.hu-berlin.de';
    const LINK = `saml:${SSO}|${IDP}`;
    const enc = encodeURIComponent;

    describe('saved link', () => {
        it('is saved as one string, and never accepted from the manual link field', () => {
            expect(samlLink({ entityId: IDP, ssoHosts: [' SHIB-IDP.cms.hu-berlin.de ', SSO] })).toBe(LINK);
            expect(parseSamlLink(LINK)).toEqual({ entityId: IDP, ssoHosts: [SSO] });
            expect(parseLibraryLink(LINK)).toMatchObject({ ok: false });
            expect(parseSavedLink(LINK)).toMatchObject({ ok: true, kind: 'saml', prefix: LINK });
            expect(libraryLinkKind(LINK)).toBe('saml');
            expect(libraryLinkPlace(LINK)).toBe(SSO);
        });

        it('refuses an IdP it could not store', () => {
            expect(samlLink({ entityId: IDP, ssoHosts: ['not a host'] })).toBeNull();
            expect(samlLink({ entityId: 'has space', ssoHosts: [SSO] })).toBeNull();
            expect(parseSamlLink('saml:|x')).toBeNull();
        });
    });

    describe('direct links', () => {
        const link = (doi: string, target?: string | null) => samlDirectLink(IDP, doi, target);

        it('sends Elsevier papers to ScienceDirect through Elsevier\'s institution login', () => {
            expect(link('10.1016/j.x.2026.1', 'https://linkinghub.elsevier.com/retrieve/pii/S0001234526000012')).toEqual({
                site: 'elsevier',
                article: 'https://www.sciencedirect.com/science/article/pii/S0001234526000012',
                url: `https://auth.elsevier.com/ShibAuth/institutionLogin?entityID=${enc(IDP)}&appReturnURL=${
                    enc('https://www.sciencedirect.com/science/article/pii/S0001234526000012')}`,
            });
        });

        it('uses Atypon\'s sign-on start on the publisher\'s own site', () => {
            expect(link('10.1111/a.1', 'https://onlinelibrary.wiley.com/doi/10.1111/a.1')?.url)
                .toBe(`https://onlinelibrary.wiley.com/action/ssostart?idp=${enc(IDP)}&redirectUri=${enc('/doi/10.1111/a.1')}`);
            expect(link('10.1029/x', 'https://agupubs.onlinelibrary.wiley.com/doi/10.1029/x')).toMatchObject({ site: 'wiley' });
            expect(link('10.1177/1', 'https://journals.sagepub.com/doi/10.1177/1')?.url)
                .toBe(`https://journals.sagepub.com/action/ssostart?idp=${enc(IDP)}&redirectUri=${enc('https://journals.sagepub.com/doi/10.1177/1')}`);
            // Without a registered target, from the DOI where its address is predictable.
            expect(link('10.1080/0001', null)?.url)
                .toBe(`https://www.tandfonline.com/action/ssostart?idp=${enc(IDP)}&redirectUri=${enc('/doi/full/10.1080/0001')}`);
        });

        it('starts INFORMS sign-in with the article path, including when only the DOI is available', () => {
            const article = 'https://pubsonline.informs.org/doi/10.1287/mnsc.2023.4695';
            for (const target of [article, null]) {
                expect(link('10.1287/mnsc.2023.4695', target)).toEqual({
                    site: 'informs', article,
                    url: `https://pubsonline.informs.org/action/ssostart?idp=${enc(IDP)}&redirectUri=${enc('/doi/10.1287/mnsc.2023.4695')}`,
                });
            }
            expect(link('10.1287/mnsc.2023.4695', 'https://pubsonline.informs.org.example.com/doi/x')).toBeNull();
        });

        it('covers Springer Nature, OUP, JSTOR and IEEE in their own forms', () => {
            expect(link('10.1038/s41586-020-2649-2', null)?.url)
                .toBe(`https://fsso.springer.com/saml/login?idp=${enc(IDP)}&targetUrl=${enc('https://www.nature.com/articles/s41586-020-2649-2')}`);
            const oup = link('10.1093/x', 'https://academic.oup.com/j/article/1/2/3/456');
            expect(oup?.url.startsWith(`https://oup-sp.sams-sigma.com/Shibboleth.sso/Login?entityID=${enc(IDP)}&target=`)).toBe(true);
            expect(decodeURIComponent(decodeURIComponent(decodeURIComponent(oup!.url.split('target=')[1])))).toContain('dest=/j/article/1/2/3/456');
            expect(link('10.2307/1', 'https://www.jstor.org/stable/1?origin=crossref')?.url)
                .toBe(`https://shibbolethsp.jstor.org/start?entityID=${enc(IDP)}&site=jstor&dest=${enc('/stable/1')}`);
            expect(link('10.1109/x', 'https://ieeexplore.ieee.org/document/1/')?.url)
                .toBe(`https://ieeexplore.ieee.org/servlet/wayf.jsp?entityId=${enc(IDP)}&url=${enc('https://ieeexplore.ieee.org/document/1/')}`);
        });

        it('loads a Cambridge article after its sign-in returns to the homepage', () => {
            const article = 'https://www.cambridge.org/core/product/identifier/S1/type/journal_article';
            expect(link('10.1017/S1', article)).toMatchObject({ site: 'cambridge', next: article });
        });

        it('has no link at a publisher without a direct link', () => {
            expect(link('10.1000/xyz123', 'https://www.publisher.com/x')).toBeNull();
            expect(link('10.1000/xyz123', null)).toBeNull();
            expect(libraryPaperLink(LINK, '10.1000/xyz123', null)).toBeNull();
            expect(libraryPaperLink(PREFIX, '10.1000/xyz123', null)).toEqual({ url: libraryArticleLink(PREFIX, '10.1000/xyz123'), site: null });
        });
    });

    describe('redirect chain', () => {
        const push = (chain: RedirectChain, urls: string[]) => urls.map((url) => chain.push(url));

        it('reads the publisher, the university\'s sign-in and the return', () => {
            const chain = new RedirectChain(libraryGateway(LINK));
            expect(push(chain, [
                'https://fsso.springer.com/saml/login?idp=x',
                `https://${SSO}/idp/profile/SAML2/Redirect/SSO`,
                'https://fsso.springer.com/saml/acs',
            ])).toEqual(['before', 'idp', 'returned']);
            expect(chain.signedIn).toBe(false);
            chain.push(LIBRARY_TEST_URL, { status: 200 });
            expect(chain.signedIn).toBe(true);
            chain.push(LIBRARY_TEST_URL, { status: 302 });
            expect(chain.signedIn).toBe(false);
        });

        it('takes Wiley\'s account service on the way as the publisher\'s', () => {
            const chain = new RedirectChain(libraryGateway(LINK));
            expect(push(chain, [
                'https://onlinelibrary.wiley.com/action/ssostart', 'https://wiley.scienceconnect.io/api/oauth/authorize',
                'https://onlinelibrary.wiley.com/action/oidcCallback',
            ])).toEqual(['before', 'before', 'before']);
        });

        it('fails closed: any other host before the return is the university\'s', () => {
            const chain = new RedirectChain(libraryGateway(LINK));
            expect(push(chain, ['https://auth.elsevier.com/ShibAuth/institutionLogin', 'https://cas.hu-berlin.de/login']))
                .toEqual(['before', 'idp']);
            expect(chain.reachedIdp).toBe(true);
        });

        it('takes only a university press\'s own host as the publisher\'s, not the rest of its university\'s domain', () => {
            const chain = new RedirectChain(libraryGateway('saml:shibboleth.uchicago.edu|urn:mace:incommon:uchicago.edu'));
            expect(push(chain, ['https://www.journals.uchicago.edu/action/ssostart', 'https://login.uchicago.edu/cas'])).toEqual(['before', 'idp']);
            expect(chain.blocksRequest('login.uchicago.edu', true)).toBe(true);
        });

        it('takes an IdP on a publisher\'s domain as the sign-in, and only a redirect elsewhere after the return as the publisher\'s', () => {
            const chain = new RedirectChain(libraryGateway('saml:shibboleth.uchicago.edu|urn:mace:incommon:uchicago.edu'));
            expect(push(chain, [
                'https://www.journals.uchicago.edu/action/ssostart',
                'https://shibboleth.uchicago.edu/idp/profile/SAML2/POST/SSO',
                'https://www.journals.uchicago.edu/action/saml2post',
            ])).toEqual(['before', 'idp', 'returned']);
            expect(chain.push('https://pdf.cdn.example.net/x', { status: 302 })).toBe('returned');
            // A page elsewhere may be the university's sign-in on a host the saved sign-in doesn't know.
            expect(chain.push('https://sso.university.example.edu/new', { status: 200 })).toBe('idp');
            expect(chain.push('https://shibboleth.uchicago.edu/idp/profile/SAML2/POST/SSO')).toBe('idp');
        });

        it('never lets an unattended request reach the IdP, and reports no university host', () => {
            const gateway = libraryGateway(LINK);
            const chain = new RedirectChain(gateway);
            expect(chain.blocksRequest(SSO)).toBe(true);
            expect(chain.blocksRequest('challenges.cloudflare.com')).toBe(false);
            // A sign-in host the metadata didn't list must not receive a redirect either.
            chain.push('https://auth.elsevier.com/ShibAuth/institutionLogin');
            expect(chain.blocksRequest('cas.hu-berlin.de', true)).toBe(true);
            expect(chain.blocksRequest('cdn.example.net', false)).toBe(false);
            expect(chain.blocksRequest('www.sciencedirect.com', true)).toBe(false);
            for (const url of [`https://${SSO}/sso`, 'https://www.sciencedirect.com/science/article/pii/X']) chain.push(url);
            chain.reachedArticle();
            expect(chain.blocksRequest('pdf.sciencedirectassets.com', true)).toBe(false);
            expect(chain.blocksRequest(SSO, true)).toBe(true);
            expect(gateway.publisherHost(SSO)).toBeNull();
            expect(gateway.publisherHost('cas.hu-berlin.de')).toBeNull();
            expect(gateway.publisherHost('www.sciencedirect.com')).toBe('www.sciencedirect.com');
        });

        it('allows only Oxford’s exact PDF host after reaching its article, and never a configured sign-in host', () => {
            const pdf = 'watermark.silverchair.com';
            const chain = new RedirectChain(libraryGateway(LINK));
            chain.push('https://academic.oup.com/journal/article/1');
            expect(chain.blocksRequest(pdf, true)).toBe(true);
            chain.reachedArticle();
            expect(chain.blocksRequest(pdf, true)).toBe(false);
            expect(chain.blocksRequest('watermark.silverchair.com.example', true)).toBe(true);
            expect(chain.blocksRequest('pdf.sciencedirectassets.com', true)).toBe(true);
            const signIn = new RedirectChain(libraryGateway(`saml:${pdf}|urn:example:university`));
            signIn.push('https://academic.oup.com/journal/article/1');
            signIn.reachedArticle();
            expect(signIn.blocksRequest(pdf, true)).toBe(true);
        });

        it('lets the publisher load its PDF from elsewhere once its own session reached the article', () => {
            const chain = new RedirectChain(libraryGateway(LINK));
            chain.push('https://auth.elsevier.com/ShibAuth/institutionLogin');
            chain.push('https://www.sciencedirect.com/science/article/pii/X');
            expect(chain.blocksRequest('pdf.sciencedirectassets.com', true)).toBe(true);
            chain.reachedArticle();
            expect(chain.blocksRequest('login.unlisted.example', true)).toBe(true);
            expect(chain.blocksRequest('pdf.sciencedirectassets.com.example', true)).toBe(true);
            expect(chain.blocksRequest('pdf.sciencedirectassets.com', true)).toBe(false);
            expect(chain.push('https://pdf.sciencedirectassets.com/x', { status: 302 })).toBe('returned');
            expect(chain.blocksRequest(SSO, true)).toBe(true);
        });

        it('counts a sign-in that starts at Microsoft as the university\'s, and the publisher after it as the return', () => {
            const chain = new RedirectChain(libraryGateway('saml:login.microsoftonline.com|https://sts.windows.net/x/'));
            expect([
                'https://fsso.springer.com/saml/login', 'https://login.microsoftonline.com/x/saml2', 'https://www.nature.com/articles/x',
            ].map((url) => chain.push(url, { status: 200 }))).toEqual(['before', 'idp', 'returned']);
            expect(chain.signedIn).toBe(true);
        });

        describe('a sign-in that turns the publisher away', () => {
            type Hop = [string, number];
            const read = (ssoHosts: string, hops: Hop[]) => {
                const chain = new RedirectChain(libraryGateway(`saml:${ssoHosts}|urn:example:university`));
                for (const [url, status] of hops) chain.push(url, { status });
                return chain;
            };

            it.each<[string, string, Hop[]]>([
                ['SURFconext, after a redirect on the hub', 'engine.surfconext.nl', [
                    ['https://oup-sp.sams-sigma.com/Shibboleth.sso/Login?entityID=x', 302],
                    ['https://engine.surfconext.nl/authentication/idp/single-sign-on/key:1/abc', 302],
                    ['https://engine.surfconext.nl/authentication/feedback/unknown-preselected-idp', 400],
                ]],
                ['WAYF, with an empty server error', 'birk.wayf.dk', [
                    ['https://shibbolethsp.jstor.org/start?entityID=x', 302],
                    ['https://shibbolethsp.jstor.org/Shibboleth.sso/Login?entityID=x', 302],
                    ['https://birk.wayf.dk/birk3/id.ku.dk/nidp/saml2/sso?SAMLRequest=x', 500],
                ]],
                ['Feide, a hub that is the IdP itself', 'idp.feide.no', [
                    ['https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', 302],
                    ['https://idp.feide.no/simplesaml/saml2/idp/SSOService.php?SAMLRequest=x', 500],
                ]],
                ['Microsoft as the sign-on host', 'login.microsoftonline.com', [
                    ['https://fsso.springer.com/saml/login?idp=x', 302],
                    ['https://login.microsoftonline.com/x/saml2', 400],
                ]],
            ])('reads %s as a refusal', (_name, sso, hops) => {
                const chain = read(sso, hops);
                expect(chain.refusedSignIn).toBe(true);
                expect(chain.phase).toBe('idp');
                expect(chain.signedIn).toBe(false);
            });

            it.each<[string, string, Hop[]]>([
                ['a hub handing on to the university\'s own sign-in (WAYF to Microsoft)', 'birk.wayf.dk', [
                    ['https://fsso.springer.com/saml/login?idp=x', 302],
                    ['https://birk.wayf.dk/birk3/id.ku.dk/nidp/saml2/sso?SAMLRequest=x', 302],
                    ['https://login.microsoftonline.com/x/saml2', 200],
                ]],
                ['an error after the sign-in showed its page', 'idp.example.edu', [
                    ['https://fsso.springer.com/saml/login?idp=x', 302],
                    ['https://idp.example.edu/login', 200],
                    ['https://idp.example.edu/login', 500],
                ]],
                ['an authentication challenge', 'idp.example.edu', [['https://idp.example.edu/sso', 401]]],
                ['a temporary outage', 'idp.example.edu', [['https://idp.example.edu/sso', 503]]],
                ['an error off the sign-on hosts', 'idp.example.edu', [
                    ['https://idp.example.edu/sso', 302],
                    ['https://cas.example.edu/login', 500],
                ]],
                ['an error on the publisher\'s side', 'idp.example.edu', [
                    ['https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', 500],
                ]],
                ['an error once the chain came back to the publisher', 'idp.example.edu', [
                    ['https://fsso.springer.com/saml/login?idp=x', 302],
                    ['https://idp.example.edu/sso', 302],
                    ['https://fsso.springer.com/saml/acs', 302],
                    ['https://idp.example.edu/sso', 400],
                ]],
            ])('doesn\'t read %s as a refusal', (_name, sso, hops) => {
                expect(read(sso, hops).refusedSignIn).toBe(false);
            });

            it('doesn\'t read a bot check on the sign-on host as a refusal', () => {
                const chain = new RedirectChain(libraryGateway(LINK));
                chain.push(`https://${SSO}/sso`, { status: 403, challenged: true });
                expect(chain.refusedSignIn).toBe(false);
            });
        });

        it('knows a publisher page reached without the sign-in', () => {
            const chain = new RedirectChain(libraryGateway(LINK));
            chain.push('https://www.science.org/action/ssostart?idp=x');
            expect(chain.bypassedSignIn('www.science.org')).toBe(true);
            chain.push(`https://${SSO}/sso`);
            expect(chain.bypassedSignIn('www.science.org')).toBe(false);
        });
    });

    describe('LibraryAccess', () => {
        beforeEach(() => vi.clearAllMocks());
        const WILEY = '10.1111/a';
        const SPRINGER = '10.1007/b';
        const connected = (overrides: Partial<LibraryAccessDeps> = {}) => {
            const harness = setup(overrides);
            harness.setConfig({ kind: 'saml', prefix: LINK, name: 'HU Berlin', confirmed: true });
            return harness;
        };

        it('ends a paper Beaver has no direct link for at once, uncounted', async () => {
            const { library, attempts, daily } = connected();
            expect(await library.fetch(ref('A'), fetchOptions())).toEqual({ status: 'failed', reason: 'no_pdf', host: null, detail: 'no_direct_link' });
            expect(attempts).toHaveLength(0);
            expect(daily()).toBeNull();
            expect(library.outcome(ref('A'))).toBe('no_pdf');
            expect(await library.articleLink(DOI)).toBeNull();
        });

        it('preserves a supported sign-in link at the daily limit and requires a target for the DOI fallback', async () => {
            const { library } = connected({ targetBase: async () => null });
            expect(await library.articleLink(WILEY, 'daily_limit')).toBe(samlDirectLink(IDP, WILEY)?.url);
            expect(await library.articleLink(DOI, 'daily_limit')).toBeNull();
        });

        it('keeps a failed article lookup retryable at the daily limit', async () => {
            const targetBase = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce('publisher.example');
            const { library } = connected({ targetBase });
            const doi = '10.8123/article#1';
            expect(await library.articleLink(doi, 'daily_limit')).toBeNull();
            expect(await library.articleLink(doi, 'daily_limit')).toBe('https://doi.org/10.8123/article%231');
        });

        it('drops the daily-limit article link if the connection changes during lookup', async () => {
            const { library, setConfig } = connected();
            const pending = library.articleLink(DOI, 'daily_limit');
            library.disconnect();
            setConfig({ kind: 'openathens', prefix: PREFIX, name: 'Example Library', confirmed: true });
            expect(await pending).toBeNull();
        });

        it('releases queued imports and turns away new ones only while a paper is signing in', async () => {
            const { library } = connected();
            const options = { ...clickOptions(), doi: WILEY };
            const other = fetchOptions({ doi: SPRINGER });
            let step!: LibraryAttemptInput['onStep'];
            let finish!: () => void;
            const running = library.exclusive(() => library.attemptHere(ref('A'), options, ({ onStep }) =>
                new Promise<LibraryAttemptResult>((resolve) => {
                    step = onStep;
                    finish = () => resolve({ status: 'failed', reason: 'no_pdf', host: null });
                })));
            const queued = library.fetch(ref('B'), other);
            await flush();
            expect(library.snapshot().waiting).toEqual(['1-B']);
            step('sign_in', { host: null });
            expect(library.snapshot().waiting).toEqual([]);
            expect(await queued).toMatchObject({ reason: 'needs_sign_in' });
            expect(await library.fetch(ref('C'), other)).toMatchObject({ reason: 'needs_sign_in' });
            step('article', { host: 'onlinelibrary.wiley.com' });
            const resumed = library.fetch(ref('D'), other);
            await flush();
            expect(library.snapshot().waiting).toEqual(['1-D']);
            finish();
            await running;
            expect((await resumed).status).toBe('pdf');
        });

        it('tries the direct link, and leaves only that publisher to the window once it reached the sign-in', async () => {
            const { library, attempts, setRespond, deps } = connected();
            setRespond(async ({ doi }) => (doi === WILEY
                ? { status: 'failed', reason: 'needs_sign_in', host: null }
                : { status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'link.springer.com' }));
            expect(await library.fetch(ref('A'), fetchOptions({ doi: WILEY }))).toMatchObject({ reason: 'needs_sign_in' });
            expect((deps.attempt as any).mock.calls[0][0]).toMatchObject({
                url: `https://onlinelibrary.wiley.com/action/ssostart?idp=${enc(IDP)}&redirectUri=${enc(`/doi/${WILEY}`)}`,
            });
            expect(library.state()).not.toBe('needs_sign_in');
            expect(await library.fetch(ref('B'), fetchOptions({ doi: WILEY }))).toMatchObject({ reason: 'needs_sign_in' });
            expect(attempts).toHaveLength(1);
            expect((await library.fetch(ref('C'), fetchOptions({ doi: SPRINGER }))).status).toBe('pdf');
            expect(attempts).toHaveLength(2);
            expect(library.snapshot().outcomes).toMatchObject({ '1-A': 'needs_sign_in', '1-B': 'needs_sign_in' });

            // The window gets one there: unattended attempts use the publisher's session again.
            const browse = vi.fn(async () => ({ status: 'pdf' as const, bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'onlinelibrary.wiley.com' }));
            expect((await library.exclusive(() => library.attemptHere(ref('B'), { doi: WILEY, signal: new AbortController().signal }, browse))).status).toBe('pdf');
            expect(library.outcome(ref('A'))).toBeUndefined();
            setRespond(async () => ({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'onlinelibrary.wiley.com' }));
            expect((await library.fetch(ref('D'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
        });

        it('keeps a timed-out sign-in actionable even with a live session at a different publisher', async () => {
            const { library, windows, deps } = connected();
            await library.fetch(ref('A'), fetchOptions({ doi: SPRINGER }));
            const { window } = library.openWindow('about:blank');
            const result = await library.attemptHere(ref('B'), { doi: WILEY, signal: window.signal }, async ({ onStep }) => {
                onStep('sign_in', { host: null });
                windows[0].end('timeout');
                return { status: 'failed', reason: 'no_pdf', host: null, detail: 'timed_out' };
            });
            expect(result.status).toBe('cancelled');
            expect(library.signInTimedOut()).toBe(true);
            expect(library.snapshot()).toMatchObject({ state: 'live', outcomes: { '1-B': 'needs_sign_in' } });
            await library.fetch(ref('C'), fetchOptions({ doi: SPRINGER }));
            expect(library.outcome(ref('B'))).toBe('needs_sign_in');
            expect(await library.fetch(ref('D'), fetchOptions({ doi: '10.1111/d' }))).toMatchObject({ status: 'pdf' });
            expect(vi.mocked(deps.attempt).mock.calls.at(-1)?.[0].url).toContain('/action/ssostart');
            expect(library.outcome(ref('B'))).toBeUndefined();
        });

        it('still uses the saved publisher session after a different paper times out in the window', async () => {
            const { library, windows, deps } = connected();
            await library.fetch(ref('A'), fetchOptions({ doi: WILEY }));
            const { window } = library.openWindow('about:blank');
            await library.attemptHere(ref('B'), { doi: '10.1111/b', signal: window.signal }, async ({ onStep }) => {
                onStep('sign_in', { host: null });
                windows[0].end('timeout');
                return { status: 'failed', reason: 'no_pdf', host: null, detail: 'timed_out' };
            });
            expect(library.outcome(ref('B'))).toBe('needs_sign_in');
            expect(await library.fetch(ref('C'), fetchOptions({ doi: '10.1111/c' }))).toMatchObject({ status: 'pdf' });
            expect(vi.mocked(deps.attempt).mock.calls.at(-1)?.[0].url).toBe('https://onlinelibrary.wiley.com/doi/10.1111/c');
            expect(library.outcome(ref('B'))).toBeUndefined();
            expect(library.snapshot().details['1-B']).toBeUndefined();
        });

        it('keeps prompts for a publisher that needs sign-in when another publisher finishes signing in', async () => {
            const { library, setRespond, deps } = connected();
            await library.fetch(ref('D'), fetchOptions({ doi: '10.1038/d' }));
            setRespond(async () => ({ status: 'failed', reason: 'needs_sign_in', host: null }));
            await library.fetch(ref('A'), fetchOptions({ doi: WILEY }));
            await library.attemptHere(ref('B'), { ...clickOptions(), doi: SPRINGER }, async ({ onStep }) => {
                onStep('sign_in', { host: null });
                await library.fetch(ref('C'), fetchOptions({ doi: '10.1111/c' }));
                await library.fetch(ref('E'), fetchOptions({ doi: '10.1038/e' }));
                return { status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'link.springer.com' };
            });
            expect(deps.targetBase).toHaveBeenCalledTimes(3);
            expect(library.snapshot().outcomes).toMatchObject({ '1-A': 'needs_sign_in', '1-B': 'added', '1-C': 'needs_sign_in' });
            expect(library.outcome(ref('E'))).toBeUndefined();
        });

        it('opens the article in the publisher\'s own session once it gave a PDF, and starts the sign-in only when that fails', async () => {
            const { library, setRespond, deps } = connected();
            const urls = () => (deps.attempt as any).mock.calls.map((call: any[]) => call[0].url as string);
            const direct = `https://onlinelibrary.wiley.com/action/ssostart?idp=${enc(IDP)}&redirectUri=${enc(`/doi/${WILEY}`)}`;
            expect((await library.fetch(ref('A'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
            expect(urls()).toEqual([direct]);
            // Signed in at Wiley: the article itself, no sign-in round trip.
            expect((await library.fetch(ref('B'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
            expect(urls()[1]).toBe(`https://onlinelibrary.wiley.com/doi/${WILEY}`);
            // The session ended: no PDF there, so the direct link, which stops at the university.
            setRespond(async ({ url }: any) => (url === direct
                ? { status: 'failed', reason: 'needs_sign_in', host: null }
                : { status: 'failed', reason: 'no_pdf', host: 'onlinelibrary.wiley.com', detail: 'pdf_link_not_pdf' }));
            expect(await library.fetch(ref('C'), fetchOptions({ doi: WILEY }))).toMatchObject({ reason: 'needs_sign_in' });
            expect(urls().slice(2)).toEqual([`https://onlinelibrary.wiley.com/doi/${WILEY}`, direct]);
        });

        it('falls back to the direct link when a lapsed publisher session goes round in a loop, and forgets that session', async () => {
            const { library, setRespond, deps } = connected();
            const urls = () => (deps.attempt as any).mock.calls.map((call: any[]) => call[0].url as string);
            expect((await library.fetch(ref('A'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
            setRespond(async ({ url }: any) => (url.includes('/action/ssostart')
                ? { status: 'failed', reason: 'needs_sign_in', host: null }
                : { status: 'failed', reason: 'sign_in_failed', host: null }));
            expect(await library.fetch(ref('B'), fetchOptions({ doi: WILEY }))).toMatchObject({ reason: 'needs_sign_in' });
            expect(urls().slice(1).map((url) => url.includes('/action/ssostart'))).toEqual([false, true]);
        });

        it.each([
            { detail: 'publisher_sign_in' },
            { detail: 'other_article' },
            { detail: 'off_publisher' },
            { detail: 'page_unverified', page: { type: 'sign_in', host: null, path: null } },
        ] as const)(
            'falls back to the direct link when the publisher session ends with %o', async (failure) => {
                const { library, setRespond, deps } = connected();
                const urls = (): string[] => (deps.attempt as any).mock.calls.map((call: any[]) => call[0].url as string);
                expect((await library.fetch(ref('A'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
                setRespond(async ({ url }: any) => (url.includes('/action/ssostart')
                    ? { status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'onlinelibrary.wiley.com' }
                    : { status: 'failed', reason: 'no_pdf', host: 'wiley.com', ...failure }));
                expect((await library.fetch(ref('B'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
                expect(urls().slice(1).map((url) => url.includes('/action/ssostart'))).toEqual([false, true]);
            },
        );

        it("doesn't take a check met through the publisher session for a lapsed session", async () => {
            const { library, setRespond, attempts } = connected();
            expect((await library.fetch(ref('A'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
            setRespond(async () => ({ status: 'failed', reason: 'needs_check', host: 'wiley.com', detail: 'check_not_cleared' }));
            expect(await library.fetch(ref('B'), fetchOptions({ doi: WILEY }))).toMatchObject({ reason: 'needs_check', detail: 'check_not_cleared' });
            expect(attempts).toHaveLength(2);
        });

        it('keeps Springer Link\'s session when a Nature paper behind the same sign-in finds none', async () => {
            const { library, setRespond, deps } = connected();
            const urls = () => (deps.attempt as any).mock.calls.map((call: any[]) => call[0].url as string);
            expect((await library.fetch(ref('A'), fetchOptions({ doi: SPRINGER }))).status).toBe('pdf');
            setRespond(async ({ url }: any) => (url.startsWith('https://fsso.springer.com')
                ? { status: 'failed', reason: 'needs_sign_in', host: null }
                : { status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'link.springer.com' }));
            expect(await library.fetch(ref('B'), fetchOptions({ doi: '10.1038/x' }))).toMatchObject({ reason: 'needs_sign_in' });
            // Springer Link's own session still serves its next paper.
            expect((await library.fetch(ref('C'), fetchOptions({ doi: '10.1007/c' }))).status).toBe('pdf');
            expect(urls().at(-1)).toBe('https://link.springer.com/10.1007/c');
        });

        it.each(['no_pdf_link', 'pdf_link_refused', 'pdf_link_no_answer', 'page_unverified'] as const)(
            'keeps the publisher session after one article reports %s', async (detail) => {
                const { library, setRespond, attempts } = connected();
                await library.fetch(ref('A'), fetchOptions({ doi: WILEY }));
                setRespond(async () => ({ status: 'failed', reason: 'no_pdf', host: 'onlinelibrary.wiley.com', detail }));
                expect(await library.fetch(ref('B'), fetchOptions({ doi: WILEY }))).toMatchObject({ detail });
                expect(attempts).toHaveLength(2);
                setRespond(async () => ({ status: 'pdf', bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'onlinelibrary.wiley.com' }));
                await library.fetch(ref('C'), fetchOptions({ doi: WILEY }));
                expect(attempts[2]).toMatchObject({ url: `https://onlinelibrary.wiley.com/doi/${WILEY}` });
            },
        );

        it('lets a click recover a publisher whose sign-in did not start, then resumes unattended attempts', async () => {
            const { library, attempts, setRespond } = connected();
            setRespond(async () => ({ status: 'failed', reason: 'no_pdf', host: null, detail: 'not_set_up' }));
            expect(await library.fetch(ref('A'), fetchOptions({ doi: WILEY }))).toMatchObject({ reason: 'needs_check', detail: 'not_set_up' });
            expect(await library.fetch(ref('B'), fetchOptions({ doi: WILEY }))).toMatchObject({ reason: 'needs_check', detail: 'not_set_up' });
            expect(attempts).toHaveLength(1);
            const pdf = async () => ({ status: 'pdf' as const, bytes: new Uint8Array([1]), url: 'https://x/pdf', host: 'onlinelibrary.wiley.com' });
            expect(await library.exclusive(() => library.attemptHere(ref('A'), { ...clickOptions(), doi: WILEY }, pdf)))
                .toMatchObject({ status: 'pdf' });
            setRespond(pdf);
            expect((await library.fetch(ref('D'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
            expect(attempts).toHaveLength(2);
        });

        it('spaces Springer Link and Nature papers as one publisher\'s', async () => {
            const targetBase = vi.fn(async (doi: string) => (doi.startsWith('10.1038') ? 'nature.com' : 'springer.com'));
            const { library, attempts } = connected({ targetBase });
            await Promise.all([library.fetch(ref('A'), fetchOptions({ doi: SPRINGER })), library.fetch(ref('B'), fetchOptions({ doi: '10.1038/x' }))]);
            expect(attempts.map((a) => a.at)).toEqual([0, LIBRARY_PACE_MS]);
        });

        it('passes the article to load after a sign-in that returns to the homepage', async () => {
            const article = 'https://www.cambridge.org/core/product/identifier/S1/type/journal_article';
            const { library, deps } = connected({ targetUrl: () => article });
            await library.fetch(ref('A'), fetchOptions({ doi: '10.1017/S1' }));
            expect((deps.attempt as any).mock.calls[0][0]).toMatchObject({ next: article, gateway: expect.objectContaining({ kind: 'saml' }) });
        });

        const idp = `https://${SSO}/idp/profile/SAML2/Redirect/SSO`;
        const callback = 'https://fsso.springer.com/saml/acs';

        it('waits through redirects and checks until the test article appears, without requiring PDF access', async () => {
            const { library, deps, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(LINK, 'HU Berlin');
            await flush();
            expect(deps.clearContainer).toHaveBeenCalled();
            expect((deps.openWindow as any).mock.calls[0][0]).toBe(samlDirectLink(IDP, LIBRARY_TEST_DOI, LIBRARY_TEST_URL)!.url);
            const page = windows[0];
            page.visit([idp, [callback, { status: 302 }]], 60_000);
            await flush();
            expect(page.libraryWindow.chain.signedIn).toBe(false);
            expect(library.snapshot()).toMatchObject({ connected: false, activity: { step: 'sign_in' } });
            page.visit([[callback, { status: 200 }]], 30_000);
            await flush();
            expect(library.snapshot()).toMatchObject({ connected: false, activity: { step: 'sign_in' } });
            page.visit([[LIBRARY_TEST_URL, { status: 403, challenged: true }]]);
            await flush();
            expect(library.connected()).toBe(false);
            const localized = LIBRARY_TEST_URL.replace('/articles/', '/de/articles/');
            page.visit([[`${localized}/?via=login`, { status: 200 }]]);
            page.state.location = callback;
            await flush();
            expect(library.connected()).toBe(false);
            page.state.location = page.state.response!.url;
            page.state.html = '<p>Purchase this article</p>';
            expect(await connecting).toBe('signed_in');
            expect(library.snapshot()).toMatchObject({ connected: true, state: 'live', kind: 'saml', session: { signedIn: true } });
        });

        it.each([403, 500])('keeps a failed HTTP %i callback unconfirmed and lets Connect retry', async (status) => {
            const { library, deps, windows, published } = setup();
            const connecting = library.connect(LINK, 'Example');
            await flush();
            windows[0].visit([idp, [callback, { status }]], 16_000);
            await flush();
            for (const page of [1, 2]) {
                windows[page].visit([[`https://${SSO}/error`, { status: 400 }]], 1_000);
                await flush();
            }
            // Signing in and being turned away says more than the refusals after it.
            expect(await connecting).toBe('return_failed');
            expect(windows[0].libraryWindow.chain.signedIn).toBe(false);
            expect(deps.config()).toMatchObject({ prefix: LINK, confirmed: false });
            expect(library.snapshot()).toMatchObject({ connected: false, state: 'unknown', connectOutcome: 'return_failed' });
            expect(published.some((s) => s.connected || s.state === 'live' || s.session.signedIn)).toBe(false);
            const retry = library.connect(LINK, 'Example');
            await flush();
            windows[3].visit([idp, [callback, { status: 302 }], [LIBRARY_TEST_URL, { status: 200 }]]);
            expect(await retry).toBe('signed_in');
            expect(library.snapshot()).toMatchObject({ connected: true, state: 'live', connectOutcome: null });
        });

        it.each(['timeout', 'user'] as const)('leaves an unfinished redirect disconnected on %s', async (by) => {
            const { library, windows } = setup();
            const connecting = library.connect(LINK, 'Example');
            await flush();
            windows[0].visit([idp, [callback, { status: 302 }]], 60_000);
            await flush();
            windows[0].end(by);
            expect(await connecting).toBe(by === 'timeout' ? 'timed_out' : 'closed');
            expect(library.snapshot()).toMatchObject({ connected: false, state: 'unknown', activity: null });
        });

        describe('when Springer Nature doesn\'t settle Connect', () => {
            const error: [string, { status: number }] = [`https://${SSO}/error`, { status: 400 }];
            const start = async () => {
                const harness = setup();
                harness.setConfig(null);
                const connecting = harness.library.connect(LINK, 'Example');
                await flush();
                return { ...harness, connecting };
            };

            it.each<[string, Array<string | [string, { status: number }]>, number]>([
                ['the university turned it away', ['https://fsso.springer.com/saml/login', error], 1_000],
                ['it is down', [['https://fsso.springer.com/saml/login', { status: 500 }]], 3_000],
                ['it doesn\'t know the university', [['https://fsso.springer.com/wayf', { status: 200 }]], 15_000],
                ['it rejects the return', [idp, [callback, { status: 403 }]], 1_000],
            ])('connects through Elsevier when %s', async (_case, pages, quiet) => {
                const { library, deps, windows, connecting } = await start();
                windows[0].visit(pages, quiet);
                await flush();
                expect((deps.openWindow as any).mock.calls[1][0])
                    .toBe(samlDirectLink(IDP, LIBRARY_ELSEVIER_TEST_DOI, LIBRARY_ELSEVIER_TEST_URL)!.url);
                windows[1].state.html = `<meta name="citation_doi" content="${LIBRARY_ELSEVIER_TEST_DOI}">`;
                windows[1].visit([idp, ['https://auth.elsevier.com/SHIRE/SAML2/POST', { status: 302 }],
                    [`${LIBRARY_ELSEVIER_TEST_URL}?via%3Dihub`, { status: 200 }]], 1_000);
                expect(await connecting).toBe('signed_in');
                expect(library.snapshot()).toMatchObject({ connected: true, connectOutcome: null });
                expect(library.failedConnect()).toBeNull();
                expect(deps.openWindow).toHaveBeenCalledTimes(2);
            });

            it('goes on when Elsevier\'s sign-in host answers with a plain error', async () => {
                const { library, deps, windows, connecting } = await start();
                windows[0].visit([error], 1_000);
                await flush();
                windows[1].visit([idp, ['https://id.elsevier.com/as/authorization.oauth2', { status: 503 }]], 1_000);
                await flush();
                expect(deps.openWindow).toHaveBeenCalledTimes(3);
                windows[2].end('user');
                await connecting;
                expect(library.failedConnect()?.trials[1]).toMatchObject({ outcome: 'return_failed', http_status: 503 });
            });

            it('waits through Elsevier\'s own pages, and goes on when it can\'t use the sign-in', async () => {
                const { library, deps, windows, connecting } = await start();
                windows[0].visit([error], 1_000);
                await flush();
                const elsevier = windows[1];
                // Elsevier forwards the browser from the article's own address, then through its sign-in host.
                for (const url of [LIBRARY_ELSEVIER_TEST_URL, 'https://id.elsevier.com/as/authorization.oauth2']) {
                    elsevier.state.html = '<p>Please wait whilst we redirect you</p>';
                    elsevier.visit([idp, [url, { status: 200 }]], 5_000);
                    await flush();
                    expect(library.snapshot()).toMatchObject({ connected: false, activity: { step: 'sign_in' } });
                }
                expect(deps.openWindow).toHaveBeenCalledTimes(2);
                elsevier.state.html = '<h1>Something went wrong</h1><p>ID-702</p>';
                await flush();
                expect(deps.openWindow).toHaveBeenCalledTimes(3);
                windows[2].end('user');
                await connecting;
                expect(library.failedConnect()?.trials[1]).toMatchObject({ publisher: 'elsevier', outcome: 'return_failed', phase: 'returned' });
            });

            it('keeps every publisher\'s result for a report, without addresses, until the next Connect', async () => {
                const { library, windows, connecting } = await start();
                windows[0].visit([['https://fsso.springer.com/saml/login', { status: 500 }]], 3_000);
                await flush();
                windows[1].visit([error], 1_000);
                await flush();
                windows[2].visit([error], 1_000);
                expect(await connecting).toBe('publisher_down');
                expect(library.failedConnect()).toEqual({ outcome: 'publisher_down', trials: [
                    { publisher: 'springer', outcome: 'publisher_down', phase: 'before', elapsed_ms: expect.any(Number), http_status: 500 },
                    { publisher: 'elsevier', outcome: 'refused', phase: 'idp', elapsed_ms: expect.any(Number), http_status: 400 },
                    { publisher: 'oup', outcome: 'refused', phase: 'idp', elapsed_ms: expect.any(Number), http_status: 400 },
                ] });
                library.disconnect();
                expect(library.failedConnect()).toBeNull();
            });

            it('stops trying publishers once the user closes the window', async () => {
                const { library, deps, windows, connecting } = await start();
                windows[0].visit([error], 1_000);
                await flush();
                windows[1].end('user');
                expect(await connecting).toBe('closed');
                expect(deps.openWindow).toHaveBeenCalledTimes(2);
                expect(library.failedConnect()).toMatchObject({ outcome: 'closed', trials: [{ outcome: 'refused' }, { outcome: 'closed', phase: 'before' }] });
            });

            it('opens no further publisher after the library is removed', async () => {
                const { library, deps, windows, connecting } = await start();
                library.disconnect();
                windows[0].visit([error], 1_000);
                await connecting;
                expect(deps.openWindow).toHaveBeenCalledTimes(1);
                expect(library.failedConnect()).toBeNull();
            });
        });

        it('ends Connect at once when the university\'s sign-in turns every publisher away', async () => {
            const { library, deps, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(LINK, 'HU Berlin');
            await flush();
            let ended = false;
            void connecting.then(() => { ended = true; });
            windows[0].visit(['https://fsso.springer.com/saml/login', [`https://${SSO}/sso`, { status: 302 }], [`https://${SSO}/error`, { status: 400 }]], 1_000);
            await flush();
            for (const page of [1, 2]) {
                windows[page].visit([[`https://${SSO}/error`, { status: 400 }]], 1_000);
                await flush();
            }
            // Not waiting for a sign-in that can't follow: without the refusal, only the window's closing ends it.
            if (!ended) windows.at(-1)!.end('user');
            expect(await connecting).toBe('refused');
            expect(deps.config()).toMatchObject({ prefix: LINK, confirmed: false });
            expect(library.snapshot()).toMatchObject({ connected: false, state: 'unknown', connectOutcome: 'refused', activity: null });
        });

        it.each([
            [`https://${SSO}/sso`, 403],
            [LIBRARY_TEST_URL, 200],
        ] as const)('waits out a markup-only check during Connect at %s', async (url, status) => {
            const { library, windows } = setup();
            const connecting = library.connect(LINK, 'Example');
            await flush();
            const page = windows[0];
            page.state.html = '<script>window._cf_chl_opt={}</script>';
            page.visit([[idp, { status: 302 }], [url, { status }]]);
            await flush();
            expect(library.snapshot()).toMatchObject({ activity: { step: 'sign_in' } });
            page.state.html = '<p>Article</p>';
            page.visit([[LIBRARY_TEST_URL, { status: 200 }]]);
            expect(await connecting).toBe('signed_in');
        });

        it.each([
            [LIBRARY_TEST_URL, 200, '<p>Article</p>', 'signed_in'],
            [`https://${SSO}/sso`, 403, '<h1>Access denied</h1>', 'refused'],
        ] as const)('rereads a delayed document after a challenge at the same URL (%s)', async (url, status, html, outcome) => {
            const { library, windows } = setup();
            const connecting = library.connect(LINK, 'Example');
            await flush();
            const page = windows[0];
            page.state.html = '<script>window._cf_chl_opt={}</script>';
            page.visit([[idp, { status: 302 }], [url, { status }]]);
            await flush();
            expect(library.snapshot().activity?.step).toBe('sign_in');

            // The response already arrived. Only the visible document changes.
            page.state.html = html;
            await flush();
            // A refusal goes on to the next publisher; an unread document leaves the first window waiting.
            if (library.snapshot().activity) windows.at(-1)!.end('timeout');
            expect(await connecting).toBe(outcome === 'refused' ? 'timed_out' : outcome);
            expect(windows).toHaveLength(outcome === 'refused' ? 2 : 1);
        });

        it('retries an empty read before deciding whether the hub refused Connect', async () => {
            const { library, windows } = setup();
            const connecting = library.connect(LINK, 'Example');
            await flush();
            const page = windows[0];
            page.state.html = '';
            page.visit([[`https://${SSO}/sso`, { status: 403 }]]);
            await flush();
            expect(library.snapshot()).toMatchObject({ activity: { step: 'sign_in' } });
            page.state.html = '<h1>Access denied</h1>';
            await flush();
            windows[1].end('user');
            await connecting;
            expect(library.failedConnect()?.trials[0]).toMatchObject({ publisher: 'springer', outcome: 'refused' });
        });

        it('keeps Connect waiting while an error page on the sign-on host is a bot check', async () => {
            const { library, windows } = setup();
            const connecting = library.connect(LINK, 'HU Berlin');
            await flush();
            let ended = false;
            void connecting.then(() => { ended = true; });
            windows[0].visit(['https://fsso.springer.com/saml/login', [`https://${SSO}/sso`, { status: 403 }]], 1_000);
            windows[0].state.title = 'Just a moment...';
            await flush();
            expect(ended).toBe(false);
            windows[0].end('user');
            expect(await connecting).toBe('closed');
        });

        it('ends a publisher\'s papers untried for the session once the university\'s sign-in turned it away', async () => {
            const { library, attempts, setConfig } = connected();
            const refused = async () => ({ status: 'failed' as const, reason: 'no_pdf' as const, host: null, detail: 'sign_in_refused' as const });
            expect(await library.exclusive(() => library.attemptHere(ref('A'), { ...clickOptions(), doi: WILEY }, refused)))
                .toMatchObject({ reason: 'no_pdf', detail: 'sign_in_refused' });
            const browse = vi.fn(refused);
            // Unattended and in the window alike, and not as a sign-in to ask for.
            expect(await library.fetch(ref('B'), fetchOptions({ doi: WILEY }))).toMatchObject({ reason: 'no_pdf', detail: 'sign_in_refused' });
            expect(await library.exclusive(() => library.attemptHere(ref('C'), { ...clickOptions(), doi: WILEY }, browse)))
                .toMatchObject({ reason: 'no_pdf', detail: 'sign_in_refused' });
            expect(browse).not.toHaveBeenCalled();
            expect(attempts).toHaveLength(0);
            // Another publisher still tries its own.
            expect((await library.fetch(ref('D'), fetchOptions({ doi: SPRINGER }))).status).toBe('pdf');
            expect(attempts).toHaveLength(1);
            // A new connection tries the publisher again.
            library.disconnect();
            setConfig({ kind: 'saml', prefix: LINK, name: 'HU Berlin', confirmed: true });
            expect((await library.fetch(ref('E'), fetchOptions({ doi: WILEY }))).status).toBe('pdf');
        });

        it('signs in at Oxford University Press when Springer Nature is down and the university turns Elsevier away', async () => {
            const { library, deps, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(LINK, 'HU Berlin');
            await flush();
            windows[0].visit(['https://fsso.springer.com/saml/login', ['https://fsso.springer.com/saml2/authenticate/x', { status: 500 }]], 3_000);
            await flush();
            windows[1].visit([[`https://${SSO}/error`, { status: 400 }]], 1_000);
            await flush();
            expect((deps.openWindow as any).mock.lastCall[0]).toBe(samlDirectLink(IDP, LIBRARY_FALLBACK_TEST_DOI, LIBRARY_FALLBACK_TEST_URL)!.url);
            windows[2].visit([idp, ['https://oup-sp.sams-sigma.com/shib', { status: 302 }], [`${LIBRARY_FALLBACK_TEST_URL}?login=true`, { status: 200 }]]);
            expect(await connecting).toBe('signed_in');
            expect(library.snapshot()).toMatchObject({ connected: true, kind: 'saml', connectOutcome: null });
        });

        it('leaves the sign-in unconfirmed when Springer Nature keeps the window on its own pages', async () => {
            const { library, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(LINK, 'HU Berlin');
            await flush();
            // Three quiet seconds are not enough: a publisher's hand-off can take longer to reach the university.
            let ended = false;
            void connecting.then(() => { ended = true; });
            windows[0].visit(['https://fsso.springer.com/saml/login', ['https://wayf.springernature.com/error', { status: 400 }]], 3_000);
            await flush();
            expect(ended).toBe(false);
            windows[0].state.quiet = 15_000;
            await flush();
            for (const page of [1, 2]) {
                windows[page].visit([[`https://${SSO}/error`, { status: 400 }]], 1_000);
                await flush();
            }
            expect(await connecting).toBe('unconfirmed');
            expect(library.connected()).toBe(false);
        });
    });
});
