// @vitest-environment jsdom
/**
 * The row of a create_item card never offers to add a work the library
 * already has: pending, rejected or undone (an undone link keeps the user's
 * item), it shows the item as in the library. Only a pending match is
 * recorded as the action's result.
 */
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../react/utils/sourceUtils', () => ({ revealSource: vi.fn() }));
vi.mock('../../../react/runtime/navigation', () => ({ viewAttachment: vi.fn() }));

import { externalReferenceItemMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import AgentActionItemButtons from '../../../react/host/zotero/components/AgentActionItemButtons';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const MINE = { library_id: 1, zotero_key: 'MINE1234', library_ref: 'u' };

const action = (status: string, result_data?: Record<string, unknown>) => ({
    id: 'action-1',
    run_id: 'run-1',
    toolcall_id: 'call-1',
    action_type: 'create_item',
    status,
    proposed_data: { item: { source_id: 'W123', title: 'A paper' } },
    ...(result_data ? { result_data } : {}),
}) as any;

async function render(store: ReturnType<typeof createStore>, props: Record<string, unknown>) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    await act(async () => root.render(React.createElement(Provider, { store }, React.createElement(AgentActionItemButtons as any, {
        isBusy: false,
        onApply: vi.fn(),
        onReject: vi.fn(),
        ...props,
    }))));
    return {
        labels: () => [...container.querySelectorAll('[aria-label]')].map((element) => element.getAttribute('aria-label')),
        text: () => container.textContent ?? '',
        unmount: async () => {
            await act(async () => root.unmount());
            container.remove();
        },
    };
}

beforeEach(() => {
    (globalThis as any).Zotero.Items = { ...(globalThis as any).Zotero.Items, getByLibraryAndKeyAsync: vi.fn(async () => false) };
});

afterEach(() => {
    vi.clearAllMocks();
});

describe('the row of a create_item card', () => {
    it.each(['undone', 'rejected'])('shows a work the library has as in the library once the action is %s, never "Import"', async (status) => {
        const store = createStore();
        store.set(externalReferenceItemMappingAtom, { W123: MINE });
        const onExistingMatch = vi.fn();
        const row = await render(store, { action: action(status), onExistingMatch });

        expect(row.labels()).not.toContain('Import');
        expect(row.text()).toContain('In Library');
        // Only a pending action is recorded as the existing item.
        expect(onExistingMatch).not.toHaveBeenCalled();
        await row.unmount();
    });

    it('offers to add a work again once its undo erased the item the action created', async () => {
        const store = createStore();
        // The undo marked the reference as no longer in the library.
        store.set(externalReferenceItemMappingAtom, { W123: null });
        const row = await render(store, { action: action('undone') });

        expect(row.labels()).toContain('Import');
        expect(row.text()).not.toContain('In Library');
        await row.unmount();
    });

    it('offers removal when the import succeeded but the server did not record it', async () => {
        const row = await render(createStore(), {
            action: { ...action('error', MINE), error_details: { error_code: 'ack_not_recorded' } },
            onUndo: vi.fn(),
        });
        expect(row.labels()).toContain('Remove from library');
        expect(row.labels()).not.toContain('Undo failed, try again');
        expect(row.labels()).not.toContain('Import');
        await row.unmount();
    });

    it('offers Undo, not a second import, for an item whose undo failed', async () => {
        const store = createStore();
        const row = await render(store, { action: { ...action('error', MINE), error_message: 'Undo failed' }, onUndo: vi.fn() });

        expect(row.labels()).toContain('Undo failed, try again');
        expect(row.labels()).not.toContain('Import');
        expect(row.text()).toContain('Reveal');
        await row.unmount();
    });

    it('records a pending action as the work the library has', async () => {
        const store = createStore();
        store.set(externalReferenceItemMappingAtom, { W123: MINE });
        const onExistingMatch = vi.fn();
        const row = await render(store, { action: action('pending'), onExistingMatch });

        expect(onExistingMatch).toHaveBeenCalledWith(MINE);
        expect(row.labels()).not.toContain('Import');
        await row.unmount();
    });
});
