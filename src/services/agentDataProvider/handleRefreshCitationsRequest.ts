import {
    isRefreshCitationsParams, type RefreshCitationsError, type WSRefreshCitationsRequest, type WSRefreshCitationsResponse,
} from '@beaver/agent-core/protocol/refreshCitations';

const AGENT = 'MacWord16';
/** Zotero offers to update its Word template when a command comes from an older one. This one comes from none. */
const NO_TEMPLATE = Number.MAX_SAFE_INTEGER;
/** A long document or a question to the user takes a while. The caller gives up after 30 seconds. */
const PATIENCE = 20_000;

type End = 'done' | 'failed' | 'not_open';
interface Started { session: string; status: 'waiting' | End }
/** The newest Refresh that a request started. */
let latest: Started | undefined;

export function refreshFailure(request: WSRefreshCitationsRequest, code: RefreshCitationsError = 'not_open'): WSRefreshCitationsResponse {
    return { type: 'refresh_citations', request_id: request.request_id, error: 'Refresh unavailable.', error_code: code };
}

const documentId = async (document: any): Promise<string | undefined> =>
    /<session id="([^"]*)"/.exec(await document.getDocumentData())?.[1];

/** The ID of the document that is active in Word. */
async function activeDocument(): Promise<string | undefined> {
    // Asking Word itself would start it.
    await Zotero.Utilities.Internal.exec('/usr/bin/pgrep', ['-x', 'Microsoft Word']);
    const document = await Zotero.Integration.getApplication(AGENT, 'refresh', null).getActiveDocument();
    try {
        return await documentId(document);
    } finally {
        // Zotero turned Track Changes off. Only the second step turns it on again.
        try {
            await document.cleanup();
        } finally {
            await document.complete?.();
        }
    }
}

/**
 * Run the command and tell how it went. Zotero ends it the same way after an
 * error or a cancel, so this watches the one step that does the work.
 */
async function refresh(session: string): Promise<End> {
    const steps = Zotero.Integration.Interface.prototype;
    const original = steps.refresh;
    let end: End = 'failed';
    const watched = async function (this: any) {
        steps.refresh = original;
        // The user can have changed to another document since the check.
        if (await documentId(this._doc) !== session) {
            end = 'not_open';
            // Zotero stops at this name without an alert and without a change to the document.
            throw new Error('ExceptionAlreadyDisplayed');
        }
        await original.call(this);
        end = 'done';
    };
    steps.refresh = watched;
    try {
        // Zotero reports a problem to the user itself.
        await Zotero.Integration.execCommand(AGENT, 'refresh', null, NO_TEMPLATE);
    } finally {
        if (steps.refresh === watched) steps.refresh = original;
    }
    return end;
}

/**
 * Run Zotero's own Refresh on a document that is open in Word on this computer.
 *
 * Zotero always works on the document that is active in Word, so this starts
 * only when that is the one the caller means.
 */
export async function handleRefreshCitationsRequest(request: WSRefreshCitationsRequest): Promise<WSRefreshCitationsResponse> {
    const start = Date.now();
    if (!isRefreshCitationsParams(request.params)) return refreshFailure(request, 'invalid_params');
    const { session_id: session, follow } = request.params;
    if (!Zotero.isMac) return refreshFailure(request, 'unsupported');
    if (!follow) {
        // Zotero would answer a second command with an alert.
        if (Zotero.Integration.currentDoc) return refreshFailure(request, 'busy');
        try {
            if (await activeDocument() !== session) return refreshFailure(request, 'not_open');
        } catch {
            return refreshFailure(request, 'not_open');
        }
        // A dialog in Word can hold the check up. Start nothing that nobody waits for.
        if (Zotero.Integration.currentDoc || Date.now() - start >= PATIENCE) return refreshFailure(request, 'busy');
        const started: Started = { session, status: 'waiting' };
        latest = started;
        void refresh(session).then(end => { started.status = end; }, () => { started.status = 'failed'; });
    }
    // Zotero can have restarted since the first request.
    if (latest?.session !== session) return refreshFailure(request, 'failed');
    const current = latest;
    while (current.status === 'waiting' && Date.now() - start < PATIENCE) {
        await Zotero.Promise.delay(100);
        // The first answer can say at once that the user has to look at Zotero.
        if (!follow && Zotero.Integration.currentWindow) break;
    }
    const { status } = current;
    if (status === 'failed' || status === 'not_open') return refreshFailure(request, status);
    return { type: 'refresh_citations', request_id: request.request_id, data: { status } };
}
