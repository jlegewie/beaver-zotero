/**
 * Shapes and event names the registry publishes about running chats and
 * chats whose response ended unseen. Type-only imports, so renderers can use
 * them without pulling in the registry.
 */

import type { AwaitingInput } from '../threads/awaitingInput';

/** The refusal notice becomes obsolete as soon as a slot opens. */
export const CAPACITY_NOTICE_ID = 'chat-capacity';
export const CAPACITY_TITLE = 'Chat limit reached';

/** The event windows subscribe to for `addon.agentRuns.activitySnapshot()`. */
export const RUN_ACTIVITY_EVENT = 'agent-runs:activity';

/** The event windows subscribe to for `addon.agentRuns.listUnseen()`. */
export const UNSEEN_CHATS_EVENT = 'agent-runs:unseen';

/** Outstanding updates since history was checked, keyed by chat. Versions are local to this instance. */
export type HistoryUpdates = Readonly<Record<string, number>>;
export const HISTORY_UPDATES_EVENT = 'agent-runs:history-updates';

/** The event the registry publishes as a chat's response ends (`RunEnded`). */
export const RUN_ENDED_EVENT = 'agent-runs:ended';

/** Recent scan reads, including reads made while no window showed the chat. */
export const SCAN_READS_EVENT = 'agent-runs:scan-reads';

/**
 * A scan a run read without OCR, for a reason the user can change: OCR is
 * turned off (`off`) or not in the user's plan (`not_available`).
 */
export interface ScanReadWithoutOcr {
    /** The run that read it; null for a read outside a run. */
    runId: string | null;
    libraryId: number;
    zoteroKey: string;
    reason: 'off' | 'not_available';
    pageCount: number | null;
}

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
    /** When the chat began waiting on the user (ms since epoch); null while it is not waiting. */
    waitingSince: number | null;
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

/**
 * A chat's response ended, shown or not: published once per end for the
 * closed-sidebar popup. Not for a response that parked on cards (the chat
 * then needs the user), one stopped from a chat list, a deleted chat or
 * another account's.
 */
export interface RunEnded {
    threadId: string;
    sessionId: string;
    outcome: UnseenOutcome;
    /** When it ended (ms since epoch). */
    at: number;
}

/** The chats whose response ended while no window showed them, by thread id. */
export type UnseenChats = Readonly<Record<string, UnseenOutcome>>;
