import React, { useState } from 'react';
import Button from '@beaver/agent-ui/primitives/Button';
import Spinner from '@beaver/agent-ui/icons/Spinner';
import { useAtomValue, useStore } from 'jotai';
import DraftGroup from './DraftGroup';
import { chatDraftsAtom } from '../../atoms/threadList';
import { currentThreadIdAtom, type ThreadData } from '../../atoms/threads';
import type { ThreadHistory } from '../../hooks/useThreadHistory';
import type { TableListEntry } from '../../../src/services/artifacts/tableLibrary';
import { groupByDate } from '../../utils/threadDateGroups';
import ChatLoadFailure from '../ChatLoadFailure';
import { HistoryKindHeading } from '../tableList/HistoryKindToggle';
import { useRenameField } from '../../hooks/useRenameField';
import ChatHistoryRow from './ChatHistoryRow';
import TableHistoryRow from './TableHistoryRow';

/**
 * Where the list is drawn: the chat list overlay over the sidebar (`overlay`,
 * two-line rows with inline actions) or the separate window's sidebar
 * (`nav`, one-line rows with a ⋯ menu).
 */
export type HistoryListVariant = 'overlay' | 'nav';

const STYLES = {
    overlay: { group: undefined, label: 'thread-group-header', density: 'detailed', actions: 'inline' },
    nav: { group: 'beaver-window-nav-group', label: 'beaver-window-nav-group-label', density: 'nav', actions: 'menu' },
} as const;

/** The chats from other Zotero profiles the list leaves out, and the way to show them. */
export interface HiddenChats {
    /** Explains the hidden chats when nothing else is listed. */
    explanation: string;
    showAll: () => void;
}

export interface HistoryListBodyProps {
    variant: HistoryListVariant;
    history: ThreadHistory;
    /** From `useHistoryListMode`. */
    mode: { combined: boolean; showChats: boolean; showTables: boolean };
    /** The tables to list (all, or the filtered item's), or null while they load. */
    tableSource: TableListEntry[] | null;
    /** `tableSource` matched by the typed search. */
    tableMatches: TableListEntry[];
    /** The item filter's label, when the list is filtered to an item. */
    filterLabel: string | null;
    sentinelRef: React.MutableRefObject<HTMLDivElement | null>;
    /** In the separate window: no "Open in Beaver window". */
    inWindow?: boolean;
    /** Whether a chat was created in another Zotero profile (listed only while showing all). */
    isForeign?: (thread: ThreadData) => boolean;
    /** Hidden chats from other profiles, when there are any to offer. */
    hiddenChats?: HiddenChats | null;
    /** After a chat was opened from the list. */
    onChatOpened?: () => void;
    /** After a table, or the chat that made it, was opened, or a row showed a notice. */
    onTableOpened?: () => void;
}

/**
 * The rows of a history list and its states: tables (by date while browsing
 * them, first under their own heading in a search's or filter's results),
 * pinned chats, chats by date, and the loading, error and empty states.
 * Shared by the chat list overlay and the separate window's sidebar, which
 * draw their own search field, tabs and filter around it.
 */
const HistoryListBody: React.FC<HistoryListBodyProps> = ({
    variant,
    history,
    mode,
    tableSource,
    tableMatches,
    filterLabel,
    sentinelRef,
    inWindow = false,
    isForeign,
    hiddenChats,
    onChatOpened,
    onTableOpened,
}) => {
    const store = useStore();
    const drafts = useAtomValue(chatDraftsAtom);
    const style = STYLES[variant];
    const { combined, showChats, showTables } = mode;
    const renameField = useRenameField();
    const [editingThreadId, setEditingThreadId] = useState<string | null>(null);

    const empty = (text: React.ReactNode, quiet = false) => variant === 'nav' ? (
        <div className={`beaver-window-nav-empty${quiet ? ' beaver-window-nav-empty-quiet' : ''}`}>{text}</div>
    ) : quiet ? (
        <div className="thread-empty-beside-tables font-color-tertiary text-sm">{text}</div>
    ) : (
        <div className="display-flex items-center justify-center py-6">
            <span className="font-color-tertiary text-sm">{text}</span>
        </div>
    );
    const spinner = (size: number) => variant === 'nav'
        ? <div className="beaver-window-nav-empty" role="status"><Spinner size={size} /></div>
        : <div className="display-flex items-center justify-center py-6" role="status"><Spinner size={size} /></div>;
    const group = (label: React.ReactNode, ariaLabel: string, rows: React.ReactNode, key?: string) => (
        <section key={key} className={style.group} aria-label={ariaLabel}>
            {typeof label === 'string' ? <div className={style.label}>{label}</div> : label}
            {rows}
        </section>
    );
    const kindHeading = (kind: 'chats' | 'tables') => <HistoryKindHeading kind={kind} className={style.label} />;

    const tableRows = (tables: TableListEntry[], query = '') => tables.map(table => (
        <TableHistoryRow
            key={`${table.libraryID}/${table.key}`}
            entry={table}
            density={style.density}
            actions={style.actions}
            query={query}
            onDone={onTableOpened}
        />
    ));

    const chatRow = (thread: ThreadData) => (
        <ChatHistoryRow
            key={thread.id}
            thread={thread}
            density={style.density}
            actions={style.actions}
            isCurrent={thread.id === history.currentThreadId}
            query={history.activeQuery}
            pinPending={history.isPinPending(thread.id)}
            inWindow={inWindow}
            isForeign={isForeign?.(thread) ?? false}
            renameField={renameField}
            renaming={editingThreadId === thread.id}
            onSelect={t => {
                // Even if history failed, the session may now show its
                // existing runs or a retry prompt. A declined load stays here.
                void history.selectThread(t).then(opened => {
                    if (opened || store.get(currentThreadIdAtom) === t.id) onChatOpened?.();
                });
            }}
            onTogglePin={history.togglePin}
            onStartRename={t => setEditingThreadId(t.id)}
            onRename={(t, name) => { setEditingThreadId(null); void history.renameThread(t.id, name); }}
            onCancelRename={() => setEditingThreadId(null)}
            onDelete={t => { void history.deleteThread(t.id); }}
        />
    );

    // What the list shows: browsing tables, or a search's or filter's
    // results, where matching tables come before the chats.
    const browsingTables = showTables && !combined;
    const tablesListed = combined && showTables && tableMatches.length > 0;
    // A filter's tables are still being looked up: nothing is "not found" yet.
    const tablesPending = combined && showTables && tableSource === null;

    if (browsingTables) {
        if (tableSource === null) return spinner(variant === 'nav' ? 16 : 18);
        if (!tableMatches.length) return empty(filterLabel ? `No tables related to ${filterLabel}` : 'No tables yet');
        return (
            <>
                {groupByDate(tableMatches, table => new Date(table.modified).toISOString()).map(dateGroup =>
                    group(dateGroup.label, `${dateGroup.label} tables`, tableRows(dateGroup.rows), dateGroup.label))}
            </>
        );
    }

    const { isLoading, activeQuery, view, pinnedThreads, groups } = history;
    const typedQuery = history.searchQuery.trim();
    const showChatDrafts = filterLabel === null && showChats;
    const firstMessages = showChatDrafts ? drafts.filter(({ threadId, message }) =>
        threadId === null && message.content.toLowerCase().includes(typedQuery.toLowerCase())) : [];
    // Absence from a list is not proof of deletion. Offer local recovery
    // only at the end of the unfiltered list, without changing the draft.
    const complete = showChatDrafts && !typedQuery && !activeQuery && view.status === 'ready' && !view.hasMore;
    const unlisted = complete ? drafts.filter(({ threadId }) => threadId &&
        !pinnedThreads.some(t => t.id === threadId) &&
        !groups.some(group => group.threads.some(t => t.id === threadId))) : [];
    // Pinned chats come from every known chat, not only this view's page.
    const hasRows = groups.length > 0 || pinnedThreads.length > 0;
    // Tables match as the user types; chats once the search settles. Until
    // then no chat result is "not found".
    const chatsSettled = !combined || (history.searchQuery === activeQuery && view.status === 'ready');
    const showEmpty = !isLoading && !firstMessages.length && !unlisted.length && !hasRows && !view.error && !tablesPending && chatsSettled;
    const noChatsLabel = combined && showTables
        ? (typedQuery ? 'No matching chats or tables' : `No chats or tables related to ${filterLabel}`)
        : activeQuery ? 'No matching chats' : filterLabel ? `No chats about ${filterLabel}` : null;
    // With tables listed, the chats' own empty result is one quiet line.
    const noChatsBesideTables = typedQuery ? 'No matching chats' : `No chats related to ${filterLabel}`;
    const noTablesLabel = typedQuery ? 'No matching tables' : `No tables related to ${filterLabel}`;
    const showAllLink = hiddenChats && (
        <>
            {' · '}
            <span
                role="button"
                tabIndex={0}
                className="font-color-accent-blue cursor-pointer"
                onClick={hiddenChats.showAll}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); hiddenChats.showAll(); } }}
            >
                Show all chats
            </span>
        </>
    );

    return (
        <>
            {showChatDrafts && (
                <DraftGroup drafts={firstMessages} density={style.density} onOpened={onChatOpened}
                    groupClass={style.group} labelClass={style.label} />
            )}
            {tablesListed && group(kindHeading('tables'), 'Matching tables', tableRows(tableMatches, history.searchQuery))}
            {tablesPending && group(kindHeading('tables'), 'Finding tables', spinner(14))}
            {combined && showTables && !showChats && !tablesListed && tableSource && empty(noTablesLabel)}
            {showChats && (
                <>
                    {pinnedThreads.length > 0 && group('Pinned', 'Pinned chats', pinnedThreads.map(chatRow))}
                    {combined ? (
                        groups.length > 0 && group(kindHeading('chats'), 'Matching chats', groups.flatMap(g => g.threads).map(chatRow))
                    ) : groups.map((dateGroup, index) => group(
                        variant === 'nav' && activeQuery && index === 0 ? 'Results' : dateGroup.label,
                        `${dateGroup.label} chats`,
                        dateGroup.threads.map(chatRow),
                        dateGroup.label,
                    ))}

                    {complete && (
                        <DraftGroup unlistedReplies drafts={unlisted} density={style.density} onOpened={onChatOpened}
                            groupClass={style.group} labelClass={style.label} />
                    )}

                    {view.error && !isLoading && (
                        <div className={variant === 'nav' ? 'px-2' : undefined}>
                            <ChatLoadFailure error={view.error} retry={history.reload} />
                        </div>
                    )}

                    {showEmpty && (tablesListed ? (
                        group(kindHeading('chats'), 'Matching chats', empty(<>{noChatsBesideTables}{showAllLink}</>, true))
                    ) : hiddenChats ? (
                        // With nothing else on screen the hidden chats are the
                        // whole story: the full explanation and the way out.
                        <div className="display-flex flex-col items-center justify-center gap-3 py-6 text-center px-3 mt-2">
                            <span className="font-color-primary font-semibold text-base">
                                {noChatsLabel ?? 'No chats on this Zotero profile'}
                            </span>
                            <span className="font-color-secondary text-base">{hiddenChats.explanation}</span>
                            <Button variant="outline" onClick={hiddenChats.showAll} type="button" className="mt-2">
                                Show all chats
                            </Button>
                        </div>
                    ) : empty(noChatsLabel ?? 'No chats yet'))}

                    {isLoading && !hasRows && spinner(variant === 'nav' ? 16 : 18)}

                    <div ref={sentinelRef} style={{ minHeight: view.hasMore ? 32 : 1 }}>
                        {isLoading && hasRows && (
                            <div className="display-flex items-center justify-center py-2" role="status" aria-label="Loading more chats">
                                <Spinner size={16} />
                            </div>
                        )}
                    </div>
                </>
            )}
        </>
    );
};

export default HistoryListBody;
