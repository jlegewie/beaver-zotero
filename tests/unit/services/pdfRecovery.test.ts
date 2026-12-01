import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import {
    InstancePdfRecovery,
    SITE_OPEN_MS,
    type PdfRecoveryDeps,
    type PdfRecoveryFetchResult,
    type PdfRecoveryItemRef,
    type PdfRecoveryJobItem,
    type PdfRecoveryJobSnapshot,
} from '../../../src/services/pdfRecovery/service';
import type { CheckWindow, CheckWindowEnd } from '../../../src/services/pdfRecovery/checkWindow';
import {
    PDF_RECOVERY_SITES,
    citationPdfUrl,
    mayRecoverOaStatus,
    pdfRecoverySite,
    pdfRecoverySiteForUrl,
    recoverableImportSite,
    type PdfRecoverySite,
    type SitePage,
} from '../../../src/services/pdfRecovery/sites';
import { admitChallengeUrl, ChallengeUrlSkipped, SiteBusySkipped } from '../../../src/utils/pdfChallengeUrls';
import { classifyRequestError } from '../../../src/services/pdfFetchDiagnostics';

const SD = PDF_RECOVERY_SITES[0];
const SD_URL = 'https://www.sciencedirect.com/science/article/pii/S1/pdfft';
const item = (itemKey: string, siteHost = 'www.sciencedirect.com'): PdfRecoveryJobItem => ({ libraryId: 1, itemKey, siteHost });
const BLOCKED: PdfRecoveryFetchResult = { status: 'failed', challenged: true };

/** A check window the test drives: whether its page looks clear, and how it ends. */
function controllableWindow() {
    let settle!: (end: CheckWindowEnd) => void;
    const ended = new Promise<CheckWindowEnd>((resolve) => { settle = resolve; });
    const state = { clear: false };
    const window: CheckWindow = {
        ended,
        looksClear: () => state.clear,
        focus: vi.fn(),
        close: vi.fn(() => settle('done')),
    };
    return { window, state, end: (end: CheckWindowEnd) => settle(end) };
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
    it('downloads every paper without a window when the site lets the first one through', async () => {
        const t = setup();
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        expect(t.deps.openCheck).not.toHaveBeenCalled();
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

    it('opens the window only when the first paper is blocked, and tries again once the page looks clear', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        expect(t.last().phase).toBe('checking');
        expect(t.deps.checkUrl).toHaveBeenCalledWith(expect.objectContaining(item('A')));
        expect(t.fetched()).toEqual(['A']);

        // Still on the challenge: nothing is tried.
        await flush();
        expect(t.fetched()).toEqual(['A']);

        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['A', 'A', 'B']);
        expect(t.windows[0].window.close).toHaveBeenCalled();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }] });
    });

    it('keeps the window open while the page is still a challenge', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A')]);
        await flush(40);
        expect(t.fetched()).toEqual(['A']);
        expect(t.last().phase).toBe('checking');
        expect(t.windows[0].window.close).not.toHaveBeenCalled();
    });

    describe('with papers from several sites', () => {
        const OUP = 'academic.oup.com';

        it('checks one site at a time, in the order of their first paper, and says which', async () => {
            const t = setup();
            t.results.set('A', [BLOCKED]);
            t.results.set('O', [BLOCKED]);
            t.service.start('answer-1', [item('O', OUP), item('A'), item('B', OUP)]);
            await flush();
            expect(t.windows).toHaveLength(1);
            expect(vi.mocked(t.deps.openCheck).mock.calls[0][1].host).toBe(OUP);
            expect(t.last()).toMatchObject({ phase: 'checking', checking: { name: 'Oxford Academic', index: 1, count: 2 } });

            t.windows[0].state.clear = true;
            await flush(10);
            // Oxford Academic's papers first, then ScienceDirect's own check.
            expect(t.fetched()).toEqual(['O', 'O', 'B', 'A']);
            expect(t.windows).toHaveLength(2);
            expect(t.last()).toMatchObject({ phase: 'checking', checking: { name: 'ScienceDirect', index: 2, count: 2 } });

            t.windows[1].state.clear = true;
            await flush(10);
            expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'added' }, { state: 'added' }] });
            expect(t.last().checking).toBeUndefined();
        });

        it("goes on with the next site when a check is not finished, and offers that site's papers again", async () => {
            const t = setup();
            t.results.set('O', [BLOCKED, BLOCKED]);
            t.service.start('answer-1', [item('O', OUP), item('P', OUP), item('A')]);
            await flush();
            t.windows[0].end('closed');
            await flush(10);
            // The closing try was blocked too: Oxford Academic's papers wait; ScienceDirect's downloads.
            expect(t.fetched()).toEqual(['O', 'O', 'A']);
            expect(t.last()).toMatchObject({
                phase: 'interrupted',
                items: [{ itemKey: 'O', state: 'waiting' }, { itemKey: 'P', state: 'waiting' }, { itemKey: 'A', state: 'added' }],
            });
        });

        it('leaves a paper whose confirming try was in flight waiting when the user cancels', async () => {
            let release: ((result: PdfRecoveryFetchResult) => void) | undefined;
            let calls = 0;
            const t = setup({
                fetch: vi.fn(() => {
                    calls++;
                    if (calls === 1) return Promise.resolve(BLOCKED);
                    return new Promise<PdfRecoveryFetchResult>((resolve) => { release = resolve; });
                }),
            });
            t.service.start('answer-1', [item('A')]);
            await flush();
            t.windows[0].state.clear = true;
            await flush(10);
            expect(t.last().items[0].state).toBe('downloading');
            t.service.cancel('answer-1');
            expect(t.last()).toMatchObject({ phase: 'cancelled', items: [{ state: 'waiting' }] });
            release!(BLOCKED);
            await flush();
            expect(t.last()).toMatchObject({ phase: 'cancelled', items: [{ state: 'waiting' }] });
        });

        it('returns a running job when asked for nothing', async () => {
            const t = setup();
            t.results.set('A', [BLOCKED]);
            t.service.start('answer-1', [item('A')]);
            await flush();
            expect(t.service.start('answer-1', [])?.phase).toBe('checking');
        });

        it('stops everything when the user cancels a check', async () => {
            const t = setup();
            t.results.set('O', [BLOCKED]);
            t.service.start('answer-1', [item('O', OUP), item('A')]);
            await flush();
            t.service.cancel('answer-1');
            await flush(10);
            expect(t.fetched()).toEqual(['O']);
            expect(t.last().phase).toBe('cancelled');
            expect(t.windows[0].window.close).toHaveBeenCalled();
        });

        it('leaves out a paper on a site that is not a recovery site', () => {
            const t = setup();
            const job = t.service.start('answer-1', [item('A'), item('C', 'www.cell.com')]);
            expect(job?.items.map((entry) => entry.itemKey)).toEqual(['A']);
        });
    });

    it('tries at most every few seconds while the page looks clear, and gives the paper up after two failed tries', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, BLOCKED, BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['A', 'A']);
        expect(t.last().phase).toBe('checking');
        // About ten seconds of polling later it tries again, then takes the
        // check as passed: the paper fails for another reason.
        await flush(25);
        expect(t.fetched()).toEqual(['A', 'A', 'A', 'B']);
        expect(t.windows[0].window.close).toHaveBeenCalled();
        await flush();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it('starts the count of failed tries over when the challenge comes back during a try', async () => {
        let release: ((result: PdfRecoveryFetchResult) => void) | undefined;
        let calls = 0;
        const t = setup({
            fetch: vi.fn(() => {
                calls++;
                if (calls === 1) return Promise.resolve(BLOCKED);
                return new Promise<PdfRecoveryFetchResult>((resolve) => { release = resolve; });
            }),
        });
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        release!(BLOCKED);
        await flush(25);
        // Second try in flight; the challenge returns before it settles.
        t.windows[0].state.clear = false;
        release!(BLOCKED);
        await flush(10);
        expect(calls).toBe(3);
        expect(t.last().phase).toBe('checking');
        expect(t.windows[0].window.close).not.toHaveBeenCalled();
    });

    it("does not make the try after the page looks clear wait for the site's next turn", async () => {
        let calls = 0;
        const t = setup({
            // As the real fetch does: a download whose turn was taken starts paced.
            fetch: vi.fn(async (_ref, _site, _signal, options?: { turnTaken?: boolean }) => {
                calls++;
                await t.service.reserveSiteRequest(SD_URL, new Set(options?.turnTaken ? [SD.host] : []));
                return calls === 1 ? BLOCKED : { status: 'added', attachmentKey: 'PDFA', downloaded: true };
            }),
        });
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(calls).toBe(2);
        // Only polling delays: no wait for the 8 s spacing the first try started.
        expect(vi.mocked(t.deps.delay).mock.calls.every(([ms]) => ms <= 500)).toBe(true);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
        // It still took the site's turn: the next download waits behind it.
        vi.mocked(t.deps.delay).mockClear();
        await t.service.reserveSiteRequest(SD_URL, undefined, 60_000);
        expect(vi.mocked(t.deps.delay).mock.calls[0]?.[0]).toBeGreaterThan(500);
    });

    it('keeps the window open when a try fails for another reason, such as a rate limit', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, { status: 'failed', challenged: false }]);
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.fetched()).toEqual(['A', 'A']);
        expect(t.last().phase).toBe('checking');
        expect(t.windows[0].window.close).not.toHaveBeenCalled();
        await flush(30);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
    });

    it('moves on when the user closes the window and the last try fails for another reason', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, { status: 'failed', challenged: false }]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].end('closed');
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it('tries once more when the user closes the window, and goes on if that gets through', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].end('closed');
        await flush(10);
        expect(t.fetched()).toEqual(['A', 'A']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
    });

    it('leaves the papers waiting when the check times out, or the window is closed while still blocked', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, BLOCKED, BLOCKED]);
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[0].end('timeout');
        await flush();
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ state: 'waiting' }] });

        t.service.start('answer-1', [item('A')]);
        await flush();
        t.windows[1].end('closed');
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'interrupted', items: [{ state: 'waiting' }] });
    });

    it('cancels a job waiting for its check and closes the window', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.service.cancel('answer-1');
        await flush();
        expect(t.windows[0].window.close).toHaveBeenCalled();
        expect(t.last().phase).toBe('cancelled');
        expect(t.fetched()).toEqual(['A']);
    });

    it('lets a second job wait for the open check window, then try again', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.results.set('B', [BLOCKED]);
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.service.start('answer-2', [item('B')]);
        await flush();
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.service.job('answer-2')?.phase).toBe('checking');
        t.windows[0].state.clear = true;
        await flush(15);
        expect(t.service.job('answer-1')?.phase).toBe('done');
        expect(t.service.job('answer-2')).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
    });

    it('asks once per job: a paper blocked after the check fails', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.results.set('B', [BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'failed' }] });
    });

    it('opens at most one window per job, whatever ended its check', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, { status: 'added', attachmentKey: 'REPO', downloaded: true }]);
        t.results.set('B', [BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added', attachmentKey: 'REPO' }, { state: 'failed' }] });
    });

    it('skips a paper that went away before its check window opened, and goes on', async () => {
        const t = setup({ checkUrl: vi.fn(async () => null) });
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        expect(t.deps.openCheck).not.toHaveBeenCalled();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it('does not reopen a window the user closed', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, { status: 'failed', challenged: false }]);
        t.results.set('B', [BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B')]);
        await flush();
        t.windows[0].end('closed');
        await flush(10);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'failed' }] });
    });

    it('marks a paper the site would not send as failed, and tries again only the papers asked for', async () => {
        const t = setup();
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

    it('adds new papers to the receipt of the answer\'s earlier job, and drops one left waiting that is not asked for again', async () => {
        const t = setup();
        t.results.set('B', [BLOCKED, BLOCKED]);
        t.service.start('answer-1', [item('A'), item('B', 'academic.oup.com')]);
        await flush();
        t.windows[0].end('closed');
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
        expect(t.last().items).toMatchObject([{ state: 'added', attachmentKey: 'OTHER' }, { state: 'failed' }]);
        expect(t.service.siteOpen(SD)).toBe(false);
    });

    it('ends the job when the account changes', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.setGeneration(2);
        t.windows[0].state.clear = true;
        await flush();
        expect(t.fetched()).toEqual(['A']);
        expect(t.last().phase).toBe('cancelled');
        expect(t.windows[0].window.close).toHaveBeenCalled();
    });

    it('does not start twice for one card, nor for an unknown site', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        const first = t.service.start('answer-1', [item('A')]);
        const second = t.service.start('answer-1', [item('B')]);
        expect(second).toEqual(first);
        expect(t.service.start('answer-2', [item('C', 'www.cell.com')])).toBeNull();
        expect(t.service.start('answer-3', [])).toBeNull();
    });

    it('brings the check window to the front on request', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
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
        t.service.start('answer-1', [item('A')]);
        await flush();
        expect(signal?.aborted).toBe(false);
        t.service.dispose();
        expect(signal?.aborted).toBe(true);
    });

    it('closes the check window on dispose', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', [item('A')]);
        await flush();
        t.service.dispose();
        expect(t.windows[0].window.close).toHaveBeenCalled();
        expect(t.service.job('answer-1')?.phase).toBe('cancelled');
    });
});

describe('InstancePdfRecovery.reserveSiteRequest', () => {
    /** A service whose site was opened by a download that got through. */
    async function openSite() {
        const t = setup();
        t.service.start('answer-1', [item('A')]);
        await flush();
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
        expect(admitted).toBe(true);
        await expect(t.service.reserveSiteRequest(SD_URL)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
    });

    it("paces Beaver's own site downloads with the site's other downloads", async () => {
        const oup = pdfRecoverySite('academic.oup.com')!;
        const t = setup();
        t.service.start('answer-1', [item('A', oup.host)]);
        await flush();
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
});
