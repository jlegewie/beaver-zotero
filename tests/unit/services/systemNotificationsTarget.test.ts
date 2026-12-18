import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BeaverInstance } from '../../../src/runtime/instance';
import { InstanceAgentRuns } from '../../../src/services/agentRuns/registry';
import { SystemNotifications } from '../../../src/services/systemNotifications';
import { fakeViewer } from '../../helpers/runViewer';
import { sessionIn } from '../../helpers/runSession';

vi.mock('@beaver/agent-core/transport/supabaseClient', () => ({ supabase: { auth: {} } }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/zoteroDataProvider', () => ({ createZoteroDataProvider: () => ({}) }));
const prefs = vi.hoisted(() => new Map<string, boolean>());
vi.mock('../../../src/utils/prefs', () => ({ getPref: (key: string) => prefs.get(key) }));

type Alert = { name: string; title: string; body: string; click(): void; finish(): void };
const question = { event: 'ask_user_question_request', questions: [{ question: 'Which year?' }] } as const;
const approval = (id: string) => ({ event: 'deferred_approval_request', action_id: id, action_type: 'edit_note' }) as const;

function setup(policy?: 'no_window_focused' | 'chat_not_visible') {
    const alerts: Alert[] = [];
    const closeAlert = vi.fn();
    const openStandalone = vi.fn(async () => {});
    const notifications = new SystemNotifications(openStandalone, policy);
    const runtime = new BeaverInstance();
    const runs = new InstanceAgentRuns({ notifications, unseenStorage: { read: () => '', write: vi.fn() } });
    let generation = 1;
    let publish: (snapshot: unknown) => void;
    const getSnapshot = () => ({ generation, session: { user: { id: 'user-' + generation } } });
    const account = {
        getSnapshot, getGeneration: () => generation,
        subscribe: (fn: typeof publish) => { publish = fn; fn(getSnapshot()); return () => {}; },
    };
    vi.stubGlobal('Zotero', { ...Zotero, __beaverShuttingDown: false, getMainWindow: () => null,
        Beaver: { runtime, agentRuns: runs, account } });
    runs.start(account as any);
    const windows: Window[] = [];
    vi.stubGlobal('Services', { wm: { getEnumerator: () => {
        const all = windows.slice();
        return { hasMoreElements: () => all.length > 0, getNext: () => all.shift() };
    } } });
    vi.stubGlobal('Components', {
        interfaces: {},
        classes: {
            '@mozilla.org/alert-notification;1': { createInstance: () => ({
                init(name: string, _icon: string, title: string, body: string) { Object.assign(this, { name, title, body }); },
            }) },
            '@mozilla.org/alerts-service;1': { getService: () => ({
                closeAlert,
                showAlert(alert: Alert, listener: { observe(subject: null, topic: string): void }) {
                    alerts.push({ ...alert, click: () => listener.observe(null, 'alertclickcallback'),
                        finish: () => listener.observe(null, 'alertfinished') });
                },
            }) },
        },
    });
    const attach = (threadId: string, kind: 'main' | 'standalone' = 'main') => {
        const state = { focused: false, sidebar: false };
        const win = Object.assign(new EventTarget(), { EventTarget, CustomEvent,
            closed: false, document: { hasFocus: () => state.focused } }) as unknown as Window;
        windows.push(win);
        const surface = runtime.attachWindow(win, kind);
        surface.status = 'ready';
        const show = vi.fn(async () => {});
        const open = vi.fn(async () => {});
        runtime.registerWindowCommands(surface, { 'show-chat': show, 'open-chat': open });
        runs.attachWindow(surface.id, fakeViewer({ hostWindow: () => win, sidebarVisible: () => state.sidebar }));
        runs.open(surface.id, threadId);
        return { state, surface, show, open };
    };
    const chat = (id: string) => {
        const port = runs.acquire('owner-' + id, id);
        port.set('currentThreadName', 'Chat ' + id);
        const session = sessionIn(runs, port.sessionId)!;
        const ask = () => session.host.notifyUserQuestion(question as any);
        const approve = (key: string) => session.host.approvalRequested(approval(key) as any, { silent: false });
        const begin = async () => {
            port.set('activeRun', { id: 'run', status: 'in_progress', model_messages: [] });
            await Promise.resolve();
            session.admissions++;
        };
        const end = async (status: 'completed' | 'error') => {
            await begin();
            port.set('activeRun', { id: 'run', status, model_messages: [] });
            await Promise.resolve();
        };
        return { ask, approve, begin, end, port, session };
    };
    return { alerts, closeAlert, openStandalone, runs, runtime, attach, chat, windows,
        changeAccount: () => { generation++; publish(getSnapshot()); } };
}

it('counts a closed, empty sidebar until it changes chats or its window closes', () => {
    const { runs, attach } = setup();
    const main = attach('t');
    const other = attach('t', 'standalone');
    expect(runs.hasOtherView('t', main.surface.id)).toBe(true);
    expect(runs.hasOtherView('t', other.surface.id)).toBe(true);
    main.state.sidebar = true;
    expect(runs.hasOtherView('t', other.surface.id)).toBe(true);
    main.state.sidebar = false;
    expect(runs.hasOtherView('t', other.surface.id)).toBe(true);
    runs.open(main.surface.id, 'other');
    expect(runs.hasOtherView('t', other.surface.id)).toBe(false);
    runs.open(main.surface.id, 't');
    expect(runs.hasOtherView('t', other.surface.id)).toBe(true);
    runs.detachWindow(main.surface.id);
    expect(runs.hasOtherView('t', other.surface.id)).toBe(false);
});

beforeEach(() => {
    prefs.set('enableSystemNotifications', true);
    prefs.set('enableResponseCompleteNotifications', true);
    vi.useFakeTimers();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('chat alerts', () => {
    it('groups by chat across kinds, once per event even with two viewers', async () => {
        const { alerts, attach, chat, closeAlert } = setup();
        attach('A');
        attach('A', 'standalone');
        const a = chat('A');
        a.ask();
        chat('B').ask();
        await a.end('completed');
        expect(alerts.map(a => a.title)).toEqual(['Chat A', 'Chat B', 'Finished: Chat A']);
        expect(alerts[0].body).toBe('Which year?');
        expect(alerts[0].name).not.toBe(alerts[1].name);
        expect(alerts[2].name).toBe(alerts[0].name);
        alerts[0].finish();
        alerts[0].click();
        expect(closeAlert).not.toHaveBeenCalled();
        alerts[2].click();
        expect(closeAlert).toHaveBeenCalledExactlyOnceWith(alerts[2].name);
    });

    it('names the chat and explains credit and batch requests', () => {
        const { chat, alerts } = setup();
        const { host } = chat('A').session;
        host.notifyCreditConfirmation({ event: 'credit_confirmation_request', message: '5 credits' } as any);
        host.notifyBatchApproval({ event: 'batch_approval_request', message: 'Edit 10 items' } as any);
        expect(alerts.map(a => [a.title, a.body])).toEqual([
            ['Chat A', 'Confirm credit use. 5 credits'], ['Chat A', 'Review a batch of changes. Edit 10 items'],
        ]);
    });

    it('coalesces simultaneous approvals per chat and never covers a newer event with a queued approval', () => {
        const { alerts, chat } = setup();
        const a = chat('A'), b = chat('B'), c = chat('C');
        a.approve('1'); b.approve('2'); a.approve('3'); c.approve('4'); c.ask();
        vi.advanceTimersByTime(500);
        expect(alerts.map(a => [a.title, a.body])).toEqual([
            ['Chat C', 'Which year?'], ['Chat A', '2 actions are waiting for your decision.'],
            ['Chat B', 'Review a note edit to let the task continue.'],
        ]);
    });

    it('reports a settled error once, even if a partial completion came first', async () => {
        const { alerts, chat } = setup();
        const a = chat('A');
        await a.begin();
        a.port.set('isWSChatPending', true);
        a.port.set('activeRun', { id: 'run', status: 'completed' });
        await Promise.resolve();
        expect(alerts).toHaveLength(0);
        a.port.set('activeRun', { id: 'run', status: 'error' });
        a.port.set('isWSChatPending', false);
        await Promise.resolve();
        expect(alerts.map(a => a.title)).toEqual(["Response failed: Chat A"]);
    });

    it('stays silent after a user Stop, including a queued approval', async () => {
        const { alerts, chat } = setup();
        const a = chat('A');
        await a.begin();
        a.approve('1');
        await a.port.set('closeWSConnection');
        vi.advanceTimersByTime(500);
        expect(alerts).toHaveLength(0);
    });

    it('distinguishes a server interruption from a cancellation the server confirmed', async () => {
        const { alerts, chat } = setup();
        const a = chat('A');
        await a.begin();
        a.port.set('activeRun', { id: 'run', status: 'error', error: { type: 'canceled' } });
        await Promise.resolve();
        expect(alerts).toHaveLength(0);
        const b = chat('B');
        await b.begin();
        b.port.set('activeRun', { id: 'run', status: 'canceled', error: { reason_code: 'server_shutdown' } });
        await Promise.resolve();
        expect(alerts.map(a => a.title)).toEqual(["Response interrupted: Chat B"]);
    });

    it('reports a response interrupted by lost library access', async () => {
        const { alerts, chat, runs } = setup();
        await chat('A').begin();
        runs.closeAll('Library access changed');
        expect(alerts.map(a => a.title)).toEqual(["Response interrupted: Chat A"]);
    });

    it.each(['account change', 'deletion', 'shutdown'])('revokes posted and queued alerts on %s', action => {
        const { alerts, chat, runs, closeAlert, changeAccount, openStandalone } = setup();
        const a = chat('A');
        a.ask(); a.approve('1');
        if (action === 'account change') changeAccount();
        else if (action === 'deletion') runs.chatDeleted('A');
        else runs.cutOff('closing');
        a.ask();
        vi.advanceTimersByTime(500);
        expect(alerts).toHaveLength(1);
        expect(closeAlert).toHaveBeenCalledExactlyOnceWith(alerts[0].name);
        alerts[0].click();
        expect(openStandalone).not.toHaveBeenCalled();
    });

    it('honors the master switch and the successful-response preference independently', async () => {
        const { alerts, chat } = setup();
        prefs.set('enableSystemNotifications', false);
        chat('A').ask(); await chat('B').end('completed'); await chat('C').end('error');
        expect(alerts).toHaveLength(0);
        prefs.set('enableSystemNotifications', true);
        prefs.set('enableResponseCompleteNotifications', false);
        chat('D').ask(); await chat('E').end('completed'); await chat('F').end('error');
        expect(alerts.map(a => a.title)).toEqual(['Chat D', "Response failed: Chat F"]);
    });
});

describe('where a click opens the chat', () => {
    it('resolves the viewer at click time and reveals even a closed sidebar on that chat', async () => {
        const { alerts, attach, chat, runs } = setup();
        const main = attach('B');
        const other = attach('C', 'standalone');
        other.surface.lastChatUse = 100;
        chat('A').ask();
        runs.open(main.surface.id, 'A');
        alerts[0].click();
        await Promise.resolve();
        expect(main.show).toHaveBeenCalledExactlyOnceWith({ windowId: main.surface.id, threadId: 'A', generation: 1 });
        expect(other.open).not.toHaveBeenCalled();
    });

    it('prefers the separate window already showing the chat over a hidden copy', async () => {
        const { alerts, attach, chat } = setup();
        const main = attach('A');
        main.surface.lastChatUse = 100;
        const other = attach('A', 'standalone');
        chat('A').ask();
        alerts[0].click();
        await Promise.resolve();
        expect(other.show).toHaveBeenCalledOnce();
        expect(main.show).not.toHaveBeenCalled();
    });

    it('uses the last Beaver surface for a chat no window shows and ignores closing windows', async () => {
        const { alerts, attach, chat, runtime } = setup();
        const main = attach('X');
        const other = attach('Y', 'standalone');
        main.surface.lastChatUse = 1;
        other.surface.lastChatUse = 2;
        chat('A').ask(); chat('B').ask(); chat('C').ask();
        alerts[0].click();
        await Promise.resolve();
        expect(other.open).toHaveBeenCalledExactlyOnceWith({ windowId: other.surface.id, threadId: 'A', generation: 1 });
        main.surface.lastChatUse = 3;
        alerts[1].click();
        await Promise.resolve();
        expect(main.show).toHaveBeenCalledExactlyOnceWith({ windowId: main.surface.id, threadId: 'B', generation: 1 });
        runtime.markClosing(main.surface.hostWindow);
        alerts[2].click();
        await Promise.resolve();
        expect(other.open).toHaveBeenCalledTimes(2);
    });

    it('opens a separate window after both the chat session and its last viewer are gone', async () => {
        const { alerts, attach, chat, runtime, runs, openStandalone } = setup();
        const { surface } = attach('A');
        const a = chat('A');
        runs.detachWindow(surface.id);
        runtime.detachWindow(surface.hostWindow);
        await a.end('completed');
        runs.release('owner-A', a.port.sessionId);
        expect(runs.list()).toHaveLength(0);
        alerts[0].click();
        expect(openStandalone).toHaveBeenCalledExactlyOnceWith('A');
    });
});

describe('when to notify', () => {
    it('defaults to silence while any Zotero window is focused, including one without Beaver', () => {
        const { alerts, attach, chat, windows } = setup();
        const { state } = attach('A');
        state.focused = true;
        chat('A').ask(); chat('B').ask();
        state.sidebar = true;
        chat('A').ask();
        state.focused = false;
        windows.push({ document: { hasFocus: () => true } } as Window);
        chat('C').ask();
        expect(alerts).toHaveLength(0);
    });

    it('can also alert for a hidden chat while Zotero is in front, checking every open surface', () => {
        const { alerts, attach, chat } = setup('chat_not_visible');
        const main = attach('A');
        const other = attach('B', 'standalone');
        main.state.focused = true;
        chat('A').ask(); chat('B').ask(); chat('C').ask();
        main.state.sidebar = true;
        chat('A').ask();
        main.state.focused = false;
        other.state.focused = true;
        chat('A').ask(); chat('B').ask();
        other.state.focused = false;
        chat('A').ask();
        expect(alerts.map(a => a.title)).toEqual(['Chat A', 'Chat C', 'Chat A']);
    });

    it('checks focus again when a burst of approvals is ready', () => {
        const { alerts, attach, chat } = setup();
        const { state } = attach('A');
        chat('A').approve('1');
        state.focused = true;
        vi.advanceTimersByTime(500);
        expect(alerts).toHaveLength(0);
    });
});
