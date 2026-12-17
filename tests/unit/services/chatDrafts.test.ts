import { beforeEach, expect, it, vi } from 'vitest';
import { ChatDrafts } from '../../../src/services/threads/chatDrafts';
import type { UnsentDraft } from '../../../src/services/agentRuns/unsentMessages';

const message = (content: string): UnsentDraft => ({
    content, items: [], pills: [], collections: [], automaticCollections: [], automaticItemKeys: [],
    files: [], fileKeys: [], views: [], readerAction: null,
});

beforeEach(() => {
    vi.clearAllMocks();
    (Zotero as any).Beaver = { runtime: { publish: vi.fn() } };
});

it('restores separate replies across restarts and removes only the opened copy', async () => {
    const drafts = new ChatDrafts();
    drafts.save('one', 'sidebar', 'chat', message('First reply'));
    drafts.save('one', 'window', 'chat', message('Second reply'));
    drafts.save('one', 'sidebar', null, message('New question'));
    drafts.save('two', 'sidebar', null, message('Other account'));
    await drafts.flush();
    const stored = vi.mocked(IOUtils.writeUTF8).mock.calls.at(-1)![1];
    vi.mocked(IOUtils.exists).mockResolvedValueOnce(true);
    vi.mocked(IOUtils.readUTF8).mockResolvedValueOnce(stored);
    const restarted = new ChatDrafts();
    await restarted.load();
    expect(restarted.list(null)).toEqual([]);
    const mine = restarted.list('one');
    expect(mine.map(d => d.message.content)).toEqual(['New question', 'Second reply', 'First reply']);
    expect(restarted.remove(mine[1])).toBe(true);
    expect(restarted.remove(mine[1])).toBe(false);
    expect(restarted.list('one')).toEqual([mine[0], mine[2]]);
    restarted.chatDeleted('chat', true);
    expect(restarted.list('one')).toEqual([mine[0]]);
    expect(restarted.list('two')[0].message.content).toBe('Other account');
    await restarted.flush();
    expect(vi.mocked(IOUtils.writeUTF8).mock.calls.at(-1)![1]).not.toContain('reply');
});

it('keeps drafts in memory without overwriting an unreadable profile file', async () => {
    vi.mocked(IOUtils.exists).mockResolvedValueOnce(true);
    vi.mocked(IOUtils.readUTF8).mockRejectedValueOnce(new Error('unreadable'));
    const drafts = new ChatDrafts();
    await drafts.load();
    expect(drafts.storageError).toBe('read');
    drafts.save('user', 'sidebar', null, message('Question'));
    await drafts.flush();
    expect(drafts.list('user')).toHaveLength(1);
    expect(IOUtils.writeUTF8).not.toHaveBeenCalled();
    expect(drafts.storageError).toBe('read');
});

it('follows the first turn to its assigned chat and rescues a reply after a remote deletion', async () => {
    const drafts = new ChatDrafts();
    drafts.save('one', 'sidebar', null, message('Just a draft'));
    drafts.save('one', 'sidebar', null, { ...message('Follow-up'), sessionId: 'pending' });
    drafts.save('one', 'window', null, { ...message('Another reply'), sessionId: 'pending' });
    drafts.nameChat('pending', 'created');
    expect(drafts.list('one').map(d => d.threadId)).toEqual(['created', 'created', null]);
    drafts.chatDeleted('created', false);
    expect(drafts.list('one').map(d => [d.threadId, d.message.content])).toEqual([
        [null, 'Another reply'], [null, 'Follow-up'], [null, 'Just a draft'],
    ]);
    await drafts.flush();
});

it('moves malformed JSON aside so the next draft can still be saved', async () => {
    const move = vi.fn();
    vi.stubGlobal('IOUtils', { ...IOUtils, move });
    try {
        vi.mocked(IOUtils.exists).mockResolvedValueOnce(true);
        vi.mocked(IOUtils.readUTF8).mockResolvedValueOnce('{');
        const drafts = new ChatDrafts();
        await drafts.load();
        drafts.save('one', 'sidebar', null, message('New question'));
        await drafts.flush();
        expect(move).toHaveBeenCalledWith(expect.any(String), expect.stringMatching(/\.corrupt$/), { noOverwrite: true });
        expect(IOUtils.writeUTF8).toHaveBeenCalledOnce();
    } finally {
        vi.unstubAllGlobals();
    }
});

it('keeps a failed write visible until a subsequent change persists the whole list', async () => {
    const drafts = new ChatDrafts();
    vi.mocked(IOUtils.writeUTF8).mockRejectedValueOnce(new Error('disk full'));
    drafts.save('one', 'sidebar', null, message('First'));
    await drafts.flush();
    expect(drafts.storageError).toBe('write');
    drafts.save('one', 'sidebar', null, message('Second'));
    await drafts.flush();
    expect(drafts.storageError).toBeNull();
    expect(JSON.parse(vi.mocked(IOUtils.writeUTF8).mock.calls.at(-1)![1])).toEqual(drafts.list('one'));
});

it('undoes adjacent deletions in place even when navigation saved another draft', async () => {
    const drafts = new ChatDrafts();
    const save = (text: string) => drafts.save('one', 'sidebar', null, message(text));
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(save);
    const batch = [...drafts.discard([c]), ...drafts.discard([b])];
    expect(drafts.discard([c])).toEqual([]);
    const e = save('e');
    drafts.undo(batch);
    expect(drafts.list('one')).toEqual([e, d, c, b, a]);
    const removed = drafts.discard([d]);
    drafts.remove(c);
    drafts.undo(removed);
    expect(drafts.list('one')).toEqual([e, d, b, a]);
    await drafts.flush();
});

it('clears a snapshot of first messages in one write and undoes it behind newer work', async () => {
    const drafts = new ChatDrafts();
    const save = (text: string) => drafts.save('one', 'sidebar', null, message(text));
    const selected = ['A', 'B', 'C', 'D'].map(save).reverse();
    const reply = drafts.save('one', 'window', 'chat', message('Reply'));
    const other = drafts.save('two', 'window', null, message('Other account'));
    drafts.remove(selected[2]);
    const added = save('New while confirming');
    await drafts.flush();
    vi.mocked(IOUtils.writeUTF8).mockClear();
    const deleted = drafts.discard([...selected, reply, other]);
    await drafts.flush();
    expect(IOUtils.writeUTF8).toHaveBeenCalledOnce();
    expect(drafts.list('one')).toEqual([added, reply]);
    expect(drafts.list('two')).toEqual([other]);
    drafts.undo(deleted);
    expect(drafts.list('one')).toEqual([added, reply, selected[0], selected[1], selected[3]]);
    await drafts.flush();
});

it('backs up damaged entries and keeps the readable drafts available', async () => {
    const copy = vi.fn();
    vi.stubGlobal('IOUtils', { ...IOUtils, copy });
    try {
        const valid = { id: '1', threadId: null, userId: 'one', windowId: 'a', message: message('Good') };
        const damaged = { ...valid, id: '2', message: { ...message('Bad'), collections: [null] } };
        const badLabel = { ...valid, id: '3', message: { ...message(''), views: [{ name: { broken: true } }] } };
        vi.mocked(IOUtils.exists).mockResolvedValueOnce(true);
        vi.mocked(IOUtils.readUTF8).mockResolvedValueOnce(JSON.stringify([damaged, badLabel, valid]));
        const drafts = new ChatDrafts();
        await drafts.load();
        expect(drafts.storageError).toBe('damaged');
        expect(copy).toHaveBeenCalledOnce();
        expect(drafts.list('one')).toEqual([valid]);
        vi.mocked(IOUtils.writeUTF8).mockRejectedValueOnce(new Error('disk full'));
        drafts.save('one', 'sidebar', null, message('First'));
        await drafts.flush();
        expect(drafts.storageError).toBe('write');
        drafts.save('one', 'sidebar', null, message('Next'));
        await drafts.flush();
        expect(drafts.storageError).toBe('damaged');
    } finally {
        vi.unstubAllGlobals();
    }
});
