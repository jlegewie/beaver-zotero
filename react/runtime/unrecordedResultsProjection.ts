import {
    UNRECORDED_RESULTS_EVENT,
    type UnrecordedResultsEvent,
} from '../../src/services/agentRuns/unrecordedResults';
import type { WindowRuntime } from '../../src/runtime/instance';
import { applyUnrecordedResultsEvent } from '../agents/agentActions';
import { store } from '../store';

/**
 * Show in this window what the instance keeps of writes whose results never
 * reached the server, as it publishes them. The subscription ends with the
 * window.
 */
export function attachUnrecordedResultsProjection(runtime: WindowRuntime): void {
    // The runtime delivers a copy of each event.
    Zotero.Beaver.runtime.subscribeWindow(runtime, UNRECORDED_RESULTS_EVENT, (event: UnrecordedResultsEvent) => {
        void applyUnrecordedResultsEvent(store.get, store.set, event);
    });
}
