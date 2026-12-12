import { beforeEach, describe, expect, it, vi } from 'vitest';
import { atom, createStore } from 'jotai';

// Validation is replaced by a stub that records each item and stores the
// result the test chose for it.
const { nextState, validated } = vi.hoisted(() => ({
    nextState: new Map<string, 'readable' | 'blocked'>(),
    validated: [] as string[],
}));
vi.mock('../../../react/atoms/itemValidation', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../react/atoms/itemValidation')>();
    const record = (set: any, get: any, item: any) => {
        validated.push(item.key);
        const results = new Map(get(actual.itemValidationResultsAtom));
        results.set(`${item.libraryID}-${item.key}`, { state: nextState.get(item.key) ?? 'readable', isValidating: false });
        set(actual.itemValidationResultsAtom, results);
    };
    return {
        ...actual,
        validateItemsAtom: atom(null, async (get, set, { items }: { items: any[] }) => { items.forEach((item) => record(set, get, item)); }),
        validateRegularItemAtom: atom(null, async (get, set, item: any) => { record(set, get, item); }),
    };
});

import { currentMessageItemsAtom, currentReaderAttachmentAtom, revalidateStagedItemsAtom } from '../../../react/atoms/messageComposition';
import { popupMessagesAtom } from '../../../react/atoms/ui';

function attachment(key: string, id: number) {
    return { key, id, libraryID: 1, isAttachment: () => true, isRegularItem: () => false, isAnnotation: () => false, isNote: () => false };
}

describe('revalidateStagedItemsAtom', () => {
    beforeEach(() => {
        nextState.clear();
        validated.length = 0;
    });

    it('checks every staged item and the open reader file once', async () => {
        const store = createStore();
        const staged = attachment('STAGED01', 1);
        const reader = attachment('READER01', 2);
        store.set(currentMessageItemsAtom, [staged, reader] as any);
        store.set(currentReaderAttachmentAtom, reader as any);
        await store.set(revalidateStagedItemsAtom);
        expect(validated.sort()).toEqual(['READER01', 'STAGED01']);
    });

    it('drops the open file\'s removal notice once the file is usable, and keeps it while blocked', async () => {
        const store = createStore();
        const reader = attachment('READER01', 2);
        store.set(currentReaderAttachmentAtom, reader as any);
        store.set(popupMessagesAtom, [{ id: 'READER01', type: 'error', title: 'File Removed' }] as any);

        nextState.set('READER01', 'blocked');
        await store.set(revalidateStagedItemsAtom);
        expect(store.get(popupMessagesAtom).map((message) => message.id)).toEqual(['READER01']);

        nextState.set('READER01', 'readable');
        await store.set(revalidateStagedItemsAtom);
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });
});
