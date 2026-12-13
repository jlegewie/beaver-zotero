// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Provider } from 'jotai';
import { beforeEach, expect, it, vi } from 'vitest';
import { externalReferenceItemMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { agentActionsService } from '@beaver/agent-core/transport/clients/agentActionsService';
import { store } from '../../../react/store';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import * as matching from '../../../src/utils/findExistingReference';
import { attachWindowRunSession, disposeWindowRunSession, showChatSession } from '../../../react/runtime/windowRunSession';
import { dismissActiveEditNotePreview } from '../../../react/host/zotero/editNotePreviewLifecycle';
import { AgentService } from '@beaver/agent-core/transport/agentService';
import AgentActionView from '../../../react/host/zotero/components/AgentActionView';
import EditNoteGroupView from '../../../react/host/zotero/components/EditNoteGroupView';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/zoteroDataProvider', () => ({ createZoteroDataProvider: () => ({}) }));
vi.mock('../../../react/host/zotero/components/EditNoteRowView', () => ({ EditNoteRowView: () => null }));
vi.mock('../../../react/host/zotero/editNotePreviewLifecycle', () => ({
    dismissActiveEditNotePreview: vi.fn(async () => {}),
    dismissEditNotePreviewOf: vi.fn(),
}));
vi.mock('../../../react/components/ui/buttons/RunPermissionButton', () => ({
    default: ({ onChange }: any) => React.createElement('button', { onClick: () => onChange('full_access') }, 'Full access'),
}));
vi.mock('@beaver/agent-ui/utils/useOverflowCollapse', () => ({ useOverflowCollapse: () => ({ level: 0 }) }));
vi.mock('@beaver/agent-ui/primitives/Tooltip', () => ({ default: ({ children }: any) => children }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const ids = ['one', 'two'];
const pending = new Map([...ids, 'other'].map(id => [id, {
    actionId: id, toolcallId: id, actionType: 'edit_note', actionData: {},
}]));
const citations = { W1: { library_id: 1, zotero_key: 'CITED001' } };
const write = vi.fn(async (_name: string, _args: any[]) => ({ zotero_key: 'NOTE0001' }));
let runs: InstanceAgentRuns;
let first: NonNullable<ReturnType<typeof showChatSession>>;
let generation: number;

beforeEach(() => {
    vi.clearAllMocks();
    generation = 1;
    runs = new InstanceAgentRuns({ unseenStorage: { read: () => '', write: () => {} } });
    const cleanup = vi.fn();
    (globalThis as any).Zotero.Beaver = {
        agentRuns: runs,
        account: { getGeneration: () => generation, getSnapshot: () => ({ session: { user: { id: 'user' } } }) },
        libraryScopeInitialized: true, searchableLibraryIds: [1],
        libraryOperations: { run: write },
        runtime: { publish: vi.fn(), subscribe: () => () => {}, addWindowCleanup: cleanup },
        mutations: { cancelOwner: vi.fn() },
        syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
    };
    vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({ success: true, errors: [] } as any);
    vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
    attachWindowRunSession({ id: 'window', status: 'ready', hostWindow: window } as any);
    first = showChatSession('first')!;
    // A personal duplicate must be matched by metadata again on reload.
    runs.recordCitationImport(first.sessionId, 'first', 'W1', citations.W1, false);
    return () => {
        cleanup.mock.calls[0][1]();
        runs.shutdown('test ended');
        vi.restoreAllMocks();
    };
});

function pauseFirstWrite() {
    let finish!: () => void;
    write.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({ zotero_key: 'NOTE0001' }); }));
    return () => finish();
}

function buttonByLabel(container: HTMLElement, label: string) {
    return Array.from<HTMLButtonElement>(container.querySelectorAll<HTMLButtonElement>('button'))
        .find(button => button.textContent?.trim() === label);
}

async function clickGroup(label: string, states: string[]) {
    const actionIds = [...ids, 'three'].slice(0, states.length);
    const parts = actionIds.map(tool_call_id => ({ part_kind: 'tool-call' as const, tool_name: 'edit_note', tool_call_id, args: {} }));
    const actions = actionIds.map((id, index) => ({
        id, run_id: 'run', toolcall_id: id, action_type: 'edit_note', proposed_data: {},
        status: ['stale', 'undoError', 'unrecorded'].includes(states[index]) ? 'error' : states[index],
        result_data: ['applied', 'undoError', 'unrecorded'].includes(states[index]) ? { zotero_key: 'NOTE0001' } : null,
        error_details: states[index] === 'stale' ? { error_code: 'stale_proposal' }
            : states[index] === 'unrecorded' ? { error_code: 'ack_not_recorded' } : null,
    }));
    first.set('threadAgentActions', actions);
    vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue(actions.map(action => ({
        ...action, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
    })));
    const el = document.createElement('div');
    const root = createRoot(el);
    try {
        act(() => root.render(React.createElement(Provider, { store }, React.createElement(EditNoteGroupView, {
            parts, runId: 'run', responseIndex: 0, runStatus: 'completed', target: null,
        }))));
        act(() => el.querySelector<HTMLButtonElement>('[aria-expanded="false"]')?.click());
        const button = buttonByLabel(el, label);
        expect(button).toBeDefined();
        await act(async () => button!.click());
    } finally {
        act(() => root.unmount());
    }
}

it.each([
    { label: 'Apply All', states: ['pending', 'pending'], order: ['one', 'two'], interrupt: 'navigation' },
    { label: 'Apply anyway', states: ['stale', 'stale'], order: ['one', 'two'], interrupt: 'navigation' },
    { label: 'Undo All', states: ['applied', 'applied'], order: ['two', 'one'], interrupt: 'navigation' },
    { label: 'Retry All', states: ['error', 'undoError'], order: ['two', 'one'], interrupt: 'navigation' },
    { label: 'Apply All', states: ['pending', 'pending'], order: ['one'], interrupt: 'account' },
    { label: 'Apply All', states: ['pending', 'pending'], order: ['one'], interrupt: 'reject' },
])('$label keeps the original chat and citations until settled ($interrupt)', async ({ label, states, order, interrupt }) => {
    const finish = pauseFirstWrite();
    await clickGroup(label, states);
    expect(write).toHaveBeenCalledOnce();
    const second = showChatSession('second')!;
    expect(store.get(externalReferenceItemMappingAtom)).toEqual({});
    if (interrupt === 'account') generation++;
    if (interrupt === 'reject') {
        first.set('threadAgentActions', (first.get('threadAgentActions') as any[]).map(action =>
            action.id === 'two' ? { ...action, status: 'rejected' } : action));
    }
    finish();
    await vi.waitFor(() => expect(runs.commandPort('window', first.sessionId)).toBeNull());
    expect(write.mock.calls.map(([, [action]]) => action.id)).toEqual(order);
    for (const [name, [action, context, options]] of write.mock.calls) {
        expect(context).toMatchObject({ threadId: 'first', externalItemMapping: citations });
        const undo = label === 'Undo All' || (label === 'Retry All' && action.id === 'two');
        expect(name).toBe(undo ? 'undoEditNoteAction' : 'executeEditNoteAction');
        if (!undo) expect(options.skipStaleCheck).toBe(label === 'Apply anyway');
    }
    expect(second.get('threadAgentActions')).toEqual([]);
});

it.each([
    { label: 'Undo All', states: ['applied', 'applied', 'applied'], status: 'undone', order: ['three', 'one'] },
    { label: 'Retry All', states: ['error', 'undoError', 'undoError'], status: 'undone', order: ['three', 'one'] },
    { label: 'Apply All', states: ['pending', 'pending', 'pending'], status: 'applied', order: ['one', 'three'] },
    { label: 'Apply anyway', states: ['stale', 'stale', 'stale'], status: 'applied', order: ['one', 'three'] },
    { label: 'Undo All', states: ['applied', 'applied', 'applied'], status: 'error', order: ['three'] },
    { label: 'Apply anyway', states: ['stale', 'stale', 'stale'], status: 'rejected', order: ['one'] },
])('$label respects a middle edit marked $status elsewhere', async ({ label, states, status, order }) => {
    const finish = pauseFirstWrite();
    await clickGroup(label, states);
    showChatSession('second');
    first.set('threadAgentActions', (first.get('threadAgentActions') as any[]).map(action =>
        action.id === 'two' ? { ...action, status } : action));
    finish();
    await vi.waitFor(() => expect(runs.commandPort('window', first.sessionId)).toBeNull());
    expect(write.mock.calls.map(([, [action]]) => action.id)).toEqual(order);
});

it('includes a saved edit with an unrecorded status in Undo All and leaves it out of Retry All', async () => {
    await clickGroup('Retry All', ['unrecorded', 'error']);
    expect(write.mock.calls.map(([name, [action]]) => [name, action.id])).toEqual([['executeEditNoteAction', 'two']]);
    write.mockClear();
    await clickGroup('Undo All', ['unrecorded', 'applied']);
    expect(write.mock.calls.map(([name, [action]]) => [name, action.id])).toEqual([
        ['undoEditNoteAction', 'two'], ['undoEditNoteAction', 'one'],
    ]);
});

it('stops between edits when the window closes even if another holder keeps the chat alive', async () => {
    const held = runs.acquire('other', 'first');
    const finish = pauseFirstWrite();
    await clickGroup('Apply All', ['pending', 'pending']);
    expect(write).toHaveBeenCalledOnce();
    runs.detachWindow('window');
    disposeWindowRunSession();
    finish();
    await vi.waitFor(() => expect(first.get('agentActionsInProgress')).toEqual(new Set()));
    expect(write).toHaveBeenCalledOnce();
    runs.release('other', held.sessionId);
});

it('does not skip over a completed edit being changed again', async () => {
    const finish = pauseFirstWrite();
    await clickGroup('Undo All', ['applied', 'applied', 'applied']);
    first.set('agentActionsInProgress', new Set(['three', 'two']));
    first.set('threadAgentActions', (first.get('threadAgentActions') as any[]).map(action =>
        action.id === 'two' ? { ...action, status: 'undone' } : action));
    showChatSession('second');
    finish();
    await vi.waitFor(() => expect(first.get('agentActionsInProgress')).toEqual(new Set(['two'])));
    first.set('agentActionsInProgress', new Set());
    await vi.waitFor(() => expect(runs.commandPort('window', first.sessionId)).toBeNull());
    expect(write).toHaveBeenCalledOnce();
});

it('undo uses the latest result if another window reapplied an edit', async () => {
    const latest = { zotero_key: 'NOTE0001', original_html: '<p>Updated</p>' };
    write.mockImplementationOnce(async () => {
        first.set('threadAgentActions', (first.get('threadAgentActions') as any[]).map(action =>
            action.id === 'one' ? { ...action, result_data: latest } : action));
        return { zotero_key: 'NOTE0001' };
    });
    await clickGroup('Undo All', ['applied', 'applied']);
    expect(write.mock.calls[1][1][0].result_data).toEqual(latest);
});

it('does not start apply retries when another window claimed the undo', async () => {
    // The other claim lands after the click, before the first undo reaches the session.
    const set = first.set;
    vi.spyOn(first, 'set').mockImplementation((name, ...args) => {
        if (name === 'undoAgentActions') set('agentActionsInProgress', new Set(['two']));
        return set(name, ...args);
    });
    await clickGroup('Retry All', ['error', 'undoError']);
    expect(first.get('agentActionsInProgress')).toEqual(new Set(['two']));
    expect(write).not.toHaveBeenCalled();
    showChatSession('second');
    set('agentActionsInProgress', new Set());
    await vi.waitFor(() => expect(runs.commandPort('window', first.sessionId)).toBeNull());
});

it.each(['Apply All', 'Undo All'])('%s keeps verified citations during a history refresh between writes', async label => {
    const finish = pauseFirstWrite();
    await clickGroup(label, label === 'Apply All' ? ['pending', 'pending'] : ['applied', 'applied']);
    showChatSession('second');
    expect(store.get(externalReferenceItemMappingAtom)).toEqual({});
    expect(showChatSession('first')!.sessionId).toBe(first.sessionId);
    let resolve!: (value: null) => void;
    const lookup = vi.spyOn(matching, 'findExistingReference').mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const row = { source_id: 'W1', source: 'openalex', title: 'Paper', library_items: [] };
    first.set('threadRuns', [{ id: 'run', model_messages: [{ kind: 'request', parts: [{
        part_kind: 'tool-return', tool_name: 'search_external', tool_call_id: 'search', content: 'ok',
        metadata: { view: { view_type: 'external_reference_list', tool_name: 'search_external', references: [row] } },
    }] }] }]);
    first.set('restoreCitationRecords', false);
    expect(lookup).toHaveBeenCalledOnce();
    finish();
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    expect(write.mock.calls[1][1][1].externalItemMapping).toEqual(citations);
    resolve(null);
    await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom)).toEqual({ W1: null }));
    showChatSession('second');
    await vi.waitFor(() => expect(runs.commandPort('window', first.sessionId)).toBeNull());
});

it.each([false, true])('uses citations resolved during the first edit (left chat: %s)', async (left) => {
    const late = { W2: { library_id: 1, zotero_key: 'CITED002' } };
    write.mockImplementationOnce(async () => {
        if (left) showChatSession('second');
        runs.recordCitationImport(first.sessionId, 'first', 'W2', late.W2);
        return { zotero_key: 'NOTE0001' };
    });
    await clickGroup('Apply All', ['pending', 'pending']);
    expect(write.mock.calls.map(([, [, context]]) => context.externalItemMapping)).toEqual([citations, { ...citations, ...late }]);
});

it.each(['Apply All', 'Reject All', 'Full access'])('%s answers the clicked chat after preview teardown, then releases it', async label => {
    const grant = label === 'Full access';
    if (grant) first.set('activeRun', { id: 'run', status: 'in_progress', model_messages: [] });
    first.set('pendingApprovals', pending);
    let finish!: () => void;
    vi.mocked(dismissActiveEditNotePreview).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await clickGroup(label, ['pending', 'pending']);
    const second = showChatSession('second')!;
    second.set('pendingApprovals', pending);
    await Promise.resolve();
    expect(runs.commandPort('window', first.sessionId)).not.toBeNull();
    expect(first.get('pendingApprovals')).toEqual(pending);
    expect(first.set('beginApprovalVerdict')).toBe(false);
    finish();
    await vi.waitFor(() => expect(first.get('approvalVerdictInFlight')).toBe(false));
    expect(first.get('runApprovalPolicy')).toMatchObject({ fullAccess: grant });
    const answered = grant ? [...pending.keys()] : ids;
    expect(first.get('approvalResponseIntents')).toEqual(new Map(answered.map(id => [id, label !== 'Reject All'])));
    expect(first.get('pendingApprovals')).toEqual(grant ? new Map() : new Map([['other', pending.get('other')]]));
    expect(second.get('pendingApprovals')).toEqual(pending);
    expect(second.get('approvalResponseIntents')).toEqual(new Map());
    expect(second.get('runApprovalPolicy')).toMatchObject({ fullAccess: false });
    if (grant) first.set('activeRun', null);
    await vi.waitFor(() => expect(runs.commandPort('window', first.sessionId)).toBeNull());
});

it.each(['Apply All', 'Reject All'])('%s releases the claim and hold on preview failure, allowing only rejection', async label => {
    first.set('pendingApprovals', pending);
    vi.mocked(dismissActiveEditNotePreview).mockRejectedValueOnce(new Error('Preview failed'));
    await clickGroup(label, ['pending', 'pending']);
    expect(first.get('approvalVerdictInFlight')).toBe(false);
    expect(first.get('pendingApprovals')).toEqual(label === 'Apply All' ? pending : new Map([['other', pending.get('other')]]));
    showChatSession('second');
    await vi.waitFor(() => expect(runs.commandPort('window', first.sessionId)).toBeNull());
});

it('holds a single decision during reconnect and sends only the replacement approval once', () => {
    const send = vi.spyOn(AgentService.prototype, 'sendApprovalResponse').mockReturnValue(true);
    first.set('activeRun', { id: 'run', status: 'in_progress', model_messages: [] });
    first.set('wsReconnecting', { attempt: 1, maxAttempts: 3 });
    const el = document.createElement('div');
    const root = createRoot(el);
    const show = (actionId: string) => act(() => {
        const approval = { actionId, toolcallId: 'call', actionType: 'create_note' as const, actionData: { title: 'Note' } };
        first.set('pendingApprovals', new Map([[actionId, approval]]));
        root.render(React.createElement(Provider, { store }, React.createElement(AgentActionView, {
            runId: 'run', responseIndex: 0, toolcallId: 'call', toolName: 'create_note', pendingApproval: approval,
        })));
    });
    const apply = () => buttonByLabel(el, 'Apply')!;
    try {
        show('old');
        expect(apply().disabled).toBe(true);
        act(() => apply().click());
        expect(send).not.toHaveBeenCalled();
        show('new');
        act(() => first.set('wsReconnecting', null));
        expect(apply().disabled).toBe(false);
        const button = apply();
        act(() => button.click());
        act(() => button.click());
        // A late verdict for the superseded action cannot replay either decision.
        act(() => first.set('sendApprovalResponse', { actionId: 'old', approved: true }));
        expect(send.mock.calls.map(([id, approved]) => [id, approved])).toEqual([['new', true]]);
    } finally {
        act(() => root.unmount());
        first.set('activeRun', null);
    }
});
