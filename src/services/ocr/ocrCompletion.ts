/**
 * Awaitable completion signal for an attachment's OCR queue job.
 *
 * Reads that find a scan join the signal for that attachment and wait on it
 * with their own budget and abort signal. The background dispatcher settles it
 * when the attachment's `document_ocr` job leaves the queue (OCR text cached,
 * permanent failure, or retired for another reason) or fails transiently,
 * since a retry backs off longer than any read waits. One shared
 * promise per attachment, so concurrent reads of the same scan share one wait.
 *
 * Owned by the plugin realm (`Zotero.Beaver.ocrCompletions`): the dispatcher
 * and every read path reach the same instance whichever bundle they run in.
 */

/** How an attachment's OCR job left the queue. */
export type OcrJobSettlement =
    /** OCR text was extracted and cached against the original attachment. */
    | { kind: 'ready' }
    /** OCR failed permanently; `reason` is the recorded failure detail. */
    | { kind: 'failed'; reason: string }
    /** The job was retired without OCR text (file gone, excluded, not needed, …). */
    | { kind: 'ended'; reason: string }
    /** The job hit a transient error; it retries later or was dead-lettered. */
    | { kind: 'transient'; reason: string };

export type OcrWaitResult =
    | OcrJobSettlement
    /** The wait budget ran out; the job keeps running. */
    | { kind: 'timeout' }
    /** The caller's signal aborted the wait; the job keeps running. */
    | { kind: 'aborted' };

interface PendingSignal {
    libraryId: number;
    promise: Promise<OcrJobSettlement>;
    resolve: (settlement: OcrJobSettlement) => void;
    waiters: number;
}

/** How long a settlement is remembered for a wait that starts after it. */
const SETTLED_RETENTION_MS = 10 * 60_000;

function attachmentKey(libraryId: number, zoteroKey: string): string {
    return `${libraryId}-${zoteroKey}`;
}

export class OcrCompletionSignals {
    private readonly pending = new Map<string, PendingSignal>();
    private readonly waiterListeners = new Set<() => void>();
    /**
     * Attachments whose last OCR attempt failed transiently, until the next
     * attempt starts. A read then answers at once instead of waiting through
     * the retry's backoff.
     */
    private readonly transientFailures = new Set<string>();
    /** Each attachment's last OCR settlement and when, for reads that come after it. */
    private readonly lastSettled = new Map<string, { at: number; settlement: OcrJobSettlement }>();

    /**
     * Wait for the attachment's OCR job to settle, at most `timeoutMs`. Never
     * rejects. Leaving the wait (timeout or abort) does not affect the job.
     */
    wait(
        libraryId: number,
        zoteroKey: string,
        options: { timeoutMs: number; signal?: AbortSignal },
    ): Promise<OcrWaitResult> {
        if (options.signal?.aborted) return Promise.resolve({ kind: 'aborted' });
        if (options.timeoutMs <= 0) return Promise.resolve({ kind: 'timeout' });
        const key = attachmentKey(libraryId, zoteroKey);
        let entry = this.pending.get(key);
        if (!entry) {
            let resolve!: (settlement: OcrJobSettlement) => void;
            const promise = new Promise<OcrJobSettlement>((r) => { resolve = r; });
            entry = { libraryId, promise, resolve, waiters: 0 };
            this.pending.set(key, entry);
        }
        const joined = entry;
        joined.waiters += 1;
        for (const listener of this.waiterListeners) listener();

        return new Promise<OcrWaitResult>((resolve) => {
            let done = false;
            const finish = (result: OcrWaitResult) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                options.signal?.removeEventListener('abort', onAbort);
                joined.waiters -= 1;
                // A signal nobody waits on is dropped; a later read joins a new one.
                if (joined.waiters === 0 && this.pending.get(key) === joined) {
                    this.pending.delete(key);
                }
                resolve(result);
            };
            const onAbort = () => finish({ kind: 'aborted' });
            const timer = setTimeout(() => finish({ kind: 'timeout' }), options.timeoutMs);
            options.signal?.addEventListener('abort', onAbort, { once: true });
            void joined.promise.then(finish);
        });
    }

    /** Settle every wait on the attachment's OCR job, and remember a transient failure. */
    settle(libraryId: number, zoteroKey: string, settlement: OcrJobSettlement): void {
        const key = attachmentKey(libraryId, zoteroKey);
        if (settlement.kind === 'transient') this.transientFailures.add(key);
        else this.transientFailures.delete(key);
        this.recordSettled(key, settlement);
        const entry = this.pending.get(key);
        if (!entry) return;
        this.pending.delete(key);
        entry.resolve(settlement);
    }

    /** Settle the waits on attachments of libraries `inScope` no longer allows. */
    settleOutOfScope(inScope: (libraryId: number) => boolean, settlement: OcrJobSettlement): void {
        for (const [key, entry] of [...this.pending]) {
            if (inScope(entry.libraryId)) continue;
            this.pending.delete(key);
            this.recordSettled(key, settlement);
            entry.resolve(settlement);
        }
    }

    /** True when the attachment's OCR job settled at or after `since`. */
    settledSince(libraryId: number, zoteroKey: string, since: number): boolean {
        return (this.lastSettled.get(attachmentKey(libraryId, zoteroKey))?.at ?? -1) >= since;
    }

    /** The attachment's OCR settlement within the last `withinMs`, if any. */
    recentSettlement(libraryId: number, zoteroKey: string, withinMs: number): OcrJobSettlement | null {
        const last = this.lastSettled.get(attachmentKey(libraryId, zoteroKey));
        return last && Date.now() - last.at <= withinMs ? last.settlement : null;
    }

    private recordSettled(key: string, settlement: OcrJobSettlement): void {
        const now = Date.now();
        // Only reads shortly after a settlement look these up.
        for (const [other, last] of this.lastSettled) {
            if (now - last.at > SETTLED_RETENTION_MS) this.lastSettled.delete(other);
        }
        this.lastSettled.set(key, { at: now, settlement });
    }

    /** A new OCR attempt for the attachment started. */
    attemptStarted(libraryId: number, zoteroKey: string): void {
        this.transientFailures.delete(attachmentKey(libraryId, zoteroKey));
    }

    /** True when the attachment's last OCR attempt failed transiently and none has started since. */
    failedTransiently(libraryId: number, zoteroKey: string): boolean {
        return this.transientFailures.has(attachmentKey(libraryId, zoteroKey));
    }

    /** True while any read waits for an OCR job. */
    hasWaiters(): boolean {
        return this.pending.size > 0;
    }

    /** Called whenever a read starts waiting, so pollers can speed up. */
    onWaiterAdded(listener: () => void): () => void {
        this.waiterListeners.add(listener);
        return () => this.waiterListeners.delete(listener);
    }
}
