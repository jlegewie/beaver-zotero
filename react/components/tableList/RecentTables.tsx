import React from 'react';
import type { TableListEntry } from '../../../src/services/artifacts/tableLibrary';
import type { HistoryKind } from '../../atoms/historyKind';
import { useTablesForItem } from '../../hooks/useTableList';
import HistoryKindToggle from './HistoryKindToggle';
import TableListRow from './TableListRow';
import RecentRowsPlaceholder from '../RecentRowsPlaceholder';
import Button from '@beaver/agent-ui/primitives/Button';

interface RecentTablesProps {
    /** Every listed table, most recently changed first; not empty. */
    tables: TableListEntry[];
    /** Rows to show. */
    limit: number;
    /** The open file or note, when its library is searchable: its tables come first. */
    lookup: { libraryId: number; keys: readonly string[] } | null;
    onKindChange: (kind: HistoryKind) => void;
    /** Opens the full list; `related` when the rows were the open file's tables. */
    onViewAll: (related: boolean) => void;
    faded?: boolean;
}

/**
 * The home footer's Tables view: the most recently changed tables, or, in a
 * reader or note tab, the tables the open paper is a row in ("In 2 tables").
 * With none, it falls back to the recent tables, as the chats view does.
 */
const RecentTables: React.FC<RecentTablesProps> = ({ tables, limit, lookup, onKindChange, onViewAll, faded }) => {
    const related = useTablesForItem(lookup);
    // Like the chats view, nothing is shown while the open paper's tables are
    // looked up, so the rows do not change under the pointer.
    const lookingUp = !!lookup && related === null;
    const isRelated = !!related && related.length > 0;
    const rows = (isRelated ? related : tables).slice(0, limit);
    const tablesLabel = isRelated ? `In ${related.length} table${related.length === 1 ? '' : 's'}` : 'Tables';

    return (
        <div className={`pt-2 recent-chats${faded ? ' recent-chats-faded' : ''}`}>
            <div className="recent-chats-header">
                <HistoryKindToggle
                    kind="tables"
                    onChange={onKindChange}
                    tablesLabel={tablesLabel}
                    icons
                    className="recent-chats-label"
                />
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
                <TableListRow key={`${entry.libraryID}/${entry.key}`} entry={entry} />
            ))}
        </div>
    );
};

export default RecentTables;
