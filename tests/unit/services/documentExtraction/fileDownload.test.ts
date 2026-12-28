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

async function fillToLastSlot(runId = 'run-1'): Promise<void> {
    for (let i = 1; i < MAX_FILE_DOWNLOADS_PER_RUN; i++) {
        expect((await downloadFileOnDemand(makeItem(), { runId })).outcome).toBe('downloaded');
    }
}

describe('prepareFileForRead', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resetFileDownloadsForTests();
        (globalThis as any).Zotero.Beaver = { libraryScopeInitialized: true, searchableLibraryIds: [1, 3] };
        (globalThis as any).Zotero.Users = { getCurrentUserID: vi.fn(() => 42) };
        (globalThis as any).Zotero.Sync.Runner.downloadFile = downloadFile;
        (globalThis as any).Zotero.Sync.Storage = { Local: { getEnabledForLibrary } };
        (globalThis as any).Zotero.Attachments.getStorageDirectory = (item: Item) => ({ path: `/storage/${item.key}` });
        vi.mocked(IOUtils.getChildren).mockReset().mockResolvedValue([]);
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
        expect(IOUtils.getChildren).not.toHaveBeenCalled();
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

    it.each(['partial ZIP', 'access denied'])('keeps the slot and allows a retry after a missing primary file with %s', async (cause) => {
        await fillToLastSlot();
        const item = makeItem();
        const directory = `/storage/${item.key}`;
        downloadFile.mockResolvedValueOnce({ localChanges: false });
        if (cause === 'partial ZIP') {
            vi.mocked(IOUtils.getChildren).mockResolvedValueOnce([`${directory}/.zotero-ft-cache`, `${directory}/resources`]);
        } else {
            vi.mocked(IOUtils.getChildren).mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'));
        }

        expect(await read(item, 'snapshot')).toMatchObject({
            kind: 'error', code: 'download_failed', fileDownload: { outcome: 'failed' },
        });
        expect(IOUtils.getChildren).toHaveBeenCalledExactlyOnceWith(directory);
        expect((await read(item, 'snapshot')).fileDownload?.outcome).toBe('limit_reached');
        expect((await read(item, 'snapshot', 'run-2')).kind).toBe('ready');
    });

    it.each(['missing', 'hidden files only'])('refunds the slot and caches the miss when storage is %s', async (state) => {
        await fillToLastSlot();
        const item = makeItem();
        downloadFile.mockResolvedValueOnce({ localChanges: false });
        if (state === 'missing') {
            vi.mocked(IOUtils.getChildren).mockRejectedValueOnce(new DOMException('Missing', 'NotFoundError'));
        } else {
            vi.mocked(IOUtils.getChildren).mockResolvedValueOnce(['/storage/.zotero-ft-cache', '/storage/.DS_Store']);
        }

        expect((await read(item, 'snapshot')).fileDownload?.outcome).toBe('not_on_server');
        expect(canReadMissingFile(item, 'snapshot')).toBe(false);
        expect((await read(makeItem(), 'snapshot')).kind).toBe('ready');
    });

    it('reports a download Zotero cannot start as download_failed', async () => {
        downloadFile.mockResolvedValue(false);

        const result = await read(makeItem(), 'epub');

        expect(result).toMatchObject({ kind: 'error', code: 'download_failed', fileDownload: { outcome: 'unavailable' } });
        expect(IOUtils.getChildren).not.toHaveBeenCalled();
    });

    it('reports a rejected download as download_failed', async () => {
        downloadFile.mockRejectedValue(new Error('network'));

        const result = await read(makeItem(), 'epub');

        expect(result).toMatchObject({ kind: 'error', code: 'download_failed', fileDownload: { outcome: 'failed' } });
    });

    it('stops downloading once a run reached its cap, without affecting other runs', async () => {
        expect(MAX_FILE_DOWNLOADS_PER_RUN).toBe(10);
        for (let i = 0; i < MAX_FILE_DOWNLOADS_PER_RUN; i++) {
            expect((await read(makeItem(), 'pdf')).kind).toBe('ready');
        }

        const capped = await read(makeItem(), 'pdf');
        const otherRun = await read(makeItem(), 'pdf', 'run-2');

        expect(capped).toMatchObject({
            kind: 'error',
            code: 'download_failed',
            message: 'This file needs a download to this computer, and the download limit was reached. Skip it for this response. Keep reading other files. The user can open it in Zotero or ask again.',
            fileDownload: { outcome: 'limit_reached' },
        });
        expect(otherRun.kind).toBe('ready');
        expect(downloadFile).toHaveBeenCalledTimes(MAX_FILE_DOWNLOADS_PER_RUN + 1);
    });

    it.each([
        ['not_on_server', { localChanges: false }],
        ['unavailable', false],
    ] as const)('allows later downloads after a batch of %s results', async (outcome, result) => {
        downloadFile.mockResolvedValue(result);
        const attempt = () => downloadFileOnDemand(makeItem(), { runId: 'run-1' });
        const batch = await Promise.all(Array.from({ length: MAX_FILE_DOWNLOADS_PER_RUN }, attempt));
        expect(batch.map(r => r.outcome)).toEqual(Array(MAX_FILE_DOWNLOADS_PER_RUN).fill(outcome));

        downloadSucceeds();
        await fillToLastSlot();
        expect((await attempt()).outcome).toBe('downloaded');
        expect((await attempt()).outcome).toBe('limit_reached');
    });

    it('refunds a shared miss once to the starter, even if another run joins or reads the cached miss', async () => {
        await fillToLastSlot();
        await fillToLastSlot('run-2');
        const item = makeItem();
        downloadFile.mockResolvedValueOnce({ localChanges: false });
        const shared = (runId: string) => downloadFileOnDemand(item, { runId });
        const readers = await Promise.all([shared('run-1'), shared('run-1'), shared('run-2')]);
        expect(readers.map(r => r.outcome)).toEqual(['not_on_server', 'not_on_server', 'not_on_server']);
        expect((await shared('run-2')).outcome).toBe('not_on_server');
        expect(downloadFile).toHaveBeenCalledTimes(2 * (MAX_FILE_DOWNLOADS_PER_RUN - 1) + 1);

        for (const runId of ['run-1', 'run-2']) {
            expect((await downloadFileOnDemand(makeItem(), { runId })).outcome).toBe('downloaded');
            expect((await downloadFileOnDemand(makeItem(), { runId })).outcome).toBe('limit_reached');
        }
    });

    it.each(['timeout', 'abort'])('holds the last slot after %s until Zotero settles without a file', async (end) => {
        await fillToLastSlot();
        const pending = Promise.withResolvers<false | { localChanges: false }>();
        downloadFile.mockReturnValueOnce(pending.promise);
        const controller = new AbortController();
        const attempt = () => downloadFileOnDemand(makeItem(), { runId: 'run-1' });
        const waiting = downloadFileOnDemand(makeItem(), {
            runId: 'run-1', waitMs: 5, signal: controller.signal,
        });
        if (end === 'abort') controller.abort();
        expect((await waiting).outcome).toBe('timed_out');
        expect((await attempt()).outcome).toBe('limit_reached');

        pending.resolve(end === 'abort' ? false : { localChanges: false });
        // Let the download finish with no remaining readers.
        await new Promise(resolve => setImmediate(resolve));
        expect((await attempt()).outcome).toBe('downloaded');
        expect((await attempt()).outcome).toBe('limit_reached');
    });

    it('keeps the slot when a download fails with an uncertain result', async () => {
        await fillToLastSlot();
        downloadFile.mockRejectedValueOnce(new Error('network'));
        expect((await read(makeItem(), 'pdf')).fileDownload?.outcome).toBe('failed');
        expect((await read(makeItem(), 'pdf')).fileDownload?.outcome).toBe('limit_reached');
    });

    it('does not credit a replacement counter when an evicted run settles late', async () => {
        const pending = Promise.withResolvers<false>();
        downloadFile.mockReturnValueOnce(pending.promise);
        const original = downloadFileOnDemand(makeItem(), { runId: 'run-1' });
        // Fill the 50-run history before the original download settles.
        for (let i = 0; i < 50; i++) {
            await downloadFileOnDemand(makeItem(), { runId: `other-${i}` });
        }
        await fillToLastSlot();
        expect((await read(makeItem(), 'pdf')).kind).toBe('ready');

        pending.resolve(false);
        expect((await original).outcome).toBe('unavailable');
        expect((await read(makeItem(), 'pdf')).fileDownload?.outcome).toBe('limit_reached');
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
        await fillToLastSlot();
        downloadFile.mockClear();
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
        expect((await read(makeItem(), 'pdf')).fileDownload?.outcome).toBe('limit_reached');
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
