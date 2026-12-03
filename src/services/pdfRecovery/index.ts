/**
 * `addon.pdfRecovery`: the PDF recovery service wired to Zotero. Plugin realm
 * only; renderers reach it through `Zotero.Beaver.pdfRecovery` and its
 * runtime notifications.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { buildPdfResolvers } from '../../utils/pdfResolvers';
import { systemDelay } from '../../utils/systemTimers';
import { fetchPdfAttachment, zoteroResolverSource, type PdfSource } from '../pdfAttachmentFetch';
import { createPdfFetchDiagnostics } from '../pdfFetchDiagnostics';
import { filterPdfAttachments } from '../../utils/attachmentFiles';
import { pdfSaveAccessCheck } from '../itemImport/pdfFetch';
import { openCheckWindow, type CheckWindow } from './checkWindow';
import { itemPageUrl } from './itemPage';
import { siteBrowserSource } from './siteBrowserSource';
import {
    InstancePdfRecovery,
    PDF_RECOVERY_CHANGED_EVENT,
    type PdfRecoveryFetchResult,
    type PdfRecoveryJobItem,
} from './service';
import { pdfRecoverySite, type PdfRecoverySite } from './sites';

/**
 * The page the user passes the check on: the paper's page on the site, else
 * its DOI link or URL. Null once the item is gone or its library is out of scope.
 */
async function checkUrl(ref: PdfRecoveryJobItem): Promise<string | null> {
    const assertAccess = pdfSaveAccessCheck(ref.libraryId);
    try {
        assertAccess();
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.itemKey);
        if (!item || item.deleted) return null;
        if (!ref.pageUrl) await item.loadDataType('itemData');
        assertAccess();
        return ref.pageUrl ?? itemPageUrl(item);
    } catch {
        return null;
    }
}

/**
 * Get one paper's PDF from `site`, the way its entry says: Zotero's resolvers,
 * which reach a site in Zotero's challenge table through its hidden browser,
 * or Beaver's site download from the paper's page, in a hidden browser or
 * in the check window (`options.window`).
 */
async function fetchRecoveryPdf(
    ref: PdfRecoveryJobItem,
    site: PdfRecoverySite,
    signal: AbortSignal,
    options: { window?: CheckWindow } = {},
): Promise<PdfRecoveryFetchResult> {
    const assertAccess = pdfSaveAccessCheck(ref.libraryId);
    const diagnostics = createPdfFetchDiagnostics();
    try {
        try {
            assertAccess();
        } catch {
            return { status: 'unavailable' };
        }
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.itemKey);
        if (!item || item.deleted) return { status: 'unavailable' };
        // Creators too: the user's filename template may name the file after them.
        await Zotero.Items.loadDataTypes([item], ['itemData', 'creators', 'childItems']);
        const existing = await filterPdfAttachments(item.getAttachments());
        if (existing.length > 0) return { status: 'added', attachmentKey: existing[0].key, downloaded: false };
        // The window's download goes in the window or not at all.
        const window = options.window ? await options.window.browser() : undefined;
        if (options.window && !window) return { status: 'failed', challenged: false };
        // Zotero's download keeps to its own budget (`downloadAttachmentFile`).
        const source: PdfSource = site.pdfLink
            ? siteBrowserSource(site, { window, pageUrl: ref.pageUrl, version: ref.version })
            : zoteroResolverSource(buildPdfResolvers(item, {}));
        const outcome = await fetchPdfAttachment(item, [source], signal, assertAccess, diagnostics);
        // `accessMethod` only when this download saved the file, not a PDF that arrived meanwhile.
        if (outcome.attachment) {
            // A resolver may have found the free copy on another host: only the site's own file opens it.
            const fromSite = diagnostics.attempts().some((attempt) => attempt.outcome === 'ok' && pdfRecoverySite(attempt.host) === site);
            return { status: 'added', attachmentKey: outcome.attachment.key, downloaded: 'accessMethod' in outcome && fromSite };
        }
    } catch (error) {
        logger(`pdfRecovery: ${ref.itemKey} from ${site.host} failed: ${error}`, 2);
    }
    // Only the site's own check asks for the site's window.
    return { status: 'failed', challenged: [...diagnostics.challengedHosts()].some((host) => pdfRecoverySite(host) === site) };
}

export function createInstancePdfRecovery(): InstancePdfRecovery {
    return new InstancePdfRecovery({
        generation: () => Zotero.Beaver.account?.getGeneration(),
        checkUrl,
        openCheck: openCheckWindow,
        fetch: fetchRecoveryPdf,
        publish: (snapshot) => Zotero.Beaver.runtime.publish(PDF_RECOVERY_CHANGED_EVENT, snapshot),
        now: () => Date.now(),
        delay: systemDelay,
    });
}
