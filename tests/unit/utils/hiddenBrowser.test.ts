import { describe, expect, it, vi } from 'vitest';
import { loadHiddenBrowserPage } from '../../../src/utils/hiddenBrowser';

const browserReturning = (load: () => Promise<unknown>) => ({ load: vi.fn(load) });

describe('loadHiddenBrowserPage', () => {
    it('reports a load that returns true as loaded (Zotero 8 and later)', async () => {
        expect(await loadHiddenBrowserPage(browserReturning(async () => true), 'file:///a.html')).toBe(true);
    });

    it('reports a load that returns nothing as loaded (Zotero 7)', async () => {
        expect(await loadHiddenBrowserPage(browserReturning(async () => undefined), 'file:///a.html')).toBe(true);
    });

    it('reports a load that returns false as failed', async () => {
        expect(await loadHiddenBrowserPage(browserReturning(async () => false), 'file:///a.html')).toBe(false);
    });

    it('passes a thrown load error through', async () => {
        const browser = browserReturning(async () => { throw new Error('Invalid response 404 Not Found'); });
        await expect(loadHiddenBrowserPage(browser, 'https://x.org/')).rejects.toThrow('Invalid response 404 Not Found');
    });

    it('forwards the URL and load options', async () => {
        const browser = browserReturning(async () => true);
        await loadHiddenBrowserPage(browser, 'https://x.org/', { requireSuccessfulStatus: true });
        expect(browser.load).toHaveBeenCalledWith('https://x.org/', { requireSuccessfulStatus: true });
    });
});
