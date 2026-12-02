/**
 * Load a page in a Zotero `HiddenBrowser` and report whether it loaded.
 *
 * `HiddenBrowser.load()` returns `false` when the load fails. On success
 * Zotero 8+ return `true`, but Zotero 7 returns nothing, so only an explicit
 * `false` is a failed load. A rejection (an error status under
 * `requireSuccessfulStatus`, or a browser that could not start) propagates.
 */
export async function loadHiddenBrowserPage(
    browser: { load(url: string, options?: { requireSuccessfulStatus?: boolean }): Promise<unknown> },
    url: string,
    options?: { requireSuccessfulStatus?: boolean },
): Promise<boolean> {
    return (await browser.load(url, options)) !== false;
}
