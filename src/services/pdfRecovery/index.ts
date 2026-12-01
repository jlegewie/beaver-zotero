/**
 * `addon.pdfRecovery`: the PDF recovery service wired to Zotero. Plugin realm
 * only; renderers reach it through `Zotero.Beaver.pdfRecovery` and its
 * runtime notifications.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { buildPdfResolvers } from '../../utils/pdfResolvers';
import { systemDelay } from '../../utils/systemTimers';
import { fetchPdfAttachment, zoteroResolverSource } from '../pdfAttachmentFetch';
import { createPdfFetchDiagnostics } from '../pdfFetchDiagnostics';
import { filterPdfAttachments } from '../../utils/attachmentFiles';
import { pdfSaveAccessCheck } from '../itemImport/pdfFetch';
import { openCheckWindow } from './checkWindow';
import { itemPageUrl } from './itemPage';
import {
    InstancePdfRecovery,
    PDF_RECOVERY_CHANGED_EVENT,
    type PdfRecoveryFetchResult,
    type PdfRecoveryItemRef,
} from './service';
import type { PdfRecoverySite } from './sites';

/** The page the user passes the check on; null once the item's library is out of scope. */
async function checkUrl(ref: PdfRecoveryItemRef): Promise<string | null> {
    const assertAccess = pdfSaveAccessCheck(ref.libraryId);
    try {
        assertAccess();
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.itemKey);
        if (!item || item.deleted) return null;
        await item.loadDataType('itemData');
        assertAccess();
        return itemPageUrl(item);
    } catch {
        return null;
    }
}

/** Get one paper's PDF through Zotero's resolvers, which reach the site through its hidden browser. */
async function fetchRecoveryPdf(
    ref: PdfRecoveryItemRef,
    site: PdfRecoverySite,
    signal: AbortSignal,
    options: { turnTaken?: boolean } = {},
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
        // The download keeps to its own budget (`downloadAttachmentFile`).
        const resolvers = buildPdfResolvers(item, {});
        const source = zoteroResolverSource(resolvers, { pacedHosts: options.turnTaken ? [site.host] : [] });
        const outcome = await fetchPdfAttachment(item, [source], signal, assertAccess, diagnostics);
        // `accessMethod` only when this download saved the file, not a PDF that arrived meanwhile.
        if (outcome.attachment) return { status: 'added', attachmentKey: outcome.attachment.key, downloaded: 'accessMethod' in outcome };
    } catch (error) {
        logger(`pdfRecovery: ${ref.itemKey} from ${site.host} failed: ${error}`, 2);
    }
    // Only the site's own check asks for the site's window.
    return { status: 'failed', challenged: diagnostics.challengedHosts().has(site.host) };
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
