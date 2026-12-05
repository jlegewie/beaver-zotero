import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import {
    LIBRARY_ATTEMPT_BUDGET_MS,
    LIBRARY_PACE_MS,
    LIBRARY_TEST_DOI,
    LibraryAccess,
    type LibraryAccessDeps,
    type LibraryAttemptResult,
    type LibraryConfig,
    type LibraryWindow,
} from '../../../src/services/pdfRecovery/library/access';
import { isArticlePage, isConsentPage, libraryPdfLinks, normalizeDoi } from '../../../src/services/pdfRecovery/library/article';
import {
    RedirectChain,
    baseDomain,
    isProxyHost,
    publisherHost,
    unwrapProxyHost,
} from '../../../src/services/pdfRecovery/library/chain';
import { libraryArticleLink, libraryNameFromDomain, parseLibraryLink } from '../../../src/services/pdfRecovery/library/link';
import { LIBRARY_DAILY_LIMIT, LIBRARY_RUN_LIMIT, type LibraryAccessSnapshot } from '../../../src/services/pdfRecovery/library/types';
import type { CheckWindow } from '../../../src/services/pdfRecovery/checkWindow';

const PREFIX = 'https://go.openathens.net/redirector/example.edu?url=';
const DOI = '10.1000/xyz123';

describe('library link', () => {
    it('reads a redirector link and cuts a whole article link down to its prefix', () => {
        expect(parseLibraryLink(' https://go.openathens.net/redirector/harvard.edu?url= ')).toEqual({
            ok: true, prefix: 'https://go.openathens.net/redirector/harvard.edu?url=', name: 'Harvard Library',
        });
        const whole = parseLibraryLink('https://go.openathens.net/redirector/Example.AC.UK?url=https%3A%2F%2Fdoi.org%2F10.1%2Fx');
        expect(whole).toMatchObject({ ok: true, prefix: 'https://go.openathens.net/redirector/example.ac.uk?url=' });
        expect(parseLibraryLink('https://go.openathens.net/redirector/mit.edu')).toMatchObject({ ok: true, name: 'MIT Library' });
    });

    it('tells EZproxy links and other links apart from an empty field', () => {
        expect(parseLibraryLink('   ')).toEqual({ ok: false, reason: 'empty' });
        expect(parseLibraryLink('https://ezproxy.example.edu/login?url=https://doi.org/10.1/x')).toEqual({ ok: false, reason: 'ezproxy' });
        expect(parseLibraryLink('https://proxy.example.edu/login?qurl=x')).toEqual({ ok: false, reason: 'ezproxy' });
        expect(parseLibraryLink('https://example.edu/library')).toEqual({ ok: false, reason: 'invalid' });
        expect(parseLibraryLink('https://go.openathens.net/redirector/')).toEqual({ ok: false, reason: 'invalid' });
    });

    it('names a library from its organisation domain', () => {
        expect(libraryNameFromDomain('library.harvard.edu')).toBe('Harvard Library');
        expect(libraryNameFromDomain('ox.ac.uk')).toBe('OX Library');
        expect(libraryNameFromDomain('www.manchester.ac.uk')).toBe('Manchester Library');
    });

    it('appends the encoded doi.org link to the prefix', () => {
        expect(libraryArticleLink(PREFIX, '10.1000/a?b')).toBe(`${PREFIX}https%3A%2F%2Fdoi.org%2F10.1000%2Fa%3Fb`);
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
            'before', 'before', 'before', 'before', 'openathens', 'idp', 'idp', 'idp', 'openathens', 'returned', 'returned',
        ]);
        expect(chain.enteredOpenAthens).toBe(true);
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
        expect(chain.enteredOpenAthens).toBe(false);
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
        expect(publisherHost('login.openathens.net')).toBeNull();
        expect(publisherHost('www.nature.com')).toBe('www.nature.com');
        expect(publisherHost(null)).toBeNull();
    });

    it('finds base domains without the public suffix list', () => {
        expect(baseDomain('sp.publisher.co.uk')).toBe('publisher.co.uk');
        expect(baseDomain('onlinelibrary.wiley.com')).toBe('wiley.com');
        expect(baseDomain('wiley.com')).toBe('wiley.com');
    });
});

describe('article page', () => {
    const page = (url: string, html: string, doi: string | null = DOI) => ({ url, html, doi });

    it('recognises the article by its DOI, even with a sign-in box', () => {
        const html = `<meta name="citation_doi" content="doi:${DOI.toUpperCase()}"><input type="password">`;
        expect(isArticlePage(page('https://other.org/a', html), null)).toBe(true);
        expect(isArticlePage(page('https://other.org/a', '<meta name="dc.identifier" content="https://doi.org/10.1000/other">'), null)).toBe(false);
    });

    it('recognises the article on the DOI target domain without a password field', () => {
        expect(isArticlePage(page('https://www.publisher.com/a', '<p>Abstract</p>'), 'publisher.com')).toBe(true);
        expect(isArticlePage(page('https://www.publisher.com/login', '<input type=password>'), 'publisher.com')).toBe(false);
        expect(isArticlePage(page('https://www.elsewhere.com/a', '<p>Abstract</p>'), 'publisher.com')).toBe(false);
    });

    it("rejects another paper's page on the DOI target domain, by either DOI field", () => {
        const other = (name: string) => `<meta name="${name}" content="10.1000/other"><p>Abstract</p>`;
        expect(isArticlePage(page('https://www.publisher.com/b', other('citation_doi')), 'publisher.com')).toBe(false);
        expect(isArticlePage(page('https://www.publisher.com/b', other('dc.identifier')), 'publisher.com')).toBe(false);
        expect(isArticlePage(page('https://www.publisher.com/b', '<meta name="dc.identifier" content="info:doi/10.1000/other">'), 'publisher.com')).toBe(false);
        expect(isArticlePage(page('https://www.publisher.com/b', '<meta name="citation_doi" content="10.1000.10/other">'), 'publisher.com')).toBe(false);
        // The paper's own DOI as a percent-encoded resolver link is still the paper's.
        expect(isArticlePage(page('https://www.publisher.com/a', '<meta name="dc.identifier" content="https://doi.org/10.1000/a%28b%29">', '10.1000/a(b)'), 'publisher.com')).toBe(true);
        // An identifier that isn't a DOI says nothing about which paper it is.
        expect(isArticlePage(page('https://www.publisher.com/a', '<meta name="dc.identifier" content="ISSN 1234-5678">'), 'publisher.com')).toBe(true);
    });

    it("recognises the article on a managed proxy by its publisher's host", () => {
        expect(isArticlePage(page('https://www-publisher-com.proxy.openathens.net/a', '<p>Abstract</p>'), 'publisher.com')).toBe(true);
        expect(isArticlePage(page('https://login.openathens.net/a', '<p>Choose</p>'), 'openathens.net')).toBe(false);
    });

    it('normalises DOIs', () => {
        expect(normalizeDoi(' https://dx.doi.org/10.1/AB ')).toBe('10.1/ab');
        expect(normalizeDoi('doi: 10.1/x')).toBe('10.1/x');
    });

    it('takes citation_pdf_url, else an Atypon file link', () => {
        expect(libraryPdfLinks(page('https://www.publisher.com/a', '<meta name="citation_pdf_url" content="/pdf/a.pdf">'))).toEqual(['https://www.publisher.com/pdf/a.pdf']);
        expect(libraryPdfLinks(page('https://journals.example.org/doi/10.1000/xyz123', `<a href="/doi/epdf/${DOI}?src=x">Read</a>`)))
            .toEqual([`https://journals.example.org/doi/pdf/${DOI}?download=true`]);
        expect(libraryPdfLinks(page('https://www.publisher.com/a', '<p>No file</p>'))).toEqual([]);
    });

    it('takes the file behind SAGE\'s eReader link', () => {
        const html = `<a href="/doi/suppl/${DOI}/suppl_file/s1.pdf">Supplement</a><a href="/doi/reader/${DOI}" class="btn btn--pdf">View PDF/EPUB</a>`;
        expect(libraryPdfLinks(page(`https://journals.sagepub.com/doi/${DOI}`, html))[0]).toBe(`https://journals.sagepub.com/doi/pdf/${DOI}?download=true`);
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
        expect(libraryPdfLinks(page(`https://journals.example.org/doi/${DOI}`, html))).toEqual([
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
        expect(libraryPdfLinks(page(`https://journals.example.org/doi/${DOI}`, html))).toEqual([]);
    });

    it('keeps each distinct Atypon file link, in page order', () => {
        const html = `<a href="/doi/pdf/${DOI}">Download</a><a href="/doi/pdfdirect/${DOI}">Download</a>`;
        expect(libraryPdfLinks(page(`https://journals.example.org/doi/${DOI}`, html))).toEqual([
            `https://journals.example.org/doi/pdf/${DOI}?download=true`,
            `https://journals.example.org/doi/pdfdirect/${DOI}?download=true`,
        ]);
    });

    it('prefers a file link on the page to a reader link before it', () => {
        const html = `<a href="/doi/reader/${DOI}">Read</a><a href="/doi/pdfdirect/${DOI}">Download PDF</a>`;
        expect(libraryPdfLinks(page(`https://journals.example.org/doi/${DOI}`, html))[0]).toBe(`https://journals.example.org/doi/pdfdirect/${DOI}?download=true`);
    });
});

/** A sign-in window the test drives through its chain. */
function signInWindow() {
    const state = { location: '', title: '', quiet: 0 };
    const gone = new AbortController();
    let ended: 'user' | 'timeout' | 'beaver' | null = null;
    const window = {
        signal: gone.signal,
        location: () => state.location,
        title: () => state.title,
        lastResponse: () => null,
        quietFor: () => state.quiet,
        endedBy: () => ended,
        focus: vi.fn(),
        close: vi.fn(() => { ended ??= 'beaver'; gone.abort(); }),
    } as unknown as CheckWindow;
    const chain = new RedirectChain();
    const libraryWindow: LibraryWindow = { window, chain };
    return {
        libraryWindow,
        state,
        visit(urls: string[], quiet = 2_000) {
            for (const url of urls) chain.push(url);
            state.location = urls[urls.length - 1];
            state.quiet = quiet;
        },
        end(by: 'user' | 'timeout') { ended = by; gone.abort(); },
    };
}

function setup(overrides: Partial<LibraryAccessDeps> = {}) {
    let config: LibraryConfig | null = { prefix: PREFIX, name: 'Example Library', confirmed: true };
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
        openWindow: vi.fn(() => {
            const next = signInWindow();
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

    it('is not connected until a sign-in confirmed the link', () => {
        const { library, setConfig } = setup();
        expect(library.connected()).toBe(true);
        expect(library.articleLink(DOI)).toBe(libraryArticleLink(PREFIX, DOI));
        setConfig({ prefix: PREFIX, name: 'X', confirmed: false });
        expect(library.connected()).toBe(false);
        expect(library.articleLink(DOI)).toBeNull();
    });

    it('fetches a paper and records it as added', async () => {
        const { library, attempts } = setup();
        const result = await library.fetch(ref('A'), fetchOptions());
        expect(result.status).toBe('pdf');
        expect(attempts[0]).toMatchObject({ doi: DOI, targetBase: 'publisher.com' });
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
        setConfig({ prefix: PREFIX, name: 'Example Library', confirmed: true });
        await library.fetch(ref('B'), fetchOptions());
        expect(attempts).toHaveLength(2);
    });

    it('keeps a paper retryable when the library gave its PDF but Zotero could not save it', async () => {
        const { library } = setup();
        const browse = vi.fn(async () => ({ status: 'failed' as const, reason: 'no_pdf' as const, host: null, detail: 'not_saved' as const }));
        await library.exclusive(() => library.attemptHere(ref('S'), { doi: DOI, signal: new AbortController().signal }, browse));
        expect(library.outcome(ref('S'))).toBeUndefined();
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
        expect(browse).toHaveBeenCalledWith(expect.objectContaining({ prefix: PREFIX, doi: DOI, targetBase: 'publisher.com' }));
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
            { title: DOI, outcome: 'library_limit' },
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

    describe('sign-in', () => {
        it('confirms a connection once the window returns through OpenAthens', async () => {
            const { library, deps, windows, setConfig } = setup();
            setConfig(null);
            const connecting = library.connect(PREFIX, 'Example Library');
            await flush();
            expect(deps.clearContainer).toHaveBeenCalled();
            expect(deps.openWindow).toHaveBeenCalledWith(libraryArticleLink(PREFIX, LIBRARY_TEST_DOI));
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
            expect((await library.fetch(ref('B'), fetchOptions())).status).toBe('pdf');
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
