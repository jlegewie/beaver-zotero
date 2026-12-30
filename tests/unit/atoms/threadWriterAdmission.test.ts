import { LOCAL_WINDOW_ID, localRuns, chatStore, shownSession } from '../../helpers/localRunSession';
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
    getPromptContextProvider: vi.fn(() => async () => ({})),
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
import { getPromptContextProvider } from '../../../react/atoms/applicationState';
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
import { projectsAtom, projectsFailedAtom } from "../../../react/atoms/threadList";
import { sessionAtom } from "../../../react/atoms/auth";

import { ThreadPresence } from "../../../src/services/threads/threadPresence";
import { initializeWindowRuntime } from "../../../react/runtime/windowRuntime";
import { acquireWriter, releaseWriter } from "../../../src/services/agentRuns/threadWriter";
import { getCredentialGeneration, setCredentialAdapter } from "@beaver/agent-core/transport/credentials";
import {
    currentThreadIdAtom,
    threadRunsAtom,
} from "@beaver/agent-core/run-state/atoms";
import {
    draftProjectIdAtom,
    currentMessageContentAtom,
    currentMessagePillsAtom,
    currentMessageItemsAtom,
    currentMessageCollectionsAtom,
    currentMessageExternalFilesAtom,
    clearComposerAtom,
} from "../../../react/atoms/messageComposition";
import { threadPresenceAtom, threadHistoryStaleAtom, threadReadOnlyAtom } from "../../../react/runtime/threadProjection";
import { viewedHistoryRevisionAtom } from "../../../src/services/agentRuns/threadAdmission";
import {
    closeWSConnectionForShutdownAtom,
    retryPendingRunIdAtom,
} from "../../../react/atoms/agentRunAtoms";
import { getSessionPort } from '../../../src/services/agentRuns/runSession';
import { shownSessionIdAtom } from '../../../react/atoms/runActivity';
import { threadNavigationSeqAtom, threadNavigationSettledAtom } from '../../../react/atoms/threadNavigation';
const runtime = { id: LOCAL_WINDOW_ID, status: "ready", hostWindow: { focus: vi.fn(), alert: vi.fn() } } as any;
initializeWindowRuntime(runtime);
let presence: ThreadPresence;
/** Lets the window take back what the instance gave back to the chat it shows (`messageNotSent`). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
beforeEach(() => {
    chatStore().set(threadAdmissionAtom, null);
    chatStore().set(threadConflictAtom, null);
    releaseWriter(shownSession());
    vi.clearAllMocks();
    vi.mocked(agentRunService.getThreadRuns).mockReset().mockResolvedValue({
        runs: [], tail_run_id: null, activity: { state: "idle", run_id: null },
    });
    shownSession().clientShutDown = false;
    presence = new ThreadPresence();
    presence.reset(getCredentialGeneration());
    (Zotero as any).Beaver = {
        presence,
        threads: { invalidateViews: vi.fn(), patchThread: vi.fn(), rememberNewChat: vi.fn(), setAwaitingInput: vi.fn(), touchThread: vi.fn() },
        agentRuns: localRuns,
    };
    presence.subscribe(snapshot => store.set(threadPresenceAtom, snapshot));
    // The window shows its chat, with no navigation under way.
    store.set(shownSessionIdAtom, getSessionPort().sessionId);
    store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
    store.set(popupMessagesAtom, []);
    chatStore().set(currentThreadIdAtom, "t");
    chatStore().set(viewedHistoryRevisionAtom, 0);
    chatStore().set(activeRunAtom, null);
    chatStore().set(threadRunsAtom, []);
    chatStore().set(isWSChatPendingAtom, false);
    chatStore().set(wsErrorAtom, null);
    store.set(sessionAtom, { user: { id: "user-1" } } as any);
    store.set(draftProjectIdAtom, null);
    store.set(projectsFailedAtom, false);
    store.set(projectsAtom, ["research", "deleted"].map(id => ({
        id, data: { version: 1, name: id, description: null, attachments: [] }, created_at: "", updated_at: "",
    })));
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
    it.each(["message", "retry", "edit", "continue", "answer", "automatic"] as const)(
        "allows a fresh sign-in check before admission only for user commands (%s)",
        async purpose => {
            const { withThreadWriter } = await import("../../../src/services/agentRuns/runEngine");
            const refresh = await import("@beaver/agent-core/transport/tokenRefreshFetch");
            const allow = vi.spyOn(refresh, "allowStalledRefreshRetry");
            onTestFinished(() => { allow.mockRestore(); });
            const auth = {};
            (Zotero as any).Beaver.account = { auth, getGeneration: getCredentialGeneration };
            await withThreadWriter(shownSession(), async () => {}, purpose);
            expect(agentRunService.getThreadRuns).toHaveBeenCalledOnce();
            if (purpose === "automatic") expect(allow).not.toHaveBeenCalled();
            else {
                expect(allow).toHaveBeenCalledWith(auth);
                expect(allow).toHaveBeenCalledBefore(vi.mocked(agentRunService.getThreadRuns));
            }
        },
    );

    it("sends the project only on the first request and resumes with the persisted server tail", async () => {
        store.set(draftProjectIdAtom, "research");
        chatStore().set(currentThreadIdAtom, null);
        store.set(selectedModelAtom, { name: "test-model", provider: "test" } as any);
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, "hello");
        expect(connectMock.mock.calls[0][0].project_id).toBe("research");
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
        expect(connectMock.mock.calls[1][0]).not.toHaveProperty("project_id");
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
    it.each(["saved", "never saved"])("sends after a run stopped before the server named its thread, %s there", async (outcome) => {
        chatStore().set(threadAdmissionAtom, { threadId: "t", tailRunId: "saved", activity: { state: "idle", run_id: null } });
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValue({
            runs: [], tail_run_id: "saved", activity: { state: "idle", run_id: null },
        });
        connectMock.mockImplementation(async () => {});
        await store.set(sendWSMessageAtom, "hello");
        const stopped = store.get(activeRunAtom)!;

        // Stopped before `thread`: the server may still save the stopped run
        // as the thread's latest, or never have received it.
        await store.set(closeWSConnectionAtom);
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValue({
            runs: [],
            tail_run_id: outcome === "saved" ? stopped.id : "saved",
            activity: { state: "idle", run_id: null },
        });

        await store.set(sendWSMessageAtom, "next");

        expect(store.get(threadConflictAtom)).toBeNull();
        expect(connectMock).toHaveBeenCalledTimes(2);
        expect(connectMock.mock.calls[1][0].expected_tail_run_id).toBe(outcome === "saved" ? stopped.id : "saved");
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
        // A searchable library: the send keeps the item, and so does what goes back.
        const { isProfileLoadedAtom, localZoteroLibrariesAtom } = await import("../../../react/atoms/profile");
        const before = { loaded: store.get(isProfileLoadedAtom), libraries: store.get(localZoteroLibrariesAtom) };
        store.set(isProfileLoadedAtom, true);
        store.set(localZoteroLibrariesAtom, [{ library_id: 1 }] as any);
        onTestFinished(() => { store.set(localZoteroLibrariesAtom, before.libraries); store.set(isProfileLoadedAtom, before.loaded); });
        store.set(currentMessageItemsAtom, [attachment]);
        const unseen = { runs: [], agent_actions: [], tail_run_id: "unseen-successor", activity: { state: "idle" as const, run_id: null } };
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValueOnce(unseen).mockResolvedValueOnce(unseen);

        expect(store.get(threadAdmissionAtom)).toBe(admission);
        expect(store.get(threadRunsAtom)).toBe(displayed);

        await store.set(sendWSMessageAtom, "hello", { fromComposer: true });
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(threadConflictAtom)).toBe("thread_tail_mismatch");
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(currentMessageItemsAtom)).toEqual([attachment]);
        expect(store.get(threadRunsAtom)).toBe(displayed);
    });
    it("refuses a competing send before preparation and preserves the draft", async () => {
        const owner = presence.claim("b", "t", getCredentialGeneration())!;
        await store.set(sendWSMessageAtom, "hello", { fromComposer: true });
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(presence.owns(owner)).toBe(true);
    });
    it("shows busy rather than stale-history feedback while another writer owns an invalidated chat", async () => {
        presence.claim("b", "t", getCredentialGeneration());
        presence.invalidate("t");
        await store.set(sendWSMessageAtom, "hello", { fromComposer: true });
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
        await store.set(sendWSMessageAtom, "hello", { fromComposer: true });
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
        expect(await reconcileThread(shownSession(), chatStore().get, chatStore().set, () => true)).toBe(true);

        expect(store.get(activeRunAtom)).toBeNull();
        expect(store.get(threadRunsAtom)).toEqual([completed]);
        expect(store.get(threadReadOnlyAtom)).toBe(false);
    });

    it('keeps the error card and Retry when the server never saved the run', async () => {
        const { callbacks, run } = await startRun();
        callbacks.onReattachFailed({ runId: run.id, reason: 'not_found', evidence: DROP, gapMs: 400 });

        saved([]);
        expect(await reconcileThread(shownSession(), chatStore().get, chatStore().set, () => true)).toBe(true);

        expect(store.get(activeRunAtom)).toMatchObject({ id: run.id, status: 'error', error: { type: 'connection_error' } });
        expect(store.get(threadReadOnlyAtom)).toBe(false);
    });

    it('does not keep a local failure that is not a lost connection', async () => {
        chatStore().set(activeRunAtom, {
            id: 'refused', thread_id: 't', status: 'error', model_messages: [],
            error: { type: 'thread_busy', message: 'Busy', is_retryable: false },
        } as any);
        saved([]);
        expect(await reconcileThread(shownSession(), chatStore().get, chatStore().set, () => true)).toBe(true);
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
        expect(await reconcileThread(shownSession(), chatStore().get, chatStore().set, () => true)).toBe(true);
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
        expect(await reconcileThread(shownSession(), chatStore().get, chatStore().set, () => true)).toBe(true);
        expect(store.get(threadRunsAtom).map((kept) => [kept.id, kept.status])).toEqual([
            ['earlier', 'completed'],
            [run.id, 'canceled'],
        ]);

        // Kept through that reconcile only: the next one shows the server's history.
        expect(await reconcileThread(shownSession(), chatStore().get, chatStore().set, () => true)).toBe(true);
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
        expect(await reconcileThread(shownSession(), chatStore().get, chatStore().set, () => true)).toBe(true);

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

        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);

        expect(connectMock).not.toHaveBeenCalled();
        expect(localRuns.listUnsentMessages()).toEqual([{ threadId: "t", windowId: LOCAL_WINDOW_ID, content: "my draft", items: 0 }]);
        expect(store.get(currentMessageContentAtom)).toBe("next chat draft");
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        // The window that sent it says where it is.
        await settle();
        expect(store.get(popupMessagesAtom).map((popup) => popup.title)).toContain("Message not sent");
    });

    it("keeps a message the user stopped quietly for its chat, also once the window opened another chat", async () => {
        vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
            void store.set(closeWSConnectionAtom, null);
            store.set(threadNavigationSeqAtom, (seq) => seq + 1);
            store.set(clearComposerAtom);
            return { runs: [], tail_run_id: null, activity: { state: "idle", run_id: null } } as any;
        });
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
        expect(localRuns.listUnsentMessages()).toEqual([{ threadId: "t", windowId: LOCAL_WINDOW_ID, content: "my draft", items: 0 }]);
        await settle();
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });

    it("hands the server's refusal of a message whose run it installed to the instance, which gives it back to its chat", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        const messages = shownSession().hooks!.messages;
        const refused = vi.spyOn(messages, "refusedByServer");
        await store.set(sendWSMessageAtom, "my draft");
        const run = store.get(activeRunAtom)!;
        expect(messages.pendingRunId()).toBe(run.id);
        expect(store.get(currentMessageContentAtom)).toBe("");
        // Acknowledged first: the server checks the chat only after.
        callbacks.onRequestAck({ runId: run.id });
        callbacks.onError({ event: "error", type: "thread_busy", run_id: run.id, message: "Busy" });
        expect(refused).toHaveBeenCalledExactlyOnceWith("This chat is busy");
        expect(messages.pendingRunId()).toBeNull();
        expect(store.get(threadConflictAtom)).toBe("thread_busy");
        // No card: the message is back in the box, with why.
        expect(store.get(activeRunAtom)).toBeNull();
        await settle();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(popupMessagesAtom)[0]).toMatchObject({ title: "Message not sent", text: "This chat is busy. Your draft has been restored." });
    });

    it("gives a message back to its chat, with no card, when the chat's admission changed before it connected", async () => {
        const refused = vi.spyOn(shownSession().hooks!.messages, "refusedByServer");
        // The chat's admission is read again elsewhere while the message is prepared.
        vi.mocked(getPromptContextProvider).mockReturnValueOnce(() => new Promise((resolve) => setTimeout(() => {
            chatStore().set(threadAdmissionAtom, null);
            resolve({} as any);
        }, 0)) as any);
        await store.set(sendWSMessageAtom, "my draft");
        expect(connectMock).not.toHaveBeenCalled();
        expect(refused).toHaveBeenCalledExactlyOnceWith("Refresh the chat before sending again");
        expect(store.get(activeRunAtom)).toBeNull();
        // Its Refresh reads the chat's admission again.
        expect(store.get(threadConflictAtom)).toBe("thread_admission_unavailable");
        await settle();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
    });

    it("hands the server's refusal of a retried message to the instance too", async () => {
        const { createWSCallbacks } = await import("../../../src/services/agentRuns/runEngine");
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        const messages = shownSession().hooks!.messages;
        const refused = vi.spyOn(messages, "refusedByServer");
        await store.set(sendWSMessageAtom, "my draft");
        const run = store.get(activeRunAtom)!;
        // Its run fails before the server admitted it: the message is on its card.
        callbacks.onError({ event: "error", type: "server_error", run_id: run.id, message: "Failed" });
        await settle();
        expect(localRuns.listMessagesOnCards()).toEqual([expect.objectContaining({ runId: run.id, content: "my draft" })]);
        // A retry asks it again, and the server refuses the retry's run.
        shownSession().hooks!.messageRetried(run.id, "run-2", null, null, null);
        chatStore().set(activeRunAtom, { ...run, id: "run-2", status: "in_progress" });
        expect(messages.pendingRunId()).toBe("run-2");
        // The retry holds the chat while its run goes.
        acquireWriter(shownSession(), "t", getCredentialGeneration());
        createWSCallbacks(chatStore().set, shownSession()).onError({ event: "error", type: "thread_tail_mismatch", run_id: "run-2", message: "Changed" });
        expect(refused).toHaveBeenCalledExactlyOnceWith("This chat was updated elsewhere");
        expect(messages.pendingRunId()).toBeNull();
    });

    it("names what the server lacks when it cannot admit messages safely", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        const refused = vi.spyOn(shownSession().hooks!.messages, "refusedByServer");
        await store.set(sendWSMessageAtom, "my draft");
        callbacks.onError({ event: "error", type: "thread_admission_unavailable", message: "This server does not support safe concurrent chats. Update the server before continuing." });
        expect(refused).toHaveBeenCalledExactlyOnceWith("This server does not support safe concurrent chats. Update the server before continuing");
    });

    it.each(["cold", "cached"])("keeps a %s draft out of a backend that cannot confirm the project", async state => {
        chatStore().set(currentThreadIdAtom, null);
        const id = state === "cached" ? "research" : "unavailable";
        store.set(projectsFailedAtom, state === "cached");
        store.set(draftProjectIdAtom, id);
        await store.set(sendWSMessageAtom, "my draft");
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(draftProjectIdAtom)).toBe(id);
        expect(store.get(popupMessagesAtom)).toContainEqual(expect.objectContaining({ title: "Project unavailable" }));
    });

    it.each(["project_not_found", "project_unavailable"])("returns the draft to the project picker on %s", async type => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        chatStore().set(currentThreadIdAtom, null);
        store.set(draftProjectIdAtom, "deleted");
        await store.set(sendWSMessageAtom, "my draft");
        expect(store.get(draftProjectIdAtom)).toBeNull();
        callbacks.onError({ event: "error", type, run_id: store.get(activeRunAtom)!.id, message: "Gone" });
        await settle();
        expect(store.get(threadConflictAtom)).toBeNull();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(draftProjectIdAtom)).toBe("deleted");
    });

    it("does not block a chat the server never named when it could not admit its first message", async () => {
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        chatStore().set(currentThreadIdAtom, null);
        await store.set(sendWSMessageAtom, "my draft");
        callbacks.onError({ event: "error", type: "thread_admission_unavailable", run_id: store.get(activeRunAtom)!.id, message: "Unavailable" });
        expect(store.get(threadConflictAtom)).toBeNull();
        await settle();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
    });

    it("leaves the chat's failed message on its card when the next message fails while it is prepared", async () => {
        const failed = { id: "failed", thread_id: "t", status: "error", model_messages: [], user_prompt: { content: "first" } } as any;
        chatStore().set(activeRunAtom, failed);
        vi.mocked(getPromptContextProvider).mockReturnValueOnce(() => Promise.reject(new Error("no state")) as any);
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
        const messages = shownSession().hooks!.messages;
        const admitted = vi.spyOn(messages, "admitted");
        await store.set(sendWSMessageAtom, "my draft");
        const run = store.get(activeRunAtom)!;
        callbacks.onRequestAck({ runId: run.id });
        expect(admitted).not.toHaveBeenCalled();
        expect(messages.pendingRunId()).toBe(run.id);
        callbacks.onThread("t");
        expect(admitted).toHaveBeenCalledExactlyOnceWith(run.id);
        expect(messages.pendingRunId()).toBeNull();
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

    describe("while the chat is checked before the message goes", () => {
        /** The admission read waits for the test; what `during` does happens while it waits. */
        function checkedSlowly(during: () => void, activity: "idle" | "active" = "idle") {
            vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
                during();
                return { runs: [], tail_run_id: null, activity: { state: activity, run_id: null } } as any;
            });
        }

        it("takes the message out of the message box at once and shows it on its way, with Stop", async () => {
            const { sendingInShownChatAtom } = await import("../../../react/atoms/agentRunAtoms");
            store.set(currentMessageContentAtom, "my draft");
            let during: { box: string; sending: boolean } | null = null;
            checkedSlowly(() => { during = { box: store.get(currentMessageContentAtom), sending: store.get(sendingInShownChatAtom) }; });
            expect(await store.set(sendWSMessageAtom, "my draft")).toBe(true);
            expect(during).toEqual({ box: "", sending: true });
            expect(store.get(sendingInShownChatAtom)).toBe(false);
        });

        it("leaves what the user typed meanwhile alone in the message box once the message went", async () => {
            store.set(currentMessageContentAtom, "my draft");
            checkedSlowly(() => store.set(currentMessageContentAtom, "next question"));
            expect(await store.set(sendWSMessageAtom, "my draft")).toBe(true);
            expect(connectMock.mock.calls[0][0]).toMatchObject({ user_prompt: { content: "my draft" } });
            expect(store.get(currentMessageContentAtom)).toBe("next question");
        });

        it("puts a refused message back after what the user typed meanwhile, keeping both, and says so", async () => {
            store.set(currentMessageContentAtom, "my draft");
            // Another client's turn is running: the chat refuses the message.
            checkedSlowly(() => store.set(currentMessageContentAtom, "next question"), "active");
            expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
            expect(connectMock).not.toHaveBeenCalled();
            expect(store.get(currentMessageContentAtom)).toBe("next question\n\nmy draft");
            expect(store.get(popupMessagesAtom).map((popup) => popup.title)).toContain("Message not sent");
        });

        it("puts a message the user stopped back in an empty message box, quietly", async () => {
            store.set(currentMessageContentAtom, "my draft");
            checkedSlowly(() => { void store.set(closeWSConnectionAtom, null); });
            expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
            expect(store.get(currentMessageContentAtom)).toBe("my draft");
            expect(store.get(popupMessagesAtom)).toEqual([]);
        });

        it("puts a message the user stopped back after what they typed meanwhile, and says so", async () => {
            store.set(currentMessageContentAtom, "my draft");
            checkedSlowly(() => {
                store.set(currentMessageContentAtom, "next question");
                void store.set(closeWSConnectionAtom, null);
            });
            expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
            expect(connectMock).not.toHaveBeenCalled();
            expect(store.get(currentMessageContentAtom)).toBe("next question\n\nmy draft");
            expect(store.get(popupMessagesAtom)[0]).toMatchObject({ title: "Message not sent", text: "Your unsent message was added to your draft. Review it before sending." });
        });
    });

    it("keeps no item the send leaves out (outside the searchable libraries) in what goes back, wherever it goes back to", async () => {
        const { searchableLibraryIdsAtom } = await import("../../../react/atoms/profile");
        const excluded = { libraryID: 99, key: "EXCLUDED", isNote: () => false, isRegularItem: () => true, isAttachment: () => false } as any;
        expect(store.get(searchableLibraryIdsAtom)).not.toContain(99);
        store.set(currentMessageItemsAtom, [excluded]);
        store.set(currentMessageContentAtom, "my draft");
        const begin = vi.spyOn(getSessionPort(), "beginSend");
        // The chat refuses the message: it goes back to the message box.
        vi.mocked(agentRunService.getThreadRuns).mockResolvedValueOnce({ runs: [], tail_run_id: null, activity: { state: "active", run_id: null } } as any);
        expect(await store.set(sendWSMessageAtom, "my draft")).toBe(false);
        expect(begin).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "my draft", items: [] }));
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
    });

    it.each([
        ["before it claims its chat", "resolving"],
        ["while its chat is checked", "admission"],
    ])("sends nothing when its own Stop comes %s, though the chat's Stop is held for another window's Retry", async (_name, when) => {
        const { sendFromTicket, captureSend, stopMessageOnItsWayAtom } = await import("../../../react/atoms/agentRunAtoms");
        // The composer's Stop reaches the message; the chat's own Stop is held (no count).
        const stop = () => { store.set(stopMessageOnItsWayAtom); };
        if (when === "admission") {
            vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
                stop();
                return { runs: [], tail_run_id: null, activity: { state: "idle", run_id: null } } as any;
            });
        }
        store.set(currentMessageContentAtom, "my draft");
        const ticket = captureSend(store.get, "my draft");
        const sent = await sendFromTicket(store.get, store.set, ticket, async () => {
            if (when === "resolving") stop();
            await store.set(sendWSMessageAtom, "my draft", { ticket });
        });
        expect(sent).toBe(false);
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        expect(store.get(popupMessagesAtom)).toEqual([]);
    });

    it("says the message is back when it joined text typed meanwhile, also when its refusal said why", async () => {
        const { sendFromTicket, captureSend } = await import("../../../react/atoms/agentRunAtoms");
        const capacity = vi.spyOn(shownSession().hooks!, "capacityRefusal").mockReturnValue({ title: "Chat limit reached", text: "Another chat is responding." });
        onTestFinished(() => { capacity.mockRestore(); });
        store.set(currentMessageContentAtom, "my draft");
        const ticket = captureSend(store.get, "my draft");
        const sent = await sendFromTicket(store.get, store.set, ticket, async () => {
            // A slash action resolves first; the user types the next message meanwhile.
            store.set(currentMessageContentAtom, "next question");
            await store.set(sendWSMessageAtom, "my draft", { ticket });
        });
        expect(sent).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe("next question\n\nmy draft");
        expect(store.get(popupMessagesAtom).map((popup) => popup.title)).toEqual(expect.arrayContaining(["Chat limit reached", "Message not sent"]));
    });

    it("stops exactly the run of its message once installed, whatever run the Stop button showed", async () => {
        const { stopMessageOnItsWayAtom } = await import("../../../react/atoms/agentRunAtoms");
        let ready!: () => void;
        let wanted: boolean | undefined;
        connectMock.mockImplementationOnce(async (_request: any, callbacks: any) => {
            await new Promise<void>((resolve) => { ready = resolve; });
            wanted = callbacks.shouldSendRequest?.();
        });
        store.set(currentMessageContentAtom, "my draft");
        const sending = store.set(sendWSMessageAtom, "my draft", { fromComposer: true });
        await vi.waitFor(() => expect(ready).toBeDefined());
        const installed = store.get(activeRunAtom)!.id;
        expect(store.set(stopMessageOnItsWayAtom)).toBe(true);
        ready();
        await sending;
        expect(wanted).toBe(false);
        expect(store.get(threadRunsAtom).find((run) => run.id === installed)?.status).toBe("canceled");
        expect(store.get(isWSChatPendingAtom)).toBe(false);
    });

    describe("a message sent from elsewhere than the message box (a suggestion)", () => {
        it("leaves the box's own text alone when it goes", async () => {
            store.set(currentMessageContentAtom, "my draft");
            expect(await store.set(sendWSMessageAtom, "a suggestion")).toBe(true);
            expect(connectMock.mock.calls[0][0]).toMatchObject({ user_prompt: { content: "a suggestion" } });
            expect(store.get(currentMessageContentAtom)).toBe("my draft");
        });

        it("comes back after the box's own text when refused, and says so", async () => {
            presence.claim("b", "t", getCredentialGeneration());
            store.set(currentMessageContentAtom, "my draft");
            expect(await store.set(sendWSMessageAtom, "a suggestion")).toBe(false);
            expect(store.get(currentMessageContentAtom)).toBe("my draft\n\na suggestion");
            expect(store.get(popupMessagesAtom).map((popup) => popup.title)).toContain("Message not sent");
        });
    });

    it("sends nothing when the user stopped the message before it could claim its chat", async () => {
        const { sendFromTicket, captureSend } = await import("../../../react/atoms/agentRunAtoms");
        store.set(currentMessageContentAtom, "my draft");
        const ticket = captureSend(store.get, "my draft");
        const sent = await sendFromTicket(store.get, store.set, ticket, async () => {
            // A slash action resolves first; the user presses Stop meanwhile.
            await store.set(closeWSConnectionAtom, null);
            await store.set(sendWSMessageAtom, "my draft", { ticket });
        });
        expect(sent).toBe(false);
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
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

    it("restores the skill when a guided follow-up is refused", async () => {
        store.set(currentMessageContentAtom, "");
        presence.claim("b", "t", getCredentialGeneration());
        const message = "/find-papers More on this topic";
        expect(await store.set(sendWSMessageAtom, message, {
            fromComposer: false,
            actions: [{ command: "find-papers", action_id: "builtin-find-papers", target_type: "global", prompt: "Search" }],
            origin: { kind: "first_run_followup", card_kind: "literature_review", followup_id: "expand_review" },
        })).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe(message);
        expect(store.get(currentMessagePillsAtom)).toMatchObject([{ commandName: "find-papers", actionId: "builtin-find-papers" }]);
    });

    it("puts a refused message that was not the message box's own (a suggestion) in the empty box", async () => {
        store.set(currentMessageContentAtom, "");
        presence.claim("b", "t", getCredentialGeneration());
        expect(await store.set(sendWSMessageAtom, "Summarize this")).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe("Summarize this");
    });
});

describe("a message stopped at any step of its way out", () => {
    type Step = "resolving its actions" | "setting aside the parked resume" | "checking the chat" | "assembling the message";
    const STEPS: Step[] = ["resolving its actions", "setting aside the parked resume", "checking the chat", "assembling the message"];
    // The user's Stop, or its window closing, as the instance's record of the
    // send reports them. While the chat is checked it is the engine that asks
    // that record, which this realm-local session has none of: that step is
    // walked with the instance's registry in windowDetach.test.
    const CASES = STEPS.filter((step) => step !== "checking the chat")
        .flatMap((step) => [[step, "Stop"], [step, "window closing"]] as Array<[Step, string]>);

    it.each(CASES)("changes nothing of the chat after it while %s (%s), and the message comes back to its box", async (step, interruption) => {
        const { sendFromTicket, captureSend, stopMessageOnItsWayAtom, parkResumeForMessage } = await import("../../../react/atoms/agentRunAtoms");
        const { currentThreadNameAtom } = await import("@beaver/agent-core/run-state/atoms");
        const port = getSessionPort();
        const spies: Array<{ mockRestore(): void }> = [];
        onTestFinished(() => spies.forEach((spy) => spy.mockRestore()));
        const interrupt = () => {
            if (interruption === "Stop") store.set(stopMessageOnItsWayAtom);
            else spies.push(vi.spyOn(port, "sendGoesOn").mockReturnValue(false));
        };
        // A new chat while its message is assembled (whose draft name it would write); else the chat 't'.
        if (step === "assembling the message") chatStore().set(currentThreadIdAtom, null);
        // What the chat shows before: its admission, which a differing answer would turn into a conflict.
        const admissionBefore = { threadId: "t", tailRunId: "tail-seen", activity: { state: "idle", run_id: null } } as any;
        chatStore().set(threadAdmissionAtom, step === "assembling the message" ? null : admissionBefore);
        const nameBefore = store.get(currentThreadNameAtom);
        // The chat has a parked resume to set aside before a message goes.
        spies.push(vi.spyOn(port, "messageParksResume").mockReturnValue(true));
        const setOf = port.set.bind(port);
        const parked = vi.fn();
        spies.push(vi.spyOn(port, "set").mockImplementation((name: string, ...args: unknown[]) => {
            if (name !== "parkResumeForMessage") return setOf(name, ...args);
            parked();
            if (step === "setting aside the parked resume") interrupt();
            return Promise.resolve(true);
        }));
        const claims = vi.spyOn(port, "withThreadWriter");
        spies.push(claims);
        if (step === "checking the chat") {
            vi.mocked(agentRunService.getThreadRuns).mockImplementationOnce(async () => {
                interrupt();
                return { runs: [], tail_run_id: "tail-elsewhere", activity: { state: "idle", run_id: null } } as any;
            });
        }
        if (step === "assembling the message") {
            vi.mocked(getPromptContextProvider).mockReturnValueOnce(() => Promise.resolve().then(() => Promise.resolve()).then(() => { interrupt(); return {} as any; }));
        }
        const ticket = captureSend(store.get, "my draft", true);
        const sent = await sendFromTicket(store.get, store.set, ticket, async () => {
            await Promise.resolve();
            if (step === "resolving its actions") interrupt();
            if (!(await parkResumeForMessage(ticket))) return;
            await store.set(sendWSMessageAtom, "my draft", { ticket });
        });

        expect(sent).toBe(false);
        // Nothing after it ran.
        expect(parked).toHaveBeenCalledTimes(step === "resolving its actions" ? 0 : 1);
        expect(claims).toHaveBeenCalledTimes(step === "resolving its actions" || step === "setting aside the parked resume" ? 0 : 1);
        expect(store.get(activeRunAtom)).toBeNull();
        expect(connectMock).not.toHaveBeenCalled();
        // The chat is as it was: free, its admission and name unchanged, no conflict, no error.
        expect(port.hasWriter()).toBe(false);
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        expect(chatStore().get(threadConflictAtom)).toBeNull();
        expect(chatStore().get(threadAdmissionAtom)).toEqual(step === "assembling the message" ? null : admissionBefore);
        expect(store.get(currentThreadNameAtom)).toBe(nameBefore);
        expect(store.get(wsErrorAtom)).toBeNull();
        // Back in the box; a Stop says nothing, and nothing is said of the chat.
        expect(store.get(currentMessageContentAtom)).toBe("my draft");
        if (interruption === "Stop") expect(store.get(popupMessagesAtom)).toEqual([]);
        expect(store.get(popupMessagesAtom).map((popup) => popup.title)).not.toContain("Chat could not be checked");
    });
});

describe("whose a message is, decided once at the click", () => {
    const item = { id: 7, libraryID: 1, key: "BOXITEM1", isNote: () => false, isRegularItem: () => true, isAttachment: () => false } as any;
    type Box = "empty" | "whitespace only" | "a draft with a slash action" | "a draft with a staged reader selection";
    const BOXES: Box[] = ["empty", "whitespace only", "a draft with a slash action", "a draft with a staged reader selection"];

    const quote = {
        type: 'quote' as const, quote_id: crypto.randomUUID(), origin: 'manual' as const,
        source: { library_id: 1, library_ref: 'u', zotero_key: 'ABCDEFGH' },
        text: 'a passage', page: 3, content_kind: 'pdf' as const,
    };
    async function fillBox(box: Box) {
        const { currentMessagePillsAtom, currentMessageQuotesAtom, updateLiveQuoteAtom } = await import("../../../react/atoms/messageComposition");
        const { isProfileLoadedAtom, localZoteroLibrariesAtom } = await import("../../../react/atoms/profile");
        const before = { loaded: store.get(isProfileLoadedAtom), libraries: store.get(localZoteroLibrariesAtom) };
        store.set(isProfileLoadedAtom, true);
        store.set(localZoteroLibrariesAtom, [{ library_id: 1 }] as any);
        onTestFinished(() => {
            store.set(localZoteroLibrariesAtom, before.libraries);
            store.set(isProfileLoadedAtom, before.loaded);
            store.set(currentMessagePillsAtom, []);
            store.set(currentMessageQuotesAtom, []);
            store.set(updateLiveQuoteAtom, null);
        });
        store.set(currentMessageContentAtom, box === "empty" ? "" : box === "whitespace only" ? "   " : "my draft");
        store.set(currentMessagePillsAtom, box === "a draft with a slash action" ? [{ command: "summarize" } as any] : []);
        store.set(currentMessageItemsAtom, box === "a draft with a staged reader selection" ? [item] : []);
        store.set(currentMessageQuotesAtom, box === 'a draft with a staged reader selection' ? [quote] : []);
        return { currentMessagePillsAtom, currentMessageQuotesAtom, updateLiveQuoteAtom };
    }

    const sentRequest = () => connectMock.mock.calls.at(-1)![0];

    it("sends only the chosen PDF when a different document has selected text", async () => {
        const atoms = await fillBox("empty");
        const { currentReaderAttachmentAtom } = await import("../../../react/atoms/messageComposition");
        const items = Zotero.Items;
        (Zotero as any).Items = { ...items, loadDataTypes: vi.fn() };
        onTestFinished(() => { (Zotero as any).Items = items; });
        const pdf = { ...item, isRegularItem: () => false, isAttachment: () => true, attachmentContentType: "application/pdf" };
        const libraries = Zotero.Libraries;
        (Zotero as any).Libraries = { ...libraries, userLibraryID: 1 };
        onTestFinished(() => {
            (Zotero as any).Libraries = libraries;
            store.set(currentReaderAttachmentAtom, null);
        });
        Object.assign(Zotero.Beaver!, { libraryScopeInitialized: true, searchableLibraryIds: [1] });
        store.set(currentReaderAttachmentAtom, { ...pdf, id: 17, key: quote.source.zotero_key });
        store.set(atoms.updateLiveQuoteAtom, { ...quote, origin: "automatic" });
        store.set(currentMessageItemsAtom, [pdf]);
        expect(await store.set(sendWSMessageAtom, "/color-code", {
            origin: { kind: "where_to_start", action_id: "builtin-color-code" },
        })).toBe(true);
        expect(sentRequest().user_prompt.attachments).toMatchObject([{ type: "source", zotero_key: pdf.key }]);
    });

    it("does not attach an unrelated open PDF to a guided follow-up", async () => {
        await fillBox("a draft with a staged reader selection");
        const { currentReaderAttachmentAtom } = await import("../../../react/atoms/messageComposition");
        store.set(currentReaderAttachmentAtom, { id: 17, libraryID: 1, key: "OTHERPDF" } as Zotero.Item);
        onTestFinished(() => store.set(currentReaderAttachmentAtom, null));
        expect(await store.set(sendWSMessageAtom, "Identify gaps", {
            fromComposer: false,
            origin: { kind: "first_run_followup", card_kind: "literature_review", followup_id: "research_gaps" },
        })).toBe(true);
        expect(sentRequest().user_prompt.attachments).toBeUndefined();
        expect(store.get(currentMessageItemsAtom)).toEqual([item]);
    });

    describe.each([
        ["a suggestion", (text: string) => store.set(sendWSMessageAtom, text)],
        ["a development endpoint's message", async (text: string) => {
            const { sendComposedMessageAtom } = await import("../../../react/atoms/actions");
            return store.set(sendComposedMessageAtom, { baseText: text, pills: [] });
        }],
    ])("%s", (_sender, send) => {
        it.each(BOXES)("with a message box that is %s", async (box) => {
            const atoms = await fillBox(box);
            const ownsBox = box === "empty" || box === "whitespace only";
            expect(await send("a suggestion")).toBe(true);
            const request = sentRequest();
            expect(request.user_prompt.content).toBe("a suggestion");
            // It takes nothing of a box that holds the user's own text.
            expect(request.user_prompt.attachments).toBeUndefined();
            expect(request.user_prompt.application_state?.reader_state ?? null).toBeNull();
            if (ownsBox) {
                expect(store.get(currentMessageContentAtom)).toBe("");
            } else {
                expect(store.get(currentMessageContentAtom)).toBe("my draft");
                expect(store.get(atoms.currentMessagePillsAtom)).toHaveLength(box === "a draft with a slash action" ? 1 : 0);
                expect(store.get(currentMessageItemsAtom)).toEqual(box === "a draft with a staged reader selection" ? [item] : []);
                expect(store.get(atoms.currentMessageQuotesAtom)).toEqual(box === "a draft with a staged reader selection" ? [quote] : []);
            }
        });

        it.each(BOXES)("refused, with a message box that is %s: its own text comes back, after the user's", async (box) => {
            await fillBox(box);
            presence.claim("b", "t", getCredentialGeneration());
            expect(await send("a suggestion")).toBe(false);
            const ownsBox = box === "empty" || box === "whitespace only";
            expect(store.get(currentMessageContentAtom)).toBe(ownsBox ? "a suggestion" : "my draft\n\na suggestion");
        });
    });

    it("keeps following a message that went back to the box while a suggestion goes, so leaving the chat keeps it", async () => {
        const { followMessageBox } = await import("../../../react/atoms/unsentMessages");
        store.set(currentMessageContentAtom, "given back earlier");
        followMessageBox(getSessionPort(), getCredentialGeneration());
        const keep = vi.spyOn(getSessionPort(), "keepUnsentMessage").mockReturnValue(true);
        expect(await store.set(sendWSMessageAtom, "a suggestion")).toBe(true);
        expect(store.get(currentMessageContentAtom)).toBe("given back earlier");
        // The window opens another chat: the box lets the text go, and it is kept for this chat.
        store.set(threadNavigationSeqAtom, (seq) => seq + 1);
        store.set(currentMessageContentAtom, "");
        store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
        expect(keep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: "given back earlier" }), null, { silent: true });
    });

    it('sends distinct live and manual snapshots once without adding a source or legacy selection', async () => {
        const atoms = await fillBox('a draft with a staged reader selection');
        store.set(currentMessageItemsAtom, []);
        const libraries = Zotero.Libraries;
        (Zotero as any).Libraries = { ...libraries, userLibraryID: 1 };
        onTestFinished(() => { (Zotero as any).Libraries = libraries; });
        Object.assign(Zotero.Beaver!, { libraryScopeInitialized: true, searchableLibraryIds: [1] });
        const live = { ...quote, quote_id: crypto.randomUUID(), text: 'new text', origin: 'automatic' as const };
        store.set(atoms.updateLiveQuoteAtom, live);
        const sending = store.set(sendWSMessageAtom, 'my draft', { fromComposer: true });
        store.set(atoms.updateLiveQuoteAtom, null);
        expect(await sending).toBe(true);
        const prompt = sentRequest().user_prompt;
        expect(prompt.attachments).toEqual([quote, live]);
        expect(prompt.application_state?.reader_state?.text_selection).toBeUndefined();
        expect(store.get(atoms.currentMessageQuotesAtom)).toEqual([]);
    });

    it('leaves the draft untouched if multiple quotes together exceed the UTF-8 budget', async () => {
        const atoms = await fillBox('a draft with a staged reader selection');
        const live = { ...quote, quote_id: crypto.randomUUID(), text: 'é'.repeat(32000), origin: 'automatic' as const };
        store.set(atoms.updateLiveQuoteAtom, live);
        expect(await store.set(sendWSMessageAtom, 'my draft', { fromComposer: true })).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe('my draft');
        expect(store.get(atoms.currentMessageQuotesAtom)).toEqual([quote]);
        expect(store.get(popupMessagesAtom).at(-1)?.title).toBe('Quoted text exceeds 64,000 bytes');
        expect(connectMock).not.toHaveBeenCalled();
    });

    it('restores pinned and live passages together when a send is refused', async () => {
        const atoms = await fillBox('a draft with a staged reader selection');
        store.set(currentMessageItemsAtom, []);
        const live = { ...quote, quote_id: crypto.randomUUID(), page: 4, origin: 'automatic' as const };
        store.set(atoms.updateLiveQuoteAtom, live);
        presence.claim('b', 't', getCredentialGeneration());
        expect(await store.set(sendWSMessageAtom, 'my draft', { fromComposer: true })).toBe(false);
        expect(store.get(atoms.currentMessageQuotesAtom)).toEqual([quote, live]);
    });

});

describe('local chat drafts', () => {
    const open = (threadId: string) => store.set(loadThreadAtom, {
        threadId, user_id: 'user-1', threadName: 'Chat', threadIdentity: { zoteroUserId: null, zoteroLocalId: null },
    });

    beforeEach(async () => {
        const { ChatDraftStore } = await import('../../../src/services/threads/chatDrafts');
        const { MockDBConnection } = await import('../../mocks/mockDBConnection');
        const db = new MockDBConnection();
        const drafts = new ChatDraftStore((sql, args, options) => db.queryAsync(sql, [...(args ?? [])], options));
        await drafts.init();
        (Zotero as any).Beaver.db = { chatDrafts: drafts };
        const { storedChatDraftsAtom } = await import('../../../react/atoms/threadList');
        const { stopFollowingMessageBox } = await import('../../../react/atoms/unsentMessages');
        stopFollowingMessageBox();
        (Zotero as any).Beaver.runtime = { publish: () => store.set(storedChatDraftsAtom, drafts.list('user-1')) };
        store.set(storedChatDraftsAtom, []);
        store.set(clearComposerAtom);
        loadThreadRunsMock.mockResolvedValue({
            runs: [], citations: [], agentActions: [], tailRunId: null, activity: { state: 'idle', run_id: null },
        });
        onTestFinished(async () => { await drafts.flush(); await db.closeDatabase(); });
    });

    it('introduces drafts once across replies and first messages, only after a successful save', async () => {
        const prefs = new Map();
        vi.mocked(Zotero.Prefs.get).mockImplementation(key => prefs.get(key));
        vi.mocked(Zotero.Prefs.set).mockImplementation((key, value) => { prefs.set(key, value); });
        onTestFinished(() => {
            vi.mocked(Zotero.Prefs.get).mockReset();
            vi.mocked(Zotero.Prefs.set).mockReset();
        });
        const leave = async (content: string) => {
            store.set(currentMessageContentAtom, content);
            await store.set(newThreadAtom, { skipAutoPopulate: true });
            await Zotero.Beaver.db.chatDrafts.flush();
            return store.get(popupMessagesAtom).map(message => message.id);
        };
        vi.spyOn(Zotero.Beaver.db.chatDrafts, 'query' as any).mockRejectedValueOnce(new Error('disk full'));
        expect(await leave('Reply')).toEqual([]);
        expect(store.get(currentMessageContentAtom)).toBe('Reply');
        expect(store.get(currentThreadIdAtom)).toBe('t');
        expect(await leave('First message')).toEqual(['feature-tip:chat-drafts']);
        store.set(popupMessagesAtom, []);
        await open('t');
        expect(await leave('Another reply')).toEqual([]);
    });

    it.each(['attachment', 'insertion'])('keeps the composer in place during a pending %s', async kind => {
        const { pendingAttachmentTokensAtom, pendingPillInsertsAtom, composerResetTokenAtom } =
            await import('../../../react/atoms/messageComposition');
        const token = store.get(composerResetTokenAtom);
        const nav = store.get(threadNavigationSeqAtom);
        const win = { alert: vi.fn(), focus: vi.fn() } as unknown as Window;
        const drafts = Zotero.Beaver.db.chatDrafts;
        const first = await drafts.save('user-1', null, { content: 'First' } as any);
        store.set(currentMessageContentAtom, 'Still typing');
        if (kind === 'attachment') store.set(pendingAttachmentTokensAtom, [token]);
        else store.set(pendingPillInsertsAtom, [{ descriptor: { actionId: 'outline' } } as any]);
        try {
            expect(await open('other')).toBe(false);
            expect(runtime.hostWindow.alert).toHaveBeenCalledOnce();
            expect(await store.set(newThreadAtom, { window: win })).toBeUndefined();
            expect(await store.set(newThreadAtom, { window: win, resumeDraft: first })).toBeUndefined();
            expect(win.alert).toHaveBeenCalledTimes(2);
            expect(store.get(threadNavigationSeqAtom)).toBe(nav);
            expect(store.get(currentThreadIdAtom)).toBe('t');
            expect(store.get(currentMessageContentAtom)).toBe('Still typing');
            expect(drafts.list('user-1')).toEqual([first]);
            store.set(pendingPillInsertsAtom, []);
            store.set(pendingAttachmentTokensAtom, [token - 1]);
            expect(await open('other')).toBe(true);
            expect(await open('t')).toBe(true);
            expect(store.get(currentMessageContentAtom)).toBe('Still typing');
        } finally {
            store.set(pendingAttachmentTokensAtom, []);
            store.set(pendingPillInsertsAtom, []);
        }
    });

    it('lets the current chat finish loading when an attachment interrupts New chat', async () => {
        const { pendingAttachmentTokensAtom, composerResetTokenAtom } = await import('../../../react/atoms/messageComposition');
        loadThreadRunsMock.mockImplementationOnce(async () => {
            const navigation = store.set(newThreadAtom, { skipAutoPopulate: true });
            store.set(pendingAttachmentTokensAtom, [store.get(composerResetTokenAtom)]);
            expect(await navigation).toBeUndefined();
            expect(store.get((await import('../../../react/atoms/threads')).isLoadingThreadAtom)).toBe(true);
            return { runs: [], citations: [], agentActions: [], tailRunId: null, activity: { state: 'idle', run_id: null } };
        });
        try {
            expect(await open('other')).toBe(true);
            expect(store.get(currentThreadIdAtom)).toBe('other');
            expect(runtime.hostWindow.alert).toHaveBeenCalledOnce();
            expect(store.get(threadNavigationSettledAtom)).toBe(store.get(threadNavigationSeqAtom));
        } finally {
            store.set(pendingAttachmentTokensAtom, []);
        }
    });

    it('parks a reply only on a successful switch, then restores it once with its pills', async () => {
        const { currentMessagePillsAtom } = await import('../../../react/atoms/messageComposition');
        const pills = [{ commandName: 'outline', actionId: 'a' }];
        store.set(currentMessageContentAtom, '/outline First\nSecond');
        store.set(currentMessagePillsAtom, pills);
        loadThreadRunsMock.mockRejectedValueOnce(new Error('offline'));
        expect(await open('other')).toBe(false);
        expect(Zotero.Beaver.db.chatDrafts.list('user-1')).toHaveLength(0);
        expect(store.get(currentMessageContentAtom)).toBe('/outline First\nSecond');
        expect(await open('other')).toBe(true);
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(Zotero.Beaver.db.chatDrafts.list('user-1').map(d => d.threadId)).toEqual(['t']);
        expect(await open('t')).toBe(true);
        expect(store.get(currentMessageContentAtom)).toBe('/outline First\nSecond');
        expect(store.get(currentMessagePillsAtom)).toEqual(pills);
        expect(Zotero.Beaver.db.chatDrafts.list('user-1')).toHaveLength(0);
        store.set(clearComposerAtom);
        await open('other');
        await open('t');
        expect(store.get(currentMessageContentAtom)).toBe('');
    });

    it('saves only attached quotes, even without text, and leaves live highlights in the reader', async () => {
        const { isProfileLoadedAtom, localZoteroLibrariesAtom } = await import('../../../react/atoms/profile');
        const { currentMessageQuotesAtom, readerTextSelectionAtom } = await import('../../../react/atoms/messageComposition');
        const before = { loaded: store.get(isProfileLoadedAtom), libraries: store.get(localZoteroLibrariesAtom) };
        const quote = {
            type: 'quote' as const, quote_id: 'q', origin: 'manual' as const, content_kind: 'pdf' as const,
            text: 'Explicitly attached', page: 2, source: { library_ref: 'u', library_id: 1, zotero_key: 'SOURCE01' },
        };
        const libraries = Zotero.Libraries;
        (Zotero as any).Libraries = { ...libraries, userLibraryID: 1 };
        onTestFinished(() => { (Zotero as any).Libraries = libraries; });
        const live = { ...quote, origin: 'automatic' as const, quote_id: 'live', text: 'Temporary selection' };
        store.set(isProfileLoadedAtom, true);
        store.set(localZoteroLibrariesAtom, [{ library_id: 1 }] as any);
        onTestFinished(() => {
            store.set(isProfileLoadedAtom, before.loaded);
            store.set(localZoteroLibrariesAtom, before.libraries);
            store.set(currentMessageQuotesAtom, []);
            store.set(readerTextSelectionAtom, null);
        });
        store.set(readerTextSelectionAtom, live);
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        const drafts = Zotero.Beaver.db.chatDrafts;
        expect(drafts.list('user-1')).toHaveLength(0);
        store.set(currentMessageQuotesAtom, [quote]);
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        const [record] = drafts.list('user-1');
        const saved = await drafts.read(record);
        expect(saved?.quotes).toEqual([quote]);
        expect(JSON.stringify(saved)).not.toContain(live.text);
        await store.set(newThreadAtom, { resumeDraft: record });
        expect(store.get(currentMessageQuotesAtom)).toEqual([quote]);
        expect(store.get(readerTextSelectionAtom)).toEqual(live);
        await open('other');
        store.set(localZoteroLibrariesAtom, []);
        await store.set(newThreadAtom, { resumeDraft: drafts.list('user-1')[0] });
        expect(store.get(currentMessageQuotesAtom)).toEqual([]);
        expect(store.get(popupMessagesAtom).some(p => p.id === 'draft-sources')).toBe(true);
    });

    it('keeps the active reply in the box only when another window claims the target during save', async () => {
        const drafts = Zotero.Beaver.db.chatDrafts;
        const { toUnsentDraft } = await import('../../../react/atoms/unsentMessages');
        const { composerDraftAtom } = await import('../../../react/atoms/messageComposition');
        const first = (await drafts.save('user-1', null, { ...toUnsentDraft(store.get(composerDraftAtom)), content: 'First' }))!;
        store.set(currentMessageContentAtom, 'Here');
        const save = drafts.save.bind(drafts);
        vi.spyOn(drafts, 'save').mockImplementationOnce(async (...args) => {
            const result = await save(...args);
            expect(drafts.take(first)).toBe(true);
            return result;
        });
        expect(await store.set(newThreadAtom, { resumeDraft: first })).toBeUndefined();
        await drafts.flush();
        expect(store.get(currentThreadIdAtom)).toBe('t');
        expect(store.get(currentMessageContentAtom)).toBe('Here');
        expect(drafts.list('user-1')).toEqual([]);
    });

    it.each(['saved reply', 'disk full'])('offers a safe way out after a conflict or failure: %s', async problem => {
        const drafts = Zotero.Beaver.db.chatDrafts;
        const prompt = Zotero.Prompt;
        const confirm = vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(0);
        (Zotero as any).Prompt = { confirm };
        onTestFinished(() => { (Zotero as any).Prompt = prompt; });
        if (problem === 'saved reply') {
            await drafts.save('user-1', 't', { content: 'Existing' } as any);
        } else vi.spyOn(drafts, 'save').mockResolvedValue(undefined);
        store.set(currentMessageContentAtom, 'Here');
        expect(await store.set(newThreadAtom, { window: null })).toBeUndefined();
        expect(confirm).not.toHaveBeenCalled();
        expect(await open('other')).toBe(false);
        expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ defaultButton: 1, button1: 'Cancel' }));
        expect(store.get(currentMessageContentAtom)).toBe('Here');
        expect(await open('other')).toBe(true);
        expect(store.get(currentMessageContentAtom)).toBe('');
        if (problem === 'saved reply') {
            const [existing] = drafts.list('user-1');
            expect((await drafts.read(existing))?.content).toBe('Existing');
        }
    });

    it('protects a shared reply on cancel, skips saving on discard and resumes saving when alone', async () => {
        const shared = vi.spyOn(localRuns, 'hasOtherView').mockReturnValue(true);
        const prompt = Zotero.Prompt;
        (Zotero as any).Prompt = { confirm: vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(0) };
        onTestFinished(() => { shared.mockRestore(); (Zotero as any).Prompt = prompt; });
        store.set(currentMessageContentAtom, 'Only here');
        expect(await open('other')).toBe(false);
        expect(store.get(currentMessageContentAtom)).toBe('Only here');
        expect(await open('other')).toBe(true);
        expect(Zotero.Beaver.db.chatDrafts.list('user-1')).toEqual([]);
        shared.mockReturnValue(false);
        store.set(currentMessageContentAtom, 'Saved again');
        await open('t');
        await open('other');
        expect(store.get(currentMessageContentAtom)).toBe('Saved again');
    });

    it('warns about missing files and unavailable items while recovering the text', async () => {
        store.set(currentMessageContentAtom, 'Read the paper');
        store.set(currentMessageItemsAtom, [{ libraryID: 99, key: 'MISSING1' }] as any);
        store.set(currentMessageExternalFilesAtom, [{ extKey: 'missing-file' }] as any);
        await open('other');
        await open('t');
        expect(store.get(currentMessageContentAtom)).toBe('Read the paper');
        expect(store.get(currentMessageItemsAtom)).toEqual([]);
        expect(store.get(currentMessageExternalFilesAtom)).toEqual([]);
        expect(store.get(popupMessagesAtom)).toContainEqual(expect.objectContaining({ id: 'draft-sources', type: 'warning' }));
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        expect(store.get(popupMessagesAtom).map(p => p.id)).not.toContain('draft-sources');
    });

    it('associates a follow-up with the first turn even when the server names it after navigation', async () => {
        const { chatDraftsAtom } = await import('../../../react/atoms/threadList');
        const { runActivityAtom } = await import('../../../react/atoms/runActivity');
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        store.set(selectedModelAtom, { name: 'test-model', provider: 'test' } as any);
        let callbacks: any;
        connectMock.mockImplementation(async (_request, value) => { callbacks = value; });
        await store.set(sendWSMessageAtom, 'hello');
        const run = store.get(activeRunAtom)!;
        store.set(currentMessageContentAtom, 'Follow-up');
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        const [pending] = Zotero.Beaver.db.chatDrafts.list('user-1');
        store.set(runActivityAtom, localRuns.activitySnapshot().entries);
        expect(store.get(chatDraftsAtom)).toEqual([]);
        expect(await store.set(newThreadAtom, { resumeDraft: pending })).toBeUndefined();
        callbacks.onRequestAck({ runId: run.id });
        callbacks.onThread('named-later');
        await settle();
        expect(store.get(chatDraftsAtom)).toMatchObject([
            { threadId: 'named-later' },
        ]);
        callbacks.onDone();
        store.set(runActivityAtom, []);
    });

    it('keeps a saved reply tied to its chat when asked to resume it as a first message', async () => {
        store.set(currentMessageContentAtom, 'Recover this');
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        const [reply] = Zotero.Beaver.db.chatDrafts.list('user-1');
        expect(reply.threadId).toBe('t');
        expect(await store.set(newThreadAtom, { resumeDraft: reply })).toBeUndefined();
        expect(store.get(currentMessageContentAtom)).toBe('');
        expect(Zotero.Beaver.db.chatDrafts.list('user-1')).toEqual([reply]);
        expect(await open('t')).toBe(true);
        expect(store.get(currentMessageContentAtom)).toBe('Recover this');
    });

    it('keeps text typed while a deleted chat is still on screen', async () => {
        presence.invalidate('t', true);
        store.set(currentMessageContentAtom, 'Keep this');
        await store.set(newThreadAtom, { skipAutoPopulate: true });
        expect(Zotero.Beaver.db.chatDrafts.list('user-1')).toMatchObject([{ threadId: null, preview: 'Keep this' }]);
    });

    it('keeps edits made after an empty composer has switched to a still-loading chat', async () => {
        loadThreadRunsMock.mockImplementationOnce(async () => {
            store.set(currentMessageContentAtom, 'Started while loading');
            return { runs: [], citations: [], agentActions: [], tailRunId: null, activity: { state: 'idle', run_id: null } };
        });
        expect(await open('other')).toBe(true);
        expect(store.get(currentMessageContentAtom)).toBe('Started while loading');
    });

    it('keeps independent first messages, ignores whitespace and refuses a stale selection', async () => {
        const fresh = () => store.set(newThreadAtom, { skipAutoPopulate: true });
        await fresh();
        for (const content of ['First', '   ', 'Second']) {
            store.set(currentMessageContentAtom, content);
            await fresh();
        }
        const drafts = Zotero.Beaver.db.chatDrafts;
        const [second, first] = drafts.list('user-1');
        expect(drafts.list('user-1').map(d => d.preview)).toEqual(['Second', 'First']);
        await store.set(newThreadAtom, { resumeDraft: first });
        expect(store.get(currentMessageContentAtom)).toBe('First');
        expect(drafts.take(second)).toBe(true);
        expect(await store.set(newThreadAtom, { resumeDraft: second })).toBeUndefined();
        expect(store.get(currentMessageContentAtom)).toBe('First');
        expect(drafts.list('user-1')).toHaveLength(0);
    });
});
