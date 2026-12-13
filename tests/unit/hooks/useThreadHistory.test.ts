// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { atom, getDefaultStore, type PrimitiveAtom } from 'jotai';
import { expect, it, vi } from 'vitest';
import { useThreadHistory, type ThreadHistory } from '../../../react/hooks/useThreadHistory';
import { threadViewsAtom, threadEntitiesAtom, EMPTY_THREAD_VIEW } from '../../../react/atoms/threadList';

vi.mock('../../../react/atoms/auth', () => ({ userAtom: atom({ id: 'user' }) }));
vi.mock('../../../react/atoms/ui', () => ({ showAllThreadInstancesAtom: atom(true) }));
vi.mock('../../../react/atoms/threads', () => ({ loadThreadAtom: atom(null) }));
vi.mock('../../../react/atoms/runActivity', () => ({}));
vi.mock('../../../react/utils/threadActions', () => ({ renameThread: vi.fn() }));
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
vi.mock('../../../react/hooks/useChatAttention', () => ({
    useChatAttention: () => ({ attentionIds: [] }), useZoteroInstanceRef: () => null,
}));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: atom([7]) }));
import { searchableLibraryIdsAtom } from '../../../react/atoms/profile';

it('blocks reload, reconnect and late results while an item filter is excluded', () => {
    const store = getDefaultStore();
    const filter = { libraryId: 7, itemKey: 'A', keys: ['A'], itemType: 'book', label: 'Book' };
    const loadThreadsByItem = vi.fn();
    const unavailable = vi.fn();
    const observers = new Set<{ observe: (s: null, topic: string, state: string) => void }>();
    const reconnect = () => observers.forEach(o => o.observe(null, 'network:offline-status-changed', 'online'));
    vi.stubGlobal('Services', { obs: { addObserver: observers.add.bind(observers), removeObserver: observers.delete.bind(observers) } });
    vi.stubGlobal('Zotero', { Beaver: { threads: { loadThreadsByItem, retainView: vi.fn() } } });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const root = createRoot(document.createElement('div'));
    let history!: ThreadHistory;
    function Harness() {
        history = useThreadHistory({ filter, onFilterUnavailable: unavailable });
        return null;
    }
    try {
        act(() => root.render(createElement(Harness)));
        const key = history.viewKey;
        act(() => store.set(threadViewsAtom, new Map([[key, { ...EMPTY_THREAD_VIEW, error: { kind: 'offline' as const } }]])));
        reconnect();
        expect(loadThreadsByItem).toHaveBeenLastCalledWith({ key, filter, force: true });
        loadThreadsByItem.mockClear();
        act(() => store.set(searchableLibraryIdsAtom as PrimitiveAtom<number[]>, []));
        expect(unavailable).toHaveBeenCalled();
        reconnect();
        history.reload();
        history.loadMore();
        expect(loadThreadsByItem).not.toHaveBeenCalled();

        // The retry already sent while allowed finishes after the exclusion.
        act(() => {
            store.set(threadEntitiesAtom, new Map([['late', { id: 'late' } as any]]));
            store.set(threadViewsAtom, new Map([[key, { ...EMPTY_THREAD_VIEW, ids: ['late'] }]]));
        });
        expect(history.visibleRows).toEqual([]);
        act(() => store.set(searchableLibraryIdsAtom as PrimitiveAtom<number[]>, [7]));
        expect(loadThreadsByItem).toHaveBeenCalledWith({ key, filter });
    } finally {
        act(() => root.unmount());
        vi.unstubAllGlobals();
    }
});
