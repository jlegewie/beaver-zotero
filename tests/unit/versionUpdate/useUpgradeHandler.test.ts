// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ canSignIn: true, shown: [] as string[], actions: [] as unknown[] }));
vi.mock('../../../src/utils/prefs', () => ({ getPref: vi.fn(), setPref: vi.fn() }));
vi.mock('../../../src/services/pdfRecovery/checkWindow', () => ({ canOpenCheckWindow: () => mocks.canSignIn }));
vi.mock('../../../react/utils/featureTipPrefs', () => ({ deferFeatureTips: vi.fn() }));
vi.mock('../../../react/atoms/floatingPopup', async () => {
    const { atom } = await import('jotai');
    return { addFloatingPopupMessageAtom: atom(null, (_get, _set, note: { version: string; primaryAction?: { type: string } }) => {
        mocks.shown.push(note.version);
        mocks.actions.push(note.primaryAction?.type);
    }) };
});
vi.mock('../../../react/utils/popupMessageUtils', async () => {
    const { atom } = await import('jotai');
    return { addPopupMessageAtom: atom(null, (_get, _set, note: { version: string }) => { mocks.shown.push(note.version); }) };
});
// Sample notes: the real ones change with every release.
vi.mock('../../../react/constants/versionUpdateMessages', () => {
    const notes = [
        { version: '1.0.0', title: 'Earlier release', inPanel: true },
        { version: '1.1.0-beta.1', title: 'Beta', primaryAction: { type: 'library-settings', label: 'Connect your library' } },
        { version: '1.1.0', title: 'Release', primaryAction: { type: 'library-settings', label: 'Connect your library' } },
    ];
    return { getVersionUpdateMessageConfig: (version: string) => notes.find((note) => note.version === version) };
});

import { useUpgradeHandler } from '../../../react/hooks/useUpgradeHandler';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
    mocks.shown = [];
    mocks.actions = [];
    (Zotero as any).Beaver = { background: { claimVersionNotifications: () => ['1.0.0', '1.1.0-beta.1'] } };
});

async function runUpgrade() {
    const root = createRoot(document.createElement('div'));
    const Handler = () => { useUpgradeHandler(); return null; };
    await act(async () => root.render(React.createElement(Handler)));
    await act(async () => root.unmount());
}

it.each([
    ['1.1.0-beta.1', true, ['1.1.0-beta.1', '1.0.0']],
    // Zotero can't sign in to a library.
    ['1.1.0-beta.1', false, ['1.0.0']],
    // The update skipped the beta.
    ['1.1.0', true, ['1.0.0']],
])('shows the beta note only to betas that have library access (%s, %s)', async (version, canSignIn, shown) => {
    mocks.canSignIn = canSignIn;
    (Zotero as any).Beaver.pluginVersion = version;
    await runUpgrade();
    expect(mocks.shown).toEqual(shown);
});

it.each([
    [true, 'library-settings'],
    // No button means the card's default, Open Beaver.
    [false, undefined],
])('shows a release note without its library button where Zotero has no library access (%s)', async (canSignIn, action) => {
    mocks.canSignIn = canSignIn;
    (Zotero as any).Beaver = { pluginVersion: '1.1.0', background: { claimVersionNotifications: () => ['1.1.0'] } };
    await runUpgrade();
    expect(mocks.shown).toEqual(['1.1.0']);
    expect(mocks.actions).toEqual([action]);
});
