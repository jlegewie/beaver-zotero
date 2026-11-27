/**
 * A message that was not sent goes back to the message box of the chat it
 * was typed in: at once in a window that shows that chat, else when a window
 * opens it, and the window that sent it says so.
 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import '../../helpers/localRunSession';
import { activeRunAtom, currentThreadIdAtom, isLoadingThreadAtom } from '@beaver/agent-core/run-state/atoms';
import { store } from '../../../react/store';
import { createWindowRunViewer } from '../../../react/runtime/windowRunHost';
import { initializeWindowRuntime } from '../../../react/runtime/windowRuntime';
import { popupMessagesAtom } from '../../../react/atoms/ui';
import {
    automaticMessageCollectionsAtom,
    currentMessageCollectionsAtom,
    currentMessageContentAtom,
    currentMessageItemsAtom,
} from '../../../react/atoms/messageComposition';
import { keepFollowedMessageBox, restoreUnsentDraftAtom, takeUnsentMessageAtom } from '../../../react/atoms/unsentMessages';
import { UnsentMessages, type UnsentDraft } from '../../../src/services/agentRuns/unsentMessages';
import { chatStore } from '../../helpers/runSession';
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

const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

const runtime = { id: 'window-1', status: 'ready', hostWindow: {} } as any;
initializeWindowRuntime(runtime);

describe('a message that was not sent', () => {
    let kept: UnsentMessages;

    beforeEach(() => {
        kept = new UnsentMessages();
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
        store.set(currentMessageItemsAtom, []);
        store.set(currentMessageCollectionsAtom, []);
        store.set(isLoadingThreadAtom, false);
        chatStore().set(currentThreadIdAtom, 'thread-1');
    });

    it('goes straight back in the message box of a window that shows its chat, which says so', async () => {
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ sessionId: 'another-session', threadId: 'thread-1', threadName: 'Methods', reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('hello');
        expect(store.get(popupMessagesAtom)).toEqual([
            expect.objectContaining({ title: 'Message not sent', text: 'Your message is back in the message box.' }),
        ]);
        expect(store.get(popupMessagesAtom)[0].button).toBeUndefined();
        expect(kept.list()).toEqual([]);
    });

    it('is named in a notice of a window that shows another chat, whose button opens it', async () => {
        kept.keep({ threadId: 'thread-2', windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ sessionId: 'another-session', threadId: 'thread-2', threadName: 'Methods', reason: 'Too many responses at once' });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(store.get(popupMessagesAtom)[0]).toMatchObject({
            type: 'warning',
            title: 'Message not sent',
            text: 'Too many responses at once. Your message in “Methods” is back in that chat\'s message box.',
            expire: false,
            button: { text: 'Open chat' },
        });
        // Still kept, for the window that opens the chat.
        expect(kept.list()).toMatchObject([{ threadId: 'thread-2' }]);
    });

    it('goes straight back in the message box of a new chat that shows its failed message', async () => {
        chatStore().set(currentThreadIdAtom, null);
        // The chat shows the message that failed.
        chatStore().set(activeRunAtom, { id: 'run-1', status: 'error', user_prompt: { content: 'hello' }, model_messages: [] } as any);
        onTestFinished(() => chatStore().set(activeRunAtom, null));
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ sessionId: getSessionPort().sessionId, threadId: null, threadName: 'hello', reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('hello');
        expect(kept.list()).toEqual([]);
    });

    it('waits while the window opens a chat, whose message box is cleared once there', async () => {
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft() });
        store.set(threadNavigationSeqAtom, (seq) => seq + 1);
        createWindowRunViewer(store).messageNotSent({ sessionId: 'another-session', threadId: 'thread-1', threadName: null, reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toMatchObject([{ threadId: 'thread-1' }]);
        store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
    });

    it('waits for a chat still loading in the window, which takes it once loaded', async () => {
        store.set(isLoadingThreadAtom, true);
        kept.keep({ threadId: 'thread-1', windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ sessionId: 'another-session', threadId: 'thread-1', threadName: null, reason: null });
        await tick();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toMatchObject([{ threadId: 'thread-1' }]);
        expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBe(true);
        expect(store.get(currentMessageContentAtom)).toBe('hello');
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
            expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBe(true);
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
        expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toMatchObject([{ threadId: 'thread-1' }]);
    });

    it('is neither put back nor announced once another account signed in before the window got to it', async () => {
        const { setCredentialAdapter } = await import('@beaver/agent-core/transport/credentials');
        let generation = 1;
        setCredentialAdapter({ auth: {} as any, getGeneration: () => generation });
        onTestFinished(() => setCredentialAdapter(undefined));
        kept.keep({ threadId: 'thread-2', windowId: 'window-1', draft: draft() });
        createWindowRunViewer(store).messageNotSent({ sessionId: 'another-session', threadId: 'thread-2', threadName: 'Old account chat', reason: null });
        generation = 2;
        await tick();
        expect(store.get(popupMessagesAtom)).toEqual([]);
        expect(store.get(currentMessageContentAtom)).toBe('');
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
            sendNotInstalled: vi.fn(),
            keepUnsentMessage: vi.fn(),
            lastRefusal: () => null,
            stops: () => 0,
        };
        const composer = readComposerDraft(store.get);
        const ticket = { port, navigation: store.get(threadNavigationSeqAtom), generation, composer, draft: composer, inputs: {}, accepted: false, revocations: 0, refusalBefore: null, stopsBefore: 0 } as any;
        const sent = await sendFromTicket(store.get, store.set, ticket, async () => { generation = 2; });
        expect(sent).toBe(false);
        // The instance stops following it, so it holds its chat no longer; nothing goes back to a box.
        expect(port.sendNotInstalled).toHaveBeenCalledExactlyOnceWith('send:1', true, null, { silent: true });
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
        expect(await store.set(takeUnsentMessageAtom, 'thread-1')).toBe(true);
        expect(store.get(currentMessageExternalFilesAtom)).toEqual([record]);
    });

    it('stays kept when the window\'s new chat is named by a later message while its items are looked up', async () => {
        chatStore().set(currentThreadIdAtom, null);
        const zotero = (globalThis as any).Zotero;
        const items = zotero.Items;
        zotero.Items = { getByLibraryAndKeyAsync: async () => { chatStore().set(currentThreadIdAtom, 'thread-2'); return false; } };
        onTestFinished(() => { zotero.Items = items; });
        kept.keep({ threadId: null, windowId: 'window-1', draft: draft({ content: 'first question', items: [{ libraryId: 1, key: 'ITEM0001' }] }) });
        expect(await store.set(takeUnsentMessageAtom, null)).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(kept.list()).toMatchObject([{ threadId: null, draft: { content: 'first question' } }]);
    });
});
