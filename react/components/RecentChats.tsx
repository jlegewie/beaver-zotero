import ChatLoadFailure from './ChatLoadFailure';
import { useChatReconnect } from '../hooks/useChatReconnect';
import { useSurfaceWindow } from '../runtime/SurfaceWindowContext';
import React, { useEffect, useMemo } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { userAtom } from '../atoms/auth';
import { isThreadListViewAtom, isLibraryTabAtom, selectedZoteroTabIdAtom, hasPopupMessagesAtom, threadListFilterAtom, threadListResultKindAtom, ThreadItemFilter } from '../atoms/ui';
import { ThreadData, loadThreadAtom } from '../atoms/threads';
import { threadEntitiesAtom, threadViewsAtom, threadViewKey, EMPTY_THREAD_VIEW, resolveThreadView, loadThreadPageAtom, loadThreadsByItemAtom } from '../atoms/threadList';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { searchableLibraryIdsAtom } from '../atoms/profile';
import { formatCompactTime } from '../utils/formatCompactTime';
import { isThreadInstanceMismatch } from '../../src/services/threads/threadMatches';
import { awaitingInputLabel } from '../../src/services/threads/awaitingInput';
import AwaitingInputDot from './AwaitingInputDot';
import { currentZoteroInstanceRef } from '../../src/utils/zoteroUtils';
import { libraryRefForLibraryID } from '../../src/utils/libraryIdentity';
import { getReaderOrNoteContextItem } from '../utils/zoteroTabContext';
import { buildThreadItemFilter } from '../utils/threadItemFilter';
import { buildRecentChatsItemLookup } from '../utils/recentChatsLookup';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import Button from '@beaver/agent-ui/primitives/Button';
import { useHistoryKind } from '../hooks/useTableList';
import HistoryKindToggle from './tableList/HistoryKindToggle';
import RecentTables, { HistoryFooterContext, type ContextNoun } from './tableList/RecentTables';
import { isTableAttachment } from '../../src/services/artifacts/tableItemIdentity';
import RecentRowsPlaceholder from './RecentRowsPlaceholder';

const MAX_RECENT = 3;
type ContextType = 'recent' | 'file' | 'note';

const RecentChats: React.FC = () => {
    const surfaceWindow = useSurfaceWindow();
    const user = useAtomValue(userAtom);
    const isLibraryTab = useAtomValue(isLibraryTabAtom);
    const selectedTabId = useAtomValue(selectedZoteroTabIdAtom);
    const setIsThreadListView = useSetAtom(isThreadListViewAtom);
    const loadThread = useSetAtom(loadThreadAtom);
    const setFilter = useSetAtom(threadListFilterAtom);
    const setResultKind = useSetAtom(threadListResultKindAtom);
    const currentThreadId = useAtomValue(currentThreadIdAtom);
    const hasPopupMessages = useAtomValue(hasPopupMessagesAtom);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const entities = useAtomValue(threadEntitiesAtom);
    const views = useAtomValue(threadViewsAtom);
    const loadPage = useSetAtom(loadThreadPageAtom);
    const loadByItem = useSetAtom(loadThreadsByItemAtom);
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
    const instance = currentZoteroInstanceRef();
    const scope = useMemo(() => instance ?? undefined, [instance?.zoteroUserId, instance?.zoteroLocalId]);
    const pageKey = threadViewKey({ userId: user?.id ?? '', showAll: false, scope });
    const itemKey = filter ? threadViewKey({ userId: user?.id ?? '', showAll: false, filter }) : null;
    const itemView = itemKey ? views.get(itemKey) ?? EMPTY_THREAD_VIEW : EMPTY_THREAD_VIEW;
    const itemRows = resolveThreadView(itemView, entities).filter(thread => !isThreadInstanceMismatch(scope ?? null, thread));
    const useItems = !!itemKey && (itemView.status !== 'ready' || itemRows.length > 0);
    const activeView = useItems ? itemView : views.get(pageKey) ?? EMPTY_THREAD_VIEW;
    const threads = (useItems ? itemRows : resolveThreadView(activeView, entities)).slice(0, MAX_RECENT);
    const contextType: ContextType = useItems ? ctx?.source === 'reader' ? 'file' : 'note' : 'recent';
    /** What the open tab is, when its chats or tables could be listed: the rows say whether they are its own. */
    const contextNoun: ContextNoun | null = !ctx ? null
        : isTableAttachment(ctx.item) ? 'table'
        : ctx.source === 'reader' ? 'file' : 'note';
    const fetchError = activeView.error;
    const isLoaded = activeView.status === 'ready' || activeView.status === 'error';
    const isFetching = activeView.status === 'loading';
    const retry = () => {
        if (useItems && filter && itemKey) void loadByItem({ key: itemKey, filter, force: true });
        else void loadPage({ key: pageKey, query: '', scope, includeOtherCount: scope !== undefined, force: true });
    };
    // Chats load (and retry) only while they are shown, not behind the Tables view.
    const showChats = kind === 'chats';
    useChatReconnect(retry, showChats && !!fetchError);
    // Query identity and freshness drive loads; the instance deduplicates both surfaces.
    useEffect(() => {
        if (!user || !showChats) return;
        if (filter && itemKey) void loadByItem({ key: itemKey, filter });
    }, [user?.id, showChats, itemKey, filter, loadByItem, itemView.loadedAt]);
    useEffect(() => {
        if (user && showChats && !useItems) void loadPage({ key: pageKey, query: '', scope, includeOtherCount: scope !== undefined });
    }, [user?.id, showChats, pageKey, scope, useItems, loadPage, activeView.loadedAt]);

    const handleSelectThread = async (thread: ThreadData) => {
        if (!user || thread.id === currentThreadId) return;
        try {
            await loadThread({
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
            console.error('RecentChats: error loading thread:', error);
        }
    };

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

    const handleViewAll = () => openFullList(contextType === 'file' || contextType === 'note');

    if (kind === 'tables' && tables) {
        return (
            <RecentTables
                tables={tables}
                limit={MAX_RECENT}
                lookup={tableLookup}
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

    const contextLabel = contextType === 'file' ? 'Related to this file'
        : contextType === 'note' ? 'Related to this note'
        : null;
    const headerLabel = contextLabel ?? 'Recent';
    const spinner = isFetching && threads.length > 0 ? <Spinner size={11} /> : null;

    return (
        <div className={`pt-2 recent-chats${hasPopupMessages ? ' recent-chats-faded' : ''}`}>
            <div className="recent-chats-header">
                {hasTables ? (
                    <>
                        <HistoryKindToggle kind="chats" onChange={setKind} icons className="recent-chats-label" />
                        <HistoryFooterContext
                            noun={contextNoun}
                            related={contextType !== 'recent'}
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
            {/* Switching to Chats starts their load: hold the rows' place. */}
            {hasTables && threads.length === 0 && !fetchError && (!isLoaded || isFetching) && (
                <RecentRowsPlaceholder count={MAX_RECENT} />
            )}
            {threads.map(thread => (
                <div
                    key={thread.id}
                    className="recent-chats-item"
                    role="button"
                    tabIndex={0}
                    aria-label={`${thread.name || 'Unnamed conversation'}, ${formatCompactTime(thread.updatedAt)}${thread.awaitingInput ? `, ${awaitingInputLabel(thread.awaitingInput).toLowerCase()}` : ''}`}
                    onClick={() => handleSelectThread(thread)}
                    onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            handleSelectThread(thread);
                        }
                    }}
                >
                    <span className="recent-chats-item-title">
                        <span className="recent-chats-item-name truncate" dir="auto">
                            {thread.name || 'Unnamed conversation'}
                        </span>
                        {thread.awaitingInput && <AwaitingInputDot awaiting={thread.awaitingInput} />}
                    </span>
                    <span className="recent-chats-item-time">
                        {formatCompactTime(thread.updatedAt)}
                    </span>
                </div>
            ))}
        </div>
    );
};

export default RecentChats;
