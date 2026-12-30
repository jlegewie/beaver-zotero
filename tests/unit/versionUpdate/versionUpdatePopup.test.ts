/**
 * A release note as a popup message, and the visual it can carry.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';
import { floatingPopupMessagesAtom } from '../../../react/atoms/floatingPopup';
import {
    hasPopupMessagesAtom, homePageMountedAtom, isSidebarVisibleAtom, isThreadListViewAtom, panelPopupMessagesAtom,
    popupMessagesAtom, quickPromptStateAtom, visibleFloatingPopupMessagesAtom,
} from '../../../react/atoms/ui';

const mocks = vi.hoisted(() => ({ prefs: {} as Record<string, unknown> }));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => mocks.prefs[key],
    setPref: vi.fn(),
}));

beforeEach(() => {
    mocks.prefs = {};
    (globalThis as any).Zotero = { isMac: true };
});
afterEach(() => {
    delete (globalThis as any).Zotero;
});

import { versionUpdatePopupMessage } from '../../../react/utils/versionUpdatePopup';
import { getAllVersionUpdateMessageVersions, getVersionUpdateMessageConfig, type VersionUpdateMessageConfig } from '../../../react/constants/versionUpdateMessages';
import { getVersionShowcase } from '../../../react/constants/versionShowcases';

describe('when release notes show', () => {
    it.each(['panel', 'floating'])('keeps a %s note queued on Beaver screens other than home without hiding alerts', mode => {
        const store = createStore();
        store.set(isSidebarVisibleAtom, true);
        const queue = mode === 'panel' ? popupMessagesAtom : floatingPopupMessagesAtom;
        const visible = mode === 'panel' ? panelPopupMessagesAtom : visibleFloatingPopupMessagesAtom;
        const note = { id: 'release', ...versionUpdatePopupMessage(getVersionUpdateMessageConfig('0.34.0')!) };
        const warning = { id: 'warning', type: 'warning' as const };
        store.set(queue, [note]);
        expect(store.get(visible)).toEqual([]);
        expect(store.get(hasPopupMessagesAtom)).toBe(false);
        store.set(queue, [note, warning]);
        expect(store.get(visible)).toEqual([warning]);

        store.set(homePageMountedAtom, true);
        expect(store.get(visible)).toEqual([note, warning]);
        store.set(isThreadListViewAtom, true);
        expect(store.get(visible)).toEqual([warning]);
        store.set(isThreadListViewAtom, false);
        store.set(homePageMountedAtom, false);
        expect(store.get(visible)).toEqual([warning]);
        store.set(homePageMountedAtom, true);
        expect(store.get(visible)).toEqual([note, warning]);
    });

    it('shows a floating note, but not a panel note, while Beaver is closed', () => {
        const store = createStore();
        const note = { id: 'release', type: 'version_update' as const };
        store.set(floatingPopupMessagesAtom, [note]);
        store.set(popupMessagesAtom, [note]);
        const showing = () => [store.get(visibleFloatingPopupMessagesAtom).length, store.get(panelPopupMessagesAtom).length];
        expect(showing()).toEqual([1, 0]);

        // The quick prompt is a Beaver screen of its own.
        store.set(quickPromptStateAtom, { mode: 'compose' });
        expect(showing()).toEqual([0, 0]);
        store.set(quickPromptStateAtom, null);

        // Opens on sign-in, onboarding or a chat, then reaches home.
        store.set(isSidebarVisibleAtom, true);
        expect(showing()).toEqual([0, 0]);
        store.set(homePageMountedAtom, true);
        expect(showing()).toEqual([1, 1]);

        store.set(homePageMountedAtom, false);
        store.set(isSidebarVisibleAtom, false);
        expect(showing()).toEqual([1, 0]);
    });
});

describe('versionUpdatePopupMessage', () => {
    it('carries every part of the note, including its showcase, and never expires', () => {
        const config: VersionUpdateMessageConfig = {
            version: '9.9.9',
            title: 'T',
            text: 't',
            subtitle: 's',
            footer: 'f',
            learnMoreUrl: 'https://example.test',
            learnMoreLabel: 'More',
            steps: [{ title: 'Step', showcase: 'quick-prompt' }],
            showcase: 'quick-prompt',
            alsoNew: { title: 'Also', description: 'Press {{beaverWindowShortcut}}.', shortcut: 'beaver-window' },
            primaryAction: { type: 'quick-prompt', label: 'Try now' },
        };
        expect(versionUpdatePopupMessage(config)).toEqual({
            type: 'version_update',
            version: '9.9.9',
            title: 'T',
            text: 't',
            subtitle: 's',
            footer: 'f',
            learnMoreUrl: 'https://example.test',
            learnMoreLabel: 'More',
            featureList: undefined,
            steps: config.steps,
            showcase: 'quick-prompt',
            alsoNew: { title: 'Also', description: 'Press ⌘⇧J.', shortcut: 'beaver-window' },
            primaryAction: config.primaryAction,
            expire: false,
        });
    });

    it('names the quick prompt chord for this machine wherever the copy asks for it', () => {
        const config: VersionUpdateMessageConfig = {
            version: '9.9.9',
            title: 'T',
            text: 'Press {{quickPromptShortcut}} to start.',
            steps: [{ title: 'S', description: 'Also {{quickPromptShortcut}}.' }],
        };
        expect(versionUpdatePopupMessage(config).text).toBe('Press ⌘⌥J to start.');
        expect(versionUpdatePopupMessage(config).steps?.[0].description).toBe('Also ⌘⌥J.');

        (globalThis as any).Zotero = { isMac: false };
        mocks.prefs = { keyboardShortcut: 'k' };
        expect(versionUpdatePopupMessage(config).text).toBe('Press Ctrl+Alt+K to start.');
    });

    it('names the Beaver window chord for this machine wherever the copy asks for it', () => {
        const config: VersionUpdateMessageConfig = {
            version: '9.9.9',
            title: 'T',
            steps: [{ title: 'S', description: 'Press {{beaverWindowShortcut}}.' }],
        };
        expect(versionUpdatePopupMessage(config).steps?.[0].description).toBe('Press ⌘⇧J.');

        (globalThis as any).Zotero = { isMac: false };
        mocks.prefs = { keyboardShortcut: 'k' };
        expect(versionUpdatePopupMessage(config).steps?.[0].description).toBe('Press Ctrl+Shift+K.');
    });
});

describe('the 0.25 release note', () => {
    it('floats in the corner the feature lives in, with its showcase and the rest of the release beneath', () => {
        const config = getVersionUpdateMessageConfig('0.25.0');
        expect(config?.inPanel).toBe(false);
        expect(config?.showcase).toBe('quick-prompt');
        expect(config?.steps).toBeUndefined();
        expect(config?.alsoNew).toEqual(expect.objectContaining({ title: 'Redesigned Beaver window', shortcut: 'beaver-window' }));
        expect(config?.footer).toContain('/tag/v0.25.0"');
        expect(getVersionShowcase(config?.showcase)).toEqual(expect.any(Function));
        expect(getVersionShowcase(undefined)).toBeUndefined();
    });
});

it.each(getAllVersionUpdateMessageVersions())('release note %s links to its own changelog', (version) => {
    const { footer } = getVersionUpdateMessageConfig(version)!;
    if (!/changelog|announcement/i.test(footer ?? '')) return;
    // GitHub names the full version; the website groups a minor version's patches.
    const linked = footer!.match(/\/(?:releases\/tag|changelog)\/v([\w.-]+)["']/)?.[1];
    expect(linked && (version === linked || version.startsWith(`${linked}.`))).toBe(true);
});
