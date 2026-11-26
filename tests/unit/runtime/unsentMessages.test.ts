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
import { restoreUnsentDraftAtom, takeUnsentMessageAtom } from '../../../react/atoms/unsentMessages';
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

initializeWindowRuntime({ id: 'window-1', status: 'ready', hostWindow: {} } as any);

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
});
