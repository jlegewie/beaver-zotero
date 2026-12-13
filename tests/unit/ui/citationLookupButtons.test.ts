// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { addExternalReferencesToMappingAtom, clearExternalReferenceCacheAtom, externalReferenceItemMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { checkExternalReferencesAtom } from '../../../react/atoms/externalReferences';
import { findExistingReference } from '../../../react/utils/findExistingReference';
import { importExternalReference } from '../../../react/utils/importItemActions';
import { revealSource } from '../../../react/utils/sourceUtils';
import ActionButtons from '../../../react/host/zotero/components/ActionButtons';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/utils/findExistingReference', () => ({ findExistingReference: vi.fn() }));
vi.mock('../../../react/utils/sourceUtils', () => ({ revealSource: vi.fn() }));
vi.mock('../../../src/utils/zoteroUtils', () => ({ loadFullItemDataWithAllTypes: async () => {} }));
vi.mock('../../../react/host/zotero/agentActionExecution', async () => {
    const { atom } = await import('jotai');
    return { agentActionsInProgressAtom: atom(new Set()), applyAgentActionsAtom: atom(null) };
});
vi.mock('../../../react/utils/addItemActions', () => ({}));
vi.mock('../../../react/utils/importItemActions', () => ({ importExternalReference: vi.fn() }));
vi.mock('../../../react/utils/noteActions', () => ({}));
vi.mock('../../../react/atoms/threads', async () => {
    const { atom } = await import('jotai');
    return { currentThreadIdAtom: atom('first-thread') };
});
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return { searchableLibraryIdsAtom: atom([7]) };
});
vi.mock('../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return { isExternalReferenceDetailsDialogVisibleAtom: atom(false), selectedExternalReferenceAtom: atom(null) };
});
vi.mock('../../../react/agents/agentActions', async () => {
    const { atom } = await import('jotai');
    return { getPendingCreateItemActionBySourceIdAtom: atom(() => () => null) };
});

const old = { source_id: 'W1', source: 'openalex', title: 'Original title', library_items: [] };
const group = { library_id: 12, library_ref: 'g42', zotero_key: 'GROUP123', item_id: 'group' };
const latest = { ...old, title: 'Updated title', library_items: [group], library_checked_at: '2026-01-01T00:00:00Z' };
const getItem = vi.fn();
let store: ReturnType<typeof createStore>;
let root: ReturnType<typeof createRoot>;
let container: HTMLElement;
const button = (text: string) => Array.from(container.querySelectorAll('button')).find((node) => node.textContent === text);

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Zotero', {
        Libraries: { userLibraryID: 7 }, Groups: { getLibraryIDFromGroupID: () => 12 },
        Items: { getByLibraryAndKeyAsync: getItem },
    });
    container = document.createElement('div');
    root = createRoot(container);
    store = createStore();
    vi.mocked(findExistingReference).mockResolvedValue(null);
});
afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
});

async function mountOldRow() {
    await act(async () => root.render(createElement(Provider, { store }, createElement(ActionButtons, { item: old }))));
}

it('retries from the old result after the row with the group copy has gone away', async () => {
    await mountOldRow();
    expect(button('Import')?.disabled).toBe(false);
    getItem.mockRejectedValueOnce(new Error('read failed'));
    await act(async () => {
        store.set(addExternalReferencesToMappingAtom, [latest]);
        await store.set(checkExternalReferencesAtom, [latest]);
    });
    expect(button('Import')?.disabled).toBe(true);
    getItem.mockResolvedValue({ libraryID: 12, key: group.zotero_key });
    await act(async () => button('Check again')!.click());
    expect(button('Import')).toBeUndefined();
    act(() => button('Reveal')!.click());
    expect(revealSource).toHaveBeenCalledWith(expect.objectContaining({ library_id: 12, zotero_key: group.zotero_key }));
});

it('can retry from a replacement result that omitted the earlier DOI after a completed miss', async () => {
    const doi = '10.1000/probe';
    const first = { ...old, retrieved_at: '2025-05-01T00:00:00Z', identifiers: { doi } };
    const replacement = { ...latest, retrieved_at: '2026-01-01T00:00:00Z', identifiers: { pmid: '42' } };
    store.set(addExternalReferencesToMappingAtom, [first]);
    await store.set(checkExternalReferencesAtom, [first]);
    store.set(addExternalReferencesToMappingAtom, [replacement]);
    getItem.mockRejectedValueOnce(new Error('read failed'));
    await store.set(checkExternalReferencesAtom, [replacement]);
    await act(async () => root.render(createElement(Provider, { store }, createElement(ActionButtons, { item: replacement }))));
    getItem.mockResolvedValue({ libraryID: 12, key: group.zotero_key, deleted: true });
    vi.mocked(findExistingReference).mockImplementation(async (_, data) =>
        data.DOI === doi ? { libraryID: 7, key: 'PERSONAL' } as Zotero.Item : null);
    await act(async () => button('Check again')!.click());
    expect(findExistingReference).toHaveBeenLastCalledWith(7, expect.objectContaining({ DOI: doi, PMID: '42' }));
    act(() => button('Reveal')!.click());
    expect(revealSource).toHaveBeenCalledWith(expect.objectContaining({ library_id: 7, zotero_key: 'PERSONAL' }));
    expect(replacement.identifiers).toEqual({ pmid: '42' });
});

it('accepts new copies from row props during an earlier lookup', async () => {
    let finish!: (item: null) => void;
    vi.mocked(findExistingReference).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await mountOldRow();
    getItem.mockResolvedValue({ libraryID: 12, key: group.zotero_key });
    await act(async () => root.render(createElement(Provider, { store }, createElement(ActionButtons, { item: latest }))));
    await act(async () => finish(null));
    act(() => button('Reveal')!.click());
    expect(revealSource).toHaveBeenCalledWith(expect.objectContaining({ library_id: 12, zotero_key: group.zotero_key }));
});

it('checks locally when the cached group is missing on this device', async () => {
    vi.spyOn(Zotero.Groups, 'getLibraryIDFromGroupID').mockReturnValue(false);
    store.set(externalReferenceItemMappingAtom, { W1: group });
    await mountOldRow();
    expect(findExistingReference).toHaveBeenCalledTimes(1);
    expect(button('Import')?.disabled).toBe(false);
    expect(button('Reveal')).toBeUndefined();
});

it('restarts a retired lookup after a cache reset even when the row stays mounted', async () => {
    let finish!: (item: Zotero.Item | null) => void;
    vi.mocked(findExistingReference).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    await mountOldRow();
    expect(button('Import')?.disabled).toBe(true);
    await act(async () => store.set(clearExternalReferenceCacheAtom));
    await act(async () => finish({ libraryID: 7, key: 'OBSOLETE' } as Zotero.Item));
    expect(findExistingReference).toHaveBeenCalledTimes(2);
    expect(button('Import')?.disabled).toBe(false);
    expect(button('Reveal')).toBeUndefined();
});

it.each([false, true])('publishes a delayed import only in its original chat (returned: %s)', async (returned) => {
    store.set(currentThreadIdAtom, 'original');
    let finish!: () => void;
    vi.mocked(importExternalReference).mockReturnValueOnce(new Promise((resolve) => {
        finish = () => resolve({ library_id: 7, zotero_key: 'PERSONAL' } as Awaited<ReturnType<typeof importExternalReference>>);
    }));
    await mountOldRow();
    await act(async () => button('Import')!.click());
    expect(importExternalReference).toHaveBeenCalledTimes(1);
    await act(async () => root.render(null));
    store.set(currentThreadIdAtom, 'other');
    store.set(clearExternalReferenceCacheAtom);
    if (returned) {
        store.set(currentThreadIdAtom, 'original');
        store.set(clearExternalReferenceCacheAtom);
    }
    await act(async () => finish());
    expect(store.get(externalReferenceItemMappingAtom)).toEqual(returned ? {
        W1: { library_id: 7, zotero_key: 'PERSONAL' },
    } : {});
});
