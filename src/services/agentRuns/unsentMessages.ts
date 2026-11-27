/**
 * Messages the server never took, kept for the chat they were typed in.
 *
 * A message goes out in the chat it was typed in, also when the window that
 * sent it shows another chat by the time it can go. When it cannot be sent
 * (the chat is busy or changed elsewhere, too many chats are working, its
 * connection failed before the server took it), its text and attachments go
 * back to that chat's message box. Only a message known not to have been sent
 * is kept here: the registry follows each send until its outcome is known
 * (`InstanceAgentRuns.beginSend`). A window that still shows the chat puts
 * them back at once. Otherwise the instance keeps them here, with no window
 * too, until a window opens the chat (`take`), and tells the window that sent
 * the message.
 *
 * Kept in memory for the instance's lifetime; an account change drops them.
 */

import type { CollectionReference } from '@beaver/agent-core/types/zotero';
import type { ViewAttachment } from '@beaver/agent-core/types/attachments/apiTypes';

/**
 * The event windows subscribe to for where messages are kept
 * (`KeptUnsentMessage[]`): a window's "Message not sent" notice lasts while
 * the message it is about is kept.
 */
export const UNSENT_MESSAGES_EVENT = 'agent-runs:unsent';

/** Where a message is kept, as windows are told it. */
export interface KeptUnsentMessage {
    threadId: string | null;
    windowId: string | null;
}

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
}

/** An unsent message: its draft, and the chat and window it came from. */
export interface UnsentMessage {
    /** The chat it was typed in; null for a new chat the server never named. */
    threadId: string | null;
    /** The window that sent it, while that window is open. */
    windowId: string | null;
    draft: UnsentDraft;
}

/** What a window is told about a message of its own that was not sent. */
export interface UnsentNotice {
    /** The session of the chat it was typed in: a window that views it shows that chat. */
    sessionId: string;
    threadId: string | null;
    threadName: string | null;
    /** Why, when known (the refusal's title). */
    reason: string | null;
    /** Put it back only if the window shows its chat, saying nothing: the user saw it fail. */
    quiet?: boolean;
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
    };
}

export class UnsentMessages {
    private readonly messages = new Map<string, UnsentMessage>();

    /** `changed` is told where messages are kept whenever that changes. */
    constructor(private readonly changed: (kept: KeptUnsentMessage[]) => void = () => {}) {}

    private publish(): void {
        this.changed(this.list().map(({ threadId, windowId }) => ({ threadId, windowId })));
    }

    /** Keep `message` for its chat; one already kept there gets this one's text after its own. */
    keep(message: UnsentMessage): void {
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

    /** The chat was deleted: the message kept for it goes. */
    forgetChat(threadId: string): void {
        if (this.messages.delete(threadId)) this.publish();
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
