import React, { useState, useRef, useCallback, useMemo } from 'react';
import { useAtom, useSetAtom, useAtomValue } from 'jotai';
import { PlusSignIcon } from '../components/icons/icons';
import { actionIcon } from '../components/icons/categoryIcons';
import GroupIcon from '../components/icons/GroupIcon';
import { currentMessageContentAtom } from '../atoms/messageComposition';
import { actionGroupsAtom, resolveActionForStagingAtom } from '../atoms/actions';
import { allowActionStartAtom } from '../atoms/plusToolsGate';
import type { ActionBinding } from '../utils/actionVisibility';
import { openPreferencesWindow } from '../ui/openPreferencesWindow';
import { RETIRED_COMMANDS } from '../types/archivedActions';
import { Action } from '@beaver/agent-core/types/actions';
import { SlashCommandDescriptor, getActionCommand } from '@beaver/agent-ui/composer/slashCommands';
import { matchMenuTrigger, queryForMenuTrigger, OpenTrigger } from '@beaver/agent-ui/composer/useAddSourcesMenu';
import { MenuPosition, SearchMenuItem } from '@beaver/agent-ui/primitives/SearchMenu';

/** The names a slash query matches an action by: its title, the short title
 *  its home button shows, its /command, and the commands of retired built-ins
 *  it took over. */
export function searchNames(action: Action): string[] {
    const retired = Object.keys(RETIRED_COMMANDS).filter(command => RETIRED_COMMANDS[command] === action.id);
    return [action.title, action.shortTitle, getActionCommand(action), ...retired]
        .filter((name): name is string => !!name)
        .map(name => name.toLowerCase());
}

export function useSlashMenu(
    inputRef: React.RefObject<HTMLElement | null>,
    verticalPosition: 'above' | 'below' = 'above',
    focusInput?: () => void,
    insertSlashCommand?: (descriptor: SlashCommandDescriptor, queryLength: number, keepAfter: number) => void,
    options?: {
        /** Where to write the editor content the menu logic consumed. Defaults
         *  to the shared compose atom; pass a local setter when the menu drives
         *  an editor that is not the main chat input (e.g. the message edit
         *  overlay). */
        setContent?: (value: string) => void;
        /** Attach the picked action's targets to the composer. Defaults to
         *  true; the message edit overlay passes false because it maintains
         *  its own attachment list. */
        attachTargets?: boolean;
        /** The caret's offset in the editor content, so a `/` typed in front
         *  of existing text opens the menu. Defaults to the end. */
        getCaretOffset?: () => number | null;
    },
) {
    const [, setComposeMessageContent] = useAtom(currentMessageContentAtom);
    const setMessageContent = options?.setContent ?? setComposeMessageContent;
    const attachTargets = options?.attachTargets ?? true;
    const getCaretOffset = options?.getCaretOffset;
    const actionGroups = useAtomValue(actionGroupsAtom);
    const resolveActionForStaging = useSetAtom(resolveActionForStagingAtom);
    const allowActionStart = useSetAtom(allowActionStartAtom);

    const [isSlashMenuOpen, setIsSlashMenuOpen] = useState(false);
    const [slashMenuPosition, setSlashMenuPosition] = useState<MenuPosition>({ x: 0, y: 0 });
    const [slashSearchQuery, setSlashSearchQuery] = useState('');
    // The text around the typed `/` while the menu is open; null once closed.
    const slashTriggerRef = useRef<OpenTrigger | null>(null);
    // Live mirror of the typed query so handleSlashSelect can compute how much
    // "/query" text to replace, even when the editor lost DOM focus to the
    // menu (e.g. selecting with the mouse).
    const slashQueryRef = useRef('');

    // Selecting an action attaches the targets it binds to and completes the
    // typed "/query" into a styled command pill. Both happen in this click, so
    // the text after the query is still what it was when the `/` was typed.
    // When the action cannot run (it needs Plus Tools the next message would
    // not get, or its target is gone) nothing is staged, the typed text is
    // left alone, and a popup explains why.
    const handleSlashSelect = useCallback((action: Action, binding: ActionBinding) => {
        const queryLength = slashQueryRef.current.length;
        const keepAfter = slashTriggerRef.current?.suffix.length ?? 0;
        setIsSlashMenuOpen(false);
        setSlashSearchQuery('');
        slashQueryRef.current = '';
        slashTriggerRef.current = null;

        if (!allowActionStart(action)) return;
        const descriptor = resolveActionForStaging({
            actionId: action.id,
            targetType: binding.targetType,
            contextOverride: binding.items ? { items: binding.items, collections: [] } : undefined,
            fallbackTitle: action.title,
            attachToComposer: attachTargets,
            selectionCap: binding.selectionCap,
        });
        if (!descriptor) return;

        insertSlashCommand?.(descriptor, queryLength, keepAfter);
        setTimeout(() => focusInput ? focusInput() : inputRef.current?.focus(), 0);
    }, [allowActionStart, attachTargets, focusInput, inputRef, insertSlashCommand, resolveActionForStaging]);

    const handleSlashDismiss = useCallback(() => {
        slashTriggerRef.current = null;
        setIsSlashMenuOpen(false);
        setSlashSearchQuery('');
    }, []);

    // Built only while the menu is open: every message in the chat history
    // mounts this hook for its edit overlay.
    const slashMenuItems = useMemo<SearchMenuItem[]>(() => {
        if (!isSlashMenuOpen) return [];
        const query = slashSearchQuery.toLowerCase();

        // "Create Action" footer
        const createActionItem: SearchMenuItem = {
            label: 'Create Action',
            icon: PlusSignIcon,
            onClick: () => {
                slashTriggerRef.current = null;
                setIsSlashMenuOpen(false);
                setSlashSearchQuery('');
                openPreferencesWindow('actions');
            },
        };

        // Where the typed query first matches one of the action's names
        // (see searchNames), or -1.
        const queryPosition = (a: Action): number => {
            const positions = searchNames(a).map(name => name.indexOf(query)).filter(position => position !== -1);
            return positions.length > 0 ? Math.min(...positions) : -1;
        };

        const sortByRelevance = (actions: Action[]): Action[] => {
            return [...actions].sort((a, b) => {
                if (query) {
                    const posA = queryPosition(a);
                    const posB = queryPosition(b);
                    if (posA !== posB) return posA - posB;
                }
                if (a.lastUsed && !b.lastUsed) return -1;
                if (!a.lastUsed && b.lastUsed) return 1;
                if (a.lastUsed && b.lastUsed) {
                    const diff = new Date(b.lastUsed).getTime() - new Date(a.lastUsed).getTime();
                    if (diff !== 0) return diff;
                }
                return (a.sortOrder ?? 999) - (b.sortOrder ?? 999);
            });
        };

        // Filter each group's actions by query, sort, and drop empty groups
        const visibleGroups = actionGroups
            .map(g => ({
                ...g,
                filtered: sortByRelevance(
                    query
                        ? g.actions.filter(a => queryPosition(a) !== -1)
                        : g.actions
                ),
            }))
            .filter(g => g.filtered.length > 0);

        const globalFirstGroups = [...visibleGroups].sort((a, b) => {
            if (a.id === 'global' && b.id !== 'global') return -1;
            if (a.id !== 'global' && b.id === 'global') return 1;
            return 0;
        });

        // Always show headers when there are context-specific groups (non-global).
        // General actions are intentionally unheaded so they sit directly at the
        // top of the slash menu before any context-specific sections.
        const hasContextGroup = visibleGroups.some(g => g.id !== 'global');
        const showHeaders = hasContextGroup;

        const items: SearchMenuItem[] = [];
        let lastHeader: string | null = null;

        const buildHeaderItem = (group: typeof visibleGroups[0]): SearchMenuItem => {
            const headerItem: SearchMenuItem = {
                label: group.label,
                onClick: () => {},
                isGroupHeader: true,
            };
            if (group.iconInfo) {
                headerItem.customContent = (
                    <span className="display-flex items-center gap-1 truncate">
                        <span className="scale-80 flex-shrink-0">
                            <GroupIcon info={group.iconInfo} />
                        </span>
                        <span className="truncate">{group.label}</span>
                    </span>
                );
            }
            return headerItem;
        };

        if (verticalPosition === 'above') {
            // For "above" mode, SearchMenu reverses the array for display.
            // Build in reverse visual order:
            //   - Groups: general actions first visually, context groups after
            //   - Within each group: actions first, then header
            //     (after reverse: header above its actions)
            //   - Create Action last (ends up at top after reverse)
            for (const group of [...globalFirstGroups].reverse()) {
                for (const action of group.filtered) {
                    items.push({
                        label: action.title,
                        icon: actionIcon(action),
                        onClick: () => handleSlashSelect(action, group.bind(action)),
                    });
                }
                if (showHeaders && group.id !== 'global' && group.label !== lastHeader) {
                    items.push(buildHeaderItem(group));
                    lastHeader = group.label;
                }
            }
        } else {
            // For "below" mode, SearchMenu does NOT reverse.
            // Build in normal visual order (top-to-bottom):
            //   - Groups: general actions first, context groups after
            //   - Within each group: header first, then actions
            //   - Create Action last (at bottom)
            for (const group of globalFirstGroups) {
                if (showHeaders && group.id !== 'global' && group.label !== lastHeader) {
                    items.push(buildHeaderItem(group));
                    lastHeader = group.label;
                }
                for (const action of group.filtered) {
                    items.push({
                        label: action.title,
                        icon: actionIcon(action),
                        onClick: () => handleSlashSelect(action, group.bind(action)),
                    });
                }
            }
        }

        // Create Action at end of array (top after reverse for "above", bottom for "below")
        if (!query || items.length === 0) {
            if (items.length > 0) {
                items.push({ label: '', isDivider: true, onClick: () => {} });
            }
            items.push(createActionItem);
        }

        return items;
    }, [isSlashMenuOpen, actionGroups, slashSearchQuery, handleSlashSelect, verticalPosition]);

    /** Handle onChange for the textarea when the slash menu is open. Returns true if handled. */
    const handleSlashMenuChange = useCallback((value: string): boolean => {
        if (isSlashMenuOpen) {
            const trigger = slashTriggerRef.current;
            const query = trigger ? queryForMenuTrigger('/', value, trigger) : null;
            if (query !== null) {
                slashQueryRef.current = query;
                setSlashSearchQuery(query);
                setMessageContent(value);
            } else {
                slashQueryRef.current = '';
                slashTriggerRef.current = null;
                setIsSlashMenuOpen(false);
                setSlashSearchQuery('');
                setMessageContent(value);
            }
            return true;
        }
        return false;
    }, [isSlashMenuOpen, setMessageContent]);

    /** Detect `/` trigger in onChange. Returns true if the slash menu was opened. */
    const handleSlashTrigger = useCallback((value: string, rect: DOMRect, baseline = ''): boolean => {
        const match = matchMenuTrigger('/', value, baseline, getCaretOffset?.() ?? value.length);
        if (!match) return false;
        slashTriggerRef.current = match;
        slashQueryRef.current = '';
        const y = verticalPosition === 'above' ? rect.top - 5 : rect.bottom - 10;
        setSlashMenuPosition({ x: rect.left, y });
        setIsSlashMenuOpen(true);
        setSlashSearchQuery('');
        setMessageContent(value);
        return true;
    }, [getCaretOffset, setMessageContent, verticalPosition]);

    /**
     * Where the caret belongs after an editor change: the end of the query
     * while the menu is open, otherwise wherever the edit left it.
     */
    const slashCaretOffsetFor = useCallback((value: string): number => {
        const trigger = slashTriggerRef.current;
        if (trigger) return value.length - trigger.suffix.length;
        return getCaretOffset?.() ?? value.length;
    }, [getCaretOffset]);

    /** Handle keydown when the slash menu is open. Returns true if the event was consumed.
     *  preventDefault (never stopPropagation!) - the event must keep bubbling to
     *  SearchMenu's document-level listener, which performs the actual
     *  navigation/selection. Tab selects like Enter (see SearchMenu selectOnTab). */
    const handleSlashMenuKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>): boolean => {
        if (!isSlashMenuOpen) return false;
        if (e.key === 'Enter' || e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab') {
            e.preventDefault();
            return true;
        }
        if (e.key === 'Escape' || e.key === ' ') {
            e.preventDefault();
            slashTriggerRef.current = null;
            setIsSlashMenuOpen(false);
            setSlashSearchQuery('');
            return true;
        }
        return false;
    }, [isSlashMenuOpen]);

    return {
        isSlashMenuOpen,
        slashMenuPosition,
        slashSearchQuery,
        setSlashSearchQuery,
        slashMenuItems,
        handleSlashSelect,
        handleSlashDismiss,
        handleSlashMenuChange,
        handleSlashTrigger,
        handleSlashMenuKeyDown,
        slashCaretOffsetFor,
    };
}
