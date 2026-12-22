// @vitest-environment jsdom

/**
 * The language setting's dropdown: the default names Zotero's language, the
 * listed languages read language first, and a saved tag outside the list
 * stays selectable under a name that shows its tag.
 */
import React, { act, useState } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    saved: '',
    setPref: vi.fn(),
}));
vi.mock('../../../../src/utils/prefs', () => ({ getPref: vi.fn(() => mocks.saved), setPref: mocks.setPref }));
vi.mock('../../../../react/hooks/usePreference', () => ({
    usePreference: <T,>(read: () => T) => useState(read),
}));

import PreferredLanguageSetting from '../../../../react/components/preferences/PreferredLanguageSetting';

let root: Root | null = null;
let container: HTMLDivElement;
const originalLocale = (globalThis as any).Zotero.locale;

function mount(locale: string, saved = '') {
    (globalThis as any).Zotero.locale = locale;
    mocks.saved = saved;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => { root!.render(React.createElement(PreferredLanguageSetting)); });
}

const select = () => container.querySelector('select') as HTMLSelectElement;
const optionLabels = () => [...select().options].map((o) => o.textContent);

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

describe('PreferredLanguageSetting', () => {
    it('names the default after Zotero and keeps each language\'s variants together', () => {
        mount('de');
        const labels = optionLabels();
        expect(labels[0]).toBe('Same as Zotero: German');
        const english = labels.indexOf('English (UK)');
        expect(labels[english + 1]).toBe('English (US)');
        const chinese = labels.indexOf('Chinese (Simplified)');
        expect(labels[chinese + 1]).toBe('Chinese (Traditional)');
        expect(select().value).toBe('');
    });

    it('names a regional Zotero language without nested parentheses', () => {
        mount('en-US');
        expect(optionLabels()[0]).toBe('Same as Zotero: English (US)');
    });

    it('shows a saved tag outside the list with its tag', () => {
        mount('de', 'ja-JP');
        expect(optionLabels()).toContain('Japanese (ja-JP)');
        expect(optionLabels()).toContain('Japanese');
        expect(select().value).toBe('ja-JP');
    });

    it('stores the chosen tag', () => {
        mount('de');
        act(() => {
            select().value = 'en-US';
            select().dispatchEvent(new Event('change', { bubbles: true }));
        });
        expect(mocks.setPref).toHaveBeenCalledWith('preferredLanguage', 'en-US');
    });
});
