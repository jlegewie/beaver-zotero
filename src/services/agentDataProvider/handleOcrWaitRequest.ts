/**
 * `ocr_wait_request`: the backend waits for the OCR of a scan that a document
 * read handed off (`ocr_pending`), outside that read's request, then fetches
 * the document again. The wait ends at its deadline or when the run stops; the
 * OCR job keeps running either way.
 */

import type { AgentDataRequestContext } from '@beaver/agent-core/transport/agentDataDispatch';
import type { WSOcrWaitRequest, WSOcrWaitResponse } from '@beaver/agent-core/protocol/agentProtocol';
import { waitForHandedOffOcr } from '../ocr/ocrOnRead';

/** Longest wait one request may ask for. */
const MAX_OCR_WAIT_SECONDS = 300;

export async function handleOcrWaitRequest(
    request: WSOcrWaitRequest,
    context?: AgentDataRequestContext,
): Promise<WSOcrWaitResponse> {
    const seconds = Number.isFinite(request.timeout_seconds) && request.timeout_seconds > 0
        ? Math.min(request.timeout_seconds, MAX_OCR_WAIT_SECONDS)
        : 0;
    context?.reportPhase('waiting_for_ocr');
    const status = await waitForHandedOffOcr(
        request.ocr_job_id,
        seconds * 1000,
        [context?.signal, context?.runStopped],
    );
    return ocrWaitResponse(request, status);
}

export function ocrWaitResponse(
    request: Pick<WSOcrWaitRequest, 'request_id' | 'ocr_job_id'>,
    status: WSOcrWaitResponse['status'],
): WSOcrWaitResponse {
    return { type: 'ocr_wait', request_id: request.request_id, ocr_job_id: request.ocr_job_id, status };
}
