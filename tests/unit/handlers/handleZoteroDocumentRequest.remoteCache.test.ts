/**
 * A read of an EPUB that is not on this computer is served from
 * the extraction cached for its remote copy before anything is downloaded; a
 * miss downloads the file and extracts it as before.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: { auth: { getSession: vi.fn() } },
}));
vi.mock('../../../react/store', () => ({
    store: { get: vi.fn(), set: vi.fn() },
}));
vi.mock('../../../react/atoms/profile', () => ({
    searchableLibraryIdsAtom: { toString: () => 'searchableLibraryIdsAtom' },
}));
vi.mock('../../../src/services/documentExtraction', async () => {
    const actual = await vi.importActual<typeof import('../../../src/services/documentExtraction')>(
        '../../../src/services/documentExtraction',
    );
    return {
        ...actual,
        resolveToReadableAttachment: vi.fn(),
        validateZoteroItemReference: vi.fn(() => null),
    };
});
vi.mock('../../../src/services/documentExtractionCore', () => ({
    extractAndCacheEpubDocument: vi.fn(),
    extractAndCacheResolvedPdfDocument: vi.fn(),
    extractAndCacheSnapshotDocument: vi.fn(),
    readCachedRemoteDocument: vi.fn(),
}));
vi.mock('../../../src/services/documentExtraction/fileDownload', async () => {
    const actual = await vi.importActual<typeof import('../../../src/services/documentExtraction/fileDownload')>(
        '../../../src/services/documentExtraction/fileDownload',
    );
    return { ...actual, prepareFileForRead: vi.fn() };
});
vi.mock('../../../src/services/documentExtraction/readingOutcome', () => ({
    recordReadingOutcome: vi.fn(),
}));

import { handleZoteroDocumentRequest } from '../../../src/services/agentDataProvider/handleZoteroDocumentRequest';
import { resolveToReadableAttachment } from '../../../src/services/documentExtraction';
import {
    extractAndCacheEpubDocument,
    extractAndCacheResolvedPdfDocument,
    extractAndCacheSnapshotDocument,
    readCachedRemoteDocument,
} from '../../../src/services/documentExtractionCore';
import { prepareFileForRead } from '../../../src/services/documentExtraction/fileDownload';

const epub = {
    content_kind: 'epub',
    schemaVersion: '1',
    sectionCount: 1,
    pageCount: 1,
    sections: [],
    citationIndex: {},
    diagnostics: { extractedTextChars: 10, sourceTextChars: 10, textCoverage: 1 },
};

const okResult = (cached: boolean) => ({
    kind: 'ok' as const,
    cached,
    document: epub,
    contentType: 'application/epub+zip',
    resolvedAttachment: { libraryId: 2, zoteroKey: 'EPUB1234' },
});

function item() {
    return {
        id: 9,
        key: 'EPUB1234',
        libraryID: 2,
        parentItemID: null,
        isAttachment: () => true,
        isTopLevelItem: () => true,
        hasTag: () => false,
        getField: () => '',
        loadAllData: vi.fn().mockResolvedValue(undefined),
        loadDataType: vi.fn().mockResolvedValue(undefined),
        numAnnotations: () => 0,
        attachmentFilename: 'book.epub',
        attachmentContentType: 'application/epub+zip',
    };
}

function read(contentKind: 'epub' | 'snapshot' | 'pdf' = 'epub') {
    vi.mocked(resolveToReadableAttachment).mockImplementation(
        async (resolved: any) => ({
            resolved: true,
            item: resolved,
            key: '2-EPUB1234',
            contentKind,
            contentType: { epub: 'application/epub+zip', snapshot: 'text/html', pdf: 'application/pdf' }[contentKind],
        }) as any,
    );
    return handleZoteroDocumentRequest({
        event: 'zotero_document_request',
        request_id: 'req-remote',
        attachment: { library_id: 2, zotero_key: 'EPUB1234' },
        mode: 'structured',
    }, { fileDownloadRunId: 'run-1' });
}

describe('handleZoteroDocumentRequest with a remote-only EPUB', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).Zotero.Libraries.userLibraryID = 1;
        (globalThis as any).Zotero.Items = {
            getByLibraryAndKeyAsync: vi.fn().mockResolvedValue(item()),
            getAsync: vi.fn().mockResolvedValue(null),
        };
        vi.mocked(prepareFileForRead).mockResolvedValue({ kind: 'ready' });
        vi.mocked(extractAndCacheEpubDocument).mockResolvedValue(okResult(false) as any);
    });

    it('serves the cached extraction of the remote copy without downloading the file', async () => {
        vi.mocked(readCachedRemoteDocument).mockResolvedValue({ contentKind: 'epub', result: okResult(true) } as any);

        const response = await read() as any;

        expect(response.error).toBeUndefined();
        expect(response.content_kind).toBe('epub');
        expect(response.file_download).toBeUndefined();
        expect(prepareFileForRead).not.toHaveBeenCalled();
        expect(extractAndCacheEpubDocument).not.toHaveBeenCalled();
    });

    it('returns a cached document\'s read error without downloading the file', async () => {
        vi.mocked(readCachedRemoteDocument).mockResolvedValue({
            contentKind: 'epub',
            result: {
                kind: 'response_error',
                code: 'no_text_layer',
                message: 'The EPUB file for 2-EPUB1234 contains no extractable text.',
                resolvedAttachment: { libraryId: 2, zoteroKey: 'EPUB1234' },
                contentKind: 'epub',
            },
        });

        const response = await read() as any;

        expect(response.error_code).toBe('no_text_layer');
        expect(prepareFileForRead).not.toHaveBeenCalled();
    });

    it('downloads and extracts the file when no extraction of its remote copy is cached', async () => {
        const fileDownload = { outcome: 'downloaded', flagged: true, library_type: 'group', storage_mode: 'zfs', duration_ms: 5 };
        vi.mocked(readCachedRemoteDocument).mockResolvedValue(null);
        vi.mocked(prepareFileForRead).mockResolvedValue({ kind: 'ready', fileDownload } as any);

        const response = await read() as any;

        expect(prepareFileForRead).toHaveBeenCalledTimes(1);
        expect(extractAndCacheEpubDocument).toHaveBeenCalledTimes(1);
        expect(response.file_download).toEqual(fileDownload);
    });

    it('downloads a remote-only snapshot rather than trusting the extraction cached for its zipped remote copy', async () => {
        vi.mocked(extractAndCacheSnapshotDocument).mockResolvedValue({ kind: 'response_error', code: 'extraction_failed', message: 'x' } as any);

        await read('snapshot');

        expect(readCachedRemoteDocument).not.toHaveBeenCalled();
        expect(prepareFileForRead).toHaveBeenCalledTimes(1);
    });

    it('never looks up a remote extraction for a PDF, which is read from remote storage in memory', async () => {
        vi.mocked(extractAndCacheResolvedPdfDocument).mockResolvedValue({ kind: 'response_error', code: 'extraction_failed', message: 'x' } as any);

        await read('pdf');

        expect(readCachedRemoteDocument).not.toHaveBeenCalled();
        expect(prepareFileForRead).toHaveBeenCalledTimes(1);
    });
});
