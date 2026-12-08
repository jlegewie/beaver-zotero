import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useAtomValue, useSetAtom } from 'jotai';
import type { TableListEntry } from '../../../src/services/artifacts/tableLibrary';
import type { TableRef } from '../../../src/services/artifacts/tableItemIdentity';
import { userAtom } from '../../atoms/auth';
import { loadThreadAtom } from '../../atoms/threads';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { useSurfaceWindow } from '../../runtime/SurfaceWindowContext';
import { threadPresenceAtom } from '../../runtime/threadProjection';
import { useTableDetails } from '../../hooks/useTableList';
import { useTableFillJob } from '../tables/TableFillControl';
import { openTableForUser } from '../../host/zotero/tables';
import { notifyTableChatUnavailable } from '../../host/zotero/sourceActions';
import { formatCompactTime } from '../../utils/formatCompactTime';
import { formatTimeAgo } from '../../utils/formatTimeAgo';
import { highlightMatch } from '../../utils/highlightMatch';
import { ChattingIcon, Icon } from '../icons/icons';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import Tooltip from '@beaver/agent-ui/primitives/Tooltip';

interface TableListRowProps {
    entry: TableListEntry;
    /** Search text to highlight in the title. */
    query?: string;
    /** After the table opened, e.g. to close the list it was picked from. */
    onOpened?: () => void;
    /** After the chat that made the table opened. */
    onChatOpened?: () => void;
    /**
     * After the row showed a notice (the table or its chat could not be
     * opened). Notices show over the composer, so a list drawn over it (the
     * chat list overlay) closes here for the notice to be seen.
     */
    onNotice?: () => void;
    /**
     * The layout, matching the chat rows beside it: the home footer's single
     * line with a compact age (`compact`), the chat list's two lines
     * with the age and count below the title (`list`), or the window sidebar's
     * single-line nav row (`nav`), whose date headings carry the age.
     */
    variant?: 'compact' | 'list' | 'nav';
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
 * One stored table in a history list: the home footer, the chat list and the
 * separate window's sidebar.
 *
 * Title, item count and age, with a spinner while the table is
 * filling. A click opens the table; the trailing
 * button opens the chat that created it, when a chat did. A table whose files
 * are not on this device shows only its title and age, and opening it
 * downloads them.
 */
const TableListRow: React.FC<TableListRowProps> = ({ entry, query = '', onOpened, onChatOpened, onNotice, variant = 'compact' }) => {
    const surfaceWindow = useSurfaceWindow();
    const user = useAtomValue(userAtom);
    const loadThread = useSetAtom(loadThreadAtom);
    const currentThreadId = useAtomValue(currentThreadIdAtom);
    const ref = useMemo<TableRef>(() => ({ libraryID: entry.libraryID, key: entry.key }), [entry.libraryID, entry.key]);
    const rowRef = useRef<HTMLDivElement | null>(null);
    const seen = useSeen(rowRef);
    // Each row reads its table, so only once it has been on screen.
    const details = useTableDetails(entry, seen);
    const job = useTableFillJob(ref);

    const age = formatCompactTime(new Date(entry.modified).toISOString());
    const count = details?.available ? plural(details.rows, 'item') : null;
    const filling = !!job && job.state !== 'done';
    // A deleted chat (here or found deleted on another device) has no button.
    const presence = useAtomValue(threadPresenceAtom);
    const createdBy = details?.available ? details.threadId : null;
    const threadId = createdBy && !presence?.deleted.includes(createdBy) ? createdBy : null;
    const status = filling ? 'Filling' : null;

    const open = async (event: React.SyntheticEvent) => {
        const origin = (event.currentTarget as Element).ownerDocument?.defaultView ?? surfaceWindow;
        // The host reports a failure to the user.
        const outcome = await openTableForUser(ref, origin);
        if ('error' in outcome) onNotice?.();
        else onOpened?.();
    };

    const openChat = async (event: React.MouseEvent) => {
        event.stopPropagation();
        if (!user || !threadId) return;
        // Already open: loading it again would ask to stop its response.
        if (threadId === currentThreadId) {
            onChatOpened?.();
            return;
        }
        try {
            const loaded = await loadThread({ window: surfaceWindow, user_id: user.id, threadId });
            if (loaded) onChatOpened?.();
            // Not loaded because it is gone (deleted here or on another
            // device); other refusals, such as declining to stop a response,
            // say so themselves.
            else if (Zotero.Beaver.presence.getSnapshot().deleted.includes(threadId)) {
                notifyTableChatUnavailable();
                onNotice?.();
            }
        } catch (error) {
            console.error('TableListRow: error loading the chat:', error);
        }
    };

    const ariaLabel = [entry.title, count, age, status].filter(Boolean).join(', ');
    const title = <span className="truncate" dir="auto">{highlightMatch(entry.title, query)}</span>;
    // Kept visible when the title truncates.
    const countLabel = count && <span className="table-list-row-count">({count})</span>;
    const statusMarker = filling && (
        <span className="table-list-row-status" title="Filling"><Spinner size={10} /></span>
    );
    const chatButton = (className: string) => threadId && (
        <Tooltip content="Open the chat that made this table" showArrow singleLine>
            <button
                type="button"
                className={`variant-ghost-secondary icon-only ${className}`}
                aria-label={`Open the chat that made ${entry.title}`}
                onClick={(event) => void openChat(event)}
            >
                <Icon icon={ChattingIcon} />
            </button>
        </Tooltip>
    );
    const rowProps = {
        ref: rowRef,
        role: 'button',
        tabIndex: 0,
        'data-table-key': entry.key,
        'aria-label': ariaLabel,
        onClick: (event: React.MouseEvent) => void open(event),
        onKeyDown: (event: React.KeyboardEvent) => {
            // Keys from the chat button keep their own activation.
            if (event.target !== event.currentTarget) return;
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                void open(event);
            }
        },
    };

    if (variant === 'list') {
        return (
            <div {...rowProps} className="thread-list-item table-list-row-list">
                <div className="flex-1 min-w-0">
                    <div className="thread-list-item-title">
                        <div className="thread-list-item-name truncate" dir="auto">{highlightMatch(entry.title, query)}</div>
                        {statusMarker}
                    </div>
                    <div className="thread-list-item-time">
                        {[formatTimeAgo(new Date(entry.modified).toISOString()), count].filter(Boolean).join(' · ')}
                    </div>
                </div>
                {threadId && <div className="thread-list-item-actions">{chatButton('scale-11')}</div>}
            </div>
        );
    }

    if (variant === 'nav') {
        return (
            <div ref={rowRef} className={`beaver-window-nav-row${threadId ? '' : ' table-list-row-nav-plain'}`} data-table-key={entry.key}>
                <button
                    type="button"
                    className="beaver-window-nav-button beaver-window-nav-row-button"
                    aria-label={ariaLabel}
                    title={entry.title}
                    onClick={(event) => void open(event)}
                >
                    <span className="beaver-window-nav-row-name table-list-row-nav-name">
                        {title}
                        {statusMarker}
                        {countLabel}
                    </span>
                </button>
                {threadId && <div className="beaver-window-nav-row-actions">{chatButton('beaver-window-nav-row-menu')}</div>}
            </div>
        );
    }

    return (
        <div {...rowProps} className="table-list-row">
            <span className="table-list-row-title">
                <span className="table-list-row-name truncate" dir="auto">{highlightMatch(entry.title, query)}</span>
                {countLabel}
                {statusMarker}
            </span>
            <span className="table-list-row-meta">{age}</span>
        </div>
    );
};

export default TableListRow;
