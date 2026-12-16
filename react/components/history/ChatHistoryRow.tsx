import React from 'react';
import { useAtomValue } from 'jotai';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';
import { draftThreadIdsAtom } from '../../atoms/threadList';
import HistoryRow, { type HistoryRowAction, type HistoryRowDensity } from '@beaver/agent-ui/primitives/HistoryRow';
import type { MenuItem } from '@beaver/agent-ui/primitives/ContextMenu';
import type { RenameField } from '../../hooks/useRenameField';
import type { ThreadData } from '../../atoms/threads';
import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import { useThreadRowMarks } from '../../atoms/runActivity';
import { formatCompactTime } from '../../utils/formatCompactTime';
import { formatTimeAgo } from '../../utils/formatTimeAgo';
import { highlightMatch } from '../../utils/highlightMatch';
import ThreadRowMark from '../ThreadRowMark';
import { DeleteIcon, EditIcon, PinIcon, PinOffIcon } from '../icons/icons';
import {
    copyChatLinkMenuItem,
    deleteChatMenuItem,
    openChatInBeaverWindow,
    openChatInWindowMenuItem,
    pinChatMenuItem,
    renameChatMenuItem,
} from './historyMenuItems';
import { menuDivider } from '../../utils/saveNoteMenu';

const UNNAMED_CHAT = 'Unnamed conversation';

// Marks a chat created in a different Zotero install. Always says "Zotero" —
// a bare "account" would read as the user's Beaver account, which never
// differs here. A mismatch always implies a different profile (see
// `isThreadInstanceMismatch`), so one label covers every case.
const FOREIGN_THREAD_LABEL = 'Other Zotero profile';
const FOREIGN_THREAD_TITLE = 'Created in a different Zotero account or profile';

export interface ChatHistoryRowProps {
    thread: ThreadData;
    density: HistoryRowDensity;
    /** `inline`: pin, rename and delete as icons; `menu`: a ⋯ button. */
    actions: 'menu' | 'inline';
    isCurrent: boolean;
    /** Search text to highlight in the title. */
    query?: string;
    pinPending: boolean;
    /** Shown in the separate Beaver window, where "Open in Beaver window" is moot. */
    inWindow?: boolean;
    /** Created in another Zotero profile (only listed while showing all profiles). */
    isForeign?: boolean;
    /** This row's title is being renamed. */
    renameField?: RenameField;
    renaming: boolean;
    onSelect: (thread: ThreadData) => void;
    onTogglePin: (thread: ThreadData) => void;
    onStartRename: (thread: ThreadData) => void;
    onRename: (thread: ThreadData, name: string) => void;
    onCancelRename: () => void;
    onDelete: (thread: ThreadData) => void;
}

/** One chat in a history list: the home footer, the chat list or the window sidebar. */
const ChatHistoryRow: React.FC<ChatHistoryRowProps> = ({
    thread,
    density,
    actions,
    isCurrent,
    query = '',
    pinPending,
    inWindow = false,
    isForeign = false,
    renameField,
    renaming,
    onSelect,
    onTogglePin,
    onStartRename,
    onRename,
    onCancelRename,
    onDelete,
}) => {
    const surfaceWindow = useSurfaceWindow();
    const hasDraft = useAtomValue(draftThreadIdsAtom).has(thread.id);
    const name = thread.name || UNNAMED_CHAT;
    const { status, unseen, words, attention } = useThreadRowMarks(thread);

    // The nav density has no age on the row: its date headings carry it.
    const age = density === 'compact' ? formatCompactTime(thread.updatedAt)
        : density === 'detailed' ? formatTimeAgo(thread.updatedAt)
        : null;
    const ariaLabel = [
        name,
        age,
        thread.isPinned && density !== 'nav' ? 'pinned' : null,
        hasDraft ? 'Draft reply' : null,
        ...words,
        isForeign ? FOREIGN_THREAD_TITLE : null,
    ].filter(Boolean).join(', ');

    const beginRename = () => {
        renameField?.begin(name);
        onStartRename(thread);
    };
    const menuItems = (): MenuItem[] => [
        renameChatMenuItem(beginRename),
        pinChatMenuItem(thread.isPinned, () => onTogglePin(thread), pinPending),
        menuDivider('chat-row-open-divider'),
        ...(!inWindow ? [openChatInWindowMenuItem(() => openChatInBeaverWindow(thread.id, surfaceWindow))] : []),
        copyChatLinkMenuItem(thread.id),
        menuDivider('chat-row-delete-divider'),
        deleteChatMenuItem(() => onDelete(thread)),
    ];

    const quickActions: HistoryRowAction[] | undefined = actions === 'inline' ? [
        { label: thread.isPinned ? 'Unpin chat' : 'Pin chat', icon: thread.isPinned ? PinOffIcon : PinIcon, onClick: () => onTogglePin(thread), loading: pinPending },
        { label: 'Rename chat', icon: EditIcon, onClick: beginRename },
        { label: 'Delete chat', icon: DeleteIcon, onClick: () => onDelete(thread), danger: true },
    ] : undefined;

    return (
        <HistoryRow
            density={density}
            name={name}
            nameContent={query ? highlightMatch(name, query) : undefined}
            ariaLabel={ariaLabel}
            className={attention ? 'thread-name-attention' : undefined}
            markers={hasDraft || status || unseen ? (
                <>
                    {hasDraft && (
                        <Tooltip content="Draft reply" singleLine anchorDisplay="inline-flex">
                            <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor"
                                strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className="thread-draft-icon" aria-hidden="true">
                                <path d="M8 2H3.5A1.5 1.5 0 0 0 2 3.5v9A1.5 1.5 0 0 0 3.5 14h9a1.5 1.5 0 0 0 1.5-1.5V8" />
                                <path d="m6 10 .6-2.6 5.8-5.8a1.4 1.4 0 0 1 2 2L8.6 9.4Z" />
                            </svg>
                        </Tooltip>
                    )}
                    <ThreadRowMark status={status} unseen={unseen} />
                </>
            ) : undefined}
            meta={density === 'compact' ? age : undefined}
            secondary={density === 'detailed' ? (
                <>
                    <span>{age}</span>
                    {isForeign && <span className="history-row-badge" title={FOREIGN_THREAD_TITLE}>{FOREIGN_THREAD_LABEL}</span>}
                </>
            ) : undefined}
            current={isCurrent}
            onOpen={() => onSelect(thread)}
            // Only where a click leaves the row in place: elsewhere it opens the
            // chat and the list goes away.
            onStartRename={density === 'nav' ? beginRename : undefined}
            rename={renaming ? { field: renameField, onCommit: next => onRename(thread, next), onCancel: onCancelRename } : null}
            menuItems={menuItems}
            menuLabel={`Actions for ${name}`}
            quickActions={quickActions}
            // Inline, only the pin button waits; a ⋯ row waits as a whole.
            busy={!quickActions && pinPending}
            rowAttributes={{ 'data-thread-id': thread.id }}
        />
    );
};

export default ChatHistoryRow;
