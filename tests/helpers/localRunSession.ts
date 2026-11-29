/**
 * A window and the session of its chat, both in the test's own realm.
 *
 * In Zotero a window views a session of the instance's registry. Importing
 * this module builds such a registry here (`localRuns`), on the renderer's
 * transport, attaches the renderer as its window (`LOCAL_WINDOW_ID`) and opens
 * a new chat in it. The window's session is installed for the engine code of
 * this realm (`getRunSession`), and its port for the window code
 * (`getSessionPort`), projected onto the window store when first used. Import
 * it from test files whose code reaches the window's session. Before each
 * test, the registry follows and keeps no message.
 */
import { beforeEach } from 'vitest';
import { agentService } from '@beaver/agent-core/transport/agentService';
import { store } from '../../react/store';
import { InstanceAgentRuns } from '../../src/services/agentRuns/registry';
import { installRunSession, type RunSession } from '../../src/services/agentRuns/runSession';
import { createWindowRunViewer } from '../../react/runtime/windowRunHost';
import { projectRunSession } from '../../react/runtime/windowRunSession';
import { followUnsentMessages } from '../../react/runtime/unsentNoticeProjection';
import { tryGetWindowRuntime } from '../../react/runtime/windowRuntime';
import { messageRecords } from './outgoingMessages';

/** The window the registry knows the renderer as. */
export const LOCAL_WINDOW_ID = 'local-window';

let unseenMarks = '';

/** The registry of the window's session. */
export const localRuns = new InstanceAgentRuns({
    unseenStorage: { read: () => unseenMarks, write: (value) => { unseenMarks = value; } },
    // The renderer's transport, which tests mock. A test's stand-in may lack
    // the live fill waits a session subscribes to.
    transport: () => {
        const transport = agentService as typeof agentService & { onJobWait?: unknown };
        transport.onJobWait ??= () => () => {};
        return agentService;
    },
});

// The renderer follows where the registry keeps unsent messages, as it does
// through the instance's notifications in Zotero (`attachUnsentNoticeProjection`).
(localRuns as unknown as { messages: { unsent: { changed: (kept: unknown) => void } } }).messages.unsent.changed =
    (kept) => followUnsentMessages(JSON.parse(JSON.stringify(kept)), tryGetWindowRuntime(true)?.id ?? LOCAL_WINDOW_ID);

export function installLocalRunSession(): RunSession {
    localRuns.attachWindow(LOCAL_WINDOW_ID, createWindowRunViewer(store));
    const port = localRuns.open(LOCAL_WINDOW_ID, null);
    const session = (localRuns as unknown as { sessions: Map<string, { session: RunSession }> }).sessions.get(port.sessionId)!.session;
    installRunSession(session, port, {
        // Projected on first use rather than here: the atoms it applies are
        // defined by modules that import this one.
        beforeFirstUse: () => projectRunSession(port),
    });
    return session;
}

installLocalRunSession();

// Each test starts with no message followed or kept: a message one test left
// on its way, kept, or waiting on the server's answer is not the next test's.
beforeEach(() => {
    const records = messageRecords(localRuns);
    for (const message of records.values()) (message.chat as { holders: Set<string> }).holders.delete(message.token);
    records.clear();
    (localRuns as unknown as { messages: { unsent: { clear(): void } } }).messages.unsent.clear();
});
