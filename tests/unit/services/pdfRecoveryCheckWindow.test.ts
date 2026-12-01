import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { CHECK_TIMEOUT_MS, openCheckWindow } from '../../../src/services/pdfRecovery/checkWindow';
import { isSitePage, PDF_RECOVERY_SITES, pdfRecoverySite } from '../../../src/services/pdfRecovery/sites';

const SD = PDF_RECOVERY_SITES[0];
const ARTICLE = 'https://www.sciencedirect.com/science/article/pii/S1';

describe('isSitePage', () => {
    it("is the site's own page, not a challenge or another site", () => {
        expect(isSitePage(SD, ARTICLE, 'An article - ScienceDirect')).toBe(true);
        expect(isSitePage(SD, ARTICLE, 'Just a moment...')).toBe(false);
        expect(isSitePage(SD, ARTICLE, 'Are you a robot?')).toBe(false);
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

describe('openCheckWindow', () => {
    let page: { currentURI: { spec: string }; contentTitle: string };
    let win: any;

    beforeEach(() => {
        vi.useFakeTimers();
        (globalThis as any).ChromeUtils = undefined;
        page = { currentURI: { spec: ARTICLE }, contentTitle: 'Just a moment...' };
        win = { closed: false, close: vi.fn(() => { win.closed = true; }), focus: vi.fn(), document: { querySelector: () => page } };
        (globalThis as any).Zotero = {
            openInViewer: vi.fn(() => win),
            VersionHeader: { getPlainFirefoxUA: () => 'Mozilla/5.0' },
            Utilities: { Internal: {} },
        };
    });
    afterEach(() => vi.useRealTimers());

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

    it('ends as closed when the user closes it, as timeout after the limit, and as done when closed by Beaver', async () => {
        const first = openCheckWindow('https://doi.org/10.1016/x', SD);
        win.closed = true;
        await vi.advanceTimersByTimeAsync(600);
        await expect(first.ended).resolves.toBe('closed');

        win.closed = false;
        const second = openCheckWindow('https://doi.org/10.1016/x', SD);
        await vi.advanceTimersByTimeAsync(CHECK_TIMEOUT_MS);
        await expect(second.ended).resolves.toBe('timeout');
        expect(win.close).toHaveBeenCalled();

        win.closed = false;
        const third = openCheckWindow('https://doi.org/10.1016/x', SD);
        third.close();
        await expect(third.ended).resolves.toBe('done');
    });
});
