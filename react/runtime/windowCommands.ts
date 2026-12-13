import { isThreadListViewAtom } from "../atoms/ui";
import { getCredentialGeneration } from "@beaver/agent-core/transport/credentials";
import { searchableLibraryIdsAtom } from "../atoms/profile";
import { eventManager } from "../events/eventManager";

import {
    currentThreadIdAtom,
    activeRunAtom,
} from "@beaver/agent-core/run-state/atoms";
import {
    addItemToCurrentMessageItemsAtom,
    composerDraftAtom,
    hasComposerDraftAtom,
} from "../atoms/messageComposition";
import { loadThreadAtom } from "../atoms/threads";
import { threadNavigationSeqAtom } from "../atoms/threadNavigation";
import { stopFollowingMessageBox } from "../atoms/unsentMessages";
import { userIdAtom } from "../atoms/auth";
import { getHostWindow } from "./windowRuntime";
import { store } from "../store";

/** Resolve presentation waits on unload too: a closed window cannot fire its timers. */
function waitForSurface(win: Window, delay: number): Promise<void> {
    return new Promise((resolve) => {
        if (win.closed) return resolve();
        const done = () => {
            win.clearTimeout(timer);
            win.removeEventListener("unload", done);
            resolve();
        };
        win.addEventListener("unload", done, { once: true });
        const timer = win.setTimeout(done, delay);
    });
}

interface OpenChatRequest {
    threadId: string;
    /** An alert can be revoked between the click and dispatch in this renderer. */
    generation?: number;
}

/**
 * Open the persisted chat `threadId` in this window's chat view (with
 * `reveal`, open the sidebar first). Opening the same chat keeps the draft;
 * replacing a user-written draft for another chat asks first (automatic
 * selection attachments are not a draft). Nothing is replaced if the window
 * navigates, or, for another chat, if the user edits the draft, while it asks
 * or loads.
 */
async function openChat(request: OpenChatRequest, reveal: boolean) {
    if (!request.threadId) throw new Error("A persisted chat is required");
    const win = getHostWindow();
    const closing = () => win.closed || win.__beaverRuntime?.status === "closing";
    if (closing()) return { ok: false, canceled: true };
    const generation = getCredentialGeneration();
    if (request.generation !== undefined && request.generation !== generation) return { ok: false, canceled: true };
    if (reveal) {
        // Open the sidebar with its message box untouched.
        eventManager.dispatch("toggleChat", { forceOpen: true, skipAutoPopulate: true, keepDraft: true });
        await waitForSurface(win, 0);
        if (closing() || generation !== getCredentialGeneration()) return { ok: false, canceled: true };
    }
    const navigation = store.get(threadNavigationSeqAtom);
    const destination = store.get(currentThreadIdAtom);
    const sameChat = destination === request.threadId;
    let draftEdited = false;
    const unsubscribe = store.sub(composerDraftAtom, () => {
        draftEdited = true;
    });
    try {
        const current = () =>
            !closing() &&
            generation === getCredentialGeneration() &&
            navigation === store.get(threadNavigationSeqAtom) &&
            destination === store.get(currentThreadIdAtom);
        const canCommit = () => current() && (sameChat || !draftEdited);

        win.focus();
        store.set(isThreadListViewAtom, false);
        // Let the thread view replace the list and reveal the composer before the native prompt.
        await waitForSurface(win, 0);
        if (!current()) return { ok: false, canceled: true };
        eventManager.dispatch("focusInput", {});
        if (!canCommit()) return { ok: false, canceled: true };
        if (!sameChat && store.get(hasComposerDraftAtom)) {
            // The composer focus handler defers focus until its surface has mounted.
            await waitForSurface(win, 75);
            if (!canCommit()) return { ok: false, canceled: true };
            const choice = Zotero.Prompt.confirm({
                window: win,
                title: "Open chat",
                text: win.__beaverRuntime?.kind === "standalone"
                    ? "Discard the draft in the Beaver window and open this chat?"
                    : "Discard the draft in the Beaver sidebar and open this chat?",
                button0: "Discard draft and open",
                button1: "Cancel",
                defaultButton: 1,
            });
            if (choice !== 0) return { ok: false, canceled: true };
            // A discarded draft is not kept for its chat either.
            stopFollowingMessageBox();
            if (!canCommit()) return { ok: false, canceled: true };
        }
        // Never stops a response: the window views the opened chat's session.
        if (reveal && sameChat) return { ok: true, activeRunId: store.get(activeRunAtom)?.id ?? null };
        const loaded = await store.set(loadThreadAtom, {
            threadId: request.threadId,
            user_id: store.get(userIdAtom) ?? "",
            window: win,
            canCommit,
            preserveDraft: sameChat,
        });
        return loaded
            ? { ok: true, activeRunId: store.get(activeRunAtom)?.id ?? null }
            : { ok: false, canceled: true };
    } finally {
        unsubscribe();
    }
}

/** Commands cross renderer boundaries as persisted ids. */
export const windowCommands = {
    /**
     * Opens this window's chat with a stored table attached: "Ask Beaver"
     * from a table in its own window, which has no chat. A table in an
     * excluded library opens the chat without it.
     */
    "ask-about-table": async (request: { libraryID: number; key: string }) => {
        const win = getHostWindow();
        const item = Number.isInteger(request?.libraryID) && request?.key
            ? await Zotero.Items.getByLibraryAndKeyAsync(request.libraryID, request.key)
            : false;
        if (win.closed || win.__beaverRuntime?.status === "closing") return { ok: false, canceled: true };
        win.focus();
        // Only the table: the library selection is not part of this question.
        eventManager.dispatch("toggleChat", { forceOpen: true, skipAutoPopulate: true });
        // The chat history would cover the chat and its composer.
        store.set(isThreadListViewAtom, false);
        const attached = !!item && store.get(searchableLibraryIdsAtom).includes(item.libraryID);
        if (attached) await store.set(addItemToCurrentMessageItemsAtom, item);
        // The composer focus handler defers focus until its surface has mounted.
        win.setTimeout(() => eventManager.dispatch("focusInput", {}), 0);
        return { ok: true, attached };
    },

    /** Opens a chat in this window: "Open in Beaver window" from a chat's menu. */
    "open-chat": (request: OpenChatRequest) => openChat(request, false),

    /** Reveal a chat in this window, keeping an already shown chat in place. */
    "show-chat": (request: OpenChatRequest) => openChat(request, true),
};
