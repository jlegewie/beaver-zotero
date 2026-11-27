/**
 * The messages this window is sending, from the click until each one's run
 * is under way or it is not sent, by the session of its chat. While one is on
 * its way its chat sends nothing else from this window, the composer shows it
 * in progress with Stop, and its chat is not reused as an empty new chat.
 */

import { atom } from 'jotai';
import { closeWSConnectionAtom } from '../../src/services/agentRuns/runEngine';
import { shownSessionIdAtom } from './runActivity';

/** A message on its way, as Stop reaches it. */
export interface MessageOnItsWay {
    /** The user pressed Stop for it: it is not sent, wherever it is on its way. */
    canceled: boolean;
    /** Its run, once installed. */
    runId?: string;
    /** The send as the instance follows it, and the port of its chat, which records the Stop for both realms. */
    sendToken?: string | null;
    port?: { cancelSend(token: string): void };
}

export const messagesOnTheirWayAtom = atom<ReadonlyMap<string, MessageOnItsWay>>(new Map());

/** Whether this window is sending a message in the chat it shows. */
export const sendingInShownChatAtom = atom((get) => {
    const shown = get(shownSessionIdAtom);
    return !!shown && get(messagesOnTheirWayAtom).has(shown);
});

/**
 * The composer's Stop, while this window's message is on its way in the chat
 * it shows: it acts on that message, not on whatever run the chat showed when
 * the button rendered. Before its run is installed the message is not sent;
 * once installed, exactly its run stops. Returns whether there was one.
 */
export const stopMessageOnItsWayAtom = atom(null, (get, set): boolean => {
    const shown = get(shownSessionIdAtom);
    const message = shown ? get(messagesOnTheirWayAtom).get(shown) : undefined;
    if (!message) return false;
    message.canceled = true;
    if (message.sendToken) message.port?.cancelSend(message.sendToken);
    if (message.runId) void set(closeWSConnectionAtom, message.runId);
    return true;
});

/** `message` is on its way in the chat of session `chat` (null: no longer). */
export function withMessageOnItsWay(chat: string, message: MessageOnItsWay | null) {
    return (prev: ReadonlyMap<string, MessageOnItsWay>): ReadonlyMap<string, MessageOnItsWay> => {
        const next = new Map(prev);
        if (message) next.set(chat, message);
        else next.delete(chat);
        return next;
    };
}
