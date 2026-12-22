import { jsonBytes } from '../layouts/table';
import { citationText, hasLoneSurrogate } from './wordText';
import type { BeaverAgentPrompt } from '../agents/types';
import type { WSBaseEvent } from './agentProtocol';

export const WORD_REQUEST_EVENT = 'word_request';
export const WORD_RESPONSE_TYPE = 'word_response';
export const WORD_CITATION_CATALOGUE_FEATURE = 'word_citation_catalogue_v1';
export const WORD_STRUCTURE_FEATURE = 'word_structure_v1';

/** Text limits are UTF-16 code units. Byte limits apply to compact UTF-8 JSON. */
export const WORD_CONTEXT_LIMITS = {
    quote: 4_000, selection: 8_000, headings: 512, headingText: 256,
    paragraphs: 5_000, manuscriptBytes: 512_000, toolBytes: 16_000, query: 200, window: 10,
    manuscriptCitationBytes: 256_000, toolCitationBytes: 32_000, toolText: 2_500,
} as const;

/** An explicitly attached quote is independent of the live selection. */
export interface WordSelectionAttachment {
    type: 'word_selection';
    text: string;
}

export interface WordSelection {
    text: string;
    start_paragraph_id: string;
    end_paragraph_id: string;
    partial?: boolean;
}

export interface WordState {
    kind: 'word';
    /** Absent when focus is outside the main document. */
    paragraph_id?: string;
    selection?: WordSelection;
    change_tracking_mode: string;
}

interface WordCitationName {
    family?: string;
    given?: string;
    literal?: string;
    suffix?: string;
    'non-dropping-particle'?: string;
    'dropping-particle'?: string;
}

interface WordCitationData {
    type?: string;
    title?: string;
    'container-title'?: string;
    DOI?: string;
    author?: WordCitationName[];
    editor?: WordCitationName[];
    issued?: { 'date-parts'?: (number | string)[][]; raw?: string; literal?: string };
}

/** A page-local record. Only the backend can interpret its addresses against a library. */
export type WordCitationRecord = { itemData?: WordCitationData } & (
    | { uris: string[]; uri_error?: never }
    | { uri_error: 'invalid'; uris?: never }
);

export type WordCitationItem =
    | { reason: 'invalid'; record?: never }
    | {
        record: number;
        locator?: string;
        label?: string;
        'suppress-author'?: boolean;
        'author-only'?: boolean;
        prefix?: string;
        suffix?: string;
        incomplete?: true;
        reason?: never;
    };

export interface WordCitation {
    id: string;
    /** Zero-based UTF-16 index of the visible label in the returned text. */
    start: number;
    label: string;
    /** With citation_records present, exactly one of items or reason is required. */
    items?: WordCitationItem[];
    reason?: 'invalid' | 'display_unverified' | 'too_large';
}

/** One-based coordinates in a synthetic document-local table. */
export interface WordCell {
    table: string;
    row: number;
    column: number;
    colspan?: number;
    rowspan?: number;
    continued?: true;
}

/** UTF-16 offsets in the returned text. Ranges exclude end, points consume no text. */
export type WordSpan =
    | {
        kind: 'i' | 'b' | 'sup' | 'sub' | 'locked' | 'control' | 'other-citation' | 'ref' | 'number' | 'field';
        start: number;
        end: number;
    }
    | { kind: 'eq'; start: number; latex?: string; text?: string; display?: true; incomplete?: true }
    | { kind: 'figure'; start: number; alt?: string; incomplete?: true }
    | { kind: 'footnote' | 'endnote'; start: number; text?: string; incomplete?: true }
    | { kind: 'unknown'; start: number; incomplete: true };

export interface WordStructure {
    incomplete?: true;
    style?: 'title' | 'caption' | 'bibliography' | 'contents';
    list?: { mark: string; level: number };
    /** Outermost to innermost cell, even on a partial page. */
    cells?: WordCell[];
    spans?: WordSpan[];
}

export interface WordParagraph {
    id: string;
    text: string;
    level?: number;
    citations?: WordCitation[];
    structure?: WordStructure;
    /** Only tool results can contain fragments of a paragraph. */
    partial?: boolean;
    offset?: number;
}

export interface WordHeading {
    id: string;
    level: number;
    text: string;
}

export interface WordDocument {
    kind: 'word';
    structured?: true;
    session_id: string;
    /** Identifies ordered content and handles, independent of cursor and tracking state. */
    revision: string;
    paragraph_count: number;
    word_count: number;
    citation_count: number;
    incomplete_fields: boolean;
    first_paragraph_id: string;
    headings: WordHeading[];
    headings_partial?: boolean;
    /** Present only for a complete, ordered manuscript. */
    paragraphs?: WordParagraph[];
    citation_records?: WordCitationRecord[];
}

export interface WordReadParams {
    session_id: string;
    run_id: string;
    handle: string;
    before?: number;
    after?: number;
}

export interface WordSearchParams {
    session_id: string;
    run_id: string;
    query: string;
}

export interface WordContextData {
    session_id: string;
    structured?: true;
    paragraphs: WordParagraph[];
    citation_records?: WordCitationRecord[];
    incomplete_fields?: boolean;
    next?: string;
    remaining: number;
}

export interface WordOpMap {
    word_read: { params: WordReadParams; data: WordContextData };
    word_search: { params: WordSearchParams; data: WordContextData };
}

/** Identifier of a Word op */
export type WordOp = keyof WordOpMap;

/** Params accepted by a single op */
export type WordOpParams<Op extends WordOp> = WordOpMap[Op]['params'];

/** Data returned by a single op */
export type WordOpData<Op extends WordOp> = WordOpMap[Op]['data'];

// =============================================================================
// Request / response envelopes
// =============================================================================

/** Request from backend to run a Word op, narrowed to one op */
export interface WSWordRequestFor<Op extends WordOp> extends WSBaseEvent {
    event: typeof WORD_REQUEST_EVENT;
    request_id: string;
    op: Op;
    params: WordOpParams<Op>;
}

/** Request from backend to run a Word op */
export type WSWordRequest = { [Op in WordOp]: WSWordRequestFor<Op> }[WordOp];

/** Error codes for Word op failures */
export type WordOpErrorCode =
    | 'document_unavailable'
    | 'stale_target'
    | 'access_denied'
    | 'unsupported_op'    // Client does not implement the requested op
    | 'invalid_params'    // Params are missing or malformed for the op
    | 'no_document'       // No document is open in the client
    | 'operation_failed'; // General failure while running the op

/** Response to a Word op request, narrowed to one op */
export interface WSWordResponseFor<Op extends WordOp> {
    type: typeof WORD_RESPONSE_TYPE;
    request_id: string;
    /** Echo of the requested op; ties the response to that op's data shape */
    op: Op;
    /** Result of the op (absent when the op failed) */
    data?: WordOpData<Op> | null;
    /** Error message if the op failed */
    error?: string | null;
    /** Error code for programmatic handling */
    error_code?: WordOpErrorCode | null;
}

/**
 * Reply to a request that failed before it produced data. `op` echoes whatever
 * was asked for, which need not be an op this build knows — a backend can be
 * ahead of a client, and the client still has to answer.
 */
export interface WSWordErrorResponse {
    type: typeof WORD_RESPONSE_TYPE;
    request_id: string;
    op: string;
    error: string;
    error_code: WordOpErrorCode;
}

/** Response to a Word op request */
export type WSWordResponse =
    | { [Op in WordOp]: WSWordResponseFor<Op> }[WordOp]
    | WSWordErrorResponse;

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const PARAGRAPH = /^p[a-z0-9]{1,48}$/;
const CITATION = /^c[a-z0-9]{1,48}$/;
const NEXT = /^n[a-z0-9]{1,48}$/;

function matches(value: unknown, pattern: RegExp): value is string {
    return typeof value === 'string' && pattern.test(value);
}

function count(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function level(value: unknown): boolean {
    return count(value) && value >= 1 && value <= 9;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Never forward host-only fields such as native IDs and citation codes. */
function onlyKeys(value: unknown, keys: string[]): value is Record<string, unknown> {
    return isObject(value) && Object.keys(value).every(key => keys.includes(key));
}

export function isWordState(value: unknown): value is WordState {
    if (!onlyKeys(value, ['kind', 'paragraph_id', 'change_tracking_mode', 'selection']) ||
        value.kind !== 'word' || typeof value.change_tracking_mode !== 'string' ||
        (value.paragraph_id !== undefined && !matches(value.paragraph_id, PARAGRAPH))) return false;
    const s = value.selection;
    return s === undefined || (onlyKeys(s, ['text', 'start_paragraph_id', 'end_paragraph_id', 'partial']) &&
        typeof s.text === 'string' && s.text.length <= WORD_CONTEXT_LIMITS.selection &&
        matches(s.start_paragraph_id, PARAGRAPH) && matches(s.end_paragraph_id, PARAGRAPH) &&
        (s.partial === undefined || typeof s.partial === 'boolean'));
}

const ITEM_URI = /^http:\/\/zotero\.org\/(?:users\/local\/[A-Za-z0-9]{8}|(?:users|groups)\/[1-9][0-9]{0,14})\/items\/[A-Z0-9]{8}$/;

function boundedList(value: unknown, max: number, valid: (part: unknown) => boolean): boolean {
    if (!Array.isArray(value) || !value.length || value.length > max) return false;
    for (const part of value) if (!valid(part)) return false;
    return true;
}

function citationName(value: unknown): boolean {
    return onlyKeys(value, ['family', 'given', 'literal', 'suffix', 'non-dropping-particle', 'dropping-particle']) &&
        Object.keys(value).length > 0 && Object.values(value).every(part => citationText(part, 1024));
}

function citationDate(value: unknown): boolean {
    return onlyKeys(value, ['date-parts', 'raw', 'literal']) && Object.keys(value).length > 0 &&
        Object.entries(value).every(([key, part]) => key === 'date-parts'
            ? boundedList(part, 2, date => boundedList(date, 3, unit => Number.isSafeInteger(unit) || citationText(unit, 32)))
            : citationText(part, 128));
}

function citationData(value: unknown): boolean {
    return onlyKeys(value, ['type', 'title', 'container-title', 'DOI', 'author', 'editor', 'issued']) &&
        Object.keys(value).length > 0 && Object.entries(value).every(([key, part]) => {
            switch (key) {
                case 'author':
                case 'editor': return boundedList(part, 2, citationName);
                case 'issued': return citationDate(part);
                case 'type': return citationText(part, 64);
                case 'DOI': return citationText(part, 512);
                default: return citationText(part, 8192);
            }
        });
}

export function isWordCitationRecord(value: unknown): value is WordCitationRecord {
    if (!onlyKeys(value, ['uris', 'uri_error', 'itemData']) ||
        ('itemData' in value && !citationData(value.itemData))) return false;
    if ('uri_error' in value) return value.uri_error === 'invalid' && !('uris' in value);
    return boundedList(value.uris, 8, uri => matches(uri, ITEM_URI));
}

const itemKeys = ['record', 'locator', 'label', 'suppress-author', 'author-only'];
const structuredItemKeys = [...itemKeys, 'prefix', 'suffix', 'incomplete'];

/** A record position is checked against the enclosing payload separately. */
export function isWordCitationItem(value: unknown, structured = false): value is WordCitationItem {
    if (onlyKeys(value, ['reason'])) return value.reason === 'invalid';
    return onlyKeys(value, structured ? structuredItemKeys : itemKeys) &&
        (!('prefix' in value) || citationText(value.prefix, 512)) &&
        (!('suffix' in value) || citationText(value.suffix, 512)) &&
        (!('incomplete' in value) || value.incomplete === true) &&
        count(value.record) && (!('locator' in value) || citationText(value.locator, 256)) &&
        (!('label' in value) || citationText(value.label, 64)) &&
        (!('suppress-author' in value) || typeof value['suppress-author'] === 'boolean') &&
        (!('author-only' in value) || typeof value['author-only'] === 'boolean');
}

const markerKeys = ['id', 'start', 'label'];
const enrichedMarkerKeys = [...markerKeys, 'items', 'reason'];

function validMarkerDetails(marker: Record<string, unknown>, recordCount: number, used: Set<number>, structured: boolean): boolean {
    if ('reason' in marker) {
        return !('items' in marker) && (marker.reason === 'invalid' ||
            marker.reason === 'display_unverified' || marker.reason === 'too_large');
    }
    return boundedList(marker.items, 128, item => {
        if (!isWordCitationItem(item, structured)) return false;
        if (item.reason === 'invalid') return true;
        if (item.record >= recordCount) return false;
        used.add(item.record);
        return true;
    });
}

function cellCoordinate(value: unknown): boolean {
    return count(value) && value >= 1 && value <= 65_535;
}

function validCell(value: unknown): boolean {
    return onlyKeys(value, ['table', 'row', 'column', 'colspan', 'rowspan', 'continued']) &&
        matches(value.table, /^t[1-9][0-9]{0,5}$/) && cellCoordinate(value.row) && cellCoordinate(value.column) &&
        (!('colspan' in value) || cellCoordinate(value.colspan)) &&
        (!('rowspan' in value) || cellCoordinate(value.rowspan)) &&
        (!('continued' in value) || value.continued === true);
}

function scalarBoundary(text: string, index: unknown): index is number {
    return count(index) && index <= text.length && !/[\uDC00-\uDFFF]/.test(text.charAt(index));
}

function pointText(value: unknown): boolean {
    return typeof value === 'string' && value.length > 0 && value.length <= 4096 && !hasLoneSurrogate(value);
}

function validSpans(value: unknown, text: string): boolean {
    let previous = 0;
    return boundedList(value, 512, span => {
        if (!isObject(span) || !scalarBoundary(text, span.start) || span.start < previous ||
            ('incomplete' in span && span.incomplete !== true)) return false;
        previous = span.start;
        switch (span.kind) {
            case 'i': case 'b': case 'sup': case 'sub': case 'locked': case 'control':
            case 'other-citation': case 'ref': case 'number': case 'field':
                return onlyKeys(span, ['kind', 'start', 'end']) &&
                    scalarBoundary(text, span.end) && span.end > span.start;
            case 'eq':
                return onlyKeys(span, ['kind', 'start', 'latex', 'text', 'display', 'incomplete']) &&
                    (!('display' in span) || span.display === true) &&
                    ('latex' in span
                        ? pointText(span.latex) && !('text' in span)
                        : span.incomplete === true && (!('text' in span) || pointText(span.text)));
            case 'figure':
                return onlyKeys(span, ['kind', 'start', 'alt', 'incomplete']) &&
                    ('alt' in span ? pointText(span.alt) : span.incomplete === true);
            case 'footnote': case 'endnote':
                return onlyKeys(span, ['kind', 'start', 'text', 'incomplete']) &&
                    ('text' in span ? pointText(span.text) : span.incomplete === true);
            case 'unknown':
                return onlyKeys(span, ['kind', 'start', 'incomplete']) && span.incomplete === true;
            default:
                return false;
        }
    });
}

function validStructure(value: unknown, text: string): boolean {
    if (!onlyKeys(value, ['incomplete', 'style', 'list', 'cells', 'spans']) || !Object.keys(value).length) return false;
    const { list, style } = value;
    return (!('incomplete' in value) || value.incomplete === true) &&
        (!('style' in value) || style === 'title' || style === 'caption' || style === 'bibliography' || style === 'contents') &&
        (!('list' in value) || (onlyKeys(list, ['mark', 'level']) && level(list.level) &&
            typeof list.mark === 'string' && list.mark.length <= 128 && /[^\s\u0085]/.test(list.mark) && !hasLoneSurrogate(list.mark))) &&
        (!('cells' in value) || boundedList(value.cells, 4, validCell)) &&
        (!('spans' in value) || validSpans(value.spans, text));
}

function validParagraphs(value: unknown, tools: boolean, records: unknown, structured: boolean): value is WordParagraph[] {
    if (!Array.isArray(value)) return false;
    if (records !== undefined) {
        if (!Array.isArray(records)) return false;
        for (const record of records) if (!isWordCitationRecord(record)) return false;
    }
    const used = new Set<number>();
    const keys = ['id', 'text', 'level', 'citations'];
    if (tools) keys.push('partial', 'offset');
    if (structured) keys.push('structure');
    const handles = new Set<string>();
    for (const p of value) {
        if (!onlyKeys(p, keys) || !matches(p.id, PARAGRAPH) || handles.has(p.id) ||
            typeof p.text !== 'string' || (p.level !== undefined && !level(p.level)) ||
            (p.partial !== undefined && typeof p.partial !== 'boolean') ||
            (p.offset !== undefined && !count(p.offset))) return false;
        if (structured && (hasLoneSurrogate(p.text) || ('structure' in p && !validStructure(p.structure, p.text)))) return false;
        handles.add(p.id);
        if (p.citations === undefined) continue;
        if (!Array.isArray(p.citations) || (records && !p.citations.length)) return false;
        let end = 0;
        for (const c of p.citations) {
            if (!onlyKeys(c, records ? enrichedMarkerKeys : markerKeys) || !matches(c.id, CITATION) || handles.has(c.id) ||
                !count(c.start) || c.start < end || typeof c.label !== 'string' ||
                !c.label || !p.text.startsWith(c.label, c.start)) return false;
            handles.add(c.id);
            end = c.start + c.label.length;
            if (structured && (!scalarBoundary(p.text, c.start) || !scalarBoundary(p.text, end))) return false;
            if (records && !validMarkerDetails(c, records.length, used, structured)) return false;
        }
    }
    return !records || used.size === records.length;
}

/** Structure is charged to the base budget. Only catalogue details get a separate allowance. */
function plainParagraphs(paragraphs: WordParagraph[]): WordParagraph[] {
    return paragraphs.map(p => p.citations
        ? { ...p, citations: p.citations.map(({ id, start, label }) => ({ id, start, label })) }
        : p);
}

function catalogueCitation(citation: WordCitation): WordCitation {
    if (!citation.items) return citation;
    const items = citation.items.map(item => {
        if (item.reason === 'invalid') return item;
        const { prefix, suffix, incomplete, ...slot } = item;
        return slot;
    });
    return { ...citation, items };
}

/** Keep the catalogue intact for peers that understand it but lack structure support. */
function withoutStructure(data: WordDocument): WordDocument;
function withoutStructure(data: WordContextData): WordContextData;
function withoutStructure(data: WordDocument | WordContextData): WordDocument | WordContextData {
    if (!data.structured) return data;
    const { structured, ...result } = data;
    if (result.paragraphs) {
        result.paragraphs = result.paragraphs.map(({ structure, ...paragraph }) => paragraph.citations
            ? { ...paragraph, citations: paragraph.citations.map(catalogueCitation) }
            : paragraph);
    }
    return result;
}

export function isWordDocument(value: unknown, catalogue = true, structured = catalogue): value is WordDocument {
    if (!onlyKeys(value, ['kind', 'structured', 'session_id', 'revision', 'paragraph_count', 'word_count',
        'citation_count', 'incomplete_fields', 'first_paragraph_id', 'headings', 'headings_partial', 'paragraphs', 'citation_records']) ||
        ('structured' in value && (!catalogue || !structured || value.structured !== true)) ||
        value.kind !== 'word' || !matches(value.session_id, UUID) || !matches(value.revision, UUID) ||
        !count(value.paragraph_count) || !value.paragraph_count || !count(value.word_count) ||
        !count(value.citation_count) || typeof value.incomplete_fields !== 'boolean' ||
        !matches(value.first_paragraph_id, PARAGRAPH) ||
        (value.headings_partial !== undefined && typeof value.headings_partial !== 'boolean') ||
        !Array.isArray(value.headings) || value.headings.length > WORD_CONTEXT_LIMITS.headings) return false;
    const headings = new Set<string>();
    for (const h of value.headings) {
        if (!onlyKeys(h, ['id', 'level', 'text']) || !matches(h.id, PARAGRAPH) || headings.has(h.id) ||
            !level(h.level) || typeof h.text !== 'string' || h.text.length > WORD_CONTEXT_LIMITS.headingText) return false;
        headings.add(h.id);
    }
    const { paragraphs, citation_records } = value;
    if (paragraphs === undefined) return citation_records === undefined;
    if ((!catalogue && citation_records !== undefined) || value.paragraph_count > WORD_CONTEXT_LIMITS.paragraphs ||
        !validParagraphs(paragraphs, false, citation_records, value.structured === true) || paragraphs.length !== value.paragraph_count ||
        paragraphs[0].id !== value.first_paragraph_id) return false;
    const plain = citation_records === undefined ? paragraphs : plainParagraphs(paragraphs);
    if (jsonBytes(plain) > WORD_CONTEXT_LIMITS.manuscriptBytes) return false;
    if (citation_records !== undefined && jsonBytes({ paragraphs, citation_records }) -
        jsonBytes({ paragraphs: plain }) > WORD_CONTEXT_LIMITS.manuscriptCitationBytes) return false;
    const levels = new Map(paragraphs.map(p => [p.id, p.level]));
    return value.headings.every(h => levels.get(h.id) === h.level);
}

export function hasWordContext(prompt: BeaverAgentPrompt): boolean {
    return prompt.document != null || prompt.application_state?.kind === 'word' ||
        prompt.attachments?.some(a => a.type === 'word_selection') === true;
}

/** A quote alone grants no document access. Library context comes from the live provider. */
export function validWordContext(prompt: BeaverAgentPrompt, catalogue = true, structured = catalogue): boolean {
    if (prompt.library_context != null) return false;
    if (prompt.document != null || prompt.application_state != null) {
        if (!isWordDocument(prompt.document, catalogue, structured) || !isWordState(prompt.application_state)) return false;
    }
    return !prompt.attachments || prompt.attachments.every(a => a.type !== 'word_selection' ||
        (onlyKeys(a, ['type', 'text']) && typeof a.text === 'string' && a.text.length > 0 && a.text.length <= WORD_CONTEXT_LIMITS.quote));
}

/** Validate the local snapshot before dropping any data for an older peer. */
export function wordPromptForServer(prompt: BeaverAgentPrompt, catalogue: boolean, structured = false): BeaverAgentPrompt | null {
    if (!validWordContext(prompt)) return null;
    let document = prompt.document;
    if (!document) return prompt;
    if (!catalogue && document.citation_records) {
        const { citation_records, paragraphs, ...outline } = document;
        if (!paragraphs) return null;
        document = { ...outline, paragraphs: plainParagraphs(paragraphs) };
    }
    if (!catalogue || !structured) document = withoutStructure(document);
    if (document === prompt.document) return prompt;
    const result = { ...prompt, document };
    return validWordContext(result, catalogue, structured) ? result : null;
}

export function validWordParams(request: WSWordRequest): boolean {
    const p = request.params;
    if (!p || !matches(p.session_id, UUID) || typeof p.run_id !== 'string' || !p.run_id) return false;
    switch (request.op) {
        case 'word_read':
            return onlyKeys(p, ['session_id', 'run_id', 'handle', 'before', 'after']) &&
                (matches(p.handle, PARAGRAPH) || matches(p.handle, NEXT)) &&
                [p.before, p.after].every(n => n === undefined || (count(n) && n <= WORD_CONTEXT_LIMITS.window));
        case 'word_search':
            return onlyKeys(p, ['session_id', 'run_id', 'query']) && typeof p.query === 'string' &&
                p.query.length <= WORD_CONTEXT_LIMITS.query && p.query.trim().length > 0;
        default:
            return false;
    }
}

/** Use fixed messages even when an Office error includes part of the manuscript. */
const WORD_ERRORS: Record<WordOpErrorCode, string> = {
    unsupported_op: 'Unsupported Word operation.',
    invalid_params: 'Invalid Word request.',
    no_document: 'No Word document is open.',
    operation_failed: 'The Word operation failed.',
    document_unavailable: 'The Word document is unavailable.',
    stale_target: 'The Word target has changed.',
    access_denied: 'Document access is unavailable for this run.',
};

export function wordError(request: WSWordRequest, code: WordOpErrorCode): WSWordErrorResponse {
    return {
        type: WORD_RESPONSE_TYPE, request_id: request.request_id, op: request.op,
        error: WORD_ERRORS[code], error_code: code,
    };
}

function checkedPage(page: WordContextData | null | undefined, session: string, catalogue: boolean, structured: boolean): WordContextData | null {
    if (!onlyKeys(page, ['session_id', 'structured', 'paragraphs', 'next', 'remaining', 'citation_records', 'incomplete_fields']) ||
        ('structured' in page && page.structured !== true) ||
        page.session_id !== session || !count(page.remaining) ||
        (page.next !== undefined && !matches(page.next, NEXT)) ||
        (page.incomplete_fields !== undefined && typeof page.incomplete_fields !== 'boolean') ||
        !validParagraphs(page.paragraphs, true, page.citation_records, page.structured === true)) return null;
    const extended = page.citation_records !== undefined || page.incomplete_fields !== undefined;
    if ((extended || catalogue || page.structured) && page.paragraphs.reduce((sum, p) => sum + p.text.length, 0) > WORD_CONTEXT_LIMITS.toolText) {
        return null;
    }
    const { citation_records, incomplete_fields, paragraphs, ...rest } = page;
    const plain = extended ? { ...rest, paragraphs: plainParagraphs(paragraphs) } : page;
    const base = jsonBytes(plain);
    if (base > WORD_CONTEXT_LIMITS.toolBytes || (extended && jsonBytes(page) - base > WORD_CONTEXT_LIMITS.toolCitationBytes)) return null;
    if (!catalogue) return withoutStructure(plain);
    return structured ? page : withoutStructure(page);
}

/** Accept only the requested session and operation, with no host diagnostics. */
export function checkedWordResponse(request: WSWordRequest, result: unknown, catalogue = false, structured = false): WSWordResponseFor<WordOp> | WSWordErrorResponse {
    const reply = result as Partial<WSWordResponseFor<WordOp>> | null;
    if (reply?.type !== WORD_RESPONSE_TYPE || reply.request_id !== request.request_id || reply.op !== request.op) {
        return wordError(request, 'operation_failed');
    }
    const { error_code } = reply;
    if (typeof error_code === 'string' && Object.prototype.hasOwnProperty.call(WORD_ERRORS, error_code)) {
        return wordError(request, error_code);
    }
    if (reply.error != null || error_code != null) return wordError(request, 'operation_failed');
    const data = checkedPage(reply.data, request.params.session_id, catalogue, structured);
    if (!data) return wordError(request, 'operation_failed');
    return { type: WORD_RESPONSE_TYPE, request_id: request.request_id, op: request.op, data };
}
