import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import React, { useState, useCallback, useEffect, useMemo } from "react";
import { useAtom, useAtomValue } from 'jotai';
import { Icon, TickIcon, ArrowDownIcon, UploadCircleIcon, ImportIcon } from '../icons/icons';
import PlusSignIcon from '@beaver/agent-ui/icons/PlusSignIcon';
import Button from "@beaver/agent-ui/primitives/Button";
import { useSetAtom } from 'jotai';
import { Action, ActionCategory, ActionCategoryFilter, APPLIES_TO_FILTER_LABELS, AppliesToFilter, generateActionId, matchesAppliesToFilter, targetsForAppliesToFilter, UNCATEGORIZED_FILTER, categoryLabel } from "@beaver/agent-core/types/actions";
import { actionsAtom, saveActionsAtom, hideActionAtom, restoreActionAtom, resetActionToDefaultAtom, importActionAtom, reloadActionsAtom, showActionsTrayAtom } from "../../atoms/actions";
import { pendingActionsFilterAtom, pendingActionEditRequestAtom } from "../../atoms/ui";
import { importActionFromFile } from "../../utils/actionShareFile";
import { addPopupMessageAtom } from "../../utils/popupMessageUtils";
import { getActionCommand } from "@beaver/agent-ui/composer/slashCommands";
import { isBuiltinAction, getActionCustomizations, getHiddenBuiltinActions, hasOldCustomPrompts } from "../../types/actionStorage";
import ActionCard from "./ActionCard";
import HomeActionsSetting from "./HomeActionsSetting";
import PreferredLanguageSetting from "./PreferredLanguageSetting";
import MenuButton from "@beaver/agent-ui/primitives/MenuButton";
import { MenuItem } from "@beaver/agent-ui/primitives/ContextMenu";
import {DocLink, PageHeader, SectionLabel, SettingsGroup, SettingsRow} from "./components/SettingsElements";

// Filter dimensions. "Applies to" decides where an action appears (Items
// covers both papers and their files); `category` only sets its icon. Both are
// shown on each action card.
const APPLIES_TO_FILTER_OPTIONS: AppliesToFilter[] = ["items", "note", "table", "collection", "global"];
const CATEGORY_FILTER_OPTIONS: ActionCategory[] = ["research", "write", "organize", "annotate"];

/** A radio-style filter menu row with a leading check column for the active option. */
const filterMenuItem = (label: string, isSelected: boolean, onSelect: () => void): MenuItem => ({
    label,
    role: 'menuitemradio',
    ariaChecked: isSelected,
    onClick: onSelect,
    customContent: (
        <div className="display-flex flex-row items-center gap-2 w-full min-w-0">
            <span className="display-flex items-center justify-center flex-shrink-0" style={{ width: 14 }}>
                {isSelected && <Icon icon={TickIcon} size={14} className="font-color-secondary" />}
            </span>
            <span className="flex-1 truncate text-base font-color-primary">{label}</span>
        </div>
    ),
});

const ActionsPreferenceSection: React.FC = () => {
    const surfaceWindow = useSurfaceWindow();

    // --- Atoms ---
    const actions = useAtomValue(actionsAtom);
    const saveActions = useSetAtom(saveActionsAtom);
    const hideAction = useSetAtom(hideActionAtom);
    const restoreAction = useSetAtom(restoreActionAtom);
    const resetActionToDefault = useSetAtom(resetActionToDefaultAtom);
    const importAction = useSetAtom(importActionAtom);
    const reloadActions = useSetAtom(reloadActionsAtom);
    const [showActionsTray, setShowActionsTray] = useAtom(showActionsTrayAtom);
    const addPopupMessage = useSetAtom(addPopupMessageAtom);

    // --- Filter state (null = show all for that dimension) ---
    const [targetFilter, setTargetFilter] = useState<AppliesToFilter | null>(null);
    const [categoryFilter, setCategoryFilter] = useState<ActionCategoryFilter | null>(null);
    const isFiltering = targetFilter !== null || categoryFilter !== null;

    const clearFilters = useCallback(() => {
        setTargetFilter(null);
        setCategoryFilter(null);
    }, []);

    // --- Incoming filter request (e.g. "Add Custom Action" on the homepage or
    // in a right-click menu) — apply it once, then clear it so it doesn't
    // reapply on remount ---
    const [pendingFilter, setPendingFilter] = useAtom(pendingActionsFilterAtom);
    useEffect(() => {
        if (!pendingFilter) return;
        setTargetFilter(pendingFilter.filter?.appliesTo ?? null);
        setCategoryFilter(pendingFilter.filter?.category ?? null);
        setPendingFilter(null);
    }, [pendingFilter, setPendingFilter]);

    // --- Incoming action-edit request (e.g. clicking an action pill in the
    // chat input). This effect only clears the filters so the target card is
    // rendered; the matching ActionCard consumes and clears the request once
    // it has actually mounted. Clearing the atom here would be batched with
    // the filter update, so a card hidden by an active filter would never see
    // the request. ---
    const [pendingActionEdit, setPendingActionEdit] = useAtom(pendingActionEditRequestAtom);
    useEffect(() => {
        if (!pendingActionEdit) return;
        if (!actions.some(a => a.id === pendingActionEdit.actionId)) {
            // This window may borrow another renderer's store, which has not
            // seen an action just saved elsewhere: reload from prefs first.
            // Still unknown (e.g. a deleted or hidden action) — drop the request.
            if (!reloadActions().some(a => a.id === pendingActionEdit.actionId)) setPendingActionEdit(null);
            return;
        }
        clearFilters();
    }, [pendingActionEdit, actions, clearFilters, setPendingActionEdit, reloadActions]);
    const handleForceEditHandled = useCallback(() => {
        setPendingActionEdit(null);
    }, [setPendingActionEdit]);

    // --- Action Change Handler ---
    const handleActionChange = useCallback((updatedAction: Action) => {
        const newActions = actions.map(a => a.id === updatedAction.id ? updatedAction : a);
        saveActions(newActions);
    }, [actions, saveActions]);

    // --- Add Action Handler ---
    // New action inherits the currently active "Applies to"/category filters (falling
    // back to general / no category when a dimension is unfiltered). Since it always matches
    // the active filter by construction, filters are left as-is and the new card appears
    // right in the filtered list.
    const handleAddAction = useCallback(() => {
        const targets = targetsForAppliesToFilter(targetFilter ?? 'global');
        const category = categoryFilter && categoryFilter !== UNCATEGORIZED_FILTER ? categoryFilter : undefined;
        const newAction: Action = {
            id: generateActionId(),
            title: "",
            text: "",
            targets,
            category,
            sortOrder: 999,
        };
        saveActions([...actions, newAction]);
    }, [actions, saveActions, targetFilter, categoryFilter]);

    // --- Import Action Handler ---
    // Pick a `.beaveraction` file, import it (resolving id + /command clashes),
    // then reveal the new action and open it in edit mode so the user can review
    // it. A renamed command is surfaced in a popup.
    const handleImportAction = useCallback(() => {
        (async () => {
            const result = await importActionFromFile(surfaceWindow);
            if (!result) return; // user cancelled the file picker
            if (!result.ok) {
                addPopupMessage({ type: 'error', title: 'Import failed', text: result.error, expire: true });
                return;
            }
            const { action, command, commandRenamed } = importAction(result.action);
            if (commandRenamed) {
                addPopupMessage({
                    type: 'info',
                    title: 'Action imported',
                    text: `A /${getActionCommand(result.action)} command already existed, so this one was added as /${command}.`,
                    expire: true,
                });
            }
            // Reveal the new card and open it in edit mode.
            setPendingActionEdit({ actionId: action.id, requestId: Date.now() });
        })().catch(() => {
            addPopupMessage({ type: 'error', title: 'Import failed', text: 'Could not import the action.', expire: true });
        });
    }, [importAction, addPopupMessage, setPendingActionEdit]);

    // --- Remove Action Handler ---
    const handleRemoveAction = useCallback((id: string) => {
        const newActions = actions.filter(a => a.id !== id);
        saveActions(newActions);
    }, [actions, saveActions]);

    // --- Duplicate Action Handler ---
    // Reuse the import path: it mints a fresh id (the source id always collides)
    // and a suffixed /command, appends a custom copy, and we open it in edit mode.
    const handleDuplicateAction = useCallback((action: Action) => {
        const { action: copy } = importAction({
            ...action,
            title: `${action.title} (copy)`,
        });
        setPendingActionEdit({ actionId: copy.id, requestId: Date.now() });
    }, [importAction, setPendingActionEdit]);

    // --- Filtered actions (AND across the two dimensions) ---
    const filteredActions = useMemo(() => actions.filter(a =>
        (targetFilter === null || matchesAppliesToFilter(a.targets, targetFilter)) &&
        (categoryFilter === null
            || (categoryFilter === UNCATEGORIZED_FILTER ? !a.category : a.category === categoryFilter))
    ), [actions, targetFilter, categoryFilter]);

    // --- Filter menu items ---
    const targetFilterItems: MenuItem[] = useMemo(() => [
        filterMenuItem('All', targetFilter === null, () => setTargetFilter(null)),
        { label: '', isDivider: true, onClick: () => {} },
        ...APPLIES_TO_FILTER_OPTIONS.map(option =>
            filterMenuItem(APPLIES_TO_FILTER_LABELS[option], targetFilter === option, () => setTargetFilter(option))
        ),
    ], [targetFilter]);

    const categoryFilterItems: MenuItem[] = useMemo(() => [
        filterMenuItem('All categories', categoryFilter === null, () => setCategoryFilter(null)),
        { label: '', isDivider: true, onClick: () => {} },
        ...CATEGORY_FILTER_OPTIONS.map(cat =>
            filterMenuItem(categoryLabel(cat), categoryFilter === cat, () => setCategoryFilter(cat))
        ),
        filterMenuItem('Uncategorized', categoryFilter === UNCATEGORIZED_FILTER, () => setCategoryFilter(UNCATEGORIZED_FILTER)),
    ], [categoryFilter]);

    const targetButtonLabel = targetFilter ? `Applies to: ${APPLIES_TO_FILTER_LABELS[targetFilter]}` : 'Applies to: All';
    const categoryButtonLabel = categoryFilter === null
        ? 'All categories'
        : categoryFilter === UNCATEGORIZED_FILTER
            ? 'Uncategorized'
            : categoryLabel(categoryFilter);

    // No background when a filter dimension is unset ("All ..."); a filled, bordered
    // chip once it's narrowed down, so the active filters stand out at a glance.
    const targetButtonVariant = targetFilter !== null ? 'surface' : 'outline';
    const categoryButtonVariant = categoryFilter !== null ? 'surface' : 'outline';

    // --- Override Status ---
    const overriddenBuiltinIds = useMemo(() => {
        const c = getActionCustomizations();
        return new Set(
            Object.entries(c.overrides)
                .filter(([id, override]) =>
                    isBuiltinAction(id) &&
                    Object.keys(override).some(k => k !== 'hidden' && override[k as keyof typeof override] !== undefined)
                )
                .map(([id]) => id)
        );
    }, [actions]);

    const hiddenBuiltins = useMemo(() => getHiddenBuiltinActions(), [actions]);

    return (
        <>
            <PageHeader title="Actions">
                <strong>Actions</strong> are ready-made prompts for research tasks you repeat: finding papers, writing a literature review, annotating a PDF with colors.
                Start one from the buttons on the home screen, from the bar under the message box when something is selected or open, by typing <strong>/</strong> in the message box, or from Zotero's right-click menu.
                Edit the ones below or create your own.
                {' '}<DocLink path="actions">Learn more</DocLink>.
            </PageHeader>

            <SectionLabel>Home screen</SectionLabel>
            <HomeActionsSetting />
            <SettingsGroup className="mt-4">
                <SettingsRow
                    title="Actions for your selection"
                    description="When you select an item or collection, or open a file, a bar under the message box lists the actions you can run on it."
                    onClick={() => setShowActionsTray(!showActionsTray)}
                    control={
                        <input
                            type="checkbox"
                            checked={showActionsTray}
                            onChange={() => setShowActionsTray(!showActionsTray)}
                            onClick={(e) => e.stopPropagation()}
                            style={{ cursor: 'pointer', margin: 0 }}
                        />
                    }
                />
            </SettingsGroup>

            <PreferredLanguageSetting />

            <SectionLabel
                actions={
                    <div className="display-flex flex-row items-center gap-3">
                        <Button
                            variant="outline"
                            className="text-base"
                            icon={ImportIcon}
                            style={{ padding: '4px 6px' }}
                            onClick={handleImportAction}
                            title="Import an action from a .beaveraction file"
                        >
                            Import
                        </Button>
                        <Button
                            variant="solid"
                            className="text-base"
                            icon={PlusSignIcon}
                            style={{ padding: '4px 6px' }}
                            onClick={handleAddAction}
                        >
                            New Action
                        </Button>
                    </div>
                }
            >
                All actions
            </SectionLabel>

            {/* Filter toolbar — narrow the list by target and/or category */}
            <div className="display-flex flex-row flex-1 items-center gap-3 flex-wrap mb-15 mt-4" style={{ paddingLeft: '2px' }}>
                <div className="display-flex flex-row items-center gap-1 p-1">
                    {/* <Icon icon={FilterIcon} size={14} className="font-color-primary flex-shrink-0" /> */}
                    <span className="text-base font-color-secondary">Show:</span>
                </div>
                <MenuButton
                    menuItems={targetFilterItems}
                    buttonLabel={targetButtonLabel}
                    variant={targetButtonVariant}
                    rightIcon={ArrowDownIcon}
                    ariaLabel="Filter by what actions apply to"
                    className="text-sm"
                    style={{ padding: '3px 8px' }}
                    maxWidth="200px"
                />
                <MenuButton
                    menuItems={categoryFilterItems}
                    buttonLabel={categoryButtonLabel}
                    variant={categoryButtonVariant}
                    rightIcon={ArrowDownIcon}
                    ariaLabel="Filter by category"
                    className="text-sm"
                    style={{ padding: '3px 8px' }}
                    maxWidth="200px"
                />
                {isFiltering && (
                    <>
                        <Button
                            variant="ghost-secondary"
                            style={{ padding: "3px 8px" }}
                            onClick={clearFilters}
                        >
                            Clear
                        </Button>
                        <div className="flex-1"></div>
                        <span className="text-base font-color-secondary px-15">
                            {filteredActions.length} of {actions.length}
                        </span>
                    </>
                )}
            </div>

            {filteredActions.length === 0 ? (
                <div className="text-base font-color-tertiary" style={{ padding: '12px 4px' }}>
                    No actions match the selected filters.
                </div>
            ) : (
                <div className="display-flex flex-col" style={{ gap: '8px' }}>
                    {filteredActions.map((action: Action) => {
                        const builtin = isBuiltinAction(action.id);
                        const overridden = overriddenBuiltinIds.has(action.id);
                        // A retired built-in has no default to reset to.
                        return (
                            <ActionCard
                                key={action.id}
                                action={action}
                                onChange={handleActionChange}
                                onRemove={() => handleRemoveAction(action.id)}
                                onHide={builtin ? () => hideAction(action.id) : undefined}
                                onResetToDefault={builtin && overridden && !action.deprecated ? () => resetActionToDefault(action.id) : undefined}
                                onDuplicate={() => handleDuplicateAction(action)}
                                isBuiltin={builtin}
                                isOverridden={overridden}
                                forceEdit={pendingActionEdit?.actionId === action.id}
                                onForceEditHandled={handleForceEditHandled}
                            />
                        );
                    })}
                </div>
            )}

            {/* Deleted built-ins restore section. Built-ins can't be truly removed, so
                "Delete" hides them; they land here and can be restored. */}
            {hiddenBuiltins.length > 0 && (
                <details className="mt-4">
                    <summary className="text-sm font-color-secondary cursor-pointer">
                        Deleted actions ({hiddenBuiltins.length})
                    </summary>
                    <div className="display-flex flex-col gap-2 mt-2">
                        {hiddenBuiltins.map(action => (
                            <div key={action.id} className="display-flex flex-row items-center justify-between px-2 py-1">
                                <span className="text-sm font-color-secondary">{action.title}</span>
                                <Button
                                    variant="outline"
                                    style={{ padding: "2px 8px" }}
                                    onClick={() => restoreAction(action.id)}
                                >
                                    <span className="text-xs">Restore</span>
                                </Button>
                            </div>
                        ))}
                    </div>
                </details>
            )}
        </>
    );
};

export default ActionsPreferenceSection;
