import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockDBConnection } from '../../mocks/mockDBConnection';
import { ChatDraftStore } from '../../../src/services/threads/chatDrafts';
import type { UnsentDraft } from '../../../src/services/agentRuns/unsentMessages';

const draft = (content: string): UnsentDraft => ({
    content, items: [], collections: [], automaticCollections: [], automaticItemKeys: [], pills: [],
    files: [], fileKeys: ['external'], views: [], readerAction: null,
});

describe('SQLite chat drafts', () => {
    let db: MockDBConnection;
    let drafts: ChatDraftStore;
    const open = async () => {
        drafts = new ChatDraftStore((sql, args, options) => db.queryAsync(sql, [...(args ?? [])], options));
        await drafts.init();
    };
    beforeEach(async () => {
        db = new MockDBConnection();
        await open();
    });
    afterEach(async () => {
        await drafts.flush();
        await db.closeDatabase();
    });

    it('reopens a first message with its project and keeps legacy drafts unfiled', async () => {
        const selected = await drafts.save('a', null, { ...draft('Paper'), projectId: 'reading' });
        const plain = await drafts.save('a', null, draft('Other'));
        await open();
        expect((await drafts.read(selected!))?.projectId).toBe('reading');
        expect((await drafts.read(plain!))?.projectId).toBeUndefined();
    });

    it('stores one reply per account and chat, and never overwrites another window’s work', async () => {
        const first = await drafts.save('a', 't', draft('First'));
        const other = await drafts.save('b', 't', draft('Other user'));
        expect(await drafts.save('a', 't', draft('Replacement'))).toBeUndefined();
        expect(drafts.storageError).toBe('write');
        await open();
        expect(drafts.list('a')).toEqual([first]);
        expect(await drafts.read(first!)).toEqual(draft('First'));
        expect(drafts.take(first!)).toBe(true);
        expect(drafts.take(first!)).toBe(false);
        await drafts.flush();
        expect(drafts.list('a')).toEqual([]);
        expect(drafts.list('b')).toEqual([other]);
    });

    it('keeps large text out of History while preserving search, context and exact contents across restarts', async () => {
        const text = 'A\n    B ' + 'X'.repeat(5_000_000) + ' Final passage';
        const record = (await drafts.save('a', null, draft(text)))!;
        await open();
        expect(record.preview).toHaveLength(120);
        expect(record.preview.startsWith('A B ')).toBe(true);
        expect(JSON.stringify(drafts.list('a')).length).toBeLessThan(350);
        expect(await drafts.search('a', 'final PASSAGE')).toEqual(new Set([record.id]));
        expect(await drafts.search('b', 'passage')).toEqual(new Set());
        expect(await drafts.read(record)).toEqual(draft(text));
    });

    it('retries a busy delete at shutdown even when the restored message was never saved again', async () => {
        const taken = (await drafts.save('a', 't', draft('Already sent')))!;
        const untouched = await drafts.save('a', null, draft('Still editing'));
        vi.spyOn(db, 'queryAsync').mockRejectedValueOnce(new Error('SQLite busy'));
        expect(drafts.take(taken)).toBe(true);
        await drafts.flush();
        await open();
        expect(drafts.list('a')).toEqual([untouched]);
    });

    it.each(['t', null])('retries a failed removal before saving the edited draft for %s', async threadId => {
        const record = (await drafts.save('a', threadId, draft('Original')))!;
        await db.queryAsync("CREATE TRIGGER refuse BEFORE DELETE ON chat_drafts BEGIN SELECT RAISE(ABORT, 'busy'); END");
        expect(drafts.take(record)).toBe(true);
        await drafts.flush();
        expect(drafts.storageError).toBe('write');
        expect(drafts.list('a')).toEqual([]);
        expect(drafts.take(record)).toBe(false);
        expect((await drafts.read(record))?.content).toBe('Original');
        await db.queryAsync('DROP TRIGGER refuse');
        const edited = await drafts.save('a', threadId, draft('Edited'));
        expect(drafts.storageError).toBeNull();
        await open();
        expect(drafts.list('a')).toEqual([edited]);
        expect((await drafts.read(edited!))?.content).toBe('Edited');
    });

    it('restores a cleared group in order alongside newer drafts and purges expired deletions', async () => {
        const reply = await drafts.save('a', 't', draft('Reply'));
        const a = await drafts.save('a', null, draft('A'));
        const b = await drafts.save('a', null, draft('B'));
        const old = drafts.list('a');
        await drafts.changeFirstMessages(old, 'discard');
        expect(drafts.list('a')).toEqual([reply]);
        const c = await drafts.save('a', null, draft('C'));
        await drafts.changeFirstMessages(old, 'undo');
        expect(drafts.list('a')).toEqual([c, b, a, reply]);
        await drafts.changeFirstMessages(old, 'discard');
        await drafts.changeFirstMessages(old, 'expire');
        await drafts.changeFirstMessages(old, 'undo');
        await open();
        expect(drafts.list('a')).toEqual([c, reply]);
    });

    it('binds a pending follow-up and ignores a stale first-message action on it', async () => {
        const first = (await drafts.save('a', null, { ...draft('follow-up'), sessionId: 's' }))!;
        drafts.nameChat('s', 't');
        await drafts.changeFirstMessages([first], 'discard');
        expect(drafts.take(first)).toBe(false);
        expect(drafts.list('a')).toMatchObject([{ threadId: 't' }]);
        drafts.chatDeleted('a', 't', false);
        await drafts.flush();
        expect(drafts.list('a')).toMatchObject([{ threadId: null }]);
        await drafts.save('a', 'local', draft('deleted'));
        drafts.chatDeleted('a', 'local', true);
        await drafts.flush();
        expect(drafts.list('a')).toHaveLength(1);
    });
});
