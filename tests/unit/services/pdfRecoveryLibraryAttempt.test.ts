import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let clock = 0;
/** Whether the page shows a check, as `isCheckPage` reads it. */
let checkUntil = 0;
const chainListeners: Array<(response: any, channel: any) => void> = [];
const responseListeners: Array<(response: any) => void> = [];
const fileListeners: Array<(bytes: Uint8Array, url: string) => void> = [];
const openPdfLink = vi.fn();
const blockRequests = vi.fn((..._args: unknown[]) => () => {});

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/systemTimers', () => ({
    systemDelay: vi.fn(async (ms: number) => { clock += ms; }),
}));
vi.mock('../../../src/services/itemImport/pdfLinkImport', () => ({ looksLikePdfBytes: () => true }));
vi.mock('../../../src/services/pdfRecovery/pageResponses', () => ({
    isCheckPage: () => clock < checkUntil,
    blockRequests: (...args: unknown[]) => blockRequests(...args),
    watchPageResponses: (_target: unknown, listener: (response: any, channel: any) => void) => {
        chainListeners.push(listener);
        return () => {};
    },
}));
vi.mock('../../../src/services/pdfRecovery/siteBrowserSource', () => ({
    openPdfLink: (...args: unknown[]) => openPdfLink(...args),
    catchFile: (_target: unknown, onFile: (bytes: Uint8Array, url: string) => void, onResponse: (response: any) => void) => {
        fileListeners.push(onFile);
        responseListeners.push(onResponse);
        return () => {};
    },
}));

import { runLibraryAttempt } from '../../../src/services/pdfRecovery/library/attempt';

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
    return { element, load, html: async () => '', attended: false };
}

const options = () => ({
    url: 'https://go.openathens.net/redirector/example.edu?url=https%3A%2F%2Fdoi.org%2F10.1%2Fx',
    doi: '10.1/x',
    targetBase: null,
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
            onBlocked();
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
        const controller = new AbortController();
        // Only a page taken for a hand-off is read before it settles: end the attempt there.
        const browser = { ...browserOn(signIn, ''), html: async () => { controller.abort(); return ''; } };
        expect(await runLibraryAttempt(browser as any, { ...options(), signal: controller.signal }))
            .toMatchObject({ status: 'failed', reason: 'needs_sign_in' });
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

/** A document response at `url`, as the page's watchers see it. */
function respond(url: string, status = 200) {
    const response = { url, status, challenged: false, file: false };
    for (const listener of chainListeners) listener(response, { cancel: vi.fn() });
    for (const listener of responseListeners) listener(response);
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

describe('library attempt on the article', () => {
    beforeEach(() => {
        clock = 1_000_000;
        checkUntil = 0;
        chainListeners.length = 0;
        responseListeners.length = 0;
        fileListeners.length = 0;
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

    it('stops saying "checking" once the check clears', async () => {
        checkUntil = clock + 4_000;
        const steps: string[] = [];
        await runLibraryAttempt(browserOn(ARTICLE, ARTICLE_HTML) as any, { ...options(), onStep: (step) => steps.push(step) });
        expect(steps.slice(0, 3)).toEqual(['opening', 'check', 'opening']);
    });

    it('ends a paper whose PDF link leads to a consent page as no PDF', async () => {
        const html = `${ARTICLE_HTML}<meta name="citation_pdf_url" content="/a.pdf">`;
        const browser = browserOn(ARTICLE, html);
        openPdfLink.mockImplementation(() => {
            browser.element.currentURI = { spec: 'https://journals.example.org/action/authenticateSharedSP?redirectUri=x' };
            respond(browser.element.currentURI.spec);
        });
        expect(await runLibraryAttempt(browser as any, options()))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'pdf_link_not_pdf' });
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
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'pdf_link_refused', host: 'journals.example.org' });
        expect(await runLibraryAttempt(browserOn(ARTICLE, ARTICLE_HTML) as any, options()))
            .toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'no_pdf_link' });
    });

    it('reports no host for a page on the way that is not the paper\'s publisher', async () => {
        const gateway = 'https://access.library.example.edu/denied';
        const result = await runLibraryAttempt(browserOn(gateway, '<p>No access</p>') as any, { ...options(), targetBase: 'example.org' });
        expect(result).toMatchObject({ status: 'failed', reason: 'no_pdf', detail: 'not_article', host: null });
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
        expect(openPdfLink).toHaveBeenCalledWith(browser.element, 'https://journals.example.org/doi/pdf/10.1/x?download=true', ARTICLE);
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
