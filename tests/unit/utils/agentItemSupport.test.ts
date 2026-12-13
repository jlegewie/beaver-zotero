import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/prefs', () => ({
    getPref: vi.fn(() => false),
}));

vi.mock('../../../src/utils/webAPI', () => ({
    isAttachmentOnServer: vi.fn(() => false),
    isAttachmentAvailableRemotely: vi.fn(() => false),
}));

vi.mock('../../../src/services/documentExtraction/fileDownload', () => ({
    willDownloadOnRead: vi.fn(() => false),
}));

import {
    isAgentSupportedItem,
    agentItemFilter,
    agentItemFilterAsync,
    hasAgentSupportedAttachment,
} from '../../../src/utils/agentItemSupport';
import { getPref } from '../../../src/utils/prefs';
import { isAttachmentOnServer, isAttachmentAvailableRemotely } from '../../../src/utils/webAPI';
import { willDownloadOnRead } from '../../../src/services/documentExtraction/fileDownload';
import { createMockItem, createMockAttachment } from '../../helpers/factories';

type MockItem = ReturnType<typeof createMockItem>;

function withTrash(item: MockItem, inTrash: boolean | 'throws' = false) {
    return {
        ...item,
        isInTrash: vi.fn(() => {
            if (inTrash === 'throws') throw new Error('no trash state');
            return inTrash;
        }),
    } as unknown as Zotero.Item;
}

function regularItem(inTrash: boolean | 'throws' = false) {
    return withTrash(createMockItem({}), inTrash);
}

function pdfAttachment(opts: Parameters<typeof createMockAttachment>[0] = {}) {
    return withTrash(createMockAttachment({ contentType: 'application/pdf', ...opts }));
}

function epubAttachment(opts: Parameters<typeof createMockAttachment>[0] = {}) {
    return withTrash(createMockAttachment({ contentType: 'application/epub+zip', ...opts }));
}

describe('agentItemSupport', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(getPref).mockReturnValue(false);
        vi.mocked(isAttachmentOnServer).mockReturnValue(false);
        vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(false);
        (globalThis as any).Zotero.Attachments = { LINK_MODE_LINKED_URL: 2 };
    });

    describe('isAgentSupportedItem', () => {
        it('accepts regular items', () => {
            expect(isAgentSupportedItem(regularItem())).toBe(true);
        });

        it('accepts PDF attachments', () => {
            expect(isAgentSupportedItem(pdfAttachment())).toBe(true);
        });

        it('accepts EPUB attachments stored under a generic content type', () => {
            const item = withTrash(createMockAttachment({ contentType: 'application/octet-stream' }));
            (item as any).attachmentFilename = 'book.epub';
            expect(isAgentSupportedItem(item)).toBe(true);
        });

        it('accepts EPUB attachments via content type when isEPUBAttachment is unavailable', () => {
            const item = epubAttachment();
            delete (item as any).isEPUBAttachment;
            expect(isAgentSupportedItem(item)).toBe(true);
        });

        it('accepts plain-text attachments', () => {
            const text = withTrash(createMockAttachment({ contentType: 'text/plain' }));
            expect(isAgentSupportedItem(text)).toBe(true);
        });

        it('accepts image attachments', () => {
            const image = withTrash(createMockAttachment({ contentType: 'image/png', isImage: true }));
            expect(isAgentSupportedItem(image)).toBe(true);
        });

        it('accepts imported HTML snapshot attachments', () => {
            const snapshot = withTrash(createMockAttachment({ contentType: 'text/html' }));
            expect(isAgentSupportedItem(snapshot)).toBe(true);
        });

        it('rejects linked-URL web links even with a readable content type', () => {
            // A text/html linked URL classifies as `snapshot` by content type but
            // has no local file, so it must not count as an accessible source.
            const webLink = withTrash(createMockAttachment({ contentType: 'text/html', linkMode: 2 }));
            expect(isAgentSupportedItem(webLink)).toBe(false);
        });

        it('rejects unsupported attachment types', () => {
            const word = withTrash(createMockAttachment({ contentType: 'application/msword' }));
            const note = withTrash(createMockItem({ isNote: true }));
            expect(isAgentSupportedItem(word)).toBe(false);
            expect(isAgentSupportedItem(note)).toBe(false);
            expect(isAgentSupportedItem(false)).toBe(false);
        });
    });

    describe('agentItemFilter', () => {
        it('rejects items in trash', () => {
            expect(agentItemFilter(regularItem(true))).toBe(false);
            expect(agentItemFilter(epubAttachment())).toBe(true);
        });

        it('rejects items with unknown trash state', () => {
            expect(agentItemFilter(regularItem('throws'))).toBe(false);
        });

        it('applies collection membership when collectionIds are given', () => {
            const item = regularItem();
            (item.getCollections as any) = vi.fn(() => [5, 7]);
            expect(agentItemFilter(item, [7])).toBe(true);
            expect(agentItemFilter(item, [9])).toBe(false);
        });
    });

    describe('agentItemFilterAsync', () => {
        it('passes attachments with a local file', async () => {
            await expect(agentItemFilterAsync(epubAttachment({ fileExists: true }))).resolves.toBe(true);
        });

        it('passes PDF attachments on the server with a synced hash', async () => {
            vi.mocked(isAttachmentOnServer).mockReturnValue(true);
            await expect(agentItemFilterAsync(pdfAttachment({ fileExists: false }))).resolves.toBe(true);
        });

        it('rejects server-only EPUBs when remote access is disabled', async () => {
            // EPUB extraction needs a local file and nothing downloads it
            // without the remote-access pref — a server copy alone is unusable.
            vi.mocked(isAttachmentOnServer).mockReturnValue(true);
            await expect(agentItemFilterAsync(epubAttachment({ fileExists: false }))).resolves.toBe(false);
        });

        it('passes server-only EPUBs when remote access is enabled', async () => {
            vi.mocked(getPref).mockImplementation((key) => key === 'accessRemoteFiles');
            vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);
            await expect(agentItemFilterAsync(epubAttachment({ fileExists: false }))).resolves.toBe(true);
        });

        it('passes hashless remote attachments when remote access is enabled', async () => {
            vi.mocked(getPref).mockImplementation((key) => key === 'accessRemoteFiles');
            vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);
            await expect(agentItemFilterAsync(pdfAttachment({ fileExists: false }))).resolves.toBe(true);
        });

        it('rejects hashless remote attachments when remote access is disabled', async () => {
            vi.mocked(isAttachmentAvailableRemotely).mockReturnValue(true);
            await expect(agentItemFilterAsync(pdfAttachment({ fileExists: false }))).resolves.toBe(false);
        });

        it('rejects attachments with no file anywhere', async () => {
            await expect(agentItemFilterAsync(epubAttachment({ fileExists: false }))).resolves.toBe(false);
        });

        it('passes a missing file that a read would download', async () => {
            vi.mocked(willDownloadOnRead).mockReturnValueOnce(true);
            await expect(agentItemFilterAsync(pdfAttachment({ fileExists: false }))).resolves.toBe(true);
        });

        it('resolves trash state through unloaded ancestors instead of dropping the item', async () => {
            const parent = { id: 1, deleted: false, parentID: null };
            const savedItems = (Zotero as any).Items;
            (Zotero as any).Items = { getAsync: vi.fn(async () => parent) };
            try {
                const att = epubAttachment({ fileExists: true }) as any;
                att.parentID = 1;
                att.deleted = false;
                att.isInTrash = vi.fn(() => { throw new Error('Item 1 not yet loaded'); });
                await expect(agentItemFilterAsync(att)).resolves.toBe(true);

                parent.deleted = true;
                await expect(agentItemFilterAsync(att)).resolves.toBe(false);
            } finally {
                (Zotero as any).Items = savedItems;
            }
        });

        it('passes regular items without checking files', async () => {
            await expect(agentItemFilterAsync(regularItem())).resolves.toBe(true);
        });
    });

    describe('hasAgentSupportedAttachment', () => {
        it('returns true when a regular item has an EPUB child', async () => {
            const epub = epubAttachment();
            (epub as any).deleted = false;
            const parent = regularItem();
            (parent.getAttachments as any) = vi.fn(() => [11]);
            (globalThis as any).Zotero.Items = {
                getAsync: vi.fn(async () => [epub]),
            };
            await expect(hasAgentSupportedAttachment(parent as any)).resolves.toBe(true);
        });

        it('returns false when children are unsupported or deleted', async () => {
            const word = withTrash(createMockAttachment({ contentType: 'application/msword' }));
            const deletedEpub = epubAttachment();
            (deletedEpub as any).deleted = true;
            const parent = regularItem();
            (parent.getAttachments as any) = vi.fn(() => [11, 12]);
            (globalThis as any).Zotero.Items = {
                getAsync: vi.fn(async () => [word, deletedEpub]),
            };
            await expect(hasAgentSupportedAttachment(parent as any)).resolves.toBe(false);
        });
    });
});
