/**
 * When a feature tip is shown, and where.
 */
import { createStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ prefs: {} as Record<string, unknown> }));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => mocks.prefs[key],
    setPref: (key: string, value: unknown) => { mocks.prefs[key] = value; },
}));
vi.mock('../../../react/constants/featureTips', () => ({
    FEATURE_TIPS: {
        'chat-drafts': { id: 'chat-drafts', inPanel: true, skipsTipGap: true },
        'run-status-popup': { id: 'run-status-popup', title: 'T', text: 't', icon: () => null, inPanel: true },
        'preferred-language': { id: 'preferred-language', title: 'T', text: 't', icon: () => null, inPanel: true, skipsWelcomeGap: true },
    },
}));

import { dismissFeatureTipAtom, showFeatureTipAtom } from '../../../react/atoms/featureTips';
import { homePageMountedAtom, hasPopupMessagesAtom, panelPopupMessagesAtom, popupMessagesAtom } from '../../../react/atoms/ui';
import { floatingPopupMessagesAtom } from '../../../react/atoms/floatingPopup';
import { getVersionUpdateMessageConfig } from '../../../react/constants/versionUpdateMessages';
import { deferFeatureTips, isFeatureTipDeferred, markFeatureTipShown, readFeatureTipState, retireFeatureTip, writeFeatureTipState } from '../../../react/utils/featureTipPrefs';

let store = createStore();
const inPanel = () => store.get(panelPopupMessagesAtom).map((m) => m.id);
const floating = () => store.get(floatingPopupMessagesAtom).map((m) => m.id);

beforeEach(() => {
    store = createStore();
    mocks.prefs = { featureTips: '{}', versionUpdatePopupShownAt: '', onboardingWelcomeShownAt: '' };
    vi.useRealTimers();
});

describe('showFeatureTipAtom', () => {
    it('returns the same draft hint only after the last warning or error clears', () => {
        store.set(showFeatureTipAtom, 'chat-drafts');
        const [hint] = store.get(popupMessagesAtom);
        const seen = readFeatureTipState();
        store.set(popupMessagesAtom, [{ id: 'info', type: 'info' }, hint]);
        expect(inPanel()).toEqual(['info', hint.id]);
        store.set(popupMessagesAtom, messages => [{ id: 'warning', type: 'warning' }, ...messages]);
        expect(inPanel()).toEqual(['warning', 'info']);
        store.set(floatingPopupMessagesAtom, [{ id: 'error', type: 'error' }]);
        store.set(popupMessagesAtom, messages => messages.filter(m => m.type === 'feature_tip'));
        expect(inPanel()).toEqual([]);
        expect(store.get(hasPopupMessagesAtom)).toBe(false);
        store.set(floatingPopupMessagesAtom, []);
        expect(inPanel()).toEqual([hint.id]);
        expect(store.get(hasPopupMessagesAtom)).toBe(true);
        expect(readFeatureTipState()).toEqual(seen);
    });

    it('does not bring back a draft hint dismissed while an error is visible', () => {
        store.set(showFeatureTipAtom, 'chat-drafts');
        store.set(popupMessagesAtom, messages => [{ id: 'error', type: 'error' }, ...messages]);
        expect(inPanel()).toEqual(['error']);
        store.set(dismissFeatureTipAtom, 'chat-drafts');
        store.set(popupMessagesAtom, messages => messages.filter(m => m.id !== 'error'));
        expect(inPanel()).toEqual([]);
    });

    it('gives immediate draft feedback after a recent tip without covering it or repeating', () => {
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(true);
        expect(store.set(showFeatureTipAtom, 'chat-drafts')).toBe(false);
        store.set(dismissFeatureTipAtom, 'run-status-popup');
        expect(store.set(showFeatureTipAtom, 'chat-drafts')).toBe(true);
        expect(inPanel()).toEqual(['feature-tip:chat-drafts']);
        store.set(dismissFeatureTipAtom, 'chat-drafts');
        expect(createStore().set(showFeatureTipAtom, 'chat-drafts')).toBe(false);
    });

    it('postpones the quick prompt release tip for seven days without marking it seen', () => {
        vi.useFakeTimers();
        const now = Date.UTC(2026, 8, 9);
        vi.setSystemTime(now);
        const delays = getVersionUpdateMessageConfig('0.25.0')!.deferFeatureTips!;
        deferFeatureTips(delays, now);
        expect(readFeatureTipState().shown).toEqual({});
        expect(readFeatureTipState().lastShownAt).toBeUndefined();
        expect(isFeatureTipDeferred(readFeatureTipState(), 'other', now)).toBe(false);

        // Showing another tip must preserve the pending deferral.
        writeFeatureTipState(markFeatureTipShown(readFeatureTipState(), 'other', now));
        const until = now + 7 * 24 * 60 * 60 * 1000;
        vi.setSystemTime(until - 1);
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(false);
        expect(inPanel()).toEqual([]);
        expect(readFeatureTipState().shown['run-status-popup']).toBeUndefined();

        vi.setSystemTime(until);
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(true);
    });

    it('preserves longer deferrals and allows previews without consuming them', () => {
        const now = Date.now();
        deferFeatureTips({ 'run-status-popup': 100_000 }, now);
        deferFeatureTips({ 'run-status-popup': 1_000 }, now);
        expect(isFeatureTipDeferred(readFeatureTipState(), 'run-status-popup', now + 50_000)).toBe(true);
        expect(store.set(showFeatureTipAtom, 'run-status-popup', { force: true })).toBe(true);
        expect(readFeatureTipState().shown).toEqual({});
    });

    it('shows the tip where its definition says, once, and records it', () => {
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(true);
        expect(inPanel()).toEqual(['feature-tip:run-status-popup']);
        expect(floating()).toEqual([]);
        expect(JSON.parse(mocks.prefs.featureTips as string).shown['run-status-popup']).toEqual(expect.any(String));

        store.set(dismissFeatureTipAtom, 'run-status-popup');
        expect(inPanel()).toEqual([]);
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(false);
    });

    it('never shows a retired tip, and does not pace other tips against it', () => {
        retireFeatureTip('run-status-popup', Date.now());
        expect(readFeatureTipState().lastShownAt).toBeUndefined();
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(false);
        expect(inPanel()).toEqual([]);

        const retiredAt = readFeatureTipState().shown['run-status-popup'];
        retireFeatureTip('run-status-popup', Date.now() + 1000);
        expect(readFeatureTipState().shown['run-status-popup']).toBe(retiredAt);
    });

    it('waits while another popup is up', () => {
        store.set(homePageMountedAtom, true);
        store.set(floatingPopupMessagesAtom, [{ id: 'version', type: 'version_update' } as any]);
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(false);
        expect(mocks.prefs.featureTips).toBe('{}');
    });

    it('keeps its distance from the release notes and other tips', () => {
        mocks.prefs.versionUpdatePopupShownAt = new Date(Date.now() - 60_000).toISOString();
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(false);

        mocks.prefs.versionUpdatePopupShownAt = '';
        mocks.prefs.featureTips = JSON.stringify({ shown: { other: 'x' }, lastShownAt: new Date(Date.now() - 60_000).toISOString() });
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(false);
    });

    it('keeps its distance from the welcome card unless the tip skips that gap', () => {
        mocks.prefs.onboardingWelcomeShownAt = new Date(Date.now() - 60_000).toISOString();
        expect(store.set(showFeatureTipAtom, 'run-status-popup')).toBe(false);
        expect(store.set(showFeatureTipAtom, 'preferred-language')).toBe(true);
    });

    it('keeps a tip that skips the welcome gap away from the release notes and other tips', () => {
        mocks.prefs.versionUpdatePopupShownAt = new Date(Date.now() - 60_000).toISOString();
        expect(store.set(showFeatureTipAtom, 'preferred-language')).toBe(false);

        mocks.prefs.versionUpdatePopupShownAt = '';
        mocks.prefs.featureTips = JSON.stringify({ shown: { other: 'x' }, lastShownAt: new Date(Date.now() - 60_000).toISOString() });
        expect(store.set(showFeatureTipAtom, 'preferred-language')).toBe(false);
    });

    it('can be forced anywhere for a preview without being recorded', () => {
        mocks.prefs.featureTips = JSON.stringify({ shown: { 'run-status-popup': 'x' } });
        expect(store.set(showFeatureTipAtom, 'run-status-popup', { force: true, inPanel: false })).toBe(true);
        expect(floating()).toEqual(['feature-tip:run-status-popup']);
        expect(JSON.parse(mocks.prefs.featureTips as string).lastShownAt).toBeUndefined();
    });
});
