/**
 * The instance's chats with a run going, and its chats whose response ended
 * while no window showed them, as this window shows them: in the "Needs your
 * input" and "Responding" groups of every chat list, as row marks, on the
 * chat-history button, and as the composer's notice when the limit on chats
 * working at once is reached. Projected from `addon.agentRuns`
 * (`react/runtime/runActivityProjection.ts`).
 */

import { atom, useAtomValue } from 'jotai';
import type { RunActivity, UnseenChats, UnseenOutcome } from '../../src/services/agentRuns/runActivity';
import { awaitingInputLabel, type AwaitingInput } from '../../src/services/threads/awaitingInput';

export const runActivityAtom = atom<readonly RunActivity[]>([]);

/** Whether as many chats work as the limit allows (the instance's own rule). */
export const runAtCapacityAtom = atom(false);

/** The chats whose response ended while no window showed them, by thread id. */
export const unseenChatsAtom = atom<UnseenChats>({});

/** The run session of the chat this window shows. */
export const shownSessionIdAtom = atom<string | null>(null);

/** The activity of each chat with a run going, by thread id. */
export const runActivityByThreadAtom = atom((get) => {
    const byThread = new Map<string, RunActivity>();
    for (const entry of get(runActivityAtom)) if (entry.threadId) byThread.set(entry.threadId, entry);
    return byThread;
});

/**
 * Why a message sent in the shown chat would be refused now: the limit is
 * reached and this chat is not one of the working ones. Null when it would
 * not be. `working` is how many chats work.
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

/**
 * The run status of a chat in a thread list: its live session's while it has
 * one, else what the backend reports of a parked run (`awaiting_input`).
 */
export function threadRunStatus(activity: RunActivity | undefined, awaitingInput?: AwaitingInput | null): ThreadRunStatus | null {
    if (activity) return activity.awaiting ? { kind: 'awaiting', awaiting: activity.awaiting } : { kind: 'running' };
    return awaitingInput ? { kind: 'awaiting', awaiting: awaitingInput } : null;
}

/** The status for a row's accessible label, or '' when there is none. */
export function threadRunStatusLabel(status: ThreadRunStatus | null): string {
    if (!status) return '';
    return status.kind === 'running' ? 'responding' : awaitingInputLabel(status.awaiting).toLowerCase();
}

/** How an unseen chat's response ended, as its row says it. */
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
    /** How its response ended, while no window has shown it since. */
    unseen: UnseenOutcome | undefined;
    /** Both, as the row's accessible label says them ("responding", "new response"). */
    words: string[];
}

/** The run marks of a chat row. */
export function threadRowMarks(activity: RunActivity | undefined, unseen: UnseenOutcome | undefined, awaitingInput?: AwaitingInput | null): ThreadRowMarks {
    const status = threadRunStatus(activity, awaitingInput);
    const words = [threadRunStatusLabel(status), unseen ? unseenLabel(unseen).toLowerCase() : ''].filter(Boolean);
    return { status, unseen, words };
}

/** `threadRowMarks` of a row, following the activity and the unseen chats. */
export function useThreadRowMarks(thread: { id: string; awaitingInput?: AwaitingInput | null }): ThreadRowMarks {
    const activity = useAtomValue(runActivityByThreadAtom).get(thread.id);
    const unseen = useAtomValue(unseenChatsAtom)[thread.id];
    return threadRowMarks(activity, unseen, thread.awaitingInput);
}

/** A chat as the groups need it. */
interface AttentionThread {
    id: string;
    updatedAt: string;
    awaitingInput?: AwaitingInput | null;
}

/** The chats that need the user or are responding, as every chat surface shows them. */
export interface ChatAttention<T> {
    /** Waiting for the user: live cards first (most recently started first), then parked runs (most recently updated first). */
    needsInput: T[];
    /** Responding, a chat waiting on a fill included; most recently started first. */
    responding: T[];
    /**
     * How many chats other than the shown one are in each group. A chat with
     * a run going that no list knows yet (a new chat the server has not named)
     * counts, though it has no row.
     */
    counts: { needsInput: number; responding: number };
}

/**
 * Which chats need the user and which are responding: the chats with a run
 * going, by the instance's activity, and the chats whose parked run waits on
 * cards (`awaitingInput`). Chats the list hides (`listed` false, another
 * Zotero profile's) are neither listed nor counted. The chat this window
 * shows is listed but not counted.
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

/**
 * The pinned chats and date groups of a list without the chats the two
 * attention groups list, so each chat is listed once.
 */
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
