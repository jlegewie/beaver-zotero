import React from 'react';
import { useAtomValue } from 'jotai';
import type { TableUpdateInput, TableUpdates } from '@beaver/agent-core/layouts/tableUpdates';
import type { TableRef } from '../../../src/services/artifacts/tableItemIdentity';
import { findTableUpdates } from '../../../src/services/artifacts/tableUpdates';
import { searchableLibraryIdsAtom } from '../../atoms/profile';
import { useLibraryChanges } from './tableTabData';

/**
 * The updates of the table `table` (`findTableUpdates`) as its tab or card
 * shows them; null for none, until first looked up, or while `paused`.
 *
 * Looked up again for every new `input` (callers derive one from each read
 * of the table, so every committed change to it counts), when the library
 * scope changes, and once a burst of library changes settles. No lookup
 * without input (`tableUpdateInput` is null when a table can have none;
 * callers pass null when the table cannot take any in), and none while
 * `paused` (a fill of the table runs and changes its rows). While a lookup
 * runs, the last answer for the same table stays on screen.
 *
 * What is shown is for display: Update looks the updates up again when
 * clicked and acts on that answer.
 */
export function useTableUpdates(table: TableRef | null, input: TableUpdateInput | null, paused = false): TableUpdates | null {
    const tableKey = table ? `${table.libraryID}/${table.key}` : '';
    const scope = useAtomValue(searchableLibraryIdsAtom);
    const [changed, setChanged] = React.useState(0);
    const active = !!tableKey && !!input && !paused;
    // A table without library sources only watches items (its rows'
    // attachments) and downloaded files; one with sources also watches what
    // changes their membership: collections (moved subcollections), saved
    // searches, tags.
    const watched: _ZoteroTypes.Notifier.Type[] = input?.sources.length
        ? ['item', 'collection-item', 'item-tag', 'collection', 'search']
        : ['item'];
    if (input?.without_document.length) watched.push('file');
    useLibraryChanges(active, watched, () => setChanged((n) => n + 1));
    const [answer, setAnswer] = React.useState<{ table: string; updates: TableUpdates | null } | null>(null);
    const tableRef = React.useRef(table);
    tableRef.current = table;

    React.useEffect(() => {
        const target = tableRef.current;
        if (!active || !target || !input) return;
        let live = true;
        const done = (updates: TableUpdates | null) => live && setAnswer({ table: tableKey, updates });
        findTableUpdates(target, input).then(done, () => done(null));
        return () => {
            live = false;
        };
    }, [active, tableKey, input, scope, changed]);

    if (!active || !answer || answer.table !== tableKey) return null;
    return answer.updates;
}
