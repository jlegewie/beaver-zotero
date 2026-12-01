/**
 * Beaver's download from a recovery site that turns away plain requests:
 * the paper's page in a hidden browser, then the site's PDF link with the
 * page as referrer, the file taken off that browser's own response.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { siteBrowserSource, SITE_BROWSER_ACCESS_METHOD } from '../../../src/services/pdfRecovery/siteBrowserSource';
import { pdfRecoverySite } from '../../../src/services/pdfRecovery/sites';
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

/** What the fake site does: the page it shows, and what its PDF link answers. */
interface Scenario {
    pageTitle: string;
    /** `pdf`: the file; `page`: a page instead. */
    pdfLink: 'pdf' | 'page';
}

let scenario: Scenario;
let browsers: FakeBrowser[];
let observers: Array<{ observe: (subject: unknown, topic: string) => void }>;
/** The page's own listener of a PDF response taken off it. */
let replacedListener: { onStopRequest: ReturnType<typeof vi.fn> };
let reserveSiteTurn: ReturnType<typeof vi.fn>;
let written: Map<string, Uint8Array>;

class FakeBrowser {
    _createdPromise = Promise.resolve();
    destroyed = false;
    loadedWith: any = null;
    listeners: any[] = [];
    currentURI = { spec: 'about:blank' };
    _browser: any;

    constructor(readonly options: Record<string, unknown>) {
        browsers.push(this);
        const currentTitle = () => (this.currentURI.spec === 'about:blank' ? '' : scenario.pageTitle);
        this._browser = {
            get contentTitle() { return currentTitle(); },
            webProgress: {
                addProgressListener: (listener: unknown) => this.listeners.push(listener),
                removeProgressListener: (listener: unknown) => { this.listeners = this.listeners.filter((l) => l !== listener); },
            },
            loadURI: (uri: { spec: string }, params: any) => {
                this.loadedWith = { url: uri.spec, params };
                setTimeout(() => {
                    if (scenario.pdfLink === 'pdf') {
                        // The response, as the network observer sees it.
                        let listener: any;
                        const channel: any = {
                            isDocument: true,
                            loadInfo: { isTopLevelLoad: true },
                            notificationCallbacks: { getInterface: () => ({ topFrameElement: this._browser }) },
                            getResponseHeader: () => 'application/pdf; charset=UTF-8',
                            setNewListener: (next: unknown) => { listener = next; return replacedListener; },
                        };
                        channel.QueryInterface = () => channel;
                        for (const observer of [...observers]) observer.observe(channel, 'http-on-examine-response');
                        const bytes = new TextEncoder().encode(PDF_BYTES);
                        listener.onDataAvailable(channel, bytes, 0, bytes.length);
                        listener.onStopRequest(channel, 0);
                    } else {
                        for (const listener of this.listeners) listener.onLocationChange({ isTopLevel: true }, null, null, 0);
                    }
                }, 100);
            },
        };
    }

    async load(url: string) {
        this.currentURI = { spec: url.startsWith('https://doi.org/') ? PAGE : url };
        return true;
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
        nsIReferrerInfo: { UNSAFE_URL: 5 },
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
        scriptSecurityManager: { createContentPrincipal: (uri: { spec: string }) => ({ origin: uri.spec }) },
    };
    (globalThis as any).PathUtils = { join: (...parts: string[]) => parts.join('/') };
    (globalThis as any).IOUtils = {
        write: vi.fn(async (path: string, bytes: Uint8Array) => { written.set(path, bytes); }),
        remove: vi.fn(async () => {}),
    };
    (globalThis as any).Zotero = {
        VersionHeader: { getPlainFirefoxUA: () => 'Mozilla/5.0 Firefox' },
        Attachments: { createTemporaryStorageDirectory: async () => ({ path: '/tmp/storage' }) },
        Beaver: { pdfRecovery: { reserveSiteTurn } },
        Utilities: { cleanDOI: (doi: string) => doi },
    };
});

afterEach(() => {
    vi.useRealTimers();
});

/** Run the source for the OUP paper, letting the fake browser's timers run. */
async function run() {
    const diagnostics = createPdfFetchDiagnostics();
    const pending = siteBrowserSource(OUP, { pacedHosts: [] })({
        item: ITEM,
        signal: new AbortController().signal,
        assertAccess: () => {},
        diagnostics,
    });
    await vi.advanceTimersByTimeAsync(60_000);
    return { file: await pending, attempts: diagnostics.attempts(), challenged: diagnostics.challengedHosts() };
}

describe('siteBrowserSource', () => {
    it("loads the page under a plain identity and opens the site's PDF link with the page as referrer", async () => {
        const { file, attempts } = await run();

        expect(file).toMatchObject({ path: '/tmp/storage/file.pdf', url: PDF_LINK, mimeType: 'application/pdf', accessMethod: SITE_BROWSER_ACCESS_METHOD });
        expect(new TextDecoder().decode(written.get('/tmp/storage/file.pdf'))).toBe(PDF_BYTES);
        expect(browsers[0].options).toEqual({ customUserAgent: 'Mozilla/5.0 Firefox' });
        expect(browsers[0].loadedWith.url).toBe(PDF_LINK);
        expect(browsers[0].loadedWith.params.referrerInfo.uri.spec).toBe(PAGE);
        // A cached PDF would never reach Zotero's PDF handler.
        expect(browsers[0].loadedWith.params.loadFlags).toBe(256);
        expect(attempts).toEqual([{ accessMethod: SITE_BROWSER_ACCESS_METHOD, host: 'academic.oup.com', outcome: 'ok' }]);
        expect(reserveSiteTurn).toHaveBeenCalledWith(OUP, new Set());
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

    it('reports a page that came back instead of the PDF', async () => {
        scenario.pdfLink = 'page';
        const { file, attempts } = await run();

        expect(file).toBeNull();
        expect(attempts[0]).toMatchObject({ outcome: 'not_pdf' });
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
});
