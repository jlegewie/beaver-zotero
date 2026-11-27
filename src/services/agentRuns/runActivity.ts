/**
 * Chats with a run going, and chats whose response ended while no window
 * showed them, as thread lists and the chat-history button show them. Kept
 * free of imports beyond types, so renderers can read the shapes without the
 * registry.
 */

import type { AwaitingInput } from '../threads/awaitingInput';

/** The event windows subscribe to for `addon.agentRuns.activitySnapshot()`. */
export const RUN_ACTIVITY_EVENT = 'agent-runs:activity';

/** The event windows subscribe to for `addon.agentRuns.listUnseen()`. */
export const UNSEEN_CHATS_EVENT = 'agent-runs:unseen';

/** A chat with a run going. */
export interface RunActivity {
    /** Null until the server names a new chat. */
    threadId: string | null;
    sessionId: string;
    /**
     * Open cards by kind, in the shape of the backend's `awaiting_input`;
     * null when none, and always null for a working chat (one applying an
     * answer shows the other cards of its parked run, but is responding).
     * Every surface lists a chat with cards here as needing the user and any
     * other as responding.
     */
    awaiting: AwaitingInput | null;
    /** When the session's current work started (ms since epoch). */
    startedAt: number;
    /**
     * Whether the chat counts toward the limit on chats responding at once:
     * it works, rather than waiting on the user or on a fill.
     */
    working: boolean;
}

/** What the instance publishes about its chats with a run going. */
export interface RunActivitySnapshot {
    entries: RunActivity[];
    /**
     * Whether as many chats are working as the limit allows: a chat that is
     * not working itself cannot start a new response now.
     */
    atCapacity: boolean;
}

/** How a response that no window showed ended. */
export type UnseenOutcome = 'finished' | 'failed' | 'interrupted';

/** The chats whose response ended while no window showed them, by thread id. */
export type UnseenChats = Readonly<Record<string, UnseenOutcome>>;
