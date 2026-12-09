import { useEffect, useState } from 'react';
import {
    LIBRARY_ACCESS_CHANGED_EVENT,
    type LibraryAccessSnapshot,
} from '../../../../../src/services/pdfRecovery/library/types';
import { tryGetWindowRuntime } from '../../../../runtime/windowRuntime';

const DISCONNECTED: LibraryAccessSnapshot = {
    connected: false,
    name: null,
    service: null,
    state: 'unknown',
    waiting: [],
    running: null,
    outcomes: {},
    details: {},
    dailyLimitReached: false,
    connectOutcome: null,
    activity: null,
    session: { total: 0, results: [], signedIn: false },
};

/** The user's library as the plugin publishes it: connected or not, its state, its queue and its papers' outcomes. */
export function useLibraryAccess(): LibraryAccessSnapshot {
    const [snapshot, setSnapshot] = useState<LibraryAccessSnapshot>(
        () => Zotero.Beaver?.pdfRecovery?.library?.snapshot() ?? DISCONNECTED,
    );
    useEffect(() => {
        setSnapshot(Zotero.Beaver?.pdfRecovery?.library?.snapshot() ?? DISCONNECTED);
        const runtime = tryGetWindowRuntime();
        if (!runtime) return;
        return Zotero.Beaver.runtime.subscribeWindow(runtime, LIBRARY_ACCESS_CHANGED_EVENT, (next: LibraryAccessSnapshot) => {
            if (next) setSnapshot(next);
        });
    }, []);
    return snapshot;
}
