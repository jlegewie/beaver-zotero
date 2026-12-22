/**
 * Tracks each message a window sends until its outcome is known. A message
 * stays in the chat it was typed in, even after its window shows another chat
 * or closes. One record per send token, in one phase at a time:
 *
 * - `preparing`: the window claims the chat, resolves slash actions and
 *   assembles the message; the record holds the session meanwhile.
 * - `installed`: its run is installed but not yet admitted by the server. A
 *   session runs one message at a time, so a chat has at most one.
 * - `card`: its run failed or was stopped before admission and the session
 *   still shows it; the run's card (with Retry) holds the message.
 *
 * The record ends when the server admits the message, or when it is given back
 * (`giveBack`) into `unsent` (`UnsentMessages`) once the server has no record
 * of its run. Deleting a chat moves its messages to a new chat (`giveUp`); an
 * account change drops them all (`forgetAll`).
 */

import { activeRunAtom, currentThreadIdAtom, currentThreadNameAtom, threadRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { agentRunService } from '@beaver/agent-core/transport/agentService';
import { logger } from '@beaver/agent-core/platform/logger';
import type { AgentRun } from '@beaver/agent-core/agents/types';
import { isSharedAttachment, type MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import { resolveLibraryRef } from '../../utils/libraryIdentity';
import { systemDelay } from '../../utils/systemTimers';
import { copyIn } from './copyIn';
import type { RunSession } from './runSession';
import type { RunViewer } from './runViewer';
import { sessionBusy } from './sessionPort';
import { readAdmissionHistory, threadConflictAtom } from './threadAdmission';
import { UnsentMessages, unsentWhy, type KeptUnsentMessage, type UnsentDraft, type UnsentMessage, type UnsentNotice } from './unsentMessages';

export interface Refusal {
    title: string;
    text: string;
}

/** The chat a message is sent in: its session's registry entry (`SessionEntry`). */
export interface MessageChat {
    readonly session: RunSession;
    /** The thread the registry indexes the session under. */
    readonly threadId: string | null;
    /** Holders of the session; a message being prepared holds it by its token. */
    readonly holders: Set<string>;
}

export interface OutgoingMessagesHost {
    /** The viewer of window `windowId`, while that window is attached. */
    viewer(windowId: string): RunViewer | null;
    /** Release the hold of `token` on `chat`'s session, which may then end (`InstanceAgentRuns.release`). */
    release(chat: MessageChat, token: string): void;
    /** The registry's session for `threadId`, if there is one. */
    chatOf(threadId: string): MessageChat | undefined;
}

/** A window's messages in one chat, as its port reaches them (`SessionPort.beginSend` etc.). */
export interface WindowMessages {
    /** Start tracking a message with the message box content; returns its token. */
    begin(draft: UnsentDraft): string;
    /** Start tracking an edited message (`SessionPort.beginEdit`); returns its token. */
    beginEdit(prompt: { content?: string; attachments?: MessageAttachment[]; pills?: UnsentDraft['pills'] }): string;
    /** The message ended before its run was installed (`SessionPort.sendNotInstalled`). */
    notInstalled(token: string, inMessageBox: boolean, silent: boolean): NotInstalled;
    /** Whether the message may still proceed (`SessionPort.sendGoesOn`). */
    goesOn(token: string): boolean;
    cancel(token: string): void;
    /** Keep a message that never reached the server for this chat (`SessionPort.keepUnsentMessage`). */
    keepUnsent(draft: UnsentDraft, reason: string | null, silent: boolean): void;
}

/** A message that ended before its run was installed. */
export interface NotInstalled {
    /** It is the window's to put back in its message box; otherwise the window must not restore it. */
    inMessageBox: boolean;
    /** The chat refused it and showed a notice saying why. */
    refused: boolean;
}

/** A chat's messages, as the session's run engine reaches them (`RunSession.hooks`). */
export interface SessionMessages {
    /** Whether message `token` may still proceed; a message its chat gave up may not. */
    goesOn(token: string): boolean;
    /** The chat refused message `token` before installing its run (`title`: its notice's title). */
    refused(token: string, title: string): void;
    /**
     * The run of message `token` is installed; the server may admit it from now
     * on. An edit passes its prompt as sent (`edited`), which may attach more
     * than the window began with.
     */
    installed(token: string, runId: string, edited?: { content?: string; attachments?: MessageAttachment[] }): void;
    /** The run of the chat's installed message, if it has one. */
    pendingRunId(): string | null;
    /** The server admitted run `runId`; if it is the installed message's run, that message is sent. */
    admitted(runId: string | null): void;
    /** The server refused the installed message (`reason` is shown in its notice); give it back to its chat. */
    refusedByServer(reason: string | null): void;
}

type Phase = 'preparing' | 'installed' | 'card';

/** A deleted chat: its name, and whether it was deleted in this Zotero (null: unknown). */
interface GoneChat {
    threadId: string;
    name: string | null;
    deletedHere: boolean | null;
}

interface OutgoingMessage {
    readonly token: string;
    readonly phase: Phase;
    readonly chat: MessageChat;
    /** The window that sent or retried it, while that window is open. */
    windowId: string | null;
    readonly draft: UnsentDraft;
    /** Its run, once installed; from then on the server may have admitted it. */
    readonly runId: string | null;
    /** `preparing`: the user stopped it or its window closed, so it must not proceed. */
    ended: boolean;
    /** `preparing`: the title of the chat's refusal notice (`SessionMessages.refused`). */
    refusal: string | null;
    /** `card`: the user saw the card (a window showed the chat when it failed, or the user stopped it). */
    readonly seen: boolean;
}

function isOnItsWay(message: OutgoingMessage): boolean {
    return message.phase === 'preparing' || message.phase === 'installed';
}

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

/** How an installed message's run ended before admission (failed, stopped, or removed from the chat); null otherwise. */
function installedRunEnd(session: RunSession, runId: string): 'error' | 'canceled' | 'removed' | null {
    const run = shownRun(session, runId);
    if (!run) return 'removed';
    return run.status === 'error' || run.status === 'canceled' ? run.status : null;
}

/**
 * Whether a card's message is still unsent: its run failed, was stopped, or
 * left the chat. A run the server turned out to have saved shows as finished.
 */
function stillUnsent(message: OutgoingMessage): boolean {
    return installedRunEnd(message.chat.session, message.runId!) !== null;
}

/**
 * Whether chat `threadId` is gone or going: being deleted in this Zotero
 * (`here`), found gone on the server by a session operation (`elsewhere`), or
 * recorded deleted (`deleted`); null otherwise.
 */
function chatGoing(session: RunSession, threadId: string | null): 'here' | 'elsewhere' | 'deleted' | null {
    if (!threadId) return null;
    const presence = Zotero.Beaver?.presence;
    if (presence?.isBeingDeleted(threadId)) return 'here';
    if (session.chatGoneOnServer?.threadId === threadId) return 'elsewhere';
    return presence?.isDeleted(threadId) ? 'deleted' : null;
}

/** Rebuild message box content from an edited prompt, so an edited retry is tracked like a fresh send. */
function draftFromPrompt(prompt: { content?: string; attachments?: MessageAttachment[] }, pills: UnsentDraft['pills'] = []): UnsentDraft {
    const items: UnsentDraft['items'] = [];
    const quotes: NonNullable<UnsentDraft['quotes']> = [];
    const collections: UnsentDraft['collections'] = [];
    const views: UnsentDraft['views'] = [];
    const fileKeys: string[] = [];
    const addItem = (ref: { library_ref?: string | null; library_id?: number | null }, key: string) => {
        const libraryId = resolveLibraryRef(ref);
        if (libraryId != null) items.push({ libraryId, key });
    };
    for (const attachment of prompt.attachments ?? []) {
        if (attachment.type === 'quote') quotes.push(copyIn(attachment));
        else if (attachment.type === 'collection') collections.push(copyIn(attachment));
        else if (attachment.type === 'saved_search' || attachment.type === 'special_collection') views.push(copyIn(attachment));
        else if (attachment.type === 'external_file') fileKeys.push(attachment.ext_key);
        else if (attachment.type === 'table') {
            // A table is the Zotero item its key names: `<library ref>-<item key>`.
            const split = attachment.reference.key.lastIndexOf('-');
            if (split > 0) addItem({ library_ref: attachment.reference.key.slice(0, split) }, attachment.reference.key.slice(split + 1));
        } else if (isSharedAttachment(attachment)) addItem(attachment, attachment.zotero_key);
    }
    return {
        content: prompt.content ?? '',
        pills,
        items,
        quotes,
        automaticItemKeys: [],
        collections,
        automaticCollections: [],
        views,
        files: [],
        fileKeys,
        readerAction: null,
    };
}

/** Lookups (count and spacing) of whether the server saved a message's run before giving the message back. */
const ADMISSION_LOOKUPS = 3;
const ADMISSION_LOOKUP_DELAY_MS = 2_000;

/**
 * Whether the server saved run `runId`, looked up in the chat's history or,
 * for a new chat (which the server may have named unheard), by run id.
 * `unknown` when the lookup failed or the history reserves the run without
 * holding it yet.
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
 * The server saved run `runId`, which the session removed from chat
 * `threadId`: flag a tail conflict so the chat offers a refresh that loads
 * the run. Only while the session is still that chat, is idle (a message on
 * its way would hit the same conflict at the server) and does not show the
 * run yet. A new chat the server named unheard shows up in the chat lists.
 */
function markSavedElsewhere(session: RunSession, threadId: string | null | undefined, runId: string): void {
    if (!threadId || session.ended || session.store.get(currentThreadIdAtom) !== threadId || sessionBusy(session)) return;
    if (shownRun(session, runId)) return;
    session.store.set(threadConflictAtom, 'thread_tail_mismatch');
}

export class OutgoingMessages {
    /** Messages given back unsent, kept for their chats even with no window open. */
    readonly unsent: UnsentMessages;
    private readonly records = new Map<string, OutgoingMessage>();
    /** Chats given up (`giveUp`), numbered so a lookup in flight across a give-up sends its message to a new chat. */
    private readonly givenUp = new Map<string, { gone: GoneChat; seq: number }>();
    private giveUps = 0;
    private seq = 0;
    private disposed = false;

    constructor(private readonly host: OutgoingMessagesHost, publishUnsent: (kept: KeptUnsentMessage[]) => void) {
        this.unsent = new UnsentMessages(publishUnsent);
    }

    forWindow(chat: MessageChat, holder: string): WindowMessages {
        return {
            begin: (draft) => this.begin(chat, holder, draft),
            beginEdit: (prompt) => this.begin(chat, holder, draftFromPrompt(prompt, prompt.pills)),
            notInstalled: (token, inMessageBox, silent) => this.notInstalled(chat, token, inMessageBox, silent),
            goesOn: (token) => this.goesOn(token),
            cancel: (token) => {
                const message = this.onItsWay(token);
                if (message?.phase === 'preparing') message.ended = true;
            },
            keepUnsent: (draft, reason, silent) => this.keepUnsent(chat, draft, holder, reason, !silent),
        };
    }

    forSession(chat: MessageChat): SessionMessages {
        return {
            goesOn: (token) => this.goesOn(token),
            refused: (token, title) => {
                const message = this.onItsWay(token);
                if (message) message.refusal = title;
            },
            installed: (token, runId, edited) => {
                const message = this.onItsWay(token);
                if (message) {
                    const draft = edited
                        ? draftFromPrompt(edited, edited.content === message.draft.content ? message.draft.pills : [])
                        : message.draft;
                    this.records.set(token, { ...message, phase: 'installed', runId, draft });
                }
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
                // Certainly not saved, so keep it now and drop the run: a Retry
                // on its card would be refused too until the chat is refreshed.
                this.records.delete(installed.token);
                this.keepUnsent(chat, installed.draft, installed.windowId, reason, true);
                removeRun(chat.session, installed.runId!);
            },
        };
    }

    /**
     * A retry replaced run `runId` with `replacementRunId`: the card's message
     * is `installed` again. An edited retry is tracked as a new message.
     */
    retried(chat: MessageChat, runId: string, replacementRunId: string, retrier: string | null, edited: boolean): void {
        for (const message of [...this.records.values()]) {
            if (message.chat !== chat || message.phase !== 'card' || message.runId !== runId) continue;
            if (edited) this.records.delete(message.token);
            else this.records.set(message.token, this.record(message.token, chat, 'installed', retrier ?? message.windowId, message.draft, replacementRunId));
        }
    }

    /**
     * Settle messages whose run reached a local end state, without the server
     * saying so: an installed run that failed or stopped moves to its card,
     * one removed from the chat is given back. Once the session is idle, cards
     * whose run left the chat and messages whose window closed while preparing
     * are given back too. Giving back a message whose run was installed still
     * asks the server first, and does not if the server's history has it
     * (`giveBack`).
     */
    settle(chat: MessageChat): void {
        const { session } = chat;
        const installed = this.installedOf(chat);
        const ended = installed ? installedRunEnd(session, installed.runId!) : null;
        if (installed && ended === 'removed') void this.giveBack(installed, true, null);
        else if (installed && ended) {
            // The failed run's card (with Retry) holds the message; no notice.
            const seen = ended === 'canceled' || [...chat.holders].some((holder) => !!this.host.viewer(holder));
            this.records.set(installed.token, { ...installed, phase: 'card', seen });
            logger(`agentRuns: a message of session ${session.id} failed before the server took it; its card keeps it`, 1);
        }
        if (sessionBusy(session)) return;
        for (const message of [...this.records.values()]) {
            if (message.chat !== chat) continue;
            // The card's run left the chat (saved history replaced it): give the message back.
            if (message.phase === 'card' && !shownRun(session, message.runId!)) void this.giveBack(message, true, null);
            else if (message.phase === 'preparing' && !message.windowId) {
                void this.giveBack(message, true, null);
                chat.holders.delete(message.token);
            }
        }
    }

    /**
     * `chat`'s runs were stopped from outside (library scope lost, account
     * change): the installed message and those on failed runs' cards are
     * given back unless the server has their run. Their runs leave the chat at
     * once, since a Retry would resend what was read for them. A run the
     * server did save appears once the user refreshes (`markSavedElsewhere`);
     * nothing here moves a window or reloads a chat.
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
        // Every record ends before any run leaves the chat.
        for (const message of returned) {
            void this.giveBack(message, true, reason).then((savedIn) => markSavedElsewhere(chat.session, savedIn, message.runId!));
        }
        for (const message of returned) removeRun(chat.session, message.runId!);
    }

    /** `chat`'s session ends: give back messages still on failed runs' cards, quietly if the user saw the card. */
    sessionEnds(chat: MessageChat): void {
        for (const message of [...this.records.values()]) {
            if (message.chat !== chat || message.phase !== 'card') continue;
            if (stillUnsent(message)) void this.giveBack(message, !message.seen, null);
            else this.records.delete(message.token);
        }
    }

    drop(chat: MessageChat): void {
        for (const message of [...this.records.values()]) {
            if (message.chat === chat) this.records.delete(message.token);
        }
    }

    /**
     * A chat was deleted: keep each of its messages that no message box holds
     * for a new chat, in send order. Their records end, so work on them stops
     * (`goesOn`), and their unadmitted runs leave the chat so no Retry
     * remains. Messages given back later go to a new chat too
     * (`keepUnlessSaved`, `keepUnsent`).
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
     * The account changed: drop every kept or tracked message silently, and
     * release the sessions they hold. A lookup in flight drops its message
     * when it returns (`keepUnlessSaved`).
     */
    forgetAll(): void {
        for (const message of [...this.records.values()]) {
            this.records.delete(message.token);
            const { session } = message.chat;
            if (isOnItsWay(message)) {
                message.chat.holders.delete(message.token);
                // An installed, unadmitted run leaves the chat too.
                if (message.runId && !session.ended) removeRun(session, message.runId);
            } else if (stillUnsent(message) && !session.ended) {
                removeRun(session, message.runId!);
            }
        }
        this.givenUp.clear();
        this.unsent.clear();
    }

    /**
     * Window `windowId` closes: its installed messages continue; one still
     * preparing ends (`WindowLifetimes`) and is given back once the session is
     * idle (`settle`). Returns whether the window had a message in flight.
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

    listOnCards(): Array<{ threadId: string | null; sessionId: string; runId: string; content: string; seen: boolean }> {
        return [...this.records.values()].filter((message) => message.phase === 'card').map(({ chat, runId, draft, seen }) => ({
            threadId: chat.session.store.get(currentThreadIdAtom),
            sessionId: chat.session.id,
            runId: runId!,
            content: draft.content,
            seen,
        }));
    }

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

    /** Track a message of window `holder`; it holds the session until its run is installed or it ends. */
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
     * otherwise, while the instance still follows it, it is given back here.
     */
    private notInstalled(chat: MessageChat, token: string, inMessageBox: boolean, silent: boolean): NotInstalled {
        const message = this.records.get(token);
        const result: NotInstalled = { inMessageBox: false, refused: false };
        if (message?.phase === 'preparing') {
            result.refused = message.refusal !== null;
            // A late callback can still claim the box after its window closed
            // while a busy session was waiting to return the draft.
            result.inMessageBox = message.windowId !== null && inMessageBox && !chatGoing(chat.session, message.chat.threadId);
            if (result.inMessageBox) this.records.delete(token);
            else void this.giveBack(message, !silent, message.refusal);
        }
        this.host.release(chat, token);
        return result;
    }

    /**
     * End a message's record and give it back to its chat, notifying the
     * sending window if `notify`. A message whose run was installed may have
     * reached the server, so the server is asked first and a saved run is not
     * given back. Resolves to the chat the server saved the run in, else null.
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
     * Keep a message unless the server has its run: the connection may have
     * dropped after the server took the run but before the client heard.
     */
    private async keepUnlessSaved(message: OutgoingMessage, reason: string | null, notify: boolean): Promise<string | null> {
        const { chat, draft, windowId, runId } = message;
        // Read the chat now: a later message may move the session to another
        // chat while the server is asked.
        const threadId = chat.session.store.get(currentThreadIdAtom);
        const generation = Zotero.Beaver?.account?.getGeneration();
        const giveUpsBefore = this.giveUps;
        const current = () => !this.disposed && generation === Zotero.Beaver?.account?.getGeneration();
        // A failed lookup, or a history that still reserves the run (its insert
        // may be in flight), is no answer: ask again a bounded number of times,
        // then give the message back anyway. Losing what the user typed is
        // worse than a possible duplicate.
        for (let attempt = 0; attempt < ADMISSION_LOOKUPS; attempt++) {
            if (attempt > 0) await systemDelay(ADMISSION_LOOKUP_DELAY_MS);
            if (!current()) return null;
            const answer = await runOnServer(threadId, runId!);
            if (!current()) return null;
            if (answer.found === 'saved') return answer.threadId ?? threadId;
            if (answer.found === 'absent') break;
        }
        const givenUp = threadId ? this.givenUp.get(threadId) : undefined;
        if (givenUp && givenUp.seq > giveUpsBefore) this.keepForNewChat(draft, windowId, givenUp.gone);
        else this.keepUnsent(chat, draft, windowId, reason, notify, threadId);
        return null;
    }

    /**
     * Keep a message of `chat` that never reached the server and, if `notify`,
     * tell the sending window. A message of a deleted or deleting chat goes to
     * a new chat.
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
        // The name is only known while the session is still that chat.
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
     * Keep a message of deleted chat `gone` for a new chat (the sending
     * window's while open, else the next window's) and always notify the
     * window. `from` is the key it was kept under until now.
     */
    private keepForNewChat(draft: UnsentDraft, windowId: string | null, gone: GoneChat, from?: string): void {
        logger(`agentRuns: a message of deleted chat ${gone.threadId} was not sent; kept for a new chat`, 1);
        this.keepAndTell({ threadId: null, windowId, draft: { ...draft, fromDeletedChat: true } }, {
            threadId: null,
            threadName: null,
            reason: null,
            deletedChat: {
                threadId: gone.threadId,
                name: gone.name,
                deletedHere: gone.deletedHere,
                // A delete here the server has not confirmed (under way, or failed).
                unconfirmed: gone.deletedHere !== false && !Zotero.Beaver?.presence?.isDeleted(gone.threadId),
            },
        }, from);
    }

    /**
     * Keep `message` for its chat (`UnsentMessages.keep`) and its sending
     * window while open, and send that window `notice`. With a notice,
     * whichever window puts the message back shows why.
     */
    private keepAndTell(message: UnsentMessage, notice: UnsentNotice | null, from?: string): void {
        const sender = message.windowId && this.host.viewer(message.windowId) ? message.windowId : null;
        const draft = notice
            ? { ...message.draft, notice: unsentWhy(notice.reason, notice.deletedChat), ...(notice.deletedChat ? { deletedChat: { ...notice.deletedChat } } : {}) }
            : message.draft;
        this.unsent.keep({ ...message, windowId: sender, draft }, from);
        if (!sender || !notice) return;
        try {
            this.host.viewer(sender)!.messageNotSent(notice);
        } catch (error) {
            logger(`agentRuns: telling a window its message was not sent failed: ${error}`, 1);
        }
    }
}
