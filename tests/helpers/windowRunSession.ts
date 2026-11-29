/**
 * A chat window on a session of its own registry, for tests that drive the
 * engine on one store.
 *
 * `openChatSession` creates a registry (`InstanceAgentRuns`), which creates a
 * new chat's session as in Zotero, and attaches a window to it whose viewer
 * writes to the session's own store: the test reads what the engine and the
 * window wrote where they wrote it. The window's port is installed for the
 * window code of this realm.
 */
import { vi } from 'vitest';
import { agentService as rendererAgentService, type AgentService } from '@beaver/agent-core/transport/agentService';
import { InstanceAgentRuns } from '../../src/services/agentRuns/registry';
import { installSessionPort, type RunSession } from '../../src/services/agentRuns/runSession';
import { UnrecordedResults, unrecordedResults } from '../../src/services/agentRuns/unrecordedResults';
import { createWindowRunViewer } from '../../react/runtime/windowRunHost';
import { sessionIn } from './runSession';

/** The window the registry knows the test's window as. */
const TEST_WINDOW_ID = 'test-window';

/**
 * `agentService` as a session's transport. A test's stand-in may lack the
 * live fill waits a session subscribes to.
 */
export function asTransport(agentService: AgentService): AgentService {
    const transport = agentService as AgentService & { onJobWait?: unknown };
    transport.onJobWait ??= () => () => {};
    return agentService;
}

/** A transport that is never connected: for tests whose runs go nowhere. */
export function idleTransport(): AgentService {
    return { close: vi.fn(), isConnected: () => false } as unknown as AgentService;
}

/**
 * Open a new chat in a window of a registry of its own, on `agentService`
 * (the renderer's by default), and show it to this realm's window code.
 */
export function openChatSession(options: { agentService?: AgentService } = {}): RunSession {
    const agentService = options.agentService ?? rendererAgentService;
    let unseen = '';
    const runs = new InstanceAgentRuns({
        unseenStorage: { read: () => unseen, write: (value) => { unseen = value; } },
        transport: () => asTransport(agentService),
    });
    // The registry stands for the instance's, whose kept write results engine
    // code also reaches through `Zotero.Beaver.agentRuns` (`unrecordedResults`).
    (runs as { unrecorded: UnrecordedResults }).unrecorded = unrecordedResults();
    // Held while the window attaches: its viewer writes to the session's store.
    const holder = 'test-setup';
    const { sessionId } = runs.acquire(holder, null);
    const session = sessionIn(runs, sessionId)!;
    runs.attachWindow(TEST_WINDOW_ID, createWindowRunViewer(session.store));
    installSessionPort(runs.view(TEST_WINDOW_ID, sessionId));
    runs.release(holder, sessionId);
    return session;
}
