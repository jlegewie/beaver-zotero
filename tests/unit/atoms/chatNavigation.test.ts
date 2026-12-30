import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createThreadStore as createStore, withThreads } from '../../helpers/threadRepository';
import { LOCAL_WINDOW_ID, attachNewLocalWindow, chatStore, localRuns, shownSession, windowChatStore } from '../../helpers/localRunSession';

// =============================================================================
// Module mocks — react/atoms/threads drags in the WS layer, citations, and
// supabase-backed services; stub everything the thread atoms touch.
// =============================================================================

const attachCollectionsMock = vi.hoisted(() => vi.fn());
const citationSteps = vi.hoisted(() => [] as string[]);
const cancelMock = vi.hoisted(() => vi.fn());
const parkRunMock = vi.hoisted(() => vi.fn(async () => 'ended'));
const getThreadRunsMock = vi.hoisted(() => vi.fn());
const getThreadMock = vi.hoisted(() => vi.fn());
vi.mock('@beaver/agent-core/transport/agentService', () => ({
    agentRunService: {
        getThreadRuns: (...args: unknown[]) => getThreadRunsMock(...args),
        // Reads the tail and activity through the history mock, as the real
        // service does on a server without the activity endpoint.
        getThreadActivity: async (threadId: string) => {
            const history = await getThreadRunsMock(threadId, false);
            return { tail_run_id: history.tail_run_id, activity: history.activity };
        },
    },
    agentService: {
        cancel: (...args: unknown[]) => cancelMock(...args),
        cancelHandoff: () => null,
        isReattaching: () => false,
        parkRun: (...args: unknown[]) => parkRunMock(...(args as [])),
    },
}));

vi.mock('@beaver/agent-core/transport/threadService', () => ({
    threadService: { getThread: (...args: unknown[]) => getThreadMock(...args) },
}));

vi.mock('../../../src/utils/zoteroUtils', () => ({
    loadFullItemDataWithAllTypes: vi.fn(),
    currentZoteroInstanceRef: vi.fn(() => ({ zoteroUserId: '111', zoteroLocalId: 'CURKEY' })),
}));

const getPrefMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/prefs', () => ({
    getPref: (...args: unknown[]) => getPrefMock(...args),
}));

const confirmMock = vi.hoisted(() => vi.fn());
vi.mock('@beaver/agent-ui/host', () => ({
    getHost: () => ({ dialogs: { confirm: confirmMock } }),
}));

vi.mock('../../../react/atoms/messageComposition', async () => {
    const { atom } = await import('jotai');
    return {
        hasComposerDraftAtom: atom(false),
        canLeaveComposer: () => true,
        readerActionContextAtom: atom(null),
        currentMessageItemsAtom: atom<unknown[]>([]),
        clearComposerAtom: atom(null, () => {}),
        currentMessageCollectionsAtom: atom<unknown[]>([]),
        currentMessageViewsAtom: atom<unknown[]>([]),
        currentMessageExternalFilesAtom: atom<unknown[]>([]),
        updateMessageCollectionsFromZoteroSelectionAtom: atom(null, () => attachCollectionsMock()),
        updateMessageItemsFromZoteroSelectionAtom: atom(null, () => {}),
        updateReaderAttachmentAtom: atom(null, () => {}),
    };
});

vi.mock('../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return {
        isLibraryTabAtom: atom(true),
        isThreadListViewAtom: atom(false),
        popupMessagesAtom: atom<unknown[]>([]),
        isSidebarVisibleAtom: atom(false),
        isWebSearchEnabledAtom: atom(false),
        removePopupMessagesByTypeAtom: atom(null, () => {}),
        userScrolledAtom: atom(false),
        windowUserScrolledAtom: atom(false),
        isAtBottomAtom: atom(true),
        windowIsAtBottomAtom: atom(true),
    };
});

vi.mock('@beaver/agent-core/citations/atoms', async () => {
    const { atom } = await import('jotai');
    return {
        citationsAtom: atom<unknown[]>([]),
        citationMapAtom: atom(new Map()),
        processCitationsAtom: atom(null, () => { citationSteps.push('number'); }),
        resetCitationMarkersAtom: atom(null, () => { citationSteps.push('reset'); }),
        mergePageLabelsByAttachmentIdAtom: atom(null, () => {}),
    };
});

vi.mock('../../../react/utils/pageLabels', () => ({
    preloadPageLabelsForCitations: vi.fn(async () => new Map()),
}));

// The Zotero-only citation onboarding tip; stubbing it keeps the popup/prefs
// chain out of the thread atoms' import graph.
vi.mock('../../../react/atoms/citationTip', async () => {
    const { atom } = await import('jotai');
    return { maybeShowCitationTipAtom: atom(null, () => {}) };
});

// Partial mock: the module only pulls in jotai, so keep every atom real and stub
// just the reset. A hand-written export list would silently resolve any atom
// added later to `undefined`, and loadThreadAtom writes to several of them.
vi.mock('../../../react/atoms/messageUIState', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../../../react/atoms/messageUIState')>();
    const { atom } = await import('jotai');
    return { ...actual, resetMessageUIStateAtom: atom(null, () => {}) };
});

vi.mock('../../../react/atoms/externalReferences', async () => {
    const { atom } = await import('jotai');
    return {
        checkExternalReferencesAtom: atom(null, () => {}),
    };
});

vi.mock('@beaver/agent-core/citations/externalReferences', async (importOriginal) => {
    const { atom } = await import('jotai');
    return {
        ...(await importOriginal<object>()),
        clearExternalReferenceCacheAtom: atom(null, () => { citationSteps.push('clear-references'); }),
        addExternalReferencesToMappingAtom: atom(null, () => {}),
    };
});

vi.mock('@beaver/agent-core/run-state/atoms', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    resetRunSelectorCaches: () => {},
}));

vi.mock('../../../react/atoms/agentRunAtoms', async (importOriginal) => {
    const { atom } = await import('jotai');
    return {
        ...(await importOriginal<object>()),
        abandonActiveRunLocallyAtom: atom(null, () => {}),
    };
});

vi.mock('../../../src/services/agentRuns/parkedRuns', async (importOriginal) => {
    const { atom } = await import('jotai');
    return {
        ...(await importOriginal<object>()),
        clearParkedAnswersAtom: atom(null, () => {}),
        syncParkedCardsAtom: atom(null, () => {}),
    };
});

vi.mock('../../../react/agents/agentActions', async () => {
    const { atom } = await import('jotai');
    return {
        // Session state, which the window reaches by name.
        threadAgentActionsAtom: (await import('../../../src/services/agentRuns/chatAgentActions')).threadAgentActionsAtom,
        resumeUnrecordedResultsAtom: atom(null, () => {}),
        isCreateItemAgentAction: vi.fn(() => false),
        isImportItemAgentAction: vi.fn(() => false),
        validateAppliedAgentAction: vi.fn(async () => 'valid' as const),
        // Session state: the session's own action, which the window reaches by name.
        clearAllPendingApprovalsAtom: (await import('../../../src/services/agentRuns/pendingApprovals')).clearAllPendingApprovalsAtom,
        pendingApprovalsAtom: (await import('../../../src/services/agentRuns/pendingApprovals')).pendingApprovalsAtom,
        resetAgentActionSelectorCaches: vi.fn(),
    };
});

vi.mock('@beaver/agent-core/run-state/pendingQuestions', async (importOriginal) => {
    const { atom } = await import('jotai');
    return { ...(await importOriginal<object>()), clearAllPendingQuestionsAtom: atom(null, () => {}) };
});

vi.mock('../../../react/agents/toolResultProcessing', () => ({
    processToolReturnResults: vi.fn(async () => {}),
}));

vi.mock('../../../react/compat/legacyToolResults', () => ({
    upgradeToolReturn: vi.fn(),
}));

vi.mock('../../../react/utils/agentActionUtils', () => ({
    loadItemDataForAgentActions: vi.fn(async () => {}),
}));

vi.mock('../../../react/utils/annotationUtils', () => ({
    BeaverTemporaryAnnotations: { cleanupAll: vi.fn(async () => {}) },
}));

vi.mock('../../../react/types/attachments/converters', () => ({
    enrichMessageAttachmentStub: vi.fn(),
}));

vi.mock('../../../src/utils/libraryIdentity', () => ({
    resolveItemReference: vi.fn(async () => ({ status: 'not_found' })),
}));

import {
    newThreadAtom,
    loadThreadAtom,
    currentThreadIdAtom,
    shownThreadLoadFailureAtom,
} from '../../../react/atoms/threads';
import { threadNavigationSeqAtom } from '../../../react/atoms/threadNavigation';
import { ApiError } from '@beaver/agent-core/types/apiErrors';
import { historyLoadedAtom } from '../../../src/services/agentRuns/threadAdmission';
import { isLibraryTabAtom, isWebSearchEnabledAtom, popupMessagesAtom } from '../../../react/atoms/ui';
import { activeRunAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { threadAgentActionsAtom, validateAppliedAgentAction } from '../../../react/agents/agentActions';
import { upsertAgentActionsAtom } from '../../../src/services/agentRuns/chatAgentActions';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { processToolReturnResults } from '../../../react/agents/toolResultProcessing';
import { isWSChatPendingAtom } from '../../../react/atoms/agentRunAtoms';
import { jobWaitAtom } from '../../../src/services/agentRuns/jobWait';
import { chatFillsAtom, recordChatFill } from '@beaver/agent-core/run-state/tableChatFills';
import type { TableFillJobSnapshot } from '@beaver/agent-core/protocol/tableFillProtocol';
import { resolveItemReference } from '../../../src/utils/libraryIdentity';
import { initializeWindowRuntime } from '../../../react/runtime/windowRuntime';

const run = (status: string) => ({ id: 'run-1', status });

const CURRENT_IDENTITY = { zoteroUserId: '111', zoteroLocalId: 'CURKEY' };

/** Args that isolate the interrupt confirm from loadThreadAtom's other gates. */
const loadArgs = {
    user_id: 'u1',
    threadId: 'thread-1',
    threadName: 'Thread',
    threadIdentity: CURRENT_IDENTITY,
    skipInstanceMismatchConfirm: true,
};

describe('chat navigation', () => {
    let store: ReturnType<typeof createStore>;

    beforeEach(() => {
        vi.clearAllMocks();
        attachNewLocalWindow();
        store = withThreads(windowChatStore);
        getPrefMock.mockReturnValue(false);
        confirmMock.mockReturnValue(true);
        getThreadRunsMock.mockResolvedValue({ runs: [], agent_actions: [] });
        getThreadMock.mockResolvedValue({ name: 'Thread', zotero_user_id: '111', zotero_local_id: 'CURKEY' });
    });

    describe('newThreadAtom', () => {
        it.each([
            [true, true, false, true],
            [false, true, false, false],
            [true, false, false, false],
            [true, true, true, false],
        ])('auto-attaches collections only when enabled in library view (preference=%s, library=%s, skip=%s)', async (enabled, library, skip, expected) => {
            getPrefMock.mockImplementation((name) => name === 'addSelectedItemsOnNewThread' ? enabled : 10);
            store.set(isLibraryTabAtom, library);
            await store.set(newThreadAtom, { skipAutoPopulate: skip });
            expect(attachCollectionsMock).toHaveBeenCalledTimes(expected ? 1 : 0);
        });

    });

    /** A live run waits on a fill whose table is not open: one question, naming the fill. */
    /**
     * Work started in one chat asks this counter whether it has been left
     * behind. The thread id cannot answer: a new chat opened from an unnamed
     * first run leaves it null on both sides, and a load writes it only after
     * its own awaits.
     */
    /**
     * A run belongs to its chat's session: leaving the chat never asks, and
     * never stops, parks or leaves the run.
     */
    describe('leaving a chat with a run going', () => {
        it.each(['in_progress', 'awaiting_deferred'])('starts a new chat without asking or stopping a run %s', async (status) => {
            store.set(activeRunAtom, run(status));
            store.set(isWSChatPendingAtom, true);
            const left = shownSession();

            await store.set(newThreadAtom, { skipAutoPopulate: true });
            expect(localRuns.portOf(left.id)).not.toBeNull();

            expect(confirmMock).not.toHaveBeenCalled();
            expect(cancelMock).not.toHaveBeenCalled();
            expect(parkRunMock).not.toHaveBeenCalled();
            // The window shows a new chat; the run goes on in the chat it left.
            expect(shownSession()).not.toBe(left);
            expect(store.get(activeRunAtom)).toBeNull();
            expect(left.store.get(activeRunAtom)).toEqual(run(status));
        });

        it('opens another chat without asking or stopping the run', async () => {
            store.set(activeRunAtom, run('in_progress'));
            store.set(isWSChatPendingAtom, true);
            const left = shownSession();

            expect(await store.set(loadThreadAtom, { ...loadArgs, threadId: 'thread-2' })).toBe(true);
            expect(localRuns.portOf(left.id)).not.toBeNull();

            expect(confirmMock).not.toHaveBeenCalled();
            expect(cancelMock).not.toHaveBeenCalled();
            expect(parkRunMock).not.toHaveBeenCalled();
            // The window shows the other chat; the run goes on in the chat it left.
            expect(shownSession()).not.toBe(left);
            expect(store.get(currentThreadIdAtom)).toBe('thread-2');
            expect(left.store.get(activeRunAtom)).toEqual(run('in_progress'));
        });

        it('leaves a fill the run waits on running, and the wait in place', async () => {
            store.set(activeRunAtom, run('in_progress'));
            store.set(jobWaitAtom, { threadId: 'thread-0', runId: 'run-1', toolCallId: 'call-1', jobId: 'job-1' });
            const stop = vi.fn();
            const beaver = (globalThis as any).Zotero.Beaver;
            (globalThis as any).Zotero.Beaver = { ...beaver, tableFills: { stop, agent: { release: stop }, getJob: () => null } };
            onTestFinished(() => { (globalThis as any).Zotero.Beaver = beaver; });

            await store.set(newThreadAtom, { skipAutoPopulate: true });

            expect(confirmMock).not.toHaveBeenCalled();
            expect(stop).not.toHaveBeenCalled();
        });
    });

    describe('a message of the chat that was not sent', () => {
        it('is asked for when the chat opens, or a new chat starts for one typed in a new chat', async () => {
            initializeWindowRuntime({ id: LOCAL_WINDOW_ID, status: 'ready', hostWindow: {} } as any);
            const peekUnsentMessage = vi.spyOn(localRuns, 'peekUnsentMessage').mockReturnValue(null);

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(true);
            expect(peekUnsentMessage).toHaveBeenLastCalledWith(LOCAL_WINDOW_ID, 'thread-1');

            await store.set(newThreadAtom, { skipAutoPopulate: true });
            expect(peekUnsentMessage).toHaveBeenLastCalledWith(LOCAL_WINDOW_ID, null);
        });
    });

    describe('opening a chat its session already holds', () => {
        const failed = (id: string) => ({
            id, status: 'error', model_messages: [], user_prompt: { content: id },
            error: { type: 'connection_error', message: 'Lost', is_retryable: true },
        });
        const saved = { id: 'saved', status: 'completed', model_messages: [], user_prompt: { content: 'saved' } };

        beforeEach(() => {
            store.set(currentThreadIdAtom, 'thread-1');
            store.set(threadRunsAtom, [saved, failed('earlier-failure')] as any);
            store.set(activeRunAtom, failed('failure') as any);
            getThreadRunsMock.mockResolvedValue({ runs: [saved], agent_actions: [], tail_run_id: 'saved', activity: { state: 'idle', run_id: null } });
        });

        it.each([
            ['from another window', { canCommit: () => true }],
            ['again in the same window', {}],
        ])('keeps the messages the server never saved, with their Retry, %s', async (_label, options) => {
            expect(await store.set(loadThreadAtom, { ...loadArgs, ...options })).toBe(true);

            expect(store.get(activeRunAtom)?.id).toBe('failure');
            expect(store.get(threadRunsAtom).map((kept) => kept.id)).toEqual(['saved', 'earlier-failure']);
        });

        it('does not show a chat deleted while another window\'s load of it ran', async () => {
            store.set(currentThreadIdAtom, 'thread-0');
            const beaver = (globalThis as any).Zotero.Beaver;
            (globalThis as any).Zotero.Beaver = { ...beaver, presence: { isDeleted: (id: string) => id === 'thread-1', getSnapshot: () => ({ history: {} }) } };
            onTestFinished(() => { (globalThis as any).Zotero.Beaver = beaver; });

            expect(await store.set(loadThreadAtom, { ...loadArgs, canCommit: () => true })).toBe(false);

            expect(store.get(currentThreadIdAtom)).toBe('thread-0');
            expect(store.get(popupMessagesAtom)).toMatchObject([{ id: 'chat-gone' }]);
        });

        it('loads foreign attachments without resolving them as local items', async () => {
            store.set(currentThreadIdAtom, 'thread-0');
            const attachment = { type: 'excerpt', text: 'private', library_id: 1, zotero_key: 'ITEM0001' };
            const run = { ...saved, user_prompt: { content: 'Question', attachments: [attachment] } };
            getThreadRunsMock.mockResolvedValue({ runs: [run], agent_actions: [], tail_run_id: run.id, activity: { state: 'idle', run_id: null } });

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(true);
            expect(store.get(threadRunsAtom)[0].user_prompt.attachments).toEqual([attachment]);
            expect(resolveItemReference).not.toHaveBeenCalled();
        });

        it('shows only the saved history of a chat it did not hold', async () => {
            store.set(currentThreadIdAtom, 'thread-0');

            expect(await store.set(loadThreadAtom, { ...loadArgs, canCommit: () => true })).toBe(true);

            expect(store.get(activeRunAtom)).toBeNull();
            expect(store.get(threadRunsAtom).map((kept) => kept.id)).toEqual(['saved']);
        });
    });

    describe('opening a chat a run is writing to', () => {
        const action = (id: string, runId: string, status: string) => ({ id, run_id: runId, action_type: 'create_note', status, proposed_data: {} });
        const toolReturn = { part_kind: 'tool-return', tool_call_id: 'call-1', tool_name: 'search', content: {} };
        const saved = { id: 'run-1', status: 'completed', model_messages: [], user_prompt: { content: 'first' } };
        const live = {
            id: 'run-2', status: 'in_progress', user_prompt: { content: 'second' },
            model_messages: [{ kind: 'request', parts: [toolReturn] }],
        };

        it('shows the run\'s actions, references and citation numbers as the window that was there all along has them', async () => {
            // The session has an action of the saved run applied, and one the
            // live run created that the server had no row for when the load read it.
            const seen = [action('a1', 'run-1', 'applied'), action('a2', 'run-2', 'applied')];
            store.set(threadAgentActionsAtom, seen as any);
            store.set(currentThreadIdAtom, 'thread-1');
            store.set(threadRunsAtom, [saved] as any);
            store.set(activeRunAtom, live as any);
            getThreadRunsMock.mockResolvedValue({
                runs: [saved], agent_actions: [action('a1', 'run-1', 'pending')],
                tail_run_id: 'run-1', activity: { state: 'active', run_id: 'run-2' },
            });
            citationSteps.length = 0;

            expect(await store.set(loadThreadAtom, { ...loadArgs, canCommit: () => true })).toBe(true);

            // The session's copies, which the load only observes.
            expect(store.get(threadAgentActionsAtom)).toEqual(seen);
            // Validated as the window shows them, not as the read had them.
            expect(validateAppliedAgentAction).toHaveBeenCalledWith(seen[0]);
            expect(validateAppliedAgentAction).toHaveBeenCalledWith(seen[1]);
            expect(validateAppliedAgentAction).not.toHaveBeenCalledWith(action('a1', 'run-1', 'pending'));
            // The live run is the session's, left as it is.
            expect(store.get(activeRunAtom)).toBe(live);
            // Its tool returns from before the window opened the chat.
            await vi.waitFor(() => expect(processToolReturnResults).toHaveBeenCalledWith(toolReturn, expect.any(Function)));
            // Citation markers are numbered again after they were reset.
            expect(citationSteps.filter((step) => step !== 'clear-references')).toEqual(['reset', 'number']);
        });
    });

    it('processes the tool returns a run the load read in progress returned since, once', async () => {
        const first = { part_kind: 'tool-return', tool_call_id: 'call-1', tool_name: 'search', content: {} };
        const second = { ...first, tool_call_id: 'call-2' };
        const read = { id: 'run-2', status: 'in_progress', user_prompt: { content: 'x' }, model_messages: [{ kind: 'request', parts: [first] }] };
        store.set(currentThreadIdAtom, 'thread-1');
        store.set(activeRunAtom, { ...read, model_messages: [{ kind: 'request', parts: [first, second] }] } as any);
        getThreadRunsMock.mockResolvedValue({ runs: [read], agent_actions: [], tail_run_id: null, activity: { state: 'active', run_id: 'run-2' } });
        vi.mocked(processToolReturnResults).mockClear();

        expect(await store.set(loadThreadAtom, { ...loadArgs, canCommit: () => true })).toBe(true);

        await vi.waitFor(() => expect(processToolReturnResults).toHaveBeenCalledWith(second, expect.any(Function)));
        expect(vi.mocked(processToolReturnResults).mock.calls.filter(([part]) => part.tool_call_id === 'call-1')).toHaveLength(1);
    });

    it.each([
        ['undoes an action found reverted in Zotero', false, ['a1']],
        ['leaves alone an action another window applied again before the load committed', true, []],
    ])('%s', async (_label, reapplied, expected) => {
        vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
        const applied = (key: string) => ({ id: 'a1', run_id: 'run-1', action_type: 'create_note', status: 'applied', proposed_data: {}, result_data: { zotero_key: key } });
        store.set(threadAgentActionsAtom, [applied('OLD00000')] as any);
        store.set(currentThreadIdAtom, 'thread-1');
        const saved = { id: 'run-1', status: 'completed', model_messages: [], user_prompt: { content: 'x' } };
        getThreadRunsMock.mockResolvedValue({ runs: [saved], agent_actions: [applied('OLD00000')], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } });
        vi.mocked(validateAppliedAgentAction).mockImplementationOnce(async () => {
            // Applied again in another window while the load validated it.
            if (reapplied) chatStore().set(upsertAgentActionsAtom, [applied('NEW00000')] as any);
            return 'invalid';
        });

        expect(await store.set(loadThreadAtom, { ...loadArgs, canCommit: () => true })).toBe(true);

        const shown = store.get(threadAgentActionsAtom)[0];
        expect(shown.status === 'undone' ? ['a1'] : []).toEqual(expected);
        if (reapplied) expect(shown.result_data).toEqual({ zotero_key: 'NEW00000' });
    });

    describe('the active run a load finds in the session', () => {
        const saved = { id: 'run-1', status: 'error', model_messages: [], user_prompt: { content: 'first' } };

        it('shows an ended run from the saved history once the server has it, in one place', async () => {
            store.set(currentThreadIdAtom, 'thread-1');
            store.set(activeRunAtom, { ...saved, error: { type: 'connection_error' } } as any);
            getThreadRunsMock.mockResolvedValue({ runs: [saved], agent_actions: [], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } });

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(true);

            expect(store.get(activeRunAtom)).toBeNull();
            expect(store.get(threadRunsAtom).map((run) => run.id)).toEqual(['run-1']);
        });

        it('shows the actions the session has for a chat the server has no runs of yet', async () => {
            const seen = { id: 'a1', run_id: 'run-9', action_type: 'create_note', status: 'applied', proposed_data: {} };
            store.set(threadAgentActionsAtom, [seen] as any);
            store.set(currentThreadIdAtom, 'thread-1');
            store.set(activeRunAtom, { id: 'run-9', status: 'in_progress', model_messages: [], user_prompt: { content: 'x' } } as any);
            getThreadRunsMock.mockResolvedValue({ runs: [], agent_actions: [], tail_run_id: null, activity: { state: 'active', run_id: 'run-9' } });

            expect(await store.set(loadThreadAtom, { ...loadArgs, canCommit: () => true })).toBe(true);

            expect(store.get(threadAgentActionsAtom)).toEqual([seen]);
            // Checked against Zotero though the server had no row for it.
            expect(validateAppliedAgentAction).toHaveBeenCalledWith(seen);
        });
    });

    describe('a chat whose history could not be loaded', () => {
        it('stands in for the chat with the failure, which a load that succeeds or a new chat clears', async () => {
            getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(false);

            // The window shows the chat it could not load, not an empty chat.
            expect(store.get(currentThreadIdAtom)).toBe('thread-1');
            expect(store.get(shownThreadLoadFailureAtom)).toEqual({ threadId: 'thread-1', error: { kind: 'generic' }, request: { ...loadArgs, preserveDraft: false } });

            const saved = { id: 'run-1', status: 'completed', model_messages: [], user_prompt: { content: 'first' } };
            getThreadRunsMock.mockResolvedValueOnce({ runs: [saved], agent_actions: [], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } });
            expect(await store.set(loadThreadAtom, loadArgs)).toBe(true);
            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
            expect(store.get(threadRunsAtom).map((loaded) => loaded.id)).toEqual(['run-1']);

            // This test's one store stands for thread-2's own session too.
            store.set(threadRunsAtom, []);
            store.set(historyLoadedAtom, false);
            getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
            await store.set(loadThreadAtom, { ...loadArgs, threadId: 'thread-2' });
            expect(store.get(shownThreadLoadFailureAtom)).toMatchObject({ threadId: 'thread-2' });
            await store.set(newThreadAtom, { skipAutoPopulate: true });
            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
        });

        it('shows the chat\'s runs as its session has them when a window loaded them already', async () => {
            const shown = { id: 'run-1', status: 'completed', model_messages: [], user_prompt: { content: 'first' } };
            store.set(currentThreadIdAtom, 'thread-1');
            store.set(threadRunsAtom, [shown] as any);
            getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(false);

            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
            expect(store.get(threadRunsAtom).map((loaded) => loaded.id)).toEqual(['run-1']);
        });

        it('clears the failure for every window once any load of the chat succeeds, with an empty history too', async () => {
            getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
            expect(await store.set(loadThreadAtom, loadArgs)).toBe(false);
            expect(store.get(shownThreadLoadFailureAtom)).not.toBeNull();

            // Another window loads the chat: the server has no runs of it.
            getThreadRunsMock.mockResolvedValueOnce({ runs: [], agent_actions: [], tail_run_id: null, activity: { state: 'idle', run_id: null } });
            expect(await store.set(loadThreadAtom, loadArgs)).toBe(true);

            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
        });

        it('leaves a chat another window loaded meanwhile as it is shown when this window\'s earlier read fails late', async () => {
            let fail!: (error: Error) => void;
            getThreadRunsMock.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
            const loading = store.set(loadThreadAtom, loadArgs);
            await vi.waitFor(() => expect(getThreadRunsMock).toHaveBeenCalled());
            // Another window's load of the chat succeeded: an empty history.
            store.set(historyLoadedAtom, true);
            fail(new Error('offline'));

            expect(await loading).toBe(false);
            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
        });

        it('leaves a loaded chat as it is shown when a later refresh of it fails', async () => {
            const saved = { id: 'run-1', status: 'completed', model_messages: [], user_prompt: { content: 'first' } };
            getThreadRunsMock.mockResolvedValueOnce({ runs: [saved], agent_actions: [], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } });
            expect(await store.set(loadThreadAtom, loadArgs)).toBe(true);

            getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
            expect(await store.set(loadThreadAtom, { ...loadArgs, preserveDraft: true })).toBe(false);

            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
            expect(store.get(threadRunsAtom).map((run) => run.id)).toEqual(['run-1']);
        });

        it('repeats the failed load exactly as it was asked for: the same chat, identity, name and draft option, and the same requests', async () => {
            getPrefMock.mockImplementation((name: string) => name === 'statefulChat');
            getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
            await store.set(loadThreadAtom, { ...loadArgs, preserveDraft: true });
            const failure = store.get(shownThreadLoadFailureAtom)!;
            expect(failure.request).toEqual({ ...loadArgs, preserveDraft: true });
            const firstRequests = { history: getThreadRunsMock.mock.calls.map((call) => call[0]), metadata: getThreadMock.mock.calls.length };

            getThreadRunsMock.mockClear();
            getThreadMock.mockClear();
            const saved = { id: 'run-1', status: 'completed', model_messages: [], user_prompt: { content: 'first' } };
            getThreadRunsMock.mockResolvedValueOnce({ runs: [saved], agent_actions: [], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } });
            // What Try again does.
            expect(await store.set(loadThreadAtom, { ...failure.request })).toBe(true);

            // The row's identity spared the metadata request, then and now.
            expect({ history: getThreadRunsMock.mock.calls.map((call) => call[0]), metadata: getThreadMock.mock.calls.length }).toEqual(firstRequests);
            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
        });

        it('leaves a chat, its references and the composer as they were when a refresh of it fails', async () => {
            const saved = { id: 'run-1', status: 'completed', model_messages: [], user_prompt: { content: 'first' } };
            getThreadRunsMock.mockResolvedValueOnce({ runs: [saved], agent_actions: [], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } });
            expect(await store.set(loadThreadAtom, loadArgs)).toBe(true);
            store.set(isWebSearchEnabledAtom, true);
            citationSteps.length = 0;

            getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
            expect(await store.set(loadThreadAtom, loadArgs)).toBe(false);

            expect(citationSteps).toEqual([]);
            expect(store.get(isWebSearchEnabledAtom)).toBe(true);
            expect(store.get(threadRunsAtom).map((run) => run.id)).toEqual(['run-1']);
            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
        });

        it('starts another chat over before its history arrives, so nothing of the previous chat shows in it', async () => {
            citationSteps.length = 0;
            getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
            await store.set(loadThreadAtom, { ...loadArgs, threadId: 'thread-9' });
            expect(citationSteps).toContain('clear-references');
        });

        it('takes a chat whose history is empty because the server no longer has it for deleted', async () => {
            getPrefMock.mockImplementation((name: string) => name === 'statefulChat');
            getThreadRunsMock.mockResolvedValueOnce({ runs: [], agent_actions: [], tail_run_id: null, activity: { state: 'idle', run_id: null } });
            getThreadMock.mockRejectedValue(new ApiError(404, 'Not Found', 'Thread not found'));
            const markThreadDeleted = vi.spyOn((Zotero as any).Beaver.threads, 'markThreadDeleted');

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(false);

            expect(markThreadDeleted).toHaveBeenCalledWith('thread-1');
            expect((Zotero as any).Beaver.presence.isDeleted('thread-1')).toBe(true);
            expect(store.get(currentThreadIdAtom)).toBeNull();
            expect(store.get(shownThreadLoadFailureAtom)).toBeNull();
            expect(store.get(popupMessagesAtom)).toMatchObject([{ id: 'chat-gone' }]);
        });

        it('shows the failure for a chat whose history is empty when the server cannot say whether it exists', async () => {
            getPrefMock.mockImplementation((name: string) => name === 'statefulChat');
            getThreadRunsMock.mockResolvedValueOnce({ runs: [], agent_actions: [], tail_run_id: null, activity: { state: 'idle', run_id: null } });
            getThreadMock.mockRejectedValue(new ApiError(503, 'Service Unavailable', 'unavailable'));

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(false);

            expect(store.get(shownThreadLoadFailureAtom)).toMatchObject({ threadId: 'thread-1' });
            expect((Zotero as any).Beaver.presence.isDeleted('thread-1')).toBe(false);
        });

        it('opens an empty chat the server still has', async () => {
            getPrefMock.mockImplementation((name: string) => name === 'statefulChat');
            getThreadRunsMock.mockResolvedValueOnce({ runs: [], agent_actions: [], tail_run_id: null, activity: { state: 'idle', run_id: null } });

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(true);

            expect(getThreadMock).toHaveBeenCalledWith('thread-1');
            expect(store.get(currentThreadIdAtom)).toBe('thread-1');
        });
    });

    describe('threadNavigationSeqAtom', () => {
        it('counts a new chat even when the thread id does not change', async () => {
            store.set(currentThreadIdAtom, null);
            const before = store.get(threadNavigationSeqAtom);

            await store.set(newThreadAtom, { skipAutoPopulate: true });

            expect(store.get(currentThreadIdAtom)).toBeNull();
            expect(store.get(threadNavigationSeqAtom)).toBe(before + 1);
        });

        it('settles a load that failed: it is over, and left the message box as it was', async () => {
            const { threadNavigationSettledAtom } = await import('../../../react/atoms/threadNavigation');
            getThreadRunsMock.mockRejectedValue(new Error('offline'));
            const before = store.get(threadNavigationSeqAtom);

            expect(await store.set(loadThreadAtom, loadArgs)).toBe(false);

            expect(store.get(threadNavigationSeqAtom)).toBe(before + 1);
            expect(store.get(threadNavigationSettledAtom)).toBe(before + 1);
        });

        it('counts a load', async () => {
            const before = store.get(threadNavigationSeqAtom);

            await store.set(loadThreadAtom, loadArgs);

            expect(store.get(threadNavigationSeqAtom)).toBe(before + 1);
        });

        it('preserves the current generation during identity preflight and counts the accepted load', async () => {
            // Preflight can still produce a mismatch confirmation. Until it is
            // accepted, retries still belong to the unchanged current chat.
            getPrefMock.mockImplementation((k: string) => k === 'statefulChat');
            const before = store.get(threadNavigationSeqAtom);
            let seqAtFetch: number | null = null;
            getThreadMock.mockImplementation(async () => {
                // The preflight's request; an empty history asks again.
                seqAtFetch ??= store.get(threadNavigationSeqAtom);
                return { name: 'Thread', zotero_user_id: '111', zotero_local_id: 'CURKEY' };
            });

            await store.set(loadThreadAtom, {
                user_id: 'u1',
                threadId: 'thread-1',
                skipInstanceMismatchConfirm: true,
            });

            expect(getThreadMock).toHaveBeenCalled();
            expect(seqAtFetch).toBe(before);
            expect(store.get(threadNavigationSeqAtom)).toBe(before + 1);
        });

        it('does not count a failed identity preflight as committed navigation', async () => {
            // A failed preflight keeps the current chat, including any retry
            // whose backend truncation is still pending.
            getPrefMock.mockImplementation((k: string) => k === 'statefulChat');
            getThreadMock.mockRejectedValue(new Error('offline'));
            const before = store.get(threadNavigationSeqAtom);

            const loaded = await store.set(loadThreadAtom, {
                user_id: 'u1',
                threadId: 'thread-1',
            });

            expect(loaded).toBe(false);
            expect(store.get(threadNavigationSeqAtom)).toBe(before);
        });

        it('moves before the new chat state does', async () => {
            store.set(currentThreadIdAtom, 'thread-0');
            const seenWhenIdChanged: number[] = [];
            store.sub(currentThreadIdAtom, () => {
                seenWhenIdChanged.push(store.get(threadNavigationSeqAtom));
            });
            const before = store.get(threadNavigationSeqAtom);

            await store.set(loadThreadAtom, loadArgs);

            // Already incremented by the time the id is written, so nothing can
            // observe the new chat under the old count.
            expect(seenWhenIdChanged).toContain(before + 1);
        });
    });

});
