import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { CHECK_TIMEOUT_MS, openCheckWindow } from '../../../src/services/pdfRecovery/checkWindow';
import { isOtherSitePage, isSitePage, OFF_SITE_MS, PDF_RECOVERY_SITES, pdfRecoverySite } from '../../../src/services/pdfRecovery/sites';

const SD = PDF_RECOVERY_SITES[0];
const ARTICLE = 'https://www.sciencedirect.com/science/article/pii/S1';

describe('isSitePage', () => {
    it("is the site's own page, not a challenge or another site", () => {
        expect(isSitePage(SD, ARTICLE, 'An article - ScienceDirect')).toBe(true);
        expect(isSitePage(SD, ARTICLE, 'Just a moment...')).toBe(false);
        expect(isSitePage(SD, ARTICLE, 'Are you a robot?')).toBe(false);
        // Silverchair's crawl prevention and Project MUSE's check.
        expect(isSitePage(SD, ARTICLE, 'Validate User')).toBe(false);
        expect(isSitePage(SD, ARTICLE, 'Project MUSE -- Verification required!')).toBe(false);
        expect(isSitePage(SD, ARTICLE, '')).toBe(false);
        expect(isSitePage(SD, 'https://doi.org/10.1016/x', 'Redirecting')).toBe(false);
        expect(isSitePage(SD, 'about:blank', 'x')).toBe(false);
    });

    it("counts a page on one of the site's subdomains as the site's own", () => {
        const wiley = pdfRecoverySite('onlinelibrary.wiley.com')!;
        expect(isSitePage(wiley, 'https://agupubs.onlinelibrary.wiley.com/doi/10.1029/x', 'A paper - AGU')).toBe(true);
        expect(isSitePage(wiley, 'https://agupubs.onlinelibrary.wiley.com/doi/10.1029/x', 'Just a moment...')).toBe(false);
        expect(isSitePage(wiley, ARTICLE, 'An article - ScienceDirect')).toBe(false);
    });
});

describe('isOtherSitePage', () => {
    it("is another site's own page, not a challenge, a blank page or the site's", () => {
        expect(isOtherSitePage(SD, 'https://www.thelancet.com/journals/lanplh/article/x', 'A paper - The Lancet')).toBe(true);
        expect(isOtherSitePage(SD, 'https://www.thelancet.com/journals/lanplh/article/x', 'Just a moment...')).toBe(false);
        expect(isOtherSitePage(SD, 'https://www.thelancet.com/journals/lanplh/article/x', '')).toBe(false);
        expect(isOtherSitePage(SD, 'about:blank', 'x')).toBe(false);
        expect(isOtherSitePage(SD, ARTICLE, 'An article - ScienceDirect')).toBe(false);
    });
});

describe('openCheckWindow', () => {
    let page: { currentURI: { spec: string }; contentTitle: string; loadURI: ReturnType<typeof vi.fn> };
    let win: any;
    let observers: Array<{ observe: (subject: unknown, topic: string) => void }>;

    /** A top-level response of the window's page, as the network observer sees it; then the page shows it. */
    const respond = (url: string, status: number, headers: Record<string, string>, title: string, target: unknown = page) => {
        const channel: any = {
            URI: { spec: url },
            isDocument: true,
            loadInfo: { isTopLevelLoad: true },
            responseStatus: status,
            notificationCallbacks: { getInterface: () => ({ topFrameElement: target }) },
            getResponseHeader: (name: string) => {
                const value = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
                if (value === undefined) throw new Error('NS_ERROR_NOT_AVAILABLE');
                return value;
            },
        };
        channel.QueryInterface = () => channel;
        for (const observer of [...observers]) observer.observe(channel, 'http-on-examine-response');
        if (target !== page) return;
        page.currentURI = { spec: url };
        page.contentTitle = title;
    };
    const CHALLENGE = { 'cf-mitigated': 'challenge', Server: 'cloudflare', 'Content-Type': 'text/html' };

    beforeEach(() => {
        vi.useFakeTimers();
        (globalThis as any).ChromeUtils = undefined;
        page = { currentURI: { spec: ARTICLE }, contentTitle: 'Just a moment...', loadURI: vi.fn() };
        observers = [];
        (globalThis as any).Ci = { nsIHttpChannel: {}, nsILoadContext: {} };
        (globalThis as any).Services = {
            io: { newURI: (spec: string) => ({ spec }) },
            scriptSecurityManager: { getSystemPrincipal: () => 'system' },
            obs: {
                addObserver: vi.fn((observer: any) => observers.push(observer)),
                removeObserver: vi.fn((observer: any) => { observers = observers.filter((o) => o !== observer); }),
            },
        };
        win = {
            closed: false,
            close: vi.fn(() => { win.closed = true; }),
            focus: vi.fn(),
            document: { querySelector: () => page },
            // Set by the viewer's load handler, once it set its browser up.
            viewerOriginalURI: 'https://doi.org/10.1016/x',
        };
        (globalThis as any).Zotero = {
            openInViewer: vi.fn(() => win),
            VersionHeader: { getPlainFirefoxUA: () => 'Mozilla/5.0' },
            Utilities: { Internal: {} },
        };
    });
    afterEach(() => vi.useRealTimers());

    it('runs a publisher check only in the supplied browser and leaves the enclosing window open', async () => {
        const close = vi.fn();
        win.document.querySelector = vi.fn(() => { throw Error('wrong cookie container'); });
        delete win.viewerOriginalURI;
        const check = openCheckWindow(ARTICLE, SD, { win, browser: page, close });
        expect(await check.browser()).toBe(page);
        expect(page.loadURI).toHaveBeenCalledWith({ spec: ARTICLE }, expect.anything());
        expect((Zotero as any).openInViewer).not.toHaveBeenCalled();
        respond(ARTICLE, 200, {}, 'An article');
        await vi.advanceTimersByTimeAsync(2200);
        expect(check.looksClear()).toBe(true);
        check.close();
        expect(close).toHaveBeenCalledOnce();
        expect(win.closed).toBe(false);
        expect(observers).toHaveLength(0);
    });

    it('opens the page under a plain browser identity', () => {
        openCheckWindow('https://doi.org/10.1016/x', SD);
        expect((globalThis as any).Zotero.openInViewer).toHaveBeenCalledWith('https://doi.org/10.1016/x', { customUserAgent: 'Mozilla/5.0' });
    });

    it("looks clear only once the site's own page has stayed up for a moment", async () => {
        const check = openCheckWindow('https://doi.org/10.1016/x', SD);
        await vi.advanceTimersByTimeAsync(5_000);
        expect(check.looksClear()).toBe(false);
        page.contentTitle = 'An article - ScienceDirect';
        await vi.advanceTimersByTimeAsync(1_000);
        expect(check.looksClear()).toBe(false);
        await vi.advanceTimersByTimeAsync(2_500);
        expect(check.looksClear()).toBe(true);
        page.contentTitle = 'Just a moment...';
        await vi.advanceTimersByTimeAsync(600);
        expect(check.looksClear()).toBe(false);
    });

    it('goes when the user closes it, when its time runs out, and when Beaver closes it', async () => {
        const first = openCheckWindow('https://doi.org/10.1016/x', SD);
        win.closed = true;
        await vi.advanceTimersByTimeAsync(600);
        expect(first.signal.aborted).toBe(true);

        win.closed = false;
        const second = openCheckWindow('https://doi.org/10.1016/x', SD);
        await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS - 1_000);
        expect(second.signal.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(second.signal.aborted).toBe(true);
        expect(win.close).toHaveBeenCalled();

        win.closed = false;
        const third = openCheckWindow('https://doi.org/10.1016/x', SD);
        third.close();
        expect(third.signal.aborted).toBe(true);
    });

    it('shows the next page only once the viewer loaded its own first page', async () => {
        delete win.viewerOriginalURI;
        const check = openCheckWindow('about:blank', SD);
        check.show('https://doi.org/10.1093/y', pdfRecoverySite('academic.oup.com')!);
        await vi.advanceTimersByTimeAsync(500);
        expect(page.loadURI).not.toHaveBeenCalled();
        win.viewerOriginalURI = 'about:blank';
        await vi.advanceTimersByTimeAsync(100);
        expect(page.loadURI).toHaveBeenCalledWith({ spec: 'https://doi.org/10.1093/y' }, { triggeringPrincipal: 'system' });
    });

    it('ends as soon as its browser is asked for after the user closed it', async () => {
        const check = openCheckWindow('https://doi.org/10.1016/x', SD);
        await expect(check.browser()).resolves.toBe(page);
        win.closed = true;
        await expect(check.browser()).resolves.toBeNull();
        expect(check.signal.aborted).toBe(true);
    });

    it('goes at once when the user closes it before the viewer set it up', async () => {
        delete win.viewerOriginalURI;
        const check = openCheckWindow('https://doi.org/10.1016/x', SD);
        win.closed = true;
        await vi.advanceTimersByTimeAsync(100);
        expect(check.signal.aborted).toBe(true);
        await expect(check.browser()).resolves.toBeNull();
    });

    it("moves on to another site's page, and looks clear only once that site's own page shows", async () => {
        const check = openCheckWindow('https://doi.org/10.1016/x', SD);
        page.contentTitle = 'An article - ScienceDirect';
        await vi.advanceTimersByTimeAsync(2_000);
        expect(check.looksClear()).toBe(true);

        const oup = pdfRecoverySite('academic.oup.com')!;
        check.show('https://doi.org/10.1093/y', oup);
        await vi.advanceTimersByTimeAsync(0);
        expect(page.loadURI).toHaveBeenCalledWith({ spec: 'https://doi.org/10.1093/y' }, { triggeringPrincipal: 'system' });
        // Still ScienceDirect's page: not the new site's.
        await vi.advanceTimersByTimeAsync(2_000);
        expect(check.looksClear()).toBe(false);
        page.currentURI = { spec: 'https://academic.oup.com/jamia/article/1' };
        page.contentTitle = 'A paper | JAMIA';
        await vi.advanceTimersByTimeAsync(2_000);
        expect(check.looksClear()).toBe(true);
    });

    it("says when the paper's page settled on another site's page, but not on a challenge there", async () => {
        const ssrn = pdfRecoverySite('papers.ssrn.com')!;
        const check = openCheckWindow('https://doi.org/10.1016/x', ssrn);
        page.currentURI = { spec: 'https://www.thelancet.com/journals/lanplh/article/x' };
        await vi.advanceTimersByTimeAsync(OFF_SITE_MS);
        // On another site's challenge: the user may be passing it.
        expect(check.landedElsewhere()).toBe(false);
        page.contentTitle = 'A paper - The Lancet';
        await vi.advanceTimersByTimeAsync(OFF_SITE_MS - 1_000);
        expect(check.landedElsewhere()).toBe(false);
        // Counted from the first look at the settled page.
        await vi.advanceTimersByTimeAsync(1_500);
        expect(check.landedElsewhere()).toBe(true);
        expect(check.looksClear()).toBe(false);
        // A redirect on to another page starts over.
        page.currentURI = { spec: 'https://www.thelancet.com/journals/lanplh/article/y' };
        await vi.advanceTimersByTimeAsync(600);
        expect(check.landedElsewhere()).toBe(false);
    });

    it("does not take the previous site's page for where the next one led", async () => {
        const check = openCheckWindow('https://doi.org/10.1016/x', SD);
        page.contentTitle = 'An article - ScienceDirect';
        await vi.advanceTimersByTimeAsync(2_000);
        expect(check.looksClear()).toBe(true);
        // The next site's page is slow to load: ScienceDirect's stays up.
        check.show('https://doi.org/10.1093/y', pdfRecoverySite('academic.oup.com')!);
        await vi.advanceTimersByTimeAsync(OFF_SITE_MS * 2);
        expect(check.landedElsewhere()).toBe(false);
        page.currentURI = { spec: 'https://www.example.org/paper' };
        page.contentTitle = 'A paper';
        await vi.advanceTimersByTimeAsync(OFF_SITE_MS + 1_000);
        expect(check.landedElsewhere()).toBe(true);
    });

    it('gives the window its full time again while it makes progress, and hands out its browser until it goes', async () => {
        const check = openCheckWindow('https://doi.org/10.1016/x', SD);
        await expect(check.browser()).resolves.toBe(page);
        await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS - 1_000);
        check.keepOpen();
        await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS - 1_000);
        expect(win.close).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2_000);
        expect(check.signal.aborted).toBe(true);
        await expect(check.browser()).resolves.toBeNull();
    });

    it('hands out its browser only after the viewer set it up', async () => {
        delete win.viewerOriginalURI;
        const check = openCheckWindow('https://doi.org/10.1016/x', SD);
        let handed: unknown = 'pending';
        void check.browser().then((browser) => { handed = browser; });
        page.contentTitle = 'An article - ScienceDirect';
        await vi.advanceTimersByTimeAsync(3_000);
        expect(handed).toBe('pending');
        // Its first page is not yet the one the window was opened on.
        expect(check.looksClear()).toBe(false);
        win.viewerOriginalURI = 'https://doi.org/10.1016/x';
        await vi.advanceTimersByTimeAsync(100);
        expect(handed).toBe(page);
    });

    describe('what the site answered', () => {
        it("does not look clear on a check whose title is in the user's language", async () => {
            const check = openCheckWindow('https://doi.org/10.1016/x', SD);
            respond(ARTICLE, 403, CHALLENGE, 'Un instant…');
            await vi.advanceTimersByTimeAsync(5_000);
            expect(check.looksClear()).toBe(false);
            // The check passed: the site sends its page.
            respond(ARTICLE, 200, { 'Content-Type': 'text/html' }, 'Un article - ScienceDirect');
            await vi.advanceTimersByTimeAsync(2_000);
            expect(check.looksClear()).toBe(true);
        });

        it('watches the answer to the first page, which the viewer loads itself', async () => {
            delete win.viewerOriginalURI;
            const check = openCheckWindow('https://doi.org/10.1016/x', SD);
            await vi.advanceTimersByTimeAsync(0);
            respond(ARTICLE, 403, CHALLENGE, 'Bitte warten…');
            win.viewerOriginalURI = 'https://doi.org/10.1016/x';
            await vi.advanceTimersByTimeAsync(5_000);
            expect(check.looksClear()).toBe(false);
        });

        it("does not take a check on another site for where the paper's page led", async () => {
            const ssrn = pdfRecoverySite('papers.ssrn.com')!;
            const check = openCheckWindow('https://doi.org/10.1016/x', ssrn);
            respond('https://www.thelancet.com/journals/lanplh/article/x', 403, CHALLENGE, 'Un momento…');
            await vi.advanceTimersByTimeAsync(OFF_SITE_MS * 2);
            expect(check.landedElsewhere()).toBe(false);
            respond('https://www.thelancet.com/journals/lanplh/article/x', 200, {}, 'A paper - The Lancet');
            await vi.advanceTimersByTimeAsync(OFF_SITE_MS + 1_000);
            expect(check.landedElsewhere()).toBe(true);
        });

        it.each([
            ["another browser's check", ARTICLE, {}],
            ["a check of its own browser's on a host the page is not on", 'https://challenges.cloudflare.com/x', undefined],
        ])('ignores %s', async (_case, url, target) => {
            const check = openCheckWindow('https://doi.org/10.1016/x', SD);
            await vi.advanceTimersByTimeAsync(0);
            if (target) respond(url, 403, CHALLENGE, 'x', target);
            else {
                // The response arrives, but the page stays where it is.
                const shown = { ...page.currentURI };
                respond(url, 403, CHALLENGE, 'x');
                page.currentURI = shown;
            }
            page.contentTitle = 'An article - ScienceDirect';
            await vi.advanceTimersByTimeAsync(2_000);
            expect(check.looksClear()).toBe(true);
        });

        it("takes the site's paywall, which Cloudflare serves without the challenge mark, for its page", async () => {
            const check = openCheckWindow('https://doi.org/10.1016/x', SD);
            respond(ARTICLE, 403, { Server: 'cloudflare', 'Content-Type': 'text/html' }, 'An article - ScienceDirect');
            await vi.advanceTimersByTimeAsync(2_000);
            expect(check.looksClear()).toBe(true);
        });

        it("takes an ordinary error page of the site's own for its page", async () => {
            const check = openCheckWindow('https://doi.org/10.1016/x', SD);
            respond(ARTICLE, 404, { Server: 'nginx' }, 'Page not found - ScienceDirect');
            await vi.advanceTimersByTimeAsync(2_000);
            expect(check.looksClear()).toBe(true);
        });

        it('stops watching responses once it goes', async () => {
            const check = openCheckWindow('https://doi.org/10.1016/x', SD);
            await vi.advanceTimersByTimeAsync(0);
            expect(observers).toHaveLength(1);
            check.close();
            expect(observers).toHaveLength(0);
        });
    });
});
