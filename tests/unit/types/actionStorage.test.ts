import { describe, it, expect, beforeEach, vi } from 'vitest';

// actionStorage only uses the legacy-import helper from settings; mocking it
// breaks the settings → atoms/ui → atoms/models import cycle in tests.
vi.mock('../../../react/types/settings', () => ({
    getCustomPromptsFromPreferences: () => [],
}));

import { getActionCustomizations, getHiddenBuiltinActions, getMergedActions, saveActionCustomizations } from '../../../react/types/actionStorage';
import { BUILTIN_ACTIONS, ALL_BUILTIN_ACTIONS } from '../../../react/types/builtinActions';
import { ARCHIVED_ACTIONS, RETIRED_COMMANDS } from '../../../react/types/archivedActions';
import { getActionCommand, toSlashToken } from '@beaver/agent-ui/composer/slashCommands';
import { categoryLabel, type ActionCustomizations } from '@beaver/agent-core/types/actions';

// In-memory pref store backing the Zotero.Prefs stub from tests/setup.ts, so
// customizations round-trip through the real JSON serialization.
const prefStore = new Map<string, unknown>();
const { Prefs } = (globalThis as any).Zotero;

describe('actionStorage', () => {
    beforeEach(() => {
        prefStore.clear();
        vi.mocked(Prefs.get).mockImplementation((key: string) => prefStore.get(key));
        vi.mocked(Prefs.set).mockImplementation((key: string, value: unknown) => {
            prefStore.set(key, value);
        });
    });

    const builtinWithName = BUILTIN_ACTIONS.find(a => a.name)!;
    const lockedBuiltin = BUILTIN_ACTIONS.find(a => a.locked)!;

    it('built-in names are unique', () => {
        const commands = BUILTIN_ACTIONS.filter(a => !a.deprecated).map(getActionCommand);
        expect(new Set(commands).size).toBe(commands.length);
    });

    it('applies a name override to a built-in', () => {
        const c: ActionCustomizations = {
            version: 1,
            overrides: { [builtinWithName.id]: { name: 'my-command' } },
            custom: [],
        };
        saveActionCustomizations(c);
        const merged = getMergedActions().find(a => a.id === builtinWithName.id)!;
        expect(merged.name).toBe('my-command');
        expect(getActionCommand(merged)).toBe('my-command');
    });

    it('persists a cleared built-in name ("") so the command derives from the title', () => {
        // Clearing back to automatic mode stores "" — a plain `undefined`
        // would be dropped by JSON.stringify and the base name would return.
        const c: ActionCustomizations = {
            version: 1,
            overrides: { [builtinWithName.id]: { title: 'My Custom Digest', name: '' } },
            custom: [],
        };
        saveActionCustomizations(c);
        const merged = getMergedActions().find(a => a.id === builtinWithName.id)!;
        expect(merged.name).toBe('');
        expect(getActionCommand(merged)).toBe(toSlashToken('My Custom Digest'));
        expect(getActionCommand(merged)).not.toBe(builtinWithName.name);
    });

    it('drops undefined override fields in the JSON round-trip (why "" is required)', () => {
        const c: ActionCustomizations = {
            version: 1,
            overrides: { [builtinWithName.id]: { title: 'My Custom Digest', name: undefined } },
            custom: [],
        };
        saveActionCustomizations(c);
        const merged = getMergedActions().find(a => a.id === builtinWithName.id)!;
        // The undefined name never reaches storage — the base name survives.
        expect(merged.name).toBe(builtinWithName.name);
    });

    it('persists and merges argumentHint overrides', () => {
        const c: ActionCustomizations = {
            version: 1,
            overrides: { [builtinWithName.id]: { argumentHint: 'topic to focus on' } },
            custom: [],
        };
        saveActionCustomizations(c);
        const merged = getMergedActions().find(a => a.id === builtinWithName.id)!;
        expect(merged.argumentHint).toBe('topic to focus on');
    });

    it('keeps name and argumentHint on custom actions', () => {
        const c: ActionCustomizations = {
            version: 1,
            overrides: {},
            custom: [{
                id: 'custom-1',
                title: 'My Action',
                text: 'Do the thing',
                name: 'my-action',
                argumentHint: 'what to do it to',
                targets: ['global'],
            }],
        };
        saveActionCustomizations(c);
        const merged = getMergedActions().find(a => a.id === 'custom-1')!;
        expect(merged.name).toBe('my-action');
        expect(merged.argumentHint).toBe('what to do it to');
    });

    it('ignores historical overrides and hidden flags for locked built-ins', () => {
        const c: ActionCustomizations = {
            version: 1,
            overrides: {
                [lockedBuiltin.id]: {
                    hidden: true,
                    title: 'Old customized title',
                    text: 'Old customized prompt',
                },
            },
            custom: [],
        };

        // Seed the raw preference directly to simulate data written by a
        // version where this built-in was still editable.
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify(c));

        const merged = getMergedActions().find(a => a.id === lockedBuiltin.id);
        expect(merged).toMatchObject({
            title: lockedBuiltin.title,
            text: lockedBuiltin.text,
            locked: true,
        });
        expect(getActionCustomizations().overrides[lockedBuiltin.id]).toBeUndefined();
        expect(getHiddenBuiltinActions().some(a => a.id === lockedBuiltin.id)).toBe(false);
    });

    it('offers to restore a deleted built-in, but not a retired one', () => {
        const retired = ARCHIVED_ACTIONS.find(a => !a.locked)!;
        const active = BUILTIN_ACTIONS.find(a => !a.locked)!;
        saveActionCustomizations({ version: 1, overrides: { [retired.id]: { hidden: true }, [active.id]: { hidden: true } }, custom: [] });
        expect(getHiddenBuiltinActions().map(a => a.id)).toEqual([active.id]);
    });

    it('strips locked from custom actions read from persisted user data', () => {
        const raw = {
            version: 1,
            overrides: {},
            custom: [{
                id: 'custom-locked',
                title: 'Custom action',
                text: 'Do the thing',
                targets: ['global'],
                locked: true,
            }],
        };
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify(raw));

        const custom = getMergedActions().find(a => a.id === 'custom-locked');
        expect(custom).toBeDefined();
        expect(custom?.locked).toBeUndefined();
    });

    it('keeps a custom action whose category this build does not know', () => {
        const raw = {
            version: 1,
            overrides: {},
            custom: [{
                id: 'custom-open-category',
                title: 'Check citations',
                text: 'Do the thing',
                targets: ['global'],
                category: 'cite-check',
            }],
        };
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify(raw));

        expect(getActionCustomizations().custom[0]?.category).toBe('cite-check');

        // Round-trip: the filtered list is what gets written back.
        saveActionCustomizations(getActionCustomizations());
        expect(getMergedActions().find(a => a.id === 'custom-open-category')?.category).toBe('cite-check');
    });

    it('drops a custom action whose category is malformed', () => {
        const withCategory = (category: unknown) => ({
            version: 1,
            overrides: {},
            custom: [{ id: 'custom-bad-category', title: 'T', text: 'P', targets: ['global'], category }],
        });
        for (const category of ['', '   ', 7, null, {}]) {
            Prefs.set('extensions.zotero.beaver.actions', JSON.stringify(withCategory(category)));
            expect(getActionCustomizations().custom, JSON.stringify(category)).toEqual([]);
        }
    });

    it('resolves a category named after an Object.prototype member', () => {
        // Object.prototype names must not resolve to inherited functions via object index.
        for (const category of ['constructor', 'toString', 'hasOwnProperty', 'valueOf', 'isPrototypeOf']) {
            expect(typeof categoryLabel(category), category).toBe('string');
        }
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1,
            overrides: {},
            custom: [{ id: 'custom-proto', title: 'T', text: 'P', targets: ['global'], category: 'constructor' }],
        }));
        expect(getActionCustomizations().custom[0]?.category).toBe('constructor');
    });

    it('keeps a category that happens to be spelled "uncategorized"', () => {
        // "uncategorized" is a legal category; the no-category filter is "".
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1,
            overrides: {},
            custom: [{ id: 'custom-word', title: 'T', text: 'P', targets: ['global'], category: 'uncategorized' }],
        }));
        expect(getActionCustomizations().custom[0]?.category).toBe('uncategorized');
        saveActionCustomizations(getActionCustomizations());
        expect(getMergedActions().find(a => a.id === 'custom-word')?.category).toBe('uncategorized');
    });

    it('survives a malformed override category and never merges the cleared sentinel', () => {
        const outline = BUILTIN_ACTIONS[0];
        // Non-string override must not throw on string methods.
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1,
            overrides: { [outline.id]: { category: 7 } },
            custom: [],
        }));
        const malformedMerged = getMergedActions().find(a => a.id === outline.id);
        expect(malformedMerged?.category).toBe(outline.category);

        // Cleared category must be undefined on Action, not null.
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1,
            overrides: { [outline.id]: { category: '' } },
            custom: [],
        }));
        const merged = getMergedActions().find(a => a.id === outline.id);
        expect(merged?.category).toBeUndefined();
        expect(Object.prototype.hasOwnProperty.call(merged ?? {}, 'category')).toBe(true);
        expect(merged?.category).not.toBeNull();
    });

    it('does not persist locked built-in overrides or custom locked flags', () => {
        saveActionCustomizations({
            version: 1,
            overrides: { [lockedBuiltin.id]: { title: 'Do not save' } },
            custom: [{
                id: 'custom-locked',
                title: 'Custom action',
                text: 'Do the thing',
                targets: ['global'],
                locked: true,
            }],
        });

        const stored = JSON.parse(prefStore.get('extensions.zotero.beaver.actions') as string);
        expect(stored.overrides[lockedBuiltin.id]).toBeUndefined();
        expect(stored.custom[0].locked).toBeUndefined();
    });

    it('normalizes legacy custom actions (single targetType, minItems) to targets', () => {
        // Older versions stored a single `targetType` string and an optional
        // `minItems`. Readers accept the legacy shape and normalize.
        const legacy = {
            version: 1,
            overrides: {},
            custom: [{
                id: 'custom-legacy',
                title: 'Legacy Action',
                text: 'Do the thing',
                targetType: 'attachment',
                minItems: 2,
            }],
        };
        saveActionCustomizations(legacy as unknown as ActionCustomizations);
        const merged = getMergedActions().find(a => a.id === 'custom-legacy')!;
        expect(merged.targets).toEqual(['attachment']);
        expect((merged as any).targetType).toBeUndefined();
        expect((merged as any).minItems).toBeUndefined();
    });

    it('normalizes a legacy targetType override to targets', () => {
        const legacy = {
            version: 1,
            overrides: { [builtinWithName.id]: { targetType: 'note' } },
            custom: [],
        };
        saveActionCustomizations(legacy as unknown as ActionCustomizations);
        const merged = getMergedActions().find(a => a.id === builtinWithName.id)!;
        expect(merged.targets).toEqual(['note']);
    });

    it('applies a targets override wholesale', () => {
        const c: ActionCustomizations = {
            version: 1,
            overrides: { [builtinWithName.id]: { targets: ['items', 'attachment'] } },
            custom: [],
        };
        saveActionCustomizations(c);
        const merged = getMergedActions().find(a => a.id === builtinWithName.id)!;
        expect(merged.targets).toEqual(['items', 'attachment']);
    });

    it('drops stored actions with no valid target in either shape', () => {
        const invalid = {
            version: 1,
            overrides: {},
            custom: [{ id: 'custom-bad', title: 'Bad', text: 'x', targetType: 'bogus' }],
        };
        saveActionCustomizations(invalid as unknown as ActionCustomizations);
        expect(getMergedActions().some(a => a.id === 'custom-bad')).toBe(false);
    });

    // ── Deprecated tombstones (archivedActions.ts) ──────────────────────
    //
    // Retired built-ins that shipped in a released build stay in the base
    // list as `deprecated: true` tombstones: invisible unless the user has
    // an override, in which case the override merges onto the full default.

    const archived = ARCHIVED_ACTIONS[0];

    it('archived tombstones keep full attributes, deprecated flag, and no category', () => {
        for (const a of ARCHIVED_ACTIONS) {
            expect(a.deprecated, a.id).toBe(true);
            expect(a.category, a.id).toBeUndefined();
            expect(a.title, a.id).toBeTruthy();
            expect(a.text, a.id).toBeTruthy();
            expect(a.targets.length, a.id).toBeGreaterThan(0);
        }
        // Tombstone ids must not collide with active built-ins
        const activeIds = new Set(BUILTIN_ACTIONS.map(a => a.id));
        for (const a of ARCHIVED_ACTIONS) {
            expect(activeIds.has(a.id), a.id).toBe(false);
        }
        expect(ALL_BUILTIN_ACTIONS.length).toBe(BUILTIN_ACTIONS.length + ARCHIVED_ACTIONS.length);
    });

    it('hides a deprecated built-in from users without an override', () => {
        saveActionCustomizations({ version: 1, overrides: {}, custom: [] });
        expect(getMergedActions().some(a => a.id === archived.id)).toBe(false);
    });

    it('keeps a deprecated built-in for users with an override, merging base fields', () => {
        const c: ActionCustomizations = {
            version: 1,
            overrides: { [archived.id]: { title: 'My renamed action' } },
            custom: [],
        };
        saveActionCustomizations(c);
        const merged = getMergedActions().find(a => a.id === archived.id)!;
        expect(merged).toBeDefined();
        expect(merged.title).toBe('My renamed action');
        // Unmodified fields resolve from the tombstone (including prompt improvements)
        expect(merged.text).toBe(archived.text);
        expect(merged.targets).toEqual(archived.targets);
        // No category → never shown on the homepage launcher
        expect(merged.category).toBeUndefined();
    });

    it('preserves archived built-in commands when an override does not change the name', () => {
        const shippedCommands: Record<string, string> = {
            'builtin-key-findings': 'key-findings',
            'builtin-attachment-fit-research': 'fit-into-library-pdf',
            'builtin-organize-recent': 'organize-recent',
            'builtin-fix-metadata-recent': 'fix-metadata',
        };

        const overrides = Object.fromEntries(
            Object.keys(shippedCommands).map(id => [id, { title: 'My renamed action' }]),
        ) as ActionCustomizations['overrides'];

        saveActionCustomizations({ version: 1, overrides, custom: [] });
        const mergedById = new Map(getMergedActions().map(a => [a.id, a]));

        for (const [id, command] of Object.entries(shippedCommands)) {
            const merged = mergedById.get(id);
            expect(merged, id).toBeDefined();
            expect(getActionCommand(merged!), id).toBe(command);
        }
    });

    it('keeps a hidden deprecated built-in hidden', () => {
        const c: ActionCustomizations = {
            version: 1,
            overrides: { [archived.id]: { hidden: true } },
            custom: [],
        };
        saveActionCustomizations(c);
        expect(getMergedActions().some(a => a.id === archived.id)).toBe(false);
    });

    it('/literature-review keeps its id and is offered for two or more papers, a table, a collection, or no selection', () => {
        saveActionCustomizations({ version: 1, overrides: {}, custom: [] });
        const review = getMergedActions().find(a => getActionCommand(a) === 'literature-review')!;
        expect(review.id).toBe('builtin-collection-literature-review');
        expect(review.targets).toEqual(['items', 'table', 'collection', 'global']);
        expect(review.multipleItems).toBe(true);
        expect(review.category).toBe('write');
        expect(review.locked).toBe(true);
    });

    it('keeps an old /literature-review prompt as the user\'s own action now that the built-in is locked', () => {
        const id = 'builtin-collection-literature-review';
        // Seed the raw preference, as written while the action was editable.
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1,
            overrides: { [id]: { text: 'My own review prompt', argumentHint: 'Grant section' } },
            custom: [],
        }));
        const merged = getMergedActions();
        const review = merged.find(a => a.id === id)!;
        expect(review.text).toBe(BUILTIN_ACTIONS.find(a => a.id === id)!.text);
        expect(getActionCommand(review)).toBe('literature-review');

        const kept = merged.find(a => a.id === `custom-${id}`)!;
        expect(kept).toMatchObject({
            title: 'Write a literature review (your version)',
            text: 'My own review prompt',
            argumentHint: 'Grant section',
            targets: review.targets,
            category: 'write',
        });
        expect(kept.locked).toBeUndefined();
        expect(getActionCommand(kept)).toBe('literature-review-custom');

        // The next save stores the copy once and drops the override.
        saveActionCustomizations(getActionCustomizations());
        const stored = JSON.parse(Prefs.get('extensions.zotero.beaver.actions') as string);
        expect(stored.overrides[id]).toBeUndefined();
        expect(stored.custom.map((a: { id: string }) => a.id)).toEqual([`custom-${id}`]);
        expect(getMergedActions().filter(a => a.id === `custom-${id}`)).toHaveLength(1);
    });

    it('keeps an edited Find similar papers prompt as the user\'s own action now that it is locked', () => {
        const id = 'builtin-find-similar';
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({ version: 1, overrides: { [id]: { text: 'My similar-papers prompt' } }, custom: [] }));
        const merged = getMergedActions();
        expect(merged.find(a => a.id === id)?.text).toBe(BUILTIN_ACTIONS.find(a => a.id === id)!.text);
        const kept = merged.find(a => a.id === `custom-${id}`)!;
        expect(kept).toMatchObject({ title: 'Find related papers (your version)', text: 'My similar-papers prompt', targets: ['items', 'attachment'] });
        expect(getActionCommand(kept)).toBe('find-similar-custom');
    });

    it('keeps the other customizations when a stored override is malformed', () => {
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1,
            overrides: { 'builtin-collection-literature-review': null },
            custom: [{ id: 'custom-mine', title: 'Mine', text: 'Do it', targets: ['global'] }],
        }));
        expect(getActionCustomizations().custom.map(a => a.id)).toEqual(['custom-mine']);
    });

    it('keeps no copy for a locked built-in the user only hid or left with its shipped prompt', () => {
        const id = 'builtin-collection-literature-review';
        const shipped = BUILTIN_ACTIONS.find(a => a.id === id)!.text;
        for (const override of [{ hidden: true, text: 'Mine' }, { text: shipped }, { title: 'Grant background' }]) {
            Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({ version: 1, overrides: { [id]: override }, custom: [] }));
            expect(getActionCustomizations().custom, JSON.stringify(override)).toEqual([]);
        }
    });

    it('drops the short title when the user retitles a built-in', () => {
        // Every shipped built-in with a short title is locked, so give an
        // editable one a short title for this test.
        const summarize = BUILTIN_ACTIONS.find(a => a.id === 'builtin-summarize')!;
        expect(summarize.locked).toBeFalsy();
        summarize.shortTitle = 'Summary';
        try {
            expect(getMergedActions().find(a => a.id === summarize.id)?.shortTitle).toBe('Summary');
            saveActionCustomizations({ version: 1, overrides: { [summarize.id]: { title: 'Grant background' } }, custom: [] });
            const merged = getMergedActions().find(a => a.id === summarize.id)!;
            expect(merged.title).toBe('Grant background');
            expect(merged.shortTitle).toBeUndefined();
        } finally {
            delete summarize.shortTitle;
        }
    });

    it('strips shortTitle and requiresPlusTools from custom actions, but keeps multipleItems', () => {
        const custom = {
            id: 'custom-plus', title: 'Mine', text: 'Do it', targets: ['items'],
            shortTitle: 'M', requiresPlusTools: true, multipleItems: true,
        };
        Prefs.set('extensions.zotero.beaver.actions', JSON.stringify({ version: 1, overrides: {}, custom: [custom] }));
        const read = getMergedActions().find(a => a.id === 'custom-plus')!;
        expect(read.shortTitle).toBeUndefined();
        expect(read.requiresPlusTools).toBeUndefined();
        expect(read.multipleItems).toBe(true);
    });

    it('lets an editable built-in turn multipleItems on and off through an override', () => {
        const summarize = BUILTIN_ACTIONS.find(a => a.id === 'builtin-summarize')!;
        saveActionCustomizations({ version: 1, overrides: { [summarize.id]: { multipleItems: true } }, custom: [] });
        expect(getMergedActions().find(a => a.id === summarize.id)?.multipleItems).toBe(true);
        saveActionCustomizations({ version: 1, overrides: { [summarize.id]: { multipleItems: false } }, custom: [] });
        expect(getMergedActions().find(a => a.id === summarize.id)?.multipleItems).toBe(false);
    });
});

describe('built-in action catalog', () => {
    const byId = (id: string) => BUILTIN_ACTIONS.find(a => a.id === id);

    it('gives every built-in action its own id', () => {
        const ids = BUILTIN_ACTIONS.map(a => a.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    it('keeps /table, offered for two or more papers, a collection or a topic', () => {
        const table = byId('builtin-research-table')!;
        expect(getActionCommand(table)).toBe('table');
        expect(table.targets).toEqual(['items', 'collection', 'global']);
        expect(table.multipleItems).toBe(true);
    });

    it('splits finding papers: /find-papers on a topic, a table or a collection, /find-similar for selected papers', () => {
        const findPapers = byId('builtin-find-papers')!;
        expect(getActionCommand(findPapers)).toBe('find-papers');
        expect(findPapers.targets).toEqual(['table', 'collection', 'global']);
        const related = byId('builtin-find-similar')!;
        expect(getActionCommand(related)).toBe('find-similar');
        expect(related.title).toBe('Find related papers');
        expect(related.targets).toEqual(['items', 'attachment']);
        expect(related.text).toContain('citation_graph');
        expect([findPapers, related].every(a => a.locked && a.requiresPlusTools)).toBe(true);
    });

    it('gives ordinary /find-papers runs scope and format rules without a first-use note', () => {
        const prompt = byId('builtin-find-papers')!.text;
        expect(prompt).toContain('search it immediately, even if it is broad or just one word');
        expect(prompt).toContain('Only when /find-papers has no topic');
        expect(prompt).toContain('whole library without a collection filter');
        expect(prompt).toContain('only in `current_collections`');
        expect(prompt).toContain('call `ask_user_question` on its own');
        expect(prompt).toContain('Wait for my answer before any external search');
        expect(prompt).toContain('view in user_attachments');
        expect(prompt).toContain('even if also selected');
        expect(prompt).toContain('only two titles with citation tags');
    });

    it('offers a research table only Find papers and the literature review among the built-ins', () => {
        expect(BUILTIN_ACTIONS.filter(a => a.targets.includes('table')).map(a => a.id).sort()).toEqual([
            'builtin-collection-literature-review',
            'builtin-find-papers',
        ]);
    });

    it('offers a single paper the paper actions and Find related papers, and a review or comparison only for several', () => {
        const forPapers = BUILTIN_ACTIONS.filter(a => a.targets.includes('items') || a.targets.includes('attachment'));
        expect(forPapers.filter(a => !a.multipleItems).map(a => a.id).sort()).toEqual([
            'builtin-color-code',
            'builtin-find-similar',
            'builtin-fix-metadata-recent',
            'builtin-skim-paper',
            'builtin-summarize',
            'builtin-tag-items',
        ]);
        expect(forPapers.filter(a => a.multipleItems).map(a => a.id).sort()).toEqual([
            'builtin-collection-literature-review',
            'builtin-research-table',
        ]);
    });

    it('names each home button with words from its full title', () => {
        for (const action of BUILTIN_ACTIONS.filter(a => a.shortTitle)) {
            expect(action.title.toLowerCase(), action.id).toContain(action.shortTitle!.toLowerCase());
        }
    });

    it('folds /annotate into /color-code, shown as Annotate on the home screen', () => {
        expect(byId('builtin-annotate')).toBeUndefined();
        expect(ARCHIVED_ACTIONS.some(a => a.id === 'builtin-annotate')).toBe(true);
        expect(byId('builtin-color-code')?.shortTitle).toBe('Annotate');
    });

    it('folds /discover and /find-gaps into /find-papers', () => {
        for (const id of ['builtin-whats-new', 'builtin-collection-gaps']) {
            expect(byId(id), id).toBeUndefined();
            expect(ARCHIVED_ACTIONS.some(a => a.id === id), id).toBe(true);
        }
    });

    it('maps each retired command to an archived action and the built-in that took it over', () => {
        for (const [command, id] of Object.entries(RETIRED_COMMANDS)) {
            expect(ARCHIVED_ACTIONS.some(a => a.name === command), command).toBe(true);
            expect(byId(id), command).toBeDefined();
        }
    });

    it('marks only the external-search actions as needing Plus Tools', () => {
        // Compare papers runs without them: its prompt compares in the reply.
        expect(BUILTIN_ACTIONS.filter(a => a.requiresPlusTools).map(a => a.id))
            .toEqual(['builtin-find-similar', 'builtin-find-papers']);
    });

    it('keeps every built-in hint short enough to show after its /command in the sidebar', () => {
        for (const action of BUILTIN_ACTIONS) {
            expect((action.argumentHint ?? '').length, action.id).toBeLessThanOrEqual(30);
        }
    });

});
