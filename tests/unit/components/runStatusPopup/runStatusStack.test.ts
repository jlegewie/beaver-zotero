import { describe, expect, it } from 'vitest';
import type { RunActivity } from '../../../../src/services/agentRuns/runActivity';
import { EMPTY_STACK_MEMORY, noteActivity, noteEnded, type RunStatusStackMemory } from '../../../../react/atoms/runStatusStack';
import {
    applyFrozenOrder,
    backgroundAction,
    backgroundLabel,
    deriveStackEntries,
    fanStack,
    hasAttentionDot,
    foldStack,
    groupOfCard,
    orderStack,
    type StackCard,
} from '../../../../react/components/runStatusPopup/runStatusStack';

function responding(sessionId: string, startedAt: number, threadId: string | null = `thread-${sessionId}`): RunActivity {
    return { sessionId, threadId, awaiting: null, startedAt, waitingSince: null, working: true };
}

function waiting(sessionId: string, startedAt: number, waitingSince: number): RunActivity {
    return { sessionId, threadId: `thread-${sessionId}`, awaiting: { ask_user_question: 1 }, startedAt, waitingSince, working: false };
}

/** Feed snapshots in order, as the projection does, then derive the stack. */
function stack(snapshots: RunActivity[][], {
    ended = [],
    shown = { sessionId: null, threadId: null },
    unseen,
    dismissed = new Set<string>(),
    carried = new Set<string>(),
    parkedThreadWaits = () => true,
}: {
    ended?: Array<{ sessionId: string; outcome: 'finished' | 'failed' | 'interrupted'; at: number; after?: number }>;
    shown?: { sessionId: string | null; threadId: string | null };
    /** Default: every ended chat is unseen. */
    unseen?: Record<string, 'finished' | 'failed' | 'interrupted'>;
    dismissed?: Set<string>;
    carried?: Set<string>;
    parkedThreadWaits?: (threadId: string) => boolean;
} = {}) {
    let memory: RunStatusStackMemory = EMPTY_STACK_MEMORY;
    snapshots.forEach((entries, index) => {
        for (const end of ended.filter((candidate) => (candidate.after ?? -1) === index - 1)) {
            memory = noteEnded(memory, { threadId: `thread-${end.sessionId}`, sessionId: end.sessionId, outcome: end.outcome, at: end.at });
        }
        memory = noteActivity(memory, entries, 5_000);
    });
    for (const end of ended.filter((candidate) => (candidate.after ?? -1) >= snapshots.length - 1)) {
        memory = noteEnded(memory, { threadId: `thread-${end.sessionId}`, sessionId: end.sessionId, outcome: end.outcome, at: end.at });
    }
    const activity = snapshots.at(-1) ?? [];
    const marks = unseen ?? Object.fromEntries(ended.map((end) => [`thread-${end.sessionId}`, end.outcome]));
    return deriveStackEntries({ activity, memory, shown, unseen: marks, carried, dismissed, parkedThreadWaits });
}

const order = (entries: Array<{ sessionId: string; state: string }>) => entries.map((entry) => `${entry.sessionId}:${entry.state}`);

describe('the status popup stack', () => {
    it('shows every chat responding or waiting on the user, whenever it started', () => {
        const entries = stack([[responding('old', 10), waiting('asked-before', 20, 900), responding('new', 1_200)]]);
        expect(order(entries)).toEqual(['new:responding', 'asked-before:needs-input', 'old:responding']);
    });

    it('puts the chat the user just started in front of a question asked earlier', () => {
        // A question asked, then a chat started.
        const entries = stack([[waiting('asks', 100, 1_100), responding('started', 1_300)]]);
        expect(order(entries)).toEqual(['started:responding', 'asks:needs-input']);
    });

    it('brings a chat that starts needing the user after that to the front', () => {
        const entries = stack([
            [responding('started', 1_100), responding('other', 100)],
            [responding('started', 1_100), waiting('other', 100, 1_400)],
        ]);
        expect(order(entries)).toEqual(['other:needs-input', 'started:responding']);
    });

    it('keeps a chat in its place once its question is answered and it resumes', () => {
        const entries = stack([
            [responding('started', 1_100), waiting('other', 100, 1_400)],
            [responding('started', 1_100), responding('other', 100)],
        ]);
        expect(order(entries)).toEqual(['other:responding', 'started:responding']);
    });

    it('lets a response that ends keep its place: in front when it was, behind when it was not', () => {
        const entries = stack(
            [[responding('front', 1_500), responding('behind', 1_200), responding('working', 1_300)], [responding('working', 1_300)]],
            { ended: [{ sessionId: 'front', outcome: 'finished', at: 2_000, after: 0 }, { sessionId: 'behind', outcome: 'failed', at: 2_100, after: 0 }] },
        );
        expect(order(entries)).toEqual(['front:finished', 'working:responding', 'behind:failed']);
    });

    it('does not move a chat whose work goes on by itself (a fill result, an automatic retry)', () => {
        // The session stays busy: its start time does not change.
        const entries = stack([
            [responding('fill', 1_100), responding('later', 1_200)],
            [responding('fill', 1_100), responding('later', 1_200)],
        ]);
        expect(order(entries)).toEqual(['later:responding', 'fill:responding']);
    });

    it('marks the chats with a run going as live, so their cards are drawn from their sessions, and a parked wait or an end as not', () => {
        const live = stack([[responding('works', 100), waiting('asks', 100, 1_100)]]);
        expect(live.map((entry) => [entry.sessionId, entry.live])).toEqual([['asks', true], ['works', true]]);
        const parked = stack([[waiting('parks', 100, 1_100)], []]);
        expect(parked.map((entry) => entry.live)).toEqual([false]);
        const ended = stack([[responding('ends', 100)], []], { ended: [{ sessionId: 'ends', outcome: 'finished', at: 1_500, after: 0 }] });
        expect(ended.map((entry) => [entry.state, entry.live])).toEqual([['finished', false]]);
    });

    it('keeps a chat that parked while waiting until its listed thread no longer waits', () => {
        const snapshots = [[waiting('parks', 100, 1_100)], []];
        expect(order(stack(snapshots))).toEqual(['parks:needs-input']);
        expect(stack(snapshots, { parkedThreadWaits: () => false })).toEqual([]);
    });

    it('keeps a waiting chat whose run parks on its cards, though it is listed as working for a moment first', () => {
        const snapshots = [[waiting('parks', 100, 1_100)], [responding('parks', 100)], []];
        expect(order(stack(snapshots))).toEqual(['parks:needs-input']);
    });

    it('drops a waiting chat whose response then ends, and shows the end instead', () => {
        const entries = stack([[waiting('asks', 100, 1_100)], []], { ended: [{ sessionId: 'asks', outcome: 'interrupted', at: 1_500, after: 0 }] });
        expect(order(entries)).toEqual(['asks:interrupted']);
    });

    it('shows one card per chat: new work in a later session of the chat replaces its old end or wait', () => {
        let memory = noteActivity(EMPTY_STACK_MEMORY, [waiting('s1', 100, 1_100)], 5_000);
        memory = noteEnded(memory, { threadId: 'thread-chat', sessionId: 's2', outcome: 'finished', at: 1_200 });
        // Chat "thread-s1" (its first session) and "thread-chat" start again under new sessions.
        const activity = [
            { ...responding('s3', 1_300), threadId: 'thread-chat' },
            { ...responding('s4', 1_400), threadId: 'thread-s1' },
        ];
        memory = noteActivity(memory, activity, 5_000);
        const entries = deriveStackEntries({ activity, memory, shown: { sessionId: null, threadId: null }, unseen: { 'thread-chat': 'finished' }, dismissed: new Set(), parkedThreadWaits: () => true });
        expect(order(entries)).toEqual(['s4:responding', 's3:responding']);
    });

    it('shows an ended response until a window shows its chat, and none this window did not see end', () => {
        const ended = [{ sessionId: 'done', outcome: 'finished' as const, at: 900 }];
        expect(order(stack([[]], { ended }))).toEqual(['done:finished']);
        expect(stack([[]], { ended, unseen: {} })).toEqual([]);
        // Unseen since before this window opened: in the chat lists only.
        expect(deriveStackEntries({ activity: [], memory: EMPTY_STACK_MEMORY, shown: { sessionId: null, threadId: null }, unseen: { 'thread-old': 'finished' }, dismissed: new Set(), parkedThreadWaits: () => true })).toEqual([]);
    });

    it('shows a closed waiting card again once its chat asks something more in the same wait, but not when its run parks', () => {
        const asks = waiting('a', 100, 1_100);
        const [closed] = stack([[asks]]);
        const dismissed = new Set([closed.signature]);
        expect(stack([[asks]], { dismissed })).toEqual([]);
        // Its run parks on the same card: still closed.
        expect(stack([[asks], []], { dismissed })).toEqual([]);
        // A second card arrives while the first is still open.
        const more = { ...asks, awaiting: { ask_user_question: 2 } };
        expect(order(stack([[asks], [more]], { dismissed }))).toEqual(['a:needs-input']);
        // Then the first is answered in another window: the second still shows.
        const [shown] = stack([[asks], [more], [asks]], { dismissed });
        expect(shown.state).toBe('needs-input');
        // Closed again, it stays closed as its run parks.
        expect(stack([[asks], [more], [asks], []], { dismissed: new Set([shown.signature]) })).toEqual([]);
    });

    it('leaves out the chat the sidebar shows, a chat with no id yet, and the cards closed', () => {
        const activity = [responding('shown', 1_100), responding('unnamed', 1_200, null), waiting('closed', 100, 1_300)];
        expect(stack([activity], { shown: { sessionId: 'shown', threadId: null } }).map((entry) => entry.sessionId)).toEqual(['closed']);
        expect(stack([activity], { shown: { sessionId: null, threadId: 'thread-shown' }, dismissed: new Set(['needs-input:closed:1300:0']) })).toEqual([]);
    });

    it('counts the shown chat\'s card as needing the user while it waits on a review', () => {
        const running = { kind: 'running', runId: 'r', threadName: 'T', statusLine: 'Thinking', onOpen: () => {}, onDismiss: () => {} } as const;
        expect(groupOfCard(running)).toBe('responding');
        expect(groupOfCard({ kind: 'table', runId: 'r', threadName: 'T', label: 'Create Table', onOpen: () => {}, onDismiss: () => {} })).toBe('needs-input');
    });

    it('brings back a closed responding card once its chat has asked something and responds again', () => {
        const first = stack([[responding('a', 1_100)]]);
        const dismissed = new Set([first[0].signature]);
        expect(stack([[responding('a', 1_100)]], { dismissed })).toEqual([]);
        // Asked, answered in another window, and the same run goes on.
        const entries = stack([[responding('a', 1_100)], [waiting('a', 1_100, 1_400)], [responding('a', 1_100)]], { dismissed });
        expect(order(entries)).toEqual(['a:responding']);
    });

    it('keeps the ended response of a chat this window left with its card up, though no window missed it', () => {
        const ended = [{ sessionId: 'done', outcome: 'finished' as const, at: 700 }];
        expect(order(stack([[]], { ended, unseen: {}, carried: new Set(['thread-done']) }))).toEqual(['done:finished']);
        expect(stack([[]], { ended, unseen: {}, carried: new Set(['thread-other']) })).toEqual([]);
    });

    it('says what each chat does in the lists\' words', () => {
        expect(backgroundLabel('responding')).toBe('Responding');
        expect(backgroundLabel('needs-input', { agent_action_approval: 2 })).toBe('Waiting for 2 approvals');
        expect(backgroundLabel('finished')).toBe('New response');
        expect(backgroundLabel('failed')).toBe("Response failed");
    });
});

describe('the window\'s memory of other chats', () => {
    it('forgets waits and ends after a day, and the times of chats it no longer knows', () => {
        let memory = noteActivity(EMPTY_STACK_MEMORY, [waiting('a', 10, 20)], 100);
        memory = noteEnded(memory, { threadId: 't-b', sessionId: 'b', outcome: 'finished', at: 50 });
        memory = noteActivity(memory, [], 100);
        expect(Object.keys(memory.waits)).toEqual(['a']);
        expect(Object.keys(memory.ends)).toEqual(['b']);
        expect(Object.keys(memory.keys)).toEqual(['a']);
        memory = noteActivity(memory, [], 24 * 60 * 60 * 1000 + 60);
        expect(memory).toEqual({ keys: {}, waits: {}, ends: {} });
    });
});

describe('folding and fanning the stack', () => {
    const card = (id: string, key: number, group: StackCard['group'] = 'responding'): StackCard =>
        ({ id, key, group, shown: false, card: {} as StackCard['card'] });

    const ended = (id: string, state: 'finished' | 'failed' | 'interrupted'): StackCard => ({ ...card(id, 1, 'ended'), card: { kind: 'background', state } as StackCard['card'] });

    it('puts the shown chat\'s card at its time among the others, ahead on a tie', () => {
        const shown = { ...card('shown', 5), shown: true };
        expect(orderStack(shown, [card('a', 9), card('b', 5), card('c', 1)]).map((entry) => entry.id)).toEqual(['a', 'shown', 'b', 'c']);
    });

    it('folds the cards behind the front one into two edges, and fans out three with chips by kind for the rest', () => {
        const behind = [card('b', 6), card('c', 5), card('d', 4, 'needs-input'), card('e', 3, 'needs-input'), ended('f', 'finished'), card('g', 1)];
        expect(foldStack(behind).map((entry) => entry.id)).toEqual(['b', 'c']);
        const { drawn, chips } = fanStack(behind);
        expect(drawn.map((entry) => entry.id)).toEqual(['b', 'c', 'd']);
        expect(chips.map((chip) => chip.label)).toEqual(['1 more needs your input', '1 more finished', '1 more responding']);
    });

    it('names the button that opens another chat for what waits there', () => {
        expect(backgroundAction('responding')).toBeNull();
        expect(backgroundAction('needs-input', { ask_user_question: 2 })).toBe('Answer in chat');
        expect(backgroundAction('needs-input', { agent_action_approval: 1, batch_approval: 1 })).toBe('Review in chat');
        expect(backgroundAction('needs-input', { table_card: 1 })).toBe('Review in chat');
        expect(backgroundAction('needs-input', { ask_user_question: 1, table_card: 1 })).toBe('Open chat');
        expect(backgroundAction('needs-input', { some_new_card: 1 })).toBe('Open chat');
        expect(backgroundAction('needs-input')).toBe('Open chat');
        for (const state of ['finished', 'failed', 'interrupted'] as const) expect(backgroundAction(state)).toBe('Open chat');
    });

    it('dots the cards of chats that wait on the user or have a new response, and the chips that hold one', () => {
        expect(hasAttentionDot(card('a', 1, 'needs-input'))).toBe(true);
        expect(hasAttentionDot(ended('b', 'finished'))).toBe(true);
        expect(hasAttentionDot(ended('c', 'failed'))).toBe(false);
        expect(hasAttentionDot(card('d', 1))).toBe(false);
        // The shown chat's own completed card, as a folded edge or a chip carries it.
        const completed = (outcome: 'completed' | 'error' | 'canceled'): StackCard => ({ ...card('s', 1, 'ended'), card: { kind: 'completed', outcome } as StackCard['card'] });
        expect(hasAttentionDot(completed('completed'))).toBe(true);
        expect(hasAttentionDot(completed('error'))).toBe(false);
        expect(hasAttentionDot(completed('canceled'))).toBe(false);

        const fill = [card('x', 9), card('y', 8), card('z', 7)];
        expect(fanStack([...fill, ended('c', 'failed')]).chips).toEqual([{ group: 'ended', count: 1, label: '1 more chat', attention: false }]);
        expect(fanStack([...fill, ended('c', 'failed'), ended('b', 'finished')]).chips[0]).toMatchObject({ label: '2 more chats', attention: true });
        expect(fanStack([...fill, ended('c', 'interrupted'), completed('error')]).chips[0].label).toBe('2 more chats');
        expect(fanStack([...fill, ended('b', 'finished'), completed('completed')]).chips[0].label).toBe('2 more finished');
    });

    it('keeps a frozen order, dropping cards that left and adding new ones behind', () => {
        const cards = [card('new', 9), card('b', 5), card('a', 7)];
        expect(applyFrozenOrder(cards, ['a', 'gone', 'b']).map((entry) => entry.id)).toEqual(['a', 'b', 'new']);
        expect(applyFrozenOrder(cards, null).map((entry) => entry.id)).toEqual(['new', 'b', 'a']);
    });
});
