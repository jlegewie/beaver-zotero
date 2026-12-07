import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prefs = vi.hoisted(() => ({ preferredLanguage: '' as unknown }));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => (prefs as Record<string, unknown>)[key],
}));

import {
    getPreferredLanguage,
    isNonEnglishZoteroLocale,
    languageDisplayName,
    nativeLanguageName,
    resolvePreferredLanguage,
} from '../../../src/utils/preferredLanguage';

describe('resolvePreferredLanguage', () => {
    it('uses the chosen language when one is set', () => {
        expect(resolvePreferredLanguage('fr', 'de-DE')).toBe('fr');
    });

    it('falls back to the Zotero locale when the setting is empty', () => {
        expect(resolvePreferredLanguage('', 'de-DE')).toBe('de-DE');
        expect(resolvePreferredLanguage('   ', 'ja-JP')).toBe('ja-JP');
        expect(resolvePreferredLanguage(undefined, 'zh-CN')).toBe('zh-CN');
    });

    it('returns undefined when neither resolves', () => {
        expect(resolvePreferredLanguage('', '')).toBeUndefined();
        expect(resolvePreferredLanguage(undefined, undefined)).toBeUndefined();
        expect(resolvePreferredLanguage(null, 42)).toBeUndefined();
    });
});

describe('getPreferredLanguage', () => {
    const originalLocale = (Zotero as any).locale;
    beforeEach(() => { prefs.preferredLanguage = ''; });
    afterEach(() => { (Zotero as any).locale = originalLocale; });

    it('reads the pref first', () => {
        prefs.preferredLanguage = 'es';
        (Zotero as any).locale = 'de';
        expect(getPreferredLanguage()).toBe('es');
    });

    it('follows Zotero when the pref is empty', () => {
        (Zotero as any).locale = 'de';
        expect(getPreferredLanguage()).toBe('de');
    });

    it('is undefined when Zotero reports no locale and nothing is chosen', () => {
        (Zotero as any).locale = undefined;
        expect(getPreferredLanguage()).toBeUndefined();
    });
});

describe('isNonEnglishZoteroLocale', () => {
    const originalLocale = (Zotero as any).locale;
    afterEach(() => { (Zotero as any).locale = originalLocale; });

    it.each([['de', true], ['zh-CN', true], ['en-US', false], ['en', false], ['en-GB', false], [undefined, false]])(
        'reads %s as non-English: %s',
        (locale, expected) => {
            (Zotero as any).locale = locale;
            expect(isNonEnglishZoteroLocale()).toBe(expected);
        },
    );
});

describe('languageDisplayName', () => {
    it('names listed languages in English, language first', () => {
        expect(languageDisplayName('de')).toBe('German');
        expect(languageDisplayName('pt-BR')).toBe('Portuguese (Brazil)');
        expect(languageDisplayName('en-US')).toBe('English (US)');
        expect(languageDisplayName('en-GB')).toBe('English (UK)');
        expect(languageDisplayName('zh-CN')).toBe('Chinese (Simplified)');
        expect(languageDisplayName('zh-TW')).toBe('Chinese (Traditional)');
    });

    it('names a regional locale by its closest listed form', () => {
        expect(languageDisplayName('ja-JP')).toBe('Japanese');
        expect(languageDisplayName('sr-Latn-RS')).toBe('Serbian (Latin)');
    });

    it('falls back to Intl for unlisted languages, and to the tag itself', () => {
        expect(languageDisplayName('en-AU')).toBe('English (Australia)');
        expect(languageDisplayName('not a tag')).toBe('not a tag');
    });
});

describe('nativeLanguageName', () => {
    it('names a language in itself, capitalized for a label', () => {
        expect(nativeLanguageName('de')).toBe('Deutsch');
        expect(nativeLanguageName('es')).toBe('Español');
        expect(nativeLanguageName('fr-FR')).toBe('Français');
        expect(nativeLanguageName('ja-JP')).toBe('日本語');
    });

    it('names Chinese by its script', () => {
        expect(nativeLanguageName('zh-CN')).toBe('简体中文');
        expect(nativeLanguageName('zh-TW')).toBe('繁體中文');
    });
});
