/**
 * What this window remembers of other chats for the closed-sidebar status
 * popup's stack (`react/components/runStatusPopup/runStatusStack.ts`): when
 * each chat last started work or began waiting on the user, which chats
 * began waiting, and which responses ended. Fed by the instance's activity
 * and `agent-runs:ended` (`react/runtime/runActivityProjection.ts`). Kept in
 * the window only: nothing here is stored or sent anywhere.
 */
import { atom } from 'jotai';
import type { AwaitingInput } from '../../src/services/threads/awaitingInput';
import type { RunActivity, RunEnded, UnseenOutcome } from '../../src/services/agentRuns/runActivity';

/** A chat that began waiting on the user; kept after its session parks and leaves the activity. */
export interface StackWait {
    threadId: string | null;
    awaiting: AwaitingInput;
    since: number;
    /** How often the cards it waits on changed during this wait: a card closed here shows again with the next change. */
    revision: number;
    /** The history row has caught up with this wait at least once. */
    listed?: boolean;
}

/** A chat whose response ended. */
export interface StackEnd {
    threadId: string;
    outcome: UnseenOutcome;
    at: number;
}

export interface RunStatusStackMemory {
    /**
     * Each session's place in the stack: the latest of when its work started
     * and when it began waiting on the user. Never goes back, so a chat keeps
     * its place as it resumes after an answer.
     */
    keys: Readonly<Record<string, number>>;
    /** Each session's last wait on the user, by session id, until its response ends or its chat starts anew. */
    waits: Readonly<Record<string, StackWait>>;
    /** Sessions whose latest state is an ended response, by session id. */
    ends: Readonly<Record<string, StackEnd>>;
}

export const EMPTY_STACK_MEMORY: RunStatusStackMemory = { keys: {}, waits: {}, ends: {} };

/** How long a wait or an end is remembered. */
const MEMORY_MS = 24 * 60 * 60 * 1000;

/**
 * Forget waits and ends older than `MEMORY_MS`, and the times of sessions
 * neither `live` (the activity just published) nor a wait or an end refers to.
 */
function prune(memory: RunStatusStackMemory, live: ReadonlySet<string>, now: number): RunStatusStackMemory {
    const waits = Object.fromEntries(Object.entries(memory.waits).filter(([, wait]) => now - wait.since < MEMORY_MS));
    const ends = Object.fromEntries(Object.entries(memory.ends).filter(([, end]) => now - end.at < MEMORY_MS));
    const keys = Object.fromEntries(Object.entries(memory.keys).filter(([id]) => live.has(id) || id in waits || id in ends));
    return { keys, waits, ends };
}

function sameAwaiting(a: AwaitingInput, b: AwaitingInput): boolean {
    const kinds = Object.keys(a);
    return kinds.length === Object.keys(b).length && kinds.every((kind) => a[kind] === b[kind]);
}

/** A parked session no longer publishes activity. Its list row owns changes to the wait. */
export function updateParkedWaits(
    memory: RunStatusStackMemory,
    activity: readonly RunActivity[],
    listed: (threadId: string) => AwaitingInput | undefined,
): RunStatusStackMemory {
    let next = memory;
    for (const [id, wait] of Object.entries(memory.waits)) {
        if (!wait.threadId || activity.some(entry => entry.threadId === wait.threadId)) continue;
        const awaiting = listed(wait.threadId);
        // A stale empty row just after parking doesn't mean the wait was answered.
        if (!awaiting || (!wait.listed && !Object.keys(awaiting).length)) continue;
        const changed = !sameAwaiting(awaiting, wait.awaiting);
        if (changed || !wait.listed) next = noteWait(next, id, {
            ...wait, awaiting, listed: true, revision: wait.revision + (changed ? 1 : 0),
        });
    }
    return next;
}

/** Take in a published activity snapshot. */
export function noteActivity(memory: RunStatusStackMemory, entries: readonly RunActivity[], now = Date.now()): RunStatusStackMemory {
    const keys = { ...memory.keys };
    const waits = { ...memory.waits };
    const ends = { ...memory.ends };
    // A chat's new work supersedes its last wait or end, also one kept under
    // an earlier session of the chat.
    const liveThreads = new Set(entries.flatMap((entry) => entry.threadId ?? []));
    const liveSessions = new Set(entries.map((entry) => entry.sessionId));
    for (const [id, end] of Object.entries(ends)) if (liveThreads.has(end.threadId)) delete ends[id];
    for (const [id, wait] of Object.entries(waits)) {
        if (wait.threadId && liveThreads.has(wait.threadId) && !liveSessions.has(id)) delete waits[id];
    }
    for (const entry of entries) {
        const id = entry.sessionId;
        keys[id] = Math.max(keys[id] ?? 0, entry.startedAt ?? 0, entry.waitingSince ?? 0);
        // A live session's last wait is kept while it works: a run that parks
        // on its cards is listed as working for a moment before its session
        // leaves. The stack shows a live session by its activity; the wait is
        // retired by the response's end or by its thread no longer waiting.
        if (entry.awaiting && entry.waitingSince) {
            const previous = waits[id]?.since === entry.waitingSince ? waits[id] : null;
            const changed = !!previous && !sameAwaiting(previous.awaiting, entry.awaiting);
            waits[id] = {
                threadId: entry.threadId,
                awaiting: entry.awaiting,
                since: entry.waitingSince,
                revision: (previous?.revision ?? 0) + (changed ? 1 : 0),
            };
        }
    }
    return prune({ keys, waits, ends }, new Set(entries.map((entry) => entry.sessionId)), now);
}

/**
 * Take in a response's end. It arrives before the activity that no longer
 * lists the session, so the session keeps its time.
 */
export function noteEnded(memory: RunStatusStackMemory, ended: RunEnded): RunStatusStackMemory {
    if (!ended?.sessionId || !ended.threadId) return memory;
    const waits = { ...memory.waits };
    delete waits[ended.sessionId];
    const ends = { ...memory.ends, [ended.sessionId]: { threadId: ended.threadId, outcome: ended.outcome, at: ended.at } };
    return { keys: memory.keys, waits, ends };
}

/**
 * Take in a wait this window saw without its session: the chat its sidebar
 * shows, waiting on the cards its run parked on. Kept under `id` (not a
 * session id), so the chat's next session supersedes it like any wait.
 */
export function noteWait(memory: RunStatusStackMemory, id: string, wait: StackWait): RunStatusStackMemory {
    return {
        keys: { ...memory.keys, [id]: Math.max(memory.keys[id] ?? 0, wait.since) },
        waits: { ...memory.waits, [id]: wait },
        ends: memory.ends,
    };
}

/**
 * Bring a chat the user just opened to the front: its sessions' places
 * (`ids`, and those of its waits and ends) become `now`.
 */
export function noteOpened(memory: RunStatusStackMemory, threadId: string, ids: readonly string[], now = Date.now()): RunStatusStackMemory {
    const keys = { ...memory.keys };
    const ofThread = [
        ...ids,
        ...Object.entries(memory.waits).filter(([, wait]) => wait.threadId === threadId).map(([id]) => id),
        ...Object.entries(memory.ends).filter(([, end]) => end.threadId === threadId).map(([id]) => id),
    ];
    for (const id of ofThread) keys[id] = Math.max(keys[id] ?? 0, now);
    return { ...memory, keys };
}

export const runStatusStackMemoryAtom = atom<RunStatusStackMemory>(EMPTY_STACK_MEMORY);

/**
 * The other chats' cards the user closed in this window, by what each card
 * was about (`StackCard.signature`): a later event of the chat shows again.
 */
export const runStatusStackDismissedAtom = atom<ReadonlySet<string>>(new Set<string>());

/**
 * Chats (thread ids) whose response ended while this window showed them with
 * its sidebar closed, so only the popup's card reported it (no "not seen"
 * mark: a window showed the chat). Their end stays in the stack once the
 * window shows another chat, until this sidebar is closed on the chat again,
 * i.e. the user opened it.
 */
export const runStatusStackCarriedAtom = atom<ReadonlySet<string>>(new Set<string>());

export const dismissRunStatusStackCardAtom = atom(null, (get, set, signature: string) => {
    const next = new Set(get(runStatusStackDismissedAtom));
    next.add(signature);
    set(runStatusStackDismissedAtom, next);
});
