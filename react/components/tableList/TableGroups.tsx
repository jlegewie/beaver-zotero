import React from 'react';
import type { TableListEntry } from '../../../src/services/artifacts/tableLibrary';
import { groupByDate } from '../../utils/threadDateGroups';
import TableListRow from './TableListRow';

interface TableGroupsProps {
    tables: TableListEntry[];
    /** Search text highlighted in the titles. */
    query?: string;
    /** One group under this heading (a search's or filter's results) instead of date groups. */
    heading?: React.ReactNode;
    /** Class names of each group and its label, so the rows sit in the surrounding list's style. */
    groupClassName?: string;
    labelClassName: string;
    /** The rows' layout, matching the list's chat rows. */
    variant: 'list' | 'nav';
    onOpened?: () => void;
    onChatOpened?: () => void;
    /** After a row showed a notice; see {@link TableListRow}. */
    onNotice?: () => void;
}

/**
 * Tables in a history list, laid out like its chat rows: grouped by
 * the date of their last change, or, for a search's or filter's results,
 * under one heading. Used by the chat list overlay and the
 * separate window's sidebar.
 */
const TableGroups: React.FC<TableGroupsProps> = ({
    tables,
    query = '',
    heading,
    groupClassName,
    labelClassName,
    variant,
    onOpened,
    onChatOpened,
    onNotice,
}) => {
    const rows = (list: TableListEntry[]) => list.map(table => (
        <TableListRow
            key={`${table.libraryID}/${table.key}`}
            entry={table}
            query={query}
            onOpened={onOpened}
            onChatOpened={onChatOpened}
            onNotice={onNotice}
            variant={variant}
        />
    ));
    if (heading) {
        return <section className={groupClassName} aria-label="Matching tables">{heading}{rows(tables)}</section>;
    }
    return (
        <>
            {groupByDate(tables, table => new Date(table.modified).toISOString()).map(group => (
                <section key={group.label} className={groupClassName} aria-label={`${group.label} tables`}>
                    <div className={labelClassName}>{group.label}</div>
                    {rows(group.rows)}
                </section>
            ))}
        </>
    );
};

export default TableGroups;
