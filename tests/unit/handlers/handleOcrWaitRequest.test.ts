import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleOcrWaitRequest } from '../../../src/services/agentDataProvider/handleOcrWaitRequest';
import { OcrCompletionSignals } from '../../../src/services/ocr/ocrCompletion';

const request = (ocrJobId: string, timeoutSeconds = 60) => ({
    event: 'ocr_wait_request' as const,
    request_id: 'req',
    ocr_job_id: ocrJobId,
    timeout_seconds: timeoutSeconds,
});
const context = (extra: Record<string, unknown> = {}) => ({ receivedAt: Date.now(), reportPhase: vi.fn(), ...extra });

describe('handleOcrWaitRequest', () => {
    let signals: OcrCompletionSignals;
    beforeEach(() => {
        signals = new OcrCompletionSignals();
        (globalThis as any).Zotero.Beaver = { ocrCompletions: signals };
    });
    afterEach(() => {
        vi.useRealTimers();
        (globalThis as any).Zotero.Beaver = undefined;
    });

    it('answers done when the handed-off OCR job settles', async () => {
        const ctx = context();
        const waiting = handleOcrWaitRequest(request(`1:SCAN1234@${Date.now()}`), ctx);
        await vi.waitFor(() => expect(signals.hasWaiters()).toBe(true));
        signals.settle(1, 'SCAN1234', { kind: 'ready' });
        expect(await waiting).toEqual({ type: 'ocr_wait', request_id: 'req', ocr_job_id: expect.any(String), status: 'done' });
        expect(ctx.reportPhase).toHaveBeenCalledWith('waiting_for_ocr');
    });

    it('answers running at its deadline and when the run stops', async () => {
        vi.useFakeTimers();
        const timedOut = handleOcrWaitRequest(request(`1:SCAN1234@${Date.now()}`, 2), context());
        await vi.advanceTimersByTimeAsync(2_000);
        expect((await timedOut).status).toBe('running');
        vi.useRealTimers();

        const stop = new AbortController();
        const stopped = handleOcrWaitRequest(request(`1:SCAN1234@${Date.now()}`), context({ runStopped: stop.signal }));
        stop.abort();
        expect((await stopped).status).toBe('running');
    });

    it('answers not_found for an id it did not issue', async () => {
        expect((await handleOcrWaitRequest(request('table-fill-1'), context())).status).toBe('not_found');
    });
});
