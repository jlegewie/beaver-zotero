// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isLoadingThreadAtom } from '@beaver/agent-core/run-state/atoms';
import { clearExternalReferenceCacheAtom, externalReferenceItemMappingAtom, externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import type { ItemCreatingAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { citationPortAtom } from '../../../react/atoms/externalReferences';
import { checkExternalReferencesAtom, observeCitationChanges } from '../../../src/services/agentRuns/citationMatches';
import { useCurrentImports } from '../../../react/host/zotero/components/importCard/useCurrentImports';
import { importCardHeading } from '../../../react/host/zotero/components/importCard/importCardRows';
import { createdItemsFullText, createItemsFullTextSummary } from '../../../react/host/zotero/components/agentActionViewHelpers';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/runtime/backgroundTasks', () => ({
    subscribeToTasks: () => () => {}, getTasksForItem: () => [],
}));
vi.mock('../../../src/utils/findExistingReference', () => ({ findExistingReference: vi.fn() }));
vi.mock('../../../src/utils/libraryIdentity', () => ({
    resolveLibraryRef: (ref: any) => ref.library_ref === 'g999' ? null : ref.library_ref === 'g123' ? 12 : ref.library_id,
    libraryRefForLibraryID: () => 'u',
    resolveItemReference: async (ref: any) => {
        const found = await getItem(ref.library_ref === 'g123' ? 12 : ref.library_id, ref.zotero_key);
        return found ? { status: 'found', item: found } : { status: 'not_found' };
    },
    modelObjectIdFromReference: () => 'u-CITED001',
}));
vi.mock('../../../react/host/zotero/components/importCard/useImportActions', () => {
    const referenceFor = (action: ItemCreatingAgentAction) => (action.proposed_data as any).item;
    return { useImportReference: () => referenceFor };
});
import { findExistingReference } from '../../../src/utils/findExistingReference';

const ref = { library_id: 1, zotero_key: 'CITED001' };
const citation = {
    id: 'work', toolcall_id: 'citations', action_type: 'create_item', status: 'pending',
    proposed_data: { item: { source_id: 'W1', title: 'A cited paper', year: 2019 } },
} as ItemCreatingAgentAction;
let store: ReturnType<typeof createStore>;
let root: ReturnType<typeof createRoot>;
let card: ReturnType<typeof useCurrentImports>;
let popup: typeof card;
const observers = new Set<any>();
let stopObserving: () => void;
const getItem = vi.fn();
const file = (id: number, attachmentContentType = 'application/pdf') => ({
    id, fileExists: async () => true, key: 'FILE' + id, isAttachment: () => true, attachmentContentType,
});
const item = {
    key: ref.zotero_key, libraryID: 7, deleted: false, isRegularItem: () => true,
    getField: () => '', getAttachments: () => [], getBestAttachments: vi.fn(),
};

async function mount(actions = [citation]) {
    function Both() {
        card = useCurrentImports(actions, true);
        popup = useCurrentImports(actions);
        return null;
    }
    await act(async () => root.render(createElement(Provider, { store }, createElement(Both))));
}

async function notify(event = 'modify') {
    await act(async () => {
        for (const observer of observers) observer.notify(event, 'item', [42], { 42: { key: item.key } });
        await vi.advanceTimersByTimeAsync(260);
    });
}

function expectBoth(headline: string, pending: string[]) {
    for (const view of [card, popup]) {
        expect(view.checking).toBe(false);
        expect(importCardHeading(view.counts).headline).toBe(headline);
        expect(view.toDecide.map((action) => action.id)).toEqual(pending);
    }
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findExistingReference).mockReset().mockResolvedValue(null);
    vi.useFakeTimers();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Zotero', {
        Utilities: { cleanDOI: () => false },
        Attachments: { LINK_MODE_LINKED_URL: 3 },
        Libraries: { userLibraryID: 7 },
        Items: { get: () => item, getByLibraryAndKeyAsync: getItem, loadDataTypes: vi.fn(), getAsync: vi.fn() },
        Notifier: {
            registerObserver: (observer: any) => { observers.add(observer); return observer; },
            unregisterObserver: (observer: any) => observers.delete(observer),
        },
    });
    store = createStore();
    store.set(citationPortAtom, {
        sessionId: 'card', checkCitations: (rows, reason) => store.set(checkExternalReferencesAtom, rows, reason),
    });
    stopObserving = observeCitationChanges(() => [store.set]);
    store.set(externalReferenceItemMappingAtom, { W1: ref });
    root = createRoot(document.createElement('div'));
    item.deleted = false;
    item.getBestAttachments.mockReset().mockResolvedValue([]);
    getItem.mockReset().mockResolvedValue(item);
});
afterEach(() => {
    act(() => root.unmount());
    stopObserving();
    expect(observers.size).toBe(0);
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('the current import card and run popup', () => {
    it('checks pending citations even when collapsed, without changing explicit tool imports', async () => {
        await mount([citation, { ...citation, toolcall_id: 'tool', id: 'explicit' }]);
        expectBoth('1 of 2 items in Zotero', ['explicit']);
        expect(item.getBestAttachments).toHaveBeenCalledTimes(1);
        item.deleted = true;
        await notify('trash');
        expectBoth('2 items to import', ['work', 'explicit']);
        item.deleted = false;
        await notify();
        expectBoth('1 of 2 items in Zotero', ['explicit']);
        getItem.mockResolvedValue(false);
        await notify('delete');
        expectBoth('2 items to import', ['work', 'explicit']);
    });

    it('looks up an uncached reference once, sharing the check across both views', async () => {
        store.set(externalReferenceItemMappingAtom, {});
        vi.mocked(findExistingReference).mockResolvedValueOnce(null);
        await mount();
        expectBoth('1 item to import', ['work']);
        expect(findExistingReference).toHaveBeenCalledTimes(1);
        expect(findExistingReference).toHaveBeenCalledWith(7, expect.any(Object));
    });

    it('shares one search after reset even if answers disagree on title and date', async () => {
        const other = { ...citation, proposed_data: { item: { source_id: 'W1', title: 'Another title', year: 2023 } } } as ItemCreatingAgentAction;
        function Both() {
            card = useCurrentImports([citation], true);
            popup = useCurrentImports([other]);
            return null;
        }
        await act(async () => root.render(createElement(Provider, { store }, createElement(Both))));
        await act(async () => store.set(clearExternalReferenceCacheAtom));
        expect(findExistingReference).toHaveBeenCalledTimes(1);
        expectBoth('1 item to import', ['work']);
    });

    it.each(['group', 'doi'])('incorporates a later card’s %s without a competing search or transient Import', async (kind) => {
        store.set(externalReferenceItemMappingAtom, {});
        let release!: (item: null) => void;
        vi.mocked(findExistingReference).mockReturnValueOnce(new Promise((resolve) => { release = resolve; }))
            .mockImplementation(async (_, data) => data.DOI === '10.1234/test' ? item as unknown as Zotero.Item : null);
        const more = { ...citation, proposed_data: { item: {
            source: 'openalex', source_id: 'W1', title: 'Revised title',
            ...(kind === 'group' ? { library_items: [{ ...ref, library_ref: 'g123', item_id: 'recorded' }] }
                : { identifiers: { doi: '10.1234/test' } }),
        } } } as ItemCreatingAgentAction;
        const offers: number[] = [];
        function Both({ enriched }: { enriched: boolean }) {
            card = useCurrentImports([citation], true);
            popup = useCurrentImports([enriched ? more : citation]);
            offers.push(card.toDecide.length + popup.toDecide.length);
            return null;
        }
        const render = (enriched: boolean) => act(async () => {
            root.render(createElement(Provider, { store }, createElement(Both, { enriched })));
        });
        await render(false);
        await render(true);
        expect(findExistingReference).toHaveBeenCalledTimes(1);
        expect(getItem).not.toHaveBeenCalled();
        await act(async () => release(null));
        expectBoth('Already in your library', []);
        expect(card.items.get('work')).toEqual(popup.items.get('work'));
        expect(card.items.get('work')?.library_id).toBe(kind === 'group' ? 12 : 7);
        expect(offers.every((n) => n === 0)).toBe(true);
        expect(card.referenceFor(citation).title).toBe('A cited paper');
    });

    it('keeps verified links and both summaries during a background check', async () => {
        await mount();
        const before = store.get(externalReferenceItemMappingAtom);
        let finish!: (value: boolean) => void;
        getItem.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await notify();
        expect(store.get(externalReferenceItemMappingAtom)).toBe(before);
        expectBoth('Already in your library', []);
        await act(async () => finish(false));
        expectBoth('1 item to import', ['work']);
    });

    it('ignores group metadata and tag edits while a personal library check is in progress', async () => {
        store.set(externalReferenceItemMappingAtom, {});
        let finish!: (value: null) => void;
        vi.mocked(findExistingReference).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await mount();
        await act(async () => {
            for (const observer of observers) {
                observer.notify('modify', 'group', [42], {});
                observer.notify('modify', 'item', [42], { 42: { changed: { tags: [] } } });
            }
            await vi.advanceTimersByTimeAsync(260);
            finish(null);
        });
        expectBoth('1 item to import', ['work']);
        expect(findExistingReference).toHaveBeenCalledTimes(1);
    });

    it('invalidates a miss on a personal-library addition and coalesces notifications', async () => {
        store.set(externalReferenceItemMappingAtom, {});
        await mount();
        expectBoth('1 item to import', ['work']);
        vi.mocked(findExistingReference).mockResolvedValue(item as unknown as Zotero.Item);
        await act(async () => {
            for (const observer of observers) {
                for (let n = 0; n < 10; n++) observer.notify('add', 'item', [42], {});
            }
            await vi.advanceTimersByTimeAsync(260);
        });
        expectBoth('Already in your library', []);
        expect(findExistingReference).toHaveBeenCalledTimes(2);
    });

    it('does not re-register the previous answer during a thread switch', async () => {
        const old = { ...citation, proposed_data: {
            item: { source_id: 'W1', library_items: [{ ...ref, item_id: 'group', library_ref: 'g123' }] },
        } } as ItemCreatingAgentAction;
        await mount([old]);
        await act(async () => {
            store.set(isLoadingThreadAtom, true);
            store.set(clearExternalReferenceCacheAtom);
        });
        expect(store.get(externalReferenceItemMappingAtom)).toEqual({});
        await mount([citation]);
        await act(async () => store.set(isLoadingThreadAtom, false));
        expectBoth('1 item to import', ['work']);
    });

    it('does not turn a failed uncached lookup into an offer to create a duplicate', async () => {
        store.set(externalReferenceItemMappingAtom, {});
        vi.mocked(findExistingReference).mockRejectedValue(new Error('unavailable'));
        await mount();
        expectBoth('1 item unavailable', []);
        expect(store.get(externalReferenceItemMappingAtom)).toEqual({});
        expect(findExistingReference).toHaveBeenCalledTimes(1);
        vi.mocked(findExistingReference).mockResolvedValue(null);
        await act(async () => card.recheck(citation));
        expectBoth('1 item to import', ['work']);
    });

    it('distinguishes an unreadable item from a confirmed miss and retries on a library change', async () => {
        getItem.mockRejectedValue(new Error('unavailable'));
        await mount();
        expectBoth('1 item unavailable', []);
        getItem.mockResolvedValue(item);
        item.getBestAttachments.mockRejectedValue(new Error('attachment unavailable'));
        await notify();
        expectBoth('Already in your library', []);
        expect(card.importedPdfs?.summary).toBeUndefined();
    });

    it('watches a recorded copy even when the first check finds it in Trash', async () => {
        store.set(externalReferenceItemMappingAtom, {});
        vi.mocked(findExistingReference).mockResolvedValue(null);
        item.deleted = true;
        await mount([{ ...citation, proposed_data: {
            item: { source_id: 'W1', library_items: [{ ...ref, item_id: 'stored' }] },
        } } as ItemCreatingAgentAction]);
        expectBoth('1 item to import', ['work']);
        item.deleted = false;
        await notify();
        expectBoth('Already in your library', []);
    });

    it('keeps an independent import actionable while a lookup stalls and after it times out', async () => {
        store.set(externalReferenceItemMappingAtom, {});
        vi.mocked(findExistingReference).mockReturnValueOnce(new Promise(() => {}));
        await mount([citation, { ...citation, toolcall_id: 'tool', id: 'explicit' }]);
        expect(card.toDecide.map((action) => action.id)).toEqual(['explicit']);
        await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
        expectBoth('1 item to import', ['explicit']);
        expect(card.retryable.has(citation.id)).toBe(true);
    });

    it('reports presence in both views without waiting for a stalled PDF read', async () => {
        item.getBestAttachments.mockReturnValue(new Promise(() => {}));
        await mount();
        expectBoth('Already in your library', []);
        await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
        expectBoth('Already in your library', []);
        expect(card.importedPdfs?.summary).toBeUndefined();
    });

    it('uses the newest known copies for a legacy citation while keeping its displayed title', async () => {
        store.set(externalReferenceItemMappingAtom, { W1: null });
        store.set(externalReferenceMappingAtom, { W1: {
            source: 'openalex', source_id: 'W1', title: 'Updated title',
            library_items: [{ ...ref, item_id: 'group', library_ref: 'g123' }],
        } });
        await mount();
        expectBoth('Already in your library', []);
        expect(card.items.get('work')?.library_id).toBe(12);
        expect(card.referenceFor(citation).title).toBe('A cited paper');
    });

    it('allows personal import after a confirmed miss when the only recorded group is absent here', async () => {
        store.set(externalReferenceItemMappingAtom, { W1: null });
        const old = { ...citation, proposed_data: {
            item: { source_id: 'W1', library_items: [{ ...ref, item_id: 'group', library_ref: 'g999' }] },
        } } as ItemCreatingAgentAction;
        await mount([old]);
        expectBoth('1 item to import', ['work']);
        expect(getItem).not.toHaveBeenCalled();
    });

    it('keeps the PDF summary during an attachment refresh for the same items', async () => {
        item.getBestAttachments.mockResolvedValue([file(88)]);
        await mount();
        expect(card.importedPdfs?.summary?.withPdf).toBe(1);
        let finish!: (value: unknown[]) => void;
        item.getBestAttachments.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
        await notify('refresh');
        expect(card.importedPdfs?.summary?.withPdf).toBe(1);
        expect(card.importedPdfs?.byItem.get('1-CITED001')?.attachmentId).toBe(88);
        await act(async () => finish([]));
        expect(card.importedPdfs?.summary?.withPdf).toBe(0);
    });

    it('opens the saved EPUB and stops counting it once trashed, ignoring snapshots', async () => {
        const book = { ...file(91, 'application/epub+zip'), deleted: false };
        item.getBestAttachments.mockResolvedValue([file(90, 'text/html'), book]);
        await mount([{ ...citation, status: 'applied', result_data: ref } as ItemCreatingAgentAction]);
        expect(card.importedPdfs?.summary?.withPdf).toBe(1);
        expect(card.importedPdfs?.byItem.get('1-CITED001')).toMatchObject({ attachmentId: 91, attachmentKey: book.key });
        book.deleted = true;
        await notify('refresh');
        expect(card.importedPdfs?.summary?.withPdf).toBe(0);
    });

    it('does not claim that a missing item on this device was deleted', async () => {
        getItem.mockResolvedValue(false);
        await mount([{ ...citation, status: 'applied', result_data: ref } as ItemCreatingAgentAction]);
        expectBoth('1 item unavailable', []);
        expect(card.unavailable.get('work')).toBe('Not found on this device');
    });

    it('discards a late lookup when the match changes to a portable group reference', async () => {
        let release!: (value: boolean) => void;
        getItem.mockReturnValue(new Promise((resolve) => { release = resolve; }));
        await mount();
        expect(card.checking).toBe(true);
        getItem.mockResolvedValue(item);
        await act(async () => {
            store.set(externalReferenceItemMappingAtom, { W1: { ...ref, library_ref: 'g123' } });
        });
        await act(async () => release(false));
        expectBoth('Already in your library', []);
        expect(card.items.get('work')?.library_id).toBe(12);
        expect(getItem).toHaveBeenLastCalledWith(12, item.key);
    });

    it('tracks a later PDF and trash without rewriting the tool result or offering to import it again', async () => {
        const recorded = createdItemsFullText({ part_kind: 'tool-return', content: {
            items: [{ outcome: 'created', item_id: 'u-CITED001', attachments: [] }],
        } } as any);
        await mount([{ ...citation, toolcall_id: 'tool', status: 'applied', result_data: ref } as ItemCreatingAgentAction]);
        expectBoth('1 item imported', []);
        expect(card.importedPdfs?.summary?.withPdf).toBe(0);
        item.getBestAttachments.mockResolvedValue([file(25)]);
        await notify('refresh');
        expect(card.importedPdfs?.summary?.withPdf).toBe(1);
        expect(createItemsFullTextSummary(recorded, true)).toBe('no full text');
        item.deleted = true;
        await notify('trash');
        expectBoth('1 item unavailable', []);
        expect(card.unavailable.get('work')).toBe('In Zotero Trash');
        expect(card.items.size).toBe(0);
    });
});

describe('opening attached files on this computer', () => {
    const applied = { ...citation, status: 'applied', result_data: ref } as ItemCreatingAgentAction;
    const missing = (id: number, stored: boolean) => ({
        ...file(id), fileExists: async () => false, isStoredFileAttachment: () => stored, getFilePath: () => 'storage:file.pdf',
    });
    const pdf = () => card.importedPdfs?.byItem.get('1-CITED001');

    it('rechecks the matched item after a citation lookup succeeded but a subsequent file check failed', async () => {
        const lookup = vi.fn().mockRejectedValue(Error());
        Zotero.Items.getByLibraryAndKeyAsync = lookup;
        await mount([citation]);
        expect(card.retryable.has(citation.id)).toBe(true);
        lookup.mockResolvedValue(item);
        item.getBestAttachments.mockResolvedValue([missing(1, false)]);
        await act(async () => card.recheck(citation));
        expect(pdf()?.problem).toBe('linked');
        item.getBestAttachments.mockResolvedValue([file(1)]);
        await act(async () => card.recheck(citation));
        expect(pdf()?.attachmentId).toBe(1);
    });

    it('loads the attachment cache and keeps looking after an inaccessible path', async () => {
        item.getBestAttachments.mockImplementation(async () => {
            expect(Zotero.Items.getAsync).toHaveBeenCalled();
            return [{ ...file(1), fileExists: async () => { throw Error(); } }, file(2)];
        });
        await mount([applied]);
        expect(pdf()?.attachmentId).toBe(2);
    });

    it('leaves on-demand downloads to Zotero and prefers a locally available replacement', async () => {
        const downloadFile = vi.fn();
        Object.assign(Zotero, { Sync: { Storage: { Local: { getEnabledForLibrary: () => true } }, Runner: { downloadFile } } });
        item.getBestAttachments.mockResolvedValue([missing(1, false), missing(2, true)]);
        await mount([applied]);
        expect(pdf()?.attachmentId).toBe(2);
        item.getBestAttachments.mockResolvedValue([missing(2, true), file(3)]);
        await notify();
        expect(pdf()?.attachmentId).toBe(3);
        expect(downloadFile).not.toHaveBeenCalled();
    });

    it.each([true, false])('rechecks a missing file without treating it as a deleted attachment (stored %s)', async (stored) => {
        item.getBestAttachments.mockResolvedValue([missing(1, stored)]);
        await mount([applied]);
        expect(pdf()?.problem).toBe(stored ? 'local' : 'linked');
        expect(card.importedPdfs?.summary?.withPdf).toBe(1);
        item.getBestAttachments.mockResolvedValue([file(1)]);
        await act(async () => card.recheck(applied));
        expect(pdf()?.attachmentId).toBe(1);
        item.getBestAttachments.mockResolvedValue([]);
        await notify();
        expect(pdf()?.attachmentId).toBeUndefined();
        expect(pdf()?.problem).toBeUndefined();
        expect(card.importedPdfs?.summary?.withPdf).toBe(0);
    });
});
