import { getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { store } from '../store';
import { runActivityByThreadAtom } from '../atoms/runActivity';
import { getWindowRuntime } from '../runtime/windowRuntime';

/** Why a confirmed delete did not happen, for the user. */
function deleteFailureText(error: unknown): string {
    return (error as { code?: string } | null)?.code === 'thread_busy'
        ? 'This chat is still busy. Try again in a moment.'
        : 'Beaver could not delete this chat. Try again later.';
}

/**
 * Asks the user to confirm, then deletes the chat. A chat that is still
 * responding is stopped first, and the dialog says so. Every window that shows
 * the chat then opens a new one. Resolves to whether the chat was deleted.
 */
export async function confirmAndDeleteThread(threadId: string, win: Window): Promise<boolean> {
    const responding = store.get(runActivityByThreadAtom).has(threadId);
    const buttonIndex = Zotero.Prompt.confirm({
        window: win,
        title: 'Delete chat?',
        text: responding
            ? 'This chat is still responding. Deleting it stops the response and cannot be undone.'
            : 'Are you sure you want to delete this chat? This action cannot be undone.',
        button0: responding ? 'Stop and delete' : Zotero.Prompt.BUTTON_TITLE_YES,
        button1: responding ? Zotero.Prompt.BUTTON_TITLE_CANCEL : Zotero.Prompt.BUTTON_TITLE_NO,
        defaultButton: 1,
    });
    if (buttonIndex !== 0) return false;
    try {
        await Zotero.Beaver.threads.deleteThread(threadId, getWindowRuntime().id, getCredentialGeneration());
        return true;
    } catch (error) {
        console.error('Error deleting thread:', error);
        if (!win.closed) Zotero.alert(win, 'Chat not deleted', deleteFailureText(error));
        return false;
    }
}

/** Renames the chat. Blank names are ignored; failures are logged, not thrown. */
export async function renameThread(threadId: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!threadId || !trimmed) return;
    try {
        await Zotero.Beaver.threads.renameThread(threadId, trimmed);
    } catch (error) {
        console.error('Error renaming thread:', error);
    }
}

/**
 * Stops the chat's response from a chat list, as the Stop button inside that
 * chat would, without opening it. The instance stops it by its id, in
 * whichever window it shows, or none.
 */
export function stopChatFromList(threadId: string): void {
    void Zotero.Beaver?.agentRuns?.stopChat(threadId).catch((error: unknown) => {
        console.error('Error stopping chat:', error);
    });
}
