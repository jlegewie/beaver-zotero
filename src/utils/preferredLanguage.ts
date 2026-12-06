/**
 * The user's preferred language for replies to messages they did not type
 * (a bare /command, a built-in prompt), including notes and annotation
 * comments. Stored as a BCP 47 tag in the `preferredLanguage` pref; an empty
 * value follows Zotero's interface language.
 */
import { getPref } from './prefs';

/** Languages offered in preferences: Zotero's interface locales. */
export const PREFERRED_LANGUAGE_TAGS: readonly string[] = [
    'af', 'ar', 'bg', 'br', 'ca', 'cs', 'da', 'de', 'el', 'en-GB', 'en-US',
    'es', 'et', 'eu', 'fa', 'fi', 'fr', 'gl', 'he', 'hr', 'hu', 'id', 'is',
    'it', 'ja', 'km', 'ko', 'lt', 'mn', 'nb', 'nl', 'nn', 'pl', 'pt-BR',
    'pt-PT', 'ro', 'ru', 'sk', 'sl', 'sr', 'sr-Latn', 'sv', 'ta', 'th', 'tr',
    'uk', 'vi', 'zh-CN', 'zh-TW',
];

function nonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * The language to send: the user's choice, else the Zotero interface locale,
 * else undefined (the request then omits it).
 */
export function resolvePreferredLanguage(setting: unknown, zoteroLocale: unknown): string | undefined {
    return nonEmptyString(setting) ?? nonEmptyString(zoteroLocale);
}

/** Zotero's interface locale, or undefined when it reports none. */
export function getZoteroLocale(): string | undefined {
    return typeof Zotero !== 'undefined' ? nonEmptyString(Zotero.locale) : undefined;
}

/** The preferred language for the next request, read from the pref and Zotero. */
export function getPreferredLanguage(): string | undefined {
    return resolvePreferredLanguage(getPref('preferredLanguage'), getZoteroLocale());
}

/** True when Zotero's interface is in a language other than English. */
export function isNonEnglishZoteroLocale(): boolean {
    const locale = getZoteroLocale();
    return !!locale && !/^en(-|$)/i.test(locale);
}

type DisplayNamesCtor = new (locales: string[], options: { type: 'language' }) => { of(code: string): string | undefined };

/** Names Intl renders with a region where the script is what matters. */
const NAME_OVERRIDES: Record<string, string> = {
    'zh-CN': 'Simplified Chinese',
    'zh-TW': 'Traditional Chinese',
};

function intlLanguageName(tag: string): string | undefined {
    try {
        const DisplayNames = (Intl as unknown as { DisplayNames?: DisplayNamesCtor }).DisplayNames;
        return DisplayNames ? new DisplayNames(['en'], { type: 'language' }).of(tag) || undefined : undefined;
    } catch {
        return undefined; // malformed tag
    }
}

/**
 * English name of a language tag (e.g. 'de' → 'German'). A tag outside the
 * offered list takes the name of its closest listed form, so 'ja-JP' reads
 * 'Japanese' rather than 'Japanese (Japan)'. Falls back to the tag itself.
 */
export function languageDisplayName(tag: string): string {
    const parts = tag.split('-');
    for (let n = parts.length; n > 0; n--) {
        const prefix = parts.slice(0, n).join('-');
        const listed = PREFERRED_LANGUAGE_TAGS.find((t) => t.toLowerCase() === prefix.toLowerCase());
        if (listed) return NAME_OVERRIDES[listed] ?? intlLanguageName(listed) ?? listed;
    }
    return intlLanguageName(tag) ?? tag;
}
