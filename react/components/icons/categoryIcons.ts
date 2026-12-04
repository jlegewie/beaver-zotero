import React from 'react';
import { Action, ActionCategory, KnownActionCategory } from '@beaver/agent-core/types/actions';
import { BookSearchIcon, HighlighterIcon, LayersIcon, QuillWriteIcon, TableIcon, ZapIcon } from './icons';

type IconComponent = React.ComponentType<React.SVGProps<SVGSVGElement>>;

const CATEGORY_ICON_ENTRIES = {
    research: BookSearchIcon,
    write: QuillWriteIcon,
    organize: LayersIcon,
    annotate: HighlighterIcon,
} satisfies Record<KnownActionCategory, IconComponent>;

/** Map so Object.prototype names (`constructor`, …) don't inherit a function. */
const CATEGORY_ICONS = new Map<string, IconComponent>(Object.entries(CATEGORY_ICON_ENTRIES));

/**
 * The icon for an action's category. Zap for no category or one this build
 * doesn't know.
 */
export const categoryIcon = (category: ActionCategory | undefined): IconComponent =>
    (category && CATEGORY_ICONS.get(category)) || ZapIcon;

/** Built-ins whose own icon says more than their category's. */
const ACTION_ICONS = new Map<string, IconComponent>([
    ['builtin-research-table', TableIcon],
]);

/** The icon for an action on the homepage buttons: its own, if it has one,
 *  otherwise its category's. */
export const actionIcon = (action: Pick<Action, 'id' | 'category'>): IconComponent =>
    ACTION_ICONS.get(action.id) ?? categoryIcon(action.category);
