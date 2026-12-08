/**
 * Homepage action buttons: which actions they show, and whether each one can
 * be used right now.
 *
 * Pure: the atoms in `react/atoms/actions.ts` read the `homeActions` pref and
 * the components pass in the current action groups and Plus Tools access.
 */
import { Action, appliesToFromTargets, type ActionTargetType } from '@beaver/agent-core/types/actions';
import { homeGroupForAction, primaryActionGroup, type ActionGroup } from './actionVisibility';
import { actionPlusToolsReason, type PlusToolsAccess } from './plusToolsAccess';

/** The buttons a new user sees, in order. Annotate (`/color-code`) works on a
 *  file and is unavailable until one is open or selected; the others run
 *  without a selection. */
export const DEFAULT_HOME_ACTION_IDS: readonly string[] = [
    'builtin-find-papers',
    'builtin-collection-literature-review',
    'builtin-research-table',
    'builtin-color-code',
    'builtin-tidy-up',
];

/** Most buttons the homepage shows: two full rows. */
export const MAX_HOME_ACTIONS = 6;

/**
 * The ids stored in the `homeActions` pref, in order, without duplicates and
 * capped at {@link MAX_HOME_ACTIONS}. Null when the pref is unset or unreadable,
 * which means the default set.
 */
export function parseHomeActionIds(raw: unknown): string[] | null {
    if (typeof raw !== 'string' || raw.trim() === '') return null;
    try {
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.every(id => typeof id === 'string')) {
            return [...new Set(parsed as string[])].slice(0, MAX_HOME_ACTIONS);
        }
    } catch {
        // Unreadable: fall back to the defaults.
    }
    return null;
}

/** The pref value for a list of ids: empty for the default set, so a user who
 *  never changed it follows the defaults of later versions. */
export function serializeHomeActionIds(ids: readonly string[]): string {
    const capped = [...new Set(ids)].slice(0, MAX_HOME_ACTIONS);
    const isDefault = capped.length === DEFAULT_HOME_ACTION_IDS.length
        && capped.every((id, index) => id === DEFAULT_HOME_ACTION_IDS[index]);
    return isDefault ? '' : JSON.stringify(capped);
}

/** The actions for a list of ids, in that order. Ids of deleted or hidden
 *  actions are skipped. */
export function resolveHomeActions(ids: readonly string[], actions: readonly Action[]): Action[] {
    const byId = new Map(actions.map(action => [action.id, action]));
    return ids.flatMap(id => {
        const action = byId.get(id);
        return action ? [action] : [];
    });
}

/** Groups that hold items the user selected, attached or opened (not a
 *  browsed collection, which is selected whenever the library is shown). */
const ITEM_GROUP_IDS: ReadonlySet<string> = new Set(['reader', 'note', 'manual', 'selected']);

/**
 * Why a homepage button cannot be used now, or null when it can: its action
 * is built on Plus Tools and the next message would not get them, or it needs
 * something selected (an item, a file, a note, a collection) and what the
 * actions tray names is not something it accepts. When something it accepts
 * is in context behind that, the reason points to the slash menu, which
 * lists every context.
 */
export function homeActionUnavailableReason(
    action: Action,
    { groups, plusToolsAccess }: { groups: readonly ActionGroup[]; plusToolsAccess: PlusToolsAccess },
): string | null {
    const plusTools = actionPlusToolsReason(action, plusToolsAccess);
    if (plusTools) return plusTools;
    if (action.targets.includes('global') || homeGroupForAction(action, groups)) return null;
    // A file action while the tray names items: say the problem is the items.
    const primary = primaryActionGroup(groups);
    if (fileOnly(action.targets) && !action.multipleItems && primary && ITEM_GROUP_IDS.has(primary.id) && !primary.tablesOnly) {
        return primary.id === 'manual'
            ? 'The attached items have no file this action can use. Attach a paper that has one.'
            : 'What is selected has no file this action can use. Open a file, or select a paper that has one.';
    }
    // Something it accepts is in context, behind what the tray names.
    const behind = groups.find(g => g !== primary && g.id !== 'global' && g.actions.some(a => a.id === action.id));
    if (primary?.subject && behind?.subject) {
        return `Doesn't work on ${primary.subject}. To run it on ${behind.subject}, pick it from the / menu.`;
    }
    const reason = missingSelectionReason(action.targets, action.multipleItems);
    return primary?.tablesOnly ? `Doesn't work on ${primary.subject}. ${reason}` : reason;
}

/** True when an action runs only on files (a PDF or similar, or the paper's). */
function fileOnly(targets: readonly ActionTargetType[]): boolean {
    const choice = appliesToFromTargets(targets);
    return choice.items && choice.needsFile && !choice.notes && !choice.tables && !choice.collections;
}

/** What to select for an action that does not run without a selection, e.g.
 *  "Select an item or a collection". `multipleItems`: the action is offered
 *  for two or more items only. */
export function missingSelectionReason(targets: readonly ActionTargetType[], multipleItems = false): string {
    if (fileOnly(targets)) {
        return multipleItems
            ? 'Select two or more papers that have a file to use this action.'
            : 'Open a file, or select a paper that has one, to use this action.';
    }
    const choice = appliesToFromTargets(targets);
    const options: string[] = [];
    if (choice.items) {
        const item = choice.needsFile ? 'file' : 'item';
        options.push(multipleItems ? `two or more ${item}s` : choice.needsFile ? 'a file' : 'an item');
    }
    if (choice.notes) options.push('a note');
    if (choice.tables) options.push('a table');
    if (choice.collections) options.push('a collection');
    const verb = choice.needsFile ? 'Open or select' : 'Select';
    const what = options.length > 1
        ? `${options.slice(0, -1).join(', ')} or ${options[options.length - 1]}`
        : options[0] ?? 'something';
    return `${verb} ${what} to use this action.`;
}

/**
 * Split buttons into rows of at most `perRow`, as evenly as possible, longer
 * rows first: five in rows of three is 3 + 2, four is 2 + 2.
 */
export function balancedRows<T>(items: readonly T[], perRow: number): T[][] {
    if (items.length === 0) return [];
    const rowCount = Math.ceil(items.length / Math.max(1, perRow));
    const base = Math.floor(items.length / rowCount);
    const longer = items.length % rowCount;
    const rows: T[][] = [];
    let start = 0;
    for (let row = 0; row < rowCount; row++) {
        const size = base + (row < longer ? 1 : 0);
        rows.push(items.slice(start, start + size));
        start += size;
    }
    return rows;
}
