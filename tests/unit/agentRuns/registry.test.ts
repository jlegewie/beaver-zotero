/**
 * The instance's run sessions: one per chat, viewed by any number of windows
 * and going on with none while it has work; it ends once nothing views it and
 * it is idle. Runs stop when the account changes or a library leaves the
 * scope, and end on shutdown. A session's operations are its own, not a
 * window's, and the undos a retry asks for run in the plugin realm.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

const { providerOptions, loadThreadRunsMock } = vi.hoisted(() => ({
    providerOptions: [] as ZoteroDataProviderOptions[],
    loadThreadRunsMock: vi.fn(),
}));

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/zoteroDataProvider', () => ({
    createZoteroDataProvider: (options: ZoteroDataProviderOptions) => {
        providerOptions.push(options);
        return {};
    },
}));
vi.mock('../../../src/services/deferredToolPolicy', async (importOriginal) => ({
    ...(await importOriginal<object>()),
    loadPreferences: () => ({ groupPreferences: {}, toolToGroup: {} }),
}));
vi.mock('@beaver/agent-core/run-state/loadThreadRuns', () => ({ loadThreadRuns: loadThreadRunsMock }));
vi.mock('@beaver/agent-core/transport/clientIdentity', () => ({
    resolveClientIdentity: () => ({ frontendVersion: '0.0.0-test', clientType: 'zotero-plugin', clientFeatures: [], zoteroInstance: {} }),
}));

import { AgentService } from '@beaver/agent-core/transport/agentService';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import type { ZoteroDataProviderOptions } from '../../../src/services/zoteroDataProvider';
import * as importWriter from '../../../src/services/itemImport/write';
import { importExternalReference } from '../../../src/services/manualActions/importItemActions';
import { createWSCallbacks } from '../../../src/services/agentRuns/runEngine';
import { sessionIn } from '../../helpers/runSession';
import { markExternalReferenceDeletedAtom } from '../../../src/services/agentRuns/citationMatches';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import { fakeViewer } from '../../helpers/runViewer';
import { createViewerRunHost, type RunViewer } from '../../../src/services/agentRuns/runViewer';
import { UnrecordedResults } from '../../../src/services/agentRuns/unrecordedResults';
import { ThreadPresence } from '../../../src/services/threads/threadPresence';
import { sessionOwner } from '../../../src/services/agentRuns/sessionPort';
import { installedMessage, messageRecords, messagesOnTheirWay } from '../../helpers/outgoingMessages';

/** A window's viewer whose methods are `vi.fn()`s, except those given. */
const viewer = fakeViewer;

function fakeAccount() {
    let listener: ((snapshot: { generation: number }) => void) | null = null;
    return {
        account: { subscribe: (next: typeof listener) => { listener = next; next!({ generation: 1 }); return () => { listener = null; }; } } as any,
        publish: (generation: number) => listener?.({ generation }),
    };
}

const beaver = () => (globalThis as any).Zotero.Beaver;

const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
};

const streaming = (id = 'run-1') => ({ id, status: 'in_progress', model_messages: [] }) as unknown as AgentRun;

/** The id of the session of `threadId` in the registry, or null when it has none. */
const chatSession = (runs: InstanceAgentRuns, threadId: string) =>
    runs.list().find((entry) => entry.threadId === threadId)?.sessionId ?? null;

/** The server admitted the run `port`'s session is running (its `thread` event): a response runs. */
const admitted = (runs: InstanceAgentRuns, port: { sessionId: string }) => {
    (runs as any).sessions.get(port.sessionId).session.admissions++;
};

describe('the instance\'s run sessions', () => {
    let runs: InstanceAgentRuns;
    let published: Array<{ name: string; detail: unknown }>;
    let fillListener: ((snapshot: unknown) => void) | null;
    let unseenStorage: string;

    beforeEach(() => {
        providerOptions.length = 0;
        published = [];
        fillListener = null;
        vi.clearAllMocks();
        (globalThis as any).Zotero.Beaver = {
            ...(beaver() ?? {}),
            searchableLibraryIds: [1, 2],
            libraryScopeInitialized: true,
            libraryRevocations: 0,
            account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) },
            mutations: { cancelOwner: vi.fn() },
            syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), cancelScheduledResume: vi.fn() },
            libraryOperations: { run: vi.fn(async () => ({})) },
            presence: undefined,
            runtime: {
                publish: (name: string, detail: unknown) => published.push({ name, detail }),
                subscribe: (_name: string, listener: (snapshot: unknown) => void) => {
                    fillListener = listener;
                    return () => { fillListener = null; };
                },
            },
        };
        unseenStorage = '';
        runs = new InstanceAgentRuns({ unseenStorage: { read: () => unseenStorage, write: (value) => { unseenStorage = value; } } });
    });

    afterEach(() => vi.restoreAllMocks());

    describe('an operation on an agent action', () => {
        const action = { id: 'action-1', run_id: 'run-1', action_type: 'create_collection', status: 'pending', proposed_data: {} } as any;
        let finish: (result: unknown) => void;
        let write: ReturnType<typeof vi.fn>;

        beforeEach(async () => {
            const { agentActionsService } = await import('@beaver/agent-core/transport/clients/agentActionsService');
            vi.spyOn(agentActionsService, 'getActionsForRun').mockResolvedValue([]);
            vi.spyOn(agentActionsService, 'acknowledgeActions').mockResolvedValue({ success: true, errors: [] } as any);
            write = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
            beaver().libraryOperations.run = write;
            runs.attachWindow('window-1', viewer());
            runs.attachWindow('window-2', viewer());
        });

        it('runs once at a time, and every window on the chat shows it in progress', async () => {
            const first = runs.open('window-1', 'thread-1');
            const second = runs.open('window-2', 'thread-1');
            first.set('threadAgentActions', [action]);

            const applying = first.set('applyAgentActions', { actions: [action], runId: 'run-1' }) as Promise<unknown>;
            await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
            expect(second.get('agentActionsInProgress')).toEqual(new Set(['action-1']));
            // The other window's Apply and Undo leave it alone.
            expect(await second.set('applyAgentActions', { actions: [action], runId: 'run-1' })).toEqual({ applied: [], failed: [], inProgress: ['action-1'] });
            expect(await second.set('undoAgentActions', { actions: [{ ...action, status: 'applied' }] })).toEqual({ undone: [], failed: [], inProgress: ['action-1'] });
            expect(write).toHaveBeenCalledOnce();
            // Its library write is the window's: a write still queued goes when that window closes.
            expect(write.mock.calls[0][2]).toMatchObject({ owner: 'window-1' });

            finish({ collection_key: 'COLL0001' });
            expect(await applying).toEqual({ applied: ['action-1'], failed: [] });
            expect(second.get('threadAgentActions')).toEqual([expect.objectContaining({ status: 'applied', result_data: { collection_key: 'COLL0001' } })]);
            expect(second.get('agentActionsInProgress')).toEqual(new Set());
        });

        it('goes on when the window that started it closes, and the session stays until it ends', async () => {
            const { agentActionsService } = await import('@beaver/agent-core/transport/clients/agentActionsService');
            const first = runs.open('window-1', 'thread-1');
            first.set('threadAgentActions', [action]);
            const applying = first.set('applyAgentActions', { actions: [action], runId: 'run-1' }) as Promise<unknown>;
            await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());

            runs.detachWindow('window-1');
            await flush();
            expect(chatSession(runs, 'thread-1')).not.toBeNull();

            finish({ collection_key: 'COLL0001' });
            expect(await applying).toEqual({ applied: ['action-1'], failed: [] });
            // The write's result reached the server.
            expect(agentActionsService.acknowledgeActions).toHaveBeenCalledWith('run-1', [{ action_id: 'action-1', result_data: { collection_key: 'COLL0001' } }], expect.objectContaining({ onlyUnapplied: true }));
            await flush();
            expect(chatSession(runs, 'thread-1')).toBeNull();
        });

        it('does not start once the instance shut down', async () => {
            const first = runs.open('window-1', 'thread-1');
            first.set('threadAgentActions', [action]);
            runs.shutdown('Zotero quitting');

            expect(await first.set('applyAgentActions', { actions: [action], runId: 'run-1' })).toEqual({ applied: [], failed: [], inProgress: ['action-1'] });
            expect(write).not.toHaveBeenCalled();
        });
    });

    it('renames a chat in its session when the thread cache renames it, whether or not a window shows it', () => {
        let publish: ((snapshot: any) => void) | null = null;
        beaver().threads = { subscribe: (next: typeof publish) => { publish = next; return () => {}; } };
        onTestFinished(() => { delete beaver().threads; });
        runs.start(fakeAccount().account);
        const shown = runs.open('window-1', 'thread-1');
        const background = runs.acquire('holder', 'thread-2');

        publish!({ entities: new Map([
            ['thread-1', { id: 'thread-1', name: 'Reading list' }],
            ['thread-2', { id: 'thread-2', name: 'Methods' }],
        ]) });

        expect(shown.get('currentThreadName')).toBe('Reading list');
        expect(background.get('currentThreadName')).toBe('Methods');
    });

    it('gives a new chat the name the list already has once the server names it', async () => {
        let publish: ((snapshot: any) => void) | null = null;
        beaver().threads = {
            subscribe: (next: typeof publish) => { publish = next; return () => {}; },
            // A list load brought the server's entry first; listing the chat publishes it.
            rememberNewChat: (id: string) => publish!({ entities: new Map([[id, { id, name: 'Counting to ten' }]]) }),
            setAwaitingInput: vi.fn(), touchThread: vi.fn(),
        };
        onTestFinished(() => { delete beaver().threads; });
        runs.start(fakeAccount().account);
        const port = runs.acquire('holder', null);
        port.set('currentThreadName', 'Count to ten');
        port.set('currentThreadId', 'thread-new');
        await flush();

        expect(port.get('currentThreadName')).toBe('Counting to ten');
    });

    it('sends the write results kept for an account once it signs in and its library scope is known, after dropping what the scope no longer covers', () => {
        let listener: ((snapshot: any) => void) | null = null;
        const account = { subscribe: (next: typeof listener) => { listener = next; next!({ generation: 1, session: null, scopeReady: false }); return () => {}; } } as any;
        const resume = vi.spyOn(runs.unrecorded, 'resume').mockImplementation(() => {});
        const drop = vi.spyOn(runs.unrecorded, 'dropExcluded');
        runs.start(account);
        const user = { user: { id: 'user-1' } };

        listener!({ generation: 2, session: user, scopeReady: false });
        expect(resume).not.toHaveBeenCalled();
        listener!({ generation: 2, session: user, scopeReady: true });
        expect(resume).toHaveBeenCalledOnce();
        // What the scope no longer covers goes first.
        expect(drop.mock.invocationCallOrder.at(-1)).toBeLessThan(resume.mock.invocationCallOrder[0]);
        // Later snapshots of the same sign-in (a profile refresh) send nothing again.
        listener!({ generation: 2, session: user, scopeReady: true });
        expect(resume).toHaveBeenCalledOnce();
        // Signed out, then in again.
        listener!({ generation: 3, session: null, scopeReady: false });
        listener!({ generation: 4, session: user, scopeReady: true });
        expect(resume).toHaveBeenCalledTimes(2);
    });

    it('gives each chat one session, which every window that opens the chat views', () => {
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', viewer());
        const first = runs.open('window-1', 'thread-1');
        expect(runs.open('window-2', 'thread-1').sessionId).toBe(first.sessionId);
        // A new chat is a session of its own.
        const fresh = runs.open('window-1', null);
        expect(fresh.sessionId).not.toBe(first.sessionId);
        expect(runs.list().find((entry) => entry.sessionId === first.sessionId)?.viewers).toEqual(['window-2']);
        expect(chatSession(runs, 'thread-1')).toBe(first.sessionId);
    });

    it('keeps a scan once per run and attachment after the last viewer leaves and the session ends', async () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', streaming());
        const report = providerOptions[0].onScanReadWithoutOcr!;
        runs.detachWindow('window-1');
        const scan = { runId: 'run-1', libraryId: 1, zoteroKey: 'PDF', reason: 'off', pageCount: 2 } as const;
        report(scan);
        report(scan);
        port.set('activeRun', { ...streaming(), status: 'completed' });
        await flush();
        expect(chatSession(runs, 'thread-1')).toBeNull();
        expect(runs.listScanReads()).toEqual([scan]);

        runs.closeAll('Account changed', 'account');
        report(scan);
        expect(runs.listScanReads()).toEqual([]);
    });

    it('bounds the scan history and drops it when library access changes', () => {
        runs.acquire('holder', 'thread-1');
        const report = providerOptions[0].onScanReadWithoutOcr!;
        for (let i = 0; i < 51; i++) {
            report({ runId: 'run-1', libraryId: 1, zoteroKey: String(i), reason: 'off', pageCount: 2 });
        }
        expect(runs.listScanReads()).toHaveLength(50);
        expect(runs.listScanReads()[0].zoteroKey).toBe('1');
        runs.closeAll('Library access changed');
        expect(runs.listScanReads()).toEqual([]);
    });

    it('keeps a session with a run going when its window opens another chat, and ends it once the run is over', async () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', streaming());
        runs.open('window-1', 'thread-2');
        await flush();
        expect(chatSession(runs, 'thread-1')).toBe(port.sessionId);

        port.set('activeRun', { ...streaming(), status: 'completed' });
        await flush();
        expect(chatSession(runs, 'thread-1')).toBeNull();
        expect(beaver().mutations.cancelOwner).toHaveBeenCalledWith(`run:${port.sessionId}`);
        expect(beaver().syncPause.releaseOwnerRuns).toHaveBeenCalledWith(`run:${port.sessionId}`);
    });

    it('lets a window answer a chat it does not show through a port that does not keep the chat', async () => {
        runs.attachWindow('window-1', viewer());
        const shown = runs.open('window-1', 'thread-1');
        shown.set('activeRun', streaming());
        runs.open('window-1', 'thread-2');
        await flush();

        const port = runs.commandPort('window-1', shown.sessionId)!;
        expect(port.sessionId).toBe(shown.sessionId);
        expect((port.get('activeRun') as AgentRun).id).toBe('run-1');
        // Its commands are the window's: a verdict claim it takes ends with the window.
        expect(port.set('beginApprovalVerdict')).toBe(true);
        expect(port.get('approvalVerdictInFlight')).toBe(true);
        runs.detachWindow('window-1');
        expect(port.get('approvalVerdictInFlight')).toBe(false);
        expect(runs.commandPort('window-1', shown.sessionId)).toBeNull();

        // Nothing it took keeps the chat once its run is over.
        runs.attachWindow('window-2', viewer());
        expect(runs.commandPort('window-2', shown.sessionId)).not.toBeNull();
        shown.set('activeRun', { ...streaming(), status: 'completed' });
        await flush();
        expect(chatSession(runs, 'thread-1')).toBeNull();
        expect(runs.commandPort('window-2', shown.sessionId)).toBeNull();
        expect(runs.commandPort('window-2', 'no-such-session')).toBeNull();
    });

    it('ends an idle chat as soon as nothing views it', () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        runs.open('window-1', 'thread-2');
        expect(chatSession(runs, 'thread-1')).toBeNull();
        expect(runs.portOf(port.sessionId)).toBeNull();
    });

    it('lets a run go on with no window, and keeps nothing of the window that closed', async () => {
        const shown = viewer();
        runs.attachWindow('window-1', shown);
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', streaming());

        runs.detachWindow('window-1');
        await flush();

        const [session] = runs.list();
        expect(session).toMatchObject({ sessionId: port.sessionId, viewers: [], busy: true });
        // Nothing stopped the run: its operations and sync pauses stay.
        expect(beaver().mutations.cancelOwner).not.toHaveBeenCalled();
        expect(beaver().syncPause.releaseOwnerRuns).not.toHaveBeenCalled();
        // Another window opening the chat views the same session.
        runs.attachWindow('window-2', viewer());
        expect(runs.open('window-2', 'thread-1').sessionId).toBe(port.sessionId);
    });

    it('runs a session\'s operations as its own, with its chat, run and approval policy', () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', { id: 'run-1', status: 'in_progress' } as AgentRun);
        port.set('runApprovalPolicy', { runId: 'run-1', fullAccess: true, approvedResources: new Set() });

        const operation = providerOptions[0].operationContext!();
        expect(operation).toMatchObject({
            owner: `run:${port.sessionId}`,
            threadId: 'thread-1',
            runId: 'run-1',
            fullAccess: true,
            accountGeneration: 1,
            userId: 'user-1',
        });
        expect(operation.externalRefs).toEqual({});
    });

    it('shares a single lookup and note snapshot between viewers, even after both leave', async () => {
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', viewer());
        const first = runs.open('window-1', 'thread-1');
        const second = runs.open('window-2', 'thread-1');
        first.set('activeRun', streaming());
        const row = { source: 'openalex', source_id: 'W1', library_items: [] };
        const checks = vi.fn();
        const off = second.sub('citationChecks', checks);
        await Promise.all([first.checkCitations([row], 'observe'), second.checkCitations([row], 'observe')]);
        expect(first.get('citationChecks')).toBe(second.get('citationChecks'));
        expect(checks).toHaveBeenCalledTimes(2);
        off();
        const mappings = () => providerOptions[0].operationContext!().externalItemMapping;
        expect(mappings()).toEqual({ W1: null });
        const item = { library_id: 1, zotero_key: 'NEWITEM1' };
        runs.recordCitationImport(first.sessionId, 'thread-1', 'W1', item);
        expect(mappings()).toEqual({ W1: item });
        runs.detachWindow('window-1');
        runs.detachWindow('window-2');
        expect(mappings()).toEqual({ W1: item });
    });

    it.each(['open', 'closed', 'reopened', 'duplicate', 'account changed'])(
        'records a delayed row import in the original chat only (%s)', async (when) => {
            let generation = 1;
            beaver().account.getGeneration = () => generation;
            beaver().agentRuns = runs;
            const item = { library_id: 12, library_ref: 'g42', zotero_key: 'GROUP001' };
            const local = { libraryID: 12, key: item.zotero_key, deleted: false, isRegularItem: () => true };
            vi.stubGlobal('Zotero', {
                ...Zotero, Libraries: { userLibraryID: 1 }, Groups: { getLibraryIDFromGroupID: () => 12 },
                Items: { getByLibraryAndKeyAsync: vi.fn(async () => local), loadDataTypes: vi.fn() },
            });
            onTestFinished(() => vi.unstubAllGlobals());
            const row = { source: 'openalex', source_id: 'W1', library_items: [] };
            runs.attachWindow('one', viewer());
            runs.attachWindow('two', viewer());
            const first = runs.open('one', 'original');
            if (when === 'open' || when === 'duplicate') runs.open('two', 'original');
            await first.checkCitations([row]);
            let finish!: () => void;
            vi.spyOn(importWriter, 'writeImportItem').mockImplementationOnce(() => new Promise((resolve, reject) => {
                finish = () => when === 'duplicate'
                    ? reject({ code: 'already_in_library', details: { existing_item: item } }) : resolve(item as any);
            }));
            const result = importExternalReference('W1', { sessionId: first.sessionId, threadId: 'original' });
            const other = runs.open('one', 'other');
            if (when === 'reopened') runs.open('two', 'original');
            if (when === 'account changed') generation++;
            finish();
            if (when === 'duplicate') await expect(result).rejects.toMatchObject({ code: 'already_in_library' });
            else await result;
            expect(other.get('citationChecks')).toEqual(new Map());
            const current = runs.open('two', 'original');
            if (when === 'closed' || when === 'account changed') {
                expect(current.sessionId).not.toBe(first.sessionId);
                expect((current.get('citationChecks') as Map<string, any>).get('W1')?.item).toBeUndefined();
            }
            await current.checkCitations([row], 'observe');
            const check = (current.get('citationChecks') as Map<string, any>).get('W1');
            if (when === 'account changed') expect(check.status).toBe('miss');
            else expect(check).toMatchObject({ status: 'found', item });
            if (when === 'closed') expect(Zotero.Items.getByLibraryAndKeyAsync).toHaveBeenCalledWith(12, item.zotero_key);
        },
    );

    it('rechecks a group key after disposal, trash and restore without a viewer', async () => {
        vi.useFakeTimers();
        const item = { library_id: 12, library_ref: 'g42', zotero_key: 'GROUP001' };
        const local = { libraryID: 12, key: item.zotero_key, deleted: true, isRegularItem: () => true };
        let notify!: _ZoteroTypes.Notifier.Notify;
        const unregisterObserver = vi.fn();
        vi.stubGlobal('Zotero', {
            ...Zotero, Libraries: { userLibraryID: 1 }, Groups: { getLibraryIDFromGroupID: () => 12 },
            Items: { get: () => local, getByLibraryAndKeyAsync: async () => local, loadDataTypes: vi.fn() },
            Notifier: { registerObserver: (observer: any) => { notify = observer.notify; return 'matches'; }, unregisterObserver },
        });
        onTestFinished(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
        runs.start(fakeAccount().account);
        runs.attachWindow('one', viewer());
        const first = runs.open('one', 'original');
        runs.recordCitationImport(first.sessionId, 'original', 'W1', item);
        runs.detachWindow('one');
        expect(runs.portOf(first.sessionId)).toBeNull();
        const reopened = runs.acquire('background', 'original');
        await reopened.checkCitations([{ source_id: 'W1', source: 'openalex', library_items: [] }]);
        const matches = () => providerOptions[1].operationContext!().externalItemMapping;
        expect(matches()).toEqual({ W1: null });
        local.deleted = false;
        notify('modify', 'item', [10], {});
        await vi.advanceTimersByTimeAsync(260);
        expect(matches()).toEqual({ W1: item });
        local.deleted = true;
        notify('trash', 'item', [10], {});
        await vi.advanceTimersByTimeAsync(260);
        expect(matches()).toEqual({ W1: null });
        runs.dispose('done');
        expect(unregisterObserver).toHaveBeenCalledWith('matches');
    });

    it('keeps citation changes with their chat after its window moves on', () => {
        const shown = viewer();
        runs.attachWindow('window-1', shown);
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', streaming());
        const session = sessionIn(runs, port.sessionId)!;
        runs.open('window-1', 'thread-2');

        const item = { library_id: 1, zotero_key: 'CITED001' };
        runs.recordCitationImport(port.sessionId, 'thread-1', 'W1', item);
        expect(providerOptions[0].operationContext!().externalItemMapping).toEqual({ W1: item });
        expect(providerOptions[1].operationContext!().externalItemMapping).toEqual({});

        session.store.set(markExternalReferenceDeletedAtom, 'W1');
        expect(providerOptions[0].operationContext!().externalItemMapping).toEqual({ W1: null });
        expect(providerOptions[1].operationContext!().externalItemMapping).toEqual({});
    });

    it('grants a created note to the run that is still running, with or without a window', () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', { id: 'run-1', status: 'in_progress' } as AgentRun);
        const operation = providerOptions[0].operationContext!();

        runs.detachWindow('window-1');
        operation.grantCreatedNote(1, 'NOTE0001');
        const granted = port.get('runApprovalPolicy') as { runId: string; approvedResources: Set<string> };
        expect(granted.runId).toBe('run-1');
        expect(granted.approvedResources.size).toBe(1);

        port.set('activeRun', { id: 'run-2', status: 'in_progress' } as AgentRun);
        operation.grantCreatedNote(1, 'NOTE0002');
        expect(port.get('runApprovalPolicy')).toBe(granted);
    });

    it('refuses a run beyond its capacity, not counting a session parked on a fill', async () => {
        runs.setCapacity(2);
        runs.attachWindow('window-1', viewer());
        const notified = vi.fn();
        const ports = ['thread-1', 'thread-2', 'thread-3'].map((thread) => {
            const port = runs.acquire(`holder-${thread}`, thread);
            return port;
        });
        ports[0].set('activeRun', streaming('run-1'));
        ports[1].set('activeRun', streaming('run-2'));
        await flush();

        const third = runs.portOf(ports[2].sessionId)!;
        await third.withThreadWriter(async () => notified());
        expect(notified).not.toHaveBeenCalled();

        // The second run parks on a fill: it holds no socket and no slot.
        ports[1].set('activeRun', { ...streaming('run-2'), status: 'completed' });
        ports[1].set('jobWait', { threadId: 'thread-2', runId: 'run-2', toolCallId: 'call-1', jobId: 'job-1' });
        await flush();
        expect(runs.list().find((entry) => entry.sessionId === ports[1].sessionId)?.busy).toBe(true);
        await third.withThreadWriter(async () => notified());
        expect(notified).toHaveBeenCalledOnce();
    });

    it('counts only chats that are working toward the limit, not those waiting on the user or a fill', async () => {
        runs.setCapacity(1);
        const session = (port: { sessionId: string }) => (runs as any).sessions.get(port.sessionId).session;
        const waiting = ['thread-1', 'thread-2', 'thread-3', 'thread-4'].map((thread, index) => {
            const port = runs.acquire(`holder-${thread}`, thread);
            port.set('activeRun', streaming(`run-${index}`));
            return port;
        });
        // Each waits live for the user, on a different card.
        waiting[0].set('pendingApprovals', new Map([['a1', { actionId: 'a1' }]]));
        waiting[1].set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
        waiting[2].set('pendingCreditConfirmations', new Map([['c1', { id: 'c1' }]]));
        waiting[3].set('pendingBatchApprovals', new Map([['b1', { id: 'b1' }]]));
        const next = runs.acquire('holder-thread-5', 'thread-5');
        await flush();
        expect(session(next).hooks.capacityRefusal('message')).toBeNull();

        // A run waiting live on the fill it started holds no slot while the fill runs.
        let fill = { state: 'running' };
        beaver().tableFills = { getJob: () => fill };
        onTestFinished(() => { delete beaver().tableFills; });
        const filling = runs.acquire('holder-thread-6', 'thread-6');
        filling.set('activeRun', streaming('run-6'));
        filling.set('jobWait', { threadId: 'thread-6', runId: 'run-6', toolCallId: 'call-1', jobId: 'job-1' });
        await flush();
        expect(session(next).hooks.capacityRefusal('message')).toBeNull();
        // Once the fill is done the run works again, and counts.
        fill = { state: 'done' };
        expect(session(next).hooks.capacityRefusal('message')).toMatchObject({ title: 'Chat limit reached' });

        // An answered card puts its chat back to work.
        fill = { state: 'running' };
        waiting[0].set('pendingApprovals', new Map());
        await flush();
        expect(session(next).hooks.capacityRefusal('message')?.text).toContain('when another chat finishes');
    });

    it('counts a resume that still applies its answers, though the parked run\'s other cards show', async () => {
        runs.setCapacity(1);
        const resume = runs.acquire('holder-1', 'thread-1');
        resume.set('activeRun', { ...streaming('resume-1'), user_prompt: { content: '', deferred_results: { 'call-1': {} } } });
        resume.set('pendingQuestions', new Map([['call-2', { id: 'call-2' }]]));
        resume.set('parkedAnswersInFlight', new Set(['call-1']));
        const next = (runs as any).sessions.get(runs.acquire('holder-2', 'thread-2').sessionId).session;
        await flush();
        expect(next.hooks.capacityRefusal('message')).toMatchObject({ title: 'Chat limit reached' });
        // Its answer applied, it waits on the card again: it holds no slot.
        resume.set('activeRun', {
            ...streaming('resume-1'),
            user_prompt: { content: '', deferred_results: { 'call-1': {} } },
            model_messages: [{ kind: 'request', parts: [{ part_kind: 'tool-return', tool_call_id: 'call-1', tool_name: 'x', content: 'ok' }] }],
        });
        await flush();
        expect(next.hooks.capacityRefusal('message')).toBeNull();
    });

    it('says what the limit refused: a message, a retry, an edited message or a continuation', async () => {
        runs.setCapacity(1);
        const working = runs.acquire('holder-1', 'thread-1');
        working.set('activeRun', streaming());
        const refused = (runs as any).sessions.get(runs.acquire('holder-2', 'thread-2').sessionId).session;
        await flush();
        expect(refused.hooks.capacityRefusal('message').text).toBe('Your message is saved. Send it when another chat finishes.');
        expect(refused.hooks.capacityRefusal('retry').text).toBe('Wait for another chat to finish or stop it, then try again.');
        expect(refused.hooks.capacityRefusal('edit').text).toBe('Your edit is saved. Send it when another chat finishes.');
        expect(refused.hooks.capacityRefusal('continue').text).toBe('You can continue when another chat finishes.');
    });

    it('says which run-session owners can no longer act: an ended session\'s, and those a stop replaced', () => {
        const close = vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
        const port = runs.acquire('holder', 'thread-1');
        const id = port.sessionId;
        expect(runs.ownerEnded(`run:${id}`)).toBe(false);
        expect(runs.ownerEnded(`session:${id}`)).toBe(false);
        // A stop gives the session a new owner: the old one is done.
        runs.closeAll('Library access changed');
        expect(beaver().mutations.cancelOwner).toHaveBeenCalledWith(`run:${id}`);
        expect(runs.ownerEnded(`run:${id}`)).toBe(true);
        expect(runs.ownerEnded(`run:${id}:1`)).toBe(false);
        expect(runs.ownerEnded(`session:${id}`)).toBe(false);
        runs.release('holder', id);
        expect(runs.ownerEnded(`run:${id}:1`)).toBe(true);
        expect(runs.ownerEnded(`session:${id}`)).toBe(true);
        // Not a session's owner: not the registry's to say.
        expect(runs.ownerEnded('main-window-1')).toBe(false);
        close.mockRestore();
    });

    it('tells a refusal only to the window that pressed the button, which holds what it is about', async () => {
        runs.setCapacity(1);
        const working = runs.acquire('holder-1', 'thread-1');
        working.set('activeRun', streaming());
        const windows = ['window-1', 'window-2', 'window-3'].map((id) => {
            const shown = viewer();
            runs.attachWindow(id, shown);
            return { id, shown, port: runs.open(id, 'thread-2') };
        });
        await flush();
        const told = () => windows.map(({ shown }) => (shown.notify as ReturnType<typeof vi.fn>).mock.calls.map(([, notice]) => notice.title));

        // A message, a Retry, an edit, a Continue: refused for the limit.
        await windows[0].port.withThreadWriter(async () => undefined);
        expect(told()).toEqual([['Chat limit reached'], [], []]);
        expect(windows[1].port.refuseAtCapacity()).toBe(true);
        expect(told()).toEqual([['Chat limit reached'], ['Chat limit reached'], []]);
        await windows[2].port.set('regenerateFromRun', { runId: 'run-0' });
        expect(told()[2]).toEqual(['Chat limit reached']);
        expect(told()[0]).toHaveLength(1);
        expect(told()[1]).toHaveLength(1);
    });

    it('keeps a refusal with the message it refused, and tells that window also once it shows another chat', async () => {
        runs.setCapacity(1);
        const working = runs.acquire('holder-1', 'thread-1');
        working.set('activeRun', streaming());
        const first = viewer();
        const second = viewer();
        runs.attachWindow('window-1', first);
        runs.attachWindow('window-2', second);
        const firstPort = runs.open('window-1', 'thread-2');
        const secondPort = runs.open('window-2', 'thread-2');
        await flush();
        // The first window's message is on its way when the second's is refused.
        const firstToken = firstPort.beginSend(draftOf('first'))!;
        const secondToken = secondPort.beginSend(draftOf('second'))!;
        await secondPort.withThreadWriter(async () => undefined, { sendToken: secondToken });
        const refusal = (token: string) => messageRecords(runs).get(token)?.refusal ?? null;
        expect(refusal(secondToken)).toBe('Chat limit reached');
        // Not the first window's reason, whatever command comes next.
        expect(refusal(firstToken)).toBeNull();
        await firstPort.withThreadWriter(async () => undefined);
        expect(refusal(secondToken)).toBe('Chat limit reached');
        // Read once, with the message, as it ends.
        expect(secondPort.sendNotInstalled(secondToken, true)).toEqual({ inMessageBox: true, refused: true });

        // A notice for the window that pressed Retry reaches it after it left the chat.
        runs.open('window-2', 'thread-3');
        const session = (runs as any).sessions.get(firstPort.sessionId).session;
        session.host.notify(session.store.set, { type: 'error', title: 'Retry failed', text: 'x', expire: true }, 'window-2');
        expect((second.notify as ReturnType<typeof vi.fn>).mock.calls.map(([, notice]) => notice.title)).toEqual(['Chat limit reached', 'Retry failed']);
        // Only its own refusal.
        expect(first.notify).toHaveBeenCalledOnce();
    });

    it('tells a refusal of the session\'s own command (an automatic retry) to every window that shows the chat', async () => {
        const presence = new ThreadPresence();
        beaver().presence = presence;
        const { withThreadWriter } = await import('../../../src/services/agentRuns/runEngine');
        const windows = ['window-1', 'window-2'].map((id) => {
            const shown = viewer();
            runs.attachWindow(id, shown);
            return { shown, port: runs.open(id, 'thread-2') };
        });
        // A window pressed something earlier; the automatic retry is not its command.
        windows[0].port.set('currentThreadName', 'Methods');
        presence.claim('session:elsewhere', 'thread-2', 0, 'session:elsewhere');
        const session = (runs as any).sessions.get(windows[0].port.sessionId).session;

        await withThreadWriter(session, async () => undefined, 'automatic');
        for (const { shown } of windows) {
            expect(shown.notify).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining({ title: 'This chat is busy' }));
        }

        // The same refusal of a window's message: only there.
        await windows[1].port.withThreadWriter(async () => undefined);
        expect(windows[0].shown.notify).toHaveBeenCalledOnce();
        expect(windows[1].shown.notify).toHaveBeenCalledTimes(2);
    });

    it('keeps a message that was not sent for its chat, tells the window that sent it, and gives it to the window that opens the chat', () => {
        const sender = viewer();
        runs.attachWindow('window-1', sender);
        runs.attachWindow('window-2', viewer());
        const port = runs.open('window-1', 'thread-1');
        port.set('currentThreadName', 'Methods');
        runs.open('window-1', 'thread-2');
        const draft = { content: 'hello', pills: [], items: [{ libraryId: 1, key: 'ITEM0001' }], automaticItemKeys: [], collections: [], automaticCollections: [], views: [], files: [], readerAction: null };

        port.keepUnsentMessage(draft, null);
        expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith({ threadId: 'thread-1', threadName: 'Methods', reason: null });
        // Kept with no window showing the chat; the next window that opens it takes it, and says it is back.
        expect(runs.takeUnsentMessage('window-2', 'thread-2')).toBeNull();
        expect(runs.takeUnsentMessage('window-2', 'thread-1')).toEqual({ ...draft, notice: '' });
        expect(runs.takeUnsentMessage('window-1', 'thread-1')).toBeNull();
    });

    it('keeps a new chat\'s unsent message for the window that sent it, and for any once that window closed', () => {
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', viewer());
        const draft = (content: string) => ({ content, pills: [], items: [], automaticItemKeys: [], collections: [], automaticCollections: [], views: [], files: [], readerAction: null });
        runs.open('window-1', null).keepUnsentMessage(draft('first'), null);
        expect(runs.takeUnsentMessage('window-2', null)).toBeNull();
        runs.detachWindow('window-1');
        expect(runs.takeUnsentMessage('window-2', null)?.content).toBe('first');
    });

    const draftOf = (content: string) => ({ content, pills: [], items: [], automaticItemKeys: [], collections: [], automaticCollections: [], views: [], files: [], readerAction: null });

    /** A message sent from `windowId` in `thread`, its run installed; returns its port, session and token. */
    function sentMessage(windowId: string, thread: string | null, content: string, runId: string) {
        const port = runs.open(windowId, thread);
        const session = (runs as any).sessions.get(port.sessionId).session;
        const token = port.beginSend(draftOf(content))!;
        port.set('activeRun', streaming(runId));
        // Installed: the send no longer holds the session.
        session.hooks.messages.installed(token, runId);
        return { port, session, token };
    }

    /** An edit of run `from`'s message, begun in `port`'s window, sent as run `to` in its place. */
    function editedRetry(port: any, session: any, from: string, to: string, retriedBy: string | null, prompt: any) {
        const token = port.beginEdit(prompt);
        port.set('activeRun', streaming(to));
        session.hooks.messages.installed(token, to, prompt);
        session.hooks.messageRetried(from, to, retriedBy, true);
        return token;
    }

    /** The server's history of a chat: `runIds` saved. */
    async function serverHistory(...runIds: string[]) {
        const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
        return vi.spyOn(service, 'getThreadRuns').mockResolvedValue({
            runs: runIds.map((id) => ({ id })), tail_run_id: runIds.at(-1) ?? null, activity: { state: 'idle', run_id: null },
        } as any);
    }

    /** The server's copy of run `runId`, looked up by its id: saved, or not found. */
    async function serverRun(runId: string, saved: boolean) {
        const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
        return vi.spyOn(service, 'getRun').mockImplementation(async (id: string) => {
            if (saved && id === runId) return { run: { id } as AgentRun, agent_actions: null };
            throw Object.assign(new Error('Not found'), { status: 404 });
        });
    }

    const fail = (port: { set(name: string, ...args: unknown[]): unknown }, runId: string) =>
        port.set('activeRun', { ...streaming(runId), status: 'error' });

    describe('a message whose run failed before the server admitted it', () => {
        it('stays on the failed run\'s card while its chat is shown: no notice, nothing in a message box', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            await serverHistory();
            const { port } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            fail(port, 'run-1');
            await flush();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
            expect(runs.listMessagesOnCards()).toEqual([
                { threadId: 'thread-1', sessionId: port.sessionId, runId: 'run-1', content: 'lost', seen: true },
            ]);
        });

        it('goes back to its chat\'s message box, quietly, once the user left the chat without retrying it', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            await serverHistory();
            const { port } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            fail(port, 'run-1');
            await flush();
            runs.open('window-1', 'thread-2');
            await flush();
            expect(chatSession(runs, 'thread-1')).toBeNull();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('lost');
        });

        it('goes back to its chat, with a notice, when the window had left the chat before it failed', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            await serverHistory();
            const { port } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            runs.open('window-1', 'thread-2');
            fail(port, 'run-1');
            await flush();
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'thread-1', reason: null }));
            expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('lost');
        });

        it('stays on the card while another window shows the chat, and goes back once neither does', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            runs.attachWindow('window-2', viewer());
            await serverHistory();
            const { port } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            runs.open('window-2', 'thread-1');
            fail(port, 'run-1');
            await flush();
            runs.open('window-1', 'thread-2');
            await flush();
            expect(runs.listMessagesOnCards()).toHaveLength(1);
            expect(runs.listUnsentMessages()).toEqual([]);
            runs.open('window-2', 'thread-3');
            await flush();
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.takeUnsentMessage('window-2', 'thread-1')?.content).toBe('lost');
        });

        it('in a new chat, goes to the message box of the next new chat once the user leaves it', async () => {
            runs.attachWindow('window-1', viewer());
            const lookup = await serverRun('run-1', false);
            const { port } = sentMessage('window-1', null, 'first question', 'run-1');
            fail(port, 'run-1');
            await flush();
            expect(runs.listMessagesOnCards()).toHaveLength(1);
            runs.open('window-1', null);
            await flush();
            expect(lookup).toHaveBeenCalledWith('run-1');
            expect(runs.takeUnsentMessage('window-1', null)?.content).toBe('first question');
        });

        it('is kept quietly for its chat when its window opened the chat again while the server was asked, for that window to take', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            let answer!: (value: unknown) => void;
            const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
            vi.spyOn(service, 'getThreadRuns').mockReturnValue(new Promise((resolve) => { answer = resolve; }) as any);
            const { port } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            fail(port, 'run-1');
            await flush();
            runs.open('window-1', 'thread-2');
            await flush();
            runs.open('window-1', 'thread-1');
            answer({ runs: [], tail_run_id: null, activity: { state: 'idle', run_id: null } });
            await flush();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            // Published: a window that shows the chat takes it (`attachUnsentNoticeProjection`).
            expect(published.filter(({ name }) => name === 'agent-runs:unsent').at(-1)?.detail).toEqual([{ threadId: 'thread-1', windowId: 'window-1' }]);
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: 'lost' })]);
        });

        it('is sent once when the card is retried, and nothing is kept once the server admits the retry', async () => {
            runs.attachWindow('window-1', viewer());
            await serverHistory();
            const { port, session, token } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            fail(port, 'run-1');
            await flush();
            // Retry replaces the failed run with one that asks the message again.
            port.set('activeRun', streaming('run-2'));
            session.hooks.messageRetried('run-1', 'run-2');
            expect(installedMessage(runs, session)).toEqual({ token, runId: 'run-2' });
            expect(runs.listMessagesOnCards()).toEqual([]);
            session.hooks.messages.admitted(session.hooks.messages.pendingRunId());
            port.set('activeRun', { ...streaming('run-2'), status: 'completed' });
            runs.open('window-1', 'thread-2');
            await flush();
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(runs.listUnsentMessages()).toEqual([]);
        });

        it('stays on the replacement\'s card when the retry fails again, and goes back once', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            await serverHistory();
            const { port, session } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            fail(port, 'run-1');
            await flush();
            port.set('threadRuns', []);
            port.set('activeRun', streaming('run-2'));
            session.hooks.messageRetried('run-1', 'run-2');
            fail(port, 'run-2');
            await flush();
            expect(runs.listMessagesOnCards()).toEqual([expect.objectContaining({ runId: 'run-2', content: 'lost' })]);
            runs.open('window-1', 'thread-2');
            await flush();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: 'lost' })]);
        });

        it('goes back to the message box when a retry takes it out of the chat with no failed run in its place', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            await serverHistory();
            const { port, session } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            fail(port, 'run-1');
            await flush();
            port.set('activeRun', streaming('run-2'));
            session.hooks.messageRetried('run-1', 'run-2');
            port.set('activeRun', null);
            await flush();
            expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'thread-1' }));
            expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('lost');
        });

        describe('replaced by an edited retry', () => {
            const edit = { content: 'rewritten', attachments: [
                { type: 'item', library_id: 1, zotero_key: 'ITEM0001' },
                { type: 'collection', library_id: 1, zotero_key: 'COLL0001', name: 'Methods', parent_key: null },
                { type: 'table', reference: { kind: 'table', key: 'u-TABLE001', title: 'Results' } },
                { type: 'external_file', ext_key: 'EXTFILE1', filename: 'notes.pdf', content_kind: 'pdf', mime_type: 'application/pdf', file_size: 10 },
            ] } as any;

            it('follows the edit instead: nothing kept once the server admits it', async () => {
                runs.attachWindow('window-1', viewer());
                await serverHistory();
                const { port, session } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
                fail(port, 'run-1');
                await flush();
                const token = editedRetry(port, session, 'run-1', 'run-2', 'window-1', edit);
                expect(installedMessage(runs, session)).toEqual({ token, runId: 'run-2' });
                session.hooks.messages.admitted(session.hooks.messages.pendingRunId());
                port.set('activeRun', { ...streaming('run-2'), status: 'completed' });
                runs.open('window-1', 'thread-2');
                await flush();
                expect(runs.listMessagesOnCards()).toEqual([]);
                expect(runs.listUnsentMessages()).toEqual([]);
            });

            it('keeps the edit on its card when it fails too, and gives the edit back, with its sources, once the user leaves', async () => {
                const libraries = (globalThis as any).Zotero.Libraries;
                (globalThis as any).Zotero.Libraries = { ...libraries, userLibraryID: 1 };
                onTestFinished(() => { (globalThis as any).Zotero.Libraries = libraries; });
                const sender = viewer();
                runs.attachWindow('window-1', sender);
                await serverHistory();
                const { port, session } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
                fail(port, 'run-1');
                await flush();
                port.set('threadRuns', []);
                editedRetry(port, session, 'run-1', 'run-2', 'window-1', edit);
                fail(port, 'run-2');
                await flush();
                expect(runs.listMessagesOnCards()).toEqual([expect.objectContaining({ runId: 'run-2', content: 'rewritten' })]);
                runs.open('window-1', 'thread-2');
                await flush();
                expect(sender.messageNotSent).not.toHaveBeenCalled();
                const kept = runs.takeUnsentMessage('window-1', 'thread-1');
                expect(kept).toMatchObject({
                    content: 'rewritten',
                    items: [{ libraryId: 1, key: 'ITEM0001' }, { libraryId: 1, key: 'TABLE001' }],
                    collections: [expect.objectContaining({ zotero_key: 'COLL0001', name: 'Methods' })],
                    fileKeys: ['EXTFILE1'],
                });
            });

            it('follows an edit of a message that was not on a card, should it fail before the server admits it', async () => {
                const sender = viewer();
                runs.attachWindow('window-1', sender);
                await serverHistory();
                const port = runs.open('window-1', 'thread-1');
                const session = (runs as any).sessions.get(port.sessionId).session;
                port.set('threadRuns', [{ ...streaming('run-0'), status: 'completed' }]);
                editedRetry(port, session, 'run-0', 'run-2', 'window-1', edit);
                // The window had moved on when it failed.
                runs.open('window-1', 'thread-2');
                fail(port, 'run-2');
                await flush();
                expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'thread-1' }));
                expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('rewritten');
            });
        });

        it('goes back to the message box at once when the chat\'s saved history replaces its card, with no retry of it', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            await serverHistory('run-0', 'run-other');
            const { port } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            fail(port, 'run-1');
            await flush();
            // A Retry found a turn saved elsewhere and loaded the saved history, which lacks the card.
            port.set('activeRun', null);
            port.set('threadRuns', [{ ...streaming('run-0'), status: 'completed' }, { ...streaming('run-other'), status: 'completed' }]);
            await flush();
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'thread-1' }));
            expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('lost');
        });

        it('is not given back when the server has its run after all (the connection dropped after it took it)', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const history = await serverHistory('run-3');
            const { port } = sentMessage('window-1', 'thread-3', 'taken', 'run-3');
            fail(port, 'run-3');
            await flush();
            runs.open('window-1', 'thread-4');
            await flush();
            expect(history).toHaveBeenCalledWith('thread-3', false);
            expect(runs.takeUnsentMessage('window-1', 'thread-3')).toBeNull();

            // Nor when its window had left the chat before it failed.
            const left = sentMessage('window-1', 'thread-3', 'taken', 'run-3');
            runs.open('window-1', 'thread-5');
            fail(left.port, 'run-3');
            await flush();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
        });

        describe('when the user stopped it', () => {
            const stop = (port: { set(name: string, ...args: unknown[]): unknown }, runId: string) =>
                port.set('activeRun', { ...streaming(runId), status: 'canceled' });

            it('stays on the stopped run\'s card while its chat is shown: no notice, nothing in a message box', async () => {
                const sender = viewer();
                runs.attachWindow('window-1', sender);
                await serverHistory();
                const { port } = sentMessage('window-1', 'thread-4', 'stopped', 'run-4');
                stop(port, 'run-4');
                await flush();
                expect(sender.messageNotSent).not.toHaveBeenCalled();
                expect(runs.listUnsentMessages()).toEqual([]);
                expect(runs.listMessagesOnCards()).toEqual([
                    { threadId: 'thread-4', sessionId: port.sessionId, runId: 'run-4', content: 'stopped', seen: true },
                ]);
                expect(messagesOnTheirWay(runs).size).toBe(0);
            });

            it('goes back to its chat\'s message box quietly once the session ends without a retry', async () => {
                const sender = viewer();
                runs.attachWindow('window-1', sender);
                await serverHistory();
                const { port } = sentMessage('window-1', 'thread-4', 'stopped', 'run-4');
                stop(port, 'run-4');
                await flush();
                runs.open('window-1', 'thread-5');
                await flush();
                expect(chatSession(runs, 'thread-4')).toBeNull();
                expect(sender.messageNotSent).not.toHaveBeenCalled();
                expect(runs.listMessagesOnCards()).toEqual([]);
                expect(runs.takeUnsentMessage('window-1', 'thread-4')?.content).toBe('stopped');

                // Quietly too when no window showed the chat as it was stopped.
                const left = sentMessage('window-1', 'thread-6', 'stopped unseen', 'run-6');
                runs.open('window-1', 'thread-5');
                stop(left.port, 'run-6');
                await flush();
                expect(sender.messageNotSent).not.toHaveBeenCalled();
                expect(runs.takeUnsentMessage('window-1', 'thread-6')?.content).toBe('stopped unseen');
            });

            it('is not given back when the server saved its run after all', async () => {
                runs.attachWindow('window-1', viewer());
                await serverHistory('run-4');
                const { port } = sentMessage('window-1', 'thread-4', 'stopped', 'run-4');
                stop(port, 'run-4');
                await flush();
                runs.open('window-1', 'thread-5');
                await flush();
                expect(runs.listUnsentMessages()).toEqual([]);
            });

            it('in a new chat, is not given back when the server saved its run before naming the chat here', async () => {
                runs.attachWindow('window-1', viewer());
                const lookup = await serverRun('run-7', true);
                const { port } = sentMessage('window-1', null, 'stopped first question', 'run-7');
                stop(port, 'run-7');
                await flush();
                runs.open('window-1', null);
                await flush();
                expect(lookup).toHaveBeenCalledWith('run-7');
                expect(runs.listUnsentMessages()).toEqual([]);
            });

            it('is sent once when its card is retried, and nothing is kept once the server admits the retry', async () => {
                runs.attachWindow('window-1', viewer());
                await serverHistory();
                const { port, session, token } = sentMessage('window-1', 'thread-4', 'stopped', 'run-4');
                stop(port, 'run-4');
                await flush();
                port.set('activeRun', streaming('run-5'));
                session.hooks.messageRetried('run-4', 'run-5', 'window-1');
                expect(installedMessage(runs, session)).toEqual({ token, runId: 'run-5' });
                expect(runs.listMessagesOnCards()).toEqual([]);
                session.hooks.messages.admitted(session.hooks.messages.pendingRunId());
                port.set('activeRun', { ...streaming('run-5'), status: 'completed' });
                runs.open('window-1', 'thread-5');
                await flush();
                expect(runs.listMessagesOnCards()).toEqual([]);
                expect(runs.listUnsentMessages()).toEqual([]);
            });
        });

        it('is dropped with the other account\'s messages when the account changes', async () => {
            const { account, publish } = fakeAccount();
            runs.start(account);
            runs.attachWindow('window-1', viewer());
            await serverHistory();
            const { port } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
            fail(port, 'run-1');
            await flush();
            publish(2);
            runs.open('window-1', 'thread-2');
            await flush();
            expect(runs.listMessagesOnCards()).toEqual([]);
            expect(runs.listUnsentMessages()).toEqual([]);
        });
    });

    it('follows a send until the server admits or refuses it', () => {
        const sender = viewer();
        runs.attachWindow('window-1', sender);
        const admitted = sentMessage('window-1', 'thread-1', 'admitted', 'run-1');
        admitted.session.hooks.messages.admitted(admitted.session.hooks.messages.pendingRunId());
        expect(messagesOnTheirWay(runs).size).toBe(0);

        // Refused (an admission conflict): back in the message box, with
        // the reason, and its run out of the chat, so it is not also on a card.
        const refused = sentMessage('window-1', 'thread-2', 'busy', 'run-2');
        refused.session.hooks.messages.refusedByServer('This chat is busy');
        expect(sender.messageNotSent).toHaveBeenCalledWith({ threadId: 'thread-2', threadName: null, reason: 'This chat is busy' });
        expect(runs.takeUnsentMessage('window-1', 'thread-2')?.content).toBe('busy');
        expect(refused.port.get('activeRun')).toBeNull();
        expect(runs.listMessagesOnCards()).toEqual([]);
    });

    it('gives back a message refused before its run started, unless it is still in the window\'s message box', () => {
        const sender = viewer();
        runs.attachWindow('window-1', sender);
        const port = runs.open('window-1', 'thread-1');
        port.sendNotInstalled(port.beginSend(draftOf('in the box'))!, true);
        expect(runs.listUnsentMessages()).toEqual([]);
        port.sendNotInstalled(port.beginSend(draftOf('left behind'))!, false);
        expect(sender.messageNotSent).toHaveBeenCalledOnce();
        expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('left behind');
        // Stopped by the user: kept without a word.
        port.sendNotInstalled(port.beginSend(draftOf('stopped'))!, false, { silent: true });
        expect(sender.messageNotSent).toHaveBeenCalledOnce();
        expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('stopped');
    });

    it('keeps the chat of a message being sent while its window opens another chat', async () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        const token = port.beginSend(draftOf('resolving'))!;
        runs.open('window-1', 'thread-2');
        await flush();
        expect(chatSession(runs, 'thread-1')).toBe(port.sessionId);
        port.sendNotInstalled(token, false);
        await flush();
        expect(chatSession(runs, 'thread-1')).toBeNull();
        expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('resolving');
    });

    describe('a message the server had yet to admit when a library leaves the scope', () => {
        it('goes back to its chat when the server does not have its run, and its run leaves the chat', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const history = await serverHistory();
            const { port } = sentMessage('window-1', 'thread-1', 'scope changed', 'run-1');
            runs.closeAll('Library access changed');
            // Not also on a stopped run's card, whose Retry would send it again.
            expect(port.get('activeRun')).toBeNull();
            await flush();
            expect(port.get('threadRuns')).toEqual([]);
            expect(history).toHaveBeenCalledWith('thread-1', false);
            expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'thread-1', reason: 'Library access changed' }));
            expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('scope changed');
        });

        it('is not given back when the server admitted it and only its confirmation was lost', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            await serverHistory('run-1');
            const { port } = sentMessage('window-1', 'thread-1', 'admitted after all', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
            // Out of the chat at once, so no Retry can resend it meanwhile. The
            // chat offers a refresh, which shows the run the server has; no
            // window moves by itself.
            expect(port.get('activeRun')).toBeNull();
            expect(port.get('threadConflict')).toBe('thread_tail_mismatch');
            expect(sender.reloadThread).not.toHaveBeenCalled();
        });

        it('in a new chat, is looked up by its run, and not given back when the server saved it', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const lookup = await serverRun('run-1', true);
            sentMessage('window-1', null, 'first question', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            expect(lookup).toHaveBeenCalledWith('run-1');
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
        });

        it('in a new chat the server saved and named, moves no window and offers nothing: the chat is in the lists', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
            vi.spyOn(service, 'getRun').mockResolvedValue({ run: { id: 'run-1', thread_id: 'thread-new' } as any, agent_actions: null });
            const { port } = sentMessage('window-1', null, 'first question', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            expect(runs.listUnsentMessages()).toEqual([]);
            expect(sender.reloadThread).not.toHaveBeenCalled();
            expect(port.get('threadConflict')).toBeNull();
        });

        it('offers no refresh to a chat a load since already shows the saved run in', async () => {
            runs.attachWindow('window-1', viewer());
            let answer!: (value: unknown) => void;
            const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
            vi.spyOn(service, 'getThreadRuns').mockReturnValue(new Promise((resolve) => { answer = resolve; }) as any);
            const { port } = sentMessage('window-1', 'thread-1', 'saved after all', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            // A window refreshed the chat meanwhile, and the load brought the run in.
            port.set('threadRuns', [{ ...streaming('run-1'), status: 'canceled' }]);
            answer({ runs: [{ id: 'run-1' }], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } });
            await flush();
            expect(port.get('threadConflict')).toBeNull();
        });

        it('offers no refresh to a chat that has a new message going by the time the server answers', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            let answer!: (value: unknown) => void;
            const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
            vi.spyOn(service, 'getThreadRuns').mockReturnValue(new Promise((resolve) => { answer = resolve; }) as any);
            const { port } = sentMessage('window-1', 'thread-1', 'saved after all', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            port.set('activeRun', streaming('run-2'));
            answer({ runs: [{ id: 'run-1' }], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } });
            await flush();
            expect(port.get('threadConflict')).toBeNull();
            expect(runs.listUnsentMessages()).toEqual([]);
        });

        it('goes back to the chat it was typed in, though a later message named the session meanwhile', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            let answer!: (value: unknown) => void;
            const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
            vi.spyOn(service, 'getRun').mockReturnValue(new Promise((resolve) => { answer = resolve; }) as any);
            const { port } = sentMessage('window-1', null, 'first question', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            // Another message in the same window starts the chat, and the server names it.
            port.set('currentThreadId', 'thread-2');
            port.set('currentThreadName', 'Second question');
            await flush();
            answer({ run: null, agent_actions: null });
            await flush();
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: null, content: 'first question' })]);
            expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: null, threadName: null }));
            expect(runs.takeUnsentMessage('window-1', 'thread-2')).toBeNull();
        });

        it('in a new chat the server never saved, goes back to the next new chat', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            await serverRun('run-1', false);
            sentMessage('window-1', null, 'first question', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            expect(sender.messageNotSent).toHaveBeenCalledOnce();
            expect(runs.takeUnsentMessage('window-1', null)?.content).toBe('first question');
        });

        it('is given back when the server cannot be asked after a few tries, rather than lost', async () => {
            vi.useFakeTimers();
            onTestFinished(() => { vi.useRealTimers(); });
            runs.attachWindow('window-1', viewer());
            const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
            const history = vi.spyOn(service, 'getThreadRuns').mockRejectedValue(new Error('offline'));
            sentMessage('window-1', 'thread-1', 'scope changed', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            expect(runs.listUnsentMessages()).toEqual([]);
            await vi.advanceTimersByTimeAsync(5_000);
            expect(history).toHaveBeenCalledTimes(3);
            expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('scope changed');
        });

        it('asks again while the server still reserves its run, and keeps nothing once the run shows as saved', async () => {
            vi.useFakeTimers();
            onTestFinished(() => { vi.useRealTimers(); });
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
            const history = vi.spyOn(service, 'getThreadRuns')
                .mockResolvedValueOnce({ runs: [], tail_run_id: null, activity: { state: 'active', run_id: 'run-1' } } as any)
                .mockResolvedValue({ runs: [{ id: 'run-1' }], tail_run_id: 'run-1', activity: { state: 'idle', run_id: null } } as any);
            const { port } = sentMessage('window-1', 'thread-1', 'saved late', 'run-1');
            runs.closeAll('Library access changed');
            await vi.advanceTimersByTimeAsync(5_000);
            expect(history).toHaveBeenCalledTimes(2);
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
            expect(port.get('activeRun')).toBeNull();
            expect(port.get('threadConflict')).toBe('thread_tail_mismatch');
        });

        it('is admitted once when the server confirms it before the scope change, and nothing is kept', async () => {
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const history = await serverHistory();
            const { session } = sentMessage('window-1', 'thread-1', 'admitted first', 'run-1');
            session.hooks.messages.admitted(session.hooks.messages.pendingRunId());
            runs.closeAll('Library access changed');
            await flush();
            expect(history).not.toHaveBeenCalled();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
        });
    });

    describe('when the account changes', () => {
        it('drops a message the server had yet to admit, saying nothing of the previous account', async () => {
            const { account, publish } = fakeAccount();
            runs.start(account);
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const history = await serverHistory();
            const { port } = sentMessage('window-1', 'thread-1', 'old account', 'run-1');
            port.set('currentThreadName', 'Old account chat');
            publish(2);
            await flush();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(history).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
            expect(runs.listMessagesOnCards()).toEqual([]);
        });

        it('drops a message given back for a scope change while the server was still being asked', async () => {
            const { account, publish } = fakeAccount();
            runs.start(account);
            let generation = 1;
            beaver().account.getGeneration = () => generation;
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            let answer!: (value: unknown) => void;
            const service = (await import('@beaver/agent-core/transport/agentService')).agentRunService;
            vi.spyOn(service, 'getThreadRuns').mockReturnValue(new Promise((resolve) => { answer = resolve; }) as any);
            sentMessage('window-1', 'thread-1', 'old account', 'run-1');
            runs.closeAll('Library access changed');
            await flush();
            generation = 2;
            publish(2);
            answer({ runs: [], tail_run_id: null, activity: { state: 'idle', run_id: null } });
            await flush();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
        });

        it('ends the session of a message still being prepared, which the window had left', async () => {
            const { account, publish } = fakeAccount();
            runs.start(account);
            const sender = viewer();
            runs.attachWindow('window-1', sender);
            const port = runs.open('window-1', 'thread-1');
            port.beginSend(draftOf('preparing'));
            runs.open('window-1', 'thread-2');
            await flush();
            expect(chatSession(runs, 'thread-1')).toBe(port.sessionId);
            publish(2);
            await flush();
            expect(runs.portOf(port.sessionId)).toBeNull();
            expect(sender.messageNotSent).not.toHaveBeenCalled();
            expect(runs.listUnsentMessages()).toEqual([]);
        });
    });

    describe('a message given back while it was still being prepared', () => {
        /** A send from window 1 in a chat window 2 also shows, before its writer is claimed. */
        function preparing() {
            runs.attachWindow('window-1', viewer());
            runs.attachWindow('window-2', viewer());
            const port = runs.open('window-1', 'thread-1');
            runs.open('window-2', 'thread-1');
            const token = port.beginSend(draftOf('/summarize'))!;
            return { port, token };
        }

        it('claims no writer once its window closed and it went back to its chat', async () => {
            const { port, token } = preparing();
            runs.detachWindow('window-1');
            await flush();
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: '/summarize' })]);
            const operation = vi.fn(async () => 'sent');
            expect(await port.withThreadWriter(operation, { sendToken: token })).toBeUndefined();
            expect(operation).not.toHaveBeenCalled();
            expect(port.hasWriter()).toBe(false);
        });

        it('installs no run when it went back to its chat after the writer was claimed', async () => {
            const { port, token } = preparing();
            let refusal: unknown = null;
            const outcome = await port.withThreadWriter(async (scope) => {
                // The message goes back (the account changed) while it is prepared.
                messageRecords(runs).delete(token);
                try {
                    await scope.startMessageRun({ prompt: { content: '/summarize' }, threadId: 'thread-1', userId: 'user-1', model: null, modelOptions: {}, sendToken: token } as any);
                } catch (error) {
                    refusal = error;
                    throw error;
                }
                return 'sent';
            }, { sendToken: token });
            expect(refusal).toMatchObject({ code: 'thread_operation_canceled' });
            expect(outcome).toBeUndefined();
            expect(port.get('activeRun')).toBeNull();
        });

        it('goes on as sent when its window closes once its run is installed, and is not kept', async () => {
            const { port, token } = preparing();
            port.set('activeRun', streaming('run-1'));
            (runs as any).sessions.get(port.sessionId).session.hooks.messages.installed(token, 'run-1');
            runs.detachWindow('window-1');
            await flush();
            expect(runs.listUnsentMessages()).toEqual([]);
            expect(messagesOnTheirWay(runs).has(token)).toBe(true);
        });
    });

    it('gives back a message on a failed run\'s card when a library leaves the scope, and takes the run out of the chat', async () => {
        const sender = viewer();
        runs.attachWindow('window-1', sender);
        await serverHistory();
        const { port } = sentMessage('window-1', 'thread-1', 'on its card', 'run-1');
        fail(port, 'run-1');
        await flush();
        expect(runs.listMessagesOnCards()).toHaveLength(1);
        runs.closeAll('Library access changed');
        expect(runs.listMessagesOnCards()).toEqual([]);
        await flush();
        expect(port.get('activeRun')).toBeNull();
        expect(sender.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'thread-1', reason: 'Library access changed' }));
        expect(runs.takeUnsentMessage('window-1', 'thread-1')?.content).toBe('on its card');
    });

    it('does not give back a failed message the server saved after all when a library leaves the scope', async () => {
        runs.attachWindow('window-1', viewer());
        await serverHistory('run-1');
        const { port } = sentMessage('window-1', 'thread-1', 'saved', 'run-1');
        fail(port, 'run-1');
        await flush();
        runs.closeAll('Library access changed');
        await flush();
        expect(runs.listUnsentMessages()).toEqual([]);
    });

    it('leaves a card that no longer holds its message when a library leaves the scope: saved after all, or replaced by an edit', async () => {
        const sender = viewer();
        runs.attachWindow('window-1', sender);
        const saved = sentMessage('window-1', 'thread-1', 'saved after all', 'run-1');
        fail(saved.port, 'run-1');
        const edited = sentMessage('window-2', 'thread-2', 'edited since', 'run-2');
        fail(edited.port, 'run-2');
        await flush();
        expect(runs.listMessagesOnCards()).toHaveLength(2);
        // A Retry found the response saved on the server; an edit replaced the other.
        await serverHistory();
        saved.port.set('activeRun', { ...streaming('run-1'), status: 'completed' });
        editedRetry(edited.port, edited.session, 'run-2', 'run-3', 'window-2', { content: 'the edit' });
        runs.closeAll('Library access changed');
        expect(runs.listMessagesOnCards()).toEqual([]);
        await flush();
        // The edit, which the server had yet to admit, goes back; the message it replaced does not.
        expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-2', content: 'the edit' })]);
        // The saved response stays in the chat.
        expect(saved.port.get('threadRuns')).toEqual([expect.objectContaining({ id: 'run-1', status: 'completed' })]);
    });

    it('tells the window that retried a card when the retry is refused, its sender gone', async () => {
        const second = viewer();
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', second);
        await serverHistory();
        const { port, session } = sentMessage('window-1', 'thread-1', 'lost', 'run-1');
        const other = runs.open('window-2', 'thread-1');
        fail(port, 'run-1');
        await flush();
        runs.detachWindow('window-1');
        // Window 2 presses Retry; the server refuses the retry.
        other.set('activeRun', streaming('run-2'));
        session.hooks.messageRetried('run-1', 'run-2', 'window-2');
        session.hooks.messages.refusedByServer('This chat is busy');
        expect(second.messageNotSent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: 'thread-1', reason: 'This chat is busy' }));
        expect(other.get('activeRun')).toBeNull();
    });

    it('frees the chat of a message its window was preparing when it closes, and gives the message back', async () => {
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', viewer());
        const port = runs.open('window-1', null);
        const session = (runs as any).sessions.get(port.sessionId).session;
        const token = port.beginSend(draftOf('closing'))!;
        // The preparation holds the chat (pending) and never resumes: its window closed.
        void port.withThreadWriter(async (scope) => {
            scope.beginPending();
            await new Promise(() => {});
        }, { sendToken: token });
        await flush();
        runs.detachWindow('window-1');
        await flush();
        expect(session.store.get((await import('../../../src/services/agentRuns/runEngine')).isWSChatPendingAtom)).toBe(false);
        expect(runs.portOf(port.sessionId)).toBeNull();
        expect(runs.takeUnsentMessage('window-2', null)?.content).toBe('closing');
    });

    it('drops kept messages when the account changes', () => {
        const { account, publish } = fakeAccount();
        runs.start(account);
        runs.attachWindow('window-1', viewer());
        runs.open('window-1', 'thread-1').keepUnsentMessage(draftOf('old account'), null);
        publish(2);
        expect(runs.takeUnsentMessage('window-1', 'thread-1')).toBeNull();
    });

    it('lets a chat waiting on the user start a new response only within the limit, and a working chat go on', async () => {
        runs.setCapacity(1);
        const session = (port: { sessionId: string }) => (runs as any).sessions.get(port.sessionId).session;
        const other = runs.acquire('holder-1', 'thread-1');
        other.set('activeRun', streaming('run-1'));
        const waiting = runs.acquire('holder-2', 'thread-2');
        waiting.set('activeRun', streaming('run-2'));
        waiting.set('pendingApprovals', new Map([['a1', { actionId: 'a1' }]]));
        await flush();
        // A retry or a message in the waiting chat starts a new response: it needs a slot.
        expect(session(waiting).hooks.capacityRefusal('retry')).toMatchObject({ title: 'Chat limit reached' });
        // The working chat holds its slot already.
        expect(session(other).hooks.capacityRefusal('retry')).toBeNull();
    });

    it('lists a chat that counts toward the limit as responding, though cards of its parked run still show', async () => {
        const resume = runs.acquire('holder-1', 'thread-1');
        resume.set('activeRun', { ...streaming('resume-1'), user_prompt: { content: '', deferred_results: { 'call-1': {} } } });
        resume.set('pendingQuestions', new Map([['call-2', { id: 'call-2' }]]));
        resume.set('parkedAnswersInFlight', new Set(['call-1']));
        await flush();
        expect(runs.activitySnapshot().entries).toEqual([expect.objectContaining({ threadId: 'thread-1', working: true, awaiting: null })]);

        // Its answer applied, it waits on the card again.
        resume.set('activeRun', {
            ...streaming('resume-1'),
            user_prompt: { content: '', deferred_results: { 'call-1': {} } },
            model_messages: [{ kind: 'request', parts: [{ part_kind: 'tool-return', tool_call_id: 'call-1', tool_name: 'x', content: 'ok' }] }],
        });
        await flush();
        expect(runs.activitySnapshot().entries).toEqual([expect.objectContaining({ working: false, awaiting: { ask_user_question: 1 } })]);
    });

    describe('a chat deleted, here or on another device', () => {
        it('drops what the instance kept of it, stops its work and its fill, and lists, counts or marks it no more', async () => {
            const presence = new ThreadPresence();
            beaver().presence = presence;
            const stopForChat = vi.fn(() => 1);
            beaver().tableFills = { getJob: () => ({ state: 'running' }), stopForChat };
            onTestFinished(() => { delete beaver().tableFills; });
            const cancel = vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
            const forgetResults = vi.spyOn(runs.unrecorded, 'forgetChat');
            // Its response ended unseen once, and it runs again with no window.
            const port = runs.acquire('holder', 'thread-1');
            port.set('activeRun', streaming('run-1'));
            await flush();
            admitted(runs, port);
            runs.release('holder', port.sessionId);
            port.set('activeRun', { ...streaming('run-1'), status: 'completed' });
            await flush();
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
            const again = runs.acquire('holder-2', 'thread-1');
            again.keepUnsentMessage(draftOf('kept'), null);
            again.set('activeRun', streaming('run-2'));
            again.set('jobWait', { threadId: 'thread-1', runId: 'run-2', toolCallId: 'call-1', jobId: 'job-1' });
            runs.release('holder-2', again.sessionId);
            await flush();

            presence.invalidate('thread-1', true);
            runs.chatDeleted('thread-1');
            await flush();

            expect(runs.listUnseen()).toEqual({});
            // Its kept message is kept for a new chat (no window sent it).
            expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: null, content: 'kept', items: 0 }]);
            expect(forgetResults).toHaveBeenCalledWith('thread-1');
            expect(stopForChat).toHaveBeenCalledWith('thread-1');
            expect(again.get('jobWait')).toBeNull();
            expect(cancel).toHaveBeenCalledOnce();
            expect(runs.activitySnapshot().entries).toEqual([]);
            expect(runs.list()).toEqual([]);

            // Told again (a second window found it gone too): nothing changes.
            runs.chatDeleted('thread-1');
            expect(runs.listUnseen()).toEqual({});
        });

        it('marks nothing for a deleted chat whose session ends only afterwards', async () => {
            const presence = new ThreadPresence();
            beaver().presence = presence;
            vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
            vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            const port = runs.acquire('holder', 'thread-1');
            port.set('activeRun', streaming('run-1'));
            const session = (runs as any).sessions.get(port.sessionId).session;
            session.connectLoopsInFlight = 1;
            runs.release('holder', port.sessionId);
            await flush();

            presence.invalidate('thread-1', true);
            runs.chatDeleted('thread-1');
            await flush();
            expect(runs.activitySnapshot().entries).toEqual([]);
            session.connectLoopsInFlight = 0;
            session.hooks.lifecycleChanged();
            await flush();

            expect(runs.listUnseen()).toEqual({});
            expect(unseenStorage).toBe('');
        });
    });

    it('opens a table a retried response creates in the window that pressed Retry', () => {
        const sender = viewer();
        const retrier = viewer();
        runs.attachWindow('window-1', sender);
        runs.attachWindow('window-2', retrier);
        const port = runs.open('window-1', 'thread-1');
        runs.open('window-2', 'thread-1');
        const entry = (runs as any).sessions.get(port.sessionId);
        entry.originWindowId = 'window-1';

        entry.session.hooks.messageRetried('run-1', 'run-2', 'window-2', false);
        entry.session.host.openCreatedTable('u-TABLE001', 'run-2', 'call-1');

        expect(retrier.openCreatedTable).toHaveBeenCalledOnce();
        expect(sender.openCreatedTable).not.toHaveBeenCalled();
        // An automatic retry has no window of its own: the sender's stays.
        entry.session.hooks.messageRetried('run-2', 'run-3', null, false);
        expect(entry.originWindowId).toBe('window-2');
        // A window that pressed Retry and closed before the retry was in place gets nothing.
        runs.detachWindow('window-2');
        entry.originWindowId = 'window-1';
        entry.session.hooks.messageRetried('run-3', 'run-4', 'window-2', false);
        entry.session.host.openCreatedTable('u-TABLE002', 'run-4', 'call-2');
        expect(sender.openCreatedTable).not.toHaveBeenCalled();
    });

    it('reports the chats with a run going, and what they wait on, to thread lists', async () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', streaming());
        await flush();
        expect(runs.activitySnapshot().entries).toEqual([expect.objectContaining({ threadId: 'thread-1', sessionId: port.sessionId, awaiting: null })]);
        expect(published.at(-1)).toMatchObject({ name: 'agent-runs:activity' });

        port.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
        await flush();
        expect(runs.activitySnapshot().entries[0].awaiting).toEqual({ ask_user_question: 1 });

        port.set('pendingQuestions', new Map());
        port.set('activeRun', { ...streaming(), status: 'completed' });
        await flush();
        expect(runs.activitySnapshot().entries).toEqual([]);
        expect(published.at(-1)?.detail).toEqual({ entries: [], atCapacity: false });
    });

    it('waits on the fills its runs start, and resumes when one ends, with no window', async () => {
        const resume = vi.spyOn(await import('../../../src/services/agentRuns/runEngine'), 'requestJobResume');
        let fill: { state: string; result?: object } = { state: 'running' };
        beaver().tableFills = { getJob: () => fill };
        onTestFinished(() => { delete beaver().tableFills; });
        runs.start(fakeAccount().account);
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        // The wait the session's transport reports (its run's `job_wait_request`) becomes the session's.
        const transport = port.debugTransport() as unknown as { jobWaitListeners: Set<(wait: unknown) => void> };
        transport.jobWaitListeners.forEach((listener) => listener({ runId: 'run-1', threadId: 'thread-1', toolCallId: 'call-1', jobId: 'job-1' }));
        expect(port.get('jobWait')).toEqual({ runId: 'run-1', threadId: 'thread-1', toolCallId: 'call-1', jobId: 'job-1' });

        runs.detachWindow('window-1');
        fillListener!({ job_id: 'job-2', state: 'done' });
        expect(resume).not.toHaveBeenCalled();
        fillListener!({ job_id: 'job-1', state: 'running' });
        expect(resume).not.toHaveBeenCalled();
        fill = { state: 'done', result: {} };
        fillListener!({ job_id: 'job-1', state: 'done' });
        expect(resume).toHaveBeenCalledOnce();
    });

    describe('a run waiting on a fill whose reattach failed while the fill ended', () => {
        /** The run as the server saved it: parked on the fill's call. */
        const parkedOnFill = {
            id: 'run-1',
            status: 'parked',
            thread_id: 'thread-1',
            model_messages: [],
            parked: { version: 1, requests: [{ kind: 'table_fill', tool_call_id: 'call-1', tool_name: 'fill_table', correlation_id: 'job-1', request: {} }] },
        } as unknown as AgentRun;

        /** A session waiting on the fill, whose chat now waits for the server to say how the run ended. */
        const lostTrack = async (view: boolean) => {
            beaver().tableFills = { getJob: () => ({ state: 'done', result: {} }) };
            onTestFinished(() => { delete beaver().tableFills; });
            runs.attachWindow('window-1', viewer());
            const port = view ? runs.open('window-1', 'thread-1') : runs.acquire('holder', 'thread-1');
            port.set('jobWait', { threadId: 'thread-1', runId: 'run-1', toolCallId: 'call-1', jobId: 'job-1' });
            const session = (runs as any).sessions.get(port.sessionId).session;
            session.settlingThreads.add('thread-1');
            session.hooks.lifecycleChanged();
            await flush();
            return { port, session };
        };

        it('keeps waiting while a window showing the chat asks the server, and resumes the run it reports parked on the fill', async () => {
            const resume = vi.spyOn(await import('../../../src/services/agentRuns/runEngine'), 'requestJobResume');
            const { port, session } = await lostTrack(true);
            expect(port.get('jobWait')).toMatchObject({ jobId: 'job-1' });

            // The server's answer: the run parked on the fill's call.
            session.settlingThreads.delete('thread-1');
            port.set('threadRuns', [parkedOnFill]);
            await flush();
            expect(resume).toHaveBeenCalled();
        });

        it('stops waiting when no window shows the chat to ask the server', async () => {
            const { port } = await lostTrack(false);
            expect(port.get('jobWait')).toBeNull();
        });
    });

    describe('what the chat lists and the chat-history button are told', () => {
        const parkedRun = (kind = 'ask_user_question') => ({
            id: 'run-1',
            status: 'parked',
            thread_id: 'thread-1',
            model_messages: [],
            parked: { version: 1, requests: [{ kind, tool_call_id: 'call-1', tool_name: 'tool', correlation_id: 'c-1', request: {} }] },
        }) as unknown as AgentRun;
        let threads: { rememberNewChat: ReturnType<typeof vi.fn>; setAwaitingInput: ReturnType<typeof vi.fn>; touchThread: ReturnType<typeof vi.fn>; subscribe: ReturnType<typeof vi.fn> };

        beforeEach(() => {
            threads = { rememberNewChat: vi.fn(), setAwaitingInput: vi.fn(), touchThread: vi.fn(), subscribe: vi.fn(() => () => {}) };
            beaver().threads = threads;
            onTestFinished(() => { delete beaver().threads; });
        });

        /** A chat no window shows, responding. */
        async function background(threadId = 'thread-1') {
            const port = runs.acquire(`holder-${threadId}`, threadId);
            port.set('activeRun', streaming());
            await flush();
            admitted(runs, port);
            runs.release(`holder-${threadId}`, port.sessionId);
            await flush();
            return port;
        }

        it('acknowledges only the displayed update and re-arms on a replacement question at the same count', async () => {
            const port = await background();
            const ask = async (...ids: string[]) => {
                port.set('pendingQuestions', new Map(ids.map(id => [id, { toolcallId: id }])));
                await flush();
            };
            await ask('old');
            const first = runs.listHistoryUpdates();
            expect(first['thread-1']).toBeTruthy();
            runs.acknowledgeHistory(first);
            expect(runs.activitySnapshot().entries[0].awaiting).toEqual({ ask_user_question: 1 });
            await ask('old');
            expect(runs.listHistoryUpdates()).toEqual({});
            await ask('new');
            runs.acknowledgeHistory(first);
            expect(runs.listHistoryUpdates()['thread-1']).toBeGreaterThan(first['thread-1']);
            await ask('old', 'new');
            await ask('old');
            expect(runs.listHistoryUpdates()).toEqual({});
        });

        it('keeps a checked wait quiet across parking, and a fresh one accented until viewed or deleted', async () => {
            for (const checked of [true, false]) {
                const port = await background();
                port.set('pendingQuestions', new Map([['call-1', { toolcallId: 'call-1' }]]));
                await flush();
                if (checked) runs.acknowledgeHistory(runs.listHistoryUpdates());
                const updates = runs.listHistoryUpdates();
                port.set('threadRuns', [parkedRun()]);
                port.set('activeRun', null);
                await flush();
                expect(runs.listHistoryUpdates()).toEqual(updates);
                expect(!!updates['thread-1']).toBe(!checked);
            }
            runs.chatDeleted('thread-1');
            expect(runs.listHistoryUpdates()).toEqual({});
        });

        it('keeps an unchecked parked request through a cache miss and a background resume', async () => {
            runs.start(fakeAccount().account);
            const refreshThreads = threads.subscribe.mock.calls[0][0];
            const port = await background();
            port.set('threadRuns', [parkedRun()]);
            port.set('activeRun', null);
            await flush();
            const updates = runs.listHistoryUpdates();
            expect(updates['thread-1']).toBeTruthy();
            refreshThreads({ entities: new Map() });
            expect(runs.listHistoryUpdates()).toEqual(updates);
            const resume = runs.acquire('resume', 'thread-1');
            resume.set('threadRuns', [parkedRun()]);
            resume.set('activeRun', streaming('resume'));
            await flush();
            admitted(runs, resume);
            resume.set('pendingQuestions', new Map([['call-1', { toolcallId: 'call-1' }]]));
            await flush();
            expect(runs.listHistoryUpdates()).toEqual(updates);
            resume.set('activeRun', null);
            runs.release('resume', resume.sessionId);
            await flush();
            refreshThreads({ entities: new Map([['thread-1', { awaitingInput: null }]]) });
            expect(runs.listHistoryUpdates()).toEqual({});
        });

        it('does not revive a request after leaving a chat that showed it or resuming its other cards', async () => {
            runs.attachWindow('window-1', viewer());
            const port = await background();
            runs.view('window-1', port.sessionId);
            port.set('pendingQuestions', new Map([['call-1', { toolcallId: 'call-1' }]]));
            await flush();
            runs.open('window-1', null);
            expect(runs.listHistoryUpdates()).toEqual({});
            port.set('threadRuns', [parkedRun()]);
            port.set('activeRun', null);
            await flush();
            const resume = runs.acquire('resume', 'thread-1');
            resume.set('threadRuns', [parkedRun()]);
            resume.set('activeRun', streaming('resume'));
            await flush();
            admitted(runs, resume);
            resume.set('pendingQuestions', new Map([['call-1', { toolcallId: 'call-1' }]]));
            await flush();
            expect(runs.listHistoryUpdates()).toEqual({});
        });

        it('keeps checking history independent of unseen records, and drops updates on account change', async () => {
            const port = await background();
            port.set('activeRun', { ...streaming(), status: 'completed' });
            await flush();
            const updates = runs.listHistoryUpdates();
            expect(updates['thread-1']).toBeTruthy();
            const other = await background('thread-2');
            other.set('pendingQuestions', new Map([['q', { toolcallId: 'q' }]]));
            await flush();
            runs.acknowledgeHistory(updates);
            expect(Object.keys(runs.listHistoryUpdates())).toEqual(['thread-2']);
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
            const restored = new InstanceAgentRuns({ unseenStorage: { read: () => unseenStorage, write: vi.fn() } });
            expect(restored.listUnseen()).toEqual(runs.listUnseen());
            expect(restored.listHistoryUpdates()).toEqual({});
            runs.closeAll('Account changed', 'account');
            expect(runs.listHistoryUpdates()).toEqual({});
        });

        it('says which chats count toward the limit, and when the limit is reached, by the rule that refuses a send', async () => {
            runs.setCapacity(2);
            const first = runs.acquire('holder-1', 'thread-1');
            first.set('activeRun', streaming('run-1'));
            const waiting = runs.acquire('holder-2', 'thread-2');
            waiting.set('activeRun', streaming('run-2'));
            waiting.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
            await flush();
            expect(runs.activitySnapshot()).toEqual({
                entries: expect.arrayContaining([
                    expect.objectContaining({ threadId: 'thread-1', working: true }),
                    expect.objectContaining({ threadId: 'thread-2', working: false, awaiting: { ask_user_question: 1 } }),
                ]),
                atCapacity: false,
            });

            const second = runs.acquire('holder-3', 'thread-3');
            second.set('activeRun', streaming('run-3'));
            await flush();
            expect(published.at(-1)).toMatchObject({ name: 'agent-runs:activity', detail: { atCapacity: true } });
            const idle = (runs as any).sessions.get(runs.acquire('holder-4', 'thread-4').sessionId).session;
            expect(idle.hooks.capacityRefusal('message')).not.toBeNull();

            // A change of the limit is told at once.
            runs.setCapacity(3);
            expect(published.at(-1)).toMatchObject({ name: 'agent-runs:activity', detail: { atCapacity: false } });
        });

        it('lists a new chat as soon as the server names it', async () => {
            const port = runs.acquire('holder', null);
            port.set('activeRun', streaming());
            port.set('currentThreadName', 'Count to ten');
            await flush();
            expect(threads.rememberNewChat).not.toHaveBeenCalled();
            port.set('currentThreadId', 'thread-new');
            await flush();
            expect(threads.rememberNewChat).toHaveBeenCalledExactlyOnceWith('thread-new', 'Count to ten', undefined);
        });

        it('marks a chat whose response ended with no window showing it, until a window shows its history', async () => {
            const port = await background();
            port.set('activeRun', { ...streaming(), status: 'completed' });
            await flush();
            const unseenEvents = () => published.filter((event) => event.name === 'agent-runs:unseen');
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
            expect(unseenEvents().at(-1)?.detail).toEqual({ 'thread-1': 'finished' });
            // What the run waits on now is told to the lists: nothing.
            expect(threads.setAwaitingInput).toHaveBeenCalledWith('thread-1', null);

            runs.attachWindow('window-1', viewer());
            const opened = runs.open('window-1', 'thread-1');
            // Opened, its history not loaded yet: not seen.
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
            opened.set('historyLoaded', true);
            expect(runs.listUnseen()).toEqual({});
            expect(unseenEvents().at(-1)?.detail).toEqual({});
        });

        it('keeps the mark through a failed load, and clears it once a window shows history the session already loaded', async () => {
            // Loaded once while no window showed it (a staged load that never committed).
            const port = await background();
            // Something other than a window holds the session (a staged load, a send).
            runs.acquire('keeper', 'thread-1');
            port.set('historyLoaded', true);
            port.set('activeRun', { ...streaming(), status: 'completed' });
            await flush();
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
            // A load that only failed sets nothing: a window that opens a chat it cannot show has not seen it.
            const failing = runs.acquire('holder-failing', 'thread-1');
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
            runs.release('holder-failing', failing.sessionId);
            // A window views the session, whose history is loaded: shown at once.
            runs.attachWindow('window-1', viewer());
            runs.view('window-1', port.sessionId);
            expect(runs.listUnseen()).toEqual({});
        });

        it('says how a background response ended: failed, or stopped for a change of library access', async () => {
            const failed = await background('thread-1');
            failed.set('activeRun', { ...streaming(), status: 'error' });
            await flush();
            vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
            await background('thread-2');
            runs.closeAll('Library access changed');
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'failed', 'thread-2': 'interrupted' });
            // The server may still park it; the next list load tells.
            expect(threads.setAwaitingInput).not.toHaveBeenCalledWith('thread-2', expect.anything());
        });

        it('announces each response that ends, shown or not, but not one that parked on a card or was stopped from a list', async () => {
            vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            const ended = () => published
                .filter((event) => event.name === 'agent-runs:ended')
                .map((event) => [event.detail.threadId, event.detail.outcome]);
            runs.attachWindow('window-1', viewer());
            const shown = runs.open('window-1', 'thread-shown');
            shown.set('activeRun', streaming());
            await flush();
            admitted(runs, shown);
            shown.set('activeRun', { ...streaming(), status: 'completed' });
            await flush();

            const failed = await background('thread-failed');
            failed.set('activeRun', { ...streaming(), status: 'error' });
            await flush();

            const parked = await background('thread-parked');
            parked.set('activeRun', null);
            parked.set('threadRuns', [parkedRun()]);
            await flush();

            await background('thread-stopped');
            expect(await runs.stopChat('thread-stopped')).toBe(true);
            await flush();

            expect(ended()).toEqual([['thread-shown', 'finished'], ['thread-failed', 'failed']]);
            const event = published.find((entry) => entry.name === 'agent-runs:ended')!.detail;
            expect(event).toMatchObject({ sessionId: shown.sessionId, at: expect.any(Number) });
            // Only the chat no window showed is marked unseen.
            expect(runs.listUnseen()).toEqual({ 'thread-failed': 'failed' });
        });

        it('says since when a chat waits on the user, keeps that time while more cards come, and drops it once answered', async () => {
            const port = await background();
            const entry = () => runs.activitySnapshot().entries.find((candidate) => candidate.threadId === 'thread-1')!;
            expect(entry().waitingSince).toBeNull();
            port.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
            await flush();
            const since = entry().waitingSince;
            expect(since).toEqual(expect.any(Number));
            expect(since).toBeGreaterThanOrEqual(entry().startedAt);
            port.set('pendingApprovals', new Map([['a1', { id: 'a1' }]]));
            await flush();
            expect(entry().waitingSince).toBe(since);
            port.set('pendingQuestions', new Map());
            port.set('pendingApprovals', new Map());
            await flush();
            expect(entry().waitingSince).toBeNull();
        });

        it('does not mark a chat a window shows, one that parked on a card, or one stopped from a list', async () => {
            vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            runs.attachWindow('window-1', viewer());
            const shown = runs.open('window-1', 'thread-shown');
            shown.set('activeRun', streaming());
            await flush();
            shown.set('activeRun', { ...streaming(), status: 'completed' });

            const parked = await background('thread-1');
            parked.set('activeRun', null);
            parked.set('threadRuns', [parkedRun()]);

            await background('thread-stopped');
            expect(await runs.stopChat('thread-stopped')).toBe(true);
            await flush();

            expect(runs.listUnseen()).toEqual({});
            // The parked chat's list entry needs the user, before the server is asked again.
            expect(threads.setAwaitingInput).toHaveBeenCalledWith('thread-1', { ask_user_question: 1 });
        });

        it('marks nothing for a message the server refused after its window moved on: no response ran', async () => {
            await serverHistory();
            runs.attachWindow('window-1', viewer());
            const { port, session } = sentMessage('window-1', 'thread-1', 'not sent', 'run-2');
            // The chat's earlier response finished and was seen.
            port.set('threadRuns', [{ ...streaming('run-1'), status: 'completed' }]);
            await flush();
            runs.open('window-1', 'thread-2');
            session.hooks.messages.refusedByServer('This chat was updated elsewhere');
            await flush();
            expect(runs.listUnseen()).toEqual({});
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: 'not sent' })]);
        });

        it('marks nothing for a message whose run failed before the server took it, after its window moved on', async () => {
            await serverHistory();
            runs.attachWindow('window-1', viewer());
            const { port } = sentMessage('window-1', 'thread-1', 'not sent', 'run-2');
            port.set('threadRuns', [{ ...streaming('run-1'), status: 'completed' }]);
            await flush();
            runs.open('window-1', 'thread-2');
            fail(port, 'run-2');
            await flush();
            await flush();
            expect(runs.listUnseen()).toEqual({});
            expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: 'not sent' })]);
        });

        it('marks a chat whose message the server admitted once its response ends unseen', async () => {
            runs.attachWindow('window-1', viewer());
            const { port, session } = sentMessage('window-1', 'thread-1', 'sent', 'run-2');
            await flush();
            runs.open('window-1', 'thread-2');
            admitted(runs, port);
            session.hooks.messages.admitted(session.hooks.messages.pendingRunId());
            port.set('activeRun', { ...streaming('run-2'), status: 'completed' });
            await flush();
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
            // Its list entry is dated by the response's end, as the server will date it.
            expect(threads.touchThread).toHaveBeenCalledWith('thread-1');
        });

        it('dates a chat when its response begins waiting on the user, once', async () => {
            const port = await background();
            expect(threads.touchThread).not.toHaveBeenCalled();
            port.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
            await flush();
            expect(threads.touchThread).toHaveBeenCalledExactlyOnceWith('thread-1');
            // A second card on the same wait dates nothing more.
            port.set('pendingApprovals', new Map([['a1', { id: 'a1' }]]));
            await flush();
            expect(threads.touchThread).toHaveBeenCalledOnce();
        });

        it('leaves the date of a chat shown waiting before any response of its own ran', async () => {
            const port = runs.acquire('holder-1', 'thread-1');
            port.set('activeRun', streaming());
            port.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
            await flush();
            expect(threads.touchThread).not.toHaveBeenCalled();
        });

        it('leaves the date of a chat whose message no response followed', async () => {
            await serverHistory();
            runs.attachWindow('window-1', viewer());
            const { session } = sentMessage('window-1', 'thread-1', 'not sent', 'run-2');
            await flush();
            session.hooks.messages.refusedByServer('This chat was updated elsewhere');
            await flush();
            expect(threads.touchThread).not.toHaveBeenCalled();
        });

        it('marks nothing when the runs stop because the account changed', async () => {
            vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
            const { account, publish } = fakeAccount();
            runs.start(account);
            await background();
            publish(2);
            expect(runs.listUnseen()).toEqual({});
        });

        it('forgets the mark of a deleted chat, and the marks of another account once one signs in', async () => {
            const port = await background('thread-1');
            port.set('activeRun', { ...streaming(), status: 'completed' });
            await flush();
            runs.chatDeleted('thread-1');
            expect(runs.listUnseen()).toEqual({});

            const other = await background('thread-2');
            other.set('activeRun', { ...streaming(), status: 'completed' });
            await flush();
            expect(runs.listUnseen()).toEqual({ 'thread-2': 'finished' });
            let listener: ((snapshot: unknown) => void) | null = null;
            runs.start({ subscribe: (next: (snapshot: unknown) => void) => { listener = next; return () => {}; } } as any);
            beaver().account = { getGeneration: () => 2, getSnapshot: () => ({ session: { user: { id: 'user-2' } } }) };
            listener!({ generation: 2, session: { user: { id: 'user-2' } } });
            expect(runs.listUnseen()).toEqual({});
            beaver().account = { getGeneration: () => 3, getSnapshot: () => ({ session: { user: { id: 'user-1' } } }) };
            expect(runs.listUnseen()).toEqual({});
        });

        it('marks a chat cut off by shutdown with no window showing it, not one that parks on its card', async () => {
            vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
            vi.spyOn(AgentService.prototype, 'isConnected').mockReturnValue(true);
            vi.spyOn(AgentService.prototype, 'sendPark').mockReturnValue(true);
            await background('thread-1');
            const waiting = await background('thread-2');
            waiting.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
            // A credit confirmation cannot park: its run is cut off like any other.
            const confirming = await background('thread-4');
            confirming.set('pendingCreditConfirmations', new Map([['c1', { id: 'c1' }]]));
            vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            await background('thread-5');
            (runs as any).byThread.get('thread-5').endCause = { kind: 'quiet' };
            runs.attachWindow('window-1', viewer());
            const shown = runs.open('window-1', 'thread-3');
            shown.set('activeRun', streaming());
            await flush();
            runs.shutdown('Zotero is quitting');
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'interrupted', 'thread-4': 'interrupted' });
        });

        describe('the shutdown cutting runs off', () => {
            /** Preference store behind `Zotero.Prefs`, so the interrupted records round-trip. */
            let prefs: Record<string, unknown>;
            const records = () => JSON.parse((prefs['extensions.zotero.beaver.interruptedThread'] as string) || '[]') as Array<{ threadId: string; runId?: string }>;
            const sessionOf = (port: { sessionId: string }) => (runs as any).sessions.get(port.sessionId).session;
            /** The sessions whose socket was closed, by session id, in order. */
            let closed: string[];

            beforeEach(() => {
                prefs = {};
                vi.mocked(Zotero.Prefs.get).mockImplementation((key: string) => prefs[key] as any);
                vi.mocked(Zotero.Prefs.set).mockImplementation((key: string, value: any) => { prefs[key] = value; return value; });
                onTestFinished(() => {
                    vi.mocked(Zotero.Prefs.get).mockImplementation(() => undefined as any);
                    vi.mocked(Zotero.Prefs.set).mockImplementation(() => undefined as any);
                });
                closed = [];
                vi.spyOn(AgentService.prototype, 'isConnected').mockReturnValue(true);
                vi.spyOn(AgentService.prototype, 'close').mockImplementation(function (this: AgentService) {
                    const entry = [...(runs as any).sessions.values()].find((candidate: any) => candidate.session.agentService === this);
                    if (entry) closed.push(entry.session.id);
                });
            });

            it('closes, records and marks every cut-off run at once, except the one whose library write is running, which closes when told its write settled', async () => {
                const streamingChat = await background('thread-1');
                const writingChat = await background('thread-2');
                const writingOwner = sessionOwner(sessionOf(writingChat));

                const closeWriting = runs.cutOff('Zotero quitting', { keepOpenOwner: writingOwner });

                // Each chat is recorded and marked as its socket closes.
                expect(records().map((record) => record.threadId)).toEqual(['thread-1']);
                expect(runs.listUnseen()).toEqual({ 'thread-1': 'interrupted' });
                expect(closed).toEqual([streamingChat.sessionId]);
                // Neither run's queued writes run any more; the running one goes on.
                expect(beaver().mutations.cancelOwner).toHaveBeenCalledWith(writingOwner);
                expect(() => runs.acquire('holder-new', 'thread-3')).toThrow(/shut down/);
                expect(runs.isShutDown()).toBe(true);

                // The write settled: its socket closes, and its chat is recorded and marked.
                closeWriting!();
                expect(closed).toEqual([streamingChat.sessionId, writingChat.sessionId]);
                expect(records().map((record) => record.threadId)).toEqual(['thread-2', 'thread-1']);
                expect(runs.listUnseen()).toEqual({ 'thread-1': 'interrupted', 'thread-2': 'interrupted' });
                // Cut off once only: a later call does nothing.
                expect(runs.cutOff('Zotero quitting')).toBeNull();
                runs.shutdown('Zotero quitting');
                expect(runs.list()).toEqual([]);
                expect(records()).toHaveLength(2);
            });


            it.each([
                ['is still cut off', (port: any) => port, 'interrupted', 1],
                ['finished', (port: any) => port.set('activeRun', { ...streaming(), status: 'completed' }), 'finished', 0],
                // Complete, its end not yet handled: the socket still pending as it closes.
                ['finished, its socket still pending', (port: any) => {
                    port.set('isWSChatPending', true);
                    port.set('activeRun', { ...streaming(), status: 'completed' });
                }, 'finished', 0],
                // Parked on the fill it started, its socket still pending: the fill's resume is cut off.
                ['parked on its fill, its socket still pending', (port: any) => {
                    port.set('isWSChatPending', true);
                    port.set('activeRun', { ...streaming(), status: 'parked' });
                    port.set('jobWait', { threadId: 'thread-2', runId: 'run-1', toolCallId: 'call-job', jobId: 'job-2' });
                }, 'interrupted', 0],
                ['failed', (port: any) => port.set('activeRun', { ...streaming(), status: 'error' }), 'failed', 0],
                // The server parked it on its card before the socket closed.
                ['was parked on its card by the server', (port: any) => {
                    port.set('activeRun', null);
                    port.set('threadRuns', [{ ...parkedRun(), thread_id: 'thread-2' }]);
                }, undefined, 0],
                // A run waiting only on its card parks as its socket closes.
                ['waits on its card', (port: any) => {
                    port.set('activeRun', { ...streaming(), status: 'awaiting_deferred' });
                    port.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
                }, undefined, 0],
            ])('marks a chat no window showed by what its run did while its write settled: it %s', async (_case, meanwhile, mark, recordsLeft) => {
                vi.spyOn(AgentService.prototype, 'sendPark').mockReturnValue(true);
                const writingChat = await background('thread-2');
                const closeWriting = runs.cutOff('Zotero quitting', { keepOpenOwner: sessionOwner(sessionOf(writingChat)) });
                expect(runs.listUnseen()).toEqual({});

                meanwhile(writingChat);
                // The turn `endRuns` lets pass before it closes the writing run.
                await flush();
                closeWriting!();

                expect(runs.listUnseen()['thread-2']).toBe(mark);
                expect(records()).toHaveLength(recordsLeft);
            });

            it('records the chats a window showed before those no window showed, so the latter are the newest', async () => {
                await background('thread-unseen');
                runs.attachWindow('window-1', viewer());
                const shown = runs.open('window-1', 'thread-shown');
                shown.set('activeRun', streaming('run-shown'));
                await flush();
                admitted(runs, shown);
                runs.shutdown('Zotero quitting');
                expect(records().map((record) => record.threadId)).toEqual(['thread-unseen', 'thread-shown']);
            });

            it('records no chat whose run the server never admitted: there is nothing to continue in it', async () => {
                runs.attachWindow('window-1', viewer());
                // A message still on its way: the run is installed, the server has not taken it.
                runs.open('window-1', 'thread-unsent').set('activeRun', streaming('run-unsent'));
                await flush();
                runs.shutdown('Zotero quitting');
                expect(records()).toEqual([]);
                expect(closed).toHaveLength(1);
            });

            it.each([
                ['Zotero quits', (registry: InstanceAgentRuns) => { registry.shutdown('Zotero quitting'); }],
                ['Beaver is disabled or updated', (registry: InstanceAgentRuns) => {
                    registry.cutOff('Beaver plugin shutting down');
                    // The sessions end before the windows let go of their chats (`endRuns`).
                    registry.shutdown('Beaver plugin shutting down');
                    registry.detachWindow('window-1');
                    registry.dispose('Beaver plugin shutting down');
                }],
            ])('marks a chat whose fill is cut off as stopped before it finished when no window showed it, and not one a window showed, when %s', async (_case, shutDown) => {
                vi.mocked(AgentService.prototype.isConnected).mockReturnValue(false);
                beaver().tableFills = { getJob: () => ({ state: 'running' }), stopForChat: () => 0 };
                onTestFinished(() => { delete beaver().tableFills; });
                // A response ran, and its run parked on the fill it started.
                const parkOnFill = async (threadId: string, holder: string, view?: string) => {
                    const port = view ? runs.open(view, threadId) : runs.acquire(holder, threadId);
                    port.set('threadRuns', [{ ...parkedRun(), thread_id: threadId }]);
                    port.set('jobWait', { threadId, runId: 'run-1', toolCallId: 'call-job', jobId: `job-${threadId}` });
                    await flush();
                    admitted(runs, port);
                    if (!view) runs.release(holder, port.sessionId);
                    await flush();
                    return port;
                };
                runs.attachWindow('window-1', viewer());
                const unseenFill = await parkOnFill('thread-fill', 'holder-fill');
                await parkOnFill('thread-shown-fill', 'holder-shown', 'window-1');

                shutDown(runs);
                // The fill's end afterwards marks nothing more.
                unseenFill.set('jobWait', null);
                await flush();

                expect(runs.listUnseen()).toEqual({ 'thread-fill': 'interrupted' });
                expect(records()).toEqual([]);
            });
        });

        describe('a stop from outside, whenever the stopped session ends', () => {
            /** The session of `port`, as the registry keeps it. */
            const sessionOf = (port: { sessionId: string }) => (runs as any).sessions.get(port.sessionId).session;
            /** A background chat whose session still settles after a stop: a connect loop winds down. */
            async function settling(threadId: string) {
                const port = await background(threadId);
                sessionOf(port).connectLoopsInFlight = 1;
                return port;
            }
            function settle(port: { sessionId: string }) {
                const session = sessionOf(port);
                session.connectLoopsInFlight = 0;
                session.hooks.lifecycleChanged();
            }
            beforeEach(() => { vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {}); });

            it('neither marks, lists nor counts a previous account\'s chat that ends only after the account changed', async () => {
                const { account, publish } = fakeAccount();
                runs.start(account);
                runs.setCapacity(1);
                const port = await settling('thread-1');
                publish(2);
                beaver().account = { getGeneration: () => 2, getSnapshot: () => ({ session: { user: { id: 'user-2' } } }) };
                await flush();
                // Still settling, but nothing of it shows under the new account.
                expect(runs.list()).toEqual([expect.objectContaining({ threadId: 'thread-1', busy: true })]);
                expect(runs.activitySnapshot()).toEqual({ entries: [], atCapacity: false });

                settle(port);
                await flush();
                expect(runs.listUnseen()).toEqual({});
                expect(unseenStorage).toBe('');
                expect(threads.setAwaitingInput).not.toHaveBeenCalled();
            });

            it('marks a chat a scope change cut off when it ends only afterwards, and leaves its list entry to the server', async () => {
                const port = await settling('thread-1');
                runs.closeAll('Library access changed');
                await flush();
                expect(runs.listUnseen()).toEqual({});
                settle(port);
                await flush();
                expect(runs.listUnseen()).toEqual({ 'thread-1': 'interrupted' });
                expect(threads.setAwaitingInput).not.toHaveBeenCalled();
            });

            it('lists a chat a scope change stopped while it waited live on a question as needing the user, and does not mark it', async () => {
                vi.spyOn(AgentService.prototype, 'isConnected').mockReturnValue(true);
                const port = await background('thread-1');
                port.set('pendingQuestions', new Map([['q1', { id: 'q1' }]]));
                await flush();
                runs.closeAll('Library access changed');
                await flush();
                // Its socket closed while it waited only on the card: the server parked it.
                expect(runs.listUnseen()).toEqual({});
                expect(threads.setAwaitingInput).toHaveBeenCalledExactlyOnceWith('thread-1', { ask_user_question: 1 });
            });

            it('keeps a stopped chat no window shows until its stop has settled, so its citations can arrive', async () => {
                let settleCancel!: () => void;
                vi.spyOn(AgentService.prototype, 'cancel').mockImplementation(() => new Promise<void>((resolve) => { settleCancel = resolve; }));
                await background('thread-1');
                const stopping = runs.stopChat('thread-1');
                await flush();
                expect(runs.list()).toEqual([expect.objectContaining({ threadId: 'thread-1' })]);
                settleCancel();
                expect(await stopping).toBe(true);
                await flush();
                expect(runs.list()).toEqual([]);
            });

            it('keeps a chat stopped while it reconnects until the held cancel was delivered', async () => {
                let delivered!: () => void;
                vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
                vi.spyOn(AgentService.prototype, 'isReattaching').mockReturnValue(true);
                const heldCancelDone = vi.spyOn(AgentService.prototype, 'heldCancelDone')
                    .mockReturnValue(new Promise<void>((resolve) => { delivered = resolve; }));
                await background('thread-1');
                expect(await runs.stopChat('thread-1')).toBe(true);
                await flush();
                expect(heldCancelDone).toHaveBeenCalled();
                expect(runs.list()).toEqual([expect.objectContaining({ threadId: 'thread-1' })]);
                delivered();
                await flush();
                expect(runs.list()).toEqual([]);
            });

            it('does not mark a chat stopped from a list that ends only afterwards', async () => {
                vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
                const port = await settling('thread-1');
                expect(await runs.stopChat('thread-1')).toBe(true);
                await flush();
                settle(port);
                await flush();
                expect(runs.listUnseen()).toEqual({});
            });

            it('marks nothing for a scope stop of a retry still preparing: no response ran, and the earlier one was seen', async () => {
                const port = await background('thread-1');
                port.set('activeRun', { ...streaming(), status: 'completed' });
                await flush();
                runs.attachWindow('window-1', viewer());
                runs.open('window-1', 'thread-1').set('historyLoaded', true);
                runs.detachWindow('window-1');
                await flush();
                const held = runs.acquire('holder-retry', 'thread-1');
                // A retry of it is preparing: nothing new is installed yet.
                held.set('retryPendingRunId', 'run-1');
                runs.release('holder-retry', held.sessionId);
                await flush();
                runs.closeAll('Library access changed');
                held.set('retryPendingRunId', null);
                await flush();
                expect(runs.listUnseen()).toEqual({});
            });

            it('holds no delete of the next account on a Stop the previous account asked for', async () => {
                vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
                const { account, publish } = fakeAccount();
                runs.start(account);
                const port = await settling('thread-1');
                await port.set('closeWSConnection', null);
                publish(2);
                settle(port);
                await flush();
                expect(runs.list()).toEqual([]);
                expect(await runs.stopForDeletion('thread-1')).toBe(false);
            });

            describe('two causes, the second arriving while the first still settles', () => {
                type Cause = 'deleted' | 'account' | 'scope' | 'list';
                const causes: Cause[] = ['deleted', 'account', 'scope', 'list'];
                const rank: Record<Cause, number> = { list: 1, scope: 1, account: 2, deleted: 3 };
                const pairs = causes.flatMap((first) => causes.map((second) => [first, second] as [Cause, Cause]));

                it.each(pairs)('%s, then %s: the higher-ranked cause decides, the first of two equal ones', async (first, second) => {
                    vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
                    const presence = new ThreadPresence();
                    beaver().presence = presence;
                    const { account, publish } = fakeAccount();
                    runs.start(account);
                    const port = await settling('thread-1');
                    let generation = 1;
                    const apply = async (cause: Cause) => {
                        if (cause === 'deleted') {
                            presence.invalidate('thread-1', true);
                            runs.chatDeleted('thread-1');
                        } else if (cause === 'account') {
                            generation++;
                            beaver().account = { getGeneration: () => generation, getSnapshot: () => ({ session: { user: { id: `user-${generation}` } } }) };
                            publish(generation);
                        } else if (cause === 'scope') {
                            runs.closeAll('Library access changed');
                        } else {
                            await runs.stopChat('thread-1');
                        }
                        await flush();
                    };
                    await apply(first);
                    await apply(second);
                    const winner = rank[second] > rank[first] ? second : first;

                    // While it settles: only this account's chats are listed.
                    const listed = runs.activitySnapshot().entries.some((entry) => entry.threadId === 'thread-1');
                    expect(listed).toBe(winner === 'scope' || winner === 'list');

                    settle(port);
                    await flush();
                    expect(runs.listUnseen()).toEqual(winner === 'scope' ? { 'thread-1': 'interrupted' } : {});
                    if (winner === 'list') expect(threads.setAwaitingInput).toHaveBeenCalledWith('thread-1', null);
                    else expect(threads.setAwaitingInput).not.toHaveBeenCalled();
                });
            });

            it('forgets the cause once the chat works again: its next response is marked as usual', async () => {
                const port = await settling('thread-1');
                runs.closeAll('Library access changed');
                settle(port);
                await flush();
                runs.attachWindow('window-1', viewer());
                runs.open('window-1', 'thread-1');
                const again = runs.acquire('holder-again', 'thread-1');
                runs.detachWindow('window-1');
                again.set('activeRun', streaming('run-2'));
                await flush();
                admitted(runs, again);
                again.set('activeRun', { ...streaming('run-2'), status: 'completed' });
                await flush();
                expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
            });
        });

        it('does not mark the chats windows showed when Beaver shuts down after they closed, only those no window showed', async () => {
            vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
            vi.spyOn(AgentService.prototype, 'isConnected').mockReturnValue(true);
            runs.attachWindow('window-1', viewer());
            runs.attachWindow('window-2', viewer());
            runs.open('window-1', 'thread-main').set('activeRun', streaming('run-main'));
            runs.open('window-2', 'thread-separate').set('activeRun', streaming('run-separate'));
            await background('thread-background');
            await flush();

            // Disabling or updating Beaver: the runs are cut off, then the windows let go of their chats.
            runs.cutOff('Beaver plugin shutting down');
            runs.detachWindow('window-2');
            runs.detachWindow('window-1');
            runs.dispose('Beaver plugin shutting down');

            expect(runs.listUnseen()).toEqual({ 'thread-background': 'interrupted' });
        });

        it('does not mark a chat a window showed when the shutdown began, though the window closed before its socket did', async () => {
            vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
            vi.spyOn(AgentService.prototype, 'isConnected').mockReturnValue(true);
            runs.attachWindow('window-1', viewer());
            const shown = runs.open('window-1', 'thread-shown');
            shown.set('activeRun', streaming('run-shown'));
            await flush();
            admitted(runs, shown);
            const session = (runs as any).sessions.get(shown.sessionId).session;

            // Its library write is running: its socket closes only once the write settled.
            const closeWriting = runs.cutOff('Zotero quitting', { keepOpenOwner: sessionOwner(session) });
            // The window can no longer move to another chat, and closes.
            expect(() => runs.open('window-1', 'thread-later')).toThrow(/shut down/);
            runs.detachWindow('window-1');
            closeWriting!();
            runs.shutdown('Zotero quitting');

            expect(runs.listUnseen()).toEqual({});
        });

        it('ends every session at shutdown though ending one fails, and starts none afterwards', async () => {
            runs.acquire('holder-1', 'thread-1').set('activeRun', streaming('run-1'));
            runs.acquire('holder-2', 'thread-2').set('activeRun', streaming('run-2'));
            const [first] = (runs as any).sessions.values();
            first.cleanups.push(() => { throw new Error('cleanup broke'); });

            runs.shutdown('Zotero quitting');

            expect(runs.list()).toEqual([]);
            // A quit ends the runs before every window is gone: none starts again.
            expect(() => runs.acquire('holder-3', 'thread-3')).toThrow(/shut down/);
        });

        it('lists a chat parked on a fill and on a card with the chats that need the user', async () => {
            beaver().tableFills = { getJob: () => ({ state: 'running' }) };
            onTestFinished(() => { delete beaver().tableFills; });
            const port = runs.acquire('holder', 'thread-1');
            port.set('threadRuns', [parkedRun()]);
            port.set('jobWait', { threadId: 'thread-1', runId: 'run-1', toolCallId: 'call-job', jobId: 'job-1' });
            runs.release('holder', port.sessionId);
            await flush();
            expect(runs.activitySnapshot().entries).toEqual([expect.objectContaining({ threadId: 'thread-1', awaiting: { ask_user_question: 1 }, working: false })]);
        });

        /** A response no window showed ran, then parked on the fill it started. */
        const parkOnFillUnviewed = async () => {
            vi.spyOn(AgentService.prototype, 'isConnected').mockReturnValue(false);
            beaver().tableFills = { getJob: () => ({ state: 'running' }), stop: vi.fn() };
            onTestFinished(() => { delete beaver().tableFills; });
            const port = runs.acquire('holder', 'thread-1');
            port.set('activeRun', { ...streaming('run-1'), thread_id: 'thread-1' });
            await flush();
            admitted(runs, port);
            port.set('jobWait', { threadId: 'thread-1', runId: 'run-1', toolCallId: 'call-job', jobId: 'job-1' });
            port.set('activeRun', null);
            port.set('threadRuns', [{ ...parkedRun('table_fill'), parked: { version: 1, requests: [{ kind: 'table_fill', tool_call_id: 'call-job', tool_name: 'fill_table', correlation_id: 'job-1', request: {} }] } }]);
            runs.release('holder', port.sessionId);
            await flush();
            return port;
        };

        it.each([
            ['its fill is stopped from outside the list (run-command stop)', (port: any) => { port.set('stopParkedFill', null); }],
            ['its fill ends with no result to resume with (dismissed)', (port: any) => { port.set('jobWait', null); }],
        ])('marks nothing new for a chat parked on a fill no window showed when %s, as for a Stop from the list', async (_case, endWait) => {
            const port = await parkOnFillUnviewed();

            endWait(port);
            await flush();
            expect(runs.listUnseen()).toEqual({});
        });

        it('marks a chat parked on a fill no window showed once the resume that the fill\'s result started ran', async () => {
            const port = await parkOnFillUnviewed();

            // The resume ran and completed.
            port.set('jobWait', null);
            port.set('activeRun', { ...streaming('run-2'), thread_id: 'thread-1' });
            admitted(runs, port);
            await flush();
            port.set('activeRun', null);
            port.set('threadRuns', [{ ...parkedRun(), id: 'run-1', status: 'completed', parked: undefined }, { ...streaming('run-2'), thread_id: 'thread-1', status: 'completed' }]);
            await flush();
            expect(runs.listUnseen()).toEqual({ 'thread-1': 'finished' });
        });

        it('stops a chat from a list as its Stop would: a run is cancelled, a chat parked on a fill stops the fill', async () => {
            const cancel = vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            const stopFill = vi.fn();
            beaver().tableFills = { getJob: () => ({ state: 'running' }), stop: stopFill };
            onTestFinished(() => { delete beaver().tableFills; });
            const live = await background('thread-1');
            const parked = runs.acquire('holder-parked', 'thread-2');
            parked.set('jobWait', { threadId: 'thread-2', runId: 'run-2', toolCallId: 'call-1', jobId: 'job-1' });
            runs.release('holder-parked', parked.sessionId);
            await flush();

            expect(await runs.stopChat('thread-2', 'previous')).toBe(false);
            expect(stopFill).not.toHaveBeenCalled();
            expect(await runs.stopChat('thread-2', 'run-2')).toBe(true);
            expect(stopFill).toHaveBeenCalledExactlyOnceWith('job-1');
            expect(parked.get('jobWait')).toBeNull();
            expect(cancel).not.toHaveBeenCalled();
            // The other chat is untouched until it is stopped itself.
            expect(live.get('activeRun')).toMatchObject({ status: 'in_progress' });

            expect(await runs.stopChat('thread-1', 'previous')).toBe(false);
            expect(cancel).not.toHaveBeenCalled();
            expect(await runs.stopChat('thread-1', 'run-1')).toBe(true);
            expect(cancel).toHaveBeenCalledOnce();
            expect((live.get('threadRuns') as AgentRun[]).at(-1)).toMatchObject({ status: 'canceled' });
            await flush();
            expect(await runs.stopChat('thread-1')).toBe(false);
            expect(await runs.stopChat('thread-unknown')).toBe(false);
            expect(runs.listUnseen()).toEqual({});
        });
    });

    describe('a chat being deleted', () => {
        /** The chat's fill, still running. */
        function fills() {
            const stop = vi.fn(() => 1);
            beaver().tableFills = { getJob: () => ({ job_id: 'job-1', state: 'running' }), stopForChat: stop };
            onTestFinished(() => { delete beaver().tableFills; });
            return stop;
        }
        const wait = { threadId: 'thread-1', runId: 'run-1', toolCallId: 'call-1', jobId: 'job-1' };

        it('stops its response as Stop does, and the fills it waits on, so nothing resumes', async () => {
            const resume = vi.spyOn(await import('../../../src/services/agentRuns/runEngine'), 'requestJobResume');
            const cancel = vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            const stopFill = fills();
            runs.start(fakeAccount().account);
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            port.set('activeRun', streaming());
            port.set('jobWait', wait);

            expect(await runs.stopForDeletion('thread-1')).toBe(true);

            // Cancelled on the server, and shown as stopped.
            expect(cancel).toHaveBeenCalledOnce();
            expect(port.get('activeRun')).toBeNull();
            expect((port.get('threadRuns') as AgentRun[]).at(-1)).toMatchObject({ id: 'run-1', status: 'canceled' });
            // The chat's fills stop; they keep what they wrote.
            expect(stopFill).toHaveBeenCalledExactlyOnceWith('thread-1');
            expect(port.get('jobWait')).toBeNull();
            fillListener!({ job_id: 'job-1', state: 'done' });
            expect(resume).not.toHaveBeenCalled();
        });

        it('stops the fill a parked chat waits on, which then resumes nothing and ends', async () => {
            const resume = vi.spyOn(await import('../../../src/services/agentRuns/runEngine'), 'requestJobResume');
            const stopFill = fills();
            runs.start(fakeAccount().account);
            const port = runs.acquire('holder', 'thread-1');
            // Parked on the fill: no run going, no socket.
            port.set('jobWait', wait);
            runs.release('holder', port.sessionId);
            await flush();
            expect(runs.list()).toEqual([expect.objectContaining({ busy: true, jobWait: true })]);

            expect(await runs.stopForDeletion('thread-1')).toBe(true);
            runs.chatDeleted('thread-1');
            fillListener!({ job_id: 'job-1', state: 'done' });
            await flush();

            // Stopped for the delete, and asked again (to no effect) as the chat goes.
            expect(stopFill).toHaveBeenCalledWith('thread-1');
            expect(resume).not.toHaveBeenCalled();
            expect(runs.list()).toEqual([]);
            expect(runs.activitySnapshot().entries).toEqual([]);
        });

        it('tells the delete to wait for a response a Stop in any window just ended', async () => {
            vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            port.set('activeRun', streaming());
            await port.set('closeWSConnection', null);
            await flush();
            expect(port.isBusy()).toBe(false);

            expect(await runs.stopForDeletion('thread-1')).toBe(true);
        });

        it('lists and counts a chat again when its delete failed and it works again', async () => {
            vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            runs.setCapacity(1);
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            port.set('activeRun', streaming('run-1'));
            await flush();
            expect(await runs.stopForDeletion('thread-1')).toBe(true);
            await flush();
            // The server refused the delete: the chat stays, and the user sends again.
            port.set('activeRun', streaming('run-2'));
            await flush();

            expect(runs.activitySnapshot()).toEqual({
                entries: [expect.objectContaining({ threadId: 'thread-1', working: true })],
                atCapacity: true,
            });
        });

        it('tells the delete to wait for a response stopped from a list, after its session ended', async () => {
            vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            const port = runs.acquire('holder', 'thread-1');
            port.set('activeRun', streaming());
            runs.release('holder', port.sessionId);
            await flush();
            expect(await runs.stopChat('thread-1')).toBe(true);
            await flush();
            expect(runs.list()).toEqual([]);

            expect(await runs.stopForDeletion('thread-1')).toBe(true);
            // Not for another chat, nor once the account changed.
            expect(await runs.stopForDeletion('thread-2')).toBe(false);
        });

        it('leaves an idle chat as it is', async () => {
            const cancel = vi.spyOn(AgentService.prototype, 'cancel').mockResolvedValue(undefined as never);
            runs.attachWindow('window-1', viewer());
            runs.open('window-1', 'thread-1');

            expect(await runs.stopForDeletion('thread-1')).toBe(false);
            expect(await runs.stopForDeletion('thread-unknown')).toBe(false);
            expect(cancel).not.toHaveBeenCalled();
        });

        it('keeps nothing for it afterwards: its messages, kept or failing only now, are kept for a new chat', () => {
            const presence = new ThreadPresence();
            beaver().presence = presence;
            const forgetResults = vi.spyOn(runs.unrecorded, 'forgetChat');
            runs.attachWindow('window-1', viewer());
            runs.attachWindow('window-2', viewer());
            const port = runs.open('window-1', 'thread-1');
            runs.open('window-1', 'thread-2');
            port.keepUnsentMessage(draftOf('kept'), null);
            expect(runs.peekUnsentMessage('window-2', 'thread-1')?.content).toBe('kept');

            presence.invalidate('thread-1', true);
            runs.chatDeleted('thread-1');

            expect(runs.peekUnsentMessage('window-2', 'thread-1')).toBeNull();
            expect(forgetResults).toHaveBeenCalledWith('thread-1');
            expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: 'window-1', content: 'kept', items: 0 }]);
            // A send that fails only now goes to a new chat too.
            port.keepUnsentMessage(draftOf('late'), null);
            expect(runs.listUnsentMessages()).toEqual([{ threadId: null, windowId: 'window-1', content: 'kept\n\nlate', items: 0 }]);
        });
    });

    it('stops every session\'s run when a library leaves the scope or the account changes', () => {
        const close = vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
        const { account, publish } = fakeAccount();
        runs.start(account);
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', streaming());

        publish(1);
        expect(close).not.toHaveBeenCalled();

        beaver().libraryRevocations = 1;
        publish(1);
        expect(close).toHaveBeenCalledWith(1000, 'Library access changed');

        close.mockClear();
        publish(2);
        expect(close).toHaveBeenCalledWith(1000, 'Account changed');
        // The window still views its chat; only the run ended.
        expect(runs.list()).toHaveLength(1);
    });

    describe('a chat kept open while its runs are stopped for a scope or account change', () => {
        async function openChatWithWrites() {
            const { LibraryMutations } = await import('../../../src/services/libraryMutations');
            const mutations = new LibraryMutations();
            beaver().mutations = mutations;
            vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            port.set('activeRun', streaming('run-1'));
            const owner = () => providerOptions[0].operationContext!().owner as string;
            return { mutations, port, owner };
        }

        it.each([
            ['a library leaves the scope', (publish: (generation: number) => void) => { beaver().libraryRevocations = 1; publish(1); }],
            ['the account changes', (publish: (generation: number) => void) => publish(2)],
        ])('writes again with its next response once %s, never applying what was queued or captured before', async (_name, change) => {
            const { account, publish } = fakeAccount();
            runs.start(account);
            const { mutations, port, owner } = await openChatWithWrites();
            const before = owner();
            // A write running when the change comes, and one queued behind it.
            let finish!: () => void;
            const running = mutations.run(() => new Promise<string>((resolve) => { finish = () => resolve('kept'); }), { owner: before });
            const queuedWork = vi.fn(async () => 'applied');
            const queued = mutations.run(queuedWork, { owner: before });

            change(publish);
            await expect(queued).rejects.toMatchObject({ code: 'operation_cancelled' });
            // The running write keeps the queue until it settles.
            expect(mutations.getSnapshot().active).not.toBeNull();
            finish();
            await expect(running).resolves.toBe('kept');
            // A write captured before the change, arriving late, is refused too.
            await expect(mutations.run(queuedWork, { owner: before })).rejects.toMatchObject({ code: 'operation_cancelled' });
            expect(queuedWork).not.toHaveBeenCalled();

            // The next response in the same open chat writes.
            port.set('activeRun', streaming('run-2'));
            expect(runs.list()).toHaveLength(1);
            await expect(mutations.run(async () => 'written', { owner: owner() })).resolves.toBe('written');
        });

        it('stops a connected run on an account change through the real close, and ends the session once its window leaves', async () => {
            const { setCredentialAdapter } = await import('@beaver/agent-core/transport/credentials');
            const { createWSCallbacks } = await import('../../../src/services/agentRuns/runEngine');
            let generation = 1;
            beaver().account.getGeneration = () => generation;
            setCredentialAdapter({ auth: {} as any, getGeneration: () => generation });
            onTestFinished(() => setCredentialAdapter(undefined));
            const { account, publish } = fakeAccount();
            runs.start(account);
            runs.attachWindow('window-1', viewer());
            const port = runs.open('window-1', 'thread-1');
            const session = (runs as any).sessions.get(port.sessionId).session;
            port.set('activeRun', streaming('run-1'));
            port.set('isWSChatPending', true);
            // The run's socket is open, with its callbacks.
            const service = session.agentService as any;
            service.ws = { readyState: 1, close: vi.fn() };
            service.callbacks = createWSCallbacks(session.store.set, session);
            expect(runs.list()[0].busy).toBe(true);

            generation = 2;
            publish(2);
            expect(port.get('activeRun')).toBeNull();
            expect(port.get('isWSChatPending')).toBe(false);
            runs.open('window-1', 'thread-2');
            await flush();
            expect(runs.portOf(port.sessionId)).toBeNull();
        });

        it('still cancels its writes for good once the session ends', async () => {
            const { mutations, port, owner } = await openChatWithWrites();
            runs.closeAll('Library access changed');
            const current = owner();
            port.set('activeRun', { ...streaming('run-2'), status: 'completed' });
            runs.open('window-1', 'thread-2');
            await flush();
            expect(runs.portOf(port.sessionId)).toBeNull();
            await expect(mutations.run(async () => 'late', { owner: current })).rejects.toMatchObject({ code: 'operation_cancelled' });
            // Its sync pauses, from before and after the change, are released.
            expect(beaver().syncPause.releaseOwnerRuns).toHaveBeenCalledWith(`run:${port.sessionId}`);
        });
    });

    it('leaves runs to shutdown once it has begun', () => {
        const close = vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
        const { account, publish } = fakeAccount();
        runs.start(account);
        runs.attachWindow('window-1', viewer());
        runs.open('window-1', 'thread-1').set('activeRun', streaming());
        (globalThis as any).Zotero.__beaverShuttingDown = true;
        try {
            // Disposing the account at a quit revokes it.
            publish(2);
            expect(close).not.toHaveBeenCalled();
            expect(runs.list()).toHaveLength(1);
        } finally {
            (globalThis as any).Zotero.__beaverShuttingDown = false;
        }
    });

    it('ends every session on shutdown, with no window too, and starts none afterwards', async () => {
        runs.attachWindow('window-1', viewer());
        runs.open('window-1', 'thread-1');
        runs.acquire('holder', null).set('activeRun', streaming());

        runs.dispose('Beaver plugin shutting down');

        expect(runs.list()).toEqual([]);
        expect(() => runs.open('window-1', null)).toThrow(/shut down/);
        expect(() => runs.acquire('holder', null)).toThrow(/shut down/);
    });

    it('ends sessions with messages on their way, on a card and kept at a quit, telling no window and returning nothing', async () => {
        vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
        const sender = viewer();
        runs.attachWindow('window-1', sender);
        // A message whose run failed before the server took it, on its card.
        const { port } = sentMessage('window-1', 'thread-1', 'on a card', 'run-0');
        fail(port, 'run-0');
        await flush();
        expect(runs.listMessagesOnCards()).toEqual([expect.objectContaining({ runId: 'run-0', content: 'on a card' })]);
        port.set('activeRun', streaming('run-1'));
        const token = port.beginSend(draftOf('on its way'))!;
        port.keepUnsentMessage(draftOf('kept'), null);
        await flush();
        vi.mocked(sender.messageNotSent).mockClear();

        runs.shutdown('Zotero quitting');
        await flush();

        expect(runs.list()).toEqual([]);
        expect(runs.listMessagesOnCards()).toEqual([]);
        expect(messagesOnTheirWay(runs).size).toBe(0);
        // The message kept stays kept for the chat; nothing else went back to a box.
        expect(runs.listUnsentMessages()).toEqual([expect.objectContaining({ threadId: 'thread-1', content: 'kept' })]);
        expect(sender.messageNotSent).not.toHaveBeenCalled();
        // The window's send, settling late, finds nothing to give back.
        port.sendNotInstalled(token, false);
        await flush();
        expect(sender.messageNotSent).not.toHaveBeenCalled();
        expect(runs.listUnsentMessages()).toHaveLength(1);
    });

    it('stops waiting on a fill whose run can no longer take its result, and then ends the chat', async () => {
        let fill: { state: string; result?: object } | null = { state: 'running' };
        beaver().tableFills = { getJob: () => fill };
        onTestFinished(() => { delete beaver().tableFills; });
        runs.start(fakeAccount().account);
        const port = runs.acquire('holder', 'thread-1');
        // The run waited on the fill live, then failed (its reattach gave up): it never parked.
        port.set('activeRun', streaming());
        port.set('jobWait', { threadId: 'thread-1', runId: 'run-1', toolCallId: 'call-1', jobId: 'job-1' });
        port.set('activeRun', { ...streaming(), status: 'error' });
        runs.release('holder', port.sessionId);
        await flush();
        // The fill still runs: the chat waits for it.
        expect(runs.list()).toEqual([expect.objectContaining({ busy: true, jobWait: true })]);

        fill = { state: 'done', result: {} };
        fillListener!({ job_id: 'job-1', state: 'done' });
        await flush();
        expect(runs.list()).toEqual([]);
        expect(runs.activitySnapshot().entries).toEqual([]);
    });

    it('stops waiting on a fill whose result was dismissed before it resumed the run', async () => {
        let fill: { state: string; result?: object } | null = { state: 'done', result: {} };
        beaver().tableFills = { getJob: () => fill };
        onTestFinished(() => { delete beaver().tableFills; });
        const port = runs.acquire('holder', 'thread-1');
        // The run is still landing: the resume waits for it.
        port.set('activeRun', { ...streaming(), status: 'completed' });
        port.set('jobWait', { threadId: 'thread-1', runId: 'run-1', toolCallId: 'call-1', jobId: 'job-1' });
        runs.release('holder', port.sessionId);
        await flush();
        expect(runs.list()).toEqual([expect.objectContaining({ jobWait: true })]);

        fill = null;
        port.set('activeRun', null);
        await flush();
        expect(runs.list()).toEqual([]);
    });

    it('drops a chat from the running ones once its last connect loop settles, with nothing else changing', async () => {
        vi.spyOn(AgentService.prototype, 'close').mockImplementation(() => {});
        let finishConnect: (() => void) | null = null;
        vi.spyOn(AgentService.prototype, 'connect').mockImplementation(() => new Promise((resolve) => {
            finishConnect = () => resolve(undefined as never);
        }));
        const port = runs.acquire('holder', null);
        void port.withThreadWriter(async (scope) => {
            scope.beginPending();
            await scope.startMessageRun({ prompt: { content: 'Hello' }, threadId: null, userId: 'user-1', model: null, modelOptions: {} } as any);
        });
        await vi.waitFor(() => expect(finishConnect).not.toBeNull());
        runs.release('holder', port.sessionId);
        // The library scope changes while the connect is still under way.
        runs.closeAll('Library access changed');
        await flush();
        expect(runs.list()).toEqual([expect.objectContaining({ busy: true, pending: false })]);

        finishConnect!();
        await vi.waitFor(() => expect(runs.list()).toEqual([]));
        expect(runs.activitySnapshot().entries).toEqual([]);
        expect(published.at(-1)).toMatchObject({ name: 'agent-runs:activity', detail: { entries: [], atCapacity: false } });
    });

    it('keeps the result of a write that never reached the server when no window shows the chat', async () => {
        const record = vi.spyOn(runs.unrecorded, 'record').mockResolvedValue();
        const port = runs.acquire('holder', 'thread-1');
        const session = (runs as any).sessions.get(port.sessionId).session;
        const info = { runId: 'run-1', actions: [{ actionId: 'action-1', resultData: { zotero_key: 'NOTE1234' } }] };

        session.host.recordUndeliveredActions(info, { userId: null, libraries: [] });

        expect(record).toHaveBeenCalledExactlyOnceWith(info, { userId: null, libraries: [] }, 'thread-1');
    });

    it('matches streamed references for note writes after the last viewer leaves', async () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        port.set('activeRun', streaming());
        runs.detachWindow('window-1');

        const session = sessionIn(runs, port.sessionId)!;
        const callbacks = createWSCallbacks(session.store.set, session);
        const row = { source_id: 'W1', source: 'openalex', library_items: [] };
        await callbacks.onToolReturn({ run_id: 'run-1', message_index: 0, part: {
            part_kind: 'tool-return', tool_name: 'search_external', tool_call_id: 'call', content: 'ok',
            metadata: { view: { view_type: 'external_reference_list', tool_name: 'search_external', references: [row] } },
        } } as any);
        await vi.waitFor(() => expect(providerOptions[0].operationContext!()).toMatchObject({
            externalRefs: { W1: row }, externalItemMapping: { W1: null },
        }));
    });

    it('settles a blocked chat once for all the windows that show it, keeping what the server never saved', async () => {
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', viewer());
        const first = runs.open('window-1', 'thread-1');
        const second = runs.open('window-2', 'thread-1');
        const session = (runs as any).sessions.get(first.sessionId).session;
        const saved = { id: 'saved', status: 'completed', model_messages: [] };
        const unsaved = { id: 'unsaved', status: 'error', model_messages: [], error: { type: 'connection_error', message: 'Lost', is_retryable: true } };
        first.set('threadRuns', [saved, unsaved]);
        first.set('threadAdmission', { threadId: 'thread-1', tailRunId: 'saved', activity: { state: 'unknown', run_id: null } });
        session.settlingThreads.add('thread-1');
        let answer!: (history: unknown) => void;
        const history = new Promise((resolve) => { answer = resolve; });
        loadThreadRunsMock.mockImplementation(() => history);

        // Both windows' polls find the server done with the chat at once.
        const settles = [first.reconcileThread(), second.reconcileThread()];
        answer({ runs: [saved], citations: [], agentActions: [], tailRunId: 'saved', activity: { state: 'idle', run_id: null } });
        await Promise.all(settles);

        expect(loadThreadRunsMock).toHaveBeenCalledOnce();
        expect((first.get('threadRuns') as AgentRun[]).map((run) => run.id)).toEqual(['saved', 'unsaved']);
        // A poll that read the server before the settle finds nothing left to do.
        expect(await second.reconcileThread()).toBe(false);
        expect(loadThreadRunsMock).toHaveBeenCalledOnce();
        expect((second.get('threadRuns') as AgentRun[]).map((run) => run.id)).toEqual(['saved', 'unsaved']);
    });

    it('leaves a run started while it settled the chat alone', async () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        const session = (runs as any).sessions.get(port.sessionId).session;
        port.set('threadAdmission', { threadId: 'thread-1', tailRunId: 'saved', activity: { state: 'unknown', run_id: null } });
        let answer!: (history: unknown) => void;
        loadThreadRunsMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));

        const settling = port.reconcileThread();
        // Another window read the chat idle and started a run.
        session.writerSeq++;
        port.set('activeRun', streaming('run-new'));
        answer({ runs: [], citations: [], agentActions: [], tailRunId: 'saved', activity: { state: 'idle', run_id: null } });

        expect(await settling).toBe(false);
        expect((port.get('activeRun') as AgentRun).id).toBe('run-new');
    });

    it('keeps an action changed after the history it settles the chat against was read', async () => {
        const { agentActionsService } = await import('@beaver/agent-core/transport/clients/agentActionsService');
        vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        const pending = { id: 'action-1', run_id: 'saved', action_type: 'create_note', status: 'pending', proposed_data: {} };
        const saved = { id: 'saved', status: 'completed', model_messages: [] };
        port.set('threadRuns', [saved]);
        port.set('threadAgentActions', [pending]);
        port.set('threadAdmission', { threadId: 'thread-1', tailRunId: 'saved', activity: { state: 'unknown', run_id: null } });
        let answer!: (history: unknown) => void;
        loadThreadRunsMock.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));

        const settling = port.reconcileThread();
        // Rejected in a window while the history was on its way.
        port.set('rejectAgentActions', [pending]);
        answer({ runs: [saved], citations: [], agentActions: [pending], tailRunId: 'saved', activity: { state: 'idle', run_id: null } });

        expect(await settling).toBe(true);
        expect(port.get('threadAgentActions')).toEqual([expect.objectContaining({ id: 'action-1', status: 'rejected' })]);
    });

    it('holds one copy of a chat\'s actions, which every window on the chat shows, and one that opens it later', async () => {
        const { agentActionsService } = await import('@beaver/agent-core/transport/clients/agentActionsService');
        vi.spyOn(agentActionsService, 'updateAction').mockResolvedValue({} as any);
        runs.attachWindow('window-1', viewer());
        runs.attachWindow('window-2', viewer());
        const first = runs.open('window-1', 'thread-1');
        const second = runs.open('window-2', 'thread-1');
        const pending = { id: 'action-1', run_id: 'run-1', action_type: 'create_note', status: 'pending', proposed_data: {} };
        first.set('threadAgentActions', [pending]);

        second.set('rejectAgentActions', [pending]);

        expect(first.get('threadAgentActions')).toEqual([expect.objectContaining({ id: 'action-1', status: 'rejected' })]);
        expect(first.get('threadAgentActions')).toBe(second.get('threadAgentActions'));
        runs.attachWindow('window-3', viewer());
        expect(runs.open('window-3', 'thread-1').get('threadAgentActions')).toBe(first.get('threadAgentActions'));
        // Another chat's session knows nothing of it.
        expect(runs.open('window-3', 'thread-2').get('threadAgentActions')).toEqual([]);
    });

    it('reports a session\'s state for diagnostics', () => {
        runs.attachWindow('window-1', viewer());
        const port = runs.open('window-1', 'thread-1');
        const snapshot = runs.snapshot(port.sessionId)!;
        expect(snapshot).toMatchObject({ sessionId: port.sessionId, viewers: ['window-1'], threadId: 'thread-1' });
        expect(runs.snapshot('missing')).toBeNull();
    });
});

describe('the host of a session', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        (globalThis as any).Zotero.Beaver = {
            ...(beaver() ?? {}),
            account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: 'account-user' } } }) },
            libraryOperations: { run: vi.fn(async () => ({})) },
        };
    });

    /** A host for `viewers`, the first of them the window that started the run. */
    function hostFor(viewers: RunViewer[], options: { origin?: RunViewer | null; notifyInput?: (event: unknown) => void } = {}) {
        return createViewerRunHost({
            viewers: () => viewers,
            origin: () => (options.origin === undefined ? viewers[0] ?? null : options.origin),
            issuer: () => null,
            owner: () => 'run:s1',
            threadId: () => 'thread-1',
            references: () => ({ externalRefs: { ext: { source: 'openalex', source_id: 'ext' } }, externalItemMapping: {} }),
            live: () => true,
            model: () => ({ id: 'session-model' }) as any,
            notifyInput: options.notifyInput,
            unrecorded: () => new UnrecordedResults(),
        });
    }

    it('does without a window: inputs fall back to the session\'s, effects are dropped', async () => {
        const host = hostFor([]);
        expect(host.getUserId()).toBe('account-user');
        const inputs = host.commandInputs();
        expect(inputs.model).toEqual({ id: 'session-model' });
        expect(inputs.confirmUndo([], false)).toBe('cancel');
        expect(host.confirmOverwrite(null, ['title'])).toBe(false);
        const part = { part_kind: 'tool-return' } as any;
        expect(await host.upgradeToolReturn(part, null)).toBe(part);
    });

    it('keeps what a command needs of the window that issued it, once that window shows another chat', () => {
        let shown = true;
        const pressing = viewer({
            getModel: () => ({ id: 'pressed-model' }) as any,
            hostWindow: () => ({}) as any,
            confirmUndo: vi.fn(() => 'undo' as const),
        });
        const host = createViewerRunHost({
            viewers: () => (shown ? [pressing] : []),
            origin: () => null,
            issuer: () => (shown ? pressing : null),
            owner: () => 'run:s1',
            threadId: () => 'thread-1',
            references: () => ({ externalRefs: { ext: { source: 'openalex', source_id: 'ext' } }, externalItemMapping: {} }),
            live: () => true,
            model: () => null,
            unrecorded: () => new UnrecordedResults(),
        });
        const inputs = host.commandInputs();
        // The window opens another chat right after pressing Retry.
        shown = false;
        expect(host.commandInputs().model).toBeNull();
        expect(inputs.model).toEqual({ id: 'pressed-model' });
        expect(inputs.userId).toBe('user-1');
        expect(inputs.confirmUndo([], true)).toBe('undo');
        expect(pressing.confirmUndo).toHaveBeenCalledOnce();
        expect(pressing.confirmUndo).toHaveBeenCalledWith([], true, undefined);
    });

    it('asks in another window that shows the chat over its own window, not the issuing one', () => {
        let issuerShows = true;
        const pressing = viewer({ hostWindow: () => ({}) as any, confirmUndo: vi.fn(() => 'cancel' as const) });
        const other = viewer({ hostWindow: () => ({}) as any, confirmUndo: vi.fn(() => 'skip' as const) });
        const host = createViewerRunHost({
            viewers: () => (issuerShows ? [pressing, other] : [other]),
            origin: () => null,
            issuer: () => (issuerShows ? pressing : null),
            owner: () => 'run:s1',
            threadId: () => 'thread-1',
            references: () => ({ externalRefs: { ext: { source: 'openalex', source_id: 'ext' } }, externalItemMapping: {} }),
            live: () => true,
            model: () => null,
            unrecorded: () => new UnrecordedResults(),
        });
        const inputs = host.commandInputs();
        const pressedIn = {} as Window;
        issuerShows = false;
        expect(inputs.confirmUndo([], true, pressedIn)).toBe('skip');
        expect(other.confirmUndo).toHaveBeenCalledWith([], true, undefined);
        expect(pressing.confirmUndo).not.toHaveBeenCalled();
    });

    it('copies what a window hands it into the instance: the model and the merge choices', async () => {
        const { runInNewContext } = await import('node:vm');
        const foreign = <T>(source: string): T => runInNewContext(`(${source})`) as T;
        const pressing = viewer({
            getModel: () => foreign<any>(`{ id: 'pressed-model' }`),
            actionChanges: () => foreign<any>(`{ keep: 'ITEM0001' }`),
        });
        const host = hostFor([pressing]);
        const inputs = host.commandInputs();
        for (const value of [inputs.model, host.actionChanges('action-1')]) {
            expect([Object.prototype, Array.prototype]).toContain(Object.getPrototypeOf(value));
        }
        expect(inputs.model).toEqual({ id: 'pressed-model' });
        expect(host.actionChanges('action-1')).toEqual({ keep: 'ITEM0001' });
    });

    it('announces a new approval once and refreshes every viewer even for a restored approval', () => {
        const first = viewer();
        const second = viewer();
        const notifyInput = vi.fn();
        const host = hostFor([first, second], { notifyInput });
        const event = { action_id: 'a1' } as any;

        host.approvalRequested(event, { silent: false });
        host.approvalRequested(event, { silent: true });

        expect(notifyInput).toHaveBeenCalledExactlyOnceWith(event);
        expect(first.approvalRequested).toHaveBeenCalledTimes(2);
        expect(second.approvalRequested).toHaveBeenCalledTimes(2);
    });

    it('loads a run\'s action items once, and opens its table only in the window that started it', async () => {
        const origin = viewer();
        const other = viewer();
        const host = hostFor([other, origin], { origin });

        await host.prepareAgentActions([]);
        host.openCreatedTable('u-TABLE001', 'run-1', 'call-1');

        expect(origin.prepareAgentActions).toHaveBeenCalledExactlyOnceWith([]);
        expect(other.prepareAgentActions).not.toHaveBeenCalled();
        expect(origin.openCreatedTable).toHaveBeenCalledOnce();
        expect(other.openCreatedTable).not.toHaveBeenCalled();

        // With the window that started it gone, another loads the item data,
        // and no window opens the table.
        const orphaned = hostFor([other], { origin: null });
        await orphaned.prepareAgentActions([]);
        orphaned.openCreatedTable('u-TABLE001', 'run-1', 'call-1');
        expect(other.prepareAgentActions).toHaveBeenCalledExactlyOnceWith([]);
        expect(other.openCreatedTable).not.toHaveBeenCalled();
    });

    it('lets the windows that show the chat show a note preview another window closed', () => {
        const showing = viewer();
        hostFor([showing]).notePreviewReleased();
        expect(showing.showNotePreviews).toHaveBeenCalledOnce();
    });

    it('asks the window that pressed Undo whether to overwrite fields the user changed since', () => {
        const pressing = viewer({ confirmOverwrite: vi.fn(() => true) });
        const other = viewer({ confirmOverwrite: vi.fn(() => false) });
        const host = createViewerRunHost({
            viewers: () => [other, pressing],
            origin: () => other,
            issuer: () => other,
            viewer: (windowId) => (windowId === 'pressing' ? pressing : null),
            owner: () => 'run:s1',
            threadId: () => 'thread-1',
            references: () => ({ externalRefs: { ext: { source: 'openalex', source_id: 'ext' } }, externalItemMapping: {} }),
            live: () => true,
            model: () => null,
            unrecorded: () => new UnrecordedResults(),
        });

        expect(host.confirmOverwrite('pressing', ['title'])).toBe(true);
        expect(pressing.confirmOverwrite).toHaveBeenCalledExactlyOnceWith(['title']);
        expect(other.confirmOverwrite).not.toHaveBeenCalled();
        // Closed meanwhile: the fields stay as the user has them.
        expect(host.confirmOverwrite('closed', ['title'])).toBe(false);
    });

    it('undoes a retry\'s applied actions as the session\'s library operations, newest first', async () => {
        const host = hostFor([viewer()]);
        const older = { id: 'a1', action_type: 'edit_note', status: 'applied', created_at: '2026-01-01T00:00:00Z', proposed_data: {} } as any;
        const newer = { id: 'a2', action_type: 'create_note', status: 'applied', created_at: '2026-01-02T00:00:00Z', proposed_data: {} } as any;

        await host.undoAppliedActions([older, newer]);

        const run = beaver().libraryOperations.run as ReturnType<typeof vi.fn>;
        expect(run.mock.calls.map((call) => call[0])).toEqual(['undoCreateNoteAction', 'undoEditNoteAction']);
        expect(run.mock.calls[0][2]).toMatchObject({ owner: 'run:s1' });
        expect(run.mock.calls[1][1][1]).toMatchObject({ threadId: 'thread-1', externalRefs: { ext: { source_id: 'ext' } } });
    });

    it('undoes an import that moved a library attachment through the import undo', async () => {
        const host = hostFor([viewer()]);
        const moved = { id: 'a3', action_type: 'create_parent_item', status: 'applied', proposed_data: {}, result_data: { zotero_key: 'ABCD1234', library_id: 1 } } as any;

        await host.undoAppliedActions([moved]);

        const run = beaver().libraryOperations.run as ReturnType<typeof vi.fn>;
        expect(run.mock.calls.map((call) => call[0])).toEqual(['undoImportItemAction']);
    });
});
