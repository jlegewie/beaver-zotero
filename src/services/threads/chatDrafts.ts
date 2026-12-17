import type { UnsentDraft } from '../agentRuns/unsentMessages';

export const DRAFTS_CHANGED = 'chat-drafts:changed';

/** A composition parked by a window. A first message has no server id. */
export interface ChatDraft {
    id: string;
    threadId: string | null;
    windowId: string;
    userId: string;
    message: UnsentDraft;
}

export interface DeletedDraft {
    record: ChatDraft;
    older: Set<string>;
}

export type DraftStorageError = 'read' | 'write' | 'damaged';

function isDraft(value: ChatDraft): boolean {
    const message = value?.message;
    return !!value && typeof value.id === 'string' && typeof value.windowId === 'string' && typeof value.userId === 'string'
        && (value.threadId === null || typeof value.threadId === 'string')
        && typeof message?.content === 'string'
        && [message.items, message.pills, message.collections, message.automaticCollections,
            message.automaticItemKeys, message.views, message.files, message.fileKeys].every(Array.isArray)
        && [message.collections, message.automaticCollections, message.views]
            .every(entries => entries.every(entry => typeof entry?.name === 'string'))
        && message.pills.every(entry => !!entry && typeof entry === 'object')
        && (!message.readerAction || (Number.isInteger(message.readerAction.item?.libraryId)
            && typeof message.readerAction.item?.key === 'string'))
        && message.files.length === 0 && message.fileKeys?.every(key => typeof key === 'string') === true
        && message.items.every(item => Number.isInteger(item?.libraryId) && typeof item.key === 'string');
}

/**
 * Only parked drafts are shared. Opening one takes it into that window's
 * composer. Saving two windows' replies to the same chat keeps both intact.
 * Writes run in order in the plugin realm, even after the window closes.
 */
export class ChatDrafts {
    private records: ChatDraft[] = [];
    private pending = Promise.resolve();
    private loadError: 'read' | 'damaged' | null = null;
    private writeFailed = false;

    get storageError(): DraftStorageError | null {
        return this.writeFailed ? 'write' : this.loadError;
    }

    private get path(): string {
        return PathUtils.join(Zotero.Profile.dir, 'beaver-chat-drafts.json');
    }

    async load(): Promise<void> {
        try {
            if (!await IOUtils.exists(this.path)) return;
            const text = await IOUtils.readUTF8(this.path);
            try {
                const stored = JSON.parse(text);
                if (!Array.isArray(stored)) throw new Error('Invalid draft file');
                this.records = stored.filter(isDraft);
                if (this.records.length !== stored.length) this.loadError = 'damaged';
            } catch {
                // Keep the original for recovery, and let later drafts save normally.
                this.loadError = 'damaged';
            }
            if (this.loadError === 'damaged') {
                const backup = this.path + '.' + Date.now() + '.corrupt';
                if (this.records.length) await IOUtils.copy(this.path, backup, { noOverwrite: true });
                else await IOUtils.move(this.path, backup, { noOverwrite: true });
            }
        } catch {
            // Do not overwrite an unreadable file with an empty list.
            this.loadError = 'read';
        }
    }

    list(userId: string | null): ChatDraft[] {
        return this.records.filter(record => record.userId === userId);
    }

    save(userId: string, windowId: string, threadId: string | null, message: UnsentDraft): ChatDraft {
        // Copy plain data into the plugin realm. File records can contain
        // local paths and are resolved again by key when the draft opens.
        const copy = JSON.parse(JSON.stringify(message));
        const record = { id: crypto.randomUUID(), userId, windowId, threadId, message: copy };
        this.records.unshift(record);
        this.changed();
        return record;
    }

    /** Delete only the first messages selected in this window, in one write. */
    discard(records: ChatDraft[]): DeletedDraft[] {
        const userId = records[0]?.userId;
        const selected = new Set(records.filter(r => r.userId === userId && r.threadId === null));
        const deleted: DeletedDraft[] = [];
        const older = new Set<string>();
        // Undo works newest first within a batch. Keep all surviving older
        // neighbors because another window may open the very next one.
        for (let i = this.records.length - 1; i >= 0; i--) {
            const record = this.records[i];
            if (record.threadId !== null || record.userId !== userId) continue;
            if (selected.has(record)) deleted.push({ record, older: new Set(older) });
            else older.add(record.id);
        }
        if (!deleted.length) return [];
        this.records = this.records.filter(record => !selected.has(record));
        this.changed();
        return deleted;
    }

    /** Reverse deletion order so adjacent rows find their original neighbors. */
    undo(deleted: DeletedDraft[]): void {
        for (const { record, older } of [...deleted].reverse()) {
            if (this.records.some(r => r.id === record.id)) continue;
            const index = this.records.findIndex(r => older.has(r.id));
            this.records.splice(index < 0 ? this.records.length : index, 0, record);
        }
        this.changed();
    }

    /** Compare by identity so two windows cannot open or discard the same draft. */
    remove(record: ChatDraft): boolean {
        const index = this.records.indexOf(record);
        if (index === -1) return false;
        this.records.splice(index, 1);
        this.changed();
        return true;
    }

    /** A first turn can receive its chat id after its window has moved on. */
    nameChat(sessionId: string, threadId: string): void {
        let named = false;
        for (const [index, record] of this.records.entries()) {
            if (record.threadId || record.message.sessionId !== sessionId) continue;
            this.records[index] = { ...record, threadId };
            named = true;
        }
        if (named) this.changed();
    }

    /** A deletion elsewhere must not silently discard work saved only here. */
    chatDeleted(threadId: string, deletedHere: boolean): void {
        if (!this.records.some(r => r.threadId === threadId)) return;
        this.records = deletedHere
            ? this.records.filter(r => r.threadId !== threadId)
            : this.records.map(r => r.threadId === threadId ? { ...r, threadId: null } : r);
        this.changed();
    }

    flush(): Promise<void> {
        return this.pending;
    }

    private changed(): void {
        this.pending = this.pending.then(async () => {
            if (this.loadError === 'read') return;
            const failedBefore = this.writeFailed;
            try {
                const path = this.path;
                if (this.records.length) {
                    await IOUtils.writeUTF8(path, JSON.stringify(this.records), { tmpPath: path + '.tmp' });
                } else {
                    await IOUtils.remove(path, { ignoreAbsent: true });
                }
                this.writeFailed = false;
            } catch {
                this.writeFailed = true;
            }
            if (failedBefore !== this.writeFailed) Zotero.Beaver.runtime?.publish(DRAFTS_CHANGED, undefined);
        });
        Zotero.Beaver.runtime?.publish(DRAFTS_CHANGED, undefined);
    }

}
