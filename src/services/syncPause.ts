import { logger } from '@beaver/agent-core/platform/logger';

export const RELEASE_DEBOUNCE_MS = 1000;
/**
 * An owner's pause lapses this long after its most recent pause call. A
 * backstop for a release that never comes: it stays longer than a run's live
 * wait for the user (about 3 minutes), during which the run holds sync on
 * purpose.
 */
export const SAFETY_IDLE_MS = 300_000;
/** No continuous hold outlives this, however often its owners renew. */
export const MAX_HOLD_MS = 1_800_000;
/**
 * While the hold is open but Zotero did not take it, Beaver tries again this
 * often. Until it does, a sync can start: the user's write is never failed
 * for want of the hold.
 */
export const HOLD_RETRY_MS = 250;

type ResumeSync = () => void;
export type SyncPauseOwner = string;

interface SyncRunner {
    delayIndefinite?: () => ResumeSync;
    syncInProgress?: boolean;
}

/**
 * Holds Zotero sync while Beaver writes to the library.
 *
 * The hold is one `Zotero.Sync.Runner.delayIndefinite()` (Zotero 7 to 11). It
 * adds a promise that `sync()` awaits before it starts; resolving it through
 * the function Zotero returns lets a waiting sync go on at once. A manual sync
 * and Zotero's auto-sync both pass through that wait.
 *
 * Beaver touches nothing else on the runner: not `delaySync`, whose single
 * deadline the browser connector also sets, and not Zotero's auto-sync timer.
 * Edits made during a run arm that timer as usual; its sync waits on the hold
 * and runs right after the release, exactly as it would have without Beaver.
 * The cost: while a run writes with auto-sync on, Zotero's sync icon shows
 * the waiting sync.
 *
 * A sync that is already past that wait when the hold starts is not
 * interrupted; the hold only keeps a sync from starting. When the runner is
 * missing or refuses the hold, the write still goes on, and a sync can start
 * until Beaver's next try (`HOLD_RETRY_MS`) takes it.
 *
 * To Zotero, a sync waiting on the hold is a sync in progress. While one
 * waits, an idle event does not arm Zotero's recurring auto-sync timer (the
 * next idle event does), and an edit queues its sync behind the waiting one,
 * so it runs right after the release rather than after its own delay. Both
 * only ever make a sync come sooner. Zotero 7 also keeps each released hold's
 * settled promise in its list; it holds nothing.
 *
 * Beaver itself does not count a sync waiting on its hold as running
 * ({@link isZoteroSyncRunning}): it does nothing until the release, so
 * background processing goes on and items changed meanwhile are local edits.
 * Zotero announces a sync (`start`) before it waits on the hold, so a sync
 * that starts while Zotero has the hold waits on it. A sync already in
 * progress when Zotero takes the hold may be past that wait and counts as
 * running until the next one starts.
 */
export function createSyncPauseService() {
    let resumeSync: ResumeSync | null = null;
    let holdStartedAt: number | null = null;
    let leaseTimer: ReturnType<typeof setTimeout> | null = null;
    /** Retries taking Zotero's hold while Beaver's is open without it. */
    let retryTimer: ReturnType<typeof setInterval> | null = null;
    /** One log line per hold for Zotero refusing it. */
    let refusalLogged = false;
    /** The sync in progress started before Zotero took the hold, so it may be running. */
    let syncStartedBeforeHold = false;
    /** Watches sync starts while Zotero has the hold. */
    let syncObserverId: string | null = null;
    const releaseDebounceTimers = new Map<SyncPauseOwner, ReturnType<typeof setTimeout>>();
    /** Owner -> time its lease expires. Renewed by every pause from that owner. */
    const activeOwners = new Map<SyncPauseOwner, number>();

    /** The live Zotero sync runner, or null when Zotero is unavailable. */
    function getRunner(): SyncRunner | null {
        return typeof Zotero !== 'undefined' ? ((Zotero as any).Sync?.Runner ?? null) : null;
    }

    function clearRetryTimer(): void {
        if (retryTimer !== null) {
            clearInterval(retryTimer);
            retryTimer = null;
        }
    }

    /**
     * Take Zotero's hold for Beaver's open one, unless taken already. When the
     * runner is missing or refuses, the user's write goes on and Beaver tries
     * again every `HOLD_RETRY_MS` until it has the hold or lets go.
     */
    function takeZoteroHold(): void {
        if (resumeSync !== null || holdStartedAt === null) return;
        try {
            const runner = getRunner();
            if (typeof runner?.delayIndefinite !== 'function') throw new Error('Zotero.Sync.Runner.delayIndefinite is unavailable');
            const resume = runner.delayIndefinite();
            if (typeof resume !== 'function') throw new Error('Zotero.Sync.Runner.delayIndefinite returned no release function');
            resumeSync = resume;
            syncStartedBeforeHold = runner.syncInProgress === true;
            watchSyncStarts();
            clearRetryTimer();
        } catch (err) {
            if (!refusalLogged) {
                refusalLogged = true;
                logger('syncPause: Zotero did not take the sync hold; trying again', { error: String(err) }, 1);
            }
            retryTimer ??= setInterval(takeZoteroHold, HOLD_RETRY_MS);
        }
    }

    /** A sync that starts while Zotero has the hold waits on it. */
    function watchSyncStarts(): void {
        if (syncObserverId !== null) return;
        try {
            syncObserverId = Zotero.Notifier.registerObserver({
                notify: (event: string) => {
                    if (event === 'start' && resumeSync !== null) syncStartedBeforeHold = false;
                },
            } as any, ['sync'], 'beaver-sync-pause');
        } catch (err) {
            // Without it, a sync in progress at the hold keeps counting as running.
            logger('syncPause: watching sync starts failed', { error: String(err) }, 2);
        }
    }

    function stopWatchingSyncStarts(): void {
        if (syncObserverId === null) return;
        try {
            Zotero.Notifier.unregisterObserver(syncObserverId);
        } catch {
            // best effort
        }
        syncObserverId = null;
    }

    /** Clear the pending debounced release, if one is armed. */
    function clearReleaseDebounce(owner: SyncPauseOwner): void {
        const timer = releaseDebounceTimers.get(owner);
        if (timer) {
            clearTimeout(timer);
            releaseDebounceTimers.delete(owner);
        }
    }

    /** Clear all pending debounced releases. */
    function clearAllReleaseDebounces(): void {
        for (const timer of releaseDebounceTimers.values()) {
            clearTimeout(timer);
        }
        releaseDebounceTimers.clear();
    }

    function clearLeaseTimer(): void {
        if (leaseTimer !== null) {
            clearTimeout(leaseTimer);
            leaseTimer = null;
        }
    }

    /**
     * Arm one timer for the earliest deadline: the soonest owner lease or the
     * hold cap. This backstop is what guarantees the pause ends even when an
     * owner never settles — a write stuck inside Zotero, or a run whose window
     * died before releasing it.
     */
    function armLeaseTimer(): void {
        clearLeaseTimer();
        if (holdStartedAt === null || activeOwners.size === 0) return;
        const deadline = Math.min(...activeOwners.values(), holdStartedAt + MAX_HOLD_MS);
        leaseTimer = setTimeout(expireLeases, Math.max(0, deadline - Date.now()));
    }

    function expireLeases(): void {
        leaseTimer = null;
        const now = Date.now();
        if (holdStartedAt !== null && now >= holdStartedAt + MAX_HOLD_MS) {
            // A still-active run re-acquires on its next write with a fresh hold.
            logger(`syncPause: sync held for ${now - holdStartedAt}ms, forcing release`, 1);
            resumeSyncNow();
            return;
        }
        for (const [owner, expiresAt] of activeOwners) {
            if (now >= expiresAt) {
                logger(`syncPause: lease expired for ${owner}, releasing it`, 1);
                clearReleaseDebounce(owner);
                activeOwners.delete(owner);
            }
        }
        if (activeOwners.size === 0) {
            resumeSyncNow();
            return;
        }
        armLeaseTimer();
    }

    /** Pause Zotero sync before a mutating agent action can schedule auto-sync. */
    function pauseSyncForMutatingRun(owner: SyncPauseOwner = 'diagnostic'): void {
        clearReleaseDebounce(owner);
        activeOwners.set(owner, Date.now() + SAFETY_IDLE_MS);
        if (holdStartedAt === null) {
            holdStartedAt = Date.now();
            refusalLogged = false;
            logger('syncPause: paused Zotero sync for mutating run', 3);
        }
        takeZoteroHold();
        armLeaseTimer();
    }

    /** Schedule sync to resume after the run has stayed inactive past the debounce. */
    function scheduleResumeAfterRun(owner: SyncPauseOwner = 'diagnostic'): void {
        clearReleaseDebounce(owner);
        releaseDebounceTimers.set(owner, setTimeout(() => releaseOwner(owner), RELEASE_DEBOUNCE_MS));
        logger(`syncPause: scheduled resume in ${RELEASE_DEBOUNCE_MS}ms`, 3);
    }

    /** Cancel a pending debounced resume when a run becomes active again. */
    function cancelScheduledResume(owner: SyncPauseOwner = 'diagnostic'): void {
        if (releaseDebounceTimers.has(owner)) {
            logger('syncPause: cancelled scheduled resume (run active again)', 3);
        }
        clearReleaseDebounce(owner);
    }

    /** Release one owner and resume Zotero sync only when no other owner remains. */
    function releaseOwner(owner: SyncPauseOwner): void {
        clearReleaseDebounce(owner);
        activeOwners.delete(owner);
        if (activeOwners.size > 0) {
            armLeaseTimer();
            return;
        }
        resumeSyncNow();
    }

    /**
     * Release every owner and give Zotero sync back now. Safe to call
     * repeatedly. Beaver's own state is cleared first, so nothing of the hold
     * survives a release function that throws (Zotero's never does: it is a
     * promise's resolve).
     */
    function resumeSyncNow(): void {
        clearAllReleaseDebounces();
        clearLeaseTimer();
        clearRetryTimer();
        activeOwners.clear();
        const wasHeld = holdStartedAt !== null;
        holdStartedAt = null;
        const resume = resumeSync;
        resumeSync = null;
        syncStartedBeforeHold = false;
        stopWatchingSyncStarts();
        try {
            resume?.();
        } catch (err) {
            logger('syncPause: releasing the Zotero sync hold failed', { error: String(err) }, 1);
        }
        if (wasHeld) logger('syncPause: resumed Zotero sync', 3);
    }

    /** Whether Beaver currently holds Zotero sync. */
    function isSyncPaused(): boolean {
        return holdStartedAt !== null;
    }

    /**
     * Whether a sync Zotero reports as in progress only waits for Beaver's
     * hold: Zotero has the hold, and the sync started after it took it.
     */
    function isSyncWaitingOnHold(): boolean {
        return resumeSync !== null && !syncStartedBeforeHold;
    }

    /** What the hold consists of right now, for diagnostics. */
    function getState() {
        return {
            paused: holdStartedAt !== null,
            owners: [...activeOwners.keys()],
            zoteroHoldTaken: resumeSync !== null,
            syncWaitingOnHold: isSyncWaitingOnHold() && getRunner()?.syncInProgress === true,
        };
    }

    /** Release the pauses of a run session's runs (`run:<id>`), under every owner the session had. */
    function releaseOwnerRuns(owner: string): void {
        for (const active of activeOwners.keys()) {
            if (active.startsWith(`chat:${owner}:`)) scheduleResumeAfterRun(active);
        }
    }

    return {
        releaseOwnerRuns, pauseSyncForMutatingRun, scheduleResumeAfterRun, cancelScheduledResume,
        resumeSyncNow, isSyncPaused, isSyncWaitingOnHold, getState,
    };
}

/**
 * Whether a Zotero sync is running. A sync that only waits for Beaver's sync
 * hold does not count: it does nothing until a run's writes are done.
 * Bundle-neutral.
 */
export function isZoteroSyncRunning(): boolean {
    if ((Zotero as any).Sync?.Runner?.syncInProgress !== true) return false;
    return Zotero.Beaver?.syncPause?.isSyncWaitingOnHold() !== true;
}

export function pauseSyncForMutatingRun(...args: Parameters<ReturnType<typeof createSyncPauseService>["pauseSyncForMutatingRun"]>): ReturnType<ReturnType<typeof createSyncPauseService>["pauseSyncForMutatingRun"]> {
    return Zotero.Beaver.syncPause.pauseSyncForMutatingRun(...args);
}

export function scheduleResumeAfterRun(...args: Parameters<ReturnType<typeof createSyncPauseService>["scheduleResumeAfterRun"]>): ReturnType<ReturnType<typeof createSyncPauseService>["scheduleResumeAfterRun"]> {
    return Zotero.Beaver.syncPause.scheduleResumeAfterRun(...args);
}

export function cancelScheduledResume(...args: Parameters<ReturnType<typeof createSyncPauseService>["cancelScheduledResume"]>): ReturnType<ReturnType<typeof createSyncPauseService>["cancelScheduledResume"]> {
    return Zotero.Beaver.syncPause.cancelScheduledResume(...args);
}

export function resumeSyncNow(...args: Parameters<ReturnType<typeof createSyncPauseService>["resumeSyncNow"]>): ReturnType<ReturnType<typeof createSyncPauseService>["resumeSyncNow"]> {
    return Zotero.Beaver.syncPause.resumeSyncNow(...args);
}

export function isSyncPaused(...args: Parameters<ReturnType<typeof createSyncPauseService>["isSyncPaused"]>): ReturnType<ReturnType<typeof createSyncPauseService>["isSyncPaused"]> {
    return Zotero.Beaver.syncPause.isSyncPaused(...args);
}
