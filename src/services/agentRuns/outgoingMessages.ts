/**
 * The messages windows send, from the click until each one's outcome is known.
 *
 * A message goes out in the chat it was typed in, also once the window that
 * sent it shows another chat, or has closed. The instance follows it on its
 * way under its send token, with one record that is in one phase at a time:
 *
 * - `preparing`: the window prepares it (claims the chat, resolves its slash
 *   actions, assembles it). It holds its session meanwhile, since its window
 *   may show another chat by the time it can go.
 * - `installed`: its run is installed and the server has yet to admit it. A
 *   session runs one message at a time, so a chat has at most one.
 * - `card`: its run failed, or was stopped, before the server admitted it,
 *   and the session still shows that run: the run's card, with Retry, is
 *   where the message is. A Retry puts it on its way again.
 *
 * The record ends when the server admits the message, or when the message is
 * given back to its chat (`giveBack`): kept in `unsent` (`UnsentMessages`),
 * once the server says it did not save the message's run, and the window that
 * sent it is told. A chat deleted gives its messages up for a new chat
 * (`giveUp`); an account change drops them all (`forgetAll`).
 */

import { activeRunAtom, currentThreadIdAtom, currentThreadNameAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { agentRunService } from '@beaver/agent-core/transport/agentService';
import { logger } from '@beaver/agent-core/platform/logger';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import type { MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import { resolveLibraryRef } from '../../utils/libraryIdentity';
import { systemDelay } from '../../utils/systemTimers';
import { copyIn } from './copyIn';
import type { RunSession } from './runSession';
import type { RunViewer } from './runViewer';
import { sessionBusy } from './sessionPort';
import { readAdmissionHistory, threadConflictAtom } from './threadAdmission';
import { UnsentMessages, unsentWhy, type KeptUnsentMessage, type UnsentDraft, type UnsentMessage, type UnsentNotice } from './unsentMessages';

/** Why the chat refused a message, as its notice said. */
export interface Refusal {
    title: string;
    text: string;
}

/** The chat a message is sent in: its session as the registry holds it (`SessionEntry`). */
export interface MessageChat {
    readonly session: RunSession;
    /** The thread the registry indexes the session under. */
    readonly threadId: string | null;
    /** What holds the session: a message being prepared holds it by its token. */
    readonly holders: Set<string>;
}

/** What the instance gives the messages of its sessions. */
export interface OutgoingMessagesHost {
    /** The viewer window `windowId` registered, while it is attached. */
    viewer(windowId: string): RunViewer | null;
    /** Release the hold of `token` on `chat`'s session, which may then end (`InstanceAgentRuns.release`). */
    release(chat: MessageChat, token: string): void;
    /** The chat of `threadId`, while a session of the registry is that chat. */
    chatOf(threadId: string): MessageChat | undefined;
}

/** A window's messages in one chat, as its port reaches them (`SessionPort.beginSend` and the rest). */
export interface WindowMessages {
    /** A message is on its way, with what the message box held; returns its token. */
    begin(draft: UnsentDraft): string;
    /** An edited message is on its way (`SessionPort.beginEdit`); returns its token. */
    beginEdit(prompt: { content?: string; attachments?: MessageAttachment[] }): string;
    /** It ended before its run was installed (`SessionPort.sendNotInstalled`). */
    notInstalled(token: string, inMessageBox: boolean, silent: boolean): NotInstalled;
    /** Whether it may still go on its way (`SessionPort.sendGoesOn`). */
    goesOn(token: string): boolean;
    /** The user stopped it before its run was installed. */
    cancel(token: string): void;
    /** Keep a message of the window that never got to the server for this chat (`SessionPort.keepUnsentMessage`). */
    keepUnsent(draft: UnsentDraft, reason: string | null, silent: boolean): void;
}

/** A message that ended before its run was installed. */
export interface NotInstalled {
    /** It is the window's to put back in its message box; otherwise the instance gave it back. */
    inMessageBox: boolean;
    /** The chat refused it, and its notice said why. */
    refused: boolean;
}

/** A chat's messages, as its session's run engine reaches them (`RunSession.hooks`). */
export interface SessionMessages {
    /** Whether message `token` may still go on its way: one its chat gave up goes no further. */
    goesOn(token: string): boolean;
    /** The chat refused message `token` before installing its run (`title`: its notice's title). */
    refused(token: string, title: string): void;
    /**
     * The run of message `token` is installed: from now on the server may
     * admit it. An edit passes its prompt as sent (`edited`), which may attach
     * more than when its window began it.
     */
    installed(token: string, runId: string, edited?: { content?: string; attachments?: MessageAttachment[] }): void;
    /** The run of the chat's installed message, if it has one. */
    pendingRunId(): string | null;
    /** The server admitted run `runId`: its message, if it is the installed one, is sent. */
    admitted(runId: string | null): void;
    /** The server refused the installed message (`reason`: why, for its notice): it goes back to its chat. */
    refusedByServer(reason: string | null): void;
}

type Phase = 'preparing' | 'installed' | 'card';

/** A chat that was deleted: its name, and whether it was deleted in this Zotero (null: not known). */
interface GoneChat {
    threadId: string;
    name: string | null;
    deletedHere: boolean | null;
}

interface OutgoingMessage {
    readonly token: string;
    readonly phase: Phase;
    readonly chat: MessageChat;
    /** The window that sent it (or retried it), while that window is open. */
    windowId: string | null;
    readonly draft: UnsentDraft;
    /** Its run, once installed: from then on the server may have admitted it. */
    readonly runId: string | null;
    /** `preparing`: it goes no further: the user stopped it, or its window closed. */
    ended: boolean;
    /** `preparing`: why the chat refused it, as its notice's title said (`SessionMessages.refused`). */
    refusal: string | null;
    /** `card`: whether a window showed the chat when it failed, or the user stopped it: the user saw the card. */
    readonly seen: boolean;
}

/** A message on its way: being prepared, or its run installed. */
function isOnItsWay(message: OutgoingMessage): boolean {
    return message.phase === 'preparing' || message.phase === 'installed';
}

/** The run `runId` as the session shows it, if it does. */
function shownRun(session: RunSession, runId: string): AgentRun | null {
    const { get } = session.store;
    const active = get(activeRunAtom);
    return active?.id === runId ? active : get(threadRunsAtom).find((run) => run.id === runId) ?? null;
}

/** Take a run the server never admitted out of the session's chat. */
function removeRun(session: RunSession, runId: string): void {
    const { store } = session;
    if (store.get(activeRunAtom)?.id === runId) store.set(activeRunAtom, null);
    store.set(threadRunsAtom, (runs) => (runs.some((run) => run.id === runId) ? runs.filter((run) => run.id !== runId) : runs));
}

/**
 * How the run of an installed message ended before the server admitted it,
 * if it has: failed, stopped, or taken out of the chat with no failed run in
 * its place.
 */
function installedRunEnd(session: RunSession, runId: string): 'error' | 'canceled' | 'removed' | null {
    const run = shownRun(session, runId);
    if (!run) return 'removed';
    return run.status === 'error' || run.status === 'canceled' ? run.status : null;
}

/**
 * Whether a card's message is still unsent: its run failed, was stopped, or
 * left the chat (the chat's saved history replaced it). A run the server
 * turned out to have saved shows as finished.
 */
function stillUnsent(message: OutgoingMessage): boolean {
    return installedRunEnd(message.chat.session, message.runId!) !== null;
}

/**
 * Whether chat `threadId` of `session` is gone or going: being deleted in
 * this Zotero (`here`), found gone on the server by an operation of the
 * session (`elsewhere`), or recorded deleted (`deleted`); null otherwise.
 */
function chatGoing(session: RunSession, threadId: string | null): 'here' | 'elsewhere' | 'deleted' | null {
    if (!threadId) return null;
    const presence = Zotero.Beaver?.presence;
    if (presence?.isBeingDeleted(threadId)) return 'here';
    if (session.chatGoneOnServer?.threadId === threadId) return 'elsewhere';
    return presence?.isDeleted(threadId) ? 'deleted' : null;
}

/**
 * The message box content an edited message stands for: its text, and the
 * items, collections and views it attaches. Used to follow an edited retry
 * like a fresh send.
 */
function draftFromPrompt(prompt: { content?: string; attachments?: MessageAttachment[] }): UnsentDraft {
    const items: UnsentDraft['items'] = [];
    const collections: UnsentDraft['collections'] = [];
    const views: UnsentDraft['views'] = [];
    const fileKeys: string[] = [];
    const addItem = (ref: { library_ref?: string | null; library_id?: number | null }, key: string) => {
        const libraryId = resolveLibraryRef(ref);
        if (libraryId != null) items.push({ libraryId, key });
    };
    for (const attachment of prompt.attachments ?? []) {
        if (attachment.type === 'collection') collections.push(copyIn(attachment));
        else if (attachment.type === 'saved_search' || attachment.type === 'special_collection') views.push(copyIn(attachment));
        else if (attachment.type === 'external_file') fileKeys.push(attachment.ext_key);
        else if (attachment.type === 'table') {
            // A table is the Zotero item its key names: `<library ref>-<item key>`.
            const split = attachment.reference.key.lastIndexOf('-');
            if (split > 0) addItem({ library_ref: attachment.reference.key.slice(0, split) }, attachment.reference.key.slice(split + 1));
        } else addItem(attachment, attachment.zotero_key);
    }
    return {
        content: prompt.content ?? '',
        pills: [],
        items,
        automaticItemKeys: [],
        collections,
        automaticCollections: [],
        views,
        files: [],
        fileKeys,
        readerAction: null,
    };
}

/** How often, and how far apart, the server is asked whether it saved a message's run before it is given back. */
const ADMISSION_LOOKUPS = 3;
const ADMISSION_LOOKUP_DELAY_MS = 2_000;

/**
 * Whether the server saved run `runId`: in its chat's history, or for a new
 * chat the server may have named without the client hearing, by the run's id.
 * `unknown` when the lookup failed or the chat's history still reserves the
 * run without holding it.
 */
async function runOnServer(threadId: string | null, runId: string): Promise<{ found: 'saved' | 'absent' | 'unknown'; threadId?: string | null }> {
    try {
        if (!threadId) {
            const { run } = await agentRunService.getRun(runId);
            return run ? { found: 'saved', threadId: run.thread_id ?? null } : { found: 'absent' };
        }
        const history = await readAdmissionHistory(threadId);
        if (history.runs.some((run) => run.id === runId)) return { found: 'saved', threadId };
        const { activity } = history;
        return { found: activity.state === 'active' && (!activity.run_id || activity.run_id === runId) ? 'unknown' : 'absent' };
    } catch (error) {
        if (!threadId && (error as { status?: number } | null)?.status === 404) return { found: 'absent' };
        logger(`agentRuns: reading run ${runId} to settle an unsent message failed: ${error}`, 1);
        return { found: 'unknown' };
    }
}

/**
 * The server saved run `runId`, which the session took out of its chat (chat
 * `threadId`): the chat offers the user a refresh, as when the server has
 * newer messages, which loads it with the run. Only for the chat the session
 * still is, while it has nothing going (a message on its way would meet the
 * same difference at the server), and unless a load since shows the run
 * already. A new chat the server named without the session hearing it is
 * found in the chat lists.
 */
function markSavedElsewhere(session: RunSession, threadId: string | null | undefined, runId: string): void {
    if (!threadId || session.ended || session.store.get(currentThreadIdAtom) !== threadId || sessionBusy(session)) return;
    if (shownRun(session, runId)) return;
    session.store.set(threadConflictAtom, 'thread_tail_mismatch');
}

export class OutgoingMessages {
    /** Messages given back because they were not sent, kept for their chats with no window too. */
    readonly unsent: UnsentMessages;
    /** Every message followed, by send token, in the order they were sent. */
    private readonly records = new Map<string, OutgoingMessage>();
    /**
     * The chats given up (`giveUp`), numbered in order: a message whose
     * server lookup was out as its chat was given up goes to a new chat.
     */
    private readonly givenUp = new Map<string, { gone: GoneChat; seq: number }>();
    private giveUps = 0;
    private seq = 0;
    private disposed = false;

    /** `publishUnsent` is told where messages are kept whenever that changes. */
    constructor(private readonly host: OutgoingMessagesHost, publishUnsent: (kept: KeptUnsentMessage[]) => void) {
        this.unsent = new UnsentMessages(publishUnsent);
    }

    /** What the port of window `holder` reaches of `chat`'s messages. */
    forWindow(chat: MessageChat, holder: string): WindowMessages {
        return {
            begin: (draft) => this.begin(chat, holder, draft),
            beginEdit: (prompt) => this.begin(chat, holder, draftFromPrompt(prompt)),
            notInstalled: (token, inMessageBox, silent) => this.notInstalled(chat, token, inMessageBox, silent),
            goesOn: (token) => this.goesOn(token),
            cancel: (token) => {
                const message = this.onItsWay(token);
                if (message?.phase === 'preparing') message.ended = true;
            },
            keepUnsent: (draft, reason, silent) => this.keepUnsent(chat, draft, holder, reason, !silent),
        };
    }

    /** What `chat`'s session reaches of its messages. */
    forSession(chat: MessageChat): SessionMessages {
        return {
            goesOn: (token) => this.goesOn(token),
            refused: (token, title) => {
                const message = this.onItsWay(token);
                if (message) message.refusal = title;
            },
            installed: (token, runId, edited) => {
                const message = this.onItsWay(token);
                if (message) this.records.set(token, { ...message, phase: 'installed', runId, draft: edited ? draftFromPrompt(edited) : message.draft });
                this.host.release(chat, token);
            },
            pendingRunId: () => this.installedOf(chat)?.runId ?? null,
            admitted: (runId) => {
                const installed = this.installedOf(chat);
                if (installed && installed.runId === runId) this.records.delete(installed.token);
            },
            refusedByServer: (reason) => {
                const installed = this.installedOf(chat);
                if (!installed) return;
                // Certainly not saved: kept at once. Not also on the refused
                // run's card: its Retry would be refused too until the chat
                // is refreshed.
                this.records.delete(installed.token);
                this.keepUnsent(chat, installed.draft, installed.windowId, reason, true);
                removeRun(chat.session, installed.runId!);
            },
        };
    }

    /**
     * A retry replaced run `runId` of `chat` with `replacementRunId`: the
     * message on that run's card is on its way again, from the window that
     * retried it (`retrier`) when one did. An edit of it (`edited`) is a
     * message of its own instead, followed as a send is (`installed`).
     */
    retried(chat: MessageChat, runId: string, replacementRunId: string, retrier: string | null, edited: boolean): void {
        for (const message of [...this.records.values()]) {
            if (message.chat !== chat || message.phase !== 'card' || message.runId !== runId) continue;
            if (edited) this.records.delete(message.token);
            // On its way again: followed until the server admits it, or it
            // fails again and is on the replacement's card.
            else this.records.set(message.token, this.record(message.token, chat, 'installed', retrier ?? message.windowId, message.draft, replacementRunId));
        }
    }

    /**
     * Settle `chat`'s messages whose outcome is now known without the
     * server saying so: a run that failed before the server admitted it (its
     * message is on the run's card unless the server's history has it), a run
     * the user stopped meanwhile (likewise), a run taken out of the chat (not
     * sent), and a message whose window closed while preparing it, once the
     * session has nothing left to do (not sent).
     */
    settle(chat: MessageChat): void {
        const { session } = chat;
        const installed = this.installedOf(chat);
        const ended = installed ? installedRunEnd(session, installed.runId!) : null;
        if (installed && ended === 'removed') void this.giveBack(installed, true, null);
        else if (installed && ended) {
            // The session shows its failed run: the run's card, with Retry, is
            // where the message is, and nothing is said.
            const seen = ended === 'canceled' || [...chat.holders].some((holder) => !!this.host.viewer(holder));
            this.records.set(installed.token, { ...installed, phase: 'card', seen });
            logger(`agentRuns: a message of session ${session.id} failed before the server took it; its card keeps it`, 1);
        }
        if (sessionBusy(session)) return;
        for (const message of [...this.records.values()]) {
            if (message.chat !== chat) continue;
            // A card whose run left the chat with no retry of it (the chat's
            // saved history replaced what it showed): its message goes back.
            if (message.phase === 'card' && !shownRun(session, message.runId!)) void this.giveBack(message, true, null);
            else if (message.phase === 'preparing' && !message.windowId) {
                void this.giveBack(message, true, null);
                chat.holders.delete(message.token);
            }
        }
    }

    /**
     * `chat`'s runs are stopped from outside (a library left the searchable
     * scope, or the account changed): a message the server has yet to admit,
     * and one on a failed run's card, go back to their chat unless the server
     * has their run. Their runs leave the chat at once: a Retry would resend
     * what was read for them, and the message may be on its way back to the
     * box. A run the server turns out to have saved is shown once the user
     * refreshes the chat (`markSavedElsewhere`): nothing here moves a window
     * or reloads a chat.
     */
    stopped(chat: MessageChat, reason: string): void {
        const returned: OutgoingMessage[] = [];
        const installed = this.installedOf(chat);
        if (installed) returned.push(installed);
        for (const message of [...this.records.values()]) {
            if (message.chat !== chat || message.phase !== 'card') continue;
            if (stillUnsent(message)) returned.push(message);
            else this.records.delete(message.token);
        }
        // Each leaves its phase before any of their runs leaves the chat.
        for (const message of returned) {
            void this.giveBack(message, true, reason).then((savedIn) => markSavedElsewhere(chat.session, savedIn, message.runId!));
        }
        for (const message of returned) removeRun(chat.session, message.runId!);
    }

    /**
     * `chat`'s session ends without its failed runs: a message still on one's
     * card, not retried since, goes back to its chat; quietly when the user
     * saw it fail.
     */
    sessionEnds(chat: MessageChat): void {
        for (const message of [...this.records.values()]) {
            if (message.chat !== chat || message.phase !== 'card') continue;
            if (stillUnsent(message)) void this.giveBack(message, !message.seen, null);
            else this.records.delete(message.token);
        }
    }

    /** `chat`'s session left the registry: its messages are followed no longer. */
    drop(chat: MessageChat): void {
        for (const message of [...this.records.values()]) {
            if (message.chat === chat) this.records.delete(message.token);
        }
    }

    /**
     * A chat is deleted in this Zotero, or found deleted: it gives up its
     * messages that no message box holds (on their way, installed and not
     * admitted, on a failed run's card, kept for it, an edit not yet sent),
     * and they are kept for a new chat at once (`keepForNewChat`), in the
     * order they were sent. Everything of such a message in the chat ends
     * then: its record goes, so whatever still works on it goes no further
     * (`goesOn`); its run the server never admitted leaves the chat, so no
     * Retry of it remains. A message that comes back later goes to a new chat
     * too: one whose server lookup is out (`keepUnlessSaved`), or one that
     * comes back while the chat is gone or being deleted (`keepUnsent`).
     */
    giveUp(threadId: string, name: string | null, deletedHere: boolean): void {
        const gone = { threadId, name: name ?? this.host.chatOf(threadId)?.session.store.get(currentThreadNameAtom) ?? null, deletedHere };
        this.givenUp.set(threadId, { gone, seq: ++this.giveUps });
        const kept = this.unsent.list().find((message) => message.threadId === threadId);
        if (kept) this.keepForNewChat(kept.draft, kept.windowId, gone, threadId);
        for (const message of [...this.records.values()]) {
            if (message.chat.threadId !== threadId) continue;
            this.records.delete(message.token);
            if (isOnItsWay(message)) message.chat.holders.delete(message.token);
            else if (!stillUnsent(message)) continue;
            if (message.runId) removeRun(message.chat.session, message.runId);
            this.keepForNewChat(message.draft, message.windowId, gone);
        }
    }

    /**
     * The account changed: every message of the previous account goes, kept
     * or followed, with nothing said. A message still being prepared no
     * longer holds its session, which ends once nothing else does. One whose
     * server lookup is out is dropped when the answer comes (`keepUnlessSaved`).
     */
    forgetAll(): void {
        for (const message of [...this.records.values()]) {
            this.records.delete(message.token);
            const { session } = message.chat;
            if (isOnItsWay(message)) {
                message.chat.holders.delete(message.token);
                // Its run, installed but not admitted, leaves the chat too.
                if (message.runId && !session.ended) removeRun(session, message.runId);
            } else if (stillUnsent(message) && !session.ended) {
                removeRun(session, message.runId!);
            }
        }
        this.givenUp.clear();
        this.unsent.clear();
    }

    /**
     * Window `windowId` closes. Its messages whose run is installed go on. One
     * it was still preparing goes with the window, which prepared it: its
     * preparation ends with the window (`WindowLifetimes`), and its text is
     * given back once the session has nothing left to do (`settle`). Returns
     * whether the window had a message on its way.
     */
    windowClosing(windowId: string): boolean {
        let disowned = false;
        for (const message of this.records.values()) {
            if (!isOnItsWay(message) || message.windowId !== windowId) continue;
            message.windowId = null;
            if (message.phase === 'preparing') message.ended = true;
            disowned = true;
        }
        return disowned;
    }

    /** The messages on a failed run's card, for diagnostics: their chat, run and text. */
    listOnCards(): Array<{ threadId: string | null; sessionId: string; runId: string; content: string; seen: boolean }> {
        return [...this.records.values()].filter((message) => message.phase === 'card').map(({ chat, runId, draft, seen }) => ({
            threadId: chat.session.store.get(currentThreadIdAtom),
            sessionId: chat.session.id,
            runId: runId!,
            content: draft.content,
            seen,
        }));
    }

    /** The instance shuts down: nothing is followed or kept any more. */
    dispose(): void {
        this.disposed = true;
        this.records.clear();
        this.unsent.clear();
    }

    private record(token: string, chat: MessageChat, phase: Phase, windowId: string | null, draft: UnsentDraft, runId: string | null): OutgoingMessage {
        return { token, phase, chat, windowId, draft, runId, ended: false, refusal: null, seen: false };
    }

    private onItsWay(token: string): OutgoingMessage | undefined {
        const message = this.records.get(token);
        return message && isOnItsWay(message) ? message : undefined;
    }

    private installedOf(chat: MessageChat): OutgoingMessage | undefined {
        for (const message of this.records.values()) {
            if (message.chat === chat && message.phase === 'installed') return message;
        }
        return undefined;
    }

    private goesOn(token: string): boolean {
        const message = this.onItsWay(token);
        return !!message && !message.ended;
    }

    /**
     * Follow a message of window `holder` from the click: held until its run
     * is installed or it is not sent, since the window may show another chat
     * meanwhile.
     */
    private begin(chat: MessageChat, holder: string, draft: UnsentDraft): string {
        const token = `send:${++this.seq}`;
        this.records.set(token, this.record(token, chat, 'preparing', this.host.viewer(holder) ? holder : null, draft, null));
        chat.holders.add(token);
        return token;
    }

    /**
     * Message `token` ended before its run was installed. It is the window's
     * own to put back only while the instance still follows it, the window
     * shows its chat (`inMessageBox`), and its chat is not gone or going;
     * otherwise it is given back here.
     */
    private notInstalled(chat: MessageChat, token: string, inMessageBox: boolean, silent: boolean): NotInstalled {
        const message = this.records.get(token);
        const result: NotInstalled = { inMessageBox: false, refused: false };
        if (message?.phase === 'preparing') {
            result.refused = message.refusal !== null;
            result.inMessageBox = inMessageBox && !chatGoing(chat.session, message.chat.threadId);
            if (result.inMessageBox) this.records.delete(token);
            else void this.giveBack(message, !silent, message.refusal);
        }
        this.host.release(chat, token);
        return result;
    }

    /**
     * Give a message that was not sent back to its chat, telling the window
     * that sent it unless `notify` is false (the user stopped it, or saw it
     * fail on its card). Its record ends now. A message whose run was
     * installed may have reached the server: the server is asked for the run
     * first, and a run it saved is not given back. Resolves to the chat the
     * server saved its run in, when it did, else null.
     */
    private giveBack(message: OutgoingMessage, notify: boolean, reason: string | null): Promise<string | null> {
        this.records.delete(message.token);
        if (!message.runId) {
            this.keepUnsent(message.chat, message.draft, message.windowId, reason, notify);
            return Promise.resolve(null);
        }
        return this.keepUnlessSaved(message, reason, notify);
    }

    /**
     * Keep a message whose run may have reached the server, unless the
     * server has that run: the connection may have dropped after the server
     * took it, before the client heard. A new chat's run is looked up by its
     * id, since the server may have saved it before naming the chat here.
     */
    private async keepUnlessSaved(message: OutgoingMessage, reason: string | null, notify: boolean): Promise<string | null> {
        const { chat, draft, windowId, runId } = message;
        // Where the message goes, decided now: the session may be named
        // another chat by a later message while the server is asked.
        const threadId = chat.session.store.get(currentThreadIdAtom);
        const generation = Zotero.Beaver?.account?.getGeneration();
        const giveUpsBefore = this.giveUps;
        // Another account signed in meanwhile: its message is dropped.
        const current = () => !this.disposed && generation === Zotero.Beaver?.account?.getGeneration();
        // A lookup that fails, or a history that still holds the run's
        // reservation (its insert may be on its way), is no answer yet: the
        // server is asked again, a bounded number of times. With no answer
        // by then the message is given back anyway: losing what the user
        // typed is worse than the chance of it existing twice.
        for (let attempt = 0; attempt < ADMISSION_LOOKUPS; attempt++) {
            if (attempt > 0) await systemDelay(ADMISSION_LOOKUP_DELAY_MS);
            if (!current()) return null;
            const answer = await runOnServer(threadId, runId!);
            if (!current()) return null;
            if (answer.found === 'saved') return answer.threadId ?? threadId;
            if (answer.found === 'absent') break;
        }
        // Its chat was given up meanwhile, whatever became of it since.
        const givenUp = threadId ? this.givenUp.get(threadId) : undefined;
        if (givenUp && givenUp.seq > giveUpsBefore) this.keepForNewChat(draft, windowId, givenUp.gone);
        else this.keepUnsent(chat, draft, windowId, reason, notify, threadId);
        return null;
    }

    /**
     * Keep a message of `chat` that never got to the server, and, if
     * `notify`, tell the window that sent it. A window that shows the chat
     * takes it back into its message box (`UNSENT_MESSAGES_EVENT`). A message
     * of a chat deleted, being deleted or found gone by the operation that
     * gives it back goes to a new chat.
     */
    private keepUnsent(
        chat: MessageChat,
        draft: UnsentDraft,
        windowId: string | null,
        reason: string | null,
        notify = true,
        threadId: string | null = chat.session.store.get(currentThreadIdAtom),
    ): void {
        const { store } = chat.session;
        // The chat's name, while the session still is that chat.
        const threadName = store.get(currentThreadIdAtom) === threadId ? store.get(currentThreadNameAtom) : null;
        const gone = threadId ? chatGoing(chat.session, threadId) : null;
        if (threadId && gone) {
            this.keepForNewChat(draft, windowId, { threadId, name: threadName, deletedHere: gone === 'here' ? true : gone === 'elsewhere' ? false : null });
            return;
        }
        logger(`agentRuns: a message of session ${chat.session.id} was not sent; kept for ${threadId ?? 'a new chat'}`, 1);
        this.keepAndTell({ threadId, windowId, draft: threadId ? draft : { ...draft, sessionId: chat.session.id } }, notify ? { threadId, threadName, reason } : null);
    }

    /**
     * Keep a message whose chat was deleted (`gone`) for a new chat, as a
     * message typed in a new chat is kept: for the window that sent it while
     * that window is open, else for the next window that starts a new chat.
     * Its window is always told where it is: a window that moves to a new
     * chat because of the deletion takes it there, which closes the notice.
     * `from` is where the instance kept it until now.
     */
    private keepForNewChat(draft: UnsentDraft, windowId: string | null, gone: GoneChat, from?: string): void {
        logger(`agentRuns: a message of deleted chat ${gone.threadId} was not sent; kept for a new chat`, 1);
        this.keepAndTell({ threadId: null, windowId, draft: { ...draft, fromDeletedChat: true } }, {
            threadId: null,
            threadName: null,
            reason: null,
            deletedChat: { name: gone.name, deletedHere: gone.deletedHere },
        }, from);
    }

    /**
     * Keep `message` for its chat (`UnsentMessages.keep`), for the window that
     * sent it while that window is open, and tell that window `notice`. With
     * a notice, whichever window puts it back says why it is back.
     */
    private keepAndTell(message: UnsentMessage, notice: UnsentNotice | null, from?: string): void {
        const sender = message.windowId && this.host.viewer(message.windowId) ? message.windowId : null;
        const draft = notice ? { ...message.draft, notice: unsentWhy(notice.reason, notice.deletedChat) } : message.draft;
        this.unsent.keep({ ...message, windowId: sender, draft }, from);
        if (!sender || !notice) return;
        try {
            this.host.viewer(sender)!.messageNotSent(notice);
        } catch (error) {
            logger(`agentRuns: telling a window its message was not sent failed: ${error}`, 1);
        }
    }
}
