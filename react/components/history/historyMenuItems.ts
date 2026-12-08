/**
 * The menu entries of a chat, shared by every surface that acts on one: the
 * rows of the history lists (home footer, chat list, window sidebar) and the
 * open chat's header menu. Labels, icons and the destructive styling live
 * here, so the surfaces cannot drift apart.
 */

import type { MenuItem } from '@beaver/agent-ui/primitives/ContextMenu';
import { BeaverUIFactory } from '../../../src/ui/ui';
import { copyToClipboard } from '../../utils/clipboard';
import {
    DeleteIcon,
    EditIcon,
    LinkIcon,
    PictureInPictureIcon,
    PinIcon,
    PinOffIcon,
} from '../icons/icons';

export function renameChatMenuItem(onClick: () => void, disabled = false): MenuItem {
    return { label: 'Rename chat…', icon: EditIcon, onClick, disabled };
}

export function pinChatMenuItem(pinned: boolean, onClick: () => void, disabled = false): MenuItem {
    return { label: pinned ? 'Unpin chat' : 'Pin chat', icon: pinned ? PinOffIcon : PinIcon, onClick, disabled };
}

/**
 * Opens a stored chat in the separate Beaver window. A chat whose response is
 * still running there or here is refused with a message, shown in `win`.
 */
export function openChatInBeaverWindow(threadId: string, win: Window): void {
    void BeaverUIFactory.commandBeaverWindow('open-chat', { threadId })
        .then(result => { if (result?.message) win.alert(result.message); })
        .catch(Zotero.logError);
}

export function openChatInWindowMenuItem(onClick: () => void, overrides: Partial<MenuItem> = {}): MenuItem {
    return { label: 'Open in Beaver window', icon: PictureInPictureIcon, onClick, ...overrides };
}

export function copyChatLinkMenuItem(threadId: string | null): MenuItem {
    return {
        label: 'Copy link to chat',
        icon: LinkIcon,
        onClick: () => { if (threadId) void copyToClipboard(`zotero://beaver/thread/${threadId}`); },
        disabled: !threadId,
    };
}

export function deleteChatMenuItem(onClick: () => void, disabled = false): MenuItem {
    return { label: 'Delete chat…', icon: DeleteIcon, onClick, disabled, danger: true };
}
