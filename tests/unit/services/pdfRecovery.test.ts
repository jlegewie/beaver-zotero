import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import {
    CHALLENGE_COOLDOWN_MS,
    InstancePdfRecovery,
    SITE_OPEN_MS,
    type PdfRecoveryDeps,
    type PdfRecoveryFetchResult,
    type PdfRecoveryItemRef,
    type PdfRecoveryJobItem,
    type PdfRecoveryJobSnapshot,
} from '../../../src/services/pdfRecovery/service';
import type { CheckWindow } from '../../../src/services/pdfRecovery/checkWindow';
import {
    PDF_RECOVERY_SITES,
    citationPdfUrl,
    mayRecoverOaStatus,
    pdfRecoverySite,
    pdfRecoverySiteForUrl,
    doiOfLink,
    leadsToSite,
    recoverableImportCopies,
    recoverableImportSite,
    siteCopyAmong,
    type PdfRecoverySite,
    type SitePage,
} from '../../../src/services/pdfRecovery/sites';
import { admitChallengeUrl, ChallengeUrlSkipped, noteRefusedRequest, SiteBusySkipped } from '../../../src/utils/pdfChallengeUrls';
import { classifyRequestError } from '../../../src/services/pdfFetchDiagnostics';

const SD = PDF_RECOVERY_SITES[0];
const SD_URL = 'https://www.sciencedirect.com/science/article/pii/S1/pdfft';
const item = (itemKey: string, siteHost = 'www.sciencedirect.com'): PdfRecoveryJobItem => ({ libraryId: 1, itemKey, siteHost });
const BLOCKED: PdfRecoveryFetchResult = { status: 'failed', challenged: true };

/** A check window the test drives: whether its page looks clear, and when it goes. */
function controllableWindow() {
    /** `closed`: the user closed it, but its signal has not said so yet. */
    const state = { clear: false, elsewhere: false, closed: false };
    const gone = new AbortController();
    const window: CheckWindow = {
        signal: gone.signal,
        looksClear: () => state.clear,
        landedElsewhere: () => state.elsewhere,
        // The next page starts out as its site's challenge.
        show: vi.fn(() => { state.clear = false; state.elsewhere = false; }),
        browser: async () => (state.closed || gone.signal.aborted ? null : {}),
        keepOpen: vi.fn(),
        focus: vi.fn(),
        close: vi.fn(() => gone.abort()),
    };
    /** The user closes it, or its time runs out. */
    return { window, state, end: () => gone.abort() };
}

function setup(overrides: Partial<PdfRecoveryDeps> = {}) {
    const published: PdfRecoveryJobSnapshot[] = [];
    let generation = 1;
    let now = 0;
    const windows: ReturnType<typeof controllableWindow>[] = [];
    const results = new Map<string, PdfRecoveryFetchResult[]>();
    const deps: PdfRecoveryDeps = {
        generation: () => generation,
        checkUrl: vi.fn(async (ref: PdfRecoveryItemRef) => `https://doi.org/10.1016/${ref.itemKey}`),
        openCheck: vi.fn(() => {
            const win = controllableWindow();
            windows.push(win);
            return win.window;
        }),
        fetch: vi.fn(async (ref: PdfRecoveryItemRef) => (
            results.get(ref.itemKey)?.shift() ?? { status: 'added', attachmentKey: `PDF${ref.itemKey}`, downloaded: true }
        )),
        publish: (snapshot) => published.push(snapshot),
        now: () => now,
        // A macrotask, so the check window's polling loop yields to the test.
        delay: vi.fn((ms: number) => {
            now += ms;
            return new Promise<void>((resolve) => setTimeout(resolve, 0));
        }),
        ...overrides,
    };
    const service = new InstancePdfRecovery(deps);
    return {
        service,
        deps,
        windows,
        results,
        setGeneration: (value: number) => { generation = value; },
        setNow: (value: number) => { now = value; },
        published,
        last: () => published[published.length - 1],
        fetched: () => vi.mocked(deps.fetch).mock.calls.map(([ref]) => ref.itemKey),
    };
}

/** Let the job's awaits and a few polling rounds run. */
const flush = async (rounds = 5) => {
    for (let i = 0; i < rounds; i++) await new Promise((resolve) => setTimeout(resolve, 1));
};

describe('PDF recovery sites', () => {
    it('qualifies only open-access imports on a tested site', () => {
        expect(recoverableImportSite({ oa_status: 'gold', publisher_host: 'www.sciencedirect.com' })).toBe(SD);
        expect(recoverableImportSite({ oa_status: 'bronze', publisher_host: 'WWW.ScienceDirect.com' })).toBe(SD);
        expect(recoverableImportSite({ oa_status: 'green', publisher_host: 'www.sciencedirect.com' })).toBeUndefined();
        expect(recoverableImportSite({ oa_status: 'closed', publisher_host: 'www.sciencedirect.com' })).toBeUndefined();
        expect(recoverableImportSite({ oa_status: 'gold', publisher_host: 'www.cell.com' })).toBeUndefined();
        expect(recoverableImportSite({ oa_status: 'gold' })).toBeUndefined();
        expect(recoverableImportSite(undefined)).toBeUndefined();
    });

    it('finds the site of a URL', () => {
        expect(pdfRecoverySiteForUrl(SD_URL)).toBe(SD);
        expect(pdfRecoverySiteForUrl('https://doi.org/10.1016/x')).toBeUndefined();
        expect(pdfRecoverySiteForUrl('not a url')).toBeUndefined();
        expect(pdfRecoverySite(null)).toBeUndefined();
    });

    it('takes every host on a site\'s domain as the site, and no look-alike', () => {
        const wiley = pdfRecoverySite('onlinelibrary.wiley.com')!;
        expect(pdfRecoverySite('agupubs.onlinelibrary.wiley.com')).toBe(wiley);
        expect(pdfRecoverySite('notonlinelibrary.wiley.com')).toBeUndefined();
        expect(pdfRecoverySite('www.ssrn.com')?.host).toBe('papers.ssrn.com');
        expect(pdfRecoverySite('tandfonline.com')?.host).toBe('www.tandfonline.com');
    });

    it("takes a site Beaver downloads from itself only when its check was seen, since it fails for other reasons too", () => {
        expect(recoverableImportSite({ oa_status: 'gold', publisher_host: 'academic.oup.com' })).toBeUndefined();
        expect(recoverableImportSite({ oa_status: 'gold', publisher_host: 'academic.oup.com', blocked_host: 'academic.oup.com' })?.name)
            .toBe('Oxford Academic');
        // Beaver refuses ScienceDirect before any request, so a failure there was the check.
        expect(recoverableImportSite({ oa_status: 'gold', publisher_host: 'www.sciencedirect.com' })).toBe(SD);
    });

    it('qualifies green works only on a repository site, which holds their free copy', () => {
        expect(recoverableImportSite({ oa_status: 'green', blocked_host: 'papers.ssrn.com' })?.name).toBe('SSRN');
        expect(recoverableImportSite({ oa_status: 'green', blocked_host: 'academic.oup.com' })).toBeUndefined();
        expect(recoverableImportSite({ oa_status: 'hybrid', blocked_host: 'agupubs.onlinelibrary.wiley.com' })?.host)
            .toBe('onlinelibrary.wiley.com');
        expect(mayRecoverOaStatus('green')).toBe(true);
        expect(mayRecoverOaStatus('closed')).toBe(false);
        expect(mayRecoverOaStatus(null)).toBe(false);
    });
});

describe("a paper's page on a recovery site", () => {
    const SSRN = pdfRecoverySite('papers.ssrn.com')!;

    it('reads the DOI of a DOI link only', () => {
        expect(doiOfLink('https://doi.org/10.2139/ssrn.4682996')).toBe('10.2139/ssrn.4682996');
        expect(doiOfLink('https://dx.doi.org/10.1016%2FS2542-5196(25)00025-7')).toBe('10.1016/S2542-5196(25)00025-7');
        expect(doiOfLink('https://papers.ssrn.com/10.2139/ssrn.1')).toBeNull();
        expect(doiOfLink('https://doi.org/')).toBeNull();
        expect(doiOfLink('not a url')).toBeNull();
    });

    it("knows a link leads to the site when it is on the site or a DOI with the site's own prefix", () => {
        expect(leadsToSite(SSRN, 'https://doi.org/10.2139/ssrn.4682996')).toBe(true);
        expect(leadsToSite(SSRN, 'https://doi.org/10.2139/SSRN.4682996')).toBe(true);
        expect(leadsToSite(SSRN, 'https://www.ssrn.com/abstract=4682996')).toBe(true);
        expect(leadsToSite(SSRN, 'https://doi.org/10.1016/s2542-5196(25)00025-7')).toBe(false);
        expect(leadsToSite(SSRN, 'https://trepo.tuni.fi/handle/10024/225456')).toBe(false);
        // Only a web page: the check window opens it.
        expect(leadsToSite(SSRN, 'file://papers.ssrn.com/etc/passwd')).toBe(false);
        // A publisher's DOI link may lead to its site, but that is not known before it loads.
        expect(leadsToSite(SD, 'https://doi.org/10.1016/j.x')).toBe(false);
        expect(leadsToSite(SD, SD_URL)).toBe(true);
    });

    const LANCET_CANDIDATES = [
        { page_url: 'https://doi.org/10.1016/s2542-5196(25)00025-7', version: 'publishedVersion' },
        { page_url: null, url: 'https://papers.ssrn.com/sol3/Delivery.cfm?abstractid=4682996' },
        { page_url: 'https://trepo.tuni.fi/handle/10024/225456', version: 'publishedVersion' },
        { page_url: 'https://doi.org/10.2139/ssrn.4682996', version: 'submittedVersion' },
    ];

    it("takes a repository's own page, and its version, among the places an import found the paper free", () => {
        expect(siteCopyAmong(SSRN, LANCET_CANDIDATES)).toEqual({ pageUrl: 'https://doi.org/10.2139/ssrn.4682996', version: 'submittedVersion' });
        expect(siteCopyAmong(SD, LANCET_CANDIDATES)).toEqual({});
        expect(siteCopyAmong(SSRN, undefined)).toEqual({});
    });

    it("tries the publisher's site first and a repository's copy after it", () => {
        const copies = recoverableImportCopies({ oa_status: 'gold', blocked_host: 'www.thelancet.com', pdf_candidates: LANCET_CANDIDATES });
        expect(copies.map(({ site, ...copy }) => ({ host: site.host, ...copy }))).toEqual([
            { host: 'www.thelancet.com' },
            { host: 'papers.ssrn.com', pageUrl: 'https://doi.org/10.2139/ssrn.4682996', version: 'submittedVersion' },
        ]);
    });

    it('puts the publisher first even when the repository was the site that blocked the download', () => {
        const copies = recoverableImportCopies({
            oa_status: 'gold', publisher_host: 'academic.oup.com', blocked_host: 'papers.ssrn.com', pdf_candidates: LANCET_CANDIDATES,
        });
        expect(copies.map((copy) => copy.site.host)).toEqual(['academic.oup.com', 'papers.ssrn.com']);
    });

    it('has no copies for an import the card does not recover, and leaves out sites that do not give the work away', () => {
        expect(recoverableImportCopies({ oa_status: 'gold', pdf_candidates: LANCET_CANDIDATES })).toEqual([]);
        expect(recoverableImportCopies(undefined)).toEqual([]);
        // Green: only the repository holds the free copy.
        const green = recoverableImportCopies({ oa_status: 'green', publisher_host: 'www.thelancet.com', blocked_host: 'papers.ssrn.com', pdf_candidates: LANCET_CANDIDATES });
        expect(green.map((copy) => copy.site.host)).toEqual(['papers.ssrn.com']);
    });

    it('knows The Lancet, whose PDF link the page names', () => {
        const lancet = pdfRecoverySite('www.thelancet.com')!;
        expect(lancet.name).toBe('The Lancet');
        expect(pdfRecoverySiteForUrl('https://www.thelancet.com/journals/lanplh/article/PIIS2542-5196(25)00025-7/fulltext')).toBe(lancet);
        const html = '<meta name="citation_pdf_url" content="https://www.thelancet.com/pdfs/journals/lanplh/PIIS2542-5196(25)00025-7.pdf" />';
        expect(lancet.pdfLink!({ url: 'https://www.thelancet.com/journals/lanplh/article/x/fulltext', doi: null, html }))
            .toBe('https://www.thelancet.com/pdfs/journals/lanplh/PIIS2542-5196(25)00025-7.pdf');
    });
});

describe('PDF links of browser-download sites', () => {
    const site = (host: string) => pdfRecoverySite(host) as PdfRecoverySite;
    const link = (host: string, page: Partial<SitePage>) => site(host).pdfLink!({ url: '', doi: null, html: '', ...page });

    it("opens SSRN's own PDF link for the paper on the page", () => {
        expect(link('papers.ssrn.com', { url: 'https://papers.ssrn.com/sol3/papers.cfm?abstract_id=5188231' }))
            .toBe('https://papers.ssrn.com/sol3/Delivery.cfm?abstractid=5188231&mirid=1&type=2');
        expect(link('papers.ssrn.com', { url: 'https://www.ssrn.com/abstract=1', doi: '10.2139/ssrn.42' }))
            .toBe('https://papers.ssrn.com/sol3/Delivery.cfm?abstractid=42&mirid=1&type=2');
        expect(link('papers.ssrn.com', { url: 'https://papers.ssrn.com/sol3/papers.cfm', doi: '10.1/x' })).toBeNull();
    });

    it("takes Oxford Academic's citation_pdf_url, resolved against the page", () => {
        const html = '<head><meta content="/qje/article-pdf/1/2/x.pdf?a=1&amp;b=2" name="citation_pdf_url"></head>';
        expect(link('academic.oup.com', { url: 'https://academic.oup.com/qje/article/1/2/3', html }))
            .toBe('https://academic.oup.com/qje/article-pdf/1/2/x.pdf?a=1&b=2');
        expect(link('academic.oup.com', { url: 'https://academic.oup.com/qje/article/1/2/3', html: '<head></head>' })).toBeNull();
    });

    it("opens Wiley's file link on the journal's own subdomain, not the reader", () => {
        expect(link('onlinelibrary.wiley.com', { url: 'https://agupubs.onlinelibrary.wiley.com/doi/full/10.1029/2024GL1', doi: null }))
            .toBe('https://agupubs.onlinelibrary.wiley.com/doi/pdfdirect/10.1029/2024GL1?download=true');
        expect(link('onlinelibrary.wiley.com', { url: 'https://onlinelibrary.wiley.com/doi/10.1111/x', doi: '10.1111/gean.70009' }))
            .toBe('https://onlinelibrary.wiley.com/doi/pdfdirect/10.1111/gean.70009?download=true');
    });

    it("opens Taylor & Francis's file link from the paper's DOI", () => {
        expect(link('www.tandfonline.com', { url: 'https://www.tandfonline.com/doi/full/10.1080/1', doi: '10.1080/09692290.2025.2453504' }))
            .toBe('https://www.tandfonline.com/doi/pdf/10.1080/09692290.2025.2453504?download=true');
        expect(link('www.tandfonline.com', { url: 'https://www.tandfonline.com/' })).toBeNull();
    });

    it('reads a citation_pdf_url in either attribute order and ignores other meta tags', () => {
        const page = (html: string) => ({ url: 'https://example.org/a', doi: null, html });
        expect(citationPdfUrl(page('<meta name="citation_pdf_url" content="https://example.org/a.pdf">'))).toBe('https://example.org/a.pdf');
        expect(citationPdfUrl(page('<meta name="citation_title" content="x"><meta content="b.pdf" name=\'citation_pdf_url\'>')))
            .toBe('https://example.org/b.pdf');
        expect(citationPdfUrl(page('<meta name="citation_title" content="x.pdf">'))).toBeNull();
    });
});

describe('InstancePdfRecovery jobs', () => {
    const OUP = 'academic.oup.com';
    const OUP_SITE = pdfRecoverySite(OUP)!;
    /** As a background download that got through earlier this session leaves it. */
    const openSite = (t: ReturnType<typeof setup>, site: PdfRecoverySite) => {
        (t.service as any).openUntil.set(site.host, Number.POSITIVE_INFINITY);
    };
    const inWindow = (t: ReturnType<typeof setup>) => vi.mocked(t.deps.fetch).mock.calls.map(([ref, , , options]) => `${ref.itemKey}${options?.window ? '@window' : ''}`);

    it('opens the window before any download, then downloads in the background once the page looks clear', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        expect(t.deps.openCheck).toHaveBeenCalledWith('https://doi.org/10.1016/A', SD);
        expect(t.fetched()).toEqual([]);
        expect(t.last()).toMatchObject({ phase: 'checking', checking: { name: 'ScienceDirect', index: 1, count: 1 } });

        // Still on the challenge: the window stays and nothing downloads.
        await flush(20);
        expect(t.fetched()).toEqual([]);
        expect(t.windows[0].window.close).not.toHaveBeenCalled();

        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.windows[0].window.close).toHaveBeenCalled();
        expect(inWindow(t)).toEqual(['A', 'B']);
        expect(t.last()).toMatchObject({
            key: 'answer-1',
            phase: 'done',
            items: [
                { itemKey: 'A', state: 'added', attachmentKey: 'PDFA' },
                { itemKey: 'B', state: 'added', attachmentKey: 'PDFB' },
            ],
        });
        expect(t.service.siteOpen(SD)).toBe(true);
    });

    it('downloads without a window from a site a download got through to this session', async () => {
        const t = setup();
        openSite(t, SD);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        expect(t.deps.openCheck).not.toHaveBeenCalled();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }] });
    });

    it("checks every site in one window, in the order of their first paper, before any download", async () => {
        const t = setup();
        t.service.start('answer-1', [item('O', OUP), item('A'), item('B', OUP)]);
        await flush();
        expect(t.windows).toHaveLength(1);
        expect(vi.mocked(t.deps.openCheck).mock.calls[0]).toEqual(['https://doi.org/10.1016/O', OUP_SITE]);
        expect(t.last()).toMatchObject({ phase: 'checking', checking: { name: 'Oxford Academic', index: 1, count: 2 } });

        t.windows[0].state.clear = true;
        await flush(10);
        // The same window moves on to ScienceDirect; nothing has downloaded yet.
        expect(t.windows).toHaveLength(1);
        expect(t.windows[0].window.show).toHaveBeenCalledWith('https://doi.org/10.1016/A', SD);
        expect(t.last()).toMatchObject({ phase: 'checking', checking: { name: 'ScienceDirect', index: 2, count: 2 } });
        expect(t.fetched()).toEqual([]);

        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.windows[0].window.close).toHaveBeenCalled();
        expect(t.fetched()).toEqual(['O', 'B', 'A']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }, { state: 'added' }] });
        expect(t.last().checking).toBeUndefined();
    });

    it('downloads a site the window passed even when a later check takes the user minutes', async () => {
        const t = setup();
        t.service.start('answer-1', [item('O', OUP), item('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        t.setNow(10 * 60_000);
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['O', 'A']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }] });
    });

    it('downloads the sites the window passed when the user closes it, and leaves the rest for the card', async () => {
        const t = setup();
        t.service.start('answer-1', [item('O', OUP), item('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        t.windows[0].end();
        await flush(10);
        expect(t.fetched()).toEqual(['O']);
        expect(t.last()).toMatchObject({
            phase: 'interrupted',
            items: [{ itemKey: 'O', state: 'added' }, { itemKey: 'A', state: 'waiting' }],
        });
    });

    it('leaves the papers waiting when the check times out', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].end();
        await flush();
        expect(t.fetched()).toEqual([]);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ state: 'waiting' }] });
    });

    it('tries a download the site blocks right after the check once more', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['A', 'A', 'B']);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }] });
    });

    it("has the window download a site's papers when the background is still blocked after the check, and remembers that", async () => {
        const t = setup();
        t.results.set('O', [BLOCKED, BLOCKED]);
        t.service.start('answer-1', [item('O', OUP), item('P', OUP)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(20);
        expect(inWindow(t)).toEqual(['O', 'O', 'O@window', 'P@window']);
        expect(t.windows).toHaveLength(2);
        // A window that downloads opens on its first paper's page, which that download loads again.
        expect(vi.mocked(t.deps.openCheck).mock.calls[1][0]).toBe('https://doi.org/10.1016/O');
        expect(t.windows[1].window.keepOpen).toHaveBeenCalledTimes(2);
        expect(t.windows[1].window.close).toHaveBeenCalled();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }] });
        // The window's downloads do not open the site to chat runs.
        expect(t.service.siteOpen(OUP_SITE)).toBe(false);

        // The next job goes to the window's downloads at once, and says so.
        t.service.start('answer-2', [item('Q', OUP)]);
        await flush(10);
        expect(t.published.find((snapshot) => snapshot.key === 'answer-2' && snapshot.checking))
            .toMatchObject({ phase: 'checking', checking: { name: 'Oxford Academic', downloads: true } });
        expect(inWindow(t).slice(4)).toEqual(['Q@window']);
        expect(t.service.job('answer-2')).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
    });

    it('fails a paper the site keeps blocking when the window cannot download it', async () => {
        const t = setup();
        // ScienceDirect has no PDF link of its own for the window to open.
        t.results.set('A', [BLOCKED, BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it('checks again when a site that was open blocks a download', async () => {
        const t = setup();
        openSite(t, SD);
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A')]);
        await flush();
        expect(t.fetched()).toEqual(['A']);
        expect(t.last()).toMatchObject({ phase: 'checking', items: [{ state: 'waiting' }] });
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['A', 'A']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
    });

    it('keeps the failure of a paper whose page led elsewhere when the check is passed again with the next one', async () => {
        const t = setup();
        openSite(t, SD);
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].state.elsewhere = true;
        await flush(10);
        t.windows[0].state.clear = true;
        await flush(10);
        // A is not downloaded again after its page led elsewhere.
        expect(t.fetched()).toEqual(['A', 'B']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it('ignores a late challenge for an undone paper and downloads the next one', async () => {
        const t = setup();
        const check = controllableWindow();
        check.state.clear = true;
        const downloads = controllableWindow();
        downloads.window.browser = async () => {
            t.service.cancelForItem(1, 'O');
            return {};
        };
        vi.mocked(t.deps.openCheck).mockReturnValueOnce(check.window).mockReturnValueOnce(downloads.window);
        t.results.set('O', [BLOCKED, BLOCKED, BLOCKED]);
        t.service.start('batch', [item('O', OUP), item('P', OUP)]);
        await vi.waitFor(() => expect(t.last().phase).toBe('done'));
        expect(inWindow(t)).toEqual(['O', 'O', 'O@window', 'P@window']);
        expect(t.last().items.map(entry => entry.state)).toEqual(['failed', 'added']);
    });

    it('leaves a paper waiting when the window goes in the middle of its download', async () => {
        const t = setup({
            fetch: vi.fn((_ref, _site, signal: AbortSignal, options?: { window?: CheckWindow }) => (options?.window
                ? new Promise<PdfRecoveryFetchResult>((resolve) => {
                    signal.addEventListener('abort', () => resolve({ status: 'failed', challenged: false }));
                })
                : Promise.resolve(BLOCKED))),
        });
        t.service.start('answer-1', [item('O', OUP), item('P', OUP)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(20);
        expect(t.last()).toMatchObject({ phase: 'checking', items: [{ state: 'downloading' }, { state: 'waiting' }] });
        t.windows[1].end();
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ state: 'waiting' }, { state: 'waiting' }] });
    });

    it('starts no work for a job cancelled with the service while it waited for its turn', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.service.start('answer-2', [item('B', OUP)]);
        t.service.dispose();
        await flush(10);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.fetched()).toEqual([]);
        expect(t.service.job('answer-2')?.phase).toBe('cancelled');
    });

    it("downloads a remembered site's papers in the window after another site's check, without sending it elsewhere first", async () => {
        const t = setup();
        (t.service as any).windowSites.add(OUP);
        t.service.start('answer-1', [item('A'), item('O', OUP)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(20);
        expect(t.windows).toHaveLength(1);
        expect(t.windows[0].window.show).not.toHaveBeenCalled();
        expect(inWindow(t)).toEqual(['O@window', 'A']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }] });
    });

    it('leaves the papers waiting when a download fails because the user just closed the window', async () => {
        const t = setup({
            fetch: vi.fn(async (_ref, _site, _signal, options?: { window?: CheckWindow }) => {
                if (!options?.window) return BLOCKED;
                // The closed window's browser fails the download before its signal aborts.
                t.windows[1].state.closed = true;
                return { status: 'failed', challenged: false } as PdfRecoveryFetchResult;
            }),
        });
        t.service.start('answer-1', [item('O', OUP), item('P', OUP)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(20);
        expect(inWindow(t)).toEqual(['O', 'O', 'O@window']);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ state: 'waiting' }, { state: 'waiting' }] });
    });

    it('keeps a PDF whose save finished as the user closed the window', async () => {
        let finishSave: (() => void) | undefined;
        const t = setup({
            fetch: vi.fn((ref: PdfRecoveryItemRef, _site, _signal, options?: { window?: CheckWindow }) => (options?.window
                ? new Promise<PdfRecoveryFetchResult>((resolve) => {
                    finishSave = () => resolve({ status: 'added', attachmentKey: `PDF${ref.itemKey}`, downloaded: true });
                })
                : Promise.resolve(BLOCKED))),
        });
        t.service.start('answer-1', [item('O', OUP), item('P', OUP)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(20);
        t.windows[1].end();
        finishSave!();
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ state: 'added', attachmentKey: 'PDFO' }, { state: 'waiting' }] });
    });

    it('cancels a job while its window downloads and leaves its paper waiting', async () => {
        const t = setup({
            fetch: vi.fn((_ref, _site, _signal, options?: { window?: CheckWindow }) => (options?.window
                ? new Promise<PdfRecoveryFetchResult>(() => {})
                : Promise.resolve(BLOCKED))),
        });
        t.service.start('answer-1', [item('O', OUP)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(20);
        expect(t.last().items[0].state).toBe('downloading');
        t.service.cancel('answer-1');
        expect(t.last()).toMatchObject({ phase: 'cancelled', items: [{ state: 'waiting' }] });
        expect(t.windows[1].window.close).toHaveBeenCalled();
    });

    it('checks with the next paper when the first went away, and fails the one that did', async () => {
        const t = setup({ checkUrl: vi.fn(async (ref: PdfRecoveryItemRef) => (ref.itemKey === 'A' ? null : `https://doi.org/10.1016/${ref.itemKey}`)) });
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        expect(t.deps.openCheck).toHaveBeenCalledWith('https://doi.org/10.1016/B', SD);
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['B']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it("opens the paper's page on the site, not its DOI link, and downloads with it", async () => {
        const t = setup({ checkUrl: vi.fn(async (ref: PdfRecoveryJobItem) => ref.pageUrl ?? `https://doi.org/10.1016/${ref.itemKey}`) });
        const SSRN = pdfRecoverySite('papers.ssrn.com')!;
        t.service.start('answer-1', [{ ...item('S', SSRN.host), pageUrl: 'https://doi.org/10.2139/ssrn.42' }]);
        await flush();
        expect(t.deps.openCheck).toHaveBeenCalledWith('https://doi.org/10.2139/ssrn.42', SSRN);
        t.windows[0].state.clear = true;
        await flush(10);
        expect(vi.mocked(t.deps.fetch).mock.calls[0][0]).toMatchObject({ itemKey: 'S', pageUrl: 'https://doi.org/10.2139/ssrn.42' });
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
    });

    it('drops a page the card passes that does not lead to the paper\'s site', () => {
        const t = setup();
        const snapshot = t.service.start('answer-1', [{ ...item('S', 'papers.ssrn.com'), pageUrl: 'https://evil.example/ssrn' }]);
        expect(snapshot?.items[0]).not.toHaveProperty('pageUrl');
    });

    it("fails a paper whose page leads to another site, and checks with the site's next paper", async () => {
        const t = setup();
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        expect(t.deps.openCheck).toHaveBeenCalledWith('https://doi.org/10.1016/A', SD);
        t.windows[0].state.elsewhere = true;
        await flush(10);
        // The same window shows the next paper's page.
        expect(t.windows).toHaveLength(1);
        expect(t.windows[0].window.show).toHaveBeenCalledWith('https://doi.org/10.1016/B', SD);
        expect(t.last()).toMatchObject({ phase: 'checking', items: [{ state: 'failed' }, { state: 'waiting' }] });
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['B']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it('ends the job without waiting out the window when every page leads to another site', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].state.elsewhere = true;
        await flush(10);
        expect(t.windows[0].window.close).toHaveBeenCalled();
        expect(t.fetched()).toEqual([]);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }] });
    });

    const LANCET = 'www.thelancet.com';
    const SSRN_HOST = 'papers.ssrn.com';
    const SSRN_PAGE = 'https://doi.org/10.2139/ssrn.42';
    /** A Lancet paper with its SSRN preprint as the fallback. */
    const withFallback = (itemKey: string): PdfRecoveryJobItem => ({
        ...item(itemKey, LANCET), fallbacks: [{ siteHost: SSRN_HOST, pageUrl: SSRN_PAGE, version: 'submittedVersion' }],
    });
    const pageOf = (ref: PdfRecoveryJobItem) => ref.pageUrl ?? `https://doi.org/10.1016/${ref.itemKey}`;

    it("gets a paper from its next site when its publisher's does not give it, in a later check", async () => {
        // The copy each download was for, as it was then.
        const copies: unknown[] = [];
        const t = setup({ checkUrl: vi.fn(async (ref: PdfRecoveryJobItem) => pageOf(ref)) });
        const fetch = t.deps.fetch;
        t.deps.fetch = vi.fn((ref: PdfRecoveryJobItem, ...rest) => {
            copies.push([ref.siteHost, ref.pageUrl, ref.version]);
            return fetch(ref, ...rest);
        });
        t.results.set('A', [{ status: 'failed', challenged: false }]);
        t.service.start('answer-1', [withFallback('A')]);
        await flush();
        expect(t.deps.openCheck).toHaveBeenCalledWith('https://doi.org/10.1016/A', pdfRecoverySite(LANCET));
        t.windows[0].state.clear = true;
        await flush(10);
        // The Lancet sent no PDF: on to SSRN, whose check is the next window.
        expect(t.windows).toHaveLength(2);
        expect(vi.mocked(t.deps.openCheck).mock.calls[1]).toEqual([SSRN_PAGE, pdfRecoverySite(SSRN_HOST)]);
        expect(t.last()).toMatchObject({ phase: 'checking', checking: { name: 'SSRN' }, items: [{ siteHost: SSRN_HOST, state: 'waiting' }] });
        expect(t.last().items[0]).not.toHaveProperty('fallbacks');
        t.windows[1].state.clear = true;
        await flush(10);
        expect(copies).toEqual([[LANCET, undefined, undefined], [SSRN_HOST, SSRN_PAGE, 'submittedVersion']]);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added', siteHost: SSRN_HOST }] });
    });

    it("checks the next site when the paper's page leads elsewhere", async () => {
        const t = setup({ checkUrl: vi.fn(async (ref: PdfRecoveryJobItem) => pageOf(ref)) });
        t.service.start('answer-1', [withFallback('A')]);
        await flush();
        t.windows[0].state.elsewhere = true;
        await flush(10);
        expect(t.windows[0].window.close).toHaveBeenCalled();
        expect(vi.mocked(t.deps.openCheck).mock.calls[1]).toEqual([SSRN_PAGE, pdfRecoverySite(SSRN_HOST)]);
        expect(t.fetched()).toEqual([]);
        t.windows[1].state.clear = true;
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added', siteHost: SSRN_HOST }] });
    });

    it('checks a site again for a paper that moved on to it after its check in this window did not pass', async () => {
        const t = setup({ checkUrl: vi.fn(async (ref: PdfRecoveryJobItem) => pageOf(ref)) });
        t.results.set('A', [{ status: 'failed', challenged: false }]);
        t.service.start('answer-1', [withFallback('A'), item('S', SSRN_HOST)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        // SSRN's only paper leads elsewhere, so the window does not pass SSRN.
        expect(t.windows[0].window.show).toHaveBeenCalledWith('https://doi.org/10.1016/S', pdfRecoverySite(SSRN_HOST));
        t.windows[0].state.elsewhere = true;
        await flush(10);
        // The Lancet sent no PDF for A, which moves on to SSRN: a new check there.
        expect(t.windows).toHaveLength(2);
        expect(vi.mocked(t.deps.openCheck).mock.calls[1]).toEqual([SSRN_PAGE, pdfRecoverySite(SSRN_HOST)]);
        t.windows[1].state.clear = true;
        await flush(10);
        expect(t.last()).toMatchObject({
            phase: 'done',
            items: [{ itemKey: 'A', state: 'added', siteHost: SSRN_HOST }, { itemKey: 'S', state: 'failed' }],
        });
    });

    it('goes on from the site a paper had reached when the card asks for it again', async () => {
        const t = setup({ checkUrl: vi.fn(async (ref: PdfRecoveryJobItem) => pageOf(ref)) });
        t.results.set('A', [{ status: 'failed', challenged: false }]);
        t.service.start('answer-1', [withFallback('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        // The Lancet sent no PDF; the user closes SSRN's check.
        t.windows[1].end();
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ siteHost: SSRN_HOST, state: 'waiting' }] });
        // The card asks again with the paper's full list of sites.
        t.service.start('answer-1', [withFallback('A')]);
        await flush();
        expect(vi.mocked(t.deps.openCheck).mock.calls[2]).toEqual([SSRN_PAGE, pdfRecoverySite(SSRN_HOST)]);
        t.windows[2].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['A', 'A']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added', siteHost: SSRN_HOST, inRun: true }] });
    });

    it('opens no other window when the user leaves the check of a site a paper moved on to', async () => {
        const t = setup({ checkUrl: vi.fn(async (ref: PdfRecoveryJobItem) => (ref.itemKey === 'S' ? null : pageOf(ref))) });
        t.service.start('answer-1', [item('L', LANCET), item('S', SSRN_HOST), withFallback('A')]);
        await flush();
        // Both Lancet pages lead elsewhere: L fails, A moves on to SSRN, whose
        // check comes next in the same window. S has no page there.
        t.windows[0].state.elsewhere = true;
        await flush(10);
        t.windows[0].state.elsewhere = true;
        await flush(10);
        expect(t.windows[0].window.show).toHaveBeenLastCalledWith(SSRN_PAGE, pdfRecoverySite(SSRN_HOST));
        t.windows[0].end();
        await flush(10);
        expect(t.windows).toHaveLength(1);
        expect(t.last()).toMatchObject({
            phase: 'interrupted',
            items: [{ itemKey: 'L', state: 'failed' }, { itemKey: 'S', state: 'failed' }, { itemKey: 'A', siteHost: SSRN_HOST, state: 'waiting' }],
        });
    });

    it("does not move on to the next site when the user leaves the publisher's check", async () => {
        const t = setup();
        t.service.start('answer-1', [withFallback('A')]);
        await flush();
        t.windows[0].end();
        await flush(10);
        expect(t.windows).toHaveLength(1);
        expect(t.fetched()).toEqual([]);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ siteHost: LANCET, state: 'waiting' }] });
    });

    it('fails a paper its publisher has no PDF for, without trying its next site', async () => {
        const t = setup();
        t.results.set('A', [{ status: 'unavailable' }]);
        t.service.start('answer-1', [withFallback('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.windows).toHaveLength(1);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed', siteHost: LANCET }] });
    });

    it('keeps only the next sites it knows, once each, with pages that lead there', () => {
        const t = setup();
        const snapshot = t.service.start('answer-1', [{
            ...item('A', LANCET),
            fallbacks: [
                { siteHost: 'www.example.org' },
                { siteHost: SSRN_HOST, pageUrl: 'https://evil.example/x', version: 'submittedVersion' },
                { siteHost: LANCET },
            ],
        }]);
        expect(snapshot?.items[0]).toMatchObject({ siteHost: LANCET, fallbacks: [{ siteHost: SSRN_HOST, version: 'submittedVersion' }] });
        expect(snapshot?.items[0].fallbacks?.[0]).not.toHaveProperty('pageUrl');
    });

    it('opens no window when every paper went away', async () => {
        const t = setup({ checkUrl: vi.fn(async () => null) });
        t.service.start('answer-1', [item('A')]);
        await flush();
        expect(t.deps.openCheck).not.toHaveBeenCalled();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }] });
    });

    it('runs one job at a time: a second job waits, then skips the check the first passed', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.service.start('answer-2', [item('B')]);
        await flush();
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.service.job('answer-2')).toMatchObject({ phase: 'downloading', items: [{ state: 'waiting' }] });
        expect(t.fetched()).toEqual([]);
        t.windows[0].state.clear = true;
        await flush(15);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.fetched()).toEqual(['A', 'B']);
        expect(t.service.job('answer-1')).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
        expect(t.service.job('answer-2')).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
    });

    it('returns a running job when asked for nothing', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        expect(t.service.start('answer-1', [])?.phase).toBe('checking');
    });

    it('stops everything when the user cancels a check', async () => {
        const t = setup();
        t.service.start('answer-1', [item('O', OUP), item('A')]);
        await flush();
        t.service.cancel('answer-1');
        await flush(10);
        expect(t.fetched()).toEqual([]);
        expect(t.last().phase).toBe('cancelled');
        expect(t.windows[0].window.close).toHaveBeenCalled();
    });

    it('leaves out a paper on a site that is not a recovery site', () => {
        const t = setup();
        const job = t.service.start('answer-1', [item('A'), item('C', 'www.cell.com')]);
        expect(job?.items.map((entry) => entry.itemKey)).toEqual(['A']);
    });

    it('marks a paper the site would not send as failed, and tries again only the papers asked for', async () => {
        const t = setup();
        openSite(t, SD);
        t.results.set('B', [{ status: 'failed', challenged: false }]);
        t.results.set('C', [{ status: 'failed', challenged: false }]);
        t.service.start('answer-1', [item('A'), item('B'), item('C')]);
        await flush();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'failed' }, { state: 'failed' }] });

        // One failed paper's own Try again: the others keep their place in the receipt.
        t.service.start('answer-1', [item('C')]);
        await flush();
        expect(t.fetched()).toEqual(['A', 'B', 'C', 'C']);
        expect(t.last()).toMatchObject({
            phase: 'done',
            items: [{ itemKey: 'A', state: 'added' }, { itemKey: 'B', state: 'failed' }, { itemKey: 'C', state: 'added' }],
        });
    });

    it("adds new papers to the receipt of the answer's earlier job, and drops one left waiting that is not asked for again", async () => {
        const t = setup();
        openSite(t, SD);
        t.service.start('answer-1', [item('A'), item('B', OUP)]);
        await flush();
        t.windows[0].end();
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ itemKey: 'A', state: 'added' }, { itemKey: 'B', state: 'waiting' }] });

        t.service.start('answer-1', [item('N')]);
        await flush();
        // The earlier result is kept for the receipt, but is not this run's.
        expect(t.last()).toMatchObject({
            phase: 'done',
            items: [{ itemKey: 'A', state: 'added', inRun: false }, { itemKey: 'N', state: 'added', inRun: true }],
        });
    });

    it('counts a PDF that arrived elsewhere as added without opening the site, and an unavailable item as failed', async () => {
        const t = setup();
        t.results.set('A', [{ status: 'added', attachmentKey: 'OTHER', downloaded: false }]);
        t.results.set('B', [{ status: 'unavailable' }]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.last().items).toMatchObject([{ state: 'added', attachmentKey: 'OTHER' }, { state: 'failed' }]);
        expect(t.service.siteOpen(SD)).toBe(false);
    });

    it('ends the job when the account changes', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.setGeneration(2);
        const published = t.published.length;
        t.service.resetAccount();
        t.windows[0].state.clear = true;
        await flush();
        expect(t.fetched()).toEqual([]);
        expect(t.published).toHaveLength(published);
        expect(t.service.job('answer-1')).toBeNull();
        expect(t.windows[0].window.close).toHaveBeenCalled();
    });

    it('does not start twice for one card, nor for an unknown site', async () => {
        const t = setup();
        const first = t.service.start('answer-1', [item('A')]);
        const second = t.service.start('answer-1', [item('B')]);
        expect(second).toEqual(first);
        expect(t.service.start('answer-2', [item('C', 'www.cell.com')])).toBeNull();
        expect(t.service.start('answer-3', [])).toBeNull();
    });

    it('brings the check window to the front on request', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.service.focus('answer-1');
        expect(t.windows[0].window.focus).toHaveBeenCalled();
    });

    it("remembers for the session which site's check stopped an item's download", () => {
        const t = setup();
        t.service.noteBlocked(2, 'KEY1', SD.host);
        t.service.noteBlocked(2, 'KEY2', 'www.jstor.org');
        expect(t.service.blockedHost(2, 'KEY1')).toBe(SD.host);
        expect(t.service.blockedHost(2, 'KEY2')).toBeUndefined();
    });

    it('aborts the download in flight on dispose', async () => {
        let signal: AbortSignal | undefined;
        const t = setup({
            fetch: vi.fn((_ref, _site, s: AbortSignal) => {
                signal = s;
                return new Promise<PdfRecoveryFetchResult>(() => {});
            }),
        });
        openSite(t, SD);
        t.service.start('answer-1', [item('A')]);
        await flush();
        expect(signal?.aborted).toBe(false);
        t.service.dispose();
        expect(signal?.aborted).toBe(true);
    });

    it('closes the check window on dispose', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.service.dispose();
        expect(t.windows[0].window.close).toHaveBeenCalled();
        expect(t.service.job('answer-1')?.phase).toBe('cancelled');
    });
});

describe('InstancePdfRecovery: library papers', () => {
    const lib = (itemKey: string) => item(itemKey, 'library');

    /** A library the test drives: its state, its papers' outcomes, and how its sign-in window ends. */
    function fakeLibrary(state: 'unknown' | 'live' | 'needs_sign_in' = 'live') {
        const outcomes = new Map<string, string>();
        let signIn: (outcome: 'signed_in' | 'closed' | 'timed_out' | 'unconfirmed', closedByBeaver?: boolean) => void = () => {};
        const signInWindow = controllableWindow();
        const opened: ReturnType<typeof controllableWindow>[] = [];
        let turn: Promise<unknown> = Promise.resolve();
        const library = {
            connected: vi.fn(() => true),
            kind: vi.fn((): string | null => 'openathens'),
            name: () => 'Example Library',
            state: vi.fn(() => state),
            outcome: (ref: PdfRecoveryItemRef) => outcomes.get(ref.itemKey),
            holdForSignIn: vi.fn(() => Symbol()),
            releaseSignIn: vi.fn(),
            expect: vi.fn(),
            unexpect: vi.fn(),
            signInLink: () => 'https://go.openathens.net/redirector/example.edu?url=test',
            exclusive: vi.fn((task: () => Promise<unknown>) => {
                const run = turn.then(task);
                turn = run.catch(() => undefined);
                return run;
            }),
            signInHere: vi.fn(() => new Promise((resolve) => {
                signIn = (outcome, closedByBeaver) => {
                    if (outcome === 'signed_in') state = 'live';
                    resolve({ outcome, closedByBeaver, window: outcome === 'signed_in' ? { window: signInWindow.window, chain: {} } : null });
                };
            })),
            openWindow: vi.fn(() => {
                const win = controllableWindow();
                opened.push(win);
                return { window: win.window, chain: {} };
            }),
            closeWindow: vi.fn(),
            focusWindow: vi.fn(),
            dispose: vi.fn(),
        };
        return { library: library as any, outcomes, signInWindow, opened, finishSignIn: (...args: Parameters<typeof signIn>) => signIn(...args) };
    }

    function libraryJob(state?: 'unknown' | 'live' | 'needs_sign_in') {
        const fake = fakeLibrary(state);
        const fetchLibrary = vi.fn(async (ref: PdfRecoveryItemRef, _signal: AbortSignal, _options?: { window?: CheckWindow }) => (
            { status: 'added', attachmentKey: `LIB${ref.itemKey}`, downloaded: true } as PdfRecoveryFetchResult
        ));
        const t = setup({ library: fake.library, fetchLibrary });
        const libraryCalls = () => fetchLibrary.mock.calls.map(([ref, , options]) => `${ref.itemKey}${options?.window ? '@window' : ''}`);
        return { ...t, ...fake, fetchLibrary, libraryCalls };
    }

    it('downloads every library paper in the library window, the user having asked for them', async () => {
        const t = libraryJob('live');
        t.outcomes.set('A', 'needs_check');
        t.service.start('answer-1', [lib('A'), lib('B')]);
        await flush();
        expect(t.library.signInHere).not.toHaveBeenCalled();
        expect(t.library.openWindow).toHaveBeenCalledTimes(1);
        expect(t.library.openWindow).toHaveBeenCalledWith('about:blank');
        expect(t.libraryCalls()).toEqual(['A@window', 'B@window']);
        expect(t.opened[0].window.close).toHaveBeenCalled();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ itemKey: 'A', state: 'added', attachmentKey: 'LIBA' }, { state: 'added' }] });
        // Counted in the window from the start, and no longer once the job is done.
        expect(t.library.expect).toHaveBeenCalledWith([expect.objectContaining({ itemKey: 'A' }), expect.objectContaining({ itemKey: 'B' })]);
        expect(t.library.unexpect).toHaveBeenCalledWith(vi.mocked(t.library.expect).mock.calls[0][0]);
    });

    it('signs a university sign-in\'s papers in through their own links, without a separate sign-in first', async () => {
        const t = libraryJob('unknown');
        vi.mocked(t.library.kind).mockReturnValue('saml');
        t.service.start('answer-1', [lib('A'), lib('B')]);
        await flush();
        expect(t.library.holdForSignIn).not.toHaveBeenCalled();
        expect(t.library.signInHere).not.toHaveBeenCalled();
        expect(t.library.openWindow).toHaveBeenCalledWith('about:blank');
        expect(t.libraryCalls()).toEqual(['A@window', 'B@window']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }] });
    });

    it('says the sign-in timed out when a university sign-in\'s paper ran out of time at the university', async () => {
        const t = libraryJob('unknown');
        vi.mocked(t.library.kind).mockReturnValue('saml');
        t.library.signInTimedOut = vi.fn(() => true);
        t.fetchLibrary.mockImplementationOnce(async (_ref, _signal, options) => {
            (options!.window as any).close();
            return { status: 'failed', challenged: false };
        });
        t.service.start('answer-1', [lib('A')]);
        await flush();
        expect(t.last()).toMatchObject({ items: [{ itemKey: 'A', state: 'waiting' }] });
        expect(t.service.job('answer-1')).toMatchObject({ signInTimedOut: true });
    });

    it('signs in first when the library needs it, then downloads in the same window', async () => {
        const t = libraryJob('needs_sign_in');
        t.service.start('answer-1', [lib('A'), lib('B')]);
        await flush();
        expect(t.library.holdForSignIn).toHaveBeenCalled();
        expect(t.last()).toMatchObject({ phase: 'checking', checking: { host: 'library', name: 'Example Library', signIn: true } });
        expect(t.libraryCalls()).toEqual([]);

        t.finishSignIn('signed_in');
        await flush();
        expect(t.libraryCalls()).toEqual(['A@window', 'B@window']);
        expect(t.library.openWindow).not.toHaveBeenCalled();
        expect(t.signInWindow.window.keepOpen).toHaveBeenCalled();
        expect(t.signInWindow.window.close).toHaveBeenCalled();
        expect(t.library.releaseSignIn).toHaveBeenCalledWith(t.library.holdForSignIn.mock.results[0].value);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }] });
    });

    it('signs in at its turn when an import ahead of it found the sign-in expired', async () => {
        const t = libraryJob('live');
        let release!: () => void;
        void t.library.exclusive(() => new Promise<void>((resolve) => { release = resolve; }));
        t.service.start('answer-1', [lib('A')]);
        await flush();
        vi.mocked(t.library.state).mockReturnValue('needs_sign_in');
        release();
        await flush();
        expect(t.library.signInHere).toHaveBeenCalled();
        expect(t.libraryCalls()).toEqual([]);
    });

    it('does not open a replacement library or release its sign-in when a queued job was live', async () => {
        const t = libraryJob('live');
        let release!: () => void;
        void t.library.exclusive(() => new Promise<void>((resolve) => { release = resolve; }));
        t.service.start('answer-1', [lib('A')]);
        await flush();
        t.library.connectionVersion = 1;
        t.library.state.mockReturnValue('unknown');
        release();
        await flush();
        expect(t.library.signInHere).not.toHaveBeenCalled();
        expect(t.library.releaseSignIn).not.toHaveBeenCalled();
        expect(t.last().phase).toBe('interrupted');
    });

    it('lets go of its sign-in hold at its turn when an import ahead of it signed the library in', async () => {
        const t = libraryJob('unknown');
        let release!: () => void;
        void t.library.exclusive(() => new Promise<void>((resolve) => { release = resolve; }));
        t.service.start('answer-1', [lib('A')]);
        await flush();
        expect(t.library.holdForSignIn).toHaveBeenCalled();
        vi.mocked(t.library.state).mockReturnValue('live');
        release();
        await flush();
        expect(t.library.signInHere).not.toHaveBeenCalled();
        expect(t.library.releaseSignIn).toHaveBeenCalledWith(t.library.holdForSignIn.mock.results[0].value);
        expect(t.libraryCalls()).toEqual(['A@window']);
    });

    it('leaves the rest waiting when the user closes the window', async () => {
        const t = libraryJob('live');
        t.fetchLibrary.mockImplementation(async (ref: PdfRecoveryItemRef, _signal: AbortSignal, options?: { window?: CheckWindow }) => {
            if (ref.itemKey === 'A') t.opened[0].end();
            return { status: 'failed', challenged: false } as PdfRecoveryFetchResult;
        });
        t.service.start('answer-1', [lib('A'), lib('B')]);
        await flush();
        expect(t.libraryCalls()).toEqual(['A@window']);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ itemKey: 'A', state: 'waiting' }, { itemKey: 'B', state: 'waiting' }] });
    });

    it('leaves the papers waiting when the user closes the sign-in window, and says when it timed out', async () => {
        const t = libraryJob('needs_sign_in');
        t.service.start('answer-1', [lib('A')]);
        await flush();
        t.finishSignIn('timed_out');
        await flush();
        expect(t.libraryCalls()).toEqual([]);
        expect(t.last()).toMatchObject({ phase: 'interrupted', signInTimedOut: true, items: [{ itemKey: 'A', state: 'waiting' }] });
        expect(t.library.releaseSignIn).toHaveBeenCalledWith(t.library.holdForSignIn.mock.results[0].value);
    });

    it('starts no job for library papers when no library is connected', async () => {
        const t = libraryJob('live');
        t.library.connected.mockReturnValue(false);
        expect(t.service.start('answer-1', [lib('A')])).toBeNull();
        await flush();
        expect(t.libraryCalls()).toEqual([]);
    });

    it('fails the papers when OpenAthens turns the library\'s link away at the sign-in', async () => {
        const t = libraryJob('needs_sign_in');
        t.service.start('answer-1', [lib('A'), lib('B')]);
        await flush();
        t.finishSignIn('not_enabled' as any);
        await flush();
        expect(t.libraryCalls()).toEqual([]);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'failed' }] });
    });

    describe('through a VPN', () => {
        function vpnJob() {
            const t = libraryJob('unknown');
            t.library.connected.mockReturnValue(false);
            t.library.kind.mockReturnValue('vpn');
            t.results.set('A', [{ status: 'added', attachmentKey: 'NETA', downloaded: true }]);
            t.results.set('B', [{ status: 'failed', challenged: false }, { status: 'failed', challenged: false }]);
            const fetchNetwork = vi.mocked(t.deps.fetch);
            return { ...t, fetchNetwork };
        }

        it('tries each library paper again in the background, with no sign-in and no window', async () => {
            const t = vpnJob();
            expect(t.service.start('answer-1', [lib('A'), lib('B')])).not.toBeNull();
            await flush();
            expect(t.fetchNetwork.mock.calls.map(([ref, site]) => [ref.itemKey, site])).toEqual([['A', null], ['B', null]]);
            expect(t.library.signInHere).not.toHaveBeenCalled();
            expect(t.library.holdForSignIn).not.toHaveBeenCalled();
            expect(t.library.openWindow).not.toHaveBeenCalled();
            expect(t.libraryCalls()).toEqual([]);
            expect(t.last()).toMatchObject({
                phase: 'done',
                items: [{ itemKey: 'A', state: 'added', attachmentKey: 'NETA' }, { itemKey: 'B', state: 'failed' }],
            });
        });

        it('tries a paper again after its last try gave nothing', async () => {
            const t = vpnJob();
            t.service.start('answer-1', [lib('B')]);
            await flush();
            expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }] });
            t.service.start('answer-1', [lib('B')]);
            await flush();
            expect(t.fetchNetwork).toHaveBeenCalledTimes(2);
        });
    });

    it('fails library papers whose library was disconnected while the job waited', async () => {
        const t = libraryJob('live');
        t.service.start('answer-1', [lib('A')]);
        t.library.connected.mockReturnValue(false);
        await flush();
        expect(t.libraryCalls()).toEqual([]);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }] });
    });

    it('runs the library before the sites', async () => {
        const t = libraryJob('live');
        (t.service as any).openUntil.set(SD.host, Number.POSITIVE_INFINITY);
        t.service.start('answer-1', [item('S'), lib('A')]);
        await flush();
        const order = [...t.fetchLibrary.mock.invocationCallOrder.map((n) => ['lib', n] as const), ...vi.mocked(t.deps.fetch).mock.invocationCallOrder.map((n) => ['site', n] as const)]
            .sort((a, b) => a[1] - b[1]).map(([kind]) => kind);
        expect(order).toEqual(['lib', 'site']);
        expect(t.last()).toMatchObject({ phase: 'done' });
    });

    it.each(['undo', 'user close', 'user close then undo'])('respects the first sign-in close in a mixed batch: %s', async (reason) => {
        const t = libraryJob('needs_sign_in');
        t.service.start('batch', [lib('A'), item('S')]);
        await flush();
        if (reason !== 'user close') {
            t.service.cancelForItem(1, 'A');
            expect(t.library.closeWindow).toHaveBeenCalledOnce();
        }
        t.finishSignIn('closed', reason === 'undo');
        await flush();
        if (reason === 'undo') {
            expect(t.windows).toHaveLength(1);
            t.windows[0].state.clear = true;
            await vi.waitFor(() => expect(t.last().phase).toBe('done'));
            expect(t.fetched()).toEqual(['S']);
        } else {
            expect(t.last().phase).toBe('interrupted');
            expect(t.windows).toHaveLength(0);
            expect(t.fetched()).toEqual([]);
        }
        expect(t.libraryCalls()).toEqual([]);
    });

    it('keeps a second library paper in the same sign-in when the first is undone', async () => {
        const t = libraryJob('needs_sign_in');
        t.service.start('batch', [lib('A'), lib('B')]);
        await flush();
        t.service.cancelForItem(1, 'A');
        expect(t.library.closeWindow).not.toHaveBeenCalled();
        expect(t.library.unexpect).toHaveBeenCalledWith([expect.objectContaining({ itemKey: 'A' })]);
        t.finishSignIn('signed_in');
        await flush();
        expect(t.libraryCalls()).toEqual(['B@window']);
    });

    it('does not requeue an undone paper when its library window also closes', async () => {
        const t = libraryJob('live');
        t.fetchLibrary.mockImplementationOnce(async () => {
            t.service.cancelForItem(1, 'A');
            t.opened[0].end();
            return { status: 'failed', challenged: false };
        });
        t.service.start('batch', [lib('A'), lib('B')]);
        await flush();
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ state: 'failed' }, { state: 'waiting' }] });
    });

    it('routes cancel and focus to the library window during a sign-in', async () => {
        const t = libraryJob('needs_sign_in');
        t.service.start('answer-1', [lib('A')]);
        await flush();
        t.service.focus('answer-1');
        expect(t.library.focusWindow).toHaveBeenCalled();
        t.service.cancel('answer-1');
        expect(t.library.closeWindow).toHaveBeenCalled();
        t.finishSignIn('closed');
        await flush();
        expect(t.last()).toMatchObject({ phase: 'cancelled' });
    });
});

describe('InstancePdfRecovery.reserveSiteRequest', () => {
    /** A service whose site was opened by a download that got through. */
    /** As a job's download that got through at time 0 leaves the site. */
    async function openSite() {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.last().phase).toBe('done');
        t.setNow(0);
        (t.service as any).openUntil.set(SD.host, SITE_OPEN_MS);
        vi.mocked(t.deps.delay).mockClear();
        return t;
    }

    it('leaves URLs of other sites alone', async () => {
        const t = setup();
        await expect(t.service.reserveSiteRequest('https://pmc.ncbi.nlm.nih.gov/x')).resolves.toBe(false);
    });

    it('skips a site no download got through to', async () => {
        const t = setup();
        await expect(t.service.reserveSiteRequest(SD_URL)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it('lets a recovery job download from the site before it is open', async () => {
        let admitted: boolean | undefined;
        const t = setup({
            fetch: vi.fn(async () => {
                admitted = await t.service.reserveSiteRequest(SD_URL);
                return BLOCKED;
            }),
        });
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(admitted).toBe(true);
        await expect(t.service.reserveSiteRequest(SD_URL)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it("paces Beaver's own site downloads with the site's other downloads", async () => {
        const oup = pdfRecoverySite('academic.oup.com')!;
        const t = setup();
        t.service.start('answer-1', [item('A', oup.host)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        vi.mocked(t.deps.delay).mockClear();
        await t.service.reserveSiteTurn(oup);
        await t.service.reserveSiteTurn(oup);
        expect(t.deps.delay).toHaveBeenCalledWith(oup.paceMs);
        await expect(t.service.reserveSiteTurn(SD)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it('keeps the site open for a while after a download got through', async () => {
        const t = await openSite();
        await expect(t.service.reserveSiteRequest(SD_URL)).resolves.toBe(true);
        t.setNow(SITE_OPEN_MS + 1_000);
        await expect(t.service.reserveSiteRequest(SD_URL)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it('spaces out downloads from a site and skips one that would wait too long', async () => {
        const t = await openSite();
        t.setNow(1_000_000);
        await expect(t.service.reserveSiteRequest(SD_URL)).resolves.toBe(true);
        expect(t.deps.delay).not.toHaveBeenCalled();
        t.setNow(1_001_000);
        await expect(t.service.reserveSiteRequest(SD_URL, undefined, 60_000)).resolves.toBe(true);
        expect(t.deps.delay).toHaveBeenLastCalledWith(SD.paceMs - 1_000);
        // A local queue, not the site's check: classified as a rate limit.
        const busy = t.service.reserveSiteRequest(SD_URL, undefined, 1_000);
        await expect(busy).rejects.toBeInstanceOf(SiteBusySkipped);
        expect(classifyRequestError(await busy.catch((error) => error)).outcome).toBe('rate_limited');
    });

    it("waits once per download, not on each of the download's requests", async () => {
        const t = await openSite();
        t.setNow(1_000_000);
        await t.service.reserveSiteRequest(SD_URL);
        const paced = new Set<string>();
        await t.service.reserveSiteRequest(SD_URL, paced);
        expect(t.deps.delay).toHaveBeenCalledTimes(1);
        await t.service.reserveSiteRequest(SD_URL, paced);
        await t.service.reserveSiteRequest(`${SD_URL}?again`, paced);
        expect(t.deps.delay).toHaveBeenCalledTimes(1);
    });
});

describe('InstancePdfRecovery: hosts that turned a download down', () => {
    /** As a job's download that got through at time 0 leaves the site. */
    const openSD = (t: ReturnType<typeof setup>) => (t.service as any).openUntil.set(SD.host, SITE_OPEN_MS);

    it('skips a host that challenged a download, on any of its pages, for a while', () => {
        const t = setup();
        t.service.noteChallenge('https://www.tandfonline.com/doi/full/10.1/x');
        expect(t.service.recentlyChallenged('https://www.tandfonline.com/doi/pdf/10.1/y')).toBe(true);
        expect(t.service.recentlyChallenged('https://WWW.TANDFONLINE.COM/other')).toBe(true);
        // Another host, even of the same publisher, is its own.
        expect(t.service.recentlyChallenged('https://tandfonline.com/doi/pdf/10.1/y')).toBe(false);
        expect(t.service.recentlyChallenged('https://arxiv.org/pdf/1')).toBe(false);
        t.setNow(CHALLENGE_COOLDOWN_MS - 1);
        expect(t.service.recentlyChallenged('https://www.tandfonline.com/x')).toBe(true);
        t.setNow(CHALLENGE_COOLDOWN_MS + 1);
        expect(t.service.recentlyChallenged('https://www.tandfonline.com/x')).toBe(false);
    });

    it('ignores URLs it cannot read', () => {
        const t = setup();
        t.service.noteChallenge('not a url');
        expect(t.service.recentlyChallenged('not a url')).toBe(false);
    });

    it('closes a recovery site that challenged a download', async () => {
        const t = setup();
        openSD(t);
        expect(t.service.siteOpen(SD)).toBe(true);
        t.service.noteChallenge(SD_URL);
        expect(t.service.siteOpen(SD)).toBe(false);
        await expect(t.service.reserveSiteRequest(SD_URL)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it("leaves open a site with its own download, whose plain requests it always challenges", () => {
        const oup = pdfRecoverySite('academic.oup.com')!;
        const t = setup();
        (t.service as any).openUntil.set(oup.host, SITE_OPEN_MS);
        t.service.noteChallenge('https://academic.oup.com/jamia/article-pdf/1.pdf');
        // Beaver's browser download still goes there; chat runs' plain requests do too.
        expect(t.service.siteOpen(oup)).toBe(true);
        expect(t.service.recentlyChallenged('https://academic.oup.com/x')).toBe(false);
    });

    it('turns away a download that waited its turn while another one closed the site', async () => {
        const t = setup();
        openSD(t);
        t.setNow(1_000_000);
        await t.service.reserveSiteRequest(SD_URL);
        let release!: () => void;
        vi.mocked(t.deps.delay).mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
        const queued = t.service.reserveSiteRequest(SD_URL);
        await Promise.resolve();
        t.service.noteChallenge(SD_URL);
        release();
        await expect(queued).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it('closes a site on request', () => {
        const t = setup();
        openSD(t);
        t.service.closeSite(SD);
        expect(t.service.siteOpen(SD)).toBe(false);
    });

    it('lets a recovery job download from a site that challenged a download, and chat runs once one got through', async () => {
        const oup = pdfRecoverySite('academic.oup.com')!;
        const oupUrl = 'https://academic.oup.com/jamia/article/1';
        let duringJob: boolean | undefined;
        const t = setup({
            fetch: vi.fn(async () => {
                duringJob = t.service.recentlyChallenged(oupUrl);
                return { status: 'added', attachmentKey: 'PDFA', downloaded: true } as PdfRecoveryFetchResult;
            }),
        });
        t.service.noteChallenge(oupUrl);
        expect(t.service.recentlyChallenged(oupUrl)).toBe(true);
        t.service.start('answer-1', [item('A', oup.host)]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(duringJob).toBe(false);
        // The job's download got through and opened the site.
        expect(t.last().phase).toBe('done');
        expect(t.service.recentlyChallenged(oupUrl)).toBe(false);
    });

    it("has the next job check a site again once a chat run's download met its check", async () => {
        const t = setup();
        openSD(t);
        t.service.noteChallenge(SD_URL);
        t.service.start('answer-1', [item('A')]);
        await flush();
        // Not step 0 (downloads straight away): the window comes first.
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.fetched()).toEqual([]);
    });
});

describe('noteRefusedRequest', () => {
    let recovery: { noteChallenge: ReturnType<typeof vi.fn>; closeSite: ReturnType<typeof vi.fn> };
    const xhr = (status: number, headers: Record<string, string>, responseURL = '') => ({
        message: `HTTP ${status}`,
        status,
        xmlhttp: { responseURL, getResponseHeader: (name: string) => headers[name.toLowerCase()] ?? null },
    });
    beforeEach(() => {
        recovery = { noteChallenge: vi.fn(), closeSite: vi.fn() };
        (globalThis as any).Zotero = { Beaver: { pdfRecovery: recovery } };
    });

    it.each([
        ['a Cloudflare challenge header', xhr(403, { 'cf-mitigated': 'challenge' }, 'https://www.wiley.com/x'), 'https://www.wiley.com/x'],
        ["Zotero's own word for a check its browser met", new Error('BrowserRequest: challenge'), 'https://doi.org/10.1/x'],
    ])('notes %s as a challenge of its host', (_case, error, url) => {
        noteRefusedRequest(error, 'https://doi.org/10.1/x');
        expect(recovery.noteChallenge).toHaveBeenCalledWith(url);
        expect(recovery.closeSite).not.toHaveBeenCalled();
    });

    it("closes a recovery site that answered with a rate limit, and leaves other hosts' alone", () => {
        noteRefusedRequest(xhr(429, {}, SD_URL), SD_URL);
        expect(recovery.closeSite).toHaveBeenCalledWith(SD);
        recovery.closeSite.mockClear();
        noteRefusedRequest(xhr(429, {}, 'https://arxiv.org/pdf/1'), 'https://arxiv.org/pdf/1');
        // A site with its own download refuses plain requests anyway.
        noteRefusedRequest(xhr(429, {}, 'https://academic.oup.com/x.pdf'), 'https://academic.oup.com/x.pdf');
        expect(recovery.closeSite).not.toHaveBeenCalled();
        expect(recovery.noteChallenge).not.toHaveBeenCalled();
    });

    it.each([
        ["Beaver's own pacing", new SiteBusySkipped(SD_URL)],
        ['a skipped URL', new ChallengeUrlSkipped(SD_URL)],
        ['a plain refusal', xhr(403, { server: 'nginx' }, SD_URL)],
        // Cloudflare in front of a paywall: refused, but no check to wait out.
        ['a Cloudflare 403 without the challenge mark', xhr(403, { server: 'cloudflare' }, 'https://journals.example/x')],
        ['a missing file', xhr(404, {}, SD_URL)],
        ['a network failure', { status: 0, xmlhttp: {} }],
    ])('takes %s for neither', (_case, error) => {
        noteRefusedRequest(error, SD_URL);
        expect(recovery.noteChallenge).not.toHaveBeenCalled();
        expect(recovery.closeSite).not.toHaveBeenCalled();
    });

    it('does nothing without the recovery service', () => {
        (globalThis as any).Zotero = { Beaver: {} };
        expect(() => noteRefusedRequest(xhr(403, { 'cf-mitigated': 'challenge' }), SD_URL)).not.toThrow();
    });
});

describe('admitChallengeUrl', () => {
    const sdUrl = 'https://www.sciencedirect.com/science/article/pii/S1/pdfft';
    beforeEach(() => {
        (globalThis as any).Zotero = {
            BrowserRequest: { getEntryForURL: (u: string) => (u.includes('sciencedirect') ? { captchaLocator: '#captcha-box' } : null) },
            Beaver: {},
        };
    });

    it('lets URLs without a CAPTCHA through', async () => {
        await expect(admitChallengeUrl('https://example.org/a.pdf')).resolves.toBeUndefined();
    });

    it('refuses a CAPTCHA URL without the recovery service', async () => {
        await expect(admitChallengeUrl(sdUrl)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it('lets a passed recovery site through', async () => {
        (globalThis as any).Zotero.Beaver.pdfRecovery = { reserveSiteRequest: vi.fn(async () => true) };
        await expect(admitChallengeUrl(sdUrl)).resolves.toBeUndefined();
    });

    it('refuses a CAPTCHA URL that is not a recovery site', async () => {
        (globalThis as any).Zotero.Beaver.pdfRecovery = { reserveSiteRequest: vi.fn(async () => false) };
        await expect(admitChallengeUrl(sdUrl)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it('skips a URL whose host challenged a download lately', async () => {
        const recentlyChallenged = vi.fn((url: string) => url.includes('tandfonline'));
        (globalThis as any).Zotero.Beaver.pdfRecovery = { recentlyChallenged };
        const skipped = admitChallengeUrl('https://www.tandfonline.com/doi/pdf/10.1/x');
        await expect(skipped).rejects.toBeInstanceOf(ChallengeUrlSkipped);
        expect(classifyRequestError(await skipped.catch((error) => error)).outcome).toBe('captcha_skipped');
        await expect(admitChallengeUrl('https://arxiv.org/pdf/1')).resolves.toBeUndefined();
    });
});

it('undo advances a site check to the next paper and lets the batch finish normally', async () => {
    const t = setup();
    t.service.start('batch', [item('A'), item('B')]);
    await flush();
    t.service.cancelForItem(1, 'A');
    await vi.waitFor(() => expect(t.windows[0].window.show).toHaveBeenCalledWith('https://doi.org/10.1016/B', SD));
    t.service.cancelForItem(1, 'B');
    await vi.waitFor(() => expect(t.last().phase).toBe('done'));
    expect(t.windows[0].window.close).toHaveBeenCalled();
    expect(t.fetched()).toEqual([]);
    expect(t.published.some(job => job.phase === 'cancelled')).toBe(false);
});

it('undo cancels only that paper, including queued work, without starting a fallback', async () => {
    const aborts: string[] = [];
    const t = setup({
        fetch: vi.fn(async (ref, _site, signal) => {
            if (ref.itemKey === 'A') {
                await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
                aborts.push(ref.itemKey);
                return BLOCKED;
            }
            return { status: 'added', attachmentKey: 'SAVED222', downloaded: true };
        }),
    });
    t.service.start('batch', [{ ...item('A'), fallbacks: [item('A', 'papers.ssrn.com')] }, item('B'), item('C')]);
    await flush();
    t.windows[0].state.clear = true;
    await vi.waitFor(() => expect(t.fetched()).toEqual(['A']));
    t.service.cancelForItem(1, 'B');
    t.service.cancelForItem(1, 'A');
    await vi.waitFor(() => expect(t.last().phase).toBe('done'));
    expect(aborts).toEqual(['A']);
    expect(t.fetched()).toEqual(['A', 'C']);
    expect(t.last().items[2].state).toBe('added');
});
