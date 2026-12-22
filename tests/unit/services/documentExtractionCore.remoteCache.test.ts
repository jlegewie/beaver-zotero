/**
 * `readCachedRemoteDocument`: a read of an EPUB or snapshot that is not on
 * this computer is served from the extraction cached for its remote copy, and
 * only when the cached remote identity names the server's current file.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { isRemoteAccessAvailableMock, getSyncedServerFileVersionMock, recordReadingOutcomeMock } = vi.hoisted(() => ({
    isRemoteAccessAvailableMock: vi.fn(),
    getSyncedServerFileVersionMock: vi.fn(),
    recordReadingOutcomeMock: vi.fn(),
}));

vi.mock('../../../src/services/documentExtraction', async () => {
    const actual = await vi.importActual<typeof import('../../../src/services/documentExtraction')>(
        '../../../src/services/documentExtraction',
    );
    return { ...actual, isRemoteAccessAvailable: isRemoteAccessAvailableMock };
});
vi.mock('../../../src/services/documentFileIdentity', async () => {
    const actual = await vi.importActual<typeof import('../../../src/services/documentFileIdentity')>(
        '../../../src/services/documentFileIdentity',
    );
    return { ...actual, getSyncedServerFileVersion: getSyncedServerFileVersionMock };
});
vi.mock('../../../src/services/documentExtraction/readingOutcome', () => ({
    recordReadingOutcome: recordReadingOutcomeMock,
}));

import { readCachedRemoteDocument } from '../../../src/services/documentExtractionCore';

function makeItem(overrides: Record<string, unknown> = {}) {
    return {
        libraryID: 2,
        key: 'EPUB1234',
        version: 7,
        attachmentSyncedHash: null as string | null,
        getFilePathAsync: vi.fn().mockResolvedValue(false),
        ...overrides,
    } as unknown as Zotero.Item;
}

function document(overrides: Record<string, unknown> = {}) {
    return {
        sectionCount: 1,
        sections: [],
        pageCount: 3,
        diagnostics: { extractedTextChars: 500 },
        ...overrides,
    };
}

function read(item: Zotero.Item, contentKind: 'epub' | 'snapshot' = 'epub', maxPages: number | null = null) {
    return readCachedRemoteDocument({
        source: { kind: 'zotero', item },
        contentKind,
        resolvedKey: '2-EPUB1234',
        contentType: contentKind === 'epub' ? 'application/epub+zip' : 'text/html',
        maxPages,
    });
}

describe('readCachedRemoteDocument', () => {
    let cache: { getEpubResult: ReturnType<typeof vi.fn>; getSnapshotResult: ReturnType<typeof vi.fn> };

    beforeEach(() => {
        vi.clearAllMocks();
        isRemoteAccessAvailableMock.mockReturnValue(true);
        cache = {
            getEpubResult: vi.fn().mockResolvedValue(document()),
            getSnapshotResult: vi.fn().mockResolvedValue(document()),
        };
        (globalThis as any).Zotero.Beaver = { documentCache: cache };
    });

    it('serves a remote-only EPUB from the extraction cached for its remote copy', async () => {
        const result = await read(makeItem());

        expect(result).toMatchObject({
            contentKind: 'epub',
            result: { kind: 'ok', cached: true, contentType: 'application/epub+zip' },
        });
        expect(cache.getEpubResult).toHaveBeenCalledWith(
            { libraryId: 2, zoteroKey: 'EPUB1234' },
            'remote:k:2-EPUB1234-v7',
            expect.objectContaining({ keepOtherSource: true }),
        );
        expect(recordReadingOutcomeMock).toHaveBeenCalledWith(
            expect.objectContaining({ key: 'EPUB1234' }), 'epub', expect.objectContaining({ kind: 'ok' }), expect.any(Number),
        );
    });

    it('serves a remote-only snapshot from the snapshot cache', async () => {
        const result = await read(makeItem(), 'snapshot');

        expect(result).toMatchObject({ contentKind: 'snapshot', result: { kind: 'ok', cached: true } });
        expect(cache.getSnapshotResult).toHaveBeenCalledWith(
            { libraryId: 2, zoteroKey: 'EPUB1234' },
            'remote:k:2-EPUB1234-v7',
            expect.objectContaining({ keepOtherSource: true }),
        );
    });

    it('leaves a file on this computer to the normal read', async () => {
        const result = await read(makeItem({ getFilePathAsync: vi.fn().mockResolvedValue('/storage/EPUB1234/book.epub') }));

        expect(result).toBeNull();
        expect(cache.getEpubResult).not.toHaveBeenCalled();
    });

    it('does not use the remote cache when the remote copy may not be read', async () => {
        isRemoteAccessAvailableMock.mockReturnValue(false);

        await expect(read(makeItem())).resolves.toBeNull();
        expect(cache.getEpubResult).not.toHaveBeenCalled();
    });

    it('misses when no current extraction of the remote copy is cached', async () => {
        cache.getEpubResult.mockResolvedValue(null);

        await expect(read(makeItem())).resolves.toBeNull();
        expect(recordReadingOutcomeMock).not.toHaveBeenCalled();
    });

    it('uses the synced hash as identity while it is the server\'s hash', async () => {
        getSyncedServerFileVersionMock.mockResolvedValue({ md5: 'abc123', mtime: 1 });

        await read(makeItem({ attachmentSyncedHash: 'abc123' }));

        expect(cache.getEpubResult).toHaveBeenCalledWith(
            expect.anything(), 'remote:h:abc123', expect.anything(),
        );
    });

    it('never serves an extraction keyed to a synced hash the server has since replaced', async () => {
        getSyncedServerFileVersionMock.mockResolvedValue({ md5: 'def456', mtime: 1 });

        await expect(read(makeItem({ attachmentSyncedHash: 'abc123' }))).resolves.toBeNull();
        expect(cache.getEpubResult).not.toHaveBeenCalled();
    });

    it('never serves an extraction keyed to a synced hash the server\'s data cannot confirm', async () => {
        getSyncedServerFileVersionMock.mockResolvedValue(null);

        await expect(read(makeItem({ attachmentSyncedHash: 'abc123' }))).resolves.toBeNull();
        expect(cache.getEpubResult).not.toHaveBeenCalled();
    });

    it('applies the read\'s page limit to a cached document', async () => {
        cache.getEpubResult.mockResolvedValue(document({ pageCount: 50 }));

        const result = await read(makeItem(), 'epub', 10);

        expect(result).toMatchObject({ contentKind: 'epub', result: { kind: 'response_error', code: 'too_many_pages' } });
        // A smaller limit than Beaver's own says nothing about the file.
        expect(recordReadingOutcomeMock).not.toHaveBeenCalled();
    });
});
