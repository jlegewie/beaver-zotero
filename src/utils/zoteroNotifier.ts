/** Collects the notifications of a batch of Zotero writes. */
export interface NotifierBatch {
    /**
     * Run one write (`saveTx` / `eraseTx`) with its own notifier queue. The
     * queue joins the batch only if the write resolves: a write that throws
     * has usually rolled back its transaction, so its queued events may
     * describe changes that were never stored.
     */
    write<T>(write: (notifierQueue: _ZoteroTypes.Notifier.Queue) => Promise<T>): Promise<T>;
}

/**
 * Run a batch of Zotero writes whose notifications are delivered together,
 * once the batch settles (also when it throws).
 *
 * Zotero awaits every notifier observer, in turn, before `saveTx()` returns,
 * and observers from other plugins can be slow (one waits 500 ms on every
 * added item). Each write keeps its own transaction, so a failed write leaves
 * the others in place, while the observers run once for the whole batch.
 */
export async function withNotifierBatch<T>(run: (batch: NotifierBatch) => Promise<T>): Promise<T> {
    const committed: _ZoteroTypes.Notifier.Queue[] = [];
    const batch: NotifierBatch = {
        async write(write) {
            const notifierQueue = new Zotero.Notifier.Queue();
            const result = await write(notifierQueue);
            committed.push(notifierQueue);
            return result;
        },
    };
    try {
        return await run(batch);
    } finally {
        if (committed.length) await Zotero.Notifier.commit(committed);
    }
}
