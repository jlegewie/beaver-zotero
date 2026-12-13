/**
 * This window's projection of the registry's run activity
 * (`src/services/agentRuns/runActivity.ts`, filled by
 * `react/runtime/runActivityProjection.ts`), and what chat lists, row marks,
 * the chat-history button and the composer's limit notice derive from it.
 */

import { atom, useAtomValue } from 'jotai';
import type { HistoryUpdates, ScanReadWithoutOcr, RunActivity, UnseenChats, UnseenOutcome } from '../../src/services/agentRuns/runActivity';
import { awaitingInputLabel, type AwaitingInput } from '../../src/services/threads/awaitingInput';
import { sortThreadsByUpdatedAt } from '../../src/services/threads/threadRepository';

export const runActivityAtom = atom<readonly RunActivity[]>([]);

/** The instance's `atCapacity`. */
export const runAtCapacityAtom = atom(false);

export const scanReadsWithoutOcrAtom = atom<readonly ScanReadWithoutOcr[]>([]);

export const historyUpdatesAtom = atom<HistoryUpdates>({});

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
    /** The row mark's words for the accessible label ("responding", or else "new response"), as `ThreadRowMark` shows one. */
    words: string[];
    /** The row shows the attention dot: the chat waits for the user, or has a new response they have not seen. */
    attention: boolean;
}

export function threadRowMarks(activity: RunActivity | undefined, unseen: UnseenOutcome | undefined, awaitingInput?: AwaitingInput | null): ThreadRowMarks {
    const status = threadRunStatus(activity, awaitingInput);
    const word = status ? threadRunStatusLabel(status) : unseen ? unseenLabel(unseen).toLowerCase() : '';
    const words = word ? [word] : [];
    const attention = status ? status.kind === 'awaiting' : unseen === 'finished';
    return { status, unseen, words, attention };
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

/** The chats that need the user or are responding, as every chat surface counts and finds them. */
export interface ChatAttention<T> {
    /** Live cards (newest start first), then parked runs (newest update first). */
    needsInput: T[];
    /** Includes chats waiting on a fill; newest start first. */
    responding: T[];
    /**
     * Per-group counts excluding the shown chat. A running chat without a row
     * yet (no thread id) still counts. `newResponses` counts the chats marked
     * with a new response no window showed (`unseen` 'finished'), as the rows'
     * attention dot does: neither going nor waiting on the user.
     */
    counts: ChatAttentionCounts;
    /** Chats contributing to the header dot, excluding the displayed chat. */
    attentionIds: string[];
}

export interface ChatAttentionCounts {
    needsInput: number;
    responding: number;
    newResponses: number;
}

/**
 * Group chats into "needs input" and "responding" from the instance's
 * activity plus parked runs (`awaitingInput`). Chats with `listed` false
 * (e.g. another Zotero profile's) are neither listed nor counted; the shown
 * chat is listed but not counted.
 */
export function deriveChatAttention<T extends AttentionThread>({ activity, entities, listed, shown, unseen = {} }: {
    activity: readonly RunActivity[];
    entities: ReadonlyMap<string, T>;
    listed: (thread: T) => boolean;
    shown: { threadId: string | null; sessionId: string | null };
    unseen?: UnseenChats;
}): ChatAttention<T> {
    const live: T[] = [];
    const parked: T[] = [];
    const responding: T[] = [];
    const counts = { needsInput: 0, responding: 0, newResponses: 0 };
    const attentionIds: string[] = [];
    const going = new Set<string>();
    for (const entry of [...activity].sort((a, b) => b.startedAt - a.startedAt)) {
        if (entry.threadId) going.add(entry.threadId);
        const thread = entry.threadId ? entities.get(entry.threadId) : undefined;
        if (thread && !listed(thread)) continue;
        const isShown = entry.sessionId === shown.sessionId || (!!entry.threadId && entry.threadId === shown.threadId);
        if (entry.awaiting) {
            if (thread) live.push(thread);
            if (!isShown) {
                counts.needsInput++;
                if (entry.threadId) attentionIds.push(entry.threadId);
            }
        } else {
            if (thread) responding.push(thread);
            if (!isShown) counts.responding++;
        }
    }
    for (const thread of entities.values()) {
        if (!thread.awaitingInput || going.has(thread.id) || !listed(thread)) continue;
        parked.push(thread);
        if (thread.id !== shown.threadId) {
            counts.needsInput++;
            attentionIds.push(thread.id);
        }
    }
    for (const [id, outcome] of Object.entries(unseen)) {
        const thread = entities.get(id);
        if (outcome !== 'finished' || !thread || thread.awaitingInput || going.has(id) || !listed(thread) || id === shown.threadId) continue;
        counts.newResponses++;
        attentionIds.push(id);
    }
    parked.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { needsInput: [...live, ...parked], responding, counts, attentionIds };
}

/**
 * `rows` plus the `active` chats (responding or waiting on the user) it lacks,
 * newest first: a list shows every active chat by its date, even one its page
 * loads have not returned.
 */
export function withActiveChats<T extends { id: string; updatedAt: string }>(rows: T[], active: readonly T[]): T[] {
    const known = new Set(rows.map((thread) => thread.id));
    const unlisted = active.filter((thread) => !known.has(thread.id));
    if (unlisted.length === 0) return rows;
    return sortThreadsByUpdatedAt([...rows, ...unlisted]);
}

/** The tooltip line of the chat-history button: "2 responding · 1 needs your input · 1 new response"; '' when nothing is. */
export function chatAttentionSummary(counts: ChatAttentionCounts): string {
    const parts: string[] = [];
    if (counts.responding > 0) parts.push(`${counts.responding} responding`);
    if (counts.needsInput > 0) parts.push(`${counts.needsInput} ${counts.needsInput === 1 ? 'needs' : 'need'} your input`);
    if (counts.newResponses > 0) parts.push(`${counts.newResponses} new ${counts.newResponses === 1 ? 'response' : 'responses'}`);
    return parts.join(' · ');
}
