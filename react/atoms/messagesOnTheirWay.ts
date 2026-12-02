/**
 * Messages this window is sending, keyed by their chat's session id, from the
 * click until the run is under way or the message is not sent. While one is
 * in flight, the window sends nothing else in that chat, the composer shows
 * Stop, and the chat is not reused as an empty new chat.
 */

import { atom } from 'jotai';
import { closeWSConnectionAtom } from '../../src/services/agentRuns/runEngine';
import { shownSessionIdAtom } from './runActivity';

/** A message in flight, as Stop reaches it. */
export interface MessageOnItsWay {
    /** Its run, once installed. */
    runId?: string;
    /** The instance's send token, and the chat's port that records the Stop. */
    sendToken?: string;
    port: { cancelSend(token: string): void };
}

export const messagesOnTheirWayAtom = atom<ReadonlyMap<string, MessageOnItsWay>>(new Map());

/** Whether this window is sending a message in the chat it shows. */
export const sendingInShownChatAtom = atom((get) => {
    const shown = get(shownSessionIdAtom);
    return !!shown && get(messagesOnTheirWayAtom).has(shown);
});

/**
 * The composer's Stop for this window's message in flight in the shown chat.
 * It targets that message, not whatever run the chat showed when the button
 * rendered: before its run is installed the send is canceled, after that
 * exactly its run stops. Returns whether there was such a message.
 */
export const stopMessageOnItsWayAtom = atom(null, (get, set): boolean => {
    const shown = get(shownSessionIdAtom);
    const message = shown ? get(messagesOnTheirWayAtom).get(shown) : undefined;
    if (!message) return false;
    if (message.sendToken) message.port.cancelSend(message.sendToken);
    if (message.runId) void set(closeWSConnectionAtom, message.runId);
    return true;
});

/** Updater that sets (or with null, clears) the message in flight for session `chat`. */
export function withMessageOnItsWay(chat: string, message: MessageOnItsWay | null) {
    return (prev: ReadonlyMap<string, MessageOnItsWay>): ReadonlyMap<string, MessageOnItsWay> => {
        const next = new Map(prev);
        if (message) next.set(chat, message);
        else next.delete(chat);
        return next;
    };
}
