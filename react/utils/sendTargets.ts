/**
 * Which target a staged action runs on when its message is sent.
 *
 * Picking an action attaches what it runs on, but the user can change the
 * attachments before sending, so the target is picked again at send.
 */

import type { ActionTargetType } from '@beaver/agent-core/types/actions';

const ITEM_TARGETS: readonly ActionTargetType[] = ['items', 'attachment', 'note'];

/**
 * The target an action runs on at send, picked again from what the message
 * carries: the target it was bound to while that is still attached, else the
 * first it accepts that is (a collection, then items), else a topic. An
 * action bound to a topic moves to what was attached since, and a bound
 * target the action no longer accepts (it was edited) is picked again. Null
 * when it accepts none of what is attached and needs something.
 *
 * An unset bound target means the action runs on the attached items. Any
 * attached item counts for an action on files or notes: whether it has a
 * usable file was checked when the action was picked.
 */
export function sendTargetType(
    bound: ActionTargetType | undefined,
    accepts: readonly ActionTargetType[],
    attached: { collection: boolean; items: boolean },
): ActionTargetType | undefined | null {
    const itemTarget = ITEM_TARGETS.find(target => accepts.includes(target));
    // Unset: the attached items, for an action that takes items at all.
    const stillAttached = bound === undefined
        ? attached.items && itemTarget !== undefined
        : bound !== 'global' && accepts.includes(bound)
            && (bound === 'collection' ? attached.collection : attached.items);
    if (stillAttached) return bound;
    if (attached.collection && accepts.includes('collection')) return 'collection';
    if (attached.items && itemTarget) return itemTarget;
    if (accepts.includes('global')) return 'global';
    return null;
}

/** What an action can run on, for the message that says none is attached. */
export function neededTargetsText(accepts: readonly ActionTargetType[]): string {
    const names = [
        accepts.includes('collection') ? 'a collection' : null,
        accepts.includes('items') ? 'items' : accepts.includes('attachment') ? 'a file' : null,
        accepts.includes('note') ? 'a note' : null,
    ].filter((name): name is string => name !== null);
    return names.length > 0 ? names.join(' or ') : 'something';
}
