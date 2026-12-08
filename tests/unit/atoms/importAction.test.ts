import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';

// =============================================================================
// Module mocks — mirror sendComposedMessage.test.ts so importing actions.ts
// doesn't drag in the WS / supabase / profile chains at import time.
// =============================================================================

vi.mock('../../../react/atoms/agentRunAtoms', async () => {
    const { atom } = await import('jotai');
    return { sendWSMessageAtom: atom(null, () => {}) };
});

vi.mock('../../../react/atoms/messageComposition', async () => {
    const { atom } = await import('jotai');
    return {
        currentMessageItemsAtom: atom<unknown[]>([]),
        currentMessageCollectionsAtom: atom<unknown[]>([]),
        pendingPillInsertsAtom: atom<unknown[]>([]),
    };
});

vi.mock('../../../react/atoms/zoteroContext', async () => {
    const { atom } = await import('jotai');
    return { zoteroContextAtom: atom({}) };
});

vi.mock('../../../react/utils/popupMessageUtils', async () => {
    const { atom } = await import('jotai');
    return { addPopupMessageAtom: atom(null, () => {}) };
});

vi.mock('../../../react/atoms/itemValidation', async () => {
    const { atom } = await import('jotai');
    return {
        itemValidationResultsAtom: atom(new Map()),
        isRejectedItemValidation: vi.fn(() => false),
    };
});

vi.mock('../../../react/utils/promptVariables', () => ({
    EMPTY_VARIABLE_HINTS: {},
    resolvePromptVariables: vi.fn(),
}));

vi.mock('../../../react/utils/actionVisibility', () => ({
    computeActionGroups: vi.fn(() => []),
}));

vi.mock('../../../react/types/attachments/converters', () => ({
    toMessageAttachment: vi.fn(() => null),
}));

// The write path calls into actionStorage; capture the persisted customizations.
// `vi.hoisted` so the spy exists before the hoisted vi.mock factory runs.
const { saveActionCustomizationsMock, getActionCustomizationsMock } = vi.hoisted(() => ({
    saveActionCustomizationsMock: vi.fn(),
    getActionCustomizationsMock: vi.fn(() => ({ version: 1, overrides: {}, custom: [] })),
}));
vi.mock('../../../react/types/actionStorage', () => ({
    // Return [] so saveActionsAtom's post-write refresh doesn't clobber the
    // seeded actions before we read importActionAtom's return value.
    getMergedActions: vi.fn(() => []),
    getActionCustomizations: getActionCustomizationsMock,
    saveActionCustomizations: saveActionCustomizationsMock,
    saveActionLastUsed: vi.fn(),
    isBuiltinAction: vi.fn((id: string) => id.startsWith('builtin-')),
    isLockedBuiltinAction: vi.fn((id: string) => id === 'builtin-color-code'),
}));

vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return { searchableLibraryIdsAtom: atom<number[]>([1]) };
});

// =============================================================================
// Imports (after mocks)
// =============================================================================

import { actionsAtom, hideActionAtom, importActionAtom, reloadActionsAtom, resetActionToDefaultAtom, restoreActionAtom, saveActionsAtom } from '../../../react/atoms/actions';
import { getMergedActions } from '../../../react/types/actionStorage';
import { getActionCommand } from '@beaver/agent-ui/composer/slashCommands';
import { BUILTIN_ACTIONS } from '../../../react/types/builtinActions';
import { ARCHIVED_ACTIONS } from '../../../react/types/archivedActions';
import type { Action } from '@beaver/agent-core/types/actions';

const existing: Action = {
    id: 'custom-existing',
    title: 'Summarize',
    text: 'Summarize the items',
    name: 'summarize',
    targets: ['items'],
};

function makeStore(actions: Action[] = [existing]) {
    const store = createStore();
    store.set(actionsAtom, actions);
    return store;
}

beforeEach(() => {
    vi.clearAllMocks();
    getActionCustomizationsMock.mockReturnValue({ version: 1, overrides: {}, custom: [] });
});

describe('locked action mutation guards', () => {
    const lockedBuiltin = BUILTIN_ACTIONS.find(a => a.id === 'builtin-color-code')!;

    it('does not persist mutations or historical hidden overrides for a locked built-in', () => {
        getActionCustomizationsMock.mockReturnValue({
            version: 1,
            overrides: { [lockedBuiltin.id]: { hidden: true, title: 'Old title' } },
            custom: [],
        });
        const store = makeStore([{ ...lockedBuiltin, title: 'Mutated title' }]);

        store.set(saveActionsAtom, [{ ...lockedBuiltin, title: 'Mutated title' }]);

        const saved = saveActionCustomizationsMock.mock.calls[0][0];
        expect(saved.overrides[lockedBuiltin.id]).toBeUndefined();
    });

    it('refuses direct hide, restore, and reset mutations for a locked built-in', () => {
        const store = makeStore([lockedBuiltin]);

        store.set(hideActionAtom, lockedBuiltin.id);
        store.set(restoreActionAtom, lockedBuiltin.id);
        store.set(resetActionToDefaultAtom, lockedBuiltin.id);

        expect(saveActionCustomizationsMock).not.toHaveBeenCalled();
    });
});

describe('deleting a built-in', () => {
    it('hides an active built-in, and removes the edit that keeps a retired one', () => {
        const active = BUILTIN_ACTIONS.find(a => !a.locked)!;
        const retired = ARCHIVED_ACTIONS.find(a => !a.locked)!;
        getActionCustomizationsMock.mockReturnValue({
            version: 1,
            overrides: { [active.id]: { title: 'Mine' }, [retired.id]: { text: 'My prompt' } },
            custom: [],
        });
        const store = makeStore([active]);

        store.set(hideActionAtom, active.id);
        store.set(hideActionAtom, retired.id);

        const saved = saveActionCustomizationsMock.mock.calls.at(-1)![0];
        expect(saved.overrides[active.id]).toEqual({ title: 'Mine', hidden: true });
        expect(saved.overrides[retired.id]).toBeUndefined();
    });
});

describe('built-in-only fields on duplicated actions', () => {
    it('drops the built-in-only fields when a built-in is duplicated into a custom action', () => {
        const table = BUILTIN_ACTIONS.find(a => a.id === 'builtin-research-table')!;
        const store = makeStore([table]);

        const result = store.set(importActionAtom, { ...table, title: `${table.title} (copy)` });

        const saved = saveActionCustomizationsMock.mock.calls[0][0];
        const copy = saved.custom.find((a: Action) => a.id === result.action.id);
        for (const field of ['locked', 'shortTitle', 'requiresPlusTools'] as const) {
            expect(result.action[field], field).toBeUndefined();
            expect(copy[field], field).toBeUndefined();
        }
        // The built-in itself keeps them: they are not override fields.
        expect(saved.overrides[table.id]).toBeUndefined();
    });
});

describe('importActionAtom — conflict handling', () => {
    it('keeps a free id and a free command untouched', () => {
        const store = makeStore();
        const incoming: Action = { id: 'custom-fresh', title: 'Outline', text: 'Outline it', targets: ['global'] };
        const result = store.set(importActionAtom, incoming);
        expect(result.idReassigned).toBe(false);
        expect(result.commandRenamed).toBe(false);
        expect(result.action.id).toBe('custom-fresh');
        expect(result.command).toBe('outline');
        // A clash-free, title-derived command stays automatic (no explicit name).
        expect(result.action.name).toBeUndefined();
    });

    it('mints a new id when the incoming id collides with an existing custom action', () => {
        const store = makeStore();
        const incoming: Action = { id: 'custom-existing', title: 'Different', text: 'x', targets: ['global'] };
        const result = store.set(importActionAtom, incoming);
        expect(result.idReassigned).toBe(true);
        expect(result.action.id).not.toBe('custom-existing');
        expect(result.action.id.length).toBeGreaterThan(0);
    });

    it('mints a new id when the incoming id collides with a built-in', () => {
        const store = makeStore();
        const incoming: Action = { id: 'builtin-summarize', title: 'Mine', text: 'x', targets: ['global'] };
        const result = store.set(importActionAtom, incoming);
        expect(result.idReassigned).toBe(true);
        expect(result.action.id).not.toBe('builtin-summarize');
    });

    it('mints an id when the incoming id is empty', () => {
        const store = makeStore();
        const incoming: Action = { id: '', title: 'Mine', text: 'x', targets: ['global'] };
        const result = store.set(importActionAtom, incoming);
        expect(result.idReassigned).toBe(true);
        expect(result.action.id.length).toBeGreaterThan(0);
    });

    it('suffixes a colliding command and persists it as an explicit name', () => {
        const store = makeStore();
        // Same title → same derived command "summarize" as the existing action.
        const incoming: Action = { id: 'custom-2', title: 'Summarize', text: 'x', targets: ['global'] };
        const result = store.set(importActionAtom, incoming);
        expect(result.commandRenamed).toBe(true);
        expect(result.command).toBe('summarize-2');
        expect(result.action.name).toBe('summarize-2');
        expect(getActionCommand(result.action)).toBe('summarize-2');
    });

    it('walks the numeric suffix past multiple collisions', () => {
        const store = makeStore([
            existing,
            { id: 'c2', title: 'Summarize', text: 'x', name: 'summarize-2', targets: ['global'] },
        ]);
        const incoming: Action = { id: 'c3', title: 'Summarize', text: 'x', targets: ['global'] };
        const result = store.set(importActionAtom, incoming);
        expect(result.command).toBe('summarize-3');
    });

    it('strips runtime fields and assigns a default sortOrder', () => {
        const store = makeStore();
        const incoming: Action = {
            id: 'custom-fresh',
            title: 'Outline',
            text: 'x',
            targets: ['global'],
            lastUsed: '2024-01-01T00:00:00.000Z',
            deprecated: true,
            sortOrder: 5,
        };
        const result = store.set(importActionAtom, incoming);
        expect(result.action.lastUsed).toBeUndefined();
        expect(result.action.deprecated).toBeUndefined();
        expect(result.action.sortOrder).toBe(999);
    });

    it('never carries the built-in-only locked flag onto an imported copy', () => {
        const store = makeStore();
        const incoming: Action = { id: 'custom-fresh', title: 'Outline', text: 'x', targets: ['global'], locked: true };
        const result = store.set(importActionAtom, incoming);
        expect(result.action.locked).toBeUndefined();
        const saved = saveActionCustomizationsMock.mock.calls[0][0];
        expect('locked' in saved.custom[0]).toBe(false);
    });

    it('persists the imported action into custom customizations', () => {
        const store = makeStore();
        const incoming: Action = { id: 'custom-fresh', title: 'Outline', text: 'x', targets: ['global'] };
        store.set(importActionAtom, incoming);
        expect(saveActionCustomizationsMock).toHaveBeenCalledTimes(1);
        const saved = saveActionCustomizationsMock.mock.calls[0][0];
        expect(saved.custom.some((a: Action) => a.title === 'Outline')).toBe(true);
    });

    it('stores a cleared built-in category as null so it survives serialization', () => {
        const categorized = BUILTIN_ACTIONS.find(a => !a.locked && a.category)!;
        getActionCustomizationsMock.mockReturnValue({ version: 1, overrides: {}, custom: [] });
        const store = makeStore([categorized]);

        store.set(saveActionsAtom, [{ ...categorized, category: undefined }]);

        const saved = saveActionCustomizationsMock.mock.calls[0][0];
        // JSON.stringify drops undefined; null is what actually survives a save.
        expect(saved.overrides[categorized.id]).toEqual({ category: null });
        expect(JSON.parse(JSON.stringify(saved)).overrides[categorized.id]).toEqual({ category: null });
    });
});

describe('reloadActionsAtom', () => {
    it('picks up an action saved from another window', () => {
        // Each window's store loads the action list once; another window
        // then saves a new action to prefs.
        const preferencesStore = makeStore([existing]);
        const created: Action = { id: 'custom-new', title: 'My annotations', text: 'Highlight', targets: ['attachment'] };
        vi.mocked(getMergedActions).mockReturnValueOnce([existing, created]);

        const reloaded = preferencesStore.set(reloadActionsAtom);

        expect(reloaded.map(a => a.id)).toEqual(['custom-existing', 'custom-new']);
        expect(preferencesStore.get(actionsAtom).map(a => a.id)).toEqual(['custom-existing', 'custom-new']);
    });
});
