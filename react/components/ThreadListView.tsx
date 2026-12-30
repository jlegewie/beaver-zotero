import React, { useRef, useCallback, useMemo } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { SearchIcon } from './icons/icons';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { isThreadListViewAtom, threadListFilterAtom, threadListResultKindAtom, showAllThreadInstancesAtom } from '../atoms/ui';
import { projectsAtom, projectsFailedAtom, threadViewsAtom, threadViewKey } from '../atoms/threadList';
import type { ThreadData } from '../atoms/threads';
import { userAtom } from '../atoms/auth';
import { searchableLibraryIdsAtom } from '../atoms/profile';
import { buildThreadItemFilter } from '../utils/threadItemFilter';
import { useThreadHistory } from '../hooks/useThreadHistory';
import { useThreadHistoryScroll } from '../hooks/useThreadHistoryScroll';
import { isThreadInstanceMismatch } from '../../src/services/threads/threadMatches';
import { ChipButton } from '@beaver/agent-ui/chat/ChipButton';
import { CSSIcon, CSSItemTypeIcon } from './icons/zotero';
import ThreadFilterMenu from './ui/menus/ThreadFilterMenu';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { isImeKeyEvent } from '@beaver/agent-ui/primitives/ime';
import { filterTablesByTitle, useHistoryKind, useHistoryListMode, useTablesForItem } from '../hooks/useTableList';
import HistoryKindToggle from './tableList/HistoryKindToggle';
import HistoryListBody from './history/HistoryListBody';

interface ThreadListViewProps {
    isWindow?: boolean;
}

const ThreadListView: React.FC<ThreadListViewProps> = ({ isWindow = false }) => {
    const setIsThreadListView = useSetAtom(isThreadListViewAtom);
    const user = useAtomValue(userAtom);
    const filter = useAtomValue(threadListFilterAtom);
    const setFilter = useSetAtom(threadListFilterAtom);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const views = useAtomValue(threadViewsAtom);
    const historyKind = useHistoryKind();
    // Read once: the list opens on these results and the user narrows from there.
    const initialResultKind = useAtomValue(threadListResultKindAtom);

    // Instance scoping: hide threads stamped by other Zotero accounts/installs
    // by default; "Show all" reveals them. Global so the choice survives closing
    // and reopening the thread list.
    const showAllInstances = useAtomValue(showAllThreadInstancesAtom);
    const setShowAllInstances = useSetAtom(showAllThreadInstancesAtom);

    const clearFilter = useCallback(() => setFilter(null), [setFilter]);
    // Browsing tables loads no chats; a search or filter lists both kinds.
    const history = useThreadHistory({
        filter,
        onFilterUnavailable: clearFilter,
        enabled: historyKind.kind === 'chats' ? true : 'narrowed',
    });
    const { hasTables, tables, combined, tabKind, selectTab, showChats, showTables } =
        useHistoryListMode(!!history.searchQuery.trim() || !!filter, historyKind, initialResultKind);
    // Paging follows the chats list.
    const { scrollRef, sentinelRef } = useThreadHistoryScroll(history, showChats);
    // Tables: every listed one, or those with a row about the filtered item;
    // matched by title while searching.
    const relatedTables = useTablesForItem(hasTables && filter ? { libraryId: filter.libraryId, keys: filter.keys } : null);
    const tableSource = filter ? relatedTables : tables;
    const tableMatches = useMemo(
        () => filterTablesByTitle(tableSource ?? [], history.searchQuery),
        [tableSource, history.searchQuery],
    );
    const {
        activeQuery,
        isLoading,
        view,
        instanceRef,
        rows,
        pinnedThreads,
        groups,
    } = history;

    const containerRef = useRef<HTMLDivElement | null>(null);
    const menuPortalContainer = containerRef.current?.closest('[id^="beaver-react-root-"], #beaver-pane-window') as HTMLElement | null;
    const searchInputRef = useRef<HTMLInputElement | null>(null);

    // The filter menu's own search input holds focus while the menu is open
    // and nothing restores it on close, so refocus after the close settles.
    const focusSearchInput = () => {
        setTimeout(() => searchInputRef.current?.focus(), 5);
    };

    const handleSearchKeyDown = (e: React.KeyboardEvent) => {
        if (isImeKeyEvent(e.nativeEvent)) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            setIsThreadListView(false);
            return;
        }
        if (e.key === 'Enter') {
            history.submitSearch();
        }
    };

    const handleSelectFilterItem = async (item: Zotero.Item) => {
        const f = await buildThreadItemFilter(item, searchableLibraryIds);
        if (f) setFilter(f);
        focusSearchInput();
    };

    const toggleShowAllInstances = (next: boolean) => {
        setShowAllInstances(next);
    };

    // ---- Derivations -------------------------------------------------------

    // Item-filtered mode partitions client-side, so its hidden count is exact.
    const filteredMismatchCount = useMemo(
        () => filter
            ? rows.filter(t => isThreadInstanceMismatch(instanceRef, {
                zoteroUserId: t.zoteroUserId, zoteroLocalId: t.zoteroLocalId,
            })).length
            : 0,
        [filter, rows, instanceRef]
    );

    const displayedCount = groups.reduce((n, group) => n + group.threads.length, 0);
    const projects = useAtomValue(projectsAtom);
    const projectsFailed = useAtomValue(projectsFailedAtom);
    const hasVisibleRows = groups.length > 0 || pinnedThreads.length > 0
        || (history.showPinnedGroup && !history.searchQuery.trim() && (projects.length > 0 || projectsFailed));

    // Threads hidden by instance scoping: exact client-side count when
    // item-filtered, the backend-reported count otherwise. Only a scoped first
    // page carries one, so a search view never has its own — fall back to the
    // plain view's, which is what the escape hatch below is about anyway.
    const baseViewKey = useMemo(
        () => (user ? threadViewKey({ userId: user.id, showAll: showAllInstances, scope: instanceRef }) : ''),
        [user, showAllInstances, instanceRef]
    );
    const reportedOtherCount = view.otherInstanceCount ?? views.get(baseViewKey)?.otherInstanceCount ?? 0;
    const hiddenInstanceCount = filter ? filteredMismatchCount : reportedOtherCount;
    // Whether the escape hatch out of instance scoping should be offered.
    const canShowHidden = !isLoading && !showAllInstances && hiddenInstanceCount > 0;
    // Search responses carry no count, so the retained one describes the
    // unfiltered list rather than the current results — drop the number there.
    // Item-filtered mode partitions client-side, so its count is exact.
    const hasExactHiddenCount = !!filter || !activeQuery;
    const hiddenCountSummary = !hasExactHiddenCount
        ? 'Chats from other Zotero profiles are hidden'
        : hiddenInstanceCount === 1
            ? '1 chat from a different Zotero profile is hidden'
            : `${hiddenInstanceCount} chats from other Zotero profiles are hidden`;
    const hiddenExplanation = !hasExactHiddenCount
        ? 'Some of your chats were created in a different Zotero profile. Beaver keeps chat history separate for each one.'
        : hiddenInstanceCount === 1
            ? 'You have 1 chat that was created in a different Zotero profile. Beaver keeps chat history separate for each one.'
            : `You have ${hiddenInstanceCount} chats that were created in a different Zotero profile. Beaver keeps chat history separate for each one.`;

    const itemFilterChip = filter && (
        <ChipButton
            className="thread-filter-chip"
            onClick={() => {}}
            aria-label={`Filtered by ${filter.label}`}
        >
            <CSSItemTypeIcon itemType={filter.itemType} className="scale-80" />
            <span className="truncate">{filter.label}</span>
            <span
                role="button"
                aria-label="Remove filter"
                className="thread-filter-chip-remove"
                onClick={(e) => { e.stopPropagation(); setFilter(null); focusSearchInput(); }}
            >
                <CSSIcon name="x-8" className="icon-16 scale-80" />
            </span>
        </ChipButton>
    );

    // Active-scope chip mirroring the item-filter chip beside it: it names the
    // current scope, and clicking it (the "x") drops back to this profile. The
    // entry point into "show all" lives in the footer / empty state below the list.
    const scopeChip = showChats && showAllInstances && (
        <div className="thread-filter-row-end">
            <Tooltip
                content="Showing all Zotero profiles"
                secondaryContent="Beaver normally shows only chats created with this Zotero profile."
                width="220px"
            >
                <ChipButton
                    onClick={() => toggleShowAllInstances(false)}
                    aria-label="Showing chats from all Zotero profiles. Show only this profile's chats"
                >
                    <span className="truncate">All profiles</span>
                    <span className="thread-filter-chip-remove" aria-hidden="true">
                        <CSSIcon name="x-8" className="icon-16 scale-80" />
                    </span>
                </ChipButton>
            </Tooltip>
        </div>
    );

    const filterMenu = (
        <ThreadFilterMenu
            disabled={showChats && isLoading}
            noun={hasTables ? 'chats and tables' : 'chats'}
            iconOnly={hasTables}
            activeFilter={filter}
            onSelect={handleSelectFilterItem}
            menuPortalContainer={menuPortalContainer}
        />
    );

    // With tables: the Chats | Tables tabs and, at the right, the filter;
    // the active chips go on a line of their own. Without: the chats' row.
    const filterRow = hasTables ? (
        <>
            <div className="thread-filter-row thread-kind-row">
                <HistoryKindToggle kind={tabKind} onChange={selectTab} icons />
                <div className="thread-filter-row-end">{filterMenu}</div>
            </div>
            {(itemFilterChip || scopeChip) && (
                <div className="thread-filter-row">
                    {itemFilterChip}
                    {scopeChip}
                </div>
            )}
        </>
    ) : (
        <div className="thread-filter-row">
            {filterMenu}
            {filter && (
                <>
                    <div className="thread-filter-divider" />
                    {itemFilterChip}
                </>
            )}
            {scopeChip}
        </div>
    );

    const chatsCount = showChats && !isLoading ? displayedCount : null;
    const tablesCount = showTables && tableSource ? tableMatches.length : null;
    // "Showing 3 chats and 2 tables related to …": a kind with nothing found
    // is left out, unless nothing was found at all (then the empty state below
    // says so). Without tables, the chats count as it always has.
    const filterCountParts = (hasTables
        ? [
            chatsCount ? `${chatsCount} chat${chatsCount === 1 ? '' : 's'}` : null,
            tablesCount ? `${tablesCount} table${tablesCount === 1 ? '' : 's'}` : null,
        ]
        : [chatsCount !== null ? `${chatsCount} chat${chatsCount === 1 ? '' : 's'}` : null]
    ).filter(Boolean);

    const closeList = () => setIsThreadListView(false);
    // Only ever true while showing all instances: the scoped list holds no
    // chats from other profiles to label.
    const isForeign = (thread: ThreadData) => isThreadInstanceMismatch(instanceRef, {
        zoteroUserId: thread.zoteroUserId, zoteroLocalId: thread.zoteroLocalId,
    });

    return (
        <div className="display-flex flex-col flex-1 min-h-0" ref={containerRef}>
            {/* Title: "History" once it lists tables too. */}
            <div className="thread-overlay-title mb-1">{hasTables ? 'History' : 'Chats'}</div>

            {/* Search bar */}
            <div className="px-3 pb-2">
                <div className="thread-search-wrapper">
                    <SearchIcon
                        width={14}
                        height={14}
                        className="thread-search-icon"
                    />
                    <input
                        type="text"
                        className="thread-search-input"
                        placeholder={hasTables ? 'Search chats and tables...' : 'Search chats...'}
                        aria-label={hasTables ? 'Search chats and tables' : 'Search chats'}
                        value={history.searchQuery}
                        onChange={e => history.setSearchQuery(e.target.value)}
                        onKeyDown={handleSearchKeyDown}
                        autoFocus
                        ref={searchInputRef}
                    />
                    {showChats && isLoading && (
                        <div className="thread-search-spinner">
                            <Spinner size={12} />
                        </div>
                    )}
                </div>
            </div>

            {filterRow}
            {filter && filterCountParts.length > 0 && (
                <div className="thread-filter-count">
                    Showing {filterCountParts.join(' and ')} related to {filter.label}
                </div>
            )}

            {/* Thread list */}
            <div className="flex-1 min-h-0 overflow-y-auto px-1" ref={scrollRef}>
                <HistoryListBody
                    variant="overlay"
                    history={history}
                    mode={{ combined, showChats, showTables }}
                    tableSource={tableSource}
                    tableMatches={tableMatches}
                    filterLabel={filter?.label ?? null}
                    sentinelRef={sentinelRef}
                    inWindow={isWindow}
                    isForeign={isForeign}
                    hiddenChats={canShowHidden ? { explanation: hiddenExplanation, showAll: () => toggleShowAllInstances(true) } : null}
                    onChatOpened={closeList}
                    onTableOpened={closeList}
                />
            </div>

            {/* Footer: instance-scoping escape hatch. Outside the scroll area so
                it stays visible, and only while the list has rows — an empty
                list gets the prominent variant above instead. */}
            {showChats && canShowHidden && hasVisibleRows && (
                <div className="thread-filter-footer-note">
                    {hiddenCountSummary}
                    {' · '}
                    <span
                        role="button"
                        tabIndex={0}
                        className="font-color-accent-blue cursor-pointer"
                        onClick={() => toggleShowAllInstances(true)}
                        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleShowAllInstances(true); } }}
                    >
                        Show all
                    </span>
                </div>
            )}
        </div>
    );
};

export default ThreadListView;
