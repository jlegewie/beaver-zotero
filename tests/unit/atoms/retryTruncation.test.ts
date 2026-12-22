import { viewedHistoryRevisionAtom } from "../../../src/services/agentRuns/threadAdmission";
import { ThreadPresence } from "../../../src/services/threads/threadPresence";
import { ThreadRepository } from "../../../src/services/threads/threadRepository";
import { sessionBusy } from "../../../src/services/agentRuns/sessionPort";
import { getCredentialGeneration } from "@beaver/agent-core/transport/credentials";
import { initializeWindowRuntime } from "../../../react/runtime/windowRuntime";
import { currentWriter, releaseWriter } from "../../../src/services/agentRuns/threadWriter";
import { threadAdmissionAtom, threadConflictAtom } from "../../../src/services/agentRuns/threadAdmission";
import { isProfileLoadedAtom } from '../../../react/atoms/profile';
/**
 * A retry commits its removal on the backend before anything local changes:
 * confirm dialog (consent) → POST /truncate (commit) → undo → local removal →
 * send. Until the POST succeeds nothing moves on either side, so a failure is
 * a popup over an intact thread and a refusal ("continued elsewhere") reloads
 * the thread instead of destroying it.
 *
 * Every retry surface — the run-footer retry button, the error-card retry,
 * edit-and-retry, and auto-retry — goes through the same code
 * (`startRegenerateRun` / `startAutoRetryRun` + `truncateThreadOnServer`), so
 * these tests drive the public atoms of each surface.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi, type MockInstance } from 'vitest';
import { LOCAL_WINDOW_ID, localRuns, chatStore, shownSession } from '../../helpers/localRunSession';

const {
    connectMock,
    truncateMock,
    loadThreadRunsMock,
    undoEditMetadataMock,
    undoMergeItemsMock,
    cleanupAnnotationsMock,
    cancelMock,
    historyMock,
    runtimeState,
} = vi.hoisted(() => ({
    runtimeState: { value: undefined as any },
    historyMock: vi.fn(),
    connectMock: vi.fn().mockResolvedValue(undefined),
    truncateMock: vi.fn(),
    loadThreadRunsMock: vi.fn(),
    undoEditMetadataMock: vi.fn().mockResolvedValue(undefined),
    undoMergeItemsMock: vi.fn().mockResolvedValue(undefined),
    // The last await before a replacement writes anything — and on the
    // new-thread path, the only one.
    cleanupAnnotationsMock: vi.fn().mockResolvedValue(undefined),
    // The FIRST await, reached only when the retried run is still live.
    cancelMock: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../src/services/searchIndexState', () => ({ getSearchIndexState: vi.fn() }));
import { getPromptContextProvider } from '../../../react/atoms/applicationState';
import { getSearchIndexState } from '../../../src/services/searchIndexState';
vi.mock('@beaver/agent-core/transport/agentService', () => ({
    agentRunService: {
        getThreadRuns: historyMock,
        // Reads the tail and activity through the history mock, as the real
        // service does on a server without the activity endpoint.
        getThreadActivity: async (threadId: string) => {
            const history = await historyMock(threadId, false);
            return { tail_run_id: history.tail_run_id, activity: history.activity };
        },
    },
    agentService: { connect: connectMock, close: vi.fn(), cancel: cancelMock, cancelHandoff: () => null, isReattaching: () => false },
    AgentConnectionError: class AgentConnectionError extends Error {},
}));
vi.mock('@beaver/agent-core/transport/threadService', () => ({
    threadService: {
        truncateThread: truncateMock,
        getThread: vi.fn().mockResolvedValue({ id: 'thread-1', name: 'Test thread' }),
    },
}));
vi.mock('@beaver/agent-core/run-state/loadThreadRuns', () => ({
    loadThreadRuns: loadThreadRunsMock,
}));
vi.mock('@beaver/agent-core/transport/clientIdentity', () => ({
    resolveClientIdentity: vi.fn(() => ({
        frontendVersion: '0.0.0-test',
        clientType: 'zotero-plugin',
        clientFeatures: [],
        zoteroInstance: {},
    })),
}));
vi.mock('../../../react/atoms/applicationState', () => ({
    getPromptContextProvider: vi.fn(() => async () => ({})),
}));
vi.mock('../../../src/services/systemNotifications', () => ({
    notifyRunComplete: vi.fn(),
    notifyUserQuestion: vi.fn(),
}));
vi.mock('@beaver/agent-core/transport/clients/diagnosticsService', () => ({
    reportConnectionFailure: vi.fn(),
}));
vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({
    supabase: { auth: { getSession: vi.fn(), refreshSession: vi.fn() } },
}));
vi.mock('../../../src/beaver-extract', () => ({ prewarmMuPDFWorker: vi.fn() }));
vi.mock('../../../react/utils/annotationUtils', () => ({
    BeaverTemporaryAnnotations: { cleanupAll: cleanupAnnotationsMock },
}));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import type { AgentRun } from '@beaver/agent-core/agents/types';
import { store } from '../../../react/store';
import {
    activeRunAtom,
    currentThreadIdAtom,
    threadRunsAtom,
} from '@beaver/agent-core/run-state/atoms';
import { citationsAtom } from '@beaver/agent-core/citations/atoms';
import { threadAgentActionsAtom } from '../../../react/agents/agentActions';
import { popupMessagesAtom } from '../../../react/atoms/ui';
import type { PopupMessage } from '../../../react/types/popupMessage';
import { newThreadAtom } from '../../../react/atoms/threads';
import { threadNavigationSeqAtom } from '../../../react/atoms/threadNavigation';
import { threadNavigationSettledAtom } from '../../../react/atoms/threadNavigation';
import {
    autoRetryErroredRunAtom,
    isWSChatPendingAtom,
    regenerateFromRunAtom,
    regenerateWithEditedPromptAtom,
    autoResumeErroredRunAtom,
    resumeFromRunAtom,
    retryPendingRunIdAtom,
    sendWSMessageAtom,
    wsErrorAtom,
    closeWSConnectionAtom,
    createWSCallbacks,
} from '../../../react/atoms/agentRunAtoms';
import { selectedModelAtom } from '../../../react/atoms/models';
import { sessionAtom } from '../../../react/atoms/auth';
import {
    currentMessageContentAtom, currentMessageItemsAtom,
    currentMessageFiltersAtom, currentReaderAttachmentAtom, readerActionContextAtom,
} from '../../../react/atoms/messageComposition';

import { localZoteroLibrariesAtom } from '../../../react/atoms/profile';
import { currentNoteItemAtom } from '../../../react/atoms/zoteroContext';

import { ApiError, ServerError } from '@beaver/agent-core/types/apiErrors';
import { agentActionsInProgressAtom } from '../../../src/services/agentRuns/chatAgentActions';
import { sessionApplyAgentActionsAtom } from '../../../src/services/agentRuns/agentActionOperations';

function makeRun(id: string, overrides: Partial<AgentRun> = {}): AgentRun {
    return {
        id,
        user_id: 'user-1',
        thread_id: 'thread-1',
        agent_name: 'beaver',
        user_prompt: { content: `prompt for ${id}` },
        status: 'completed',
        model_messages: [],
        created_at: new Date().toISOString(),
        consent_to_share: false,
        model_name: 'test-model',
        ...overrides,
    } as AgentRun;
}

function makeAppliedMerge(id: string, runId: string, createdAt = new Date().toISOString()) {
    return {
        id,
        run_id: runId,
        action_type: 'merge_items',
        status: 'applied',
        created_at: createdAt,
    } as any;
}

function makeAppliedMetadataEdit(id: string, runId: string) {
    return {
        id,
        run_id: runId,
        action_type: 'edit_metadata',
        status: 'applied',
        created_at: new Date().toISOString(),
    } as any;
}

/**
 * What a chat switch looks like from inside an awaited call.
 *
 * Models the real ordering rather than the convenient one: `loadThreadAtom`
 * bumps the navigation counter before its own awaits and writes the new thread
 * id only after them, so a replacement checking mid-flight sees the counter
 * move while the id still reads as the chat being left. `newThreadAtom` from an
 * unnamed first run never changes the id at all.
 */
function beginNavigation() {
    store.set(threadNavigationSeqAtom, (seq: number) => seq + 1);
    // What `cancelActiveRunIfNeeded` does on the way out of the old chat. The
    // guard relies on it: the pending flag it does not own is released here,
    // not by the abandoned replacement.
    chatStore().set(isWSChatPendingAtom, false);
}

/** A successful truncation report naming exactly the given runs. */
function okReport(deletedRunIds: string[]) {
    return { deleted_run_ids: deletedRunIds, refused_run_ids: [], reason: null };
}

function refusedReport(
    refusedRunIds: string[],
    reason: 'not_a_suffix' | 'tail_mismatch' = 'not_a_suffix',
) {
    return { deleted_run_ids: [], refused_run_ids: refusedRunIds, reason };
}

/** The request handed to the transport by the most recent send. */
function sentRequest(): any {
    expect(connectMock).toHaveBeenCalled();
    return connectMock.mock.calls[connectMock.mock.calls.length - 1][0];
}

function threadRunIds(): string[] {
    return store.get(threadRunsAtom).map((run: AgentRun) => run.id);
}

function popupTitles(): Array<string | undefined> {
    return store.get(popupMessagesAtom).map((m: PopupMessage) => m.title);
}

const promptConfirmMock = vi.fn();

describe('retry via synchronous truncation', () => {
    beforeEach(() => {
        releaseWriter(shownSession());
        runtimeState.value = undefined;
        delete (Zotero as any).Beaver?.presence;
        chatStore().set(viewedHistoryRevisionAtom, 0);
        chatStore().set(threadAdmissionAtom, {
            threadId: "thread-1", tailRunId: null, activity: { state: "idle", run_id: null },
        });
        chatStore().set(threadConflictAtom, null);
        vi.clearAllMocks();
        vi.mocked(getSearchIndexState).mockReset();
        connectMock.mockResolvedValue(undefined);
        truncateMock.mockResolvedValue(okReport([]));
        loadThreadRunsMock.mockResolvedValue({
            runs: [],
            citations: [],
            agentActions: [],
        });
        undoEditMetadataMock.mockResolvedValue(undefined);
        undoMergeItemsMock.mockResolvedValue(undefined);
        // The session undoes through the instance's library operations.
        (globalThis as any).Zotero.Beaver = {
            ...((globalThis as any).Zotero.Beaver ?? {}),
            agentRuns: localRuns,
            libraryOperations: {
                run: (name: string, args: unknown[]) =>
                    name === 'undoEditMetadataAction' ? undoEditMetadataMock(...args)
                        : name === 'undoMergeItemsAction' ? undoMergeItemsMock(...args)
                            : Promise.resolve(undefined),
            },
        };
        cleanupAnnotationsMock.mockResolvedValue(undefined);
        cancelMock.mockResolvedValue(undefined);
        // 'Undo && Retry' = 0, cancel = 1, 'Retry' (skip undo) = 2.
        promptConfirmMock.mockReturnValue(2);
        (globalThis as any).Zotero.Prompt = {
            confirm: promptConfirmMock,
            BUTTON_TITLE_CANCEL: "Cancel",
        };

        store.set(sessionAtom, { user: { id: "user-1" } } as any);
        store.set(selectedModelAtom, {
            name: "test-model",
            provider: "test",
        } as any);
        // The store is a module singleton, so a send left pending by the
        // previous test would silently block the next one.
        chatStore().set(isWSChatPendingAtom, false);
        chatStore().set(wsErrorAtom, null);
        chatStore().set(currentThreadIdAtom, "thread-1");
        chatStore().set(activeRunAtom, null);
        chatStore().set(threadRunsAtom, []);
        chatStore().set(threadAgentActionsAtom, []);
        chatStore().set(citationsAtom, []);
        store.set(popupMessagesAtom, []);
        chatStore().set(retryPendingRunIdAtom, null);
        store.set(threadNavigationSeqAtom, 0);
        store.set(threadNavigationSettledAtom, 0);
    });

    describe("stop-and-retry settlement", () => {
        beforeEach(() => {
            const runtime = {
                id: "settlement",
                status: "ready",
                hostWindow: Zotero.getMainWindow(),
            } as any;
            // One evaluated renderer for this test file.
            initializeWindowRuntime(runtime);
            const presence = new ThreadPresence();
            presence.reset(getCredentialGeneration());
            (Zotero as any).Beaver = {
                ...(Zotero as any).Beaver,
                presence,
                threads: { invalidateViews: vi.fn(), rememberNewChat: vi.fn(), setAwaitingInput: vi.fn(), touchThread: vi.fn() },
            };
            historyMock.mockImplementation(async () => ({
                runs: store.get(threadRunsAtom),
                agent_actions: [],
                tail_run_id: "live",
                activity: { state: "idle", run_id: null },
            }));
            loadThreadRunsMock.mockImplementation(async () => ({
                runs: store.get(threadRunsAtom),
                citations: [],
                agentActions: store.get(threadAgentActionsAtom),
                tailRunId: "live",
                activity: { state: "idle", run_id: null },
            }));
            chatStore().set(threadRunsAtom, [makeRun("a"), makeRun("b")]);
            chatStore().set(activeRunAtom,
                makeRun("live", { status: "in_progress" }),
            );
        });
        it.each(['resume chain', 'edit'])('leaves a live follow-up running when the %s needs another app', async mode => {
            const prompt = { content: 'Explain', document: { text: 'private' } } as unknown as AgentRun['user_prompt'];
            if (mode === 'edit') {
                await store.set(regenerateWithEditedPromptAtom, { runId: 'b', editedPrompt: prompt });
            } else {
                chatStore().set(threadRunsAtom, [
                    makeRun('a', { user_prompt: prompt }),
                    makeRun('b', { user_prompt: { content: '', is_resume: true, resumes_run_id: 'a' } }),
                ]);
                await store.set(regenerateFromRunAtom, { runId: 'b' });
            }
            expect(popupTitles()).toContain('Cannot retry this message');
            expect(cancelMock).not.toHaveBeenCalled();
            expect(truncateMock).not.toHaveBeenCalled();
            expect(chatStore().get(activeRunAtom)).toMatchObject({ id: 'live', status: 'in_progress' });
            expect(threadRunIds()).toEqual(['a', 'b']);
        });

        it('keeps a canceled copy when quote access changes during retry truncation', async () => {
            const quote = {
                type: 'quote', source: { library_id: 1, library_ref: 'u', zotero_key: 'ABCD2345' },
                origin: 'manual', content_kind: 'pdf', text: 'quoted', quote_id: crypto.randomUUID(),
            } as const;
            const before = Zotero.Beaver;
            const libraries = Zotero.Libraries;
            (Zotero as any).Libraries = { ...libraries, userLibraryID: 1 };
            (Zotero as any).Beaver = { ...before, libraryScopeInitialized: true, searchableLibraryIds: [1] };
            onTestFinished(() => { (Zotero as any).Beaver = before; (Zotero as any).Libraries = libraries; });
            chatStore().set(activeRunAtom, null);
            chatStore().set(threadRunsAtom, [makeRun('live', {
                status: 'error', user_prompt: { content: 'Explain', attachments: [quote] },
            })]);
            chatStore().set(threadAdmissionAtom, { threadId: 'thread-1', tailRunId: 'live', activity: { state: 'idle', run_id: null } });
            truncateMock.mockImplementationOnce(async () => {
                Zotero.Beaver!.searchableLibraryIds = [];
                return okReport(['live']);
            });
            await store.set(autoRetryErroredRunAtom, 'live');
            expect(truncateMock).toHaveBeenCalledOnce();
            expect(connectMock).not.toHaveBeenCalled();
            expect(store.get(threadRunsAtom)).toMatchObject([{
                status: 'canceled', user_prompt: { content: 'Explain', attachments: [quote] },
            }]);
        });

        it("retries a local failure while a persisted successor is running", async () => {
            chatStore().set(threadRunsAtom, [makeRun("a"), makeRun("local", { status: "error" })]);
            chatStore().set(activeRunAtom, makeRun("live", { status: "in_progress" }));
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "a", unconfirmedRunId: "live", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ runs: [makeRun("a"), makeRun("live", { status: "canceled" })], tail_run_id: "live", activity: { state: "idle", run_id: null } });
            loadThreadRunsMock.mockResolvedValue({ runs: [makeRun("a"), makeRun("live", { status: "canceled" })], citations: [], agentActions: [], tailRunId: "live", activity: { state: "idle", run_id: null } });
            await store.set(regenerateFromRunAtom, { runId: "local" });
            expect(cancelMock).toHaveBeenCalled();
            expect(store.get(threadConflictAtom)).toBeNull();
            expect(truncateMock).toHaveBeenCalledWith("thread-1", ["live"], "a");
            expect(sentRequest().user_prompt.content).toBe("prompt for local");
        });
        it("auto-retry uses the saved predecessor across a local-only failure", async () => {
            chatStore().set(threadRunsAtom, [makeRun("a"), makeRun("local", { status: "error" })]);
            chatStore().set(activeRunAtom, makeRun("live", { status: "error" }));
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "live", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ runs: [makeRun("a"), makeRun("live", { status: "error" })], tail_run_id: "live", activity: { state: "idle", run_id: null } });
            await store.set(autoRetryErroredRunAtom, "live");
            expect(truncateMock).toHaveBeenCalledWith("thread-1", ["live"], "a");
            expect(sentRequest().expected_tail_run_id).toBe("a");
            expect(threadRunIds()).toEqual(["a", "local"]);
        });
        it.each(["idle", "expired"] as const)("auto-retries an unsaved suffix with %s admission without truncating", async (state) => {
            chatStore().set(threadRunsAtom, [makeRun("a")]);
            chatStore().set(activeRunAtom, makeRun("local", { status: "error" }));
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "a", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ runs: [makeRun("a")], tail_run_id: "a", activity: { state, run_id: null } });
            await store.set(autoRetryErroredRunAtom, "local");
            expect(truncateMock).not.toHaveBeenCalled();
            expect(sentRequest().expected_tail_run_id).toBe("a");
            expect(threadRunIds()).toEqual(["a"]);
        });
        describe("a message that failed before the server took it", () => {
            let retried: MockInstance;
            let commandWindow: MockInstance;
            beforeEach(() => {
                chatStore().set(threadRunsAtom, [makeRun("a")]);
                chatStore().set(activeRunAtom, makeRun("local", { status: "error" }));
                chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "a", activity: { state: "idle", run_id: null } });
                historyMock.mockResolvedValue({ runs: [makeRun("a")], tail_run_id: "a", activity: { state: "idle", run_id: null } });
                retried = vi.spyOn(shownSession().hooks!, "messageRetried");
                commandWindow = vi.spyOn(shownSession().hooks!, "commandWindow").mockReturnValue("window-1");
            });
            afterEach(() => {
                retried.mockRestore();
                commandWindow.mockRestore();
            });
            it.each([
                ["Retry", () => store.set(regenerateFromRunAtom, { runId: "local" }), "window-1"],
                ["an automatic retry", () => store.set(autoRetryErroredRunAtom, "local"), null],
            ])("is asked again by %s, which tells the session the run it replaces and who pressed it", async (_name, retry, retriedBy) => {
                await retry();
                const replacement = store.get(activeRunAtom)!;
                expect(replacement.id).not.toBe("local");
                expect(retried).toHaveBeenCalledExactlyOnceWith("local", replacement.id, retriedBy, false);
            });
            it("is replaced by an edited message, which the session follows as it follows a send", async () => {
                const { messages } = shownSession().hooks!;
                const goesOn = vi.spyOn(messages, "goesOn").mockReturnValue(true);
                const installed = vi.spyOn(messages, "installed");
                onTestFinished(() => { goesOn.mockRestore(); installed.mockRestore(); });
                await store.set(regenerateWithEditedPromptAtom, { runId: "local", editedPrompt: { content: "rewritten" } as any, editToken: "send:edit" });
                expect(sentRequest().user_prompt.content).toBe("rewritten");
                const replacement = store.get(activeRunAtom)!.id;
                expect(installed).toHaveBeenCalledExactlyOnceWith("send:edit", replacement, expect.objectContaining({ content: "rewritten" }));
                expect(retried).toHaveBeenCalledExactlyOnceWith("local", replacement, "window-1", true);
            });
        });
        it.each([false, true, undefined])("auto-retry preserves an action's original text signal (%s)", async (flag) => {
            const actions = [{ command: "review", action_id: "builtin-review", prompt: "Review." }];
            const prompt = { content: "/review /review", actions, ...(flag === undefined ? {} : { has_user_text: flag }) };
            chatStore().set(threadRunsAtom, [makeRun("a")]);
            chatStore().set(activeRunAtom, makeRun("local", { status: "error", user_prompt: prompt }));
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "a", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ runs: [makeRun("a")], tail_run_id: "a", activity: { state: "idle", run_id: null } });
            await store.set(autoRetryErroredRunAtom, "local");
            expect(sentRequest().user_prompt).toMatchObject(prompt);
            if (flag === undefined) expect(sentRequest().user_prompt).not.toHaveProperty("has_user_text");
        });
        it("auto-retry resends the feature task the failed run was sent for", async () => {
            chatStore().set(threadRunsAtom, [makeRun("a")]);
            chatStore().set(activeRunAtom, makeRun("local", {
                status: "error",
                user_prompt: { content: "/review", feature_task: "literature_review" },
            }));
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "a", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ runs: [makeRun("a")], tail_run_id: "a", activity: { state: "idle", run_id: null } });
            await store.set(autoRetryErroredRunAtom, "local");
            expect(sentRequest().user_prompt.feature_task).toBe("literature_review");
        });
        it.each(["busy", "unseen", "removed", "offline"])("preserves local history when auto-retry history is %s", async (state) => {
            chatStore().set(threadRunsAtom, [makeRun("a"), makeRun("local", { status: "error" })]);
            chatStore().set(activeRunAtom, makeRun("live", { status: "error" }));
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "live", activity: { state: "idle", run_id: null } });
            store.set(currentMessageContentAtom, "unsent draft");
            historyMock.mockImplementation(async () => {
                if (state === "offline") throw new Error("offline");
                return {
                    runs: state === "removed" ? [makeRun("a")] : [makeRun("a"), makeRun("live", { status: "error" }), ...(state === "unseen" ? [makeRun("other")] : [])],
                    tail_run_id: state === "removed" ? "a" : state === "unseen" ? "other" : "live",
                    activity: { state: state === "busy" ? "active" : "idle", run_id: null },
                };
            });
            await store.set(autoRetryErroredRunAtom, "live");
            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(["a", "local", "live"]);
            expect(store.get(currentMessageContentAtom)).toBe("unsent draft");
            expect(store.get(retryPendingRunIdAtom)).toBeNull();
        });
        it("does not rescue a removed saved failure when a claimed successor becomes durable", async () => {
            chatStore().set(threadRunsAtom, [makeRun("a", { status: "error" })]);
            chatStore().set(activeRunAtom, makeRun("live", { status: "in_progress" }));
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "a", unconfirmedRunId: "live", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ runs: [makeRun("live")], tail_run_id: "live", activity: { state: "idle", run_id: null } });
            loadThreadRunsMock.mockResolvedValue({ runs: [makeRun("live")], citations: [], agentActions: [], tailRunId: "live", activity: { state: "idle", run_id: null } });
            await store.set(regenerateFromRunAtom, { runId: "a" });
            expect(store.get(threadConflictAtom)).toBe("thread_tail_mismatch");
            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
        });
        function unpersistedFollowUp() {
            chatStore().set(threadRunsAtom, [makeRun("a")]);
            chatStore().set(activeRunAtom, makeRun("local", { status: "error" }));
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "a", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ tail_run_id: "a", activity: { state: "idle", run_id: null } });
            loadThreadRunsMock.mockResolvedValue({ runs: [makeRun("a")], citations: [], agentActions: [], tailRunId: "a", activity: { state: "idle", run_id: null } });
        }
        it("retries a locally failed follow-up without truncating persisted history", async () => {
            unpersistedFollowUp();
            store.set(currentMessageContentAtom, "keep this draft");
            await store.set(regenerateFromRunAtom, { runId: "local" });
            expect(truncateMock).not.toHaveBeenCalled();
            expect(sentRequest().user_prompt.content).toBe("prompt for local");
            expect(sentRequest().expected_tail_run_id).toBe("a");
            expect(threadRunIds()).toEqual(["a"]);
            expect(store.get(threadConflictAtom)).toBeNull();
            expect(store.get(currentMessageContentAtom)).toBe("keep this draft");
        });
        it("truncates only persisted members of a mixed retry suffix", async () => {
            unpersistedFollowUp();
            await store.set(regenerateFromRunAtom, { runId: "a" });
            expect(truncateMock).toHaveBeenCalledWith("thread-1", ["a"], null);
            expect(sentRequest().expected_tail_run_id).toBeNull();
        });
        it("keeps the local failed message when a mixed suffix truncate fails", async () => {
            unpersistedFollowUp();
            truncateMock.mockRejectedValue(new Error("offline"));
            await store.set(regenerateFromRunAtom, { runId: "a" });
            expect(threadRunIds()).toEqual(["a", "local"]);
            expect(connectMock).not.toHaveBeenCalled();
        });
        it("does not reinterpret a remotely removed accepted run as a local failure", async () => {
            unpersistedFollowUp();
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "local", activity: { state: "idle", run_id: null } });
            await store.set(regenerateFromRunAtom, { runId: "local" });
            expect(store.get(threadConflictAtom)).toBe("thread_tail_mismatch");
            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
        });
        /** A first request that failed before its row was written, then a saved follow-up. */
        function unpersistedFailureBeforeFollowUp() {
            chatStore().set(threadRunsAtom, [makeRun("local", { status: "error" }), makeRun("a")]);
            chatStore().set(activeRunAtom, null);
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "a", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ tail_run_id: "a", activity: { state: "idle", run_id: null } });
            loadThreadRunsMock.mockResolvedValue({ runs: [makeRun("a")], citations: [], agentActions: [], tailRunId: "a", activity: { state: "idle", run_id: null } });
        }
        it("retries an unsaved failed request that a saved follow-up sits behind", async () => {
            unpersistedFailureBeforeFollowUp();
            await store.set(regenerateFromRunAtom, { runId: "local" });
            expect(store.get(threadConflictAtom)).toBeNull();
            expect(truncateMock).toHaveBeenCalledWith("thread-1", ["a"], null);
            expect(sentRequest().user_prompt.content).toBe("prompt for local");
            expect(sentRequest().expected_tail_run_id).toBeNull();
        });
        it("keeps an unsaved failed request ahead of the saved follow-up it retries", async () => {
            unpersistedFailureBeforeFollowUp();
            await store.set(regenerateFromRunAtom, { runId: "a" });
            expect(store.get(threadConflictAtom)).toBeNull();
            expect(truncateMock).toHaveBeenCalledWith("thread-1", ["a"], null);
            expect(sentRequest().expected_tail_run_id).toBeNull();
            expect(threadRunIds()).toEqual(["local"]);
        });
        it("truncates a saved failed run instead of treating it as local-only", async () => {
            const savedFailure = makeRun("b", { status: "error" });
            chatStore().set(threadRunsAtom, [makeRun("a"), savedFailure]);
            chatStore().set(activeRunAtom, null);
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "b", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ tail_run_id: "b", activity: { state: "idle", run_id: null } });
            loadThreadRunsMock.mockResolvedValue({ runs: [makeRun("a"), savedFailure], citations: [], agentActions: [], tailRunId: "b", activity: { state: "idle", run_id: null } });
            await store.set(regenerateFromRunAtom, { runId: "b" });
            expect(store.get(threadConflictAtom)).toBeNull();
            expect(truncateMock).toHaveBeenCalledWith("thread-1", ["b"], "a");
            expect(sentRequest().expected_tail_run_id).toBe("a");
        });
        describe("a run the server finished after this window lost it", () => {
            const idle = { state: "idle", run_id: null } as const;
            beforeEach(() => {
                chatStore().set(threadRunsAtom, [makeRun("a"), makeRun("b", { status: "error" })]);
                chatStore().set(activeRunAtom, null);
                chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "b", activity: idle });
                historyMock.mockResolvedValue({ tail_run_id: "b", activity: idle });
                loadThreadRunsMock.mockResolvedValue({
                    runs: [makeRun("a"), makeRun("b")],
                    citations: [],
                    agentActions: [],
                    tailRunId: "b",
                    activity: idle,
                });
            });
            it("shows the saved response instead of retrying it", async () => {
                await store.set(regenerateFromRunAtom, { runId: "b" });
                expect(truncateMock).not.toHaveBeenCalled();
                expect(connectMock).not.toHaveBeenCalled();
                expect(store.get(threadRunsAtom).map((run) => [run.id, run.status])).toEqual([
                    ["a", "completed"],
                    ["b", "completed"],
                ]);
                expect(store.get(popupMessagesAtom)).toEqual([
                    expect.objectContaining({ type: "info", title: "Response finished" }),
                ]);
                expect(store.get(retryPendingRunIdAtom)).toBeNull();
                expect(store.get(isWSChatPendingAtom)).toBe(false);
            });
            it("still replaces it when the user edits the prompt", async () => {
                truncateMock.mockResolvedValue(okReport(["b"]));
                await store.set(regenerateWithEditedPromptAtom, { runId: "b", editedPrompt: { content: "rewritten" } as any });
                expect(truncateMock).toHaveBeenCalledWith("thread-1", ["b"], "a");
                expect(sentRequest().user_prompt.content).toBe("rewritten");
            });
        });
        it("reports a conflict when the saved follow-up behind an unsaved failure was removed elsewhere", async () => {
            unpersistedFailureBeforeFollowUp();
            historyMock.mockResolvedValue({ tail_run_id: null, activity: { state: "idle", run_id: null } });
            loadThreadRunsMock.mockResolvedValue({ runs: [], citations: [], agentActions: [], tailRunId: null, activity: { state: "idle", run_id: null } });
            await store.set(regenerateFromRunAtom, { runId: "local" });
            expect(store.get(threadConflictAtom)).toBe("thread_tail_mismatch");
            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
        });
        it("does not restore a canceled send's draft during another chat's retry conflict", async () => {
            chatStore().set(activeRunAtom, null);
            chatStore().set(threadRunsAtom, []);
            store.set(currentMessageContentAtom, "draft A");
            historyMock.mockResolvedValueOnce({ runs: [], tail_run_id: null, activity: { state: "idle", run_id: null } });
            await store.set(sendWSMessageAtom, "draft A");
            await store.set(closeWSConnectionAtom);
            store.set(threadNavigationSeqAtom, 1);
            chatStore().set(currentThreadIdAtom, "thread-B");
            chatStore().set(viewedHistoryRevisionAtom, 0);
            chatStore().set(threadAdmissionAtom, null);
            chatStore().set(threadRunsAtom, [makeRun("b", { thread_id: "thread-B" })]);
            store.set(currentMessageContentAtom, "draft B");
            historyMock.mockResolvedValue({ tail_run_id: "b", activity: { state: "idle", run_id: null } });
            loadThreadRunsMock.mockResolvedValue({ runs: [makeRun("b", { thread_id: "thread-B" })], citations: [], agentActions: [], tailRunId: "b", activity: { state: "idle", run_id: null } });
            await store.set(regenerateFromRunAtom, { runId: "b" });
            const callbacks = connectMock.mock.calls.at(-1)![1];
            const runId = store.get(activeRunAtom)!.id;
            expect(() => callbacks.onError({ type: "thread_tail_mismatch", run_id: runId, error: "Changed" })).not.toThrow();
            expect(store.get(wsErrorAtom)?.type).toBe("thread_tail_mismatch");
            expect(store.get(activeRunAtom)?.status).toBe("error");
            expect(store.get(isWSChatPendingAtom)).toBe(false);
            expect(store.get(currentMessageContentAtom)).toBe("draft B");
        });
        it("waits after cancellation resolves, preserves the draft, and includes the follow-up in the suffix", async () => {
            let settle!: (value: any) => void;
            historyMock.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        settle = resolve;
                    }),
            );
            store.set(currentMessageContentAtom, "keep my draft");
            const pending = store.set(regenerateFromRunAtom, { runId: "b" });
            await vi.waitFor(() => expect(historyMock).toHaveBeenCalled());
            expect(cancelMock).toHaveBeenCalledOnce();
            expect(truncateMock).not.toHaveBeenCalled();
            expect(store.get(retryPendingRunIdAtom)).toBe("b");
            await store.set(sendWSMessageAtom, "competing send", { fromComposer: true });
            expect(connectMock).not.toHaveBeenCalled();
            settle({
                tail_run_id: "live",
                activity: { state: "idle", run_id: null },
            });
            await pending;
            expect(truncateMock).toHaveBeenCalledWith(
                "thread-1",
                ["b", "live"],
                "a",
            );
            expect(store.get(currentMessageContentAtom)).toBe("keep my draft");
            expect(connectMock.mock.calls[0][0].expected_tail_run_id).toBe("a");
        });
        it("allows an explicit retry to recover an expired reservation", async () => {
            historyMock.mockResolvedValue({
                tail_run_id: "live",
                activity: { state: "expired", run_id: "live" },
            });
            await store.set(regenerateFromRunAtom, { runId: "b" });
            expect(truncateMock).toHaveBeenCalledOnce();
            expect(connectMock).toHaveBeenCalledOnce();
        });
        describe("when too many chats are working", () => {
            let capacity: MockInstance;
            beforeEach(() => {
                capacity = vi.spyOn(shownSession().hooks!, "capacityRefusal").mockImplementation((purpose) => ({ title: "Too many responses at once", text: `refused: ${purpose}` }));
            });
            afterEach(() => {
                capacity.mockRestore();
            });
            it.each([
                ["a retry", () => store.set(regenerateFromRunAtom, { runId: "b" }), "refused: retry"],
                ["an edited message", () => store.set(regenerateWithEditedPromptAtom, { runId: "b", editedPrompt: { content: "rewritten" } as any }), "refused: edit"],
                ["a continuation", () => store.set(resumeFromRunAtom, "b"), "refused: continue"],
            ])("refuses %s before stopping, removing or sending anything, and says what it refused", async (_name, press, text) => {
                expect(await press()).toBe("refused");
                expect(cancelMock).not.toHaveBeenCalled();
                expect(truncateMock).not.toHaveBeenCalled();
                expect(connectMock).not.toHaveBeenCalled();
                expect(threadRunIds()).toEqual(["a", "b"]);
                expect(store.get(activeRunAtom)).toMatchObject({ id: "live", status: "in_progress" });
                expect(store.get(popupMessagesAtom)[0]).toMatchObject({ title: "Too many responses at once", text });
            });
        });
        it("retries with the model of the window that pressed Retry when it shows another chat by then", async () => {
            chatStore().set(activeRunAtom, null);
            chatStore().set(threadAdmissionAtom, { threadId: "thread-1", tailRunId: "b", activity: { state: "idle", run_id: null } });
            historyMock.mockResolvedValue({ runs: [makeRun("a"), makeRun("b")], tail_run_id: "b", activity: { state: "idle", run_id: null } });
            const retry = store.set(regenerateFromRunAtom, { runId: "b" });
            // The window opens another chat at once: its model is no longer this chat's to use.
            store.set(selectedModelAtom, null);
            expect(await retry).toBe("done");
            expect(sentRequest().user_prompt.content).toBe("prompt for b");
            expect(truncateMock).toHaveBeenCalledWith("thread-1", ["b"], "a");
        });
        it("keeps the stopped history and draft when settlement cannot be read", async () => {
            historyMock.mockRejectedValue(new Error("offline"));
            store.set(currentMessageContentAtom, "keep this");
            await store.set(regenerateFromRunAtom, { runId: "b" });
            expect(truncateMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(["a", "b", "live"]);
            expect(store.get(currentMessageContentAtom)).toBe("keep this");
            expect(store.get(retryPendingRunIdAtom)).toBeNull();
        });
        it("treats a busy truncate as settling and never reloads or resends", async () => {
            truncateMock.mockRejectedValue({
                code: "thread_busy",
                status: 409,
            });
            await store.set(regenerateFromRunAtom, { runId: "b" });
            expect(connectMock).not.toHaveBeenCalled();
            expect(store.get(threadConflictAtom)).toBe("thread_busy");
            expect(threadRunIds()).toEqual(["a", "b", "live"]);
            expect(loadThreadRunsMock).toHaveBeenCalledTimes(1);
        });
        it("records a chat the server no longer has and unwinds the retry, leaving its report to the registry", async () => {
            const beaver = (globalThis as any).Zotero.Beaver;
            const saved = { threads: beaver.threads, agentRuns: beaver.agentRuns, runtime: beaver.runtime };
            const threads = new ThreadRepository();
            const recordNotFound = vi.spyOn(threads, "recordNotFound");
            const session = shownSession();
            Object.assign(beaver, { threads, agentRuns: { chatDeleted: vi.fn() }, runtime: { publish: vi.fn() } });
            const gone = new ApiError(404, "Not Found", "Thread not found");
            truncateMock.mockRejectedValue(gone);
            try {
                await store.set(regenerateFromRunAtom, { runId: "b" });
            } finally {
                Object.assign(beaver, saved);
            }

            expect(truncateMock).toHaveBeenCalled();
            // The registry, not the retry, takes the chat down the deletion
            // path once the retry has unwound (`chatGone.test.ts`).
            expect(recordNotFound).toHaveBeenCalledExactlyOnceWith("thread-1", threads.stamp().generation, gone);
            expect(session.chatGoneOnServer).toBeNull();
            expect(sessionBusy(session)).toBe(false);
            expect(session.retryCommit).toBeNull();
            expect(store.get(retryPendingRunIdAtom)).toBeNull();
            expect(connectMock).not.toHaveBeenCalled();
            expect(popupTitles()).not.toContain("This chat was updated elsewhere");
            expect(popupTitles()).not.toContain("Retry failed");
            session.chatGoneOnServer = null;
        });
        it("refuses to delete a successor discovered after stopping", async () => {
            loadThreadRunsMock.mockResolvedValueOnce({
                runs: [makeRun("a"), makeRun("b"), makeRun("live"), makeRun("unseen")],
                citations: [], agentActions: [], tailRunId: "unseen",
                activity: { state: "idle", run_id: null },
            });
            await store.set(regenerateFromRunAtom, { runId: "b" });
            expect(cancelMock).toHaveBeenCalledOnce();
            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(["a", "b", "live", "unseen"]);
        });
        it("leaves the follow-up stopped when the undo confirmation is canceled", async () => {
            chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit("action", "b")]);
            promptConfirmMock.mockReturnValue(1);
            await store.set(regenerateFromRunAtom, { runId: "b" });
            expect(cancelMock).toHaveBeenCalledOnce();
            expect(promptConfirmMock).toHaveBeenCalled();
            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
            expect(store.get(activeRunAtom)).toBeNull();
            expect(threadRunIds()).toEqual(["a", "b", "live"]);
        });
        it("tells the edit that the undo confirmation was canceled, so its text goes back in the editor", async () => {
            chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit("action", "b")]);
            promptConfirmMock.mockReturnValue(1);
            const outcome = await store.set(regenerateWithEditedPromptAtom, { runId: "b", editedPrompt: { content: "rewritten" } as any });
            expect(outcome).toBe("canceled");
            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(["a", "b", "live"]);
        });
        describe("Stop while the removal commits", () => {
            beforeEach(() => {
                const settled = (runs: AgentRun[]) => ({
                    tail_run_id: "b", tailRunId: "b",
                    activity: { state: "idle", run_id: null },
                    runs, agent_actions: [], citations: [],
                    agentActions: store.get(threadAgentActionsAtom),
                });
                historyMock.mockImplementation(async () => settled(store.get(threadRunsAtom)));
                loadThreadRunsMock.mockImplementation(async () => settled(store.get(threadRunsAtom)));
                chatStore().set(activeRunAtom, null);
                chatStore().set(threadAdmissionAtom, {
                    threadId: "thread-1", tailRunId: "b", activity: { state: "idle", run_id: null },
                });
            });

            /** The user presses Stop while the truncate request is in flight. */
            function stopDuringTruncate(report = okReport(["b"])) {
                truncateMock.mockImplementation(async () => {
                    await store.set(closeWSConnectionAtom);
                    return report;
                });
            }

            function lastRun(): AgentRun {
                return store.get(threadRunsAtom).at(-1)!;
            }

            it("keeps an edited prompt as a stopped message once the server removed the turn", async () => {
                stopDuringTruncate();

                await store.set(regenerateWithEditedPromptAtom, {
                    runId: "b",
                    editedPrompt: { content: "rewritten" },
                });

                expect(truncateMock).toHaveBeenCalledWith("thread-1", ["b"], "a");
                expect(connectMock).not.toHaveBeenCalled();
                expect(cancelMock).not.toHaveBeenCalled();
                expect(threadRunIds()).toHaveLength(2);
                expect(threadRunIds()[0]).toBe("a");
                expect(lastRun().status).toBe("canceled");
                expect(lastRun().user_prompt.content).toBe("rewritten");
                expect(store.get(activeRunAtom)).toBeNull();
                expect(store.get(isWSChatPendingAtom)).toBe(false);
                expect(store.get(retryPendingRunIdAtom)).toBeNull();
                expect(currentWriter(shownSession())).toBeUndefined();
            });

            it("logs a Stop pressed while the replacement connects as a cancellation, not as an unexpected error", async () => {
                const { logger } = await import('@beaver/agent-core/platform/logger');
                truncateMock.mockResolvedValue(okReport(["b"]));
                connectMock.mockImplementationOnce(async () => {
                    await store.set(closeWSConnectionAtom);
                    throw Object.assign(new Error("Chat operation is no longer current"), { code: "thread_operation_canceled" });
                });
                vi.mocked(logger).mockClear();

                await store.set(regenerateFromRunAtom, { runId: "b" });

                expect(connectMock).toHaveBeenCalled();
                const messages = vi.mocked(logger).mock.calls.map((call) => String(call[0]));
                expect(messages.some((message) => message.includes("Unexpected error"))).toBe(false);
                expect(messages.some((message) => message.endsWith(": canceled"))).toBe(true);
            });

            it("keeps a retried prompt as a stopped message when the only turn is removed", async () => {
                chatStore().set(threadRunsAtom, [makeRun("b")]);
                stopDuringTruncate();

                await store.set(regenerateFromRunAtom, { runId: "b" });

                expect(truncateMock).toHaveBeenCalledWith("thread-1", ["b"], null);
                expect(connectMock).not.toHaveBeenCalled();
                expect(threadRunIds()).toHaveLength(1);
                expect(lastRun().id).not.toBe("b");
                expect(lastRun().status).toBe("canceled");
                expect(lastRun().user_prompt.content).toBe("prompt for b");
            });

            it("finishes the confirmed undo before applying a Stop pressed during it", async () => {
                chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit("edit", "b")]);
                promptConfirmMock.mockReturnValue(0);
                truncateMock.mockResolvedValue(okReport(["b"]));
                undoEditMetadataMock.mockImplementation(async () => {
                    await store.set(closeWSConnectionAtom);
                });

                await store.set(regenerateFromRunAtom, { runId: "b" });

                expect(undoEditMetadataMock).toHaveBeenCalledOnce();
                expect(store.get(threadAgentActionsAtom)).toEqual([]);
                expect(connectMock).not.toHaveBeenCalled();
                expect(lastRun().status).toBe("canceled");
            });

            it("leaves history intact when the server refuses the removal", async () => {
                stopDuringTruncate(refusedReport(["b"]));

                await store.set(regenerateWithEditedPromptAtom, {
                    runId: "b",
                    editedPrompt: { content: "rewritten" },
                });

                expect(connectMock).not.toHaveBeenCalled();
                expect(threadRunIds()).toEqual(["a", "b"]);
                expect(store.get(isWSChatPendingAtom)).toBe(false);
                expect(store.get(retryPendingRunIdAtom)).toBeNull();
            });

            it("keeps an automatic retry's prompt as a stopped message", async () => {
                chatStore().set(threadRunsAtom, [makeRun("a"), makeRun("b", { status: "error" })]);
                stopDuringTruncate();

                await store.set(autoRetryErroredRunAtom, "b");

                expect(truncateMock).toHaveBeenCalledWith("thread-1", ["b"], "a");
                expect(connectMock).not.toHaveBeenCalled();
                expect(cancelMock).not.toHaveBeenCalled();
                expect(threadRunIds()).toHaveLength(2);
                expect(lastRun().status).toBe("canceled");
                expect(lastRun().user_prompt.content).toBe("prompt for b");
                expect(store.get(isWSChatPendingAtom)).toBe(false);
                expect(store.get(retryPendingRunIdAtom)).toBeNull();
            });

            it("still stops a retry immediately before its removal is sent", async () => {
                // The first read is the writer's admission check; the second is
                // the retry's settlement read, made while it holds the lock.
                let settle!: (value: any) => void;
                const settled = historyMock.getMockImplementation()!;
                historyMock
                    .mockImplementationOnce(settled)
                    .mockImplementationOnce(() => new Promise(resolve => { settle = resolve; }));
                const pending = store.set(regenerateFromRunAtom, { runId: "b" });
                await vi.waitFor(() => expect(historyMock).toHaveBeenCalledTimes(2));
                expect(store.get(retryPendingRunIdAtom)).toBe("b");

                await store.set(closeWSConnectionAtom);
                expect(store.get(retryPendingRunIdAtom)).toBeNull();
                expect(store.get(isWSChatPendingAtom)).toBe(false);
                settle({ tail_run_id: "b", activity: { state: "idle", run_id: null } });
                await pending;

                expect(truncateMock).not.toHaveBeenCalled();
                expect(connectMock).not.toHaveBeenCalled();
                expect(threadRunIds()).toEqual(["a", "b"]);
            });
        });
    });

    it("restores only the normal send that receives an admission conflict", async () => {
        initializeWindowRuntime({ id: LOCAL_WINDOW_ID, status: "ready", hostWindow: Zotero.getMainWindow() } as any);
        store.set(currentMessageContentAtom, "original draft");
        await store.set(sendWSMessageAtom, "expanded prompt", { fromComposer: true });
        const callbacks = connectMock.mock.calls.at(-1)![1];
        expect(store.get(currentMessageContentAtom)).toBe("");
        callbacks.onError({ type: "thread_tail_mismatch", run_id: store.get(activeRunAtom)!.id, error: "Changed" });
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        // Given back to its chat, which the window shows: back in the box.
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(store.get(currentMessageContentAtom)).toBe("original draft");
    });
    it.each(["another run is shown", "an ordinary error settled it", "a Stop settled it"])("gives nothing back on a refusal once %s", async (transition) => {
        store.set(currentMessageContentAtom, "original draft");
        await store.set(sendWSMessageAtom, "expanded prompt", { fromComposer: true });
        const callbacks = connectMock.mock.calls.at(-1)![1];
        const runId = store.get(activeRunAtom)!.id;
        const refused = vi.spyOn(shownSession().hooks!.messages, "refusedByServer");
        if (transition === "another run is shown") chatStore().set(activeRunAtom, makeRun("different", { status: "in_progress" }));
        if (transition === "an ordinary error settled it") callbacks.onError({ type: "server_error", run_id: runId, error: "Failed" });
        if (transition === "a Stop settled it") await store.set(closeWSConnectionAtom);
        await new Promise((resolve) => setTimeout(resolve, 0));
        callbacks.onError({ type: "thread_tail_mismatch", run_id: runId, error: "Changed" });
        expect(refused).not.toHaveBeenCalled();
    });

    describe('new-run continuation offers', () => {
        function offeredRun() {
            return makeRun('batch-run', {
                continuation: {
                    kind: 'batch_next_tranche',
                    mode: 'new_run',
                    prompt: 'Continue with the next tranche of tagging papers.',
                    title: 'Continue batch job',
                    message: '100 items handled; 374 remained.',
                    continue_label: 'Continue with the next tranche',
                    payload: { batch_id: 'b1' },
                },
            });
        }

        it('sends the persisted prompt as a normal message and preserves the completed run', async () => {
            const run = offeredRun();
            chatStore().set(activeRunAtom, run);

            await store.set(resumeFromRunAtom, {
                runId: run.id, userMessage: 'Only use existing tags.',
            });

            const request = sentRequest();
            expect(request.user_prompt.content).toBe(
                `${run.continuation!.prompt}\n\nOnly use existing tags.`,
            );
            expect(request.user_prompt.is_resume).toBe(false);
            expect(request.user_prompt.resumes_run_id).toBeUndefined();
            expect(request.user_prompt.resume_trigger).toBeUndefined();
            expect(request.user_prompt.continuation).toEqual({
                kind: 'batch_next_tranche', payload: { batch_id: 'b1' },
            });
            expect(threadRunIds()).toContain(run.id);
            expect(truncateMock).not.toHaveBeenCalled();
            expect(store.get(activeRunAtom)?.user_prompt.content).toBe(request.user_prompt.content);

            await store.set(resumeFromRunAtom, run.id);
            expect(connectMock).toHaveBeenCalledTimes(1);
        });

        it.each([false, true])('preserves composer input when connection failure is %s', async (fails) => {
            const run = offeredRun();
            chatStore().set(threadRunsAtom, [run]);
            const draft = 'My unrelated follow-up';
            const items = [{ id: 1 }, { id: 2 }] as any;
            const reader = { id: 3 } as any;
            const filters = { libraryIds: [1], collectionIds: [], tagSelections: [] };
            store.set(currentMessageContentAtom, draft);
            store.set(currentMessageItemsAtom, items);
            store.set(currentMessageFiltersAtom, filters);
            store.set(currentReaderAttachmentAtom, reader);
            if (fails) connectMock.mockRejectedValue(new Error('connection failed'));
            try {
                await store.set(resumeFromRunAtom, run.id);
                const request = sentRequest();
                expect(request.user_prompt.attachments).toBeUndefined();
                expect(request.user_prompt.filters).toBeUndefined();
                expect(store.get(currentMessageContentAtom)).toBe(draft);
                expect(store.get(currentMessageItemsAtom)).toBe(items);
                expect(store.get(currentMessageFiltersAtom)).toBe(filters);
                expect(store.get(currentReaderAttachmentAtom)).toBe(reader);
            } finally {
                store.set(currentMessageContentAtom, '');
                store.set(currentMessageItemsAtom, []);
                store.set(currentMessageFiltersAtom, { libraryIds: [], collectionIds: [], tagSelections: [] });
                store.set(currentReaderAttachmentAtom, null);
            }
        });

        it('submits an offer reloaded from thread history', async () => {
            const run = JSON.parse(JSON.stringify(offeredRun()));
            chatStore().set(threadRunsAtom, [run]);
            await store.set(resumeFromRunAtom, run.id);
            expect(sentRequest().user_prompt.content).toBe(run.continuation.prompt);
        });

        it('does not submit an offer from an earlier run', async () => {
            const run = offeredRun();
            chatStore().set(threadRunsAtom, [run, makeRun('later-run')]);
            await store.set(resumeFromRunAtom, run.id);
            expect(connectMock).not.toHaveBeenCalled();
        });

        it('does not fall back to resume when the new-run prompt is missing', async () => {
            const run = offeredRun();
            delete run.continuation!.prompt;
            chatStore().set(threadRunsAtom, [run]);
            await store.set(resumeFromRunAtom, run.id);
            expect(connectMock).not.toHaveBeenCalled();
        });

        it('keeps approval-timeout offers on the resume path', async () => {
            const run = offeredRun();
            run.continuation = {
                ...run.continuation!, kind: 'batch_approval', mode: 'resume', prompt: null,
            };
            chatStore().set(threadRunsAtom, [run]);
            await store.set(resumeFromRunAtom, run.id);
            expect(sentRequest().user_prompt.is_resume).toBe(true);
            expect(sentRequest().user_prompt.resumes_run_id).toBe(run.id);
            expect(sentRequest().user_prompt.content).toBe('');
        });
    });

    it('cancel in the confirm dialog aborts with no POST and no local change', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit('act-1', 'b')]);
        promptConfirmMock.mockReturnValue(1); // cancel

        await store.set(regenerateFromRunAtom, { runId: 'b' });

        expect(promptConfirmMock).toHaveBeenCalled();
        expect(truncateMock).not.toHaveBeenCalled();
        expect(connectMock).not.toHaveBeenCalled();
        expect(threadRunIds()).toEqual(['a', 'b']);
        expect(store.get(threadAgentActionsAtom)).toHaveLength(1);
        expect(store.get(isWSChatPendingAtom)).toBe(false);
    });

    it('retrying the first turn stops and removes its streaming follow-up before sending', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a')]);
        chatStore().set(activeRunAtom, makeRun('b', { status: 'in_progress' }));
        chatStore().set(isWSChatPendingAtom, true);
        chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit('act-b', 'b')]);
        chatStore().set(citationsAtom, [{ run_id: 'b' } as any]);
        promptConfirmMock.mockReturnValue(0);
        truncateMock.mockImplementation(async (_thread, ids, tail) => {
            expect(cancelMock).toHaveBeenCalledOnce();
            expect(store.get(activeRunAtom)).toBeNull();
            expect(ids).toEqual(['a', 'b']);
            expect(tail).toBeNull();
            return okReport(ids);
        });

        await store.set(regenerateFromRunAtom, { runId: 'a' });

        expect(truncateMock).toHaveBeenCalledOnce();
        expect(undoEditMetadataMock).toHaveBeenCalledOnce();
        expect(threadRunIds()).toEqual([]);
        expect(store.get(threadAgentActionsAtom)).toEqual([]);
        expect(store.get(citationsAtom)).toEqual([]);
        expect(sentRequest().user_prompt.content).toBe('prompt for a');
        expect(loadThreadRunsMock).not.toHaveBeenCalled();
        expect(popupTitles()).not.toContain('This chat was updated elsewhere');
        expect(promptConfirmMock).toHaveBeenCalledOnce();
    });

    it('retains the stopped follow-up when truncation fails', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a')]);
        chatStore().set(activeRunAtom, makeRun('b', { status: 'in_progress' }));
        chatStore().set(isWSChatPendingAtom, true);
        truncateMock.mockRejectedValue(new Error('network down'));

        await store.set(regenerateFromRunAtom, { runId: 'a' });

        expect(threadRunIds()).toEqual(['a', 'b']);
        expect(store.get(threadRunsAtom)[1].status).toBe('canceled');
        expect(store.get(activeRunAtom)).toBeNull();
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        expect(connectMock).not.toHaveBeenCalled();
    });

    it('a failed POST is a popup over an intact thread', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b'), makeRun('c')]);
        chatStore().set(citationsAtom, [{ run_id: 'c' } as any]);
        truncateMock.mockRejectedValue(new Error('network down'));

        await store.set(regenerateFromRunAtom, { runId: 'b' });

        expect(truncateMock).toHaveBeenCalledWith('thread-1', ['b', 'c'], 'a');
        expect(connectMock).not.toHaveBeenCalled();
        // Nothing moved: runs, citations, and the loading flags are untouched.
        expect(threadRunIds()).toEqual(['a', 'b', 'c']);
        expect(store.get(citationsAtom)).toHaveLength(1);
        expect(store.get(isWSChatPendingAtom)).toBe(false);
        expect(store.get(retryPendingRunIdAtom)).toBeNull();
        expect(popupTitles()).toContain('Retry failed');
    });

    it('shows the retry loading state exactly while the removal commits', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        truncateMock.mockImplementation(async () => {
            // The clicked run's retry is pending during the POST — this is
            // what the retry buttons render their spinner from.
            expect(store.get(retryPendingRunIdAtom)).toBe('b');
            expect(store.get(isWSChatPendingAtom)).toBe(true);
            return okReport(['b']);
        });

        await store.set(regenerateFromRunAtom, { runId: 'b' });

        // Cleared once the replacement run shell took over.
        expect(store.get(retryPendingRunIdAtom)).toBeNull();
        expect(connectMock).toHaveBeenCalled();
    });

    it("a refusal preserves history and requires an explicit refresh", async () => {
        const runs = [makeRun('a'), makeRun('b'), makeRun('c')];
        chatStore().set(threadRunsAtom, runs);
        truncateMock.mockResolvedValue(refusedReport(['b', 'c']));
        // The reload serves the server's copy of the thread whole.
        loadThreadRunsMock.mockResolvedValue({ runs, citations: [], agentActions: [] });

        await store.set(regenerateFromRunAtom, { runId: 'b' });

        expect(connectMock).not.toHaveBeenCalled();
        expect(popupTitles()).toContain('This chat was updated elsewhere');
        // The thread was reloaded rather than truncated.
        expect(loadThreadRunsMock).not.toHaveBeenCalled();
        expect(threadRunIds()).toEqual(['a', 'b', 'c']);
        expect(store.get(isWSChatPendingAtom)).toBe(false);
    });

    it('a tail mismatch is handled like any other refusal', async () => {
        // The stale-retry case: another client already replaced the named
        // runs, so the names match nothing but the surviving tail differs.
        const runs = [makeRun('a'), makeRun('b')];
        chatStore().set(threadRunsAtom, runs);
        truncateMock.mockResolvedValue(refusedReport([], 'tail_mismatch'));
        loadThreadRunsMock.mockResolvedValue({ runs, citations: [], agentActions: [] });

        await store.set(regenerateFromRunAtom, { runId: 'b' });

        expect(connectMock).not.toHaveBeenCalled();
        expect(popupTitles()).toContain('This chat was updated elsewhere');
        expect(loadThreadRunsMock).not.toHaveBeenCalled();
        expect(threadRunIds()).toEqual(['a', 'b']);
    });

    it('offers to undo an applied duplicate merge and undoes it on confirm', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        const merge = makeAppliedMerge('merge-1', 'b');
        chatStore().set(threadAgentActionsAtom, [merge]);
        promptConfirmMock.mockReturnValue(0); // Undo && Retry
        truncateMock.mockImplementation(async (_thread, ids) => okReport(ids));

        await store.set(regenerateFromRunAtom, { runId: 'b' });

        expect(promptConfirmMock).toHaveBeenCalledOnce();
        expect(promptConfirmMock.mock.calls[0][0].text).toContain('1 duplicate merge');
        expect(undoMergeItemsMock).toHaveBeenCalledWith(merge);
        expect(threadRunIds()).toEqual(['a']);
    });

    describe('table changes', () => {
        /** A run whose create_table call returned a table record. */
        function makeTableRun(id: string): AgentRun {
            return makeRun(id, {
                model_messages: [
                    {
                        kind: 'response',
                        parts: [{ part_kind: 'tool-call', tool_name: 'create_table', tool_call_id: 'tc-1', args: {} }],
                    },
                    {
                        kind: 'request',
                        parts: [{
                            part_kind: 'tool-return',
                            tool_name: 'create_table',
                            tool_call_id: 'tc-1',
                            content: { ok: true },
                            metadata: {
                                view: {
                                    view_type: 'table',
                                    record: { reference: { kind: 'table', key: 'TABLE001', title: 'Effect sizes' } },
                                },
                            },
                        }],
                    },
                ],
            } as any);
        }

        const TABLES_NOTE = 'This response created or filled tables. Retrying leaves those tables unchanged, '
            + 'but Beaver might create or fill a table again.';

        it('notes that tables are kept when the dialog lists other changes', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeTableRun('b')]);
            chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit('edit-1', 'b')]);
            truncateMock.mockImplementation(async (_thread, ids) => okReport(ids));

            await store.set(regenerateFromRunAtom, { runId: 'b' });

            expect(promptConfirmMock).toHaveBeenCalledOnce();
            const text: string = promptConfirmMock.mock.calls[0][0].text;
            expect(text).toContain('1 metadata edit');
            expect(text).toContain(TABLES_NOTE);
        });

        it('leaves the note out when no removed run wrote a table', async () => {
            // The kept run wrote a table; only the removed runs count.
            chatStore().set(threadRunsAtom, [makeTableRun('a'), makeRun('b')]);
            chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit('edit-1', 'b')]);
            truncateMock.mockImplementation(async (_thread, ids) => okReport(ids));

            await store.set(regenerateFromRunAtom, { runId: 'b' });

            expect(promptConfirmMock.mock.calls[0][0].text).not.toContain('tables');
        });

        it('asks before retrying a response whose only changes are to tables', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeTableRun('b')]);
            truncateMock.mockImplementation(async (_thread, ids) => okReport(ids));
            promptConfirmMock.mockReturnValue(0); // 'Retry'

            await store.set(regenerateFromRunAtom, { runId: 'b' });

            expect(promptConfirmMock).toHaveBeenCalledOnce();
            const options = promptConfirmMock.mock.calls[0][0];
            expect(options.text).toContain(TABLES_NOTE);
            expect(options.text).not.toMatch(/credit|cost/i);
            expect(options.button0).toBe('Retry');
            expect(options.button2).toBeUndefined();
            expect(connectMock).toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a']);
        });

        it('leaves the thread intact when that confirmation is canceled', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeTableRun('b')]);
            promptConfirmMock.mockReturnValue(1); // cancel, also Escape

            await store.set(regenerateFromRunAtom, { runId: 'b' });

            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a', 'b']);
            expect(store.get(isWSChatPendingAtom)).toBe(false);
        });
    });

    describe('a failed answer to a parked run\'s cards', () => {
        const ANSWER = { type: 'ask_user_question_response', question_id: 'q-1', answers: ['Yes'] };
        const JOB_ANSWER = { type: 'job_wait_response', request_id: 'resume-tc-job', job_id: 'job-1', status: 'done', result: { kind: 'table_fill' } };

        /** A run that parked on a question and a fill, after writing a table. */
        function makeParkedRun(id: string): AgentRun {
            const deferral = (toolCallId: string, kind: string) => ({
                kind, tool_call_id: toolCallId, tool_name: kind, correlation_id: `corr-${toolCallId}`,
                request: { toolcall_id: toolCallId, question_id: 'q-1' },
            });
            return makeRun(id, {
                status: 'parked',
                model_messages: [
                    { kind: 'response', parts: [{ part_kind: 'tool-call', tool_name: 'create_table', tool_call_id: 'tc-create', args: {} }] },
                    {
                        kind: 'request',
                        parts: [{
                            part_kind: 'tool-return', tool_name: 'create_table', tool_call_id: 'tc-create', content: { ok: true },
                            metadata: { view: { view_type: 'table', record: { reference: { kind: 'table', key: 'TABLE001', title: 'Papers' } } } },
                        }],
                    },
                    {
                        kind: 'response',
                        parts: [
                            { part_kind: 'tool-call', tool_name: 'ask_user_question', tool_call_id: 'tc-q', args: {} },
                            { part_kind: 'tool-call', tool_name: 'fill_table', tool_call_id: 'tc-job', args: {} },
                        ],
                    },
                ],
                parked: {
                    version: 1, parked_at: '2026-11-28T10:00:00Z', reason: 'timeout',
                    requests: [deferral('tc-q', 'ask_user_question'), deferral('tc-job', 'table_fill')],
                },
            } as any);
        }

        function makeAnswerRun(id: string, deferredResults: Record<string, any>): AgentRun {
            return makeRun(id, {
                status: 'error',
                error: { type: 'authentication_error', message: '401' },
                user_prompt: { content: '', resumes_run_id: 'parked', deferred_results: deferredResults },
            } as any);
        }

        beforeEach(() => {
            truncateMock.mockImplementation(async (_thread, ids) => okReport(ids));
            (Zotero as any).Beaver.tableFills = { sendable: () => true, agent: { resendAnswer: (answer: unknown) => answer } };
        });

        it('Retry starts the whole response over, after asking about its table', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeParkedRun('parked'), makeAnswerRun('answer', { 'tc-q': ANSWER })]);
            promptConfirmMock.mockReturnValue(0); // Retry

            await store.set(regenerateFromRunAtom, { runId: 'answer' });

            expect(promptConfirmMock.mock.calls[0][0].text).toContain('created or filled tables');
            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['parked', 'answer'], 'a');
            expect(sentRequest().user_prompt).toEqual({ content: 'prompt for parked' });
        });

        it('Retry of a response that finished after its cards starts it over', async () => {
            const answer = { ...makeAnswerRun('answer', { 'tc-q': ANSWER }), status: 'completed', error: undefined } as AgentRun;
            chatStore().set(threadRunsAtom, [makeRun('a'), makeParkedRun('parked'), answer]);
            promptConfirmMock.mockReturnValue(0); // Retry

            await store.set(regenerateFromRunAtom, { runId: 'answer' });

            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['parked', 'answer'], 'a');
            expect(sentRequest().user_prompt.content).toBe('prompt for parked');
        });

        it('Resume removes only the answer and sends it to the parked run again', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeParkedRun('parked'), makeAnswerRun('answer', { 'tc-q': ANSWER })]);

            await store.set(resumeFromRunAtom, { runId: 'answer' });

            // The parked run wrote a table, but it is not removed: no dialog.
            expect(promptConfirmMock).not.toHaveBeenCalled();
            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['answer'], 'parked');
            expect(threadRunIds()).toEqual(['a', 'parked']);
            const request = sentRequest();
            expect(request.expected_tail_run_id).toBe('parked');
            expect(request.retry_trigger).toBe('user');
            expect(request.user_prompt).toEqual({ content: '', deferred_results: { 'tc-q': ANSWER }, resumes_run_id: 'parked' });
        });

        it('asks first when the failed answer created the table its approval was for', async () => {
            // The answer approved a create_table call parked with the question; it
            // may have run before the answer failed.
            const answer = makeAnswerRun('answer', { 'tc-q': ANSWER, 'tc-approved': { type: 'table_card_response', card_id: 'card-1', approved: true } });
            const parked = makeParkedRun('parked');
            (parked.model_messages[2] as any).parts.push({ part_kind: 'tool-call', tool_name: 'create_table', tool_call_id: 'tc-approved', args: {} });
            chatStore().set(threadRunsAtom, [makeRun('a'), parked, answer]);
            promptConfirmMock.mockReturnValue(1); // cancel

            await store.set(resumeFromRunAtom, { runId: 'answer' });

            expect(promptConfirmMock).toHaveBeenCalledOnce();
            expect(promptConfirmMock.mock.calls[0][0].text).toContain('created or filled tables');
            expect(truncateMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a', 'parked', 'answer']);
        });

        it('resumes from the answer when the continuation of it failed too', async () => {
            const continuation = makeRun('continued', {
                status: 'error',
                user_prompt: { content: '', is_resume: true, resumes_run_id: 'answer' },
            });
            chatStore().set(threadRunsAtom, [
                makeRun('a'), makeParkedRun('parked'), makeAnswerRun('answer', { 'tc-q': ANSWER }), continuation,
            ]);

            await store.set(resumeFromRunAtom, { runId: 'continued' });

            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['answer', 'continued'], 'parked');
            expect(sentRequest().user_prompt.deferred_results).toEqual({ 'tc-q': ANSWER });
            expect(sentRequest().user_prompt.resumes_run_id).toBe('parked');
        });

        it('sends a fill result again as it may leave the device now', async () => {
            const resendAnswer = vi.fn((answer: any) => ({ ...answer, result: { kind: 'table_fill', refiltered: true } }));
            (Zotero as any).Beaver.tableFills = { sendable: () => true, agent: { resendAnswer } };
            chatStore().set(threadRunsAtom, [makeRun('a'), makeParkedRun('parked'), makeAnswerRun('answer', { 'tc-job': JOB_ANSWER })]);

            await store.set(resumeFromRunAtom, { runId: 'answer' });

            expect(resendAnswer).toHaveBeenCalledWith(JOB_ANSWER);
            expect(sentRequest().user_prompt.deferred_results['tc-job'].result).toEqual({ kind: 'table_fill', refiltered: true });
        });

        it('leaves out an answer that names an item of a library excluded since, keeping its card open', async () => {
            const EXCLUDED = { type: 'table_card_response', card_id: 'card-1', approved: true, sources: [{ type: 'items', ids: ['g7-EXCLUDED'] }] };
            (Zotero as any).Beaver.tableFills.sendable = (value: unknown) => !JSON.stringify(value).includes('g7-');
            chatStore().set(threadRunsAtom, [makeRun('a'), makeParkedRun('parked'), makeAnswerRun('answer', { 'tc-q': ANSWER, 'tc-job': EXCLUDED })]);

            await store.set(resumeFromRunAtom, { runId: 'answer' });

            expect(sentRequest().user_prompt.deferred_results).toEqual({ 'tc-q': ANSWER });
            expect(JSON.stringify(sentRequest())).not.toContain('g7-EXCLUDED');
        });

        it('refuses while an action of the answer it removes is being written, not one of the parked run it keeps', async () => {
            const continuation = makeRun('continued', {
                status: 'error',
                user_prompt: { content: '', is_resume: true, resumes_run_id: 'answer' },
            });
            chatStore().set(threadRunsAtom, [
                makeRun('a'), makeParkedRun('parked'), makeAnswerRun('answer', { 'tc-q': ANSWER }), continuation,
            ]);
            chatStore().set(threadAgentActionsAtom, [
                { ...makeAppliedMetadataEdit('act-parked', 'parked'), status: 'pending' },
                { ...makeAppliedMetadataEdit('act-answer', 'answer'), status: 'pending' },
            ]);
            chatStore().set(agentActionsInProgressAtom, new Set(['act-answer']));

            expect(await store.set(resumeFromRunAtom, { runId: 'continued' })).toBe('refused');
            expect(truncateMock).not.toHaveBeenCalled();
            expect(popupTitles()).toContain('Changes in progress');

            chatStore().set(agentActionsInProgressAtom, new Set(['act-parked']));
            expect(await store.set(resumeFromRunAtom, { runId: 'continued' })).toBe('done');
            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['answer', 'continued'], 'parked');
            chatStore().set(agentActionsInProgressAtom, new Set());
        });

        it('leaves a later response alone when asked to resume an earlier failed answer', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeParkedRun('parked'), makeAnswerRun('answer', { 'tc-q': ANSWER }), makeRun('later')]);

            await store.set(resumeFromRunAtom, { runId: 'answer' });

            expect(truncateMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a', 'parked', 'answer', 'later']);
        });

        it('does nothing when the parked run is no longer open', async () => {
            const closed = { ...makeParkedRun('parked'), status: 'completed', parked: undefined } as AgentRun;
            chatStore().set(threadRunsAtom, [makeRun('a'), closed, makeAnswerRun('answer', { 'tc-q': ANSWER })]);

            await store.set(resumeFromRunAtom, { runId: 'answer' });

            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a', 'parked', 'answer']);
        });

        it('refuses, removing nothing, when no answer may be sent again', async () => {
            (Zotero as any).Beaver.tableFills.sendable = () => false;
            chatStore().set(threadRunsAtom, [makeRun('a'), makeParkedRun('parked'), makeAnswerRun('answer', { 'tc-q': ANSWER })]);

            await store.set(resumeFromRunAtom, { runId: 'answer' });

            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a', 'parked', 'answer']);
            expect(popupTitles()).toContain('Cannot try again');
            expect(store.get(isWSChatPendingAtom)).toBe(false);
            expect(store.get(retryPendingRunIdAtom)).toBeNull();
        });
    });

    it('undoes a merge in reverse order with the other applied actions', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        const edit = { ...makeAppliedMetadataEdit('edit-1', 'b'), created_at: '2026-10-02T10:00:01Z' };
        chatStore().set(threadAgentActionsAtom, [makeAppliedMerge('merge-1', 'b', '2026-10-02T10:00:00Z'), edit]);
        promptConfirmMock.mockReturnValue(0); // Undo && Retry
        truncateMock.mockImplementation(async (_thread, ids) => okReport(ids));
        const order: string[] = [];
        undoEditMetadataMock.mockImplementation(async () => { order.push('edit'); });
        undoMergeItemsMock.mockImplementation(async () => { order.push('merge'); });

        await store.set(regenerateFromRunAtom, { runId: 'b' });

        expect(order).toEqual(['edit', 'merge']);
    });

    it('on success the order is POST, undo, local removal, then send', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b'), makeRun('c')]);
        chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit('act-1', 'b')]);
        promptConfirmMock.mockReturnValue(0); // Undo && Retry

        const order: string[] = [];
        truncateMock.mockImplementation(async () => {
            order.push('truncate');
            // The confirm dialog precedes the POST (consent before commit).
            expect(promptConfirmMock).toHaveBeenCalled();
            return okReport(['b', 'c']);
        });
        undoEditMetadataMock.mockImplementation(async () => {
            order.push('undo');
            // The undo executes after the POST but before the local removal.
            expect(threadRunIds()).toEqual(['a', 'b', 'c']);
        });
        connectMock.mockImplementation(async () => {
            order.push('send');
        });

        await store.set(regenerateFromRunAtom, { runId: 'b' });

        expect(order).toEqual(['truncate', 'undo', 'send']);
        expect(threadRunIds()).toEqual(['a']);
        expect(store.get(threadAgentActionsAtom)).toHaveLength(0);

        // The replacement is an ordinary run request: no retry anchors, no
        // thread-state assertion.
        const request = sentRequest();
        expect(request.user_prompt.content).toBe('prompt for b');
        expect(request.retry_run_id).toBeUndefined();
        expect(request.retry_keep_run_ids).toBeUndefined();
        expect(request.thread_run_ids).toBeUndefined();
    });

    it('edit-and-retry shares the flow and sends the edited prompt', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b'), makeRun('c')]);
        truncateMock.mockResolvedValue(okReport(['b', 'c']));

        await store.set(regenerateWithEditedPromptAtom, {
            runId: 'b',
            editedPrompt: { content: 'rewritten' },
        });

        expect(truncateMock).toHaveBeenCalledWith('thread-1', ['b', 'c'], 'a');
        expect(threadRunIds()).toEqual(['a']);
        const request = sentRequest();
        expect(request.user_prompt.content).toBe('rewritten');
        expect(request.retry_run_id).toBeUndefined();
        expect(request.thread_run_ids).toBeUndefined();
    });

    it('marks a user retry as user-initiated, and an edited prompt as neither', async () => {
        // The trigger says a person asked for this retry. An edited prompt is
        // a new question, not a retry, so it carries no trigger at all.
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        truncateMock.mockResolvedValue(okReport(['b']));

        await store.set(regenerateFromRunAtom, { runId: 'b' });
        expect(sentRequest().retry_trigger).toBe('user');

        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        chatStore().set(isWSChatPendingAtom, false);
        await store.set(regenerateWithEditedPromptAtom, {
            runId: 'b',
            editedPrompt: { content: 'rewritten' },
        });
        expect(sentRequest().retry_trigger).toBeUndefined();
    });

    it('keeps the feature task a message was sent for across successive retries', async () => {
        // The task travels on the stored prompt, so every retry that rebuilds
        // from it, including a retry of a retry, sends it again.
        const prompt = { content: '/table neighborhood effects', feature_task: 'research_table' };
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b', { user_prompt: prompt })]);
        truncateMock.mockResolvedValue(okReport(['b']));
        await store.set(regenerateFromRunAtom, { runId: 'b' });
        expect(sentRequest().user_prompt.feature_task).toBe('research_table');

        const replacement = store.get(activeRunAtom)!;
        expect(replacement.user_prompt.feature_task).toBe('research_table');
        chatStore().set(activeRunAtom, null);
        chatStore().set(threadRunsAtom, [makeRun('a'), { ...replacement, status: 'error' }]);
        chatStore().set(isWSChatPendingAtom, false);
        truncateMock.mockResolvedValue(okReport([replacement.id]));
        await store.set(regenerateFromRunAtom, { runId: replacement.id });
        expect(sentRequest().user_prompt.feature_task).toBe('research_table');
    });

    it('folds a terminal active run into the dialog and the POSTed removal', async () => {
        // A run that errored without a terminal `done` sits in the active
        // slot; its applied actions must reach the confirm dialog and its ID
        // the POSTed removed set (the backend persisted it).
        chatStore().set(threadRunsAtom, [makeRun('a')]);
        chatStore().set(activeRunAtom, makeRun('failed', { status: 'error' }));
        chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit('act-1', 'failed')]);
        promptConfirmMock.mockReturnValue(2); // Retry without undoing
        truncateMock.mockResolvedValue(okReport(['failed']));

        await store.set(regenerateFromRunAtom, { runId: 'failed' });

        // The dialog listed the failed run's applied action.
        expect(promptConfirmMock).toHaveBeenCalled();
        expect(promptConfirmMock.mock.calls[0][0].text).toContain('1 metadata edit');
        // The POST named the failed run.
        expect(truncateMock).toHaveBeenCalledWith('thread-1', ['failed'], 'a');
        expect(undoEditMetadataMock).not.toHaveBeenCalled();
        expect(threadRunIds()).toEqual(['a']);
        expect(sentRequest().user_prompt.content).toBe('prompt for failed');
    });

    it('retrying the first run names the whole thread', async () => {
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
        truncateMock.mockResolvedValue(okReport(['a', 'b']));

        await store.set(regenerateFromRunAtom, { runId: 'a' });

        expect(truncateMock).toHaveBeenCalledWith('thread-1', ['a', 'b'], null);
        expect(threadRunIds()).toEqual([]);
        expect(sentRequest().user_prompt.content).toBe('prompt for a');
    });

    describe.each([
        ['an unknown attachment', { attachments: [{ type: 'excerpt', text: 'private' }] }],
        ['a document', { document: { text: 'private' } }],
        ['foreign application state', { application_state: { kind: 'editor' } }],
    ] as const)('retry with %s', (_, context) => {
        it.each(['automatic', 'manual', 'edit'])('preserves history and actions on %s retry', async mode => {
            const prompt = { content: 'Explain', ...context } as unknown as AgentRun['user_prompt'];
            chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('failed', {
                status: 'error', user_prompt: mode === 'edit' ? { content: 'original' } : prompt,
            })]);
            chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit('act-1', 'failed')]);

            if (mode === 'automatic') await store.set(autoRetryErroredRunAtom, 'failed');
            else if (mode === 'edit') await store.set(regenerateWithEditedPromptAtom, { runId: 'failed', editedPrompt: prompt });
            else await store.set(regenerateFromRunAtom, { runId: 'failed' });

            expect(popupTitles()).toContain('Cannot retry this message');
            expect(threadRunIds()).toEqual(['a', 'failed']);
            expect(promptConfirmMock).not.toHaveBeenCalled();
            expect(undoEditMetadataMock).not.toHaveBeenCalled();
            expect(truncateMock).not.toHaveBeenCalled();
            expect(connectMock).not.toHaveBeenCalled();
            expect(store.get(isWSChatPendingAtom)).toBe(false);
        });
    });

    it.each(['automatic', 'manual'])('keeps the original turn on %s retry when the quoted group is unavailable', async mode => {
        const quote = {
            type: 'quote', source: { library_id: 7, library_ref: 'g42', zotero_key: 'ABCD2345' },
            origin: 'manual', content_kind: 'pdf', text: 'passage', quote_id: crypto.randomUUID(),
        } as const;
        // The old local ID belongs to an accessible library here. It cannot
        // replace the portable identity of the missing group.
        const before = Zotero.Beaver;
        (Zotero as any).Beaver = { ...before, libraryScopeInitialized: true, searchableLibraryIds: [7] };
        onTestFinished(() => { (Zotero as any).Beaver = before; });
        chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('failed', {
            status: 'error', user_prompt: { content: 'Explain', attachments: [quote] },
        })]);
        if (mode === 'automatic') await store.set(autoRetryErroredRunAtom, 'failed');
        else await store.set(regenerateFromRunAtom, { runId: 'failed' });
        expect(threadRunIds()).toEqual(['a', 'failed']);
        expect(truncateMock).not.toHaveBeenCalled();
        expect(connectMock).not.toHaveBeenCalled();
        expect(store.get(isWSChatPendingAtom)).toBe(false);
    });

    describe('auto-retry', () => {
        it('POSTs the failed run without a dialog and restarts from the root prompt', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a')]);
            chatStore().set(activeRunAtom, makeRun('failed', { status: 'error' }));
            // Applied actions stay in place on auto-retry: no dialog, no undo.
            chatStore().set(threadAgentActionsAtom, [makeAppliedMetadataEdit('act-1', 'failed')]);
            truncateMock.mockResolvedValue(okReport(['failed']));

            await store.set(autoRetryErroredRunAtom, 'failed');

            expect(promptConfirmMock).not.toHaveBeenCalled();
            expect(undoEditMetadataMock).not.toHaveBeenCalled();
            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['failed'], 'a');
            expect(threadRunIds()).toEqual(['a']);
            expect(sentRequest().user_prompt.content).toBe('prompt for failed');
        });

        it('removes the whole resume chain, not just the failed resume run', async () => {
            chatStore().set(threadRunsAtom, [
                makeRun('a'),
                makeRun('root', { status: 'error' }),
            ]);
            chatStore().set(activeRunAtom, makeRun('failed', {
                status: 'error',
                user_prompt: { content: '', is_resume: true, resumes_run_id: 'root' },
            }));
            truncateMock.mockResolvedValue(okReport(['root', 'failed']));

            await store.set(autoRetryErroredRunAtom, 'failed');

            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['root', 'failed'], 'a');
            expect(threadRunIds()).toEqual(['a']);
            // The restart preserves the original question from the chain root.
            expect(sentRequest().user_prompt.content).toBe('prompt for root');
        });

        it('a failed POST takes the auto-retry error path with nothing to unwind', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a')]);
            chatStore().set(activeRunAtom, makeRun('failed', { status: 'error' }));
            truncateMock.mockRejectedValue(new Error('network down'));

            await store.set(autoRetryErroredRunAtom, 'failed');

            expect(connectMock).not.toHaveBeenCalled();
            expect(store.get(wsErrorAtom)?.type).toBe('auto_retry_error');
            expect(store.get(isWSChatPendingAtom)).toBe(false);
            expect(store.get(retryPendingRunIdAtom)).toBeNull();
            // Nothing was removed — the failed run is archived into thread
            // history (view coherence), not deleted.
            expect(threadRunIds()).toEqual(['a', 'failed']);
        });

        it('marks itself automatic so the backend can reorder its chain', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a')]);
            chatStore().set(activeRunAtom, makeRun('failed', { status: 'error' }));
            truncateMock.mockResolvedValue(okReport(['failed']));

            await store.set(autoRetryErroredRunAtom, 'failed');

            expect(sentRequest().retry_trigger).toBe('auto');
        });

        it('restarts a first run that died before the thread was named', async () => {
            // The backend never sent a thread event, so nothing is persisted
            // to truncate — but the question still deserves its restart, the
            // same one the user-driven retry would give it.
            chatStore().set(currentThreadIdAtom, null);
            chatStore().set(threadRunsAtom, []);
            chatStore().set(activeRunAtom, makeRun('failed', { status: 'error', thread_id: null as any }));

            await store.set(autoRetryErroredRunAtom, 'failed');

            expect(truncateMock).not.toHaveBeenCalled();
            // The failed run still leaves the local view — there was simply
            // nothing on the server to delete.
            expect(threadRunIds()).toEqual([]);
            const request = sentRequest();
            expect(request.thread_id).toBeNull();
            expect(request.user_prompt.content).toBe('prompt for failed');
            expect(request.retry_trigger).toBe('auto');
        });

        it("an automatic retry conflict preserves history and requires explicit refresh", async () => {
            // The auto-retry raced a rewrite from another client. There is no
            // user decision to retry against unseen history — the UI must
            // show the server's thread, not a generic auto-retry error over
            // the stale local view.
            const serverRuns = [makeRun('a'), makeRun('failed', { status: 'error' })];
            chatStore().set(threadRunsAtom, [makeRun('a')]);
            chatStore().set(activeRunAtom, makeRun('failed', { status: 'error' }));
            truncateMock.mockResolvedValue(refusedReport(['failed']));
            loadThreadRunsMock.mockResolvedValue({ runs: serverRuns, citations: [], agentActions: [] });

            await store.set(autoRetryErroredRunAtom, 'failed');

            expect(connectMock).not.toHaveBeenCalled();
            expect(store.get(wsErrorAtom)).toBeNull();
            expect(popupTitles()).toContain('This chat was updated elsewhere');
            expect(loadThreadRunsMock).not.toHaveBeenCalled();
            expect(store.get(isWSChatPendingAtom)).toBe(false);
            expect(store.get(retryPendingRunIdAtom)).toBeNull();
        });
    });

    describe('the retry lock', () => {
        it('blocks a second retry while another commit is in flight', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b'), makeRun('c')]);
            let resolveTruncate!: (report: unknown) => void;
            truncateMock.mockImplementation(
                () => new Promise((resolve) => { resolveTruncate = resolve; }),
            );

            // Not awaited: the first retry runs synchronously up to its POST.
            const first = store.set(regenerateFromRunAtom, { runId: 'c' });
            expect(store.get(retryPendingRunIdAtom)).toBe('c');

            // Retry controls of other runs are still clickable — the lock is
            // what keeps this from issuing a second, racing truncation.
            await store.set(regenerateFromRunAtom, { runId: 'b' });
            expect(truncateMock).toHaveBeenCalledTimes(1);

            resolveTruncate(okReport(['c']));
            await first;

            expect(threadRunIds()).toEqual(['a', 'b']);
            expect(connectMock).toHaveBeenCalledTimes(1);
            expect(sentRequest().user_prompt.content).toBe('prompt for c');
        });

        it('blocks a send mid-commit even after a stale pending clear', async () => {
            // The failed run's dying socket clears isWSChatPendingAtom after
            // onError dispatched the auto-retry; the retry lock must still
            // block a user send until the commit finishes.
            chatStore().set(threadRunsAtom, [makeRun('a')]);
            chatStore().set(activeRunAtom, makeRun('failed', { status: 'error' }));
            truncateMock.mockImplementation(async () => {
                chatStore().set(isWSChatPendingAtom, false); // the stale clear
                await store.set(sendWSMessageAtom, 'sneaky follow-up');
                expect(connectMock).not.toHaveBeenCalled();
                return okReport(['failed']);
            });

            await store.set(autoRetryErroredRunAtom, 'failed');

            expect(connectMock).toHaveBeenCalledTimes(1);
            expect(sentRequest().user_prompt.content).toBe('prompt for failed');
        });

        it('blocks a resume while a retry commit is in flight', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a')]);
            chatStore().set(activeRunAtom, makeRun('failed', {
                status: 'error',
                error: { type: 'llm_error', message: 'boom', is_resumable: true },
            }));
            chatStore().set(retryPendingRunIdAtom, 'other');

            await store.set(resumeFromRunAtom, 'failed');

            expect(connectMock).not.toHaveBeenCalled();
        });
    });

    describe('an action being applied or undone in a run a retry would remove', () => {
        beforeEach(() => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);
            chatStore().set(threadAgentActionsAtom, [
                { ...makeAppliedMetadataEdit('act-a', 'a'), status: 'pending' },
                { ...makeAppliedMetadataEdit('act-b', 'b'), status: 'pending' },
            ]);
            truncateMock.mockImplementation(async (_thread, ids) => okReport(ids));
        });

        it.each([
            ['Retry', () => store.set(regenerateFromRunAtom, { runId: 'b' })],
            ['an edited message', () => store.set(regenerateWithEditedPromptAtom, { runId: 'b', editedPrompt: { content: 'rewritten' } as any })],
        ])('refuses %s before anything changes, and lets it through once the write ended', async (_name, retry) => {
            chatStore().set(agentActionsInProgressAtom, new Set(['act-b']));

            expect(await retry()).toBe('refused');

            expect(promptConfirmMock).not.toHaveBeenCalled();
            expect(truncateMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a', 'b']);
            expect(store.get(retryPendingRunIdAtom)).toBeNull();
            expect(store.get(isWSChatPendingAtom)).toBe(false);
            expect(popupTitles()).toContain('Changes in progress');

            chatStore().set(agentActionsInProgressAtom, new Set());
            expect(await retry()).toBe('done');
            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['b'], 'a');
        });

        it('refuses a retry of an earlier run, which removes the later one too', async () => {
            chatStore().set(agentActionsInProgressAtom, new Set(['act-b']));

            await store.set(regenerateFromRunAtom, { runId: 'a' });

            expect(truncateMock).not.toHaveBeenCalled();
        });

        it('goes ahead while an action of a run it keeps is being written', async () => {
            chatStore().set(agentActionsInProgressAtom, new Set(['act-a']));

            await store.set(regenerateFromRunAtom, { runId: 'b' });

            expect(truncateMock).toHaveBeenCalledWith('thread-1', ['b'], 'a');
            chatStore().set(agentActionsInProgressAtom, new Set());
        });

        it('starts no Apply, Undo or Reject while a retry commits', async () => {
            let attempt!: Promise<unknown>;
            truncateMock.mockImplementation(async (_thread, ids) => {
                const [pending] = chatStore().get(threadAgentActionsAtom);
                attempt = chatStore().set(sessionApplyAgentActionsAtom, { actions: [pending], runId: 'a' });
                return okReport(ids);
            });

            await store.set(regenerateFromRunAtom, { runId: 'b' });

            expect(await attempt).toEqual({ applied: [], failed: [], inProgress: ['act-a'] });
            expect(chatStore().get(agentActionsInProgressAtom).size).toBe(0);
        });
    });

    describe('search snapshot on replacement runs', () => {
        it.each(['retry', 'resume'] as const)('omits the prior snapshot on %s after search access is lost', async action => {
            const snapshot = { version: 1 as const, libraries: [{ library_ref: 'u', total: 100, indexed: 90, unavailable: 0 }] };
            vi.mocked(getSearchIndexState).mockResolvedValueOnce(snapshot).mockResolvedValue(undefined);
            await store.set(sendWSMessageAtom, 'first message');
            const firstRequest = sentRequest();
            expect(firstRequest.search_index_state).toEqual(snapshot);
            const failed = store.get(activeRunAtom)!;
            chatStore().set(activeRunAtom, { ...failed, status: 'error', error: { type: 'llm_error', message: 'failed', is_resumable: true } });
            chatStore().set(isWSChatPendingAtom, false);
            chatStore().set(threadAdmissionAtom, { threadId: 'thread-1', tailRunId: failed.id, activity: { state: 'idle', run_id: null } });
            historyMock.mockResolvedValue({ runs: [{ ...failed, status: 'error' }], tail_run_id: failed.id, activity: { state: 'idle', run_id: null } });
            truncateMock.mockResolvedValue(okReport([failed.id]));
            if (action === 'retry') await store.set(autoRetryErroredRunAtom, failed.id);
            else await store.set(resumeFromRunAtom, failed.id);
            expect(connectMock).toHaveBeenCalledTimes(2);
            expect(getSearchIndexState).toHaveBeenCalledTimes(2);
            expect(sentRequest()).not.toHaveProperty('search_index_state');
            expect(sentRequest()).not.toBe(firstRequest);
        });
    });

    describe('paths that never truncate', () => {
        it('sends only the explicit reader-action source, without destination reader or note attachments', async () => {
            const source = {
                id: 42, libraryID: 1, key: 'SOURCE',
                isNote: () => false, isRegularItem: () => false,
                isAttachment: () => true, isAnnotation: () => false,
            } as any;
            const previousItems = Zotero.Items;
            Zotero.Items = { loadDataTypes: vi.fn().mockResolvedValue(undefined) } as any;
            const destinationReader = { ...source, id: 99, key: 'DESTINATION' };
            const destinationNote = { ...source, id: 100, key: 'OTHERNOTE', isNote: () => true, loadDataType: vi.fn() };
            store.set(localZoteroLibrariesAtom, [{ library_id: 1 }] as any);
            store.set(currentReaderAttachmentAtom, destinationReader);
            store.set(currentNoteItemAtom, destinationNote);
            // A reader action starts a new chat, whose message box is empty.
            store.set(currentMessageContentAtom, '');
            store.set(currentMessageItemsAtom, [source]);
            store.set(readerActionContextAtom, { item: source, selection: null });
            try {
                store.set(isProfileLoadedAtom, true);
                await store.set(sendWSMessageAtom, 'Explain this annotation');
                expect(store.get(wsErrorAtom)).toBeNull();
                expect(sentRequest().user_prompt.attachments).toEqual([
                    expect.objectContaining({ type: 'source', zotero_key: 'SOURCE' }),
                ]);
                expect(sentRequest().user_prompt.attachments[0]).not.toHaveProperty('include');
                expect(destinationNote.loadDataType).not.toHaveBeenCalled();
            } finally {
                store.set(currentReaderAttachmentAtom, null);
                Zotero.Items = previousItems;
                store.set(currentNoteItemAtom, null);
                store.set(currentMessageItemsAtom, []);
                store.set(readerActionContextAtom, null);
                store.set(localZoteroLibrariesAtom, []);
            }
        });

        it('places the captured UI, library and client snapshots beside filters on an ordinary prompt', async () => {
            const context = {
                application_state: { kind: 'zotero', current_view: 'library', selection_partially_excluded: true } as const,
                library_context: { libraries: [] },
                client_context: { interface_language: 'de', time_zone: 'Europe/Berlin' },
            };
            vi.mocked(getPromptContextProvider).mockReturnValueOnce(async () => context);
            await store.set(sendWSMessageAtom, 'hello');
            expect(sentRequest().user_prompt).toMatchObject({
                ...context, content: 'hello', filters: { libraries: null, collections: null, tags: null },
            });
            expect(sentRequest().user_prompt.application_state).toEqual(context.application_state);
        });

        it('an ordinary send makes no POST and asserts nothing', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('b')]);

            await store.set(sendWSMessageAtom, 'hello');

            expect(truncateMock).not.toHaveBeenCalled();
            const request = sentRequest();
            expect(request.thread_run_ids).toBeUndefined();
            expect(request.retry_run_id).toBeUndefined();
            expect(request.retry_keep_run_ids).toBeUndefined();
        });

        it('resumes a run the backend cut off, which is not an error run', async () => {
            // How a shutdown-interrupted run comes back from the backend:
            // status `canceled`, with the cause in `error.reason_code`.
            chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('interrupted', {
                status: 'canceled',
                error: {
                    type: 'canceled',
                    message: 'The client closed the connection',
                    reason_code: 'client_closed',
                },
            })]);

            await store.set(resumeFromRunAtom, 'interrupted');

            expect(truncateMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a', 'interrupted']);
            const request = sentRequest();
            expect(request.user_prompt.is_resume).toBe(true);
            expect(request.user_prompt.resumes_run_id).toBe('interrupted');
            expect(request.user_prompt.resume_trigger).toBe('user');
        });

        it('sends no reply language on a resume', async () => {
            const originalLocale = (Zotero as any).locale;
            (Zotero as any).locale = 'de';
            try {
                chatStore().set(threadRunsAtom, [makeRun('a'), makeRun('interrupted', {
                    status: 'canceled',
                    error: { type: 'canceled', message: 'Interrupted', reason_code: 'client_closed' },
                })]);

                await store.set(resumeFromRunAtom, 'interrupted');

                expect(sentRequest().user_prompt.is_resume).toBe(true);
                expect(sentRequest().user_prompt).not.toHaveProperty('action_language');
            } finally {
                (Zotero as any).locale = originalLocale;
            }
        });

        it.each([
            ['the user stopped it', 'client_cancel'],
            ['nothing says why it ended', undefined],
        ])('refuses to resume a canceled run when %s', async (_label, reasonCode) => {
            chatStore().set(threadRunsAtom, [makeRun('canceled', {
                status: 'canceled',
                error: reasonCode
                    ? { type: 'canceled', message: 'Stopped', reason_code: reasonCode }
                    : undefined,
            })]);

            await store.set(resumeFromRunAtom, 'canceled');

            expect(connectMock).not.toHaveBeenCalled();
        });

        it('still refuses an error run the backend did not call resumable', async () => {
            chatStore().set(threadRunsAtom, [makeRun('failed', {
                status: 'error',
                error: { type: 'llm_error', message: 'boom' },
            })]);

            await store.set(resumeFromRunAtom, 'failed');

            expect(connectMock).not.toHaveBeenCalled();
        });

        it('a resume keeps the failed run and makes no POST', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a')]);
            chatStore().set(activeRunAtom, makeRun('failed', {
                status: 'error',
                error: { type: 'llm_error', message: 'boom', is_resumable: true },
            }));

            await store.set(resumeFromRunAtom, 'failed');

            expect(truncateMock).not.toHaveBeenCalled();
            expect(threadRunIds()).toEqual(['a', 'failed']);
            const request = sentRequest();
            expect(request.user_prompt.is_resume).toBe(true);
            expect(request.user_prompt.resumes_run_id).toBe('failed');
            expect(request.user_prompt.resume_trigger).toBe('user');
            expect(request.retry_run_id).toBeUndefined();
        });

        it('marks an automatic resume as such so the backend can reorder its chain', async () => {
            chatStore().set(threadRunsAtom, [makeRun('a')]);
            chatStore().set(activeRunAtom, makeRun('failed', {
                status: 'error',
                error: { type: 'llm_streaming_error', message: 'stream aborted' },
            }));

            await store.set(autoResumeErroredRunAtom, 'failed');

            const request = sentRequest();
            expect(request.user_prompt.is_resume).toBe(true);
            expect(request.user_prompt.resume_trigger).toBe('auto');
        });
    });

    describe('transport re-POST', () => {
        it('re-POSTs exactly once on an ambiguous failure', async () => {
            const { ThreadService } = await vi.importActual<
                typeof import('@beaver/agent-core/transport/threadService')
            >('@beaver/agent-core/transport/threadService');
            const service = new ThreadService('http://test');
            const postMock = vi.fn()
                .mockRejectedValueOnce(new ServerError('lost in transit'))
                .mockResolvedValueOnce(okReport([]));
            (service as any).post = postMock;

            const report = await service.truncateThread('thread-1', ['b'], 'a');

            expect(postMock).toHaveBeenCalledTimes(2);
            expect(postMock.mock.calls[0][0]).toBe(postMock.mock.calls[1][0]);
            expect(postMock.mock.calls[0][1]).toEqual({ removed_run_ids: ['b'], expected_tail_run_id: 'a' });
            expect(report.deleted_run_ids).toEqual([]);
        });

        it('does not re-POST a definitive 4xx', async () => {
            const { ThreadService } = await vi.importActual<
                typeof import('@beaver/agent-core/transport/threadService')
            >('@beaver/agent-core/transport/threadService');
            const service = new ThreadService('http://test');
            const postMock = vi.fn().mockRejectedValue(new ApiError(422, 'Unprocessable Entity'));
            (service as any).post = postMock;

            await expect(service.truncateThread('thread-1', ['b'], 'a')).rejects.toBeInstanceOf(ApiError);
            expect(postMock).toHaveBeenCalledTimes(1);
        });
    });
});

// Bind this suite's single-window fixture as the originating renderer.
vi.mock('../../../react/runtime/windowRuntime', async () => {
    const { singleWindowRuntimeMock } = await import('../../helpers/singleWindowRuntime');
    return {
        ...singleWindowRuntimeMock(),
        tryGetWindowRuntime: () => runtimeState.value,
        initializeWindowRuntime: (value: any) => {
            runtimeState.value = value;
        },
    };
});

it('does not let an older new-thread cleanup overwrite a later navigation', async () => {
    let finish!: () => void;
    cleanupAnnotationsMock.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    chatStore().set(activeRunAtom, null);
    chatStore().set(isWSChatPendingAtom, false);
    const pending = store.set(newThreadAtom, { skipAutoPopulate: true });
    await vi.waitFor(() => expect(finish).toBeDefined());
    store.set(threadNavigationSeqAtom, seq => seq + 1);
    chatStore().set(currentThreadIdAtom, 'later-thread');
    store.set(currentMessageContentAtom, 'later draft');
    finish();
    expect(await pending).toBeUndefined();
    expect(store.get(currentThreadIdAtom)).toBe('later-thread');
    expect(store.get(currentMessageContentAtom)).toBe('later draft');
});
