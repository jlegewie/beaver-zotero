/**
 * `addon.pdfRecovery`: the PDF recovery service wired to Zotero. Plugin realm
 * only; renderers reach it through `Zotero.Beaver.pdfRecovery` and its
 * runtime notifications.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { buildPdfResolvers } from '../../utils/pdfResolvers';
import { systemDelay } from '../../utils/systemTimers';
import { fetchPdfAttachment, zoteroResolverSource, type PdfSource } from '../pdfAttachmentFetch';
import { createPdfFetchDiagnostics, LIBRARY_ACCESS_METHOD } from '../pdfFetchDiagnostics';
import { filterPdfAttachments } from '../../utils/attachmentFiles';
import { pdfSaveAccessCheck } from '../itemImport/pdfFetch';
import { openCheckWindow, type CheckWindow, type PageWindow } from './checkWindow';
import { itemDoi, itemPageUrl } from './itemPage';
import { LIBRARY_USER_CONTEXT_ID, type LibraryAccess } from './library/access';
import { runLibraryAttempt } from './library/attempt';
import { LIBRARY_TARGET_ID } from './library/link';
import { createLibraryAccess } from './library/zotero';
import { siteBrowserSource, storeFile, windowSiteBrowser } from './siteBrowserSource';
import {
    InstancePdfRecovery,
    PDF_RECOVERY_CHANGED_EVENT,
    type PdfRecoveryFetchResult,
    type PdfRecoveryJobItem,
} from './service';
import { pdfRecoverySite, type PdfRecoverySite } from './sites';

/**
 * The page the user passes the check on: the paper's page on the site, else
 * its DOI link or URL; for the library, the paper's link through it. Null
 * once the item is gone or its library is out of scope.
 */
async function checkUrl(ref: PdfRecoveryJobItem, library: LibraryAccess): Promise<string | null> {
    const assertAccess = pdfSaveAccessCheck(ref.libraryId);
    try {
        assertAccess();
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.itemKey);
        if (!item || item.deleted) return null;
        if (!ref.pageUrl) await item.loadDataType('itemData');
        assertAccess();
        if (ref.siteHost === LIBRARY_TARGET_ID) {
            const doi = itemDoi(item);
            return doi ? await library.articleLink(doi) : null;
        }
        return ref.pageUrl ?? itemPageUrl(item);
    } catch {
        return null;
    }
}

/**
 * Get one paper's PDF through the library, in the library's window
 * (`options.window`): the user asked for it, from the card.
 */
async function fetchLibraryPdf(
    library: LibraryAccess,
    ref: PdfRecoveryJobItem,
    signal: AbortSignal,
    options: { window: PageWindow },
): Promise<PdfRecoveryFetchResult> {
    const assertAccess = pdfSaveAccessCheck(ref.libraryId);
    try {
        try {
            assertAccess();
        } catch {
            return { status: 'unavailable' };
        }
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.itemKey);
        if (!item || item.deleted) return { status: 'unavailable' };
        await Zotero.Items.loadDataTypes([item], ['itemData', 'creators', 'childItems']);
        const existing = await filterPdfAttachments(item.getAttachments());
        if (existing.length > 0) return { status: 'added', attachmentKey: existing[0].key, downloaded: false };
        const doi = itemDoi(item);
        if (!doi || !library.connected()) return { status: 'failed', challenged: false };
        const title = String(item.getField('title') || '') || null;
        const element = await options.window.browser();
        if (!element) return { status: 'failed', challenged: false };
        const browser = windowSiteBrowser(element);
        let added: { attachmentKey: string; downloaded: boolean } | null = null;
        // Saved within the attempt, so the window counts a PDF only once Zotero has it.
        const result = await library.attemptHere(ref, { doi, title, signal, assertAccess }, async (input) => {
            const found = await runLibraryAttempt(browser, {
                url: input.url,
                next: input.next,
                gateway: input.gateway,
                doi: input.doi,
                targetBase: input.targetBase,
                userContextId: LIBRARY_USER_CONTEXT_ID,
                signal: input.signal,
                mayLoad: input.mayLoad,
                onStep: input.onStep,
            });
            if (found.status !== 'pdf') return found;
            input.onStep('saving', { host: found.host });
            try {
                assertAccess();
                // The DOI link, not the file's: Zotero syncs the attachment's URL, and the file's may name the library.
                const file = await storeFile(found.bytes, `https://doi.org/${doi}`, undefined, LIBRARY_ACCESS_METHOD);
                const outcome = await fetchPdfAttachment(item, [async () => file], signal, assertAccess);
                // `accessMethod` only when this download saved the file, not a PDF that arrived meanwhile.
                if (outcome.attachment) added = { attachmentKey: outcome.attachment.key, downloaded: 'accessMethod' in outcome };
            } catch (error) {
                logger(`pdfRecovery: ${ref.itemKey}'s library PDF couldn't be saved: ${error instanceof Error ? error.name : 'error'}`, 2);
            }
            return added ? found : { status: 'failed', reason: 'no_pdf', host: found.host, detail: 'not_saved' };
        });
        if (result.status === 'pdf' && added) return { status: 'added', ...(added as { attachmentKey: string; downloaded: boolean }) };
        return { status: 'failed', challenged: result.status === 'failed' && result.reason === 'needs_check' };
    } catch (error) {
        logger(`pdfRecovery: ${ref.itemKey} through the library failed: ${error instanceof Error ? error.name : 'error'}`, 2);
    }
    return { status: 'failed', challenged: false };
}

/**
 * Get one paper's PDF from `site`, the way its entry says: Zotero's resolvers,
 * which reach a site in Zotero's challenge table through its hidden browser,
 * or Beaver's site download from the paper's page, in a hidden browser or
 * in the check window (`options.window`). Without a site, Zotero's resolvers,
 * wherever they lead: the paper tried again as its import tried it.
 */
async function fetchRecoveryPdf(
    ref: PdfRecoveryJobItem,
    site: PdfRecoverySite | null,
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
        const source: PdfSource = site?.pdfLink
            ? siteBrowserSource(site, { window, pageUrl: ref.pageUrl, version: ref.version })
            // A retry the user asked for (no site): publishers Zotero lists as checking browsers are tried too.
            : zoteroResolverSource(buildPdfResolvers(item, {}), { userAsked: !site });
        const outcome = await fetchPdfAttachment(item, [source], signal, assertAccess, diagnostics);
        // `accessMethod` only when this download saved the file, not a PDF that arrived meanwhile.
        if (outcome.attachment) {
            // A resolver may have found the free copy on another host: only the site's own file opens it.
            const fromSite = !site || diagnostics.attempts().some((attempt) => attempt.outcome === 'ok' && pdfRecoverySite(attempt.host) === site);
            return { status: 'added', attachmentKey: outcome.attachment.key, downloaded: 'accessMethod' in outcome && fromSite };
        }
    } catch (error) {
        logger(`pdfRecovery: ${ref.itemKey} from ${site?.host ?? 'its resolvers'} failed: ${error}`, 2);
    }
    // Only the site's own check asks for the site's window.
    return { status: 'failed', challenged: !!site && [...diagnostics.challengedHosts()].some((host) => pdfRecoverySite(host) === site) };
}

export function createInstancePdfRecovery(): InstancePdfRecovery {
    const library = createLibraryAccess();
    return new InstancePdfRecovery({
        generation: () => Zotero.Beaver.account?.getGeneration(),
        checkUrl: (ref) => checkUrl(ref, library),
        openCheck: openCheckWindow,
        fetch: fetchRecoveryPdf,
        library,
        fetchLibrary: (ref, signal, options) => fetchLibraryPdf(library, ref, signal, options),
        publish: (snapshot) => Zotero.Beaver.runtime.publish(PDF_RECOVERY_CHANGED_EVENT, snapshot),
        now: () => Date.now(),
        delay: systemDelay,
    });
}
