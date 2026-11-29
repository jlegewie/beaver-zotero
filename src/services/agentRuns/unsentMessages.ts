/**
 * Messages the server never took, kept for the chat they were typed in.
 *
 * A message goes out in the chat it was typed in, also when the window that
 * sent it shows another chat by the time it can go. When it cannot be sent
 * (the chat is busy or changed elsewhere, too many chats are working, its
 * connection failed before the server took it), its text and attachments go
 * back to that chat's message box. Only a message known not to have been sent
 * is kept here: the registry follows each send until its outcome is known
 * (`OutgoingMessages`). A window that shows the chat takes them back at
 * once (`UNSENT_MESSAGES_EVENT`). Otherwise the instance keeps them here, with
 * no window too, until a window opens the chat (`take`), and tells the window
 * that sent the message. A message whose chat is deleted is kept for a new chat
 * instead, as a message typed in a new chat is.
 *
 * Kept in memory for the instance's lifetime; an account change drops them.
 */

import type { CollectionReference } from '@beaver/agent-core/types/zotero';
import type { ViewAttachment } from '@beaver/agent-core/types/attachments/apiTypes';

/**
 * The event windows subscribe to for where messages are kept
 * (`KeptUnsentMessage[]`): a window that shows the chat of a kept message
 * takes it into its message box, and a window's "Message not sent" notice
 * lasts while the message it is about is kept.
 */
export const UNSENT_MESSAGES_EVENT = 'agent-runs:unsent';

/** A Zotero item a draft carries, by reference. */
export interface UnsentItemRef {
    libraryId: number;
    key: string;
}

/**
 * A message box's content as plain data: what a window reads from its
 * composer, without window objects. Pills and file records are the
 * composer's own types, opaque here.
 */
export interface UnsentDraft {
    content: string;
    pills: unknown[];
    items: UnsentItemRef[];
    /** Items the composer attached by itself (the selection), by `libraryId-key`. */
    automaticItemKeys: string[];
    collections: CollectionReference[];
    automaticCollections: CollectionReference[];
    views: ViewAttachment[];
    files: unknown[];
    /** External files by key, for a draft rebuilt from a sent message (its window looks them up). */
    fileKeys?: string[];
    readerAction: { item: UnsentItemRef; selection: unknown; location?: unknown } | null;
    /**
     * Its text joins the texts of more than one message (`mergeUnsentDrafts`,
     * or a message put back next to text already in a box): whoever restores
     * it tells the user.
     */
    merged?: boolean;
    /**
     * It was typed in a chat that was deleted since: it goes only into the
     * box of a new chat with nothing in it, never into another chat's.
     */
    fromDeletedChat?: boolean;
    /**
     * For a new chat: the session of the unnamed chat it was typed in, whose
     * message box it may go back to; any other only while it is empty.
     */
    sessionId?: string;
    /**
     * The user was told it was not sent: whoever puts it back says it is
     * back, after this reason (`unsentWhy`, '' when none is known).
     */
    notice?: string;
}

/** An unsent message: its draft, and the chat and window it came from. */
export interface UnsentMessage {
    /** The chat it was typed in; null for a new chat the server never named. */
    threadId: string | null;
    /** The window that sent it, while that window is open. */
    windowId: string | null;
    draft: UnsentDraft;
}

/** Where a message is kept, as windows are told it. */
export type KeptUnsentMessage = Pick<UnsentMessage, 'threadId' | 'windowId'>;

/** What a window is told about a message of its own that was not sent. */
export interface UnsentNotice {
    threadId: string | null;
    threadName: string | null;
    /** Why, when known (the refusal's title). */
    reason: string | null;
    /**
     * The chat it was typed in was deleted, so it is kept for a new chat
     * (`threadId` null): that chat's name, and whether it was deleted in this
     * Zotero (null when not known).
     */
    deletedChat?: { name: string | null; deletedHere: boolean | null };
}

/** Why a message was not sent, as its notices word it, ending in a space; '' when not known. */
export function unsentWhy(reason: string | null, deletedChat?: UnsentNotice['deletedChat']): string {
    if (!deletedChat) return reason ? `${reason}. ` : '';
    const chat = deletedChat.name?.trim() ? `“${deletedChat.name.trim()}”` : 'The chat';
    return `${chat} was deleted${deletedChat.deletedHere === false ? ' on another device' : ''}. `;
}

/** Where a message is kept: under its chat, or for a new chat under the window that sent it. */
function keyOf(threadId: string | null, windowId: string | null): string {
    return threadId ?? `new:${windowId ?? ''}`;
}

/** Both drafts in one: `later`'s text after `earlier`'s, attachments of both. */
export function mergeUnsentDrafts(earlier: UnsentDraft, later: UnsentDraft): UnsentDraft {
    const union = <T>(a: T[], b: T[], key: (value: T) => string): T[] => {
        const seen = new Set(a.map(key));
        return [...a, ...b.filter((value) => !seen.has(key(value)))];
    };
    const itemKey = (item: UnsentItemRef) => `${item.libraryId}-${item.key}`;
    const json = (value: unknown) => JSON.stringify(value);
    return {
        // The same message kept twice is one.
        content: earlier.content.trim() === later.content.trim()
            ? earlier.content
            : [earlier.content, later.content].filter((text) => text.trim()).join('\n\n'),
        pills: [...earlier.pills, ...later.pills],
        items: union(earlier.items, later.items, itemKey),
        automaticItemKeys: union(earlier.automaticItemKeys, later.automaticItemKeys, String),
        collections: union(earlier.collections, later.collections, json),
        automaticCollections: union(earlier.automaticCollections, later.automaticCollections, json),
        views: union(earlier.views, later.views, json),
        files: union(earlier.files, later.files, json),
        fileKeys: union(earlier.fileKeys ?? [], later.fileKeys ?? [], String),
        readerAction: later.readerAction ?? earlier.readerAction,
        merged: !!earlier.merged || !!later.merged
            || (!!earlier.content.trim() && !!later.content.trim() && earlier.content.trim() !== later.content.trim()),
        fromDeletedChat: !!earlier.fromDeletedChat || !!later.fromDeletedChat,
        // Its own chat's only when both were typed there.
        sessionId: earlier.sessionId === later.sessionId ? later.sessionId : undefined,
        notice: later.notice ?? earlier.notice,
    };
}

export class UnsentMessages {
    private readonly messages = new Map<string, UnsentMessage>();

    /** `changed` is told where messages are kept whenever that changes. */
    constructor(private readonly changed: (kept: KeptUnsentMessage[]) => void) {}

    private publish(): void {
        this.changed(this.list().map(({ threadId, windowId }) => ({ threadId, windowId })));
    }

    /**
     * Keep `message` for its chat; one already kept there gets this one's
     * text after its own. `from`: where it was kept until now (a chat that
     * was deleted), which it leaves in the same change.
     */
    keep(message: UnsentMessage, from?: string): void {
        if (from !== undefined) this.messages.delete(from);
        const key = keyOf(message.threadId, message.windowId);
        const kept = this.messages.get(key);
        this.messages.set(key, kept ? { ...message, draft: mergeUnsentDrafts(kept.draft, message.draft) } : message);
        this.publish();
    }

    /**
     * Take the message kept for `threadId`, as window `windowId` opens it. For
     * a new chat (null): the window's own, else one whose window has closed.
     */
    take(threadId: string | null, windowId: string): UnsentDraft | null {
        const key = this.keyFor(threadId, windowId);
        if (!key) return null;
        const draft = this.messages.get(key)!.draft;
        this.messages.delete(key);
        this.publish();
        return draft;
    }

    /** The message `take` would take, left in place. */
    peek(threadId: string | null, windowId: string): UnsentDraft | null {
        const key = this.keyFor(threadId, windowId);
        return key ? this.messages.get(key)!.draft : null;
    }

    private keyFor(threadId: string | null, windowId: string): string | null {
        const keys = threadId ? [threadId] : [keyOf(null, windowId), keyOf(null, null)];
        return keys.find((key) => this.messages.has(key)) ?? null;
    }

    /** A window closed: what it kept for a new chat goes to the next window that starts one. */
    windowClosed(windowId: string): void {
        const own = this.messages.get(keyOf(null, windowId));
        if (own) {
            this.messages.delete(keyOf(null, windowId));
            this.keep({ ...own, windowId: null });
        }
        let changed = false;
        for (const [key, message] of this.messages) {
            if (message.windowId !== windowId) continue;
            this.messages.set(key, { ...message, windowId: null });
            changed = true;
        }
        if (changed) this.publish();
    }

    list(): UnsentMessage[] {
        return [...this.messages.values()];
    }

    clear(): void {
        if (!this.messages.size) return;
        this.messages.clear();
        this.publish();
    }
}
