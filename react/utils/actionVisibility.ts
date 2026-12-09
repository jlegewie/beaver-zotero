/**
 * Action visibility — which actions apply to the current context (Zotero state
 * plus items attached to the message), grouped by what they would act on.
 *
 * Every surface uses the same rule. An action applies to a source (the open
 * reader file or table tab, the attached items, the selected items, the open
 * note, the selected collections) when it accepts that source's kind; for
 * items, a paper and its file stand in for each other, and a research table is
 * a kind of its own (`src/services/actions/actionItemTargets`).
 * Category never affects visibility — it only sets the icon.
 *
 * `computeActionGroups` builds one group per source in priority order. The
 * first context group is what the homepage actions tray and buttons act on;
 * the slash menu lists them all. Each group binds a picked action to its
 * source.
 */

import { Action, ActionTargetType } from '@beaver/agent-core/types/actions';
// Type-only: this module must not pull the Jotai atom graph (and the Supabase
// client behind it) into consumers that only need the visibility rules.
import type { ZoteroContext, LibraryViewInfo, SelectedCollectionInfo, SelectedViewInfo } from '../atoms/zoteroContext';
import {
    offersActionForItems,
    hasItemTargets,
    itemTargetKind,
    resolveItemTargets,
    summarizeItemSelection,
} from '../../src/services/actions/actionItemTargets';
import { getDisplayNameFromItem } from './sourceUtils';
import { truncateText } from '@beaver/agent-ui/utils/stringUtils';
import { readOrFallback } from '../../src/utils/zoteroDataLoading';
import { getItemKey } from '../../src/utils/zoteroItemUtils';
import { MAX_ACTION_ITEMS } from '../constants/selectionLimits';

// ---------------------------------------------------------------------------
// ActionContext — combines Zotero state with manually-attached message items
// ---------------------------------------------------------------------------

export interface ActionContext {
    zotero: ZoteroContext;
    manualItems: Zotero.Item[];  // from currentMessageItemsAtom
    /** Keys (`libraryID-key`) of the attached items a /command still in the
     *  input added, rather than the user. */
    commandItemKeys?: ReadonlySet<string>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const MAX_LABEL_ITEM_LENGTH = 50;
const MAX_LABEL_ITEMS = 1;

// ---------------------------------------------------------------------------
// Collection selection rule
// ---------------------------------------------------------------------------

/** What a collection-targeted action acts on in the collections pane. */
export interface CollectionTargetSelection {
    /** Selected collections; attached to the message as references. */
    collections: SelectedCollectionInfo[];
    /** Selected saved searches and special views (Unfiled Items, …); attached
     *  to the message as view attachments. */
    views: SelectedViewInfo[];
}

const NO_COLLECTION_TARGET: CollectionTargetSelection = { collections: [], views: [] };

/**
 * The rows a collection-targeted action should act on.
 *
 * Returns the selected collections and collection-like views, but only when
 * the selection is nothing but those rows. A selection that includes a library
 * root, Duplicate Items, or the Trash has no single collection meaning, so
 * callers treat it as "no collection target" and fall back to their other
 * behavior.
 *
 * This is the shared rule behind every in-app action surface (slash menu, home
 * launcher, prompt-variable resolution); the context menu mirrors it over its
 * own menu-context rows. On Zotero versions without multi-row selection the
 * selection is always a single row, so this collapses to "the selected
 * collection or view, if one is selected".
 */
export function collectionTargetSelection(libraryView: LibraryViewInfo): CollectionTargetSelection {
    const { selectedCollections, selectedViews, selectedRowCount } = libraryView;
    const targetRowCount = selectedCollections.length + selectedViews.length;
    if (targetRowCount === 0 || targetRowCount !== selectedRowCount) return NO_COLLECTION_TARGET;
    return { collections: selectedCollections, views: selectedViews };
}

function hasCollectionTarget(selection: CollectionTargetSelection): boolean {
    return selection.collections.length > 0 || selection.views.length > 0;
}


// ---------------------------------------------------------------------------
// Action groups
// ---------------------------------------------------------------------------

/** Icon info for group headers — rendered by UI components */
export type GroupIconInfo =
    | { type: 'css-icon' | 'item-type'; name: string }
    /** Beaver's research-table icon. */
    | { type: 'table' };

/** How picking an action from a group binds it to that group's source. */
export interface ActionBinding {
    /** Target type sent with the action. Undefined when the action runs on the
     *  items already attached to the message, so nothing is added. */
    targetType?: ActionTargetType;
    /** Items to attach instead of resolving `targetType` against the live
     *  Zotero state (attached items swapped for their paper or file). Without
     *  a target type, the attached items the action runs on: nothing is added,
     *  but a pick that takes the place of another keeps them. */
    items?: Zotero.Item[];
    /** Set when the action runs on only part of the selection
     *  (`MAX_ACTION_ITEMS`, `MAX_SELECTED_ROWS`): how many items it runs on,
     *  of how many selected rows. */
    selectionCap?: { kept: number; total: number };
}

export interface ActionGroup {
    id: 'reader' | 'note' | 'manual' | 'selected' | 'collection' | 'global';
    label: string;
    /** The label without the "attached" wording, for a surface that shows
     *  where the items come from another way. Set on the attached-items group. */
    shortLabel?: string;
    /** A short reference to what the group acts on ("this item", "these
     *  collections"). Set on every group except the global one. */
    subject?: string;
    /** Set on an item group whose source holds only notes. */
    notesOnly?: boolean;
    /** Set on an item group whose source holds only research tables. */
    tablesOnly?: boolean;
    actions: Action[];
    /** Icon to display in group headers */
    iconInfo?: GroupIconInfo;
    /** Binding for an action picked from this group. */
    bind: (action: Action) => ActionBinding;
}

/** The item's own type icon. A file keeps its file icon while its label names
 *  its paper, so the header still shows that the file is the source. A table
 *  gets the table icon its chip shows, not Zotero's snapshot icon. */
export function getIconInfoForItem(item: Zotero.Item): GroupIconInfo | undefined {
    if (itemTargetKind(item) === 'table') return { type: 'table' };
    try {
        const name = item.getItemTypeIconName();
        return name ? { type: 'item-type', name } : undefined;
    } catch {
        return undefined;
    }
}

/** Check if two item sets are identical by libraryID-key */
function sameItemSet(a: Zotero.Item[], b: Zotero.Item[]): boolean {
    if (a.length !== b.length) return false;
    const keys = new Set(a.map(getItemKey));
    return b.every(i => keys.has(getItemKey(i)));
}

/** Items an action can use at all (supported, not in the trash). */
const usableItems = (items: Zotero.Item[]): Zotero.Item[] => items.filter(i => itemTargetKind(i) !== null);

/** A group over an item source. Binds to the target type the source resolves to. */
function itemGroup(
    id: 'reader' | 'manual' | 'selected',
    items: Zotero.Item[],
    allActions: Action[],
    labels: Pick<ActionGroup, 'label' | 'shortLabel'>,
    bind: (action: Action) => ActionBinding,
): ActionGroup | null {
    const kinds = summarizeItemSelection(items);
    if (!hasItemTargets(kinds)) return null;
    const actions = allActions.filter(a => offersActionForItems(a, kinds, items));
    if (actions.length === 0) return null;
    const tablesOnly = kinds.table && !kinds.items && !kinds.attachment && !kinds.note;
    const subject = tablesOnly
        ? items.length === 1 ? 'this table' : 'these tables'
        : id === 'reader' ? 'this file' : items.length === 1 ? 'this item' : 'these items';
    const notesOnly = kinds.note && !kinds.items && !kinds.attachment && !kinds.table;
    return { id, ...labels, subject, notesOnly, tablesOnly, actions, iconInfo: getIconInfoForItem(items[0]), bind };
}

/**
 * Compute the action groups for the current context, in priority order:
 * reader file, open note, attached items, selected items, selected
 * collections, then actions that need no context.
 *
 * A multi-target action appears in every context group that has something it
 * acts on, but never in the global group once a context group lists it: the
 * global entry would bind to nothing and silently drop the selection it was
 * meant to run on. The selected-items group is skipped when it is the same set
 * as the attached items, and the attached-items group when it holds only the
 * open file (with its paper), table or note, which has a group of its own.
 *
 * When a staged /command attached all of the attached items, a different
 * selection comes before them: selecting other items and picking an action
 * again runs it on the new selection (a pick that replaces the command
 * removes what it attached). Items the user attached themselves keep the
 * attached group ahead of the selection.
 */
export function computeActionGroups(allActions: Action[], ctx: ActionContext): ActionGroup[] {
    const groups: ActionGroup[] = [];
    const push = (group: ActionGroup | null) => { if (group) groups.push(group); };

    // --- Reader: the open file, or the table open in a Beaver tab. A file's
    // parent stands in for item actions, and the live reader context resolves
    // both (see resolveTargetContext).
    const readerAtt = ctx.zotero.type === 'reader' ? ctx.zotero.readerAttachment : null;
    const readerKind = readerAtt ? itemTargetKind(readerAtt) : null;
    if (readerAtt && (readerKind === 'attachment' || readerKind === 'table')) {
        push(itemGroup('reader', [readerAtt], allActions, { label: getItemLabel(readerAtt) }, action => ({
            targetType: resolveItemTargets(action.targets, [readerAtt]).targetType ?? undefined,
        })));
    }

    // --- Open note
    if (ctx.zotero.type === 'note') {
        const noteActions = allActions.filter(a => a.targets.includes('note'));
        if (noteActions.length > 0) {
            const noteItem = ctx.zotero.noteItem;
            groups.push({
                id: 'note',
                label: noteItem ? getNoteLabel(noteItem) : 'Note',
                subject: 'this note',
                actions: noteActions,
                iconInfo: { type: 'css-icon', name: 'note' },
                bind: () => ({ targetType: 'note' }),
            });
        }
    }

    // --- Items attached to the message. An action taking them as they are
    // adds nothing; one that needs their paper or file attaches it. Picking an
    // action for the open file, table or note attaches it (and a file's
    // paper), so attached items that are only that add no group of their own.
    const manual = usableItems(ctx.manualItems);
    const manualGroup = manual.some(i => !isOpenTabItem(i, ctx))
        ? itemGroup('manual', manual, allActions, getManualLabels(manual), action => {
            const resolved = resolveItemTargets(action.targets, manual);
            const manualIds = new Set(manual.map(i => i.id));
            if (resolved.items.every(i => manualIds.has(i.id))) return { items: resolved.items };
            return { targetType: resolved.targetType ?? undefined, items: resolved.items };
        })
        : null;

    // --- Selected items
    const selected = ctx.zotero.type === 'items_selected' ? usableItems(ctx.zotero.selectedItems) : [];
    // Context keeps only the first rows of a large selection (`MAX_SELECTED_ROWS`).
    const rowsLeftOut = Math.max(0, (ctx.zotero.selectedItemCount ?? 0) - ctx.zotero.selectedItems.length);
    // What the selection bar and the cap notice call the selection's size.
    const selectedCount = selected.length + rowsLeftOut;
    const commandKeys = ctx.commandItemKeys;
    // Items only a staged command attached give way to a different selection.
    const selectionFirst = !!commandKeys && manual.every(i => commandKeys.has(getItemKey(i)));
    const selectedGroup = selected.length > 0 && !sameItemSet(manual, selected)
        ? itemGroup('selected', selected, allActions, { label: getSelectedLabel(selected, selectedCount) }, action => {
            const resolved = resolveItemTargets(action.targets, selected);
            const items = capActionItems(resolved.items);
            const capped = resolved.items.length > items.length || rowsLeftOut > 0;
            return {
                targetType: resolved.targetType ?? undefined,
                items,
                ...(capped ? { selectionCap: { kept: items.length, total: selectedCount } } : {}),
            };
        })
        : null;

    if (selectionFirst) {
        push(selectedGroup);
        push(manualGroup);
    } else {
        push(manualGroup);
        push(selectedGroup);
    }

    // --- Selected collections, saved searches or views
    const collectionTarget = collectionTargetSelection(ctx.zotero.libraryView);
    if (hasCollectionTarget(collectionTarget)) {
        const collectionActions = allActions.filter(a => a.targets.includes('collection'));
        if (collectionActions.length > 0) {
            groups.push({
                id: 'collection',
                label: getCollectionLabel(collectionTarget),
                subject: getCollectionSubject(collectionTarget),
                actions: collectionActions,
                iconInfo: getCollectionIconInfo(collectionTarget),
                bind: () => ({ targetType: 'collection' }),
            });
        }
    }

    // --- No context needed
    const inContextGroup = new Set(groups.flatMap(g => g.actions));
    const globalActions = allActions.filter(a => a.targets.includes('global') && !inContextGroup.has(a));
    if (globalActions.length > 0) {
        groups.push({ id: 'global', label: 'General', actions: globalActions, bind: () => ({ targetType: 'global' }) });
    }

    return groups;
}

/** Whether `item` is the file, table or note open in the current tab, or an
 *  open file's paper. */
function isOpenTabItem(item: Zotero.Item, { zotero }: ActionContext): boolean {
    if (zotero.type === 'note') return item.id === zotero.noteItem?.id;
    const open = zotero.type === 'reader' ? zotero.readerAttachment : null;
    return !!open && (item.id === open.id || item.id === open.parentItemID);
}

/** The context the homepage actions tray names and acts on: the first context
 *  group. */
export function primaryActionGroup(groups: readonly ActionGroup[]): ActionGroup | null {
    return groups.find(g => g.id !== 'global') ?? null;
}

/**
 * The group a homepage button runs its action on: the one the actions tray
 * names, when it lists the action. Other context groups never count, so a
 * button does not act on something the tray does not show, such as a
 * collection browsed behind selected items.
 */
export function homeGroupForAction(action: Action, groups: readonly ActionGroup[]): ActionGroup | null {
    const primary = primaryActionGroup(groups);
    return primary?.actions.some(a => a.id === action.id) ? primary : null;
}

/** What a binding stages with its action (see `stageActionPillAtom`). */
export function bindingStaging(binding: ActionBinding) {
    return {
        targetType: binding.targetType,
        contextOverride: binding.items ? { items: binding.items, collections: [] } : undefined,
        selectionCap: binding.selectionCap,
    };
}

/**
 * Binding for an action launched from a homepage button: the same as picking
 * it from the actions tray when the tray lists it, else no context.
 */
export function bindingForAction(action: Action, groups: readonly ActionGroup[]): ActionBinding {
    return homeGroupForAction(action, groups)?.bind(action) ?? { targetType: 'global' };
}

// ---------------------------------------------------------------------------
// Label helpers
// ---------------------------------------------------------------------------

function getManualLabels(items: Zotero.Item[]): Pick<ActionGroup, 'label' | 'shortLabel'> {
    if (items.length <= MAX_LABEL_ITEMS) {
        const name = getItemLabel(items[0]);
        return { label: `${name} (attached)`, shortLabel: name };
    }
    const kind = items.every(i => itemTargetKind(i) === 'table') ? 'tables'
        : items.every(i => i.isAttachment()) ? 'attachments'
        : items.every(i => i.isNote()) ? 'notes'
        : 'items';
    return { label: `${items.length} attached ${kind}`, shortLabel: `${items.length} ${kind}` };
}

/**
 * The first `MAX_ACTION_ITEMS` papers, files or notes an action runs on. A file
 * kept together with its own paper (an action that takes papers and files)
 * counts with the paper; files without their paper each count.
 */
function capActionItems(items: Zotero.Item[]): Zotero.Item[] {
    const keptIds = new Set<number>();
    let counted = 0;
    return items.filter(item => {
        const withItsPaper = item.isAttachment() && !!item.parentItemID && keptIds.has(item.parentItemID);
        if (!withItsPaper) {
            if (counted >= MAX_ACTION_ITEMS) return false;
            counted++;
        }
        keptIds.add(item.id);
        return true;
    });
}

/** `count` is the whole selection, which can exceed the items kept in context. */
function getSelectedLabel(items: Zotero.Item[], count: number): string {
    if (count <= MAX_LABEL_ITEMS) {
        return items[0].isNote() ? getNoteLabel(items[0]) : getItemLabel(items[0]);
    }
    if (items.every(i => itemTargetKind(i) === 'table')) return `${count} selected tables`;
    if (items.every(i => i.isAttachment())) return `${count} selected attachments`;
    if (items.every(i => i.isNote())) return `${count} selected notes`;
    return `${count} selected items`;
}


/**
 * Label for a collection-target selection: the row's name when one is
 * selected, otherwise a count — listing several names is unreadable in the
 * narrow launcher and slash-menu headers.
 */
function getCollectionLabel({ collections, views }: CollectionTargetSelection): string {
    if (collections.length === 1 && views.length === 0) {
        return truncateText(collections[0].collectionName || 'Collection', MAX_LABEL_ITEM_LENGTH);
    }
    if (views.length === 1 && collections.length === 0) {
        const fallback = views[0].type === 'search' ? 'Saved search' : 'Collection';
        return truncateText(views[0].name || fallback, MAX_LABEL_ITEM_LENGTH);
    }
    if (views.length === 0) return `${collections.length} collections selected`;
    return `${collections.length + views.length} views selected`;
}

function getCollectionSubject({ collections, views }: CollectionTargetSelection): string {
    if (collections.length + views.length > 1) return 'these collections';
    if (views.length === 1) return views[0].type === 'search' ? 'this saved search' : 'this view';
    return 'this collection';
}

/** Collections-pane icon for a collection-target selection. */
function getCollectionIconInfo({ collections, views }: CollectionTargetSelection): GroupIconInfo {
    // Zotero's collections-tree icon names match the row types
    if (collections.length === 0 && views.length > 0 && views.every(v => v.type === views[0].type)) {
        return { type: 'css-icon', name: views[0].type };
    }
    return { type: 'css-icon', name: 'collection' };
}

/**
 * Display name for any item type — regular items use author/year, others their
 * display title. A file is named by its paper, since its own title is often
 * just "PDF" or "Full Text" and it offers the same actions as the paper. An
 * item whose data is not loaded yet (a library not opened this session) gets a
 * generic label instead of throwing; the composer loads the data and
 * re-renders with the real one.
 */
function getItemLabel(item: Zotero.Item): string {
    const fallback = item.isNote() ? 'Note' : item.isAttachment() ? 'Attachment' : 'Item';
    return readOrFallback(() => {
        const paper = item.isAttachment() ? item.parentItem : undefined;
        const named = paper && paper.isRegularItem() ? paper : item;
        if (named.isRegularItem()) {
            return truncateText(getDisplayNameFromItem(named), MAX_LABEL_ITEM_LENGTH);
        }
        return truncateText(item.getDisplayTitle(), MAX_LABEL_ITEM_LENGTH);
    }, fallback);
}

function getNoteLabel(note: Zotero.Item): string {
    return readOrFallback(() => truncateText(note.getNoteTitle(), MAX_LABEL_ITEM_LENGTH), 'Note');
}
