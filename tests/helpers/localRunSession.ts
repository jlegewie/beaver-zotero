/**
 * The renderer as a window of a registry in the test's own realm.
 *
 * In Zotero a window attaches to the instance's registry and views the
 * session of the chat it shows. Importing this module builds such a registry
 * here (`localRuns`), on the renderer's transport, and before the file's tests
 * run attaches the renderer to it as its window (`LOCAL_WINDOW_ID`) the way a
 * Zotero window attaches (`attachWindowRunSession`): a new chat opens, its
 * port is installed for the window code and its state projected onto the
 * window store. Opening another chat views another session of `localRuns`.
 * Before each test, the registry follows and keeps no message.
 */
import { beforeAll, beforeEach } from 'vitest';
import { agentService } from '@beaver/agent-core/transport/agentService';
import { InstanceAgentRuns } from '../../src/services/agentRuns/registry';
import type { WindowRuntime } from '../../src/runtime/instance';
import { attachWindowRunSession, flushRunProjection } from '../../react/runtime/windowRunSession';
import { store as windowStore } from '../../react/store';
import { sessionStateAtoms } from '../../src/services/agentRuns/sessionState';
import { followUnsentMessages } from '../../react/runtime/unsentNoticeProjection';
import { tryGetWindowRuntime } from '../../react/runtime/windowRuntime';
import { messageRecords } from './outgoingMessages';
import { getSessionPort, type RunSession } from '../../src/services/agentRuns/runSession';
import { sessionIn } from './runSession';
import { asTransport } from './windowRunSession';

/** The window the registry knows the renderer as. */
export const LOCAL_WINDOW_ID = 'local-window';

let unseenMarks = '';

/** A registry on the renderer's transport, whose unsent messages the renderer follows. */
function createLocalRuns(): InstanceAgentRuns {
    const runs = new InstanceAgentRuns({
        unseenStorage: { read: () => unseenMarks, write: (value) => { unseenMarks = value; } },
        // The renderer's transport, which tests mock.
        transport: () => asTransport(agentService),
    });
    // The renderer follows where the registry keeps unsent messages, as it does
    // through the instance's notifications in Zotero (`attachUnsentNoticeProjection`).
    (runs as unknown as { messages: { unsent: { changed: (kept: unknown) => void } } }).messages.unsent.changed =
        (kept) => followUnsentMessages(JSON.parse(JSON.stringify(kept)), tryGetWindowRuntime(true)?.id ?? LOCAL_WINDOW_ID);
    return runs;
}

/** The registry of the window's sessions. */
export let localRuns = createLocalRuns();

/** Attach the renderer to `localRuns` as a Zotero window attaches to the instance's registry. */
function attachLocalWindow(): void {
    const zotero = (globalThis as any).Zotero;
    const beaver = zotero.Beaver;
    zotero.Beaver = { ...beaver, agentRuns: localRuns, runtime: { publish: () => {}, ...beaver?.runtime, addWindowCleanup: () => {} } };
    try {
        attachWindowRunSession({
            id: LOCAL_WINDOW_ID,
            status: 'ready',
            // The window a test's runtime stand-in gives, if any.
            get hostWindow() { return tryGetWindowRuntime()?.hostWindow; },
        } as unknown as WindowRuntime);
    } finally {
        zotero.Beaver = beaver;
    }
}

/**
 * Attach the renderer to a registry of its own, with a new chat and no other
 * session, and make that registry the instance's (`Zotero.Beaver.agentRuns`)
 * for the rest of the test: for tests whose chats must not meet those of
 * earlier tests, and whose window code consults the instance's registry.
 */
export function attachNewLocalWindow(): void {
    // The window closes in the registry it leaves: that registry's sessions
    // no longer reach it.
    localRuns.detachWindow(LOCAL_WINDOW_ID);
    localRuns = createLocalRuns();
    attachLocalWindow();
    const zotero = (globalThis as any).Zotero;
    zotero.Beaver = { ...zotero.Beaver, agentRuns: localRuns };
}

/** The session of the chat the window shows. */
export function shownSession(): RunSession {
    const { sessionId } = getSessionPort();
    const session = sessionIn(localRuns, sessionId);
    if (!session) throw new Error(`The window shows session ${sessionId}, which is not one of localRuns`);
    return session;
}

/**
 * The store of the session the window shows: where chat state is written, as
 * engine code writes it. The window store's copies follow by projection
 * (synchronously in tests, which have no animation frames).
 */
export function chatStore(): RunSession['store'] {
    return shownSession().store;
}

/**
 * The window store as a test drives it: it reads what the window renders
 * (projected at once), and writes session state to the session the window
 * shows, as engine code writes it; every other write goes to the window.
 */
export const windowChatStore = {
    get: ((atom: Parameters<RunSession['store']['get']>[0]) => {
        flushRunProjection();
        return windowStore.get(atom);
    }) as RunSession['store']['get'],
    set: ((atom: object, ...args: unknown[]) => {
        const target = sessionStateAtoms().some(([, state]) => state === atom) ? chatStore() : windowStore;
        return (target.set as (...a: unknown[]) => unknown)(atom, ...args);
    }) as RunSession['store']['set'],
    sub: windowStore.sub,
} as RunSession['store'];

// Attached once the test file's modules have loaded: the projection applies
// the session state atoms they define.
beforeAll(attachLocalWindow);

// Each test starts with no message followed or kept: a message one test left
// on its way, kept, or waiting on the server's answer is not the next test's.
beforeEach(() => {
    const records = messageRecords(localRuns);
    for (const message of records.values()) (message.chat as { holders: Set<string> }).holders.delete(message.token);
    records.clear();
    (localRuns as unknown as { messages: { unsent: { clear(): void } } }).messages.unsent.clear();
});
