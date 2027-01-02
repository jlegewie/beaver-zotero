// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let clock = 0;
/** Whether the page shows a check, as `isCheckPage` reads it. */
let checkUntil = 0;
const chainListeners: Array<(response: any, channel: any) => void> = [];
const responseListeners: Array<(response: any) => void> = [];
const fileListeners: Array<(bytes: Uint8Array, url: string) => void> = [];
/** The listeners above that asked for responses read from the cache. */
const cachedListeners = new Set<unknown>();
const openPdfLink = vi.fn();
const blockRequests = vi.fn((..._args: unknown[]) => () => {});

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/systemTimers', () => ({
    systemDelay: vi.fn(async (ms: number) => { clock += ms; }),
}));
vi.mock('../../../src/services/itemImport/pdfLinkImport', () => ({ looksLikePdfBytes: (bytes: Uint8Array) => bytes.length > 0 }));
vi.mock('../../../src/services/pdfRecovery/pageResponses', () => ({
    isCheckPage: () => clock < checkUntil,
    blockRequests: (...args: unknown[]) => blockRequests(...args),
    watchPageResponses: (_target: unknown, listener: (response: any, channel: any) => void, options: { cached?: boolean } = {}) => {
        chainListeners.push(listener);
        if (options.cached) cachedListeners.add(listener);
        return () => {};
    },
}));
vi.mock('../../../src/services/pdfRecovery/siteBrowserSource', () => ({
    openPdfLink: (...args: unknown[]) => openPdfLink(...args),
    catchFile: (
        _target: unknown,
        onFile: (bytes: Uint8Array, url: string) => void,
        onResponse: (response: any) => void,
        _onData: unknown,
        options: { cached?: boolean } = {},
    ) => {
        fileListeners.push(onFile);
        responseListeners.push(onResponse);
        if (options.cached) {
            cachedListeners.add(onFile);
            cachedListeners.add(onResponse);
        }
        return () => {};
    },
}));

import { runLibraryAttempt } from '../../../src/services/pdfRecovery/library/attempt';
import { accessPagePdfLink } from '../../../src/services/pdfRecovery/library/article';
import { ezproxyGateway, OPENATHENS_GATEWAY, samlGateway } from '../../../src/services/pdfRecovery/library/chain';

const SIGN_IN = 'https://login.openathens.net/auth/example.edu';

/** A browser that drops its first `dropped` loads and lands later ones on OpenAthens's sign-in. */
function browserDropping(dropped: number) {
    const element = { currentURI: { spec: 'about:blank' }, contentTitle: '' };
    const load = vi.fn(() => {
        if (load.mock.calls.length <= dropped) return;
        element.currentURI = { spec: SIGN_IN };
        const response = { url: SIGN_IN, status: 200, challenged: false, file: false };
        for (const listener of chainListeners) listener(response, { cancel: vi.fn() });
        for (const listener of responseListeners) listener(response);
    });
    return { element, load, html: async () => SIGN_IN_HTML, attended: false };
}

/** OpenAthens's sign-in form. */
const SIGN_IN_HTML = '<form method="post"><input name="username"><input type="password" name="password"></form>';

const options = () => ({
    viaSession: false,
    url: 'https://go.openathens.net/redirector/example.edu?url=https%3A%2F%2Fdoi.org%2F10.1%2Fx',
    gateway: OPENATHENS_GATEWAY,
    doi: '10.1/x',
    targetBase: null,
    targetHost: null,
    userContextId: 4_000_001,
    signal: new AbortController().signal,
    mayLoad: () => true,
});

describe('library attempt loading', () => {
    beforeEach(() => {
        clock = 1_000_000;
        chainListeners.length = 0;
        responseListeners.length = 0;
        fileListeners.length = 0;
        cachedListeners.clear();
        openPdfLink.mockReset();
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('blocks two-factor pages in an unattended attempt, and ends it as needing a sign-in when one would load', async () => {
        const browser = browserDropping(Infinity);
        blockRequests.mockImplementationOnce((_context: unknown, blocks: any, onBlocked: any) => {
            expect(blocks('api-1.duosecurity.com')).toBe(true);
            expect(blocks('www.nature.com')).toBe(false);
            // Duo in a frame is the sign-in too.
            onBlocked('api-1.duosecurity.com', false);
            return () => {};
        });
        expect(await runLibraryAttempt(browser as any, options())).toMatchObject({ status: 'failed', reason: 'needs_sign_in' });
        // The library's window, where the user signs in, blocks nothing.
        blockRequests.mockClear();
        await runLibraryAttempt({ ...browserDropping(Infinity), attended: true } as any, options());
        expect(blockRequests).not.toHaveBeenCalled();
    });

    it('ends as needing a sign-in on OpenAthens\'s sign-in page whose query names a SAML hand-off', async () => {
        const signIn = 'https://login.openathens.net/auth/example.edu/o/12345?t=%2Fsaml%2F2%2Fsso%2Fexample.edu%2Fo%2F12345%2Fc%2Fsp';
        // A page taken for a hand-off would never settle, and the attempt would run out of time.
        expect(await runLibraryAttempt(browserOn(signIn, SIGN_IN_HTML) as any, options()))
            .toMatchObject({ status: 'failed', reason: 'needs_sign_in' });
    });

    it("doesn't take an OpenAthens page it couldn't read for the sign-in", async () => {
        const controller = new AbortController();
        let reads = 0;
        const browser = { ...browserOn(SIGN_IN, ''), html: async () => { if (++reads === 3) controller.abort(); return ''; } };
        expect(await runLibraryAttempt(browser as any, { ...options(), signal: controller.signal }))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'timed_out' });
        expect(reads).toBe(3);
    });

    it("ends as not provided on OpenAthens's access-denied page, in the window too", async () => {
        const denied = 'https://login.openathens.net/auth/example.edu/o/12345';
        const html = '<title>Error | OpenAthens</title><p>Access to this resource has been restricted by your organization</p><p>Error OA-AP-4032-01: Access denied</p>';
        expect(await runLibraryAttempt(browserOn(denied, html) as any, options()))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_provided', host: null });
        expect(await runLibraryAttempt({ ...browserOn(denied, html), attended: true } as any, options()))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_provided', host: null });
    });

    it('loads the link once more when the browser dropped the first load', async () => {
        const browser = browserDropping(1);
        const result = await runLibraryAttempt(browser as any, options());
        expect(browser.load).toHaveBeenCalledTimes(2);
        expect(result).toMatchObject({ status: 'failed', reason: 'needs_sign_in' });
    });

    it('ends when the link never starts loading', async () => {
        const browser = browserDropping(Infinity);
        const result = await runLibraryAttempt(browser as any, options());
        expect(browser.load).toHaveBeenCalledTimes(2);
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf' });
    });

    it('does not load again once the paper is no longer allowed to leave', async () => {
        const browser = browserDropping(Infinity);
        let allowed = true;
        const pending = runLibraryAttempt(browser as any, { ...options(), mayLoad: () => allowed });
        allowed = false;
        expect(await pending).toMatchObject({ status: 'failed', reason: 'no_pdf' });
        expect(browser.load).toHaveBeenCalledTimes(1);
    });
});

const ARTICLE = 'https://journals.example.org/doi/10.1/x';
const ARTICLE_HTML = '<meta name="citation_doi" content="10.1/x">';

/** A document response at `url`, as the page's watchers see it: from the cache, only those that asked for it. */
function respond(url: string, status = 200, cached = false) {
    const response = { url, status, challenged: false, file: false };
    for (const listener of chainListeners) if (!cached || cachedListeners.has(listener)) listener(response, { cancel: vi.fn() });
    for (const listener of responseListeners) if (!cached || cachedListeners.has(listener)) listener(response);
}

/** A browser whose library link settles on `location`, showing `html`. */
function browserOn(location: string, html: string) {
    const element = { currentURI: { spec: 'about:blank' }, contentTitle: '' };
    const load = vi.fn(() => {
        element.currentURI = { spec: location };
        respond(location);
    });
    return { element, load, html: async () => html, attended: false };
}

describe('cross-host files on access pages', () => {
    const doi = '10.1177/Ab.C';
    const site = 'journals.sagepub.com';
    const proxy = ezproxyGateway('login.remote.example.edu');
    const file = (host: string) => `https://${host}/doi/pdfdirect/10.1177%2Fab.c`;
    function discover(from: string, to: string, gateway = OPENATHENS_GATEWAY, targetHost: string | null = site) {
        const article = `https://${from}/article`;
        const page = { url: `https://${from}/access`, doi, html: `<a href="${file(to)}">Download</a>` };
        return accessPagePdfLink(page, article, gateway, [], targetHost);
    }

    it('limits the AEA exception to its institutional download, even without a registered target', () => {
        const doi = '10.1257/aer.20240338';
        const article = 'https://www.aeaweb.org/articles';
        const url = `${article}/pdf/doi/${doi}`;
        const href = `https://pubs.aeaweb.org/doi/pdfplus/${doi}`;
        const html = `<a href="${href}">PDF</a>`;
        expect(accessPagePdfLink({ url, doi, html }, article, OPENATHENS_GATEWAY, [], null)).toBe(href);
        expect(accessPagePdfLink({ url, doi, html }, article, OPENATHENS_GATEWAY, [], site)).toBeNull();
        expect(accessPagePdfLink({ url: article, doi, html }, article, OPENATHENS_GATEWAY, [], null)).toBeNull();
        expect(accessPagePdfLink({ url, doi, html: html.replace('pdfplus', 'pdf') }, article, OPENATHENS_GATEWAY, [], null)).toBeNull();
    });

    it.each([
        [site, 'pdf.sagepub.com', OPENATHENS_GATEWAY],
        ['journals-sagepub-com.inst.go.openathens.net', 'pdf-sagepub-com.inst.go.openathens.net', OPENATHENS_GATEWAY],
        ['journals-sagepub-com.remote.example.edu', 'pdf-sagepub-com.remote.example.edu', proxy],
        ['journals.sagepub.com.remote.example.edu:2048', 'pdf.sagepub.com.remote.example.edu:2048', proxy],
        [site, 'pdf.sagepub.com', samlGateway(['sso.example.edu'])],
    ] as const)('keeps the library route from %s to %s', (from, to, gateway) => {
        expect(discover(from, to, gateway)).toBe(file(to));
    });

    it.each([
        [site, 'pdf.sagepub.com', null],
        [site, 'pdf.sagepub.com', 'another.sagepub.com'],
        [site, 'pdf.sagepub.com', 'publisher.com'],
        [site, 'login.sagepub.com', site],
        [site, 'pdf.sagepub.com.example.org', site],
        [site, 'pdf.sagepub.com:8443', site],
        ['journals.github.io', 'pdf.github.io', 'journals.github.io'],
        ['www.example.co.uk', 'pdf.example.co.uk', 'www.example.co.uk'],
        ['journals.uchicago.edu', 'pdf.uchicago.edu', 'journals.uchicago.edu'],
        ['one.onlinelibrary.wiley.com', 'two.onlinelibrary.wiley.com', 'one.onlinelibrary.wiley.com'],
    ] as const)('rejects an unverified publisher from %s to %s (registered %s)', (from, to, target) => {
        expect(discover(from, to, OPENATHENS_GATEWAY, target)).toBeNull();
    });

    it.each([
        [site, 'pdf-sagepub-com.proxy.openathens.net', OPENATHENS_GATEWAY],
        ['journals-sagepub-com.one.proxy.openathens.net', 'pdf-sagepub-com.two.proxy.openathens.net', OPENATHENS_GATEWAY],
        ['journals-sagepub-com.one.go.openathens.net', 'pdf-sagepub-com.one.proxy.openathens.net', OPENATHENS_GATEWAY],
        ['journals-sagepub-com.remote.example.edu', 'pdf.sagepub.com', proxy],
        ['journals-sagepub-com.remote.example.edu', 'pdf-sagepub-com.login.remote.example.edu', proxy],
        ['journals-sagepub-com.remote.example.edu', 'pdf.sagepub.com.remote.example.edu', proxy],
        [site, 'pdf.sagepub.com', samlGateway(['pdf.sagepub.com'])],
    ] as const)('rejects a change of gateway, tenant or sign-in host from %s to %s', (from, to, gateway) => {
        expect(discover(from, to, gateway)).toBeNull();
    });

    it.each([
        'http://pdf.sagepub.com/doi/pdf/10.1177/Ab.C',
        'https://user@pdf.sagepub.com/doi/pdf/10.1177/Ab.C',
        'https://pdf.sagepub.com/doi/pdf/10.1177/Ab.C?redirect=login',
        'https://pdf.sagepub.com/doi/pdf/10.1177/Ab.C#next',
        'https://pdf.sagepub.com/doi/pdf/10.1177/Ab.C2',
        'https://pdf.sagepub.com/doi/pdf/10.1177%252FAb.C',
        'https://pdf.sagepub.com/action/ssostart?redirectUri=/doi/pdf/10.1177/Ab.C',
        'https://pdf.sagepub.com/doi/epdf/10.1177/Ab.C',
    ])('skips %s and finds the next valid anchor', href => {
        const url = `https://${site}/access`;
        const html = `<a href="${href}">First</a><a href="/doi/pdf/${doi}">Second</a>`;
        expect(accessPagePdfLink({ url, html, doi }, url, OPENATHENS_GATEWAY, [], site)).toBe(`https://${site}/doi/pdf/${doi}`);
    });
});

describe('library attempt on the article', () => {
    beforeEach(() => {
        clock = 1_000_000;
        checkUntil = 0;
        chainListeners.length = 0;
        responseListeners.length = 0;
        fileListeners.length = 0;
        cachedListeners.clear();
        openPdfLink.mockReset();
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('tries the next PDF link when one answers with a page', async () => {
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf"><a href="/doi/pdf/10.1/x">Download</a>`;
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            if (link.endsWith('/a.pdf')) respond(link);
            else for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
        });
        const steps: string[] = [];
        const result = await runLibraryAttempt(browserOn(ARTICLE, html) as any, {
            ...options(),
            onStep: (step, details) => steps.push(`${step}${details.link ? ` ${details.link.index}/${details.link.count}` : ''}`),
        });
        expect(openPdfLink).toHaveBeenCalledTimes(2);
        expect(result).toMatchObject({ status: 'pdf', url: 'https://journals.example.org/doi/pdf/10.1/x?download=true' });
        // What the window shows, each step once.
        expect(steps).toEqual(['opening', 'article', 'pdf 1/2', 'pdf 2/2']);
    });

    it.each([
        ['www.aeaweb.org', 'pubs.aeaweb.org', OPENATHENS_GATEWAY],
        ['www-aeaweb-org.campus.proxy.openathens.net', 'pubs-aeaweb-org.campus.proxy.openathens.net', OPENATHENS_GATEWAY],
        ['www.aeaweb.org.remote.example.edu:2048', 'pubs.aeaweb.org.remote.example.edu:2048', ezproxyGateway('remote.example.edu')],
        ['www-aeaweb-org.ezproxy.lib.example.edu', 'pubs-aeaweb-org.ezproxy.lib.example.edu', ezproxyGateway('ezproxy.lib.example.edu')],
    ] as const)('follows the institutional file on an AEA access menu on %s', async (host, files, gateway) => {
        const doi = '10.1257/aer.20240338';
        const article = `https://${host}/articles?id=${doi}`;
        const menu = `https://${host}/articles/pdf/doi/${doi}`;
        const file = `https://${files}/doi/pdfplus/${doi}`;
        const browser = browserOn(article, '');
        browser.html = async () => browser.element.currentURI.spec === article
            ? `<meta name="citation_doi" content="${doi}"><meta name="citation_pdf_url" content="${menu}">`
            : `<meta name="citation_doi" content="${doi}">
               <a href="https://pubs.aeaweb.org/action/ssostart?redirectUri=${file}">OpenAthens</a>
               <a href="${file}">Institutional Access</a>`;
        openPdfLink.mockImplementation((element, url) => {
            element.currentURI.spec = url;
            if (url === file) for (const listener of fileListeners) listener(new Uint8Array([37]), url);
            else respond(url);
        });
        const onMenuLink = vi.fn();
        const onResponse = vi.fn();
        expect(await runLibraryAttempt(browser, { ...options(), doi, gateway, targetBase: 'aeaweb.org', targetHost: 'www.aeaweb.org',
            onResponse, onMenuLink }))
            .toMatchObject({ status: 'pdf', url: file });
        expect(onMenuLink).toHaveBeenCalledWith('pubs.aeaweb.org');
        expect(onResponse).toHaveBeenCalledWith('www.aeaweb.org', 200);
        expect(openPdfLink.mock.calls.map(([, url]) => url)).toEqual([menu, file]);
        const policy = host === 'www.aeaweb.org' ? 'STRICT_ORIGIN_WHEN_CROSS_ORIGIN' : 'SAME_ORIGIN';
        expect(openPdfLink.mock.calls.map(call => call[3])).toEqual([policy, policy]);
    });

    it.each([
        ['verified', '', ['/menu', 'file']],
        ['sign-in address', '', ['/login']],
        ['SAML sign-in', '', ['/action/samlLogin']],
        ['sign-in script', '', ['/login.jsp']],
        ['ordinary slug', '', ['/topics/wayfinding', 'file']],
        ['sign-in with path parameters', '', ['/action/showLogin;jsessionid=test']],
        ['Shibboleth discovery', '', ['/Shibboleth.sso/discovery']],
        ['institution chooser', '', ['/servlet/wayf.jsp']],
        ['hand-off', '<input name="SAMLResponse">', ['/menu']],
        ['consent', '<form class="saml__consent__form"></form>', ['/menu']],
        ['challenge', '<div id="px-captcha"></div>', ['/menu']],
        ['revoked', '', ['/menu']],
        ['aborted', '', ['/menu']],
        ['full', '', ['/menu', '/doi/pdf/10.1126/x?download=true', '/doi/pdfdirect/10.1126/x?download=true']],
    ] as const)('checks access and link budget before crossing hosts (%s)', async (scenario, extra, expected) => {
        const doi = '10.1126/x';
        const article = 'https://www.science.org/doi/10.1126/x';
        const file = `https://pdf.science.org/doi/pdfplus/${doi}`;
        const browser = browserOn(article, '');
        const abort = new AbortController();
        const meta = `<meta name="citation_doi" content="${doi}">`;
        browser.html = async () => {
            if (browser.element.currentURI.spec === article) {
                const more = scenario === 'full' ? `<a href="/doi/pdf/${doi}"></a><a href="/doi/pdfdirect/${doi}"></a>` : '';
                return meta + `<meta name="citation_pdf_url" content="${expected[0]}">` + more;
            }
            if (scenario === 'aborted') abort.abort();
            return meta + extra + `<a href="${file}">PDF</a>`;
        };
        openPdfLink.mockImplementation((element, url) => {
            element.currentURI.spec = url;
            if (url === file) for (const listener of fileListeners) listener(new Uint8Array([37]), url);
            else respond(url);
        });
        const result = await runLibraryAttempt(browser, {
            ...options(), doi, targetBase: 'science.org', targetHost: 'www.science.org', signal: abort.signal,
            mayLoad: () => scenario !== 'revoked' || !openPdfLink.mock.calls.length,
        });
        expect(result.status).toBe(expected.at(-1) === 'file' ? 'pdf' : 'failed');
        expect(openPdfLink.mock.calls.map(([, url]) => url)).toEqual(expected.map(path => path === 'file' ? file : new URL(path, article).href));
    });

    it.each([
        ['one extra file only', '<a href="/doi/pdfplus/10.1/x">PDF</a>', true, 2],
        ['inert links', '<!-- <a href="/doi/pdf/10.1/x">PDF</a> --><template><a href="/doi/pdf/10.1/x">PDF</a></template>', true, 1],
        ['sign-in hand-off', '<input name="SAMLRequest"><a href="/doi/pdf/10.1/x">PDF</a>', true, 1],
        ['return from sign-in', '<input name="SAMLResponse"><a href="/doi/pdf/10.1/x">PDF</a>', true, 1],
        ['another DOI', '<a href="/doi/pdf/10.1/xy">PDF</a>', true, 1],
        ['another origin', '<a href="https://other.example.org/doi/pdf/10.1/x">PDF</a>', true, 1],
        ['sign-in', SIGN_IN_HTML + '<a href="/doi/pdf/10.1/x">PDF</a>', true, 1],
        ['revoked access', '<a href="/doi/pdf/10.1/x">PDF</a>', false, 1],
    ] as const)('limits access-page discovery: %s', async (_name, menu, allowed, count) => {
        const browser = browserOn(ARTICLE, '');
        browser.html = async () => !openPdfLink.mock.calls.length
            ? `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/menu">`
            : openPdfLink.mock.calls.length === 1 ? menu : '<a href="/doi/pdfdirect/10.1/x">Next</a>';
        openPdfLink.mockImplementation((element, url) => {
            element.currentURI.spec = url;
            respond(url);
        });
        expect(await runLibraryAttempt(browser as any, {
            ...options(), targetBase: 'example.org', mayLoad: () => allowed || !openPdfLink.mock.calls.length,
        })).toMatchObject({ detail: 'pdf_link_not_pdf' });
        expect(openPdfLink).toHaveBeenCalledTimes(count);
    });

    it("settles on a university's sign-in that shares the journal's domain, not taking it for a hand-off", async () => {
        const login = 'https://shibboleth.example.edu/login';
        const html = '<form method="post"><input name="j_username"><input type="password" name="j_password"></form>';
        // A page taken for a hand-off never settles: end the attempt a minute in, on the mocked clock.
        const controller = new AbortController();
        const deadline = clock + 60_000;
        const browser = browserOn(login, html);
        const element = browser.element;
        const spec = () => element.currentURI.spec;
        browser.element = {
            get currentURI() {
                if (clock > deadline) controller.abort();
                return { spec: spec() };
            },
            set currentURI(value) { element.currentURI = value; },
            contentTitle: '',
        } as any;
        // A sign-in form on the site the DOI is registered to: one the library's window may get past.
        expect(await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.edu', signal: controller.signal }))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'publisher_sign_in', page: { type: 'sign_in', host: 'shibboleth.example.edu', path: '/login' } });
    });

    it("waits past Cambridge's SSO hand-off, however long it takes", async () => {
        const handoff = 'https://shibboleth.cambridge.org/CJOShibb2/index?app=https://www.cambridge.org/core/shibboleth';
        const article = 'https://www.cambridge.org/core/journals/x/article/y';
        const element = { currentURI: { spec: 'about:blank' }, contentTitle: '' };
        let reads = 0;
        const browser = {
            element,
            load: vi.fn(() => {
                element.currentURI = { spec: handoff };
                respond(handoff);
            }),
            // The hand-off forwards to the article only after it was first read, well past the settling time.
            html: async () => {
                reads += 1;
                if (reads === 1) {
                    element.currentURI = { spec: article };
                    respond(article);
                    return '<p>Redirecting…</p>';
                }
                return `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;
            },
            attended: false,
        };
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
        });
        const result = await runLibraryAttempt(browser as any, { ...options(), targetBase: 'cambridge.org' });
        expect(result).toMatchObject({ status: 'pdf', url: 'https://www.cambridge.org/a.pdf' });
    });

    it('settles on an article page read from the cache', async () => {
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;
        const element = { currentURI: { spec: 'about:blank' }, contentTitle: '' };
        // A paper tried before: the link's redirect and the article come from the cache.
        const browser = {
            element,
            load: vi.fn(() => {
                respond(options().url, 302, true);
                element.currentURI = { spec: ARTICLE };
                respond(ARTICLE, 200, true);
            }),
            html: async () => html,
            attended: false,
        };
        // The PDF link itself always goes to the network.
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
        });
        // Ends the attempt rather than wait forever on a page it never takes as answered.
        const start = clock;
        const signal = { get aborted() { return clock - start > 60_000; } } as AbortSignal;
        expect(await runLibraryAttempt(browser as any, { ...options(), signal }))
            .toMatchObject({ status: 'pdf', url: 'https://journals.example.org/a.pdf' });
    });

    it('stops saying "checking" once the check clears', async () => {
        checkUntil = clock + 4_000;
        const steps: string[] = [];
        await runLibraryAttempt(browserOn(ARTICLE, ARTICLE_HTML) as any, { ...options(), onStep: (step) => steps.push(step) });
        expect(steps.slice(0, 3)).toEqual(['opening', 'check', 'opening']);
    });

    it.each(['article', 'pdf'])('releases the window for the next paper after a stuck ScienceDirect %s check', async (stage) => {
        const article = 'https://www.sciencedirect.com/science/article/pii/S123';
        const browser = { ...browserOn(article, ARTICLE_HTML + '<a href="/science/article/pii/S123/pdfft">PDF</a>'), attended: true };
        const start = clock;
        const signal = { get aborted() { return clock - start > 90_000; } } as AbortSignal;
        if (stage === 'article') checkUntil = Infinity;
        openPdfLink.mockImplementation(() => {
            const url = 'https://pdf.sciencedirectassets.com/file';
            browser.element.currentURI = { spec: url };
            respond(url, 403);
            checkUntil = Infinity;
        });
        const gateway = stage === 'pdf' ? samlGateway(['idp.example.edu']) : OPENATHENS_GATEWAY;
        expect(await runLibraryAttempt(browser, { ...options(), signal, gateway })).toMatchObject({
            status: 'failed', reason: 'needs_check', detail: stage === 'article' ? 'check_not_cleared' : 'check_on_pdf_link',
        });
        expect(clock - start).toBeGreaterThanOrEqual(60_000);
        expect(signal.aborted).toBe(false);
        expect(browser.load).toHaveBeenLastCalledWith('about:blank');
    });

    it('takes a ScienceDirect PDF after the user clears the check', async () => {
        const article = 'https://www.sciencedirect.com/science/article/pii/S123';
        const browser = { ...browserOn(article, ARTICLE_HTML + '<a href="/science/article/pii/S123/pdfft">PDF</a>'), attended: true };
        checkUntil = clock + 45_000;
        openPdfLink.mockImplementation((_element, url) => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), url);
        });
        expect(await runLibraryAttempt(browser, options())).toMatchObject({ status: 'pdf', url: article + '/pdfft' });
    });

    it('ends a paper whose PDF link leads to a consent page as no PDF', async () => {
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;
        let shown = html;
        const browser = { ...browserOn(ARTICLE, html), html: async () => shown };
        openPdfLink.mockImplementation(() => {
            // Atypon's consent form posts to its own hand-off, not to the PDF.
            shown = '<form class="saml__consent__form" method="post" action="/action/saml2post"><button>Continue</button></form>';
            browser.element.currentURI = { spec: 'https://journals.example.org/action/authenticateSharedSP?redirectUri=x' };
            respond(browser.element.currentURI.spec);
        });
        expect(await runLibraryAttempt(browser as any, options()))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'pdf_link_not_pdf' });
    });

    /** An article whose PDF link answers with a terms page whose form posts on to the PDF. */
    const termsFirst = () => {
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/stable/pdf/1.pdf">`;
        const terms = '<form action="/tc/verify?origin=/stable/pdf/1.pdf" method="POST"><button>Accept and download</button></form>';
        let shown = html;
        const browser = { ...browserOn(ARTICLE, html), html: async () => shown };
        openPdfLink.mockImplementation(() => {
            shown = terms;
            browser.element.currentURI = { spec: 'https://journals.example.org/tc/accept?origin=%2Fstable%2Fpdf%2F1.pdf' };
            respond(browser.element.currentURI.spec);
        });
        return browser;
    };

    it('hands a paper whose PDF link asks to accept terms first to the window', async () => {
        expect(await runLibraryAttempt(termsFirst() as any, options()))
            .toMatchObject({ status: 'failed', reason: 'needs_check', detail: 'consent_page', host: 'journals.example.org' });
    });

    it('waits in the window while the user accepts the terms, then takes the PDF', async () => {
        const steps: string[] = [];
        const pending = runLibraryAttempt({ ...termsFirst(), attended: true } as any, { ...options(), onStep: (step) => steps.push(step) });
        for (let n = 0; n < 1_000 && !steps.includes('consent'); n++) await Promise.resolve();
        expect(steps).toContain('consent');
        // Well past the PDF link's answer limit: the user takes their time.
        for (let n = 0; n < 200; n++) await Promise.resolve();
        // The user accepts: the form posts on, and the PDF comes.
        for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), 'https://journals.example.org/stable/pdf/1.pdf');
        expect(await pending).toMatchObject({ status: 'pdf', url: 'https://journals.example.org/stable/pdf/1.pdf' });
    });

    it('takes the PDF that arrives while the terms page is being read', async () => {
        const browser = termsFirst();
        const read = browser.html;
        let reads = 0;
        browser.html = async () => {
            const html = await read();
            // The second read is the PDF link's page: the file comes meanwhile.
            if (++reads === 2) for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), 'https://journals.example.org/stable/pdf/1.pdf');
            return html;
        };
        expect(await runLibraryAttempt(browser as any, options())).toMatchObject({ status: 'pdf' });
    });

    it('reads the page that replaces the terms at the same address instead of waiting on it', async () => {
        const steps: string[] = [];
        const browser = { ...termsFirst(), attended: true };
        let refused = false;
        const pending = runLibraryAttempt(browser as any, {
            ...options(),
            onStep: (step) => {
                steps.push(step);
                if (step !== 'consent' || refused) return;
                refused = true;
                // The form posts back to the same address, which now refuses.
                browser.html = async () => '<p>We could not process your request.</p>';
                respond(browser.element.currentURI.spec);
            },
        });
        expect(await pending).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'pdf_link_not_pdf' });
        expect(steps).toContain('consent');
    });

    it('reads the page that replaces the terms once its document shows, even when it came before it showed', async () => {
        const browser = { ...termsFirst(), attended: true };
        const element = browser.element as any;
        element._uri = element.currentURI;
        const terms = browser.html;
        let posted = false;
        let armed = false;
        let polls = 0;
        // The new document commits a few turns after the attempt read the old one again.
        Object.defineProperty(element, 'currentURI', {
            configurable: true,
            get: () => {
                if (armed && ++polls === 5) {
                    element.browsingContext = { currentWindowGlobal: {} };
                    browser.html = async () => '<p>We could not process your request.</p>';
                }
                return element._uri;
            },
            set: (value) => { element._uri = value; },
        });
        let reads = 0;
        browser.html = async () => {
            const html = await terms();
            // The terms, read again for the new response while the old document still shows.
            if (posted && ++reads === 1) armed = true;
            return html;
        };
        // Ends the attempt rather than wait forever, should the wait miss the new document.
        const start = clock;
        const signal = { get aborted() { return clock - start > 60_000; } } as AbortSignal;
        const pending = runLibraryAttempt(browser as any, {
            ...options(),
            signal,
            onStep: (step) => {
                if (step !== 'consent' || posted) return;
                // The user posts the form back to the same address: its response comes first.
                posted = true;
                respond(element._uri.spec);
            },
        });
        expect(await pending).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'pdf_link_not_pdf' });
    });

    it('keeps the paper for the window when the window closes on the terms', async () => {
        const controller = new AbortController();
        const steps: string[] = [];
        const pending = runLibraryAttempt({ ...termsFirst(), attended: true } as any, {
            ...options(),
            signal: controller.signal,
            onStep: (step) => { steps.push(step); if (step === 'consent') controller.abort(); },
        });
        expect(await pending).toMatchObject({ status: 'failed', reason: 'needs_check', detail: 'consent_page' });
    });

    it('does not ask the user to sign in when a PDF link goes back through the sign-in', async () => {
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;
        const browser = browserOn(ARTICLE, html);
        openPdfLink.mockImplementation(() => {
            respond('https://login.openathens.net/saml');
            respond('https://idp.example.edu/login');
        });
        const steps: string[] = [];
        const result = await runLibraryAttempt({ ...browser, attended: true } as any, { ...options(), onStep: (step) => steps.push(step) });
        expect(steps).not.toContain('sign_in');
        expect(steps).not.toContain('library');
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf' });
    });

    it('says why when every PDF link failed', async () => {
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;
        openPdfLink.mockImplementation((_element: unknown, link: string) => respond(link, 403));
        expect(await runLibraryAttempt(browserOn(ARTICLE, html) as any, options()))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'pdf_link_refused', host: 'journals.example.org', httpStatus: 403 });
        expect(await runLibraryAttempt(browserOn(ARTICLE, ARTICLE_HTML) as any, options()))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'no_pdf_link' });
    });

    it('reports no host for a page on the way that is not the paper\'s publisher', async () => {
        const gateway = 'https://access.library.example.edu/denied';
        const result = await runLibraryAttempt(browserOn(gateway, '<p>No access</p>') as any, { ...options(), targetBase: 'example.org' });
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'off_publisher', host: null, page: { type: 'off_domain' } });
    });

    it('waits in a reused window for the paper\'s own page, not the previous paper\'s still showing', async () => {
        const previous = 'https://journals.example.org/doi/10.1/previous';
        const previousHtml = '<meta name="citation_doi" content="10.1/previous"><meta name="citation_pdf_url" content="/previous.pdf">';
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;
        const element: any = { currentURI: { spec: previous }, contentTitle: '', browsingContext: { currentWindowGlobal: { id: 1 } } };
        let loads = 0;
        const browser = {
            element,
            attended: true,
            // The redirector answers at once; the paper's page commits only after a long wait.
            load: vi.fn(() => { loads += 1; respond('https://go.openathens.net/redirector/example.edu?url=x'); }),
            html: async () => (element.currentURI.spec === ARTICLE ? html : previousHtml),
        };
        const commitAt = clock + 8_000;
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async (ms: number) => {
            clock += ms;
            if (loads > 0 && clock >= commitAt && element.currentURI.spec !== ARTICLE) {
                element.currentURI = { spec: ARTICLE };
                element.browsingContext = { currentWindowGlobal: { id: 2 } };
                respond(ARTICLE);
            }
        });
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
        });
        const result = await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.org' });
        expect(result).toMatchObject({ status: 'pdf', url: 'https://journals.example.org/a.pdf' });
        vi.mocked(systemDelay).mockImplementation(async (ms: number) => { clock += ms; });
    });

    it('reports the article\'s publisher, not the host a PDF link went on to', async () => {
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;
        openPdfLink.mockImplementation(() => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), 'https://files.elsewhere.example.edu/a.pdf');
        });
        expect(await runLibraryAttempt(browserOn(ARTICLE, html) as any, options())).toMatchObject({ status: 'pdf', host: 'journals.example.org' });
    });

    it('recognises a consent page whose address carries the SAML request', async () => {
        const consent = 'https://www.pnas.org/action/authenticateSharedSP?SAMLRequest=abc';
        const html = '<form action="/action/authenticateSharedSP" class="saml__consent__form" method="post"></form>';
        expect(await runLibraryAttempt(browserOn(consent, html) as any, options()))
            .toMatchObject({ status: 'failed', reason: 'needs_check', detail: 'consent_page' });
    });

    it('recognises a consent form on a hand-off page that stays put', async () => {
        const handOff = 'https://dl.acm.org/action/saml2post';
        const html = '<form action="/action/saml2post" class="saml__consent__form" method="post"></form>';
        expect(await runLibraryAttempt(browserOn(handOff, html) as any, { ...options(), targetBase: 'acm.org' }))
            .toMatchObject({ status: 'failed', reason: 'needs_check', detail: 'consent_page', host: 'acm.org' });
    });

    /**
     * A browser on `location` whose page reads give `reads` in turn (the last
     * one from then on); an empty read is one that timed out after 10 s, as a
     * page still busy with its scripts answers.
     */
    function browserReading(location: string, reads: string[]) {
        const browser = browserOn(location, '');
        const html = vi.fn(async () => {
            const next = reads.length > 1 ? reads.shift()! : reads[0];
            if (!next) clock += 10_000;
            return next;
        });
        return { ...browser, html };
    }

    const PDF_PAGE = '<a href="/doi/pdf/10.1/x">PDF</a>';
    const onPdfLink = (_element: unknown, link: string) => {
        for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
    };

    it('reads a page too busy to answer at first, then opens its PDF link', async () => {
        openPdfLink.mockImplementation(onPdfLink);
        // On the DOI's own domain: an unread page would pass as the article, with no links.
        const browser = browserReading(ARTICLE, ['', '', PDF_PAGE]);
        const result = await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.org' });
        expect(browser.html).toHaveBeenCalledTimes(3);
        expect(result).toMatchObject({ status: 'pdf', url: 'https://journals.example.org/doi/pdf/10.1/x?download=true' });
    });

    it('says the page never loaded, not that it has no PDF link, when it can\'t be read', async () => {
        const browser = browserReading(ARTICLE, ['']);
        const result = await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.org' });
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'page_not_loaded', host: 'example.org' });
        // Read again for about 30 s, then given up.
        expect(browser.html).toHaveBeenCalledTimes(3);
        expect(openPdfLink).not.toHaveBeenCalled();
    });

    it('settles on where the page went when it moved on while being read', async () => {
        openPdfLink.mockImplementation(onPdfLink);
        const browser = browserReading('https://journals.example.org/action/landing', [PDF_PAGE]);
        browser.html.mockImplementationOnce(async () => {
            clock += 10_000;
            browser.element.currentURI = { spec: ARTICLE };
            respond(ARTICLE);
            return '';
        });
        const result = await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.org' });
        expect(result).toMatchObject({ status: 'pdf' });
        // The link is opened from the article it was read on.
        expect(openPdfLink).toHaveBeenCalledWith(browser.element, 'https://journals.example.org/doi/pdf/10.1/x?download=true', ARTICLE, 'STRICT_ORIGIN_WHEN_CROSS_ORIGIN');
    });

    it('reads a hand-off page again for its consent form when the first read timed out', async () => {
        const handOff = 'https://dl.acm.org/action/saml2post';
        const form = '<form action="/action/saml2post" class="saml__consent__form" method="post"></form>';
        expect(await runLibraryAttempt(browserReading(handOff, ['', form]) as any, { ...options(), targetBase: 'acm.org' }))
            .toMatchObject({ status: 'failed', reason: 'needs_check', detail: 'consent_page', host: 'acm.org' });
    });

    it('hands a paper on a consent page to the window', async () => {
        const consent = 'https://www.pnas.org/action/authenticateSharedSP';
        const html = '<form action="/action/authenticateSharedSP" class="saml__consent__form" method="post"></form>';
        expect(await runLibraryAttempt(browserOn(consent, html) as any, { ...options(), targetBase: 'pnas.org' }))
            .toMatchObject({ status: 'failed', reason: 'needs_check', detail: 'consent_page', host: 'pnas.org' });
        expect(openPdfLink).not.toHaveBeenCalled();
    });
});

describe('library attempt through EZproxy', () => {
    const EZ_LINK = 'https://login.ezproxy.lib.example.edu/login?url=https%3A%2F%2Fwww.publisher.com%2Fx';
    const PROXIED = 'https://www-publisher-com.ezproxy.lib.example.edu/doi/10.1/x';
    const ez = () => ({ ...options(), url: EZ_LINK, gateway: ezproxyGateway('login.ezproxy.lib.example.edu'), targetBase: 'publisher.com' });
    const page = (url: string, status: number, sent: string[] = []) => ({ url, status, challenged: false, file: false, cookies: { sent, set: [] } });

    /** A browser whose link answers with `responses`, then shows the last of them with `html`. */
    function browserThrough(responses: ReturnType<typeof page>[], html: string, cancel = vi.fn()) {
        const element = { currentURI: { spec: 'about:blank' }, contentTitle: '' };
        const load = vi.fn(() => {
            for (const response of responses) {
                for (const listener of chainListeners) listener(response, { cancel });
                for (const listener of responseListeners) listener(response);
            }
            element.currentURI = { spec: responses[responses.length - 1].url };
        });
        return { element, load, html: async () => html, attended: false };
    }

    beforeEach(() => {
        clock = 1_000_000;
        checkUntil = 0;
        chainListeners.length = 0;
        responseListeners.length = 0;
        fileListeners.length = 0;
        cachedListeners.clear();
        openPdfLink.mockReset();
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
        (globalThis as any).Cr = { NS_BINDING_ABORTED: 0x804b0002 };
    });

    afterEach(() => {
        vi.restoreAllMocks();
        delete (globalThis as any).Cr;
    });

    it("cancels the proxy's own sign-in page before it renders, for a browser without a session", async () => {
        const cancel = vi.fn();
        const browser = browserThrough([page(EZ_LINK, 200)], '<form action=/login><input type=password name=pass></form>', cancel);
        expect(await runLibraryAttempt(browser as any, ez())).toMatchObject({ status: 'failed', reason: 'needs_sign_in', host: null });
        expect(cancel).toHaveBeenCalled();
    });

    it("cancels the university's sign-in the proxy sends the browser to", async () => {
        const cancel = vi.fn();
        const browser = browserThrough([page(EZ_LINK, 302), page('https://idp.example.edu/idp/profile/SAML2/Redirect/SSO', 200)], '', cancel);
        expect(await runLibraryAttempt(browser as any, ez())).toMatchObject({ status: 'failed', reason: 'needs_sign_in', host: null });
        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("never lets a form on the proxy's page post on to the university when a session ended", async () => {
        let blocks: (host: string) => boolean = () => false;
        let onBlocked: (host: string, topLevel: boolean) => void = () => {};
        blockRequests.mockImplementationOnce((_context: unknown, predicate: any, blocked: any) => {
            blocks = predicate;
            onBlocked = blocked;
            return () => {};
        });
        const samlForm = '<form method=post action="https://idp.example.edu/sso"><input type=hidden name=SAMLRequest value=x></form>';
        const browser = browserThrough([page(EZ_LINK, 200, ['ezproxy'])], samlForm);
        // The page renders, and its form posts to the university: the request never goes out.
        browser.load.mockImplementationOnce(() => {
            for (const listener of chainListeners) listener(page(EZ_LINK, 200, ['ezproxy']), { cancel: vi.fn() });
            browser.element.currentURI = { spec: EZ_LINK };
            expect(blocks('idp.example.edu')).toBe(true);
            // A frame elsewhere on the page is held back too, without ending the attempt.
            onBlocked('ads.example.net', false);
            onBlocked('idp.example.edu', true);
        });
        expect(await runLibraryAttempt(browser as any, ez())).toMatchObject({ status: 'failed', reason: 'needs_sign_in', host: null });
    });

    it("asks for the sign-in on the proxy's form when the link's target names a SAML path", async () => {
        // The proxy's sign-in page carries the paper's address in its query; only its path says what the page is.
        const link = 'https://login.ezproxy.lib.example.edu/login?qurl=https%3A%2F%2Fwww.publisher.com%2Fsaml%2Fsso%2Fx';
        const controller = new AbortController();
        const browser = browserThrough([page(link, 200, ['ezproxy'])], '<form action=/login><input type=password name=pass></form>');
        // A page that never settles ends the attempt here instead of polling on.
        let reads = 0;
        const element = browser.element;
        browser.element = new Proxy(element, {
            get(target, key) {
                if (key === 'currentURI' && ++reads > 200) controller.abort();
                return (target as any)[key];
            },
        });
        expect(await runLibraryAttempt(browser as any, { ...ez(), url: link, signal: controller.signal }))
            .toMatchObject({ status: 'failed', reason: 'needs_sign_in', host: null });
    });

    it('asks for the sign-in when a session that ended shows the sign-in form on the proxy', async () => {
        const browser = browserThrough([page(EZ_LINK, 200, ['ezproxy'])], '<form action=/login><input type=password name=pass></form>');
        expect(await runLibraryAttempt(browser as any, ez())).toMatchObject({ status: 'failed', reason: 'needs_sign_in', host: null });
    });

    it('asks for the sign-in when a session that ended shows a login form asking only for a card number', async () => {
        for (const form of [
            '<form action="/login" method="post"><input type="hidden" name="url" value="x" /><input type="text" name="user" /></form>',
            '<form method=post action=/login><input name=user></form>',
        ]) {
            const browser = browserThrough([page(EZ_LINK, 200, ['ezproxy'])], form);
            expect(await runLibraryAttempt(browser as any, ez())).toMatchObject({ status: 'failed', reason: 'needs_sign_in', host: null });
        }
    });

    it("ends at the proxy's menu of databases as a site the library doesn't provide, not a sign-in", async () => {
        // Near misses: a `user` field in a form sent elsewhere, and a form sent to /login without one.
        const menu = '<h1>Database Menu</h1><a href="/login?url=https://www.jstor.org/">JSTOR</a>'
            + '<form action="/login/menu"><input name="user"></form><form action="/login"><input name="username"><input name="q"></form>'
            + '<form data-action="/login"><input name="user"></form>';
        const browser = browserThrough([page(EZ_LINK, 200, ['ezproxy'])], menu);
        expect(await runLibraryAttempt(browser as any, ez())).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_provided', host: null });
    });

    it("ends at the proxy's page about a site it doesn't proxy as one the library doesn't provide, never naming the proxy", async () => {
        const browser = browserThrough([page(EZ_LINK, 200, ['ezproxy'])], '<p>To allow this site, the administrator must add it.</p>');
        expect(await runLibraryAttempt(browser as any, ez())).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_provided', host: null });
    });

    it("takes the article on the proxy's own name when the page names the paper's DOI (a server that proxies by port)", async () => {
        const html = `<meta name="citation_doi" content="10.1/x"><meta name="citation_pdf_url" content="/doi/pdf/10.1/x">`;
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
        });
        const browser = browserThrough([page(EZ_LINK, 200, ['ezproxy'])], html);
        expect(await runLibraryAttempt(browser as any, ez())).toMatchObject({ status: 'pdf' });
    });

    it("gets the PDF from a proxied article, reporting the publisher's host", async () => {
        const html = `<meta name="citation_doi" content="10.1/x"><meta name="citation_pdf_url" content="/doi/pdf/10.1/x">`;
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
        });
        const steps: Array<string | null> = [];
        const browser = browserThrough([page(EZ_LINK, 302, ['ezproxy']), page(PROXIED, 200, ['ezproxy'])], html);
        const result = await runLibraryAttempt(browser as any, { ...ez(), onStep: (_step, details) => steps.push(details.host) });
        expect(result).toMatchObject({ status: 'pdf', url: 'https://www-publisher-com.ezproxy.lib.example.edu/doi/pdf/10.1/x', host: 'www.publisher.com' });
        expect(steps.filter(Boolean).every((host) => host === 'www.publisher.com')).toBe(true);
    });

    it('waits in the window while the user signs in on the proxy, then goes on to the article', async () => {
        const html = `<meta name="citation_doi" content="10.1/x">`;
        const form = '<form action=/login><input type=password name=pass></form>';
        let shown = form;
        const browser = { ...browserThrough([page(EZ_LINK, 200, ['ezproxy'])], form), attended: true };
        browser.html = async () => shown;
        const steps: string[] = [];
        const pending = runLibraryAttempt(browser as any, { ...ez(), onStep: (step) => steps.push(step) });
        // The attempt polls on a delay that resolves at once: step it along until it asks for the sign-in.
        for (let n = 0; n < 1_000 && !steps.includes('sign_in'); n++) await Promise.resolve();
        expect(steps).toContain('sign_in');
        shown = html;
        browser.element.currentURI = { spec: PROXIED };
        for (const listener of chainListeners) listener(page(PROXIED, 200, ['ezproxy']), { cancel: vi.fn() });
        for (const listener of responseListeners) listener(page(PROXIED, 200, ['ezproxy']));
        expect(await pending).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'no_pdf_link', host: 'www.publisher.com' });
    });
});

describe('library attempt through a university sign-in (SAML)', () => {
    const SSO = 'shib-idp.cms.hu-berlin.de';
    const saml = (url: string, overrides: Record<string, unknown> = {}) => ({
        ...options(), url, gateway: samlGateway([SSO]), targetBase: 'sciencedirect.com', ...overrides,
    });
    const page = (url: string, status = 200) => ({ url, status, challenged: false, file: false });

    /** A browser whose loads answer with the next list of responses, then show the last of them with its html. */
    function browserThrough(loads: Array<{ responses: ReturnType<typeof page>[]; html: string }>, cancel = vi.fn()) {
        const element = { currentURI: { spec: 'about:blank' }, contentTitle: '' };
        let html = '';
        const load = vi.fn(() => {
            const next = loads[load.mock.calls.length - 1];
            if (!next) return;
            for (const response of next.responses) {
                for (const listener of chainListeners) listener(response, { cancel });
                for (const listener of responseListeners) listener(response);
            }
            element.currentURI = { spec: next.responses[next.responses.length - 1].url };
            html = next.html;
        });
        return { element, load, html: async () => html, attended: false };
    }

    beforeEach(() => {
        clock = 1_000_000;
        checkUntil = 0;
        chainListeners.length = 0;
        responseListeners.length = 0;
        fileListeners.length = 0;
        cachedListeners.clear();
        openPdfLink.mockReset();
        blockRequests.mockClear();
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
        (globalThis as any).Cr = { NS_BINDING_ABORTED: 0x804b0002 };
    });

    afterEach(() => {
        vi.restoreAllMocks();
        delete (globalThis as any).Cr;
    });

    it('never contacts the IdP unattended, and cancels any page of the university\'s before it renders', async () => {
        let blocks: (host: string) => boolean = () => false;
        blockRequests.mockImplementationOnce((_context: unknown, predicate: any) => {
            blocks = predicate;
            return () => {};
        });
        const cancel = vi.fn();
        const browser = browserThrough([{
            responses: [page('https://auth.elsevier.com/ShibAuth/institutionLogin?entityID=x', 302), page('https://login.cms.hu-berlin.de/cas/login')],
            html: '',
        }], cancel);
        expect(await runLibraryAttempt(browser as any, saml('https://auth.elsevier.com/ShibAuth/institutionLogin?entityID=x')))
            .toMatchObject({ status: 'failed', reason: 'needs_sign_in', host: null });
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(blocks(SSO)).toBe(true);
        expect(blocks('www.sciencedirect.com')).toBe(false);
    });

    it('does not ask for sign-in on an automatic round trip through the university', async () => {
        const start = 'https://fsso.springer.com/saml/login?idp=x';
        const browser = browserThrough([{
            responses: [page(start, 302), page(`https://${SSO}/sso`, 302), page('https://www.nature.com/articles/x')],
            html: '<meta name="citation_doi" content="10.1038/x">',
        }]);
        const steps: string[] = [];
        const result = await runLibraryAttempt({ ...browser, attended: true } as any, saml(start, {
            doi: '10.1038/x', targetBase: 'nature.com', onStep: (step: string) => steps.push(step),
        }));
        expect(result).toMatchObject({ detail: 'no_pdf_link' });
        expect(steps).not.toContain('sign_in');
    });

    it('asks for sign-in once the university page stays put', async () => {
        const start = 'https://fsso.springer.com/saml/login?idp=x';
        const browser = browserThrough([{ responses: [page(start, 302), page(`https://${SSO}/login`)], html: SIGN_IN_HTML }]);
        const controller = new AbortController();
        const started = clock;
        const prompts: number[] = [];
        const pending = runLibraryAttempt({ ...browser, attended: true } as any, saml(start, {
            signal: controller.signal,
            onStep: (step: string) => { if (step === 'sign_in') prompts.push(clock - started); },
        }));
        for (let n = 0; n < 100; n++) await Promise.resolve();
        controller.abort();
        await pending;
        expect(prompts).toEqual([3_000]);
    });

    it('ends as not set up when the publisher keeps the link on its own error page', async () => {
        const browser = browserThrough([{
            responses: [page('https://fsso.springer.com/saml/login?idp=x', 302), page('https://wayf.springernature.com/error')],
            html: '<h1>Unexpected error</h1>',
        }]);
        expect(await runLibraryAttempt(browser as any, saml('https://fsso.springer.com/saml/login?idp=x', { targetBase: 'nature.com' })))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_set_up' });
    });

    it('ignores PDF links on a publisher picker when the SAML hand-off never reaches the university', async () => {
        const browser = browserThrough([{
            responses: [page('https://shibbolethsp.jstor.org/start?entityID=x', 302), page('https://www.jstor.org/action/showLogin')],
            html: '<h1>Log in through your institution</h1><meta name="citation_pdf_url" content="/unrelated.pdf">',
        }]);
        expect(await runLibraryAttempt(browser as any, saml('https://shibbolethsp.jstor.org/start?entityID=x', { doi: '10.2307/1', targetBase: 'jstor.org' })))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_set_up' });
        expect(openPdfLink).not.toHaveBeenCalled();
    });

    it.each([
        ['/saml/login', SIGN_IN_HTML, 'publisher_sign_in'],
        ['/action/showLogin', '<meta name="citation_pdf_url" content="/unrelated.pdf">', 'publisher_page'],
        ['/articles/test?id=B', '<meta name="citation_pdf_url" content="/unrelated.pdf">', 'publisher_page'],
    ])('classifies a reused session redirected to %s without taking its PDF links', async (path, html, detail) => {
        const article = 'https://www.nature.com/articles/test?id=A';
        const browser = browserThrough([{
            responses: [page(article, 302), page(`https://www.nature.com${path}`)],
            html,
        }]);
        const deadline = clock + 30_000;
        const result = await runLibraryAttempt(browser, saml(article, {
            viaSession: true, targetBase: 'nature.com', doi: '10.1038/test',
            signal: { get aborted() { return clock >= deadline; } },
        }));
        expect(result).toMatchObject({ reason: 'no_pdf', detail });
        expect(clock).toBeLessThan(deadline - 20_000);
        expect(openPdfLink).not.toHaveBeenCalled();
    });

    it('takes a consent-like page before the university as the publisher\'s picker, not a consent', async () => {
        const browser = browserThrough([{
            responses: [page('https://www.tandfonline.com/action/ssostart?idp=x&redirectUri=%2Fdoi%2Ffull%2F10.1080%2Fx')],
            html: '<form class="saml__consent__form"><input type="checkbox" id="acceptTermsCheckbox"> I accept the terms and conditions <button>Yes</button></form>'
                + '<p>Your organization has not been recognized.</p>',
        }]);
        expect(await runLibraryAttempt(browser as any, saml('https://www.tandfonline.com/action/ssostart?idp=x', { targetBase: 'tandfonline.com' })))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_set_up' });
    });

    it('ends as not set up when the publisher\'s sign-on start stays put on its institution picker', async () => {
        const browser = browserThrough([{
            responses: [page('https://www.science.org/action/ssostart?idp=x&redirectUri=%2Fdoi%2F10.1126%2Fx')],
            html: '<h1>Select your institution</h1>',
        }]);
        expect(await runLibraryAttempt(browser as any, saml('https://www.science.org/action/ssostart?idp=x', { targetBase: 'science.org' })))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_set_up' });
    });

    it('settles on a publisher\'s failed-sign-in hand-off once the university sent the browser back', async () => {
        const browser = browserThrough([{
            responses: [
                page('https://ieeexplore.ieee.org/servlet/wayf.jsp?entityId=x', 302),
                page(`https://${SSO}/idp/profile/SAML2/Redirect/SSO`),
                page('https://ieeexplore.ieee.org/Shibboleth/Shibboleth.sso/SAML2/POST'),
            ],
            html: '<h1>Shibboleth Authentication Failed</h1>',
        }]);
        // Attended: the window lets the university's page load.
        const result = await runLibraryAttempt({ ...browser, attended: true } as any, saml('https://ieeexplore.ieee.org/servlet/wayf.jsp?entityId=x', {
            doi: '10.1109/x', targetBase: 'ieee.org',
        }));
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf' });
        expect(result).not.toMatchObject({ detail: 'timed_out' });
    });

    it('doesn\'t load the article after a two-step sign-in that settled off the article\'s site', async () => {
        const browser = browserThrough([{
            responses: [
                page('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', 302),
                page(`https://${SSO}/idp/profile/SAML2/Redirect/SSO`),
                page('https://shibboleth.cambridge.org/CJOShibb2/index'),
            ],
            html: '<h1>Authentication error</h1>',
        }]);
        const result = await runLibraryAttempt({ ...browser, attended: true } as any, saml('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', {
            doi: '10.1017/S1', targetBase: 'cambridge.org', next: 'https://www.cambridge.org/core/product/identifier/S1/type/journal_article',
        }));
        expect(browser.load).toHaveBeenCalledTimes(1);
        // The publisher's own error page, before the sign-in completed: not the article, and final.
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'publisher_page', page: { type: 'publisher' } });
    });

    it('ends a two-step link as not set up when the publisher\'s hand-off never reaches the university', async () => {
        const browser = browserThrough([{
            responses: [page('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', 500)],
            html: '<h1>Unknown Identity Provider</h1>',
        }]);
        const result = await runLibraryAttempt(browser as any, saml('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', {
            doi: '10.1017/S1', targetBase: 'cambridge.org', next: 'https://www.cambridge.org/core/product/identifier/S1/type/journal_article',
        }));
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_set_up' });
        expect(browser.load).toHaveBeenCalledTimes(1);
    });

    it('never takes the homepage still shown for the article when the article doesn\'t answer', async () => {
        const browser = browserThrough([
            { responses: [page('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', 302), page('https://www.cambridge.org/core')], html: '<h1>Cambridge Core</h1>' },
        ]);
        const result = await runLibraryAttempt(browser as any, saml('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', {
            doi: '10.1017/S1', targetBase: 'cambridge.org', next: 'https://www.cambridge.org/core/product/identifier/S1/type/journal_article',
        }));
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'load_stalled' });
    });

    it('stops an unfamiliar PDF redirect before it leaves the publisher and offers the window', async () => {
        const article = 'https://www.sciencedirect.com/science/article/pii/X';
        const browser = browserThrough([{
            responses: [page(article)],
            html: '<meta name="citation_doi" content="10.1/x"><meta name="citation_pdf_url" content="/x.pdf">',
        }]);
        blockRequests.mockImplementationOnce((_context: unknown, blocks: any, onBlocked: any) => {
            openPdfLink.mockImplementation(() => {
                const host = 'login.unlisted.example';
                if (blocks(host, true)) onBlocked(host, true);
            });
            return () => {};
        });
        expect(await runLibraryAttempt(browser as any, saml(article))).toMatchObject({
            status: 'failed', reason: 'needs_check', detail: 'check_on_pdf_link', host: 'www.sciencedirect.com',
        });
    });

    describe('a hub federation refusing the publisher', () => {
        const HUB = 'engine.surfconext.nl';
        const start = 'https://oup-sp.sams-sigma.com/Shibboleth.sso/Login?entityID=x';
        /** Runs in the window until the attempt ends or `waitMs` of polling passes: its result, and whether it ended by itself. */
        async function inWindow(responses: ReturnType<typeof page>[], gateway = samlGateway([HUB]), waitMs = 60_000) {
            const browser = browserThrough([{ responses, html: '<h1>Error</h1>' }]);
            const controller = new AbortController();
            const started = clock;
            let ended = false;
            const pending = runLibraryAttempt({ ...browser, attended: true } as any, saml(start, {
                gateway, doi: '10.1093/x', targetBase: 'oup.com', signal: controller.signal,
            })).finally(() => { ended = true; });
            for (let n = 0; n < 2_000 && !ended && clock - started < waitMs; n++) await Promise.resolve();
            const endedByItself = clock - started < waitMs;
            controller.abort();
            return { result: await pending, ended: endedByItself };
        }

        it('ends at once when the hub answers the hand-off with its error page (SURFconext 400)', async () => {
            const { result, ended } = await inWindow([
                page(start, 302),
                page(`https://${HUB}/authentication/idp/single-sign-on/key:1/abc`, 302),
                page(`https://${HUB}/authentication/feedback/unknown-preselected-idp?idp-hash=abc`, 400),
            ]);
            expect(ended).toBe(true);
            expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'sign_in_refused', host: null });
        });

        it('ends at once on a hub that refuses with an empty server error (WAYF 500)', async () => {
            const { result, ended } = await inWindow([
                page('https://shibbolethsp.jstor.org/start?entityID=x', 302),
                page('https://shibbolethsp.jstor.org/Shibboleth.sso/Login?entityID=x', 302),
                page('https://birk.wayf.dk/birk3/id.ku.dk/nidp/saml2/sso?SAMLRequest=x', 500),
            ], samlGateway(['birk.wayf.dk']));
            expect(ended).toBe(true);
            expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'sign_in_refused' });
        });

        it('keeps waiting for the user once the sign-in showed a page, whatever the university answers next', async () => {
            const { result, ended } = await inWindow([
                page(start, 302),
                page(`https://${HUB}/login`),
                page(`https://${HUB}/login/submit`, 500),
            ]);
            expect(ended).toBe(false);
            expect(result).not.toMatchObject({ detail: 'sign_in_refused' });
        });

        it('keeps waiting while the error page is a bot check known by its title', async () => {
            checkUntil = clock + 1_000_000;
            const { ended } = await inWindow([page(start, 302), page(`https://${HUB}/sso`, 403)]);
            expect(ended).toBe(false);
        });

        it.each(['/saml/return', '/feedback'])('checks the hub’s 403 markup before recording a refusal at %s', async path => {
            const url = `https://${HUB}${path}`;
            const browser = browserThrough([{
                responses: [page(start, 302), page(url, 403)],
                html: '<script>window._cf_chl_opt={}</script>',
            }]);
            const deadline = clock + 10_000;
            const steps: string[] = [];
            const result = await runLibraryAttempt({ ...browser, attended: true } as any, saml(start, {
                gateway: samlGateway([HUB]), signal: { get aborted() { return clock >= deadline; } },
                onStep: (step: string) => steps.push(step),
            }));
            expect(steps).not.toContain('sign_in');
            expect(result).toMatchObject({ reason: 'needs_check', detail: 'check_not_cleared', page: { type: 'check', host: null, path: null } });
        });

        it('does not infer a hub refusal from an unreadable 403', async () => {
            const browser = browserThrough([{ responses: [page(start, 302), page(`https://${HUB}/saml/return`, 403)], html: '' }]);
            const deadline = clock + 45_000;
            const result = await runLibraryAttempt({ ...browser, attended: true } as any, saml(start, {
                gateway: samlGateway([HUB]), signal: { get aborted() { return clock >= deadline; } },
            }));
            expect(result).toMatchObject({ reason: 'no_pdf', detail: 'page_not_loaded' });
        });

        it('waits for the error page itself to show before reading it as a refusal', async () => {
            const refusal = page(`https://${HUB}/authentication/feedback/unknown-preselected-idp`, 400);
            const browser = browserThrough([]);
            browser.html = async () => browser.element.currentURI.spec === refusal.url ? '<h1>Unknown institution</h1>' : '';
            const shown = { spec: `https://${HUB}/authentication/idp/single-sign-on/key:1/abc` };
            // The response came; the browser still shows the page before it.
            browser.load.mockImplementationOnce(() => {
                for (const response of [page(start, 302), refusal]) {
                    for (const listener of chainListeners) listener(response, { cancel: vi.fn() });
                    for (const listener of responseListeners) listener(response);
                }
                browser.element.currentURI = shown;
            });
            const controller = new AbortController();
            const steps: string[] = [];
            let ended = false;
            const pending = runLibraryAttempt({ ...browser, attended: true } as any, saml(start, {
                gateway: samlGateway([HUB]), signal: controller.signal, onStep: (step: string) => steps.push(step),
            })).finally(() => { ended = true; });
            try {
                for (let n = 0; n < 500 && !ended; n++) await Promise.resolve();
                expect(ended).toBe(false);
                // Queued imports aren't ended as needing a sign-in that can't follow.
                expect(steps).not.toContain('sign_in');
                browser.element.currentURI = { spec: refusal.url };
                for (let n = 0; n < 500 && !ended; n++) await Promise.resolve();
                expect(ended).toBe(true);
                expect(await pending).toMatchObject({ detail: 'sign_in_refused' });
            } finally {
                // A failed expectation must not leave the attempt polling forever.
                controller.abort();
                await pending;
            }
        });

        it('keeps waiting at an authentication challenge (401)', async () => {
            const { ended } = await inWindow([page(start, 302), page(`https://${HUB}/sso`, 401)]);
            expect(ended).toBe(false);
        });
    });

    describe('a publisher whose sign-in answers with a server error', () => {
        const HAND_OFF = 'https://fsso.springer.com/saml/login?idp=x';
        /** In the window for up to a minute: past every limit of the attempt's own, short of the window's five minutes. */
        async function inWindow(last = page(HAND_OFF, 500), html = '<h1>Internal Server Error</h1>', link = options().url, gateway: any = OPENATHENS_GATEWAY) {
            const waitMs = 60_000;
            const browser = browserThrough([{ responses: [page(link, 302), last], html }]);
            const started = clock;
            const result = await runLibraryAttempt({ ...browser, attended: true } as any, {
                ...options(), url: link, gateway, signal: { get aborted() { return clock - started >= waitMs; } },
            });
            return { result, waited: clock - started };
        }

        it.each([
            ['OpenAthens', HAND_OFF, options().url, OPENATHENS_GATEWAY],
            ['EZproxy', 'https://fsso-springer-com.ezproxy.lib.example.edu/saml/login?idp=x',
                'https://login.ezproxy.lib.example.edu/login?url=https%3A%2F%2Flink.springer.com%2Fx', ezproxyGateway('login.ezproxy.lib.example.edu')],
        ])('ends within seconds on an %s link, so the next paper gets its turn', async (_name, handOff, link, gateway) => {
            const { result, waited } = await inWindow(page(handOff, 500), undefined, link, gateway);
            expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'page_not_loaded', httpStatus: 500 });
            expect(waited).toBeLessThan(10_000);
        });

        it('ends on an error without a page, once reading it had its time', async () => {
            const { result, waited } = await inWindow(undefined, '');
            expect(result).toMatchObject({ detail: 'page_not_loaded', httpStatus: 500 });
            expect(waited).toBeLessThan(45_000);
        });

        it('keeps waiting while the error is a bot check the user can clear', async () => {
            const { result, waited } = await inWindow(page(HAND_OFF, 503), '<script>window._cf_chl_opt={}</script>');
            expect(result).toMatchObject({ reason: 'needs_check' });
            expect(waited).toBeGreaterThanOrEqual(60_000);
        });

        it('keeps waiting on a hand-off that answered normally', async () => {
            const { waited } = await inWindow(page(HAND_OFF, 200), '<p>Redirecting…</p>');
            expect(waited).toBeGreaterThanOrEqual(60_000);
        });
    });

    it('loads the article after a sign-in that returns to the publisher\'s homepage', async () => {
        const article = 'https://www.cambridge.org/core/product/identifier/S1/type/journal_article';
        const browser = browserThrough([
            { responses: [page('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', 302), page('https://www.cambridge.org/core')], html: '<h1>Cambridge Core</h1>' },
            { responses: [page(article)], html: '<meta name="citation_doi" content="10.1017/S1"><meta name="citation_pdf_url" content="/core/x.pdf">' },
        ]);
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
        });
        const result = await runLibraryAttempt(browser as any, saml('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', {
            doi: '10.1017/S1', targetBase: 'cambridge.org', next: article,
        }));
        expect(result).toMatchObject({ status: 'pdf', host: 'www.cambridge.org' });
        expect(browser.load).toHaveBeenCalledTimes(2);
    });

    it('ends as a retryable stop, not a wrong page, when it may not load the article after the sign-in', async () => {
        const article = 'https://www.cambridge.org/core/product/identifier/S1/type/journal_article';
        const browser = browserThrough([
            { responses: [page('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', 302), page('https://www.cambridge.org/core')], html: '<h1>Cambridge Core</h1>' },
        ]);
        let loads = 0;
        const result = await runLibraryAttempt(browser as any, saml('https://shibboleth.cambridge.org/Shibboleth.sso/discovery?entityID=x', {
            doi: '10.1017/S1', targetBase: 'cambridge.org', next: article, mayLoad: () => loads++ === 0,
        }));
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'timed_out' });
        expect(browser.load).toHaveBeenCalledTimes(1);
    });
});

describe('library attempt classifying the page it settled on', () => {
    /** Cloudflare's challenge as a page that answered 200 under the site's own title. */
    const CHECK_HTML = '<title>journals.example.org</title><p>Verification successful. Waiting for journals.example.org to respond</p>'
        + '<script>window._cf_chl_opt = { cType: "managed" };</script>';
    const PASSWORD_HTML = '<form><input name="email"><input type="password" name="password"></form>';
    const PDF_HTML = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;

    beforeEach(() => {
        clock = 1_000_000;
        checkUntil = 0;
        chainListeners.length = 0;
        responseListeners.length = 0;
        fileListeners.length = 0;
        cachedListeners.clear();
        openPdfLink.mockReset();
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
    });

    afterEach(async () => {
        vi.restoreAllMocks();
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async (ms: number) => { clock += ms; });
    });

    /**
     * A browser on the article whose page shows a check (by its markup only)
     * until `clearAt`, then commits the article's own document.
     */
    async function browserClearingAt(clearAt: number, attended: boolean) {
        const element: any = { currentURI: { spec: 'about:blank' }, contentTitle: '', browsingContext: { currentWindowGlobal: { id: 1 } } };
        let cleared = false;
        const browser = {
            element,
            attended,
            load: vi.fn(() => {
                element.currentURI = { spec: ARTICLE };
                element.browsingContext = { currentWindowGlobal: { id: 2 } };
                respond(ARTICLE, 200);
            }),
            html: async () => (cleared ? PDF_HTML : CHECK_HTML),
        };
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async (ms: number) => {
            clock += ms;
            if (!cleared && clock >= clearAt) {
                cleared = true;
                element.browsingContext = { currentWindowGlobal: { id: 3 } };
                respond(ARTICLE, 200);
            }
        });
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), link);
        });
        return browser;
    }

    it("ends an unattended attempt on a check whose title and status don't give it away, for the window", async () => {
        const browser = await browserClearingAt(Infinity, false);
        const result = await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.org' });
        expect(result).toMatchObject({
            status: 'failed', reason: 'needs_check', detail: 'check_not_cleared', host: 'example.org',
            page: { type: 'check', host: 'journals.example.org', path: '/doi/10.1/x' },
        });
        expect(openPdfLink).not.toHaveBeenCalled();
    });

    it.each([
        ['article', 'fixed', 5_000, false], ['article', 'rotating', 5_000, false],
        ['pdf', 'fixed', 5_000, true], ['pdf', 'rotating', 5_000, true],
        ['article', 'fixed', 2_000, true], ['article', 'rotating', 2_000, true], ['article', 'stripped', 2_000, true],
        ['pdf', 'fixed', 2_000, true], ['pdf', 'rotating', 2_000, true], ['pdf', 'stripped', 2_000, true],
    ] as const)('bounds a markup-only %s check across reloads (%s query, interval: %i ms)', async (stage, query, interval, attended) => {
        const article = 'https://www.sciencedirect.com/science/article/pii/S123';
        const file = 'https://pdf.sciencedirectassets.com/file';
        const browser = { ...browserOn(article, CHECK_HTML), attended };
        let checking = stage === 'article';
        let started = clock;
        let reloadAt = clock + interval;
        const deadline = clock + (browser.attended ? 90_000 : 30_000);
        const signal = { get aborted() { return clock > deadline; } } as AbortSignal;
        browser.html = async () => {
            if (!checking) return PDF_HTML;
            // An early read can reach a still-loading replacement document.
            if (query === 'rotating' && interval === 2_000 && (clock - started) % interval < 500) return '';
            return CHECK_HTML;
        };
        openPdfLink.mockImplementation(() => {
            checking = true;
            browser.element.currentURI.spec = file;
            respond(file);
            started = clock;
            reloadAt = clock + interval;
        });
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async ms => {
            clock += ms;
            if (checking && clock >= reloadAt) {
                const path = stage === 'pdf' ? file : article;
                const url = query === 'fixed' ? path : `${path}?token=${clock}`;
                respond(url);
                // A check can remove the token from the visible address with history.replaceState.
                browser.element.currentURI.spec = query === 'stripped' ? path : url;
                reloadAt = clock + interval;
            }
        });
        const result = await runLibraryAttempt(browser as any, { ...options(), signal });
        expect(result).toMatchObject({ reason: 'needs_check', detail: stage === 'pdf' ? 'check_on_pdf_link' : 'check_not_cleared' });
        expect(signal.aborted).toBe(false);
        if (attended) {
            expect(clock - started).toBeGreaterThanOrEqual(60_000);
            expect(clock - started).toBeLessThan(66_000);
            expect(browser.load).toHaveBeenLastCalledWith('about:blank');
        }
    });

    it.each(['clears', 'loops', 'loops after a check'])('reads a fast ScienceDirect reload again when the page %s', async outcome => {
        const article = 'https://www.sciencedirect.com/science/article/pii/S123';
        const browser = { ...browserOn(article, ''), attended: true };
        const start = clock;
        let reloadAt = start + 2_000;
        let cleared = false;
        let replacement = '';
        browser.html = async () => {
            if (outcome === 'loops' || (outcome === 'loops after a check' && clock - start >= 6_000)) return '<p>Redirecting</p>';
            return cleared ? PDF_HTML : CHECK_HTML;
        };
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async ms => {
            clock += ms;
            if (cleared || clock < reloadAt) return;
            if (replacement) {
                browser.element.currentURI.spec = replacement;
                cleared = true;
                return;
            }
            const url = `${article}?token=${clock}`;
            respond(url);
            // The response arrives just before the deadline, while the old check is still visible.
            if (outcome === 'clears' && clock - start >= 62_000) {
                replacement = url;
                reloadAt = clock + 500;
                return;
            }
            browser.element.currentURI.spec = url;
            reloadAt = clock + 2_000;
        });
        openPdfLink.mockImplementation((_element, url) => {
            for (const listener of fileListeners) listener(new Uint8Array([1]), url);
        });
        const signal = { get aborted() { return clock - start > 90_000; } } as AbortSignal;
        const result = await runLibraryAttempt(browser as any, { ...options(), signal });
        expect(result).toMatchObject(outcome === 'clears' ? { status: 'pdf' } : { reason: 'sign_in_failed' });
        expect(browser.load).not.toHaveBeenCalledWith('about:blank');
    });

    it.each([
        ['article', true], ['article', false], ['pdf', true],
    ] as const)('counts redirects faster than a poll after a ScienceDirect %s check (attended: %s)', async (stage, attended) => {
        const article = 'https://www.sciencedirect.com/science/article/pii/S123';
        const path = stage === 'article' ? article : 'https://pdf.sciencedirectassets.com/file';
        const browser = { ...browserOn(article, ''), attended };
        let checking = stage === 'article';
        let redirectAt = clock + 10_000;
        const start = clock;
        browser.html = async () => !checking ? PDF_HTML : clock < start + 10_000 ? CHECK_HTML : '<p>Redirecting</p>';
        openPdfLink.mockImplementation(() => {
            checking = true;
            browser.element.currentURI.spec = path;
            respond(path);
        });
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async ms => {
            const end = clock + ms;
            while (redirectAt <= end) {
                clock = redirectAt;
                browser.element.currentURI.spec = `${path}?redirect=${clock}`;
                respond(browser.element.currentURI.spec);
                redirectAt += 150;
            }
            clock = end;
        });
        const signal = { get aborted() { return clock - start > 30_000; } } as AbortSignal;
        const steps: string[] = [];
        const result = await runLibraryAttempt(browser as any, { ...options(), signal, onStep: step => steps.push(step) });
        expect(steps).toContain('check');
        expect(result).toMatchObject({ reason: 'sign_in_failed' });
        expect(browser.load).not.toHaveBeenCalledWith('about:blank');
    });

    it('does not renew a ScienceDirect reload exemption while a redirect still shows the old check title', async () => {
        const article = 'https://www.sciencedirect.com/science/article/pii/S123';
        const browser = { ...browserOn(article, PDF_HTML), attended: true };
        const start = clock;
        checkUntil = start + 5_000;
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async ms => {
            clock += ms;
            // A redirect does not commit a new document. The next poll still sees the old title.
            if (clock === start + 4_500) respond(article, 302);
            if (clock === start + 5_000) {
                for (const query of ['a', 'b', 'a', 'b']) respond(article + '?' + query, 302);
                browser.element.currentURI.spec = article + '?a';
                respond(browser.element.currentURI.spec);
            }
        });
        const result = await runLibraryAttempt(browser as any, options());
        expect(result).toMatchObject({ reason: 'sign_in_failed' });
        expect(openPdfLink).not.toHaveBeenCalled();
    });

    it.each(['article', 'pdf'])('reads a cleared ScienceDirect %s after an intermediate redirect near the check deadline', async stage => {
        const article = 'https://www.sciencedirect.com/science/article/pii/S123';
        const path = stage === 'article' ? article : 'https://pdf.sciencedirectassets.com/file';
        const browser = { ...browserOn(article, ''), attended: true };
        const deadline = clock + 90_000;
        let start = stage === 'article' ? clock : Infinity;
        let cleared = false;
        browser.html = async () => {
            if (start === Infinity) return PDF_HTML + '<a href="/doi/pdf/10.1/x">Download</a>';
            if (!cleared) return CHECK_HTML;
            return stage === 'article' ? PDF_HTML : '<p>Preparing file</p>';
        };
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async ms => {
            clock += ms;
            if (cleared || clock - start < 62_000) return;
            cleared = true;
            respond('https://www.sciencedirect.com/handoff', 302);
            browser.element.currentURI.spec = path + '?cleared=1';
            respond(browser.element.currentURI.spec);
        });
        openPdfLink.mockImplementation((_element, url) => {
            if (stage === 'pdf' && !cleared) {
                start = clock;
                browser.element.currentURI.spec = path;
                respond(path);
                return;
            }
            for (const listener of fileListeners) listener(new Uint8Array([1]), url);
        });
        const signal = { get aborted() { return clock > deadline; } } as AbortSignal;
        const steps: string[] = [];
        const result = await runLibraryAttempt(browser as any, {
            ...options(), signal,
            onStep: (step, details) => steps.push(details.link ? `${step} ${details.link.index}` : step),
        });
        // An ordinary HTML response to a PDF link leaves the next link available.
        expect(result).toMatchObject({ status: 'pdf' });
        expect(openPdfLink).toHaveBeenCalledTimes(stage === 'article' ? 1 : 2);
        if (stage === 'pdf') expect(steps.slice(steps.indexOf('pdf 1'))).toEqual(['pdf 1', 'check', 'pdf 1', 'pdf 2']);
        expect(browser.load).not.toHaveBeenCalledWith('about:blank');
    });

    it('goes on to the article once such a check clears by itself in time', async () => {
        const browser = await browserClearingAt(clock + 6_000, false);
        expect(await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.org' }))
            .toMatchObject({ status: 'pdf', url: 'https://journals.example.org/a.pdf' });
    });

    it('waits in the window while the user passes such a check, then gets the PDF', async () => {
        const steps: string[] = [];
        const browser = await browserClearingAt(clock + 60_000, true);
        const result = await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.org', onStep: (step) => steps.push(step) });
        expect(result).toMatchObject({ status: 'pdf', url: 'https://journals.example.org/a.pdf' });
        expect(steps).toEqual(['opening', 'check', 'opening', 'article', 'pdf']);
    });

    it("keeps a publisher's sign-in form apart from other pages, and records where it ended", async () => {
        const login = 'https://journals.example.org/action/showLogin;jsessionid=SECRET?redirectUri=%2Fdoi%2F10.1%2Fx&idp=https%3A%2F%2Flibrary.example.edu';
        const result = await runLibraryAttempt(browserOn(login, PASSWORD_HTML) as any, { ...options(), targetBase: 'example.org' });
        expect(result).toEqual(expect.objectContaining({
            status: 'failed', reason: 'no_pdf', detail: 'publisher_sign_in', host: 'example.org',
            page: { type: 'sign_in', host: 'journals.example.org', path: '/action/showLogin' },
        }));
        expect(JSON.stringify(result)).not.toMatch(/SECRET|library\.example\.edu|redirectUri/);
    });

    it("ends on another paper's page as final", async () => {
        const html = '<meta name="citation_doi" content="10.1234/other">';
        expect(await runLibraryAttempt(browserOn('https://journals.example.org/doi/10.1234/other', html) as any, { ...options(), targetBase: 'example.org' }))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'other_article', page: { type: 'other_article', path: '/doi/10.1234/other' } });
    });

    it("can't confirm a page that names no DOI when the DOI has no registered site", async () => {
        expect(await runLibraryAttempt(browserOn('https://doi.org/10.1/x', '<h1>DOI Not Found</h1>') as any, { ...options(), targetBase: null }))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'page_unverified', host: null, page: { type: 'unknown', host: null, path: null } });
    });

    it("reads a proxied sign-in page as the publisher's", async () => {
        const proxied = 'https://journals-example-org.ezproxy.lib.example.edu/action/showLogin?x=1';
        const result = await runLibraryAttempt(browserOn(proxied, PASSWORD_HTML) as any, {
            ...options(), gateway: ezproxyGateway('login.ezproxy.lib.example.edu'), targetBase: 'example.org',
        });
        expect(result).toMatchObject({ detail: 'publisher_sign_in', page: { type: 'sign_in', host: 'journals.example.org', path: '/action/showLogin' } });
    });

    it('hands a PDF link answered by a check page with status 200 to the window, and waits there for the file', async () => {
        let linkOpened = false;
        const browser = { ...browserOn(ARTICLE, ''), html: async () => (linkOpened ? CHECK_HTML : PDF_HTML) };
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            linkOpened = true;
            respond(link, 200);
        });
        expect(await runLibraryAttempt(browser as any, options()))
            .toMatchObject({ status: 'failed', reason: 'needs_check', detail: 'check_on_pdf_link', page: { type: 'check' } });

        linkOpened = false;
        let fileAt = Infinity;
        const { systemDelay } = await import('../../../src/utils/systemTimers');
        vi.mocked(systemDelay).mockImplementation(async (ms: number) => {
            clock += ms;
            if (clock >= fileAt) {
                fileAt = Infinity;
                for (const listener of fileListeners) listener(new Uint8Array([37, 80, 68, 70]), 'https://journals.example.org/a.pdf');
            }
        });
        openPdfLink.mockImplementation((_element: unknown, link: string) => {
            linkOpened = true;
            fileAt = clock + 30_000;
            respond(link, 200);
        });
        const steps: string[] = [];
        const result = await runLibraryAttempt({ ...browser, attended: true } as any, { ...options(), onStep: (step) => steps.push(step) });
        expect(result).toMatchObject({ status: 'pdf' });
        expect(steps).toContain('check');
    });

    it.each(['<script src="/_Incapsula_Resource?SWJIYLWA=abc"></script>', CHECK_HTML])(
        'follows the PDF when matching DOI metadata accompanies %s', async (markup) => {
            const browser = await browserClearingAt(Infinity, false);
            browser.html = async () => PDF_HTML + markup;
            expect(await runLibraryAttempt(browser as any, options())).toMatchObject({ status: 'pdf' });
        },
    );

    it.each(['document', 'response', 'file'])('ignores a stale PDF challenge when a new %s arrives during the read', async replacement => {
        const browser = await browserClearingAt(Infinity, false);
        const url = 'https://journals.example.org/a.pdf';
        openPdfLink.mockImplementation(() => {
            browser.element.currentURI.spec = url;
            browser.element.browsingContext.currentWindowGlobal = { id: 3 };
            respond(url);
        });
        browser.html = vi.fn().mockResolvedValueOnce(PDF_HTML).mockImplementationOnce(async () => {
            if (replacement === 'document') browser.element.browsingContext.currentWindowGlobal = { id: 4 };
            if (replacement === 'response') respond(url);
            if (replacement === 'file') for (const listener of fileListeners) listener(new Uint8Array([1]), url);
            return CHECK_HTML;
        }).mockResolvedValue('<p>No file here</p>');
        const result = await runLibraryAttempt(browser as any, options());
        expect(result).toMatchObject(replacement === 'file' ? { status: 'pdf', url } : { reason: 'no_pdf', detail: 'pdf_link_not_pdf' });
    });

    it.each([
        ['document', CHECK_HTML],
        ['document', '<meta name="citation_doi" content="10.1234/other">'],
        ['response', CHECK_HTML],
    ])(
        'discards a late article read across a same-URL %s change (%s)', async (replacement, stale) => {
            const browser = await browserClearingAt(Infinity, false);
            browser.html = vi.fn().mockImplementationOnce(async () => {
                if (replacement === 'document') browser.element.browsingContext.currentWindowGlobal = { id: 3 };
                else respond(ARTICLE);
                return stale;
            }).mockResolvedValue(PDF_HTML);
            const steps: string[] = [];
            const result = await runLibraryAttempt(browser as any, { ...options(), onStep: step => steps.push(step) });
            expect(result.status).toBe('pdf');
            expect(steps).not.toContain('check');
        },
    );

    it.each([
        ['https://www.tandfonline.com/action/ssostart', samlGateway(['idp.example.edu'])],
        ['https://journals.example.org/saml/login', OPENATHENS_GATEWAY],
        [SIGN_IN, OPENATHENS_GATEWAY],
    ] as const)('recognises a markup-only check during hand-off at %s', async (url, gateway) => {
        const deadline = clock + 30_000;
        const signal = { get aborted() { return clock >= deadline; } } as AbortSignal;
        const result = await runLibraryAttempt(browserOn(url, CHECK_HTML) as any, { ...options(), signal, url, gateway });
        expect(result).toMatchObject({ reason: 'needs_check', detail: 'check_not_cleared', page: { type: 'check' } });
        expect(clock).toBeLessThan(deadline);
    });

    it('does not call an unidentified publisher page the article', async () => {
        const steps: string[] = [];
        const result = await runLibraryAttempt(browserOn(ARTICLE, '<h1>Sorry</h1>') as any, {
            ...options(), targetBase: 'example.org', onStep: step => steps.push(step),
        });
        expect(result).toMatchObject({ detail: 'publisher_page', page: { type: 'publisher' } });
        expect(steps).not.toContain('article');
    });

    it('does not retain an off-site university sign-in address', async () => {
        const url = 'https://weblogin.university.edu/interaction/PRIVATE?code=omit';
        const result = await runLibraryAttempt(browserOn(url, PASSWORD_HTML) as any, { ...options(), targetBase: 'example.org' });
        expect(result).toMatchObject({ host: null, page: { type: 'off_domain', host: null, path: null } });
    });

    it('preserves the response status for a file that was not a PDF', async () => {
        openPdfLink.mockImplementation((_element, url) => {
            for (const listener of responseListeners) listener({ url, status: 200, file: true });
            for (const listener of fileListeners) listener(new Uint8Array(), url);
        });
        expect(await runLibraryAttempt(browserOn(ARTICLE, PDF_HTML) as any, { ...options(), targetBase: 'example.org' }))
            .toMatchObject({ detail: 'pdf_link_not_pdf', httpStatus: 200, page: { type: 'unknown', path: '/a.pdf' } });
    });

    it('records the actual PDF refusal page without assuming its type', async () => {
        const browser = browserOn(ARTICLE, PDF_HTML);
        openPdfLink.mockImplementation(() => {
            const end = 'https://journals.example.org/denied';
            browser.element.currentURI.spec = end;
            respond(end, 403);
            browser.html = async () => '<title>Access refused</title>';
        });
        expect(await runLibraryAttempt(browser as any, { ...options(), targetBase: 'example.org' }))
            .toMatchObject({ detail: 'pdf_link_refused', page: { type: 'unknown', host: 'journals.example.org', path: '/denied' } });
    });

    it('records the library’s own page without its address', async () => {
        const denied = 'https://login.openathens.net/auth/example.edu/o/12345';
        expect(await runLibraryAttempt(browserOn(denied, '<p>Error OA-AP-4032-01: Access denied</p>') as any, options()))
            .toMatchObject({ detail: 'not_provided', page: { type: 'library', host: null, path: null } });
    });
});
