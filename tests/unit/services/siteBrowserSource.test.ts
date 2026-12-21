/**
 * Beaver's download from a recovery site that turns away plain requests:
 * the paper's page in a hidden browser, then the site's PDF link with the
 * page as referrer, the file taken off that browser's own response.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { logger } from '@beaver/agent-core/platform/logger';
import { catchFile, openPdfLink, siteBrowserSource, SITE_BROWSER_ACCESS_METHOD } from '../../../src/services/pdfRecovery/siteBrowserSource';
import { OFF_SITE_MS, pdfRecoverySite } from '../../../src/services/pdfRecovery/sites';
import { createPdfFetchDiagnostics } from '../../../src/services/pdfFetchDiagnostics';
import { ChallengeUrlSkipped } from '../../../src/utils/pdfChallengeUrls';

const OUP = pdfRecoverySite('academic.oup.com')!;
const PAGE = 'https://academic.oup.com/jamia/article/32/1/1/123';
const PDF_LINK = 'https://academic.oup.com/jamia/article-pdf/32/1/1/x.pdf';
const DOI = '10.1093/jamia/ocaf065';
/** The imported item: its DOI makes its page `https://doi.org/<DOI>`. */
const ITEM = {
    loadDataType: async () => {},
    getField: (field: string) => (field === 'DOI' ? DOI : ''),
} as any;
const PDF_BYTES = '%PDF-1.7 test';

/** One top-level response, as the network observer sees it. */
interface FakeResponse {
    /** Where it lands; the page the browser shows by default. */
    url?: string;
    status?: number;
    headers?: Record<string, string>;
    /** The title the page shows once it loads. */
    title?: string;
}

/** A Cloudflare check: the header Cloudflare marks one with, whatever the page's language. */
const CF_CHALLENGE: FakeResponse = { status: 403, headers: { 'cf-mitigated': 'challenge', Server: 'cloudflare' }, title: 'Un instant…' };

/** What the fake site does: the page it shows, and what its PDF link answers. */
interface Scenario {
    pageTitle: string;
    /** `pdf`: the file; `page`: a page instead (`pdfLinkAnswer`); `nothing`: no answer at all. */
    pdfLink: 'pdf' | 'page' | 'nothing';
    /** What the PDF link answers when it answers with a page; the paper's page again by default. */
    pdfLinkAnswer?: FakeResponse;
    /** Final file URL after any PDF link redirect. */
    pdfUrl?: string;
    /** What the paper's page answers with. */
    pageResponse?: FakeResponse;
    /** How long the paper's page takes to load. */
    pageDelayMs?: number;
    /** The paper's link answers with a PDF from this URL instead of its page. */
    pageIsPdf?: string;
    /** Where a DOI link leads; the OUP paper's page by default. */
    doiLeadsTo?: string;
    /** How the PDF arrives; a PDF in one piece by default. */
    file?: FakeFile;
}

/** A file response: its headers, its body, and how its data arrives. */
interface FakeFile {
    headers?: Record<string, string>;
    body?: string;
    /** In this many pieces, `gapMs` apart. */
    pieces?: number;
    gapMs?: number;
    /** The site stops sending after the last piece and never ends the response. */
    stalls?: boolean;
}

let scenario: Scenario;
let browsers: FakeBrowser[];
let observers: Array<{ observe: (subject: unknown, topic: string) => void }>;
/** The page's own listener of a PDF response taken off it. */
let replacedListener: { onStopRequest: ReturnType<typeof vi.fn> };
let reserveSiteTurn: ReturnType<typeof vi.fn>;
let closeSite: ReturnType<typeof vi.fn>;
let noteChallenge: ReturnType<typeof vi.fn>;
let written: Map<string, Uint8Array>;

class FakeBrowser {
    _createdPromise = Promise.resolve();
    destroyed = false;
    loadedWith: any = null;
    pageLoadedWith: any = null;
    listeners: any[] = [];
    /** The pages `load` was asked for. */
    requested: string[] = [];
    currentURI = { spec: 'about:blank' };
    _browser: any;

    constructor(readonly options: Record<string, unknown>) {
        browsers.push(this);
        const currentTitle = () => (this.currentURI.spec === 'about:blank' ? '' : scenario.pageTitle);
        const currentURI = () => this.currentURI;
        // As Zotero's HiddenBrowser forwards them: the page lives on the `<browser>`.
        this._browser = {
            get currentURI() { return currentURI(); },
            get contentTitle() { return currentTitle(); },
            webProgress: {
                addProgressListener: (listener: unknown) => this.listeners.push(listener),
                removeProgressListener: (listener: unknown) => { this.listeners = this.listeners.filter((l) => l !== listener); },
            },
            // Zotero's page-data actor, which the check window's browser is read through.
            browsingContext: {
                currentWindowGlobal: {
                    getActor: () => ({ sendQuery: async () => `<meta name="citation_pdf_url" content="${PDF_LINK}">` }),
                },
            },
            loadURI: (uri: { spec: string }, params: any) => {
                // The check window loads the paper's page through its `<browser>`.
                if (uri.spec.startsWith('https://doi.org/')) {
                    this.pageLoadedWith = params;
                    this.showPage();
                    return;
                }
                this.loadedWith = { url: uri.spec, params };
                setTimeout(() => {
                    if (scenario.pdfLink === 'pdf') {
                        this.sendPdf(scenario.pdfUrl ?? uri.spec);
                    } else if (scenario.pdfLink === 'page') {
                        this.commit(scenario.pdfLinkAnswer ?? {});
                    }
                }, 100);
            },
        };
    }

    async load(url: string) {
        this.requested.push(url);
        this.showPage(url.startsWith('https://doi.org/') ? scenario.doiLeadsTo ?? PAGE : url);
        return true;
    }

    /** A top-level response for this browser, as the network observer sees it. Returns its channel. */
    respond(url: string, status: number, headers: Record<string, string>): any {
        const lower = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
        const channel: any = {
            URI: { spec: url },
            isDocument: true,
            loadInfo: { isTopLevelLoad: true },
            responseStatus: status,
            notificationCallbacks: { getInterface: () => ({ topFrameElement: this._browser }) },
            // As Gecko's: a header the response lacks throws.
            getResponseHeader: (name: string) => {
                const value = lower.get(name.toLowerCase());
                if (value === undefined) throw new Error('NS_ERROR_NOT_AVAILABLE');
                return value;
            },
            setNewListener: (next: unknown) => { channel.listener = next; return replacedListener; },
        };
        channel.QueryInterface = () => channel;
        for (const observer of [...observers]) observer.observe(channel, 'http-on-examine-response');
        return channel;
    }

    /** A file response from `url` (`scenario.file`, a PDF by default), as the network observer sees it. */
    sendPdf(url: string, file: FakeFile = scenario.file ?? {}) {
        const channel = this.respond(url, 200, file.headers ?? { 'Content-Type': 'application/pdf; charset=UTF-8' });
        const bytes = new TextEncoder().encode(file.body ?? PDF_BYTES);
        const pieces = file.pieces ?? 1;
        const size = Math.ceil(bytes.length / pieces);
        const send = (piece: number) => {
            const chunk = bytes.subarray(piece * size, (piece + 1) * size);
            channel.listener.onDataAvailable(channel, chunk, 0, chunk.length);
            if (piece + 1 < pieces) setTimeout(() => send(piece + 1), file.gapMs ?? 0);
            else if (!file.stalls) channel.listener.onStopRequest(channel, 0);
        };
        send(0);
    }

    /** A page arrives: its response, then a new top-level document at its URL. */
    commit(response: FakeResponse) {
        const spec = response.url ?? this.currentURI.spec;
        this.respond(spec, response.status ?? 200, { 'Content-Type': 'text/html; charset=utf-8', ...response.headers });
        if (response.title !== undefined) scenario.pageTitle = response.title;
        this.currentURI = { spec };
        for (const listener of this.listeners) listener.onLocationChange({ isTopLevel: true }, null, null, 0);
    }

    /** The paper's page arrives after `scenario.pageDelayMs`, as a new top-level document. */
    showPage(spec = PAGE) {
        // The paper's link answered with a PDF itself.
        if (scenario.pageIsPdf) {
            setTimeout(() => this.sendPdf(scenario.pageIsPdf!), 100);
            return;
        }
        const commit = () => this.commit({ ...scenario.pageResponse, url: scenario.pageResponse?.url ?? spec });
        if (scenario.pageDelayMs) setTimeout(commit, scenario.pageDelayMs);
        else commit();
    }

    async getPageData() {
        return { documentHTML: `<meta name="citation_pdf_url" content="${PDF_LINK}">` };
    }

    destroy() {
        this.destroyed = true;
    }
}

beforeEach(() => {
    vi.useFakeTimers();
    scenario = { pageTitle: 'Adoption of AI in healthcare | JAMIA', pdfLink: 'pdf' };
    browsers = [];
    observers = [];
    replacedListener = { onStopRequest: vi.fn() };
    written = new Map();
    reserveSiteTurn = vi.fn(async () => {});
    closeSite = vi.fn();
    noteChallenge = vi.fn();
    vi.mocked(logger).mockClear();
    (globalThis as any).ChromeUtils = {
        importESModule: (url: string) => (url.includes('HiddenBrowser')
            ? { HiddenBrowser: FakeBrowser }
            : { setTimeout, clearTimeout }),
        generateQI: () => () => {},
    };
    (globalThis as any).Ci = {
        nsILoadContext: {},
        nsIWebProgressListener: { LOCATION_CHANGE_SAME_DOCUMENT: 1 },
        nsIWebProgress: { NOTIFY_LOCATION: 1 },
        nsIReferrerInfo: { UNSAFE_URL: 5, SAME_ORIGIN: 6, STRICT_ORIGIN_WHEN_CROSS_ORIGIN: 8 },
        nsIWebNavigation: { LOAD_FLAGS_BYPASS_CACHE: 256 },
        nsIHttpChannel: {},
        nsITraceableChannel: {},
    };
    (globalThis as any).Components = {
        Constructor: (contract: string) => (contract.includes('binaryinputstream')
            // Reads the bytes the fake response hands the listener.
            ? function BinaryInputStream(this: any, stream: Uint8Array) {
                this.readArrayBuffer = (count: number, buffer: ArrayBuffer) => new Uint8Array(buffer).set(stream.subarray(0, count));
            }
            : function ReferrerInfo(this: any, policy: number, send: boolean, uri: unknown) { Object.assign(this, { policy, send, uri }); }),
        isSuccessCode: (status: number) => status === 0,
        results: { NS_BINDING_ABORTED: 0x804b0002 },
    };
    (globalThis as any).Services = {
        obs: {
            addObserver: vi.fn((observer: any) => observers.push(observer)),
            removeObserver: vi.fn((observer: any) => { observers = observers.filter((o) => o !== observer); }),
        },
        io: { newURI: (spec: string) => ({ spec }) },
        scriptSecurityManager: {
            createContentPrincipal: (uri: { spec: string }) => ({ origin: uri.spec }),
            getSystemPrincipal: () => 'system',
        },
    };
    (globalThis as any).PathUtils = { join: (...parts: string[]) => parts.join('/') };
    (globalThis as any).IOUtils = {
        write: vi.fn(async (path: string, bytes: Uint8Array) => { written.set(path, bytes); }),
        remove: vi.fn(async () => {}),
    };
    (globalThis as any).Zotero = {
        VersionHeader: { getPlainFirefoxUA: () => 'Mozilla/5.0 Firefox' },
        Attachments: { createTemporaryStorageDirectory: async () => ({ path: '/tmp/storage' }) },
        Beaver: { pdfRecovery: { reserveSiteTurn, closeSite, noteChallenge } },
        Utilities: { cleanDOI: (doi: string) => doi },
    };
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
});

/** Run the source for the OUP paper, letting `ms` of the fake browser's timers run. */
async function run(site = OUP, options: { pageUrl?: string; version?: string } = {}, ms = 60_000, item = ITEM) {
    const diagnostics = createPdfFetchDiagnostics();
    const pending = siteBrowserSource(site, options)({
        item,
        signal: new AbortController().signal,
        assertAccess: () => {},
        diagnostics,
    });
    let settled = false;
    void pending.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(ms);
    // The download must end within `ms`: past it, its timers no longer run.
    expect(settled, `the download did not end within ${ms} ms`).toBe(true);
    return { file: await pending, attempts: diagnostics.attempts(), challenged: diagnostics.challengedHosts() };
}

describe('catchFile', () => {
    /** A PDF response in the library's container, as the observers of `topic` see it; returns what reached the watcher. */
    function sendPdf(topic: string, options: { cached?: boolean }) {
        const files: string[] = [];
        const pages: string[] = [];
        const stop = catchFile({ userContextId: 4_000_001 }, (bytes) => files.push(new TextDecoder().decode(bytes)), (response) => pages.push(response.url), () => {}, options);
        const channel: any = {
            URI: { spec: 'https://journals.example.org/a.pdf' },
            isDocument: true,
            loadInfo: { isTopLevelLoad: true, originAttributes: { userContextId: 4_000_001 } },
            responseStatus: 200,
            getResponseHeader: (name: string) => {
                if (name.toLowerCase() === 'content-type') return 'application/pdf';
                throw new Error('NS_ERROR_NOT_AVAILABLE');
            },
            setNewListener: (next: unknown) => { channel.listener = next; return replacedListener; },
        };
        channel.QueryInterface = () => channel;
        const calls = (globalThis as any).Services.obs.addObserver.mock.calls as Array<[unknown, string]>;
        for (const [observer, observed] of calls) if (observed === topic) (observer as any).observe(channel, topic);
        if (channel.listener) {
            const bytes = new TextEncoder().encode(PDF_BYTES);
            channel.listener.onDataAvailable(channel, bytes, 0, bytes.length);
            channel.listener.onStopRequest(channel, 0);
        }
        stop();
        return { files, pages };
    }

    it('takes a PDF read from the cache only when asked to', () => {
        expect(sendPdf('http-on-examine-cached-response', {})).toEqual({ files: [], pages: [] });
        expect(sendPdf('http-on-examine-cached-response', { cached: true }))
            .toEqual({ files: [PDF_BYTES], pages: ['https://journals.example.org/a.pdf'] });
    });
});

describe('siteBrowserSource', () => {
    it.each(['direct', 'redirect', 'matching'])('checks the final SAGE file against the item DOI (%s)', async (route) => {
        const doi = '10.1177/00031224241292352';
        const origin = 'https://journals.sagepub.com';
        const pageUrl = `${origin}/doi/${doi}`;
        const other = `${origin}/doi/pdf/10.1177/12345`;
        const site = pdfRecoverySite('journals.sagepub.com')!;
        const item = { ...ITEM, getField: () => doi };
        const pdfLink = vi.spyOn(site, 'pdfLink').mockReturnValue(`${origin}/doi/pdf/${doi}?download=true`);
        if (route === 'direct') scenario.pageIsPdf = other;
        if (route === 'redirect') scenario.pdfUrl = other;
        const { file } = await run(site, { pageUrl }, 60_000, item);
        expect(pdfLink).toHaveBeenCalledTimes(route === 'direct' ? 0 : 1);
        expect(!!file).toBe(route === 'matching');
        expect(written.size).toBe(route === 'matching' ? 1 : 0);
    });

    it.each([['SAME_ORIGIN', 6], ['STRICT_ORIGIN_WHEN_CROSS_ORIGIN', 8]] as const)('passes the library referrer policy %s to Gecko', (policy, value) => {
        const target = { getAttribute: () => '4000001', loadURI: vi.fn() };
        const article = 'https://www.science.org/article?session=private';
        for (const host of ['www.science.org', 'pdf.science.org']) {
            openPdfLink(target, `https://${host}/doi/pdf/10.1126/x`, article, policy);
            expect(target.loadURI.mock.calls.at(-1)?.[1].referrerInfo).toMatchObject({ policy: value, uri: { spec: article } });
        }
    });

    it("loads the page under a plain identity and opens the site's PDF link with the page as referrer", async () => {
        const { file, attempts } = await run();

        expect(file).toMatchObject({ path: '/tmp/storage/file.pdf', url: PDF_LINK, mimeType: 'application/pdf', accessMethod: SITE_BROWSER_ACCESS_METHOD });
        expect(file).not.toHaveProperty('props');
        expect(new TextDecoder().decode(written.get('/tmp/storage/file.pdf'))).toBe(PDF_BYTES);
        expect(browsers[0].options).toEqual({ customUserAgent: 'Mozilla/5.0 Firefox' });
        expect(browsers[0].loadedWith.url).toBe(PDF_LINK);
        expect(browsers[0].loadedWith.params.referrerInfo).toMatchObject({ policy: 5, uri: { spec: PAGE } });
        // A cached PDF would never reach Zotero's PDF handler.
        expect(browsers[0].loadedWith.params.loadFlags).toBe(256);
        expect(attempts).toEqual([{ accessMethod: SITE_BROWSER_ACCESS_METHOD, host: 'academic.oup.com', outcome: 'ok' }]);
        expect(reserveSiteTurn).toHaveBeenCalledWith(OUP);
    });

    it("loads a repository's own page of the paper, not the item's DOI link, and reads the page's DOI from it", async () => {
        const ssrn = pdfRecoverySite('papers.ssrn.com')!;
        scenario.doiLeadsTo = 'https://www.ssrn.com/abstract=42';
        scenario.pageTitle = 'A paper :: SSRN';
        const { file } = await run(ssrn, { pageUrl: 'https://doi.org/10.2139/ssrn.42', version: 'submittedVersion' });

        expect(browsers[0].requested).toEqual(['https://doi.org/10.2139/ssrn.42']);
        // Built from the SSRN DOI: the page's URL carries no abstract_id.
        expect(browsers[0].loadedWith.url).toBe('https://papers.ssrn.com/sol3/Delivery.cfm?abstractid=42&mirid=1&type=2');
        // The version names the attachment, as a resolver's `articleVersion` does.
        expect(file).toMatchObject({ mimeType: 'application/pdf', props: { articleVersion: 'submittedVersion' } });
    });

    it("gives up as soon as the paper's page settles on another site", async () => {
        scenario.doiLeadsTo = 'https://www.thelancet.com/journals/lanplh/article/x';
        scenario.pageTitle = 'A paper - The Lancet';
        const diagnostics = createPdfFetchDiagnostics();
        let file: unknown = 'pending';
        void siteBrowserSource(OUP)({ item: ITEM, signal: new AbortController().signal, assertAccess: () => {}, diagnostics })
            .then((result) => { file = result; });
        await vi.advanceTimersByTimeAsync(OFF_SITE_MS + 1_000);
        expect(file).toBeNull();
        expect(diagnostics.attempts()[0]).toMatchObject({ outcome: 'no_pdf_found' });
        expect(browsers[0].loadedWith).toBeNull();
    });

    it("does not take another site's check, where the paper's page led, for the site blocking it", async () => {
        scenario.doiLeadsTo = 'https://www.thelancet.com/journals/lanplh/article/x';
        scenario.pageTitle = 'Just a moment...';
        const { file, attempts, challenged } = await run();

        expect(file).toBeNull();
        expect(attempts[0]).toMatchObject({ outcome: 'no_pdf_found' });
        expect(challenged).toEqual(new Set());
    });

    it('takes the PDF off its own response and then stops watching responses', async () => {
        await run();
        expect(replacedListener.onStopRequest).toHaveBeenCalledWith(expect.anything(), 0x804b0002);
        expect(browsers[0].destroyed).toBe(true);
        expect(observers).toEqual([]);
        expect(browsers[0].listeners).toEqual([]);
    });

    it('reports a challenge that stays up as the site blocking the download', async () => {
        scenario.pageTitle = 'Just a moment...';
        const { file, attempts, challenged } = await run();

        expect(file).toBeNull();
        expect(attempts).toEqual([{ accessMethod: SITE_BROWSER_ACCESS_METHOD, host: 'academic.oup.com', outcome: 'bot_challenge' }]);
        expect(challenged).toEqual(new Set(['academic.oup.com']));
        expect(browsers[0].loadedWith).toBeNull();
        expect(browsers[0].destroyed).toBe(true);
    });

    it("records the host a PDF came from when the paper's link answered with it directly", async () => {
        scenario.pageIsPdf = 'https://repository.example.edu/paper.pdf';
        const { file, attempts } = await run();
        expect(file).toMatchObject({ mimeType: 'application/pdf' });
        // Not the site's: it did not let anything through.
        expect(attempts).toEqual([{ accessMethod: SITE_BROWSER_ACCESS_METHOD, host: 'repository.example.edu', outcome: 'ok' }]);
        expect(browsers[0].loadedWith).toBeNull();
    });

    it('reports a page that came back instead of the PDF', async () => {
        scenario.pdfLink = 'page';
        const { file, attempts } = await run();

        expect(file).toBeNull();
        expect(attempts[0]).toMatchObject({ outcome: 'not_pdf' });
    });

    describe('what the site answered', () => {
        /** The reason the download logged for its failure. */
        const failure = () => vi.mocked(logger).mock.calls.map(([line]) => String(line)).find((line) => line.includes(' failed: ')) ?? '';

        it('takes a page its server marked as a check for one, whatever its title says', async () => {
            scenario.pageResponse = CF_CHALLENGE;
            const { file, attempts, challenged } = await run();

            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome: 'bot_challenge', host: 'academic.oup.com' });
            expect(challenged).toEqual(new Set(['academic.oup.com']));
            expect(browsers[0].loadedWith).toBeNull();
        });

        it("does not take a paywall Cloudflare serves without the challenge mark for a check", async () => {
            scenario.pdfLink = 'page';
            scenario.pdfLinkAnswer = { url: PDF_LINK, status: 403, headers: { Server: 'cloudflare' }, title: 'Adoption of AI in healthcare | JAMIA' };
            const { file, attempts } = await run();
            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome: 'forbidden' });
            expect(noteChallenge).not.toHaveBeenCalled();
        });

        it('does not wait in the window on a paywall Cloudflare serves without the challenge mark', async () => {
            scenario.pdfLink = 'page';
            scenario.pdfLinkAnswer = { url: PDF_LINK, status: 403, headers: { Server: 'cloudflare' }, title: 'Adoption of AI in healthcare | JAMIA' };
            const window = new FakeBrowser({});
            browsers = [];
            const pending = siteBrowserSource(OUP, { window: window._browser })({
                item: ITEM,
                signal: new AbortController().signal,
                assertAccess: () => {},
            });
            await vi.advanceTimersByTimeAsync(15_000);
            expect(await pending).toBeNull();
        });

        it.each([
            [403, 'forbidden'],
            [404, 'not_found'],
            [410, 'not_found'],
            [503, 'server_error'],
        ] as const)("names the paper's page answered with HTTP %i, which may look like the site's own page", async (status, outcome) => {
            scenario.pageResponse = { status, headers: { Server: 'nginx' }, title: 'Adoption of AI in healthcare | JAMIA' };
            const { file, attempts } = await run();
            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome });
            expect(failure()).toMatch(new RegExp(`answered the paper's page with HTTP ${status}`));
            // Not a check: no PDF link opened, and the site stays open to the next paper.
            expect(browsers[0].loadedWith).toBeNull();
            expect(noteChallenge).not.toHaveBeenCalled();
            expect(closeSite).not.toHaveBeenCalled();
        });

        it("goes on once the site's page replaces its check on the same host", async () => {
            scenario.pageResponse = CF_CHALLENGE;
            const diagnostics = createPdfFetchDiagnostics();
            const pending = siteBrowserSource(OUP)({ item: ITEM, signal: new AbortController().signal, assertAccess: () => {}, diagnostics });
            await vi.advanceTimersByTimeAsync(3_000);
            // The check passed by itself: the site sends its page.
            browsers[0].commit({ url: PAGE, title: 'Adoption of AI in healthcare | JAMIA' });
            await vi.advanceTimersByTimeAsync(60_000);
            expect(await pending).toMatchObject({ url: PDF_LINK });
        });

        it.each([
            ['a rate limit', { url: PDF_LINK, status: 429 }, 'rate_limited', /answered the PDF link with a page \(HTTP 429\)/],
            ['a refusal', { url: PDF_LINK, status: 403, headers: { Server: 'nginx' } }, 'forbidden', /HTTP 403/],
            ['a missing file', { url: PDF_LINK, status: 404 }, 'not_found', /HTTP 404/],
            ['a server error', { url: PDF_LINK, status: 502 }, 'server_error', /HTTP 502/],
            ['a sign-up page', { url: 'https://academic.oup.com/sign-up?return=pdf', title: 'Register' }, 'not_pdf', /answered the PDF link with a page \(HTTP 200\), not the PDF/],
            ['the paper\'s page again', { url: PAGE }, 'not_pdf', /sent the PDF link back to the paper's page, not the PDF/],
            ['the paper\'s page with a fragment', { url: `${PAGE}#abstract` }, 'not_pdf', /back to the paper's page/],
            ['a check', CF_CHALLENGE, 'bot_challenge', /challenged the PDF link/],
        ] as const)('names %s the PDF link answered with', async (_case, answer, outcome, message) => {
            scenario.pdfLink = 'page';
            scenario.pdfLinkAnswer = answer as FakeResponse;
            const { file, attempts } = await run();

            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome });
            expect(failure()).toMatch(message);
        });

        it('reports a PDF link that never answers as a network failure within seconds', async () => {
            scenario.pdfLink = 'nothing';
            // The page settles, then the link has ten seconds to answer.
            const { file, attempts } = await run(OUP, {}, 13_000);

            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome: 'network_error' });
            expect(failure()).toMatch(/did not answer the PDF link/);
            expect(closeSite).not.toHaveBeenCalled();
        });

        it.each([
            ['a check on its page', () => { scenario.pageResponse = CF_CHALLENGE; }],
            ['a check on its PDF link', () => { scenario.pdfLink = 'page'; scenario.pdfLinkAnswer = CF_CHALLENGE; }],
            ['a rate limit', () => { scenario.pdfLink = 'page'; scenario.pdfLinkAnswer = { url: PDF_LINK, status: 429 }; }],
            ['a page instead of the PDF', () => { scenario.pdfLink = 'page'; }],
        ])('stops counting the site open after %s', async (_case, arrange) => {
            arrange();
            await run();
            expect(closeSite).toHaveBeenCalledWith(OUP);
        });

        it('names the host whose check the PDF link was sent to, not the paper\'s', async () => {
            scenario.pdfLink = 'page';
            scenario.pdfLinkAnswer = { ...CF_CHALLENGE, url: 'https://files.cdn.example/x.pdf' };
            await run();
            expect(noteChallenge).toHaveBeenCalledWith('https://files.cdn.example/x.pdf');
            expect(closeSite).toHaveBeenCalledWith(OUP);
        });

        it('takes a rate limit on the paper\'s page, which may look like the site\'s own page, for one', async () => {
            scenario.pageResponse = { status: 429 };
            const { file, attempts } = await run();
            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome: 'rate_limited' });
            expect(browsers[0].loadedWith).toBeNull();
            expect(closeSite).toHaveBeenCalledWith(OUP);
        });

        it("leaves the site open when the paper's page led to another site's rate limit", async () => {
            scenario.doiLeadsTo = 'https://www.thelancet.com/journals/lanplh/article/x';
            scenario.pageResponse = { status: 429, title: 'Too many requests' };
            const { attempts } = await run();
            expect(attempts[0]).toMatchObject({ outcome: 'no_pdf_found' });
            expect(closeSite).not.toHaveBeenCalled();
        });

        it('has unattended downloads skip the host whose check stopped the download', async () => {
            scenario.pageResponse = CF_CHALLENGE;
            await run();
            expect(noteChallenge).toHaveBeenCalledWith(PAGE);
            noteChallenge.mockClear();
            scenario.pageResponse = undefined;
            scenario.pdfLink = 'page';
            scenario.pdfLinkAnswer = { url: PDF_LINK, status: 429 };
            await run();
            // A rate limit closes the site, but is no check.
            expect(noteChallenge).not.toHaveBeenCalled();
        });

        it.each([
            ['the paper leads to another site', () => {
                scenario.doiLeadsTo = 'https://www.thelancet.com/journals/lanplh/article/x';
                scenario.pageTitle = 'A paper - The Lancet';
            }],
            ['a missing file', () => { scenario.pdfLink = 'page'; scenario.pdfLinkAnswer = { url: PDF_LINK, status: 404 }; }],
            ['the PDF link is refused, as a paywall refuses one paper', () => {
                scenario.pdfLink = 'page';
                scenario.pdfLinkAnswer = { url: PDF_LINK, status: 403, headers: { Server: 'cloudflare' } };
            }],
            ['a server error', () => { scenario.pdfLink = 'page'; scenario.pdfLinkAnswer = { url: PDF_LINK, status: 502 }; }],
            ['a PDF that stops arriving', () => { scenario.file = { pieces: 2, gapMs: 1_000, stalls: true }; }],
            ['a page without a PDF link', () => {
                browsers = [];
                vi.spyOn(FakeBrowser.prototype, 'getPageData').mockResolvedValue({ documentHTML: '<p>no link</p>' });
            }],
        ])('keeps the site open when %s', async (_case, arrange) => {
            arrange();
            const { file } = await run();
            expect(file).toBeNull();
            expect(closeSite).not.toHaveBeenCalled();
            vi.restoreAllMocks();
        });
    });

    describe('the file the site sends', () => {
        /** The reason the download logged for its failure. */
        const failure = () => vi.mocked(logger).mock.calls.map(([line]) => String(line)).find((line) => line.includes(' failed: ')) ?? '';

        it.each([
            ['as a generic download', { 'Content-Type': 'application/octet-stream' }],
            ['as an attachment under another type', { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="x.pdf"' }],
        ])('takes a PDF the site sends %s', async (_case, headers) => {
            scenario.file = { headers };
            const { file, attempts } = await run();
            expect(file).toMatchObject({ mimeType: 'application/pdf', url: PDF_LINK });
            expect(attempts[0]).toMatchObject({ outcome: 'ok' });
        });

        it('takes a PDF the paper\'s own link answers with as a generic download', async () => {
            scenario.pageIsPdf = 'https://academic.oup.com/x.pdf';
            scenario.file = { headers: { 'Content-Type': 'application/octet-stream' } };
            const { file } = await run();
            expect(file).toMatchObject({ mimeType: 'application/pdf' });
            expect(browsers[0].loadedWith).toBeNull();
        });

        it('fails at once on a file that is not a PDF', async () => {
            scenario.file = { headers: { 'Content-Type': 'application/octet-stream' }, body: '<html>Sign in</html>' };
            // The page settles for two seconds; the file answers right after.
            const { file, attempts } = await run(OUP, {}, 3_000);
            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome: 'not_pdf' });
            expect(failure()).toMatch(/sent a file that is not a PDF/);
            expect(written.size).toBe(0);
        });

        it('fails at once when the paper\'s own link answers with a file that is not a PDF', async () => {
            scenario.pageIsPdf = 'https://academic.oup.com/x.zip';
            scenario.file = { headers: { 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment' }, body: 'PK\u0003\u0004' };
            const { file, attempts } = await run(OUP, {}, 1_000);
            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome: 'not_pdf' });
            expect(browsers[0].loadedWith).toBeNull();
        });

        it('keeps taking a large PDF for as long as its data keeps arriving', async () => {
            scenario.file = { pieces: 5, gapMs: 8_000 };
            const { file } = await run();
            expect(file).toMatchObject({ mimeType: 'application/pdf' });
            expect(new TextDecoder().decode(written.get('/tmp/storage/file.pdf'))).toBe(PDF_BYTES);
        });

        it('keeps taking a large PDF the paper\'s own link answers with past the page\'s deadline', async () => {
            scenario.pageIsPdf = 'https://academic.oup.com/x.pdf';
            scenario.file = { pieces: 5, gapMs: 8_000 };
            const { file } = await run();
            expect(file).toMatchObject({ mimeType: 'application/pdf' });
        });

        it('takes a slow PDF that follows a check on the paper\'s page, which stays shown while it arrives', async () => {
            scenario.pageTitle = 'Just a moment...';
            const diagnostics = createPdfFetchDiagnostics();
            const pending = siteBrowserSource(OUP)({ item: ITEM, signal: new AbortController().signal, assertAccess: () => {}, diagnostics });
            await vi.advanceTimersByTimeAsync(3_000);
            // The check passed by itself and its page asks for the PDF, which loads no page of its own.
            browsers[0].sendPdf('https://academic.oup.com/x.pdf', { pieces: 5, gapMs: 4_000 });
            await vi.advanceTimersByTimeAsync(30_000);
            expect(await pending).toMatchObject({ mimeType: 'application/pdf' });
            expect(closeSite).not.toHaveBeenCalled();
            expect(noteChallenge).not.toHaveBeenCalled();
        });

        it.each([
            ['the PDF link', {}],
            ['the paper\'s own link', { pageIsPdf: 'https://academic.oup.com/x.pdf' }],
        ])('gives up on a PDF from %s that stops arriving', async (_case, arrange) => {
            Object.assign(scenario, arrange);
            scenario.file = { pieces: 2, gapMs: 1_000, stalls: true };
            const { file, attempts } = await run(OUP, {}, 15_000);
            expect(file).toBeNull();
            expect(attempts[0]).toMatchObject({ outcome: 'network_error' });
            expect(failure()).toMatch(/stopped sending the PDF/);
            expect(closeSite).not.toHaveBeenCalled();
        });
    });

    it.each([
        ["another browser's PDF", () => ({}), true],
        ['a PDF in a frame of its own page', () => browsers[0]._browser, false],
    ])('leaves %s alone', async (_case, frameElement, topLevel) => {
        const setNewListener = vi.fn(() => ({ onStopRequest: vi.fn() }));
        const pending = run();
        await vi.advanceTimersByTimeAsync(0);
        const other: any = {
            isDocument: true,
            loadInfo: { isTopLevelLoad: topLevel },
            notificationCallbacks: { getInterface: () => ({ topFrameElement: frameElement() }) },
            getResponseHeader: () => 'application/pdf',
            setNewListener,
        };
        other.QueryInterface = () => other;
        for (const observer of [...observers]) observer.observe(other, 'http-on-examine-response');
        expect(setNewListener).not.toHaveBeenCalled();
        await pending;
    });

    it('sends no request once the library leaves the scope while the download waits its turn', async () => {
        let allowed = true;
        const diagnostics = createPdfFetchDiagnostics();
        reserveSiteTurn.mockImplementation(async () => { allowed = false; });
        const pending = siteBrowserSource(OUP)({
            item: ITEM,
            signal: new AbortController().signal,
            assertAccess: () => { if (!allowed) throw new Error('Library is excluded or unavailable'); },
            diagnostics,
        });
        const settled = expect(pending).rejects.toThrow(/excluded/);
        await vi.advanceTimersByTimeAsync(60_000);
        await settled;
        expect(browsers[0]?.loadedWith ?? null).toBeNull();
        expect(browsers[0]?.currentURI.spec ?? 'about:blank').toBe('about:blank');
    });

    it('opens no browser while the site is closed to downloads', async () => {
        reserveSiteTurn.mockRejectedValue(new ChallengeUrlSkipped('https://academic.oup.com/'));
        const { file, attempts } = await run();

        expect(file).toBeNull();
        expect(browsers).toHaveLength(0);
        expect(attempts[0]).toMatchObject({ outcome: 'captcha_skipped' });
    });

    it('has nothing for an item without a page or a site Zotero downloads from itself', async () => {
        const noPage = { loadDataType: async () => {}, getField: () => '' } as any;
        const ready = { signal: new AbortController().signal, assertAccess: () => {} };
        await expect(siteBrowserSource(OUP)({ item: noPage, ...ready })).resolves.toBeNull();
        await expect(siteBrowserSource(pdfRecoverySite('www.sciencedirect.com')!)({ item: ITEM, ...ready })).resolves.toBeNull();
        expect(browsers).toHaveLength(0);
    });

    it('ends with the cancellation when the download is aborted', async () => {
        const controller = new AbortController();
        const pending = siteBrowserSource(OUP)({ item: ITEM, signal: controller.signal, assertAccess: () => {} });
        controller.abort();
        const settled = expect(pending).rejects.toThrow(/cancelled/);
        await vi.advanceTimersByTimeAsync(60_000);
        await settled;
    });

    describe('in the check window', () => {
        /** Run the source in a check window's `<browser>`, letting `ms` of timers run. */
        async function runInWindow(ms = 60_000) {
            const window = new FakeBrowser({});
            browsers = [];
            const diagnostics = createPdfFetchDiagnostics();
            const pending = siteBrowserSource(OUP, { window: window._browser })({
                item: ITEM,
                signal: new AbortController().signal,
                assertAccess: () => {},
                diagnostics,
            });
            await vi.advanceTimersByTimeAsync(ms);
            return { window, pending, diagnostics };
        }

        it("downloads in the window's own browser, reading its page as Zotero does, and opens no hidden one", async () => {
            const { window, pending, diagnostics } = await runInWindow();
            expect(await pending).toMatchObject({ path: '/tmp/storage/file.pdf', url: PDF_LINK, accessMethod: SITE_BROWSER_ACCESS_METHOD });
            expect(browsers).toHaveLength(0);
            expect(window.pageLoadedWith).toEqual({ triggeringPrincipal: 'system' });
            expect(window.loadedWith.url).toBe(PDF_LINK);
            expect(window.loadedWith.params.referrerInfo.uri.spec).toBe(PAGE);
            // The window is the job's to close, not the download's.
            expect(window.destroyed).toBe(false);
            expect(observers).toEqual([]);
            expect(diagnostics.attempts()).toEqual([{ accessMethod: SITE_BROWSER_ACCESS_METHOD, host: 'academic.oup.com', outcome: 'ok' }]);
        });

        it("waits for the paper's own page while the window still shows the previous paper's", async () => {
            scenario.pageDelayMs = 3_000;
            const window = new FakeBrowser({});
            window.currentURI = { spec: 'https://academic.oup.com/jamia/article/9/9/9/999' };
            const pending = siteBrowserSource(OUP, { window: window._browser })({
                item: ITEM,
                signal: new AbortController().signal,
                assertAccess: () => {},
            });
            await vi.advanceTimersByTimeAsync(60_000);
            expect(await pending).toMatchObject({ url: PDF_LINK });
            expect(window.loadedWith.params.referrerInfo.uri.spec).toBe(PAGE);
        });

        it("waits while the PDF link shows a check in the user's language, then takes the PDF", async () => {
            scenario.pdfLink = 'page';
            scenario.pdfLinkAnswer = { ...CF_CHALLENGE, url: 'https://academic.oup.com/jamia/article-pdf/32/1/1/x.pdf' };
            const { window, pending } = await runInWindow(45_000);
            // The user passed the check: the link answers with the PDF.
            window.sendPdf(PDF_LINK);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(await pending).toMatchObject({ url: PDF_LINK });
            // A refusal in the window says nothing about unattended downloads.
            expect(closeSite).not.toHaveBeenCalled();
        });

        it('gives up on a PDF that stops arriving after the user passed the check on its link', async () => {
            scenario.pdfLink = 'page';
            scenario.pdfLinkAnswer = { ...CF_CHALLENGE, url: PDF_LINK };
            const { window, pending } = await runInWindow(20_000);
            // The check passed: the PDF begins, under the check's page, and stops.
            window.sendPdf(PDF_LINK, { pieces: 2, gapMs: 1_000, stalls: true });
            await vi.advanceTimersByTimeAsync(12_000);
            expect(await pending).toBeNull();
            const failure = vi.mocked(logger).mock.calls.map(([line]) => String(line)).find((line) => line.includes(' failed: ')) ?? '';
            expect(failure).toMatch(/stopped sending the PDF/);
        });

        it('leaves the site as it was when the window gets a page instead of the PDF', async () => {
            scenario.pdfLink = 'page';
            const { pending } = await runInWindow();
            expect(await pending).toBeNull();
            expect(closeSite).not.toHaveBeenCalled();
        });

        it('waits while the site shows its check, for as long as the user takes', async () => {
            scenario.pageTitle = 'Just a moment...';
            const { pending } = await runInWindow(45_000);
            scenario.pageTitle = 'Adoption of AI in healthcare | JAMIA';
            await vi.advanceTimersByTimeAsync(10_000);
            expect(await pending).toMatchObject({ url: PDF_LINK });
        });
    });
});
