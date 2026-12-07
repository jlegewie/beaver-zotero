import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';

const staged = vi.hoisted(() => [] as unknown[]);
// What staging returns: false when every bound item was turned away.
const staging = vi.hoisted(() => ({ succeeds: true }));
vi.mock('../../../react/atoms/actions', async () => {
    const { atom } = await import('jotai');
    return {
        stageActionPillAtom: atom(null, (_get, _set, payload: unknown) => {
            staged.push(payload);
            return staging.succeeds;
        }),
    };
});
const selectedModels = vi.hoisted(() => [] as unknown[]);
const modelAtoms = vi.hoisted(() => ({} as Record<string, unknown>));
vi.mock('../../../react/atoms/models', async () => {
    const { atom } = await import('jotai');
    const beaverDefaultModelAtom = atom({ id: 'beaver-default', allow_app_key: true });
    // The selected model; Beaver's when its id is `beaver-default`.
    const selectedModelAtom = atom<{ id: string } | null>({ id: 'beaver-default' });
    modelAtoms.selectedModelAtom = selectedModelAtom;
    return {
        beaverDefaultModelAtom,
        selectedModelAtom,
        isUsingBeaverCreditsAtom: atom((get) => get(selectedModelAtom)?.id === 'beaver-default'),
        updateSelectedModelAtom: atom(null, (_get, set, model: { id: string }) => {
            selectedModels.push(model);
            set(selectedModelAtom, model);
        }),
        selectBeaverModelAtom: atom(null, (get, set) => {
            selectedModels.push({ ...get(beaverDefaultModelAtom), access_mode: 'app_key' });
            set(selectedModelAtom, { id: 'beaver-default' });
            return true;
        }),
    };
});
const prefs = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs.get(key),
    setPref: (key: string, value: unknown) => prefs.set(key, value),
}));
vi.mock('../../../react/utils/sourceUtils', () => ({ getDisplayNameFromItem: () => '' }));
vi.mock('../../../src/utils/libraryIdentity', () => ({ resolveLibraryRef: () => 1 }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { endFeatureTaskSetupAtom, leaveFeatureTaskAtom, startFeatureTaskAtom } from '../../../react/atoms/featureCredits';
import {
    activeFeatureTaskAtom,
    featureTaskSwitchedModelAtom,
    keepFeatureTaskModelAtom,
    watchFeatureCreditGrants,
} from '../../../react/atoms/featureCreditRuns';
import {
    automaticMessageCollectionsAtom,
    automaticMessageItemKeysAtom,
    composerResetTokenAtom,
    currentMessageCollectionsAtom,
    currentMessageContentAtom,
    currentMessageItemsAtom,
    currentMessagePillsAtom,
    currentMessageViewsAtom,
    pendingPillInsertsAtom,
    readerActionContextAtom,
    stagedCommandAttachmentsAtom,
} from '../../../react/atoms/messageComposition';
import { messageAttachmentKey } from '@beaver/agent-core/types/attachments/apiTypes';

const pill = (actionId: string) => ({ actionId, commandName: actionId.replace(/^builtin-/, ''), title: actionId });

describe('startFeatureTaskAtom', () => {
    beforeEach(() => {
        staged.length = 0;
        selectedModels.length = 0;
        staging.succeeds = true;
    });

    it('stages the task action and opens its setup card', () => {
        const store = createStore();
        expect(store.set(startFeatureTaskAtom, { key: 'organize' })).toBe(true);
        expect(store.get(activeFeatureTaskAtom)).toBe('organize');
        expect(staged).toEqual([{ actionId: 'builtin-tidy-up', targetWindow: undefined, argumentText: undefined }]);
    });

    it('replaces every other /command in the chat input, so the message runs the task alone', () => {
        const store = createStore();
        store.set(currentMessagePillsAtom, [pill('builtin-annotate'), pill('builtin-summarize'), pill('builtin-annotate')]);
        store.set(startFeatureTaskAtom, { key: 'organize' });
        expect(staged).toEqual([expect.objectContaining({
            actionId: 'builtin-tidy-up',
            replaceActionIds: ['builtin-annotate', 'builtin-summarize'],
        })]);
    });

    it('attaches the collection the task should work on, once', () => {
        const store = createStore();
        const collection = { library_id: 1, zotero_key: 'COLL0001', name: 'School choice', parent_key: null };
        store.set(startFeatureTaskAtom, { key: 'research_table', collection });
        store.set(startFeatureTaskAtom, { key: 'research_table', collection });
        expect(store.get(currentMessageCollectionsAtom)).toEqual([collection]);
    });

    it('keeps its own /command, and only sets its text when an example is picked', () => {
        const store = createStore();
        store.set(currentMessagePillsAtom, [pill('builtin-tidy-up')]);
        store.set(startFeatureTaskAtom, { key: 'organize' });
        expect(staged).toEqual([]);

        store.set(startFeatureTaskAtom, { key: 'organize', argumentText: 'tag my untagged papers' });
        expect(staged).toEqual([{ actionId: 'builtin-tidy-up', targetWindow: undefined, argumentText: 'tag my untagged papers' }]);
    });

    it("has a picked example's topic placeholder selected, so typing replaces it", () => {
        const store = createStore();
        store.set(startFeatureTaskAtom, {
            key: 'literature_review',
            argumentText: 'Background on [your topic] for a grant proposal',
        });
        expect(staged).toEqual([expect.objectContaining({
            actionId: 'builtin-collection-literature-review',
            argumentText: 'Background on [your topic] for a grant proposal',
            selectText: '[your topic]',
        })]);
    });

    it('stages a home button\'s action on what the button binds, in place of every other /command', () => {
        const store = createStore();
        const paper = { key: 'PAPER001', libraryID: 1, id: 7 } as unknown as Zotero.Item;
        const binding = { targetType: 'items' as const, items: [paper], selectionCap: { kept: 1, total: 2 } };
        store.set(startFeatureTaskAtom, { key: 'research_table', binding });
        expect(store.get(activeFeatureTaskAtom)).toBe('research_table');
        expect(staged).toEqual([{
            actionId: 'builtin-research-table',
            targetType: 'items',
            contextOverride: { items: [paper], collections: [] },
            targetWindow: undefined,
            replaceStaged: true,
            selectionCap: { kept: 1, total: 2 },
        }]);
    });

    it('stages a home button\'s action again when its /command is already in the chat input', () => {
        const store = createStore();
        store.set(currentMessagePillsAtom, [pill('builtin-find-papers')]);
        store.set(startFeatureTaskAtom, { key: 'start_project', binding: { targetType: 'global' } });
        expect(staged).toEqual([expect.objectContaining({ actionId: 'builtin-find-papers', targetType: 'global', replaceStaged: true })]);
        expect(store.get(activeFeatureTaskAtom)).toBe('start_project');
    });

    it('opens no setup when nothing could be staged, and puts the model back', () => {
        const store = createStore();
        store.set(modelAtoms.selectedModelAtom as never, { id: 'gpt-own-key' } as never);
        staging.succeeds = false;
        expect(store.set(startFeatureTaskAtom, { key: 'research_table', binding: { targetType: 'items', items: [] } })).toBe(false);
        expect(store.get(activeFeatureTaskAtom)).toBeNull();
        expect(store.get(modelAtoms.selectedModelAtom as never)).toEqual({ id: 'gpt-own-key' });
    });

    it('does nothing for a task this client does not know', () => {
        const store = createStore();
        expect(store.set(startFeatureTaskAtom, { key: 'unknown' })).toBe(false);
        expect(staged).toEqual([]);
        expect(store.get(activeFeatureTaskAtom)).toBeNull();
    });

    it('switches to the Beaver model when a task starts, not when an example is picked', () => {
        const store = createStore();
        store.set(startFeatureTaskAtom, { key: 'annotate' });
        expect(selectedModels).toEqual([{ id: 'beaver-default', allow_app_key: true, access_mode: 'app_key' }]);
        store.set(startFeatureTaskAtom, { key: 'annotate', argumentText: 'Highlight key passages' });
        expect(selectedModels).toHaveLength(1);
    });

    describe('the model a task switches away from', () => {
        const ownKey = { id: 'gpt-own-key' };
        const withOwnKey = () => {
            const store = createStore();
            store.set(modelAtoms.selectedModelAtom as never, ownKey as never);
            return store;
        };
        const selected = (store: ReturnType<typeof createStore>) => store.get(modelAtoms.selectedModelAtom as never);

        it('comes back when the user leaves the setup without sending', () => {
            const store = withOwnKey();
            store.set(startFeatureTaskAtom, { key: 'organize' });
            expect(selected(store)).toEqual({ id: 'beaver-default' });
            expect(store.get(featureTaskSwitchedModelAtom)).toBe(true);
            store.set(leaveFeatureTaskAtom);
            expect(selected(store)).toEqual(ownKey);
            expect(store.get(featureTaskSwitchedModelAtom)).toBe(false);
        });

        it('comes back from a second task started in the same chat input', () => {
            const store = withOwnKey();
            store.set(startFeatureTaskAtom, { key: 'organize' });
            store.set(startFeatureTaskAtom, { key: 'research_table' });
            store.set(endFeatureTaskSetupAtom);
            expect(selected(store)).toEqual(ownKey);
        });

        it('comes back when another chat replaces the unsent setup, and stays once it was sent', () => {
            const left = withOwnKey();
            const unwatch = watchFeatureCreditGrants(left);
            left.set(startFeatureTaskAtom, { key: 'organize' });
            // Opening another chat resets the chat input.
            left.set(composerResetTokenAtom, left.get(composerResetTokenAtom) + 1);
            expect(selected(left)).toEqual(ownKey);
            unwatch();

            const sent = withOwnKey();
            const unwatchSent = watchFeatureCreditGrants(sent);
            sent.set(startFeatureTaskAtom, { key: 'organize' });
            // Sending marks the model kept, then resets the chat input.
            sent.set(keepFeatureTaskModelAtom);
            sent.set(composerResetTokenAtom, sent.get(composerResetTokenAtom) + 1);
            sent.set(endFeatureTaskSetupAtom);
            expect(selected(sent)).toEqual({ id: 'beaver-default' });
            unwatchSent();
        });

        it('is not put back after the selection was cleared, as signing in to another account does', () => {
            const store = withOwnKey();
            const unwatch = watchFeatureCreditGrants(store);
            store.set(startFeatureTaskAtom, { key: 'organize' });
            // The account change clears the selected model, then the chat input.
            store.set(modelAtoms.selectedModelAtom as never, null as never);
            store.set(composerResetTokenAtom, store.get(composerResetTokenAtom) + 1);
            expect(selected(store)).toBeNull();
            unwatch();
        });

        it('never replaces a model the user picked since', () => {

            const picked = withOwnKey();
            picked.set(startFeatureTaskAtom, { key: 'organize' });
            picked.set(modelAtoms.selectedModelAtom as never, { id: 'claude-own-key' } as never);
            picked.set(leaveFeatureTaskAtom);
            expect(selected(picked)).toEqual({ id: 'claude-own-key' });
        });

        it('is not recorded for someone already on the Beaver model', () => {
            const store = createStore();
            store.set(startFeatureTaskAtom, { key: 'organize' });
            expect(store.get(featureTaskSwitchedModelAtom)).toBe(false);
            store.set(leaveFeatureTaskAtom);
            expect(selected(store)).toEqual({ id: 'beaver-default' });
        });
    });

    describe('attachments taken from the Zotero selection', () => {
        const item = (key: string) => ({ key, libraryID: 1, id: key.length }) as unknown as Zotero.Item;
        const collection = (key: string) => ({ zotero_key: key, library_id: 1, name: key, parent_key: null });

        const withSelection = () => {
            const store = createStore();
            const selected = item('SELECTED');
            const added = item('ADDED');
            store.set(currentMessageItemsAtom, [selected, added]);
            store.set(automaticMessageItemKeysAtom, new Set(['1-SELECTED']));
            const automatic = [collection('BROWSED')];
            store.set(currentMessageCollectionsAtom, [...automatic, collection('PICKED')]);
            store.set(automaticMessageCollectionsAtom, automatic);
            return store;
        };

        it('are removed when a task that finds its papers starts; those the user added stay', () => {
            for (const key of ['research_table', 'literature_review', 'organize']) {
                const store = withSelection();
                store.set(startFeatureTaskAtom, { key });
                expect(store.get(currentMessageItemsAtom).map((i) => i.key)).toEqual(['ADDED']);
                expect(store.get(currentMessageCollectionsAtom).map((c) => c.zotero_key)).toEqual(['PICKED']);
                expect(store.get(automaticMessageCollectionsAtom)).toEqual([]);
            }
        });

        it('stay when a home button starts the task: its binding decides what is attached', () => {
            const store = withSelection();
            store.set(startFeatureTaskAtom, { key: 'research_table', binding: {} });
            expect(store.get(currentMessageItemsAtom).map((i) => i.key)).toEqual(['SELECTED', 'ADDED']);
            expect(store.get(automaticMessageCollectionsAtom)).toHaveLength(1);
        });

        it('stay for annotating, where a selected paper is the input', () => {
            const store = withSelection();
            store.set(startFeatureTaskAtom, { key: 'annotate' });
            expect(store.get(currentMessageItemsAtom).map((i) => i.key)).toEqual(['SELECTED', 'ADDED']);
            expect(store.get(currentMessageCollectionsAtom)).toHaveLength(2);
        });
    });
});

describe('leaveFeatureTaskAtom', () => {
    const colorCode = pill('builtin-color-code');

    function storeWith(content: string, pills: ReturnType<typeof pill>[]) {
        const store = createStore();
        store.set(activeFeatureTaskAtom, 'annotate');
        store.set(currentMessageContentAtom, content);
        store.set(currentMessagePillsAtom, pills);
        return store;
    }

    it("removes the task's /command when nothing else was typed", () => {
        const store = storeWith('/color-code ', [colorCode]);
        store.set(leaveFeatureTaskAtom);
        expect(store.get(activeFeatureTaskAtom)).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(store.get(currentMessagePillsAtom)).toEqual([]);
    });

    it('leaves the attachments\' reader context and files being attached alone', () => {
        const store = storeWith('/color-code ', [colorCode]);
        const context = { item: { id: 1 } as Zotero.Item, selection: null };
        store.set(readerActionContextAtom, context);
        const token = store.get(composerResetTokenAtom);
        store.set(leaveFeatureTaskAtom);
        expect(store.get(currentMessagePillsAtom)).toEqual([]);
        expect(store.get(readerActionContextAtom)).toBe(context);
        expect(store.get(composerResetTokenAtom)).toBe(token);
    });

    it('takes back what the /command attached, and keeps what the user attached', () => {
        const store = storeWith('/color-code ', [colorCode]);
        const unfiled = { type: 'special_collection' as const, special_collection: 'unfiled', library_id: 1, library_ref: 'u', name: 'Unfiled Items' };
        const search = { type: 'saved_search' as const, zotero_key: 'SEARCH01', library_id: 1, library_ref: 'u', name: 'Mine' };
        store.set(currentMessageViewsAtom, [unfiled, search] as never);
        store.set(stagedCommandAttachmentsAtom, {
            'builtin-color-code': { items: [], collections: [], views: [messageAttachmentKey(unfiled as never)] },
        });
        store.set(leaveFeatureTaskAtom);
        expect(store.get(currentMessageViewsAtom)).toEqual([search]);
        expect(store.get(stagedCommandAttachmentsAtom)).toEqual({});
    });

    it('keeps the /command with text the user typed', () => {
        const store = storeWith('/color-code methods ', [colorCode]);
        store.set(leaveFeatureTaskAtom);
        expect(store.get(activeFeatureTaskAtom)).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe('/color-code methods ');
        expect(store.get(currentMessagePillsAtom)).toEqual([colorCode]);
    });

    it('keeps the message when it holds another /command', () => {
        const summarize = pill('builtin-summarize');
        const store = storeWith('/color-code /summarize ', [colorCode, summarize]);
        store.set(leaveFeatureTaskAtom);
        expect(store.get(currentMessagePillsAtom)).toEqual([colorCode, summarize]);
    });

    it('drops the /command while it waits to be inserted', () => {
        const store = storeWith('', []);
        const other = { descriptor: pill('builtin-summarize') };
        store.set(pendingPillInsertsAtom, [{ descriptor: colorCode }, other]);
        store.set(leaveFeatureTaskAtom);
        expect(store.get(pendingPillInsertsAtom)).toEqual([other]);
    });
});
