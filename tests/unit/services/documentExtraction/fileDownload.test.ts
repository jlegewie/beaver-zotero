import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/utils/prefs', () => ({
    getPref: vi.fn(() => true),
}));

vi.mock('../../../../src/utils/webAPI', () => ({
    isAttachmentAvailableRemotely: vi.fn(() => false),
    getStorageModeForLibrary: vi.fn(() => 'zfs'),
    getAttachmentDataInMemory: vi.fn(),
    PermanentDownloadError: class PermanentDownloadError extends Error {},
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

import {
    MAX_FILE_DOWNLOADS_PER_RUN,
    canReadMissingFile,
    downloadFileOnDemand,
    prepareFileForRead,
    readDownloadOptions,
    resetFileDownloadsForTests,
} from '../../../../src/services/documentExtraction/fileDownload';
import { getPref } from '../../../../src/utils/prefs';
import { isAttachmentAvailableRemotely } from '../../../../src/utils/webAPI';

type Item = Parameters<typeof prepareFileForRead>[0];

let keyCounter = 0;

/** A stored attachment whose file is missing until `downloadFile` writes it. */
function makeItem(options: { linkMode?: number; isGroup?: boolean } = {}): Item & { _hasFile: boolean } {
    const item = {
        libraryID: options.isGroup ? 3 : 1,
        key: `KEY${++keyCounter}`,
        version: 7,
        attachmentLinkMode: options.linkMode ?? 0,
        library: { isGroup: !!options.isGroup, libraryType: options.isGroup ? 'group' : 'user' },
        _hasFile: false,
        isFileAttachment: () => true,
        isStoredFileAttachment: () => (options.linkMode ?? 0) !== 2,
        getFilePathAsync: vi.fn(async () => (item._hasFile ? '/storage/file' : false)),
    };
    return item as unknown as Item & { _hasFile: boolean };
}

const downloadFile = vi.fn();
const getEnabledForLibrary = vi.fn(() => true);

/** `downloadFile` that writes the file, as Zotero does on success. */
function downloadSucceeds(): void {
    downloadFile.mockImplementation(async (item: { _hasFile: boolean }) => {
        item._hasFile = true;
        return { localChanges: true };
    });
}

const read = (item: Item, contentKind: string, runId: string | null = 'run-1') => prepareFileForRead(item, {
    contentKind,
    fileLabel: contentKind,
    requestKey: '1-KEY',
    download: runId ? { runId } : undefined,
});

describe('prepareFileForRead', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetFileDownloadsForTests();
        (globalThis as any).Zotero.Beaver = { libraryScopeInitialized: true, searchableLibraryIds: [1, 3] };
        (globalThis as any).Zotero.Users = { getCurrentUserID: vi.fn(() => 42) };
        (globalThis as any).Zotero.Sync.Runner.downloadFile = downloadFile;
        (globalThis as any).Zotero.Sync.Storage = { Local: { getEnabledForLibrary } };
        getEnabledForLibrary.mockReturnValue(true);
        vi.mocked(getPref).mockReturnValue(true);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(false);
        downloadSucceeds();
    });

    it('leaves a file already on this computer alone', async () => {
        const item = makeItem();
        item._hasFile = true;

        expect(await read(item, 'snapshot')).toEqual({ kind: 'ready' });
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('downloads a remote snapshot into storage before the read', async () => {
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);
        const item = makeItem();

        const result = await read(item, 'snapshot');

        expect(result.kind).toBe('ready');
        expect(result.fileDownload).toMatchObject({ outcome: 'downloaded', flagged: true, library_type: 'user', storage_mode: 'zfs' });
        expect(downloadFile).toHaveBeenCalledTimes(1);
    });

    it('leaves a remote PDF to the in-memory read without saving it', async () => {
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        expect(await read(makeItem(), 'pdf')).toEqual({ kind: 'ready' });
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('tries a PDF Zotero has not marked as remote when file syncing is on', async () => {
        const result = await read(makeItem(), 'pdf');

        expect(result.kind).toBe('ready');
        expect(result.fileDownload).toMatchObject({ outcome: 'downloaded', flagged: false });
    });

    it('never downloads for a read that names no run', async () => {
        expect(await read(makeItem(), 'pdf', null)).toEqual({ kind: 'ready' });
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('reports a 404 as file_missing and does not ask again for the same file', async () => {
        downloadFile.mockResolvedValue({ localChanges: false });
        const item = makeItem();

        const first = await read(item, 'pdf');
        const second = await read(item, 'pdf');

        expect(first).toMatchObject({ kind: 'error', code: 'file_missing', fileDownload: { outcome: 'not_on_server' } });
        expect(first.kind === 'error' && first.message).toContain('remote storage has no copy');
        expect(second).toMatchObject({ kind: 'error', fileDownload: { outcome: 'not_on_server' } });
        expect(downloadFile).toHaveBeenCalledTimes(1);
        expect(canReadMissingFile(item, 'pdf')).toBe(false);
        // Not even from remote storage in memory, which honors the same answer.
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);
        expect(canReadMissingFile(item, 'pdf')).toBe(false);
    });

    it('reports a download Zotero cannot start as download_failed', async () => {
        downloadFile.mockResolvedValue(false);

        const result = await read(makeItem(), 'epub');

        expect(result).toMatchObject({ kind: 'error', code: 'download_failed', fileDownload: { outcome: 'unavailable' } });
    });

    it('reports a rejected download as download_failed', async () => {
        downloadFile.mockRejectedValue(new Error('network'));

        const result = await read(makeItem(), 'epub');

        expect(result).toMatchObject({ kind: 'error', code: 'download_failed', fileDownload: { outcome: 'failed' } });
    });

    it('stops downloading once a run reached its cap, without affecting other runs', async () => {
        for (let i = 0; i < MAX_FILE_DOWNLOADS_PER_RUN; i++) {
            expect((await read(makeItem(), 'pdf')).kind).toBe('ready');
        }

        const capped = await read(makeItem(), 'pdf');
        const otherRun = await read(makeItem(), 'pdf', 'run-2');

        expect(capped).toMatchObject({ kind: 'error', code: 'download_failed', fileDownload: { outcome: 'limit_reached' } });
        expect(otherRun.kind).toBe('ready');
        expect(downloadFile).toHaveBeenCalledTimes(MAX_FILE_DOWNLOADS_PER_RUN + 1);
    });

    it('lets a read with its own bounds download past the chat cap', async () => {
        const download = readDownloadOptions({
            fileDownloadRunId: 'table-fill-job-1',
            fileDownloadBounds: { uncapped: true, waitMs: 60_000 },
        });
        expect(download).toMatchObject({ runId: 'table-fill-job-1', uncapped: true, waitMs: 60_000 });

        for (let i = 0; i <= MAX_FILE_DOWNLOADS_PER_RUN; i++) {
            const result = await prepareFileForRead(makeItem(), { contentKind: 'pdf', fileLabel: 'PDF', requestKey: '1-KEY', download });
            expect(result.kind).toBe('ready');
        }
        expect(downloadFile).toHaveBeenCalledTimes(MAX_FILE_DOWNLOADS_PER_RUN + 1);
    });

    it('shares a running download between reads of the same file', async () => {
        let finish!: () => void;
        downloadFile.mockImplementation((item: { _hasFile: boolean }) => new Promise((resolve) => {
            finish = () => {
                item._hasFile = true;
                resolve({ localChanges: true });
            };
        }));
        const item = makeItem();

        const reads = [read(item, 'snapshot'), read(item, 'snapshot')];
        await vi.waitFor(() => expect(downloadFile).toHaveBeenCalled());
        finish();

        const results = await Promise.all(reads);
        expect(results.map((r) => r.kind)).toEqual(['ready', 'ready']);
        expect(downloadFile).toHaveBeenCalledTimes(1);
    });

    it('stops waiting for a slow download and lets the next read pick it up', async () => {
        let finish!: () => void;
        downloadFile.mockImplementation((item: { _hasFile: boolean }) => new Promise((resolve) => {
            finish = () => {
                item._hasFile = true;
                resolve({ localChanges: true });
            };
        }));
        const item = makeItem();

        const slow = await downloadFileOnDemand(item, { runId: 'run-1', waitMs: 5 });
        expect(slow.outcome).toBe('timed_out');

        finish();
        const next = await downloadFileOnDemand(item, { runId: 'run-1', waitMs: 1000 });
        expect(next.outcome).toBe('downloaded');
        expect(downloadFile).toHaveBeenCalledTimes(1);
    });

    it('never starts a download for a read that already ended', async () => {
        const controller = new AbortController();
        controller.abort();

        const result = await downloadFileOnDemand(makeItem(), { runId: 'run-1', signal: controller.signal });

        expect(result.outcome).toBe('timed_out');
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('never downloads into a library excluded after the request was checked', async () => {
        (globalThis as any).Zotero.Beaver.searchableLibraryIds = [3];

        const result = await read(makeItem(), 'pdf');

        expect(result).toMatchObject({ kind: 'error', code: 'library_excluded' });
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('never starts a download once the run was stopped', async () => {
        const stop = new AbortController();
        const item = makeItem();
        // The user stops the run while the read is still looking for the file.
        vi.mocked(item.getFilePathAsync).mockImplementationOnce(async () => {
            stop.abort();
            return false;
        });

        const result = await prepareFileForRead(item, {
            contentKind: 'pdf',
            fileLabel: 'PDF',
            requestKey: '1-KEY',
            download: { runId: 'run-1', runStopped: stop.signal },
        });

        expect(result).toMatchObject({ kind: 'error', fileDownload: { outcome: 'timed_out' } });
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('explains a file in a library without file syncing instead of downloading it', async () => {
        getEnabledForLibrary.mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        const result = await read(makeItem({ isGroup: true }), 'snapshot');

        expect(result).toMatchObject({ kind: 'error', code: 'file_missing' });
        expect(result.kind === 'error' && result.message).toContain('file syncing for group libraries is turned off');
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('does not download without remote file access', async () => {
        vi.mocked(getPref).mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        const result = await read(makeItem(), 'pdf');

        expect(result).toMatchObject({ kind: 'error', code: 'file_missing' });
        expect(result.kind === 'error' && result.message).toContain('Access Remote Files is turned off');
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it('explains a missing linked file without downloading', async () => {
        const result = await read(makeItem({ linkMode: 2 }), 'pdf');

        expect(result).toMatchObject({ kind: 'error', code: 'file_missing' });
        expect(result.kind === 'error' && result.message).toContain('linked file');
        expect(downloadFile).not.toHaveBeenCalled();
    });
});

describe('canReadMissingFile', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).Zotero.Sync.Storage = { Local: { getEnabledForLibrary } };
        getEnabledForLibrary.mockReturnValue(true);
        vi.mocked(getPref).mockReturnValue(true);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(false);
    });

    it('accepts a file a read would download', () => {
        expect(canReadMissingFile(makeItem(), 'snapshot')).toBe(true);
    });

    it('accepts a remote PDF read in memory without file syncing', () => {
        getEnabledForLibrary.mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        expect(canReadMissingFile(makeItem(), 'pdf')).toBe(true);
    });

    it('rejects a remote snapshot that needs a download file syncing does not allow', () => {
        getEnabledForLibrary.mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        expect(canReadMissingFile(makeItem(), 'snapshot')).toBe(false);
    });

    it('rejects every missing file without remote file access', () => {
        vi.mocked(getPref).mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        expect(canReadMissingFile(makeItem(), 'pdf')).toBe(false);
    });
});
