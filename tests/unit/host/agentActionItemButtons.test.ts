// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { externalReferenceItemMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import type { ItemCreatingAgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { setToolExpandedAtom } from '../../../react/atoms/messageUIState';
import ImportCard from '../../../react/host/zotero/components/importCard/ImportCard';

const linkExisting = vi.hoisted(() => vi.fn());
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/utils/sourceUtils', () => ({ revealSource: vi.fn() }));
vi.mock('../../../react/runtime/navigation', () => ({ viewAttachment: vi.fn() }));
vi.mock('../../../react/utils/findExistingReference', () => ({ findExistingReference: async () => null }));
vi.mock('../../../src/utils/zoteroUtils', () => ({ loadFullItemDataWithAllTypes: async () => {} }));
vi.mock('../../../react/runtime/backgroundTasks', () => ({
    subscribeToTasks: () => () => {}, getTasksForItem: () => [],
}));
vi.mock('../../../react/host/zotero/agentActionExecution', async () => {
    const { atom } = await import('jotai');
    return {
        agentActionsInProgressAtom: atom(new Set()),
        linkExistingItemAtom: atom(null, (_get, _set, input) => linkExisting(input)),
        applyAgentActionsAtom: atom(null), undoAgentActionsAtom: atom(null), rejectAgentActionsAtom: atom(null),
    };
});

const MINE = { library_id: 1, zotero_key: 'MINE1234', library_ref: 'u' };
const action = (status: string, result_data?: Record<string, unknown>) => ({
    id: 'action-1',
    run_id: 'run-1',
    toolcall_id: 'citations',
    action_type: 'create_item',
    status,
    proposed_data: { item: { source_id: 'W123', title: 'A paper' } },
    result_data,
}) as ItemCreatingAgentAction;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const button = (label: string) => container.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);

async function render(row: ItemCreatingAgentAction, match: typeof MINE | null = MINE) {
    const store = createStore();
    store.set(externalReferenceItemMappingAtom, { W123: match });
    store.set(setToolExpandedAtom, { key: 'imports:run-1', expanded: true });
    await act(async () => root.render(React.createElement(Provider, { store }, React.createElement(ImportCard, {
        actions: [row], cardKey: 'run-1', pdfRecovery: null,
    }))));
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Zotero', {
        Libraries: { userLibraryID: 1 },
        Items: {
            getByLibraryAndKeyAsync: async () => ({
                libraryID: 1, key: MINE.zotero_key, isRegularItem: () => true,
                getAttachments: () => [], getBestAttachments: async () => [],
            }),
            loadDataTypes: vi.fn(), getAsync: vi.fn(),
        },
        Notifier: { registerObserver: vi.fn(), unregisterObserver: vi.fn() },
    });
    container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

describe('the row of a create_item card', () => {
    it.each(['undone', 'rejected'])('reveals an existing citation without importing or linking it again when %s', async (status) => {
        await render(action(status));
        expect(button('Reveal in Zotero · A paper')).toBeTruthy();
        expect(button('Import A paper')).toBeNull();
        expect(linkExisting).not.toHaveBeenCalled();
    });

    it('offers to add a work again once its undo erased the item the action created', async () => {
        await render(action('undone'), null);
        expect(button('Import A paper')).toBeTruthy();
        expect(button('Reveal in Zotero · A paper')).toBeNull();
    });

    it('offers removal when the import succeeded but the server did not record it', async () => {
        await render({ ...action('error', MINE), toolcall_id: 'call-1', error_details: { error_code: 'ack_not_recorded' } });
        act(() => button('More actions for A paper')!.click());
        expect(document.body.textContent).toContain('Remove from library');
        expect(button('Undo failed, try again')).toBeNull();
        expect(button('Import')).toBeNull();
    });

    it('offers Undo, not a second import, for an item whose undo failed', async () => {
        await render({ ...action('error', MINE), toolcall_id: 'call-1', error_message: 'Undo failed' });
        expect(button('Undo failed, try again')).toBeTruthy();
        expect(button('Import')).toBeNull();
        expect(button('Reveal in Zotero · A paper')).toBeTruthy();
    });

    it('links a pending legacy citation to the existing item just once', async () => {
        const pending = action('pending');
        await render(pending);
        expect(linkExisting).toHaveBeenCalledExactlyOnceWith({ action: pending, runId: 'run-1', item: MINE });
        expect(button('Import')).toBeNull();
    });
});
