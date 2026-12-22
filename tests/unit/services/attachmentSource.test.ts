import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockIsAttachmentAvailableRemotely = vi.fn<(_: Zotero.Item) => boolean>(() => false);
const mockGetAttachmentDataInMemory = vi.fn<
    (_: Zotero.Item, __?: import('../../../src/utils/webAPI').DownloadOptions) => Promise<Uint8Array>
>(async () => new Uint8Array([1, 2, 3]));

vi.mock('../../../src/utils/webAPI', async () => {
    const actual = await vi.importActual<typeof import('../../../src/utils/webAPI')>(
        '../../../src/utils/webAPI',
    );
    return {
        ...actual,
        isAttachmentAvailableRemotely: (
            item: Parameters<typeof actual.isAttachmentAvailableRemotely>[0],
        ) => mockIsAttachmentAvailableRemotely(item),
        getAttachmentDataInMemory: (
            item: Parameters<typeof actual.getAttachmentDataInMemory>[0],
            options?: Parameters<typeof actual.getAttachmentDataInMemory>[1],
        ) => mockGetAttachmentDataInMemory(item, options),
    };
});

import {
    forgetRemoteFileMissing,
    isFileAccessDeniedError,
    isLocalFileReadDenied,
    isRemoteFileMissingError,
    loadAttachmentData,
    resolveAttachmentFileSource,
} from '../../../src/services/documentExtraction/attachmentSource';
import {
    checkRemotePdfSize,
    loadPdfData,
} from '../../../src/services/documentExtraction/pdfData';
import { createTimeoutController, TimeoutError } from '../../../src/services/agentDataProvider/timeout';
import { PermanentDownloadError } from '../../../src/utils/webAPI';

function makeAttachment(overrides: Partial<Zotero.Item> = {}): Zotero.Item {
    const key = `KEY${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
    return {
        libraryID: 1,
        key,
        version: 1,
        attachmentLinkMode: Zotero.Attachments.LINK_MODE_IMPORTED_FILE,
        attachmentSyncedHash: `hash-${key}`,
        getFilePathAsync: vi.fn().mockResolvedValue('/storage/test.pdf'),
        ...overrides,
    } as Zotero.Item;
}

describe('attachmentSource', () => {
    // The file-size ceiling is read from the preference on every check, so
    // tests set it here instead of passing a per-call limit.
    let maxFileSizeMBPref = 10;

    beforeEach(() => {
        vi.clearAllMocks();
        maxFileSizeMBPref = 10;
        Zotero.Prefs.get = vi.fn((key: string) =>
            key.endsWith('.maxAttachmentFileSizeMB') ? maxFileSizeMBPref : true,
        ) as any;
        Zotero.Attachments.getTotalFileSize = vi.fn().mockResolvedValue(1024);
        (globalThis as any).IOUtils.stat.mockResolvedValue({ lastModified: 0, size: 1024 });
        (globalThis as any).IOUtils.read.mockResolvedValue(new Uint8Array([1, 2, 3]));
        mockIsAttachmentAvailableRemotely.mockReturnValue(false);
        mockGetAttachmentDataInMemory.mockResolvedValue(new Uint8Array([1, 2, 3]));
    });

    it('uses Zotero total file size for local PDF-style sources', async () => {
        const item = makeAttachment();

        const result = await resolveAttachmentFileSource({
            item,
            localSizeStrategy: 'zotero-total',
        });

        expect(result.kind).toBe('ok');
        expect(Zotero.Attachments.getTotalFileSize).toHaveBeenCalledWith(item);
        expect((globalThis as any).IOUtils.stat).not.toHaveBeenCalled();
    });

    it('uses IOUtils.stat for local text-style sources', async () => {
        const item = makeAttachment({ getFilePathAsync: vi.fn().mockResolvedValue('/storage/test.txt') });

        const result = await resolveAttachmentFileSource({
            item,
            localSizeStrategy: 'stat',
        });

        expect(result.kind).toBe('ok');
        expect((globalThis as any).IOUtils.stat).toHaveBeenCalledWith('/storage/test.txt');
        expect(Zotero.Attachments.getTotalFileSize).not.toHaveBeenCalled();
    });

    it('does not use remote fallback for missing linked-file attachments', async () => {
        const item = makeAttachment({
            attachmentLinkMode: Zotero.Attachments.LINK_MODE_LINKED_FILE,
            getFilePathAsync: vi.fn().mockResolvedValue(null),
        });
        mockIsAttachmentAvailableRemotely.mockReturnValue(true);

        const result = await resolveAttachmentFileSource({
            item,
            localSizeStrategy: 'stat',
        });

        expect(result).toMatchObject({
            kind: 'error',
            code: 'file_missing',
            remoteAvailable: false,
        });
    });

    it('loads a stored remote-only attachment', async () => {
        const item = makeAttachment({
            key: 'REMOTE01',
            getFilePathAsync: vi.fn().mockResolvedValue(null),
        });
        mockIsAttachmentAvailableRemotely.mockReturnValue(true);
        mockGetAttachmentDataInMemory.mockResolvedValue(new Uint8Array([4, 5, 6]));

        const source = await resolveAttachmentFileSource({
            item,
            localSizeStrategy: 'stat',
        });
        expect(source.kind).toBe('ok');
        if (source.kind !== 'ok') throw new Error('source should resolve');

        const data = await loadAttachmentData({
            item,
            source: source.source,
        });

        expect(data).toEqual({ kind: 'ok', data: new Uint8Array([4, 5, 6]) });
        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledWith(
            item,
            expect.objectContaining({ timeout: 20_000 }),
        );
    });

    it('returns file_too_large for local and remote size failures', async () => {
        Zotero.Attachments.getTotalFileSize = vi.fn().mockResolvedValue(11 * 1024 * 1024);
        const local = await resolveAttachmentFileSource({
            item: makeAttachment(),
            localSizeStrategy: 'zotero-total',
        });
        expect(local).toMatchObject({ kind: 'error', code: 'file_too_large' });

        const remoteItem = makeAttachment({
            key: 'REMOTE02',
            getFilePathAsync: vi.fn().mockResolvedValue(null),
        });
        mockIsAttachmentAvailableRemotely.mockReturnValue(true);
        mockGetAttachmentDataInMemory.mockResolvedValue(new Uint8Array(2 * 1024 * 1024));
        const remoteSource = await resolveAttachmentFileSource({
            item: remoteItem,
            localSizeStrategy: 'stat',
        });
        if (remoteSource.kind !== 'ok') throw new Error('remote source should resolve');

        maxFileSizeMBPref = 1;
        const remote = await loadAttachmentData({
            item: remoteItem,
            source: remoteSource.source,
        });
        expect(remote).toMatchObject({ kind: 'error', code: 'file_too_large' });
    });

    it('legacy PDF loader returns oversized remote bytes for caller-side size classification', async () => {
        const item = makeAttachment({ key: 'REMOTE05' });
        const bytes = new Uint8Array(2 * 1024 * 1024);
        mockGetAttachmentDataInMemory.mockResolvedValue(bytes);

        const loaded = await loadPdfData(item, 'remote:k:1-REMOTE05-v1', true);

        expect(loaded).toBe(bytes);
        maxFileSizeMBPref = 1;
        expect(checkRemotePdfSize(loaded, false)).toMatchObject({
            sizeMB: 2,
            maxMB: 1,
        });
    });

    // Only `.length` is read on the downloaded bytes, so stub the size rather
    // than allocating hundreds of megabytes per case.
    function fakeBytes(sizeMB: number): Uint8Array {
        return { length: sizeMB * 1024 * 1024 } as unknown as Uint8Array;
    }

    async function remoteSourceFor(key: string) {
        const item = makeAttachment({ key, getFilePathAsync: vi.fn().mockResolvedValue(null) });
        mockIsAttachmentAvailableRemotely.mockReturnValue(true);
        const source = await resolveAttachmentFileSource({ item, localSizeStrategy: 'stat' });
        if (source.kind !== 'ok') throw new Error('remote source should resolve');
        return { item, source: source.source };
    }

    it('caches a remote download too large for the default ceiling', async () => {
        maxFileSizeMBPref = 300;
        mockGetAttachmentDataInMemory.mockResolvedValue(fakeBytes(150));
        const { item, source } = await remoteSourceFor('REMOTE06');

        expect(await loadAttachmentData({ item, source })).toMatchObject({ kind: 'ok' });
        expect(await loadAttachmentData({ item, source })).toMatchObject({ kind: 'ok' });

        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(1);
    });

    it('declines to cache a remote download the ceiling rejects', async () => {
        mockGetAttachmentDataInMemory.mockResolvedValue(fakeBytes(150));
        const { item, source } = await remoteSourceFor('REMOTE08');

        expect(await loadAttachmentData({ item, source })).toMatchObject({
            kind: 'error',
            code: 'file_too_large',
        });
        expect(await loadAttachmentData({ item, source })).toMatchObject({
            kind: 'error',
            code: 'file_too_large',
        });

        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(2);
    });

    it('declines to cache a remote download larger than the whole cache budget', async () => {
        maxFileSizeMBPref = 4000;
        mockGetAttachmentDataInMemory.mockResolvedValue(fakeBytes(1200));
        const { item, source } = await remoteSourceFor('REMOTE07');

        expect(await loadAttachmentData({ item, source })).toMatchObject({ kind: 'ok' });
        expect(await loadAttachmentData({ item, source })).toMatchObject({ kind: 'ok' });

        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(2);
    });

    it('returns read_failed and download_failed for expected read failures', async () => {
        (globalThis as any).IOUtils.read.mockRejectedValue(new Error('disk failure'));
        const local = await loadAttachmentData({
            item: makeAttachment(),
            source: { kind: 'local', filePath: '/storage/test.txt', isRemoteOnly: false },
        });
        expect(local).toMatchObject({ kind: 'error', code: 'read_failed' });

        mockGetAttachmentDataInMemory.mockRejectedValue(new Error('download failure'));
        const remote = await loadAttachmentData({
            item: makeAttachment({ key: 'REMOTE03' }),
            source: { kind: 'remote', filePath: 'remote:k:1-REMOTE03-v1', isRemoteOnly: true },
        });
        expect(remote).toMatchObject({ kind: 'error', code: 'download_failed' });
    });

    it('flags a 404 as permanent and does not request the same file again', async () => {
        const item = makeAttachment({ key: 'MISSING1' });
        const source = { kind: 'remote', filePath: 'remote:k:1-MISSING1-v1', isRemoteOnly: true } as const;
        const onRemoteDownloadFailure = vi.fn();
        mockGetAttachmentDataInMemory.mockRejectedValue(new PermanentDownloadError('File not found on server (404)'));

        const first = await loadAttachmentData({ item, source, onRemoteDownloadFailure });
        const second = await loadAttachmentData({ item, source, onRemoteDownloadFailure });

        expect(first).toMatchObject({ kind: 'error', code: 'download_failed', permanent: true });
        expect(second).toMatchObject({ kind: 'error', code: 'download_failed', permanent: true });
        expect(isRemoteFileMissingError((second as { error?: unknown }).error)).toBe(true);
        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(1);
        expect(onRemoteDownloadFailure).toHaveBeenCalledTimes(2);
    });

    it('requests a file again once its item version changes after a 404', async () => {
        const source = { kind: 'remote', filePath: 'remote:k:1-MISSING2-v1', isRemoteOnly: true } as const;
        mockGetAttachmentDataInMemory.mockRejectedValueOnce(new PermanentDownloadError('File not found on server (404)'));

        await loadAttachmentData({ item: makeAttachment({ key: 'MISSING2', version: 1 }), source });
        const synced = await loadAttachmentData({ item: makeAttachment({ key: 'MISSING2', version: 2 }), source });

        expect(synced).toEqual({ kind: 'ok', data: new Uint8Array([1, 2, 3]) });
        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(2);
    });

    it('still requests a duplicate attachment that shares the missing file hash', async () => {
        const source = { kind: 'remote', filePath: 'remote:h:shared-hash', isRemoteOnly: true } as const;
        mockGetAttachmentDataInMemory.mockRejectedValueOnce(new PermanentDownloadError('File not found on server (404)'));

        await loadAttachmentData({ item: makeAttachment({ key: 'DUPEA001', attachmentSyncedHash: 'shared-hash' }), source });
        const duplicate = await loadAttachmentData({
            item: makeAttachment({ key: 'DUPEB001', attachmentSyncedHash: 'shared-hash' }),
            source,
        });

        expect(duplicate).toEqual({ kind: 'ok', data: new Uint8Array([1, 2, 3]) });
        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(2);
    });

    it('requests the file again after an explicit retry forgets the 404', async () => {
        const item = makeAttachment({ key: 'RETRY001' });
        const source = { kind: 'remote', filePath: 'remote:k:1-RETRY001-v1', isRemoteOnly: true } as const;
        mockGetAttachmentDataInMemory.mockRejectedValueOnce(new PermanentDownloadError('File not found on server (404)'));

        await loadAttachmentData({ item, source });
        forgetRemoteFileMissing(1, 'RETRY001');
        const retried = await loadAttachmentData({ item, source });

        expect(retried).toEqual({ kind: 'ok', data: new Uint8Array([1, 2, 3]) });
        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(2);
    });

    it('shares remembered 404s through the plugin instance, so every bundle sees them', async () => {
        const shared = new Map<string, number>();
        const previousBeaver = (globalThis as any).Zotero.Beaver;
        (globalThis as any).Zotero.Beaver = { data: { env: 'production' }, ...previousBeaver, remoteMissingFiles: shared };
        try {
            const source = { kind: 'remote', filePath: 'remote:k:1-SHARED01-v1', isRemoteOnly: true } as const;
            mockGetAttachmentDataInMemory.mockRejectedValueOnce(new PermanentDownloadError('File not found on server (404)'));
            await loadAttachmentData({ item: makeAttachment({ key: 'SHARED01' }), source });
            expect([...shared.keys()]).toEqual(['1-SHARED01#v1']);

            // An entry another bundle recorded is honored and recognized here.
            shared.set('1-OTHER001#v1', Date.now());
            const other = await loadAttachmentData({
                item: makeAttachment({ key: 'OTHER001' }),
                source: { kind: 'remote', filePath: 'remote:k:1-OTHER001-v1', isRemoteOnly: true },
            });
            expect(other).toMatchObject({ kind: 'error', code: 'download_failed', permanent: true });
            expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(1);

            forgetRemoteFileMissing(1, 'OTHER001');
            expect(shared.has('1-OTHER001#v1')).toBe(false);
        } finally {
            if (previousBeaver === undefined) delete (globalThis as any).Zotero.Beaver;
            else (globalThis as any).Zotero.Beaver = previousBeaver;
        }
    });

    it('does not remember retryable download failures', async () => {
        const item = makeAttachment({ key: 'FLAKY001' });
        const source = { kind: 'remote', filePath: 'remote:k:1-FLAKY001-v1', isRemoteOnly: true } as const;
        mockGetAttachmentDataInMemory.mockRejectedValueOnce(new Error('Network error downloading from ZFS'));

        const failed = await loadAttachmentData({ item, source });
        const retried = await loadAttachmentData({ item, source });

        expect(failed).toMatchObject({ kind: 'error', code: 'download_failed', permanent: false });
        expect(isRemoteFileMissingError((failed as { error?: unknown }).error)).toBe(false);
        expect(retried).toEqual({ kind: 'ok', data: new Uint8Array([1, 2, 3]) });
        expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(2);
    });

    it('returns file_permission_denied when the OS refuses to open a local file', async () => {
        const denied = Object.assign(new Error('Could not open the file at /Dropbox/paper.pdf'), { name: 'NotAllowedError' });
        (globalThis as any).IOUtils.read.mockRejectedValue(denied);
        const local = await loadAttachmentData({
            item: makeAttachment(),
            source: { kind: 'local', filePath: '/Dropbox/paper.pdf', isRemoteOnly: false },
        });
        expect(local).toMatchObject({ kind: 'error', code: 'file_permission_denied', error: denied });
    });

    it.each([
        ['zotero-total', () => { Zotero.Attachments.getTotalFileSize = vi.fn().mockRejectedValue(
            Object.assign(new Error('Could not get info for /Dropbox'), { name: 'NotAllowedError' })) as any; }],
        ['stat', () => { (globalThis as any).IOUtils.stat.mockRejectedValue(
            Object.assign(new Error('Could not stat /Dropbox/paper.pdf'), { name: 'NotAllowedError' })); }],
    ] as const)('returns file_permission_denied when the OS refuses the %s size check', async (strategy, deny) => {
        deny();

        const result = await resolveAttachmentFileSource({ item: makeAttachment(), localSizeStrategy: strategy });

        expect(result).toEqual({ kind: 'error', code: 'file_permission_denied' });
    });

    it('still throws a size-check failure that is not an access denial', async () => {
        (globalThis as any).IOUtils.stat.mockRejectedValue(new Error('disk failure'));

        await expect(resolveAttachmentFileSource({ item: makeAttachment(), localSizeStrategy: 'stat' }))
            .rejects.toThrow('disk failure');
    });

    it('recognises access denial from IOUtils and XPCOM readers only', () => {
        expect(isFileAccessDeniedError(Object.assign(new Error('Access denied'), { becauseAccessDenied: true }))).toBe(true);
        expect(isFileAccessDeniedError({ name: 'NS_ERROR_FILE_IS_LOCKED', message: '' })).toBe(true);
        expect(isFileAccessDeniedError(Object.assign(new Error('Could not open'), { name: 'NotAllowedError' }))).toBe(true);
        expect(isFileAccessDeniedError(new Error(
            'Component returned failure code: 0x80520015 (NS_ERROR_FILE_ACCESS_DENIED) [nsIZipReader.open]',
        ))).toBe(true);
        expect(isFileAccessDeniedError({ name: 'NS_ERROR_FILE_ACCESS_DENIED', message: '' })).toBe(true);
        expect(isFileAccessDeniedError(Object.assign(new Error('File not found'), { name: 'NotFoundError' }))).toBe(false);
        expect(isFileAccessDeniedError(new Error('disk failure'))).toBe(false);
        expect(isFileAccessDeniedError('NotAllowedError')).toBe(false);
        expect(isFileAccessDeniedError(null)).toBe(false);
    });

    it('probes a local file for read denial with a one-byte read', async () => {
        const read = (globalThis as any).IOUtils.read;
        read.mockRejectedValueOnce(Object.assign(new Error('Could not open'), { name: 'NotAllowedError' }));
        expect(await isLocalFileReadDenied('/Dropbox/book.epub')).toBe(true);
        expect(read).toHaveBeenLastCalledWith('/Dropbox/book.epub', { maxBytes: 1 });
        read.mockRejectedValueOnce(Object.assign(new Error('File not found'), { name: 'NotFoundError' }));
        expect(await isLocalFileReadDenied('/Dropbox/book.epub')).toBe(false);
        expect(await isLocalFileReadDenied('/storage/book.epub')).toBe(false);
    });

    it('classifies timeouts for path lookup, size check, local read, and remote download', async () => {
        vi.useFakeTimers();
        try {
            const pathTimeout = createTimeoutController(1, 10);
            const pathPromise = resolveAttachmentFileSource({
                item: makeAttachment({ getFilePathAsync: vi.fn(() => new Promise(() => {})) }),
                localSizeStrategy: 'stat',
                signal: pathTimeout.signal,
                throwIfTimedOut: pathTimeout.throwIfTimedOut,
            });
            const pathExpectation = expect(pathPromise).rejects.toBeInstanceOf(TimeoutError);
            await vi.advanceTimersByTimeAsync(1000);
            await pathExpectation;
            pathTimeout.dispose();

            const sizeTimeout = createTimeoutController(1, 10);
            (globalThis as any).IOUtils.stat.mockImplementation(() => new Promise(() => {}));
            const sizePromise = resolveAttachmentFileSource({
                item: makeAttachment({ getFilePathAsync: vi.fn().mockResolvedValue('/storage/test.txt') }),
                localSizeStrategy: 'stat',
                signal: sizeTimeout.signal,
                throwIfTimedOut: sizeTimeout.throwIfTimedOut,
            });
            const sizeExpectation = expect(sizePromise).rejects.toBeInstanceOf(TimeoutError);
            await vi.advanceTimersByTimeAsync(1000);
            await sizeExpectation;
            sizeTimeout.dispose();

            const readTimeout = createTimeoutController(1, 10);
            (globalThis as any).IOUtils.read.mockImplementation(() => new Promise(() => {}));
            const readPromise = loadAttachmentData({
                item: makeAttachment(),
                source: { kind: 'local', filePath: '/storage/test.txt', isRemoteOnly: false },
                signal: readTimeout.signal,
                throwIfTimedOut: readTimeout.throwIfTimedOut,
            });
            const readExpectation = expect(readPromise).rejects.toBeInstanceOf(TimeoutError);
            await vi.advanceTimersByTimeAsync(1000);
            await readExpectation;
            readTimeout.dispose();

            const remoteTimeout = createTimeoutController(1, 10);
            mockGetAttachmentDataInMemory.mockImplementation(() => new Promise(() => {}));
            const remotePromise = loadAttachmentData({
                item: makeAttachment({ key: 'REMOTE04' }),
                source: { kind: 'remote', filePath: 'remote:k:1-REMOTE04-v1', isRemoteOnly: true },
                signal: remoteTimeout.signal,
                throwIfTimedOut: remoteTimeout.throwIfTimedOut,
            });
            const remoteExpectation = expect(remotePromise).rejects.toBeInstanceOf(TimeoutError);
            await vi.advanceTimersByTimeAsync(1000);
            await remoteExpectation;
            remoteTimeout.dispose();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('remote attachment cache lifecycle', () => {
    const remote = (key: string) => ({
        item: makeAttachment({ key }),
        source: { kind: 'remote' as const, filePath: 'remote:' + key, isRemoteOnly: true as const },
    });

    it('expires idle bytes with one timer, extending only the file read again', async () => {
        vi.useFakeTimers();
        vi.resetModules();
        const cache = await import('../../../src/services/documentExtraction/attachmentSource');
        try {
            mockGetAttachmentDataInMemory.mockClear().mockResolvedValue(new Uint8Array([1]));
            const a = remote('a');
            await Promise.all([cache.loadAttachmentData(a), cache.loadAttachmentData(a), cache.loadAttachmentData(remote('b'))]);
            expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(2);
            expect(vi.getTimerCount()).toBe(1);
            vi.advanceTimersByTime(119_000);
            await cache.loadAttachmentData(a);
            vi.advanceTimersByTime(1000);
            expect(vi.getTimerCount()).toBe(1);
            vi.advanceTimersByTime(119_000);
            expect(vi.getTimerCount()).toBe(0);
            // Rewind the clock so a stale entry still in the map would hit.
            vi.setSystemTime(Date.now() - 119_500);
            await cache.loadAttachmentData(a);
            await cache.loadAttachmentData(remote('b'));
            expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(4);
        } finally {
            cache.disposeRemoteAttachmentCache();
            vi.useRealTimers();
        }
    });

    it('cancels expiry and does not re-admit late downloads after disposal', async () => {
        vi.useFakeTimers();
        vi.resetModules();
        const cache = await import('../../../src/services/documentExtraction/attachmentSource');
        try {
            const bytes = new Uint8Array([1]);
            mockGetAttachmentDataInMemory.mockClear().mockResolvedValue(bytes);
            await cache.loadAttachmentData(remote('a'));
            let finish!: (value: Uint8Array) => void;
            mockGetAttachmentDataInMemory.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
            const late = cache.loadAttachmentData(remote('b'));
            cache.disposeRemoteAttachmentCache();
            finish(bytes);
            expect(await late).toEqual({ kind: 'ok', data: bytes });
            expect(vi.getTimerCount()).toBe(0);
            await cache.loadAttachmentData(remote('a'));
            await cache.loadAttachmentData(remote('b'));
            expect(mockGetAttachmentDataInMemory).toHaveBeenCalledTimes(4);
            expect(vi.getTimerCount()).toBe(0);
        } finally {
            vi.useRealTimers();
        }
    });
});
