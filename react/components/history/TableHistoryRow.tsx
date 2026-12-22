import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom, useStore } from 'jotai';
import HistoryRow, { type HistoryRowAction, type HistoryRowDensity } from '@beaver/agent-ui/primitives/HistoryRow';
import type { MenuItem } from '@beaver/agent-ui/primitives/ContextMenu';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import type { TableListEntry } from '../../../src/services/artifacts/tableLibrary';
import type { TableRef } from '../../../src/services/artifacts/tableItemIdentity';
import { deleteTable } from '../../../src/services/artifacts/tableStore';
import { isMainWindow } from '../../../src/runtime/navigation';
import { tableActionErrorMessage } from '../../../src/ui/tableDocumentActions';
import { userAtom } from '../../atoms/auth';
import { loadThreadAtom } from '../../atoms/threads';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import { threadPresenceAtom } from '../../runtime/threadProjection';
import { windowCommands } from '../../runtime/windowCommands';
import { useTableDetails } from '../../hooks/useTableList';
import { useTableFillJob } from '../tables/TableFillControl';
import { showTableInLibrary } from '../tables/tableWindowActions';
import { openTableForUser } from '../../host/zotero/tables';
import { notifyTableChatUnavailable } from '../../host/zotero/sourceActions';
import { formatCompactTime } from '../../utils/formatCompactTime';
import { formatTimeAgo } from '../../utils/formatTimeAgo';
import { highlightMatch } from '../../utils/highlightMatch';
import { BubbleChatQuestionIcon, ChattingIcon, DeleteIcon, LibraryIcon, TableIcon } from '../icons/icons';
import { menuDivider } from '../../utils/saveNoteMenu';

export interface TableHistoryRowProps {
    entry: TableListEntry;
    density: HistoryRowDensity;
    /** `inline`: open the chat (when one made the table), show in library and trash as icons; `menu`: a ⋯ button. */
    actions?: 'menu' | 'inline';
    /** Search text to highlight in the title. */
    query?: string;
    /**
     * After the table or the chat that made it opened, or the row showed a
     * notice that it could not. Notices show over the composer, so a list
     * drawn over it (the chat list overlay) closes here for it to be seen.
     */
    onDone?: () => void;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** Whether the element has been in view; true at once where there is no IntersectionObserver. */
function useSeen(ref: React.RefObject<HTMLElement | null>): boolean {
    const [seen, setSeen] = useState(false);
    useEffect(() => {
        const element = ref.current;
        const Observer = element?.ownerDocument?.defaultView?.IntersectionObserver;
        if (seen || !element) return;
        if (!Observer) {
            setSeen(true);
            return;
        }
        const observer = new Observer((records) => {
            if (records.some(record => record.isIntersecting)) {
                setSeen(true);
                observer.disconnect();
            }
        });
        observer.observe(element);
        return () => observer.disconnect();
    }, [ref, seen]);
    return seen;
}

/**
 * Asks to confirm, then moves the table to the Zotero trash, where it can be
 * restored. Reports a failure (a read-only library, a fill running) in `win`.
 */
async function confirmAndTrashTable(ref: TableRef, title: string, win: Window): Promise<boolean> {
    const buttonIndex = Zotero.Prompt.confirm({
        window: win,
        title: 'Move table to trash?',
        text: `“${title}” will be moved to the Zotero trash. You can restore it from there.`,
        button0: 'Move to Trash',
        button1: Zotero.Prompt.BUTTON_TITLE_CANCEL,
        defaultButton: 1,
    });
    if (buttonIndex !== 0) return false;
    try {
        await deleteTable(ref);
        return true;
    } catch (error) {
        win.alert(`The table could not be moved to the trash. ${tableActionErrorMessage(error, ref)}`);
        return false;
    }
}

/**
 * One stored table in a history list: the home footer, the chat list and the
 * separate window's sidebar.
 *
 * Title, item count and age, with a spinner while the table is filling. A
 * click opens the table. Its menu also opens the chat that made it (when a
 * chat did), shows it in the library, attaches it to a new question, and
 * moves it to the trash. A table whose files are not on this device shows
 * only its title and age, and opening it downloads them.
 */
const TableHistoryRow: React.FC<TableHistoryRowProps> = ({ entry, density, actions = 'menu', query = '', onDone }) => {
    const surfaceWindow = useSurfaceWindow();
    const store = useStore();
    const user = useAtomValue(userAtom);
    const loadThread = useSetAtom(loadThreadAtom);
    const currentThreadId = useAtomValue(currentThreadIdAtom);
    const ref = useMemo<TableRef>(() => ({ libraryID: entry.libraryID, key: entry.key }), [entry.libraryID, entry.key]);
    // Each row reads its table, so only once it has been on screen.
    const rowRef = useRef<HTMLElement | null>(null);
    const setRowElement = useCallback((element: HTMLElement | null) => { rowRef.current = element; }, []);
    const seen = useSeen(rowRef);
    const details = useTableDetails(entry, seen);
    const job = useTableFillJob(ref);

    const modified = new Date(entry.modified).toISOString();
    const count = details?.available ? plural(details.rows, 'item') : null;
    const filling = !!job && job.state !== 'done';
    // A deleted chat (here or found deleted on another device) is not offered.
    const presence = useAtomValue(threadPresenceAtom);
    const createdBy = details?.available ? details.threadId : null;
    const threadId = createdBy && !presence?.deleted.includes(createdBy) ? createdBy : null;

    const open = async (origin: Window) => {
        // The host reports a failure to the user.
        const outcome = await openTableForUser(ref, origin);
        onDone?.();
    };

    const openChat = async () => {
        if (!user || !threadId) return;
        // Already open: reveal the chat without reloading its history.
        if (threadId === currentThreadId) {
            onDone?.();
            return;
        }
        try {
            let identityFailed = false;
            const loaded = await loadThread({
                window: surfaceWindow, user_id: user.id, threadId,
                onIdentityError: () => { identityFailed = true; },
            });
            // Even if history failed, the session can show existing runs or Retry.
            if (loaded || store.get(currentThreadIdAtom) === threadId) onDone?.();
            else if (Zotero.Beaver.presence.getSnapshot().deleted.includes(threadId)) {
                notifyTableChatUnavailable();
                onDone?.();
            } else if (identityFailed) {
                notifyTableChatUnavailable('load');
                onDone?.();
            }
        } catch (error) {
            console.error('TableHistoryRow: error loading the chat:', error);
        }
    };

    // The separate window has no library: the most recent main window shows
    // it and comes forward.
    const showInLibrary = () => void showTableInLibrary(entry.itemID, isMainWindow(surfaceWindow) ? surfaceWindow : null);
    // This window's chat, with the table attached; the list closes for it.
    const askAbout = () => void windowCommands['ask-about-table']({ libraryID: entry.libraryID, key: entry.key });
    const trash = () => void confirmAndTrashTable(ref, entry.title, surfaceWindow);

    const menuItems = (): MenuItem[] => [
        { label: 'Open table', icon: TableIcon, onClick: () => void open(surfaceWindow) },
        ...(threadId ? [{ label: 'Open original chat', icon: ChattingIcon, onClick: () => void openChat() }] : []),
        menuDivider('table-row-open-divider'),
        { label: 'Show in library', icon: LibraryIcon, onClick: showInLibrary },
        { label: 'Ask Beaver about this table', icon: BubbleChatQuestionIcon, onClick: askAbout },
        menuDivider('table-row-trash-divider'),
        { label: 'Move table to trash…', icon: DeleteIcon, onClick: trash, danger: true },
    ];

    const quickActions: HistoryRowAction[] | undefined = actions === 'inline' ? [
        ...(threadId ? [{ label: 'Open original chat', icon: ChattingIcon, onClick: () => void openChat() }] : []),
        { label: 'Show in library', icon: LibraryIcon, onClick: showInLibrary },
        { label: 'Move table to trash', icon: DeleteIcon, onClick: trash, danger: true },
    ] : undefined;

    const age = density === 'compact' ? formatCompactTime(modified) : density === 'detailed' ? formatTimeAgo(modified) : null;
    const status = filling ? 'Filling' : null;
    const ariaLabel = [entry.title, count, age, status].filter(Boolean).join(', ');
    const fillMarker = filling && <span className="table-history-row-status" title="Filling"><Spinner size={10} /></span>;
    // Kept visible while the title truncates.
    const countMarker = count && <span className="table-history-row-count">({count})</span>;

    return (
        <HistoryRow
            density={density}
            name={entry.title}
            nameContent={query ? highlightMatch(entry.title, query) : undefined}
            ariaLabel={ariaLabel}
            markers={(density === 'compact' && countMarker) || fillMarker ? (
                <>
                    {density === 'compact' && countMarker}
                    {fillMarker}
                </>
            ) : undefined}
            meta={density === 'compact' ? age : density === 'nav' ? count : undefined}
            secondary={density === 'detailed' ? [age, count].filter(Boolean).join(' · ') : undefined}
            onOpen={(event) => void open(event.currentTarget.ownerDocument?.defaultView ?? surfaceWindow)}
            menuItems={menuItems}
            menuLabel={`Actions for ${entry.title}`}
            quickActions={quickActions}
            rowAttributes={{ 'data-table-key': entry.key }}
            rowRef={setRowElement}
        />
    );
};

export default TableHistoryRow;
