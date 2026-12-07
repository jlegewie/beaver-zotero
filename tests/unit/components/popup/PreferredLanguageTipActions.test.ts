// @vitest-environment jsdom

/**
 * The preferred-language tip's choices: what each stores, and that each retires the tip.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    setPref: vi.fn(),
    openPreferencesWindow: vi.fn(),
}));
vi.mock('../../../../src/utils/prefs', () => ({ getPref: vi.fn(() => ''), setPref: mocks.setPref }));
vi.mock('../../../../react/ui/openPreferencesWindow', () => ({ openPreferencesWindow: mocks.openPreferencesWindow }));
vi.mock('../../../../react/runtime/SurfaceWindowContext', () => ({ useSurfaceWindow: () => window }));

import { PreferredLanguageTipActions } from '../../../../react/components/ui/popup/featureTips/PreferredLanguageTipActions';

let root: Root | null = null;
let container: HTMLDivElement;
const dismiss = vi.fn();
const originalLocale = (globalThis as any).Zotero.locale;

function mount(locale: string) {
    (globalThis as any).Zotero.locale = locale;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root!.render(React.createElement(PreferredLanguageTipActions, { dismiss })); });
}

const buttons = () => [...container.querySelectorAll('button')];
const labels = () => buttons().map((b) => b.textContent?.trim());
function click(label: string) {
    const button = buttons().find((b) => b.textContent?.trim() === label);
    expect(button, label).toBeTruthy();
    act(() => { button!.click(); });
}

beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
});

afterEach(() => {
    act(() => { root?.unmount(); });
    root = null;
    container.remove();
    (globalThis as any).Zotero.locale = originalLocale;
});

describe('PreferredLanguageTipActions', () => {
    it('offers the interface language by its own name, then English', () => {
        mount('de');
        expect(labels()).toEqual(['Other language…', 'Deutsch', 'English']);
        act(() => { root?.unmount(); });
        container.remove();
        mount('zh-CN');
        expect(labels()).toEqual(['Other language…', '简体中文', 'English']);
    });

    it('keeps "Same as Zotero" when the interface language is chosen', () => {
        mount('de');
        click('Deutsch');
        expect(mocks.setPref).toHaveBeenCalledWith('preferredLanguage', '');
        expect(dismiss).toHaveBeenCalledTimes(1);
    });

    it('stores English when English is chosen', () => {
        mount('de');
        click('English');
        expect(mocks.setPref).toHaveBeenCalledWith('preferredLanguage', 'en-US');
        expect(dismiss).toHaveBeenCalledTimes(1);
    });

    it('opens the setting for another language without storing one', () => {
        mount('de');
        click('Other language…');
        expect(mocks.setPref).not.toHaveBeenCalled();
        expect(mocks.openPreferencesWindow).toHaveBeenCalledWith('advanced', undefined, undefined, window);
        expect(dismiss).toHaveBeenCalledTimes(1);
    });
});
