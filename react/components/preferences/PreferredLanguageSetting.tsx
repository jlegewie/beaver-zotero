import React, { useMemo } from "react";
import { SectionLabel, SettingsGroup, SettingsRow } from "./components/SettingsElements";
import { usePreference } from "../../hooks/usePreference";
import { getPref, setPref } from "../../../src/utils/prefs";
import { PREFERRED_LANGUAGE_TAGS, getZoteroLocale, languageDisplayName } from "../../../src/utils/preferredLanguage";

type LanguageOption = { tag: string; name: string };

const byName = (a: LanguageOption, b: LanguageOption) => a.name.localeCompare(b.name, 'en');

let listedOptions: LanguageOption[] | undefined;

/** The offered languages, named and sorted once. */
function getListedOptions(): LanguageOption[] {
    listedOptions ??= PREFERRED_LANGUAGE_TAGS
        .map((tag) => ({ tag, name: languageDisplayName(tag) }))
        .sort(byName);
    return listedOptions;
}

/** The language for replies to actions run without a typed message. Empty follows Zotero. */
const PreferredLanguageSetting: React.FC = () => {
    const [language, setLanguage] = usePreference(() => getPref('preferredLanguage') || '');

    const zoteroLocale = getZoteroLocale();
    // A saved tag outside the list (set elsewhere) stays selectable, with its
    // tag shown so it is not mistaken for the listed language of that name.
    const options = useMemo(() => {
        const listed = getListedOptions();
        if (!language || PREFERRED_LANGUAGE_TAGS.includes(language)) return listed;
        return [...listed, { tag: language, name: `${languageDisplayName(language)} (${language})` }].sort(byName);
    }, [language]);

    const handleChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
        const next = event.target.value;
        setLanguage(next);
        if (next !== getPref('preferredLanguage')) setPref('preferredLanguage', next);
    };

    return (
        <>
            <SectionLabel>Language</SectionLabel>
            <SettingsGroup>
                <SettingsRow
                    title="Language for Actions"
                    description="This language is only used when you run an action without typing a message, including for notes or comments created by Beaver. When you type a message, Beaver follows the language you write in."
                    control={
                        <select
                            id="beaver-preferred-language"
                            value={language}
                            onChange={handleChange}
                            className="py-1 px-2 border preference-input text-sm"
                            style={{ margin: 0, maxWidth: '220px' }}
                            onClick={(e) => e.stopPropagation()}
                        >
                            <option value="">
                                {zoteroLocale ? `Same as Zotero: ${languageDisplayName(zoteroLocale)}` : 'Same as Zotero'}
                            </option>
                            {options.map(({ tag, name }) => (
                                <option key={tag} value={tag}>{name}</option>
                            ))}
                        </select>
                    }
                />
            </SettingsGroup>
        </>
    );
};

export default PreferredLanguageSetting;
