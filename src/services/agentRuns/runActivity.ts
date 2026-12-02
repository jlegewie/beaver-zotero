/**
 * Shapes and event names the registry publishes about running chats and
 * chats whose response ended unseen. Type-only imports, so renderers can use
 * them without pulling in the registry.
 */

import type { AwaitingInput } from '../threads/awaitingInput';

/** The event windows subscribe to for `addon.agentRuns.activitySnapshot()`. */
export const RUN_ACTIVITY_EVENT = 'agent-runs:activity';

/** The event windows subscribe to for `addon.agentRuns.listUnseen()`. */
export const UNSEEN_CHATS_EVENT = 'agent-runs:unseen';

/** A chat with a run going. */
export interface RunActivity {
    /** Null until the server assigns the new chat's id. */
    threadId: string | null;
    sessionId: string;
    /**
     * Open cards by kind, shaped like the backend's `awaiting_input`. Null
     * when none, and always null while the chat works (even when it applies
     * an answer while other cards of its parked run stay open). Non-null
     * means "Needs your input"; null means "Responding".
     */
    awaiting: AwaitingInput | null;
    /** When the session's current work started (ms since epoch). */
    startedAt: number;
    /** Counts toward the concurrent-response limit: not waiting on the user or a fill. */
    working: boolean;
}

/** What the instance publishes about its chats with a run going. */
export interface RunActivitySnapshot {
    entries: RunActivity[];
    /** The limit is reached: a chat that is not working cannot start a response. */
    atCapacity: boolean;
}

/** How a response that no window showed ended. */
export type UnseenOutcome = 'finished' | 'failed' | 'interrupted';

/** The chats whose response ended while no window showed them, by thread id. */
export type UnseenChats = Readonly<Record<string, UnseenOutcome>>;
