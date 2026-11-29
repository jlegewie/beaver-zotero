/**
 * The run session this renderer shows.
 *
 * Sessions run in the plugin realm (`Zotero.Beaver.agentRuns`), one per
 * chat. A window views the session of the chat it shows: it installs that
 * session's port for its code and projects the session's chat state onto
 * its store. Opening another chat views another session; the one left
 * behind goes on with whatever it was doing.
 */

import { store } from '../store';
import { getSessionPort, installSessionPort } from '../../src/services/agentRuns/runSession';
import type { SessionPort } from '../../src/services/agentRuns/sessionPort';
import { attachRunProjection, type RunProjection } from './runProjection';
import { sessionStateAtoms } from '../../src/services/agentRuns/sessionState';
import { createWindowRunViewer } from './windowRunHost';
import { showDiffPreviewsOfShownChat } from '../utils/diffPreviewCoordinator';
import type { WindowRuntime } from '../../src/runtime/instance';
import type { InstanceAgentRuns } from '../../src/services/agentRuns/registry';
import { shownSessionIdAtom } from '../atoms/runActivity';
import { keepFollowedMessageBox } from '../atoms/unsentMessages';
import { messagesOnTheirWayAtom } from '../atoms/messagesOnTheirWay';

let projection: RunProjection | null = null;
/** The registry the window attached to. Kept once the window starts closing, so a late navigation still sees it shut down. */
let registry: InstanceAgentRuns | null = null;
/** The window's runtime, until the window starts closing. */
let attached: WindowRuntime | null = null;
let openSeq = 0;

/**
 * Show `port`'s chat in this window: its state replaces the window's copies at
 * once, and the note previews follow it.
 */
function show(port: SessionPort): void {
    store.set(shownSessionIdAtom, port.sessionId);
    const left = installSessionPort(port);
    projection?.detach();
    const runtime = attached;
    projection = attachRunProjection(port, store, sessionStateAtoms(), () => runtime?.hostWindow);
    showDiffPreviewsOfShownChat(left);
}

/**
 * Attach this window to the instance's run sessions, showing a new chat.
 * Called once the window's runtime is ready, before any surface mounts.
 */
export function attachWindowRunSession(runtime: WindowRuntime): void {
    const runs = Zotero.Beaver?.agentRuns;
    if (!runs) throw new Error('Agent runs are not available');
    runs.attachWindow(runtime.id, createWindowRunViewer(store));
    registry = runs;
    attached = runtime;
    show(runs.open(runtime.id, null));
    // Stop applying session state as soon as the window starts closing; the
    // registry stops counting the window as a viewer itself. Text that went
    // back into the message box is kept for its chat first.
    Zotero.Beaver.runtime.addWindowCleanup(runtime, () => {
        keepFollowedMessageBox();
        projection?.detach();
        projection = null;
        attached = null;
    });
}

/**
 * Whether `port` is an empty new chat with nothing going, which a new chat can
 * reuse: not one a message of this window is still on its way in.
 */
function isIdleNewChat(port: SessionPort): boolean {
    return !port.get('currentThreadId') && !port.isBusy() && (port.get('threadRuns') as unknown[]).length === 0
        && !store.get(messagesOnTheirWayAtom).has(port.sessionId);
}

/**
 * Show the session of `threadId` in this window (a new chat for null),
 * creating it when there is none. The chat shown before keeps its session,
 * and its run goes on. Returns the port of the session now shown, or null
 * once the instance shuts down: then no session opens, the window keeps the
 * one it shows until it closes, and the caller changes nothing.
 */
export function showChatSession(threadId: string | null): SessionPort | null {
    const current = getSessionPort();
    if (registry?.isShutDown()) return null;
    // A window that started closing keeps the chat it shows.
    if (!registry || !attached) return current;
    if (threadId === null ? isIdleNewChat(current) : current.get('currentThreadId') === threadId) return current;
    const port = registry.open(attached.id, threadId);
    show(port);
    return port;
}

/** A chat session held for a load that may still be abandoned. */
export interface PendingChatSession {
    readonly port: SessionPort;
    /** Show the session in this window. */
    show(): void;
    /** Abandon the load: release the session unless this window shows it. */
    cancel(): void;
}

/**
 * Hold the session of `threadId` without showing it yet, so a load can
 * prepare it and show it only if it succeeds.
 */
export function prepareChatSession(threadId: string): PendingChatSession {
    const current = getSessionPort();
    const runs = registry;
    const runtime = attached;
    if (!runs || !runtime || runs.isShutDown() || current.get('currentThreadId') === threadId) {
        return { port: current, show: () => {}, cancel: () => {} };
    }
    const token = `${runtime.id}:load:${++openSeq}`;
    const port = runs.acquire(token, threadId);
    let settled = false;
    const release = () => {
        if (settled) return;
        settled = true;
        runs.release(token, port.sessionId);
    };
    return {
        port,
        show: () => {
            if (settled || attached !== runtime) return release();
            show(runs.view(runtime.id, port.sessionId));
            release();
        },
        cancel: release,
    };
}

/**
 * Apply the session's state to the window now, streamed text included. For
 * reads that must see everything that has arrived, not only what has been
 * rendered.
 */
export function flushRunProjection(): void {
    projection?.flush();
}
