/**
 * The run session this renderer shows.
 *
 * Sessions run in the plugin realm (`Zotero.Beaver.agentRuns`), one per chat.
 * The window installs the shown session's port and projects its state onto
 * the window store. Switching chats views another session; the previous one
 * keeps running.
 */

import { resetWindowStore, store } from '../store';
import { resetThreadSelectorCaches } from '../atoms/threads';
import { citationPortAtom } from '../atoms/externalReferences';
import { accountGenerationAtom } from '../atoms/profile';
import { externalReferenceChecksAtom, externalReferenceGenerationAtom } from '@beaver/agent-core/citations/externalReferences';
import { isSidebarVisibleAtom } from '../atoms/ui';
import { getSessionPort, installSessionPort, tryGetSessionPort } from '../../src/services/agentRuns/runSession';
import type { SessionPort } from '../../src/services/agentRuns/sessionPort';
import { attachRunProjection, type RunProjection } from './runProjection';
import { sessionStateAtoms } from '../../src/services/agentRuns/sessionState';
import { createWindowRunViewer } from './windowRunHost';
import { showDiffPreviewsOfShownChat } from '../utils/diffPreviewCoordinator';
import type { WindowRuntime } from '../../src/runtime/instance';
import type { InstanceAgentRuns } from '../../src/services/agentRuns/registry';
import { shownSessionIdAtom } from '../atoms/runActivity';
import { parkComposer } from '../atoms/chatDrafts';
import { keepFollowedMessageBox } from '../atoms/unsentMessages';
import { messagesOnTheirWayAtom } from '../atoms/messagesOnTheirWay';

let projection: RunProjection | null = null;
/** Kept after the window starts closing, so a late navigation still sees a shutdown. */
let registry: InstanceAgentRuns | null = null;
/** Null once the window starts closing. */
let attached: WindowRuntime | null = null;
let openSeq = 0;

/** Show `port`'s chat: its state replaces the window's copies at once, and note previews follow it. */
function show(port: SessionPort): void {
    store.set(shownSessionIdAtom, port.sessionId);
    const left = installSessionPort(port);
    projection?.detach();
    const runtime = attached;
    projection = attachRunProjection(port, store, sessionStateAtoms(), () => runtime?.hostWindow);
    store.set(citationPortAtom, port);
    showDiffPreviewsOfShownChat(left);
}

/** A standalone table can import cited works without viewing a chat. */
export function attachTableCitations(runtime: WindowRuntime): void {
    const runs = Zotero.Beaver.agentRuns;
    if (!runs || runs.isShutDown()) return;
    const atoms = sessionStateAtoms().filter(([, atom]) =>
        atom === externalReferenceChecksAtom || atom === externalReferenceGenerationAtom);
    const attach = () => {
        const port = runs.acquire(runtime.id, null);
        const matches = attachRunProjection(port, store, atoms, () => runtime.hostWindow);
        store.set(citationPortAtom, port);
        return () => {
            matches.detach();
            runs.release(runtime.id, port.sessionId);
        };
    };
    let release = attach();
    const unsubscribe = store.sub(accountGenerationAtom, () => {
        if (runs.isShutDown()) return;
        release();
        release = attach();
    });
    Zotero.Beaver.runtime.addWindowCleanup(runtime, () => {
        unsubscribe();
        release();
    });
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
    // Activating a library window with its sidebar closed does not make
    // that sidebar the last Beaver surface used.
    const used = () => {
        if (runtime.kind === 'standalone' || store.get(isSidebarVisibleAtom)) runtime.lastChatUse = Date.now();
    };
    const unsubscribe = store.sub(isSidebarVisibleAtom, used);
    used();
    runtime.hostWindow?.addEventListener?.('activate', used);
    // Stop applying session state as soon as the window starts closing (the
    // registry drops the viewer itself). Keep returned message-box text for
    // its chat first.
    Zotero.Beaver.runtime.addWindowCleanup(runtime, () => {
        unsubscribe();
        runtime.hostWindow?.removeEventListener?.('activate', used);
        detachWindowRunSession();
    });
}

function detachWindowRunSession(): void {
    if (!attached) return;
    void parkComposer(store.get);
    keepFollowedMessageBox();
    projection?.detach();
    projection = null;
    attached = null;
}

/** Release the final chat only after React's unmount callbacks have run. */
export function disposeWindowRunSession(): void {
    if (!registry) return;
    // A failure during initialization can precede cleanup registration.
    detachWindowRunSession();
    registry = null;
    installSessionPort(null);
    resetThreadSelectorCaches();
    resetWindowStore();
}

/**
 * Whether `port` is an idle, empty new chat that "new chat" can reuse. A chat
 * with a message from this window still on its way is not reusable.
 */
function isIdleNewChat(port: SessionPort): boolean {
    return !port.get('currentThreadId') && !port.isBusy() && (port.get('threadRuns') as unknown[]).length === 0
        && !store.get(messagesOnTheirWayAtom).has(port.sessionId);
}

/**
 * Show the session of `threadId` (null: a new chat), creating it if needed;
 * the previous chat's session keeps running. Returns the shown port, or null
 * after instance shutdown or renderer disposal. The caller must then change nothing.
 */
export function showChatSession(threadId: string | null): SessionPort | null {
    const current = tryGetSessionPort();
    if (!current || registry?.isShutDown()) return null;
    // A window that started closing keeps the chat it shows.
    if (!registry || !attached) return current;
    if (threadId === null) {
        // Account changes revoke even an idle chat's port.
        if (isIdleNewChat(current) && registry.commandPort(attached.id, current.sessionId)) return current;
    } else if (current.get('currentThreadId') === threadId) return current;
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

/** Hold the session of `threadId` unshown, so a load shows it only if it succeeds. */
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
 * Keep the session this window shows in the registry until `release`, even
 * if the window shows another chat meanwhile: for a click that starts several
 * operations one after another, since an idle session nothing holds ends
 * between two of them. The operations still go through `port`, the window's
 * own. A chat the server has not named yet is not held; its first run keeps it.
 */
export function holdShownSession(): { port: SessionPort; release(): void } {
    const port = getSessionPort();
    const runs = registry;
    const runtime = attached;
    const threadId = port.get('currentThreadId') as string | null;
    if (!runs || !runtime || runs.isShutDown() || !threadId) return { port, release: () => {} };
    const token = `${runtime.id}:hold:${++openSeq}`;
    const held = runs.acquire(token, threadId);
    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        runs.release(token, held.sessionId);
    };
    if (held.sessionId !== port.sessionId) release();
    return { port, release };
}

/**
 * Apply the session's state to the window now, streamed text included. For
 * reads that must see everything that has arrived, not only what has been
 * rendered.
 */
export function flushRunProjection(): void {
    projection?.flush();
}
