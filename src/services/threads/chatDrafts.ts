import type { UnsentDraft } from '../agentRuns/unsentMessages';

export const DRAFTS_CHANGED = 'chat-drafts:changed';

/** Only this index is shared with windows. The composition stays in SQLite. */
export interface ChatDraft {
    id: string;
    userId: string;
    threadId: string | null;
    sessionId?: string;
    preview: string;
}

type Query = (sql: string, params?: readonly unknown[], options?: { onRow(row: any): void }) => Promise<unknown>;

export class ChatDraftStore {
    private records: ChatDraft[] = [];
    private taking = new Set<string>();
    private pending = Promise.resolve();
    storageError: 'read' | 'write' | null = null;

    constructor(private query: Query) {}

    async init(): Promise<void> {
        await this.query(`CREATE TABLE IF NOT EXISTS chat_drafts (
            id TEXT PRIMARY KEY, profile TEXT NOT NULL, account TEXT NOT NULL,
            thread_id TEXT, session_id TEXT, preview TEXT NOT NULL, content TEXT NOT NULL, context TEXT NOT NULL,
            discarded INTEGER NOT NULL DEFAULT 0,
            UNIQUE(profile, account, thread_id)
        )`);
        // Undo is only offered in the window that deleted these first messages.
        await this.query('DELETE FROM chat_drafts WHERE profile=? AND discarded=1', [Zotero.Profile.dir]);
        await this.refresh();
    }

    private async refresh(): Promise<void> {
        const records: ChatDraft[] = [];
        await this.query(`SELECT id, account, thread_id, session_id, CASE WHEN thread_id IS NULL THEN preview ELSE '' END
            FROM chat_drafts WHERE profile=? AND discarded=0 ORDER BY rowid DESC`, [Zotero.Profile.dir], {
            onRow(row) {
                const col = (i: number) => row.getResultByIndex(i);
                records.push({ id: col(0), userId: col(1), threadId: col(2), sessionId: col(3) ?? undefined,
                    preview: col(4) });
            },
        });
        this.records = records.filter(record => !this.taking.has(record.id));
    }

    list(userId: string | null): ChatDraft[] {
        return this.records.filter(record => record.userId === userId);
    }

    async search(userId: string, text: string): Promise<Set<string>> {
        const ids = new Set<string>();
        await this.query(`SELECT id FROM chat_drafts WHERE profile=? AND account=? AND thread_id IS NULL
            AND discarded=0 AND instr(lower(content), lower(?)) > 0`, [Zotero.Profile.dir, userId, text], {
            onRow: row => ids.add(row.getResultByIndex(0)),
        });
        return ids;
    }

    async read(record: ChatDraft): Promise<UnsentDraft | undefined> {
        let result: UnsentDraft | undefined;
        try {
            await this.query(`SELECT content, context FROM chat_drafts
                WHERE profile=? AND account=? AND id=? AND discarded=0`, [Zotero.Profile.dir, record.userId, record.id], {
                onRow(row) {
                    result = { ...JSON.parse(row.getResultByIndex(1)), content: row.getResultByIndex(0) };
                },
            });
        } catch {
            this.storageError = 'read';
            this.publish();
        }
        return result;
    }

    async save(userId: string, threadId: string | null, message: UnsentDraft): Promise<ChatDraft | undefined> {
        // Snapshot before the originating window can close. Never replace another editor's work.
        const { content, sessionId, ...context } = message;
        const id = crypto.randomUUID();
        const args = [id, Zotero.Profile.dir, userId, threadId, sessionId ?? null,
            content.trimStart().slice(0, 512).replace(/\s+/g, ' ').trimEnd().slice(0, 120),
            content, JSON.stringify(context)];
        const saved = await this.write(async () => {
            await this.removeTaken();
            await this.query(`INSERT INTO chat_drafts
                (id,profile,account,thread_id,session_id,preview,content,context) VALUES (?,?,?,?,?,?,?,?)`, args);
        });
        return saved ? this.records.find(r => r.id === id) : undefined;
    }

    /** A first turn can receive its chat id after its window has moved on. */
    nameChat(sessionId: string, threadId: string): void {
        void this.write(() => this.query(`UPDATE chat_drafts SET thread_id=?, session_id=NULL
            WHERE profile=? AND session_id=? AND discarded=0`, [threadId, Zotero.Profile.dir, sessionId]));
    }

    chatDeleted(userId: string, threadId: string, deletedHere: boolean): void {
        const action = deletedHere ? 'DELETE FROM chat_drafts' : 'UPDATE chat_drafts SET thread_id=NULL';
        void this.write(() => this.query(action + ' WHERE profile=? AND account=? AND thread_id=?', [Zotero.Profile.dir, userId, threadId]));
    }

    /** Claim synchronously at navigation commit. Other windows may have read the same row. */
    take(record: ChatDraft): boolean {
        if (!this.has(record)) return false;
        this.taking.add(record.id);
        this.records = this.records.filter(r => r.id !== record.id);
        this.publish();
        void this.write(() => this.removeTaken());
        return true;
    }

    // The composer owns a restored draft. If SQLite was busy, retry before
    // saving edits so the old copy cannot compete with its replacement.
    private async removeTaken(): Promise<void> {
        for (const id of this.taking) {
            await this.query('DELETE FROM chat_drafts WHERE id=?', [id]);
            this.taking.delete(id);
        }
    }

    private has(record: ChatDraft): boolean {
        return this.records.some(r => r.id === record.id && r.userId === record.userId && r.threadId === record.threadId);
    }

    /** Keep the original rows in place during Undo, including their order and large bodies. */
    changeFirstMessages(records: ChatDraft[], action: 'discard' | 'undo' | 'expire'): Promise<boolean> {
        const userId = records[0]?.userId;
        const ids = records.filter(r => r.threadId === null && r.userId === userId).map(r => r.id);
        if (!ids.length) return Promise.resolve(false);
        const statement = action === 'expire' ? 'DELETE FROM chat_drafts' :
            'UPDATE chat_drafts SET discarded=' + (action === 'discard' ? 1 : 0);
        return this.write(() => this.query(`${statement} WHERE profile=? AND account=? AND thread_id IS NULL
            AND discarded=? AND id IN (SELECT value FROM json_each(?))`,
        [Zotero.Profile.dir, userId, action === 'discard' ? 0 : 1, JSON.stringify(ids)]));
    }

    async flush(): Promise<void> {
        await this.pending;
        // A sent or cleared draft won't have another save to retry its deletion.
        if (this.taking.size) await this.write(() => this.removeTaken());
    }

    private publish(): void {
        Zotero.Beaver?.runtime?.publish(DRAFTS_CHANGED, undefined);
    }

    private write(work: () => Promise<unknown>): Promise<boolean> {
        const result = this.pending.then(async () => {
            try {
                await work();
                await this.refresh();
                this.storageError = null;
                return true;
            } catch {
                // Database errors can include bound parameters. Never log the draft.
                Zotero.logError?.(new Error('Could not update local chat drafts'));
                this.storageError = 'write';
                return false;
            } finally {
                this.publish();
            }
        });
        this.pending = result.then(() => {});
        return result;
    }
}
