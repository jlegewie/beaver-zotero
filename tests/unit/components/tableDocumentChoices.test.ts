import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../../src/utils/libraryIdentity', () => ({ resolveLibraryRef: () => 7, libraryRefForLibraryID: () => 'g7' }));
vi.mock('../../../src/services/documentExtraction/attachmentResolution', () => ({ getReadableContentKind: () => 'pdf' }));

import { rowDocumentChoices } from '../../../react/components/tables/TableDocumentChooser';

const attachment = (id: number, key: string) => ({ id, key, deleted: false, attachmentFilename: `${key}.pdf`, getField: () => key });

beforeEach(() => {
    const files = [attachment(1, 'FIRST'), attachment(2, 'SECOND')];
    const loaded = new Set<string>();
    const need = (type: string) => { if (!loaded.has(type)) throw new Error(`UnloadedDataException: ${type}`); };
    const paper = {
        libraryID: 7,
        isRegularItem: () => true,
        getAttachments: () => { need('childItems'); return [1, 2]; },
        // Zotero compares each file's URL with the paper's own.
        getBestAttachment: async () => { need('itemData'); return files[1]; },
    };
    vi.stubGlobal('Zotero', { Items: {
        getByLibraryAndKeyAsync: async () => paper,
        getAsync: async () => files,
        loadDataTypes: async (items: unknown[], types: string[]) => { if (items.includes(paper)) types.forEach((type) => loaded.add(type)); },
    } });
});
afterEach(() => { vi.unstubAllGlobals(); });

it('lists the documents of a paper whose library is not open, with the best one first choice', async () => {
    const choices = await rowDocumentChoices({ id: 'r', cells: {}, ref: { kind: 'item', library_ref: 'g7', zotero_key: 'PAPER' } } as never);
    expect(choices.map(({ id, primary }) => [id, primary])).toEqual([['g7-FIRST', false], ['g7-SECOND', true]]);
});
