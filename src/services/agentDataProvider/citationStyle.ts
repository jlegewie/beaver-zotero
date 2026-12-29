import { isCitationItemField, isCitationLocale } from '@beaver/agent-core/protocol/prepareCitation';

const processorFields = new Set(['citation-number', 'citation-label', 'first-reference-note-number', 'locator', 'year-suffix']);

/** A custom citation must not read private data, including via a conditional or a macro.
 * Bibliography-only text isn't rendered. Its sort keys can still affect citation numbers. */
function usesAvailableFields(xml: string): boolean {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const select = (root: Document | Element, selector: string) => Array.from(root.querySelectorAll(selector)) as Element[];
    const citation = select(doc, 'style > citation')[0];
    if (!citation) return false;
    const macros = new Map(select(doc, 'style > macro').map(m => [m.getAttribute('name'), m]));
    const sections = new Set([citation]);
    if (citation.getAttribute('disambiguate-add-year-suffix') === 'true') {
        for (const sort of select(doc, 'bibliography > sort')) sections.add(sort);
    }
    for (const section of sections) {
        for (const node of select(section, '[variable], [is-numeric], [is-uncertain-date], [macro]')) {
            for (const attribute of ['variable', 'is-numeric', 'is-uncertain-date']) {
                const fields = node.getAttribute(attribute)?.trim().split(/\s+/);
                if (fields?.includes('citation-number') || fields?.includes('year-suffix')) {
                    for (const sort of select(doc, 'bibliography > sort')) sections.add(sort);
                }
                if (fields?.some(field => !processorFields.has(field) && !isCitationItemField(field))) return false;
            }
            const name = node.getAttribute('macro');
            if (name) {
                const macro = macros.get(name);
                if (!macro) return false;
                sections.add(macro);
            }
        }
    }
    return true;
}

function availableLocale(locale: string): boolean {
    const { locales, primaryDialects } = Zotero.Styles;
    const dialect = primaryDialects?.[locale] ?? locale;
    return isCitationLocale(locale) && !!locales && Object.prototype.hasOwnProperty.call(locales, dialect);
}

/** Check the same lookups Refresh makes. A renamed style or parent is a different style. */
export function documentCitationStyle(styleID: string, locale: string) {
    try {
        const style = Zotero.Styles.get(styleID);
        if (!style || style.styleID !== styleID) return 'style_unavailable';
        const parent = style.source ? Zotero.Styles.get(style.source) : style;
        if (!parent || parent.source || parent.styleID !== (style.source || styleID)) return 'style_unavailable';
        const styleClass = parent.class;
        if (styleClass !== 'in-text' && styleClass !== 'note') return 'style_unavailable';
        // A dependent style may override the independent style's fixed language.
        const fixed = style.locale || parent.locale;
        if ((locale && !availableLocale(locale)) || (fixed && !availableLocale(fixed))) return 'locale_unavailable';
        if (!usesAvailableFields(parent.getXML())) return 'unsupported_format';
        return { styleClass };
    } catch {
        return 'style_unavailable';
    }
}
