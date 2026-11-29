import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OcrCompletionSignals } from '../../../src/services/ocr/ocrCompletion';

describe('OcrCompletionSignals', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it('resolves every read waiting on the attachment with one settlement', async () => {
        const signals = new OcrCompletionSignals();
        const first = signals.wait(1, 'SCAN', { timeoutMs: 60_000 });
        const second = signals.wait(1, 'SCAN', { timeoutMs: 60_000 });
        signals.settle(1, 'SCAN', { kind: 'ready' });
        expect(await first).toEqual({ kind: 'ready' });
        expect(await second).toEqual({ kind: 'ready' });
        expect(signals.hasWaiters()).toBe(false);
    });

    it('keeps attachments apart', async () => {
        const signals = new OcrCompletionSignals();
        const other = signals.wait(1, 'OTHER', { timeoutMs: 1_000 });
        signals.settle(1, 'SCAN', { kind: 'failed', reason: 'low_confidence: unreliable' });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await other).toEqual({ kind: 'timeout' });
    });

    it('times out one read without ending the wait of another', async () => {
        const signals = new OcrCompletionSignals();
        const short = signals.wait(1, 'SCAN', { timeoutMs: 1_000 });
        const long = signals.wait(1, 'SCAN', { timeoutMs: 60_000 });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await short).toEqual({ kind: 'timeout' });
        expect(signals.hasWaiters()).toBe(true);
        signals.settle(1, 'SCAN', { kind: 'ready' });
        expect(await long).toEqual({ kind: 'ready' });
    });

    it('ends the wait when the caller aborts', async () => {
        const signals = new OcrCompletionSignals();
        const controller = new AbortController();
        const waiting = signals.wait(1, 'SCAN', { timeoutMs: 60_000, signal: controller.signal });
        controller.abort();
        expect(await waiting).toEqual({ kind: 'aborted' });
        expect(signals.hasWaiters()).toBe(false);
    });

    it('answers at once for an aborted signal or no budget', async () => {
        const signals = new OcrCompletionSignals();
        const controller = new AbortController();
        controller.abort();
        expect(await signals.wait(1, 'SCAN', { timeoutMs: 60_000, signal: controller.signal })).toEqual({ kind: 'aborted' });
        expect(await signals.wait(1, 'SCAN', { timeoutMs: 0 })).toEqual({ kind: 'timeout' });
        expect(signals.hasWaiters()).toBe(false);
    });

    it('ignores a settlement nobody waits for, so a later read waits for its own job', async () => {
        const signals = new OcrCompletionSignals();
        signals.settle(1, 'SCAN', { kind: 'ready' });
        const waiting = signals.wait(1, 'SCAN', { timeoutMs: 1_000 });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await waiting).toEqual({ kind: 'timeout' });
    });

    it('tells listeners when a read starts waiting', () => {
        const signals = new OcrCompletionSignals();
        const listener = vi.fn();
        const stop = signals.onWaiterAdded(listener);
        void signals.wait(1, 'SCAN', { timeoutMs: 1_000 });
        expect(listener).toHaveBeenCalledTimes(1);
        stop();
        void signals.wait(1, 'SCAN', { timeoutMs: 1_000 });
        expect(listener).toHaveBeenCalledTimes(1);
    });

    it('remembers a transient failure until the next attempt or another outcome', () => {
        const signals = new OcrCompletionSignals();
        signals.settle(1, 'SCAN', { kind: 'transient', reason: 'ocr_backend_failed' });
        expect(signals.failedTransiently(1, 'SCAN')).toBe(true);
        expect(signals.failedTransiently(1, 'OTHER')).toBe(false);
        signals.attemptStarted(1, 'SCAN');
        expect(signals.failedTransiently(1, 'SCAN')).toBe(false);
        signals.settle(1, 'SCAN', { kind: 'transient', reason: 'ocr_backend_failed' });
        signals.settle(1, 'SCAN', { kind: 'ready' });
        expect(signals.failedTransiently(1, 'SCAN')).toBe(false);
    });

    it('settles only the waits of libraries that left the scope', async () => {
        const signals = new OcrCompletionSignals();
        const excluded = signals.wait(2, 'SCAN', { timeoutMs: 60_000 });
        const kept = signals.wait(1, 'SCAN', { timeoutMs: 1_000 });
        signals.settleOutOfScope((libraryId) => libraryId === 1, { kind: 'ended', reason: 'library_excluded' });
        expect(await excluded).toEqual({ kind: 'ended', reason: 'library_excluded' });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await kept).toEqual({ kind: 'timeout' });
    });
});
