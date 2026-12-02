/**
 * Chats whose response ended while no window showed them stay marked until
 * opened, across restarts, for the account that ran them, in a bounded
 * record on the device.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnseenChatRecords, type UnseenRecordStorage } from '../../../src/services/agentRuns/unseenChatRecords';

function memoryStorage(initial = ''): UnseenRecordStorage & { value: string } {
    const storage = {
        value: initial,
        read: () => storage.value,
        write: (value: string) => { storage.value = value; },
    };
    return storage;
}

describe('the chats not seen since their response ended', () => {
    afterEach(() => vi.useRealTimers());

    it('keeps a mark per chat for its account, the newest outcome winning, until the chat is seen', () => {
        const records = new UnseenChatRecords(memoryStorage());
        expect(records.mark('user-1', 'thread-1', 'finished')).toBe(true);
        expect(records.mark('user-1', 'thread-1', 'finished')).toBe(false);
        expect(records.mark('user-1', 'thread-1', 'failed')).toBe(true);
        records.mark('user-2', 'thread-2', 'interrupted');
        expect(records.forUser('user-1')).toEqual({ 'thread-1': 'failed' });
        expect(records.forUser(null)).toEqual({});

        expect(records.clear('thread-1')).toBe(true);
        expect(records.clear('thread-1')).toBe(false);
        expect(records.forUser('user-1')).toEqual({});
    });

    it('survives a restart: a new reader of the same storage sees the marks', () => {
        const storage = memoryStorage();
        new UnseenChatRecords(storage).mark('user-1', 'thread-1', 'interrupted');
        expect(new UnseenChatRecords(storage).forUser('user-1')).toEqual({ 'thread-1': 'interrupted' });
    });

    it('drops the marks of other accounts once an account signs in', () => {
        const records = new UnseenChatRecords(memoryStorage());
        records.mark('user-1', 'thread-1', 'finished');
        records.mark('user-2', 'thread-2', 'finished');
        expect(records.keepOnly('user-2')).toBe(true);
        expect(records.keepOnly('user-2')).toBe(false);
        expect(records.forUser('user-1')).toEqual({});
        expect(records.forUser('user-2')).toEqual({ 'thread-2': 'finished' });
    });

    it('is bounded in number and age, and reads a malformed value as empty', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
        const storage = memoryStorage();
        const records = new UnseenChatRecords(storage);
        records.mark('user-1', 'old', 'finished');
        vi.setSystemTime(new Date('2026-03-01T00:00:00Z'));
        for (let i = 0; i < 60; i++) records.mark('user-1', `thread-${i}`, 'finished');
        const kept = Object.keys(records.forUser('user-1'));
        expect(kept).toHaveLength(50);
        expect(kept).not.toContain('old');
        expect(kept).toContain('thread-59');

        // As read at the next start.
        expect(new UnseenChatRecords(memoryStorage('{not json')).forUser('user-1')).toEqual({});
        const malformed = JSON.stringify([{ threadId: 'x', userId: 'user-1', outcome: 'exploded', endedAt: Date.now() }]);
        expect(new UnseenChatRecords(memoryStorage(malformed)).forUser('user-1')).toEqual({});
    });

    it('holds a mark set or cleared for this run of Zotero when storing it fails', () => {
        const storage = memoryStorage();
        const records = new UnseenChatRecords(storage);
        records.mark('user-1', 'thread-1', 'finished');
        const logError = vi.fn();
        const zotero = (globalThis as any).Zotero;
        (globalThis as any).Zotero = { ...zotero, logError };
        storage.write = () => { throw new Error('preference write failed'); };
        try {
            expect(records.clear('thread-1')).toBe(true);
            // The chat stays seen, though the stored value still has the mark.
            expect(records.forUser('user-1')).toEqual({});
            expect(records.clear('thread-1')).toBe(false);
            expect(records.mark('user-1', 'thread-2', 'failed')).toBe(true);
            expect(records.forUser('user-1')).toEqual({ 'thread-2': 'failed' });
            expect(logError).toHaveBeenCalled();
        } finally {
            (globalThis as any).Zotero = zotero;
        }
    });
});
