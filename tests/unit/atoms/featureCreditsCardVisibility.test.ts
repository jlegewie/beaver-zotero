import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';

const prefs = vi.hoisted(() => new Map<string, unknown>());
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs.get(key),
    setPref: (key: string, value: unknown) => prefs.set(key, value),
}));
vi.mock('../../../react/atoms/profile', async (importOriginal) => {
    const { atom } = await import('jotai');
    const original = await importOriginal<object>();
    return {
        ...original,
        profileWithPlanAtom: atom<unknown>(null),
        isDeviceAuthorizedAtom: atom(true),
        allLibrariesExcludedAtom: atom(false),
    };
});
vi.mock('../../../react/utils/sourceUtils', () => ({ getDisplayNameFromItem: () => '' }));
vi.mock('../../../src/utils/libraryIdentity', () => ({ resolveLibraryRef: () => 1 }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import {
    featureCreditsCardDismissedAtom,
    featureCreditRewardsAtom,
    featureCreditsCardVisibleAtom,
    featureTaskUnavailableAtom,
} from '../../../react/atoms/featureCredits';
import { accountGenerationAtom, profileWithPlanAtom } from '../../../react/atoms/profile';
import { activeRunAtom } from '@beaver/agent-core/run-state/atoms';
import {
    dismissEarnedFeatureCreditAtom,
    earnedFeatureCreditsAtom,
    recordFeatureCreditGrantAtom,
    watchFeatureCreditGrants,
} from '../../../react/atoms/featureCreditRuns';
import { preferencesRevisionAtom } from '../../../react/atoms/preferences';
import { libraryItemCountAtom } from '../../../react/atoms/zoteroContext';
import { getFeatureCreditTask } from '../../../react/constants/featureCreditTasks';

const DONE = '2026-11-01T00:00:00Z';

const profile = (tasks: { key: string; done?: boolean }[] | null, firstRunDone = false) => ({
    has_authorized_free_access: true,
    first_run_completed_at: firstRunDone ? DONE : null,
    feature_credits: tasks === null ? null : {
        tasks: tasks.map(({ key, done }) => ({ key, credits: 5, completed_at: done ? DONE : null, source: null })),
    },
});

describe('featureCreditsCardVisibleAtom', () => {
    beforeEach(() => prefs.clear());

    it('shows while a task is open, in first run and after it', () => {
        for (const firstRunDone of [false, true]) {
            const store = createStore();
            store.set(profileWithPlanAtom as never, profile([{ key: 'organize' }], firstRunDone));
            expect(store.get(featureCreditsCardVisibleAtom)).toBe(true);
        }
    });

    it('hides for an account that cannot earn credits or has earned every task', () => {
        const store = createStore();
        store.set(profileWithPlanAtom as never, profile(null));
        expect(store.get(featureCreditsCardVisibleAtom)).toBe(false);
        store.set(profileWithPlanAtom as never, profile([{ key: 'organize', done: true }]));
        expect(store.get(featureCreditsCardVisibleAtom)).toBe(false);
    });

    it('ignores tasks this client does not know', () => {
        const store = createStore();
        store.set(profileWithPlanAtom as never, profile([{ key: 'future_task' }]));
        expect(store.get(featureCreditsCardVisibleAtom)).toBe(false);
    });

    it('hides at once when dismissed in a first run, before the server records its end', () => {
        const store = createStore();
        store.set(profileWithPlanAtom as never, { ...profile([{ key: 'organize' }]), user_id: 'user-1' });
        expect(store.get(featureCreditsCardVisibleAtom)).toBe(true);
        store.set(featureCreditsCardDismissedAtom, true);
        expect(store.get(featureCreditsCardVisibleAtom)).toBe(false);
        // Another account signing in on this device still gets its first run.
        store.set(profileWithPlanAtom as never, { ...profile([{ key: 'organize' }]), user_id: 'user-2' });
        expect(store.get(featureCreditsCardVisibleAtom)).toBe(true);
    });

    it('follows the shared preference once first run is over, whichever window dismissed it', () => {
        const dismissing = createStore();
        const other = createStore();
        for (const store of [dismissing, other]) {
            store.set(profileWithPlanAtom as never, { ...profile([{ key: 'organize' }], true), user_id: 'user-1' });
        }
        dismissing.set(featureCreditsCardDismissedAtom, true);
        // Plan & Usage in the other window shows them again.
        other.set(featureCreditsCardDismissedAtom, false);
        dismissing.set(preferencesRevisionAtom, 1);
        expect(dismissing.get(featureCreditsCardVisibleAtom)).toBe(true);
    });

    it('hides once dismissed, except as the first screen of a first run', () => {
        const store = createStore();
        store.set(featureCreditsCardDismissedAtom, true);
        store.set(profileWithPlanAtom as never, profile([{ key: 'organize' }]));
        expect(store.get(featureCreditsCardVisibleAtom)).toBe(true);
        store.set(profileWithPlanAtom as never, profile([{ key: 'organize' }], true));
        expect(store.get(featureCreditsCardVisibleAtom)).toBe(false);
    });
});

describe('featureCreditRewardsAtom', () => {
    beforeEach(() => prefs.clear());

    const rewards = (store: ReturnType<typeof createStore>) =>
        Object.fromEntries([...store.get(featureCreditRewardsAtom)].map(([actionId, reward]) =>
            [actionId, `${reward.definition.key}${reward.locked ? ' (locked)' : ''}`]));

    it('marks the action of each open task, keyed by the action the home button runs', () => {
        const store = createStore();
        store.set(profileWithPlanAtom as never, profile([
            { key: 'start_project' },
            { key: 'organize', done: true },
            { key: 'annotate' },
            { key: 'future_task' },
        ], true));
        expect(rewards(store)).toEqual({
            'builtin-find-papers': 'start_project',
            'builtin-color-code': 'annotate',
        });
    });

    it('marks tasks that wait for a bigger library as locked', () => {
        const store = createStore();
        store.set(libraryItemCountAtom, 3);
        store.set(profileWithPlanAtom as never, profile([{ key: 'start_project' }, { key: 'annotate' }], true));
        expect(rewards(store)).toEqual({
            'builtin-find-papers': 'start_project',
            'builtin-color-code': 'annotate (locked)',
        });
    });

    it('drops a task as soon as its grant is acknowledged, before the profile says it is done', () => {
        (Zotero as any).Beaver = { account: { refresh: async () => {} } };
        const store = createStore();
        store.set(activeRunAtom, { id: 'r1', status: 'in_progress' } as never);
        const stop = watchFeatureCreditGrants(store);
        store.set(profileWithPlanAtom as never, profile([{ key: 'start_project' }, { key: 'annotate' }], true));
        store.set(recordFeatureCreditGrantAtom, { runId: 'r1', key: 'start_project', credits: 5 });
        expect(rewards(store)).toEqual({ 'builtin-color-code': 'annotate' });
        // Still earned once the run ended and its reward card was closed.
        store.set(activeRunAtom, { id: 'r1', status: 'completed' } as never);
        expect(store.get(earnedFeatureCreditsAtom).has('r1')).toBe(true);
        store.set(dismissEarnedFeatureCreditAtom, 'r1');
        expect(rewards(store)).toEqual({ 'builtin-color-code': 'annotate' });
        // Another account starts from its own profile.
        store.set(accountGenerationAtom, 2);
        expect(rewards(store)).toEqual({ 'builtin-find-papers': 'start_project', 'builtin-color-code': 'annotate' });
        stop();
        delete (Zotero as any).Beaver;
    });

    it('marks nothing once the tasks are dismissed, except in a first run', () => {
        prefs.set('featureCreditsCardDismissed', true);
        const store = createStore();
        store.set(profileWithPlanAtom as never, profile([{ key: 'organize' }], true));
        expect(rewards(store)).toEqual({});
        store.set(profileWithPlanAtom as never, profile([{ key: 'organize' }]));
        store.set(preferencesRevisionAtom, 1);
        expect(rewards(store)).toEqual({ 'builtin-tidy-up': 'organize' });
    });
});

describe('featureTaskUnavailableAtom', () => {
    const reasons = (count: number | null) => {
        const store = createStore();
        store.set(libraryItemCountAtom, count);
        const isUnavailable = store.get(featureTaskUnavailableAtom);
        return Object.fromEntries(
            ['annotate', 'start_project', 'research_table', 'literature_review', 'organize']
                .map((key) => [key, isUnavailable(getFeatureCreditTask(key)!)]),
        );
    };

    it('holds the tasks that work on papers in the library in a small library', () => {
        expect(reasons(3)).toEqual({
            annotate: true,
            start_project: false,
            research_table: true,
            literature_review: false,
            organize: true,
        });
    });

    it('lets every task start in a library of a useful size, or before it is counted', () => {
        for (const count of [10, null]) {
            expect(Object.values(reasons(count)).every((unavailable) => !unavailable)).toBe(true);
        }
    });
});
