import { useEffect, useMemo, useState } from 'react';
import { useAtomValue } from 'jotai';
import type { TableFillJobSnapshot } from '@beaver/agent-core/protocol/tableFillProtocol';
import type { TableRef } from '../../../../../src/services/artifacts/tableItemIdentity';
import { libraryScopeInitializedAtom, searchableLibraryIdsAtom } from '../../../../atoms/profile';
import { useTableFillJob } from '../../../../components/tables/TableFillControl';
import type { TableUpdates } from '@beaver/agent-core/layouts/tableUpdates';
import { useTableUpdates } from '../../../../components/tables/useTableUpdates';
import { resolveTableReceipt, resolveTableRef, subscribeTableChanges } from '../../tables';
import type { TableReceiptLive } from './tableReceipt';

/** A ref no table has, so the job hook can run before the key resolves. */
const NO_TABLE: TableRef = { libraryID: -1, key: '' };

export interface TableReceiptState {
    /** The local table, or null when its library is not on this device. */
    ref: TableRef | null;
    live: TableReceiptLive | undefined;
    job: TableFillJobSnapshot | null;
    /** The table's updates; null for none or until looked up. */
    updates: TableUpdates | null;
}

/**
 * The live state behind a table receipt: the table as it is now (re-read on
 * every change to it and to the library scope), its fill job, and its
 * updates.
 */
export function useTableReceiptState(key: string): TableReceiptState {
    const ref = useMemo(() => resolveTableRef(key), [key]);
    const [live, setLive] = useState<TableReceiptLive>();
    const job = useTableFillJob(ref ?? NO_TABLE);
    const searchableLibraryIds = useAtomValue(searchableLibraryIdsAtom);
    const scopeReady = useAtomValue(libraryScopeInitializedAtom);

    // Another table starts unread; a scope change keeps the row while it is read again.
    useEffect(() => setLive(undefined), [key]);
    // The library scope decides whether the table may be filled, so it is read
    // again when the scope changes, as on every change to the table.
    useEffect(() => {
        let active = true;
        let generation = 0;
        const refresh = async () => {
            const request = ++generation;
            const next = await resolveTableReceipt(key).catch(
                (): TableReceiptLive => ({ status: 'unavailable', reason: 'Table provider unavailable.' }),
            );
            if (active && generation === request) setLive(next);
        };
        const unsubscribeTable = subscribeTableChanges(key, () => void refresh());
        void refresh();
        return () => {
            active = false;
            unsubscribeTable();
        };
    }, [key, searchableLibraryIds, scopeReady]);

    // A table Beaver may not fill offers no Update, so nothing is looked up.
    const running = !!job && job.state !== 'done';
    // Only a table Beaver may fill now (its library searchable this moment,
    // not only when it was last read) is looked up.
    const fillable = live?.status === 'available' && !live.blocked && !!ref && searchableLibraryIds.includes(ref.libraryID);
    const updates = useTableUpdates(ref, fillable && live?.status === 'available' ? live.updateInput : null, running);

    return { ref, live, job, updates };
}
