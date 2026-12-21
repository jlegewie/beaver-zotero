/**
 * The user's preferred language for replies to messages they did not type
 * (a bare /command, a built-in prompt), including notes and annotation
 * comments. Stored as a BCP 47 tag in the `preferredLanguage` pref; an empty
 * value follows Zotero's interface language.
 */
import { CLIENT_AUTHORED_ORIGIN_KINDS, isContinuationPrompt, type BeaverAgentPrompt } from '@beaver/agent-core/agents/types';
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

/** Zotero's interface locale, or undefined when it reports none. */
export function getZoteroLocale(): string | undefined {
    return typeof Zotero !== 'undefined' ? nonEmptyString(Zotero.locale) : undefined;
}

/**
 * The language to send: the user's choice, else the Zotero interface locale,
 * else undefined (the request then omits it).
 */
export function getPreferredLanguage(): string | undefined {
    return nonEmptyString(getPref('preferredLanguage')) ?? getZoteroLocale();
}

/**
 * Whether the user typed none of a message: it holds only built-in /command
 * tokens, or a prompt the client wrote. Matches the messages whose replies the
 * backend asks for in the action language.
 */
export function isUntypedActionPrompt(prompt: BeaverAgentPrompt): boolean {
    if (isContinuationPrompt(prompt) || prompt.continuation) return false;
    const actions = prompt.actions ?? [];
    // A custom action is the user's own writing.
    if (actions.some((action) => action.prompt && !action.action_id.startsWith('builtin-'))) return false;
    if (prompt.origin && CLIENT_AUTHORED_ORIGIN_KINDS.has(prompt.origin.kind)) return true;
    if (actions.length && typeof prompt.has_user_text === 'boolean') return !prompt.has_user_text;
    // Older prompts only carry the serialized command tokens.
    const commands = new Set(actions.map((action) => `/${action.command}`));
    return prompt.content.split(/\s+/).every((word) => !word || commands.has(word));
}

/** True when Zotero's interface is in a language other than English. */
export function isNonEnglishZoteroLocale(): boolean {
    const locale = getZoteroLocale();
    return !!locale && !/^en(-|$)/i.test(locale);
}

/** The tag the tip's "English" choice stores; the dropdown lists English by region. */
export const ENGLISH_LANGUAGE_TAG = 'en-US';

type DisplayNamesCtor = new (
    locales: string[],
    options: { type: 'language'; languageDisplay?: 'dialect' | 'standard' },
) => { of(code: string): string | undefined };

/** Shorter names, and the script rather than the region for Chinese. */
const NAME_OVERRIDES: Record<string, string> = {
    'en-GB': 'English (UK)',
    'en-US': 'English (US)',
    'zh-CN': 'Chinese (Simplified)',
    'zh-TW': 'Chinese (Traditional)',
};

/** Script tags Intl names as "简体中文" / "繁體中文" in their own language. */
const NATIVE_NAME_CODES: Record<string, string> = {
    'zh-CN': 'zh-Hans',
    'zh-TW': 'zh-Hant',
};

/**
 * Intl's name for a tag. English names put the language first
 * ('Portuguese (Brazil)', not 'Brazilian Portuguese') so the sorted list
 * keeps each language's variants together.
 */
function intlLanguageName(tag: string, displayLocale = 'en'): string | undefined {
    try {
        const DisplayNames = (Intl as unknown as { DisplayNames?: DisplayNamesCtor }).DisplayNames;
        if (!DisplayNames) return undefined;
        const languageDisplay = displayLocale === 'en' ? 'standard' : 'dialect';
        return new DisplayNames([displayLocale], { type: 'language', languageDisplay }).of(tag) || undefined;
    } catch {
        return undefined; // malformed tag
    }
}

/** The offered tag closest to `tag` ('ja-JP' → 'ja', 'sr-Latn-RS' → 'sr-Latn'), if any. */
function closestListedTag(tag: string): string | undefined {
    const parts = tag.split('-');
    for (let n = parts.length; n > 0; n--) {
        const prefix = parts.slice(0, n).join('-').toLowerCase();
        const listed = PREFERRED_LANGUAGE_TAGS.find((t) => t.toLowerCase() === prefix);
        if (listed) return listed;
    }
    return undefined;
}

/**
 * English name of a language tag ('de' → 'German', 'pt-BR' → 'Portuguese
 * (Brazil)'). A tag outside the offered list takes the name of its closest
 * listed form, so 'ja-JP' reads 'Japanese' rather than 'Japanese (Japan)'.
 * Falls back to the tag itself.
 */
export function languageDisplayName(tag: string): string {
    const listed = closestListedTag(tag);
    if (listed) return NAME_OVERRIDES[listed] ?? intlLanguageName(listed) ?? listed;
    return intlLanguageName(tag) ?? tag;
}

/**
 * A language's name in that language, capitalized for use as a label
 * ('de' → 'Deutsch', 'es' → 'Español', 'zh-CN' → '简体中文'). Falls back to
 * the English name.
 */
export function nativeLanguageName(tag: string): string {
    const listed = closestListedTag(tag) ?? tag;
    const name = intlLanguageName(NATIVE_NAME_CODES[listed] ?? listed, listed);
    if (!name) return languageDisplayName(tag);
    try {
        return name.charAt(0).toLocaleUpperCase(listed) + name.slice(1);
    } catch {
        return name;
    }
}
