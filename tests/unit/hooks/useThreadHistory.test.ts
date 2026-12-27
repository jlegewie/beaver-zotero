// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { atom, getDefaultStore, type PrimitiveAtom } from 'jotai';
import { expect, it, vi } from 'vitest';
import { useThreadHistory, type ThreadHistory } from '../../../react/hooks/useThreadHistory';
import { projectsAtom, threadViewsAtom, threadEntitiesAtom, EMPTY_THREAD_VIEW } from '../../../react/atoms/threadList';

vi.mock('../../../react/atoms/auth', () => ({ userAtom: atom({ id: 'user' }) }));
vi.mock('../../../react/atoms/ui', () => ({ showAllThreadInstancesAtom: atom(true) }));
vi.mock('../../../react/atoms/threads', () => ({ loadThreadAtom: atom(null) }));

vi.mock('../../../react/utils/threadActions', () => ({ renameThread: vi.fn() }));
vi.mock('../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));
vi.mock('../../../react/hooks/useChatAttention', () => ({
    useChatAttention: () => ({
        attentionIds: ['waiting', 'finished'], needsInput: [chat('waiting')], responding: [chat('running')],
    }), useZoteroInstanceRef: () => null,
}));
vi.mock('../../../react/atoms/profile', () => ({ searchableLibraryIdsAtom: atom([7]) }));
import { searchableLibraryIdsAtom } from '../../../react/atoms/profile';

function chat(id: string) {
    return { id, name: id, projectId: 'p', isPinned: false, createdAt: '2026-01-02', updatedAt: '2026-01-02' };
}

it('keeps active and unseen project chats visible once while ordinary project chats stay filed', () => {
    const store = getDefaultStore();
    const root = createRoot(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('Zotero', { Beaver: { threads: { retainView: vi.fn() } } });
    let history!: ThreadHistory;
    function Harness() {
        history = useThreadHistory({ enabled: false });
        return null;
    }
    try {
        act(() => root.render(createElement(Harness)));
        const ids = ['waiting', 'running', 'finished', 'quiet'];
        act(() => {
            store.set(projectsAtom, [{ id: 'p', data: { version: 1, name: 'P', description: null, attachments: [] }, created_at: '', updated_at: '' }]);
            store.set(threadEntitiesAtom, new Map(ids.map(id => [id, chat(id)])));
            store.set(threadViewsAtom, new Map([[history.viewKey, { ...EMPTY_THREAD_VIEW, ids }]]));
        });
        expect(history.groups.flatMap(g => g.threads.map(t => t.id)).sort()).toEqual(['finished', 'running', 'waiting']);
    } finally {
        act(() => root.unmount());
        store.set(projectsAtom, []);
        store.set(threadEntitiesAtom, new Map());
        store.set(threadViewsAtom, new Map());
        vi.unstubAllGlobals();
    }
});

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
