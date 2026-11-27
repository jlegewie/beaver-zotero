/**
 * Chats whose response ended while no window showed them ("finished, not
 * seen yet"), kept on this device until the user opens each one.
 *
 * Stored in a preference, so the marks survive a restart, bounded in number
 * and age, and scoped to the Beaver account that ran the chats: records of
 * another account are dropped once a different account signs in. They are not
 * synced to other devices.
 */

import { getPref, setPref } from '../../utils/prefs';
import type { UnseenChats, UnseenOutcome } from './runActivity';

const MAX_RECORDS = 50;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const OUTCOMES: ReadonlySet<string> = new Set<UnseenOutcome>(['finished', 'failed', 'interrupted']);

interface UnseenRecord {
    threadId: string;
    userId: string;
    outcome: UnseenOutcome;
    /** When the response ended (ms since epoch). */
    endedAt: number;
}

/** Where the records are kept; a preference unless a test gives another. */
export interface UnseenRecordStorage {
    read(): string;
    write(value: string): void;
}

const prefStorage: UnseenRecordStorage = {
    read: () => getPref('unseenChats') || '',
    write: (value) => setPref('unseenChats', value),
};

function isRecord(value: unknown): value is UnseenRecord {
    const record = value as UnseenRecord | null;
    return !!record
        && typeof record.threadId === 'string' && !!record.threadId
        && typeof record.userId === 'string' && !!record.userId
        && OUTCOMES.has(record.outcome)
        && Number.isFinite(record.endedAt);
}

export class UnseenChatRecords {
    /**
     * The records as this instance holds them: read from storage once, then
     * kept here, so a mark set or cleared holds for this run of Zotero even
     * when storing it failed.
     */
    private records: UnseenRecord[] | null = null;

    constructor(private readonly storage: UnseenRecordStorage = prefStorage) {}

    /** The chats of `userId` not seen since their response ended. */
    forUser(userId: string | null | undefined): UnseenChats {
        const chats: Record<string, UnseenOutcome> = {};
        if (!userId) return chats;
        for (const record of this.read()) if (record.userId === userId) chats[record.threadId] = record.outcome;
        return chats;
    }

    /** Mark `threadId` of `userId` as ended unseen; the newest outcome wins. Returns whether anything changed. */
    mark(userId: string, threadId: string, outcome: UnseenOutcome): boolean {
        const records = this.read();
        const previous = records.find((record) => record.threadId === threadId && record.userId === userId);
        if (previous?.outcome === outcome) return false;
        this.write([
            { threadId, userId, outcome, endedAt: Date.now() },
            ...records.filter((record) => record !== previous),
        ].slice(0, MAX_RECORDS));
        return true;
    }

    /** The chat was opened or deleted: it is seen. Returns whether it was marked. */
    clear(threadId: string): boolean {
        const records = this.read();
        const next = records.filter((record) => record.threadId !== threadId);
        if (next.length === records.length) return false;
        this.write(next);
        return true;
    }

    /** `userId` signed in: drop what other accounts left. Returns whether anything was dropped. */
    keepOnly(userId: string): boolean {
        const records = this.read();
        const next = records.filter((record) => record.userId === userId);
        if (next.length === records.length) return false;
        this.write(next);
        return true;
    }

    /** The records still current: at most `MAX_RECORDS`, none older than `MAX_AGE_MS`. */
    private read(): UnseenRecord[] {
        const oldest = Date.now() - MAX_AGE_MS;
        this.records ??= this.load();
        return this.records.filter((record) => record.endedAt >= oldest).slice(0, MAX_RECORDS);
    }

    private load(): UnseenRecord[] {
        try {
            const value: unknown = JSON.parse(this.storage.read() || '[]');
            return Array.isArray(value) ? value.filter(isRecord) : [];
        } catch {
            return [];
        }
    }

    private write(records: UnseenRecord[]): void {
        this.records = records;
        try {
            this.storage.write(records.length ? JSON.stringify(records) : '');
        } catch (error) {
            if (typeof Zotero !== 'undefined') Zotero.logError?.(error as Error);
        }
    }
}
