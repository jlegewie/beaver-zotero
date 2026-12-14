import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ requestOcrTicket: vi.fn(), hasOcrAccessFor: vi.fn() }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/ocr/enqueueOcr', () => ({
    requestOcrTicket: mocks.requestOcrTicket,
    hasOcrAccessFor: mocks.hasOcrAccessFor,
}));

import { OcrCompletionSignals } from '../../../src/services/ocr/ocrCompletion';
import {
    ocrJobSettlement,
    ocrReadWaitMs,
    prepareScanForRead,
    scanAttachmentStatus,
    scanOcrEligibility,
    scanReasonForModel,
    scanReasonText,
    waitForHandedOffOcr,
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
    (globalThis as any).Zotero.Beaver = {
        ocrCompletions: signals,
        hasOcrEntitlement: true,
        ocrConsented: true,
        ocrMaxPages: 500,
        libraryScopeInitialized: true,
        searchableLibraryIds: [1],
    };
    mocks.requestOcrTicket.mockResolvedValue({ status: 'queued' });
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
        expect(await preparing).toEqual({ reread: false, ocrReason: 'failed' });
        expect(signals.hasWaiters()).toBe(false);
    });

    it('answers on time when queueing a new scan is slower than the wait', async () => {
        vi.useFakeTimers();
        let queued!: (ticket: unknown) => void;
        mocks.requestOcrTicket.mockReturnValue(new Promise((resolve) => { queued = resolve; }));
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 1_000 });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await preparing).toEqual({ reread: false, ocrReason: 'failed' });
        queued({ status: 'queued' });
    });

    it('stops waiting, not the job, when the caller aborts', async () => {
        const controller = new AbortController();
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000, signals: [undefined, controller.signal] });
        await vi.waitFor(() => expect(signals.hasWaiters()).toBe(true));
        controller.abort();
        expect(await preparing).toEqual({ reread: false, ocrReason: 'failed' });
    });

    it('queues without waiting, and without awaiting the queueing, when there is no budget', async () => {
        mocks.requestOcrTicket.mockReturnValue(new Promise(() => undefined));
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 0 }))
            .toEqual({ reread: false, ocrReason: 'failed' });
        expect(mocks.requestOcrTicket).toHaveBeenCalledTimes(1);
        expect(signals.hasWaiters()).toBe(false);
    });

    it('reports a permanent failure as failed', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        signals.settle(1, 'SCAN', { kind: 'failed', reason: 'low_confidence: Recognition confidence too low' });
        expect(await preparing).toEqual({ reread: false, ocrReason: 'failed' });
    });

    it('reports a failure recorded before the read as failed, without waiting', async () => {
        mocks.requestOcrTicket.mockResolvedValue({ status: 'failed', reason: 'ocr_page_cap: 600 pages' });
        expect(await prepareScanForRead({ item, pageCount: 400, waitMs: 60_000 })).toEqual({ reread: false, ocrReason: 'failed' });
        expect(signals.hasWaiters()).toBe(false);
    });

    it('says OCR is not available without the entitlement, without queueing', async () => {
        (Zotero.Beaver as any).hasOcrEntitlement = false;
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toEqual({ reread: false, ocrReason: 'not_available' });
        expect(mocks.requestOcrTicket).not.toHaveBeenCalled();
        expect(signals.hasWaiters()).toBe(false);
    });

    it('does not send a scan without the OCR upload consent', async () => {
        (Zotero.Beaver as any).ocrConsented = false;
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toEqual({ reread: false, ocrReason: 'off' });
        expect(mocks.requestOcrTicket).not.toHaveBeenCalled();
    });

    it('does not queue a scan over the page limit', async () => {
        expect(await prepareScanForRead({ item, pageCount: 501, waitMs: 60_000 })).toEqual({ reread: false, ocrReason: 'too_many_pages' });
        expect(mocks.requestOcrTicket).not.toHaveBeenCalled();
    });

    it('hands the wait off once a ticket is queued, without waiting itself', async () => {
        const preparation = await prepareScanForRead({ item, pageCount: 4, waitMs: 5_000, handoff: true });
        expect(preparation).toMatchObject({ reread: false });
        expect(preparation.pendingJobId).toMatch(/^1:SCAN@\d+$/);
        expect(signals.hasWaiters()).toBe(false);
    });

    it('answers a hand-off with the failure when no ticket could be queued', async () => {
        mocks.requestOcrTicket.mockResolvedValue({ status: 'failed', reason: 'low_confidence: too low' });
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 5_000, handoff: true }))
            .toEqual({ reread: false, ocrReason: 'failed' });
    });

    it('does not hand off when queueing outlasts the request deadline', async () => {
        vi.useFakeTimers();
        mocks.requestOcrTicket.mockReturnValue(new Promise(() => undefined));
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 1_000, handoff: true });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await preparing).toEqual({ reread: false, ocrReason: 'failed' });
    });

    it.each([
        [{ kind: 'ended', reason: 'ocr_disabled' }, 'failed'],
        [{ kind: 'failed', reason: 'low_confidence: too low' }, 'failed'],
        [{ kind: 'ended', reason: 'library_excluded' }, 'not_available'],
    ] as const)('reports how a handed-off job ended on the follow-up read, without queueing again: %j', async (settlement, ocrReason) => {
        signals.settle(1, 'SCAN', settlement);
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 0, afterHandoff: true })).toEqual({ reread: false, ocrReason });
        expect(mocks.requestOcrTicket).not.toHaveBeenCalled();
    });

    it('does not let an earlier outcome answer a fresh read', async () => {
        signals.settle(1, 'SCAN', { kind: 'ended', reason: 'library_excluded' });
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 0 })).toEqual({ reread: false, ocrReason: 'failed' });
        expect(mocks.requestOcrTicket).toHaveBeenCalled();
    });

    it.each(['no_access', 'out_of_scope'] as const)('says OCR is not available when the ticket is refused as %s', async (reason) => {
        mocks.requestOcrTicket.mockResolvedValue({ status: 'skipped', reason });
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toEqual({ reread: false, ocrReason: 'not_available' });
        expect(signals.hasWaiters()).toBe(false);
        mocks.requestOcrTicket.mockResolvedValue({ status: 'skipped', reason });
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 5_000, handoff: true }))
            .toEqual({ reread: false, ocrReason: 'not_available' });
    });

    it('rereads after a job retired for another reason, failed if there is still no text', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        signals.settle(1, 'SCAN', { kind: 'ended', reason: 'ocr_disabled' });
        expect(await preparing).toEqual({ reread: true, ocrReason: 'failed' });
    });

    it('reports a transient failure during the wait as failed', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        signals.settle(1, 'SCAN', { kind: 'transient', reason: 'ocr_backend_failed' });
        expect(await preparing).toEqual({ reread: false, ocrReason: 'failed' });
    });

    it('answers at once after a transient failure, still queueing the read ticket', async () => {
        signals.settle(1, 'SCAN', { kind: 'transient', reason: 'ocr_backend_failed' });
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toEqual({ reread: false, ocrReason: 'failed' });
        expect(mocks.requestOcrTicket).toHaveBeenCalledWith(expect.objectContaining({ onRead: true }));
        expect(signals.hasWaiters()).toBe(false);
    });

    it('does not read again when its library left the scope during the wait', async () => {
        const preparing = prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 });
        await vi.waitFor(() => expect(mocks.requestOcrTicket).toHaveBeenCalled());
        signals.settle(1, 'SCAN', { kind: 'ended', reason: 'library_excluded' });
        expect(await preparing).toEqual({ reread: false, ocrReason: 'not_available' });
    });

    it('never throws when queueing fails', async () => {
        mocks.requestOcrTicket.mockRejectedValue(new Error('db closed'));
        expect(await prepareScanForRead({ item, pageCount: 4, waitMs: 60_000 })).toEqual({ reread: false, ocrReason: 'failed' });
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

describe('scanOcrEligibility', () => {
    it('checks that OCR is offered and the library scope, then the page limit, the plan and consent', () => {
        (Zotero.Beaver as any).ocrConsented = false;
        expect(scanOcrEligibility(1, 501)).toEqual({ eligible: false, reason: 'too_many_pages' });
        expect(scanOcrEligibility(1, 4)).toEqual({ eligible: false, reason: 'off' });
        expect(scanOcrEligibility(2, 501)).toEqual({ eligible: false, reason: 'not_available' });
        (Zotero.Beaver as any).ocrMaxPages = null;
        expect(scanOcrEligibility(1, 501)).toEqual({ eligible: false, reason: 'not_available' });
    });

    it('without the plan, names only scans within the limit not available', () => {
        // OCR is offered with a limit, but the plan doesn't include it.
        (Zotero.Beaver as any).hasOcrEntitlement = false;
        (Zotero.Beaver as any).ocrConsented = false;
        expect(scanOcrEligibility(1, 4)).toEqual({ eligible: false, reason: 'not_available' });
        expect(scanOcrEligibility(1, null)).toEqual({ eligible: false, reason: 'not_available' });
        expect(scanOcrEligibility(1, 501)).toEqual({ eligible: false, reason: 'too_many_pages' });
    });

    it('allows a consented scan within the limit, and one whose page count is unknown', () => {
        expect(scanOcrEligibility(1, 500)).toEqual({ eligible: true });
        expect(scanOcrEligibility(1, null)).toEqual({ eligible: true });
    });
});

describe('scanAttachmentStatus', () => {
    it('lists an eligible scan as readable', async () => {
        expect(await scanAttachmentStatus(1, 'SCAN', 4)).toEqual({ page_count: 4, status: 'readable' });
    });

    it('carries the reason, and no status_reason, for an ineligible scan', async () => {
        (Zotero.Beaver as any).ocrConsented = false;
        expect(await scanAttachmentStatus(1, 'SCAN', 4)).toEqual({
            page_count: 4, status: 'unreadable', status_code: 'pdf_needs_ocr', ocr_reason: 'off',
        });
        expect(await scanAttachmentStatus(1, 'SCAN', 600)).toMatchObject({ ocr_reason: 'too_many_pages' });
    });

    it('reports a permanent OCR failure recorded for the file as failed', async () => {
        (globalThis as any).Zotero.Beaver.db = {
            getAttachmentProcessingState: vi.fn().mockResolvedValue({ ocrStatus: 'failed', fileHash: 'h' }),
            isDocumentProcessingPermanentlyFailed: vi.fn().mockResolvedValue(true),
        };
        expect(await scanAttachmentStatus(1, 'SCAN', 4)).toEqual({
            page_count: 4, status: 'unreadable', status_code: 'pdf_needs_ocr', ocr_reason: 'failed',
        });
    });
});

describe('scanReasonText', () => {
    it.each([
        ['off', 4, 'This PDF is a scan without a text layer. Reading scanned PDFs with OCR is turned off; it can be turned on in Beaver Settings → Libraries & Files.'],
        ['not_available', 4, 'This PDF is a scan without a text layer, and OCR is not available for it.'],
        ['too_many_pages', 600, 'This PDF is a scan without a text layer, and OCR is not available for it: it has 600 pages, more than the 500 pages OCR accepts.'],
        ['too_many_pages', null, 'This PDF is a scan without a text layer, and OCR is not available for it: it has more pages than the 500 pages OCR accepts.'],
        ['failed', 4, 'This PDF is a scan without a text layer, and OCR could not provide its text.'],
        [undefined, 4, 'This PDF is a scan without a text layer.'],
    ] as const)('words %s', (reason, pageCount, text) => {
        expect(scanReasonText(reason, pageCount)).toBe(text);
    });
});

describe('scanReasonForModel', () => {
    it('adds the text-layer fix where OCR will not read the scan, not where turning it on would', () => {
        const advice = ' To let Beaver read its full text, the user can add a text layer to the PDF with an OCR app.';
        for (const reason of ['too_many_pages', 'not_available', 'failed'] as const) {
            expect(scanReasonForModel(reason, 600)).toBe(scanReasonText(reason, 600) + advice);
        }
        expect(scanReasonForModel('off', 4)).toBe(scanReasonText('off', 4));
        expect(scanReasonForModel(undefined, 4)).toBe(scanReasonText(undefined, 4));
    });
});

describe('waitForHandedOffOcr', () => {
    it('answers done at once when the job settled after the hand-off, before the wait began', async () => {
        const handedOffAt = Date.now();
        signals.settle(1, 'SCAN', { kind: 'ready' });
        expect(await waitForHandedOffOcr(`1:SCAN@${handedOffAt}`, 60_000)).toBe('done');
    });

    it('waits for the job, and answers running at the deadline or when the run stops', async () => {
        const id = `1:SCAN@${Date.now() + 1}`;
        const waiting = waitForHandedOffOcr(id, 60_000);
        await vi.waitFor(() => expect(signals.hasWaiters()).toBe(true));
        signals.settle(1, 'SCAN', { kind: 'failed', reason: 'x' });
        expect(await waiting).toBe('done');

        vi.useFakeTimers();
        const timedOut = waitForHandedOffOcr(`1:SCAN@${Date.now() + 1}`, 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await timedOut).toBe('running');
        vi.useRealTimers();

        const stop = new AbortController();
        const stopped = waitForHandedOffOcr(`1:SCAN@${Date.now() + 1}`, 60_000, [undefined, stop.signal]);
        stop.abort();
        expect(await stopped).toBe('running');
    });

    it('does not know ids it did not issue', async () => {
        expect(await waitForHandedOffOcr('job-123', 1_000)).toBe('not_found');
    });
});
