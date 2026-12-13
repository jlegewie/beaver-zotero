// @vitest-environment jsdom

/**
 * Which card the closed-sidebar status popup shows for the open thread, and
 * what its controls do.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { Provider, atom, createStore } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    dispatch: vi.fn(),
    storeSet: vi.fn(),
    answerPendingApprovals: vi.fn(),
    setRunPermissionMode: vi.fn(),
    sendCreditConfirmation: vi.fn(),
    sendQuestionResponse: vi.fn(),
    sendBatchApproval: vi.fn(),
    stopRun: vi.fn(),
    dismissPreview: vi.fn(async () => {}),
    openNoteByKey: vi.fn(),
    artifactRows: [] as any[],
    changesRows: [] as any[],
    importActions: [] as any[],
    pdfCard: null as any,
    prefs: {} as Record<string, unknown>,
}));

vi.mock('../../../../src/utils/prefs', () => ({
    getPref: (key: string) => mocks.prefs[key],
    setPref: (key: string, value: unknown) => { mocks.prefs[key] = value; },
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../../react/events/eventManager', () => ({
    eventManager: { dispatch: mocks.dispatch },
}));
vi.mock('../../../../react/atoms/ui', async () => {
    const { atom } = await import('jotai');
    return { isSidebarVisibleAtom: atom(false), isThreadListViewAtom: atom(false) };
});
// The window's store, which opening the chat writes at the click.
vi.mock('../../../../react/store', () => ({ store: { set: mocks.storeSet } }));
vi.mock('../../../../react/agents/agentActions', async () => {
    const { atom } = await import('jotai');
    const { getPendingApprovalIdsCoveredByFullAccess } = await import('../../../../src/services/agentRuns/runApprovalPolicy');
    const pendingApprovalsAtom = atom(new Map());
    return {
        pendingApprovalsAtom,
        pendingApprovalsCoveredByFullAccessCountAtom: atom((get) => getPendingApprovalIdsCoveredByFullAccess(get(pendingApprovalsAtom).values() as any).length),
    };
});
vi.mock('../../../../react/atoms/agentRunAtoms', async () => {
    const { atom } = await import('jotai');
    const inFlight = atom(false);
    return {
        autoReplacementPendingRunIdsAtom: atom(new Set<string>()),
        approvalVerdictInFlightAtom: inFlight,
        beginApprovalVerdictAtom: atom(null, (get, set) => {
            if (get(inFlight)) return false;
            set(inFlight, true);
            return true;
        }),
        releaseApprovalVerdictAtom: atom(null, (_get, set) => set(inFlight, false)),
        answerPendingApprovalsAtom: atom(null, (_get, _set, args: unknown) => mocks.answerPendingApprovals(args)),
        setRunPermissionModeAtom: atom(null, (_get, _set, args: unknown) => mocks.setRunPermissionMode(args)),
        sendCreditConfirmationResponseAtom: atom(null, (_get, _set, args: unknown) => mocks.sendCreditConfirmation(args)),
        sendAskUserQuestionResponseAtom: atom(null, (_get, _set, args: unknown) => mocks.sendQuestionResponse(args)),
        sendBatchApprovalResponseAtom: atom(null, (_get, _set, args: unknown) => mocks.sendBatchApproval(args)),
        isRunReconnectingAtom: atom(false),
        closeWSConnectionAtom: atom(null, () => mocks.stopRun()),
        findToolCallName: () => null,
    };
});
vi.mock('../../../../react/host/zotero/editNotePreviewLifecycle', () => ({
    dismissActiveEditNotePreview: mocks.dismissPreview,
}));
vi.mock('../../../../react/utils/sourceUtils', () => ({ openNoteByKey: mocks.openNoteByKey }));
// The chat's session as the popup reaches it at a click: a verdict claims, answers and releases there, and every other answer goes there.
vi.mock('../../../../src/services/agentRuns/runSession', async (importOriginal) => {
    let claimed = false;
    const port = {
        sessionId: 'session-1',
        set: (name: string, args: unknown) => {
            if (name === 'beginApprovalVerdict') return claimed ? false : (claimed = true);
            if (name === 'releaseApprovalVerdict') return void (claimed = false);
            if (name === 'answerPendingApprovals') return mocks.answerPendingApprovals(args);
            if (name === 'setRunPermissionMode') return mocks.setRunPermissionMode(args);
            if (name === 'sendAskUserQuestionResponse') return mocks.sendQuestionResponse(args);
            if (name === 'sendCreditConfirmationResponse') return mocks.sendCreditConfirmation(args);
            if (name === 'sendBatchApprovalResponse') return mocks.sendBatchApproval(args);
        },
    };
    return { ...(await importOriginal<object>()), getSessionPort: () => port };
});
vi.mock('../../../../react/utils/toolCallLabelEnrich', () => ({
    resolveToolCallLabelEnrich: vi.fn(async () => null),
}));
vi.mock('../../../../src/utils/libraryIdentity', () => ({
    resolveItemReference: vi.fn(async (ref) => {
        const item = await Zotero.Items.getByLibraryAndKeyAsync(ref.library_id, ref.zotero_key);
        return item ? { status: 'found', item } : { status: 'not_found' };
    }),
    libraryRefForLibraryID: () => 'u',
    resolveLibraryRef: (ref: { library_id?: number | null }) => ref.library_id ?? null,
}));
vi.mock('../../../../src/utils/zoteroUtils', () => ({ shortItemTitle: vi.fn(async () => 'Smith 2014'), loadFullItemDataWithAllTypes: async () => {} }));
vi.mock('../../../../react/host/zotero/components/reviewChanges/useRunActionRows', () => ({
    useArtifactRows: () => mocks.artifactRows,
    useChangesRows: () => mocks.changesRows,
}));
vi.mock('../../../../react/host/zotero/components/pdfRecovery/usePdfRecoveryCard', () => ({
    useRecoveryPapers: () => null,
    usePdfRecoveryCard: () => mocks.pdfCard,
}));
vi.mock('../../../../react/host/zotero/components/importCard/useImportActions', () => ({
    useImportActions: () => mocks.importActions,
    useImportReference: () => (action: any) => action.proposed_data.item ?? {},
}));

vi.mock('../../../../react/host/zotero/components/importCard/useItemsRevision', () => ({
    useItemsRevision: () => 0,
}));

import { externalReferenceItemMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import {
    activeRunAtom,
    currentThreadIdAtom,
    currentThreadNameAtom,
    threadRunsAtom,
    wsReconnectingAtom,
} from '@beaver/agent-core/run-state/atoms';
import { pendingBatchApprovalsAtom } from '@beaver/agent-core/run-state/pendingBatchApprovals';
import { reattachResolutionAtom } from '@beaver/agent-core/run-state/runResolution';
import { REATTACH_CHECKING_SHORT } from '@beaver/agent-core/transport/connectionFailure';
import { pendingCreditConfirmationsAtom } from '@beaver/agent-core/run-state/pendingCreditConfirmations';
import { pendingQuestionsAtom } from '@beaver/agent-core/run-state/pendingQuestions';
import { pendingApprovalsAtom } from '../../../../react/agents/agentActions';
import { autoReplacementPendingRunIdsAtom, isRunReconnectingAtom } from '../../../../react/atoms/agentRunAtoms';
import { isSidebarVisibleAtom, isThreadListViewAtom } from '../../../../react/atoms/ui';
import { annotationPanelStateAtom, toolExpandedAtom } from '../../../../react/atoms/messageUIState';
import { runStatusPopupCompletionAtom, runStatusPopupPreviewAtom } from '../../../../react/atoms/runStatusPopup';
import { useRunStatusPopupCard } from '../../../../react/components/runStatusPopup/useRunStatusPopupCard';
import type { RunStatusPopupCard } from '../../../../react/components/runStatusPopup/runStatusPopupModel';
import { jobWaitAtom } from '../../../../src/services/agentRuns/jobWait';
import { chatFillsAtom, recordChatFill } from '@beaver/agent-core/run-state/tableChatFills';
import type { TableFillJobSnapshot } from '@beaver/agent-core/protocol/tableFillProtocol';

function run(overrides: Partial<AgentRun> = {}): AgentRun {
    return {
        id: 'run-1',
        user_id: 'user-1',
        thread_id: 'thread-1',
        agent_name: 'beaver',
        user_prompt: { content: 'Summarize the neighborhood effects literature', attachments: [] } as any,
        status: 'in_progress',
        model_messages: [],
        model_name: 'test',
        created_at: '2026-09-06T10:00:00.000Z',
        consent_to_share: false,
        ...overrides,
    };
}

let store = createStore();
let latest: RunStatusPopupCard | null = null;
const roots: { root: Root; container: HTMLDivElement }[] = [];

function mount() {
    const Harness: React.FC = () => {
        latest = useRunStatusPopupCard();
        return null;
    };
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    roots.push({ root, container });
    act(() => {
        root.render(React.createElement(Provider, { store }, React.createElement(Harness)));
    });
}

function set<T>(target: any, value: T) {
    act(() => { store.set(target, value); });
}

beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    store = createStore();
    latest = null;
    mocks.importActions = [];
    mocks.pdfCard = null;
    mocks.artifactRows = [];
    mocks.changesRows = [];
    mocks.prefs = {};
});

afterEach(() => {
    act(() => { roots.forEach(({ root }) => root.unmount()); });
    roots.forEach(({ container }) => container.remove());
    roots.length = 0;
    vi.unstubAllGlobals();
});

describe('with no run', () => {
    it('shows nothing', () => {
        mount();
        expect(latest).toBeNull();
    });
});

describe('while a run works', () => {
    it('names the thread by its prompt until the backend names it', () => {
        store.set(activeRunAtom, run());
        mount();
        expect(latest).toMatchObject({ kind: 'running', threadName: 'Summarize the neighborhood effects literature', statusLine: 'Thinking' });

        set(currentThreadNameAtom, 'Neighborhood effects');
        expect(latest?.threadName).toBe('Neighborhood effects');
    });

    it('says what the run is doing', () => {
        store.set(activeRunAtom, run({
            model_messages: [{ kind: 'response', run_id: 'run-1', parts: [{ part_kind: 'text', content: 'The literature' }] }],
        }));
        mount();
        expect(latest).toMatchObject({ kind: 'running', statusLine: 'Generating' });

        set(activeRunAtom, run({
            model_messages: [{
                kind: 'response',
                run_id: 'run-1',
                parts: [{ part_kind: 'tool-call', tool_name: 'fulltext_search', args: { query: 'social capital' }, tool_call_id: 'tc-1' }],
            }],
        }));
        expect(latest).toMatchObject({ kind: 'running', statusLine: expect.stringContaining('Fulltext search') });
    });

    it('opens Beaver on the chat from the card, out of its history and with the draft kept', () => {
        store.set(activeRunAtom, run());
        mount();
        latest!.onOpen();
        expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith('toggleChat', { forceOpen: true, skipAutoPopulate: true, keepDraft: true });
        expect(mocks.storeSet).toHaveBeenCalledExactlyOnceWith(isThreadListViewAtom, false);
    });
});

describe('while this window waits on a table fill', () => {
    const fill = (overrides: Partial<TableFillJobSnapshot> = {}): TableFillJobSnapshot => ({
        job_id: 'job-1',
        plan_id: 'plan-1',
        table: { libraryID: 1, key: 'TABLE001', title: 'Trials' },
        origin: { kind: 'agent', run: { run_id: 'run-1', thread_id: 'thread-1', tool_call_id: 'call-1' } },
        state: 'running',
        rows_total: 10,
        rows_done: 4,
        rows_failed: 0,
        in_flight: 2,
        credits_charged: 0.8,
        credits_planned: 2,
        balance: null,
        started_at: 1,
        seconds_left: null,
        ...overrides,
    });
    const fillCall = { part_kind: 'tool-call', tool_name: 'fill_table', args: { title: 'Trials' }, tool_call_id: 'call-1' } as const;
    const waitOnFill = () => {
        store.set(chatFillsAtom, recordChatFill(new Map(), fill()));
        store.set(jobWaitAtom, { threadId: 'thread-1', runId: 'run-1', toolCallId: 'call-1', jobId: 'job-1' });
    };

    it('reads the fill line as the activity during the live wait', () => {
        store.set(activeRunAtom, run({ model_messages: [{ kind: 'response', run_id: 'run-1', parts: [fillCall] }] }));
        waitOnFill();
        mount();
        expect(latest).toMatchObject({ kind: 'running', statusLine: 'Fill Table: 4 of 10 items complete' });
    });

    it('reports the run finished when its fill returned within the live wait', () => {
        store.set(isSidebarVisibleAtom, false);
        store.set(activeRunAtom, run({ model_messages: [{ kind: 'response', run_id: 'run-1', parts: [fillCall] }] }));
        waitOnFill();
        mount();
        // `run_complete` lands before `done` clears the wait.
        set(chatFillsAtom, recordChatFill(new Map(), fill({ state: 'done', rows_done: 10, result: {} as any })));
        set(activeRunAtom, run({ status: 'completed', model_messages: [{ kind: 'response', run_id: 'run-1', parts: [fillCall] }] }));
        expect(store.get(runStatusPopupCompletionAtom)).toMatchObject({ runId: 'run-1' });
    });

    it('stays running, not finished, once the run parked on the fill', () => {
        store.set(isSidebarVisibleAtom, false);
        store.set(activeRunAtom, run({ model_messages: [{ kind: 'response', run_id: 'run-1', parts: [fillCall] }] }));
        waitOnFill();
        mount();
        const parked = run({
            status: 'parked' as any,
            model_messages: [{ kind: 'response', run_id: 'run-1', parts: [fillCall] }],
            parked: {
                version: 1,
                parked_at: '2026-11-18T12:00:00Z',
                reason: 'timeout',
                requests: [{
                    kind: 'table_fill',
                    tool_call_id: 'call-1',
                    tool_name: 'fill_table',
                    correlation_id: 'job-1',
                    request: { type: 'background_job', kind: 'table_fill', job_id: 'job-1' },
                    state: { job_id: 'job-1', title: 'Trials' },
                }],
            } as any,
        });
        act(() => {
            store.set(threadRunsAtom, [parked]);
            store.set(activeRunAtom, null);
        });
        expect(store.get(runStatusPopupCompletionAtom)).toBeNull();
        expect(latest).toMatchObject({ kind: 'running', runId: 'run-1', statusLine: 'Fill Table: 4 of 10 items complete' });
    });
});

describe('when a run parks on the user\'s cards with the sidebar closed', () => {
    it('reports no new response: the run still waits on the user', () => {
        store.set(isSidebarVisibleAtom, false);
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        mount();
        const parked = run({
            status: 'parked' as any,
            parked: {
                version: 1,
                parked_at: '2026-11-18T12:00:00Z',
                reason: 'timeout',
                requests: [{
                    kind: 'ask_user_question',
                    tool_call_id: 'call-1',
                    tool_name: 'ask_user_question',
                    correlation_id: 'q-1',
                    request: {},
                }],
            } as any,
        });
        act(() => {
            store.set(threadRunsAtom, [parked]);
            store.set(activeRunAtom, null);
        });
        expect(store.get(runStatusPopupCompletionAtom)).toBeNull();
        expect(latest).toBeNull();
    });
});

describe('while a run waits on the user', () => {
    const approval = (actionId: string, actionType = 'edit_metadata') => ({
        actionId, toolcallId: `tc-${actionId}`, actionType, actionData: {},
    });
    const batchApproval = (approvalId: string) => ({
        approvalId, runId: 'run-1', toolcallId: `tc-${approvalId}`, batchId: 'batch', title: 'Summarize each paper',
        scopePrimary: '184 items', scopeSecondary: 'in Methods', message: 'One note per item', destructiveWarning: '',
        costWarning: '', creditChip: '', creditTooltip: '', defaultMode: 'ask_each_time' as const, approveLabel: 'Start',
        declineLabel: 'Cancel', declineWithInstructionsLabel: 'Cancel', userInstructionsPrefill: '', readOnly: false,
        timeoutSeconds: 300,
    });

    it('offers the pending change with its controls', async () => {
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        store.set(pendingApprovalsAtom as any, new Map([['a', approval('a')]]));
        mount();

        expect(latest).toMatchObject({ kind: 'approval', label: 'Edit', count: 1, approveLabel: 'Approve', rejectLabel: 'Reject' });
        expect((latest as any).permission).toMatchObject({ mode: 'ask', pendingCoveredCount: 1 });

        await act(async () => { (latest as any).onDecide(true); });
        expect(mocks.dismissPreview).toHaveBeenCalledOnce();
        expect(mocks.answerPendingApprovals).toHaveBeenCalledExactlyOnceWith({ actionIds: ['a'], approved: true });
    });

    it('aggregates several changes behind Approve All', () => {
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        store.set(pendingApprovalsAtom as any, new Map([
            ['a', approval('a')],
            ['b', approval('b')],
            ['c', approval('c', 'create_note')],
        ]));
        mount();
        expect(latest).toMatchObject({
            kind: 'approval',
            label: '3 changes · Edit ×2, Create Note',
            approveLabel: 'Approve All',
            rejectLabel: 'Reject All',
        });
    });

    it('offers no permission grant for a confirmation', () => {
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        store.set(pendingApprovalsAtom as any, new Map([['a', approval('a', 'confirm_extraction')]]));
        mount();
        expect(latest).toMatchObject({ kind: 'approval', permission: null, approveLabel: 'Confirm' });
    });

    it('grants full access for the run through the menu', async () => {
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        store.set(pendingApprovalsAtom as any, new Map([['a', approval('a')]]));
        mount();
        await act(async () => { await (latest as any).permission.onChange('full_access'); });
        expect(mocks.dismissPreview).toHaveBeenCalledOnce();
        expect(mocks.setRunPermissionMode).toHaveBeenCalledExactlyOnceWith({ runId: 'run-1', fullAccess: true });
    });

    it('ranks the blocking requests the way the composer does', () => {
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        store.set(pendingQuestionsAtom, new Map([['tc-q', { questionId: 'q', toolcallId: 'tc-q', title: 'Which years?', questions: [] }]]));
        mount();
        expect(latest).toMatchObject({ kind: 'question', question: { questionId: 'q', title: 'Which years?' } });
        (latest as any).onSubmit([{ item_id: 'q0', selected_option_ids: ['q0-o1'] }]);
        expect(mocks.sendQuestionResponse).toHaveBeenCalledExactlyOnceWith({
            questionId: 'q', toolcallId: 'tc-q', answers: [{ item_id: 'q0', selected_option_ids: ['q0-o1'] }], cancelled: false,
        });

        set(pendingCreditConfirmationsAtom, new Map([['c', {
            confirmationId: 'c', runId: 'run-1', title: 'Continue past 50 credits?', message: 'Body',
            approveLabel: 'Continue', declineLabel: 'Wrap up', pendingCredits: 30, projectedTotalCredits: 80,
            threshold: 50, timeoutSeconds: 300, expiresAt: Date.now() + 300_000,
        }]]));
        expect(latest).toMatchObject({ kind: 'credit', title: 'Continue past 50 credits?', approveLabel: 'Continue', declineLabel: 'Wrap up' });

        set(pendingBatchApprovalsAtom, new Map([['b', batchApproval('b')]]));
        expect(latest).toMatchObject({ kind: 'batch', approval: { approvalId: 'b', title: 'Summarize each paper' } });

        set(pendingApprovalsAtom as any, new Map([['a', approval('a')]]));
        expect(latest?.kind).toBe('approval');
    });

    it('hands the batch request to the card whole and sends its decision on the wire', () => {
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        store.set(pendingBatchApprovalsAtom, new Map([['b', batchApproval('b')]]));
        mount();

        expect(latest?.kind).toBe('batch');
        (latest as any).onSubmit({ approved: true, mode: 'full_access', user_instructions: 'Skip reviews' });
        expect(mocks.sendBatchApproval).toHaveBeenCalledExactlyOnceWith({
            approvalId: 'b', approved: true, mode: 'full_access', userInstructions: 'Skip reviews',
        });
    });

    it('sends a credit decision once', () => {
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        store.set(pendingCreditConfirmationsAtom, new Map([['c', {
            confirmationId: 'c', runId: 'run-1', title: 'T', message: 'M', approveLabel: 'Continue', declineLabel: 'Wrap up',
            pendingCredits: 1, projectedTotalCredits: 2, threshold: 1, timeoutSeconds: 300, expiresAt: Date.now() + 300_000,
        }]]));
        mount();
        act(() => { (latest as any).onDecide(false); });
        act(() => { (latest as any).onDecide(true); });
        expect(mocks.sendCreditConfirmation).toHaveBeenCalledExactlyOnceWith({ confirmationId: 'c', approved: false });
        expect((latest as any).decideDisabled).toBe(true);
    });

    it('holds every decision back while the run reconnects, and says so', async () => {
        store.set(activeRunAtom, run({ status: 'awaiting_deferred' }));
        store.set(pendingApprovalsAtom as any, new Map([['a', approval('a')]]));
        store.set(wsReconnectingAtom, { attempt: 1, maxAttempts: 4 });
        store.set(isRunReconnectingAtom as any, true);
        mount();

        expect(latest).toMatchObject({ kind: 'approval', decideDisabled: true, reconnectingLine: 'Reconnecting…' });
        await act(async () => { (latest as any).onDecide(true); });
        expect(mocks.answerPendingApprovals).not.toHaveBeenCalled();

        set(pendingApprovalsAtom as any, new Map());
        set(pendingCreditConfirmationsAtom, new Map([['c', {
            confirmationId: 'c', runId: 'run-1', title: 'T', message: 'M', approveLabel: 'Continue', declineLabel: 'Wrap up',
            pendingCredits: 1, projectedTotalCredits: 2, threshold: 1, timeoutSeconds: 300, expiresAt: Date.now() + 300_000,
        }]]));
        expect(latest).toMatchObject({ kind: 'credit', decideDisabled: true, reconnectingLine: 'Reconnecting…' });
        act(() => { (latest as any).onDecide(true); });
        expect(mocks.sendCreditConfirmation).not.toHaveBeenCalled();

        set(pendingCreditConfirmationsAtom, new Map());
        set(pendingQuestionsAtom, new Map([['tc-q', { questionId: 'q', toolcallId: 'tc-q', title: 'Which years?', questions: [] }]]));
        expect(latest).toMatchObject({ kind: 'question', disabled: true });

        set(pendingBatchApprovalsAtom, new Map([['b', batchApproval('b')]]));
        expect(latest).toMatchObject({ kind: 'batch', disabled: true });
        act(() => { (latest as any).onStop(); });
        expect(mocks.stopRun).toHaveBeenCalledOnce();

        set(isRunReconnectingAtom as any, false);
        set(wsReconnectingAtom, null);
        expect(latest).toMatchObject({ kind: 'batch', disabled: false });
        set(pendingBatchApprovalsAtom, new Map());
        set(pendingCreditConfirmationsAtom, new Map([['c2', {
            confirmationId: 'c2', runId: 'run-1', title: 'T', message: 'M', approveLabel: 'Continue', declineLabel: 'Wrap up',
            pendingCredits: 1, projectedTotalCredits: 2, threshold: 1, timeoutSeconds: 300, expiresAt: Date.now() + 300_000,
        }]]));
        expect(latest).toMatchObject({ kind: 'credit', decideDisabled: false, reconnectingLine: null });
    });
});

describe('when a run finishes', () => {
    it.each([
        ['client_cancel', 'Response stopped'],
        ['server_shutdown', 'Response interrupted'],
    ])('labels a canceled response with reason %s as %s', (reason, detail) => {
        store.set(activeRunAtom, run());
        mount();
        set(activeRunAtom, run({ status: 'canceled', error: { type: 'canceled', message: '', reason_code: reason } }));
        expect(latest).toMatchObject({ kind: 'completed', outcome: 'canceled', detail });
    });

    it('reports a run that finished while the sidebar was closed, until Beaver opens', () => {
        store.set(activeRunAtom, run());
        mount();
        expect(latest?.kind).toBe('running');

        set(activeRunAtom, run({ status: 'completed' }));
        expect(latest).toMatchObject({ kind: 'completed', outcome: 'completed', detail: 'New response', artifacts: [], changes: null, imports: null });

        set(isSidebarVisibleAtom, true);
        expect(store.get(runStatusPopupCompletionAtom)).toBeNull();
        expect(latest).toBeNull();
    });

    it('lists what the run produced and changed', () => {
        mocks.artifactRows = [{
            runId: 'run-1', toolcallId: 'tc-n', actionType: 'create_note', bulkApplicable: true, resolved: true,
            actions: [{ id: 'n', run_id: 'run-1', action_type: 'create_note', status: 'applied',
                proposed_data: { title: 'Summary: Smith 2014' }, result_data: { library_id: 1, zotero_key: 'ABCD1234' } }],
        }];
        mocks.changesRows = [{
            runId: 'run-1', toolcallId: 'tc-e', actionType: 'edit_metadata', bulkApplicable: true, resolved: false,
            actions: [{ id: 'e', run_id: 'run-1', action_type: 'edit_metadata', status: 'pending', proposed_data: {} }],
        }];
        store.set(activeRunAtom, run());
        mount();
        set(activeRunAtom, run({ status: 'completed' }));

        expect(latest).toMatchObject({ kind: 'completed', changes: '1 pending' });
        expect((latest as any).artifacts).toHaveLength(1);
        expect((latest as any).artifacts[0]).toMatchObject({ actionType: 'create_note', label: 'Created Note', title: 'Summary: Smith 2014' });
        (latest as any).artifacts[0].open();
        expect(mocks.openNoteByKey).toHaveBeenCalledExactlyOnceWith(1, 'ABCD1234');

        // Reviewing the changes opens Beaver on the answer with its card expanded.
        act(() => { (latest as any).onReviewChanges(); });
        expect(store.get(annotationPanelStateAtom)['run-1:changes']).toMatchObject({ resultsVisible: true });
        expect(mocks.dispatch).toHaveBeenCalledWith('toggleChat', { forceOpen: true, skipAutoPopulate: true, keepDraft: true });
    });

    it('lists what the run imports, and opens its import card', () => {
        mocks.importActions = [
            { id: 'i1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'import_item', status: 'applied', proposed_data: {} },
            { id: 'i2', run_id: 'run-1', toolcall_id: 'citations', action_type: 'import_item', status: 'pending', proposed_data: {} },
        ];
        store.set(activeRunAtom, run());
        mount();
        set(activeRunAtom, run({ status: 'completed' }));

        expect(latest).toMatchObject({ kind: 'completed', imports: '1 of 2 items imported' });
        act(() => { (latest as any).onReviewImports(); });
        expect(store.get(toolExpandedAtom('imports:run-1'))).toBe(true);
        expect(mocks.dispatch).toHaveBeenCalledWith('toggleChat', { forceOpen: true, skipAutoPopulate: true, keepDraft: true });
        expect(mocks.storeSet).toHaveBeenCalledWith(isThreadListViewAtom, false);
        mocks.importActions = [];
    });

    it('counts a verified citation without opening the card and updates when its match is cleared', async () => {
        vi.stubGlobal('Zotero', { Items: { getByLibraryAndKeyAsync: async () => ({ isRegularItem: () => true }) } });
        mocks.importActions = [
            { id: 'i1', run_id: 'run-1', toolcall_id: 'citations', action_type: 'create_item', status: 'pending', proposed_data: { item: { source_id: 'W1' } } },
        ];
        store.set(externalReferenceItemMappingAtom, { W1: { library_id: 1, zotero_key: 'ABC12345' } });
        store.set(activeRunAtom, run());
        mount();
        await act(async () => { store.set(activeRunAtom, run({ status: 'completed' })); });
        expect(latest).toMatchObject({ imports: 'Already in your library' });

        set(externalReferenceItemMappingAtom, { W1: null });
        expect(latest).toMatchObject({ imports: '1 item to import' });
    });

    it('opens Beaver on a collapsed import card when nothing waits for a decision, so its PDF tray stays in view', () => {
        mocks.importActions = [
            { id: 'i1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'import_item', status: 'applied', proposed_data: {} },
        ];
        mocks.pdfCard = { cardKey: 'run-1', model: { state: 'offer', text: 'Wiley blocked 1 PDF', button: 'get', rows: [] }, connectLibrary: 0 };
        store.set(activeRunAtom, run());
        mount();
        set(activeRunAtom, run({ status: 'completed' }));

        expect(latest).toMatchObject({ kind: 'completed', imports: '1 item imported' });
        act(() => { (latest as any).onReviewImports(); });
        expect(store.get(toolExpandedAtom('imports:run-1'))).toBeFalsy();
        expect(mocks.dispatch).toHaveBeenCalledWith('toggleChat', { forceOpen: true, skipAutoPopulate: true, keepDraft: true });
    });

    it('opens the import card on its rows when the collapsed card would have no line to show', () => {
        mocks.importActions = [
            { id: 'i1', run_id: 'run-1', toolcall_id: 'call-1', action_type: 'import_item', status: 'applied', proposed_data: {} },
        ];
        store.set(activeRunAtom, run());
        mount();
        set(activeRunAtom, run({ status: 'completed' }));

        act(() => { (latest as any).onReviewImports(); });
        expect(store.get(toolExpandedAtom('imports:run-1'))).toBe(true);
        mocks.importActions = [];
    });

    it('does not report a run that finished in front of the user', () => {
        store.set(isSidebarVisibleAtom, true);
        store.set(activeRunAtom, run());
        mount();
        set(activeRunAtom, run({ status: 'completed' }));
        set(isSidebarVisibleAtom, false);
        expect(latest).toBeNull();
    });

    it('drops the report when the user dismisses it or starts another run', () => {
        store.set(activeRunAtom, run());
        mount();
        set(activeRunAtom, run({ status: 'error', error: { type: 'usage_limit_exceeded', message: 'x' } }));
        expect(latest).toMatchObject({ kind: 'completed', outcome: 'error', detail: expect.any(String) });
        expect((latest as any).detail).not.toBe('An error occurred');

        act(() => { (latest as any).onDismiss(); });
        expect(latest).toBeNull();

        act(() => {
            store.set(threadRunsAtom, [run({ id: 'run-1', status: 'error' })]);
            store.set(activeRunAtom, run({ id: 'run-2' }));
        });
        expect(latest?.kind).toBe('running');
        set(activeRunAtom, run({ id: 'run-2', status: 'completed' }));
        expect(latest?.kind).toBe('completed');

        act(() => {
            store.set(threadRunsAtom, [run({ id: 'run-1', status: 'error' }), run({ id: 'run-2', status: 'completed' })]);
            store.set(activeRunAtom, run({ id: 'run-3' }));
        });
        expect(latest?.kind).toBe('running');
        expect(latest?.threadName).toBe('Summarize the neighborhood effects literature');
    });
});

describe('when a run whose reattach failed is still being checked', () => {
    it('shows a passing card whose dismissal keeps the outcome report', () => {
        store.set(currentThreadIdAtom, 'thread-1');
        store.set(activeRunAtom, run());
        mount();
        act(() => {
            store.set(reattachResolutionAtom, { threadId: 'thread-1', runId: 'run-1', since: Date.now() });
            store.set(activeRunAtom, run({ status: 'error', error: { type: 'connection_error', message: 'lost' } }));
        });
        expect(latest).toMatchObject({ kind: 'running', statusLine: REATTACH_CHECKING_SHORT });

        act(() => { (latest as any).onDismiss(); });
        expect(latest).toBeNull();
        expect(store.get(runStatusPopupCompletionAtom)).toMatchObject({ runId: 'run-1' });

        // The server's copy arrives: the run finished while disconnected.
        act(() => {
            store.set(reattachResolutionAtom, null);
            store.set(threadRunsAtom, [run({ status: 'completed' })]);
            store.set(activeRunAtom, null);
        });
        expect(latest).toMatchObject({ kind: 'completed', outcome: 'completed' });
    });
});

describe('closing a card', () => {
    it('hides the working card but not the decision the same run asks for next', () => {
        store.set(activeRunAtom, run());
        mount();
        act(() => { latest!.onDismiss(); });
        expect(latest).toBeNull();

        set(pendingApprovalsAtom as any, new Map([['a', { actionId: 'a', toolcallId: 'tc-a', actionType: 'edit_metadata', actionData: {} }]]));
        expect(latest?.kind).toBe('approval');

        act(() => { latest!.onDismiss(); });
        expect(latest).toBeNull();

        // Answered elsewhere; the run goes back to work, still closed.
        set(pendingApprovalsAtom as any, new Map());
        expect(latest).toBeNull();

        // And its finish is a new card.
        set(activeRunAtom, run({ status: 'completed' }));
        expect(latest?.kind).toBe('completed');
    });

    it('shows again for the next run', () => {
        store.set(activeRunAtom, run());
        mount();
        act(() => { latest!.onDismiss(); });
        act(() => {
            store.set(threadRunsAtom, [run({ status: 'completed' })]);
            store.set(activeRunAtom, run({ id: 'run-2' }));
        });
        expect(latest?.kind).toBe('running');
    });
});

describe('the preference', () => {
    it('turns the popup off entirely', () => {
        mocks.prefs.enableRunStatusPopup = false;
        store.set(activeRunAtom, run());
        mount();
        expect(latest).toBeNull();
    });
});

describe('while the client retries a failed run', () => {
    it('keeps the working card up, saying so', () => {
        store.set(activeRunAtom, run());
        mount();
        act(() => {
            store.set(autoReplacementPendingRunIdsAtom as any, new Set(['run-1']));
            store.set(activeRunAtom, run({ status: 'error', error: { type: 'x', message: 'x' } }));
        });
        expect(latest).toMatchObject({ kind: 'running', statusLine: 'Retrying' });
    });
});

describe('the dev preview', () => {
    it('replaces the live card and clears itself on a decision', () => {
        store.set(activeRunAtom, run());
        store.set(runStatusPopupPreviewAtom, { kind: 'approval', count: 2, stackDepth: 5 });
        mount();
        expect(latest).toMatchObject({ kind: 'approval', approveLabel: 'Approve All' });

        act(() => { (latest as any).onDecide(true); });
        expect(store.get(runStatusPopupPreviewAtom)).toBeNull();
        expect(latest?.kind).toBe('running');
    });
});
