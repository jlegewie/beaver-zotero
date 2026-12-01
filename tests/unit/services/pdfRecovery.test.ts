import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import {
    InstancePdfRecovery,
    SITE_OPEN_MS,
    type PdfRecoveryDeps,
    type PdfRecoveryFetchResult,
    type PdfRecoveryItemRef,
    type PdfRecoveryJobSnapshot,
} from '../../../src/services/pdfRecovery/service';
import type { CheckWindow, CheckWindowEnd } from '../../../src/services/pdfRecovery/checkWindow';
import {
    PDF_RECOVERY_SITES,
    pdfRecoverySite,
    pdfRecoverySiteForUrl,
    recoverableImportSite,
} from '../../../src/services/pdfRecovery/sites';
import { admitChallengeUrl, ChallengeUrlSkipped, SiteBusySkipped } from '../../../src/utils/pdfChallengeUrls';
import { classifyRequestError } from '../../../src/services/pdfFetchDiagnostics';

const SD = PDF_RECOVERY_SITES[0];
const SD_URL = 'https://www.sciencedirect.com/science/article/pii/S1/pdfft';
const item = (itemKey: string): PdfRecoveryItemRef => ({ libraryId: 1, itemKey });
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
});

describe('InstancePdfRecovery jobs', () => {
    it('downloads every paper without a window when the site lets the first one through', async () => {
        const t = setup();
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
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
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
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
        t.service.start('answer-1', SD.host, [item('A')]);
        await flush(40);
        expect(t.fetched()).toEqual(['A']);
        expect(t.last().phase).toBe('checking');
        expect(t.windows[0].window.close).not.toHaveBeenCalled();
    });

    it('tries at most every few seconds while the page looks clear, and gives the paper up after two failed tries', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, BLOCKED, BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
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
        t.service.start('answer-1', SD.host, [item('A')]);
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
        t.service.start('answer-1', SD.host, [item('A')]);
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
        t.service.start('answer-1', SD.host, [item('A')]);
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
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
        await flush();
        t.windows[0].end('closed');
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it('tries once more when the user closes the window, and goes on if that gets through', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A')]);
        await flush();
        t.windows[0].end('closed');
        await flush(10);
        expect(t.fetched()).toEqual(['A', 'A']);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }] });
    });

    it('returns to the offer with a reason when the check times out, or the window is closed while still blocked', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, BLOCKED, BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A')]);
        await flush();
        t.windows[0].end('timeout');
        await flush();
        expect(t.last()).toMatchObject({ phase: 'interrupted', interruption: 'check_timeout' });

        t.service.start('answer-1', SD.host, [item('A')]);
        await flush();
        t.windows[1].end('closed');
        await flush(10);
        expect(t.last()).toMatchObject({ phase: 'interrupted', interruption: 'check_closed', items: [{ state: 'waiting' }] });
    });

    it('cancels a job waiting for its check and closes the window', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A')]);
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
        t.service.start('answer-1', SD.host, [item('A')]);
        await flush();
        t.service.start('answer-2', SD.host, [item('B')]);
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
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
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
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
        await flush();
        t.windows[0].state.clear = true;
        await flush(10);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added', attachmentKey: 'REPO' }, { state: 'failed' }] });
    });

    it('skips a paper that went away before its check window opened, and goes on', async () => {
        const t = setup({ checkUrl: vi.fn(async () => null) });
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
        await flush();
        expect(t.deps.openCheck).not.toHaveBeenCalled();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'added' }] });
    });

    it('does not reopen a window the user closed', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED, { status: 'failed', challenged: false }]);
        t.results.set('B', [BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
        await flush();
        t.windows[0].end('closed');
        await flush(10);
        expect(t.deps.openCheck).toHaveBeenCalledTimes(1);
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'failed' }, { state: 'failed' }] });
    });

    it('marks a paper the site would not send as failed, and retries only the failed ones', async () => {
        const t = setup();
        t.results.set('B', [{ status: 'failed', challenged: false }]);
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
        await flush();
        expect(t.last()).toMatchObject({ phase: 'done', items: [{ state: 'added' }, { state: 'failed' }] });

        t.service.retry('answer-1');
        await flush();
        expect(t.fetched()).toEqual(['A', 'B', 'B']);
        expect(t.last()).toMatchObject({
            phase: 'done',
            items: [{ itemKey: 'A', state: 'added' }, { itemKey: 'B', state: 'added' }],
        });
    });

    it('counts a PDF that arrived elsewhere as added without opening the site, and an unavailable item as failed', async () => {
        const t = setup();
        t.results.set('A', [{ status: 'added', attachmentKey: 'OTHER', downloaded: false }]);
        t.results.set('B', [{ status: 'unavailable' }]);
        t.service.start('answer-1', SD.host, [item('A'), item('B')]);
        await flush();
        expect(t.last().items).toMatchObject([{ state: 'added', attachmentKey: 'OTHER' }, { state: 'failed' }]);
        expect(t.service.siteOpen(SD)).toBe(false);
    });

    it('ends the job when the account changes', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A')]);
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
        const first = t.service.start('answer-1', SD.host, [item('A')]);
        const second = t.service.start('answer-1', SD.host, [item('B')]);
        expect(second).toEqual(first);
        expect(t.service.start('answer-2', 'www.cell.com', [item('C')])).toBeNull();
        expect(t.service.start('answer-3', SD.host, [])).toBeNull();
    });

    it('brings the check window to the front on request', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A')]);
        await flush();
        t.service.focus('answer-1');
        expect(t.windows[0].window.focus).toHaveBeenCalled();
    });

    it("remembers for the session which site's check stopped an item's download", () => {
        const t = setup();
        t.service.noteBlocked(2, 'KEY1', SD.host);
        t.service.noteBlocked(2, 'KEY2', 'academic.oup.com');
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
        t.service.start('answer-1', SD.host, [item('A')]);
        await flush();
        expect(signal?.aborted).toBe(false);
        t.service.dispose();
        expect(signal?.aborted).toBe(true);
    });

    it('closes the check window on dispose', async () => {
        const t = setup();
        t.results.set('A', [BLOCKED]);
        t.service.start('answer-1', SD.host, [item('A')]);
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
        t.service.start('answer-1', SD.host, [item('A')]);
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
        t.service.start('answer-1', SD.host, [item('A')]);
        await flush();
        expect(admitted).toBe(true);
        await expect(t.service.reserveSiteRequest(SD_URL)).rejects.toBeInstanceOf(ChallengeUrlSkipped);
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
