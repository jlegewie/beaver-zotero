/**
 * The closed-sidebar status popup's stack, subscribed to this window's
 * atoms: the shown chat's card (`useRunStatusPopupCard`) among the other
 * chats' cards (`deriveStackEntries`), newest first.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { isSidebarVisibleAtom } from '../../atoms/ui';
import { runActivityAtom, shownSessionIdAtom, unseenChatsAtom } from '../../atoms/runActivity';
import { threadEntitiesAtom } from '../../atoms/threadList';
import { runStatusPopupEnabledAtom, runStatusPopupPreviewAtom, type RunStatusPopupPreview, type RunStatusPopupPreviewStackItem } from '../../atoms/runStatusPopup';
import {
    dismissRunStatusStackCardAtom,
    noteOpened,
    noteWait,
    updateParkedWaits,
    runStatusStackCarriedAtom,
    runStatusStackDismissedAtom,
    runStatusStackMemoryAtom,
} from '../../atoms/runStatusStack';
import { windowCommands } from '../../runtime/windowCommands';
import { threadPresenceAtom } from '../../runtime/threadProjection';
import { logger } from '@beaver/agent-core/platform/logger';
import { parseAwaitingInput } from '../../../src/services/threads/awaitingInput';
import { openShownChat, previewCard, useRunStatusPopupCard } from './useRunStatusPopupCard';
import {
    backgroundCard,
    deriveStackEntries,
    groupOfCard,
    groupOfState,
    orderStack,
    shownParkedWait,
    waitSignature,
    type StackCard,
} from './runStatusStack';
import type { RunStatusPopupCard } from './runStatusPopupModel';

/** Opens another chat in this window's sidebar, as a notification click does. */
function openChatInSidebar(threadId: string): void {
    void windowCommands['show-chat']({ threadId }).catch((error: unknown) => {
        logger(`RunStatusPopup: opening chat ${threadId} failed: ${error}`, 1);
    });
}

/** The other chats' cards, newest first; none while the popup is turned off. */
function useBackgroundCards(enabled: boolean): StackCard[] {
    const activity = useAtomValue(runActivityAtom);
    const memory = useAtomValue(runStatusStackMemoryAtom);
    const entities = useAtomValue(threadEntitiesAtom);
    const shownSessionId = useAtomValue(shownSessionIdAtom);
    const shownThreadId = useAtomValue(currentThreadIdAtom);
    const dismissed = useAtomValue(runStatusStackDismissedAtom);
    const carried = useAtomValue(runStatusStackCarriedAtom);
    const unseen = useAtomValue(unseenChatsAtom);
    const dismiss = useSetAtom(dismissRunStatusStackCardAtom);
    const deleted = useAtomValue(threadPresenceAtom).deleted;
    const setMemory = useSetAtom(runStatusStackMemoryAtom);

    useEffect(() => {
        if (!enabled) return;
        setMemory(current => updateParkedWaits(current, activity, threadId => {
            const row = entities.get(threadId);
            // An answered wait followed by another of the same kind is new too.
            return row ? parseAwaitingInput(row.awaitingInput) ?? {} : undefined;
        }));
    }, [enabled, activity, entities, setMemory]);

    return useMemo(() => {
        if (!enabled) return [];
        const entries = deriveStackEntries({
            activity,
            memory,
            shown: { sessionId: shownSessionId, threadId: shownThreadId },
            unseen,
            carried,
            dismissed,
            // A listed chat that no longer waits was answered (here, in
            // another window or on another device).
            parkedThreadWaits: (threadId) => {
                const thread = entities.get(threadId);
                return !thread || !!thread.awaitingInput;
            },
        });
        // A chat deleted here or on another device has nothing left to open.
        return entries.filter((entry) => !deleted.includes(entry.threadId)).map((entry) => ({
            id: `chat:${entry.sessionId}`,
            key: entry.key,
            group: groupOfState(entry.state),
            shown: false,
            card: backgroundCard(entry, entities.get(entry.threadId)?.name, {
                onOpen: () => openChatInSidebar(entry.threadId),
                onDismiss: () => dismiss(entry.signature),
            }),
            ...(entry.live ? { live: { sessionId: entry.sessionId, threadId: entry.threadId } } : {}),
        }));
    }, [enabled, activity, memory, entities, shownSessionId, shownThreadId, unseen, carried, dismissed, dismiss, deleted]);
}

/**
 * The preview's cards behind its front card: `stack` (other chats' summaries,
 * or any preview card), or `stackDepth` chats responding.
 */
function previewStack(preview: RunStatusPopupPreview, clear: () => void): StackCard[] {
    const items: RunStatusPopupPreviewStackItem[] = preview.stack
        ?? Array.from({ length: Math.max(0, Math.min(preview.stackDepth ?? 0, 6)) }, () => ({ state: 'responding' }));
    return items.map((item, index) => {
        const place = { id: `preview:${index}`, key: items.length - index, shown: false };
        if ('card' in item) {
            // Opening it clears the preview, as the summaries' do, rather
            // than opening the chat the sidebar shows.
            const card = {
                ...previewCard(
                    { threadName: `Preview chat ${index + 1}`, ...item.card },
                    { clear, mode: 'ask', setMode: () => {} },
                ),
                onOpen: clear,
            };
            return { ...place, group: groupOfCard(card), card };
        }
        const card = backgroundCard(
            { sessionId: `preview-${index}`, state: item.state, awaiting: item.state === 'needs-input' ? item.awaiting ?? { ask_user_question: 1 } : null },
            item.threadName ?? `Preview chat ${index + 1}`,
            { onOpen: clear, onDismiss: clear },
        );
        return { ...place, group: groupOfState(item.state), card: item.label ? { ...card, label: item.label } : card };
    });
}

/**
 * Follows the chat this window shows, for the other chats' cards:
 * - its response ending with the sidebar closed is reported by its own card
 *   only (a window showed it, so it gets no "not seen" mark): it is carried,
 *   so its end stays in the stack once another chat is shown;
 * - the sidebar closing on it means the user opened it: its end is no longer
 *   news, and its card comes to the front.
 */
function useShownChatTracking(shownCard: RunStatusPopupCard | null): RunStatusPopupCard | null {
    const threadId = useAtomValue(currentThreadIdAtom);
    const shownSessionId = useAtomValue(shownSessionIdAtom);
    const isSidebarVisible = useAtomValue(isSidebarVisibleAtom);
    const setCarried = useSetAtom(runStatusStackCarriedAtom);
    const setMemory = useSetAtom(runStatusStackMemoryAtom);
    const ended = shownCard?.kind === 'completed';

    useEffect(() => {
        if (!ended || isSidebarVisible || !threadId) return;
        setCarried((current) => (current.has(threadId) ? current : new Set(current).add(threadId)));
    }, [ended, isSidebarVisible, threadId, setCarried]);

    const forgetCompletion = useCallback((threadId: string) => {
        setCarried((current) => {
            if (!current.has(threadId)) return current;
            const next = new Set(current);
            next.delete(threadId);
            return next;
        });
    }, [setCarried]);

    const wasVisible = useRef(isSidebarVisible);
    useEffect(() => {
        const closed = wasVisible.current && !isSidebarVisible;
        wasVisible.current = isSidebarVisible;
        if (!closed || !threadId) return;
        forgetCompletion(threadId);
        setMemory((current) => noteOpened(current, threadId, shownSessionId ? [shownSessionId] : []));
    }, [isSidebarVisible, threadId, shownSessionId, forgetCompletion, setMemory]);

    return useMemo(() => !ended || !threadId ? shownCard : ({
        ...shownCard,
        onDismiss: () => {
            forgetCompletion(threadId);
            shownCard.onDismiss();
        },
    }), [ended, threadId, shownCard, forgetCompletion]);
}

/**
 * The card of the chat the sidebar shows while it waits on the cards its run
 * parked on: no live run to draw a rich card from, so it says what the chat
 * waits on and opens the sidebar. It stays until the chat is answered or
 * stopped (its listed thread stops waiting), or until it is closed here.
 * A wait this window has not seen begin (an older parked chat opened from
 * the lists) is taken in once shown, so it also stays when the chat is left.
 */
function useShownParkedCard(enabled: boolean): StackCard | null {
    const threadId = useAtomValue(currentThreadIdAtom);
    const activity = useAtomValue(runActivityAtom);
    const memory = useAtomValue(runStatusStackMemoryAtom);
    const setMemory = useSetAtom(runStatusStackMemoryAtom);
    const entities = useAtomValue(threadEntitiesAtom);
    const dismissed = useAtomValue(runStatusStackDismissedAtom);
    const dismiss = useSetAtom(dismissRunStatusStackCardAtom);
    const listed = threadId ? entities.get(threadId) : undefined;
    const listedAwaiting = useMemo(() => (listed ? parseAwaitingInput(listed.awaitingInput) : null), [listed]);
    const parked = enabled ? shownParkedWait({ threadId, activity, memory }) : null;
    const live = !!threadId && activity.some((entry) => entry.threadId === threadId);

    useEffect(() => {
        if (!enabled || !threadId || live || parked || !listedAwaiting) return;
        setMemory((current) => noteWait(current, `thread:${threadId}`, { threadId, awaiting: listedAwaiting, since: Date.now(), revision: 0, listed: true }));
    }, [enabled, threadId, live, parked, listedAwaiting, setMemory]);

    return useMemo(() => {
        // A listed chat that no longer waits was answered or stopped.
        if (!parked || !threadId || (listed && !listedAwaiting)) return null;
        const signature = waitSignature(parked.id, parked.wait);
        if (dismissed.has(signature)) return null;
        const card = backgroundCard(
            { sessionId: parked.id, state: 'needs-input', awaiting: listedAwaiting ?? parked.wait.awaiting },
            listed?.name,
            { onOpen: openShownChat, onDismiss: () => dismiss(signature) },
        );
        return { id: 'shown', card, key: parked.key, group: 'needs-input', shown: true };
    }, [parked, threadId, listed, listedAwaiting, dismissed, dismiss]);
}

function shownStackCard(card: RunStatusPopupCard, key: number): StackCard {
    return { id: 'shown', card, key, group: groupOfCard(card), shown: true };
}

/** Every card the popup stacks, newest first; empty when it has nothing to say. */
export function useRunStatusStack(): StackCard[] {
    const shownCard = useShownChatTracking(useRunStatusPopupCard());
    const preview = useAtomValue(runStatusPopupPreviewAtom);
    const setPreview = useSetAtom(runStatusPopupPreviewAtom);
    const enabled = useAtomValue(runStatusPopupEnabledAtom);
    const memory = useAtomValue(runStatusStackMemoryAtom);
    const shownSessionId = useAtomValue(shownSessionIdAtom);
    const background = useBackgroundCards(enabled && !preview);
    const parkedCard = useShownParkedCard(enabled && !preview && !shownCard);

    return useMemo(() => {
        if (preview) {
            const behind = previewStack(preview, () => setPreview(null));
            return shownCard ? [shownStackCard(shownCard, Number.MAX_SAFE_INTEGER), ...behind] : behind;
        }
        // A shown card without a time of its own (its session left before
        // this window saw it work) goes behind the others.
        const shown = shownCard
            ? shownStackCard(shownCard, (shownSessionId && memory.keys[shownSessionId]) || 0)
            : parkedCard;
        return orderStack(shown, background);
    }, [preview, shownCard, parkedCard, setPreview, shownSessionId, memory, background]);
}
