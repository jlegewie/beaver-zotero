import { logger } from '@beaver/agent-core/platform/logger';
import SearchMenu, { MenuPosition, SearchMenuItem } from '@beaver/agent-ui/primitives/SearchMenu';
import IconButton from '@beaver/agent-ui/primitives/IconButton';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { useAtomValue } from 'jotai';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { UNRESOLVED_LIBRARY_ID } from '../../../../src/utils/libraryIdentity';
import { getPref } from '../../../../src/utils/prefs';
import { getRecentAsync, loadFullItemData } from '../../../../src/utils/zoteroUtils';
import { searchableLibraryIdsAtom } from '../../../atoms/profile';
import { isLibraryTabAtom, selectedZoteroTabIdAtom, ThreadItemFilter } from '../../../atoms/ui';
import { selectedZoteroItemsAtom } from '../../../atoms/zoteroContext';
import { searchSourceItems } from '../../../utils/search';
import { getCurrentContextItemForFilter } from '../../../utils/zoteroTabContext';
import { getActiveZoteroLibraryId } from '../../../utils/zoteroTargetContext';
import { ChipButton } from '../../agentRuns/requestChips/ChipButton';
import { ArrowDownIcon, FilterIcon, Icon } from '../../icons/icons';
import { createThreadFilterMenuItem, ThreadFilterMenuItemContext } from './utils/menuItemFactories';

const RECENT_ITEMS_LIMIT = 5;
const RECENTLY_MODIFIED_LIMIT = 15;

interface RecentItemRef {
    zotero_key: string;
    library_id: number;
}

/**
 * Reads the "recentItems" preference (shared with `AddSourcesMenu`'s recent
 * source list) and resolves each entry to a live Zotero item. Entries with
 * an unresolved portable library ref (library_id 0) are skipped since
 * looking them up throws synchronously.
 */
const getRecentItemsFromPref = async (searchableLibraryIds: number[]): Promise<Zotero.Item[]> => {
    const recentItemsPref = getPref('recentItems');
    if (!recentItemsPref) return [];

    const parsed = JSON.parse(recentItemsPref as string);
    if (!Array.isArray(parsed)) return [];

    const items = await Promise.all(
        parsed
            .filter((entry): entry is RecentItemRef =>
                typeof entry === 'object' &&
                entry !== null &&
                'zotero_key' in entry &&
                'library_id' in entry &&
                entry.library_id !== UNRESOLVED_LIBRARY_ID &&
                searchableLibraryIds.includes(entry.library_id)
            )
            .map((entry) => Zotero.Items.getByLibraryAndKeyAsync(entry.library_id, entry.zotero_key))
    );
    return items.filter((item): item is Zotero.Item => Boolean(item));
};

export interface ThreadFilterMenuProps {
    activeFilter: ThreadItemFilter | null;
    onSelect: (item: Zotero.Item) => void;
    menuPortalContainer?: HTMLElement | null;
    disabled?: boolean;
    /** What the list filters, for the button's label ("chats", "chats and tables"). */
    noun?: string;
    /**
     * A ghost icon button beside the Chats and Tables tabs, in place of the
     * "Filter" chip, gray like a selected tab while a filter is on. Its
     * menu opens aligned to its right edge.
     */
    iconOnly?: boolean;
}

const MENU_WIDTH = 250;

/**
 * Trigger button + single-select item picker for filtering the thread list
 * to chats related to a Zotero item. The default (no-query) view offers the
 * current reader/note/library selection as the first row, followed by
 * recently used items; typing searches by title, creator, and year.
 */
const ThreadFilterMenu: React.FC<ThreadFilterMenuProps> = ({ activeFilter, onSelect, menuPortalContainer, disabled, noun = 'chats', iconOnly = false }) => {
    const [isMenuOpen, setIsMenuOpen] = useState(false);
    const [menuPosition, setMenuPosition] = useState<MenuPosition>({ x: 0, y: 0 });
    const [searchQuery, setSearchQuery] = useState('');
    const [searchResults, setSearchResults] = useState<Zotero.Item[]>([]);
    const [contextItem, setContextItem] = useState<Zotero.Item | null>(null);
    const [recentItems, setRecentItems] = useState<Zotero.Item[]>([]);

    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const isLibraryTab = useAtomValue(isLibraryTabAtom);
    const selectedTabId = useAtomValue(selectedZoteroTabIdAtom);
    const selectedZoteroItems = useAtomValue(selectedZoteroItemsAtom);

    // Guards against a stale search response overwriting a newer one.
    const currentSearchRef = useRef<string>('');

    // Builds the default (no-query) rows whenever the menu opens: the
    // current reader/note/library selection, followed by recently used
    // items. Both sources are filtered to searchable libraries only.
    useEffect(() => {
        if (!isMenuOpen) {
            setContextItem(null);
            setRecentItems([]);
            return;
        }

        let isCancelled = false;

        const buildDefaultItems = async () => {
            const rawContextItem = getCurrentContextItemForFilter(isLibraryTab, selectedTabId, selectedZoteroItems);
            const resolvedContextItem = rawContextItem && searchableLibraryIds.includes(rawContextItem.libraryID)
                ? rawContextItem
                : null;

            const recentFromPref = await getRecentItemsFromPref(searchableLibraryIds);

            // Prefer the active library for "recently modified" items; fall
            // back to the user library only if it's searchable, otherwise
            // skip this source entirely (no library to hard-code safely).
            const activeLibraryId = getActiveZoteroLibraryId();
            const recentLibraryId = activeLibraryId !== null && searchableLibraryIds.includes(activeLibraryId)
                ? activeLibraryId
                : searchableLibraryIds.includes(Zotero.Libraries.userLibraryID)
                    ? Zotero.Libraries.userLibraryID
                    : null;
            const recentlyModifiedRaw = recentLibraryId !== null
                ? (await getRecentAsync(recentLibraryId, { limit: RECENTLY_MODIFIED_LIMIT })) as Zotero.Item[]
                : [];
            // Annotations and other child items resolve to their parent
            // regular item before the type filter below.
            const recentlyModified = recentlyModifiedRaw
                .map((item) => item.parentItem ?? item)
                .filter((item): item is Zotero.Item => Boolean(item))
                .filter((item) => item.isRegularItem() || item.isAttachment() || item.isNote());

            const combinedRecent = [...recentFromPref, ...recentlyModified]
                .filter((item) => searchableLibraryIds.includes(item.libraryID))
                .filter((item, index, self) => index === self.findIndex((candidate) => candidate.id === item.id))
                .filter((item) => !resolvedContextItem || item.id !== resolvedContextItem.id)
                .slice(0, RECENT_ITEMS_LIMIT);

            const itemsToLoad = resolvedContextItem ? [resolvedContextItem, ...combinedRecent] : combinedRecent;
            await loadFullItemData(itemsToLoad);

            if (isCancelled) return;
            setContextItem(resolvedContextItem);
            setRecentItems(combinedRecent);
        };

        buildDefaultItems().catch((error) => {
            logger(`ThreadFilterMenu.buildDefaultItems: ${error}`, 1);
        });

        return () => {
            isCancelled = true;
        };
    }, [isMenuOpen, searchableLibraryIds, isLibraryTab, selectedTabId, selectedZoteroItems]);

    const defaultMenuItems = useMemo<SearchMenuItem[]>(() => {
        const ctx: ThreadFilterMenuItemContext = { activeFilter, onSelect };
        const rows: SearchMenuItem[] = [];
        if (contextItem) {
            rows.push(createThreadFilterMenuItem(contextItem, ctx));
        }
        if (recentItems.length > 0) {
            rows.push({ label: 'Recent Items', isGroupHeader: true, onClick: () => {} });
            rows.push(...recentItems.map((item) => createThreadFilterMenuItem(item, ctx)));
        }
        return rows;
    }, [contextItem, recentItems, activeFilter, onSelect]);

    const handleSearch = useCallback(async (query: string, limit: number = 10) => {
        if (!query.trim()) return;

        const searchId = Date.now().toString();
        currentSearchRef.current = searchId;

        try {
            // The filter search intentionally targets regular items only —
            // attachments and notes remain reachable as filter targets
            // through the current-context row and recent items above.
            const isCurrent = () => searchId === currentSearchRef.current;
            const result = await searchSourceItems(query, searchableLibraryIds, limit, {
                include: (item) => item.isRegularItem(),
                isCurrent,
            });
            if (result && isCurrent()) setSearchResults(result.items);
        } catch (error) {
            logger(`ThreadFilterMenu.handleSearch: ${error}`, 1);
        }
    }, [searchableLibraryIds]);

    const searchResultMenuItems = useMemo<SearchMenuItem[]>(() => {
        const ctx: ThreadFilterMenuItemContext = { activeFilter, onSelect };
        return searchResults.map((item) => createThreadFilterMenuItem(item, ctx));
    }, [searchResults, activeFilter, onSelect]);

    const menuItems = searchQuery.trim() ? searchResultMenuItems : defaultMenuItems;

    const handleButtonClick = useCallback((e: React.MouseEvent) => {
        const rect = e.currentTarget.getBoundingClientRect();
        // The icon sits at the row's right end: the menu opens leftward from it.
        const x = iconOnly ? Math.max(8, rect.right - MENU_WIDTH) : rect.left;
        setMenuPosition({ x, y: rect.bottom });
        setIsMenuOpen(true);
    }, [iconOnly]);

    const handleMenuClose = useCallback(() => {
        setIsMenuOpen(false);
        setSearchQuery('');
        setSearchResults([]);
    }, []);

    return (
        <>
            {iconOnly ? (
                <Tooltip content="Filter by Zotero item" showArrow singleLine disabled={isMenuOpen}>
                    <IconButton
                        icon={FilterIcon}
                        variant="ghost"
                        onClick={handleButtonClick}
                        className={`thread-filter-icon-button${activeFilter || isMenuOpen ? ' thread-filter-icon-button-active' : ''}`}
                        // The visible tooltip's words first, so voice control finds it;
                        // the active filter after, since the button opens a menu, not a toggle.
                        ariaLabel={activeFilter ? `Filter by Zotero item, filtered by ${activeFilter.label}` : 'Filter by Zotero item'}
                        ariaHasPopup="menu"
                        ariaExpanded={isMenuOpen}
                        disabled={disabled}
                    />
                </Tooltip>
            ) : (
                <Tooltip content={`Filter ${noun} by Zotero item`} disabled={isMenuOpen}>
                    <ChipButton
                        onClick={handleButtonClick}
                        aria-label={`Filter ${noun} by Zotero item`}
                        aria-haspopup="menu"
                        aria-expanded={isMenuOpen}
                        disabled={disabled}
                    >
                        <Icon icon={FilterIcon} className="scale-12" />
                        <span>Filter</span>
                        <Icon icon={ArrowDownIcon} className="scale-11" />
                    </ChipButton>
                </Tooltip>
            )}
            <SearchMenu
                menuItems={menuItems}
                isOpen={isMenuOpen}
                onClose={handleMenuClose}
                position={menuPosition}
                useFixedPosition
                verticalPosition="below"
                width={`${MENU_WIDTH}px`}
                maxHeight="300px"
                onSearch={handleSearch}
                noResultsText="No results found"
                placeholder="Search by author, year and title"
                searchQuery={searchQuery}
                setSearchQuery={setSearchQuery}
                onEmptyBackspace={handleMenuClose}
                portalContainer={menuPortalContainer}
            />
        </>
    );
};

export default ThreadFilterMenu;
