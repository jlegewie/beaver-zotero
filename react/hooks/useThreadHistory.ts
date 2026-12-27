import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { useSurfaceWindow } from '../runtime/SurfaceWindowContext';
import { useChatReconnect } from './useChatReconnect';
import { userAtom } from '../atoms/auth';
import { searchableLibraryIdsAtom } from '../atoms/profile';
import { showAllThreadInstancesAtom } from '../atoms/ui';
import { ThreadData, loadThreadAtom } from '../atoms/threads';
import {
    projectsAtom,
    threadEntitiesAtom,
    threadViewsAtom,
    threadViewKey,
    resolveThreadView,
    selectPinnedThreads,
    loadThreadPageAtom,
    loadMoreThreadsAtom,
    loadPinnedThreadsAtom,
    loadThreadsByItemAtom,
    setThreadPinnedAtom,
    pinsPendingAtom,
    isPinPending,
    EMPTY_THREAD_VIEW,
} from '../atoms/threadList';
import { isThreadInstanceMismatch } from '../../src/services/threads/threadMatches';
import { groupThreadsByDate, type ThreadDateGroupRows } from '../utils/threadDateGroups';
import { confirmAndDeleteThread, renameThread as renameThreadAction } from '../utils/threadActions';
import { withActiveChats } from '../atoms/runActivity';
import { useChatAttention, useZoteroInstanceRef } from './useChatAttention';
import type { ThreadItemFilter, ThreadListViewState } from '../../src/services/threads/types';

/** Stable identity for "no rows", so the memos below are not invalidated per render. */
const EMPTY_THREADS: ThreadData[] = [];

export interface ThreadInstanceRef {
    zoteroUserId: string | null;
    zoteroLocalId: string | null;
}

export interface UseThreadHistoryOptions {
    /**
     * Show only chats about this item. Item-filtered mode answers a different
     * question, so it uses its own loader and partitions client-side.
     */
    filter?: ThreadItemFilter | null;
    /**
     * Whether to load chats from the server: always, or only for a search or
     * an item filter (`'narrowed'`, while the surface browses its tables; a
     * narrowed list shows both). The filter's library is checked either way.
     */
    enabled?: boolean | 'narrowed';
    /** Called when the filter's library is no longer searchable, so the caller can drop it. */
    onFilterUnavailable?: () => void;
}

export interface ThreadHistory {
    /** The raw search text, as the input shows it. */
    searchQuery: string;
    setSearchQuery: (query: string) => void;
    /** The debounced query the list is showing results for. */
    activeQuery: string;
    /** Applies the typed query immediately, or reloads when it is already showing. */
    submitSearch: () => void;
    isLoading: boolean;
    view: ThreadListViewState;
    viewKey: string;
    loadMore: () => void;
    reload: () => void;
    /** This Zotero profile, or null when it has no identity yet. */
    instanceRef: ThreadInstanceRef | null;
    /** The instance scope the list is loaded for; undefined when showing all profiles. */
    scope: ThreadInstanceRef | undefined;
    /** Every row of the view, before instance and query filtering. */
    rows: ThreadData[];
    /** The rows on screen: pinned group plus date groups. */
    visibleRows: ThreadData[];
    /** Chats counted by the header, including those beyond the loaded pages. */
    attentionIds: string[];
    /** Whether the Pinned group is shown. Off while searching or filtering by item. */
    showPinnedGroup: boolean;
    /** Pinned chats; empty when the group is not shown. */
    pinnedThreads: ThreadData[];
    /** The unpinned visible rows, grouped by date. */
    groups: ThreadDateGroupRows[];
    currentThreadId: string | null;
    isPinPending: (threadId: string) => boolean;
    /** Opens the chat. Resolves to whether it is now the open chat. */
    selectThread: (thread: ThreadData) => Promise<boolean>;
    togglePin: (thread: ThreadData) => void;
    renameThread: (threadId: string, name: string) => Promise<void>;
    /** Confirms with the user, then deletes. */
    deleteThread: (threadId: string) => Promise<void>;
}

/**
 * The chat history as a list: loading, search, pinned group, date groups and
 * the row actions. Renders from the normalized thread store, so every surface
 * that shows history stays in step without notifying the others.
 *
 * Scoped to the current Zotero profile unless the user opted into showing all
 * instances (`showAllThreadInstancesAtom`).
 */
export function useThreadHistory({ filter = null, onFilterUnavailable, enabled = true }: UseThreadHistoryOptions = {}): ThreadHistory {
    const user = useAtomValue(userAtom);
    const currentThreadId = useAtomValue(currentThreadIdAtom);
    const showAllInstances = useAtomValue(showAllThreadInstancesAtom);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const projects = useAtomValue(projectsAtom);
    const entities = useAtomValue(threadEntitiesAtom);
    const views = useAtomValue(threadViewsAtom);
    const loadPage = useSetAtom(loadThreadPageAtom);
    const loadMoreThreads = useSetAtom(loadMoreThreadsAtom);
    const loadPinned = useSetAtom(loadPinnedThreadsAtom);
    const loadByItem = useSetAtom(loadThreadsByItemAtom);
    const attention = useChatAttention();

    const [searchQuery, setSearchQuery] = useState('');
    const [activeQuery, setActiveQuery] = useState('');
    const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const instanceRef: ThreadInstanceRef | null = useZoteroInstanceRef();
    const scope = showAllInstances ? undefined : (instanceRef ?? undefined);

    // Which view this render is showing. Search, item filter and instance scope
    // each produce a different one, so a response can only ever land in the
    // view that asked for it.
    const viewKey = useMemo(
        () => (user
            ? threadViewKey({ userId: user.id, query: filter ? '' : activeQuery, showAll: showAllInstances, scope: instanceRef, filter })
            : ''),
        [user, activeQuery, showAllInstances, instanceRef, filter]
    );
    useEffect(() => {
        if (viewKey) return Zotero.Beaver.threads.retainView(viewKey);
    }, [viewKey]);
    // The filter can outlive a scope change, including while a retry is in flight.
    const filterAllowed = !filter || searchableLibraryIds.includes(filter.libraryId);
    const view = (filterAllowed && views.get(viewKey)) || EMPTY_THREAD_VIEW;
    const isLoading = view.status === 'loading';
    const loads = enabled === true || (enabled === 'narrowed' && (!!activeQuery || !!filter));

    // Load this view. Item-filtered mode uses its own loader; both merge into
    // the same entity store.
    useEffect(() => {
        if (!user) return;
        if (filter) {
            // Exclusions can change (Beaver Preferences) while the view is open,
            // so re-check at load time instead of trusting a stale atom.
            if (!filterAllowed) {
                onFilterUnavailable?.();
                return;
            }
            if (loads) loadByItem({ key: viewKey, filter });
            return;
        }
        if (!loads) return;
        loadPage({
            key: viewKey,
            query: activeQuery,
            scope,
            // Only a scoped first page can report how many threads scoping hides.
            includeOtherCount: scope !== undefined,
        });
    }, [user, loads, viewKey, filter, activeQuery, scope, filterAllowed, loadPage, loadByItem, onFilterUnavailable, view.loadedAt]);

    // Pinned chats reach further back than the paginated window, so they are
    // a second discovery query into the same view. A search shows only its
    // results and an item filter answers "chats about X", so neither shows
    // the group.
    const showPinnedGroup = !activeQuery && !filter;
    useEffect(() => {
        if (!user || enabled !== true || !showPinnedGroup) return;
        void Zotero.Beaver.threads.loadProjects();
        loadPinned({ key: viewKey, scope });
    }, [user, enabled, showPinnedGroup, viewKey, scope, loadPinned, view.pinnedLoadedAt]);

    // Debounced search
    useEffect(() => {
        if (debounceRef.current) clearTimeout(debounceRef.current);
        if (searchQuery === activeQuery) return;
        debounceRef.current = setTimeout(() => setActiveQuery(searchQuery), 400);
        return () => {
            if (debounceRef.current) clearTimeout(debounceRef.current);
        };
    }, [searchQuery, activeQuery]);

    /** Reloads the current view from the server, ignoring its freshness. */
    const reload = useCallback(() => {
        if (!user || !filterAllowed) return;
        if (filter) {
            loadByItem({ key: viewKey, filter, force: true });
            return;
        }
        loadPage({ key: viewKey, query: activeQuery, scope, includeOtherCount: scope !== undefined, force: true });
        if (showPinnedGroup) loadPinned({ key: viewKey, scope, force: true });
    }, [user, filter, filterAllowed, viewKey, activeQuery, scope, showPinnedGroup, loadPage, loadByItem, loadPinned]);

    useChatReconnect(reload, loads && !!view.error);

    const submitSearch = useCallback(() => {
        if (debounceRef.current) clearTimeout(debounceRef.current);
        if (searchQuery !== activeQuery) {
            setActiveQuery(searchQuery);
        } else {
            // Already showing this query — asks for fresh results.
            reload();
        }
    }, [searchQuery, activeQuery, reload]);

    const loadMore = useCallback(() => {
        if (filter) return; // Item matches are unpaginated.
        loadMoreThreads({ key: viewKey, query: activeQuery, scope });
    }, [loadMoreThreads, filter, viewKey, activeQuery, scope]);

    /** The view's rows, newest first, with dead ids dropped. */
    const rows = useMemo(() => resolveThreadView(view, entities), [view, entities]);

    // Item-filtered mode fetches unscoped and partitions client-side (the
    // deduplicated match set is bounded); the other modes are server-scoped.
    const visibleRows = useMemo(() => {
        let visible = rows;
        if (filter && !showAllInstances) {
            visible = visible.filter(t => !isThreadInstanceMismatch(instanceRef, {
                zoteroUserId: t.zoteroUserId, zoteroLocalId: t.zoteroLocalId,
            }));
        }
        if (filter && activeQuery) {
            visible = visible.filter(t => (t.name || 'Unnamed conversation').toLowerCase().includes(activeQuery.toLowerCase()));
        }
        return visible;
    }, [filter, activeQuery, rows, showAllInstances, instanceRef]);

    // The Pinned group is taken over every known chat, not over this view's
    // window: pinning from elsewhere must show up here even when the paginated
    // query has not reached that chat. The date groups are the window minus
    // whatever the group took, so a chat cannot render twice.
    const pinnedThreads = useMemo(
        () => (showPinnedGroup ? selectPinnedThreads(entities, scope) : EMPTY_THREADS),
        [showPinnedGroup, entities, scope]
    );
    // The unfiltered list also takes the chats responding or waiting on the
    // user that this view's pages have not returned (e.g. an older chat opened
    // from a search), so every active chat has a row.
    const groups = useMemo(() => {
        if (!showPinnedGroup) return groupThreadsByDate(visibleRows);
        const folders = new Set(projects.map(p => p.id));
        const recent = visibleRows.filter(t => !t.projectId || !folders.has(t.projectId));
        // A collapsed folder must not hide a pending question or a new reply.
        const active = [...attention.needsInput, ...attention.responding];
        for (const id of attention.attentionIds) {
            const thread = entities.get(id);
            if (thread?.projectId && !active.some(t => t.id === id)) active.push(thread);
        }
        return groupThreadsByDate(withActiveChats(recent, active).filter(t => !t.isPinned));
    }, [showPinnedGroup, visibleRows, attention, projects, entities]);

    const { selectThread, togglePin, deleteThread, isPinPending: isPinPendingFor } = useChatRowActions(viewKey);

    return {
        searchQuery,
        setSearchQuery,
        activeQuery,
        submitSearch,
        isLoading,
        view,
        viewKey,
        loadMore,
        reload,
        instanceRef,
        scope,
        rows,
        visibleRows,
        attentionIds: attention.attentionIds,
        showPinnedGroup,
        pinnedThreads,
        groups,
        currentThreadId,
        isPinPending: isPinPendingFor,
        selectThread,
        togglePin,
        renameThread: renameThreadAction,
        deleteThread,
    };
}

/** What a chat row does: open, pin, rename and delete the chat. */
export interface ChatRowActions {
    /** Opens the chat. Resolves to whether it is now the open chat. */
    selectThread: (thread: ThreadData) => Promise<boolean>;
    togglePin: (thread: ThreadData) => void;
    renameThread: (threadId: string, name: string) => Promise<void>;
    /** Confirms with the user, then deletes. */
    deleteThread: (threadId: string) => Promise<void>;
    isPinPending: (threadId: string) => boolean;
}

/**
 * The chat row actions of a history surface. `viewKey` is the view the rows
 * come from, so an unpin keeps its row in that view.
 */
export function useChatRowActions(viewKey: string | undefined): ChatRowActions {
    const surfaceWindow = useSurfaceWindow();
    const user = useAtomValue(userAtom);
    const currentThreadId = useAtomValue(currentThreadIdAtom);
    const pinsPending = useAtomValue(pinsPendingAtom);
    const setThreadPinned = useSetAtom(setThreadPinnedAtom);
    const loadThread = useSetAtom(loadThreadAtom);

    const selectThread = useCallback(async (thread: ThreadData): Promise<boolean> => {
        if (!user) return false;
        if (thread.id === currentThreadId) return true;
        try {
            return await loadThread({
                window: surfaceWindow,
                user_id: user.id,
                threadId: thread.id,
                threadName: thread.name,
                threadIdentity: {
                    zoteroUserId: thread.zoteroUserId ?? null,
                    zoteroLocalId: thread.zoteroLocalId ?? null,
                },
            });
        } catch (error) {
            console.error('Error loading thread:', error);
            return false;
        }
    }, [user, currentThreadId, loadThread, surfaceWindow]);

    // The store owns confirmation/reconciliation and the one-toggle-at-a-time
    // guard, so this is just the call.
    const togglePin = useCallback((thread: ThreadData) => {
        void setThreadPinned({ threadId: thread.id, pinned: !thread.isPinned, viewKey });
    }, [setThreadPinned, viewKey]);

    const deleteThread = useCallback(async (threadId: string) => {
        await confirmAndDeleteThread(threadId, surfaceWindow);
    }, [surfaceWindow]);

    const isPinPendingFor = useCallback(
        (threadId: string) => isPinPending(pinsPending, threadId),
        [pinsPending]
    );

    return { selectThread, togglePin, renameThread: renameThreadAction, deleteThread, isPinPending: isPinPendingFor };
}
