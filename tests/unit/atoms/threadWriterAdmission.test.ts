import '../../helpers/localRunSession';
import { reconcileThread, threadAdmissionAtom, threadConflictAtom } from "../../../src/services/agentRuns/threadAdmission";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { presentConnectionFailure, REATTACH_FAILED_MESSAGE, type ConnectionFailureEvidence } from "@beaver/agent-core/transport/connectionFailure";

const {
    connectMock,
    closeMock,
    cancelMock,
    loadThreadRunsMock,
    resolveClientIdentityMock,
    reportConnectionFailureMock,
} = vi.hoisted(() => ({
    connectMock: vi.fn(),
    closeMock: vi.fn(),
    cancelMock: vi.fn(),
    loadThreadRunsMock: vi.fn(),
    resolveClientIdentityMock: vi.fn(),
    reportConnectionFailureMock: vi.fn().mockResolvedValue(undefined),
}));

// A stand-in for the service, and a stand-in class that the retry loop's
// `instanceof` check still narrows against: the mocked specifier and the loop's
// own relative import resolve to one module, so both see this same class.
vi.mock("@beaver/agent-core/transport/agentService", () => ({
    agentRunService: {
        getThreadRuns: vi
            .fn()
            .mockResolvedValue({
                runs: [],
                agent_actions: [],
                tail_run_id: null,
                activity: { state: "idle", run_id: null },
            }),
        // Reads the tail and activity through the history mock, as the real
        // service does on a server without the activity endpoint.
        async getThreadActivity(this: any, threadId: string) {
            const history = await this.getThreadRuns(threadId, false);
            return { tail_run_id: history.tail_run_id, activity: history.activity };
        },
    },
    agentService: {
        connect: connectMock,
        close: closeMock,
        cancel: cancelMock,
        isConnected: () => true,
        cancelHandoff: () => null,
        canLeaveRun: () => false,
        leaveRun: () => false,
        isReattaching: () => false,
    },
    AgentConnectionError: class AgentConnectionError extends Error {
        evidence: ConnectionFailureEvidence;
        constructor(message: string, evidence: ConnectionFailureEvidence) {
            super(message);
            this.name = "AgentConnectionError";
            this.evidence = evidence;
        }
    },
}));
vi.mock("@beaver/agent-core/transport/clientIdentity", () => ({
    resolveClientIdentity: resolveClientIdentityMock,
}));
vi.mock("@beaver/agent-core/transport/clients/diagnosticsService", () => ({
    reportConnectionFailure: reportConnectionFailureMock,
}));
vi.mock("../../../react/atoms/applicationState", () => ({
    getApplicationStateProvider: vi.fn(() => async () => ({})),
}));
vi.mock("../../../src/services/systemNotifications", () => ({
    notifyRunComplete: vi.fn(),
    notifyUserQuestion: vi.fn(),
}));
vi.mock("@beaver/agent-core/transport/supabaseClient", () => ({
    supabase: { auth: { getSession: vi.fn(), refreshSession: vi.fn() } },
}));
vi.mock("../../../src/beaver-extract", () => ({ prewarmMuPDFWorker: vi.fn() }));
vi.mock("@beaver/agent-core/platform/logger", () => ({ logger: vi.fn() }));

vi.mock('@beaver/agent-core/run-state/loadThreadRuns', () => ({ loadThreadRuns: loadThreadRunsMock }));
vi.mock('../../../react/utils/annotationUtils', () => ({
    BeaverTemporaryAnnotations: { cleanupAll: vi.fn().mockResolvedValue(undefined) },
}));

import { newThreadAtom, loadThreadAtom } from '../../../react/atoms/threads';
import { getApplicationStateProvider } from '../../../react/atoms/applicationState';
import { citationsAtom } from '@beaver/agent-core/citations/atoms';
import { runApprovalPolicyAtom } from '../../../src/services/agentRuns/runApprovalPolicy';
import { streamingDoneRunIdsAtom, approvalResponseIntentsAtom, closeWSConnectionAtom, isWSConnectedAtom } from '../../../react/atoms/agentRunAtoms';
import { agentRunService, AgentConnectionError } from "@beaver/agent-core/transport/agentService";
import {
    activeRunAtom,
    wsReconnectingAtom,
} from "@beaver/agent-core/run-state/atoms";
import { store } from "../../../react/store";
import {
    isWSChatPendingAtom,
    isWSReadyAtom,
    sendWSMessageAtom,
    resumeFromRunAtom,
    wsErrorAtom,
} from "../../../react/atoms/agentRunAtoms";
import { popupMessagesAtom } from "../../../react/atoms/ui";
import { selectedModelAtom } from "../../../react/atoms/models";
import { sessionAtom } from "../../../react/atoms/auth";

import { ThreadPresence } from "../../../src/services/threads/threadPresence";
import { initializeWindowRuntime } from "../../../react/runtime/windowRuntime";
import { releaseWriter } from "../../../src/services/agentRuns/threadWriter";
import { getCredentialGeneration, setCredentialAdapter } from "@beaver/agent-core/transport/credentials";
import {
    currentThreadIdAtom,
    threadRunsAtom,
} from "@beaver/agent-core/run-state/atoms";
import {
    currentMessageContentAtom,
    currentMessageItemsAtom,
    currentMessageCollectionsAtom,
    currentMessageExternalFilesAtom,
    clearComposerAtom,
} from "../../../react/atoms/messageComposition";
import { threadPresenceAtom, threadHistoryStaleAtom, threadReadOnlyAtom } from "../../../react/runtime/threadProjection";
import { viewedHistoryRevisionAtom } from "../../../src/services/agentRuns/threadAdmission";
import {
    clearClientShutDownLatch,
    closeWSConnectionForShutdownAtom,
    retryPendingRunIdAtom,
} from "../../../react/atoms/agentRunAtoms";
import { chatStore } from '../../helpers/runSession';
import { getRunSession, getSessionPort } from '../../../src/services/agentRuns/runSession';
import { threadNavigationSeqAtom, threadNavigationSettledAtom } from '../../../react/atoms/threadNavigation';
const runtime = { id: "a", status: "ready", hostWindow: {} } as any;
initializeWindowRuntime(runtime);
let presence: ThreadPresence;
beforeEach(() => {
    chatStore().set(threadAdmissionAtom, null);
    chatStore().set(threadConflictAtom, null);
    releaseWriter(getRunSession());
    vi.clearAllMocks();
    vi.mocked(agentRunService.getThreadRuns).mockReset().mockResolvedValue({
        runs: [], tail_run_id: null, activity: { state: "idle", run_id: null },
    });
    clearClientShutDownLatch();
    presence = new ThreadPresence();
    presence.reset(getCredentialGeneration());
    (Zotero as any).Beaver = {
        presence,
        threads: { invalidateViews: vi.fn(), patchThread: vi.fn() },
    };
    presence.subscribe(snapshot => store.set(threadPresenceAtom, snapshot));
    store.set(popupMessagesAtom, []);
    chatStore().set(currentThreadIdAtom, "t");
    chatStore().set(viewedHistoryRevisionAtom, 0);
    chatStore().set(activeRunAtom, null);
    chatStore().set(threadRunsAtom, []);
    chatStore().set(isWSChatPendingAtom, false);
    chatStore().set(wsErrorAtom, null);
    store.set(sessionAtom, { user: { id: "user-1" } } as any);
    store.set(currentMessageContentAtom, "my draft");
    store.set(currentMessageItemsAtom, []);
    store.set(currentMessageCollectionsAtom, []);
    store.set(currentMessageExternalFilesAtom, []);
    resolveClientIdentityMock.mockReturnValue({
        frontendVersion: "test",
        clientType: "zotero-plugin",
        clientFeatures: [],
    });
});
describe("writer admission at the real send entry point", () => {
    it("resumes a failed first run with the persisted server tail", async () => {
        chatStore().set(currentThreadIdAtom, null);
        store.set(selectedModelAtom, { name: "test-model", provider: "test" } as any);
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const firstRun = store.get(activeRunAtom)!;
        callbacks.onRequestAck({ runId: firstRun.id });
        callbacks.onThread("new-thread");
        callbacks.onError({ event: "error", type: "llm_rate_limit", message: "Rate limited",
            run_id: firstRun.id, is_resumable: true });
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValueOnce({
            runs: [], tail_run_id: firstRun.id, activity: { state: "idle", run_id: null },
        });

        await store.set(resumeFromRunAtom, firstRun.id);

        expect(connectMock).toHaveBeenCalledTimes(2);
        expect(connectMock.mock.calls[1][0]).toMatchObject({
            thread_id: "new-thread", expected_tail_run_id: firstRun.id,
            user_prompt: { is_resume: true, resumes_run_id: firstRun.id },
        });
    });
    it.each(["durable", "unconfirmed", "not-saved"])("sends a follow-up after a %s first-run failure", async (state) => {
        chatStore().set(currentThreadIdAtom, null);
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const firstRun = store.get(activeRunAtom)!;
        callbacks.onRequestAck({ runId: firstRun.id });
        callbacks.onThread("new-thread");
        if (state === "durable") await callbacks.onRunComplete({ run_id: firstRun.id, high_token_usage: true });
        callbacks.onError({ event: "error", type: "llm_rate_limit", message: "Rate limited",
            run_id: firstRun.id, is_resumable: true });
        const tail = state === "not-saved" ? null : firstRun.id;
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValueOnce({
            runs: [], tail_run_id: tail, activity: { state: "idle", run_id: null },
        });

        await store.set(sendWSMessageAtom, "Please try again");

        expect(connectMock).toHaveBeenCalledTimes(2);
        expect(connectMock.mock.calls[1][0].expected_tail_run_id).toBe(tail);
        if (state === "durable") expect(agentRunService.getThreadRuns).not.toHaveBeenCalled();
    });
    it("resumes a confirmed failure without reading history again", async () => {
        chatStore().set(currentThreadIdAtom, null);
        store.set(selectedModelAtom, { name: "test-model", provider: "test" } as any);
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const firstRun = store.get(activeRunAtom)!;
        callbacks.onRequestAck({ runId: firstRun.id });
        callbacks.onThread("new-thread");
        await callbacks.onRunComplete({ run_id: firstRun.id, high_token_usage: true });
        callbacks.onError({ event: "error", type: "llm_rate_limit", message: "Rate limited",
            run_id: firstRun.id, is_resumable: true });

        await store.set(resumeFromRunAtom, firstRun.id);

        expect(connectMock).toHaveBeenCalledTimes(2);
        expect(connectMock.mock.calls[1][0].expected_tail_run_id).toBe(firstRun.id);
        expect(agentRunService.getThreadRuns).not.toHaveBeenCalled();
    });
    it("retains the server tail when a claimed follow-up was never saved", async () => {
        chatStore().set(threadAdmissionAtom, { threadId: "t", tailRunId: "saved", activity: { state: "idle", run_id: null } });
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValue({
            runs: [], tail_run_id: "saved", activity: { state: "idle", run_id: null },
        });
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const run = store.get(activeRunAtom)!;
        callbacks.onRequestAck({ runId: run.id });
        callbacks.onThread("t");
        callbacks.onError({ event: "error", type: "setup_error", message: "Setup failed", run_id: run.id });

        await store.set(sendWSMessageAtom, "Try again");

        expect(connectMock).toHaveBeenCalledTimes(2);
        expect(connectMock.mock.calls[1][0].expected_tail_run_id).toBe("saved");
    });
    it.each(["stopped follow-up", "failed first run"])("admits a repeated send after a %s with the saved tail", async (shape) => {
        cancelMock.mockResolvedValue(undefined);
        const firstRun = shape === "failed first run";
        if (firstRun) chatStore().set(currentThreadIdAtom, null);
        else chatStore().set(threadAdmissionAtom, { threadId: "t", tailRunId: "saved", activity: { state: "idle", run_id: null } });
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValue({
            runs: [], tail_run_id: "saved", activity: { state: "idle", run_id: null },
        });
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const run = store.get(activeRunAtom)!;
        callbacks.onRequestAck({ runId: run.id });
        callbacks.onThread("t");
        if (firstRun) callbacks.onError({ event: "error", type: "llm_rate_limit", message: "Rate limited", run_id: run.id });
        else await store.set(closeWSConnectionAtom);
        // The server kept the unfinished run, which the client never saw confirmed.
        let answer!: () => void;
        vi.mocked(agentRunService.getThreadRuns).mockClear().mockImplementation(() => new Promise(resolve => {
            answer = () => resolve({ runs: [], tail_run_id: run.id, activity: { state: "idle", run_id: null } } as any);
        }));

        const sends = [store.set(sendWSMessageAtom, "follow-up"), store.set(sendWSMessageAtom, "follow-up")];
        await Promise.resolve();
        answer();
        await Promise.all(sends);

        expect(agentRunService.getThreadRuns).toHaveBeenCalledOnce();
        expect(connectMock).toHaveBeenCalledTimes(2);
        expect(connectMock.mock.calls[1][0].expected_tail_run_id).toBe(run.id);
    });
    it("refuses a repeated send when the admission read finds unseen history", async () => {
        cancelMock.mockResolvedValue(undefined);
        chatStore().set(threadAdmissionAtom, { threadId: "t", tailRunId: "saved", activity: { state: "idle", run_id: null } });
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValue({
            runs: [], tail_run_id: "saved", activity: { state: "idle", run_id: null },
        });
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        callbacks.onThread("t");
        await store.set(closeWSConnectionAtom);
        let answer!: () => void;
        vi.mocked(agentRunService.getThreadRuns).mockImplementation(() => new Promise(resolve => {
            answer = () => resolve({ runs: [], tail_run_id: "foreign", activity: { state: "idle", run_id: null } } as any);
        }));

        const sends = [store.set(sendWSMessageAtom, "follow-up"), store.set(sendWSMessageAtom, "follow-up")];
        await Promise.resolve();
        answer();
        await Promise.all(sends);

        expect(connectMock).toHaveBeenCalledTimes(1);
        expect(store.get(threadConflictAtom)).toBe("thread_tail_mismatch");
    });
    it.each(["foreign", "missing"])("preserves the draft when the tail snapshot is %s", async (snapshot) => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const run = store.get(activeRunAtom)!;
        callbacks.onError({ event: "error", type: "setup_error", message: "Setup failed", run_id: run.id });
        chatStore().set(threadAdmissionAtom, snapshot === "missing" ? null : {
            threadId: "other", tailRunId: "foreign", activity: { state: "idle", run_id: null },
        });
        store.set(currentMessageContentAtom, "my long draft");
        const collections = [{ library_id: 1, zotero_key: "COLLECT1", name: "Sources" }];
        const files = [{ extKey: "file", filename: "source.pdf", storedPath: "/source.pdf" }] as any;
        store.set(currentMessageCollectionsAtom, collections);
        store.set(currentMessageExternalFilesAtom, files);

        await store.set(sendWSMessageAtom, "my long draft");

        expect(connectMock).toHaveBeenCalledTimes(1);
        expect(store.get(wsErrorAtom)?.message).toContain("Refresh the chat");
        expect(store.get(currentMessageContentAtom)).toBe("my long draft");
        expect(store.get(currentMessageCollectionsAtom)).toEqual(collections);
        expect(store.get(currentMessageExternalFilesAtom)).toEqual(files);
    });
    it("records run completion against the run's thread instead of the visible thread", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const run = store.get(activeRunAtom)!;
        chatStore().set(currentThreadIdAtom, "different-view");

        await callbacks.onRunComplete({ run_id: run.id });

        expect(store.get(threadAdmissionAtom)).toMatchObject({ threadId: run.thread_id, tailRunId: run.id });
    });
    it("does not record an unrelated completion as the active run's tail", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const admission = store.get(threadAdmissionAtom);

        await callbacks.onRunComplete({ run_id: "unrelated" });

        expect(store.get(threadAdmissionAtom)).toBe(admission);
    });
    it("does not advance the saved tail on an acknowledgment rejected by admission", async () => {
        chatStore().set(threadAdmissionAtom, { threadId: "t", tailRunId: "saved", activity: { state: "idle", run_id: null } });
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValueOnce({
            runs: [], tail_run_id: "saved", activity: { state: "idle", run_id: null },
        });
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const run = store.get(activeRunAtom)!;
        callbacks.onRequestAck({ runId: run.id });
        callbacks.onError({ event: "error", type: "thread_busy", message: "Busy", run_id: run.id });
        expect(store.get(threadAdmissionAtom)?.tailRunId).toBe("saved");
    });
    it.each(["changed", "busy", "offline"])("preserves the failed run when resume admission is %s", async (state) => {
        chatStore().set(currentThreadIdAtom, null);
        store.set(selectedModelAtom, { name: "test-model", provider: "test" } as any);
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        const firstRun = store.get(activeRunAtom)!;
        callbacks.onRequestAck({ runId: firstRun.id });
        callbacks.onThread("new-thread");
        callbacks.onError({ event: "error", type: "llm_rate_limit", message: "Rate limited",
            run_id: firstRun.id, is_resumable: true });
        const failedRun = store.get(activeRunAtom);
        store.set(currentMessageContentAtom, "unsent draft");
        if (state === "offline") {
            vi.mocked(agentRunService.getThreadRuns).mockRejectedValueOnce(new Error("Offline"));
        } else {
            vi.mocked(agentRunService.getThreadRuns).mockResolvedValueOnce({
                runs: [], tail_run_id: state === "changed" ? "successor" : firstRun.id,
                activity: state === "busy" ? { state: "active", run_id: "other" } : { state: "idle", run_id: null },
            });
        }

        await store.set(resumeFromRunAtom, firstRun.id);

        expect(connectMock).toHaveBeenCalledTimes(1);
        expect(store.get(activeRunAtom)).toBe(failedRun);
        expect(store.get(currentMessageContentAtom)).toBe("unsent draft");
        expect(presence.getSnapshot().claims).toHaveLength(0);
        if (state === "changed") expect(store.get(threadConflictAtom)).toBe("thread_tail_mismatch");
    });
    it("keeps unseen server history behind the send admission check after opening the menu", async () => {
        const admission = { threadId: "t", tailRunId: "displayed", activity: { state: "idle" as const, run_id: null } };
        chatStore().set(threadAdmissionAtom, admission);
        const displayed = store.get(threadRunsAtom);
        const attachment = { key: "DRAFT", libraryID: 1 } as any;
        store.set(currentMessageItemsAtom, [attachment]);
        const unseen = { runs: [], agent_actions: [], tail_run_id: "unseen-successor", activity: { state: "idle" as const, run_id: null } };
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValueOnce(unseen).mockResolvedValueOnce(unseen);

        expect(store.get(threadAdmissionAtom)).toBe(admission);
        expect(store.get(threadRunsAtom)).toBe(displayed);

        await store.set(sendWSMessageAtom, "hello");
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(threadConflictAtom)).toBe("thread_tail_mismatch");
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(currentMessageItemsAtom)).toEqual([attachment]);
        expect(store.get(threadRunsAtom)).toBe(displayed);
    });
    it("refuses a competing send before preparation and preserves the draft", async () => {
        const owner = presence.claim("b", "t", getCredentialGeneration())!;
        await store.set(sendWSMessageAtom, "hello");
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(presence.owns(owner)).toBe(true);
    });
    it("shows busy rather than stale-history feedback while another writer owns an invalidated chat", async () => {
        presence.claim("b", "t", getCredentialGeneration());
        presence.invalidate("t");
        await store.set(sendWSMessageAtom, "hello");
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(popupMessagesAtom).at(-1)?.title).toBe("This chat is busy");
    });
    it("keeps the owner and its borrowed surfaces editable through its own realtime invalidation", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        presence.invalidate("t");
        expect(store.get(threadHistoryStaleAtom)).toBe(false);
        expect(store.get(threadReadOnlyAtom)).toBe(false);
        callbacks.onDone();
        expect(store.get(threadHistoryStaleAtom)).toBe(false);
        presence.invalidate("t");
        expect(store.get(threadHistoryStaleAtom)).toBe(true);
    });
    it("holds ownership through connection and finalization, rejecting stale socket completions", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => {
            callbacks = value;
        });
        const preparing = store.set(sendWSMessageAtom, "hello");
        expect(presence.getSnapshot().claims).toHaveLength(1);
        expect(presence.claim("b", "t", getCredentialGeneration())).toBeNull();
        await preparing;
        expect(presence.getSnapshot().claims).toHaveLength(1);
        callbacks.onDone();
        expect(presence.getSnapshot().claims).toHaveLength(0);
        const successor = presence.claim("b", "t", getCredentialGeneration())!;
        const history = store.get(threadRunsAtom);
        callbacks.onThread("wrong-thread");
        callbacks.onDone();
        expect(store.get(currentThreadIdAtom)).toBe("t");
        expect(store.get(threadRunsAtom)).toEqual(history);
        expect(presence.owns(successor)).toBe(true);
    });
    it("requires draft-preserving reconciliation after another writer settles", async () => {
        const owner = presence.claim("b", "t", getCredentialGeneration())!;
        presence.release(owner);
        await store.set(sendWSMessageAtom, "hello");
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
    });
    it("revokes a preparing connection when its renderer closes", async () => {
        let resolve!: () => void;
        connectMock.mockImplementation(
            () =>
                new Promise<void>((r) => {
                    resolve = r;
                }),
        );
        const sending = store.set(sendWSMessageAtom, "hello");
        await vi.waitFor(() => expect(connectMock).toHaveBeenCalledOnce());
        chatStore().set(retryPendingRunIdAtom, "retry-being-prepared");
        store.set(closeWSConnectionForShutdownAtom, "Main window closed");
        expect(store.get(retryPendingRunIdAtom)).toBeNull();
        expect(presence.getSnapshot().claims).toHaveLength(0);
        const successor = presence.claim("b", "t", getCredentialGeneration())!;
        const revisionAfterShutdown = store.get(viewedHistoryRevisionAtom);
        resolve();
        await sending;
        expect(presence.owns(successor)).toBe(true);
        expect(store.get(viewedHistoryRevisionAtom)).toBe(revisionAfterShutdown);
    });
});

describe('stopping after streaming finishes with a writer lease', () => {
    it.each(['stop'] as const)(
        'clears abandoned source linking on %s and reopening',
        async (navigation) => {
            let callbacks: any;
            connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
            await store.set(sendWSMessageAtom, 'hello');
            const run = store.get(activeRunAtom)!;
            callbacks.onStreamingDone({ run_id: run.id });
            chatStore().set(approvalResponseIntentsAtom, new Map([['approval', true]]));
            chatStore().set(runApprovalPolicyAtom, { runId: run.id, fullAccess: true, approvedResources: new Set(['item']) });
            expect(store.get(streamingDoneRunIdsAtom).has(run.id)).toBe(true);
            cancelMock.mockImplementation(async () => { callbacks.onClose(1000, 'User cancelled', true); });
            loadThreadRunsMock.mockResolvedValue({
                runs: [],
                citations: [],
                agentActions: [],
                tailRunId: null,
                activity: { state: "idle", run_id: null },
            });
            if (navigation === 'new chat') {
            await store.set(newThreadAtom, { skipAutoPopulate: true });
        } else if (navigation === 'switch chat') {
            expect(await store.set(loadThreadAtom, { threadId: 'other', user_id: 'user-1', threadName: 'Other', threadIdentity: { zoteroUserId: null, zoteroLocalId: null } })).toBe(true);
        } else {
            await store.set(closeWSConnectionAtom);
        }
            if (navigation === 'stop') expect(store.get(threadReadOnlyAtom)).toBe(false);
            expect(cancelMock).toHaveBeenCalledOnce();
            expect(store.get(streamingDoneRunIdsAtom).size).toBe(0);
            expect(store.get(approvalResponseIntentsAtom).size).toBe(0);
            expect(store.get(runApprovalPolicyAtom).runId).toBeNull();
            expect(presence.getSnapshot().claims).toHaveLength(0);
            const canceled = { ...run, status: 'canceled', completed_at: new Date().toISOString() };
            loadThreadRunsMock.mockResolvedValue({
                runs: [canceled],
                citations: [],
                agentActions: [],
                tailRunId: null,
                activity: { state: "idle", run_id: null },
            });
            expect(await store.set(loadThreadAtom, { threadId: 't', user_id: 'user-1', threadName: 'Original', threadIdentity: { zoteroUserId: null, zoteroLocalId: null } })).toBe(true);
            expect(store.get(threadRunsAtom)[0].status).toBe('canceled');
            expect(store.get(citationsAtom)).toEqual([]);
            expect(store.get(streamingDoneRunIdsAtom).has(run.id)).toBe(false);
            callbacks.onStreamingDone({ run_id: run.id });
            callbacks.onDone();
            expect(store.get(streamingDoneRunIdsAtom).size).toBe(0);
            expect(store.get(threadRunsAtom)).toEqual([canceled]);
            const abandonedCallbacks = callbacks;
            await store.set(sendWSMessageAtom, 'next response');
            const successor = store.get(activeRunAtom)!;
            callbacks.onStreamingDone({ run_id: successor.id });
            abandonedCallbacks.onClose(1000, 'Late close', true);
            abandonedCallbacks.onDone();
            abandonedCallbacks.onRunCitations({ run_id: run.id, citations: [] });
            expect(store.get(activeRunAtom)?.id).toBe(successor.id);
            expect(store.get(isWSChatPendingAtom)).toBe(true);
            expect([...store.get(streamingDoneRunIdsAtom)]).toEqual([successor.id]);
        },
    );
});

describe('terminal cleanup before writer revocation', () => {
    it('refines the error card once the reachability check answers, after the chat was released', async () => {
        // The check can take seconds: by the time it answers, the failed send
        // has let go of the chat. Its answer still belongs on that run's card.
        let answer!: (diagnostic: unknown) => void;
        reportConnectionFailureMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
        connectMock.mockImplementation(async () => {
            throw new TypeError('refused before opening');
        });
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        onTestFinished(() => { process.off('unhandledRejection', unhandled); });

        await store.set(sendWSMessageAtom, 'hello');
        expect(presence.getSnapshot().claims).toHaveLength(0);
        const evidence = reportConnectionFailureMock.mock.calls[0][0].evidence;
        const diagnostic = { apiReachable: false, receivedHttpResponse: false };
        answer(diagnostic);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(unhandled).not.toHaveBeenCalled();
        expect(store.get(activeRunAtom)?.error?.user_facing_details).toBe(presentConnectionFailure(evidence, diagnostic as any).details);
    });

    it('clears connection state when an error releases ownership before socket close', async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, 'hello');
        chatStore().set(isWSConnectedAtom, true);
        chatStore().set(isWSReadyAtom, true);
        callbacks.onStreamingDone({ run_id: store.get(activeRunAtom)!.id });
        callbacks.onError({ type: 'error', error: 'Failed', error_type: 'test_error' });
        callbacks.onClose(1000, 'Finished', true);
        expect(store.get(streamingDoneRunIdsAtom).size).toBe(0);
        expect(store.get(isWSConnectedAtom)).toBe(false);
        expect(store.get(isWSReadyAtom)).toBe(false);
    });
    it('archives a completed response when stopped during citation linking', async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, 'hello');
        const run = store.get(activeRunAtom)!;
        callbacks.onStreamingDone({ run_id: run.id });
        await callbacks.onRunComplete({ run_id: run.id, citations: null });
        cancelMock.mockImplementation(async () => { callbacks.onClose(1000, 'User cancelled', true); });
        await store.set(closeWSConnectionAtom);
        expect(store.get(activeRunAtom)).toBeNull();
        expect(store.get(threadRunsAtom)).toEqual([expect.objectContaining({ id: run.id, status: 'completed' })]);
        expect(store.get(streamingDoneRunIdsAtom).size).toBe(0);
    });
});

describe('a run whose connection was lost for good', () => {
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
    const saved = (runs: unknown[]) => loadThreadRunsMock.mockResolvedValue({
        runs,
        citations: [],
        agentActions: [],
        tailRunId: null,
        activity: { state: 'idle', run_id: null },
    });

    async function startRun() {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, 'hello');
        chatStore().set(isWSReadyAtom, true);
        return { callbacks, run: store.get(activeRunAtom)! };
    }

    it('blocks the chat until the server settles the run, then shows what it saved', async () => {
        const { callbacks, run } = await startRun();

        callbacks.onReattachFailed({ runId: run.id, reason: 'gave_up', evidence: DROP, gapMs: 120_000 });

        expect(store.get(activeRunAtom)).toMatchObject({
            id: run.id,
            status: 'error',
            error: { type: 'connection_error', message: REATTACH_FAILED_MESSAGE },
        });
        expect(store.get(threadAdmissionAtom)).toMatchObject({ threadId: 't', activity: { state: 'unknown' } });
        expect(store.get(threadReadOnlyAtom)).toBe(true);
        expect(presence.getSnapshot().claims).toHaveLength(0);

        // The server finished the run while this window could not reach it.
        const completed = { ...run, status: 'completed', model_messages: [] };
        saved([completed]);
        expect(await reconcileThread(getRunSession(), chatStore().get, chatStore().set, () => true)).toBe(true);

        expect(store.get(activeRunAtom)).toBeNull();
        expect(store.get(threadRunsAtom)).toEqual([completed]);
        expect(store.get(threadReadOnlyAtom)).toBe(false);
    });

    it('keeps the error card and Retry when the server never saved the run', async () => {
        const { callbacks, run } = await startRun();
        callbacks.onReattachFailed({ runId: run.id, reason: 'not_found', evidence: DROP, gapMs: 400 });

        saved([]);
        expect(await reconcileThread(getRunSession(), chatStore().get, chatStore().set, () => true)).toBe(true);

        expect(store.get(activeRunAtom)).toMatchObject({ id: run.id, status: 'error', error: { type: 'connection_error' } });
        expect(store.get(threadReadOnlyAtom)).toBe(false);
    });

    it('does not keep a local failure that is not a lost connection', async () => {
        chatStore().set(activeRunAtom, {
            id: 'refused', thread_id: 't', status: 'error', model_messages: [],
            error: { type: 'thread_busy', message: 'Busy', is_retryable: false },
        } as any);
        saved([]);
        expect(await reconcileThread(getRunSession(), chatStore().get, chatStore().set, () => true)).toBe(true);
        expect(store.get(activeRunAtom)).toBeNull();
    });

    it('waits for the server to settle a run the user stopped while it was reconnecting', async () => {
        const { callbacks, run } = await startRun();
        await store.set(closeWSConnectionAtom);
        expect(store.get(threadRunsAtom)).toEqual([expect.objectContaining({ id: run.id, status: 'canceled' })]);
        expect(store.get(threadAdmissionAtom)?.activity.state).not.toBe('unknown');

        // The reattach delivered the cancel, but the server had already finished.
        callbacks.onReattached({ runId: run.id, evidence: DROP, gapMs: 900, replayed: 3 });
        expect(store.get(threadAdmissionAtom)).toMatchObject({ threadId: 't', activity: { state: 'unknown' } });

        const completed = { ...run, status: 'completed', model_messages: [] };
        saved([completed]);
        expect(await reconcileThread(getRunSession(), chatStore().get, chatStore().set, () => true)).toBe(true);
        expect(store.get(threadRunsAtom)).toEqual([completed]);
    });

    it('keeps a stopped response the server never saved', async () => {
        const earlier = { id: 'earlier', thread_id: 't', status: 'completed', model_messages: [] } as any;
        chatStore().set(threadRunsAtom, [earlier]);
        const { callbacks, run } = await startRun();
        await store.set(closeWSConnectionAtom);

        callbacks.onReattachFailed({ runId: run.id, reason: 'not_found', evidence: DROP, gapMs: 700 });
        expect(store.get(threadAdmissionAtom)).toMatchObject({ threadId: 't', activity: { state: 'unknown' } });

        saved([earlier]);
        expect(await reconcileThread(getRunSession(), chatStore().get, chatStore().set, () => true)).toBe(true);
        expect(store.get(threadRunsAtom).map((kept) => [kept.id, kept.status])).toEqual([
            ['earlier', 'completed'],
            [run.id, 'canceled'],
        ]);

        // Kept through that reconcile only: the next one shows the server's history.
        expect(await reconcileThread(getRunSession(), chatStore().get, chatStore().set, () => true)).toBe(true);
        expect(store.get(threadRunsAtom).map((kept) => kept.id)).toEqual(['earlier']);
    });

    it('keeps an earlier unsaved failure in place when a later run is settled', async () => {
        const first = { id: 'first', thread_id: 't', status: 'completed', model_messages: [] } as any;
        const unsaved = { id: 'unsaved', thread_id: 't', status: 'error', model_messages: [],
            error: { type: 'connection_error', message: 'Lost', is_retryable: true } } as any;
        chatStore().set(threadRunsAtom, [first, unsaved]);
        const { callbacks, run } = await startRun();
        callbacks.onReattachFailed({ runId: run.id, reason: 'gave_up', evidence: DROP, gapMs: 120_000 });

        const completed = { ...run, status: 'completed', model_messages: [] };
        saved([first, completed]);
        expect(await reconcileThread(getRunSession(), chatStore().get, chatStore().set, () => true)).toBe(true);

        expect(store.get(threadRunsAtom).map((kept) => [kept.id, kept.status])).toEqual([
            ['first', 'completed'],
            ['unsaved', 'error'],
            [run.id, 'completed'],
        ]);
        expect(store.get(activeRunAtom)).toBeNull();
    });

    it('leaves a chat the user has moved on from alone', async () => {
        const { callbacks, run } = await startRun();
        await store.set(closeWSConnectionAtom);
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        const before = store.get(threadAdmissionAtom);

        callbacks.onReattachFailed({ runId: run.id, reason: 'gave_up', evidence: DROP, gapMs: 120_000 });

        expect(store.get(threadAdmissionAtom)).toBe(before);
    });
});

describe("a message sent just before the window opens another chat", () => {
    /** The window opens another chat while the send reads admission: the chat's message box is cleared, then written in. */
    function openAnotherChatDuring(activity: "idle" | "active") {
        vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
            store.set(threadNavigationSeqAtom, (seq) => seq + 1);
            store.set(clearComposerAtom);
            store.set(currentMessageContentAtom, "next chat draft");
            return { runs: [], tail_run_id: null, activity: { state: activity, run_id: null } } as any;
        });
    }

    it("still goes out in the chat it was typed in, and leaves the other chat's message box alone", async () => {
        openAnotherChatDuring("idle");
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage");

        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(true);

        expect(connectMock).toHaveBeenCalledOnce();
        expect(connectMock.mock.calls[0][0]).toMatchObject({ thread_id: "t", user_prompt: { content: "my draft" } });
        expect(store.get(currentMessageContentAtom)).toBe("next chat draft");
        expect(keep).not.toHaveBeenCalled();
    });

    it("goes back to the chat it was typed in when it cannot go", async () => {
        openAnotherChatDuring("active");
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage").mockReturnValue(true);

        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);

        expect(connectMock).not.toHaveBeenCalled();
        expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "my draft" }), null, { silent: false });
        expect(store.get(currentMessageContentAtom)).toBe("next chat draft");
        expect(store.get(isWSChatPendingAtom)).toBe(false);
    });

    it("keeps a message the user stopped quietly for its chat, also once the window opened another chat", async () => {
        vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
            void store.set(closeWSConnectionAtom, null);
            store.set(threadNavigationSeqAtom, (seq) => seq + 1);
            store.set(clearComposerAtom);
            return { runs: [], tail_run_id: null, activity: { state: "idle", run_id: null } } as any;
        });
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage").mockReturnValue(true);
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
        expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "my draft" }), null, { silent: true });
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });

    it("hands the server's refusal of a message whose run it installed to the instance, which follows the send", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        const outcome = vi.fn();
        getRunSession().messageOutcome = outcome;
        vi.spyOn(getSessionPort(), "beginSend").mockReturnValue("send-1");
        try {
            await store.set(sendWSMessageAtom, "my draft");
            const run = store.get(activeRunAtom)!;
            expect(getRunSession().pendingMessage).toEqual({ token: "send-1", runId: run.id });
            // Acknowledged first: the server checks the chat only after.
            callbacks.onRequestAck({ runId: run.id });
            callbacks.onError({ event: "error", type: "thread_busy", run_id: run.id, message: "Busy" });
            expect(outcome).toHaveBeenCalledExactlyOnceWith({ token: "send-1", runId: run.id }, "refused", "This chat is busy");
            expect(getRunSession().pendingMessage).toBeNull();
            expect(store.get(threadConflictAtom)).toBe("thread_busy");
        } finally {
            getRunSession().messageOutcome = null;
        }
    });

    it("gives a message back to its chat, with no card, when the chat's admission changed before it connected", async () => {
        const outcome = vi.fn();
        getRunSession().messageOutcome = outcome;
        vi.spyOn(getSessionPort(), "beginSend").mockReturnValue("send-1");
        // The chat's admission is read again elsewhere while the message is prepared.
        vi.mocked(getApplicationStateProvider).mockReturnValueOnce(() => new Promise((resolve) => setTimeout(() => {
            chatStore().set(threadAdmissionAtom, null);
            resolve({} as any);
        }, 0)) as any);
        try {
            await store.set(sendWSMessageAtom, "my draft");
            expect(connectMock).not.toHaveBeenCalled();
            expect(outcome).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ token: "send-1" }), "refused", "Refresh the chat before sending again");
            expect(store.get(activeRunAtom)).toBeNull();
            // Its Refresh reads the chat's admission again.
            expect(store.get(threadConflictAtom)).toBe("thread_admission_unavailable");
        } finally {
            getRunSession().messageOutcome = null;
        }
    });

    it("hands the server's refusal of a retried message to the instance too", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        const outcome = vi.fn();
        getRunSession().messageOutcome = outcome;
        try {
            await store.set(sendWSMessageAtom, "my draft");
            const run = store.get(activeRunAtom)!;
            // A retry's run, followed as the message it asks again.
            getRunSession().pendingMessage = { token: "send-2", runId: run.id };
            callbacks.onError({ event: "error", type: "thread_tail_mismatch", run_id: run.id, message: "Changed" });
            expect(outcome).toHaveBeenCalledExactlyOnceWith({ token: "send-2", runId: run.id }, "refused", "This chat changed elsewhere");
        } finally {
            getRunSession().messageOutcome = null;
        }
    });

    it("names what the server lacks when it cannot admit messages safely", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        const outcome = vi.fn();
        getRunSession().messageOutcome = outcome;
        vi.spyOn(getSessionPort(), "beginSend").mockReturnValue("send-1");
        try {
            await store.set(sendWSMessageAtom, "my draft");
            callbacks.onError({ event: "error", type: "thread_admission_unavailable", message: "This server does not support safe concurrent chats. Update the server before continuing." });
            expect(outcome).toHaveBeenCalledExactlyOnceWith(expect.anything(), "refused", "This server does not support safe concurrent chats. Update the server before continuing");
        } finally {
            getRunSession().messageOutcome = null;
        }
    });

    it("does not block a chat the server never named when it could not admit its first message", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        chatStore().set(currentThreadIdAtom, null);
        await store.set(sendWSMessageAtom, "my draft");
        callbacks.onError({ event: "error", type: "thread_admission_unavailable", run_id: store.get(activeRunAtom)!.id, message: "Unavailable" });
        expect(store.get(threadConflictAtom)).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
    });

    it("leaves the chat's failed message on its card when the next message fails while it is prepared", async () => {
        const failed = { id: "failed", thread_id: "t", status: "error", model_messages: [], user_prompt: { content: "first" } } as any;
        chatStore().set(activeRunAtom, failed);
        vi.mocked(getApplicationStateProvider).mockReturnValueOnce(() => Promise.reject(new Error("no state")) as any);
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(activeRunAtom)?.id).toBe("failed");
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
    });

    it("says nothing when the user stops a message while it is prepared, and leaves it in the message box", async () => {
        vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
            void store.set(closeWSConnectionAtom, null);
            return { runs: [], tail_run_id: null, activity: { state: "idle", run_id: null } } as any;
        });
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });

    it("tells the instance once the server admitted the message", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        const outcome = vi.fn();
        getRunSession().messageOutcome = outcome;
        vi.spyOn(getSessionPort(), "beginSend").mockReturnValue("send-1");
        try {
            await store.set(sendWSMessageAtom, "my draft");
            const run = store.get(activeRunAtom)!;
            callbacks.onRequestAck({ runId: run.id });
            expect(outcome).not.toHaveBeenCalled();
            callbacks.onThread("t");
            expect(outcome).toHaveBeenCalledExactlyOnceWith({ token: "send-1", runId: run.id }, "admitted", null);
            expect(getRunSession().pendingMessage).toBeNull();
        } finally {
            getRunSession().messageOutcome = null;
        }
    });

    it("does not send a message whose library scope changed while it was prepared, and says so", async () => {
        (Zotero as any).Beaver.libraryRevocations = 0;
        vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
            (Zotero as any).Beaver.libraryRevocations = 1;
            return { runs: [], tail_run_id: null, activity: { state: "idle", run_id: null } } as any;
        });
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        expect(store.get(popupMessagesAtom)[0]).toMatchObject({ title: "Message not sent" });
    });

    it("leaves what the user went on writing while the message was prepared in the message box", async () => {
        vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
            store.set(currentMessageContentAtom, "my draft, and more");
            return { runs: [], tail_run_id: null, activity: { state: "idle", run_id: null } } as any;
        });
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(true);
        expect(connectMock.mock.calls[0][0]).toMatchObject({ user_prompt: { content: "my draft" } });
        expect(store.get(currentMessageContentAtom)).toBe("my draft, and more");
    });

    it("sends one message for a double click, and keeps nothing for the second", async () => {
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage");
        const first = store.set(sendWSMessageAtom, "my draft");
        const second = store.set(sendWSMessageAtom, "my draft");
        expect(await second).toBe(false);
        expect(await first).toBe(true);
        expect(connectMock).toHaveBeenCalledOnce();
        expect(keep).not.toHaveBeenCalled();
    });

    /** The window opens another chat: its navigation moves on, empties the message box, and settles. */
    function leaveChat() {
        store.set(threadNavigationSeqAtom, (seq) => seq + 1);
        store.set(currentMessageContentAtom, "");
        store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
    }

    it("keeps a message refused while its chat was shown for that chat once the window opens another", async () => {
        presence.claim("b", "t", getCredentialGeneration());
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage").mockReturnValue(true);
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
        expect(keep).not.toHaveBeenCalled();
        leaveChat();
        expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "my draft" }), null, { silent: true });
        // Only once.
        leaveChat();
        expect(keep).toHaveBeenCalledOnce();
    });

    it("keeps one refused message once, and none left from another account", async () => {
        presence.claim("b", "t", getCredentialGeneration());
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage").mockReturnValue(true);
        await store.set(sendWSMessageAtom, "my draft");
        await store.set(sendWSMessageAtom, "my draft");
        leaveChat();
        expect(keep).toHaveBeenCalledOnce();

        keep.mockClear();
        let generation = 0;
        setCredentialAdapter({ auth: {} as any, getGeneration: () => generation });
        try {
            await store.set(sendWSMessageAtom, "my draft");
            // Another account signs in; its navigation keeps nothing of the old one.
            generation = 1;
            leaveChat();
            expect(keep).not.toHaveBeenCalled();
        } finally {
            setCredentialAdapter(undefined);
        }
    });

    it("keeps nothing of a refused message once it is sent after all", async () => {
        const owner = presence.claim("b", "t", getCredentialGeneration())!;
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage").mockReturnValue(true);
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
        presence.release(owner);
        chatStore().set(viewedHistoryRevisionAtom, presence.getSnapshot().history["t"] ?? 0);
        // Sent again, and the window opens another chat before the box is cleared.
        const sending = store.set(sendWSMessageAtom, "my draft");
        store.set(threadNavigationSeqAtom, (seq) => seq + 1);
        expect(await sending).toBe(true);
        expect(keep).not.toHaveBeenCalled();
    });

    it("leaves a refused message the user edited since to the message box", async () => {
        presence.claim("b", "t", getCredentialGeneration());
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage").mockReturnValue(true);
        await store.set(sendWSMessageAtom, "my draft");
        store.set(currentMessageContentAtom, "my draft, edited");
        store.set(threadNavigationSeqAtom, (seq) => seq + 1);
        expect(keep).not.toHaveBeenCalled();
    });

    it("puts a refused message that was not the message box's own (a suggestion) in the empty box", async () => {
        store.set(currentMessageContentAtom, "");
        presence.claim("b", "t", getCredentialGeneration());
        expect(await store.set(sendWSMessageAtom, "Summarize this")).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe("Summarize this");
    });
});
