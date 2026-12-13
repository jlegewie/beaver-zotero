/**
 * Thread lists mark a chat by its run (a spinner while it runs, the dot while
 * it waits for the user, the backend's parked dot otherwise). Every chat list
 * and the chat-history button take the chats that need the user and the
 * chats responding from one derivation; the composer reads the limit on chats
 * working at once from the instance.
 */
import { describe, expect, it } from 'vitest';
import { createStore } from 'jotai/vanilla';
import {
    chatAttentionSummary,
    deriveChatAttention,
    runActivityAtom,
    runAtCapacityAtom,
    sendAtCapacityAtom,
    shownSessionIdAtom,
    threadRowMarks,
    threadRunStatus,
    threadRunStatusLabel,
    unseenLabel,
    withActiveChats,
} from '../../../react/atoms/runActivity';
import type { RunActivity } from '../../../src/services/agentRuns/runActivity';

const activity = (threadId: string | null, startedAt: number, awaiting: RunActivity['awaiting'] = null, working = !awaiting): RunActivity =>
    ({ threadId, sessionId: `s-${threadId}`, awaiting, startedAt, working });

describe('a chat\'s mark in a thread list', () => {
    it('spins while the chat\'s session runs, and shows the dot while it waits for the user', () => {
        expect(threadRunStatus(activity('t', 1))).toEqual({ kind: 'running' });
        expect(threadRunStatus(activity('t', 1, { ask_user_question: 1 }))).toEqual({ kind: 'awaiting', awaiting: { ask_user_question: 1 } });
        expect(threadRunStatusLabel(threadRunStatus(activity('t', 1)))).toBe('responding');
    });

    it('prefers the live session over the backend\'s parked dot, and shows that dot without one', () => {
        expect(threadRunStatus(activity('t', 1), { agent_action_approval: 1 })).toEqual({ kind: 'running' });
        expect(threadRunStatus(undefined, { agent_action_approval: 1 })).toEqual({ kind: 'awaiting', awaiting: { agent_action_approval: 1 } });
        expect(threadRunStatusLabel(threadRunStatus(undefined, { agent_action_approval: 1 }))).toBe('waiting for your approval');
        expect(threadRunStatus(undefined, null)).toBeNull();
    });

    it('labels the one mark the row shows: the run over how an unseen response ended', () => {
        expect(threadRowMarks(activity('t', 1), 'failed').words).toEqual(['responding']);
        expect(threadRowMarks(undefined, 'failed').words).toEqual(["couldn't finish"]);
        expect(threadRowMarks(undefined, undefined).words).toEqual([]);
    });

    it('marks for attention the rows that show the dot: waiting for the user, or a new response', () => {
        expect(threadRowMarks(activity('t', 1, { ask_user_question: 1 }), undefined).attention).toBe(true);
        expect(threadRowMarks(undefined, undefined, { agent_action_approval: 1 }).attention).toBe(true);
        expect(threadRowMarks(undefined, 'finished').attention).toBe(true);
        expect(threadRowMarks(activity('t', 1), 'finished').attention).toBe(false);
        expect(threadRowMarks(undefined, 'failed').attention).toBe(false);
        expect(threadRowMarks(undefined, undefined).attention).toBe(false);
    });

    it('says how a response no window showed ended', () => {
        expect(unseenLabel('finished')).toBe('New response');
        expect(unseenLabel('failed')).toBe("Couldn't finish");
        expect(unseenLabel('interrupted')).toBe('Stopped before it finished');
    });
});

describe('the chats that need the user and the chats responding', () => {
    const thread = (id: string, updatedAt = '2026-11-01T00:00:00Z', extra: object = {}) => ({ id, updatedAt, awaitingInput: null, ...extra });
    const entities = new Map([
        thread('a'),
        thread('b'),
        thread('q'),
        thread('parked-old', '2026-10-01T00:00:00Z', { awaitingInput: { agent_action_approval: 1 } }),
        thread('parked-new', '2026-11-20T00:00:00Z', { awaitingInput: { ask_user_question: 2 } }),
        thread('foreign', '2026-11-25T00:00:00Z', { awaitingInput: { ask_user_question: 1 }, foreign: true }),
        thread('foreign-running', '2026-11-25T00:00:00Z', { foreign: true }),
    ].map((t) => [t.id, t]));
    const listed = (t: { foreign?: boolean }) => !t.foreign;
    const nothingShown = { threadId: null, sessionId: null };

    it('lists waiting chats first (live, then parked by recency) and responding chats newest first', () => {
        const attention = deriveChatAttention({
            activity: [activity('a', 1), activity('q', 2, { ask_user_question: 1 }), activity('b', 3)],
            entities,
            listed,
            shown: nothingShown,
        });
        expect(attention.needsInput.map((t) => t.id)).toEqual(['q', 'parked-new', 'parked-old']);
        expect(attention.responding.map((t) => t.id)).toEqual(['b', 'a']);
        expect(attention.counts).toEqual({ needsInput: 3, responding: 2, newResponses: 0 });
    });

    it('takes a live run over a stale parked mark: the chat is listed once, by what its session does', () => {
        const attention = deriveChatAttention({ activity: [activity('parked-new', 1)], entities, listed, shown: nothingShown });
        expect(attention.responding.map((t) => t.id)).toEqual(['parked-new']);
        expect(attention.needsInput.map((t) => t.id)).toEqual(['parked-old']);
    });

    it('lists the shown chat but never counts it, by its session or by its thread', () => {
        const attention = deriveChatAttention({
            activity: [activity('a', 1), activity(null, 2)],
            entities,
            listed,
            shown: { threadId: 'parked-new', sessionId: 's-null' },
        });
        expect(attention.responding.map((t) => t.id)).toEqual(['a']);
        expect(attention.needsInput.map((t) => t.id)).toEqual(['parked-new', 'parked-old']);
        expect(attention.counts).toEqual({ needsInput: 1, responding: 1, newResponses: 0 });
    });

    it('counts a new chat the server has not named, and a running chat no list knows yet, without a row', () => {
        const attention = deriveChatAttention({ activity: [activity(null, 1), activity('unknown', 2)], entities: new Map(), listed, shown: nothingShown });
        expect(attention.responding).toEqual([]);
        expect(attention.counts.responding).toBe(2);
    });

    it('neither lists nor counts the chats of another Zotero profile the list hides', () => {
        const attention = deriveChatAttention({ activity: [activity('foreign-running', 1)], entities, listed, shown: nothingShown });
        expect(attention.responding).toEqual([]);
        expect(attention.needsInput.map((t) => t.id)).not.toContain('foreign');
        expect(attention.counts).toEqual({ needsInput: 2, responding: 0, newResponses: 0 });
    });

    it('counts the chats with a new response no window showed, as their rows mark them', () => {
        const attention = deriveChatAttention({
            activity: [activity('b', 1)],
            entities,
            listed,
            shown: { threadId: 'q', sessionId: null },
            // Counted: a. Not: b responds again, q is shown, parked-new waits
            // (its dot counts there), foreign is hidden, unknown has no row,
            // and a failed response shows the alert, not the dot.
            unseen: { a: 'finished', b: 'finished', q: 'finished', 'parked-new': 'finished', foreign: 'finished', unknown: 'finished', 'parked-old': 'failed' },
        });
        expect(attention.counts).toEqual({ needsInput: 2, responding: 1, newResponses: 1 });
        expect(attention.attentionIds.sort()).toEqual(['a', 'parked-new', 'parked-old']);
    });

    it('adds the active chats a list lacks in date order, each chat once, and leaves a complete list as it is', () => {
        const rows = [thread('b', '2026-11-03T00:00:00Z'), thread('c', '2026-11-01T00:00:00Z')];
        const merged = withActiveChats(rows, [thread('b', '2026-11-03T00:00:00Z'), thread('a', '2026-11-02T00:00:00Z')]);
        expect(merged.map((t) => t.id)).toEqual(['b', 'a', 'c']);
        expect(withActiveChats(rows, [rows[1]])).toBe(rows);
        // By time, whatever the timestamp's format: a local touch half a second
        // after the server's whole second is newer.
        const mixed = withActiveChats([thread('server', '2026-11-03T12:00:00Z')], [thread('touched', '2026-11-03T12:00:00.500Z')]);
        expect(mixed.map((t) => t.id)).toEqual(['touched', 'server']);
    });

    it('gives an active chat older than a short list\'s newest chats no place in it', () => {
        const rows = [thread('n1', '2026-11-05T00:00:00Z'), thread('n2', '2026-11-04T00:00:00Z'), thread('n3', '2026-11-03T00:00:00Z')];
        const waiting = thread('waiting', '2026-11-01T00:00:00Z');
        expect(withActiveChats(rows, [waiting]).slice(0, 3).map((t) => t.id)).toEqual(['n1', 'n2', 'n3']);
        // Dated when it began waiting, it leads.
        const fresh = thread('waiting', '2026-11-06T00:00:00Z');
        expect(withActiveChats(rows, [fresh]).slice(0, 3).map((t) => t.id)).toEqual(['waiting', 'n1', 'n2']);
    });

    it('gives the button the numbers, leaving out a group with none', () => {
        expect(chatAttentionSummary({ responding: 2, needsInput: 1, newResponses: 0 })).toBe('2 responding · 1 needs your input');
        expect(chatAttentionSummary({ responding: 0, needsInput: 3, newResponses: 0 })).toBe('3 need your input');
        expect(chatAttentionSummary({ responding: 1, needsInput: 0, newResponses: 0 })).toBe('1 responding');
        expect(chatAttentionSummary({ responding: 0, needsInput: 1, newResponses: 2 })).toBe('1 needs your input · 2 new responses');
        expect(chatAttentionSummary({ responding: 0, needsInput: 0, newResponses: 1 })).toBe('1 new response');
        expect(chatAttentionSummary({ responding: 0, needsInput: 0, newResponses: 0 })).toBe('');
    });
});

describe('the composer at the limit on chats working at once', () => {
    function storeWith(entries: RunActivity[], atCapacity: boolean, shown: string | null) {
        const store = createStore();
        store.set(runActivityAtom, entries);
        store.set(runAtCapacityAtom, atCapacity);
        store.set(shownSessionIdAtom, shown);
        return store;
    }

    it('holds Send in a chat that is not working once the instance reports the limit reached', () => {
        const store = storeWith([activity('a', 1), activity('b', 2), activity('c', 3, { ask_user_question: 1 })], true, 's-mine');
        expect(store.get(sendAtCapacityAtom)).toEqual({ working: 2 });
    });

    it('does not hold it below the limit, or in a chat that is working itself', () => {
        expect(storeWith([activity('a', 1)], false, 's-mine').get(sendAtCapacityAtom)).toBeNull();
        expect(storeWith([activity('a', 1), activity('b', 2)], true, 's-a').get(sendAtCapacityAtom)).toBeNull();
    });

    it('holds it in a chat that waits on the user, whose message would start a new response', () => {
        const store = storeWith([activity('a', 1), activity('mine', 2, { agent_action_approval: 1 })], true, 's-mine');
        expect(store.get(sendAtCapacityAtom)).toEqual({ working: 1 });
    });
});
