import React from 'react';
import type { TableListEntry } from '../../../src/services/artifacts/tableLibrary';
import type { HistoryKind } from '../../atoms/historyKind';
import { useTablesForItem } from '../../hooks/useTableList';
import HistoryKindToggle from './HistoryKindToggle';
import TableHistoryRow from '../history/TableHistoryRow';
import RecentRowsPlaceholder from '../RecentRowsPlaceholder';
import Button from '@beaver/agent-ui/primitives/Button';

/** What the open tab shows, as the home footer names it ("For this file"). */
export type ContextNoun = 'file' | 'note' | 'table';

interface HistoryFooterContextProps {
    /** The open tab, when it is a file, note or table; null in the library. */
    noun: ContextNoun | null;
    /** Whether the rows are the open tab's own, not the recent ones. */
    related: boolean;
    /** Shown after the label, e.g. a refresh spinner. */
    trailing?: React.ReactNode;
}

/**
 * The home footer's note on what its rows are, beside the Chats and Tables
 * tabs: "For this file" when they are the open file's (note's, table's), and
 * "Recent" when the open tab has none and the recent ones stand in. Nothing in
 * the library, where the rows are always the recent ones. The tabs keep their
 * labels, so switching between them moves nothing.
 */
export const HistoryFooterContext: React.FC<HistoryFooterContextProps> = ({ noun, related, trailing }) => {
    const label = !noun ? null : related ? `For this ${noun}` : 'Recent';
    if (!label && !trailing) return null;
    return (
        <span className="recent-chats-context">
            {label && <span className="recent-chats-context-label truncate">{label}</span>}
            {trailing}
        </span>
    );
};

/** The rows the home footer's Tables view shows. */
export interface RecentTableRows {
    rows: TableListEntry[];
    /** Whether the rows are the open paper's tables, not the recent ones. */
    isRelated: boolean;
    /** Whether the open paper's tables are still being looked up. */
    lookingUp: boolean;
}

/**
 * The most recently changed tables, or, in a reader or note tab, the tables
 * the open paper is a row in. With none, it falls back to the recent tables,
 * as the chats view does.
 */
export function useRecentTableRows(
    tables: TableListEntry[] | null,
    lookup: { libraryId: number; keys: readonly string[] } | null,
    limit: number,
): RecentTableRows {
    const activeLookup = tables && tables.length > 0 ? lookup : null;
    const related = useTablesForItem(activeLookup);
    // Like the chats view, nothing is shown while the open paper's tables are
    // looked up, so the rows do not change under the pointer.
    const lookingUp = !!activeLookup && related === null;
    const isRelated = !!related && related.length > 0;
    const rows = (isRelated ? related : tables ?? []).slice(0, limit);
    return { rows, isRelated, lookingUp };
}

interface RecentTablesProps {
    /** The rows to show, from `useRecentTableRows`. */
    selection: RecentTableRows;
    /** Placeholder rows while the open paper's tables are looked up. */
    limit: number;
    /** Empty rows after the list, so the view keeps the Chats view's height. */
    spacerRows: number;
    /** The open tab, when it is a file, note or table. */
    contextNoun: ContextNoun | null;
    onKindChange: (kind: HistoryKind) => void;
    /** Opens the full list; `related` when the rows were the open file's tables. */
    onViewAll: (related: boolean) => void;
    faded?: boolean;
}

/** The home footer's Tables view; says when its rows are the open paper's. */
const RecentTables: React.FC<RecentTablesProps> = ({ selection, limit, spacerRows, contextNoun, onKindChange, onViewAll, faded }) => {
    const { rows, isRelated, lookingUp } = selection;
    return (
        <div className={`pt-2 recent-chats${faded ? ' recent-chats-faded' : ''}`}>
            <div className="recent-chats-header">
                <HistoryKindToggle kind="tables" onChange={onKindChange} icons className="recent-chats-label" />
                {/* Until the lookup answers, whether the rows are the tab's own is not known. */}
                <HistoryFooterContext noun={lookingUp ? null : contextNoun} related={isRelated} />
                <Button
                    variant="ghost-secondary"
                    // Which list it opens depends on the lookup.
                    disabled={lookingUp}
                    onClick={() => onViewAll(isRelated)}
                    style={{ padding: '0px' }}
                >
                    View All
                </Button>
            </div>
            {lookingUp ? (
                // Holds the rows' place, so the header does not move.
                <RecentRowsPlaceholder count={limit} />
            ) : rows.map(entry => (
                <TableHistoryRow key={`${entry.libraryID}/${entry.key}`} entry={entry} density="compact" />
            ))}
            <RecentRowsPlaceholder count={spacerRows} spacer />
        </div>
    );
};

export default RecentTables;
