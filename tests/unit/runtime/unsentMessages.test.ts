/**
 * A message that was not sent goes back to the message box of the chat it
 * was typed in: at once in a window that shows that chat, else when a window
 * opens it, and the window that sent it says so.
 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { chatStore } from '../../helpers/localRunSession';
import { activeRunAtom, currentThreadIdAtom, isLoadingThreadAtom } from '@beaver/agent-core/run-state/atoms';
import { store } from '../../../react/store';
import { createWindowRunViewer } from '../../../react/runtime/windowRunHost';
import { followUnsentMessages } from '../../../react/runtime/unsentNoticeProjection';
import { initializeWindowRuntime } from '../../../react/runtime/windowRuntime';
import { popupMessagesAtom } from '../../../react/atoms/ui';
import { POPUP_MESSAGE_DURATION } from '../../../react/types/popupMessage';
import {
    automaticMessageCollectionsAtom,
    currentMessageCollectionsAtom,
    currentMessageContentAtom,
    currentMessagePillsAtom,
    currentMessageItemsAtom,
} from '../../../react/atoms/messageComposition';
import { keepFollowedMessageBox, restoreUnsentDraftAtom, takeUnsentMessageAtom } from '../../../react/atoms/unsentMessages';
import { UnsentMessages, type UnsentDraft } from '../../../src/services/agentRuns/unsentMessages';
import { getSessionPort } from '../../../src/services/agentRuns/runSession';
import { threadNavigationSeqAtom, threadNavigationSettledAtom } from '../../../react/atoms/threadNavigation';

const draft = (overrides: Partial<UnsentDraft> = {}): UnsentDraft => ({
    content: 'hello',
    pills: [],
    items: [],
    automaticItemKeys: [],
    collections: [],
    automaticCollections: [],
    views: [],
    files: [],
    readerAction: null,
    ...overrides,
});

const tick = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (let i = 0; i < 10; i++) await Promise.resolve();
};

/** The instance publishes where `kept` keeps messages, and window-1 follows it (`UNSENT_MESSAGES_EVENT`). */
const publish = (kept: UnsentMessages) => followUnsentMessages(kept.list().map(({ threadId, windowId }) => ({ threadId, windowId })), 'window-1');

const runtime = { id: 'window-1', status: 'ready', hostWindow: {} } as any;
initializeWindowRuntime(runtime);

describe('a message that was not sent', () => {
    let kept: UnsentMessages;

    beforeEach(() => {
        kept = new UnsentMessages(() => {});
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            agentRuns: {
                takeUnsentMessage: (windowId: string, threadId: string | null) => kept.take(threadId, windowId),
                peekUnsentMessage: (windowId: string, threadId: string | null) => kept.peek(threadId, windowId),
            },
        };
        runtime.status = 'ready';
        store.set(popupMessagesAtom, []);
        store.set(currentMessageContentAtom, '');
        store.set(currentMessagePillsAtom, []);
        store.set(currentMessageItemsAtom, []);
        store.set(currentMessageCollectionsAtom, []);
        store.set(isLoadingThreadAtom, false);
        chatStore().set(currentThreadIdAtom, 'thread-1');
    });

    it('goes straight back in the message box of a window that shows its chat, which says so', async () => {
        // The instance marks a message it tells its window about (`UnsentDraft.notice`).
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ notice: '' }) });
        publish(kept);
        createWindowRunViewer(store).messageNotSent({ threadId: 'thread-1', threadName: 'Methods', reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('hello');
        expect(store.get(popupMessagesAtom)).toEqual([
            expect.objectContaining({ title: 'Message not sent', text: 'Your draft has been restored.' }),
        ]);
        expect(store.get(popupMessagesAtom)[0].button).toBeUndefined();
        expect(kept.list()).toEqual([]);
    });

    describe('joining text the message box holds by then', () => {
        const backNotices = () => store.get(popupMessagesAtom).filter((popup) => popup.title === 'Message not sent');

        it('shifts pill positions through both kept-message and composer joins', async () => {
            const prefix = '📄 /review ';
            const first = '中文 /review';
            const second = '/review /review';
            const pill = { commandName: 'review', actionId: 'builtin-review' };
            store.set(currentMessageContentAtom, prefix);
            for (const content of [first, second]) {
                const pills = [{ ...pill, offset: content.lastIndexOf('/') }];
                kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content, pills }) });
            }
            expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeTruthy();
            const joined = [prefix, first, second].join('\n\n');
            expect(store.get(currentMessageContentAtom)).toBe(joined);
            expect(store.get(currentMessagePillsAtom)).toEqual([
                { ...pill, offset: joined.indexOf('/', prefix.length) },
                { ...pill, offset: joined.lastIndexOf('/') },
            ]);
        });

        it('is put after it, and the user is told, when a window opens its chat and takes it', async () => {
            store.set(currentMessageContentAtom, 'typed meanwhile');
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft() });
            expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeTruthy();
            expect(store.get(currentMessageContentAtom)).toBe('typed meanwhile\n\nhello');
            expect(backNotices()).toEqual([expect.objectContaining({ text: 'Your unsent message was added to your draft. Review it before sending.' })]);
        });

        it('is told also when it comes back quietly (the user saw it fail)', async () => {
            store.set(currentMessageContentAtom, 'typed meanwhile');
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft() });
            publish(kept);
            await tick();
            expect(store.get(currentMessageContentAtom)).toBe('typed meanwhile\n\nhello');
            expect(backNotices()).toEqual([expect.objectContaining({ text: 'Your unsent message was added to your draft. Review it before sending.' })]);
        });

        it('is told once when the window that sent it shows its chat', async () => {
            store.set(currentMessageContentAtom, 'typed meanwhile');
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ notice: 'This chat is busy. ' }) });
            publish(kept);
            createWindowRunViewer(store).messageNotSent({ threadId: 'thread-1', threadName: null, reason: 'This chat is busy' });
            await tick();
            expect(store.get(currentMessageContentAtom)).toBe('typed meanwhile\n\nhello');
            expect(backNotices()).toEqual([expect.objectContaining({ text: 'This chat is busy. Your unsent message was added to your draft. Review it before sending.' })]);
        });

        it('is told when two messages kept for the chat come back together into an empty box', async () => {
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'first' }) });
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'second' }) });
            expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeTruthy();
            expect(store.get(currentMessageContentAtom)).toBe('first\n\nsecond');
            expect(backNotices()).toEqual([expect.objectContaining({ text: 'Your unsent messages were combined. Review your draft before sending.' })]);
        });

        it('says nothing more when the box holds the same text already', async () => {
            store.set(currentMessageContentAtom, 'hello');
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft() });
            expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeTruthy();
            expect(store.get(currentMessageContentAtom)).toBe('hello');
            expect(backNotices()).toEqual([]);
        });
    });

    it('is named in a notice of a window that shows another chat, whose button opens it', async () => {
        kept.keep({ threadId: 'thread-2', windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ threadId: 'thread-2', threadName: 'Methods', reason: 'Chat limit reached' });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(store.get(popupMessagesAtom)[0]).toMatchObject({
            type: 'warning',
            title: 'Message not sent',
            text: 'Chat limit reached. Your draft is in “Methods”.',
            expire: false,
            button: { text: 'Open chat' },
        });
        // Still kept, for the window that opens the chat.
        expect(kept.list()).toMatchObject([{ threadId: 'thread-2' }]);
    });

    describe('of a chat deleted since, kept for a new chat', () => {
        it('names the deleted chat in a notice of a window that shows another chat, whose button starts a new chat', async () => {
            kept.keep({ threadId: null, windowId: 'window-1', draft: draft() });
            createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null, deletedChat: { threadId: 'thread-deleted', name: 'Methods', deletedHere: false } });
            await tick();
            expect(store.get(currentMessageContentAtom)).toBe('');
            expect(store.get(popupMessagesAtom)[0]).toMatchObject({
                title: 'Message not sent',
                text: '“Methods” was deleted on another device. Start a new chat to recover your draft.',
                button: { text: 'New chat' },
            });
            expect(kept.list()).toMatchObject([{ threadId: null }]);
        });

        describe('in a window still showing the chat being deleted', () => {
            let deletion: 'under way' | 'deleted' | 'failed';
            let endDeletion: () => void;
            const end = (outcome: 'deleted' | 'failed') => { deletion = outcome; endDeletion(); };
            beforeEach(() => {
                deletion = 'under way';
                const ended = new Promise<void>((resolve) => { endDeletion = resolve; });
                (globalThis as any).Zotero.Beaver.presence = {
                    deletionEnded: () => ended,
                    isDeleted: () => deletion === 'deleted',
                };
                onTestFinished(() => { delete (globalThis as any).Zotero.Beaver.presence; });
                kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ fromDeletedChat: true }) });
            });
            const notices = () => store.get(popupMessagesAtom).filter((popup) => popup.title === 'Message not sent');

            it('says nothing once the delete went through: the new chat the window moves to takes the message and says so', async () => {
                createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null, deletedChat: { threadId: 'thread-1', name: 'Methods', deletedHere: true, unconfirmed: true } });
                await tick();
                expect(notices()).toEqual([]);
                end('deleted');
                await tick();
                expect(notices()).toEqual([]);
                expect(kept.list()).toMatchObject([{ threadId: null }]);
            });

            it('says where the message is when the window went to another chat before the delete went through', async () => {
                createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null, deletedChat: { threadId: 'thread-1', name: 'Methods', deletedHere: true, unconfirmed: true } });
                await tick();
                chatStore().set(currentThreadIdAtom, 'thread-2');
                end('deleted');
                await tick();
                // The delete went through by the time the notice shows: it names the chat.
                expect(notices()).toEqual([expect.objectContaining({ text: '“Methods” was deleted. Start a new chat to recover your draft.', button: expect.objectContaining({ text: 'New chat' }) })]);
            });

            it('says where the message is once the delete failed and the window stays on the chat', async () => {
                createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null, deletedChat: { threadId: 'thread-1', name: 'Methods', deletedHere: true, unconfirmed: true } });
                await tick();
                expect(notices()).toEqual([]);
                end('failed');
                await tick();
                // The delete was under way when the message was kept, and failed: nothing says it was deleted.
                expect(notices()).toEqual([expect.objectContaining({ text: 'Start a new chat to recover your draft.', button: expect.objectContaining({ text: 'New chat' }) })]);
            });
        });

        it('says nothing of the deletion in a window showing another chat while the delete is still under way', async () => {
            kept.keep({ threadId: null, windowId: 'window-1', draft: draft() });
            createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null, deletedChat: { threadId: 'thread-deleted', name: 'Methods', deletedHere: true, unconfirmed: true } });
            await tick();
            expect(store.get(popupMessagesAtom)[0]).toMatchObject({ text: 'Start a new chat to recover your draft.', button: { text: 'New chat' } });
        });

        it.each([
            ['went through', true, '“Methods” was deleted. Your draft has been restored.'],
            ['failed', false, 'Your draft has been restored.'],
        ])('names the deletion when put back in a new chat only if the delete under way as it was kept %s', async (_case, deleted, text) => {
            (globalThis as any).Zotero.Beaver.presence = { isDeleted: () => deleted };
            onTestFinished(() => { delete (globalThis as any).Zotero.Beaver.presence; });
            chatStore().set(currentThreadIdAtom, null);
            kept.keep({ threadId: null, windowId: 'window-1', draft: draft({
                fromDeletedChat: true,
                notice: '',
                deletedChat: { threadId: 'thread-deleted', name: 'Methods', deletedHere: true, unconfirmed: true },
            }) });
            expect(await store.set(takeUnsentMessageAtom, null)).toBeTruthy();
            expect(store.get(popupMessagesAtom)).toEqual([expect.objectContaining({ title: 'Message not sent', text })]);
        });

        it('goes straight into the message box of an empty new chat the window shows, which says so', async () => {
            chatStore().set(currentThreadIdAtom, null);
            kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ fromDeletedChat: true, notice: 'The chat was deleted. ' }) });
            publish(kept);
            createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null, deletedChat: { threadId: 'thread-deleted', name: null, deletedHere: null } });
            await tick();
            expect(store.get(currentMessageContentAtom)).toBe('hello');
            expect(store.get(popupMessagesAtom)).toEqual([
                expect.objectContaining({ title: 'Message not sent', text: 'The chat was deleted. Your draft has been restored.' }),
            ]);
            expect(kept.list()).toEqual([]);
        });
    });

    it('of a deleted chat goes into an empty new chat while a message of another chat is on its way, not while one of this new chat is', async () => {
        const { messagesOnTheirWayAtom } = await import('../../../react/atoms/messagesOnTheirWay');
        chatStore().set(currentThreadIdAtom, null);
        onTestFinished(() => store.set(messagesOnTheirWayAtom, new Map()));
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ fromDeletedChat: true }) });
        store.set(messagesOnTheirWayAtom, new Map([[getSessionPort().sessionId, {} as any]]));
        expect(await store.set(takeUnsentMessageAtom, null)).toBeNull();
        store.set(messagesOnTheirWayAtom, new Map([['another-session', {} as any]]));
        expect(await store.set(takeUnsentMessageAtom, null)).toBeTruthy();
        expect(store.get(currentMessageContentAtom)).toBe('hello');
    });

    it('of a deleted chat is not put in the box of a new chat that shows a failed message of its own', async () => {
        chatStore().set(currentThreadIdAtom, null);
        chatStore().set(activeRunAtom, { id: 'run-1', status: 'error', user_prompt: { content: 'other' }, model_messages: [] } as any);
        onTestFinished(() => chatStore().set(activeRunAtom, null));
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ fromDeletedChat: true }) });
        publish(kept);
        createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null, deletedChat: { threadId: 'thread-deleted', name: 'Methods', deletedHere: false } });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(store.get(popupMessagesAtom)[0]).toMatchObject({ button: { text: 'New chat' } });
        expect(kept.list()).toHaveLength(1);
    });

    it('goes straight back in the message box of a new chat that shows its failed message', async () => {
        chatStore().set(currentThreadIdAtom, null);
        // The chat shows the message that failed.
        chatStore().set(activeRunAtom, { id: 'run-1', status: 'error', user_prompt: { content: 'hello' }, model_messages: [] } as any);
        onTestFinished(() => chatStore().set(activeRunAtom, null));
        // The instance keeps a new chat's message with the session it was typed in.
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ sessionId: getSessionPort().sessionId }) });
        publish(kept);
        createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: 'hello', reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('hello');
        expect(kept.list()).toEqual([]);
    });

    it('for a new chat, is not put in the box of another unnamed chat that shows a run, and its window is told', async () => {
        chatStore().set(currentThreadIdAtom, null);
        chatStore().set(activeRunAtom, { id: 'run-2', status: 'in_progress', user_prompt: { content: 'second' }, model_messages: [] } as any);
        onTestFinished(() => chatStore().set(activeRunAtom, null));
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ sessionId: 'an-earlier-new-chat' }) });
        publish(kept);
        createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toHaveLength(1);
        expect(store.get(popupMessagesAtom)[0]).toMatchObject({ title: 'Message not sent', button: { text: 'New chat' } });
    });

    it('for a new chat, merged from two unnamed chats, goes only into an empty new chat, not into the later one while it shows a run', async () => {
        chatStore().set(currentThreadIdAtom, null);
        chatStore().set(activeRunAtom, { id: 'run-2', status: 'in_progress', user_prompt: { content: 'second' }, model_messages: [] } as any);
        onTestFinished(() => chatStore().set(activeRunAtom, null));
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ content: 'first', sessionId: 'an-earlier-new-chat' }) });
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ content: 'second', sessionId: getSessionPort().sessionId }) });
        expect(await store.set(takeUnsentMessageAtom, null)).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe('');
        // Once the window shows an empty new chat, it goes there.
        chatStore().set(activeRunAtom, null);
        expect(await store.set(takeUnsentMessageAtom, null)).toBeTruthy();
        expect(store.get(currentMessageContentAtom)).toBe('first\n\nsecond');
    });

    it('is named in a notice when the window leaves the chat while its items are looked up', async () => {
        const zotero = (globalThis as any).Zotero;
        const items = zotero.Items;
        zotero.Items = { getByLibraryAndKeyAsync: async () => { chatStore().set(currentThreadIdAtom, 'thread-2'); return false; } };
        onTestFinished(() => { zotero.Items = items; });
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ items: [{ libraryId: 1, key: 'ITEM0001' }] }) });
        createWindowRunViewer(store).messageNotSent({ threadId: 'thread-1', threadName: 'Methods', reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toHaveLength(1);
        expect(store.get(popupMessagesAtom)[0]).toMatchObject({ title: 'Message not sent', button: { text: 'Open chat' } });
    });

    it('waits while the window opens a chat, whose message box is cleared once there', async () => {
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft() });
        store.set(threadNavigationSeqAtom, (seq) => seq + 1);
        publish(kept);
        createWindowRunViewer(store).messageNotSent({ threadId: 'thread-1', threadName: null, reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toMatchObject([{ threadId: 'thread-1' }]);
        // The chat it opens takes it once there.
        store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
        expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeTruthy();
        expect(store.get(currentMessageContentAtom)).toBe('hello');
    });

    it('goes into the message box of another window that shows its chat, the window that sent it showing another', async () => {
        kept.keep({ threadId: 'thread-1', windowId: 'window-2', draft: draft({ notice: '' }) });
        publish(kept);
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('hello');
        expect(kept.list()).toEqual([]);
    });

    it('for a new chat, is not taken by a window it is not for, while its own window is open', async () => {
        chatStore().set(currentThreadIdAtom, null);
        kept.keep({ threadId: null, windowId: 'window-2', draft: draft() });
        publish(kept);
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toHaveLength(1);
    });

    it('goes after what the message box holds, with its attachments beside the box\'s own', () => {
        const collection = { library_id: 1, zotero_key: 'COLL0001', name: 'A', parent_key: null } as any;
        store.set(currentMessageContentAtom, 'typed since');
        store.set(restoreUnsentDraftAtom, { draft: draft({ collections: [collection], automaticCollections: [collection] }), items: [], readerItem: null });
        expect(store.get(currentMessageContentAtom)).toBe('typed since\n\nhello');
        expect(store.get(currentMessageCollectionsAtom)).toEqual([collection]);
        // Attached by the composer itself, as before.
        expect(store.get(automaticMessageCollectionsAtom)).toBe(store.get(currentMessageCollectionsAtom));
        // Put back into a box that holds it already, it is there once.
        store.set(restoreUnsentDraftAtom, { draft: draft({ content: 'typed since\n\nhello' }), items: [], readerItem: null });
        expect(store.get(currentMessageContentAtom)).toBe('typed since\n\nhello');
    });

    it('is kept once per chat, a second one after the first', () => {
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'first', items: [{ libraryId: 1, key: 'A' }] }) });
        kept.keep({ threadId: 'thread-1', windowId: 'window-2', draft: draft({ content: 'second', items: [{ libraryId: 1, key: 'A' }, { libraryId: 1, key: 'B' }] }) });
        expect(kept.take('thread-1', 'window-3')).toMatchObject({
            content: 'first\n\nsecond',
            items: [{ libraryId: 1, key: 'A' }, { libraryId: 1, key: 'B' }],
        });
    });

    describe('once back in the message box', () => {
        /** The text the chat's session was asked to keep, quietly, as the window left the chat or closed. */
        function keptForChat() {
            const keep = vi.spyOn(getSessionPort(), 'keepUnsentMessage').mockReturnValue(true);
            onTestFinished(() => keep.mockRestore());
            return keep;
        }

        /** A navigation as the window makes one: its counter moves, then it empties the box (unless it keeps the draft), then it settles. */
        function navigate(emptiesBox: boolean) {
            store.set(threadNavigationSeqAtom, (seq) => seq + 1);
            if (emptiesBox) store.set(currentMessageContentAtom, '');
            store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
        }

        it('is kept for its chat when the window opens another chat before the user sends or edits it', async () => {
            const keep = keptForChat();
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'refused by the server' }) });
            expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeTruthy();
            navigate(true);
            expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: 'refused by the server' }), null, { silent: true });
        });

        it('stays in the box, and is followed on, through a refresh of the same chat', async () => {
            const keep = keptForChat();
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'refused by the server' }) });
            await store.set(takeUnsentMessageAtom, 'thread-1');
            // A refresh keeps the draft: nothing is kept elsewhere meanwhile.
            store.set(threadNavigationSeqAtom, (seq) => seq + 1);
            expect(keep).not.toHaveBeenCalled();
            store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
            expect(keep).not.toHaveBeenCalled();
            // Leaving the chat afterwards keeps it once.
            navigate(true);
            expect(keep).toHaveBeenCalledOnce();
        });

        it('is followed on after a refresh that failed, and is the user\'s again once they edit it', async () => {
            const keep = keptForChat();
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'refused by the server' }) });
            await store.set(takeUnsentMessageAtom, 'thread-1');
            // A refresh that fails leaves the box as it was, and is over.
            store.set(threadNavigationSeqAtom, (seq) => seq + 1);
            store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
            store.set(currentMessageContentAtom, 'refused by the server, edited');
            keepFollowedMessageBox();
            expect(keep).not.toHaveBeenCalled();
        });

        it('is kept for its chat when the window closes while a navigation is on its way', async () => {
            const keep = keptForChat();
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'refused by the server' }) });
            await store.set(takeUnsentMessageAtom, 'thread-1');
            store.set(threadNavigationSeqAtom, (seq) => seq + 1);
            store.set(currentMessageContentAtom, '');
            keepFollowedMessageBox();
            expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: 'refused by the server' }), null, { silent: true });
            store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
            expect(keep).toHaveBeenCalledOnce();
        });

        it('is kept for its chat when the window closes', async () => {
            const keep = keptForChat();
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'refused by the server' }) });
            await store.set(takeUnsentMessageAtom, 'thread-1');
            keepFollowedMessageBox();
            expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: 'refused by the server' }), null, { silent: true });
            // Kept once: leaving afterwards keeps nothing more.
            navigate(true);
            expect(keep).toHaveBeenCalledOnce();
        });

        it('is the user\'s again once they edit it: leaving keeps nothing', async () => {
            const keep = keptForChat();
            kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'refused by the server' }) });
            await store.set(takeUnsentMessageAtom, 'thread-1');
            store.set(currentMessageContentAtom, 'refused by the server, edited');
            navigate(true);
            keepFollowedMessageBox();
            expect(keep).not.toHaveBeenCalled();
        });
    });

    it('stays kept when the window starts closing while its items are looked up', async () => {
        const zotero = (globalThis as any).Zotero;
        const items = zotero.Items;
        zotero.Items = { getByLibraryAndKeyAsync: async () => { runtime.status = 'closing'; return false; } };
        onTestFinished(() => { zotero.Items = items; });
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ items: [{ libraryId: 1, key: 'ITEM0001' }] }) });
        expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toMatchObject([{ threadId: 'thread-1' }]);
    });

    it('is neither put back nor announced once another account signed in before the window got to it', async () => {
        kept.keep({ threadId: 'thread-2', windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ threadId: 'thread-2', threadName: 'Old account chat', reason: null });
        // The account change drops the previous account's messages at once.
        kept.clear();
        await tick();
        expect(store.get(popupMessagesAtom)).toEqual([]);
        expect(store.get(currentMessageContentAtom)).toBe('');
    });

    it('is left to the instance, not put back in the box, once the instance gave it up on its way (its chat is gone)', async () => {
        const { sendFromTicket } = await import('../../../react/atoms/agentRunAtoms');
        const { readComposerDraft } = await import('../../../react/atoms/messageComposition');
        const { getCredentialGeneration } = await import('@beaver/agent-core/transport/credentials');
        store.set(currentMessageContentAtom, 'into a deleted chat');
        const port = {
            sessionId: 'session-1',
            beginSend: vi.fn(() => 'send:1'),
            // The instance keeps it for a new chat itself.
            sendNotInstalled: vi.fn(() => ({ inMessageBox: false, refused: false })),
            sendGoesOn: () => true,
            keepUnsentMessage: vi.fn(),
            lastRefusal: () => null,
            stops: () => 0,
        };
        const composer = readComposerDraft(store.get);
        const ticket = { port, navigation: store.get(threadNavigationSeqAtom), generation: getCredentialGeneration(), composer, draft: composer, fromComposer: true, inputs: {}, accepted: false, revocations: 0, refusalBefore: null, stopsBefore: 0 } as any;
        expect(await sendFromTicket(store.get, store.set, ticket, async () => {})).toBe(false);
        expect(port.sendNotInstalled).toHaveBeenCalledExactlyOnceWith('send:1', true, { silent: false });
        expect(port.keepUnsentMessage).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });

    it('is dropped without a word, and lets its chat go, when another account signed in while it was on its way', async () => {
        const { setCredentialAdapter } = await import('@beaver/agent-core/transport/credentials');
        const { sendFromTicket } = await import('../../../react/atoms/agentRunAtoms');
        const { readComposerDraft } = await import('../../../react/atoms/messageComposition');
        let generation = 1;
        setCredentialAdapter({ auth: {} as any, getGeneration: () => generation });
        onTestFinished(() => setCredentialAdapter(undefined));
        store.set(currentMessageContentAtom, 'old account message');
        const port = {
            sessionId: 'session-1',
            beginSend: vi.fn(() => 'send:1'),
            sendNotInstalled: vi.fn(() => ({ inMessageBox: false, refused: false })),
            // The instance stops following the previous account's messages.
            sendGoesOn: () => generation === 1,
            keepUnsentMessage: vi.fn(),
            lastRefusal: () => null,
            stops: () => 0,
        };
        const composer = readComposerDraft(store.get);
        const ticket = { port, navigation: store.get(threadNavigationSeqAtom), generation, composer, draft: composer, inputs: {}, accepted: false, revocations: 0, refusalBefore: null, stopsBefore: 0 } as any;
        const sent = await sendFromTicket(store.get, store.set, ticket, async () => { generation = 2; });
        expect(sent).toBe(false);
        // The instance stops following it, so it holds its chat no longer; nothing goes back to a box.
        expect(port.sendNotInstalled).toHaveBeenCalledExactlyOnceWith('send:1', true, { silent: true });
        expect(port.keepUnsentMessage).not.toHaveBeenCalled();
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });

    it('brings back the external files a rebuilt draft names, looked up by their key', async () => {
        const { currentMessageExternalFilesAtom } = await import('../../../react/atoms/messageComposition');
        const record = { extKey: 'EXTFILE1', filename: 'notes.pdf', storedPath: '/tmp/notes.pdf' };
        const beaver = (globalThis as any).Zotero.Beaver;
        beaver.db = { getExternalFileByKey: async (key: string) => (key === 'EXTFILE1' ? record : null) };
        onTestFinished(() => { delete beaver.db; store.set(currentMessageExternalFilesAtom, []); });
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ content: 'rewritten', fileKeys: ['EXTFILE1', 'GONE0001'] }) });
        expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeTruthy();
        expect(store.get(currentMessageExternalFilesAtom)).toEqual([record]);
    });

    it('stays kept when the window\'s new chat is named by a later message while its items are looked up', async () => {
        chatStore().set(currentThreadIdAtom, null);
        const zotero = (globalThis as any).Zotero;
        const items = zotero.Items;
        zotero.Items = { getByLibraryAndKeyAsync: async () => { chatStore().set(currentThreadIdAtom, 'thread-2'); return false; } };
        onTestFinished(() => { zotero.Items = items; });
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ content: 'first question', items: [{ libraryId: 1, key: 'ITEM0001' }] }) });
        expect(await store.set(takeUnsentMessageAtom, null)).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toMatchObject([{ threadId: null, draft: { content: 'first question' } }]);
    });
});

describe('the "Message not sent" notice', () => {
    let kept: UnsentMessages;
    let published: ((kept: unknown) => void) | null;

    beforeEach(async () => {
        published = null;
        kept = new UnsentMessages((list) => published?.(JSON.parse(JSON.stringify(list))));
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            agentRuns: {
                takeUnsentMessage: (windowId: string, threadId: string | null) => kept.take(threadId, windowId),
                peekUnsentMessage: (windowId: string, threadId: string | null) => kept.peek(threadId, windowId),
            },
            runtime: { subscribeWindow: (_runtime: unknown, _name: string, listener: (kept: unknown) => void) => { published = listener; } },
        };
        runtime.status = 'ready';
        store.set(popupMessagesAtom, []);
        store.set(currentMessageContentAtom, '');
        chatStore().set(currentThreadIdAtom, 'thread-other');
        const { attachUnsentNoticeProjection } = await import('../../../react/runtime/unsentNoticeProjection');
        attachUnsentNoticeProjection(runtime);
    });

    const notices = () => store.get(popupMessagesAtom).map((popup) => popup.id);

    it('says the message is back, with why, when the window was opening its chat as it came back and the chat took it once there', async () => {
        chatStore().set(currentThreadIdAtom, 'thread-1');
        // The window is opening the chat.
        store.set(threadNavigationSeqAtom, (seq) => seq + 1);
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft({ notice: 'This chat is busy. ' }) });
        createWindowRunViewer(store).messageNotSent({ threadId: 'thread-1', threadName: 'Methods', reason: 'This chat is busy' });
        await tick();
        expect(notices()).toEqual(['unsent-message:thread-1']);
        // The load ends and takes the message into the box.
        store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
        expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBeTruthy();
        expect(store.get(currentMessageContentAtom)).toBe('hello');
        expect(store.get(popupMessagesAtom)).toEqual([
            expect.objectContaining({ title: 'Message not sent', text: 'This chat is busy. Your draft has been restored.' }),
        ]);
    });

    it('closes in the window that sent the message once another window takes it back', async () => {
        kept.keep({ threadId: 'thread-2', windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ threadId: 'thread-2', threadName: 'Methods', reason: null });
        await tick();
        expect(notices()).toEqual(['unsent-message:thread-2']);
        // Another window opens the chat and takes the message.
        kept.take('thread-2', 'window-2');
        expect(notices()).toEqual([]);
    });

    it('closes once the message leaves its chat (moved to a new chat), and stays while another chat\'s message changes', async () => {
        kept.keep({ threadId: 'thread-2', windowId: 'window-1', draft: draft() });
        kept.keep({ threadId: 'thread-3', windowId: 'window-1', draft: draft() });
        const viewerOf = createWindowRunViewer(store);
        viewerOf.messageNotSent({ threadId: 'thread-2', threadName: null, reason: null });
        viewerOf.messageNotSent({ threadId: 'thread-3', threadName: null, reason: null });
        await tick();
        expect(notices().sort()).toEqual(['unsent-message:thread-2', 'unsent-message:thread-3']);
        expect(store.get(popupMessagesAtom)[0]).toMatchObject({
            text: 'Open the original chat to recover your draft.',
            button: { text: 'Open chat' },
        });
        kept.keep({ threadId: null, windowId: 'window-2', draft: draft() }, 'thread-3');
        expect(notices()).toEqual(['unsent-message:thread-2']);
        kept.clear();
        expect(notices()).toEqual([]);
    });

    it('for a new chat, closes once the message is taken by another window after this one let it go, not while another window keeps one of its own', async () => {
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ threadId: null, threadName: null, reason: null });
        await tick();
        expect(notices()).toEqual(['unsent-message:new']);
        // Another window's message for a new chat is not this one's to take.
        kept.keep({ threadId: null, windowId: 'window-2', draft: draft({ content: 'theirs' }) });
        expect(notices()).toEqual(['unsent-message:new']);
        kept.take(null, 'window-1');
        expect(notices()).toEqual([]);
    });

    it('is not shown when another window took the message before the notice could be', async () => {
        kept.keep({ threadId: 'thread-2', windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ threadId: 'thread-2', threadName: 'Methods', reason: null });
        kept.take('thread-2', 'window-2');
        await tick();
        expect(notices()).toEqual([]);
    });
});

describe('a notice about a chat', () => {
    beforeEach(() => {
        store.set(popupMessagesAtom, []);
        chatStore().set(currentThreadIdAtom, 'thread-1');
    });

    const notices = () => store.get(popupMessagesAtom).map((popup) => popup.title);
    const gate = (effect: () => void) => effect();

    it('closes once the window shows another chat, unless it offers an action', async () => {
        const { closeOtherChatNoticesAtom } = await import('../../../react/utils/popupMessageUtils');
        const viewer = createWindowRunViewer(store);
        viewer.notify(gate, { type: 'error', title: 'Chat could not be checked', text: 'Request timed out', expire: false, threadId: 'thread-1' });
        viewer.notify(gate, { type: 'warning', title: 'Not about a chat', text: '', expire: false });
        store.set(popupMessagesAtom, (popups) => [
            { id: 'act', type: 'warning', title: 'With an action', chatId: 'thread-1', expire: false, button: { text: 'Open chat', onClick: () => {} } },
            ...popups,
        ]);
        expect(notices()).toEqual(['With an action', 'Not about a chat', 'Chat could not be checked']);

        store.set(closeOtherChatNoticesAtom, 'thread-1');
        expect(notices()).toHaveLength(3);
        store.set(closeOtherChatNoticesAtom, 'thread-2');
        expect(notices()).toEqual(['With an action', 'Not about a chat']);
    });

    it('arriving after its window left the chat, is shown, and goes by the clock from its arrival', async () => {
        vi.useFakeTimers();
        onTestFinished(() => { vi.useRealTimers(); });
        chatStore().set(currentThreadIdAtom, 'thread-2');
        createWindowRunViewer(store).notify(gate, { type: 'warning', title: 'This chat was updated elsewhere', text: '', expire: false, threadId: 'thread-1' });
        expect(store.get(popupMessagesAtom)).toEqual([expect.objectContaining({ title: 'This chat was updated elsewhere', chatId: 'thread-1', expire: true })]);
        await vi.advanceTimersByTimeAsync(POPUP_MESSAGE_DURATION);
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });
});
