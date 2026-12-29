import { utf8Length } from '../layouts/table';
import { LIBRARY_REF_PATTERN } from '../identity/libraryRef';
import { citationText } from './citationText';

export const PREPARE_CITATION_FEATURE = 'prepare_citation_v1';

/** An identifier only. The provider checks the installed style, never fetches the URL. */
export function isCitationStyleId(value: unknown): value is string {
    return matches(value, /^https?:\/\/www\.zotero\.org\/styles\/(?!\.{1,2}$)[a-zA-Z0-9._-]{1,200}$/);
}

/** An empty preference lets Zotero choose the language, as it does on Refresh. */
export function isCitationLocale(value: unknown): value is string {
    return value === '' || matches(value, /^[a-z]{2,3}(-[A-Z][a-z]{3})?(-[A-Z]{2})?$/);
}

/** A long document's citations and those that one request can add. */
export const PREPARE_CITATION_LIMITS = { clusters: 1_200, items: 128, targets: 128, bytes: 640_000 } as const;

const KEY = /^[A-Z0-9]{8}$/;
const LOCAL_KEY = /^[A-Za-z0-9]{8}$/;

/** A work in the library. `zotero_key` can name its PDF, `work_key` always names the work. */
export interface LibraryWork {
    library_ref: string;
    zotero_key: string;
    work_key: string;
}
/** A work known only from the citations of the document. Zotero never looks it up. */
export interface EmbeddedWork { itemData: Record<string, unknown> }

/** What a citation says about one work, in the names Zotero's citation JSON uses. */
export interface CitationOptions {
    locator?: string;
    label?: string;
    prefix?: string;
    suffix?: string;
    'suppress-author'?: true;
}
/** `work` is an index into `works`. */
export type ClusterItem = { work: number } & CitationOptions;
export interface CitationCluster {
    items: ClusterItem[];
    /** One-based number of the note, or zero in the text. */
    note_index: number;
    /** Keep the order of the items instead of the style's. */
    unsorted?: true;
}

export interface PrepareCitationParams {
    /** Installation recorded with the sources. Never infer this from the current provider. */
    local_user_key: string;
    style_id: string;
    locale: string;
    abbreviate: boolean;
    works: (LibraryWork | EmbeddedWork)[];
    /** All citations of the document in order. A label depends on the ones before it. */
    clusters: CitationCluster[];
    /** The clusters to return, in ascending order. */
    targets: number[];
}

const labelFormats = ['b', 'i', 'sup', 'sub', 'smallCaps'] as const;
export interface LabelSegment { text: string; formats: (typeof labelFormats)[number][] }
export interface PreparedCitation {
    style_id: string;
    locale: string;
    style_class: 'in-text' | 'note';
    citations: { target: number; plain: string; rtf: string; segments: LabelSegment[] }[];
    /** Address and description of every library work, in request order. */
    works: { work: number; uri: string; itemData: Record<string, unknown> }[];
}

export interface WSPrepareCitationRequest {
    event: 'prepare_citation_request';
    request_id: string;
    account_id: string;
    params: PrepareCitationParams;
}

export type WSPrepareCitationResponse = { type: 'prepare_citation'; request_id: string } & (
    | { data: PreparedCitation }
    | { error: string; error_code: 'invalid_params' | 'access_denied' | 'work_not_found' | 'style_unavailable'
        | 'locale_unavailable' | 'unsupported_format' | 'citation_unavailable' }
);

function record(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Exactly these keys, and any of the optional ones. */
function keys(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
    return record(value) && required.every(key => Object.prototype.hasOwnProperty.call(value, key))
        && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function matches(value: unknown, pattern: RegExp): value is string {
    return typeof value === 'string' && pattern.test(value);
}

function list(value: unknown, max: number, valid: (part: unknown, index: number) => boolean, min = 1): value is unknown[] {
    return Array.isArray(value) && value.length >= min && value.length <= max && value.every(valid);
}

function index(value: unknown, end: number): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < end;
}

// Everything that a style can print about a work, and its language, which decides the case of a title.
// Never abstracts, notes, tags or members that CSL does not know.
const textFields = [
    'type', 'archive', 'archive-place', 'archive_collection', 'archive_location', 'authority', 'chapter-number',
    'collection-number', 'collection-title', 'container-title', 'container-title-short', 'dimensions', 'division', 'DOI',
    'edition', 'event', 'event-place', 'event-title', 'genre', 'ISBN', 'ISSN', 'issue', 'journalAbbreviation', 'jurisdiction',
    'language', 'medium', 'number', 'number-of-pages', 'number-of-volumes', 'original-publisher', 'original-publisher-place',
    'original-title', 'page', 'page-first', 'part-number', 'part-title', 'printing-number', 'publisher', 'publisher-place',
    'references', 'reviewed-genre', 'reviewed-title', 'scale', 'section', 'status', 'supplement-number', 'title',
    'title-short', 'URL', 'version', 'volume', 'volume-title',
];
const nameFields = [
    'author', 'chair', 'collection-editor', 'compiler', 'composer', 'container-author', 'contributor', 'curator', 'director',
    'editor', 'editor-translator', 'editorial-director', 'executive-producer', 'guest', 'host', 'illustrator', 'interviewer',
    'narrator', 'organizer', 'original-author', 'performer', 'producer', 'recipient', 'reviewed-author', 'script-writer',
    'series-creator', 'translator',
];
const dateFields = ['accessed', 'available-date', 'event-date', 'issued', 'original-date', 'submitted'];
const nameParts = ['family', 'given', 'literal', 'suffix', 'non-dropping-particle', 'dropping-particle'];

/** Bibliographic fields available to citation styles on both live and embedded works. */
export function isCitationItemField(name: string): boolean {
    return textFields.includes(name) || nameFields.includes(name) || dateFields.includes(name);
}

function isName(value: unknown): boolean {
    return keys(value, [], nameParts) && Object.keys(value).length > 0
        && Object.values(value).every(part => citationText(part, 1024));
}

function isDate(value: unknown): boolean {
    const unit = (part: unknown) => Number.isSafeInteger(part) || citationText(part, 32);
    return keys(value, [], ['date-parts', 'raw', 'literal', 'season', 'circa']) && Object.keys(value).length > 0
        && Object.entries(value).every(([key, part]) =>
            key === 'date-parts' ? list(part, 2, date => list(date, 3, unit))
                : key === 'season' ? unit(part) : key === 'circa' ? part === true || unit(part) : citationText(part, 128));
}

/** The bibliographic fields of a work, without processor IDs. */
export function isCitationItemData(value: unknown): value is Record<string, unknown> {
    return keys(value, ['type'], [...textFields, ...nameFields, ...dateFields]) && Object.entries(value).every(([key, part]) =>
        dateFields.includes(key) ? isDate(part)
            : nameFields.includes(key) ? list(part, 512, isName)
                : citationText(part, key === 'type' ? 64 : 8192));
}

const text = (value: unknown) => typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '';

/** Printed details from Zotero's Extra field, which it keeps as lines of the note. Like citeproc, read them only
 * up to the first other line. The rest of the note is the writer's own. */
function extraFields(note: unknown): [string, string][] {
    const found: [string, string][] = [];
    for (const [i, line] of text(note).replace(/\{:((?:[-_a-z]+|[A-Z]+):[^}\n]+)\}/g, '\n$1\n').split('\n').entries()) {
        const match = /^([-_a-z]+|[A-Z]+):\s*([^}]+)$/.exec(line);
        if (match) found.push([match[1], match[2].trim()]);
        else if (line.trim() && i > 0) break;
    }
    return found.filter(([, value]) => value);
}

/** The bibliographic fields of a stored work, with the simple markup that Zotero keeps in titles. */
export function citationItemData(source: Record<string, unknown>): Record<string, unknown> {
    const data: Record<string, unknown> = {};
    // Older versions of Zotero wrote the short title under its own name.
    if (text(source.shortTitle).trim()) data['title-short'] = source.shortTitle;
    for (const key of textFields) if (text(source[key]).trim()) data[key] = text(source[key]);
    for (const key of nameFields) {
        const people = Array.isArray(source[key]) ? (source[key] as unknown[]).filter(record).map(person =>
            Object.fromEntries(nameParts.filter(part => text(person[part]).trim()).map(part => [part, person[part]])),
        ).filter(person => Object.keys(person).length) : [];
        if (people.length) data[key] = people;
    }
    for (const key of dateFields) {
        const date = source[key];
        if (!record(date)) continue;
        const known = Object.fromEntries(Object.entries(date).filter(([name, part]) => isDate({ [name]: part })));
        if (Object.keys(known).length) data[key] = known;
    }
    const people: Record<string, unknown[]> = {};
    for (const [key, value] of extraFields(source.note)) {
        if (key === 'type') data.type = value;
        else if (dateFields.includes(key)) data[key] = { raw: value };
        else if (key in data) continue;
        else if (textFields.includes(key)) data[key] = value;
        else if (nameFields.includes(key)) {
            const [family, given, more] = value.split(/\s*\|\|\s*/);
            if (more === undefined) (people[key] ??= []).push(given ? { family, given } : { literal: family });
        }
    }
    Object.assign(data, people);
    return data;
}

const optionKeys = ['locator', 'label', 'prefix', 'suffix', 'suppress-author'];

/** Locator, words and author setting of one source, and nothing else. */
export function isCitationOptions(value: unknown): value is CitationOptions {
    return keys(value, [], optionKeys)
        && (!('locator' in value) || citationText(value.locator, 256))
        && (!('label' in value) || ('locator' in value && citationText(value.label, 64)))
        && (!('prefix' in value) || citationText(value.prefix, 512))
        && (!('suffix' in value) || citationText(value.suffix, 512))
        && (!('suppress-author' in value) || value['suppress-author'] === true);
}

function isClusterItem(value: unknown, works: number): boolean {
    if (!record(value)) return false;
    const { work, ...options } = value;
    return index(work, works) && isCitationOptions(options);
}

function isWork(value: unknown): boolean {
    if (record(value) && 'itemData' in value) return keys(value, ['itemData']) && isCitationItemData(value.itemData);
    return keys(value, ['library_ref', 'zotero_key', 'work_key'])
        && matches(value.zotero_key, KEY) && matches(value.work_key, KEY)
        && matches(value.library_ref, LIBRARY_REF_PATTERN) && value.library_ref.length <= 16;
}

export function isLibraryWork(work: LibraryWork | EmbeddedWork): work is LibraryWork {
    return !('itemData' in work);
}

export function isPrepareCitationParams(value: unknown): value is PrepareCitationParams {
    if (!keys(value, ['local_user_key', 'style_id', 'locale', 'abbreviate', 'works', 'clusters', 'targets'])
        || !matches(value.local_user_key, LOCAL_KEY) || !isCitationStyleId(value.style_id)
        || !isCitationLocale(value.locale) || typeof value.abbreviate !== 'boolean') return false;
    const { clusters: maxClusters, items, targets, bytes } = PREPARE_CITATION_LIMITS;
    const { works, clusters } = value;
    if (!list(works, maxClusters * 4, isWork)) return false;
    if (!list(clusters, maxClusters, cluster => keys(cluster, ['items', 'note_index'], ['unsorted'])
        && index(cluster.note_index, 100_000) && (!('unsorted' in cluster) || cluster.unsorted === true)
        && list(cluster.items, items, item => isClusterItem(item, works.length)))) return false;
    if (!list(value.targets, targets, (target, i) => index(target, clusters.length)
        && (i === 0 || target > (value.targets as number[])[i - 1]))) return false;
    // A work has one entry, whether it was found itself or through its PDF.
    const addresses = (works as (LibraryWork | EmbeddedWork)[]).filter(isLibraryWork).map(w => w.library_ref + '/' + w.work_key);
    return new Set(addresses).size === addresses.length && utf8Length(JSON.stringify(value)) <= bytes;
}

/** The canonical address of a work in the personal library of this account or in its group. */
function matchesUri(uri: unknown, work: LibraryWork, localKey: string): boolean {
    const suffix = '/items/' + work.work_key;
    if (work.library_ref !== 'u') return uri === 'http://zotero.org/groups/' + work.library_ref.slice(1) + suffix;
    return uri === 'http://zotero.org/users/local/' + localKey + suffix
        || (matches(uri, /^http:\/\/zotero\.org\/users\/[1-9][0-9]{0,14}\/items\/[A-Z0-9]{8}$/) && uri.endsWith(suffix));
}

/** Text formats a label can have. A run cannot be raised and lowered at once. */
export function isLabelFormats(value: unknown): value is LabelSegment['formats'] {
    return list(value, 4, format => labelFormats.some(name => name === format), 0)
        && new Set(value).size === value.length && !(value.includes('sup') && value.includes('sub'));
}

/** Accept a label as plain styled text only, never markup or a whole field. */
export function isCitationLabel(value: Record<string, unknown>): boolean {
    return citationText(value.plain, 16_000) && citationText(value.rtf, 32_000)
        && list(value.segments, 256, segment => keys(segment, ['text', 'formats']) && typeof segment.text === 'string'
            && !!segment.text && isLabelFormats(segment.formats))
        && (value.segments as LabelSegment[]).map(s => s.text).join('') === value.plain;
}

export function isPreparedCitation(value: unknown, params: PrepareCitationParams): value is PreparedCitation {
    if (!isPrepareCitationParams(params) || !keys(value, ['style_id', 'locale', 'style_class', 'citations', 'works'])
        || value.style_id !== params.style_id || value.locale !== params.locale
        || (value.style_class !== 'note' && value.style_class !== 'in-text')) return false;
    const library = params.works.flatMap((work, i) => isLibraryWork(work) ? [{ work, i }] : []);
    return list(value.citations, params.targets.length, (citation, i) =>
        keys(citation, ['target', 'plain', 'rtf', 'segments']) && citation.target === params.targets[i]
            && isCitationLabel(citation), params.targets.length)
        && list(value.works, library.length, (found, i) => keys(found, ['work', 'uri', 'itemData'])
            && found.work === library[i].i && matchesUri(found.uri, library[i].work, params.local_user_key)
            && isCitationItemData(found.itemData), library.length);
}
