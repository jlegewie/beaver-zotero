/**
 * This window's projection of the registry's run activity
 * (`src/services/agentRuns/runActivity.ts`, filled by
 * `react/runtime/runActivityProjection.ts`), and what chat lists, row marks,
 * the chat-history button and the composer's limit notice derive from it.
 */

import { atom, useAtomValue } from 'jotai';
import type { RunActivity, UnseenChats, UnseenOutcome } from '../../src/services/agentRuns/runActivity';
import { awaitingInputLabel, type AwaitingInput } from '../../src/services/threads/awaitingInput';

export const runActivityAtom = atom<readonly RunActivity[]>([]);

/** The instance's `atCapacity`. */
export const runAtCapacityAtom = atom(false);

export const unseenChatsAtom = atom<UnseenChats>({});

/** The run session of the chat this window shows. */
export const shownSessionIdAtom = atom<string | null>(null);

export const runActivityByThreadAtom = atom((get) => {
    const byThread = new Map<string, RunActivity>();
    for (const entry of get(runActivityAtom)) if (entry.threadId) byThread.set(entry.threadId, entry);
    return byThread;
});

/**
 * Non-null when a message sent in the shown chat would be refused: the limit
 * is reached and this chat is not working. `working` is the number of working
 * chats.
 */
export const sendAtCapacityAtom = atom((get): { working: number } | null => {
    if (!get(runAtCapacityAtom)) return null;
    const shown = get(shownSessionIdAtom);
    const entries = get(runActivityAtom);
    if (entries.some((entry) => entry.sessionId === shown && entry.working)) return null;
    return { working: entries.filter((entry) => entry.working).length };
});

/** What a thread list row shows about a chat's run. */
export type ThreadRunStatus =
    | { kind: 'running' }
    | { kind: 'awaiting'; awaiting: AwaitingInput };

/** A thread row's run status: from its live session if any, else from the backend's `awaiting_input`. */
export function threadRunStatus(activity: RunActivity | undefined, awaitingInput?: AwaitingInput | null): ThreadRunStatus | null {
    if (activity) return activity.awaiting ? { kind: 'awaiting', awaiting: activity.awaiting } : { kind: 'running' };
    return awaitingInput ? { kind: 'awaiting', awaiting: awaitingInput } : null;
}

/** The status for a row's accessible label, or '' when there is none. */
export function threadRunStatusLabel(status: ThreadRunStatus | null): string {
    if (!status) return '';
    return status.kind === 'running' ? 'responding' : awaitingInputLabel(status.awaiting).toLowerCase();
}

/** The row label for an unseen chat's outcome. */
export function unseenLabel(outcome: UnseenOutcome): string {
    switch (outcome) {
        case 'failed':
            return "Couldn't finish";
        case 'interrupted':
            return 'Stopped before it finished';
        default:
            return 'New response';
    }
}

/** What a chat row shows of its run, in every chat list. */
export interface ThreadRowMarks {
    status: ThreadRunStatus | null;
    unseen: UnseenOutcome | undefined;
    /** Status and outcome as accessible-label words ("responding", "new response"). */
    words: string[];
}

export function threadRowMarks(activity: RunActivity | undefined, unseen: UnseenOutcome | undefined, awaitingInput?: AwaitingInput | null): ThreadRowMarks {
    const status = threadRunStatus(activity, awaitingInput);
    const words = [threadRunStatusLabel(status), unseen ? unseenLabel(unseen).toLowerCase() : ''].filter(Boolean);
    return { status, unseen, words };
}

/** `threadRowMarks`, subscribed to the activity and unseen atoms. */
export function useThreadRowMarks(thread: { id: string; awaitingInput?: AwaitingInput | null }): ThreadRowMarks {
    const activity = useAtomValue(runActivityByThreadAtom).get(thread.id);
    const unseen = useAtomValue(unseenChatsAtom)[thread.id];
    return threadRowMarks(activity, unseen, thread.awaitingInput);
}

interface AttentionThread {
    id: string;
    updatedAt: string;
    awaitingInput?: AwaitingInput | null;
}

/** The chats that need the user or are responding, as every chat surface shows them. */
export interface ChatAttention<T> {
    /** Live cards (newest start first), then parked runs (newest update first). */
    needsInput: T[];
    /** Includes chats waiting on a fill; newest start first. */
    responding: T[];
    /**
     * Per-group counts excluding the shown chat. A running chat without a row
     * yet (no thread id) still counts.
     */
    counts: { needsInput: number; responding: number };
}

/**
 * Group chats into "needs input" and "responding" from the instance's
 * activity plus parked runs (`awaitingInput`). Chats with `listed` false
 * (e.g. another Zotero profile's) are neither listed nor counted; the shown
 * chat is listed but not counted.
 */
export function deriveChatAttention<T extends AttentionThread>({ activity, entities, listed, shown }: {
    activity: readonly RunActivity[];
    entities: ReadonlyMap<string, T>;
    listed: (thread: T) => boolean;
    shown: { threadId: string | null; sessionId: string | null };
}): ChatAttention<T> {
    const live: T[] = [];
    const parked: T[] = [];
    const responding: T[] = [];
    const counts = { needsInput: 0, responding: 0 };
    const going = new Set<string>();
    for (const entry of [...activity].sort((a, b) => b.startedAt - a.startedAt)) {
        if (entry.threadId) going.add(entry.threadId);
        const thread = entry.threadId ? entities.get(entry.threadId) : undefined;
        if (thread && !listed(thread)) continue;
        const isShown = entry.sessionId === shown.sessionId || (!!entry.threadId && entry.threadId === shown.threadId);
        if (entry.awaiting) {
            if (thread) live.push(thread);
            if (!isShown) counts.needsInput++;
        } else {
            if (thread) responding.push(thread);
            if (!isShown) counts.responding++;
        }
    }
    for (const thread of entities.values()) {
        if (!thread.awaitingInput || going.has(thread.id) || !listed(thread)) continue;
        parked.push(thread);
        if (thread.id !== shown.threadId) counts.needsInput++;
    }
    parked.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { needsInput: [...live, ...parked], responding, counts };
}

/** Remove the attention groups' chats from the pinned and date groups, so each chat is listed once. */
export function withoutAttentionChats<T extends { id: string }, G extends { threads: T[] }>(
    attention: { needsInput: readonly T[]; responding: readonly T[] },
    pinned: readonly T[],
    groups: readonly G[],
): { pinned: T[]; groups: G[] } {
    const ids = new Set([...attention.needsInput, ...attention.responding].map((thread) => thread.id));
    if (ids.size === 0) return { pinned: [...pinned], groups: [...groups] };
    return {
        pinned: pinned.filter((thread) => !ids.has(thread.id)),
        groups: groups
            .map((group) => ({ ...group, threads: group.threads.filter((thread) => !ids.has(thread.id)) }))
            .filter((group) => group.threads.length > 0),
    };
}

/** The tooltip line of the chat-history button: "2 responding · 1 needs your input"; '' when nothing is. */
export function chatAttentionSummary(counts: { needsInput: number; responding: number }): string {
    const parts: string[] = [];
    if (counts.responding > 0) parts.push(`${counts.responding} responding`);
    if (counts.needsInput > 0) parts.push(`${counts.needsInput} ${counts.needsInput === 1 ? 'needs' : 'need'} your input`);
    return parts.join(' · ');
}
