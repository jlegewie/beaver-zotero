import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

// The other runner APIs are spies, so tests can assert Beaver never calls them.
async function loadSyncPause(delayIndefinite?: () => () => void) {
    vi.resetModules();
    const runner: any = {
        clearSyncTimeout: vi.fn(),
        delaySync: vi.fn(),
        setSyncTimeout: vi.fn(),
    };
    if (delayIndefinite) {
        runner.delayIndefinite = delayIndefinite;
    }
    (globalThis as any).Zotero.Sync.Runner = runner;
    const module = await import('../../../src/services/syncPause');
    return { ...module, ...module.createSyncPauseService() };
}

function runner() {
    return (globalThis as any).Zotero.Sync.Runner;
}

describe('syncPause', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.resetModules();
        (globalThis as any).Zotero.Sync.Runner = {
            syncInProgress: false,
        };
        delete (globalThis as any).window;
    });

    it('acquires the Zotero sync pause exactly once across repeated mutating actions', async () => {
        const resume = vi.fn();
        const delayIndefinite = vi.fn(() => resume);
        const { pauseSyncForMutatingRun } = await loadSyncPause(delayIndefinite);

        pauseSyncForMutatingRun();
        pauseSyncForMutatingRun();
        pauseSyncForMutatingRun();

        expect(delayIndefinite).toHaveBeenCalledTimes(1);
        expect(resume).not.toHaveBeenCalled();
    });

    it('resumes once after the release debounce elapses', async () => {
        const resume = vi.fn();
        const delayIndefinite = vi.fn(() => resume);
        const {
            pauseSyncForMutatingRun,
            scheduleResumeAfterRun,
            RELEASE_DEBOUNCE_MS,
        } = await loadSyncPause(delayIndefinite);

        pauseSyncForMutatingRun();
        scheduleResumeAfterRun();

        await vi.advanceTimersByTimeAsync(RELEASE_DEBOUNCE_MS - 1);
        expect(resume).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('cancels a scheduled resume when the run becomes active again', async () => {
        const resume = vi.fn();
        const delayIndefinite = vi.fn(() => resume);
        const {
            pauseSyncForMutatingRun,
            scheduleResumeAfterRun,
            cancelScheduledResume,
            RELEASE_DEBOUNCE_MS,
        } = await loadSyncPause(delayIndefinite);

        pauseSyncForMutatingRun();
        scheduleResumeAfterRun();
        cancelScheduledResume();

        await vi.advanceTimersByTimeAsync(RELEASE_DEBOUNCE_MS);
        expect(resume).not.toHaveBeenCalled();
    });

    it('does not let one owner release another active owner', async () => {
        const resume = vi.fn();
        const delayIndefinite = vi.fn(() => resume);
        const {
            pauseSyncForMutatingRun,
            scheduleResumeAfterRun,
            RELEASE_DEBOUNCE_MS,
        } = await loadSyncPause(delayIndefinite);

        pauseSyncForMutatingRun('local');
        pauseSyncForMutatingRun('provider');
        scheduleResumeAfterRun('provider');

        await vi.advanceTimersByTimeAsync(RELEASE_DEBOUNCE_MS);
        expect(resume).not.toHaveBeenCalled();

        scheduleResumeAfterRun('local');
        await vi.advanceTimersByTimeAsync(RELEASE_DEBOUNCE_MS);
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('resumes immediately and is idempotent', async () => {
        const resume = vi.fn();
        const delayIndefinite = vi.fn(() => resume);
        const { pauseSyncForMutatingRun, resumeSyncNow } = await loadSyncPause(delayIndefinite);

        pauseSyncForMutatingRun();
        resumeSyncNow();
        resumeSyncNow();

        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('releases a forgotten pause within five minutes, after any live wait for the user', async () => {
        const resume = vi.fn();
        const { pauseSyncForMutatingRun } = await loadSyncPause(() => resume);

        pauseSyncForMutatingRun('chat:run:s1:run-1');
        // A run waits live for the user for about three minutes, holding sync.
        await vi.advanceTimersByTimeAsync(4 * 60_000);
        expect(resume).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('releases through the idle safety timer', async () => {
        const resume = vi.fn();
        const delayIndefinite = vi.fn(() => resume);
        const { pauseSyncForMutatingRun, SAFETY_IDLE_MS } = await loadSyncPause(delayIndefinite);

        pauseSyncForMutatingRun();

        await vi.advanceTimersByTimeAsync(SAFETY_IDLE_MS - 1);
        expect(resume).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('re-arms the idle safety timer on each mutating action', async () => {
        const resume = vi.fn();
        const delayIndefinite = vi.fn(() => resume);
        const { pauseSyncForMutatingRun, SAFETY_IDLE_MS } = await loadSyncPause(delayIndefinite);

        pauseSyncForMutatingRun();
        await vi.advanceTimersByTimeAsync(SAFETY_IDLE_MS - 1000);
        pauseSyncForMutatingRun();

        await vi.advanceTimersByTimeAsync(SAFETY_IDLE_MS - 1);
        expect(resume).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(resume).toHaveBeenCalledTimes(1);
    });

    it('does not throw when Zotero lacks delayIndefinite', async () => {
        const { pauseSyncForMutatingRun, resumeSyncNow } = await loadSyncPause();

        expect(() => pauseSyncForMutatingRun()).not.toThrow();
        expect(() => resumeSyncNow()).not.toThrow();
    });

    it('never touches the delay deadline or the auto-sync timer', async () => {
        const resume = vi.fn();
        const service = await loadSyncPause(() => resume);

        service.pauseSyncForMutatingRun('chat:A:run-1');
        service.scheduleResumeAfterRun('chat:A:run-1');
        await vi.advanceTimersByTimeAsync(service.RELEASE_DEBOUNCE_MS);
        service.pauseSyncForMutatingRun('mutation:1');
        await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS);
        service.pauseSyncForMutatingRun('mutation:2');
        service.resumeSyncNow();

        expect(resume).toHaveBeenCalledTimes(3);
        expect(runner().delaySync).not.toHaveBeenCalled();
        expect(runner().clearSyncTimeout).not.toHaveBeenCalled();
        expect(runner().setSyncTimeout).not.toHaveBeenCalled();
    });
});

it('ending one run session retains another session\'s run and an executing write', async () => {
    vi.useFakeTimers();
    try {
        const resume = vi.fn();
        const service = await loadSyncPause(() => resume);
        service.pauseSyncForMutatingRun('chat:run:A:run-1');
        service.pauseSyncForMutatingRun('chat:run:B:1:run-2');
        service.pauseSyncForMutatingRun('mutation:1');
        service.releaseOwnerRuns('run:A');
        await vi.advanceTimersByTimeAsync(service.RELEASE_DEBOUNCE_MS);
        expect(resume).not.toHaveBeenCalled();
        // Under every owner the session had.
        service.releaseOwnerRuns('run:B');
        await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS - service.RELEASE_DEBOUNCE_MS - 1);
        expect(resume).not.toHaveBeenCalled();
        service.scheduleResumeAfterRun('mutation:1');
        await vi.advanceTimersByTimeAsync(service.RELEASE_DEBOUNCE_MS);
        expect(resume).toHaveBeenCalledOnce();
    } finally {
        vi.clearAllTimers();
        vi.useRealTimers();
    }
});

describe('syncPause leases', () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.resetModules();
        (globalThis as any).Zotero.Sync.Runner = { syncInProgress: false };
    });

    it('releases sync when a write never settles', async () => {
        const resume = vi.fn();
        const service = await loadSyncPause(() => resume);
        service.pauseSyncForMutatingRun('mutation:1');

        await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS - 1);
        expect(resume).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(resume).toHaveBeenCalledOnce();
        expect(service.isSyncPaused()).toBe(false);
    });

    it('keeps sync paused for a run that keeps writing after a stuck write lapses', async () => {
        const resume = vi.fn();
        const service = await loadSyncPause(() => resume);
        service.pauseSyncForMutatingRun('mutation:1');
        service.pauseSyncForMutatingRun('chat:A:run-1');

        await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS / 2);
        service.pauseSyncForMutatingRun('chat:A:run-1');
        await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS / 2);
        expect(resume).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS / 2);
        expect(resume).toHaveBeenCalledOnce();
    });

    it('caps a continuously renewed hold', async () => {
        const resume = vi.fn();
        const service = await loadSyncPause(() => resume);
        const step = service.SAFETY_IDLE_MS / 2;

        for (let elapsed = 0; elapsed < service.MAX_HOLD_MS; elapsed += step) {
            service.pauseSyncForMutatingRun('chat:A:run-1');
            expect(resume).not.toHaveBeenCalled();
            await vi.advanceTimersByTimeAsync(step);
        }

        expect(resume).toHaveBeenCalledOnce();
        expect(service.isSyncPaused()).toBe(false);
    });

    it('starts a fresh hold when a capped run writes again', async () => {
        const first = vi.fn();
        const second = vi.fn();
        const delayIndefinite = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
        const service = await loadSyncPause(delayIndefinite);
        const step = service.SAFETY_IDLE_MS / 2;

        for (let elapsed = 0; elapsed < service.MAX_HOLD_MS; elapsed += step) {
            service.pauseSyncForMutatingRun('chat:A:run-1');
            await vi.advanceTimersByTimeAsync(step);
        }
        expect(first).toHaveBeenCalledOnce();

        service.pauseSyncForMutatingRun('chat:A:run-1');
        expect(delayIndefinite).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS);
        expect(second).toHaveBeenCalledOnce();
    });

    it('ignores the late release of a write whose lease already lapsed', async () => {
        const resume = vi.fn();
        const service = await loadSyncPause(() => resume);
        service.pauseSyncForMutatingRun('mutation:1');
        await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS);
        expect(resume).toHaveBeenCalledOnce();

        service.scheduleResumeAfterRun('mutation:1');
        await vi.advanceTimersByTimeAsync(service.RELEASE_DEBOUNCE_MS);
        expect(resume).toHaveBeenCalledOnce();
    });
});

type ZoteroVersion = 'Zotero 7' | 'Zotero 8 to 11';

/**
 * A stand-in for `Zotero.Sync.Runner` that waits the way Zotero's does
 * (syncRunner.js, Zotero 7 to 11):
 *  - `sync()` is serial; each run sleeps until the shared `delaySync`
 *    deadline (which the browser connector also sets), then awaits every
 *    pending `delayIndefinite` promise, then starts.
 *  - The auto-sync timer's callback sleeps until that deadline, then queues
 *    its sync when one is in progress, else calls `sync()`. An edit replaces
 *    the timer; a callback already running goes on.
 *  - Zotero 7 keeps settled hold promises in its array until a sync finds
 *    none pending; later versions drop each one when it settles.
 */
function createZoteroLikeRunner(version: ZoteroVersion = 'Zotero 8 to 11', options: { delayIndefiniteThrows?: 'once' | 'always' } = {}) {
    let delaySyncUntil = 0;
    const holds: Array<{ promise: Promise<void>; pending: boolean }> = [];
    let autoSyncTimer: ReturnType<typeof setTimeout> | null = null;
    let syncInProgress = false;
    let queued = false;
    let tail: Promise<void> = Promise.resolve();
    const syncStarts: number[] = [];
    let throwOnce = options.delayIndefiniteThrows === 'once';
    /** `Zotero.Notifier` observers of `sync` events. */
    const observers = new Map<string, { notify: (event: string, type: string, ids: unknown[], extra: object) => void }>();
    let nextObserverId = 0;
    const notifySync = (event: string) => {
        for (const observer of observers.values()) observer.notify(event, 'sync', [], {});
    };

    const pending = () => holds.filter((hold) => hold.pending);
    async function sleepThroughDelay(): Promise<void> {
        while (delaySyncUntil && Date.now() < delaySyncUntil) {
            await new Promise((resolve) => setTimeout(resolve, delaySyncUntil - Date.now()));
        }
    }
    // Like Zotero: announce the sync, then wait for the delay and the holds.
    async function runSync(): Promise<void> {
        syncInProgress = true;
        notifySync('start');
        await sleepThroughDelay();
        while (pending().length) await Promise.all(pending().map((hold) => hold.promise));
        syncStarts.push(Date.now());
        await new Promise((resolve) => setTimeout(resolve, 100));
        syncInProgress = false;
        notifySync('finish');
        if (queued) {
            queued = false;
            void runner.sync();
        }
    }

    const runner: any = {
        get syncInProgress() { return syncInProgress; },
        sync: vi.fn(() => (tail = tail.then(runSync))),
        setSyncTimeout: vi.fn((seconds: number) => {
            if (autoSyncTimer) clearTimeout(autoSyncTimer);
            autoSyncTimer = setTimeout(async () => {
                await sleepThroughDelay();
                if (syncInProgress) queued = true;
                else void runner.sync();
            }, seconds * 1000);
        }),
        clearSyncTimeout: vi.fn(() => {
            if (autoSyncTimer) clearTimeout(autoSyncTimer);
        }),
        delaySync: vi.fn((ms: number) => {
            delaySyncUntil = Date.now() + ms;
        }),
        delayIndefinite: vi.fn(() => {
            if (options.delayIndefiniteThrows === 'always' || throwOnce) {
                throwOnce = false;
                throw new Error('delayIndefinite failed');
            }
            let resolve!: () => void;
            const promise = new Promise<void>((r) => { resolve = r; });
            const hold = { promise, pending: true };
            holds.push(hold);
            void promise.then(() => {
                hold.pending = false;
                if (version !== 'Zotero 7') holds.splice(holds.indexOf(hold), 1);
            });
            return resolve;
        }),
    };
    const notifier = {
        registerObserver: vi.fn((observer: any, types: string[]) => {
            const id = `observer-${++nextObserverId}`;
            if (types.includes('sync')) observers.set(id, observer);
            return id;
        }),
        unregisterObserver: vi.fn((id: string) => { observers.delete(id); }),
    };
    return {
        runner,
        notifier,
        syncStarts,
        syncObservers: () => observers.size,
        openHolds: () => pending().length,
        /** Settled hold promises Zotero still keeps (Zotero 7 only). */
        settledKept: () => holds.filter((hold) => !hold.pending).length,
        deadline: () => delaySyncUntil,
        /** What Zotero's AutoSyncListener does after a library edit. */
        edit: () => runner.setSyncTimeout(3, false),
        /** What the browser connector's `/connector/delaySync` does. */
        connectorDelay: () => runner.delaySync(10_000),
    };
}

describe('syncPause against a Zotero-like sync runner', () => {
    const realNotifier = (globalThis as any).Zotero.Notifier;
    const realBeaver = (globalThis as any).Zotero.Beaver;

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.clearAllTimers();
        vi.useRealTimers();
        vi.resetModules();
        (globalThis as any).Zotero.Sync.Runner = { syncInProgress: false };
        (globalThis as any).Zotero.Notifier = realNotifier;
        (globalThis as any).Zotero.Beaver = realBeaver;
    });

    async function load(fake: ReturnType<typeof createZoteroLikeRunner>) {
        vi.resetModules();
        (globalThis as any).Zotero.Sync.Runner = fake.runner;
        (globalThis as any).Zotero.Notifier = { ...realNotifier, ...fake.notifier };
        const module = await import('../../../src/services/syncPause');
        const { logger } = await import('@beaver/agent-core/platform/logger');
        vi.mocked(logger).mockClear();
        return { ...module, ...module.createSyncPauseService(), logger: vi.mocked(logger) };
    }

    type Service = Awaited<ReturnType<typeof load>>;
    const OWNER = 'chat:run:s1:run-1';
    const loggedError = (service: Service) => service.logger.mock.calls.some((call) => call.at(-1) === 1);

    /** Each way the last owner lets go. Resolves once the release has happened. */
    const releasePaths: Array<[string, (service: Service) => Promise<void>]> = [
        ['the run ends, is stopped, parks or fails (debounced owner release)', async (service) => {
            service.scheduleResumeAfterRun(OWNER);
            await vi.advanceTimersByTimeAsync(service.RELEASE_DEBOUNCE_MS);
        }],
        ['its run session ends', async (service) => {
            service.releaseOwnerRuns('run:s1');
            await vi.advanceTimersByTimeAsync(service.RELEASE_DEBOUNCE_MS);
        }],
        ['an immediate release (account or scope change, disable, update, uninstall, quit)', async (service) => {
            service.resumeSyncNow();
        }],
        ['the idle backstop', async (service) => {
            await vi.advanceTimersByTimeAsync(service.SAFETY_IDLE_MS - 30_000);
        }],
    ];
    const versions: ZoteroVersion[] = ['Zotero 7', 'Zotero 8 to 11'];

    describe.each(versions)('on %s', (version) => {
        it.each(releasePaths)('holds every sync, then lets the waiting ones start at once, when %s', async (_path, release) => {
            const fake = createZoteroLikeRunner(version);
            const service = await load(fake);

            service.pauseSyncForMutatingRun(OWNER);
            // The run's write arms Zotero's auto-sync timer; its callback is
            // waiting when a second write arms it again; the user presses Sync.
            fake.edit();
            await vi.advanceTimersByTimeAsync(10_000);
            fake.edit();
            await vi.advanceTimersByTimeAsync(5_000);
            void fake.runner.sync();
            await vi.advanceTimersByTimeAsync(15_000);
            expect(fake.syncStarts).toEqual([]);
            expect(fake.openHolds()).toBe(1);

            await release(service);
            const releasedAt = Date.now();
            expect(service.isSyncPaused()).toBe(false);
            await vi.advanceTimersByTimeAsync(0);
            expect(fake.syncStarts[0]).toBe(releasedAt);
            await vi.advanceTimersByTimeAsync(1_000);
            expect(fake.openHolds()).toBe(0);
            // Zotero's own auto-sync went on as it was armed: Beaver never set
            // the delay deadline nor touched the timer.
            expect(fake.runner.delaySync).not.toHaveBeenCalled();
            expect(fake.runner.clearSyncTimeout).not.toHaveBeenCalled();
            expect(fake.runner.setSyncTimeout).toHaveBeenCalledTimes(2);
            expect(fake.deadline()).toBe(0);
        });
    });

    it('leaves the connector\'s delay deadline as the connector set it, before and during a hold', async () => {
        const fake = createZoteroLikeRunner();
        const service = await load(fake);

        fake.connectorDelay();
        service.pauseSyncForMutatingRun(OWNER);
        void fake.runner.sync();
        await vi.advanceTimersByTimeAsync(5_000);
        fake.connectorDelay();
        const connectorDeadline = fake.deadline();
        await vi.advanceTimersByTimeAsync(3_000);
        service.resumeSyncNow();
        expect(fake.deadline()).toBe(connectorDeadline);
        // The sync waits out the connector's delay, as it would without Beaver.
        await vi.advanceTimersByTimeAsync(connectorDeadline - Date.now() - 1);
        expect(fake.syncStarts).toEqual([]);
        await vi.advanceTimersByTimeAsync(1);
        expect(fake.syncStarts).toEqual([connectorDeadline]);
        expect(fake.runner.delaySync).toHaveBeenCalledTimes(2);
    });

    it('takes the hold as soon as a runner missing at the write appears', async () => {
        const fake = createZoteroLikeRunner();
        const service = await load(fake);
        (globalThis as any).Zotero.Sync.Runner = undefined;

        expect(() => service.pauseSyncForMutatingRun(OWNER)).not.toThrow();
        expect(service.isSyncPaused()).toBe(true);
        expect(loggedError(service)).toBe(true);
        await vi.advanceTimersByTimeAsync(2_500);
        (globalThis as any).Zotero.Sync.Runner = fake.runner;
        await vi.advanceTimersByTimeAsync(service.HOLD_RETRY_MS);
        expect(fake.openHolds()).toBe(1);
        void fake.runner.sync();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fake.syncStarts).toEqual([]);
        // Logged once, not on every retry.
        expect(service.logger.mock.calls.filter((call) => call.at(-1) === 1)).toHaveLength(1);

        service.resumeSyncNow();
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.syncStarts).toHaveLength(1);
        expect(fake.openHolds()).toBe(0);
    });

    it('takes the hold on the next try when Zotero refused it once', async () => {
        const fake = createZoteroLikeRunner('Zotero 8 to 11', { delayIndefiniteThrows: 'once' });
        const service = await load(fake);

        service.pauseSyncForMutatingRun(OWNER);
        expect(fake.openHolds()).toBe(0);
        await vi.advanceTimersByTimeAsync(service.HOLD_RETRY_MS);
        expect(fake.openHolds()).toBe(1);
        expect(service.getState().zoteroHoldTaken).toBe(true);
        service.resumeSyncNow();
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.openHolds()).toBe(0);
    });

    it('lets the write go on, and leaves nothing behind, when Zotero refuses the hold every time', async () => {
        const fake = createZoteroLikeRunner('Zotero 8 to 11', { delayIndefiniteThrows: 'always' });
        const service = await load(fake);

        expect(() => service.pauseSyncForMutatingRun(OWNER)).not.toThrow();
        await vi.advanceTimersByTimeAsync(service.HOLD_RETRY_MS * 5);
        expect(loggedError(service)).toBe(true);
        service.resumeSyncNow();
        const tries = fake.runner.delayIndefinite.mock.calls.length;
        await vi.advanceTimersByTimeAsync(service.HOLD_RETRY_MS * 5);
        expect(fake.runner.delayIndefinite.mock.calls.length).toBe(tries);
        expect(fake.openHolds()).toBe(0);
        expect(service.getState()).toEqual({ paused: false, owners: [], zoteroHoldTaken: false, syncWaitingOnHold: false });
    });

    it('releases the hold through the function Zotero handed out when the runner is missing at release', async () => {
        const fake = createZoteroLikeRunner();
        const service = await load(fake);

        service.pauseSyncForMutatingRun(OWNER);
        void fake.runner.sync();
        await vi.advanceTimersByTimeAsync(20_000);
        (globalThis as any).Zotero.Sync.Runner = undefined;
        service.resumeSyncNow();
        const releasedAt = Date.now();
        (globalThis as any).Zotero.Sync.Runner = fake.runner;
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.syncStarts).toEqual([releasedAt]);
        expect(fake.openHolds()).toBe(0);
    });

    it('clears its state, logs, and holds anew when a release function throws', async () => {
        const fake = createZoteroLikeRunner();
        const service = await load(fake);
        fake.runner.delayIndefinite.mockImplementationOnce(() => () => { throw new Error('resolve failed'); });

        service.pauseSyncForMutatingRun(OWNER);
        expect(() => service.resumeSyncNow()).not.toThrow();
        expect(loggedError(service)).toBe(true);
        expect(service.getState()).toEqual({ paused: false, owners: [], zoteroHoldTaken: false, syncWaitingOnHold: false });
        service.pauseSyncForMutatingRun(OWNER);
        expect(fake.openHolds()).toBe(1);
        service.resumeSyncNow();
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.openHolds()).toBe(0);
    });

    it('lets a waiting sync start at once when the hold cap releases a renewed hold', async () => {
        const fake = createZoteroLikeRunner();
        const service = await load(fake);
        const step = service.SAFETY_IDLE_MS / 2;

        void fake.runner.sync();
        for (let elapsed = 0; elapsed < service.MAX_HOLD_MS && fake.syncStarts.length === 0; elapsed += step) {
            service.pauseSyncForMutatingRun(OWNER);
            await vi.advanceTimersByTimeAsync(step);
        }
        expect(fake.syncStarts).toHaveLength(1);
        expect(service.isSyncPaused()).toBe(false);
        expect(fake.openHolds()).toBe(0);
    });

    it('keeps one hold for concurrent owners and lets sync go only after the last one', async () => {
        const fake = createZoteroLikeRunner();
        const service = await load(fake);

        service.pauseSyncForMutatingRun('chat:run:s1:run-1');
        service.pauseSyncForMutatingRun('chat:run:s2:run-2');
        service.pauseSyncForMutatingRun('mutation:7');
        expect(fake.runner.delayIndefinite).toHaveBeenCalledTimes(1);
        void fake.runner.sync();

        service.scheduleResumeAfterRun('chat:run:s1:run-1');
        service.releaseOwnerRuns('run:s2');
        await vi.advanceTimersByTimeAsync(30_000);
        expect(fake.syncStarts).toEqual([]);

        service.scheduleResumeAfterRun('mutation:7');
        await vi.advanceTimersByTimeAsync(service.RELEASE_DEBOUNCE_MS);
        expect(fake.syncStarts).toHaveLength(1);
        expect(fake.openHolds()).toBe(0);
    });

    it('on Zotero 7, leaves one settled promise per hold in Zotero\'s list, which holds nothing', async () => {
        const fake = createZoteroLikeRunner('Zotero 7');
        const service = await load(fake);

        for (let hold = 0; hold < 3; hold++) {
            service.pauseSyncForMutatingRun(OWNER);
            service.resumeSyncNow();
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.settledKept()).toBe(3);
        void fake.runner.sync();
        await vi.advanceTimersByTimeAsync(0);
        expect(fake.syncStarts).toHaveLength(1);
    });

    describe('a sync that waits for the hold', () => {
        /** The service, installed as `Zotero.Beaver.syncPause` for `isZoteroSyncRunning`. */
        async function install(fake: ReturnType<typeof createZoteroLikeRunner>) {
            const service = await load(fake);
            (globalThis as any).Zotero.Beaver = { ...realBeaver, syncPause: service };
            return service;
        }

        it('does not count as running until the hold is released', async () => {
            const fake = createZoteroLikeRunner();
            const service = await install(fake);

            service.pauseSyncForMutatingRun(OWNER);
            fake.edit();
            await vi.advanceTimersByTimeAsync(3_000);
            expect(fake.runner.syncInProgress).toBe(true);
            expect(service.isSyncWaitingOnHold()).toBe(true);
            expect(service.isZoteroSyncRunning()).toBe(false);
            expect(service.getState().syncWaitingOnHold).toBe(true);

            service.resumeSyncNow();
            expect(service.isZoteroSyncRunning()).toBe(true);
            expect(fake.syncObservers()).toBe(0);
            await vi.advanceTimersByTimeAsync(0);
            expect(fake.syncStarts).toHaveLength(1);
            await vi.advanceTimersByTimeAsync(100);
            expect(service.isZoteroSyncRunning()).toBe(false);
        });

        it('counts a sync already in progress when the hold is taken as running, until the next one starts', async () => {
            const fake = createZoteroLikeRunner();
            const service = await install(fake);

            void fake.runner.sync();
            await vi.advanceTimersByTimeAsync(0);
            service.pauseSyncForMutatingRun(OWNER);
            expect(service.isSyncWaitingOnHold()).toBe(false);
            expect(service.isZoteroSyncRunning()).toBe(true);

            // It finishes; the next sync starts under the hold and waits for it.
            await vi.advanceTimersByTimeAsync(100);
            expect(service.isZoteroSyncRunning()).toBe(false);
            fake.edit();
            await vi.advanceTimersByTimeAsync(3_000);
            expect(fake.runner.syncInProgress).toBe(true);
            expect(service.isSyncWaitingOnHold()).toBe(true);
            expect(service.isZoteroSyncRunning()).toBe(false);
        });

        it('counts a released sync as running when another hold is taken while it runs', async () => {
            const fake = createZoteroLikeRunner();
            const service = await install(fake);

            service.pauseSyncForMutatingRun(OWNER);
            fake.edit();
            await vi.advanceTimersByTimeAsync(3_000);
            service.resumeSyncNow();
            await vi.advanceTimersByTimeAsync(0);
            expect(fake.syncStarts).toHaveLength(1);

            service.pauseSyncForMutatingRun('chat:run:s2:run-2');
            expect(service.isZoteroSyncRunning()).toBe(true);
            service.resumeSyncNow();
        });

        it('counts a sync as running while Zotero refuses the hold', async () => {
            const fake = createZoteroLikeRunner('Zotero 8 to 11', { delayIndefiniteThrows: 'always' });
            const service = await install(fake);

            service.pauseSyncForMutatingRun(OWNER);
            void fake.runner.sync();
            await vi.advanceTimersByTimeAsync(0);
            expect(service.isSyncWaitingOnHold()).toBe(false);
            expect(service.isZoteroSyncRunning()).toBe(true);
            expect(fake.syncObservers()).toBe(0);
            service.resumeSyncNow();
        });
    });
});
