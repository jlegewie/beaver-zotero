/**
 * Deleting a chat from a window: the confirm says when the chat is still
 * responding (deleting stops it), a delete that did not happen says why, and
 * every window that shows a deleted chat opens a new one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

const { newThread } = vi.hoisted(() => ({ newThread: vi.fn() }));
vi.mock('../../../react/atoms/threads', async (importOriginal) => {
    const { atom } = await import('jotai');
    return {
        ...(await importOriginal<object>()),
        newThreadAtom: atom(null, (_get, _set, options: unknown) => newThread(options)),
    };
});
vi.mock('../../../react/runtime/windowRuntime', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    getWindowRuntime: () => ({ id: 'window-1' }),
    tryGetWindowRuntime: () => ({ id: 'window-1', status: 'ready' }),
}));

import '../../helpers/localRunSession';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { store } from '../../../react/store';
import { runSessionStore } from '../../../react/runtime/runSessionStore';
import { runActivityAtom } from '../../../react/atoms/runActivity';
import { confirmAndDeleteThread } from '../../../react/utils/threadActions';
import { attachThreadProjection, DELETED_ELSEWHERE_NOTICE } from '../../../react/runtime/threadProjection';
import { currentMessageContentAtom } from '../../../react/atoms/messageComposition';
import { popupMessagesAtom } from '../../../react/atoms/ui';
import { threadNavigationSeqAtom, threadNavigationSettledAtom } from '../../../react/atoms/threadNavigation';
import { UnsentMessages, type UnsentDraft } from '../../../src/services/agentRuns/unsentMessages';

const win = { closed: false } as unknown as Window;
const zotero = () => (globalThis as any).Zotero;

describe('deleting a chat from a window', () => {
    let deleteThread: ReturnType<typeof vi.fn>;
    let confirm: ReturnType<typeof vi.fn>;
    let alert: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        vi.clearAllMocks();
        deleteThread = vi.fn().mockResolvedValue(undefined);
        confirm = vi.fn(() => 0);
        alert = vi.fn();
        zotero().Prompt = { confirm, BUTTON_TITLE_YES: 'Yes', BUTTON_TITLE_NO: 'No', BUTTON_TITLE_CANCEL: 'Cancel' };
        zotero().alert = alert;
        zotero().Beaver = { ...(zotero().Beaver ?? {}), threads: { deleteThread } };
        store.set(runActivityAtom, []);
    });

    afterEach(() => {
        delete zotero().Prompt;
        delete zotero().alert;
    });

    it('says a responding chat is stopped by deleting it', async () => {
        store.set(runActivityAtom, [{ threadId: 'thread-1', sessionId: 's1', awaiting: null, startedAt: 1 }]);

        expect(await confirmAndDeleteThread('thread-1', win)).toBe(true);

        expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
            text: 'Deleting this chat will stop the response. This can\'t be undone.',
            button0: 'Stop and delete',
            button1: 'Cancel',
            defaultButton: 1,
        }));
        expect(deleteThread).toHaveBeenCalledWith('thread-1', 'window-1', expect.any(Number));
    });

    it('mentions both the response and saved replies before deleting a marked chat', async () => {
        const { storedChatDraftsAtom } = await import('../../../react/atoms/threadList');
        store.set(storedChatDraftsAtom, [{ threadId: 'thread-1' } as any]);
        store.set(runActivityAtom, [{ threadId: 'thread-1', sessionId: 's1', awaiting: null, startedAt: 1, waitingSince: null, working: true }]);
        confirm.mockReturnValue(1);
        await confirmAndDeleteThread('thread-1', win);
        expect(confirm.mock.calls[0][0].text).toContain('stop the response and discard its draft reply');
        expect(deleteThread).not.toHaveBeenCalled();
        store.set(storedChatDraftsAtom, []);
    });

    it('asks as before for a chat with nothing going', async () => {
        store.set(runActivityAtom, [{ threadId: 'thread-2', sessionId: 's2', awaiting: null, startedAt: 1 }]);

        await confirmAndDeleteThread('thread-1', win);

        expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
            text: 'Are you sure you want to delete this chat? This action cannot be undone.',
            button0: 'Yes',
        }));
    });

    it('deletes nothing when the user cancels', async () => {
        confirm.mockReturnValue(1);
        expect(await confirmAndDeleteThread('thread-1', win)).toBe(false);
        expect(deleteThread).not.toHaveBeenCalled();
    });

    it('says why a confirmed delete did not happen', async () => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        deleteThread.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'thread_busy' }));
        expect(await confirmAndDeleteThread('thread-1', win)).toBe(false);
        expect(alert).toHaveBeenLastCalledWith(win, 'Chat not deleted', 'This chat is still busy. Try again in a moment.');

        deleteThread.mockRejectedValueOnce(new Error('offline'));
        await confirmAndDeleteThread('thread-1', win);
        expect(alert).toHaveBeenLastCalledWith(win, 'Chat not deleted', 'Beaver could not delete this chat. Try again later.');
    });
});

describe('a window showing a chat deleted in this Zotero', () => {
    it('opens a new chat, keeping its message box, and leaves other chats alone', () => {
        const listeners = new Map<string, (detail: unknown) => void>();
        const hostWindow = {} as Window;
        zotero().Beaver = {
            ...(zotero().Beaver ?? {}),
            threads: { subscribe: () => () => {}, rememberNewChat: vi.fn(), setAwaitingInput: vi.fn(), touchThread: vi.fn() },
            presence: {
                subscribe: () => () => {},
                getSnapshot: () => ({ claims: [], history: {}, deleted: [] }),
            },
            runtime: {
                subscribeWindow: (_runtime: unknown, name: string, listener: (detail: unknown) => void) => {
                    listeners.set(name, listener);
                    return () => listeners.delete(name);
                },
                addWindowCleanup: vi.fn(),
            },
        };
        runSessionStore().set(currentThreadIdAtom, 'thread-1');
        attachThreadProjection({ id: 'window-1', status: 'ready', hostWindow } as any);
        expect(store.get(currentThreadIdAtom)).toBe('thread-1');

        listeners.get('threads:deleted')!({ threadId: 'thread-2' });
        expect(newThread).not.toHaveBeenCalled();

        listeners.get('threads:deleted')!({ threadId: 'thread-1' });
        // The new chat leaves a message kept for it to the deletion, which takes it itself.
        expect(newThread).toHaveBeenCalledExactlyOnceWith({ window: hostWindow, preserveDraft: true, leaveUnsent: true });
    });
});

const draftOf = (content: string, fromDeletedChat = true): UnsentDraft => ({ content, pills: [], items: [], automaticItemKeys: [], collections: [], automaticCollections: [], views: [], files: [], fileKeys: [], readerAction: null, fromDeletedChat });

describe('the message box in an open chat', () => {
    let listeners: Map<string, (detail: unknown) => void>;
    let kept: UnsentMessages;

    beforeEach(() => {
        newThread.mockReset();
        // The window shows a new chat once the navigation is done.
        newThread.mockImplementation(async () => {
            const navigation = store.get(threadNavigationSeqAtom) + 1;
            store.set(threadNavigationSeqAtom, navigation);
            runSessionStore().set(currentThreadIdAtom, null);
            store.set(threadNavigationSettledAtom, navigation);
            return navigation;
        });
        listeners = new Map();
        kept = new UnsentMessages(() => {});
        zotero().Beaver = {
            ...(zotero().Beaver ?? {}),
            agentRuns: {
                peekUnsentMessage: (windowId: string, threadId: string | null) => kept.peek(threadId, windowId),
                takeUnsentMessage: (windowId: string, threadId: string | null) => kept.take(threadId, windowId),
            },
            threads: { subscribe: () => () => {}, rememberNewChat: vi.fn(), setAwaitingInput: vi.fn(), touchThread: vi.fn() },
            presence: {
                subscribe: () => () => {},
                getSnapshot: () => ({ claims: [], history: {}, deleted: [] }),
            },
            runtime: {
                subscribeWindow: (_runtime: unknown, name: string, listener: (detail: unknown) => void) => {
                    listeners.set(name, listener);
                    return () => listeners.delete(name);
                },
                addWindowCleanup: vi.fn(),
            },
        };
        store.set(popupMessagesAtom, []);
        runSessionStore().set(currentThreadIdAtom, 'thread-1');
        attachThreadProjection({ id: 'window-1', status: 'ready', hostWindow: {} as Window } as any);
    });

    afterEach(() => {
        store.set(currentMessageContentAtom, '');
        store.set(popupMessagesAtom, []);
    });

    const notices = () => store.get(popupMessagesAtom).filter((message) => message.text === DELETED_ELSEWHERE_NOTICE);

    it('shows no popup while typing a reply in a chat open in another window', () => {
        zotero().Beaver.agentRuns.hasOtherView = () => true;
        store.set(currentMessageContentAtom, 'Still composing');
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });

    it('moves the text to a new chat and says so', async () => {
        store.set(currentMessageContentAtom, 'Summarize this');
        listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: false });
        await vi.waitFor(() => expect(notices()).toHaveLength(1));
        expect(newThread).toHaveBeenCalledWith(expect.objectContaining({ preserveDraft: true }));
        expect(store.get(currentMessageContentAtom)).toBe('Summarize this');
    });

    it('says nothing when the message box was empty', async () => {
        listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: false });
        await vi.waitFor(() => expect(newThread).toHaveBeenCalled());
        await Promise.resolve();
        expect(notices()).toHaveLength(0);
    });

    it('says nothing when another navigation overtook the new chat', async () => {
        newThread.mockReset();
        newThread.mockResolvedValue(undefined);
        store.set(currentMessageContentAtom, 'Summarize this');
        listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: false });
        await vi.waitFor(() => expect(newThread).toHaveBeenCalled());
        await Promise.resolve();
        expect(notices()).toHaveLength(0);
    });

    it('says nothing for a chat deleted in this Zotero', async () => {
        store.set(currentMessageContentAtom, 'Summarize this');
        listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: true });
        await vi.waitFor(() => expect(newThread).toHaveBeenCalled());
        await Promise.resolve();
        expect(notices()).toHaveLength(0);
    });

    describe('with a message on its way into the chat, or kept for it, which the instance kept for a new chat', () => {
        it('puts it in the new chat\'s message box and says so', async () => {
            kept.keep({ threadId: null, windowId: 'window-1', draft: draftOf('Sent just before the deletion') });
            listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: false });
            await vi.waitFor(() => expect(notices()).toHaveLength(1));
            expect(store.get(currentMessageContentAtom)).toBe('Sent just before the deletion');
            expect(kept.list()).toEqual([]);
        });

        it('puts it after what the box held, with one notice', async () => {
            store.set(currentMessageContentAtom, 'Typed meanwhile');
            kept.keep({ threadId: null, windowId: 'window-1', draft: draftOf('Sent just before the deletion') });
            listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: false });
            await vi.waitFor(() => expect(kept.list()).toEqual([]));
            await vi.waitFor(() => expect(store.get(popupMessagesAtom)).toEqual([expect.objectContaining({
                title: 'Chat deleted',
                text: 'This chat was deleted on another device. Your unsent message was added to your draft. Review it before sending.',
            })]));
            expect(store.get(currentMessageContentAtom)).toBe('Typed meanwhile\n\nSent just before the deletion');
        });

        it('takes one whose window closed, for the next new chat', async () => {
            kept.keep({ threadId: null, windowId: null, draft: draftOf('From a closed window') });
            listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: false });
            await vi.waitFor(() => expect(store.get(currentMessageContentAtom)).toBe('From a closed window'));
        });

        it('leaves another window\'s message kept', async () => {
            kept.keep({ threadId: null, windowId: 'window-2', draft: draftOf('Theirs') });
            listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: false });
            await vi.waitFor(() => expect(newThread).toHaveBeenCalled());
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(store.get(currentMessageContentAtom)).toBe('');
            expect(notices()).toHaveLength(0);
            expect(kept.list()).toHaveLength(1);
        });

        it('takes a message the window kept for a new chat before, saying nothing of the deletion', async () => {
            kept.keep({ threadId: null, windowId: 'window-1', draft: draftOf('An earlier new chat\'s message', false) });
            listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: false });
            await vi.waitFor(() => expect(store.get(currentMessageContentAtom)).toBe('An earlier new chat\'s message'));
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(notices()).toHaveLength(0);
        });

        it('says the message was not sent when the chat was deleted in this Zotero', async () => {
            // The instance says why with the message it keeps (`UnsentDraft.notice`).
            kept.keep({ threadId: null, windowId: 'window-1', draft: { ...draftOf('Sent just before the deletion'), notice: '“Methods” was deleted. ' } });
            listeners.get('threads:deleted')!({ threadId: 'thread-1', deletedHere: true });
            await vi.waitFor(() => expect(store.get(popupMessagesAtom).map((message) => message.text)).toContain('“Methods” was deleted. Your draft has been restored.'));
            expect(store.get(currentMessageContentAtom)).toBe('Sent just before the deletion');
            expect(notices()).toHaveLength(0);
        });
    });
});
