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
import { importPdfHistory, type PdfFetchHistory } from '../pdfFetchHistory';
import { filterDocumentAttachments } from '../../utils/attachmentFiles';
import { pdfSaveAccessCheck } from '../itemImport/pdfFetch';
import { openCheckWindow, type CheckWindow, type PageWindow } from './checkWindow';
import { getCardPdfs } from './cardSelection';
import { findMissing, sourceProblem } from './selectionJob';
import { itemDoi, itemPageUrl } from './itemPage';
import { LIBRARY_USER_CONTEXT_ID, type LibraryAccess } from './library/access';
import { runLibraryAttempt } from './library/attempt';
import { createLibraryAccess } from './library/zotero';
import { siteBrowserSource, storeFile, windowSiteBrowser } from './siteBrowserSource';
import {
    InstancePdfRecovery,
    PDF_RECOVERY_CHANGED_EVENT,
    type PageCheck,
    type PdfRecoveryFetchResult,
    type PdfRecoveryItemRef,
    type PdfRecoveryJobItem,
} from './service';
import { pdfRecoverySite, type PdfRecoverySite } from './sites';

/**
 * The page the user passes the check on: the paper's page on the site, else
 * its DOI link or URL. For library jobs this only checks that the item still
 * has a page. The attempt itself resolves the library link and records why
 * a publisher couldn't be reached.
 */
async function checkUrl(ref: PdfRecoveryJobItem, pending?: PdfFetchHistory): Promise<PageCheck> {
    const assertAccess = pdfSaveAccessCheck(ref.libraryId);
    try {
        assertAccess();
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.itemKey);
        if (!item || item.deleted) return null;
        await item.loadDataType('childItems');
        const [existing] = await filterDocumentAttachments(item.getAttachments());
        if (existing) {
            assertAccess();
            pending?.alreadyAttached();
            return { attachmentKey: existing.key };
        }
        if (!ref.pageUrl) await item.loadDataType('itemData');
        assertAccess();
        return ref.pageUrl || itemPageUrl(item) || { reason: 'no_page' };
    } catch {
        try { assertAccess(); } catch { return null; }
        return { reason: 'lookup_failed' };
    }
}

/**
 * Get one paper's PDF through the library, in the library's window
 * (`options.window`): the user asked for it, from the card.
 */
async function fetchLibraryPdf(
    history: PdfFetchHistory,
    library: LibraryAccess,
    ref: PdfRecoveryItemRef,
    signal: AbortSignal,
    options: { window: PageWindow; assertCurrent?: () => void },
): Promise<PdfRecoveryFetchResult> {
    const access = pdfSaveAccessCheck(ref.libraryId);
    let added: { attachmentKey: string; downloaded: boolean } | null = null;
    const assertAccess = () => {
        access();
        // The library checks access again after a successful save.
        if (!added) options.assertCurrent?.();
    };
    try {
        try {
            assertAccess();
        } catch {
            return { status: 'unavailable' };
        }
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.libraryId, ref.itemKey);
        if (!item || item.deleted) return { status: 'unavailable' };
        await Zotero.Items.loadDataTypes([item], ['itemData', 'creators', 'childItems']);
        const existing = await filterDocumentAttachments(item.getAttachments());
        if (existing.length > 0) {
            history.alreadyAttached();
            return { status: 'added', attachmentKey: existing[0].key, downloaded: false };
        }
        const doi = itemDoi(item);
        if (!doi || !library.connected()) return { status: 'failed', challenged: false };
        const title = String(item.getField('title') || '') || null;
        const element = await options.window.browser();
        if (!element) return { status: 'failed', challenged: false, reason: 'browser_unavailable' };
        const browser = windowSiteBrowser(element);
        // Saved within the attempt, so the window counts a PDF only once Zotero has it.
        const attempt = history.library(library);
        let received = false;
        const result = await library.attemptHere(ref, { doi, title, signal, assertAccess, ...attempt.hooks }, async (input) => {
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
            // Record the bytes before the save. The user may close the window during it.
            received = true;
            attempt.record(found);
            input.onStep('saving', { host: found.host });
            try {
                assertAccess();
                // The DOI link, not the file's: Zotero syncs the attachment's URL, and the file's may name the library.
                const file = await storeFile(found.bytes, `https://doi.org/${doi}`, undefined, LIBRARY_ACCESS_METHOD);
                const outcome = await fetchPdfAttachment(item, [async () => file], signal, assertAccess);
                // `accessMethod` only when this download saved the file, not a PDF that arrived meanwhile.
                if (outcome.attachment) added = { attachmentKey: outcome.attachment.key, downloaded: 'accessMethod' in outcome };
            } catch {
                logger('pdfRecovery: PDF save failed', 2);
            }
            return added ? found : { status: 'failed', reason: 'no_pdf', host: found.host, detail: 'not_saved' };
        });
        const saved = added as { attachmentKey: string; downloaded: boolean } | null;
        if (saved) {
            history.resolved(saved.attachmentKey, saved.downloaded, LIBRARY_ACCESS_METHOD);
            return { status: 'added', ...saved };
        }
        if (!received) attempt.record(result);
        return { status: 'failed', challenged: result.status === 'failed' && result.reason === 'needs_check',
            detail: result.status === 'failed' ? result.detail : undefined,
            reason: received ? 'not_saved' : result.status === 'failed' ? result.reason : result.status };
    } catch {
        logger('pdfRecovery: PDF fetch failed', 2);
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
    history: PdfFetchHistory,
    ref: PdfRecoveryJobItem,
    site: PdfRecoverySite | null,
    signal: AbortSignal,
    options: { window?: CheckWindow } = {},
): Promise<PdfRecoveryFetchResult> {
    const assertAccess = pdfSaveAccessCheck(ref.libraryId);
    const diagnostics = createPdfFetchDiagnostics();
    let saving = false;
    let threw = false;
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
        const existing = await filterDocumentAttachments(item.getAttachments());
        if (existing.length > 0) {
            history.alreadyAttached();
            return { status: 'added', attachmentKey: existing[0].key, downloaded: false };
        }
        // The window's download goes in the window or not at all.
        const window = options.window ? await options.window.browser() : undefined;
        if (options.window && !window) return { status: 'failed', challenged: false, reason: 'browser_unavailable' };
        // Zotero's download keeps to its own budget (`downloadAttachmentFile`).
        const source: PdfSource = site?.pdfLink
            ? siteBrowserSource(site, { window, pageUrl: ref.pageUrl, version: ref.version })
            // A retry the user asked for (no site): publishers Zotero lists as checking browsers are tried too.
            : zoteroResolverSource(buildPdfResolvers(item, {}), { userAsked: !site });
        let outcome;
        try {
            outcome = await fetchPdfAttachment(item, [async context => {
                const file = await source(context);
                saving = !!file;
                return file;
            }], signal, assertAccess, diagnostics);
        } finally {
            history.sources(diagnostics, !outcome);
        }
        // `accessMethod` only when this download saved the file, not a PDF that arrived meanwhile.
        if (outcome.attachment) {
            history.attachment(outcome.attachment, 'accessMethod' in outcome, outcome.accessMethod);
            // A resolver may have found the free copy on another host: only the site's own file opens it.
            const fromSite = !site || diagnostics.attempts().some((attempt) => attempt.outcome === 'ok' && pdfRecoverySite(attempt.host) === site);
            return { status: 'added', attachmentKey: outcome.attachment.key, created: 'accessMethod' in outcome, downloaded: 'accessMethod' in outcome && fromSite };
        }
    } catch (error) {
        threw = true;
        logger('pdfRecovery: PDF fetch failed', 2);
    }
    // Only the site's own check asks for the site's window.
    const challenged = !!site && [...diagnostics.challengedHosts()].some(host => pdfRecoverySite(host) === site);
    const failure = diagnostics.failureReason({ threw });
    if (signal.aborted) return { status: 'unavailable' };
    const reason = saving ? 'not_saved' : challenged ? 'needs_check'
        : threw || sourceProblem(failure) ? failure : 'no_pdf';
    return { status: 'failed', challenged, reason };
}

export function createInstancePdfRecovery(): InstancePdfRecovery {
    const library = createLibraryAccess();
    // The same job entry survives site fallbacks. Retrying a paper creates a new entry.
    const fetches = new WeakMap<PdfRecoveryJobItem, PdfFetchHistory>();
    const history = (ref: PdfRecoveryJobItem) => {
        let fetch = fetches.get(ref);
        if (!fetch) {
            fetch = importPdfHistory(ref, 'manual', Zotero.Beaver.account?.getGeneration(), ref.actionId);
            fetches.set(ref, fetch);
        }
        return fetch;
    };
    return new InstancePdfRecovery({
        getPdfs: (key, items, recovery) => getCardPdfs(key, items, recovery, library),
        closeSelection: () => library.selection?.close(),
        findMissing: (scope, recovery) => findMissing(scope, recovery, library,
            (history, paper, signal, window, assertCurrent) =>
                fetchLibraryPdf(history, library, paper, signal, { window, assertCurrent })),
        generation: () => Zotero.Beaver.account?.getGeneration(),
        checkUrl: ref => checkUrl(ref, fetches.get(ref)),
        beginCheck: ref => history(ref).beginCheck(),
        libraryLimited: ref => history(ref).library(library).record({ status: 'failed', reason: 'library_limit', host: null }),
        openCheck: openCheckWindow,
        fetch: (ref, site, signal, options) => fetchRecoveryPdf(history(ref), ref, site, signal, options),
        finishFetch(ref, cancelled) {
            fetches.get(ref)?.finish(cancelled);
            fetches.delete(ref);
        },
        library,
        fetchLibrary: (ref, signal, options) => fetchLibraryPdf(history(ref), library, ref, signal, options),
        publish: (snapshot) => Zotero.Beaver.runtime.publish(PDF_RECOVERY_CHANGED_EVENT, snapshot),
        now: () => Date.now(),
        delay: systemDelay,
    });
}
