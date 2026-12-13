/**
 * The status popup's card for another chat with a run going: the same card
 * the chat this window shows gets (what the run is doing, or the decision it
 * waits on, answered right there), read from that chat's session.
 */
import { useEffect, useMemo } from 'react';
import { createStore } from 'jotai';
import { logger } from '@beaver/agent-core/platform/logger';
import { sessionStateAtoms } from '../../../src/services/agentRuns/sessionState';
import type { SessionPort } from '../../../src/services/agentRuns/sessionPort';
import { attachRunProjection } from '../../runtime/runProjection';
import { tryGetWindowRuntime } from '../../runtime/windowRuntime';
import { useLiveRunCard, type ChatCardSource } from './useLiveRunCard';
import type { BackgroundCard, RunStatusPopupCard } from './runStatusPopupModel';

/** Read while a chat's session cannot be reached: no run, so no live card. */
const UNREACHABLE: ChatCardSource = { store: createStore(), port: () => null, stop: () => {} };

/**
 * The run state of session `sessionId`, which this window does not show:
 * its port, and a store the session's state is projected onto while the card
 * is drawn. The port does not hold the session, so the session ends with its
 * work as if no card drew it.
 */
function useOtherChatSource(sessionId: string, threadId: string): ChatCardSource {
    const reached = useMemo(() => {
        const runtime = tryGetWindowRuntime();
        const port: SessionPort | null = runtime ? Zotero.Beaver?.agentRuns?.commandPort(runtime.id, sessionId) ?? null : null;
        if (!port) return null;
        // Filled at once, so the card's first paint already shows the chat's
        // state; the projection keeps it equal from then on.
        const view = createStore();
        for (const [name, atom] of sessionStateAtoms()) view.set(atom, port.get(name));
        return { port, store: view };
    }, [sessionId]);

    useEffect(() => {
        if (!reached) return;
        const projection = attachRunProjection(reached.port, reached.store, sessionStateAtoms(), () => tryGetWindowRuntime()?.hostWindow);
        return () => projection.detach();
    }, [reached]);

    return useMemo(() => (reached ? {
        store: reached.store,
        port: () => reached.port,
        // A window stops a chat it does not show through the instance.
        stop: (runId: string) => {
            logger(`RunStatusPopup: Stopping chat ${threadId}`);
            void Zotero.Beaver?.agentRuns?.stopChat(threadId, runId).catch((error: unknown) => {
                logger(`RunStatusPopup: stopping chat ${threadId} failed: ${error}`, 1);
            });
        },
    } : UNREACHABLE), [reached, threadId]);
}

/**
 * The card of another chat whose session has a run going: the live card,
 * opened and closed as `summary` is; `summary` itself while the run is not
 * live (it ended, or parked on its cards) or the session cannot be reached.
 */
export function useOtherChatCard(sessionId: string, threadId: string, summary: BackgroundCard): RunStatusPopupCard {
    const source = useOtherChatSource(sessionId, threadId);
    const live = useLiveRunCard(source, { onOpen: summary.onOpen, onDismiss: summary.onDismiss });
    return live?.card ?? summary;
}
