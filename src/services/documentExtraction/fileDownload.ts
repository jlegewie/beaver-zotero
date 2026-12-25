/**
 * Files that are not on this computer: why, and fetching them for an agent read.
 *
 * Remote PDFs, text and images are read into memory without touching Zotero's
 * storage. EPUB and snapshot extraction needs a file on disk, and a file Zotero
 * has not marked as being in remote storage can only be fetched the way Zotero
 * fetches it when the user opens it. Both use `Zotero.Sync.Runner.downloadFile`,
 * which saves the file into Zotero's storage folder (unpacking a zipped snapshot
 * with its resources) and updates the attachment's sync state.
 *
 * Downloads happen only for reads, never for listings, and only with the user's
 * consent twice over: Beaver's "Access Remote Files" preference and Zotero's own
 * file syncing for the attachment's library, which is the gate Zotero applies
 * before downloading a file the user opens.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { WSFileDownloadReport } from '@beaver/agent-core/protocol/agentProtocol';
import { FileStatusCode, type FileStatusCodeValue } from '@beaver/agent-core/types/zotero';
import { getPref } from '../../utils/prefs';
import { isLibraryInScope } from '../libraryScope';
import { getStorageModeForLibrary, isAttachmentAvailableRemotely } from '../../utils/webAPI';
import {
    isRemoteAccessAvailable,
    markRemoteFileMissing,
    remoteFileMissingMessage,
    wasRemoteFileRecentlyMissing,
} from './attachmentSource';

/** Per-run cap on downloads in progress, completed or of uncertain outcome. */
export const MAX_FILE_DOWNLOADS_PER_RUN = 10;
/**
 * How long a read waits for its download. The backend gives a document read
 * about 35 seconds and stops asking for a document once a read of it times
 * out, so the download must answer well inside that and leave room to extract.
 * A download still running when the wait ends keeps going; the next read of
 * the file waits for the same download.
 */
const DOWNLOAD_WAIT_MS = 15_000;
const MAX_TRACKED_RUNS = 50;

export interface MissingFileStatus {
    status_code: FileStatusCodeValue;
    status_reason: string;
}

/** Whether a run's downloads are capped, and how long a read waits for one. */
export interface FileDownloadBounds {
    /** The run's downloads do not count against the per-run cap. */
    uncapped: boolean;
    waitMs: number;
}

/** Lets a read download a missing file. */
export interface FileDownloadOptions extends Partial<FileDownloadBounds> {
    /** The run the read belongs to; the per-run download cap counts by it. */
    runId: string;
    /** The read's deadline. */
    signal?: AbortSignal;
    /** Aborted when the user stops the run. */
    runStopped?: AbortSignal;
}

type DownloadOutcome = WSFileDownloadReport['outcome'];

function isLinkedFile(item: Zotero.Item): boolean {
    return item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_FILE;
}

/**
 * Whether Zotero syncs this library's attachment files. It is false for every
 * library until the user has set up Zotero sync.
 */
export function isFileSyncEnabledForLibrary(libraryID: number): boolean {
    try {
        return !!Zotero.Sync.Storage.Local.getEnabledForLibrary(libraryID);
    } catch {
        return false;
    }
}

/** Whether Beaver may download this attachment's file into Zotero's storage. */
export function canDownloadFileOnDemand(item: Zotero.Item): boolean {
    return item.isStoredFileAttachment()
        && !!getPref('accessRemoteFiles')
        && isFileSyncEnabledForLibrary(item.libraryID);
}

const FILE_LABELS: Record<string, string> = { pdf: 'PDF', epub: 'EPUB', snapshot: 'snapshot', text: 'text', image: 'image' };

/** How messages name a file of this content kind ("the PDF file"). */
export function fileLabelForKind(contentKind: string | null | undefined): string {
    return (contentKind && FILE_LABELS[contentKind]) || 'attachment';
}

/**
 * Whether a read of this attachment would download its missing file: Beaver
 * may, and remote storage has not just answered that it has no copy. Listings
 * report such a file as readable without downloading anything.
 */
export function willDownloadOnRead(item: Zotero.Item): boolean {
    return canDownloadFileOnDemand(item) && !wasRemoteFileRecentlyMissing(item);
}

/** Content kinds whose extraction reads a file on disk rather than bytes in memory. */
export function readNeedsLocalFile(contentKind: string | null | undefined): boolean {
    return contentKind === 'epub' || contentKind === 'snapshot';
}

/**
 * Whether a read can still get at an attachment whose file is not on this
 * computer: from remote storage in memory, or by downloading it first (the
 * split `prepareFileForRead` makes), unless remote storage just answered that
 * it has no copy.
 */
export function canReadMissingFile(item: Zotero.Item, contentKind: string | null | undefined): boolean {
    if (wasRemoteFileRecentlyMissing(item)) return false;
    return (isRemoteAccessAvailable(item) && !readNeedsLocalFile(contentKind)) || canDownloadFileOnDemand(item);
}

/**
 * Why an attachment's file is not on this computer, with the fix the user can
 * make. Only for files Beaver cannot read from remote storage as they are.
 */
export function missingFileStatus(item: Zotero.Item): MissingFileStatus {
    if (isLinkedFile(item)) {
        return {
            status_code: FileStatusCode.LinkedFileMissing,
            status_reason: 'The linked file is not at its saved location on this computer. It may have been moved or renamed, or linked on another computer; the user can relink it in Zotero.',
        };
    }
    if (!item.isStoredFileAttachment() || !Zotero.Users.getCurrentUserID()) {
        return {
            status_code: FileStatusCode.FileNotLocal,
            status_reason: 'The file is missing from Zotero\'s storage folder on this computer.',
        };
    }
    const flagged = isAttachmentAvailableRemotely(item);
    if (flagged && !getPref('accessRemoteFiles')) {
        return {
            status_code: FileStatusCode.FileNotLocalRemote,
            status_reason: 'The file is in remote storage but not on this computer, and Access Remote Files is turned off in Beaver settings. The user can turn it on, or open the file in Zotero to download it.',
        };
    }
    if (!isFileSyncEnabledForLibrary(item.libraryID)) {
        return item.library.isGroup
            ? {
                status_code: FileStatusCode.GroupFileSyncDisabled,
                status_reason: 'The file is not on this computer, and file syncing for group libraries is turned off in Zotero\'s sync settings. The user can turn it on to download group files.',
            }
            : {
                status_code: FileStatusCode.FileSyncDisabled,
                status_reason: 'The file is not on this computer, and file syncing for My Library is turned off in Zotero\'s sync settings. The user can turn it on, or copy the file from the computer that has it.',
            };
    }
    if (wasRemoteFileRecentlyMissing(item)) {
        return {
            status_code: FileStatusCode.FileNotOnServer,
            status_reason: 'The file is not on this computer, and remote storage has no copy of it. It may never have been uploaded; the user can sync it from the computer where it was added.',
        };
    }
    if (!flagged) {
        return {
            status_code: FileStatusCode.FileNotOnServer,
            status_reason: 'The file is not on this computer, and Zotero has no record of a copy in remote storage. It may never have been uploaded; the user can sync it from the computer where it was added, or open it in Zotero to download it.',
        };
    }
    return {
        status_code: FileStatusCode.FileNotLocal,
        status_reason: 'The file is not on this computer.',
    };
}

// A late refund belongs to the original counter even if the run has been evicted.
interface DownloadCounter {
    used: number;
}

const downloadsByRun = new Map<string, DownloadCounter>();
const inflightDownloads = new Map<string, Promise<DownloadOutcome>>();

/** Count a download against its run, forgetting the oldest runs beyond the tracked limit. */
function takeDownloadSlot(runId: string): DownloadCounter | undefined {
    const counter = downloadsByRun.get(runId) ?? { used: 0 };
    if (counter.used >= MAX_FILE_DOWNLOADS_PER_RUN) return undefined;
    counter.used++;
    downloadsByRun.delete(runId);
    downloadsByRun.set(runId, counter);
    while (downloadsByRun.size > MAX_TRACKED_RUNS) {
        const oldest = downloadsByRun.keys().next().value;
        if (oldest === undefined) break;
        downloadsByRun.delete(oldest);
    }
    return counter;
}

async function runDownload(item: Zotero.Item): Promise<DownloadOutcome> {
    try {
        // `false` means Zotero would not start: offline, no API key, or an
        // unverified WebDAV server.
        const result = await Zotero.Sync.Runner.downloadFile(item);
        if (result === false) return 'unavailable';
        if (await item.getFilePathAsync()) return 'downloaded';

        // Both a 404 and a ZIP extracted without its primary file can report
        // localChanges: false. Ignore hidden metadata when checking for resources.
        const directory = Zotero.Attachments.getStorageDirectory(item).path;
        const entries = await IOUtils.getChildren(directory).catch(error => {
            if (error?.name === 'NotFoundError') return [];
            throw error;
        });
        if (entries.some(path => !PathUtils.filename(path).startsWith('.'))) return 'failed';
    } catch (error) {
        logger(`fileDownload: download failed for ${item.libraryID}-${item.key}: ${error}`, 1);
        return 'failed';
    }
    markRemoteFileMissing(item);
    return 'not_on_server';
}

/** Wait for `pending` at most `waitMs`, or until `signal` aborts; `timed_out` then. */
function waitForDownload(
    pending: Promise<DownloadOutcome>,
    waitMs: number,
    signal?: AbortSignal,
): Promise<DownloadOutcome> {
    if (signal?.aborted) return Promise.resolve('timed_out');
    return new Promise((resolve) => {
        const finish = (outcome: DownloadOutcome) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(outcome);
        };
        const onAbort = () => finish('timed_out');
        const timer = setTimeout(() => finish('timed_out'), waitMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        pending.then(finish, () => finish('failed'));
    });
}

/**
 * Download a stored file that is not on this computer into Zotero's storage,
 * sharing a download already running for the same file. Callers check
 * `canDownloadFileOnDemand` first.
 */
export async function downloadFileOnDemand(
    item: Zotero.Item,
    options: FileDownloadOptions,
): Promise<WSFileDownloadReport> {
    const startedAt = Date.now();
    const itemRef = `${item.libraryID}-${item.key}`;
    const flagged = isAttachmentAvailableRemotely(item);
    const report = (outcome: DownloadOutcome): WSFileDownloadReport => {
        const fileDownload: WSFileDownloadReport = {
            outcome,
            flagged,
            library_type: item.library.libraryType,
            storage_mode: getStorageModeForLibrary(item.libraryID),
            duration_ms: Date.now() - startedAt,
        };
        logger(`fileDownload: ${outcome} for ${itemRef} (flagged=${flagged}, library=${fileDownload.library_type}, storage=${fileDownload.storage_mode}, ${fileDownload.duration_ms}ms)`, 3);
        return fileDownload;
    };

    if (wasRemoteFileRecentlyMissing(item)) return report('not_on_server');

    let pending = inflightDownloads.get(itemRef);
    if (!pending) {
        // A read that has already ended, or whose run was stopped, never starts a download.
        if (options.signal?.aborted || options.runStopped?.aborted) return report('timed_out');
        const counter = options.uncapped ? undefined : takeDownloadSlot(options.runId);
        if (!options.uncapped && !counter) return report('limit_reached');
        // Settle the slot once per download, even if every reader stopped waiting.
        pending = runDownload(item).then(outcome => {
            if (counter && (outcome === 'not_on_server' || outcome === 'unavailable')) {
                counter.used--;
            }
            return outcome;
        }).finally(() => inflightDownloads.delete(itemRef));
        inflightDownloads.set(itemRef, pending);
    }
    return report(await waitForDownload(pending, options.waitMs ?? DOWNLOAD_WAIT_MS, options.signal));
}

export type FileReadPreparation =
    | { kind: 'ready'; fileDownload?: WSFileDownloadReport }
    | {
          kind: 'error';
          code: 'file_missing' | 'download_failed' | 'library_excluded';
          message: string;
          fileDownload?: WSFileDownloadReport;
      };

function downloadFailureMessage(
    outcome: Exclude<DownloadOutcome, 'downloaded' | 'not_on_server'>,
    fileLabel: string,
    requestKey: string,
): string {
    switch (outcome) {
        case 'timed_out':
            return `The ${fileLabel} file for ${requestKey} is still downloading from remote storage. Try reading it again in a moment.`;
        case 'unavailable':
            return `Zotero could not download the ${fileLabel} file for ${requestKey} from remote storage: Zotero is offline, not signed in to Zotero sync, or its WebDAV server is not verified. The user can open the file in Zotero to download it.`;
        case 'limit_reached':
            return 'This file needs a download to this computer, and the download limit was reached. Skip it for this response. Keep reading other files. The user can open it in Zotero or ask again.';
        case 'failed':
            return `Downloading the ${fileLabel} file for ${requestKey} from remote storage failed. The user can open the file in Zotero to download it, then ask again.`;
    }
}

/**
 * Make an attachment's file readable before an agent read. A file on this
 * computer, a file the caller reads from remote storage in memory, and a read
 * that may not download (`download` absent) are `ready` unchanged. A missing
 * file is downloaded when Beaver may; otherwise the result says why it is
 * missing, in the error the read returns.
 */
export async function prepareFileForRead(
    item: Zotero.Item,
    args: {
        contentKind: string | null | undefined;
        fileLabel: string;
        requestKey: string;
        download?: FileDownloadOptions;
    },
): Promise<FileReadPreparation> {
    if (!args.download || !item.isFileAttachment()) return { kind: 'ready' };
    if (await item.getFilePathAsync()) return { kind: 'ready' };

    if (isRemoteAccessAvailable(item) && !readNeedsLocalFile(args.contentKind)) {
        return { kind: 'ready' };
    }

    if (canDownloadFileOnDemand(item)) {
        // A library excluded since the request was checked is never written to.
        if (!isLibraryInScope(item.libraryID)) {
            return {
                kind: 'error',
                code: 'library_excluded',
                message: `The library of ${args.requestKey} is excluded from Beaver.`,
            };
        }
        const fileDownload = await downloadFileOnDemand(item, args.download);
        const { outcome } = fileDownload;
        if (outcome === 'downloaded') return { kind: 'ready', fileDownload };
        if (outcome === 'not_on_server') {
            return {
                kind: 'error',
                code: 'file_missing',
                message: remoteFileMissingMessage(args.fileLabel, args.requestKey),
                fileDownload,
            };
        }
        return {
            kind: 'error',
            code: 'download_failed',
            message: downloadFailureMessage(outcome, args.fileLabel, args.requestKey),
            fileDownload,
        };
    }

    const status = missingFileStatus(item);
    return {
        kind: 'error',
        code: 'file_missing',
        message: `The ${args.fileLabel} file for ${args.requestKey} is not available. ${status.status_reason}`,
    };
}

/** Clear download state between unit tests. */
export function resetFileDownloadsForTests(): void {
    downloadsByRun.clear();
    inflightDownloads.clear();
}

/** What a read handler takes from the agent run that sent the request. */
export interface AgentReadOptions {
    /** The run the read belongs to; without it the read never downloads into storage. */
    fileDownloadRunId?: string;
    /** Aborted when the user stops that run. */
    runStopped?: AbortSignal;
    /** Bounds other than a chat response's, for a table fill's reads. */
    fileDownloadBounds?: FileDownloadBounds;
}

/** Download options for a read, or none when it may not download. */
export function readDownloadOptions(options: AgentReadOptions, signal?: AbortSignal): FileDownloadOptions | undefined {
    return options.fileDownloadRunId
        ? { runId: options.fileDownloadRunId, signal, runStopped: options.runStopped, ...options.fileDownloadBounds }
        : undefined;
}

/** Holds a read's download report until the handler returns a response. */
export interface FileDownloadSlot {
    report?: WSFileDownloadReport;
}

/** Run a read handler and attach its download report to whichever response it returns. */
export async function withFileDownloadReport<R extends { file_download?: WSFileDownloadReport | null }>(
    run: (slot: FileDownloadSlot) => Promise<R>,
): Promise<R> {
    const slot: FileDownloadSlot = {};
    const response = await run(slot);
    return slot.report ? { ...response, file_download: slot.report } : response;
}
