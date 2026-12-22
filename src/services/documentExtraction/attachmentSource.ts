import { effectiveMaxFileSizeMB } from '@beaver/agent-core/transport/attachmentLimits';
import { isRemoteFilePath, makeRemoteFilePath } from '../documentFileIdentity';
import {
    ExternalAbortError,
    TimeoutError,
    awaitWithRequestAbort,
} from '../agentDataProvider/timeout';
import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../utils/prefs';
import {
    PermanentDownloadError,
    getAttachmentDataInMemory,
    isAttachmentAvailableRemotely,
    type DownloadOptions,
} from '../../utils/webAPI';

export type LocalSizeStrategy = 'zotero-total' | 'stat';

export type AttachmentFileSource =
    | { kind: 'local'; filePath: string; isRemoteOnly: false }
    | { kind: 'remote'; filePath: string; isRemoteOnly: true };

export type AttachmentSourceFailureCode =
    | 'file_missing'
    | 'file_too_large'
    | 'download_failed'
    | 'read_failed'
    | 'file_permission_denied';

export type AttachmentSourceResult =
    | { kind: 'ok'; source: AttachmentFileSource }
    | {
          kind: 'error';
          code: Extract<AttachmentSourceFailureCode, 'file_missing' | 'file_too_large' | 'file_permission_denied'>;
          remoteAvailable?: boolean;
          sizeMB?: number;
          maxMB?: number;
      };

export type AttachmentDataResult =
    | { kind: 'ok'; data: Uint8Array }
    | {
          kind: 'error';
          code: Extract<
              AttachmentSourceFailureCode,
              'file_too_large' | 'download_failed' | 'read_failed' | 'file_permission_denied'
          >;
          error?: unknown;
          /**
           * The server gave a definitive answer (missing file, no access), so
           * retrying cannot help. Consumers that queue work use this instead of
           * the `code` alone, which cannot distinguish a 404 from a dropped
           * connection.
           */
          permanent?: boolean;
          sizeMB?: number;
          maxMB?: number;
      };

/**
 * True when a local file access was refused by the operating system rather
 * than failing on the file's contents: missing macOS Files & Folders / Full
 * Disk Access, file-system permissions, or a file another program holds
 * locked. `IOUtils` rejects these with a `NotAllowedError` DOMException; XPCOM
 * calls throw with `NS_ERROR_FILE_ACCESS_DENIED` or `NS_ERROR_FILE_IS_LOCKED`;
 * Zotero's `OS.File` shim errors set `becauseAccessDenied`.
 */
export function isFileAccessDeniedError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const { name, message, becauseAccessDenied } = error as {
        name?: unknown; message?: unknown; becauseAccessDenied?: unknown;
    };
    return name === 'NotAllowedError'
        || name === 'NS_ERROR_FILE_ACCESS_DENIED'
        || name === 'NS_ERROR_FILE_IS_LOCKED'
        || becauseAccessDenied === true
        || (typeof message === 'string' && (message.includes('NS_ERROR_FILE_ACCESS_DENIED')
            || message.includes('NS_ERROR_FILE_IS_LOCKED')));
}

/**
 * A local file access the operating system refused, raised by
 * `classifyFileAccess`. Handlers whose outer catch also sees decoding or
 * rendering failures match this class rather than `isFileAccessDeniedError`,
 * which would also accept an unrelated `NotAllowedError`.
 */
export class FileAccessDeniedError extends Error {
    constructor(readonly original: unknown) {
        super('Local file access was refused');
        this.name = 'FileAccessDeniedError';
    }
}

/** Await one file stat or read, rethrowing a refused access as `FileAccessDeniedError`. */
export async function classifyFileAccess<T>(access: Promise<T>): Promise<T> {
    try {
        return await access;
    } catch (error) {
        if (isFileAccessDeniedError(error)) throw new FileAccessDeniedError(error);
        throw error;
    }
}

/**
 * True when a remote download failed because remote storage has no copy of the
 * file (HTTP 404). Zotero marks an attachment for download whenever its
 * metadata says a file exists, so this is how a file that is missing both
 * locally and on the server shows up.
 */
export function isRemoteFileMissingError(error: unknown): error is PermanentDownloadError {
    return error instanceof PermanentDownloadError;
}

/** Agent-facing explanation for a remote download that found no file (`file_missing`). */
export function remoteFileMissingMessage(fileKind: string, requestKey: string): string {
    return `The ${fileKind} file for ${requestKey} is not available locally, and remote storage has no copy of it. `
        + 'The file may never have been synced from the computer it was added on.';
}

/** Agent-facing explanation for a `file_permission_denied` failure. */
export function fileAccessDeniedMessage(fileKind: string, requestKey: string): string {
    return `Zotero does not have permission to read the ${fileKind} file for ${requestKey}. `
        + `The user needs to grant Zotero access to the folder containing the file `
        + `(on macOS: System Settings > Privacy & Security > Files and Folders or Full Disk Access) `
        + `or close any program that has the file locked.`;
}

/**
 * Probe whether a local file refuses reads. For readers such as `nsIZipReader`
 * that report a denied open only as a generic `NS_ERROR_FAILURE`; call it after
 * such a read has already failed, never on the happy path.
 */
export async function isLocalFileReadDenied(filePath: string): Promise<boolean> {
    try {
        await IOUtils.read(filePath, { maxBytes: 1 });
        return false;
    } catch (error) {
        return isFileAccessDeniedError(error);
    }
}

function withDeadline<T>(
    promise: Promise<T>,
    phase: string,
    signal?: AbortSignal,
    throwIfTimedOut?: (phase: string) => void,
): Promise<T> {
    if (signal && throwIfTimedOut) {
        return awaitWithRequestAbort(promise, signal, throwIfTimedOut, phase);
    }
    return promise;
}

/** Check whether remote file access is enabled and the attachment is reachable. */
export function isRemoteAccessAvailable(item: Zotero.Item): boolean {
    return getPref('accessRemoteFiles') && isAttachmentAvailableRemotely(item);
}

function isLinkedFileAttachment(item: Zotero.Item): boolean {
    return item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_FILE;
}

function isLinkedUrlAttachment(item: Zotero.Item): boolean {
    return item.attachmentLinkMode === Zotero.Attachments.LINK_MODE_LINKED_URL;
}

async function getLocalSizeBytes(
    item: Zotero.Item,
    filePath: string,
    strategy: LocalSizeStrategy,
    signal?: AbortSignal,
    throwIfTimedOut?: (phase: string) => void,
): Promise<number | null> {
    if (strategy === 'zotero-total') {
        const size = await withDeadline(
            Zotero.Attachments.getTotalFileSize(item),
            'file_size_check',
            signal,
            throwIfTimedOut,
        );
        return size || null;
    }

    const stat = await withDeadline(
        IOUtils.stat(filePath),
        'file_size_check',
        signal,
        throwIfTimedOut,
    );
    return stat.size ?? null;
}

/** Resolve a Zotero attachment to a local path or supported remote source. */
export async function resolveAttachmentFileSource(args: {
    item: Zotero.Item;
    localSizeStrategy: LocalSizeStrategy;
    signal?: AbortSignal;
    throwIfTimedOut?: (phase: string) => void;
}): Promise<AttachmentSourceResult> {
    const { item, localSizeStrategy, signal, throwIfTimedOut } = args;
    const maxFileSizeMB = effectiveMaxFileSizeMB();

    throwIfTimedOut?.('file_path_lookup');
    // Does not throw on refused access: Zotero's existence check reports a file
    // in a folder it may not search as absent, so that case is `file_missing`.
    const rawFilePath = await withDeadline(
        item.getFilePathAsync(),
        'file_path_lookup',
        signal,
        throwIfTimedOut,
    );
    const filePath = rawFilePath || null;

    if (!filePath) {
        const canUseRemote =
            !isLinkedFileAttachment(item)
            && !isLinkedUrlAttachment(item)
            && isRemoteAccessAvailable(item);
        if (canUseRemote) {
            return {
                kind: 'ok',
                source: {
                    kind: 'remote',
                    filePath: makeRemoteFilePath(item),
                    isRemoteOnly: true,
                },
            };
        }

        return {
            kind: 'error',
            code: 'file_missing',
            remoteAvailable:
                !isLinkedFileAttachment(item)
                && !isLinkedUrlAttachment(item)
                && isAttachmentAvailableRemotely(item),
        };
    }

    if (!isRemoteFilePath(filePath)) {
        let sizeBytes: number | null;
        try {
            sizeBytes = await getLocalSizeBytes(
                item,
                filePath,
                localSizeStrategy,
                signal,
                throwIfTimedOut,
            );
        } catch (error) {
            // A folder Zotero may not list or a file it may not stat is refused
            // here, before any read; report it like a refused read.
            if (isFileAccessDeniedError(error)) return { kind: 'error', code: 'file_permission_denied' };
            throw error;
        }
        if (sizeBytes != null) {
            const sizeMB = sizeBytes / 1024 / 1024;
            if (sizeMB > maxFileSizeMB) {
                return {
                    kind: 'error',
                    code: 'file_too_large',
                    sizeMB,
                    maxMB: maxFileSizeMB,
                };
            }
        }
    }

    return {
        kind: 'ok',
        source: isRemoteFilePath(filePath)
            ? { kind: 'remote', filePath, isRemoteOnly: true }
            : { kind: 'local', filePath, isRemoteOnly: false },
    };
}

const AGENT_DOWNLOAD_OPTIONS: DownloadOptions = {
    errorDelayIntervals: [],
    timeout: 20_000,
};

const remoteDataCache = new Map<string, { data: Uint8Array; ts: number }>();
const remoteInflight = new Map<string, Promise<Uint8Array>>();
const REMOTE_CACHE_TTL_MS = 120_000;
const REMOTE_CACHE_MAX = 10;
// Resident-bytes budget for the cache above. Bounding total bytes rather than
// per-entry size keeps the two properties that matter independent of the
// configured file-size ceiling: memory stays capped however high a user raises
// it, and a file large enough to read is still small enough to cache, so
// successive handlers in one agent turn do not each re-download it.
const REMOTE_CACHE_MAX_TOTAL_BYTES = 1000 * 1024 * 1024;

let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let cacheDisposed = false;

/** Each bundle owns its downloads. An outstanding read may still return its
 * bytes to the caller, but must not refill a retired cache. */
export function disposeRemoteAttachmentCache(): void {
    cacheDisposed = true;
    if (expiryTimer !== undefined) clearTimeout(expiryTimer);
    expiryTimer = undefined;
    remoteDataCache.clear();
    remoteInflight.clear();
}

// Hits only extend deadlines. Keep one wakeup and check the actual timestamps
// then, so even the last files read before a long idle period leave memory.
function expireRemoteAttachments(): void {
    expiryTimer = undefined;
    const now = Date.now();
    let next = Infinity;
    for (const [key, entry] of remoteDataCache) {
        const remaining = entry.ts + REMOTE_CACHE_TTL_MS - now;
        if (remaining <= 0) remoteDataCache.delete(key);
        else next = Math.min(next, remaining);
    }
    if (next !== Infinity) expiryTimer = setTimeout(expireRemoteAttachments, next);
}

const REMOTE_MISSING_TTL_MS = 5 * 60_000;
const localRemoteMissingFiles = new Map<string, number>();

/**
 * Remote files the server recently answered 404 for: attachment and item
 * version → time of the 404, in insertion (and so expiry) order. Without it
 * every attach, validation and read of such an item repeats the request.
 *
 * The map is owned by the plugin realm (`Zotero.Beaver`), so the renderers'
 * validation, the agent handlers and an explicit retry share one copy; the
 * local map only serves a bundle without the plugin instance. It holds
 * primitives only, so no window realm is kept alive by it.
 *
 * Unlike the data cache it is not keyed by content hash: a duplicate
 * attachment with the same hash may still have its file on the server. The TTL
 * is short because a 404 can be a sync race (the upload has not landed yet);
 * the item version also changes once a sync brings the uploaded file's metadata.
 */
function remoteMissingFiles(): Map<string, number> {
    return Zotero.Beaver?.remoteMissingFiles ?? localRemoteMissingFiles;
}

/**
 * Store a downloaded attachment, evicting expired then oldest entries until it
 * fits both the entry count and the byte budget. A download the caller cannot
 * use, or one larger than the whole budget, is returned but never cached.
 */
function admitToRemoteCache(cacheKey: string, data: Uint8Array): void {
    // Every caller rejects bytes over the configured ceiling — some through
    // `checkAttachmentDataSize` here, the `skipSizeCheck` ones by checking at
    // the call site — so retaining them only holds memory for a re-read that
    // will fail the same way.
    if (cacheDisposed) return;
    if (data.length > effectiveMaxFileSizeMB() * 1024 * 1024) return;
    if (data.length > REMOTE_CACHE_MAX_TOTAL_BYTES) return;

    const now = Date.now();
    for (const [key, value] of remoteDataCache) {
        if (now - value.ts >= REMOTE_CACHE_TTL_MS) remoteDataCache.delete(key);
    }

    let residentBytes = data.length;
    for (const value of remoteDataCache.values()) residentBytes += value.data.length;

    // Map iteration is insertion-ordered, and a cache hit refreshes `ts`
    // without reinserting, so this evicts least-recently-*added* first.
    for (const [key, value] of remoteDataCache) {
        if (remoteDataCache.size < REMOTE_CACHE_MAX && residentBytes <= REMOTE_CACHE_MAX_TOTAL_BYTES) {
            break;
        }
        remoteDataCache.delete(key);
        residentBytes -= value.data.length;
    }

    remoteDataCache.set(cacheKey, { data, ts: now });
    if (expiryTimer === undefined) expiryTimer = setTimeout(expireRemoteAttachments, REMOTE_CACHE_TTL_MS);
}

function rememberRemoteMissing(missingKey: string): void {
    const missing = remoteMissingFiles();
    const now = Date.now();
    for (const [key, ts] of missing) {
        if (now - ts < REMOTE_MISSING_TTL_MS) break;
        missing.delete(key);
    }
    // Re-insert so the entry moves to the end and the map stays in expiry order.
    missing.delete(missingKey);
    missing.set(missingKey, now);
}

function remoteMissingKey(item: Zotero.Item): string {
    return `${item.libraryID}-${item.key}#v${item.version || 0}`;
}

/** True when remote storage answered that it has no copy of this file in the last few minutes. */
export function wasRemoteFileRecentlyMissing(item: Zotero.Item): boolean {
    const missingAt = remoteMissingFiles().get(remoteMissingKey(item));
    return missingAt !== undefined && Date.now() - missingAt < REMOTE_MISSING_TTL_MS;
}

/** Remember that remote storage has no copy of this file. */
export function markRemoteFileMissing(item: Zotero.Item): void {
    rememberRemoteMissing(remoteMissingKey(item));
}

/** Forget a cached 404 for an attachment, so an explicit retry asks the server again. */
export function forgetRemoteFileMissing(libraryId: number, zoteroKey: string): void {
    const missing = remoteMissingFiles();
    const prefix = `${libraryId}-${zoteroKey}#`;
    for (const key of missing.keys()) {
        if (key.startsWith(prefix)) missing.delete(key);
    }
}

async function readRemoteAttachmentData(
    item: Zotero.Item,
    onRemoteFailure?: (error: unknown) => void,
): Promise<Uint8Array> {
    // The synced hash in the remote path can be stale for a file removed here before
    // its server copy was replaced; the item version changes with that replacement.
    const cacheKey = `${makeRemoteFilePath(item)}#v${item.version || 0}`;
    const itemRef = `${item.libraryID}-${item.key}`;

    const cached = remoteDataCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < REMOTE_CACHE_TTL_MS) {
        cached.ts = Date.now();
        logger(`loadAttachmentData: remote cache hit for ${itemRef} (${(cached.data.length / 1024 / 1024).toFixed(2)}MB)`, 3);
        return cached.data;
    }

    const missingKey = remoteMissingKey(item);
    if (wasRemoteFileRecentlyMissing(item)) {
        logger(`loadAttachmentData: remote file recently reported missing for ${itemRef}; not downloading`, 3);
        // Built in this realm so `isRemoteFileMissingError` recognizes it here.
        const error = new PermanentDownloadError('File not found on server (404): reported missing in the last few minutes');
        onRemoteFailure?.(error);
        throw error;
    }

    const inflight = remoteInflight.get(cacheKey);
    if (inflight) {
        logger(`loadAttachmentData: awaiting in-flight remote download for ${itemRef}`, 3);
        return inflight;
    }

    logger(`loadAttachmentData: downloading remote attachment for ${itemRef}`, 3);
    const startedAt = Date.now();
    const downloadPromise = getAttachmentDataInMemory(item, AGENT_DOWNLOAD_OPTIONS);
    if (!cacheDisposed) remoteInflight.set(cacheKey, downloadPromise);

    let data: Uint8Array;
    try {
        data = await downloadPromise;
        logger(`loadAttachmentData: downloaded remote attachment for ${itemRef} (${(data.length / 1024 / 1024).toFixed(2)}MB in ${Date.now() - startedAt}ms)`, 3);
    } catch (error) {
        if (!cacheDisposed && isRemoteFileMissingError(error)) rememberRemoteMissing(missingKey);
        onRemoteFailure?.(error);
        throw error;
    } finally {
        remoteInflight.delete(cacheKey);
    }

    admitToRemoteCache(cacheKey, data);

    return data;
}

/** Check whether in-memory attachment data exceeds the file-size ceiling. */
export function checkAttachmentDataSize(
    data: Uint8Array,
    skipLimits?: boolean,
): { sizeMB: number; maxMB: number } | null {
    if (skipLimits) return null;
    const maxMB = effectiveMaxFileSizeMB();
    const sizeMB = data.length / 1024 / 1024;
    return sizeMB > maxMB ? { sizeMB, maxMB } : null;
}

/** Load bytes from an already-resolved attachment source.
 *
 * `item` is only consulted for remote sources (the download path); local
 * sources (including external files, which are always local) may omit it.
 */
export async function loadAttachmentData(args: {
    item?: Zotero.Item | null;
    source: AttachmentFileSource;
    skipSizeCheck?: boolean;
    onRemoteDownloadFailure?: (error: unknown) => void;
    signal?: AbortSignal;
    throwIfTimedOut?: (phase: string) => void;
}): Promise<AttachmentDataResult> {
    const { item, source, onRemoteDownloadFailure, signal, throwIfTimedOut } = args;

    let data: Uint8Array;
    if (source.kind === 'local') {
        try {
            throwIfTimedOut?.('file_read');
            data = await withDeadline(
                IOUtils.read(source.filePath),
                'file_read',
                signal,
                throwIfTimedOut,
            );
        } catch (error) {
            if (error instanceof TimeoutError || error instanceof ExternalAbortError) {
                throw error;
            }
            return {
                kind: 'error',
                code: isFileAccessDeniedError(error) ? 'file_permission_denied' : 'read_failed',
                error,
            };
        }
    } else {
        if (!item) {
            return {
                kind: 'error',
                code: 'download_failed',
                error: new Error('Remote attachment source requires a Zotero item'),
            };
        }
        try {
            throwIfTimedOut?.('remote_download');
            data = await withDeadline(
                readRemoteAttachmentData(item, onRemoteDownloadFailure),
                'remote_download',
                signal,
                throwIfTimedOut,
            );
        } catch (error) {
            if (error instanceof TimeoutError || error instanceof ExternalAbortError) {
                throw error;
            }
            return {
                kind: 'error',
                code: 'download_failed',
                error,
                permanent: isRemoteFileMissingError(error),
            };
        }

        const exceeded = checkAttachmentDataSize(data, args.skipSizeCheck);
        if (exceeded) {
            return {
                kind: 'error',
                code: 'file_too_large',
                sizeMB: exceeded.sizeMB,
                maxMB: exceeded.maxMB,
            };
        }
    }

    return { kind: 'ok', data };
}
