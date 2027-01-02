import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AttachmentInfo } from '@beaver/agent-core/extract/document/shared/contentKinds';

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

const {
    getAttachmentInfoMock,
    prepareAttachmentInfoBatchDataMock,
    processAttachmentInfoBatchMock,
} = vi.hoisted(() => ({
    getAttachmentInfoMock: vi.fn(),
    prepareAttachmentInfoBatchDataMock: vi.fn(),
    processAttachmentInfoBatchMock: vi.fn(),
}));

vi.mock('../../../src/services/documentExtraction/attachmentInfo', () => ({
    getAttachmentInfo: getAttachmentInfoMock,
}));

vi.mock('../../../src/services/documentExtraction/attachmentInfoBatch', () => ({
    prepareAttachmentInfoBatchData: prepareAttachmentInfoBatchDataMock,
    processAttachmentInfoBatch: processAttachmentInfoBatchMock,
}));

import { itemValidationManager, resultFromAttachmentInfo, formatValidationOcrLogSuffix, formatRegularItemOcrLogSuffix } from '../../../src/services/itemValidationManager';
import { HARD_ATTACHMENT_LIMITS } from '@beaver/agent-core/transport/attachmentLimits';

type ValidationItem = Parameters<typeof itemValidationManager.validateItem>[0];

function makeAttachment(overrides: Partial<ValidationItem> = {}): ValidationItem {
    return {
        id: 10,
        libraryID: 1,
        key: '2YWA8DTZ',
        attachmentContentType: 'application/pdf',
        attachmentFilename: 'paper.pdf',
        attachmentLinkMode: (globalThis as any).Zotero.Attachments.LINK_MODE_IMPORTED_FILE,
        isAttachment: () => true,
        isRegularItem: () => false,
        isAnnotation: () => false,
        isNote: () => false,
        isInTrash: () => false,
        ...overrides,
    } as unknown as ValidationItem;
}

function makeRegularItem(overrides: Partial<ValidationItem> = {}): ValidationItem {
    return {
        id: 20,
        libraryID: 1,
        key: 'REGITEM1',
        isAttachment: () => false,
        isRegularItem: () => true,
        isAnnotation: () => false,
        isNote: () => false,
        isInTrash: () => false,
        getAttachments: () => [10, 11],
        ...overrides,
    } as unknown as ValidationItem;
}

function attachmentInfo(overrides: Partial<AttachmentInfo> = {}): AttachmentInfo {
    return {
        attachment_id: 'u-2YWA8DTZ',
        library_ref: 'u',
        parent_item_id: null,
        title: 'Paper',
        filename: 'paper.pdf',
        content_kind: 'pdf',
        status: 'readable',
        page_count: 12,
        line_count: null,
        is_primary: false,
        ...overrides,
    };
}

describe('ItemValidationManager unified attachment-info validation', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).Zotero.Libraries.get = vi.fn(() => ({ name: 'Library' }));
        getAttachmentInfoMock.mockResolvedValue(attachmentInfo());
        prepareAttachmentInfoBatchDataMock.mockResolvedValue({ bestAttachmentMap: new Map([[20, 10]]) });
        processAttachmentInfoBatchMock.mockResolvedValue([attachmentInfo()]);
    });

    it('validates standalone attachments through getAttachmentInfo', async () => {
        const item = makeAttachment();

        const result = await itemValidationManager.validateItem(item, {
            searchableLibraryIds: [1],
        });

        expect(result).toMatchObject({
            state: 'readable',
            contentKind: 'pdf',
            pageCount: 12,
        });
        expect(getAttachmentInfoMock).toHaveBeenCalledWith(item, {
            nonPdfReadableEnabled: true,
        });
    });

    it('maps unreadable attachment info to an unreadable validation state', async () => {
        getAttachmentInfoMock.mockResolvedValueOnce(attachmentInfo({
            status: 'unreadable',
            status_code: 'pdf_needs_ocr',
            page_count: 8,
        }));

        const result = await itemValidationManager.validateItem(makeAttachment(), {
            searchableLibraryIds: [1],
        });

        expect(result).toMatchObject({
            state: 'blocked',
            statusCode: 'pdf_needs_ocr',
            contentKind: 'pdf',
            pageCount: 8,
        });
        expect(result.reason).toContain('Select a model with vision support');
    });

    it('keeps a scan OCR cannot read attachable, as pages only, when the setup can view pages', async () => {
        getAttachmentInfoMock.mockResolvedValueOnce(attachmentInfo({
            status: 'unreadable',
            status_code: 'pdf_needs_ocr',
            page_count: 8,
        }));

        const result = await itemValidationManager.validateItem(makeAttachment(), {
            searchableLibraryIds: [1],
            canHandleOCRLocally: true,
        });

        expect(result).toMatchObject({
            state: 'unreadable',
            severity: 'info',
            statusCode: 'pdf_needs_ocr',
            contentKind: 'pdf',
            pageCount: 8,
        });
    });

    it('blocks a scan OCR cannot read when the setup cannot view pages either', async () => {
        getAttachmentInfoMock.mockResolvedValueOnce(attachmentInfo({
            status: 'unreadable',
            status_code: 'pdf_needs_ocr',
            ocr_reason: 'off',
            page_count: 8,
        }));

        const result = await itemValidationManager.validateItem(makeAttachment(), {
            searchableLibraryIds: [1],
            canHandleOCRLocally: false,
        });

        expect(result).toMatchObject({ state: 'blocked', statusCode: 'pdf_needs_ocr' });
    });

    it('blocks image attachments when the selected model lacks vision support', async () => {
        getAttachmentInfoMock.mockResolvedValueOnce(attachmentInfo({
            content_kind: 'image',
            status: 'readable',
            page_count: null,
        }));

        const result = await itemValidationManager.validateItem(makeAttachment({
            attachmentContentType: 'image/png',
            attachmentFilename: 'figure.png',
        }), {
            searchableLibraryIds: [1],
            supportsVision: false,
        });

        expect(result).toMatchObject({
            state: 'blocked',
            statusCode: undefined,
            contentKind: 'image',
        });
        expect(result.reason).toContain('vision');
    });

    it('allows image attachments when the selected model supports vision', async () => {
        getAttachmentInfoMock.mockResolvedValueOnce(attachmentInfo({
            content_kind: 'image',
            status: 'readable',
            page_count: null,
        }));

        const result = await itemValidationManager.validateItem(makeAttachment({
            attachmentContentType: 'image/png',
            attachmentFilename: 'figure.png',
        }), {
            searchableLibraryIds: [1],
            supportsVision: true,
        });

        expect(result).toMatchObject({
            state: 'readable',
            contentKind: 'image',
        });
    });

    it('blocks PDFs over the effective page-count limit', async () => {
        getAttachmentInfoMock.mockResolvedValueOnce(attachmentInfo({
            status: 'readable',
            page_count: HARD_ATTACHMENT_LIMITS.maxPageCount + 1,
        }));

        const result = await itemValidationManager.validateItem(makeAttachment(), {
            searchableLibraryIds: [1],
            canHandleOCRLocally: true,
        });

        expect(result).toMatchObject({
            state: 'blocked',
            severity: 'error',
            contentKind: 'pdf',
            pageCount: HARD_ATTACHMENT_LIMITS.maxPageCount + 1,
            pageLimitExceeded: true,
        });
        expect(result.reason).toContain(`exceeds the ${HARD_ATTACHMENT_LIMITS.maxPageCount}-page limit`);
    });

    it('blocks excluded libraries before reading attachment info', async () => {
        const result = await itemValidationManager.validateItem(makeAttachment(), {
            searchableLibraryIds: [2],
        });

        expect(result).toMatchObject({
            state: 'blocked',
        });
        expect(result.reason).toContain('excluded from Beaver');
        expect(getAttachmentInfoMock).not.toHaveBeenCalled();
    });

    it('validates regular item attachments through processAttachmentInfoBatch', async () => {
        const item = makeRegularItem();
        const unreadable = attachmentInfo({
            attachment_id: 'u-UNREAD1',
            status: 'unreadable',
            status_code: 'epub_no_text',
            content_kind: 'epub',
            page_count: 4,
        });
        processAttachmentInfoBatchMock.mockResolvedValueOnce([
            attachmentInfo(),
            unreadable,
        ]);

        const result = await itemValidationManager.validateRegularItem(item, {
            searchableLibraryIds: [1],
        });

        expect(result).toMatchObject({
            state: 'readable',
        });
        expect(prepareAttachmentInfoBatchDataMock).toHaveBeenCalledWith([item]);
        expect(processAttachmentInfoBatchMock).toHaveBeenCalledWith(item, { bestAttachmentMap: new Map([[20, 10]]) }, {
            nonPdfReadableEnabled: true,
        });
        expect(result.attachmentResults.get('1-2YWA8DTZ')).toMatchObject({
            state: 'readable',
        });
        expect(result.attachmentResults.get('1-UNREAD1')).toMatchObject({
            state: 'blocked',
            severity: 'error',
            statusCode: 'epub_no_text',
        });
        expect(result.attachmentResults.has('u-2YWA8DTZ')).toBe(false);
        expect(result.attachmentResults.has('u-UNREAD1')).toBe(false);
    });

    it('keeps regular items valid when they have no attachments', async () => {
        const result = await itemValidationManager.validateRegularItem(
            makeRegularItem({ getAttachments: () => [] } as Partial<ValidationItem>),
            { searchableLibraryIds: [1] },
        );

        expect(result).toMatchObject({
            state: 'readable',
        });
        expect(result.attachmentResults.size).toBe(0);
        expect(processAttachmentInfoBatchMock).not.toHaveBeenCalled();
    });
});

describe('resultFromAttachmentInfo', () => {
    it('blocks over-page-limit PDFs', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            status: 'readable',
            page_count: HARD_ATTACHMENT_LIMITS.maxPageCount + 1,
        }));

        expect(result).toMatchObject({
            state: 'blocked',
            severity: 'error',
            statusCode: undefined,
            contentKind: 'pdf',
            pageCount: HARD_ATTACHMENT_LIMITS.maxPageCount + 1,
            pageLimitExceeded: true,
        });
        expect(result.reason).toContain(`exceeds the ${HARD_ATTACHMENT_LIMITS.maxPageCount}-page limit`);
    });

    it('blocks over-page-limit EPUBs', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            content_kind: 'epub',
            status: 'readable',
            page_count: HARD_ATTACHMENT_LIMITS.maxPageCount + 1,
        }));

        expect(result).toMatchObject({
            state: 'blocked',
            severity: 'error',
            statusCode: undefined,
            contentKind: 'epub',
            pageCount: HARD_ATTACHMENT_LIMITS.maxPageCount + 1,
            pageLimitExceeded: true,
        });
        expect(result.reason).toContain('EPUB has');
        expect(result.reason).toContain(`exceeds the ${HARD_ATTACHMENT_LIMITS.maxPageCount}-page limit`);
    });

    it('blocks over-page-limit scanned PDFs for length and keeps their status code', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            status: 'unreadable',
            status_code: 'pdf_needs_ocr',
            page_count: HARD_ATTACHMENT_LIMITS.maxPageCount + 1,
        }), { canHandleOCRLocally: true });

        expect(result).toMatchObject({
            state: 'blocked',
            statusCode: 'pdf_needs_ocr',
            pageLimitExceeded: true,
        });
        expect(result.reason).toContain(`exceeds the ${HARD_ATTACHMENT_LIMITS.maxPageCount}-page limit`);
    });

    it('allows EPUBs at or under the page limit', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            content_kind: 'epub',
            status: 'readable',
            page_count: HARD_ATTACHMENT_LIMITS.maxPageCount,
        }));

        expect(result.state).toBe('readable');
    });

    it('blocks scanned PDFs without local OCR support', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            status: 'unreadable',
            status_code: 'pdf_needs_ocr',
            page_count: 8,
        }));

        expect(result).toMatchObject({
            state: 'blocked',
            severity: 'error',
            statusCode: 'pdf_needs_ocr',
        });
        expect(result.reason).toContain('Select a model with vision support');
    });

    it.each([
        ['off', 'This PDF is a scan without a text layer. Reading scanned PDFs with OCR is turned off; it can be turned on in Beaver Settings → Libraries & Files.'],
        ['not_available', 'This PDF is a scan without a text layer, and OCR is not available for it.'],
        ['too_many_pages', 'This PDF is a scan without a text layer, and OCR is not available for it: it has 8 pages, more than the 5 pages OCR accepts.'],
        ['failed', 'This PDF is a scan without a text layer, and OCR could not provide its text.'],
    ] as const)('labels a scan by its OCR reason (%s)', (ocrReason, reason) => {
        (globalThis as any).Zotero.Beaver = { ...(globalThis as any).Zotero.Beaver, ocrMaxPages: 5 };
        const info = attachmentInfo({ status: 'unreadable', status_code: 'pdf_needs_ocr', ocr_reason: ocrReason, page_count: 8 });
        expect(resultFromAttachmentInfo(info)).toMatchObject({ state: 'blocked', reason: 'This PDF is a scan without a text layer. Select a model with vision support to view its pages.' });
        expect(resultFromAttachmentInfo(info, { canHandleOCRLocally: true })).toMatchObject({ state: 'unreadable', severity: 'info', reason, ocrMaxPages: 5 });
    });

    it('keeps scanned PDFs attachable, as pages only, when the setup can view pages', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            status: 'unreadable',
            status_code: 'pdf_needs_ocr',
            page_count: 8,
        }), {
            canHandleOCRLocally: true,
        });

        expect(result).toMatchObject({
            state: 'unreadable',
            severity: 'info',
            statusCode: 'pdf_needs_ocr',
        });
    });

    it('blocks readable images without vision support', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            content_kind: 'image',
            status: 'readable',
            page_count: null,
        }), {
            supportsVision: false,
        });

        expect(result).toMatchObject({
            state: 'blocked',
            severity: 'error',
            contentKind: 'image',
        });
    });

    it('blocks image-only EPUBs', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            content_kind: 'epub',
            status: 'unreadable',
            status_code: 'epub_no_text',
            status_reason: 'EPUB contains no extractable text (image-only or scanned book).',
            page_count: null,
        }));

        expect(result).toMatchObject({
            state: 'blocked',
            severity: 'error',
            statusCode: 'epub_no_text',
            contentKind: 'epub',
        });
        expect(result.reason).toContain('no extractable text');
    });

    it('blocks missing local files before they reach composition', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            status: 'unreadable',
            status_code: 'file_not_local',
        }));

        expect(result).toMatchObject({
            state: 'blocked',
            severity: 'error',
            statusCode: 'file_not_local',
        });
        expect(result.reason).toContain('not available locally');
    });

    it('maps encrypted PDFs to hard unreadable results', () => {
        const result = resultFromAttachmentInfo(attachmentInfo({
            status: 'unreadable',
            status_code: 'pdf_encrypted',
        }));

        expect(result).toMatchObject({
            state: 'unreadable',
            severity: 'error',
            statusCode: 'pdf_encrypted',
        });
        expect(result.reason).toContain('password-protected');
    });
});

describe('formatValidationOcrLogSuffix', () => {
    it('returns empty for non-OCR results', () => {
        expect(formatValidationOcrLogSuffix(
            { state: 'readable', statusCode: undefined },
            { supportsVision: true, canHandleOCRLocally: true },
        )).toBe('');
    });

    it('notes vision admission for readable scanned PDFs', () => {
        expect(formatValidationOcrLogSuffix(
            { state: 'readable', statusCode: 'pdf_needs_ocr' },
            { supportsVision: true, canHandleOCRLocally: true },
        )).toBe(', ocr=required, admitted via vision');
    });

    it('notes plus-tools admission when vision is unavailable', () => {
        expect(formatValidationOcrLogSuffix(
            { state: 'readable', statusCode: 'pdf_needs_ocr' },
            { supportsVision: false, canHandleOCRLocally: true },
        )).toBe(', ocr=required, admitted via plus-tools');
    });

    it('notes blocked scanned PDFs without local OCR support', () => {
        expect(formatValidationOcrLogSuffix(
            { state: 'blocked', statusCode: 'pdf_needs_ocr' },
            { supportsVision: false, canHandleOCRLocally: false },
        )).toBe(', ocr=required, blocked');
    });
});

describe('formatRegularItemOcrLogSuffix', () => {
    it('summarizes only attachments that need OCR', () => {
        const attachmentResults = new Map([
            ['1-READ1', { state: 'readable' as const, statusCode: undefined }],
            ['1-SCAN1', { state: 'readable' as const, statusCode: 'pdf_needs_ocr' }],
        ]);

        expect(formatRegularItemOcrLogSuffix(attachmentResults, {
            supportsVision: true,
            canHandleOCRLocally: true,
        })).toBe(', ocr=[1-SCAN1(ocr=required, admitted via vision)]');
    });
});

describe('itemValidationManager unloaded ancestors', () => {
    const unloaded = () => { throw new Error('Item 1 not yet loaded'); };

    it('reads trash state of a child attachment whose parent is not cached', async () => {
        const savedItems = (globalThis as any).Zotero.Items;
        (globalThis as any).Zotero.Items = {
            getAsync: vi.fn(async () => ({ id: 1, deleted: false, parentID: null })),
        };
        getAttachmentInfoMock.mockResolvedValue(attachmentInfo());
        try {
            const att = makeAttachment({ parentID: 1, deleted: false, isInTrash: unloaded } as any);
            const result = await itemValidationManager.validateItem(att, { searchableLibraryIds: [1] });
            expect(result.state).toBe('readable');
        } finally {
            (globalThis as any).Zotero.Items = savedItems;
        }
    });

    it('blocks a child attachment whose uncached parent is trashed', async () => {
        const savedItems = (globalThis as any).Zotero.Items;
        (globalThis as any).Zotero.Items = {
            getAsync: vi.fn(async () => ({ id: 1, deleted: true, parentID: null })),
        };
        try {
            const att = makeAttachment({ id: 11, key: 'TRASHED1', parentID: 1, deleted: false, isInTrash: unloaded } as any);
            const result = await itemValidationManager.validateItem(att, { searchableLibraryIds: [1] });
            expect(result.state).toBe('blocked');
        } finally {
            (globalThis as any).Zotero.Items = savedItems;
        }
    });
});
