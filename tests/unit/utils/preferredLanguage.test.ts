import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const prefs = vi.hoisted(() => ({ preferredLanguage: '' as unknown }));
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => (prefs as Record<string, unknown>)[key],
}));

import {
    getPreferredLanguage,
    isNonEnglishZoteroLocale,
    isUntypedActionPrompt,
    languageDisplayName,
    nativeLanguageName,
} from '../../../src/utils/preferredLanguage';

describe('getPreferredLanguage', () => {
    const originalLocale = (Zotero as any).locale;
    beforeEach(() => { prefs.preferredLanguage = ''; });
    afterEach(() => { (Zotero as any).locale = originalLocale; });

    it('reads the pref first', () => {
        prefs.preferredLanguage = 'es';
        (Zotero as any).locale = 'de';
        expect(getPreferredLanguage()).toBe('es');
    });

    it('follows Zotero when the pref is empty or blank', () => {
        (Zotero as any).locale = 'de';
        expect(getPreferredLanguage()).toBe('de');
        prefs.preferredLanguage = '   ';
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

describe('isUntypedActionPrompt', () => {
    const builtin = { command: 'summarize', action_id: 'builtin-summarize', prompt: 'Summarize the paper.' };
    const prompt = (content: string, extra: Record<string, unknown> = {}) =>
        ({ content, actions: [builtin], ...extra }) as any;

    it('counts a message of only built-in /command tokens', () => {
        expect(isUntypedActionPrompt(prompt('/summarize'))).toBe(true);
        expect(isUntypedActionPrompt(prompt(' /summarize \n'))).toBe(true);
    });

    it('does not count a message with words of the user\'s own', () => {
        expect(isUntypedActionPrompt(prompt('/summarize in English'))).toBe(false);
        expect(isUntypedActionPrompt({ content: 'Summarize this' } as any)).toBe(false);
    });

    it('uses the editor signal for actions after checking generated origins', () => {
        expect(isUntypedActionPrompt(prompt('/summarize /summarize', { has_user_text: true }))).toBe(false);
        expect(isUntypedActionPrompt(prompt('/summarize/summarize', { has_user_text: false }))).toBe(true);
        expect(isUntypedActionPrompt(prompt('Explain', { has_user_text: true, origin: { kind: 'reader_explain' } }))).toBe(true);
        expect(isUntypedActionPrompt({ content: 'Hello', has_user_text: false })).toBe(false);
    });

    it('counts a prompt the client wrote', () => {
        expect(isUntypedActionPrompt({ content: 'Explain this passage.', origin: { kind: 'reader_explain' } } as any)).toBe(true);
    });

    it('does not count a custom action, a resume or a continuation', () => {
        const custom = { command: 'mine', action_id: '3f2c9a1e-7b1d-4c55-9d2a-1f0e8b7c6d5a', prompt: 'Do my thing.' };
        expect(isUntypedActionPrompt({ content: '/mine', actions: [custom] } as any)).toBe(false);
        expect(isUntypedActionPrompt(prompt('/summarize', { is_resume: true }))).toBe(false);
        expect(isUntypedActionPrompt(prompt('/summarize', { continuation: { kind: 'batch' } }))).toBe(false);
    });
});
