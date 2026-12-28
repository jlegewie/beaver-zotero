/**
 * Messages known not to have been sent, kept for the chat they were typed in
 * until a window opens that chat (`take`). `OutgoingMessages` tracks each send
 * and decides when a message lands here. A window showing the chat takes its
 * message back at once (`UNSENT_MESSAGES_EVENT`). A message of a deleted chat
 * is kept for a new chat. Kept in memory for the instance's lifetime; an
 * account change drops them.
 */

import type { CollectionReference } from '@beaver/agent-core/types/zotero';
import type { ViewAttachment, QuoteAttachment } from '@beaver/agent-core/types/attachments/apiTypes';

/**
 * Published with `KeptUnsentMessage[]` whenever kept messages change. A window
 * showing a kept message's chat takes it into its message box, and a "Message
 * not sent" notice lasts while its message is kept.
 */
export const UNSENT_MESSAGES_EVENT = 'agent-runs:unsent';

/** A Zotero item reference in a draft. */
export interface UnsentItemRef {
    libraryId: number;
    key: string;
}

/** A message box's content as plain data, free of window objects. Pills and files are opaque composer types. */
export interface UnsentDraft {
    projectId?: string | null;
    content: string;
    pills: unknown[];
    items: UnsentItemRef[];
    /** Items the composer attached automatically (the selection), as `libraryId-key`. */
    automaticItemKeys: string[];
    collections: CollectionReference[];
    automaticCollections: CollectionReference[];
    views: ViewAttachment[];
    quotes?: QuoteAttachment[];
    files: unknown[];
    /** External file keys of a draft rebuilt from a sent message; the window resolves them. */
    fileKeys?: string[];
    readerAction: { item: UnsentItemRef; quoteId?: string; location?: unknown } | null;
    /** The text combines several messages (`mergeUnsentDrafts`); whoever restores it tells the user. */
    merged?: boolean;
    /** Typed in a since-deleted chat: it goes only into an empty new chat's box, never another chat's. */
    fromDeletedChat?: boolean;
    /**
     * New chat only: the session of the unnamed chat it was typed in. It may go
     * back into that chat's box; into another new chat's only while empty.
     */
    sessionId?: string;
    /** Set when the user was told it was not sent: the reason (`unsentWhy`, '' if unknown) shown when it is put back. */
    notice?: string;
    /** Kept for a new chat as its chat was deleted: the reason shown when it is put back is worded then (`restoredNotice`). */
    deletedChat?: UnsentNotice['deletedChat'];
}

/**
 * The reason shown when `draft` is put back: a deletion still unconfirmed
 * when the message was kept is named once it went through, and not at all if
 * it failed.
 */
export function restoredNotice(draft: UnsentDraft): string | undefined {
    const gone = draft.deletedChat;
    if (!gone) return draft.notice;
    return unsentWhy(null, deletionAsKnownNow(gone));
}

/** `deletedChat`, confirmed if its delete has gone through since it was recorded. */
export function deletionAsKnownNow(gone: NonNullable<UnsentNotice['deletedChat']>): NonNullable<UnsentNotice['deletedChat']> {
    return { ...gone, unconfirmed: !!gone.unconfirmed && !Zotero.Beaver?.presence?.isDeleted(gone.threadId) };
}

/** An unsent message with the chat and window it came from. */
export interface UnsentMessage {
    /** The chat it was typed in; null for a new chat the server never named. */
    threadId: string | null;
    /** The window that sent it, while that window is open. */
    windowId: string | null;
    draft: UnsentDraft;
}

/** Where a message is kept, as published to windows. */
export type KeptUnsentMessage = Pick<UnsentMessage, 'threadId' | 'windowId'>;

/** The notice a window gets for its own message that was not sent. */
export interface UnsentNotice {
    threadId: string | null;
    threadName: string | null;
    /** The refusal's title, when known. */
    reason: string | null;
    /**
     * Set when its chat was deleted and it is kept for a new chat (`threadId`
     * null): the chat's id and name, whether it was deleted in this Zotero
     * (null if unknown), and whether the deletion was still unconfirmed (a
     * delete here still under way, or one that failed).
     */
    deletedChat?: { threadId: string; name: string | null; deletedHere: boolean | null; unconfirmed?: boolean };
}

/** The notice's reason sentence, ending in a space; '' when unknown, or while the chat's deletion is unconfirmed. */
export function unsentWhy(reason: string | null, deletedChat?: UnsentNotice['deletedChat']): string {
    if (!deletedChat) return reason ? `${reason}. ` : '';
    if (deletedChat.unconfirmed) return '';
    const chat = deletedChat.name?.trim() ? `“${deletedChat.name.trim()}”` : 'The chat';
    return `${chat} was deleted${deletedChat.deletedHere === false ? ' on another device' : ''}. `;
}

/** Storage key: the chat id, or for a new chat the sending window. */
function keyOf(threadId: string | null, windowId: string | null): string {
    return threadId ?? `new:${windowId ?? ''}`;
}

type DraftText = Pick<UnsentDraft, 'content' | 'pills'>;

/** Keep the descriptors with their text when joining drafts in the instance or a window. */
export function mergeDraftText(earlier: DraftText, later: DraftText): DraftText {
    if (!later.content.trim() || earlier.content.trim() === later.content.trim()) {
        return { content: earlier.content, pills: earlier.pills };
    }
    if (!earlier.content.trim()) return { content: later.content, pills: later.pills };
    const prefix = earlier.content + '\n\n';
    const shifted = later.pills.map(pill =>
        pill && typeof pill === 'object' && 'offset' in pill && typeof pill.offset === 'number' && pill.offset >= 0
            ? { ...pill, offset: prefix.length + pill.offset }
            : pill);
    return { content: prefix + later.content, pills: [...earlier.pills, ...shifted] };
}

/** Merge two drafts: `later`'s text after `earlier`'s, attachments of both. */
export function mergeUnsentDrafts(earlier: UnsentDraft, later: UnsentDraft): UnsentDraft {
    const union = <T>(a: T[], b: T[], key: (value: T) => string): T[] => {
        const seen = new Set(a.map(key));
        return [...a, ...b.filter((value) => !seen.has(key(value)))];
    };
    const itemKey = (item: UnsentItemRef) => `${item.libraryId}-${item.key}`;
    const json = (value: unknown) => JSON.stringify(value);
    return {
        ...mergeDraftText(earlier, later),
        items: union(earlier.items, later.items, itemKey),
        automaticItemKeys: union(earlier.automaticItemKeys, later.automaticItemKeys, String),
        collections: union(earlier.collections, later.collections, json),
        automaticCollections: union(earlier.automaticCollections, later.automaticCollections, json),
        views: union(earlier.views, later.views, json),
        quotes: union(earlier.quotes ?? [], later.quotes ?? [], q => q.quote_id),
        files: union(earlier.files, later.files, json),
        fileKeys: union(earlier.fileKeys ?? [], later.fileKeys ?? [], String),
        readerAction: later.readerAction ?? earlier.readerAction,
        merged: !!earlier.merged || !!later.merged
            || (!!earlier.content.trim() && !!later.content.trim() && earlier.content.trim() !== later.content.trim()),
        fromDeletedChat: !!earlier.fromDeletedChat || !!later.fromDeletedChat,
        // Keep the session only when both were typed in it.
        sessionId: earlier.sessionId === later.sessionId ? later.sessionId : undefined,
        notice: later.notice ?? earlier.notice,
        deletedChat: later.deletedChat ?? earlier.deletedChat,
    };
}

export class UnsentMessages {
    private readonly messages = new Map<string, UnsentMessage>();

    /** `changed` receives the kept messages whenever they change. */
    constructor(private readonly changed: (kept: KeptUnsentMessage[]) => void) {}

    private publish(): void {
        this.changed(this.list().map(({ threadId, windowId }) => ({ threadId, windowId })));
    }

    /**
     * Keep `message` for its chat, merging it after any message already kept
     * there. `from` is the key it was kept under until now (a deleted chat);
     * it leaves that key in the same change.
     */
    keep(message: UnsentMessage, from?: string): void {
        if (from !== undefined) this.messages.delete(from);
        const key = keyOf(message.threadId, message.windowId);
        const kept = this.messages.get(key);
        this.messages.set(key, kept ? { ...message, draft: mergeUnsentDrafts(kept.draft, message.draft) } : message);
        this.publish();
    }

    /**
     * Remove and return the message kept for `threadId` as window `windowId`
     * opens it. For a new chat (null): the window's own, else one whose window
     * closed.
     */
    take(threadId: string | null, windowId: string): UnsentDraft | null {
        const key = this.keyFor(threadId, windowId);
        if (!key) return null;
        const draft = this.messages.get(key)!.draft;
        this.messages.delete(key);
        this.publish();
        return draft;
    }

    /** What `take` would return, without removing it. */
    peek(threadId: string | null, windowId: string): UnsentDraft | null {
        const key = this.keyFor(threadId, windowId);
        return key ? this.messages.get(key)!.draft : null;
    }

    private keyFor(threadId: string | null, windowId: string): string | null {
        const keys = threadId ? [threadId] : [keyOf(null, windowId), keyOf(null, null)];
        return keys.find((key) => this.messages.has(key)) ?? null;
    }

    /** A window closed: its new-chat message goes to the next window that starts a new chat. */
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
