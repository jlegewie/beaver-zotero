import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    resolveLibraryRef: vi.fn(),
    runCommittedTransaction: vi.fn(async (work: () => Promise<unknown>) => work()),
}));

vi.mock('../../../src/utils/libraryIdentity', () => ({
    libraryRefForLibraryID: (id: number) => (id === 1 ? 'u' : `g${id}`),
    modelObjectId: (id: number, key: string) => `${id === 1 ? 'u' : `g${id}`}-${key}`,
    resolveLibraryRef: mocks.resolveLibraryRef,
}));
vi.mock('../../../src/services/committedTransaction', () => ({ runCommittedTransaction: mocks.runCommittedTransaction }));
vi.mock('../../../src/utils/attachmentFiles', () => ({ safeAttachmentFilename: (item: any) => item.attachmentFilename || null }));

import {
    attachmentImportFile,
    findStandaloneAttachment,
    moveUnderParent,
    restoreStandaloneAndErase,
} from '../../../src/services/itemImport/libraryAttachment';

const Z = Zotero as any;
const LINKED_URL = 3;
const ref = { attachment: { library_id: 1, zotero_key: 'PDFATT01', library_ref: 'u' } };

function makeItem(overrides: Record<string, any> = {}) {
    return {
        id: 700,
        key: 'PDFATT01',
        libraryID: 1,
        deleted: false,
        parentKey: false as string | false,
        parentID: false as number | false,
        attachmentFilename: 'paper.pdf',
        attachmentContentType: 'application/pdf',
        attachmentLinkMode: 0,
        isAttachment: () => true,
        isNote: () => false,
        isAnnotation: () => false,
        isEditable: () => true,
        getField: vi.fn(() => ''),
        getFilePathAsync: vi.fn(async () => '/data/storage/PDFATT01/paper.pdf'),
        getCollections: vi.fn(() => [] as number[]),
        setCollections: vi.fn(),
        save: vi.fn(async () => {}),
        erase: vi.fn(async () => {}),
        ...overrides,
    };
}

let items: Map<string, any>;
const collections: Record<number, { id: number; key: string; deleted?: boolean }> = {
    10: { id: 10, key: 'COLLAAAA' },
    11: { id: 11, key: 'COLLBBBB', deleted: true },
};

beforeEach(() => {
    vi.clearAllMocks();
    items = new Map();
    mocks.resolveLibraryRef.mockReturnValue(1);
    Z.Libraries.get = vi.fn(() => ({ name: 'My Library' }));
    Z.Items = {
        getByLibraryAndKeyAsync: vi.fn(async (_libraryID: number, key: string) => items.get(key) ?? false),
        loadDataTypes: vi.fn(async () => {}),
    };
    Z.Attachments = { LINK_MODE_LINKED_URL: LINKED_URL };
    Z.Collections = {
        get: vi.fn((id: number) => collections[id] ?? false),
        getByLibraryAndKey: vi.fn((_libraryID: number, key: string) => Object.values(collections).find((c) => c.key === key) ?? false),
    };
    Z.DB = { executeTransaction: vi.fn(async (work: () => Promise<unknown>) => work()) };
    (globalThis as any).IOUtils = { stat: vi.fn(async () => ({ size: 1234 })) };
});

describe('findStandaloneAttachment', () => {
    it('finds a standalone attachment, loading its fields and collections', async () => {
        const item = makeItem();
        items.set('PDFATT01', item);
        expect(await findStandaloneAttachment(ref, 1)).toEqual({ ok: true, item, id: 'u-PDFATT01' });
        expect(Z.Items.loadDataTypes).toHaveBeenCalledWith([item], ['itemData', 'collections']);
    });

    it('describes its file with name, type and size', async () => {
        const found = await attachmentImportFile(makeItem() as any, 'u-PDFATT01');
        expect(found).toMatchObject({
            ref: { attachment: { zotero_key: 'PDFATT01', library_ref: 'u' }, filename: 'paper.pdf', mime_type: 'application/pdf', size: 1234 },
            file: { path: '/data/storage/PDFATT01/paper.pdf', filename: 'paper.pdf', mimeType: 'application/pdf' },
        });
    });

    it('refuses an attachment of another library without looking it up', async () => {
        mocks.resolveLibraryRef.mockReturnValue(5);
        const found = await findStandaloneAttachment({ attachment: { library_id: 0, zotero_key: 'PDFATT01', library_ref: 'g55' } }, 1);
        expect(found).toMatchObject({ ok: false, code: 'attachment_other_library' });
        expect((found as any).message).toContain('g55-PDFATT01 is not in My Library');
        expect(Z.Items.getByLibraryAndKeyAsync).not.toHaveBeenCalled();
    });

    it('reports an id that is not in the library', async () => {
        expect(await findStandaloneAttachment(ref, 1)).toEqual({
            ok: false, code: 'attachment_not_found', message: 'u-PDFATT01 is not in the library.',
        });
    });

    it('refuses a stored file in a library whose files are read-only', async () => {
        items.set('PDFATT01', makeItem({ isEditable: () => false }));
        expect(await findStandaloneAttachment(ref, 1)).toEqual({
            ok: false,
            code: 'attachment_not_editable',
            message: 'u-PDFATT01 cannot be moved: this library does not allow editing its files.',
        });
    });

    it('reports a trashed attachment', async () => {
        items.set('PDFATT01', makeItem({ deleted: true }));
        expect(await findStandaloneAttachment(ref, 1)).toMatchObject({ ok: false, code: 'attachment_in_trash' });
    });

    it('names a note as not a standalone attachment', async () => {
        items.set('PDFATT01', makeItem({ isAttachment: () => false, isNote: () => true }));
        const found = await findStandaloneAttachment(ref, 1);
        expect(found).toMatchObject({ ok: false, code: 'not_standalone_attachment' });
        expect((found as any).message).toMatch(/^u-PDFATT01 is a note, not a standalone attachment\..*moving attachments between items is not supported\.$/);
    });

    it('names a regular item as not a standalone attachment', async () => {
        items.set('PDFATT01', makeItem({ isAttachment: () => false }));
        expect((await findStandaloneAttachment(ref, 1) as any).message).toContain('u-PDFATT01 is a regular item');
    });

    it('refuses a Beaver table, which must stay a top-level item', async () => {
        Z.Attachments.LINK_MODE_IMPORTED_URL = 1;
        items.set('PDFATT01', makeItem({
            attachmentContentType: 'text/html',
            attachmentLinkMode: 1,
            isTopLevelItem: () => true,
            getField: vi.fn((field: string) => (field === 'url' ? 'beaver://table/PDFATT01' : '')),
        }));
        expect(await findStandaloneAttachment(ref, 1)).toEqual({
            ok: false,
            code: 'not_standalone_attachment',
            message: 'u-PDFATT01 is a Beaver table, not the file of a work, so it cannot be moved under an item. Leave it out of the import.',
        });
    });

    it('names the parent of a child attachment and says moving between items is unsupported', async () => {
        items.set('PDFATT01', makeItem({ parentKey: 'PARENT01', parentID: 800 }));
        expect(await findStandaloneAttachment(ref, 1)).toEqual({
            ok: false,
            code: 'not_standalone_attachment',
            message: 'u-PDFATT01 is the attachment of an existing item (u-PARENT01), not a standalone attachment. Moving attachments between items is not supported.',
        });
    });

    it('describes an attachment whose file is missing, saying why it cannot be identified', async () => {
        const item = makeItem({ getFilePathAsync: vi.fn(async () => false) });
        expect(await attachmentImportFile(item as any, 'u-PDFATT01')).toMatchObject({
            file: null,
            noFile: { code: 'unrecognized_file', message: 'The file of u-PDFATT01 (paper.pdf) is not on this computer, so Zotero cannot identify it.' },
        });
    });

    it('treats a link to a web page as a file Zotero cannot identify', async () => {
        const item = makeItem({ attachmentLinkMode: LINKED_URL, attachmentFilename: '', attachmentContentType: '' });
        expect(await attachmentImportFile(item as any, 'u-PDFATT01')).toMatchObject({ file: null, noFile: { code: 'unsupported_type' } });
    });
});

describe('moveUnderParent', () => {
    it('makes the attachment a child of the new item and records its collections', async () => {
        const attachment = makeItem({ getCollections: vi.fn((includeTrashed: boolean) => (includeTrashed ? [10, 11] : [10])) });
        const moved = await moveUnderParent(attachment as any, { id: 500 } as any);
        // A trashed collection's membership moves too, so it is recorded.
        expect(moved).toEqual({ zotero_key: 'PDFATT01', collection_keys: ['COLLAAAA', 'COLLBBBB'] });
        expect(attachment.parentID).toBe(500);
        expect(attachment.save).toHaveBeenCalledTimes(1);
    });

    it('runs the caller check inside the transaction, before changing anything', async () => {
        const attachment = makeItem();
        const assertCurrent = vi.fn(() => { throw new Error('run stopped'); });
        await expect(moveUnderParent(attachment as any, { id: 500 } as any, { assertCurrent })).rejects.toThrow('run stopped');
        expect(mocks.runCommittedTransaction).toHaveBeenCalledTimes(1);
        expect(attachment.save).not.toHaveBeenCalled();
        expect(attachment.parentID).toBe(false);
    });

    it('refuses an attachment that gained a parent since it was checked', async () => {
        const attachment = makeItem({ parentKey: 'OTHER001' });
        await expect(moveUnderParent(attachment as any, { id: 500 } as any)).rejects.toMatchObject({ code: 'not_standalone_attachment' });
        expect(attachment.save).not.toHaveBeenCalled();
    });
});

describe('restoreStandaloneAndErase', () => {
    const parentItem = () => ({ id: 500, libraryID: 1, erase: vi.fn(async () => {}) });

    it('makes the attachment standalone in its recorded collections, then erases the item, in one transaction', async () => {
        const attachment = makeItem({ parentID: 500, parentKey: 'ITEM0001' });
        items.set('PDFATT01', attachment);
        const parent = parentItem();
        // COLLBBBB is trashed but still exists; COLLGONE was deleted.
        await restoreStandaloneAndErase(parent as any, { zotero_key: 'PDFATT01', collection_keys: ['COLLAAAA', 'COLLBBBB', 'COLLGONE'] });
        expect(Z.DB.executeTransaction).toHaveBeenCalledTimes(1);
        expect(attachment.parentID).toBe(false);
        expect(attachment.setCollections).toHaveBeenCalledWith([10, 11]);
        expect(attachment.save).toHaveBeenCalledTimes(1);
        expect(attachment.save.mock.invocationCallOrder[0]).toBeLessThan(parent.erase.mock.invocationCallOrder[0]);
    });

    it('leaves an attachment that now belongs to another item where it is', async () => {
        const attachment = makeItem({ parentID: 900 });
        items.set('PDFATT01', attachment);
        const parent = parentItem();
        await restoreStandaloneAndErase(parent as any, { zotero_key: 'PDFATT01' });
        expect(attachment.save).not.toHaveBeenCalled();
        expect(parent.erase).toHaveBeenCalledTimes(1);
    });

    it('still erases the item when the attachment was deleted', async () => {
        const parent = parentItem();
        await restoreStandaloneAndErase(parent as any, { zotero_key: 'PDFATT01' });
        expect(parent.erase).toHaveBeenCalledTimes(1);
    });
});
