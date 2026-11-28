import { ID_PREFIXES } from '../extract/schema';
import { parseExtractId, parseExtractIdValue, type ExtractIdScheme } from '../extract/ids';
import { resolveObjectIdReference } from '../identity/libraryRef';
import { webPageId } from './externalRecords';
import type { ZoteroItemReference } from '../types/zotero';

/**
 * Citation tags in every form the model writes them:
 * - Self-closing: <citation id="..."/>
 * - Opening only (missing /): <citation id="...">
 * - Full pair: <citation id="..."></citation>
 *
 * Group 1 is the attribute string. Global: create a copy with `new RegExp`
 * before iterating with `exec`, since `lastIndex` is shared state.
 */
export const CITATION_TAG_PATTERN = /<citation(?:\s+([^>]*?))?\s*(?:\/>|>(?:<\/citation>)?)/g;

/**
 * Backtick-wrapped citation tags (a common model mistake), in every form
 * `CITATION_TAG_PATTERN` accepts, including several adjacent tags sharing one
 * pair of backticks.
 */
const BACKTICKED_CITATIONS_PATTERN = /`(<citation[^>]*>(?:<\/citation>)?(?:\s*<citation[^>]*>(?:<\/citation>)?)*)`/g;

/** Unwrap backtick-wrapped citation tags: `<citation id="..."/>` → <citation id="..."/>. */
export function unwrapBacktickedCitations(content: string): string {
    return content.replace(BACKTICKED_CITATIONS_PATTERN, '$1');
}

/** Private-use characters some models write around or in place of citation tags. */
const CITATION_MARKER_CHARS = /[\uE200-\uE202]/g;
/**
 * The opening marker standing in for a tag's `<`: `\uE200citation id="u-KEY"/>`.
 * Only a complete tag (an attribute and a closing `>` on the line, before any
 * other marker) qualifies, so prose such as "citation is required" never becomes
 * an unfinished tag.
 */
const MARKER_AS_TAG_OPEN = /\uE200citation(?=[ \t]+[a-z_]+[ \t]*=[^<>\n\uE200-\uE202]*>)/gi;

/**
 * Remove those characters from model text, so they never show as boxes. An
 * opening marker that replaced a tag's `<` becomes `<citation` again, in the
 * lowercase the citation parser requires. Every path that shows or exports
 * model text applies it first.
 */
export function stripCitationMarkerChars(text: string): string {
    return text.replace(MARKER_AS_TAG_OPEN, '<citation').replace(CITATION_MARKER_CHARS, '');
}

export type LocatorKind =
    | 'page'
    | 'sentence'
    | 'line'
    | 'paragraph'
    | 'heading'
    | 'list'
    | 'caption'
    | 'footnote'
    | 'figure'
    | 'equation'
    | 'table'
    | 'margin'
    | 'reference'
    /** A research table's cell (`cell:<row>/<column>`) or row (`row:<row>`). */
    | 'cell'
    | 'row'
    /** A sentence of a web search highlight (`h3`), cited on a `web-` page. */
    | 'highlight'
    | 'unknown';

export interface Locator {
    kind: LocatorKind;
    value: string;
    raw: string;
}

export type ExternalCitationSource = 'openalex' | 'semantic_scholar' | (string & {});

export interface ZoteroCitationRef extends ZoteroItemReference {
    kind: 'zotero';
    loc?: Locator;
}

export interface ExternalCitationRef {
    kind: 'external';
    external_id: string;
    source?: ExternalCitationSource;
    loc?: Locator;
}

/** User-attached external file (model-facing id `ext-<KEY>`). */
export interface ExternalFileCitationRef {
    kind: 'external_file';
    ext_key: string;
    loc?: Locator;
}

export type CitationRef = ZoteroCitationRef | ExternalCitationRef | ExternalFileCitationRef;

// Model-facing external file id, e.g. "ext-AB12CD34" (case-insensitive,
// normalized to an uppercase key).
const EXTERNAL_FILE_ID_RE = /^ext-([A-Za-z0-9]{8})$/i;

export function parseExternalFileId(raw: string | undefined): string | null {
    if (!raw) return null;
    const match = EXTERNAL_FILE_ID_RE.exec(stripClobberPrefix(raw));
    return match ? match[1].toUpperCase() : null;
}

export type NormalizeCitationResult =
    | { ok: true; ref: CitationRef; rawAttrs: Record<string, string> }
    | {
        ok: false;
        reason: 'missing_identity' | 'conflicting_identity' | 'invalid_zotero_id' | 'invalid_external_id';
        rawAttrs: Record<string, string>;
        requestedKey?: string;
        rawIdentity?: string;
        identityAttr?: 'id' | 'item_id' | 'att_id' | 'attachment_id' | 'external_id';
    };

type CitationLike = {
    requested_ref?: CitationRef;
    resolved_ref?: CitationRef;
    raw_tag?: string;
};

const CLOBBER_PREFIX = 'user-content-';

const LOC_PREFIXES: Array<{ prefix: string; kind: LocatorKind; numericOnly?: boolean }> = [
    { prefix: 'paragraph', kind: 'paragraph', numericOnly: true },
    { prefix: 'heading', kind: 'heading', numericOnly: true },
    { prefix: 'caption', kind: 'caption', numericOnly: true },
    { prefix: 'footnote', kind: 'footnote', numericOnly: true },
    { prefix: 'margin', kind: 'margin', numericOnly: true },
    { prefix: 'table', kind: 'table', numericOnly: true },
    { prefix: 'page', kind: 'page' },
    { prefix: 'ref', kind: 'reference', numericOnly: true },
    { prefix: 'list', kind: 'list', numericOnly: true },
    { prefix: 'l', kind: 'line', numericOnly: true },
    { prefix: 'fig', kind: 'figure', numericOnly: true },
    { prefix: 'tab', kind: 'table', numericOnly: true },
    { prefix: 'eq', kind: 'equation', numericOnly: true },
    { prefix: 'p', kind: 'paragraph', numericOnly: true },
    { prefix: 's', kind: 'sentence', numericOnly: true },
    { prefix: 'h', kind: 'highlight', numericOnly: true },
];

const CITATION_INDEX_PREFIXES: Partial<Record<LocatorKind, string>> = {
    sentence: ID_PREFIXES.sentence,
    line: ID_PREFIXES.line,
    paragraph: ID_PREFIXES.text,
    heading: ID_PREFIXES.section_header,
    list: ID_PREFIXES.list_item,
    caption: ID_PREFIXES.caption,
    footnote: ID_PREFIXES.footnote,
    figure: ID_PREFIXES.picture,
    equation: ID_PREFIXES.formula,
    table: ID_PREFIXES.table,
    margin: ID_PREFIXES.margin,
    reference: ID_PREFIXES.reference,
};

function stripClobberPrefix(value: string): string {
    return value.startsWith(CLOBBER_PREFIX) ? value.slice(CLOBBER_PREFIX.length) : value;
}

function locPrefixFor(raw: string): { prefix: string; kind: LocatorKind; value: string } | null {
    for (const entry of LOC_PREFIXES) {
        if (raw.startsWith(entry.prefix) && raw.length > entry.prefix.length) {
            const value = raw.slice(entry.prefix.length);
            if (entry.numericOnly && !/^\d+(?:\.\d+)?(?:-.+)?$/.test(value)) continue;
            return { prefix: entry.prefix, kind: entry.kind, value };
        }
    }
    return null;
}

/** Id scheme of a record-id locator value: `243` → document, `5.6` → page. */
function idValueScheme(value: string): ExtractIdScheme | null {
    return parseExtractIdValue(value)?.scheme ?? null;
}

/**
 * Parse compact page locators, Beaver Extract record ids, and sentence lists.
 *
 * Record ids come in two schemes (see `ExtractIdScheme`): document-wide
 * (`s243`, range `s243-s250`) and page-scoped (`s5.6`, ranges `s5.6-s5.9` and
 * `s5.30-s6.2`). The page-scoped same-page shorthand `s5.6-9` is normalized to
 * the value `5.6-5.9`. A range whose ends use different schemes names no
 * document version and parses as `unknown`.
 *
 * A comma-separated list of page-scoped sentence ids or ranges
 * (`s7.45,s8.1-s8.2`, `s2.36,s2.42-s2.43`) parses as one sentence locator
 * naming every piece; see `parseSentenceList`.
 */
export function parseLoc(token: string | undefined): Locator | undefined {
    if (token == null) return undefined;
    const sentences = /[,;]/.test(token) ? parseSentenceList(token) : null;
    return sentences ?? parseSingleLoc(token);
}

/** Whether a locator is a page-scoped sentence id or forward range. */
function isPageScopedSentence(locator: Locator): boolean {
    if (locator.kind !== 'sentence' || locatorIdScheme(locator) !== 'page') return false;
    const [startValue, endValue = startValue] = locator.value.split('-');
    const start = parseExtractIdValue(startValue);
    const end = parseExtractIdValue(endValue);
    if (start?.page === undefined || end?.page === undefined) return false;
    return end.page > start.page || (end.page === start.page && end.n >= start.n);
}

/**
 * Parse `s7.45,s8.1-s8.2` into one sentence locator valued `7.45,8.1-8.2`.
 *
 * Every piece is kept, in the order given: a passage continuing on the next
 * page, or parts of one page's text interrupted by a figure or footnote.
 *
 * Returns `null` unless every piece is a page-scoped sentence id or range;
 * other comma-joined locators keep parsing as one token. Mirrors the
 * backend's `parse_loc`.
 */
function parseSentenceList(raw: string): Locator | null {
    const values: string[] = [];
    for (const token of raw.split(/[,;]/).map((part) => part.trim())) {
        if (!token) continue;
        const locator = parseSingleLoc(token);
        if (!isPageScopedSentence(locator)) return null;
        values.push(locator.value);
    }
    if (values.length === 0) return null;
    return { kind: 'sentence', value: values.join(','), raw };
}

/** The values a locator names: its value, or each piece of a sentence list. */
export function locatorValues(locator: Locator): string[] {
    return locator.kind === 'sentence' ? locator.value.split(',') : [locator.value];
}

// Table locators name a row by its address and a column by its id; neither
// contains `/` or whitespace.
const TABLE_CELL_LOC_RE = /^cell:([^/\s]+)\/([^/\s]+)$/;
const TABLE_ROW_LOC_RE = /^row:([^/\s]+)$/;

/** The row and column a table locator names (no column for a row citation). */
export function parseTableLocator(locator: Locator | undefined): { rowId: string; columnId?: string } | null {
    if (locator?.kind === 'row') return { rowId: locator.value };
    if (locator?.kind !== 'cell') return null;
    const slash = locator.value.indexOf('/');
    return slash > 0 ? { rowId: locator.value.slice(0, slash), columnId: locator.value.slice(slash + 1) } : null;
}

/** Parse one compact locator token (no lists). */
function parseSingleLoc(raw: string): Locator {
    if (!raw) return { kind: 'unknown', value: raw, raw };

    const cell = TABLE_CELL_LOC_RE.exec(raw);
    if (cell) return { kind: 'cell', value: `${cell[1]}/${cell[2]}`, raw };
    const row = TABLE_ROW_LOC_RE.exec(raw);
    if (row) return { kind: 'row', value: row[1], raw };

    const first = locPrefixFor(raw);
    if (!first || !first.value) {
        return { kind: 'unknown', value: raw, raw };
    }

    let value = first.value;
    const rangeDash = first.value.indexOf('-');
    if (rangeDash >= 0) {
        const left = first.value.slice(0, rangeDash);
        const rightRaw = first.value.slice(rangeDash + 1);
        const right = locPrefixFor(rightRaw);
        const rightValue = right && right.kind === first.kind && right.prefix === first.prefix
            ? right.value
            : rightRaw;
        // Id schemes only apply to record-id locators, not to page numbers.
        const recordId = !!CITATION_INDEX_PREFIXES[first.kind];
        const leftId = recordId ? parseExtractIdValue(left) : null;
        const rightId = recordId ? parseExtractIdValue(rightValue) : null;
        const pageShorthand = leftId?.scheme === 'page' && rightId?.scheme === 'document' && rightValue === rightRaw;
        if (pageShorthand) {
            value = `${left}-${leftId.page}.${rightValue}`;
        } else if (leftId && rightId && leftId.scheme !== rightId.scheme) {
            return { kind: 'unknown', value: raw, raw };
        } else if (left && right && right.kind === first.kind && right.prefix === first.prefix && right.value) {
            value = `${left}-${right.value}`;
        }
    }

    return { kind: first.kind, value, raw };
}

/** True when both ends of a range are extraction ids of different schemes. */
function isMixedSchemeRange(left: string, right: string): boolean {
    const leftScheme = parseExtractId(left)?.scheme;
    const rightScheme = parseExtractId(right)?.scheme;
    return !!leftScheme && !!rightScheme && leftScheme !== rightScheme;
}

function rawRangeCandidateIds(raw: string): string[] {
    const parts = raw.split('-');
    if (parts.length === 2 && parts[0] && parts[1]) {
        const left = parts[0];
        const right = /^[A-Za-z_]/.test(parts[1])
            ? parts[1]
            : `${left.match(/^[A-Za-z_]+/)?.[0] ?? ''}${parts[1]}`;
        if (isMixedSchemeRange(left, right)) return [];
        return [...new Set([raw, left, right])];
    }
    return [raw];
}

/**
 * Return structured extraction citation-index ids addressed by a locator: the
 * id itself, both ends of a range, or those of each piece of a sentence list.
 * A range covers everything between its ends in reading order, never an
 * arithmetic span of the id suffixes.
 */
export function citationIndexCandidateIdsForLocator(locator: Locator): string[] {
    const prefix = CITATION_INDEX_PREFIXES[locator.kind];
    if (!prefix) return rawRangeCandidateIds(locator.raw);

    const ids = new Set<string>();
    const addValue = (value: string) => {
        if (idValueScheme(value)) ids.add(`${prefix}${value}`);
    };

    for (const piece of locatorValues(locator)) {
        const values = piece.split('-');
        if (values.length === 1) {
            addValue(values[0]);
        } else if (values.length === 2) {
            addValue(values[0]);
            addValue(values[1]);
        }
    }

    return ids.size > 0 ? [...ids] : rawRangeCandidateIds(locator.raw);
}

/**
 * True when a non-page locator spans one run of ids: an id range (`12-15`,
 * `5.6-6.2`) or a sentence list whose pages leave no gap (`7.45,8.1`). A list
 * that skips pages (`5.2,9.4`) names separate pages, not a range.
 */
export function isRecordIdRange(locator: Locator): boolean {
    if (locator.kind === 'page') return false;
    const pieces = locatorValues(locator);
    if (pieces.length > 1) return sentenceListPagesAreContiguous(pieces);
    const ends = locator.value.split('-');
    return ends.length === 2 && ends.every((end) => idValueScheme(end) !== null);
}

/** Whether each piece starts on the page the previous piece ends on, or the next one. */
function sentenceListPagesAreContiguous(pieces: string[]): boolean {
    let previousEndPage: number | null = null;
    for (const piece of pieces) {
        const [startValue, endValue = startValue] = piece.split('-');
        const start = parseExtractIdValue(startValue)?.page;
        const end = parseExtractIdValue(endValue)?.page;
        if (start === undefined || end === undefined) return false;
        if (previousEndPage !== null && start !== previousEndPage && start !== previousEndPage + 1) {
            return false;
        }
        previousEndPage = end;
    }
    return true;
}

/**
 * The id scheme of a PDF record-id locator (`s243` → `document`, `s5.6` →
 * `page`), which names the PDF schema version it resolves against. `null` for
 * page locators, line locators (text documents are unversioned), and
 * locators that are not record ids.
 */
export function locatorIdScheme(locator: Locator): ExtractIdScheme | null {
    if (locator.kind === 'line' || !CITATION_INDEX_PREFIXES[locator.kind]) return null;
    return idValueScheme(locatorValues(locator)[0].split('-')[0]);
}

/**
 * Build a page locator from the legacy bare page attribute.
 */
export function locatorFromLegacyPage(page: string | undefined): Locator | undefined {
    if (page == null) return undefined;
    return { kind: 'page', value: page, raw: page };
}

/**
 * Parse a Zotero object identity: either a portable `<library_ref>-<zotero_key>`
 * (`u-KEY`, `g<groupID>-KEY`) or a legacy `<libraryID>-zoteroKey`. Delegates to
 * `resolveObjectIdReference` after stripping the clobber prefix; returns `null`
 * for `ext-<KEY>` external-file ids and other malformed input.
 */
export function parseZoteroId(raw: string | undefined): ZoteroItemReference | null {
    if (!raw) return null;
    const clean = stripClobberPrefix(raw);
    return resolveObjectIdReference(clean);
}

function getLocator(rawAttrs: Record<string, string>): Locator | undefined {
    if (rawAttrs.loc != null) return parseLoc(rawAttrs.loc);
    if (rawAttrs.sid != null) return parseLoc(rawAttrs.sid);
    if (rawAttrs.page != null) return locatorFromLegacyPage(rawAttrs.page);
    return undefined;
}

function firstZoteroIdentity(rawAttrs: Record<string, string>): {
    attr: 'id' | 'att_id' | 'attachment_id' | 'item_id';
    value: string;
} | null {
    for (const attr of ['id', 'att_id', 'attachment_id', 'item_id'] as const) {
        if (rawAttrs[attr] != null) return { attr, value: rawAttrs[attr] };
    }
    return null;
}

/**
 * Normalize new and legacy citation tag attributes into a single internal model.
 */
export function normalizeCitationTag(rawAttrs: Record<string, string>): NormalizeCitationResult {
    const zoteroIdentity = firstZoteroIdentity(rawAttrs);
    const externalValue = rawAttrs.external_id;

    if (zoteroIdentity && externalValue != null) {
        const rawIdentity = stripClobberPrefix(zoteroIdentity.value);
        return {
            ok: false,
            reason: 'conflicting_identity',
            rawAttrs,
            rawIdentity,
            identityAttr: zoteroIdentity.attr,
            requestedKey: rawIdentity ? `invalid:${rawIdentity}` : undefined,
        };
    }

    const loc = getLocator(rawAttrs);
    if (zoteroIdentity) {
        const rawIdentity = stripClobberPrefix(zoteroIdentity.value);
        // External-file ids (ext-<KEY>) arrive under the generic id= attribute;
        // match them before the Zotero parse, which would reject them.
        const extKey = parseExternalFileId(zoteroIdentity.value);
        if (extKey) {
            return {
                ok: true,
                rawAttrs,
                ref: { kind: 'external_file', ext_key: extKey, ...(loc ? { loc } : {}) },
            };
        }
        // Web pages are documents cited with id= (`web-<KEY>`), like ext- files.
        // A mistyped `web-` id stays a web page citation, keyed with its
        // locator, so the page the backend repairs it to shows per citation.
        const webId = webPageId(rawIdentity) ?? (/^web-/i.test(rawIdentity.trim()) ? rawIdentity.trim() : null);
        if (webId) {
            return {
                ok: true,
                rawAttrs,
                ref: { kind: 'external', external_id: webId, ...(loc ? { loc } : {}) },
            };
        }
        const parsed = parseZoteroId(zoteroIdentity.value);
        if (!parsed) {
            return {
                ok: false,
                reason: 'invalid_zotero_id',
                rawAttrs,
                rawIdentity,
                identityAttr: zoteroIdentity.attr,
                requestedKey: rawIdentity ? `invalid:${rawIdentity}` : undefined,
            };
        }
        return { ok: true, rawAttrs, ref: { kind: 'zotero', ...parsed, ...(loc ? { loc } : {}) } };
    }

    if (externalValue != null) {
        const rawIdentity = stripClobberPrefix(externalValue);
        if (!rawIdentity.trim()) {
            return {
                ok: false,
                reason: 'invalid_external_id',
                rawAttrs,
                rawIdentity,
                identityAttr: 'external_id',
            };
        }
        return {
            ok: true,
            rawAttrs,
            ref: { kind: 'external', external_id: webPageId(rawIdentity) ?? rawIdentity, ...(loc ? { loc } : {}) },
        };
    }

    return { ok: false, reason: 'missing_identity', rawAttrs };
}

export function baseCitationKey(ref: CitationRef): string {
    if (ref.kind === 'zotero') return `zotero:${ref.library_ref ?? ref.library_id}-${ref.zotero_key}`;
    if (ref.kind === 'external_file') return `extfile:${ref.ext_key}`;
    if (ref.kind === 'external') {
        return ref.source ? `external:${ref.source}:${ref.external_id}` : externalCompatKey(ref.external_id);
    }
    // Unknown/future ref kind (e.g. another connected app's resource that an
    // older client doesn't model). Keep a stable, kind-namespaced key so the
    // citation degrades gracefully — markers/lookups don't collide all unknowns
    // onto one key, and nothing throws — instead of assuming a closed set.
    const unknown = ref as { kind: string; loc?: unknown } & Record<string, unknown>;
    const { loc: _loc, ...identity } = unknown;
    return `${unknown.kind}:${JSON.stringify(identity)}`;
}

/**
 * The base key for the same identity named by its device-local library id
 * rather than by its portable `library_ref`, or null when there is no such
 * second name.
 *
 * A citation tag may name the library the legacy way (`id="1-KEY"`), and a
 * client with no local Zotero — so no `ObjectIdResolver` registered — has
 * nothing to map that number onto and keys the tag exactly as written. Every
 * key derived from the citation itself uses the portable ref the backend
 * stamps, so without this the two forms of one identity never meet.
 *
 * Derived from the reference, never by resolving the number against this
 * device: a rowid is only meaningful on the device that issued it, and looking
 * it up here would name a different library on a different computer. Two
 * references meet on this key only when they share the rowid *and* the item
 * key — the same ambiguity a legacy numeric key has always carried, since on a
 * client that cannot name the library portably it is all the citation has.
 */
export function legacyLibraryBaseCitationKey(ref: CitationRef): string | null {
    if (ref.kind !== 'zotero' || !ref.library_ref) return null;
    // Rowids start at 1; 0 is the unresolved sentinel and -1 the external-file one.
    if (!Number.isInteger(ref.library_id) || ref.library_id <= 0) return null;
    const { library_ref: _portable, ...local } = ref;
    return baseCitationKey(local);
}

export function requestedCitationKey(ref: CitationRef): string {
    const base = baseCitationKey(ref);
    return ref.loc ? `${base}:${ref.loc.raw}` : base;
}

export function externalCompatKey(external_id: string, loc?: Locator): string {
    const base = `external:${external_id}`;
    return loc ? `${base}:${loc.raw}` : base;
}

export function getPageLocator(ref: CitationRef): string | undefined {
    return ref.loc?.kind === 'page' ? ref.loc.value : undefined;
}

function locFromRawTag(rawTag: string | undefined): Locator | undefined {
    if (!rawTag) return undefined;
    const match = rawTag.match(/^<citation\b([^>]*)/i);
    if (!match) return undefined;
    const attrs = parseRawCitationAttributes(match[1] || '');
    const normalized = normalizeCitationTag(attrs);
    return normalized.ok ? normalized.ref.loc : undefined;
}

function withLocFromRawTag<T extends CitationRef>(ref: T, rawTag: string | undefined): T {
    if (ref.loc) return ref;
    const loc = locFromRawTag(rawTag);
    return loc ? ({ ...ref, loc } as T) : ref;
}

function withLoc<T extends CitationRef>(ref: T, loc: Locator | undefined): T {
    return !ref.loc && loc ? ({ ...ref, loc } as T) : ref;
}

export function getRequestedRef(meta: CitationLike): CitationRef | null {
    if (meta.requested_ref) {
        return withLocFromRawTag(meta.requested_ref, meta.raw_tag);
    }
    if (!meta.raw_tag) return null;
    const match = meta.raw_tag.match(/^<citation\b([^>]*)/i);
    if (!match) return null;
    const attrs = parseRawCitationAttributes(match[1] || '');
    const normalized = normalizeCitationTag(attrs);
    return normalized.ok ? normalized.ref : null;
}

export function getResolvedRef(meta: CitationLike): CitationRef | null {
    if (!meta.resolved_ref) return null;
    const requested = getRequestedRef(meta);
    return withLoc(
        withLocFromRawTag(meta.resolved_ref, meta.raw_tag),
        requested?.loc,
    );
}

export function parseRawCitationAttributes(attributesStr: string | undefined): Record<string, string> {
    const attrs: Record<string, string> = {};
    if (!attributesStr) return attrs;

    const attrRegex = /([\w-]+)=(?:"([^"]*)"|\\"([^\\"]*)\\"|'([^']*)'|\\'([^\\']*)\\')/g;
    let match: RegExpExecArray | null;
    while ((match = attrRegex.exec(attributesStr)) !== null) {
        attrs[match[1]] = match[2] ?? match[3] ?? match[4] ?? match[5] ?? '';
    }
    return attrs;
}

export function getInvalidCitationFallbackKeyFromAttrs(rawAttrs: Record<string, string>): string | null {
    const normalized = normalizeCitationTag(rawAttrs);
    if (normalized.ok) return null;
    return normalized.rawIdentity ? `invalid:${normalized.rawIdentity}` : null;
}
