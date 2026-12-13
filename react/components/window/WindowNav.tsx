import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { newThreadAtom } from '../../atoms/threads';
import { userAtom } from '../../atoms/auth';
import { creditPlanAtom, hasCreditPlanAtom } from '../../atoms/profile';
import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import { useEventSubscription } from '../../hooks/useEventSubscription';
import { useThreadHistory } from '../../hooks/useThreadHistory';
import { useThreadHistoryScroll } from '../../hooks/useThreadHistoryScroll';
import { useAccountMenuItems } from '../ui/buttons/UserAccountMenuButton';
import { formatPlanName } from '../preferences/BillingSection';
import { Icon, PlusSignIcon, SearchIcon, UserIcon, CancelIcon } from '../icons/icons';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import MenuButton from '@beaver/agent-ui/primitives/MenuButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { isImeKeyEvent } from '@beaver/agent-ui/primitives/ime';
import { filterTablesByTitle, useHistoryKind, useHistoryListMode, useTablesForItem } from '../../hooks/useTableList';
import HistoryKindToggle from '../tableList/HistoryKindToggle';
import HistoryListBody from '../history/HistoryListBody';
import ThreadFilterMenu from '../ui/menus/ThreadFilterMenu';
import { ChipButton } from '../agentRuns/requestChips/ChipButton';
import { CSSIcon, CSSItemTypeIcon } from '../icons/zotero';
import { searchableLibraryIdsAtom } from '../../atoms/profile';
import type { ThreadItemFilter } from '../../atoms/ui';
import { buildThreadItemFilter } from '../../utils/threadItemFilter';

interface WindowNavProps {
    /** Whether the sidebar is collapsed; its content is made inert while it is. */
    collapsed: boolean;
}

/**
 * The separate window's sidebar: new chat, chat search, pinned and recent
 * chats, and the account at the bottom.
 */
const WindowNav: React.FC<WindowNavProps> = ({ collapsed }) => {
    const surfaceWindow = useSurfaceWindow();
    const newThread = useSetAtom(newThreadAtom);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const historyKind = useHistoryKind();
    // The window's own item filter (only offered with tables), apart from the
    // chat list overlay's, which closing that overlay clears.
    const [filter, setFilter] = useState<ThreadItemFilter | null>(null);
    const clearFilter = useCallback(() => setFilter(null), []);
    // Browsing tables loads no chats; a search or filter lists both kinds.
    const history = useThreadHistory({
        filter,
        onFilterUnavailable: clearFilter,
        enabled: historyKind.kind === 'chats' ? true : 'narrowed',
    });
    const { searchQuery, setSearchQuery } = history;
    useEventSubscription('showAllChats', () => {
        setSearchQuery('');
        setFilter(null);
    }, [setSearchQuery]);
    const { hasTables, tables, combined, tabKind, selectTab, showChats, showTables } =
        useHistoryListMode(!!searchQuery.trim() || !!filter, historyKind);
    // Paging follows the chats list.
    const { scrollRef, sentinelRef } = useThreadHistoryScroll(history, !collapsed && showChats);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const navRef = useRef<HTMLElement | null>(null);
    // Tables: every listed one, or those with a row about the filtered item;
    // matched by title, locally and at once.
    const relatedTables = useTablesForItem(hasTables && filter ? { libraryId: filter.libraryId, keys: filter.keys } : null);
    const tableSource = filter ? relatedTables : tables;
    const tableMatches = useMemo(() => filterTablesByTitle(tableSource ?? [], searchQuery), [tableSource, searchQuery]);
    // The filter is offered only with tables: once the last one is gone, it
    // goes too, so no hidden filter keeps narrowing the chats.
    useEffect(() => {
        if (tables && !hasTables) setFilter(null);
    }, [tables, hasTables]);

    const handleSelectFilterItem = async (item: Zotero.Item) => {
        const next = await buildThreadItemFilter(item, searchableLibraryIds);
        if (next) setFilter(next);
    };

    const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (isImeKeyEvent(e.nativeEvent)) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            setSearchQuery('');
            e.currentTarget.blur();
        } else if (e.key === 'Enter') {
            e.preventDefault();
            history.submitSearch();
        }
    };

    const newChatShortcut = Zotero.isMac ? '⌘N' : 'Ctrl+N';

    return (
        <nav
            ref={navRef}
            className="beaver-window-nav-content"
            aria-label={hasTables ? 'History' : 'Chat history'}
            aria-hidden={collapsed}
            // @ts-expect-error `inert` is not in React's attribute typings for this React version.
            inert={collapsed ? '' : undefined}
        >
            {/* Primary action */}
            <div className="beaver-window-nav-top">
                <Tooltip content="New chat" secondaryContent={newChatShortcut} showArrow singleLine>
                    <button
                        type="button"
                        className="beaver-window-nav-button beaver-window-nav-item"
                        onClick={() => { void newThread({ window: surfaceWindow }); }}
                    >
                        <Icon icon={PlusSignIcon} aria-hidden="true" focusable="false" />
                        <span className="truncate">New chat</span>
                    </button>
                </Tooltip>
            </div>

            {/* Search */}
            <div className="beaver-window-nav-search">
                <SearchIcon width={14} height={14} className="beaver-window-nav-search-icon" aria-hidden="true" />
                <input
                    ref={searchInputRef}
                    type="text"
                    className="beaver-window-nav-search-input"
                    placeholder={hasTables ? 'Search chats and tables' : 'Search chats'}
                    aria-label={hasTables ? 'Search chats and tables' : 'Search chats'}
                    value={searchQuery}
                    onChange={e => setSearchQuery(e.target.value)}
                    onKeyDown={handleSearchKeyDown}
                />
                {showChats && history.isLoading ? (
                    <span className="beaver-window-nav-search-trailing"><Spinner size={12} /></span>
                ) : searchQuery ? (
                    <button
                        type="button"
                        className="beaver-window-nav-search-trailing beaver-window-nav-search-clear"
                        aria-label="Clear search"
                        onClick={() => { setSearchQuery(''); searchInputRef.current?.focus(); }}
                    >
                        <CancelIcon width={12} height={12} />
                    </button>
                ) : null}
            </div>

            {/* With tables: the Chats | Tables tabs and, at the right, the
                item filter; its chip goes on a line of its own. */}
            {hasTables && (
                <div className="beaver-window-nav-kind">
                    <HistoryKindToggle kind={tabKind} onChange={selectTab} icons />
                    <div className="beaver-window-nav-kind-end">
                        <ThreadFilterMenu
                            disabled={showChats && history.isLoading}
                            noun="chats and tables"
                            iconOnly
                            activeFilter={filter}
                            onSelect={item => void handleSelectFilterItem(item)}
                            menuPortalContainer={navRef.current?.closest('#beaver-pane-window') as HTMLElement | null}
                        />
                    </div>
                </div>
            )}
            {hasTables && filter && (
                <div className="beaver-window-nav-filter">
                    <ChipButton className="thread-filter-chip" onClick={() => {}} aria-label={`Filtered by ${filter.label}`}>
                        <CSSItemTypeIcon itemType={filter.itemType} className="scale-80" />
                        <span className="truncate">{filter.label}</span>
                        <span
                            role="button"
                            aria-label="Remove filter"
                            className="thread-filter-chip-remove"
                            onClick={(e) => { e.stopPropagation(); setFilter(null); }}
                        >
                            <CSSIcon name="x-8" className="icon-16 scale-80" />
                        </span>
                    </ChipButton>
                </div>
            )}

            {/* History */}
            <div className="beaver-window-nav-scroll scrollbar" ref={scrollRef}>
                <HistoryListBody
                    variant="nav"
                    history={history}
                    mode={{ combined, showChats, showTables }}
                    tableSource={tableSource}
                    tableMatches={tableMatches}
                    filterLabel={filter?.label ?? null}
                    sentinelRef={sentinelRef}
                    inWindow
                />
            </div>

            <WindowAccountFooter />
        </nav>
    );
};

/**
 * The signed-in account at the foot of the sidebar. Clicking it opens the same
 * menu as the header's account button.
 */
const WindowAccountFooter: React.FC = () => {
    const user = useAtomValue(userAtom);
    const creditPlan = useAtomValue(creditPlanAtom);
    const hasCreditPlan = useAtomValue(hasCreditPlanAtom);
    const menuItems = useAccountMenuItems();

    const planLabel = hasCreditPlan ? `${formatPlanName(creditPlan.plan ?? undefined)} plan` : 'No active plan';
    const initial = user?.email?.trim().charAt(0) || '?';

    return (
        <div className="beaver-window-nav-footer">
            {user ? (
                <MenuButton
                    menuItems={menuItems}
                    variant="ghost"
                    className="beaver-window-nav-button beaver-window-nav-account"
                    ariaLabel={`Account ${user.email}, ${planLabel}. Open account menu`}
                    // The footer sits at the window's bottom edge, so the menu
                    // always flips upward; anchor it above the button instead of
                    // over it.
                    positionAdjustment={{ y: -58 }}
                    customContent={(
                        <span className="beaver-window-nav-account-content" aria-hidden="true">
                            <span className="beaver-window-nav-avatar">{initial}</span>
                            <span className="display-flex flex-col min-w-0 flex-1">
                                <span className="beaver-window-nav-account-email truncate">{user.email}</span>
                                <span className="beaver-window-nav-account-plan truncate">{planLabel}</span>
                            </span>
                        </span>
                    )}
                />
            ) : (
                <div className="beaver-window-nav-account-content" style={{ padding: '6px 8px' }}>
                    <span className="beaver-window-nav-avatar"><Icon icon={UserIcon} /></span>
                    <span className="beaver-window-nav-account-plan">Not signed in</span>
                </div>
            )}
        </div>
    );
};

export default WindowNav;
