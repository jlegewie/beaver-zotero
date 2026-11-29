import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requestOcrTicket: vi.fn(), hasOcrAccessFor: vi.fn() }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/ocr/enqueueOcr', () => ({
    requestOcrTicket: mocks.requestOcrTicket,
    hasOcrAccessFor: mocks.hasOcrAccessFor,
}));

import { OcrCompletionSignals } from '../../../src/services/ocr/ocrCompletion';
import {
    SCAN_PREPARING_MESSAGE,
    SCAN_REQUESTED_MESSAGE,
    describeOcrFailure,
    ocrJobSettlement,
    ocrReadWaitMs,
    prepareScanForRead,
} from '../../../src/services/ocr/ocrOnRead';
import {
    OCR_READ_RESPONSE_RESERVE_MS,
    OCR_READ_WAIT_BUDGET_MS,
} from '../../../src/services/ocr/constants';

const item = { libraryID: 1, key: 'SCAN', id: 7 } as any;
let signals: OcrCompletionSignals;

beforeEach(() => {
    vi.clearAllMocks();
    signals = new OcrCompletionSignals();
    (globalThis as any).Zotero.Beaver = { ocrCompletions: signals };
    mocks.requestOcrTicket.mockResolvedValue({ status: 'queued' });
    mocks.hasOcrAccessFor.mockReturnValue(true);
});
afterEach(() => {
    vi.useRealTimers();
    (globalThis as any).Zotero.Beaver = undefined;
});

describe('prepareScanForRead', () => {
    it('queues an on-demand read ticket and rereads once the OCR text is ready', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        expect(mocks.requestOcrTicket).toHaveBeenCalledWith(expect.objectContaining({
            libraryId: 1, zoteroKey: 'SCAN', pageCount: 4, onRead: true,
        }));
        signals.settle(1, 'SCAN', { kind: 'ready' });
        expect(await preparing).toMatchObject({ reread: true });
    });

    it('joins the wait before queueing, so a job that settles during the enqueue is seen', async () => {
        mocks.requestOcrTicket.mockImplementation(async () => {
            signals.settle(1, 'SCAN', { kind: 'ready' });
            return { status: 'queued' };
        });
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toMatchObject({ reread: true });
    });

    it('shares one wait between concurrent reads of the same scan', async () => {
        const first = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        const second = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalledTimes(2));
        signals.settle(1, 'SCAN', { kind: 'ready' });
        expect(await first).toMatchObject({ reread: true });
        expect(await second).toMatchObject({ reread: true });
    });

    it('answers "being prepared" when the budget runs out, leaving the job running', async () => {
        vi.useFakeTimers();
        const preparing = prepareScanForRead({ item, pageCount: 449, waitMs: 1_000 });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await preparing).toEqual({ reread: false, message: SCAN_PREPARING_MESSAGE, started: true });
        expect(signals.hasWaiters()).toBe(false);
    });

    it('answers on time when queueing a new scan is slower than the wait', async () => {
        vi.useFakeTimers();
        let queued!: (ticket: unknown) => void;
        mocks.requestOcrTicket.mockReturnValue(new Promise((resolve) => { queued = resolve; }));
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 1_000 });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await preparing).toEqual({ reread: false, message: SCAN_REQUESTED_MESSAGE, started: true });
        queued({ status: 'queued' });
    });

    it('stops waiting, not the job, when the caller aborts', async () => {
        const controller = new AbortController();
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000, signals: [undefined, controller.signal] });
        await vi.waitFor(() => expect(signals.hasWaiters()).toBe(true));
        controller.abort();
        expect(await preparing).toEqual({ reread: false, message: SCAN_PREPARING_MESSAGE, started: true });
    });

    it('queues without waiting, and without awaiting the queueing, when there is no budget', async () => {
        mocks.requestOcrTicket.mockReturnValue(new Promise(() => undefined));
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 0 }))
            .toEqual({ reread: false, message: SCAN_REQUESTED_MESSAGE, started: true });
        expect(mocks.requestOcrTicket).toHaveBeenCalledTimes(1);
        expect(signals.hasWaiters()).toBe(false);
    });

    it('reports a permanent failure with its reason', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        signals.settle(1, 'SCAN', { kind: 'failed', reason: 'low_confidence: Recognition confidence too low' });
        expect(await preparing).toEqual({
            reread: false,
            message: 'OCR could not read it: the recognized text was too unreliable to use (low_confidence).',
            started: true,
        });
    });

    it('reports a failure recorded before the read without queueing', async () => {
        mocks.requestOcrTicket.mockResolvedValue({ status: 'failed', reason: 'ocr_page_cap: 600 pages' });
        expect(await prepareScanForRead({ item, pageCount: 600, waitMs: 60_000 })).toEqual({
            reread: false,
            message: 'OCR could not read it: it has more pages than OCR accepts (ocr_page_cap).',
            started: true,
        });
        expect(signals.hasWaiters()).toBe(false);
    });

    it('says OCR is unavailable without the entitlement, without queueing', async () => {
        mocks.hasOcrAccessFor.mockReturnValue(false);
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toEqual({
            reread: false,
            message: 'OCR is not available on this account, so its text cannot be read.',
            started: false,
        });
        expect(mocks.requestOcrTicket).not.toHaveBeenCalled();
        expect(signals.hasWaiters()).toBe(false);
    });

    it('says OCR is not available for an excluded library', async () => {
        mocks.requestOcrTicket.mockResolvedValue({ status: 'skipped', reason: 'out_of_scope' });
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toEqual({
            reread: false, message: 'OCR is not available for this library.', started: false,
        });
        expect(signals.hasWaiters()).toBe(false);
    });

    it('rereads after a job retired for another reason and explains it', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        signals.settle(1, 'SCAN', { kind: 'ended', reason: 'ocr_disabled' });
        expect(await preparing).toEqual({
            reread: true,
            message: 'OCR is temporarily unavailable; read it again later.',
            started: true,
        });
    });

    it('tells the reader to come back later when the job failed transiently', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        signals.settle(1, 'SCAN', { kind: 'transient', reason: 'ocr_backend_failed' });
        expect(await preparing).toEqual({
            reread: false, message: 'OCR hit a temporary error; read it again later.', started: true,
        });
    });

    it('answers at once after a transient failure, still queueing the read ticket', async () => {
        signals.settle(1, 'SCAN', { kind: 'transient', reason: 'ocr_backend_failed' });
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toEqual({
            reread: false, message: 'OCR hit a temporary error; read it again later.', started: true,
        });
        expect(mocks.requestOcrTicket).toHaveBeenCalledWith(expect.objectContaining({ onRead: true }));
        expect(signals.hasWaiters()).toBe(false);
    });

    it('does not read again when its library left the scope during the wait', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        signals.settle(1, 'SCAN', { kind: 'ended', reason: 'library_excluded' });
        expect(await preparing).toEqual({ reread: false, message: 'OCR is not available for this library.', started: true });
    });

    it('never throws when queueing fails', async () => {
        mocks.requestOcrTicket.mockRejectedValue(new Error('db closed'));
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 }))
            .toEqual({ reread: false, message: 'OCR could not be started for it.', started: false });
    });
});

describe('ocrJobSettlement', () => {
    it('maps queue outcomes to what waiting reads learn', () => {
        expect(ocrJobSettlement({ kind: 'complete', reason: 'ocr_ok' })).toEqual({ kind: 'ready' });
        expect(ocrJobSettlement({ kind: 'complete', reason: 'file_too_large' }))
            .toEqual({ kind: 'ended', reason: 'file_too_large' });
        expect(ocrJobSettlement({ kind: 'complete', reason: 'cache_budget_reached' })).toBeNull();
        expect(ocrJobSettlement({
            kind: 'failPermanent',
            failure: { fileHash: 'h', task: 'ocr', engineVersion: 'v', sourceType: 'zotero', sourceKey: 'k',
                error: 'ocr_page_cap: too long', terminalCode: 'ocr_failed_permanent' },
        } as any)).toEqual({ kind: 'failed', reason: 'ocr_page_cap: too long' });
        expect(ocrJobSettlement({ kind: 'retry', error: 'ocr_backend_failed: x', reason: 'ocr_backend_failed' }))
            .toEqual({ kind: 'transient', reason: 'ocr_backend_failed' });
        expect(ocrJobSettlement({ kind: 'defer', reason: 'ocr_polling' })).toBeNull();
        expect(ocrJobSettlement({ kind: 'release', reason: 'aborted' })).toBeNull();
    });
});

describe('ocrReadWaitMs', () => {
    it('uses the full budget without a deadline', () => {
        expect(ocrReadWaitMs()).toBe(OCR_READ_WAIT_BUDGET_MS);
    });

    it('stops in time to answer within the request deadline', () => {
        const startedAt = Date.now();
        const waitMs = ocrReadWaitMs({ startedAt, timeoutSeconds: 40 });
        expect(waitMs).toBeLessThanOrEqual(40_000 - OCR_READ_RESPONSE_RESERVE_MS);
        expect(waitMs).toBeGreaterThan(40_000 - OCR_READ_RESPONSE_RESERVE_MS - 1_000);
        expect(ocrReadWaitMs({ startedAt: startedAt - 60_000, timeoutSeconds: 40 })).toBe(0);
        expect(ocrReadWaitMs({ startedAt, timeoutSeconds: 180 })).toBe(OCR_READ_WAIT_BUDGET_MS);
    });
});

describe('describeOcrFailure', () => {
    it.each([
        ['ocr_page_limit: 600 pages exceeds OCR limit 500', 'it has more pages than OCR accepts (ocr_page_limit)'],
        ['encrypted_pdf: password', 'the PDF is encrypted (encrypted_pdf)'],
        ['not_pdf: wrong type', 'the file is not a valid PDF (not_pdf)'],
        ['ocr_no_text: OCR produced no usable text layer', 'OCR found no text in it (ocr_no_text)'],
        ['OCR geometry mismatch: page 0 rotation', 'the recognized pages did not match the original'],
        ['something else', 'something else'],
    ])('describes %s', (reason, description) => {
        expect(describeOcrFailure(reason)).toBe(description);
    });
});
