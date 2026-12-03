/**
 * Background PDF discovery for items Beaver created: find a PDF for a new item
 * and report the outcome as an `attachment_resolved` event.
 *
 * Esbuild-safe: no `react/*` imports, no bare `addon`.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { filterPdfAttachments } from '../../utils/attachmentFiles';

export { filterPdfAttachments };
import { generateTaskId, scheduleBackgroundTask } from '../../utils/backgroundTasks';
import { buildPdfResolvers, type PdfFetchOptions } from '../../utils/pdfResolvers';
import { fetchPdfAttachment, zoteroResolverSource, type PdfSource } from '../pdfAttachmentFetch';
import { createPdfFetchDiagnostics, LIBRARY_ACCESS_METHOD, PdfFetchFailure, type PdfFailureOutcome } from '../pdfFetchDiagnostics';
import { itemDoi } from '../pdfRecovery/itemPage';
import type { LibraryFailure } from '../pdfRecovery/library/types';
import { siteBrowserSource, storeFile } from '../pdfRecovery/siteBrowserSource';
import { pdfRecoverySite, publisherFirst, siteCopyAmong, siteTakesOaStatus, type PdfRecoverySite } from '../pdfRecovery/sites';
import { downloadServerPdf } from '../serverPdfSource';
import { discardDownloadedFile } from '../pdfAttachmentFetch';
import { downloadPdfLink, takeResolvedPdf, type PdfLinkDownload } from './pdfLinkImport';
import type { PdfCandidate } from '@beaver/agent-core/types/agentActions/items';

/** Budget of a guarded download of a PDF link. */
const PDF_LINK_BUDGET_MS = 60_000;

/** A failed guarded download as the error shape the attempt classifier reads (`classifyRequestError`). */
function diagnosticError(download: Extract<PdfLinkDownload, { ok: false }>): Error {
    if (download.status) return Object.assign(new Error(download.message), { status: download.status });
    if (download.code === 'not_pdf') return new Error('Downloaded file was not a supported type');
    if (download.code === 'timeout') return new Error(`Download timed out: ${download.message}`);
    return new Error(download.message);
}

/**
 * The PDF of an import from a PDF link: the file downloaded while resolving
 * it (attached without a second download), else each candidate downloaded
 * under the private-network guard and size limit of `downloadPdfLink`. Never
 * Zotero's own resolvers, which check neither.
 */
function guardedPdfSource(candidates: PdfCandidate[]): PdfSource {
    return async ({ signal, assertAccess, diagnostics }) => {
        const urls = candidates.map((candidate) => candidate.url).filter((url): url is string => !!url);
        for (const url of urls) {
            const staged = takeResolvedPdf(url);
            if (staged) return staged;
        }
        for (const url of urls) {
            assertAccess();
            let host = '';
            try { host = new URL(url).hostname; } catch { /* recorded without a host */ }
            const download = await downloadPdfLink(url, PDF_LINK_BUDGET_MS);
            if (!download.ok) {
                diagnostics?.recordSourceAttempt(candidates.find((candidate) => candidate.url === url)?.access_method ?? 'web', host, diagnosticError(download));
                continue;
            }
            diagnostics?.recordSourceAttempt('web', host);
            if (signal.aborted) {
                await discardDownloadedFile(download.file);
                return null;
            }
            return download.file;
        }
        return null;
    };
}

/**
 * Beaver's site download (`siteBrowserSource`) at the recovery sites that
 * challenged the downloads tried so far and that a check recently opened
 * (`siteOpen`), for sites Zotero's own requests cannot pass: the publisher's
 * first, then a repository's copy, each from the paper's page there. Only
 * for a work a site gives away, or one whose status is unknown: a paywalled
 * one would spend the site's turns. Null when no such site has the file, so
 * the next source is tried.
 */
function openSiteBrowserSource(oaStatus: string | null | undefined, candidates: PdfCandidate[]): PdfSource {
    return async (context) => {
        const recovery = Zotero.Beaver?.pdfRecovery;
        const sites = [...new Set([...(context.diagnostics?.challengedHosts() ?? [])].map((host) => pdfRecoverySite(host)))]
            .filter((site): site is PdfRecoverySite => !!site?.pdfLink && !!recovery?.siteOpen(site)
                && (oaStatus == null || siteTakesOaStatus(site, oaStatus)));
        for (const site of publisherFirst(sites)) {
            const file = await siteBrowserSource(site, siteCopyAmong(site, candidates))(context);
            if (file) return file;
        }
        return null;
    };
}

/** The attempt-trail outcome a library failure is recorded as. */
const LIBRARY_ATTEMPT_OUTCOMES: Record<LibraryFailure, PdfFailureOutcome> = {
    needs_sign_in: 'forbidden',
    sign_in_failed: 'forbidden',
    needs_check: 'bot_challenge',
    no_pdf: 'no_pdf_found',
    library_limit: 'cancelled',
};

/**
 * The user's library (`addon.pdfRecovery.library`), when one is connected:
 * the last source, so only a paper with a DOI that no free source gave
 * reaches it, and connecting a library never makes an import slower. An
 * unattended attempt, counted toward `runId`'s limit. `onFailure` learns
 * why it gave no PDF, which the task reports as its failure reason.
 */
function librarySource(runId: string | undefined, onFailure: (reason: LibraryFailure) => void): PdfSource {
    return async ({ item, signal, assertAccess, diagnostics }) => {
        const library = Zotero.Beaver?.pdfRecovery?.library;
        if (!library?.connected()) return null;
        await item.loadDataType('itemData');
        const doi = itemDoi(item);
        if (!doi) return null;
        const result = await library.fetch({ libraryId: item.libraryID, itemKey: item.key }, { doi, attended: false, runId, signal, assertAccess });
        if (result.status === 'cancelled') return null;
        if (result.status === 'failed') {
            onFailure(result.reason);
            const failure = new PdfFetchFailure(LIBRARY_ATTEMPT_OUTCOMES[result.reason], `Library: ${result.reason}`);
            diagnostics?.recordSourceAttempt(LIBRARY_ACCESS_METHOD, result.host ?? '', failure);
            return null;
        }
        diagnostics?.recordSourceAttempt(LIBRARY_ACCESS_METHOD, result.host ?? '');
        // The DOI link, not the file's: Zotero syncs the attachment's URL, and the file's may name the library.
        return storeFile(result.bytes, `https://doi.org/${doi}`, undefined, LIBRARY_ACCESS_METHOD);
    };
}

/**
 * A check that throws once a PDF may no longer be saved into `libraryId` for
 * this account: the account changed, or the library is excluded, gone or
 * read-only.
 */
export function pdfSaveAccessCheck(libraryId: number): () => void {
    const generation = Zotero.Beaver.account?.getGeneration();
    return () => {
        const library = Zotero.Libraries.get(libraryId);
        if (generation !== Zotero.Beaver.account?.getGeneration()) throw new Error('Account changed');
        if (!Zotero.Beaver.libraryScopeInitialized || !Zotero.Beaver.searchableLibraryIds?.includes(libraryId)
            || !library || !library.editable || library.filesEditable === false) {
            throw new Error('Library is excluded or unavailable');
        }
    };
}

/** Schedule PDF discovery outside the mutation queue and coordinate only its attachment save. */
export function schedulePdfFetchTask(
    libraryId: number,
    itemKey: string,
    options: PdfFetchOptions
): void {
    const taskId = generateTaskId('pdf_fetch', libraryId, itemKey);
    const generation = Zotero.Beaver.account?.getGeneration();
    const assertAccess = pdfSaveAccessCheck(libraryId);

    scheduleBackgroundTask(
        taskId,
        'pdf_fetch',
        async (signal: AbortSignal) => {
            const startedAt = Date.now();
            let item: Zotero.Item | null = null;
            let attachedPdf: Zotero.Item | null = null;
            let accessMethod: string | undefined;
            // Set when the attachment came from the fetch rather than from the
            // re-check below, which is the only case where `accessMethod`
            // describes the file we ended up with.
            let attachedByFetch = false;
            const diagnostics = createPdfFetchDiagnostics();
            // Undefined until resolvers are built, so an earlier failure is not `no_sources`.
            let resolverCount: number | undefined;
            // Why the library, the last source, gave no PDF: the task's reason when it ran.
            let libraryFailure: LibraryFailure | undefined;
            let threw = false;

            try {
                assertAccess();
                const fetched = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, itemKey);
                if (!fetched) {
                    throw new Error(`Item not found: ${libraryId}-${itemKey}`);
                }
                item = fetched;

                // Check if cancelled or PDF was attached in the meantime
                if (signal.aborted) return;
                const attachmentIds = await item.getAttachments();
                const pdfAttachments = await filterPdfAttachments(attachmentIds);
                if (pdfAttachments.length > 0) {
                    logger(`schedulePdfFetchTask: Item already has PDF, skipping`, 2);
                    // Capture for the finally so we emit `available`. The PDF
                    // may have been attached out-of-band (e.g. translator) and
                    // the backend may still have us marked `pending`.
                    attachedPdf = pdfAttachments[0];
                    return;
                }

                const candidates = options.pdfCandidates ?? [];
                const resolvers = options.guardedOnly ? [] : buildPdfResolvers(item, options);
                resolverCount = options.guardedOnly ? candidates.filter((candidate) => candidate.url).length : resolvers.length;
                if (resolverCount === 0) {
                    logger(`schedulePdfFetchTask: No resolvers for ${itemKey}`, 2);
                    return;
                }

                logger(`schedulePdfFetchTask: Trying ${resolverCount} sources for ${itemKey}`, 2);
                // Where to look, in order; the first source with a file wins.
                // The user's own download comes first; the backend's cached
                // open-access copy is the fallback for when it fails, except
                // for a work OpenAlex rated paywalled when the proposal was
                // made: such works have not had a cached copy.
                // A PDF-link import never reaches Zotero's own resolvers. A
                // site that turned Zotero away is tried once more through
                // Beaver's site download while a check has it open.
                const sources: PdfSource[] = options.guardedOnly
                    ? [guardedPdfSource(candidates)]
                    : [zoteroResolverSource(resolvers), openSiteBrowserSource(options.oaStatus, candidates)];
                if (options.oaStatus !== 'closed') sources.push(downloadServerPdf);
                if (options.libraryAccess && !options.guardedOnly) {
                    sources.push(librarySource(options.runId, (reason) => { libraryFailure = reason; }));
                }
                const outcome = await fetchPdfAttachment(item, sources, signal, assertAccess, diagnostics);
                if (outcome.attachment) {
                    attachedPdf = outcome.attachment;
                    accessMethod = outcome.accessMethod;
                    attachedByFetch = !!accessMethod;
                    logger(`schedulePdfFetchTask: Attached PDF via ${accessMethod ?? 'existing'}`, 2);
                }

                if (signal.aborted) return;


            } catch (e: any) {
                // Early failure path (e.g. item lookup threw). attachedPdf
                // stays null so finally emits `failed`.
                threw = true;
                logger(
                    `schedulePdfFetchTask: ${itemKey} task body threw: ${e?.message || e}`,
                    1,
                );
            } finally {
                // Always emit the attachment_resolved ws event
                if (!signal.aborted && generation === Zotero.Beaver.account?.getGeneration()
                    && Zotero.Beaver.searchableLibraryIds?.includes(libraryId)) {
                    // If we don't yet have a PDF, re-check attachments: a
                    // translator can save one out of band.
                    if (!attachedPdf && item) {
                        try {
                            const currentAttachmentIds = await item.getAttachments();
                            const currentPdfs = await filterPdfAttachments(currentAttachmentIds);
                            if (currentPdfs.length > 0) {
                                attachedPdf = currentPdfs[0];
                                logger(
                                    `schedulePdfFetchTask: Re-check found PDF for ${itemKey} (key=${attachedPdf.key})`,
                                    2,
                                );
                            }
                        } catch (e: any) {
                            logger(
                                `schedulePdfFetchTask: Re-check getAttachments failed for ${itemKey}: ${e?.message || e}`,
                                2,
                            );
                        }
                    }

                    if (!signal.aborted && generation === Zotero.Beaver.account?.getGeneration()
                        && Zotero.Beaver.searchableLibraryIds?.includes(libraryId)) {
                        const attempts = diagnostics.attempts();
                        // For the PDF recovery card, before the thread reloads with `blocked_host`:
                        // the first challenged site that may recover this work, publishers first,
                        // else the first one.
                        const challenged = attachedPdf ? []
                            : publisherFirst([...diagnostics.challengedHosts()].flatMap((host) => pdfRecoverySite(host) ?? []));
                        const blocked = (challenged.find((site) => siteTakesOaStatus(site, options.oaStatus)) ?? challenged[0])?.host;
                        if (blocked) Zotero.Beaver.pdfRecovery?.noteBlocked(libraryId, itemKey, blocked);
                        options.onAttachmentResolved?.({
                            threadId: options.threadId,
                            actionId: options.actionId,
                            libraryId,
                            zoteroKey: itemKey,
                            attachmentStatus: attachedPdf ? 'available' : 'failed',
                            attachmentKey: attachedPdf ? `${libraryId}-${attachedPdf.key}` : undefined,
                            accessMethod: attachedByFetch ? accessMethod : undefined,
                            elapsedMs: Date.now() - startedAt,
                            failureReason: attachedPdf
                                ? undefined
                                : libraryFailure ?? diagnostics.failureReason({ resolverCount, threw }),
                            attempts: attempts.length ? attempts : undefined,
                            blockedHost: blocked,
                        });
                    }
                }
            }
        },
        {
            itemKey,
            libraryId,
            progressMessage: 'Finding PDF...',
        }
    );
}
