vi.mock('../../src/services/instanceLocalEndpoints', () => ({ InstanceLocalEndpoints: class { start() {} dispose() {} } }));
import { BeaverInstance } from '../../src/runtime/instance';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
    mockCloseBeaverWindow,
    mockClosePreferencesWindow,
    mockCleanupContextMenus,
    mockCancelAllActiveTasks,
    mockDisposeMuPDFWorker,
    mockRegisterChatPanel,
    mockRegisterShortcuts,
    mockRemoveChatPanel,
    mockUnregisterBeaverProtocolHandler,
    mockUnregisterShortcuts,
} = vi.hoisted(() => ({
    mockCloseBeaverWindow: vi.fn(),
    mockClosePreferencesWindow: vi.fn(),
    mockCleanupContextMenus: vi.fn(),
    mockCancelAllActiveTasks: vi.fn(),
    mockDisposeMuPDFWorker: vi.fn().mockResolvedValue(undefined),
    mockRegisterChatPanel: vi.fn(),
    mockRegisterShortcuts: vi.fn(),
    mockRemoveChatPanel: vi.fn(),
    mockUnregisterBeaverProtocolHandler: vi.fn(),
    mockUnregisterShortcuts: vi.fn(),
}));

// These lifecycle tests never serve tool requests. Avoid reloading every handler after each module reset.
vi.mock('../../src/services/zoteroDataProvider', () => ({}));
vi.mock('../../src/ui/ui', () => ({
    BeaverUIFactory: {
        registerChatPanel: mockRegisterChatPanel,
        removeChatPanel: mockRemoveChatPanel,
        registerShortcuts: mockRegisterShortcuts,
        unregisterShortcuts: mockUnregisterShortcuts,
        closeWindowsRenderedBy: vi.fn(),
        closeBeaverWindow: mockCloseBeaverWindow,
        closePreferencesWindow: mockClosePreferencesWindow,
    },
}));

vi.mock('../../src/beaver-extract', () => ({
    disposeMuPDFWorker: mockDisposeMuPDFWorker,
}));

vi.mock('../../src/services/protocolHandler', () => ({
    registerBeaverProtocolHandler: vi.fn(),
    unregisterBeaverProtocolHandler: mockUnregisterBeaverProtocolHandler,
}));

vi.mock('../../src/utils/backgroundTasks', () => ({
    cancelAllActiveTasks: mockCancelAllActiveTasks,
}));

vi.mock('../../src/modules/zoteroContextMenu', () => ({
    initContextMenus: vi.fn(),
    cleanupContextMenus: mockCleanupContextMenus,
}));

vi.mock('../../src/utils/locale', () => ({
    initLocale: vi.fn(),
}));

vi.mock('../../src/utils/ztoolkit', () => ({
    createZToolkit: vi.fn(),
}));

vi.mock('../../src/services/CitationService', () => ({
    CitationService: class MockCitationService {},
}));

vi.mock('../../src/services/database', () => ({
    BeaverDB: class MockBeaverDB {
        initDatabase = vi.fn().mockResolvedValue(undefined);
        closeDatabase = vi.fn().mockResolvedValue(undefined);
    },
}));

vi.mock('../../src/services/backgroundExtractor', () => ({
    BackgroundExtractor: class MockBackgroundExtractor {
        start = vi.fn();
        stop = vi.fn().mockResolvedValue(undefined);
        processOnce = vi.fn().mockResolvedValue({ processed: false });
    },
}));

vi.mock('../../src/utils/prefs', () => ({
    getPref: vi.fn(),
    setPref: vi.fn(),
    clearPref: vi.fn(),
}));

vi.mock('../../src/utils/versionNotificationPrefs', () => ({
    addPendingVersionNotification: vi.fn(),
}));

vi.mock('../../react/constants/versionUpdateMessages', () => ({
    getAllVersionUpdateMessageVersions: vi.fn(() => []),
}));

vi.mock('../../src/services/documentCache', () => ({
    DocumentCache: class {
        init = vi.fn().mockResolvedValue(undefined);
        runStartupGC = vi.fn().mockResolvedValue(undefined);
    },
}));
vi.mock('../../src/utils/configurePDFForBeaver', () => ({ configurePDFForBeaver: vi.fn() }));
vi.mock('../../src/modules/readerIntegration', () => ({ initReaderIntegration: vi.fn(), cleanupReaderIntegration: vi.fn() }));
vi.mock('../../src/modules/readerToolbarMenu', () => ({ initReaderToolbarMenu: vi.fn(), cleanupReaderToolbarMenu: vi.fn() }));
vi.mock('../../src/modules/noteEditorExportMenu', () => ({ initNoteEditorExportMenu: vi.fn(), cleanupNoteEditorExportMenu: vi.fn() }));
vi.mock('../../src/services/artifacts/view/readerTableView', () => ({
    initTableReaderRedirect: vi.fn(), cleanupTableReaderRedirect: vi.fn(),
}));
vi.mock('../../src/ui/tableTab', () => ({ initTableTabs: vi.fn(), cleanupTableTabs: vi.fn() }));
vi.mock('../../src/ui/beaverTabs', () => ({
    initBeaverTabs: vi.fn(), cleanupBeaverTabs: vi.fn(),
    recoverTabsAfterBeaverTabs: vi.fn(async () => 0), restoreBeaverTabs: vi.fn(async () => 0),
}));
vi.mock('../../src/ui/tableTabProbe', () => ({ stopTableTabProbe: vi.fn(), handleTableTabProbe: vi.fn() }));
vi.mock('../../src/services/artifacts/tablesApiHost', () => ({
    registerTablesApi: vi.fn(), unregisterTablesApi: vi.fn(), unregisterTableShadowRestore: vi.fn(),
}));

function makeAuthLock() {
    return {
        locked: true,
        queue: [],
        lockName: 'refresh-session',
        lockToken: 1,
        tokenCounter: 1,
    };
}

function makeWindow() {
    const win = {
        EventTarget,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        closed: false,
        document: {
            getElementById: vi.fn().mockReturnValue(null),
        },
    } as Window & Record<string, unknown>;
    (globalThis as any).addon.runtime.attachWindow(win);
    return win;
}

function setupGlobals() {
    const styleSheetService = {
        sheetRegistered: vi.fn().mockReturnValue(false),
        unregisterSheet: vi.fn(),
        loadAndRegisterSheet: vi.fn(),
    };

    (globalThis as any).Services = {
        startup: {
            shuttingDown: true,
        },
        io: {
            newURI: vi.fn((uri: string) => uri),
        },
        obs: {
            addObserver: vi.fn(),
            removeObserver: vi.fn(),
        },
        wm: {
            addListener: vi.fn(),
            removeListener: vi.fn(),
        },
    };

    (globalThis as any).Cc = {
        '@mozilla.org/content/style-sheet-service;1': {
            getService: vi.fn(() => styleSheetService),
        },
    };

    (globalThis as any).Ci = {
        ...(globalThis as any).Ci,
        nsIFile: {
            DIRECTORY_TYPE: 1,
        },
        nsIStyleSheetService: {
            AUTHOR_SHEET: 'author',
        },
    };

    (globalThis as any).addon = {
        drafts: { load: vi.fn().mockResolvedValue(undefined), flush: vi.fn().mockResolvedValue(undefined) },
        threads: { start: vi.fn(), dispose: vi.fn() },
        presence: { dispose: vi.fn() },
        account: { subscribe: vi.fn(() => () => {}), dispose: vi.fn().mockResolvedValue(undefined), start: vi.fn() },
        preferences: { dispose: vi.fn() },
        runtime: new BeaverInstance(),
        mutations: {
            cancelOwner: vi.fn(),
            dispose: vi.fn().mockResolvedValue(undefined),
            runningOwner: vi.fn(() => null),
            runningSettled: vi.fn().mockResolvedValue(undefined),
        },
        itemImport: { dispose: vi.fn() },
        images: { dispose: vi.fn() },
        notePreviews: { detachOwner: vi.fn().mockResolvedValue(undefined) },
        syncPause: { releaseOwnerRuns: vi.fn(), scheduleResumeAfterRun: vi.fn(), resumeSyncNow: vi.fn() },
        transactionWatch: { start: vi.fn(), stop: vi.fn(), openAgeMs: vi.fn(() => 0) },
        data: {
            alive: true,
            config: {
                addonRef: 'beaver',
                addonInstance: 'Beaver',
                addonID: 'beaver@test',
            },
        },
    };

    (globalThis as any).rootURI = 'chrome://beaver/';
    (globalThis as any).ztoolkit = {
        log: vi.fn(),
        unregisterAll: vi.fn(),
    };

    Object.assign(globalThis.Zotero, {
        getMainWindows: vi.fn(() => []),
        getMainWindow: vi.fn(() => null),
        logError: vi.fn(),
        __beaverShuttingDown: false,
        Beaver: {},
    });

    return { styleSheetService };
}

async function loadHooks() {
    return (await import('../../src/hooks')).default;
}

describe('hooks auth lock shutdown cleanup', () => {
    it.each(['onShutdown', 'onAppShutdown'] as const)('stops ingress before waiting for mutations in %s', async entry => {
        const hooks = await loadHooks();
        const disposeIngress = vi.fn();
        const instance = (globalThis as any).addon;
        instance.localEndpoints = { dispose: disposeIngress };
        let finish!: () => void;
        instance.mutations.dispose = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
        const shutdown = hooks[entry]();
        expect(disposeIngress).toHaveBeenCalledOnce();
        expect(instance.localEndpoints).toBeUndefined();
        expect(instance.account.dispose).not.toHaveBeenCalled();
        finish();
        await shutdown;
    });

    it.each(['onShutdown', 'onAppShutdown'] as const)('flushes table fills before the mutation queue closes in %s', async entry => {
        const hooks = await loadHooks();
        const instance = (globalThis as any).addon;
        const order: string[] = [];
        let flushed!: () => void;
        instance.tableFills = {
            dispose: vi.fn(() => new Promise<void>(resolve => { order.push('fills'); flushed = resolve; })),
        };
        instance.mutations.dispose = vi.fn(async () => { order.push('mutations'); });
        const shutdown = hooks[entry]();
        await Promise.resolve();
        expect(order).toEqual(['fills']);
        flushed();
        await shutdown;
        expect(order).toEqual(['fills', 'mutations']);
        expect(instance.tableFills).toBeUndefined();
    });

    it('makes a second shutdown path wait for the first one\'s fill flush', async () => {
        const hooks = await loadHooks();
        const instance = (globalThis as any).addon;
        const order: string[] = [];
        let flushed!: () => void;
        const dispose = vi.fn(() => new Promise<void>(resolve => { flushed = resolve; }));
        instance.tableFills = { dispose };
        instance.mutations.dispose = vi.fn(async () => { order.push('mutations'); });
        const first = hooks.onAppShutdown();
        await Promise.resolve();
        const second = hooks.onShutdown();
        await Promise.resolve();
        await Promise.resolve();
        expect(order).toEqual([]);
        order.push('flushed');
        flushed();
        await Promise.all([first, second]);
        // Neither path closed the queue before the flush, and the service was disposed once.
        expect(order[0]).toBe('flushed');
        expect(order.filter((step) => step === 'mutations').length).toBeGreaterThan(0);
        expect(dispose).toHaveBeenCalledTimes(1);
    });

    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        setupGlobals();
        // No `compileScript`: renderers load their bundle with a script tag.
        (globalThis as any).ChromeUtils = {};
        mockDisposeMuPDFWorker.mockResolvedValue(undefined);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('completes essential startup', async () => {
        (globalThis as any).Services.startup.shuttingDown = false;
        const testConnection = vi.fn().mockResolvedValue(undefined);
        (Zotero as any).DBConnection = vi.fn(function () { return { test: testConnection }; });
        (Zotero as any).PreferencePanes = { register: vi.fn().mockResolvedValue(undefined) };
        const hooks = await loadHooks();
        await hooks.onStartup();
        expect(testConnection).toHaveBeenCalledOnce();
        expect((globalThis as any).addon.db.initDatabase).toHaveBeenCalledOnce();
        expect((globalThis as any).addon.db.closeDatabase).not.toHaveBeenCalled();
        expect(mockRegisterShortcuts).toHaveBeenCalledOnce();
        expect(Zotero.PreferencePanes.register).toHaveBeenCalledOnce();
        const prefs = await import('../../src/utils/prefs');
        expect(prefs.clearPref).toHaveBeenCalledWith('backgroundProcessingContinuous');
    });

    describe('main windows opened after startup', () => {
        async function startWatching() {
            (globalThis as any).Services.startup.shuttingDown = false;
            (Zotero as any).DBConnection = vi.fn(function () { return { test: vi.fn().mockResolvedValue(undefined) }; });
            (Zotero as any).PreferencePanes = { register: vi.fn().mockResolvedValue(undefined) };
            const hooks = await loadHooks();
            await hooks.onStartup();
            const listener = vi.mocked((globalThis as any).Services.wm.addListener).mock.calls[0]?.[0];
            expect(listener).toBeDefined();
            return { hooks, listener };
        }

        function openWindow(listener: any, pane: Record<string, unknown>) {
            let onLoad: (() => void) | undefined;
            const win: any = {
                EventTarget,
                closed: false,
                location: { href: 'chrome://zotero/content/zoteroPane.xhtml' },
                document: { getElementById: vi.fn(() => null), querySelector: vi.fn(() => null) },
                ZoteroPane: pane,
                addEventListener: vi.fn((type: string, handler: () => void) => { if (type === 'load') onLoad = handler; }),
                removeEventListener: vi.fn(),
            };
            listener.onOpenWindow({ docShell: { domWindow: win } });
            return { win, load: () => onLoad?.() };
        }

        it('attaches a Zotero 11 window that opens without a library view, once Zotero has set it up', async () => {
            const { listener } = await startWatching();
            let paneLoaded!: () => void;
            const { win, load } = openWindow(listener, {
                libraryViews: [],
                loadedPromise: new Promise<void>(resolve => { paneLoaded = resolve; }),
            });
            load();
            await Promise.resolve();
            expect((globalThis as any).addon.runtime.getWindow(win)).toBeUndefined();
            paneLoaded();
            await vi.waitFor(() => expect((globalThis as any).addon.runtime.getWindow(win)).toBeDefined());
        });

        it('leaves Zotero 7–10 windows to Zotero\'s own load notification', async () => {
            const { listener } = await startWatching();
            const { win, load } = openWindow(listener, { loadedPromise: Promise.resolve() });
            load();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect((globalThis as any).addon.runtime.getWindow(win)).toBeUndefined();
        });

        it('stops attaching windows once Beaver shuts down', async () => {
            const { hooks, listener } = await startWatching();
            const { win, load } = openWindow(listener, { libraryViews: [], loadedPromise: Promise.resolve() });
            (globalThis as any).Services.startup.shuttingDown = true;
            await hooks.onShutdown();
            expect((globalThis as any).Services.wm.removeListener).toHaveBeenCalledWith(listener);
            load();
            await new Promise(resolve => setTimeout(resolve, 0));
            expect((globalThis as any).addon.runtime.getWindow(win)).toBeUndefined();
        });
    });

    it('holds the quit until the runs have ended and running table fills have flushed, and disposes the account after', async () => {
        (globalThis as any).Services.startup.shuttingDown = false;
        (Zotero as any).DBConnection = vi.fn(function () { return { test: vi.fn().mockResolvedValue(undefined) }; });
        (Zotero as any).PreferencePanes = { register: vi.fn().mockResolvedValue(undefined) };
        const addBlocker = vi.fn();
        (globalThis as any).ChromeUtils = {
            importESModule: vi.fn(() => ({ AsyncShutdown: { appShutdownConfirmed: { addBlocker, removeBlocker: vi.fn() } } })),
        };
        try {
            const hooks = await loadHooks();
            await hooks.onStartup();
            expect(addBlocker).toHaveBeenCalledWith('Beaver: end chat runs', expect.any(Function));
            const blocker = addBlocker.mock.calls[0][1] as () => Promise<void>;
            const observer = vi.mocked((globalThis as any).Services.obs.addObserver).mock.calls
                .find(([, topic]: [unknown, string]) => topic === 'quit-application')![0] as { observe(s: unknown, t: string): void };
            let flushed!: () => void;
            const dispose = vi.fn(() => new Promise<void>((resolve) => { flushed = resolve; }));
            (globalThis as any).addon.tableFills = { dispose };
            // Gecko notifies the observers before it runs the phase's blockers.
            observer.observe(null, 'quit-application-granted');
            observer.observe(null, 'quit-application');
            const holding = blocker();
            await Promise.resolve();
            await Promise.resolve();
            // The account outlives the flush: its last commit needs it.
            expect(dispose).toHaveBeenCalledOnce();
            expect((globalThis as any).addon.account.dispose).not.toHaveBeenCalled();
            flushed();
            await holding;
            await vi.waitFor(() => expect((globalThis as any).addon.account.dispose).toHaveBeenCalledOnce());
        } finally {
            delete (globalThis as any).ChromeUtils;
        }
    });

    describe('a quit while a library write is running', () => {
        /**
         * Zotero's quit, in the order Gecko and Zotero run it: the quit is
         * granted, the windows close, `quit-application` is observed (Zotero
         * starts its own shutdown, and the phase's blockers run), and Zotero
         * calls the plugins' APP_SHUTDOWN, closing its database only once
         * that has settled.
         */
        async function startQuitting(phase: 'appShutdownConfirmed' | 'quitApplicationGranted' = 'appShutdownConfirmed') {
            (globalThis as any).Services.startup.shuttingDown = false;
            (Zotero as any).DBConnection = vi.fn(function () { return { test: vi.fn().mockResolvedValue(undefined) }; });
            (Zotero as any).PreferencePanes = { register: vi.fn().mockResolvedValue(undefined) };
            const addBlocker = vi.fn();
            (globalThis as any).ChromeUtils = {
                importESModule: vi.fn(() => ({ AsyncShutdown: { [phase]: { addBlocker, removeBlocker: vi.fn() } } })),
            };
            const hooks = await loadHooks();
            await hooks.onStartup();
            expect(addBlocker).toHaveBeenCalledWith('Beaver: end chat runs', expect.any(Function));
            const blocker = addBlocker.mock.calls[0][1] as () => Promise<void>;
            const observer = vi.mocked((globalThis as any).Services.obs.addObserver).mock.calls
                .find(([, topic]: [unknown, string]) => topic === 'quit-application')![0] as { observe(s: unknown, t: string): void };
            const events: string[] = [];
            const { LibraryMutations } = await import('../../src/services/libraryMutations');
            const instance = (globalThis as any).addon;
            instance.mutations = new LibraryMutations();
            instance.agentRuns = {
                cutOff: vi.fn((_reason: string, options?: { keepOpenOwner?: string | null }) => {
                    const kept = options?.keepOpenOwner?.startsWith('run:') ? options.keepOpenOwner : null;
                    events.push(kept ? `cut off, sockets closed but ${kept}` : 'cut off, every socket closed');
                    return kept ? () => { events.push('writing socket closed'); } : null;
                }),
                shutdown: vi.fn(() => { events.push('sessions ended'); }),
                detachWindow: vi.fn(),
                viewedSession: vi.fn(() => null),
                portOf: vi.fn(() => null),
                unrecorded: { dispose: vi.fn() },
            };
            instance.account.dispose = vi.fn(async () => { events.push('account disposed'); });
            instance.syncPause.resumeSyncNow = vi.fn(() => { events.push('sync released'); });
            return { hooks, blocker, observer, events, mutations: instance.mutations, instance };
        }

        /** A run's write that runs until `settle` is called. */
        function runningWrite(mutations: any, owner = 'run:s1') {
            let settle!: () => void;
            const done = mutations.run(() => new Promise<void>((resolve) => { settle = resolve; }), { owner });
            return { done, settle: () => settle() };
        }

        afterEach(() => { delete (globalThis as any).ChromeUtils; });

        it('cuts off and closes the runs at once, keeps the writing run open and Zotero\'s database open until the write settles, then disposes the account', async () => {
            const { hooks, blocker, observer, events, mutations, instance } = await startQuitting();
            const write = runningWrite(mutations);
            await Promise.resolve();
            const queuedRan = vi.fn();
            const queued = mutations.run(async () => { queuedRan(); }, { owner: 'run:s2' });
            const queuedOutcome = queued.then(() => 'ran', (error: { code?: string }) => error.code);

            observer.observe(null, 'quit-application-granted');
            // Synchronously, as the quit is granted.
            expect(events).toEqual(['cut off, sockets closed but run:s1']);
            const win = makeWindow();
            vi.mocked(Zotero.getMainWindows).mockReturnValue([win]);
            const unloading = hooks.onMainWindowUnload(win);
            observer.observe(null, 'quit-application');
            const holding = blocker();
            const appShutdown = hooks.onAppShutdown();
            let databaseMayClose = false;
            void appShutdown.then(() => { databaseMayClose = true; });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(databaseMayClose).toBe(false);
            expect(instance.account.dispose).not.toHaveBeenCalled();

            write.settle();
            await Promise.all([write.done, holding, appShutdown, unloading]);
            // A write queued behind it never runs.
            expect(await queuedOutcome).toBe('operation_cancelled');
            expect(queuedRan).not.toHaveBeenCalled();
            expect(events.slice(0, 4)).toEqual([
                'cut off, sockets closed but run:s1',
                'writing socket closed',
                'sessions ended',
                'sync released',
            ]);
            await vi.waitFor(() => expect(events).toContain('account disposed'));
            expect(events.indexOf('account disposed')).toBeGreaterThan(events.indexOf('sessions ended'));
        });

        it('ends the runs after the bound when the write never settles, without holding Zotero longer', async () => {
            const { hooks, blocker, observer, events, mutations } = await startQuitting();
            runningWrite(mutations);
            await Promise.resolve();
            vi.useFakeTimers();
            observer.observe(null, 'quit-application-granted');
            observer.observe(null, 'quit-application');
            let released = false;
            void Promise.all([blocker(), hooks.onAppShutdown()]).then(() => { released = true; });
            await vi.advanceTimersByTimeAsync(7_000);
            expect(released).toBe(false);
            expect(events).not.toContain('sessions ended');
            await vi.advanceTimersByTimeAsync(1_500);
            expect(released).toBe(true);
            // The writing run's socket closes too; its write is Zotero's to finish or roll back.
            expect(events.slice(0, 3)).toEqual([
                'cut off, sockets closed but run:s1',
                'writing socket closed',
                'sessions ended',
            ]);
        });

        it('rolls back a run\'s write still inside a Zotero transaction once the bound passed: its next check of its run fails', async () => {
            const { MockDBConnection } = await import('../mocks/mockDBConnection');
            const db = new MockDBConnection();
            await db.queryAsync('CREATE TABLE tagged (id INTEGER)');
            const { hooks, blocker, observer, events, mutations, instance } = await startQuitting();
            vi.useFakeTimers();
            let runOpen = true;
            instance.agentRuns.cutOff = vi.fn((_reason: string, options?: { keepOpenOwner?: string | null }) => (
                options?.keepOpenOwner ? () => { runOpen = false; events.push('writing socket closed'); } : null
            ));
            // A batch write: each step checks its run (`checkAborted`), then saves, slowly.
            const write = mutations.run(() => db.executeTransaction(async () => {
                for (let id = 1; id <= 3; id++) {
                    if (!runOpen) throw new Error('Request connection closed');
                    await db.queryAsync('INSERT INTO tagged VALUES (?)', [id]);
                    await new Promise((resolve) => setTimeout(resolve, 5_000));
                }
            }), { owner: 'run:s1' });
            const outcome = write.then(() => 'committed', (error: Error) => error.message);
            await vi.advanceTimersByTimeAsync(0);

            observer.observe(null, 'quit-application-granted');
            observer.observe(null, 'quit-application');
            let released = false;
            void Promise.all([blocker(), hooks.onAppShutdown()]).then(() => { released = true; });
            await vi.advanceTimersByTimeAsync(7_900);
            expect(released).toBe(false);
            await vi.advanceTimersByTimeAsync(200);
            // Beaver holds the quit no longer than its bound.
            expect(released).toBe(true);
            expect(events).toContain('writing socket closed');

            // The transaction's next step fails, and nothing of it is kept.
            await vi.advanceTimersByTimeAsync(5_000);
            expect(await outcome).toBe('Request connection closed');
            expect(await db.queryAsync('SELECT COUNT(*) AS n FROM tagged')).toEqual([{ n: 0 }]);
        });

        it.each([
            ['Beaver is disabled or updated', ['disable']],
            ['Beaver is disabled or updated, then Zotero quits', ['disable', 'quit']],
            ['Zotero quits, then Beaver is disabled', ['quit', 'disable']],
            ['Zotero is asked to quit twice', ['quit', 'quit']],
        ])('ends the runs and their sessions within its bound, from the first request on, when %s while a write never settles', async (_case, order) => {
            const { hooks, blocker, observer, events, mutations } = await startQuitting();
            vi.useFakeTimers();
            runningWrite(mutations);
            await vi.advanceTimersByTimeAsync(0);
            for (const step of order) {
                if (step === 'disable') void hooks.onShutdown();
                else observer.observe(null, 'quit-application-granted');
                await vi.advanceTimersByTimeAsync(1_000);
            }
            let released = false;
            void blocker().then(() => { released = true; });
            // 8 s from the first request, whichever it was.
            await vi.advanceTimersByTimeAsync(7_900 - order.length * 1_000);
            expect(released).toBe(false);
            await vi.advanceTimersByTimeAsync(200);
            expect(released).toBe(true);
            expect(events.filter((event) => event === 'sessions ended')).toHaveLength(1);
            // One cut-off for every entry point, with the first one's reason.
            expect(events.filter((event) => event.startsWith('cut off'))).toHaveLength(1);
        });

        it('ends the runs at once when no write is running', async () => {
            const { blocker, observer, events } = await startQuitting();
            observer.observe(null, 'quit-application-granted');
            await blocker();
            expect(events.slice(0, 2)).toEqual(['cut off, every socket closed', 'sessions ended']);
        });

        it('holds the quit before the windows close on Zotero 7, whose platform has no later quit phase', async () => {
            const { blocker, observer, events, mutations } = await startQuitting('quitApplicationGranted');
            const write = runningWrite(mutations);
            await Promise.resolve();
            observer.observe(null, 'quit-application-granted');
            let released = false;
            void blocker().then(() => { released = true; });
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(released).toBe(false);
            write.settle();
            await vi.waitFor(() => expect(released).toBe(true));
            expect(events).toContain('sessions ended');
        });
    });

    it('closes the database and stops background services on shutdown', async () => {
        const hooks = await loadHooks();
        const stop = vi.fn().mockResolvedValue(undefined), closeDatabase = vi.fn().mockResolvedValue(undefined);
        (globalThis as any).addon.db = { closeDatabase };
        (globalThis as any).addon.backgroundExtractor = { stop };
        await hooks.onShutdown();
        expect(stop).toHaveBeenCalledOnce(); expect(closeDatabase).toHaveBeenCalledOnce();
        expect((globalThis as any).addon.runtime.getSnapshot()).toEqual([]);
    });

    it('disposes instance auth during full shutdown unload', async () => {
        const hooks = await loadHooks();
        const win = makeWindow();
        (globalThis as any).addon.account.dispose = vi.fn().mockResolvedValue(undefined);

        vi.mocked(Zotero.getMainWindows).mockReturnValue([win]);

        await hooks.onMainWindowUnload(win);

        expect((globalThis as any).addon.account.dispose).toHaveBeenCalled();
        expect(mockCancelAllActiveTasks).toHaveBeenCalledOnce();
    });

    it.each([false, true])('clears the document owner after disposal (throws: %s)', async (throws) => {
        const hooks = await loadHooks();
        const win = makeWindow();
        const dispose = vi.fn(() => { if (throws) throw new Error('disposed'); });
        (globalThis as any).addon.documents = { dispose };
        vi.mocked(Zotero.getMainWindows).mockReturnValue([win]);
        await hooks.onMainWindowUnload(win);
        expect(dispose).toHaveBeenCalledOnce();
        expect((globalThis as any).addon.documents).toBeUndefined();
    });

    it('continues cleanup when instance auth disposal throws', async () => {
        const hooks = await loadHooks();
        const win = makeWindow();
        (globalThis as any).addon.account.dispose = vi.fn().mockRejectedValue(new Error('dispose failed'));

        vi.mocked(Zotero.getMainWindows).mockReturnValue([win]);

        await hooks.onMainWindowUnload(win);

        expect((globalThis as any).addon.account.dispose).toHaveBeenCalled();
        expect(ztoolkit.log).toHaveBeenCalledWith(expect.stringContaining('disposeAccount: Error: dispose failed'));
    });

    it('continues cleanup after instance auth disposal times out', async () => {
        vi.useFakeTimers();

        const hooks = await loadHooks();
        const win = makeWindow();
        (globalThis as any).addon.account.dispose = vi.fn(() => new Promise<void>(() => {}));

        vi.mocked(Zotero.getMainWindows).mockReturnValue([win]);

        const unloadPromise = hooks.onMainWindowUnload(win);
        await vi.advanceTimersByTimeAsync(3000);
        await unloadPromise;

        expect((globalThis as any).addon.account.dispose).toHaveBeenCalled();
        expect(Zotero.debug).toHaveBeenCalledWith(expect.stringContaining('disposeAccount timed out after 3000ms'));
    });

    it('clears the shutdown flag for the next startup even when cleanup throws', async () => {
        const hooks = await loadHooks();
        vi.mocked(ztoolkit.unregisterAll).mockImplementation(() => { throw new Error('cleanup failure'); });
        await hooks.onShutdown();
        expect(Zotero.__beaverShuttingDown).toBeUndefined();
    });

    it('disposes instance auth in fallback shutdown cleanup', async () => {
        const hooks = await loadHooks();
        const mainWin = makeWindow();
        (globalThis as any).addon.account.dispose = vi.fn().mockRejectedValue(new Error('dispose failed'));

        vi.mocked(Zotero.getMainWindow).mockReturnValue(mainWin);

        await hooks.onShutdown();

        expect((globalThis as any).addon.account.dispose).toHaveBeenCalled();
    });
});
