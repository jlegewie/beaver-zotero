export interface RefreshCitationsParams {
    /** The ID that Zotero keeps in the document's settings. */
    session_id: string;
    /** Report on the Refresh that an earlier request started. Never starts one. */
    follow: boolean;
}

/** `waiting`: Zotero is still at work, or asks the user something in a window of its own. Follow it to its end. */
export interface RefreshedCitations { status: 'done' | 'waiting' }

/**
 * `not_open`: the document is not the active one of a word processor on Zotero's computer.
 * `failed`: Zotero met an error or the user cancelled, so citations can be out of date.
 */
export type RefreshCitationsError = 'invalid_params' | 'unsupported' | 'busy' | 'not_open' | 'failed';

export interface WSRefreshCitationsRequest {
    event: 'refresh_citations_request';
    request_id: string;
    params: RefreshCitationsParams;
}

export type WSRefreshCitationsResponse = { type: 'refresh_citations'; request_id: string } & (
    | { data: RefreshedCitations }
    | { error: string; error_code: RefreshCitationsError }
);

export function isRefreshCitationsParams(value: unknown): value is RefreshCitationsParams {
    return !!value && typeof value === 'object' && Object.keys(value).length === 2
        && 'session_id' in value && typeof value.session_id === 'string' && /^[\w-]{1,64}$/.test(value.session_id)
        && 'follow' in value && typeof value.follow === 'boolean';
}
