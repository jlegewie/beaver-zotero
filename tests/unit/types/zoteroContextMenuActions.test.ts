import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getMergedActions } from '../../../src/modules/zoteroContextMenu';
import { BUILTIN_ACTIONS } from '../../../react/types/builtinActions';

const prefStore = new Map<string, unknown>();
const { Prefs } = (globalThis as any).Zotero;

describe('zoteroContextMenu action merge', () => {
    beforeEach(() => {
        prefStore.clear();
        vi.mocked(Prefs.get).mockImplementation((key: string) => prefStore.get(key));
        vi.mocked(Prefs.set).mockImplementation((key: string, value: unknown) => {
            prefStore.set(key, value);
        });
    });

    it('ignores historical overrides and hidden flags for locked built-ins', () => {
        const lockedBuiltin = BUILTIN_ACTIONS.find(action => action.locked)!;
        prefStore.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1,
            overrides: {
                [lockedBuiltin.id]: {
                    hidden: true,
                    title: 'Old customized title',
                    targets: ['note'],
                },
            },
            custom: [],
        }));

        const merged = getMergedActions().find(action => action.id === lockedBuiltin.id);
        expect(merged).toMatchObject({
            title: lockedBuiltin.title,
            targets: lockedBuiltin.targets,
            locked: true,
        });
    });

    it('shows an old prompt for a now-locked built-in as the user\'s own action, as the sidebar does', () => {
        const id = 'builtin-collection-literature-review';
        prefStore.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1, overrides: { [id]: { text: 'My own review prompt' } }, custom: [],
        }));
        const kept = getMergedActions().find(action => action.id === `custom-${id}`);
        expect(kept).toMatchObject({ text: 'My own review prompt', name: 'literature-review-custom', multipleItems: true });
    });

    it('applies a multipleItems override to an editable built-in', () => {
        prefStore.set('extensions.zotero.beaver.actions', JSON.stringify({
            version: 1, overrides: { 'builtin-summarize': { multipleItems: true } }, custom: [],
        }));
        expect(getMergedActions().find(action => action.id === 'builtin-summarize')?.multipleItems).toBe(true);
    });
});
