// @vitest-environment jsdom

/**
 * When a table's updates are looked up: for every new read of the table,
 * never while a fill of it runs, and with the last answer kept on screen
 * while a new lookup runs.
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Provider, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TableUpdateInput, TableUpdates } from '@beaver/agent-core/layouts/tableUpdates';

const mocks = vi.hoisted(() => ({ find: vi.fn(), observers: [] as Array<{ notify: (event: string) => void }> }));
vi.mock('../../../src/services/artifacts/tableUpdates', () => ({ findTableUpdates: mocks.find }));
vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return { searchableLibraryIdsAtom: atom([1]) };
});

import { useTableUpdates } from '../../../react/components/tables/useTableUpdates';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const TABLE = { libraryID: 1, key: 'TABLE001' };
const input = (): TableUpdateInput => ({ sources: [], known: [], without_document: [{ id: 'r1', ref: { kind: 'item', library_ref: 'u', zotero_key: 'AAAAAAAA' } }] });
const updates = (row: string): TableUpdates => ({ new_items: [], refresh_sources: [], new_documents: [{ row, document: 'u-PDF', kind: 'pdf' }] });

let root: Root | undefined;
let shown: TableUpdates | null | undefined;
function Probe(props: { input: TableUpdateInput | null; paused?: boolean }) {
    shown = useTableUpdates(TABLE, props.input, props.paused);
    return null;
}
const render = (props: { input: TableUpdateInput | null; paused?: boolean }) =>
    act(async () => root!.render(React.createElement(Provider, { store: createStore() }, React.createElement(Probe, props))));

beforeEach(() => {
    mocks.find.mockReset();
    mocks.observers = [];
    (globalThis as any).Zotero = {
        ...(globalThis as any).Zotero,
        Notifier: {
            registerObserver: (observer: { notify: (event: string) => void }) => {
                mocks.observers.push(observer);
                return 'id';
            },
            unregisterObserver: vi.fn(),
        },
    };
    root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root?.unmount()));

describe('looking up a table’s updates', () => {
    it('looks again for every read of the table, keeping the last answer on screen meanwhile', async () => {
        mocks.find.mockResolvedValueOnce(updates('r1'));
        await render({ input: input() });
        expect(shown).toEqual(updates('r1'));
        let resolve!: (value: TableUpdates) => void;
        mocks.find.mockReturnValueOnce(new Promise((r) => (resolve = r)));
        // The same table read again, with the same content.
        await render({ input: input() });
        expect(mocks.find).toHaveBeenCalledTimes(2);
        expect(shown).toEqual(updates('r1'));
        await act(async () => resolve(updates('r2')));
        expect(shown).toEqual(updates('r2'));
    });

    it('looks again once a burst of library changes settles', async () => {
        vi.useFakeTimers();
        try {
            mocks.find.mockResolvedValue(updates('r1'));
            await render({ input: input() });
            act(() => mocks.observers.forEach((observer) => observer.notify('trash')));
            await act(async () => {
                vi.advanceTimersByTime(1000);
            });
            expect(mocks.find).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('shows and looks up nothing while a fill of the table runs, nor without input', async () => {
        mocks.find.mockResolvedValue(updates('r1'));
        await render({ input: input(), paused: true });
        expect(mocks.find).not.toHaveBeenCalled();
        expect(shown).toBeNull();
        await render({ input: null });
        expect(shown).toBeNull();
        expect(mocks.find).not.toHaveBeenCalled();
    });
});
