/**
 * Zotero 8 context menu integration via MenuManager API.
 *
 * Registers right-click context menus in Zotero's library pane that let
 * users run Beaver actions directly from item/collection selections.
 *
 * Gated behind a capability check: if `Zotero.MenuManager` is not available
 * (Zotero 7), this module is a complete no-op.
 *
 * IMPORTANT: This module lives in the esbuild bundle. It must NOT import from
 * `react/types/actionStorage` or `react/types/settings` because those
 * transitively pull in `react/store` (Jotai), which is only available in
 * the webpack bundle. Instead, we duplicate the minimal merge logic here,
 * importing only from safe sources (builtinActions, actions types, prefs).
 */

import { supportedPaper } from '../services/pdfRecovery/selection';
import { selectedItems } from '../services/pdfRecovery/selectionInput';
import { resolveChatWindow } from '../runtime/navigation';

import {
    Action,
    ActionCustomizations,
    settleLockedOverrides,
    isActionCustomizations,
    isStoredAction,
    normalizeStoredAction,
    normalizeStoredOverride,
} from '@beaver/agent-core/types/actions';
import { ALL_BUILTIN_ACTIONS } from '../../react/types/builtinActions';
import { getPref } from '../utils/prefs';
import { getSelectedCollection, getSelectedLibraryId, isCollectionTargetViewType } from '../utils/zoteroSelection';
import { openPreferencesWindow } from '../ui/openPreferencesWindow';
import {
    offersActionForItems,
    hasItemTargets,
    isItemTargetKind,
    itemTargetKind,
    resolveItemTargets,
    summarizeItemSelection,
    type ItemSelectionKinds,
} from '../services/actions/actionItemTargets';
import { exportNoteWithProgress, NOTE_EXPORT_FORMATS } from './noteExportCommand';
import { canCreateTableIn, createAndOpenTable, newTableScope, newTableTitle } from './newTableCommand';
import type { LibraryScope } from '@beaver/agent-core/layouts/table';
import { detachAllTableOpenLabels } from './tableOpenMenuLabel';
import config from '../../package.json';

// ---------------------------------------------------------------------------
// Zotero 10 collection-selection compat.
//
// Collection menu contexts (`main/library/collection`) used to expose a
// singular `collectionTreeRow`. Zotero 10 replaces it with a getter that
// throws when read and adds `collectionTreeRows`, an array of the full
// selection in selection order. Zotero 8/9 contexts only have the singular
// property. Always probe the plural array first: on Zotero 10 the throw
// fires on the property read itself, so touching `collectionTreeRow` first
// (even via optional chaining or destructuring) throws before the plural
// fallback can run.
// ---------------------------------------------------------------------------

function readCollectionTreeRows(context: any): any[] {
    try {
        if (Array.isArray(context?.collectionTreeRows)) return context.collectionTreeRows;
    } catch { /* ignore */ }
    try {
        const row = context?.collectionTreeRow;
        return row ? [row] : [];
    } catch {
        return [];
    }
}

/**
 * The rows a collection action should act on: every selected row, but only
 * when they are all collections, saved searches, or the special views listed
 * in `COLLECTION_TARGET_VIEW_TYPES` (never a library root). Mirrors
 * `collectionTargetSelection` in the React bundle.
 */
function collectionTargetRows(context: any): any[] {
    const rows = readCollectionTreeRows(context);
    if (rows.length === 0) return [];
    const allTargets = rows.every((row) => {
        try {
            return row?.isCollection?.() === true || isCollectionTargetViewType(row?.type);
        } catch {
            return false;
        }
    });
    return allTargets ? rows : [];
}

/** A collections-tree row's display name, e.g. "Unfiled Items" or a saved search's name. */
function readRowName(row: any): string {
    try {
        const name = row?.getName?.();
        if (typeof name === 'string' && name) return name;
    } catch {
        // fall through
    }
    return typeof row?.ref?.name === 'string' ? row.ref.name : '';
}

// ---------------------------------------------------------------------------
// Selection state — determined per popup-show by submenu onShowing, consumed
// by filterItemAction. Safe because submenu onShowing always fires before
// inner menu items' onShowing (parent popup → submenu popup order).
//
// Each action follows the shared rule in `actionItemTargets`: it shows when it
// acts on something in the selection, where a paper and its file stand in for
// each other. On execution it attaches what it acts on and drops the rest.
// ---------------------------------------------------------------------------

interface SelectionCounts { items: number; attachment: number; note: number; table: number }
interface ItemMenuSelection { kinds: ItemSelectionKinds; counts: SelectionCounts }
let itemMenuSelection: ItemMenuSelection | null = null;

function readItemMenuSelection(items: any[]): ItemMenuSelection {
    const counts: SelectionCounts = { items: 0, attachment: 0, note: 0, table: 0 };
    for (const item of items) {
        const kind = itemTargetKind(item);
        if (kind) counts[kind]++;
    }
    return { kinds: summarizeItemSelection(items), counts };
}

/** Count of selected items some action could act on. */
function countTotal(c: SelectionCounts): number {
    return c.items + c.attachment + c.note + c.table;
}

/** Human-readable composition label (e.g. "3 items, 1 note"). */
function countsLabel(c: SelectionCounts): string {
    const parts: string[] = [];
    if (c.items > 0) parts.push(`${c.items} item${c.items !== 1 ? 's' : ''}`);
    if (c.attachment > 0) parts.push(`${c.attachment} attachment${c.attachment !== 1 ? 's' : ''}`);
    if (c.note > 0) parts.push(`${c.note} note${c.note !== 1 ? 's' : ''}`);
    if (c.table > 0) parts.push(`${c.table} table${c.table !== 1 ? 's' : ''}`);
    return parts.join(', ');
}

const ITEM_MENU_ID = 'beaver-item-context-menu';
const COLLECTION_MENU_ID = 'beaver-collection-context-menu';
const NOTE_EXPORT_MENU_ID = 'beaver-note-export-menu';
const NEW_TABLE_FILE_MENU_ID = 'beaver-new-table-file-menu';
const NEW_TABLE_COLLECTION_MENU_ID = 'beaver-new-table-collection-menu';
// Menu icons. Only for menus where Zotero shows icons on its own entries (the
// item and collection context menus); MenuManager renders them the same way,
// so they appear exactly where Zotero's own icons do on each platform.
const TABLE_ICON = `chrome://${config.config.addonRef}/content/icons/table.svg`;
const FIND_PDFS_ICON = `chrome://${config.config.addonRef}/content/icons/find-pdfs.svg`;
const ACTIONS_ICON = `chrome://${config.config.addonRef}/content/icons/beaver-actions.svg`;
const PLUGIN_ID = config.config.addonID;

// Store the namespaced keys returned by MenuManager.registerMenu().
// MenuManager internally namespaces the menuID with the pluginID
// (e.g. "beaver@jlegewie.com-beaver-item-context-menu") and
// unregisterMenu() requires that namespaced key, not the raw menuID.
let registeredKeys: string[] = [];
let prefObserverSymbol: symbol | null = null;

// ---------------------------------------------------------------------------
// Minimal action merge (avoids importing actionStorage → settings → store)
// ---------------------------------------------------------------------------

function getActionCustomizations(): ActionCustomizations {
    try {
        const raw = getPref('actions');
        if (raw && typeof raw === 'string') {
            const parsed = JSON.parse(raw);
            if (isActionCustomizations(parsed)) {
                // Accept both stored shapes (legacy single `targetType` and
                // current `targets` array) and normalize
                parsed.custom = parsed.custom.filter(isStoredAction).map(a => normalizeStoredAction(a as unknown as Record<string, unknown>));
                // Same as actionStorage.
                settleLockedOverrides(parsed, ALL_BUILTIN_ACTIONS);
                return parsed;
            }
        }
    } catch (_e) { /* ignore */ }
    return { version: 1, overrides: {}, custom: [] };
}

export function getMergedActions(): Action[] {
    const c = getActionCustomizations();
    const actions: Action[] = [];

    for (const builtin of ALL_BUILTIN_ACTIONS) {
        // Keep this esbuild-side merge aligned with actionStorage: a locked
        // built-in always uses its shipped definition, including when an older
        // version left behind field overrides or a hidden flag.
        const override = builtin.locked ? undefined : c.overrides[builtin.id];
        if (override?.hidden) continue;
        if (builtin.deprecated && !override) continue;

        const merged: Action = { ...builtin };
        if (override) {
            const o = normalizeStoredOverride(override);
            if (o.title !== undefined) merged.title = o.title;
            if (o.text !== undefined) merged.text = o.text;
            if (o.name !== undefined) merged.name = o.name;
            if (o.id_model !== undefined) merged.id_model = o.id_model;
            if (o.targets !== undefined) merged.targets = o.targets;
            if (o.multipleItems !== undefined) merged.multipleItems = o.multipleItems;
            // null = cleared; coerce to undefined so it doesn't leak onto Action.
            if (o.category !== undefined) merged.category = o.category ?? undefined;
            if (o.argumentHint !== undefined) merged.argumentHint = o.argumentHint;
            if (o.sortOrder !== undefined) merged.sortOrder = o.sortOrder;
        }
        actions.push(merged);
    }

    for (const custom of c.custom) {
        actions.push({ ...custom });
    }

    actions.sort((a, b) => {
        const orderDiff = (a.sortOrder ?? 999) - (b.sortOrder ?? 999);
        if (orderDiff !== 0) return orderDiff;
        return a.title.localeCompare(b.title);
    });

    return actions;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export function initContextMenus(): void {
    if (typeof (Zotero as any).MenuManager?.registerMenu !== 'function') {
        ztoolkit.log('zoteroContextMenu: MenuManager not available, skipping');
        return;
    }
    // Clear stale Beaver DOM left by a prior version that didn't get a chance
    // to clean up (e.g., upgraded mid-session).
    removeStaleMenuDOM();
    registerMenus();
    startPrefObserver();
}

export function cleanupContextMenus(): void {
    stopPrefObserver();

    // Unregistering leaves the entries' DOM behind; remove it ourselves.
    unregisterMenus();
    removeStaleMenuDOM();
    detachAllTableOpenLabels();
}

// ---------------------------------------------------------------------------
// Menu registration
// ---------------------------------------------------------------------------

/**
 * Wrap an onShowing handler to swallow any throw and default to hidden.
 * `label` identifies the handler in logs so a failing action is traceable
 * when many wrappers share the same root cause.
 */
function safeOnShowing(
    label: string,
    fn: (event: any, context: any) => void,
): (event: any, context: any) => void {
    // Log at most once per wrapped handler to avoid spamming on every
    // popupshowing when a handler throws consistently.
    let logged = false;
    return (event: any, context: any) => {
        try {
            fn(event, context);
        } catch (e) {
            try { context?.setVisible?.(false); } catch { /* ignore */ }
            if (!logged) {
                logged = true;
                try {
                    ztoolkit.log(`zoteroContextMenu: onShowing threw in "${label}", hiding menu item: ${e}`);
                } catch { /* ignore — logger must not break the wrapper guarantee */ }
            }
        }
    };
}

function unregisterMenus(): void {
    const MenuManager = (Zotero as any).MenuManager;
    if (!MenuManager) return;

    for (const key of registeredKeys) {
        try { MenuManager.unregisterMenu(key); } catch (_e) { /* ignore */ }
    }
    registeredKeys = [];
}

function registerMenus(): void {
    const MenuManager = (Zotero as any).MenuManager;
    if (!MenuManager) return;

    // Unregister existing menus first using stored namespaced keys
    unregisterMenus();

    const actions = getMergedActions();

    // --- Item context menu ---
    const itemActions = actions.filter(a => a.targets.some(isItemTargetKind));

    // Always register — at minimum shows "Add custom action..."
    const itemKey = MenuManager.registerMenu({
        menuID: ITEM_MENU_ID,
        pluginID: PLUGIN_ID,
        target: 'main/library/item',
        menus: [{
            menuType: 'menuitem' as const,
            l10nID: 'beaver-context-menu-find-pdfs',
            icon: FIND_PDFS_ICON,
            onShowing: safeOnShowing('find-missing-pdfs', (_event: any, context: any) => {
                context.setVisible(!!Zotero.Beaver.pdfRecovery && !!Zotero.Beaver.account?.getSnapshot().session
                    && !!context.items?.some((item: Zotero.Item) =>
                        supportedPaper(item) && !item.deleted && !item.isFeedItem
                    ));
            }),
            onCommand: (_event: any, context: any) => {
                if (context.items?.length) Zotero.Beaver.pdfRecovery?.findMissing(selectedItems(context.items));
            },
        }, {
            menuType: 'submenu' as const,
            l10nID: 'beaver-context-menu-submenu',
            icon: ACTIONS_ICON,
            onShowing: safeOnShowing('item-submenu', (_event: any, context: any) => {
                const { items, setVisible } = context;

                // Reset module-level state
                itemMenuSelection = null;

                if (!items || items.length === 0) {
                    setVisible(false);
                    return;
                }
                // Hide for annotations — not yet supported
                if (items.every((i: any) => i.isAnnotation?.())) {
                    setVisible(false);
                    return;
                }

                // Determine what the selection offers actions
                const selection = readItemMenuSelection(items);
                if (!hasItemTargets(selection.kinds)) {
                    setVisible(false);
                    return;
                }

                itemMenuSelection = selection;
                setVisible(true);
            }),
            menus: buildItemMenuItems(itemActions),
        }],
    });
    if (itemKey) registeredKeys.push(itemKey);

    // --- Collection context menu ---
    const collectionActions = actions.filter(a => a.targets.includes('collection'));

    const collectionKey = MenuManager.registerMenu({
        menuID: COLLECTION_MENU_ID,
        pluginID: PLUGIN_ID,
        target: 'main/library/collection',
        menus: [{
            menuType: 'submenu' as const,
            l10nID: 'beaver-context-menu-submenu',
            icon: ACTIONS_ICON,
            onShowing: safeOnShowing('collection-submenu', (_event: any, context: any) => {
                const { setVisible } = context;
                setVisible(collectionTargetRows(context).length > 0);
            }),
            menus: buildCollectionMenuItems(collectionActions),
        }],
    });
    if (collectionKey) registeredKeys.push(collectionKey);

    // --- Note export (any note, whoever wrote it) ---
    const noteExportKey = MenuManager.registerMenu({
        menuID: NOTE_EXPORT_MENU_ID,
        pluginID: PLUGIN_ID,
        target: 'main/library/item',
        menus: [{
            menuType: 'submenu' as const,
            l10nID: 'beaver-note-export-submenu',
            onShowing: safeOnShowing('note-export-submenu', (_event: any, context: any) => {
                context.setVisible(singleSelectedNote(context) !== null);
            }),
            menus: NOTE_EXPORT_FORMATS.map(({ format, name }) => ({
                menuType: 'menuitem' as const,
                l10nID: 'beaver-note-export-format',
                l10nArgs: JSON.stringify({ format: name }),
                onCommand: (event: any, context: any) => {
                    const note = singleSelectedNote(context);
                    const win = event?.target?.ownerDocument?.defaultView ?? context?.window;
                    if (note && win) void exportNoteWithProgress(note, null, format, name, win, 'item_menu');
                },
            })),
        }],
    });
    if (noteExportKey) registeredKeys.push(noteExportKey);

    // --- File ▸ New Beaver Table, below New Note. An empty table, filed
    // like a new note in the selected library and collection ---
    const fileKey = MenuManager.registerMenu({
        menuID: NEW_TABLE_FILE_MENU_ID,
        pluginID: PLUGIN_ID,
        target: 'main/menubar/file',
        menus: [{
            menuType: 'menuitem' as const,
            l10nID: 'beaver-new-table',
            onShowing: safeOnShowing('new-table', (_event: any, context: any) => {
                placeAfter(context?.menuElem, '#menu_noteAdd');
                // Like New Note, a library-tab command.
                context.setVisible(context?.tabType === 'library');
                const libraryID = getSelectedLibraryId(paneOf(context));
                context.setEnabled(libraryID !== null && canCreateTableIn(libraryID));
            }),
            onCommand: (_event: any, context: any) => {
                const pane = paneOf(context);
                const win = context?.menuElem?.ownerDocument?.defaultView;
                const libraryID = getSelectedLibraryId(pane);
                if (!win || libraryID === null) return;
                const collection = getSelectedCollection(pane);
                void createAndOpenTable(win, {
                    libraryID,
                    ...(collection ? { collectionID: collection.id } : {}),
                    scopes: [],
                    title: 'New table',
                });
            },
        }],
    });
    if (fileKey) registeredKeys.push(fileKey);

    // --- Collection menu ▸ Create Beaver Table, below Generate Report.
    // Rows come from the selected collections and saved searches ---
    const collectionTableKey = MenuManager.registerMenu({
        menuID: NEW_TABLE_COLLECTION_MENU_ID,
        pluginID: PLUGIN_ID,
        target: 'main/library/collection',
        menus: [newTableFromSelectionItem()],
    });
    if (collectionTableKey) registeredKeys.push(collectionTableKey);

    ztoolkit.log(`zoteroContextMenu: Registered menus (${itemActions.length} item actions, ${collectionActions.length} collection actions)`);
}

/**
 * Zotero's last fixed entry in the library pane's collection menu.
 *
 * Zotero identifies that menu's entries by position: each time it opens,
 * `buildCollectionContextMenu` gives the menu's n-th child the id of its n-th
 * option, and a click runs the option whose id the clicked entry carries. A
 * plugin item anywhere among Zotero's entries takes over the id of the entry
 * it displaces; after Generate Report, it would become Empty Trash and empty
 * the trash when clicked. Only after this last entry is a plugin item outside
 * that numbering. The entries between Generate Report and this one (Empty
 * Trash, Remove Library) never show for a collection or saved search, so the
 * table item still appears right below Generate Report.
 */
const COLLECTION_MENU_LAST_ZOTERO_ENTRY = '.zotero-menuitem-removeLibrary';

/**
 * Moves a plugin menu item to just after one of Zotero's own entries.
 * MenuManager appends plugin items to the end of a menu (below the plugin
 * separator) every time it opens and then runs onShowing, so onShowing calls
 * this on each opening. Without the anchor (a menu MenuManager folded into its
 * overflow submenu, or a Zotero version without that entry) the item stays put.
 *
 * Never anchor among the entries of a menu Zotero numbers by position (the
 * library pane's collection and item menus); see
 * `COLLECTION_MENU_LAST_ZOTERO_ENTRY`.
 */
function placeAfter(menuElem: Element | null | undefined, anchorSelector: string): void {
    try {
        const anchor = menuElem?.parentElement?.querySelector(`:scope > ${anchorSelector}`);
        if (menuElem && anchor && anchor !== menuElem && anchor.nextElementSibling !== menuElem) {
            anchor.after(menuElem);
        }
    } catch { /* placement is cosmetic */ }
}

/** The library pane of the window a menu opened in. */
function paneOf(context: any): any {
    return context?.menuElem?.ownerDocument?.defaultView?.ZoteroPane ?? null;
}

/**
 * The collections and saved searches a collection-menu "Create Beaver Table"
 * starts from: every selected row, all of them collections or saved searches
 * in one library. Null for any other selection.
 */
function newTableSelection(context: any): { libraryID: number; scopes: LibraryScope[]; collectionID?: number } | null {
    const rows = readCollectionTreeRows(context);
    const found = rows.map(newTableScope);
    if (!found.length || found.some((entry) => !entry)) return null;
    const libraryID = found[0]!.libraryID;
    if (found.some((entry) => entry!.libraryID !== libraryID)) return null;
    // A table from one collection is filed in it.
    const single = rows.length === 1 && rows[0].isCollection?.() ? rows[0].ref : null;
    return { libraryID, scopes: found.map((entry) => entry!.scope), ...(single ? { collectionID: single.id } : {}) };
}

/** The selected note when the selection is exactly one note. */
function singleSelectedNote(context: any): Zotero.Item | null {
    const items: any[] = context?.items ?? [];
    if (items.length !== 1) return null;
    try {
        return items[0]?.isNote?.() ? items[0] : null;
    } catch {
        return null;
    }
}

// ---------------------------------------------------------------------------
// Menu item builders
// ---------------------------------------------------------------------------

function buildItemMenuItems(itemActions: Action[]): any[] {
    const menus: any[] = [];

    // Disabled context header — only visible when some selected items are
    // filtered out (mixed types, trashed, notes, etc.)
    menus.push({
        menuType: 'menuitem' as const,
        l10nID: 'beaver-context-menu-context-header',
        l10nArgs: JSON.stringify({ context: '' }),
        onShowing: safeOnShowing('context-header', (_event: any, context: any) => {
            const { items, setVisible, setEnabled, setL10nArgs } = context;
            const totalSelected = items?.length ?? 0;
            if (itemMenuSelection && countTotal(itemMenuSelection.counts) < totalSelected) {
                setL10nArgs(JSON.stringify({ context: countsLabel(itemMenuSelection.counts) }));
                setEnabled(false);
                setVisible(true);
            } else {
                setVisible(false);
            }
        }),
    });

    // Action items
    for (const action of itemActions) {
        menus.push({
            menuType: 'menuitem' as const,
            l10nID: 'beaver-context-menu-action',
            l10nArgs: JSON.stringify({ title: action.title }),
            onShowing: safeOnShowing(`item-action:${action.id}`, (_event: any, context: any) => {
                filterItemAction(action, context);
            }),
            onCommand: (_event: any, context: any) => {
                void dispatchAction(action, context, 'item', _event?.target?.ownerDocument?.defaultView).catch((error) => Zotero.logError(error));
            },
        });
    }

    if (itemActions.length > 0) {
        menus.push({
            menuType: 'separator',
            onShowing: safeOnShowing('actions-separator', (_event: any, { items, setVisible }: any) => {
                const kinds = itemMenuSelection?.kinds;
                setVisible(!!kinds && itemActions.some(action => offersActionForItems(action, kinds, items)));
            }),
        });
    }

    menus.push({
        menuType: 'menuitem' as const,
        l10nID: 'beaver-context-menu-add-action',
        onCommand: (event: any) => {
            // A new action defaults to what was right-clicked.
            const counts = itemMenuSelection?.counts;
            const only = (kind: keyof SelectionCounts) => !!counts && counts[kind] > 0 && counts[kind] === countTotal(counts);
            const appliesTo = only('note') ? 'note' : only('table') ? 'table' : 'items';
            openPreferencesWindow('actions', { appliesTo }, undefined, event?.target?.ownerDocument?.defaultView);
        },
    });

    return menus;
}

function buildCollectionMenuItems(collectionActions: Action[]): any[] {
    const items: any[] = collectionActions.map(action => ({
        menuType: 'menuitem' as const,
        l10nID: 'beaver-context-menu-action',
        l10nArgs: JSON.stringify({ title: action.title }),
        onShowing: safeOnShowing(`collection-action:${action.id}`, (_event: any, context: any) => {
            filterCollectionAction(action, context);
        }),
        onCommand: (_event: any, context: any) => {
            void dispatchAction(action, context, 'collection', _event?.target?.ownerDocument?.defaultView).catch((error) => Zotero.logError(error));
        },
    }));

    if (items.length > 0) {
        items.push({ menuType: 'separator' as const });
    }

    items.push({
        menuType: 'menuitem' as const,
        l10nID: 'beaver-context-menu-add-action',
        onCommand: (event: any) => {
            openPreferencesWindow('actions', { appliesTo: 'collection' }, undefined, event?.target?.ownerDocument?.defaultView);
        },
    });

    return items;
}

/** "Create Beaver Table", shown for collections and saved searches below Generate Report. */
function newTableFromSelectionItem(): any {
    return {
        menuType: 'menuitem' as const,
        l10nID: 'beaver-create-table',
        icon: TABLE_ICON,
        onShowing: safeOnShowing('create-table', (_event: any, context: any) => {
            placeAfter(context?.menuElem, COLLECTION_MENU_LAST_ZOTERO_ENTRY);
            const selection = newTableSelection(context);
            context.setVisible(!!selection);
            if (selection) context.setEnabled(canCreateTableIn(selection.libraryID));
        }),
        onCommand: (event: any, context: any) => {
            const selection = newTableSelection(context);
            const win = event?.target?.ownerDocument?.defaultView ?? context?.menuElem?.ownerDocument?.defaultView;
            if (!selection || !win) return;
            void createAndOpenTable(win, { ...selection, title: newTableTitle(selection.scopes) });
        },
    };
}

// ---------------------------------------------------------------------------
// Action visibility (onShowing filters)
// ---------------------------------------------------------------------------

function filterItemAction(action: Action, context: any): void {
    const { items, setVisible } = context;
    if (!items || items.length === 0 || !itemMenuSelection) {
        setVisible(false);
        return;
    }

    // Show when the action acts on something in the selection (and, for an
    // action for several items, on two or more)
    setVisible(offersActionForItems(action, itemMenuSelection.kinds, items));
}

function filterCollectionAction(_action: Action, context: any): void {
    const { setVisible } = context;
    setVisible(collectionTargetRows(context).length > 0);
}

// ---------------------------------------------------------------------------
// Event dispatch (onCommand handler)
// ---------------------------------------------------------------------------

/**
 * `menu` is the context menu the command came from. The item menu's context
 * also carries the collections-tree selection, so only a collection-menu
 * command binds to the selected collections and views.
 */
async function dispatchAction(action: Action, context: any, menu: 'item' | 'collection', origin?: Window): Promise<void> {
    const win = await resolveChatWindow(origin ?? context.window);
    const eventBus = win?.__beaverEventBus;
    if (!eventBus) return;

    // Attach what the action acts on (a paper or file standing in for the
    // other where needed) and drop the rest of the selection — never send
    // mismatched items. Collection-menu dispatches have no selected items; the
    // collections ride on `collections`.
    const resolvedItems = resolveItemTargets(action.targets, context.items ?? []);
    const itemIds: number[] = resolvedItems.items.map(i => i.id);

    // Carry each row's library alongside it: the receiver gates on library
    // exclusion, and both are already in hand here.
    const targetRows = menu === 'collection' ? collectionTargetRows(context) : [];
    const collections = targetRows
        .filter((row: any) => row?.type === 'collection')
        .map((row: any) => ({ libraryId: row?.ref?.libraryID, collectionId: row?.ref?.id }))
        .filter((c: any) => typeof c.libraryId === 'number' && typeof c.collectionId === 'number');
    const views = targetRows
        .filter((row: any) => isCollectionTargetViewType(row?.type))
        .map((row: any) => ({
            libraryId: row?.ref?.libraryID,
            type: row.type,
            name: readRowName(row),
            ...(row.type === 'search' && typeof row.ref?.key === 'string' ? { key: row.ref.key } : {}),
        }))
        .filter((v: any) => typeof v.libraryId === 'number');

    // Resolve the single wire target type. A collection-menu command binds to
    // the selected collections and views; an item-menu command binds to the
    // first accepted kind present in what we attach. Actions such as
    // `fix-metadata` reach both menus, so the menu, not the action's targets,
    // decides.
    const resolvedTarget = ((collections.length > 0 || views.length > 0) && action.targets.includes('collection'))
        ? 'collection'
        : resolvedItems.targetType ?? action.targets[0];

    eventBus.dispatchEvent(new win.CustomEvent('contextMenuAction', {
        detail: {
            actionId: action.id,
            actionTitle: action.title,
            targetType: resolvedTarget,
            itemIds,
            collections,
            views,
        },
    }));
}

// ---------------------------------------------------------------------------
// DOM cleanup
// ---------------------------------------------------------------------------

const CUSTOM_MENU_CLASS = 'zotero-custom-menu-item';

/** The l10n id prefix every entry Beaver registers with MenuManager uses. */
const BEAVER_MENU_L10N_PREFIX = 'beaver-';

/**
 * Whether `el`, an element with the MenuManager entry class, is an entry
 * Beaver registered, in this session or an earlier one. Zotero 9+ marks each
 * entry with the class `<pluginID>-<menuID>` (CSS-escaped) of its
 * registration; Zotero 8 marks it only with a random key, so every Beaver
 * entry also carries an l10n id that starts with `beaver-`. Other plugins'
 * entries match neither.
 */
function isBeaverMenuElement(el: Element): boolean {
    const registrationPrefix = `${PLUGIN_ID}-`;
    const classes = (el.getAttribute('class') ?? '').split(/\s+/);
    if (classes.some((name) => name.replace(/\\/g, '').startsWith(registrationPrefix))) return true;
    return (el.getAttribute('data-l10n-id') ?? '').startsWith(BEAVER_MENU_L10N_PREFIX);
}

/**
 * Removes every Beaver MenuManager entry from the main windows' menus.
 * `unregisterMenu` leaves an entry's DOM in place (Zotero removes it only
 * when it unregisters a whole plugin, by which time Beaver has unregistered
 * its menus itself). Runs at startup too, for entries an earlier version
 * left behind. A leftover entry that onShowing had moved among Zotero's own
 * collection-menu entries would take over one of their ids at the next
 * opening (see `COLLECTION_MENU_LAST_ZOTERO_ENTRY`).
 */
function removeStaleMenuDOM(): void {
    try {
        for (const win of Zotero.getMainWindows()) {
            if (!win?.document || win.closed) continue;
            for (const el of Array.from(win.document.querySelectorAll(`.${CUSTOM_MENU_CLASS}`)) as Element[]) {
                if (isBeaverMenuElement(el)) el.remove();
            }
        }
    } catch (_e) {
        // Best-effort: a window may be closing.
    }
}

// ---------------------------------------------------------------------------
// Pref observer — re-registers menus when actions change
// ---------------------------------------------------------------------------

function startPrefObserver(): void {
    if (prefObserverSymbol) return;
    prefObserverSymbol = Zotero.Prefs.registerObserver(
        'extensions.zotero.beaver.actions',
        () => {
            ztoolkit.log('zoteroContextMenu: Actions pref changed, re-registering menus');
            registerMenus();
        },
        true, // global pref name
    );
}

function stopPrefObserver(): void {
    if (prefObserverSymbol) {
        Zotero.Prefs.unregisterObserver(prefObserverSymbol);
        prefObserverSymbol = null;
    }
}
