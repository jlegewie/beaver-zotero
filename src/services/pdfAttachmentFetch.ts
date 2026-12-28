import { logger } from '@beaver/agent-core/platform/logger';
import { admitChallengeUrl, noteRefusedRequest } from '../utils/pdfChallengeUrls';
import { getSystemTimers } from '../utils/systemTimers';
import { filterDocumentAttachments } from '../utils/attachmentFiles';
import { coordinateLibraryMutation } from './libraryMutations';
import { PDF_FETCH_CANCELLED_MESSAGE, type PdfFetchDiagnostics } from './pdfFetchDiagnostics';

const PDF_FETCH_BUDGET_MS = 60_000;

const FRONTIERS_ARTICLE = /^https:\/\/www\.frontiersin\.org\/(?:journals\/[\w-]+\/)?articles\/10\.3389\/[\w.-]+\/full(?:[?#]|$)/i;

function hasAlternativeAfterDoi(resolvers: Record<string, unknown>[], page: string): boolean {
    const doi = resolvers.findIndex(entry => entry.accessMethod === 'doi');
    return doi >= 0 && resolvers.slice(doi + 1).some(entry => entry.pageURL !== page || entry.url);
}

/** A file downloaded into a private temporary storage directory, not yet attached. */
export interface DownloadedFile {
    /** Temporary storage directory; saving moves it into the attachment's storage. */
    directory: string;
    path: string;
    /** The URL the file came from. */
    url: string;
    mimeType: string;
    /** The resolver entry that won (`articleVersion`, ...). */
    props?: Record<string, any>;
    /** A title the resolver supplied (translator walks). */
    title?: string;
    /** Access method of the resolver that won. */
    accessMethod?: string;
}

/** Remove a private temporary directory, logging rather than throwing on failure. */
export async function removeDirectory(directory: string | undefined): Promise<void> {
    if (!directory) return;
    try {
        await IOUtils.remove(directory, { recursive: true, ignoreAbsent: true });
    } catch (error) {
        logger(`PDF temporary storage cleanup failed: ${String(error)}`, 2);
    }
}

/**
 * Download the first available file among `resolvers` into a private
 * temporary directory, without holding the library queue.
 *
 * Downloads go through `downloadFirstAvailableFile` with
 * `shouldDisplayCaptcha: false`, and CAPTCHA challenge URLs are refused
 * unless a download recently got through to that site (`admitChallengeUrl`),
 * so no window ever opens. A download the user asked for (`userAsked`) is not
 * held back by that gate: it still opens no window, and a check it meets fails it. The download is bounded by a budget and by `signal`; an
 * abandoned download finishes only into its private directory, which is
 * removed once it settles. Returns null when no resolver produced a file. The
 * caller owns the returned directory: pass it to
 * {@link saveDownloadedAttachment} or {@link discardDownloadedFile}.
 *
 * The caller owns `diagnostics`, so what was tried survives a throw.
 */
export async function downloadAttachmentFile(
    resolvers: Record<string, unknown>[],
    signal: AbortSignal,
    assertAccess: () => void,
    diagnostics?: PdfFetchDiagnostics,
    { userAsked = false }: { userAsked?: boolean } = {},
): Promise<DownloadedFile | null> {
    const attachments = Zotero.Attachments as any;
    let directory: string | undefined;
    let abandoned = false;
    let accessMethod: string | undefined;
    let keep = false;
    // A download waits for a site's turn once, not on each of its redirects.
    const pacedHosts = new Set<string>();
    /** The URL of the request in flight: the host an error without a response belongs to. */
    let requestedUrl = '';
    let pageTimeout: unknown;
    const assertCurrent = () => {
        if (signal.aborted || abandoned) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
        assertAccess();
    };
    const cleanup = () => removeDirectory(directory);
    const timers = getSystemTimers();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel!: () => void;
    const stopped = new Promise<never>((_, reject) => {
        cancel = () => {
            abandoned = true;
            diagnostics?.stop();
            reject(new Error(PDF_FETCH_CANCELLED_MESSAGE));
        };
        timer = timers.setTimeout(() => {
            diagnostics?.markTimeout();
            cancel();
        }, PDF_FETCH_BUDGET_MS);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
    });
    // A rejection after the download already settled has no listener.
    stopped.catch(() => {});
    const download = (async () => {
        assertCurrent();
        directory = (await attachments.createTemporaryStorageDirectory()).path;
        assertCurrent();
        const path = PathUtils.join(directory!, 'file.tmp');
        const result = await attachments.downloadFirstAvailableFile(resolvers, path, {
            enforceFileType: true,
            shouldDisplayCaptcha: false,
            onBeforeRequest: async (url: string, noDelay?: boolean) => {
                // After a page timeout Zotero can replay the previous redirect. Don't
                // spend the rest of the budget on the identical Frontiers page.
                // The item's URL can also repeat that page. File requests omit noDelay.
                if (pageTimeout && url === requestedUrl && (noDelay || (accessMethod === 'url' && noDelay === false))) {
                    throw pageTimeout;
                }
                pageTimeout = undefined;
                requestedUrl = url;
                // Record first so a refused URL still shows up as an attempt.
                diagnostics?.onBeforeRequest(url);
                assertCurrent();
                if (!userAsked) await admitChallengeUrl(url, pacedHosts);
                assertCurrent();
            },
            onAccessMethodStart: (method: string) => {
                if (method !== 'url') pageTimeout = undefined;
                accessMethod = method;
                diagnostics?.onAccessMethodStart(method);
            },
            onRequestError: (error: unknown) => {
                if (pageTimeout && error === pageTimeout) return false;
                const Timeout = (Zotero.HTTP as any)?.TimeoutException;
                if (accessMethod === 'doi' && typeof Timeout === 'function' && error instanceof Timeout
                    && FRONTIERS_ARTICLE.test(requestedUrl) && hasAlternativeAfterDoi(resolvers, requestedUrl)) {
                    pageTimeout = error;
                }
                noteRefusedRequest(error, requestedUrl);
                return diagnostics?.onRequestError(error) ?? false;
            },
        });
        return { result, path };
    })();
    try {
        const { result, path } = await Promise.race([download, stopped]);
        timers.clearTimeout(timer);
        assertCurrent();
        if (!result?.url) return null;
        diagnostics?.markSucceeded(result.url);
        const mimeType = result.mimeType || await Zotero.MIME.getMIMETypeFromFile(path);
        if (!attachments.FIND_AVAILABLE_FILE_TYPES.includes(mimeType)) {
            diagnostics?.markUnsupportedType();
            throw new Error(`Resolved file is unsupported type ${mimeType}`);
        }
        keep = true;
        return {
            directory: directory!,
            path,
            url: result.url,
            mimeType,
            props: result.props,
            title: result.title,
            accessMethod,
        };
    } finally {
        timers.clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        if (abandoned) {
            // Zotero's downloader has no abort handle. It can finish only into
            // this private directory; remove it after the writer has settled.
            void download.then(cleanup, cleanup);
        } else if (!keep) {
            await cleanup();
        }
    }
}

/** Remove a downloaded file that will not be attached. */
export async function discardDownloadedFile(file: DownloadedFile | null | undefined): Promise<void> {
    await removeDirectory(file?.directory);
}

export interface SaveDownloadedAttachmentOptions {
    /** Attachment title; also feeds the user's filename template. */
    title: string;
    signal: AbortSignal;
    /** Throws when the save must not happen (cancelled, access revoked). */
    assertCurrent: () => void;
    /** Keep a PDF or EPUB that was attached while the download ran. */
    skipIfDocumentExists?: boolean;
}

/**
 * Save a downloaded file as a child attachment of `item`, keeping its source
 * URL and title. The file is named from the user's Zotero filename template,
 * as Zotero's own "Find Available PDF" names it. Only attachment admission
 * and the save are serialized on the library queue. The temporary directory
 * is always consumed.
 */
export async function saveDownloadedAttachment(
    item: Zotero.Item,
    file: DownloadedFile,
    options: SaveDownloadedAttachmentOptions,
): Promise<{ attachment: Zotero.Item; created: boolean }> {
    const attachments = Zotero.Attachments as any;
    try {
        const baseName = attachments.getFileBaseNameFromItem(item, { attachmentTitle: options.title });
        const extension = Zotero.MIME.getPrimaryExtension(file.mimeType, '') || 'dat';
        const filename = await Zotero.File.rename(file.path, `${baseName}.${extension}`);
        options.assertCurrent();
        return await coordinateLibraryMutation(async () => {
            options.assertCurrent();
            const current = await Zotero.Items.getByLibraryAndKeyAsync(item.libraryID, item.key);
            if (!current || current.deleted) throw new Error('Attachment parent item is unavailable');
            if (options.skipIfDocumentExists) {
                await Zotero.Items.loadDataTypes([current], ['childItems']);
                const [existing] = await filterDocumentAttachments(current.getAttachments());
                options.assertCurrent();
                if (existing) return { attachment: existing, created: false };
            }
            const attachment = await attachments.createURLAttachmentFromTemporaryStorageDirectory({
                directory: file.directory, libraryID: current.libraryID, parentItemID: current.id,
                filename, title: options.title, url: file.url, contentType: file.mimeType,
            });
            return { attachment, created: true };
        }, { signal: options.signal, assertCurrent: options.assertCurrent });
    } finally {
        await removeDirectory(file.directory);
    }
}

/** What a PDF source gets to look for `item`'s file. */
export interface PdfSourceContext {
    item: Zotero.Item;
    signal: AbortSignal;
    /** Throws when the library may no longer be read or written. */
    assertAccess: () => void;
    diagnostics?: PdfFetchDiagnostics;
}

/**
 * One place to get a PDF from. Resolves to a downloaded file the caller owns,
 * or null when the source has none.
 */
export type PdfSource = (context: PdfSourceContext) => Promise<DownloadedFile | null>;

/** Zotero's resolver cascade over `resolvers`, as a PDF source. */
export function zoteroResolverSource(resolvers: Record<string, unknown>[], options?: { userAsked?: boolean }): PdfSource {
    return ({ signal, assertAccess, diagnostics }) => downloadAttachmentFile(resolvers, signal, assertAccess, diagnostics, options);
}

/**
 * Find a PDF for `item` from `sources`, in order, and attach the first file
 * found, unless a PDF was attached meanwhile. Download without holding the
 * library queue; only attachment admission and saving are serialized.
 *
 * A source that fails (a timed-out or unusable download) leaves the next one
 * to try; the first such failure is rethrown when no source found a file. A
 * cancelled task or revoked access ends the fetch.
 *
 * The caller owns `diagnostics`, so what was tried survives a throw.
 */
export async function fetchPdfAttachment(
    item: Zotero.Item,
    sources: PdfSource[],
    signal: AbortSignal,
    assertAccess: () => void,
    diagnostics?: PdfFetchDiagnostics,
): Promise<{ attachment: Zotero.Item | null; accessMethod?: string }> {
    let file: DownloadedFile | null = null;
    let failure: unknown;
    for (const source of sources) {
        try {
            file = await source({ item, signal, assertAccess, diagnostics });
        } catch (error) {
            if (signal.aborted) throw error;
            assertAccess();
            failure ??= error;
        }
        if (file) break;
    }
    if (!file) {
        if (failure !== undefined) throw failure;
        return { attachment: null };
    }
    const version = file.props?.articleVersion;
    const title = file.title || Zotero.getString(`attachment.${
        version === 'accepted' || version === 'acceptedVersion' ? 'acceptedVersion'
            : version === 'submitted' || version === 'submittedVersion' ? 'submittedVersion' : 'fullText'
    }`);
    const assertCurrent = () => {
        if (signal.aborted) throw new Error(PDF_FETCH_CANCELLED_MESSAGE);
        assertAccess();
    };
    const saved = await saveDownloadedAttachment(item, file, { title, signal, assertCurrent, skipIfDocumentExists: true });
    return saved.created ? { attachment: saved.attachment, accessMethod: file.accessMethod } : { attachment: saved.attachment };
}
