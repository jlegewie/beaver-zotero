import ChatLoadFailure from './ChatLoadFailure';
import { useChatReconnect } from '../hooks/useChatReconnect';
import React, { useEffect, useMemo, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { userAtom } from '../atoms/auth';
import { isThreadListViewAtom, isLibraryTabAtom, selectedZoteroTabIdAtom, hasPopupMessagesAtom, threadListFilterAtom, threadListResultKindAtom, ThreadItemFilter } from '../atoms/ui';
import { threadEntitiesAtom, threadViewsAtom, threadViewKey, EMPTY_THREAD_VIEW, resolveThreadView, loadThreadPageAtom, loadThreadsByItemAtom } from '../atoms/threadList';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { searchableLibraryIdsAtom } from '../atoms/profile';
import { isThreadInstanceMismatch } from '../../src/services/threads/threadMatches';
import { useChatRowActions } from '../hooks/useThreadHistory';
import ChatHistoryRow from './history/ChatHistoryRow';
import { useChatAttention, useZoteroInstanceRef } from '../hooks/useChatAttention';
import { withActiveChats } from '../atoms/runActivity';
import type { ThreadData } from '../atoms/threads';
import { libraryRefForLibraryID } from '../../src/utils/libraryIdentity';
import { getReaderOrNoteContextItem } from '../utils/zoteroTabContext';
import { buildThreadItemFilter } from '../utils/threadItemFilter';
import { buildRecentChatsItemLookup } from '../utils/recentChatsLookup';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import Button from '@beaver/agent-ui/primitives/Button';
import { useHistoryKind } from '../hooks/useTableList';
import HistoryKindToggle from './tableList/HistoryKindToggle';
import RecentTables, { HistoryFooterContext, useRecentTableRows, type ContextNoun } from './tableList/RecentTables';
import RecentRowsPlaceholder from './RecentRowsPlaceholder';

const MAX_RECENT = 3;

const RecentChats: React.FC = () => {
    const user = useAtomValue(userAtom);
    const isLibraryTab = useAtomValue(isLibraryTabAtom);
    const selectedTabId = useAtomValue(selectedZoteroTabIdAtom);
    const setIsThreadListView = useSetAtom(isThreadListViewAtom);
    const setFilter = useSetAtom(threadListFilterAtom);
    const setResultKind = useSetAtom(threadListResultKindAtom);
    const currentThreadId = useAtomValue(currentThreadIdAtom);
    const hasPopupMessages = useAtomValue(hasPopupMessagesAtom);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const entities = useAtomValue(threadEntitiesAtom);
    const views = useAtomValue(threadViewsAtom);
    const loadPage = useSetAtom(loadThreadPageAtom);
    const loadByItem = useSetAtom(loadThreadsByItemAtom);
    const [editingThreadId, setEditingThreadId] = useState<string | null>(null);
    // Tables are offered only to a user who has one; without, nothing changes.
    const { tables, hasTables, kind, setKind } = useHistoryKind();
    const { ctx, lookup, filter } = useMemo(() => {
        const ctx = !isLibraryTab && selectedTabId ? getReaderOrNoteContextItem(selectedTabId) : null;
        const lookup = ctx ? buildRecentChatsItemLookup(ctx.libraryId, ctx.keys, searchableLibraryIds) : null;
        const filter: ThreadItemFilter | null = lookup ? {
            libraryId: lookup.libraryId, libraryRef: libraryRefForLibraryID(lookup.libraryId) ?? undefined,
            keys: lookup.zoteroKeys, itemKey: ctx!.item.key, itemType: '', label: '',
        } : null;
        return { ctx, lookup, filter };
    }, [isLibraryTab, selectedTabId, searchableLibraryIds]);
    const tableLookup = useMemo(
        () => (lookup ? { libraryId: lookup.libraryId, keys: lookup.zoteroKeys } : null),
        [lookup],
    );
    const scope = useZoteroInstanceRef() ?? undefined;
    const attention = useChatAttention();
    const pageKey = threadViewKey({ userId: user?.id ?? '', showAll: false, scope });
    const itemKey = filter ? threadViewKey({ userId: user?.id ?? '', showAll: false, filter }) : null;
    useEffect(() => {
        if (user && itemKey) return Zotero.Beaver.threads.retainView(itemKey);
    }, [user?.id, itemKey]);
    const itemView = itemKey ? views.get(itemKey) ?? EMPTY_THREAD_VIEW : EMPTY_THREAD_VIEW;
    const inScope = (thread: ThreadData) => !isThreadInstanceMismatch(scope ?? null, thread);
    const itemRows = resolveThreadView(itemView, entities).filter(inScope);
    const useItems = !!itemKey && (itemView.status !== 'ready' || itemRows.length > 0);
    const activeView = useItems ? itemView : views.get(pageKey) ?? EMPTY_THREAD_VIEW;
    const active = [...attention.needsInput, ...attention.responding].filter(inScope);
    const threads = (useItems ? itemRows : withActiveChats(resolveThreadView(activeView, entities), active)).slice(0, MAX_RECENT);
    /** What the open tab is, when its chats or tables could be listed: the rows say whether they are its own. */
    const contextNoun: ContextNoun | null = !ctx ? null : ctx.source === 'reader' ? 'file' : ctx.source;
    const fetchError = activeView.error;
    const isLoaded = activeView.status === 'ready' || activeView.status === 'error';
    const isFetching = activeView.status === 'loading';
    const retry = () => {
        if (useItems && filter && itemKey) void loadByItem({ key: itemKey, filter, force: true });
        else void loadPage({ key: pageKey, query: '', scope, includeOtherCount: scope !== undefined, force: true });
    };
    // Chats load behind the Tables view too, so both views know their row
    // counts (below); a failed load is retried only while chats are shown.
    useChatReconnect(retry, kind === 'chats' && !!fetchError);
    // Query identity and freshness drive loads; the instance deduplicates both
    // surfaces. A switch of tab checks again whether the chats are stale.
    useEffect(() => {
        if (!user) return;
        if (filter && itemKey) void loadByItem({ key: itemKey, filter });
    }, [user?.id, kind, itemKey, filter, loadByItem, itemView.loadedAt]);
    useEffect(() => {
        if (user && !useItems) void loadPage({ key: pageKey, query: '', scope, includeOtherCount: scope !== undefined });
    }, [user?.id, kind, pageKey, scope, useItems, loadPage, activeView.loadedAt]);

    const tableRows = useRecentTableRows(tables, tableLookup, MAX_RECENT);
    // A view still loading holds MAX_RECENT placeholder rows.
    const holdChatRows = hasTables && threads.length === 0 && !fetchError && (!isLoaded || isFetching);
    const chatRowCount = holdChatRows ? MAX_RECENT : threads.length;
    const tableRowCount = tableRows.lookingUp ? MAX_RECENT : tableRows.rows.length;
    // Both views take the height of the longer, so the Chats · Tables tabs
    // stay in place when the user switches between them.
    const footerRows = hasTables ? Math.max(chatRowCount, tableRowCount) : 0;

    // The view the rows come from, so an unpin keeps the row in it.
    const rowActions = useChatRowActions(useItems ? itemKey ?? undefined : pageKey);

    /**
     * Opens the full list, filtered to the open file or note when the rows
     * were its own; `resultKind` opens it on that kind's results.
     */
    const openFullList = async (related: boolean, resultKind: 'chats' | 'tables' | null = null) => {
        let filter: ThreadItemFilter | null = null;
        if (related) {
            const ctx = getReaderOrNoteContextItem(selectedTabId);
            // buildThreadItemFilter returns null for excluded/invalid items
            if (ctx) filter = await buildThreadItemFilter(ctx.item, searchableLibraryIds);
        }
        // Explicit null for the generic "Recent" case opens the view unfiltered
        setFilter(filter);
        setResultKind(filter ? resultKind : null);
        setIsThreadListView(true);
    };

    const handleViewAll = () => openFullList(useItems);

    if (kind === 'tables' && tables) {
        return (
            <RecentTables
                selection={tableRows}
                limit={MAX_RECENT}
                spacerRows={footerRows - tableRowCount}
                contextNoun={contextNoun}
                onKindChange={setKind}
                onViewAll={(related) => void openFullList(related, 'tables')}
                faded={hasPopupMessages}
            />
        );
    }

    // With tables the header stays, so the user can switch to them.
    if (!hasTables) {
        // No data yet — render nothing until first load completes
        if (!isLoaded && threads.length === 0) return null;
        // Loaded but no threads exist
        if (isLoaded && threads.length === 0 && !isFetching && !fetchError) return null;
    }

    const headerLabel = useItems && contextNoun ? `Related to this ${contextNoun}` : 'Recent';
    const spinner = isFetching && threads.length > 0 ? <Spinner size={11} /> : null;

    return (
        <div className={`pt-2 recent-chats${hasPopupMessages ? ' recent-chats-faded' : ''}`}>
            <div className="recent-chats-header">
                {hasTables ? (
                    <>
                        <HistoryKindToggle kind="chats" onChange={setKind} icons className="recent-chats-label" />
                        <HistoryFooterContext
                            noun={contextNoun}
                            related={useItems}
                            trailing={spinner}
                        />
                    </>
                ) : (
                    <span className="recent-chats-label">
                        {headerLabel}
                        {spinner}
                    </span>
                )}
                <Button
                    variant="ghost-secondary"
                    onClick={handleViewAll}
                    style={{ padding: '0px' }}
                >
                    View All
                </Button>
            </div>
            {fetchError && <ChatLoadFailure error={fetchError} retry={retry} loading={isFetching} />}
            {/* While the chats load, hold the rows' place. */}
            {holdChatRows && <RecentRowsPlaceholder count={MAX_RECENT} />}
            {threads.map(thread => (
                <ChatHistoryRow
                    key={thread.id}
                    thread={thread}
                    density="compact"
                    actions="menu"
                    isCurrent={thread.id === currentThreadId}
                    pinPending={rowActions.isPinPending(thread.id)}
                    renaming={editingThreadId === thread.id}
                    onSelect={t => void rowActions.selectThread(t)}
                    onTogglePin={rowActions.togglePin}
                    onStartRename={t => setEditingThreadId(t.id)}
                    onRename={(t, name) => { setEditingThreadId(null); void rowActions.renameThread(t.id, name); }}
                    onCancelRename={() => setEditingThreadId(null)}
                    onDelete={t => void rowActions.deleteThread(t.id)}
                />
            ))}
            {!fetchError && <RecentRowsPlaceholder count={footerRows - chatRowCount} spacer />}
        </div>
    );
};

export default RecentChats;
