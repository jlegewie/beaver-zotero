import { LIBRARY_REF_PATTERN } from '../identity/libraryRef';
import { utf8Length } from '../layouts/table';

export const PREPARE_CITATION_FEATURE = 'prepare_citation_v1';
const PREFIX = ' ADDIN ZOTERO_ITEM CSL_CITATION ';
const SCHEMA = 'https://github.com/citation-style-language/schema/raw/master/csl-citation.json';
const KEY = /^[A-Z0-9]{8}$/;
const ID = /^[A-Za-z0-9]{8}$/;

interface CitationTarget {
    /** Installation recorded with the source. Never infer this from the current provider. */
    local_user_key: string;
    library_ref: string;
    zotero_key: string;
    /** Expected regular item, also required when the source is a child PDF. */
    work_key: string;
}

export interface PrepareCitationParams extends CitationTarget {
    style_id: 'http://www.zotero.org/styles/apa';
    locale: 'en-US';
    /** One explicitly confirmed page label. */
    locator?: string;
}

export interface PreparedCitation extends CitationTarget {
    item_id: number;
    uri: string;
    citation_id: string;
    field_code: string;
    plain_citation: string;
}

export interface WSPrepareCitationRequest {
    event: 'prepare_citation_request';
    request_id: string;
    account_id: string;
    params: PrepareCitationParams;
}

export type WSPrepareCitationResponse = { type: 'prepare_citation'; request_id: string } & (
    | { data: PreparedCitation }
    | { error: string; error_code: 'invalid_params' | 'access_denied' | 'citation_unavailable' }
);

const targetKeys = ['local_user_key', 'library_ref', 'zotero_key', 'work_key'];

function exactKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
    return record(value) && Object.keys(value).length === keys.length
        && keys.every(key => Object.prototype.hasOwnProperty.call(value, key));
}

function matches(value: unknown, pattern: RegExp): value is string {
    return typeof value === 'string' && pattern.test(value);
}

export function isPrepareCitationParams(value: unknown): value is PrepareCitationParams {
    const keys = [...targetKeys, 'style_id', 'locale'];
    if (value && typeof value === 'object' && 'locator' in value) {
        if (!matches(value.locator, /^[A-Za-z0-9]{1,16}$/)) return false;
        keys.push('locator');
    }
    return exactKeys(value, keys)
        && matches(value.local_user_key, ID) && matches(value.zotero_key, KEY) && matches(value.work_key, KEY)
        && matches(value.library_ref, LIBRARY_REF_PATTERN) && value.library_ref.length <= 16
        && value.style_id === 'http://www.zotero.org/styles/apa' && value.locale === 'en-US';
}

function boundedText(value: unknown, maxBytes: number): value is string {
    return typeof value === 'string' && value.length <= maxBytes && !!value.trim()
        && !/[\p{Cc}\p{Cs}]/u.test(value) && !/<[!?/]?[A-Za-z][^<>]*>/.test(value)
        && utf8Length(value) <= maxBytes;
}

function matchesUri(uri: unknown, target: CitationTarget): boolean {
    const suffix = '/items/' + target.work_key;
    if (target.library_ref !== 'u') {
        return uri === 'http://zotero.org/groups/' + target.library_ref.slice(1) + suffix;
    }
    return uri === 'http://zotero.org/users/local/' + target.local_user_key + suffix
        || (matches(uri, /^http:\/\/zotero\.org\/users\/[1-9][0-9]{0,14}\/items\/[A-Z0-9]{8}$/) && uri.endsWith(suffix));
}

// Linked fields need a bibliographic fallback, never arbitrary CSL extensions.
const textFields = [
    'type', 'title', 'title-short', 'container-title', 'volume', 'issue', 'page',
    'DOI', 'ISBN', 'ISSN', 'publisher', 'publisher-place', 'edition',
];
const nameFields = ['author', 'editor', 'translator'];
const nameParts = ['family', 'given', 'literal', 'suffix', 'non-dropping-particle', 'dropping-particle'];

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isName(value: unknown): boolean {
    return record(value) && Object.entries(value).every(([key, part]) =>
        nameParts.includes(key) && typeof part === 'string');
}

function isIssued(value: unknown): boolean {
    return record(value) && Object.entries(value).every(([key, part]) => {
        if (key !== 'date-parts') return (key === 'raw' || key === 'literal') && typeof part === 'string';
        return Array.isArray(part) && part.every(date => Array.isArray(date)
            && date.every(unit => typeof unit === 'string' || Number.isSafeInteger(unit)));
    });
}

/** Copy only CSL fields used for the embedded work, without mutating the processor's copy. */
export function citationItemData(source: Record<string, unknown>): Record<string, unknown> {
    const fields = ['id', ...textFields, ...nameFields, 'issued'];
    const data = Object.fromEntries(Object.entries(source).filter(([key]) => fields.includes(key)));
    // Zotero keeps inline formatting in titles. The fallback carries text only.
    for (const key of ['title', 'title-short', 'container-title']) {
        if (typeof data[key] === 'string') {
            data[key] = data[key].replace(/<\/?(?:i|b|sup|sub)>|<span class="nocase">|<\/span>/gi, '');
        }
    }
    return data;
}

function isCitationItemData(data: unknown, id: number): boolean {
    if (!record(data) || data.id !== id || !boundedText(data.type, 64)) return false;
    return Object.entries(data).every(([key, value]) => {
        if (key === 'id') return true;
        if (key === 'issued') return isIssued(value);
        if (nameFields.includes(key)) return Array.isArray(value) && value.every(isName);
        return textFields.includes(key) && typeof value === 'string';
    });
}

/** Accept only the single-item instruction generated by the exporter, never remote markup. */
export function isPreparedCitation(value: unknown, params: PrepareCitationParams): value is PreparedCitation {
    if (!isPrepareCitationParams(params)
        || !exactKeys(value, [...targetKeys, 'item_id', 'uri', 'citation_id', 'field_code', 'plain_citation'])
        || value.library_ref !== params.library_ref || value.local_user_key !== params.local_user_key
        || value.zotero_key !== params.zotero_key || value.work_key !== params.work_key
        || typeof value.item_id !== 'number' || !Number.isSafeInteger(value.item_id) || value.item_id <= 0
        || !matchesUri(value.uri, params) || !matches(value.citation_id, ID)
        || !boundedText(value.plain_citation, 2048) || !boundedText(value.field_code, 32768)
        || !value.field_code.startsWith(PREFIX) || !value.field_code.endsWith(' ')) return false;

    const raw = value.field_code.slice(PREFIX.length, -1);
    try {
        const field: unknown = JSON.parse(raw);
        // Round-trip the compact JSON to exclude duplicate keys and trailing instructions.
        if (!exactKeys(field, ['citationID', 'properties', 'citationItems', 'schema'])
            || field.citationID !== value.citation_id || field.schema !== SCHEMA
            || !Array.isArray(field.citationItems) || field.citationItems.length !== 1
            || JSON.stringify(field) !== raw) return false;
        const props = field.properties;
        const item: unknown = field.citationItems[0];
        const keys = ['id', 'uris', 'itemData', ...(params.locator ? ['locator', 'label'] : [])];
        if (!exactKeys(props, ['plainCitation', 'formattedCitation', 'noteIndex'])
            || props.noteIndex !== 0 || props.plainCitation !== value.plain_citation
            || !boundedText(props.formattedCitation, 2048)
            || !exactKeys(item, keys) || item.id !== value.item_id
            || !Array.isArray(item.uris) || item.uris.length !== 1 || item.uris[0] !== value.uri
            || item.locator !== params.locator || item.label !== (params.locator ? 'page' : undefined)) return false;
        return isCitationItemData(item.itemData, value.item_id);
    } catch {
        return false;
    }
}
