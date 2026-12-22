import { balancedRows, editShortcuts } from '@beaver/agent-ui/chat/homeShortcuts';
import { describe, it, expect } from 'vitest';
import type { Action, ActionTargetType } from '@beaver/agent-core/types/actions';
import type { ActionGroup } from '../../../react/utils/actionVisibility';
import type { PlusToolsAccess } from '../../../react/utils/plusToolsAccess';
import {
    DEFAULT_HOME_ACTION_IDS,
    MAX_HOME_ACTIONS,
    homeActionUnavailableReason,
    missingSelectionReason,
    parseHomeActionIds,
    resolveHomeActions,
    serializeHomeActionIds,
} from '../../../react/utils/homeActions';
import { BUILTIN_ACTIONS } from '../../../react/types/builtinActions';

const action = (id: string, targets: ActionTargetType[], extra: Partial<Action> = {}): Action =>
    ({ id, title: id, text: `prompt ${id}`, targets, ...extra });

const group = (id: ActionGroup['id'], actions: Action[]): ActionGroup =>
    ({ id, label: id, actions, bind: () => ({ targetType: 'items' }) });

const READY: PlusToolsAccess = { status: 'ready', model: 'beaver' };

describe('home action ids', () => {
    it('reads an unset or unreadable pref as the default set', () => {
        expect(parseHomeActionIds('')).toBeNull();
        expect(parseHomeActionIds(undefined)).toBeNull();
        expect(parseHomeActionIds('not json')).toBeNull();
        expect(parseHomeActionIds('{"a":1}')).toBeNull();
        expect(parseHomeActionIds('["a", 2]')).toBeNull();
    });

    it('reads a stored list in order, without duplicates, capped at the limit', () => {
        expect(parseHomeActionIds('["b","a","b"]')).toEqual(['b', 'a']);
        const many = Array.from({ length: MAX_HOME_ACTIONS + 3 }, (_, i) => `a${i}`);
        expect(parseHomeActionIds(JSON.stringify(many))).toEqual(many.slice(0, MAX_HOME_ACTIONS));
    });

    it('keeps an emptied list empty rather than restoring the defaults', () => {
        expect(parseHomeActionIds('[]')).toEqual([]);
        expect(serializeHomeActionIds([])).toBe('[]');
    });

    it('stores the default set as empty, so it follows later defaults', () => {
        expect(serializeHomeActionIds([...DEFAULT_HOME_ACTION_IDS])).toBe('');
        expect(serializeHomeActionIds([...DEFAULT_HOME_ACTION_IDS].reverse())).not.toBe('');
    });

    it('resolves ids to actions in order and skips deleted or hidden ones', () => {
        const a = action('a', ['global']);
        const b = action('b', ['global']);
        expect(resolveHomeActions(['b', 'gone', 'a'], [a, b])).toEqual([b, a]);
    });

    it('defaults to five built-ins, of which only Annotate needs a selection', () => {
        expect(DEFAULT_HOME_ACTION_IDS).toHaveLength(5);
        const defaults = resolveHomeActions(DEFAULT_HOME_ACTION_IDS, BUILTIN_ACTIONS);
        expect(defaults.map(a => a.id)).toEqual(DEFAULT_HOME_ACTION_IDS);
        expect(defaults.filter(a => !a.targets.includes('global')).map(a => a.shortTitle ?? a.title)).toEqual(['Annotate']);
    });
});

describe('homeActionUnavailableReason', () => {
    const findPapers = action('find', ['items', 'collection', 'global'], { requiresPlusTools: true });
    const colorCode = action('color', ['attachment']);
    const general = action('general', ['global']);
    const reason = (a: Action, groups: ActionGroup[], plusToolsAccess: PlusToolsAccess = READY) =>
        homeActionUnavailableReason(a, { groups, plusToolsAccess });

    it('offers a Plus Tools action only while the next message gets them', () => {
        expect(reason(findPapers, [])).toBeNull();
        expect(reason(findPapers, [], { status: 'ready', model: 'own' })).toBeNull();
        expect(reason(findPapers, [], { status: 'plus-tools-off', model: 'own' }))
            .toMatch(/Beaver model or turn on Plus Tools in Settings, API Keys/);
        expect(reason(findPapers, [], { status: 'no-credits', model: 'beaver', plusToolsOn: false })).toMatch(/credits/);
    });

    it('never blocks an action that does not need Plus Tools on them', () => {
        expect(reason(general, [], { status: 'plus-tools-off', model: 'own' })).toBeNull();
    });

    it('offers an action that needs a selection only while one it accepts is in context', () => {
        expect(reason(colorCode, [group('global', [general])]))
            .toBe('Open a file, or select a paper that has one, to use this action.');
        expect(reason(colorCode, [group('reader', [colorCode])])).toBeNull();
    });

    it('says the selection has no usable file when items are selected but none has one', () => {
        expect(reason(colorCode, [group('selected', [general]), group('global', [general])]))
            .toBe('What is selected has no file this action can use. Open a file, or select a paper that has one.');
        // A browsed collection is not a selection of items.
        expect(reason(colorCode, [group('collection', [general])]))
            .toBe('Open a file, or select a paper that has one, to use this action.');
    });

    it('counts only the group the actions tray names', () => {
        // A file further down the context does not make the button usable.
        expect(reason(colorCode, [group('manual', [general]), group('selected', [colorCode])]))
            .toBe('The attached items have no file this action can use. Attach a paper that has one.');
        expect(reason(general, [group('manual', [general]), group('collection', [general])])).toBeNull();
    });

    it('points to the slash menu when what it accepts is behind what the tray names', () => {
        const collectionOnly = action('collection-only', ['collection']);
        const groups = [
            { ...group('manual', [general]), subject: 'this item' },
            { ...group('collection', [collectionOnly]), subject: 'this collection' },
        ];
        expect(reason(collectionOnly, groups))
            .toBe("Doesn't work on this item. To run it on this collection, pick it from the / menu.");
    });

    it('matches the group by action id, not object identity', () => {
        expect(reason(colorCode, [group('reader', [{ ...colorCode }])])).toBeNull();
    });
});

describe('missingSelectionReason', () => {
    it('names what the action accepts', () => {
        expect(missingSelectionReason(['attachment'])).toBe('Open a file, or select a paper that has one, to use this action.');
        expect(missingSelectionReason(['attachment', 'collection'])).toBe('Open or select a file or a collection to use this action.');
        expect(missingSelectionReason(['items', 'attachment'])).toBe('Select an item to use this action.');
        expect(missingSelectionReason(['note'])).toBe('Select a note to use this action.');
        expect(missingSelectionReason(['items', 'collection'])).toBe('Select an item or a collection to use this action.');
        expect(missingSelectionReason(['items', 'note', 'collection']))
            .toBe('Select an item, a note or a collection to use this action.');
        expect(missingSelectionReason(['items', 'attachment'], true)).toBe('Select two or more items to use this action.');
        expect(missingSelectionReason(['items', 'collection'], true)).toBe('Select two or more items or a collection to use this action.');
        expect(missingSelectionReason(['attachment'], true)).toBe('Select two or more papers that have a file to use this action.');
    });
});

describe('balancedRows', () => {
    const sizes = (n: number, perRow: number) =>
        balancedRows(Array.from({ length: n }, (_, i) => i), perRow).map(row => row.length);

    it('splits buttons into even rows, longer rows first', () => {
        expect(sizes(0, 3)).toEqual([]);
        expect(sizes(3, 3)).toEqual([3]);
        expect(sizes(4, 3)).toEqual([2, 2]);
        expect(sizes(5, 3)).toEqual([3, 2]);
        expect(sizes(6, 3)).toEqual([3, 3]);
        expect(sizes(5, 2)).toEqual([2, 2, 1]);
    });

    it('keeps the order', () => {
        expect(balancedRows(['a', 'b', 'c', 'd', 'e'], 3)).toEqual([['a', 'b', 'c'], ['d', 'e']]);
    });
});

describe('home shortcut edits', () => {
    const defaults = ['a', 'b'];
    const apply = (ids: readonly string[], edit: Parameters<typeof editShortcuts>[1]) =>
        editShortcuts(ids, edit, defaults, 2);

    it('supports intentional empty, duplicate-safe adds, a hard cap and explicit reset', () => {
        const empty = apply(['a'], { type: 'remove', id: 'a' });
        expect(empty).toEqual([]);
        const added = apply(empty, { type: 'add', id: 'c' });
        expect(added).toEqual(['c']);
        expect(apply(added, { type: 'add', id: 'c' })).toEqual(added);
        expect(apply(defaults, { type: 'add', id: 'c' })).toEqual(defaults);
        expect(apply(added, { type: 'reset' })).toEqual(defaults);
    });

    it('moves by ID against the current order without mutating it or moving a stale neighbor', () => {
        const ids = Object.freeze(['b', 'a']);
        expect(apply(ids, { type: 'move', id: 'a', offset: -1 })).toEqual(['a', 'b']);
        expect(apply(ids, { type: 'move', id: 'a', offset: 1 })).toEqual(ids);
        expect(apply(ids, { type: 'move', id: 'missing', offset: 1 })).toEqual(ids);
    });
});
