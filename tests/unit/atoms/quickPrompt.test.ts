/**
 * What the quick prompt shortcut does, and how opening the popup prepares the
 * thread it composes into.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createStore } from 'jotai';

const mocks = vi.hoisted(() => ({
    newThread: vi.fn(async (_options?: unknown): Promise<number | undefined> => 0),
    addItems: vi.fn(async (_items: unknown) => {}),
    reader: null as any,
    annotationItems: new Map<string, any>(),
}));

vi.mock('../../../react/atoms/threads', async () => {
    const { atom } = await import('jotai');
    return {
        newThreadAtom: atom(null, async (_get, _set, options?: unknown) => mocks.newThread(options)),
    };
});
vi.mock('../../../react/atoms/agentRunAtoms', async () => {
    const { atom } = await import('jotai');
    return { isWSChatPendingAtom: atom(false) };
});
vi.mock('../../../react/atoms/chatAccess', async () => {
    const { atom } = await import('jotai');
    return { chatAccessGateAtom: atom<string | null>(null) };
});
vi.mock('../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    const quickPromptStateAtom = atom<{ mode: string } | null>(null);
    return {
        isSidebarVisibleAtom: atom(false),
        isThreadListViewAtom: atom(false),
        selectedZoteroTabIdAtom: atom('reader-1'),
        quickPromptStateAtom,
        isQuickPromptOpenAtom: atom((get) => get(quickPromptStateAtom) !== null),
    };
});
vi.mock('../../../react/atoms/messageComposition', async () => {
    const { atom } = await import('jotai');
    return {
        currentReaderAttachmentAtom: atom<unknown>(null),
        addItemsToCurrentMessageItemsAtom: atom(null, async (_get, _set, items: unknown) => mocks.addItems(items)),
    };
});
vi.mock('../../../react/utils/readerUtils', () => ({ getCurrentReader: () => mocks.reader }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import type { AgentRun } from '@beaver/agent-core/agents/types';
import { activeRunAtom, currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { isWSChatPendingAtom } from '../../../react/atoms/agentRunAtoms';
import { chatAccessGateAtom } from '../../../react/atoms/chatAccess';
import { isSidebarVisibleAtom, isThreadListViewAtom, selectedZoteroTabIdAtom } from '../../../react/atoms/ui';
import { currentReaderAttachmentAtom } from '../../../react/atoms/messageComposition';
import { threadNavigationSeqAtom } from '../../../react/atoms/threadNavigation';
import { jobWaitAtom } from '../../../src/services/agentRuns/jobWait';
import {
    closeQuickPromptAtom,
    isQuickPromptOpenAtom,
    openQuickPromptAtom,
    quickPromptStateAtom,
    toggleQuickPromptAtom,
} from '../../../react/atoms/quickPrompt';

function run(status: AgentRun['status']): AgentRun {
    return {
        id: 'run-1',
        user_id: 'user-1',
        thread_id: 'thread-1',
        agent_name: 'beaver',
        user_prompt: { content: 'Summarize', attachments: [] } as any,
        status,
        model_messages: [],
        model_name: 'test',
        created_at: '2026-09-08T10:00:00.000Z',
        consent_to_share: false,
    };
}

let store = createStore();

beforeEach(() => {
    vi.clearAllMocks();
    store = createStore();
    mocks.reader = null;
    mocks.annotationItems.clear();
    (globalThis as any).Zotero = {
        Items: {
            getByLibraryAndKeyAsync: async (_libraryID: number, key: string) => mocks.annotationItems.get(key) ?? null,
        },
    };
});

function attachment(id: number, libraryID = 1) {
    return { id, libraryID, key: `ATT${id}`, isAnnotation: () => false } as any;
}

function annotation(key: string) {
    const item = { key, libraryID: 1, isAnnotation: () => true } as any;
    mocks.annotationItems.set(key, item);
    return item;
}

describe('openQuickPromptAtom', () => {
    it('leaves a reply with its chat instead of carrying it into a new prompt', async () => {
        store.set(currentThreadIdAtom, 'chat');
        await store.set(openQuickPromptAtom);
        expect(mocks.newThread).toHaveBeenCalledWith({ window: null, preserveDraft: false });
    });

    it('starts a fresh thread but keeps the draft, and leaves the chat list view', async () => {
        store.set(isThreadListViewAtom, true);
        await store.set(openQuickPromptAtom);
        expect(mocks.newThread).toHaveBeenCalledWith({ window: null, preserveDraft: true });
        expect(store.get(quickPromptStateAtom)).toEqual({ mode: 'compose' });
        expect(store.get(isThreadListViewAtom)).toBe(false);
        expect(store.get(isQuickPromptOpenAtom)).toBe(true);
    });

    it('opens on a fresh thread while the open chat is responding, waiting on a fill or sending: that chat goes on behind it', async () => {
        for (const [live, preserveDraft] of [
            [() => store.set(activeRunAtom, run('in_progress')), false],
            [() => store.set(jobWaitAtom, { threadId: 'thread-1', runId: 'run-1', toolCallId: 'call-1', jobId: 'job-1' }), true],
            [() => store.set(isWSChatPendingAtom, true), true],
        ] as const) {
            store = createStore();
            mocks.newThread.mockClear();
            live();
            await store.set(openQuickPromptAtom);
            expect(mocks.newThread).toHaveBeenCalledWith({ window: null, preserveDraft });
            expect(store.get(quickPromptStateAtom)).toEqual({ mode: 'compose' });
        }
    });

    it.each(['new chat', 'annotation lookup', 'reader tab switch'])('yields to navigation during %s', async (phase) => {
        store.set(activeRunAtom, run('in_progress'));
        store.set(currentReaderAttachmentAtom, attachment(82));
        mocks.reader = { itemID: 82, _internalReader: { _state: { selectedAnnotationIDs: ['ANN1'] } } };
        if (phase === 'new chat') mocks.newThread.mockResolvedValueOnce(undefined);
        vi.spyOn(Zotero.Items, 'getByLibraryAndKeyAsync').mockImplementationOnce(async () => {
            if (phase === 'annotation lookup') store.set(threadNavigationSeqAtom, 1);
            if (phase === 'reader tab switch') store.set(selectedZoteroTabIdAtom, 'reader-2');
            return annotation('ANN1');
        });

        await store.set(openQuickPromptAtom);

        expect(mocks.addItems).not.toHaveBeenCalled();
        expect(store.get(quickPromptStateAtom)).toBeNull();
    });

    it('attaches the annotations selected in the open reader', async () => {
        const file = attachment(82);
        const selected = annotation('ANN1');
        annotation('ANN2');
        mocks.reader = { itemID: 82, _internalReader: { _state: { selectedAnnotationIDs: ['ANN1', 'MISSING'] } } };
        store.set(currentReaderAttachmentAtom, file);
        await store.set(openQuickPromptAtom);
        expect(mocks.addItems).toHaveBeenCalledTimes(1);
        expect(mocks.addItems).toHaveBeenCalledWith([selected]);
        expect(store.get(quickPromptStateAtom)).toEqual({ mode: 'compose' });
    });

    it('does not attach annotations from a reader whose file is not the staged attachment', async () => {
        annotation('ANN1');
        mocks.reader = { itemID: 82, _internalReader: { _state: { selectedAnnotationIDs: ['ANN1'] } } };
        // An excluded library leaves no attachment; a different file is not the one in front of the user.
        store.set(currentReaderAttachmentAtom, null);
        await store.set(openQuickPromptAtom);
        store.set(currentReaderAttachmentAtom, attachment(99));
        await store.set(openQuickPromptAtom);
        expect(mocks.addItems).not.toHaveBeenCalled();
    });

    it('still opens when attaching the annotations fails', async () => {
        annotation('ANN1');
        mocks.reader = { itemID: 82, _internalReader: { _state: { selectedAnnotationIDs: ['ANN1'] } } };
        store.set(currentReaderAttachmentAtom, attachment(82));
        mocks.addItems.mockRejectedValueOnce(new Error('boom'));
        await store.set(openQuickPromptAtom);
        expect(store.get(quickPromptStateAtom)).toEqual({ mode: 'compose' });
    });

});

describe('toggleQuickPromptAtom', () => {
    it('opens the popup while the sidebar is closed', async () => {
        await expect(store.set(toggleQuickPromptAtom)).resolves.toBe('opened');
        expect(store.get(quickPromptStateAtom)).toEqual({ mode: 'compose' });
    });

    it('treats a second press while the first is still opening as the same press', async () => {
        let finish: () => void = () => {};
        mocks.newThread.mockImplementationOnce(() => new Promise<number>((resolve) => { finish = () => resolve(0); }));
        const first = store.set(toggleQuickPromptAtom);
        const second = store.set(toggleQuickPromptAtom);
        finish();
        await expect(first).resolves.toBe('opened');
        await expect(second).resolves.toBe('opened');
        expect(store.get(quickPromptStateAtom)).toEqual({ mode: 'compose' });
        expect(mocks.newThread).toHaveBeenCalledTimes(1);
    });

    it('closes an open popup', async () => {
        await store.set(openQuickPromptAtom);
        await expect(store.set(toggleQuickPromptAtom)).resolves.toBe('closed');
        expect(store.get(quickPromptStateAtom)).toBeNull();
    });

    it('asks the caller to swap the open sidebar for the popup', async () => {
        store.set(isSidebarVisibleAtom, true);
        await expect(store.set(toggleQuickPromptAtom)).resolves.toBe('replace-sidebar');
        // Opening waits for the caller to close the sidebar first.
        expect(store.get(quickPromptStateAtom)).toBeNull();
        expect(mocks.newThread).not.toHaveBeenCalled();
    });

    it('shows why a chat cannot start instead of the composer when the account is gated', async () => {
        store.set(chatAccessGateAtom as any, 'update-required');
        await expect(store.set(toggleQuickPromptAtom)).resolves.toBe('opened');
        expect(store.get(quickPromptStateAtom)).toEqual({ mode: 'blocked', reason: 'update-required' });
        expect(mocks.newThread).not.toHaveBeenCalled();
    });

    it('puts the account gate before the busy notice', async () => {
        store.set(chatAccessGateAtom as any, 'signed-out');
        store.set(activeRunAtom, run('in_progress'));
        await store.set(openQuickPromptAtom);
        expect(store.get(quickPromptStateAtom)).toEqual({ mode: 'blocked', reason: 'signed-out' });
    });
});

describe('closeQuickPromptAtom', () => {
    it('clears the popup state', async () => {
        await store.set(openQuickPromptAtom);
        store.set(closeQuickPromptAtom);
        expect(store.get(isQuickPromptOpenAtom)).toBe(false);
    });
});
