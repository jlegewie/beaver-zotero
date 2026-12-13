/**
 * Which cards the closed-sidebar status popup stacks, and in what order.
 *
 * Besides the card of the chat the sidebar shows, it stacks the other chats
 * that are responding, waiting on the user, or have a response no window has
 * shown yet, each until it is handled. Questions parked and responses ended
 * before this window opened stay in the chat lists only.
 *
 * Order: the newest event first. A chat's time is the latest of when its
 * work started and when it began waiting on the user, and never goes back
 * (`RunStatusStackMemory.keys`); an ended response keeps its chat's time, so
 * a card that ends stays where it was.
 *
 * Pure: the hook next door subscribes to the atoms and calls these.
 */
import type { RunActivity, UnseenChats, UnseenOutcome } from '../../../src/services/agentRuns/runActivity';
import { awaitingInputGroup, awaitingInputLabel, type AwaitingInput } from '../../../src/services/threads/awaitingInput';
import type { RunStatusStackMemory, StackWait } from '../../atoms/runStatusStack';
import type { RunStatusPopupPreview } from '../../atoms/runStatusPopup';
import { unseenLabel } from '../../atoms/runActivity';
import { threadDisplayName, type BackgroundCard, type BackgroundState, type RunStatusPopupCard } from './runStatusPopupModel';

/** Cards the fanned-out stack draws behind its front card; the rest become chips. */
export const MAX_FANNED_BEHIND = 3;

/** Edges drawn behind the front card of a folded stack. */
export const MAX_STACK_EDGES = 2;

/** How a card groups in the chips and whether it carries the attention dot. */
export type StackGroup = 'needs-input' | 'responding' | 'ended';

/** Another chat the stack shows: what it says and where it goes. */
export interface StackEntry {
    sessionId: string;
    threadId: string;
    state: BackgroundState;
    /** Its place in the stack: the newest first. */
    key: number;
    /** What the card is about, so closing it hides exactly that. */
    signature: string;
    awaiting: AwaitingInput | null;
    /** Its session has a run going (it is in the activity): its card can show and answer what the run does. */
    live: boolean;
}

/** A card in the stack, the shown chat's or another chat's. */
export interface StackCard {
    id: string;
    card: RunStatusPopupCard;
    key: number;
    group: StackGroup;
    /** The card of the chat this sidebar shows. */
    shown: boolean;
    /**
     * Another chat whose session has a run going: drawn from that session
     * (`useOtherChatCard`), with `card` as its summary.
     */
    live?: { sessionId: string; threadId: string };
}

const STATE_RANK: Record<BackgroundState, number> = {
    'needs-input': 0,
    responding: 1,
    finished: 2,
    failed: 2,
    interrupted: 2,
};

export function groupOfState(state: BackgroundState): StackGroup {
    return state === 'needs-input' || state === 'responding' ? state : 'ended';
}

/** The group of the shown chat's card: its decision cards need the user. */
export function groupOfCard(card: RunStatusPopupCard): StackGroup {
    switch (card.kind) {
        case 'background': return groupOfState(card.state);
        case 'running': return 'responding';
        case 'completed': return 'ended';
        default: return 'needs-input';
    }
}

/**
 * The button that opens another chat, named for what waits there: "Answer in
 * chat" for a question, "Review in chat" for an approval, a batch or a table,
 * and "Open chat" for anything else. Null for a chat that is responding: it
 * needs nothing from the user.
 */
export function backgroundAction(state: BackgroundState, awaiting: AwaitingInput | null = null): string | null {
    if (state === 'responding') return null;
    if (state !== 'needs-input' || !awaiting) return 'Open chat';
    const group = awaitingInputGroup(awaiting);
    return group === 'question' ? 'Answer in chat' : group ? 'Review in chat' : 'Open chat';
}

/** The state line of another chat's card, in the chat lists' words. */
export function backgroundLabel(state: BackgroundState, awaiting: AwaitingInput | null = null): string {
    switch (state) {
        case 'responding': return 'Responding';
        case 'needs-input': return awaiting ? awaitingInputLabel(awaiting) : 'Waiting for your input';
        default: return unseenLabel(state satisfies UnseenOutcome);
    }
}

/**
 * The other chats the stack shows, newest first: those responding now, those
 * waiting on the user, and those whose response ended and that no window has
 * shown since (`unseen`), each until it is handled: answered, opened,
 * responding again, or closed here (`dismissed`). Events come from what this
 * window saw (`memory`), so questions parked and responses ended before it
 * opened stay in the chat lists only. The chat the sidebar shows has its own
 * card and is left out, as is a chat with no id yet (nothing to open).
 *
 * A chat whose session parked and left the activity still waits until its
 * listed thread says otherwise (`parkedThreadWaits`); one not listed is
 * taken to wait. An ended chat in `carried` (its end reported only by the
 * popup's card for the chat this window showed) stays though it has no mark.
 */
export function deriveStackEntries({ activity, memory, shown, unseen, carried = new Set(), dismissed, parkedThreadWaits }: {
    activity: readonly RunActivity[];
    memory: RunStatusStackMemory;
    shown: { sessionId: string | null; threadId: string | null };
    unseen: UnseenChats;
    carried?: ReadonlySet<string>;
    dismissed: ReadonlySet<string>;
    parkedThreadWaits: (threadId: string) => boolean;
}): StackEntry[] {
    const isShown = (sessionId: string, threadId: string | null) =>
        sessionId === shown.sessionId || (!!threadId && threadId === shown.threadId);
    const keyOf = (sessionId: string, fallback: number) => memory.keys[sessionId] ?? fallback;
    const entries: StackEntry[] = [];
    const live = new Set<string>();
    for (const entry of activity) {
        live.add(entry.sessionId);
        if (!entry.threadId || isShown(entry.sessionId, entry.threadId)) continue;
        if (!entry.awaiting) {
            // The key moves on when the chat starts waiting, so a closed
            // responding card returns once the chat responds after that.
            const key = keyOf(entry.sessionId, entry.startedAt);
            entries.push({
                sessionId: entry.sessionId,
                threadId: entry.threadId,
                state: 'responding',
                key,
                signature: `responding:${entry.sessionId}:${key}`,
                awaiting: null,
                live: true,
            });
        } else {
            const since = entry.waitingSince ?? entry.startedAt;
            entries.push({
                sessionId: entry.sessionId,
                threadId: entry.threadId,
                state: 'needs-input',
                key: keyOf(entry.sessionId, since),
                signature: waitSignature(entry.sessionId, { since, revision: memory.waits[entry.sessionId]?.revision ?? 0 }),
                awaiting: entry.awaiting,
                live: true,
            });
        }
    }
    for (const [sessionId, wait] of Object.entries(memory.waits)) {
        if (live.has(sessionId) || !wait.threadId || isShown(sessionId, wait.threadId)) continue;
        if (!parkedThreadWaits(wait.threadId)) continue;
        entries.push({
            sessionId,
            threadId: wait.threadId,
            state: 'needs-input',
            key: keyOf(sessionId, wait.since),
            signature: waitSignature(sessionId, wait),
            awaiting: wait.awaiting,
            live: false,
        });
    }
    for (const [sessionId, end] of Object.entries(memory.ends)) {
        if (live.has(sessionId) || isShown(sessionId, end.threadId)) continue;
        if (!unseen[end.threadId] && !carried.has(end.threadId)) continue;
        entries.push({
            sessionId,
            threadId: end.threadId,
            state: end.outcome,
            key: keyOf(sessionId, end.at),
            signature: `ended:${sessionId}:${end.at}`,
            awaiting: null,
            live: false,
        });
    }
    return entries
        .filter((entry) => !dismissed.has(entry.signature))
        .sort(compareEntries);
}

/**
 * The wait of the chat the sidebar shows when no run of it is live (it
 * parked on its cards), as this window remembers it: its entry in
 * `memory.waits` and its place. Null when it runs or has no such wait.
 */
export function shownParkedWait({ threadId, activity, memory }: {
    threadId: string | null;
    activity: readonly RunActivity[];
    memory: RunStatusStackMemory;
}): { id: string; wait: StackWait; key: number } | null {
    if (!threadId || activity.some((entry) => entry.threadId === threadId)) return null;
    const found = Object.entries(memory.waits).find(([, wait]) => wait.threadId === threadId);
    if (!found) return null;
    const [id, wait] = found;
    return { id, wait, key: memory.keys[id] ?? wait.since };
}

/**
 * What a waiting chat's card is about: its wait, and the revision of the
 * cards it waits on (`StackWait.revision`). A card closed here shows again
 * once the chat asks something more, or an open card is answered elsewhere,
 * during the same wait, as the shown chat's card does.
 */
export function waitSignature(id: string, wait: Pick<StackWait, 'since' | 'revision'>): string {
    return `needs-input:${id}:${wait.since}:${wait.revision}`;
}

function compareEntries(a: { key: number; state: BackgroundState; sessionId: string }, b: typeof a): number {
    return b.key - a.key
        || STATE_RANK[a.state] - STATE_RANK[b.state]
        || a.sessionId.localeCompare(b.sessionId);
}

/** The stack: the shown chat's card at its time among the others, newest first. */
export function orderStack(shown: StackCard | null, others: StackCard[]): StackCard[] {
    const cards = shown ? [shown, ...others] : [...others];
    // Stable: on equal times the shown chat's card stays ahead.
    return cards.sort((a, b) => b.key - a.key);
}

/**
 * The cards behind a folded stack's front card (a card, or the quick
 * prompt's composer) that it draws as edges.
 */
export function foldStack(behind: readonly StackCard[]): StackCard[] {
    return behind.slice(0, MAX_STACK_EDGES);
}

/**
 * Whether a card carries the attention dot, as its chat's row in the chat
 * lists does: the chat waits on the user, or has a new response no window
 * showed. A failed or stopped response keeps its alert mark instead.
 */
export function hasAttentionDot(card: Pick<StackCard, 'group' | 'card'>): boolean {
    if (card.group === 'needs-input') return true;
    return hasNewResponse(card);
}

function hasNewResponse({ card: shown }: Pick<StackCard, 'card'>): boolean {
    return (shown.kind === 'background' && shown.state === 'finished')
        || (shown.kind === 'completed' && shown.outcome === 'completed');
}

/** A chip of the fanned-out stack: the cards it did not draw, by group. */
export interface StackChip {
    group: StackGroup;
    count: number;
    label: string;
    /** One of its cards carries the attention dot. */
    attention: boolean;
}

const CHIP_ORDER: StackGroup[] = ['needs-input', 'ended', 'responding'];

/** The fanned-out stack: the cards behind its front card that it draws (next newest first), and chips for the rest. */
export function fanStack(behind: readonly StackCard[]): { drawn: StackCard[]; chips: StackChip[] } {
    const drawn = behind.slice(0, MAX_FANNED_BEHIND);
    const rest = behind.slice(MAX_FANNED_BEHIND);
    const chips = CHIP_ORDER.flatMap((group) => {
        const cards = rest.filter((card) => card.group === group);
        const count = cards.length;
        if (count === 0) return [];
        let label: string;
        if (group === 'needs-input') label = `${count} more ${count === 1 ? 'needs' : 'need'} your input`;
        else if (group === 'responding') label = `${count} more responding`;
        else if (cards.every(hasNewResponse)) label = `${count} more finished`;
        else label = `${count} more ${count === 1 ? 'chat' : 'chats'}`;
        return [{ group, count, label, attention: cards.some(hasAttentionDot) }];
    });
    return { drawn, chips };
}

/**
 * `cards` in the order `frozen` names them (the order drawn when the user
 * began to interact), then any new ones in their own order. Null `frozen`:
 * the cards' own order.
 */
export function applyFrozenOrder<T extends { id: string }>(cards: readonly T[], frozen: readonly string[] | null): T[] {
    if (!frozen) return [...cards];
    const byId = new Map(cards.map((card) => [card.id, card]));
    const kept = frozen.flatMap((id) => byId.get(id) ?? []);
    const known = new Set(frozen);
    return [...kept, ...cards.filter((card) => !known.has(card.id))];
}

/** Another chat's card, with what it does. */
export function backgroundCard(
    entry: Pick<StackEntry, 'sessionId' | 'state' | 'awaiting'>,
    threadName: string | null | undefined,
    actions: { onOpen: () => void; onDismiss: () => void },
): BackgroundCard {
    return {
        kind: 'background',
        runId: `chat:${entry.sessionId}`,
        threadName: threadDisplayName(threadName, null),
        state: entry.state,
        label: backgroundLabel(entry.state, entry.awaiting),
        action: backgroundAction(entry.state, entry.awaiting),
        ...actions,
    };
}

/** The dev preview's card for another chat in front. */
export function previewBackgroundCard(
    preview: Extract<RunStatusPopupPreview, { kind: 'background' }>,
    base: { threadName: string; onOpen: () => void; onDismiss: () => void },
): BackgroundCard {
    const state = preview.state ?? 'needs-input';
    const awaiting = state === 'needs-input' ? preview.awaiting ?? { agent_action_approval: 1 } : null;
    return {
        kind: 'background',
        runId: 'preview-run',
        threadName: base.threadName,
        state,
        label: preview.label ?? backgroundLabel(state, awaiting),
        action: backgroundAction(state, awaiting),
        onOpen: base.onOpen,
        onDismiss: base.onDismiss,
    };
}
