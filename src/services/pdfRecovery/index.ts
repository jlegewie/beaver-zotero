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
        if (!item) return null;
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
        await Zotero.Items.loadDataTypes([item], ['itemData', 'childItems']);
        const existing = await filterPdfAttachments(item.getAttachments());
        if (existing.length > 0) return { status: 'added', attachmentKey: existing[0].key, downloaded: false };
        // The download keeps to its own budget (`downloadAttachmentFile`).
        const resolvers = buildPdfResolvers(item, {});
        const outcome = await fetchPdfAttachment(item, [zoteroResolverSource(resolvers)], signal, assertAccess, diagnostics);
        if (outcome.attachment) return { status: 'added', attachmentKey: outcome.attachment.key, downloaded: true };
    } catch (error) {
        logger(`pdfRecovery: ${ref.itemKey} from ${site.host} failed: ${error}`, 2);
    }
    const challenged = diagnostics.attempts().some((attempt) => (
        attempt.outcome === 'captcha_skipped' || attempt.outcome === 'bot_challenge'
    ));
    return { status: 'failed', challenged };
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
