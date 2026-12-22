import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/utils/prefs', () => ({
    getPref: vi.fn(() => false),
}));

vi.mock('../../../../src/utils/webAPI', () => ({
    isAttachmentAvailableRemotely: vi.fn(() => false),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

vi.mock('@beaver/agent-core/transport/attachmentLimits', () => ({
    effectiveMaxFileSizeMB: vi.fn(() => 50),
}));

const { maybeEnqueueOcrJobMock, mockGetMetadata, mockAnalyzeOCRNeeds, mockLoadAttachmentData, mockRecentlyMissing } = vi.hoisted(() => ({
    mockRecentlyMissing: vi.fn(() => false),
    maybeEnqueueOcrJobMock: vi.fn(),
    mockGetMetadata: vi.fn(),
    mockAnalyzeOCRNeeds: vi.fn(),
    mockLoadAttachmentData: vi.fn(),
}));

vi.mock('../../../../src/services/documentExtraction/attachmentSource', async () => {
    const { getPref } = await import('../../../../src/utils/prefs');
    const { isAttachmentAvailableRemotely } = await import('../../../../src/utils/webAPI');
    return {
        loadAttachmentData: mockLoadAttachmentData,
        wasRemoteFileRecentlyMissing: mockRecentlyMissing,
        isRemoteAccessAvailable: (item: Zotero.Item) =>
            !!getPref('accessRemoteFiles') && isAttachmentAvailableRemotely(item),
    };
});

vi.mock('../../../../src/services/ocr/enqueueOcr', () => ({
    maybeEnqueueOcrJob: maybeEnqueueOcrJobMock,
    requestOcrTicket: vi.fn(),
}));

// Mock only the worker facade; extraction error classification stays real.
vi.mock('../../../../src/beaver-extract', async (importActual) => {
    const actual = await importActual<typeof import('../../../../src/beaver-extract')>();
    return {
        ...actual,
        BeaverExtractor: vi.fn().mockImplementation(() => ({
            getMetadata: mockGetMetadata,
            analyzeOCRNeeds: mockAnalyzeOCRNeeds,
        })),
    };
});

import { getAttachmentInfo } from '../../../../src/services/documentExtraction/attachmentInfo';
import { ExtractionError, ExtractionErrorCode } from '../../../../src/beaver-extract';
import { getPref } from '../../../../src/utils/prefs';
import { isAttachmentAvailableRemotely } from '../../../../src/utils/webAPI';

type AttachmentItem = Parameters<typeof getAttachmentInfo>[0];

type MockAttachmentOptions = {
    key?: string;
    contentType?: string;
    filePath?: string | null;
    linkMode?: number;
    itemDataLoaded?: boolean;
    childItemsLoaded?: boolean;
    filename?: string;
    isGroup?: boolean;
};

function makeAttachment(options: MockAttachmentOptions = {}): AttachmentItem {
    const contentType = options.contentType ?? 'application/pdf';
    const filePath = Object.prototype.hasOwnProperty.call(options, 'filePath')
        ? options.filePath
        : '/tmp/paper.pdf';
    return {
        libraryID: 1,
        key: options.key ?? 'ATTACH1',
        parentKey: 'PARENT1',
        attachmentFilename: options.filename ?? 'paper.pdf',
        attachmentContentType: contentType,
        attachmentLinkMode: options.linkMode ?? 0,
        _loaded: { itemData: options.itemDataLoaded ?? true, childItems: options.childItemsLoaded ?? true },
        loadDataType: vi.fn(async () => {}),
        isAttachment: vi.fn(() => true),
        isTopLevelItem: vi.fn(() => true),
        isPDFAttachment: vi.fn(() => contentType === 'application/pdf'),
        isFileAttachment: vi.fn(() => true),
        isStoredFileAttachment: vi.fn(() => (options.linkMode ?? 0) !== 2),
        library: { isGroup: !!options.isGroup, libraryType: options.isGroup ? 'group' : 'user' },
        numAnnotations: vi.fn(() => 1),
        getDisplayTitle: vi.fn(() => 'Attachment title'),
        getField: vi.fn(() => 'Attachment title'),
        getFilePathAsync: vi.fn(async () => filePath),
    } as unknown as AttachmentItem;
}

const getEnabledForLibrary = vi.fn(() => true);

/** Zotero sync set up, with file syncing on for every library unless a test says otherwise. */
function mockZoteroSync(): void {
    (globalThis as any).Zotero.Users = { getCurrentUserID: vi.fn(() => 42) };
    (globalThis as any).Zotero.Sync.Storage = { Local: { getEnabledForLibrary } };
    getEnabledForLibrary.mockReturnValue(true);
}

describe('getAttachmentInfo', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockZoteroSync();
        (globalThis as any).Zotero.Beaver = {};
        (globalThis as any).IOUtils.stat = vi.fn().mockResolvedValue({ size: 1024 });
        vi.mocked(getPref).mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(false);
    });

    it('maps cached encrypted PDF metadata to an unreadable status code', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: 'encrypted', pageCount: null })),
            },
        };

        const info = await getAttachmentInfo(makeAttachment(), { includeAnnotationsCount: true });

        expect(info).toMatchObject({
            attachment_id: '1-ATTACH1',
            parent_item_id: '1-PARENT1',
            content_kind: 'pdf',
            status: 'unreadable',
            status_code: 'pdf_encrypted',
            page_count: null,
            annotations_count: 1,
        });
    });

    it('maps cached no-text-layer PDF metadata to pdf_needs_ocr with page count', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: 'no_text_layer', pageCount: 7 })),
            },
        };

        const info = await getAttachmentInfo(makeAttachment());

        expect(info.status).toBe('unreadable');
        expect(info.status_code).toBe('pdf_needs_ocr');
        expect(info.page_count).toBe(7);
        expect(info.ocr_reason).toBe('not_available');
        expect(info.status_reason).toBeUndefined();
    });

    it.each([
        ['eligible', { ocrConsented: true, ocrMaxPages: 500 }, 'readable', undefined],
        ['without the OCR upload consent', { ocrConsented: false, ocrMaxPages: 500 }, 'unreadable', 'off'],
        ['over the OCR page limit', { ocrConsented: true, ocrMaxPages: 5 }, 'unreadable', 'too_many_pages'],
        ['over the OCR page limit, without consent', { ocrConsented: false, ocrMaxPages: 5 }, 'unreadable', 'too_many_pages'],
    ])('reports a scan the account may OCR as readable, and others with the reason: %s', async (_case, ocr, status, reason) => {
        (globalThis as any).Zotero.Beaver = {
            hasOcrEntitlement: true,
            libraryScopeInitialized: true,
            searchableLibraryIds: [1],
            ...ocr,
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: 'no_text_layer', pageCount: 7 })),
            },
        };

        const info = await getAttachmentInfo(makeAttachment());

        expect(info.status).toBe(status);
        expect(info.page_count).toBe(7);
        if (reason) {
            expect(info.status_code).toBe('pdf_needs_ocr');
            expect(info.ocr_reason).toBe(reason);
            expect(info.status_reason).toBeUndefined();
        } else {
            expect(info.status_code).toBeUndefined();
        }
    });

    it('reports a scan whose OCR failed for good as unreadable, with the reason', async () => {
        const db = {
            getAttachmentProcessingState: vi.fn(async () => ({ ocrStatus: 'failed', fileHash: 'h1' })),
            isDocumentProcessingPermanentlyFailed: vi.fn(async () => true),
            getDocumentProcessingFailure: vi.fn(async () => ({ lastError: 'ocr_no_text: OCR produced no usable text layer' })),
        };
        (globalThis as any).Zotero.Beaver = {
            hasOcrEntitlement: true, ocrConsented: true, ocrMaxPages: 500,
            libraryScopeInitialized: true, searchableLibraryIds: [1], db,
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: 'no_text_layer', pageCount: 7 })),
            },
        };

        const info = await getAttachmentInfo(makeAttachment());

        expect(info).toMatchObject({
            status: 'unreadable',
            status_code: 'pdf_needs_ocr',
            ocr_reason: 'failed',
        });
        expect(db.isDocumentProcessingPermanentlyFailed).toHaveBeenCalledWith('h1', 'ocr', expect.any(String));

        // A failure that is not permanent (a dead-lettered transient one) leaves the scan readable.
        db.isDocumentProcessingPermanentlyFailed.mockResolvedValue(false);
        expect((await getAttachmentInfo(makeAttachment())).status).toBe('readable');
    });

    it('does not enqueue OCR for a cached scan without enqueueOcrIfNeeded', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: 'no_text_layer', pageCount: 7 })),
            },
        };

        await getAttachmentInfo(makeAttachment());

        expect(maybeEnqueueOcrJobMock).not.toHaveBeenCalled();
    });

    it('never enqueues OCR for a cached scan', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: 'no_text_layer', pageCount: 7 })),
            },
        };

        await getAttachmentInfo(makeAttachment());

        expect(maybeEnqueueOcrJobMock).not.toHaveBeenCalled();
    });

    it('does not enqueue OCR for a cached readable PDF even with enqueueOcrIfNeeded', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: null, pageCount: 5 })),
            },
        };

        await getAttachmentInfo(makeAttachment());

        expect(maybeEnqueueOcrJobMock).not.toHaveBeenCalled();
    });

    it('reports a stored file with no known server copy as file_not_on_server', async () => {
        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({
            content_kind: 'pdf',
            status: 'unreadable',
            status_code: 'file_not_on_server',
        });
        expect(info.status_reason).toContain('no record of a copy');
    });

    it('lists a stored file Zotero has not marked as remote as readable when a read would download it', async () => {
        vi.mocked(getPref).mockImplementation((pref) => pref === 'accessRemoteFiles');

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({ content_kind: 'pdf', status: 'readable', page_count: null });
        expect(info.status_code).toBeUndefined();
    });

    it('reports a file remote storage just answered 404 for as file_not_on_server', async () => {
        vi.mocked(getPref).mockImplementation((pref) => pref === 'accessRemoteFiles');
        mockRecentlyMissing.mockReturnValueOnce(true).mockReturnValueOnce(true);

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({ status: 'unreadable', status_code: 'file_not_on_server' });
        expect(info.status_reason).toContain('remote storage has no copy');
    });

    it('reports a missing linked file as linked_file_missing', async () => {
        const info = await getAttachmentInfo(makeAttachment({ filePath: null, linkMode: 2 }));

        expect(info).toMatchObject({ status: 'unreadable', status_code: 'linked_file_missing' });
        expect(info.status_reason).toContain('relink');
    });

    it('reports file syncing turned off for My Library as file_sync_disabled', async () => {
        getEnabledForLibrary.mockReturnValue(false);

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({ status: 'unreadable', status_code: 'file_sync_disabled' });
        expect(info.status_reason).toContain('My Library');
    });

    it('reports file syncing turned off for groups as group_file_sync_disabled', async () => {
        getEnabledForLibrary.mockReturnValue(false);

        const info = await getAttachmentInfo(makeAttachment({ filePath: null, isGroup: true }));

        expect(info).toMatchObject({ status: 'unreadable', status_code: 'group_file_sync_disabled' });
        expect(info.status_reason).toContain('group libraries');
    });

    it('reports a remote file with remote access turned off as file_not_local_remote with the fix', async () => {
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({ status: 'unreadable', status_code: 'file_not_local_remote' });
        expect(info.status_reason).toContain('Access Remote Files');
    });

    it('reports a missing file without Zotero sync as file_not_local', async () => {
        (globalThis as any).Zotero.Users.getCurrentUserID.mockReturnValue(null);

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({ status: 'unreadable', status_code: 'file_not_local' });
    });

    it('reports a stale local path as unreadable when remote access is unavailable', async () => {
        (globalThis as any).IOUtils.stat.mockRejectedValueOnce(new Error('not found'));

        const info = await getAttachmentInfo(makeAttachment({ filePath: '/tmp/missing.pdf' }));

        expect(info).toMatchObject({
            content_kind: 'pdf',
            status: 'unreadable',
            status_code: 'file_not_on_server',
        });
    });

    it('falls back from a stale local path to remote access when enabled', async () => {
        (globalThis as any).IOUtils.stat.mockRejectedValueOnce(new Error('not found'));
        vi.mocked(getPref).mockImplementation((pref) => pref === 'accessRemoteFiles');
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'text/plain', filePath: '/tmp/missing.txt' }),
            { nonPdfReadableEnabled: true },
        );

        expect(info).toMatchObject({
            content_kind: 'text',
            status: 'readable',
        });
        expect(info.status_code).toBeUndefined();
    });

    it('flags a Beaver table, and only a Beaver table, with is_table', async () => {
        const snapshot = (url: string) => Object.assign(
            makeAttachment({ contentType: 'text/html', linkMode: 1, filename: 'page.html', filePath: '/tmp/page.html' }),
            {
                isTopLevelItem: vi.fn(() => true),
                getField: vi.fn((field: string) => (field === 'url' ? url : 'A title')),
            },
        );
        (globalThis as any).Zotero.Attachments = { ...(globalThis as any).Zotero.Attachments, LINK_MODE_IMPORTED_URL: 1 };

        const table = await getAttachmentInfo(snapshot('beaver://table/ATTACH1'));
        const page = await getAttachmentInfo(snapshot('https://example.org/page'));

        expect(table).toMatchObject({
            is_table: true,
            status: 'unreadable',
            status_reason: 'This is a Beaver table, not a document. Read it with read_table.',
        });
        expect(page.is_table).toBeUndefined();
        expect(page.status).toBe('readable');
        expect((await getAttachmentInfo(makeAttachment())).is_table).toBeUndefined();
    });

    it('reports EPUB attachments as readable without nonPdfReadableEnabled', async () => {
        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: '/tmp/book.epub' }),
        );

        expect(info).toMatchObject({
            content_kind: 'epub',
            status: 'readable',
            page_count: null,
        });
        expect(info.status_code).toBeUndefined();
    });

    it('reports the cached EPUB page count as page_count', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({
                    contentKind: 'epub',
                    errorCode: null,
                    documentMetadata: {
                        content_kind: 'epub',
                        sectionCount: 3,
                        pageCount: 12,
                        sections: [],
                    },
                })),
            },
        };

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: '/tmp/book.epub' }),
        );

        expect(info).toMatchObject({
            content_kind: 'epub',
            status: 'readable',
            page_count: 12,
        });
    });

    it('falls back to EPUB section count for older cache rows without pageCount', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({
                    contentKind: 'epub',
                    errorCode: null,
                    documentMetadata: { content_kind: 'epub', sectionCount: 5, sections: [] },
                })),
            },
        };

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: '/tmp/book.epub' }),
        );

        expect(info).toMatchObject({
            content_kind: 'epub',
            status: 'readable',
            page_count: 5,
        });
    });

    it('reports a cached section-less EPUB as unreadable', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({
                    contentKind: 'epub',
                    errorCode: null,
                    documentMetadata: { content_kind: 'epub', sectionCount: 0, sections: [] },
                })),
            },
        };

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: '/tmp/book.epub' }),
        );

        expect(info).toMatchObject({
            content_kind: 'epub',
            status: 'unreadable',
            status_code: 'epub_invalid',
            page_count: 0,
        });
    });

    it('reports a cached zero-text EPUB (image-only) as unreadable', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({
                    contentKind: 'epub',
                    errorCode: null,
                    documentMetadata: {
                        content_kind: 'epub',
                        sectionCount: 8,
                        sections: [],
                        extractedTextChars: 0,
                    },
                })),
            },
        };

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: '/tmp/book.epub' }),
        );

        expect(info).toMatchObject({
            content_kind: 'epub',
            status: 'unreadable',
            status_code: 'epub_no_text',
            page_count: 8,
        });
    });

    it('keeps an older cached EPUB row without text diagnostics readable', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({
                    contentKind: 'epub',
                    errorCode: null,
                    documentMetadata: {
                        content_kind: 'epub',
                        sectionCount: 5,
                        pageCount: 9,
                        sections: [],
                    },
                })),
            },
        };

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: '/tmp/book.epub' }),
        );

        expect(info).toMatchObject({
            content_kind: 'epub',
            status: 'readable',
            page_count: 9,
        });
    });

    it('reports the cached snapshot synthetic page count as page_count', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({
                    contentKind: 'snapshot',
                    errorCode: null,
                    documentMetadata: {
                        content_kind: 'snapshot',
                        sectionCount: 1,
                        pageCount: 12,
                        sections: [],
                        extractedTextChars: 100,
                    },
                })),
            },
        };

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'text/html', filePath: '/tmp/snapshot.html' }),
        );

        expect(info).toMatchObject({
            content_kind: 'snapshot',
            status: 'readable',
            page_count: 12,
        });
    });

    it('reports unknown snapshot page_count when cached snapshot metadata lacks pageCount', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({
                    contentKind: 'snapshot',
                    errorCode: null,
                    documentMetadata: {
                        content_kind: 'snapshot',
                        sectionCount: 1,
                        sections: [],
                        extractedTextChars: 100,
                    },
                })),
            },
        };

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'text/html', filePath: '/tmp/snapshot.html' }),
        );

        expect(info).toMatchObject({
            content_kind: 'snapshot',
            status: 'readable',
            page_count: null,
        });
    });

    it('lists a remote-only EPUB as readable when a read may download it', async () => {
        vi.mocked(getPref).mockImplementation((pref) => pref === 'accessRemoteFiles');
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: null }),
        );

        expect(info).toMatchObject({ content_kind: 'epub', status: 'readable', page_count: null });
        expect(info.status_code).toBeUndefined();
    });

    it('lists a remote-only snapshot as readable when a read may download it', async () => {
        vi.mocked(getPref).mockImplementation((pref) => pref === 'accessRemoteFiles');
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'text/html', filePath: null, linkMode: 1, filename: 'page.html' }),
        );

        expect(info).toMatchObject({ content_kind: 'snapshot', status: 'readable' });
    });

    it('reports a remote-only snapshot as unreadable when file syncing is off for its group', async () => {
        vi.mocked(getPref).mockImplementation((pref) => pref === 'accessRemoteFiles');
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);
        getEnabledForLibrary.mockReturnValue(false);

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'text/html', filePath: null, linkMode: 1, filename: 'page.html', isGroup: true }),
        );

        expect(info).toMatchObject({
            content_kind: 'snapshot',
            status: 'unreadable',
            status_code: 'group_file_sync_disabled',
        });
    });

    it('maps a cached EPUB error row to epub_invalid', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({
                    contentKind: 'epub',
                    errorCode: 'extraction_failed',
                    documentMetadata: null,
                })),
            },
        };

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: '/tmp/book.epub' }),
        );

        expect(info).toMatchObject({
            content_kind: 'epub',
            status: 'unreadable',
            status_code: 'epub_invalid',
        });
    });

    it('reports a missing local EPUB file as unreadable', async () => {
        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'application/epub+zip', filePath: null }),
        );

        expect(info).toMatchObject({
            content_kind: 'epub',
            status: 'unreadable',
            status_code: 'file_not_on_server',
        });
    });

    it('loads item data on demand when only primary data is loaded', async () => {
        // One-off callers (annotation actions, dev endpoints) pass items from
        // getByLibraryAndKeyAsync without itemData; the title read must not
        // throw "Item data not loaded".
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: null, pageCount: 3 })),
            },
        };
        const attachment = makeAttachment({ itemDataLoaded: false });

        const info = await getAttachmentInfo(attachment);

        expect((attachment as any).loadDataType).toHaveBeenCalledWith('itemData');
        expect(info.title).toBe('Attachment title');
    });

    it('loads child items on demand before counting annotations', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: null, pageCount: 3 })),
            },
        };
        const attachment = makeAttachment({ childItemsLoaded: false });

        const info = await getAttachmentInfo(attachment, { includeAnnotationsCount: true });

        expect((attachment as any).loadDataType).toHaveBeenCalledWith('childItems');
        expect(info.annotations_count).toBe(1);
    });

    it('skips the item data load when it is already loaded', async () => {
        (globalThis as any).Zotero.Beaver = {
            documentCache: {
                getMetadata: vi.fn(async () => ({ contentKind: 'pdf', errorCode: null, pageCount: 3 })),
            },
        };
        const attachment = makeAttachment();

        await getAttachmentInfo(attachment);

        expect((attachment as any).loadDataType).not.toHaveBeenCalled();
    });

    it('allows remote readable text attachments when remote access is enabled', async () => {
        vi.mocked(getPref).mockImplementation((pref) => pref === 'accessRemoteFiles');
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);

        const info = await getAttachmentInfo(
            makeAttachment({ contentType: 'text/plain', filePath: null }),
            { nonPdfReadableEnabled: true },
        );

        expect(info).toMatchObject({
            content_kind: 'text',
            status: 'readable',
        });
        expect(info.status_code).toBeUndefined();
    });
});

describe('getAttachmentInfo PDF analysis retry', () => {
    // Advance the backoff clock only in cases that actually need retries.
    async function analyzeWithRetries() {
        vi.useFakeTimers();
        try {
            const result = getAttachmentInfo(makeAttachment());
            await vi.runAllTimersAsync();
            return await result;
        } finally {
            vi.useRealTimers();
        }
    }

    function staleWorkerError(): Error {
        // Match the cross-bundle error shape used by retry classification.
        return Object.assign(new Error('stale worker: worker.onerror'), {
            name: 'StaleWorkerError',
        });
    }

    beforeEach(() => {
        vi.clearAllMocks();
        // Reset mock implementations and once-queues.
        mockGetMetadata.mockReset();
        mockAnalyzeOCRNeeds.mockReset();
        // No document cache means the full worker analysis path runs.
        (globalThis as any).Zotero.Beaver = {};
        (globalThis as any).IOUtils.stat = vi.fn().mockResolvedValue({ size: 1024 });
        (globalThis as any).IOUtils.read = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]));
        vi.mocked(getPref).mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(false);
    });

    it('re-runs after a transient worker failure, then succeeds', async () => {
        mockGetMetadata
            .mockRejectedValueOnce(staleWorkerError())
            .mockResolvedValueOnce({ pageCount: 44, pageLabels: {}, pages: null });
        mockAnalyzeOCRNeeds.mockResolvedValue({ needsOCR: false });

        const info = await analyzeWithRetries();

        expect(info).toMatchObject({ content_kind: 'pdf', status: 'readable', page_count: 44 });
        expect(info.status_code).toBeUndefined();
        expect(mockGetMetadata).toHaveBeenCalledTimes(2);
    });

    it('treats a persistently transient worker failure as readable, not rejected', async () => {
        mockGetMetadata.mockRejectedValue(staleWorkerError());

        const info = await analyzeWithRetries();

        // Worker availability failures should not permanently reject the file.
        expect(info).toMatchObject({ content_kind: 'pdf', status: 'readable', page_count: null });
        expect(info.status_code).toBeUndefined();
        expect(mockGetMetadata).toHaveBeenCalledTimes(3);
    });

    it('retries heap exhaustion once on a fresh worker, then succeeds', async () => {
        mockGetMetadata
            .mockRejectedValueOnce(new ExtractionError(ExtractionErrorCode.HEAP_EXHAUSTION, 'out of memory'))
            .mockResolvedValueOnce({ pageCount: 12, pageLabels: {}, pages: null });
        mockAnalyzeOCRNeeds.mockResolvedValue({ needsOCR: false });

        const info = await analyzeWithRetries();

        expect(info).toMatchObject({ content_kind: 'pdf', status: 'readable', page_count: 12 });
        expect(mockGetMetadata).toHaveBeenCalledTimes(2);
    });

    it('reports a PDF that keeps exhausting the heap as unreadable, not readable', async () => {
        mockGetMetadata.mockRejectedValue(
            new ExtractionError(ExtractionErrorCode.HEAP_EXHAUSTION, 'out of memory'),
        );

        const info = await analyzeWithRetries();

        // Repeated heap exhaustion is reported as a local parser limit.
        expect(info).toMatchObject({
            content_kind: 'pdf',
            status: 'unreadable',
            status_code: 'pdf_parser_crash',
        });
        expect(mockGetMetadata).toHaveBeenCalledTimes(2);
    });

    it('maps a non-transient analysis failure to pdf_analysis_error without retrying', async () => {
        mockGetMetadata.mockRejectedValue(new Error('unexpected boom'));

        const info = await getAttachmentInfo(makeAttachment());

        expect(info).toMatchObject({
            content_kind: 'pdf',
            status: 'unreadable',
            status_code: 'pdf_analysis_error',
        });
        expect(mockGetMetadata).toHaveBeenCalledTimes(1);
    });

    it('does not retry a deterministic encrypted verdict', async () => {
        mockGetMetadata.mockRejectedValue(
            new ExtractionError(ExtractionErrorCode.ENCRYPTED, 'password protected'),
        );

        const info = await getAttachmentInfo(makeAttachment());

        expect(info).toMatchObject({
            content_kind: 'pdf',
            status: 'unreadable',
            status_code: 'pdf_encrypted',
        });
        expect(mockGetMetadata).toHaveBeenCalledTimes(1);
    });

    it('passes an abort signal to both worker analysis calls', async () => {
        mockGetMetadata.mockResolvedValue({ pageCount: 5, pageLabels: {}, pages: null });
        mockAnalyzeOCRNeeds.mockResolvedValue({ needsOCR: false });

        await getAttachmentInfo(makeAttachment());

        expect(mockGetMetadata).toHaveBeenCalledWith(
            expect.any(Uint8Array),
            expect.any(AbortSignal),
        );
        expect(mockAnalyzeOCRNeeds).toHaveBeenCalledWith(
            expect.any(Uint8Array),
            expect.anything(),
            expect.any(AbortSignal),
        );
    });

    it('gives each worker call its own deadline rather than one shared budget', async () => {
        // The busy-age lease the deadline protects is measured per operation, so
        // a document whose metadata and OCR probes are each individually within
        // budget must analyze successfully.
        const signals: (AbortSignal | undefined)[] = [];
        mockGetMetadata.mockImplementation(async (_data: unknown, signal?: AbortSignal) => {
            signals.push(signal);
            return { pageCount: 5, pageLabels: {}, pages: null };
        });
        mockAnalyzeOCRNeeds.mockImplementation(
            async (_data: unknown, _opts: unknown, signal?: AbortSignal) => {
                signals.push(signal);
                return { needsOCR: false };
            },
        );

        const info = await getAttachmentInfo(makeAttachment());

        expect(info).toMatchObject({ content_kind: 'pdf', status: 'readable' });
        expect(signals).toHaveLength(2);
        expect(signals[0]).toBeInstanceOf(AbortSignal);
        expect(signals[1]).toBeInstanceOf(AbortSignal);
        expect(signals[0]).not.toBe(signals[1]);
    });

    it('maps a worker abort (internal deadline) to pdf_analysis_error without retrying', async () => {
        // Simulate the internal deadline firing mid-op: the worker rejects with
        // a non-retriable WorkerAbortError.
        const abortError = Object.assign(new Error('worker operation aborted by caller'), {
            name: 'WorkerAbortError',
        });
        mockGetMetadata.mockRejectedValue(abortError);

        const info = await getAttachmentInfo(makeAttachment());

        expect(info).toMatchObject({
            content_kind: 'pdf',
            status: 'unreadable',
            status_code: 'pdf_analysis_error',
        });
        expect(mockGetMetadata).toHaveBeenCalledTimes(1);
    });

    it('threads a caller-provided signal into the analysis signal', async () => {
        const callerController = new AbortController();
        let observedAborted = false;
        mockGetMetadata.mockImplementation(async (_data: unknown, signal?: AbortSignal) => {
            // Abort via the caller while the worker call is in flight; the
            // effective analysis signal must reflect it synchronously.
            callerController.abort();
            observedAborted = !!signal?.aborted;
            return { pageCount: 5, pageLabels: {}, pages: null };
        });
        mockAnalyzeOCRNeeds.mockResolvedValue({ needsOCR: false });

        await getAttachmentInfo(makeAttachment(), { signal: callerController.signal });

        expect(observedAborted).toBe(true);
    });

    it('propagates an already-aborted caller signal to the analysis calls', async () => {
        const callerController = new AbortController();
        callerController.abort();
        let capturedSignal: AbortSignal | undefined;
        mockGetMetadata.mockImplementation(async (_data: unknown, signal?: AbortSignal) => {
            capturedSignal = signal;
            return { pageCount: 5, pageLabels: {}, pages: null };
        });
        mockAnalyzeOCRNeeds.mockResolvedValue({ needsOCR: false });

        await getAttachmentInfo(makeAttachment(), { signal: callerController.signal });

        expect(capturedSignal?.aborted).toBe(true);
    });
});

describe('getAttachmentInfo for mislabelled documents', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetMetadata.mockReset();
        mockAnalyzeOCRNeeds.mockReset();
        (globalThis as any).Zotero.Beaver = {};
        (globalThis as any).Zotero.Fulltext = { getPages: vi.fn(async () => null) };
        (globalThis as any).Zotero.PDFWorker = {
            getFullText: vi.fn(async () => { throw new Error('Item must be a PDF attachment'); }),
        };
        (globalThis as any).IOUtils.stat = vi.fn().mockResolvedValue({ size: 1024 });
        (globalThis as any).IOUtils.read = vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3]));
        vi.mocked(getPref).mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(false);
    });

    it('analyzes a PDF stored as application/octet-stream like any other PDF', async () => {
        mockGetMetadata.mockResolvedValue({ pageCount: 12, pageLabels: {}, pages: null });
        mockAnalyzeOCRNeeds.mockResolvedValue({ needsOCR: false });

        const info = await getAttachmentInfo(makeAttachment({ contentType: 'application/octet-stream' }));

        expect(info).toMatchObject({ content_kind: 'pdf', status: 'readable', page_count: 12 });
        expect(info.status_reason).toBeUndefined();
    });

    it('reports a mislabelled PDF as readable when Zotero page-count probes reject its type', async () => {
        const info = await getAttachmentInfo(
            makeAttachment({ contentType: '' }),
            { pdfAnalysis: 'lightweight' },
        );

        expect(info).toMatchObject({ content_kind: 'pdf', status: 'readable', page_count: null });
        expect(info.status_code).toBeUndefined();
    });

    it('still reports a canonical PDF as unreadable when both page-count probes fail', async () => {
        const info = await getAttachmentInfo(makeAttachment(), { pdfAnalysis: 'lightweight' });

        expect(info).toMatchObject({ content_kind: 'pdf', status: 'unreadable', status_code: 'pdf_unreadable' });
    });

    it('classifies an EPUB stored as application/epub as an EPUB', async () => {
        const info = await getAttachmentInfo(makeAttachment({
            contentType: 'application/epub',
            filename: 'book.epub',
            filePath: null,
        }));

        expect(info).toMatchObject({ content_kind: 'epub', status: 'unreadable', status_code: 'file_not_on_server' });
    });

    it('keeps a generic file without a document extension unreadable as other', async () => {
        const info = await getAttachmentInfo(makeAttachment({
            contentType: 'application/octet-stream',
            filename: 'data.bin',
        }));

        expect(info).toMatchObject({
            content_kind: 'other',
            status: 'unreadable',
            status_reason: 'Beaver cannot read other attachments.',
        });
    });
});

describe('getAttachmentInfo for remote-only PDFs', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mockGetMetadata.mockReset();
        mockAnalyzeOCRNeeds.mockReset();
        mockLoadAttachmentData.mockReset();
        mockZoteroSync();
        (globalThis as any).Zotero.Beaver = {};
        vi.mocked(getPref).mockImplementation((pref) => pref === 'accessRemoteFiles');
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);
    });

    it('reports a file the server answers 404 for as file_not_on_server', async () => {
        mockLoadAttachmentData.mockResolvedValue({
            kind: 'error',
            code: 'download_failed',
            permanent: true,
            error: new Error('File not found on server (404)'),
        });

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({
            content_kind: 'pdf',
            status: 'unreadable',
            status_code: 'file_not_on_server',
        });
        expect(info.status_reason).toContain('remote storage has no copy');
        expect(mockGetMetadata).not.toHaveBeenCalled();
    });

    it('reports a retryable download failure as download_failed', async () => {
        mockLoadAttachmentData.mockResolvedValue({
            kind: 'error',
            code: 'download_failed',
            permanent: false,
            error: new Error('Network error downloading from ZFS'),
        });

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({ status: 'unreadable', status_code: 'download_failed' });
    });

    it('reports a downloaded file over the size limit as file_too_large', async () => {
        mockLoadAttachmentData.mockResolvedValue({ kind: 'error', code: 'file_too_large', sizeMB: 120, maxMB: 50 });

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({ status: 'unreadable', status_code: 'file_too_large' });
        expect(info.status_reason).toContain('120.0MB');
    });

    it('analyzes the downloaded bytes when the download succeeds', async () => {
        mockLoadAttachmentData.mockResolvedValue({ kind: 'ok', data: new Uint8Array([1, 2, 3]) });
        mockGetMetadata.mockResolvedValue({ pageCount: 9, pageLabels: {}, pages: null });
        mockAnalyzeOCRNeeds.mockResolvedValue({ needsOCR: false });

        const info = await getAttachmentInfo(makeAttachment({ filePath: null }));

        expect(info).toMatchObject({ status: 'readable', page_count: 9 });
        expect(mockLoadAttachmentData).toHaveBeenCalledWith(expect.objectContaining({
            source: expect.objectContaining({ kind: 'remote', isRemoteOnly: true }),
        }));
    });
});
