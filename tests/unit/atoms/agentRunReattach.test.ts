/**
 * What the reader sees while a run is picked up on a new socket.
 *
 * While the run is reattaching nothing ends: the streamed answer, the approval
 * cards, the composer lock and the chat writer all stay, and the run says it is
 * reconnecting. If the reattach fails, the run ends exactly as the original
 * loss would have ended it, with Continue offered when the server says it has
 * already saved the run.
 *
 * The transport is a stand-in that hands back the callbacks the run was
 * started with; the atoms, the store and the retry loop are the real thing.
 */
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { localRuns, chatStore } from '../../helpers/localRunSession';
import { atom } from 'jotai';

import type { ConnectionFailureEvidence } from '@beaver/agent-core/transport/connectionFailure';

const {
    connectMock,
    closeMock,
    failReattachMock,
    isReattachingMock,
    reattachAttemptMock,
    resolveClientIdentityMock,
    reportConnectionFailureMock,
} =
    vi.hoisted(() => ({
        connectMock: vi.fn(),
        closeMock: vi.fn(),
        failReattachMock: vi.fn(),
        isReattachingMock: vi.fn(() => false),
        reattachAttemptMock: vi.fn((): unknown => null),
        resolveClientIdentityMock: vi.fn(),
        reportConnectionFailureMock: vi.fn().mockResolvedValue(undefined),
    }));

vi.mock('@beaver/agent-core/transport/agentService', () => ({
    agentService: {
        connect: connectMock,
        close: closeMock,
        failReattach: failReattachMock,
        isReattaching: isReattachingMock,
        reattachAttempt: reattachAttemptMock,
        cancel: vi.fn(),
        cancelHandoff: () => null,
        heldCancelDone: () => null,
    },
    AgentConnectionError: class AgentConnectionError extends Error {
        evidence: ConnectionFailureEvidence;
        constructor(message: string, evidence: ConnectionFailureEvidence) {
            super(message);
            this.evidence = evidence;
        }
    },
}));
vi.mock('@beaver/agent-core/transport/clientIdentity', () => ({
    resolveClientIdentity: resolveClientIdentityMock,
}));
vi.mock('@beaver/agent-core/transport/clients/diagnosticsService', () => ({
    reportConnectionFailure: reportConnectionFailureMock,
}));
vi.mock('../../../react/atoms/applicationState', () => ({
    getApplicationStateProvider: vi.fn(() => async () => ({})),
}));
vi.mock('../../../src/services/systemNotifications', () => ({
    notifyApprovalRequest: vi.fn(),
    notifyRunComplete: vi.fn(),
    notifyUserQuestion: vi.fn(),
    notifyBatchApproval: vi.fn(),
    notifyCreditConfirmation: vi.fn(),
}));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: { auth: { getSession: vi.fn(), refreshSession: vi.fn() } },
}));
vi.mock('../../../src/beaver-extract', () => ({ prewarmMuPDFWorker: vi.fn() }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
const { libraryRevocationsMock } = vi.hoisted(() => ({
    libraryRevocationsMock: vi.fn((): number | null => 0),
}));
vi.mock('../../../src/services/agentDataProvider/utils', async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    getLibraryRevocations: libraryRevocationsMock,
}));

import { activeRunAtom, wsReconnectingAtom } from '@beaver/agent-core/run-state/atoms';
import type { WSCallbacks } from '@beaver/agent-core/protocol/agentProtocol';
import { store } from '../../../react/store';
import {
    abandonActiveRunLocallyAtom,
    isRunReconnectingAtom,
    isWSChatPendingAtom,
    isWSReadyAtom,
    sendWSMessageAtom,
    wsErrorAtom,
} from '../../../react/atoms/agentRunAtoms';
import {
    pendingApprovalsAtom,
    threadAgentActionsAtom,
    resumeUnrecordedResultsAtom,
} from '../../../react/agents/agentActions';
import {
    ackAgentActionsAtom,
    beginAgentActionsReadAtom,
    applyLoadedAgentActionsAtom,
    setAgentActionsToErrorAtom,
    showUnrecordedResultsAtom,
    undoAgentActionAtom,
} from '../../../src/services/agentRuns/chatAgentActions';
import { setCredentialAdapter } from '@beaver/agent-core/transport/credentials';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { sessionAtom } from '../../../react/atoms/auth';
import { agentService } from '@beaver/agent-core/transport/agentService';
import { currentThreadIdAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import {
    closeWSConnectionAtom,
    regenerateFromRunAtom,
    regenerateWithEditedPromptAtom,
    resumeFromRunAtom,
} from '../../../react/atoms/agentRunAtoms';
import { threadAdmissionAtom } from '../../../src/services/agentRuns/threadAdmission';
import { reattachResolutionAtom } from '@beaver/agent-core/run-state/runResolution';
import { popupMessagesAtom } from '../../../react/atoms/ui';
import { UnrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';

/** A load of the chat that read `actions` (of run-1) from the server, shown in its session. */
const loadThread = atom(null, (_get, set, actions: any[]) => {
    const chat = chatStore();
    chat.set(applyLoadedAgentActionsAtom, actions, chat.set(beginAgentActionsReadAtom), ['run-1']);
    set(resumeUnrecordedResultsAtom);
});

const DROP: ConnectionFailureEvidence = {
    stage: 'mid_run',
    closeCode: 1006,
    closeReason: '',
    wasClean: false,
    socketOpened: true,
    readyReceived: true,
    timedOut: false,
    navigatorOnline: true,
};

/** Start a run and return the callbacks the transport was given. */
async function startRun(): Promise<WSCallbacks> {
    let callbacks: WSCallbacks | null = null;
    connectMock.mockImplementation(async (_request: unknown, given: WSCallbacks) => {
        callbacks = given;
    });
    await store.set(sendWSMessageAtom, 'hello');
    if (!callbacks) throw new Error('Expected the run to connect');
    chatStore().set(isWSReadyAtom, true);
    (callbacks as WSCallbacks).onDeferredApprovalRequest?.({
        event: 'deferred_approval_request',
        action_id: 'action-1',
        toolcall_id: 'call-1',
        action_type: 'edit_metadata',
        action_data: {},
    } as any);
    return callbacks;
}

function dropConnection(callbacks: WSCallbacks): void {
    callbacks.onReattaching?.({
        runId: store.get(activeRunAtom)!.id,
        cancelRequested: false,
        detachedAt: DETACHED_AT,
        graceMs: 120_000,
    });
}

const DETACHED_AT = 1_700_000_000_000;

describe('a run reattaching after its connection dropped', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        isReattachingMock.mockReturnValue(false);
        reattachAttemptMock.mockReturnValue(null);
        reportConnectionFailureMock.mockResolvedValue(undefined);
        resolveClientIdentityMock.mockReturnValue({
            frontendVersion: '0.99.1-test',
            clientType: 'zotero-plugin',
            clientFeatures: [],
        });
        chatStore().set(wsErrorAtom, null);
        chatStore().set(wsReconnectingAtom, null);
        chatStore().set(isWSChatPendingAtom, false);
        chatStore().set(isWSReadyAtom, false);
        chatStore().set(pendingApprovalsAtom, new Map());
        store.set(sessionAtom, { user: { id: 'user-1' } } as any);
    });

    it('keeps the run, its cards and the composer lock while it reconnects', async () => {
        const callbacks = await startRun();
        const runId = store.get(activeRunAtom)!.id;
        // The transport keeps the run waiting, so the loop does not give up.
        isReattachingMock.mockReturnValue(true);

        dropConnection(callbacks);

        expect(store.get(activeRunAtom)).toMatchObject({ id: runId, status: 'in_progress' });
        expect(store.get(pendingApprovalsAtom).has('action-1')).toBe(true);
        expect(store.get(isWSChatPendingAtom)).toBe(true);
        expect(store.get(wsErrorAtom)).toBeNull();
        // Timed from the loss, so a blip stays hidden and the copy escalates.
        expect(store.get(wsReconnectingAtom)).toMatchObject({ since: DETACHED_AT, graceMs: 120_000 });
        expect(store.get(isRunReconnectingAtom)).toBe(true);
        // Nothing has failed yet, so nothing is reported yet.
        expect(reportConnectionFailureMock).not.toHaveBeenCalled();

        isReattachingMock.mockReturnValue(false);
    });

    it('clears the reconnecting state and reports the drop as recovered once reattached', async () => {
        const callbacks = await startRun();
        const runId = store.get(activeRunAtom)!.id;
        dropConnection(callbacks);

        callbacks.onReattached?.({ runId, evidence: DROP, gapMs: 1200, replayed: 4, attempts: 3, losses: 2 });

        expect(store.get(wsReconnectingAtom)).toBeNull();
        expect(store.get(isWSReadyAtom)).toBe(true);
        expect(store.get(activeRunAtom)).toMatchObject({ id: runId, status: 'in_progress' });
        expect(store.get(pendingApprovalsAtom).has('action-1')).toBe(true);
        expect(reportConnectionFailureMock).toHaveBeenCalledWith(
            expect.objectContaining({
                run_id: runId,
                reattach_outcome: 'reattached',
                reattach_gap_ms: 1200,
                reattach_attempts: 3,
                reattach_losses: 2,
            }),
        );
    });

    it('ends the run with the usual error and offers Continue when the server saved it', async () => {
        const callbacks = await startRun();
        const runId = store.get(activeRunAtom)!.id;
        dropConnection(callbacks);

        callbacks.onReattachFailed?.({ runId, reason: 'expired', evidence: DROP, gapMs: 3000, attempts: 1, losses: 1 });

        expect(store.get(wsReconnectingAtom)).toBeNull();
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        expect(store.get(pendingApprovalsAtom).size).toBe(0);
        expect(store.get(activeRunAtom)).toMatchObject({
            id: runId,
            status: 'error',
            error: { type: 'connection_error', is_retryable: true, is_resumable: true },
        });
        expect(reportConnectionFailureMock).toHaveBeenCalledWith(
            expect.objectContaining({
                run_id: runId,
                reattach_outcome: 'fallback:expired',
                reattach_gap_ms: 3000,
                reattach_attempts: 1,
                reattach_losses: 1,
            }),
        );
    });

    it('ends the run with the usual error when the client gave up', async () => {
        const callbacks = await startRun();
        const runId = store.get(activeRunAtom)!.id;
        dropConnection(callbacks);

        callbacks.onReattachFailed?.({ runId, reason: 'gave_up', evidence: DROP, gapMs: 120_000 });

        const run = store.get(activeRunAtom)!;
        expect(run.status).toBe('error');
        expect(run.error?.type).toBe('connection_error');
        expect(run.error?.is_resumable).toBeUndefined();
        expect(reportConnectionFailureMock).toHaveBeenCalledWith(
            expect.objectContaining({ reattach_outcome: 'gave_up' }),
        );
    });

    it('still reports the loss of a run the user stopped while it was reconnecting', async () => {
        const callbacks = await startRun();
        const runId = store.get(activeRunAtom)!.id;
        dropConnection(callbacks);
        // Stop: the run leaves this window, and its callbacks stop writing.
        store.set(abandonActiveRunLocallyAtom);
        reportConnectionFailureMock.mockClear();

        callbacks.onReattached?.({ runId, evidence: DROP, gapMs: 900, replayed: 0 });

        expect(reportConnectionFailureMock).toHaveBeenCalledWith(
            expect.objectContaining({ run_id: runId, reattach_outcome: 'reattached' }),
        );
        expect(store.get(isWSReadyAtom)).toBe(false);
    });

    it('still reports a failed reattach of a run the user stopped', async () => {
        const callbacks = await startRun();
        const runId = store.get(activeRunAtom)!.id;
        dropConnection(callbacks);
        store.set(abandonActiveRunLocallyAtom);
        reportConnectionFailureMock.mockClear();

        callbacks.onReattachFailed?.({ runId, reason: 'not_found', evidence: DROP, gapMs: 700 });

        expect(reportConnectionFailureMock).toHaveBeenCalledWith(
            expect.objectContaining({ run_id: runId, reattach_outcome: 'fallback:not_found', reattach_gap_ms: 700 }),
        );
    });

    it('keeps reaching a stopped run so the server hears the cancel', async () => {
        const callbacks = await startRun();
        const runId = store.get(activeRunAtom)!.id;
        store.set(abandonActiveRunLocallyAtom);
        isReattachingMock.mockReturnValue(true);
        reattachAttemptMock.mockReturnValue({
            request: { type: 'reattach', run_id: runId, reattach_token: 'token', last_seq: 0 },
            callbacks,
        });
        connectMock.mockClear();
        connectMock.mockResolvedValue(undefined);

        callbacks.onReattaching?.({ runId, cancelRequested: true });

        await vi.waitFor(() => expect(connectMock.mock.calls[0]?.[0]).toMatchObject({ type: 'reattach', run_id: runId }));
        isReattachingMock.mockReturnValue(false);
    });

    it('gives the run up when the reattach loop stops without reaching the server', async () => {
        const callbacks = await startRun();
        const runId = store.get(activeRunAtom)!.id;

        // The transport no longer has the run waiting, so the loop stops at once.
        dropConnection(callbacks);
        await vi.waitFor(() => expect(failReattachMock).toHaveBeenCalledWith(runId, 'gave_up'));
    });

    describe('what the user can do while it reconnects', () => {
        beforeEach(() => {
            chatStore().set(currentThreadIdAtom, null);
            chatStore().set(threadRunsAtom, []);
            chatStore().set(threadAdmissionAtom, null);
        });

        it('does not retry, edit or continue a run, which would stop the reconnecting one', async () => {
            const callbacks = await startRun();
            const run = store.get(activeRunAtom)!;
            isReattachingMock.mockReturnValue(true);
            dropConnection(callbacks);
            expect(store.get(isRunReconnectingAtom)).toBe(true);

            await store.set(regenerateFromRunAtom, { runId: run.id });
            await store.set(regenerateWithEditedPromptAtom, {
                runId: run.id,
                editedPrompt: { content: 'edited' } as any,
            });
            await store.set(resumeFromRunAtom, run.id);

            expect(agentService.cancel).not.toHaveBeenCalled();
            expect(store.get(activeRunAtom)).toMatchObject({ id: run.id, status: 'in_progress' });
            expect(store.get(isWSChatPendingAtom)).toBe(true);
            isReattachingMock.mockReturnValue(false);
        });

        it('waits for the server to confirm a stop made while reconnecting', async () => {
            const callbacks = await startRun();
            const run = store.get(activeRunAtom)!;
            chatStore().set(currentThreadIdAtom, 'thread-1');
            isReattachingMock.mockReturnValue(true);
            dropConnection(callbacks);

            await store.set(closeWSConnectionAtom);

            expect(agentService.cancel).toHaveBeenCalled();
            expect(store.get(threadRunsAtom).at(-1)).toMatchObject({ id: run.id, status: 'canceled' });
            expect(store.get(threadAdmissionAtom)).toMatchObject({
                threadId: 'thread-1',
                activity: { state: 'unknown' },
                reason: 'stop_unconfirmed',
            });
            isReattachingMock.mockReturnValue(false);
        });

        it('does not wait again once the server settled a stopped run before the reattach', async () => {
            const callbacks = await startRun();
            const run = store.get(activeRunAtom)!;
            chatStore().set(currentThreadIdAtom, 'thread-1');
            isReattachingMock.mockReturnValue(true);
            dropConnection(callbacks);
            await store.set(closeWSConnectionAtom);
            isReattachingMock.mockReturnValue(false);
            // The poller found the server idle and loaded what it saved.
            chatStore().set(threadAdmissionAtom, {
                threadId: 'thread-1',
                tailRunId: run.id,
                activity: { state: 'idle', run_id: null },
            });

            callbacks.onReattached?.({ runId: run.id, evidence: DROP, gapMs: 900, replayed: 0 });

            expect(store.get(threadAdmissionAtom)?.activity.state).toBe('idle');
        });

        it('warns when a new message replaced a stopped run before its stop got through', async () => {
            store.set(popupMessagesAtom, []);
            const callbacks = await startRun();

            callbacks.onPreviousRunNotStopped?.('stopped-run');

            expect(store.get(popupMessagesAtom)).toEqual([
                expect.objectContaining({ type: 'warning', title: 'Stop not confirmed' }),
            ]);
        });

        it('does not block the chat after an ordinary stop', async () => {
            await startRun();
            chatStore().set(currentThreadIdAtom, 'thread-1');

            await store.set(closeWSConnectionAtom);

            expect(store.get(threadAdmissionAtom)).toBeNull();
        });

        it('checks with the server after a failed reattach', async () => {
            const callbacks = await startRun();
            const runId = store.get(activeRunAtom)!.id;
            chatStore().set(currentThreadIdAtom, 'thread-1');
            dropConnection(callbacks);

            callbacks.onReattachFailed?.({ runId, reason: 'not_found', evidence: DROP, gapMs: 500 });

            expect(store.get(threadAdmissionAtom)).toMatchObject({
                threadId: 'thread-1',
                activity: { state: 'unknown' },
                reason: 'reattach_failed',
            });
            // The run shows "checking" rather than its error meanwhile.
            expect(store.get(reattachResolutionAtom)).toMatchObject({ threadId: 'thread-1', runId });
        });

        it('does not resolve a stopped run as a failed reattach', async () => {
            chatStore().set(reattachResolutionAtom, null);
            const callbacks = await startRun();
            chatStore().set(currentThreadIdAtom, 'thread-1');
            isReattachingMock.mockReturnValue(true);
            dropConnection(callbacks);
            await store.set(closeWSConnectionAtom);
            expect(store.get(threadAdmissionAtom)?.reason).toBe('stop_unconfirmed');
            expect(store.get(reattachResolutionAtom)).toBeNull();
            isReattachingMock.mockReturnValue(false);
        });
    });

    describe('an action applied whose result never reached the server', () => {
        // The instance's record, shown in this window as the instance publishes it.
        let unrecorded: UnrecordedResults;
        beforeEach(() => {
            unrecorded = new UnrecordedResults((event) => chatStore().set(showUnrecordedResultsAtom, event));
            const instanceRecord = localRuns.unrecorded;
            (localRuns as { unrecorded: UnrecordedResults }).unrecorded = unrecorded;
            (globalThis as any).Zotero.Beaver = {
                ...((globalThis as any).Zotero.Beaver ?? {}),
                agentRuns: localRuns,
                libraryScopeInitialized: true,
                searchableLibraryIds: [1],
            };
            onTestFinished(() => {
                unrecorded.dispose();
                (localRuns as { unrecorded: UnrecordedResults }).unrecorded = instanceRecord;
                delete (globalThis as any).Zotero.Beaver.agentRuns;
            });
        });

        it('is kept for the account that ran it, neither shown nor sent under another that replaced it before the report came', async () => {
            let generation = 1;
            let userId = 'user-a';
            setCredentialAdapter({ auth: {} as any, getGeneration: () => generation });
            const beaver = (globalThis as any).Zotero.Beaver;
            beaver.account = { getGeneration: () => generation, getSnapshot: () => ({ session: { user: { id: userId } } }) };
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
            try {
                const callbacks = await startRun();
                const runId = store.get(activeRunAtom)!.id;
                // The account changes while the write settles; its report comes after.
                generation = 2;
                userId = 'user-b';
                callbacks.onUndeliveredActions?.({ runId, actions: [{ actionId: 'action-1', resultData: { collection_key: 'ABCD1234' } }] });
                await new Promise((resolve) => setTimeout(resolve, 10));
                expect(ack).not.toHaveBeenCalled();
                expect(unrecorded.get('action-1')).toBeUndefined();
                // Back on the account that ran it: shown applied, to be sent.
                userId = 'user-a';
                expect(unrecorded.get('action-1')).toMatchObject({ userId: 'user-a', resultData: { collection_key: 'ABCD1234' } });
            } finally {
                ack.mockRestore();
                delete beaver.account;
                setCredentialAdapter(undefined);
            }
        });

        it('is recorded as applied, on the card and with the backend', async () => {
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockResolvedValue({ success: true, run_id: 'run', updated: 1, errors: [] } as any);
            const callbacks = await startRun();
            const runId = store.get(activeRunAtom)!.id;
            chatStore().set(threadAgentActionsAtom, [
                { id: 'action-1', run_id: runId, action_type: 'create_collection', status: 'pending', proposed_data: {} } as any,
            ]);
            dropConnection(callbacks);
            callbacks.onReattachFailed?.({ runId, reason: 'bad_token', evidence: DROP, gapMs: 500 });

            callbacks.onUndeliveredActions?.({
                runId,
                actions: [{ actionId: 'action-1', resultData: { collection_key: 'ABCD1234' } }],
            });
            await vi.waitFor(() => expect(ack).toHaveBeenCalled());

            // Only while nothing has decided the action since, in any window.
            expect(ack).toHaveBeenCalledWith(runId, [
                { action_id: 'action-1', result_data: { collection_key: 'ABCD1234' } },
            ], { onlyUndecided: true, timeoutMs: 20_000, assertDispatch: expect.any(Function) });
            expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({
                status: 'applied',
                result_data: { collection_key: 'ABCD1234' },
            });
            ack.mockRestore();
        });

        it('shows actions the server left alone as the server has them', async () => {
            chatStore().set(threadAgentActionsAtom, ['action-1', 'action-2', 'action-3', 'action-4', 'action-5'].map((id) => (
                { id, run_id: 'run-1', action_type: 'create_collection', status: 'pending', proposed_data: {} } as any
            )));
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({
                success: true,
                run_id: 'run-1',
                updated: 1,
                errors: [],
                skipped: [
                    // Undone in another window.
                    { action_id: 'action-2', status: 'undone', result_data: null },
                    // Failed to undo in another window.
                    {
                        action_id: 'action-5',
                        status: 'error',
                        result_data: { collection_key: 'SERVER' },
                        error_message: 'Undo failed',
                        error_details: { error_code: 'stale' },
                    },
                    // Applied by an earlier attempt whose response was lost.
                    { action_id: 'action-3', status: 'applied', result_data: { collection_key: 'SERVER' } },
                    { action_id: 'action-4', status: null, result_data: null },
                ],
            } as any);

            await unrecorded.record({
                runId: 'run-1',
                actions: ['action-1', 'action-2', 'action-3', 'action-4', 'action-5'].map((actionId) => (
                    { actionId, resultData: { collection_key: 'LOCAL' } }
                )),
            }, { userId: null, libraries: [] });

            // One the server does not have was still applied in Zotero, so it
            // stays applied as Zotero has it.
            expect(store.get(threadAgentActionsAtom).map((action) => [action.status, action.result_data?.collection_key]))
                .toEqual([
                    ['applied', 'LOCAL'], ['undone', undefined], ['applied', 'SERVER'], ['applied', 'LOCAL'], ['error', 'SERVER'],
                ]);
            const [recorded, , , missing, failedUndo] = store.get(threadAgentActionsAtom);
            expect(recorded.error_details).toBeUndefined();
            expect(missing.error_details).toBeUndefined();
            // A failure left alone keeps the server's explanation.
            expect(failedUndo).toMatchObject({ error_message: 'Undo failed', error_details: { error_code: 'stale' } });
            ack.mockRestore();
        });

        it('loads a recorded action applied without asking, which the window never received', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            chatStore().set(threadRunsAtom, [{ id: 'run-1' } as any]);
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
            const load = vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([
                { id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'applied', proposed_data: {} },
                { id: 'other', run_id: 'run-1', action_type: 'create_note', status: 'applied', proposed_data: {} },
            ] as any);

            await unrecorded.record({
                runId: 'run-1',
                actions: [{ actionId: 'action-1', resultData: {} }],
            }, { userId: null, libraries: [] });

            expect(load).toHaveBeenCalledWith('run-1');
            expect(store.get(threadAgentActionsAtom).map((action) => [action.id, action.status]))
                .toEqual([['action-1', 'applied']]);
            ack.mockRestore();
            load.mockRestore();
            chatStore().set(threadRunsAtom, []);
        });

        it('shows a pending card as applied, with its result, while the action is being recorded', async () => {
            chatStore().set(threadAgentActionsAtom, [
                { id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'pending', proposed_data: {} } as any,
            ]);
            vi.useFakeTimers();
            try {
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
                const recording = unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
                }, { userId: null, libraries: [] });

                // Zotero has the change, so the card offers Undo, not Apply.
                const expected = { status: 'applied', result_data: { zotero_key: 'NOTE1234' }, error_details: undefined };
                expect(store.get(threadAgentActionsAtom)[0]).toMatchObject(expected);
                // Still re-sent long after the server could have given the run up.
                await vi.advanceTimersByTimeAsync(5 * 60_000);
                expect(ack.mock.calls.length).toBeGreaterThan(8);
                expect(store.get(threadAgentActionsAtom)[0]).toMatchObject(expected);

                ack.mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
                await vi.advanceTimersByTimeAsync(30_000);
                await recording;
                ack.mockRestore();
            } finally {
                vi.useRealTimers();
            }
        });

        it('shows an action applied without asking from its execute request until it is recorded', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            chatStore().set(threadRunsAtom, [{ id: 'run-1' } as any]);
            vi.useFakeTimers();
            try {
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                    .mockRejectedValueOnce(new Error('offline'))
                    .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
                const load = vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([
                    { id: 'action-1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'create_note', status: 'applied', proposed_data: { title: 'Stored' }, result_data: { zotero_key: 'NOTE1234' } },
                ] as any);
                const recording = unrecorded.record({
                    runId: 'run-1',
                    actions: [{
                        actionId: 'action-1',
                        resultData: { zotero_key: 'NOTE1234' },
                        executed: { actionId: 'action-1', actionType: 'create_note', actionData: { title: 'Sent' }, toolcallId: 'call-1' },
                    }],
                }, { userId: null, libraries: [] });

                expect(store.get(threadAgentActionsAtom)).toEqual([expect.objectContaining({
                    id: 'action-1',
                    toolcall_id: 'call-1',
                    status: 'applied',
                    proposed_data: expect.objectContaining({ title: 'Sent' }),
                    result_data: { zotero_key: 'NOTE1234' },
                })]);

                await vi.advanceTimersByTimeAsync(2_000);
                await recording;
                // Once recorded, the server's copy takes its place.
                expect(store.get(threadAgentActionsAtom)).toEqual([expect.objectContaining({
                    id: 'action-1',
                    proposed_data: expect.objectContaining({ title: 'Stored' }),
                })]);
                ack.mockRestore();
                load.mockRestore();
            } finally {
                vi.useRealTimers();
                chatStore().set(threadRunsAtom, []);
            }
        });

        it('shows the result over the server\'s unconfirmed copy when the thread loads, and records it at once', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            vi.useFakeTimers();
            try {
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                    .mockRejectedValueOnce(new Error('offline'))
                    .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
                const recording = unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
                }, { userId: null, libraries: [] });
                await vi.advanceTimersByTimeAsync(0);
                expect(ack).toHaveBeenCalledTimes(1);

                store.set(loadThread, [{
                    id: 'action-1',
                    run_id: 'run-1',
                    action_type: 'create_note',
                    status: 'error',
                    proposed_data: {},
                    error_message: 'Zotero did not report whether this change was applied.',
                    error_details: { outcome: 'unconfirmed', reason: 'no_result' },
                }]);

                expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({
                    status: 'applied',
                    result_data: { zotero_key: 'NOTE1234' },
                    error_message: undefined,
                    error_details: undefined,
                });
                // Without waiting out the retry delay.
                await vi.advanceTimersByTimeAsync(0);
                await recording;
                expect(ack).toHaveBeenCalledTimes(2);
                ack.mockRestore();
            } finally {
                vi.useRealTimers();
            }
        });

        it('does not record an action undone before its result was recorded', async () => {
            chatStore().set(threadAgentActionsAtom, [
                { id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'pending', proposed_data: {} } as any,
            ]);
            vi.useFakeTimers();
            try {
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
                const update = vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
                const recording = unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
                }, { userId: null, libraries: [] });
                await vi.advanceTimersByTimeAsync(0);

                chatStore().set(undoAgentActionAtom, 'action-1');
                await vi.advanceTimersByTimeAsync(60_000);
                await recording;

                expect(ack).toHaveBeenCalledTimes(1);
                expect(update).toHaveBeenCalledWith('action-1', expect.objectContaining({
                    status: 'undone',
                    clear_error_details: true,
                }));
                expect(store.get(threadAgentActionsAtom)[0].status).toBe('undone');
                ack.mockRestore();
                update.mockRestore();
            } finally {
                vi.useRealTimers();
            }
        });

        it('keeps the result of an action whose undo failed before its result was recorded', async () => {
            chatStore().set(threadAgentActionsAtom, [
                { id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'pending', proposed_data: {} } as any,
            ]);
            vi.useFakeTimers();
            try {
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
                const update = vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
                const recording = unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
                }, { userId: null, libraries: [] });
                await vi.advanceTimersByTimeAsync(0);

                chatStore().set(setAgentActionsToErrorAtom, ['action-1'], 'Undo failed', { stage: 'undo' });

                // Left to the acknowledgement, which gives the server the
                // result to retry the undo by.
                expect(update).not.toHaveBeenCalled();
                ack.mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
                await vi.advanceTimersByTimeAsync(2_000);
                await recording;
                expect(ack).toHaveBeenLastCalledWith('run-1', [
                    { action_id: 'action-1', result_data: { zotero_key: 'NOTE1234' } },
                ], expect.anything());
                expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({
                    status: 'error',
                    error_message: 'Undo failed',
                    result_data: { zotero_key: 'NOTE1234' },
                });
                ack.mockRestore();
                update.mockRestore();
            } finally {
                vi.useRealTimers();
            }
        });

        it('keeps an action built from its execute request that changed while the stored copy loaded', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            chatStore().set(threadRunsAtom, [{ id: 'run-1' } as any]);
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
            let respond!: (value: any) => void;
            const load = vi.spyOn(agentActionsService, 'getActionsForRun')
                .mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
            const recording = unrecorded.record({
                runId: 'run-1',
                actions: [{
                    actionId: 'action-1',
                    resultData: { zotero_key: 'OLD12345' },
                    executed: { actionId: 'action-1', actionType: 'create_note', actionData: {}, toolcallId: 'call-1' },
                }],
            }, { userId: null, libraries: [] });
            await vi.waitFor(() => expect(load).toHaveBeenCalled());

            // Undone and applied again, creating a new note.
            chatStore().set(threadAgentActionsAtom, (prev) => prev.map((action) => (
                { ...action, status: 'applied', result_data: { zotero_key: 'NEW12345' } }
            )));
            respond([{ id: 'action-1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'create_note', status: 'applied', proposed_data: {}, result_data: { zotero_key: 'OLD12345' } }]);
            await recording;

            expect(store.get(threadAgentActionsAtom)[0].result_data).toEqual({ zotero_key: 'NEW12345' });
            ack.mockRestore();
            load.mockRestore();
            chatStore().set(threadRunsAtom, []);
        });

        it('does not send the result with a failed undo once a library was excluded', async () => {
            chatStore().set(threadAgentActionsAtom, [
                { id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'pending', proposed_data: {} } as any,
            ]);
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
            const update = vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
            try {
                // Library 42 was searchable when the run started, and no longer is.
                await unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
                }, { userId: null, libraries: [42] });
                chatStore().set(setAgentActionsToErrorAtom, ['action-1'], 'Undo failed');

                expect(ack).not.toHaveBeenCalled();
                expect(update).not.toHaveBeenCalled();
            } finally {
                ack.mockRestore();
                update.mockRestore();
            }
        });

        it('keeps an action built from its execute request that was undone while it was being recorded', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            chatStore().set(threadRunsAtom, [{ id: 'run-1' } as any]);
            let respond!: (value: any) => void;
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
            const update = vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
            const load = vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([
                { id: 'action-1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'create_note', status: 'applied', proposed_data: {}, result_data: { zotero_key: 'NOTE1234' } },
            ] as any);
            const recording = unrecorded.record({
                runId: 'run-1',
                actions: [{
                    actionId: 'action-1',
                    resultData: { zotero_key: 'NOTE1234' },
                    executed: { actionId: 'action-1', actionType: 'create_note', actionData: {}, toolcallId: 'call-1' },
                }],
            }, { userId: null, libraries: [] });
            await vi.waitFor(() => expect(ack).toHaveBeenCalled());

            chatStore().set(undoAgentActionAtom, 'action-1');
            respond({ success: true, run_id: 'run-1', updated: 1, errors: [] });
            await recording;

            expect(store.get(threadAgentActionsAtom)[0].status).toBe('undone');
            ack.mockRestore();
            update.mockRestore();
            load.mockRestore();
            chatStore().set(threadRunsAtom, []);
        });

        it('tries again when the thread loads after recording gave up', async () => {
            chatStore().set(threadAgentActionsAtom, [
                { id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'pending', proposed_data: {} } as any,
            ]);
            vi.useFakeTimers();
            try {
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockRejectedValue(new Error('offline'));
                const recording = unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
                }, { userId: null, libraries: [] });
                await vi.advanceTimersByTimeAsync(31 * 60_000);
                await recording;
                const attempts = ack.mock.calls.length;

                ack.mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);
                store.set(loadThread, [{
                    id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'error', proposed_data: {},
                    error_details: { outcome: 'unconfirmed', reason: 'no_result' },
                }]);
                await vi.advanceTimersByTimeAsync(0);

                expect(ack).toHaveBeenCalledTimes(attempts + 1);
                expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'applied' });
                ack.mockRestore();
            } finally {
                vi.useRealTimers();
            }
        });

        it('keeps showing an applied action the server has no record of when the thread loads again', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            chatStore().set(threadRunsAtom, [{ id: 'run-1' } as any]);
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({
                success: true, run_id: 'run-1', updated: 0, errors: [],
                skipped: [{ action_id: 'action-1', status: null, result_data: null }],
            } as any);
            const load = vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([]);
            await unrecorded.record({
                runId: 'run-1',
                actions: [{
                    actionId: 'action-1',
                    resultData: { zotero_key: 'NOTE1234' },
                    executed: { actionId: 'action-1', actionType: 'create_note', actionData: {}, toolcallId: 'call-1' },
                }],
            }, { userId: null, libraries: [] });

            store.set(loadThread, []);
            await vi.waitFor(() => expect(store.get(threadAgentActionsAtom)).toHaveLength(1));

            expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ id: 'action-1', status: 'applied' });
            // Nothing more to acknowledge.
            expect(ack).toHaveBeenCalledTimes(1);
            ack.mockRestore();
            load.mockRestore();
            chatStore().set(threadRunsAtom, []);
        });

        it('keeps a failed undo made while the action was being recorded', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            chatStore().set(threadRunsAtom, [{ id: 'run-1' } as any]);
            let respond!: (value: any) => void;
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
            const load = vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([
                { id: 'action-1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'create_note', status: 'applied', proposed_data: {}, result_data: { zotero_key: 'NOTE1234' } },
            ] as any);
            const recording = unrecorded.record({
                runId: 'run-1',
                actions: [{
                    actionId: 'action-1',
                    resultData: { zotero_key: 'NOTE1234' },
                    executed: { actionId: 'action-1', actionType: 'create_note', actionData: {}, toolcallId: 'call-1' },
                }],
            }, { userId: null, libraries: [] });
            await vi.waitFor(() => expect(ack).toHaveBeenCalled());

            chatStore().set(setAgentActionsToErrorAtom, ['action-1'], 'Undo failed');
            respond({ success: true, run_id: 'run-1', updated: 1, errors: [] });
            await recording;

            expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({ status: 'error', error_message: 'Undo failed' });
            ack.mockRestore();
            load.mockRestore();
            chatStore().set(threadRunsAtom, []);
        });

        it('leaves an undo made while the acknowledgement was out', async () => {
            chatStore().set(threadAgentActionsAtom, [
                { id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'pending', proposed_data: {} } as any,
            ]);
            let respond!: (value: any) => void;
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockImplementation(() => new Promise((resolve) => { respond = resolve; }));
            const update = vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
            const recording = unrecorded.record({
                runId: 'run-1',
                actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }],
            }, { userId: null, libraries: [] });
            await vi.waitFor(() => expect(ack).toHaveBeenCalled());

            chatStore().set(undoAgentActionAtom, 'action-1');
            respond({ success: true, run_id: 'run-1', updated: 1, errors: [] });
            await recording;

            expect(store.get(threadAgentActionsAtom)[0].status).toBe('undone');
            ack.mockRestore();
            update.mockRestore();
        });

        it('does not dispatch for an account that changed while the request waited', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            let generation = 1;
            let userId = 'user-a';
            setCredentialAdapter({ auth: {} as any, getGeneration: () => generation });
            const beaver = (globalThis as any).Zotero.Beaver;
            beaver.account = { getSnapshot: () => ({ session: { user: { id: userId } } }) };
            try {
                let dispatchError: unknown = null;
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                    .mockImplementation(async (_runId, _links, options) => {
                        generation = 2;
                        userId = 'user-b';
                        try { options?.assertDispatch?.(); } catch (error) { dispatchError = error; }
                        throw dispatchError;
                    });

                await unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: {} }],
                }, { userId: 'user-a', libraries: [] });

                expect(dispatchError).toMatchObject({ code: 'ACCOUNT_CHANGED' });
                expect(ack).toHaveBeenCalledTimes(1);
                ack.mockRestore();
            } finally {
                delete beaver.account;
                setCredentialAdapter(undefined);
            }
        });

        it('keeps the data on this computer once a library is excluded after the run started', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockResolvedValue({ success: true, run_id: 'run', updated: 1, errors: [] } as any);

            // Library 42 was searchable when the run started, and no longer is.
            await unrecorded.record({
                runId: 'run-1',
                actions: [{ actionId: 'action-1', resultData: {} }],
            }, { userId: null, libraries: [42] });

            expect(ack).not.toHaveBeenCalled();
            ack.mockRestore();
        });

        it('stops retrying once another account signs in', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            let generation = 1;
            let userId = 'user-a';
            setCredentialAdapter({ auth: {} as any, getGeneration: () => generation });
            const beaver = (globalThis as any).Zotero.Beaver;
            beaver.account = { getSnapshot: () => ({ session: { user: { id: userId } } }) };
            vi.useFakeTimers();
            try {
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                    .mockRejectedValue(new Error('offline'));

                const recording = unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: {} }],
                }, { userId: 'user-a', libraries: [] });
                await vi.advanceTimersByTimeAsync(0);
                generation = 2;
                userId = 'user-b';
                await vi.advanceTimersByTimeAsync(60_000);
                await recording;

                expect(ack).toHaveBeenCalledTimes(1);
                ack.mockRestore();
            } finally {
                delete beaver.account;
                setCredentialAdapter(undefined);
                vi.useRealTimers();
            }
        });

        it('clears the failure from an action applied on a retry', async () => {
            chatStore().set(threadAgentActionsAtom, [{
                id: 'action-1',
                run_id: 'run-1',
                action_type: 'create_collection',
                status: 'error',
                proposed_data: {},
                error_message: 'Zotero was busy',
                error_details: { error_code: 'busy' },
            } as any]);
            const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                .mockResolvedValue({ success: true, run_id: 'run-1', updated: 1, errors: [] } as any);

            await chatStore().set(ackAgentActionsAtom, 'run-1', [
                { action_id: 'action-1', result_data: { collection_key: 'ABCD1234' } as any },
            ]);

            expect(store.get(threadAgentActionsAtom)[0]).toMatchObject({
                status: 'applied',
                error_message: undefined,
                error_details: undefined,
            });
            ack.mockRestore();
        });

        it('retries an acknowledgement that does not reach the backend', async () => {
            chatStore().set(threadAgentActionsAtom, []);
            vi.useFakeTimers();
            try {
                const ack = vi.spyOn(agentActionsService, 'acknowledgeActions')
                    .mockRejectedValueOnce(new Error('offline'))
                    .mockResolvedValue({ success: true, run_id: 'run', updated: 1, errors: [] } as any);

                const recording = unrecorded.record({
                    runId: 'run-1',
                    actions: [{ actionId: 'action-1', resultData: {} }],
                }, { userId: null, libraries: [] });
                await vi.advanceTimersByTimeAsync(2_000);
                await recording;

                expect(ack).toHaveBeenCalledTimes(2);
                ack.mockRestore();
            } finally {
                vi.useRealTimers();
            }
        });
    });
});
