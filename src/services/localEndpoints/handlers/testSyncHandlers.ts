/**
 * Dev-only HTTP handler for the Zotero sync-suppression (`syncPause`) module.
 *
 * Drives the real `src/services/syncPause` functions against the running
 * Zotero's `Zotero.Sync.Runner`, so live tests can confirm what unit tests can
 * only mock: that the runner API the module depends on exists (`delayIndefinite`,
 * the sync hold), and that the pause/resume round-trip works against the real
 * runner.
 *
 * Registered in `useHttpEndpoints.ts` under `/beaver/test/sync-pause`.
 *
 * Calls the plugin-owned service used by all renderers and library mutations.
 * Callers must release their diagnostic pause after testing (`resume` releases
 * at once; `schedule-resume` goes through the production debounce).
 */

import {
    pauseSyncForMutatingRun,
    scheduleResumeAfterRun,
    cancelScheduledResume,
    resumeSyncNow,
    isSyncPaused,
    RELEASE_DEBOUNCE_MS,
    SAFETY_IDLE_MS,
} from '../../syncPause';

type SyncPauseAction =
    | 'status'
    | 'pause'
    | 'resume'
    | 'schedule-resume'
    | 'cancel-resume'
    | 'probe-runner';

/** Snapshot of the live runner API contract + current module state. */
function snapshot() {
    const runner = typeof Zotero !== 'undefined' ? (Zotero as any).Sync?.Runner : null;
    const service = Zotero.Beaver?.syncPause;
    return {
        runner: {
            available: !!runner,
            delayIndefiniteAvailable: typeof runner?.delayIndefinite === 'function',
            delaySyncAvailable: typeof runner?.delaySync === 'function',
            clearSyncTimeoutAvailable: typeof runner?.clearSyncTimeout === 'function',
            setSyncTimeoutAvailable: typeof runner?.setSyncTimeout === 'function',
            syncInProgress: typeof runner?.syncInProgress === 'boolean' ? runner.syncInProgress : null,
        },
        paused: isSyncPaused(),
        hold: service?.getState?.() ?? null,
        releaseDebounceMs: RELEASE_DEBOUNCE_MS,
        safetyIdleMs: SAFETY_IDLE_MS,
        instanceServiceRegistered: typeof service?.releaseOwnerRuns === 'function'
            && typeof service?.resumeSyncNow === 'function',
    };
}

export async function handleTestSyncPauseHttpRequest(request: any) {
    const action: SyncPauseAction = request?.action ?? 'status';

    switch (action) {
        case 'pause':
            pauseSyncForMutatingRun();
            break;
        case 'schedule-resume':
            scheduleResumeAfterRun();
            break;
        case 'cancel-resume':
            cancelScheduledResume();
            break;
        case 'resume':
            resumeSyncNow();
            break;
        case 'probe-runner': {
            // Exercise the raw Zotero API the module depends on, independent of
            // module state: acquire an indefinite hold and release it at once.
            // Leaves the module's own hold alone.
            const runner = typeof Zotero !== 'undefined' ? (Zotero as any).Sync?.Runner : null;
            const probe: {
                delayIndefiniteAvailable: boolean;
                resolveType: string | null;
                roundTripOk: boolean;
                error?: string;
            } = {
                delayIndefiniteAvailable: typeof runner?.delayIndefinite === 'function',
                resolveType: null,
                roundTripOk: false,
            };
            try {
                const resolve = runner.delayIndefinite();
                probe.resolveType = typeof resolve;
                if (typeof resolve === 'function') {
                    resolve();
                    probe.roundTripOk = true;
                }
            } catch (err) {
                probe.error = String(err);
            }
            return { ok: true, action, probe, ...snapshot() };
        }
        case 'status':
        default:
            break;
    }

    return { ok: true, action, ...snapshot() };
}
