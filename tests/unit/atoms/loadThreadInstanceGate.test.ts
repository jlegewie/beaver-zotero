import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createThreadStore as createStore, withThreads } from '../../helpers/threadRepository';

// =============================================================================
// Module mocks — react/atoms/threads drags in the WS layer, citations, and
// supabase-backed services; stub everything loadThreadAtom touches.
// =============================================================================

const getThreadRunsMock = vi.hoisted(() => vi.fn());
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
    agentService: { cancel: vi.fn(), cancelHandoff: () => null, isReattaching: () => false },
}));

const getThreadMock = vi.hoisted(() => vi.fn());
vi.mock('@beaver/agent-core/transport/threadService', () => ({
    threadService: { getThread: (...args: unknown[]) => getThreadMock(...args) },
}));

const currentZoteroInstanceRefMock = vi.hoisted(() => vi.fn());
vi.mock('../../../src/utils/zoteroUtils', () => ({
    loadFullItemDataWithAllTypes: vi.fn(async () => {}),
    currentZoteroInstanceRef: (...args: unknown[]) => currentZoteroInstanceRefMock(...args),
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
    const currentMessageContentAtom = atom('');
    const currentMessagePillsAtom = atom<unknown[]>([]);
    const composerResetTokenAtom = atom(0);
    return {
        readerActionContextAtom: atom(null),
        currentMessageItemsAtom: atom<unknown[]>([]),
        currentMessageContentAtom,
        composerDraftAtom: atom(get => ({ content: get(currentMessageContentAtom) })),
        hasComposerDraftAtom: atom(get => !!get(currentMessageContentAtom)),
        canLeaveComposer: () => true,
        currentMessagePillsAtom,
        composerResetTokenAtom,
        clearComposerAtom: atom(null, (get, set) => {
            set(currentMessageContentAtom, '');
            set(currentMessagePillsAtom, []);
            set(composerResetTokenAtom, get(composerResetTokenAtom) + 1);
        }),
        currentMessageQuotesAtom: atom<unknown[]>([]),
        currentMessageCollectionsAtom: atom<unknown[]>([]),
        currentMessageViewsAtom: atom<unknown[]>([]),
        currentMessageExternalFilesAtom: atom<unknown[]>([]),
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
        processCitationsAtom: atom(null, () => {}),
        resetCitationMarkersAtom: atom(null, () => {}),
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

vi.mock('../../../src/utils/findExistingReference', () => ({
    findExistingReference: vi.fn(async (_libraryId, data) =>
        data.DOI === '10.1234/tool' ? { libraryID: 1, key: 'MATCH001' } : null),
}));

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

const validateAppliedAgentActionMock = vi.hoisted(() => vi.fn(async () => 'valid' as const));
const undoAgentActionWriteMock = vi.hoisted(() => vi.fn());
vi.mock('../../../react/agents/agentActions', async () => {
    const { atom } = await import('jotai');
    return {
        // Session state, which the window reaches by name.
        threadAgentActionsAtom: (await import('../../../src/services/agentRuns/chatAgentActions')).threadAgentActionsAtom,
        ...(await import('@beaver/agent-core/agents/agentActionTypes')),
        validateAppliedAgentAction: (...args: unknown[]) => validateAppliedAgentActionMock(...args),
        // Session state: the session's own action, which the window reaches by name.
        clearAllPendingApprovalsAtom: (await import('../../../src/services/agentRuns/pendingApprovals')).clearAllPendingApprovalsAtom,
        pendingApprovalsAtom: (await import('../../../src/services/agentRuns/pendingApprovals')).pendingApprovalsAtom,
        resetAgentActionSelectorCaches: vi.fn(),
        resumeUnrecordedResultsAtom: atom(null, () => {}),
    };
});

// An action the load finds reverted is shown undone, and the server told.
vi.mock('@beaver/agent-core/transport/clients/agentActionsService', () => ({
    agentActionsService: {
        updateAction: vi.fn(async (actionId: string, update: { status?: string }) => {
            if (update.status === 'undone') undoAgentActionWriteMock(actionId);
            return {};
        }),
    },
}));

vi.mock('@beaver/agent-core/run-state/pendingQuestions', async (importOriginal) => {
    const { atom } = await import('jotai');
    return { ...(await importOriginal<object>()), clearAllPendingQuestionsAtom: atom(null, () => {}) };
});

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

vi.mock('../../../src/utils/libraryIdentity', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    resolveItemReference: vi.fn(async () => ({ status: 'not_found' })),
    libraryRefForLibraryID: (id: number) => id === 12 ? 'g42' : 'u',
}));

import {
    loadThreadAtom,
    newThreadAtom,
    currentThreadIdAtom,
    isLoadingThreadAtom,
    pendingScrollToRunAtom,
} from '../../../react/atoms/threads';
import { isThreadListViewAtom, popupMessagesAtom } from '../../../react/atoms/ui';
import { threadNavigationSeqAtom } from '../../../react/atoms/threadNavigation';
import { currentMessageContentAtom, readerActionContextAtom } from '../../../react/atoms/messageComposition';
import { threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { externalReferenceItemMappingAtom, externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import type { ExternalReference } from '@beaver/agent-core/types/externalReferences';
import { citationsAtom } from '@beaver/agent-core/citations/atoms';
import { initialTableCardDraft } from '@beaver/agent-core/run-state/tableCardDraft';
import { threadAdmissionAtom } from '../../../src/services/agentRuns/threadAdmission';
import { getSessionPort } from '../../../src/services/agentRuns/runSession';
import { ApiError } from '@beaver/agent-core/types/apiErrors';
import { attachNewLocalWindow, localRuns, windowChatStore } from '../../helpers/localRunSession';
import { sessionIn } from '../../helpers/runSession';
import { resolveItemReference } from '../../../src/utils/libraryIdentity';
import { findExistingReference } from '../../../src/utils/findExistingReference';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';

const CURRENT = { zoteroUserId: '111', zoteroLocalId: 'CURKEY' };
const FOREIGN = { zoteroUserId: '999', zoteroLocalId: 'FOREIGNKEY' };

// The confirmed-thread set is module-level; use a fresh thread id per test.
let threadSeq = 0;
const nextThreadId = () => `thread-${++threadSeq}`;

describe('loadThreadAtom instance-mismatch gate', () => {
    let store: ReturnType<typeof createStore>;

    beforeEach(() => {
        vi.clearAllMocks();
        attachNewLocalWindow();
        store = withThreads(windowChatStore);
        getPrefMock.mockReturnValue(true); // statefulChat
        currentZoteroInstanceRefMock.mockReturnValue(CURRENT);
        confirmMock.mockReturnValue(true);
        getThreadRunsMock.mockResolvedValue({ runs: [], agent_actions: [] });
        // The server still has the chats these tests open with an empty history.
        getThreadMock.mockResolvedValue({ name: 'Thread', zotero_user_id: CURRENT.zoteroUserId, zotero_local_id: CURRENT.zoteroLocalId });
    });

    it('cancel on the mismatch confirm aborts with false and mutates nothing', async () => {
        confirmMock.mockReturnValue(false);
        const threadId = nextThreadId();
        store.set(pendingScrollToRunAtom, 'run-1');
        store.set(threadNavigationSeqAtom, 7);

        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId, threadName: 'Foreign', threadIdentity: FOREIGN,
        });

        expect(loaded).toBe(false);
        expect(store.get(threadNavigationSeqAtom)).toBe(7);
        expect(confirmMock).toHaveBeenCalledTimes(1);
        expect(getThreadRunsMock).not.toHaveBeenCalled();
        expect(store.get(currentThreadIdAtom)).toBeNull();
        expect(store.get(pendingScrollToRunAtom)).toBeNull();
        expect(store.get(isLoadingThreadAtom)).toBe(false);
    });

    it('confirming loads the thread and never re-prompts in the same session', async () => {
        const threadId = nextThreadId();

        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId, threadName: 'Foreign', threadIdentity: FOREIGN,
        });

        expect(loaded).toBe(true);
        expect(confirmMock).toHaveBeenCalledTimes(1);
        expect(store.get(currentThreadIdAtom)).toBe(threadId);

        const reloaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId, threadName: 'Foreign', threadIdentity: FOREIGN,
        });
        expect(reloaded).toBe(true);
        expect(confirmMock).toHaveBeenCalledTimes(1);
    });

    it('does not auto-undo applied actions when opening a mismatched thread', async () => {
        const threadId = nextThreadId();
        validateAppliedAgentActionMock.mockResolvedValue('invalid');
        getThreadRunsMock.mockResolvedValue({
            runs: [{
                id: 'run-1',
                status: 'completed',
                completed_at: '2024-01-01T00:00:00Z',
                user_prompt: { attachments: [] },
                model_messages: [],
                metadata: {},
            }],
            agent_actions: [{ id: 'action-1', status: 'applied' }],
        });

        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId, threadName: 'Foreign', threadIdentity: FOREIGN,
        });

        expect(loaded).toBe(true);
        expect(validateAppliedAgentActionMock).not.toHaveBeenCalled();
        expect(undoAgentActionWriteMock).not.toHaveBeenCalled();
    });

    it('still auto-undos invalid applied actions on a matching-instance thread', async () => {
        const threadId = nextThreadId();
        validateAppliedAgentActionMock.mockResolvedValue('invalid');
        getThreadRunsMock.mockResolvedValue({
            runs: [{
                id: 'run-1',
                status: 'completed',
                completed_at: '2024-01-01T00:00:00Z',
                user_prompt: { attachments: [] },
                model_messages: [],
                metadata: {},
            }],
            agent_actions: [{ id: 'action-1', status: 'applied' }],
        });

        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId, threadName: 'Mine', threadIdentity: CURRENT,
        });

        expect(loaded).toBe(true);
        expect(validateAppliedAgentActionMock).toHaveBeenCalled();
        expect(undoAgentActionWriteMock).toHaveBeenCalledWith('action-1');
    });

    // A library search can miss what an import created: an imported PDF link's
    // item keeps the landing page as its URL. The applied action names the item.
    it('maps an applied import to the item it created, and skips one that was undone in Zotero', async () => {
        vi.stubGlobal('Zotero', { ...Zotero, Libraries: { ...Zotero.Libraries, userLibraryID: 1 } });
        onTestFinished(() => vi.unstubAllGlobals());
        vi.mocked(resolveItemReference).mockResolvedValueOnce({
            status: 'found', item: { libraryID: 1, key: 'KX5JEL2Z' } as Zotero.Item,
        });
        const importAction = (id: string, externalId: string, key: string) => ({
            id,
            action_type: 'import_item',
            status: 'applied',
            proposed_data: { source: { external_id: externalId } },
            result_data: { library_id: 1, library_ref: 'u', zotero_key: key },
        });
        validateAppliedAgentActionMock.mockImplementation(async (action: any) => (action.id === 'gone' ? 'invalid' : 'valid'));
        getThreadRunsMock.mockResolvedValue({
            runs: [{
                id: 'run-1',
                status: 'completed',
                completed_at: '2024-01-01T00:00:00Z',
                user_prompt: { attachments: [] },
                model_messages: [],
                metadata: {},
            }],
            agent_actions: [
                importAction('kept', 'web-NR67MTOGP2', 'KX5JEL2Z'),
                importAction('gone', 'web-MJNNMKH4ED', 'GONE1234'),
            ],
        });

        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId: nextThreadId(), threadName: 'Mine', threadIdentity: CURRENT,
        });

        expect(loaded).toBe(true);
        await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom)['web-NR67MTOGP2']).toEqual({
            library_id: 1, library_ref: 'u', zotero_key: 'KX5JEL2Z',
        }));
        expect(store.get(externalReferenceItemMappingAtom)['web-MJNNMKH4ED']).toBeFalsy();
    });

    it('does not map an import another window undid while the load checked it', async () => {
        const { chatStore } = await import('../../helpers/localRunSession');
        const { threadAgentActionsAtom } = await import('../../../src/services/agentRuns/chatAgentActions');
        const action = {
            id: 'undone-meanwhile',
            action_type: 'import_item',
            status: 'applied',
            proposed_data: { source: { external_id: 'web-UNDONE0001' } },
            result_data: { library_id: 1, library_ref: 'u', zotero_key: 'UNDONE01' },
        };
        validateAppliedAgentActionMock.mockImplementation(async () => {
            // The session's copy turns undone while this load validates it.
            const held = chatStore().get(threadAgentActionsAtom) as any[];
            chatStore().set(threadAgentActionsAtom, held.map((candidate) =>
                candidate.id === action.id ? { ...candidate, status: 'undone' } : candidate));
            return 'valid';
        });
        getThreadRunsMock.mockResolvedValue({
            runs: [{
                id: 'run-1',
                status: 'completed',
                completed_at: '2024-01-01T00:00:00Z',
                user_prompt: { attachments: [] },
                model_messages: [],
                metadata: {},
            }],
            agent_actions: [action],
        });

        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId: nextThreadId(), threadName: 'Mine', threadIdentity: CURRENT,
        });

        expect(loaded).toBe(true);
        expect(store.get(externalReferenceItemMappingAtom)['web-UNDONE0001']).toBeFalsy();
    });

    it('matching and unattributed identities load without a confirm', async () => {
        const loadedMatching = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId: nextThreadId(), threadName: 'Mine', threadIdentity: CURRENT,
        });
        const loadedUnattributed = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId: nextThreadId(), threadName: 'Unattributed',
            threadIdentity: { zoteroUserId: null, zoteroLocalId: null },
        });

        expect(loadedMatching).toBe(true);
        expect(loadedUnattributed).toBe(true);
        expect(confirmMock).not.toHaveBeenCalled();
    });

    it('skipInstanceMismatchConfirm bypasses the prompt for headless drivers', async () => {
        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId: nextThreadId(), threadName: 'Foreign',
            threadIdentity: FOREIGN, skipInstanceMismatchConfirm: true,
        });

        expect(loaded).toBe(true);
        expect(confirmMock).not.toHaveBeenCalled();
    });

    it('fetches identity (and name) when the caller has none, then gates on it', async () => {
        const threadId = nextThreadId();
        getThreadMock.mockResolvedValue({
            id: threadId, name: 'Fetched name',
            zotero_user_id: FOREIGN.zoteroUserId, zotero_local_id: FOREIGN.zoteroLocalId,
        });
        confirmMock.mockReturnValue(false);

        const loaded = await store.set(loadThreadAtom, { user_id: 'u1', threadId });

        expect(getThreadMock).toHaveBeenCalledWith(threadId);
        expect(confirmMock).toHaveBeenCalledTimes(1);
        expect(loaded).toBe(false);
        expect(getThreadRunsMock).not.toHaveBeenCalled();
    });

    it('an identity-fetch failure aborts with false instead of degrading to matching', async () => {
        const threadId = nextThreadId();
        getThreadMock.mockRejectedValue(new Error('network down'));
        const onIdentityError = vi.fn();

        const loaded = await store.set(loadThreadAtom, { user_id: 'u1', threadId, onIdentityError });
        expect(onIdentityError).toHaveBeenCalledOnce();

        expect(loaded).toBe(false);
        expect(getThreadRunsMock).not.toHaveBeenCalled();
        expect(store.get(currentThreadIdAtom)).toBeNull();
        expect(store.get(isLoadingThreadAtom)).toBe(false);
    });

    it('a 404 while loading runs returns false, resets to the empty state, and marks the thread deleted', async () => {
        const threadId = nextThreadId();
        getThreadRunsMock.mockRejectedValue(new ApiError(404, 'Not Found'));

        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId, threadName: 'Gone', threadIdentity: CURRENT,
        });

        expect(loaded).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBeNull();
        expect(store.get(isLoadingThreadAtom)).toBe(false);
        expect(Zotero.Beaver.presence.getSnapshot().deleted).toEqual([threadId]);
    });

    it('a 404 that arrives after the instance shut down tells it nothing', async () => {
        const threadId = nextThreadId();
        getThreadRunsMock.mockImplementation(async () => {
            localRuns.cutOff('Zotero quitting');
            throw new ApiError(404, 'Not Found');
        });
        const loaded = await store.set(loadThreadAtom, { user_id: 'u1', threadId, threadName: 'Gone', threadIdentity: CURRENT });
        expect(loaded).toBe(false);
        expect(Zotero.Beaver.presence.getSnapshot().deleted).not.toContain(threadId);
    });

    it('a 404 on the identity fetch marks the thread deleted for the instance instead of leaving it stale', async () => {
        const threadId = nextThreadId();
        // Realtime cannot be relied on to have delivered the deletion, so the
        // failed refresh is the instance's first sign the chat is gone.
        getThreadMock.mockRejectedValue(new ApiError(404, 'Not Found'));

        const loaded = await store.set(loadThreadAtom, { user_id: 'u1', threadId });

        expect(loaded).toBe(false);
        expect(getThreadRunsMock).not.toHaveBeenCalled();
        expect(Zotero.Beaver.presence.getSnapshot().deleted).toEqual([threadId]);
        expect(store.get(isLoadingThreadAtom)).toBe(false);
    });

    it('a non-404 identity-fetch failure does not mark the thread deleted', async () => {
        const threadId = nextThreadId();
        store.set(currentMessageContentAtom, 'keep me');
        store.set(pendingScrollToRunAtom, 'unreachable');
        getThreadMock.mockRejectedValue(new ApiError(500, 'Server Error'));

        expect(await store.set(loadThreadAtom, { user_id: 'u1', threadId })).toBe(false);
        expect(Zotero.Beaver.presence.getSnapshot().deleted).toEqual([]);
        expect(store.get(pendingScrollToRunAtom)).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe('keep me');
    });
    it('stays in the source chat when a refused send returns during identity lookup', async () => {
        const source = nextThreadId();
        store.set(currentThreadIdAtom, source);
        store.set(currentMessageContentAtom, '');
        const loading = store.set(loadThreadAtom, { user_id: 'u1', threadId: nextThreadId() });
        expect(getThreadMock).toHaveBeenCalled();
        store.set(currentMessageContentAtom, 'returned message');
        expect(await loading).toBe(false);
        expect(getThreadRunsMock).not.toHaveBeenCalled();
        expect(store.get(currentThreadIdAtom)).toBe(source);
        expect(store.get(currentMessageContentAtom)).toBe('returned message');
        expect(store.get(isLoadingThreadAtom)).toBe(false);
    });
    it.each(['identity', 'runs'])('does not let a stale %s response overwrite a new reader-action draft', async (phase) => {
        let finish!: (value: any) => void;
        const deferred = new Promise(resolve => { finish = resolve; });
        if (phase === 'identity') getThreadMock.mockReturnValueOnce(deferred);
        else getThreadRunsMock.mockReturnValueOnce(deferred);
        const old = store.set(loadThreadAtom, {
            user_id: 'u1', threadId: nextThreadId(),
            ...(phase === 'runs' ? { threadIdentity: CURRENT } : {}),
        });
        await vi.waitFor(() => expect(phase === 'identity' ? getThreadMock : getThreadRunsMock).toHaveBeenCalled());
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        store.set(currentMessageContentAtom, 'new reader action');
        const context = { item: { id: 42 }, selection: null } as any;
        store.set(readerActionContextAtom, context);
        finish(phase === 'identity' ? { id: 'old', name: 'Old' } : { runs: [], agent_actions: [] });
        expect(await old).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe('new reader action');
        expect(store.get(readerActionContextAtom)).toBe(context);
    });

});

describe('opening a deleted chat', () => {
    const GONE = 'This chat no longer exists. It may have been deleted.';
    const notices = (store: ReturnType<typeof createStore>) => store.get(popupMessagesAtom).map(({ text }) => text);
    let store: ReturnType<typeof createStore>;

    beforeEach(() => {
        vi.clearAllMocks();
        attachNewLocalWindow();
        store = withThreads(windowChatStore);
        store.set(popupMessagesAtom, []);
        store.set(isThreadListViewAtom, true);
        store.set(currentThreadIdAtom, 'source');
        store.set(currentMessageContentAtom, '');
        getPrefMock.mockReturnValue(true);
        currentZoteroInstanceRefMock.mockReturnValue(CURRENT);
        getThreadMock.mockReset().mockRejectedValue(new ApiError(404, 'Not Found'));
        // The server answers the history of a deleted chat with an empty one.
        getThreadRunsMock.mockReset().mockResolvedValue({ runs: [], agent_actions: [] });
    });

    it.each(['link', 'guarded'])('says so and keeps the shown chat (%s)', async (kind) => {
        const loaded = await store.set(loadThreadAtom, {
            user_id: 'u1', threadId: nextThreadId(), canCommit: kind === 'guarded' ? () => true : undefined,
        });

        expect(loaded).toBe(false);
        expect(notices(store)).toEqual([GONE]);
        // The chat list would cover the notice.
        expect(store.get(isThreadListViewAtom)).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBe('source');
    });

    it('says so once when the same link is clicked again', async () => {
        const threadId = nextThreadId();
        await store.set(loadThreadAtom, { user_id: 'u1', threadId });
        await store.set(loadThreadAtom, { user_id: 'u1', threadId });
        expect(notices(store)).toEqual([GONE]);
    });

    it.each(['identity lookup', 'history'])('keeps the draft and does not offer to try again (%s)', async (phase) => {
        store.set(currentMessageContentAtom, 'keep me');
        const alert = vi.fn();
        await store.set(loadThreadAtom, {
            user_id: 'u1', threadId: nextThreadId(), window: { alert } as any,
            ...(phase === 'history' ? { threadIdentity: CURRENT } : {}),
        });
        expect(alert).not.toHaveBeenCalled();
        expect(notices(store)).toEqual([GONE]);
        expect(store.get(currentThreadIdAtom)).toBe('source');
        expect(store.get(currentMessageContentAtom)).toBe('keep me');
    });

    it.each(['before', 'after'])('says so for a chat row when the window moves to a new chat %s the load ends', async (order) => {
        const threadId = nextThreadId();
        let moved: Promise<unknown> | undefined;
        getThreadMock.mockImplementation(async () => {
            // As the window does when the chat it shows is deleted.
            if (order === 'before') await store.set(newThreadAtom, { skipAutoPopulate: true, preserveDraft: true });
            else moved = store.set(newThreadAtom, { skipAutoPopulate: true, preserveDraft: true });
            throw new ApiError(404, 'Not Found');
        });
        expect(await store.set(loadThreadAtom, { user_id: 'u1', threadId, threadIdentity: CURRENT })).toBe(false);
        await moved;
        expect(notices(store)).toEqual([GONE]);
        expect(store.get(currentThreadIdAtom)).toBeNull();
    });

    it('says nothing once the user has opened another chat', async () => {
        let fail!: (error: unknown) => void;
        getThreadMock.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
        const first = store.set(loadThreadAtom, { user_id: 'u1', threadId: nextThreadId() });
        getThreadMock.mockResolvedValue({ name: 'Thread', zotero_user_id: CURRENT.zoteroUserId, zotero_local_id: CURRENT.zoteroLocalId });
        expect(await store.set(loadThreadAtom, { user_id: 'u1', threadId: nextThreadId() })).toBe(true);
        fail(new ApiError(404, 'Not Found'));
        expect(await first).toBe(false);
        expect(notices(store)).toEqual([]);
    });

    it('does not call a chat gone when the lookup failed for another reason', async () => {
        getThreadMock.mockRejectedValue(new ApiError(500, 'Server Error'));
        expect(await store.set(loadThreadAtom, { user_id: 'u1', threadId: nextThreadId() })).toBe(false);
        expect(notices(store)).toEqual([]);
    });
});

describe('finished-chat staged loading', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getPrefMock.mockReturnValue(true);
        currentZoteroInstanceRefMock.mockReturnValue(CURRENT);
        getThreadMock.mockResolvedValue({ name: 'Thread', zotero_user_id: CURRENT.zoteroUserId, zotero_local_id: CURRENT.zoteroLocalId });
    });
    const history = { runs: [], agent_actions: [], tail_run_id: null, activity: { state: 'idle', run_id: null } };
    const request = () => ({ user_id: 'u1', threadId: nextThreadId(), threadIdentity: CURRENT, canCommit: () => true });
    const destination = () => {
        attachNewLocalWindow();
        const store = withThreads(windowChatStore);
        store.set(currentThreadIdAtom, 'destination');
        store.set(currentMessageContentAtom, 'keep me');
        return store;
    };
    const searchRun = (reference: ExternalReference) => {
        const view = { view_type: 'external_reference_list', tool_name: 'search_external', references: [reference] };
        return {
            id: 'run-1', status: 'completed', user_prompt: { attachments: [] },
            model_messages: [{ kind: 'request', parts: [{
                part_kind: 'tool-return', tool_name: 'search_external', tool_call_id: 'call', content: 'ok', metadata: { view },
            }] }],
        };
    };
    it('chooses fallback citations against the incoming chat and matches the tool DOI', async () => {
        const store = destination();
        const reference = { source: 'openalex', source_id: 'W1', title: 'Search result', identifiers: { doi: '10.1234/tool' }, library_items: [] };
        const fallback = { source: 'openalex', source_id: 'W2', title: 'Action only', library_items: [] };
        store.set(externalReferenceMappingAtom, { W2: { ...fallback, title: 'Previous chat' } });
        const run = searchRun(reference);
        const pending = { run_id: run.id, status: 'pending', toolcall_id: 'citations' };
        getThreadRunsMock.mockResolvedValue({
            ...history, runs: [run], tail_run_id: run.id,
            agent_actions: [
                { ...pending, id: 'a', action_type: 'import_item', proposed_data: {
                    source: { kind: 'external', external_id: 'W1', provider: 'openalex' },
                    item: { itemType: 'journalArticle', title: 'Fallback', DOI: '10.1234/action' },
                } },
                { ...pending, id: 'b', action_type: 'create_item', proposed_data: { item: fallback } },
            ],
        });

        expect(await store.set(loadThreadAtom, request())).toBe(true);
        expect(store.get(externalReferenceMappingAtom)).toMatchObject({ W1: reference, W2: fallback });
        await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe('MATCH001'));
    });

    const backgroundChat = () => {
        const store = destination();
        const target = request();
        const port = localRuns.acquire('background', target.threadId);
        vi.stubGlobal('Zotero', {
            ...Zotero,
            Libraries: { ...Zotero.Libraries, userLibraryID: 1 },
            Groups: { getLibraryIDFromGroupID: (id: number) => id === 42 && 12 },
        });
        onTestFinished(() => {
            localRuns.release('background', port.sessionId);
            vi.unstubAllGlobals();
        });
        return { store, target, port };
    };

    it('reruns personal matching when the previous match still exists but its metadata changed', async () => {
        const { store, target, port } = backgroundChat();
        const run = searchRun({ source: 'openalex', source_id: 'W1', title: 'Original title', library_items: [] });
        getThreadRunsMock.mockResolvedValue({ ...history, runs: [run], tail_run_id: run.id });
        const item = { libraryID: 1, key: 'PERSON01' } as Zotero.Item;
        vi.mocked(findExistingReference).mockResolvedValueOnce(item);
        expect(await store.set(loadThreadAtom, target)).toBe(true);
        await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe(item.key));
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        expect(sessionIn(localRuns, port.sessionId)!.store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe(item.key);

        // The key still resolves, but a fresh search no longer matches the title.
        vi.mocked(findExistingReference).mockClear();
        await vi.mocked(resolveItemReference).withImplementation(async () => ({ status: 'found', item }), async () => {
            expect(await store.set(loadThreadAtom, target)).toBe(true);
            await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1).toBeNull());
        });
        expect(findExistingReference).toHaveBeenCalledWith(Zotero.Libraries.userLibraryID, expect.objectContaining({ title: 'Original title' }));
        expect(resolveItemReference).not.toHaveBeenCalled();
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        expect(sessionIn(localRuns, port.sessionId)!.store.get(externalReferenceItemMappingAtom).W1).toBeNull();
    });

    it.each([false, true])('verifies a direct personal import with a different URL on reload (disposed: %s)', async disposed => {
        const { store, target, port } = backgroundChat();
        const item = { library_id: 1, library_ref: 'u', zotero_key: 'PERSON01' };
        localRuns.recordCitationImport(port.sessionId, target.threadId, 'W1', item);
        if (disposed) {
            // A later duplicate report for the very same item must not lose its import key.
            localRuns.recordCitationImport(port.sessionId, target.threadId, 'W1', item, false);
            localRuns.release('background', port.sessionId);
        }
        const run = searchRun({ source: 'openalex', source_id: 'W1', url: 'https://example.org/paper.pdf', library_items: [] });
        getThreadRunsMock.mockResolvedValue({ ...history, runs: [run], tail_run_id: run.id });
        vi.mocked(resolveItemReference).mockResolvedValueOnce({
            status: 'found', item: { libraryID: 1, key: item.zotero_key } as Zotero.Item,
        });
        expect(await store.set(loadThreadAtom, target)).toBe(true);
        expect(resolveItemReference).toHaveBeenCalledWith(item);
        await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1).toEqual(item));
        expect(findExistingReference).not.toHaveBeenCalled();
    });

    it.each([
        { trashed: false, replacement: false, legacy: true },
        { trashed: false, replacement: false },
        { trashed: true, replacement: false },
        { trashed: true, replacement: true },
    ])('rechecks a background group match on reopen and keeps the result after leaving (%o)', async ({ trashed, replacement, legacy }) => {
        const { store, target, port } = backgroundChat();
        const session = sessionIn(localRuns, port.sessionId)!;
        const groupItem = { library_id: 12, library_ref: 'g42', zotero_key: 'GROUP001' };
        // A duplicate found while no window showed this chat. The search result
        // predates the import and cannot lead a personal-library search to it.
        const known = legacy ? { library_id: 12, zotero_key: groupItem.zotero_key } : groupItem;
        localRuns.recordCitationImport(port.sessionId, target.threadId, 'W1', known);
        vi.mocked(resolveItemReference).mockResolvedValueOnce({
            status: 'found', item: { libraryID: 12, key: groupItem.zotero_key, deleted: trashed } as Zotero.Item,
        });
        const run = searchRun({
            source: 'openalex', source_id: 'W1', title: 'Group paper', library_items: [],
            identifiers: replacement ? { doi: '10.1234/tool' } : undefined,
        });
        getThreadRunsMock.mockResolvedValue({ ...history, runs: [run], tail_run_id: run.id });
        expect(await store.set(loadThreadAtom, target)).toBe(true);
        expect(resolveItemReference).toHaveBeenCalledWith(known);
        const expected = replacement ? { library_id: 1, library_ref: 'u', zotero_key: 'MATCH001' } : trashed ? null : groupItem;
        await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1).toEqual(expected));
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        expect(session.store.get(externalReferenceItemMappingAtom).W1).toEqual(expected);
    });

    it.each([
        { deleted: false, expected: { library_id: 12, library_ref: 'g42', zotero_key: 'GROUP002' } },
        { deleted: true, expected: null },
    ])('maps a citation to the group copy an import found already in the library, once verified (deleted: $deleted)', async ({ deleted, expected }) => {
        const store = destination();
        vi.stubGlobal('Zotero', {
            ...Zotero,
            Libraries: { ...Zotero.Libraries, userLibraryID: 1 },
            Groups: { getLibraryIDFromGroupID: (id: number) => id === 42 && 12 },
        });
        onTestFinished(() => vi.unstubAllGlobals());
        // No window or session holds the match: only the failed action names the item.
        const existing = { library_id: 12, library_ref: 'g42', zotero_key: 'GROUP002' };
        vi.mocked(resolveItemReference).mockResolvedValueOnce({
            status: 'found', item: { libraryID: 12, key: existing.zotero_key, deleted } as Zotero.Item,
        });
        const run = searchRun({ source: 'openalex', source_id: 'W1', title: 'Group paper', library_items: [] });
        getThreadRunsMock.mockResolvedValue({
            ...history, runs: [run], tail_run_id: run.id,
            agent_actions: [{
                id: 'a', run_id: run.id, toolcall_id: 'citations', action_type: 'import_item', status: 'error',
                proposed_data: { source: { kind: 'external', external_id: 'W1', provider: 'openalex' } },
                error_details: { error_code: 'already_in_library', existing_item: existing },
            }],
        });

        expect(await store.set(loadThreadAtom, request())).toBe(true);
        await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1).toEqual(expected));
        expect(resolveItemReference).toHaveBeenCalledWith(existing);
    });

    const duplicateAction = (runId: string, existing: object) => ({
        id: 'a', run_id: runId, toolcall_id: 'citations', action_type: 'import_item', status: 'error',
        proposed_data: { source: { kind: 'external', external_id: 'W1', provider: 'openalex' } },
        error_details: { error_code: 'already_in_library', existing_item: existing },
    });

    it('searches the personal library again instead of trusting a recorded personal duplicate', async () => {
        const store = destination();
        vi.stubGlobal('Zotero', { ...Zotero, Libraries: { ...Zotero.Libraries, userLibraryID: 1 } });
        onTestFinished(() => vi.unstubAllGlobals());
        // The recorded item still exists, but no longer matches the cited work.
        vi.mocked(resolveItemReference).mockResolvedValue({ status: 'found', item: { libraryID: 1, key: 'PERSON02' } as Zotero.Item });
        onTestFinished(() => { vi.mocked(resolveItemReference).mockResolvedValue({ status: 'not_found' } as any); });
        const run = searchRun({ source: 'openalex', source_id: 'W1', title: 'Personal paper', library_items: [] });
        getThreadRunsMock.mockResolvedValue({
            ...history, runs: [run], tail_run_id: run.id,
            agent_actions: [duplicateAction(run.id, { library_id: 1, library_ref: 'u', zotero_key: 'PERSON02' })],
        });

        expect(await store.set(loadThreadAtom, request())).toBe(true);
        await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1).toBeNull());
        expect(resolveItemReference).not.toHaveBeenCalled();
    });

    it('keeps the newer group copy a background session found over the recorded duplicate', async () => {
        const { store, target, port } = backgroundChat();
        const newer = { library_id: 12, library_ref: 'g42', zotero_key: 'GROUP003' };
        localRuns.recordCitationImport(port.sessionId, target.threadId, 'W1', newer);
        vi.mocked(resolveItemReference).mockImplementation(async (ref: any) => ref.zotero_key === newer.zotero_key
            ? { status: 'found', item: { libraryID: 12, key: newer.zotero_key } as Zotero.Item }
            : { status: 'not_found' } as any);
        onTestFinished(() => { vi.mocked(resolveItemReference).mockImplementation(async () => ({ status: 'not_found' }) as any); });
        const run = searchRun({ source: 'openalex', source_id: 'W1', title: 'Group paper', library_items: [] });
        getThreadRunsMock.mockResolvedValue({
            ...history, runs: [run], tail_run_id: run.id,
            agent_actions: [duplicateAction(run.id, { library_id: 12, library_ref: 'g42', zotero_key: 'GROUP002' })],
        });

        expect(await store.set(loadThreadAtom, target)).toBe(true);
        await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1).toEqual(newer));
        expect(resolveItemReference).not.toHaveBeenCalledWith(expect.objectContaining({ zotero_key: 'GROUP002' }));
    });

    it.each(['ordinary', 'guarded'])('preserves chat and draft after %s history fetch failure', async kind => {
        const store = destination();
        getThreadRunsMock.mockRejectedValue(new Error('offline'));
        const target = request();
        const alert = vi.fn();
        expect(await store.set(loadThreadAtom, { ...target, window: { alert } as any, canCommit: kind === 'guarded' ? target.canCommit : undefined })).toBe(false);
        expect(alert).toHaveBeenCalledExactlyOnceWith("Couldn't open that chat. Your draft is safe. Please try again.");
        expect(store.get(currentThreadIdAtom)).toBe('destination');
        expect(store.get(currentMessageContentAtom)).toBe('keep me');
    });
    it.each(['active', 'unknown', 'expired'])('opens a chat whose server activity is %s, as the server reports it', async state => {
        const store = destination();
        const target = request();
        getThreadRunsMock.mockResolvedValue({ ...history, activity: { state, run_id: 'run' } });
        expect(await store.set(loadThreadAtom, target)).toBe(true);
        expect(store.get(currentThreadIdAtom)).toBe(target.threadId);
    });
    it('uses the latest activity when a run starts without changing the tail during a staged load', async () => {
        const store = destination();
        const activity = { state: 'active', run_id: 'new-run' };
        getThreadRunsMock.mockResolvedValueOnce(history).mockResolvedValueOnce({ ...history, activity });
        expect(await store.set(loadThreadAtom, request())).toBe(true);
        expect(store.get(threadAdmissionAtom)?.activity).toEqual(activity);
    });
    it('rechecks the history tail after hydration before committing', async () => {
        const store = destination();
        getThreadRunsMock.mockResolvedValueOnce(history).mockResolvedValueOnce({ ...history, tail_run_id: 'new' });
        expect(await store.set(loadThreadAtom, request())).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBe('destination');
        expect(store.get(currentMessageContentAtom)).toBe('keep me');
    });
    it('commits the requested finished chat and clears only the accepted draft', async () => {
        const store = destination();
        const target = request();
        getThreadRunsMock.mockImplementation(async () => {
            expect(store.get(currentThreadIdAtom)).toBe('destination');
            expect(store.get(currentMessageContentAtom)).toBe('keep me');
            return history;
        });
        expect(await store.set(loadThreadAtom, target)).toBe(true);
        expect(store.get(currentThreadIdAtom)).toBe(target.threadId);
        expect(store.get(currentMessageContentAtom)).toBe('');
    });
    it.each([
        ['staged', 'shuts down'],
        ['ordinary', 'shuts down'],
        ['staged', 'is replaced by an update'],
        ['ordinary', 'is replaced by an update'],
    ] as const)('ends a %s load during which the instance %s without changing the window\'s chat', async (kind, change) => {
        const store = destination();
        getThreadMock.mockImplementation(async () => {
            if (change === 'shuts down') localRuns.cutOff('Zotero quitting');
            else (Zotero.Beaver as any).agentRuns = new InstanceAgentRuns({ unseenStorage: { read: () => '', write: () => {} } });
            return { name: 'Thread', zotero_user_id: CURRENT.zoteroUserId, zotero_local_id: CURRENT.zoteroLocalId };
        });
        const target = kind === 'staged' ? { ...request(), threadIdentity: undefined } : { user_id: 'u1', threadId: nextThreadId() };
        const navigation = store.get(threadNavigationSeqAtom);
        expect(await store.set(loadThreadAtom, target)).toBe(false);
        expect(getThreadRunsMock).not.toHaveBeenCalled();
        expect(store.get(threadNavigationSeqAtom)).toBe(navigation);
        expect(store.get(currentThreadIdAtom)).toBe('destination');
        expect(store.get(currentMessageContentAtom)).toBe('keep me');
        if (change === 'shuts down') {
            // Once it has shut down, no load starts.
            expect(await store.set(loadThreadAtom, { ...request() })).toBe(false);
            expect(getThreadRunsMock).not.toHaveBeenCalled();
        }
    });
    it('does not map an import another window undid before the staged load committed', async () => {
        const { upsertAgentActionsAtom } = await import('../../../src/services/agentRuns/chatAgentActions');
        const store = destination();
        const target = request();
        const action = {
            id: 'undone-before-commit',
            run_id: 'run-1',
            action_type: 'import_item',
            status: 'applied',
            proposed_data: { source: { external_id: 'web-UNDONE0002' } },
            result_data: { library_id: 1, library_ref: 'u', zotero_key: 'UNDONE02' },
        };
        const withAction = {
            ...history,
            runs: [{ id: 'run-1', status: 'completed', completed_at: '2024-01-01T00:00:00Z', user_prompt: { attachments: [] }, model_messages: [], metadata: {} }],
            agent_actions: [action],
            tail_run_id: 'run-1',
        };
        validateAppliedAgentActionMock.mockResolvedValue('valid');
        getThreadRunsMock.mockResolvedValueOnce(withAction).mockImplementationOnce(async () => {
            // Another window undoes it during the final admission read.
            const session = (localRuns as any).byThread.get(target.threadId).session;
            session.store.set(upsertAgentActionsAtom, [{ ...action, status: 'undone' }]);
            return withAction;
        });

        expect(await store.set(loadThreadAtom, target)).toBe(true);
        expect(store.get(externalReferenceItemMappingAtom)['web-UNDONE0002']).toBeFalsy();
    });

    it('keeps an edit made during an ordinary switch and releases the loading indicator', async () => {
        const store = destination();
        getThreadRunsMock.mockImplementationOnce(async () => {
            store.set(currentMessageContentAtom, 'new draft');
            return history;
        });
        expect(await store.set(loadThreadAtom, { ...request(), canCommit: undefined })).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBe('destination');
        expect(store.get(currentMessageContentAtom)).toBe('new draft');
        expect(store.get(isLoadingThreadAtom)).toBe(false);
    });

    it('rejects an invalidated destination while preserving newer edits', async () => {
        const store = destination();
        let valid = true;
        getThreadRunsMock.mockImplementation(async () => {
            store.set(currentMessageContentAtom, 'new draft');
            valid = false;
            return history;
        });
        expect(await store.set(loadThreadAtom, { ...request(), canCommit: () => valid })).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBe('destination');
        expect(store.get(currentMessageContentAtom)).toBe('new draft');
    });
    it.each(['success', 'failure', 'invalidated'] as const)(
        'clears a superseded ordinary preflight spinner when a guarded load ends in %s', async outcome => {
            const store = destination();
            let finishIdentity!: (value: unknown) => void;
            getThreadMock.mockReturnValueOnce(new Promise(resolve => { finishIdentity = resolve; }));
            const ordinary = store.set(loadThreadAtom, { user_id: 'u1', threadId: nextThreadId() });
            expect(store.get(isLoadingThreadAtom)).toBe(true);

            let finishHistory!: (value: unknown) => void;
            getThreadRunsMock.mockReturnValueOnce(new Promise(resolve => { finishHistory = resolve; })).mockResolvedValue(history);
            let valid = true;
            const target = { ...request(), canCommit: () => valid };
            const guarded = store.set(loadThreadAtom, target);
            expect(store.get(isLoadingThreadAtom)).toBe(false);
            finishIdentity({ id: 'old', name: 'Old' });
            expect(await ordinary).toBe(false);
            if (outcome === 'invalidated') valid = false;
            finishHistory(outcome === 'failure' ? { ...history, tail_run_id: 'moved' } : history);
            expect(await guarded).toBe(outcome === 'success');
            expect(store.get(isLoadingThreadAtom)).toBe(false);
            expect(store.get(currentThreadIdAtom)).toBe(outcome === 'success' ? target.threadId : 'destination');
        },
    );

    it('does not let superseded ordinary and guarded loads clear a newer ordinary spinner', async () => {
        const store = destination();
        let finishOld!: (value: unknown) => void;
        let finishNew!: (value: unknown) => void;
        getThreadMock.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
            .mockReturnValueOnce(new Promise(resolve => { finishNew = resolve; }));
        const ordinary = store.set(loadThreadAtom, { user_id: 'u1', threadId: nextThreadId() });
        let finishGuarded!: (value: unknown) => void;
        getThreadRunsMock.mockReturnValueOnce(new Promise(resolve => { finishGuarded = resolve; })).mockResolvedValue(history);
        const guarded = store.set(loadThreadAtom, request());
        const newestId = nextThreadId();
        const newest = store.set(loadThreadAtom, { user_id: 'u1', threadId: newestId });
        expect(store.get(isLoadingThreadAtom)).toBe(true);
        finishOld({ id: 'old', name: 'Old' });
        expect(await ordinary).toBe(false);
        finishGuarded(history);
        expect(await guarded).toBe(false);
        expect(store.get(isLoadingThreadAtom)).toBe(true);
        finishNew({ id: newestId, name: 'Newest', zotero_user_id: CURRENT.zoteroUserId, zotero_local_id: CURRENT.zoteroLocalId });
        expect(await newest).toBe(true);
        expect(store.get(isLoadingThreadAtom)).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBe(newestId);
    });

    it('does not let superseded committed hydration clear a newer preflight spinner', async () => {
        const store = destination();
        // With no draft the first ordinary navigation commits before hydration.
        store.set(currentMessageContentAtom, '');
        let finishOld!: (value: unknown) => void;
        getThreadRunsMock.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; })).mockResolvedValue(history);
        const old = store.set(loadThreadAtom, { user_id: 'u1', threadId: nextThreadId(), threadIdentity: CURRENT });
        await vi.waitFor(() => expect(getThreadRunsMock).toHaveBeenCalled());
        let finishNew!: (value: unknown) => void;
        getThreadMock.mockReturnValueOnce(new Promise(resolve => { finishNew = resolve; }));
        const newestId = nextThreadId();
        const newest = store.set(loadThreadAtom, { user_id: 'u1', threadId: newestId });
        finishOld(history);
        expect(await old).toBe(true);
        expect(store.get(isLoadingThreadAtom)).toBe(true);
        finishNew({ id: newestId, name: 'Newest', zotero_user_id: CURRENT.zoteroUserId, zotero_local_id: CURRENT.zoteroLocalId });
        expect(await newest).toBe(true);
        expect(store.get(isLoadingThreadAtom)).toBe(false);
    });

});


describe('overlapping history loads', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        getThreadMock.mockReset();
        getThreadRunsMock.mockReset();
        getPrefMock.mockReturnValue(true);
        currentZoteroInstanceRefMock.mockReturnValue(CURRENT);
        confirmMock.mockReturnValue(true);
    });
    const historyFor = (threadId: string) => ({
        runs: [{ id: `run-${threadId}`, thread_id: threadId, status: 'completed', user_prompt: { attachments: [] }, model_messages: [], metadata: { citations: [{ id: `citation-${threadId}` }] } }],
        agent_actions: [], tail_run_id: `run-${threadId}`, activity: { state: 'idle', run_id: null },
    });
    it('keeps the draft with its chat if opening another viewer’s loaded history fails, then switches on retry', async () => {
        attachNewLocalWindow();
        const store = withThreads(windowChatStore);
        const target = nextThreadId();
        const other = localRuns.acquire('second', target);
        other.set('historyLoaded', true);
        other.set('threadRuns', historyFor(target).runs);
        const request = { user_id: 'u1', threadId: target, threadIdentity: CURRENT };
        const source = nextThreadId();
        store.set(currentThreadIdAtom, source);
        store.set(currentMessageContentAtom, 'private draft');
        getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
        expect(await store.set(loadThreadAtom, request)).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBe(source);
        expect(store.get(currentMessageContentAtom)).toBe('private draft');

        getThreadRunsMock.mockResolvedValueOnce(historyFor(target));
        expect(await store.set(loadThreadAtom, request)).toBe(true);
        expect(store.get(currentThreadIdAtom)).toBe(target);
        expect(store.get(currentMessageContentAtom)).toBe('');
        localRuns.release('second', other.sessionId);
    });
    it('keeps the newer history, citations and admission tail when another viewer finishes first', async () => {
        attachNewLocalWindow();
        const first = withThreads(windowChatStore);
        const threadId = nextThreadId();
        const request = { user_id: 'u1', threadId, threadIdentity: CURRENT };
        const previous = historyFor(threadId);
        const latest = historyFor(threadId);
        latest.tail_run_id = 'newest';
        latest.runs[0].id = 'newest';
        latest.runs[0].metadata.citations = [{ id: 'new-citation' }];
        latest.runs.unshift(...previous.runs);
        let finish!: (value: unknown) => void;
        getThreadRunsMock.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        const loading = first.set(loadThreadAtom, request);
        await vi.waitFor(() => expect(getThreadRunsMock).toHaveBeenCalledOnce());

        // A separate renderer has its own navigation sequence but loads into the same session.
        getThreadRunsMock.mockResolvedValueOnce(latest);
        expect(await createStore().set(loadThreadAtom, request)).toBe(true);
        finish(previous);
        await loading;

        expect(first.get(threadRunsAtom).map(run => run.id)).toEqual([previous.tail_run_id, 'newest']);
        expect(first.get(citationsAtom).at(-1)?.run_id).toBe('newest');
        expect(first.get(threadAdmissionAtom)?.tailRunId).toBe('newest');
    });

    it.each([true, false])('keeps edits to an open table proposal across a second viewer load (success %s)', async (success) => {
        attachNewLocalWindow();
        const first = withThreads(windowChatStore);
        const threadId = nextThreadId();
        const request = { user_id: 'u1', threadId, threadIdentity: CURRENT };
        const history = historyFor(threadId);
        const card = {
            event: 'table_card_request', card_id: 'card', toolcall_id: 'call', scope: 'create', destination: {},
            merge: {}, row_cap: 500, total: 3, sources: [], columns: [], title: 'Suggested', description: '', criteria: [],
        };
        Object.assign(history.runs[0], {
            status: 'parked', parked: {
                version: 1, reason: 'timeout', parked_at: new Date().toISOString(),
                requests: [{ kind: 'table_card', tool_call_id: 'call', tool_name: 'create_table', correlation_id: 'card', request: card }],
            },
        });
        getThreadRunsMock.mockResolvedValue(history);
        expect(await first.set(loadThreadAtom, request)).toBe(true);
        const port = getSessionPort();
        const edits = { ...initialTableCardDraft(port.get('pendingTableCards').get('card')), title: 'My edits', fillNow: false };
        port.set('tableCardDrafts', new Map([['card', edits]]));

        if (!success) getThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
        expect(await createStore().set(loadThreadAtom, request)).toBe(success);

        expect(port.get('pendingTableCards').has('card')).toBe(true);
        expect(port.get('tableCardDrafts').get('card')).toEqual(edits);
        getThreadRunsMock.mockResolvedValueOnce(historyFor(threadId));
        await first.set(loadThreadAtom, request);
        expect(port.get('tableCardDrafts').size).toBe(0);
        expect(port.get('pendingTableCards').size).toBe(0);
    });

    const identityFor = (id: string, foreign = false) => ({
        id, name: id,
        zotero_user_id: (foreign ? FOREIGN : CURRENT).zoteroUserId,
        zotero_local_id: (foreign ? FOREIGN : CURRENT).zoteroLocalId,
    });
    it.each([
        ['identity failure', false], ['identity failure', true],
        ['mismatch cancellation', false], ['mismatch cancellation', true],
        ['guarded refusal', false], ['guarded refusal', true],
    ] as const)('retains coherent history after %s (hydration finishes first: %s)', async (outcome, hydrationFirst) => {
        attachNewLocalWindow();
        const store = withThreads(windowChatStore);
        store.set(threadRunsAtom, [{ id: 'previous-chat-run' }] as any);
        store.set(citationsAtom, [{ id: 'previous-chat-citation' }] as any);
        const committedId = nextThreadId();
        let finishHydration!: (value: unknown) => void;
        getThreadRunsMock.mockReturnValueOnce(new Promise(resolve => { finishHydration = resolve; }));
        const committed = store.set(loadThreadAtom, { user_id: 'u1', threadId: committedId, threadIdentity: CURRENT });
        await vi.waitFor(() => expect(getThreadRunsMock).toHaveBeenCalledOnce());
        expect(store.get(currentThreadIdAtom)).toBe(committedId);

        const replacementId = nextThreadId();
        let abandon!: () => void;
        let allowed = true;
        if (outcome === 'guarded refusal') {
            getThreadRunsMock.mockReturnValueOnce(new Promise(resolve => {
                abandon = () => { allowed = false; resolve(historyFor(replacementId)); };
            }));
        } else {
            getThreadMock.mockReturnValueOnce(new Promise((resolve, reject) => {
                abandon = () => outcome === 'identity failure'
                    ? reject(new ApiError(500, 'Unavailable'))
                    : resolve(identityFor(replacementId, true));
            }));
            if (outcome === 'mismatch cancellation') confirmMock.mockReturnValue(false);
        }
        const replacement = store.set(loadThreadAtom, {
            user_id: 'u1', threadId: replacementId,
            ...(outcome === 'guarded refusal' ? { threadIdentity: CURRENT, canCommit: () => allowed } : {}),
        });
        if (hydrationFirst) {
            finishHydration(historyFor(committedId));
            expect(await committed).toBe(true);
            expect(store.get(isLoadingThreadAtom)).toBe(outcome !== 'guarded refusal');
        }
        abandon();
        expect(await replacement).toBe(false);
        if (!hydrationFirst) {
            finishHydration(historyFor(committedId));
            expect(await committed).toBe(true);
        }
        expect(store.get(currentThreadIdAtom)).toBe(committedId);
        expect(store.get(threadRunsAtom)).toEqual(historyFor(committedId).runs);
        expect(store.get(citationsAtom)).toEqual([{ id: `citation-${committedId}`, run_id: `run-${committedId}` }]);
        expect(store.get(isLoadingThreadAtom)).toBe(false);
    });

    it.each(['ordinary', 'guarded'] as const)('rejects late hydration once a %s replacement commits', async kind => {
        attachNewLocalWindow();
        const store = withThreads(windowChatStore);
        let finishHydration!: (value: unknown) => void;
        getThreadRunsMock.mockReturnValueOnce(new Promise(resolve => { finishHydration = resolve; }));
        const oldId = nextThreadId();
        const old = store.set(loadThreadAtom, { user_id: 'u1', threadId: oldId, threadIdentity: CURRENT });
        await vi.waitFor(() => expect(getThreadRunsMock).toHaveBeenCalledOnce());
        const replacementId = nextThreadId();
        getThreadRunsMock.mockResolvedValue(historyFor(replacementId));
        expect(await store.set(loadThreadAtom, {
            user_id: 'u1', threadId: replacementId, threadIdentity: CURRENT,
            ...(kind === 'guarded' ? { canCommit: () => true } : {}),
        })).toBe(true);
        const runs = store.get(threadRunsAtom);
        const citations = store.get(citationsAtom);
        finishHydration(historyFor(oldId));
        expect(await old).toBe(false);
        expect(store.get(currentThreadIdAtom)).toBe(replacementId);
        expect(store.get(threadRunsAtom)).toBe(runs);
        expect(store.get(citationsAtom)).toBe(citations);
        expect(store.get(isLoadingThreadAtom)).toBe(false);
    });
});
