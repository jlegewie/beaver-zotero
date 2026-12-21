/**
 * Word client operations.
 *
 * The backend asks a connected Word client to run a single op and answer with
 * its result. `WordOpMap` names every op together with its params and its
 * result payload; the request and response envelopes below derive from it, so
 * `op` discriminates both directions and a response cannot carry another op's
 * data.
 */

import type { WSBaseEvent } from './agentProtocol';

/** Event name of the request the backend sends to a Word client. */
export const WORD_REQUEST_EVENT = 'word_request';

/** Message type of the response a Word client sends back. */
export const WORD_RESPONSE_TYPE = 'word_response';

/** Escaped, untrusted XML from one live Word pane. Lengths are UTF-16 units. */
export interface WordContext {
    session_id: string;
    scope: 'whole' | 'excerpt';
    content: string;
}

export const WORD_CONTEXT_LIMITS = { whole: 64_000, excerpt: 16_000 } as const;

const SESSION_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function boundedContent(content: unknown, limit: number): content is string {
    return typeof content === 'string' && content.length <= limit && content.trim().length > 0;
}

/** Reject a malformed snapshot as a unit. Truncation could break the XML or change coverage. */
export function isWordContext(value: unknown): value is WordContext {
    if (!value || typeof value !== 'object') return false;
    const { session_id, scope, content } = value as Partial<WordContext>;
    return Object.keys(value).length === 3 &&
        typeof session_id === 'string' && SESSION_ID.test(session_id) &&
        (scope === 'whole' || scope === 'excerpt') &&
        boundedContent(content, WORD_CONTEXT_LIMITS[scope]);
}

// =============================================================================
// Op payloads
// =============================================================================

/** `read_document` takes no parameters. */
export type WordReadDocumentParams = Record<string, never>;

/** Result of `read_document` */
export interface WordReadDocumentData {
    /** Body of the active document as plain text */
    text: string;
    /** Document title, when the document declares one */
    document_name?: string | null;
}

export interface WordReadParams {
    session_id: string;
    run_id: string;
    /** Paragraph (section for a heading) or continuation handle. */
    handle: string;
}

export interface WordSearchParams {
    session_id: string;
    run_id: string;
    /** Literal text, 1–200 characters. */
    query: string;
}

/** Bounded, escaped XML from a read or search on the requesting session. */
export interface WordContextData {
    session_id: string;
    content: string;
}

/** Every Word op, with the params it accepts and the data it returns */
export interface WordOpMap {
    word_read: { params: WordReadParams; data: WordContextData };
    word_search: { params: WordSearchParams; data: WordContextData };
    /** Read the active document's plain text */
    read_document: {
        params: WordReadDocumentParams;
        data: WordReadDocumentData;
    };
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

/** Only the two bounded operations are available on a document-aware turn. */
export function validWordParams(request: WSWordRequest): boolean {
    const { params } = request;
    if (!params || typeof params !== 'object' || Object.keys(params).length !== 3 ||
        typeof params.session_id !== 'string' || typeof params.run_id !== 'string' || !params.run_id) return false;
    switch (request.op) {
        case 'word_read':
            return typeof request.params.handle === 'string' && /^[pn][a-z0-9]{1,48}$/.test(request.params.handle);
        case 'word_search': {
            return boundedContent(request.params.query, 200);
        }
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

/** Only forward a correlated result and the two fields that belong on the wire. */
export function checkedWordResponse(
    request: Exclude<WSWordRequest, { op: 'read_document' }>,
    result: unknown,
): WSWordResponseFor<'word_read' | 'word_search'> | WSWordErrorResponse {
    const reply = result as Partial<WSWordResponseFor<'word_read' | 'word_search'>> | null;
    if (reply?.type !== WORD_RESPONSE_TYPE || reply.request_id !== request.request_id || reply.op !== request.op) {
        return wordError(request, 'operation_failed');
    }
    const { data, error_code } = reply;
    if (typeof error_code === 'string' && Object.prototype.hasOwnProperty.call(WORD_ERRORS, error_code)) {
        return wordError(request, error_code);
    }
    if (reply.error != null || error_code != null || !data || data.session_id !== request.params.session_id ||
        !boundedContent(data.content, WORD_CONTEXT_LIMITS.excerpt)) {
        return wordError(request, 'operation_failed');
    }
    return {
        type: WORD_RESPONSE_TYPE, request_id: request.request_id, op: request.op,
        data: { session_id: data.session_id, content: data.content },
    };
}
