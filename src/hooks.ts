import type { WindowRuntime } from "./runtime/instance";
import { InstanceLocalEndpoints } from './services/instanceLocalEndpoints';
import { InstanceDocuments } from "./services/instanceDocuments";
import { InstanceBackground } from "./services/instanceBackground";
import { ZOTERO_PLUGIN_CLIENT_TYPE } from "@beaver/agent-core/protocol/agentProtocol";
import { setActionClient } from "@beaver/agent-core/types/actions";
import { version } from "../package.json";
import { getAllVersionUpdateMessageVersions } from "../react/constants/versionUpdateMessages";
import { disposeMuPDFWorker } from "./beaver-extract";
import { cleanupReaderIntegration, initReaderIntegration } from "./modules/readerIntegration";
import { cleanupReaderToolbarMenu, initReaderToolbarMenu } from "./modules/readerToolbarMenu";
import { cleanupNoteEditorExportMenu, initNoteEditorExportMenu } from "./modules/noteEditorExportMenu";
import { cleanupContextMenus, initContextMenus } from "./modules/zoteroContextMenu";
import { attachTableOpenLabels, detachTableOpenLabels } from "./modules/tableOpenMenuLabel";
import { attachMenuIntegrityCheck, MENU_INTEGRITY_CHECKS_ENABLED } from "./modules/zoteroMenuIntegrity";
import {
    registerTablesApi,
    unregisterTablesApi
} from "./services/artifacts/tablesApiHost";
import {
    cleanupTableReaderRedirect,
    initTableReaderRedirect,
} from "./services/artifacts/view/readerTableView";
import { BackgroundExtractor } from "./services/backgroundExtractor";
import { NewItemWatcher } from "./services/backgroundProcessing/newItemWatcher";
import { ReconcilerService } from "./services/backgroundProcessing/reconciler";
import { CitationService } from "./services/CitationService";
import { BeaverDB } from "./services/database";
import { DocumentCache } from "./services/documentCache";
import { createInstanceAccount } from './services/instanceAccount';
import { createInstanceTableFills } from './services/tableFills';
import { InstancePreferences } from './services/instancePreferences';
import { registerBeaverProtocolHandler, unregisterBeaverProtocolHandler } from "./services/protocolHandler";
import { BeaverUIFactory } from "./ui/ui";
import { openTable } from "./ui/openTable";
import { prepareRendererBundle } from "./ui/rendererBundle";
import { cleanupBeaverTabs, initBeaverTabs, recoverTabsAfterBeaverTabs, restoreBeaverTabs } from "./ui/beaverTabs";
import { cleanupTableTabs, initTableTabs } from "./ui/tableTab";
import {
    cleanupTableWindows,
    initTableWindows,
    onTableWindowCommand,
    onTableWindowLoad,
    onTableWindowMenuShowing,
    onTableWindowUnload,
    restoreTableWindows,
} from "./ui/tableWindow";
import { stopTableTabProbe } from "./ui/tableTabProbe";
import { cancelAllActiveTasks } from "./utils/backgroundTasks";
import { InstanceAgentRuns } from "./services/agentRuns/registry";
import { registerZoteroBusyContext, stopBusyContextHeartbeat } from "./services/busyContext";
import { registerZoteroSyncPause } from "./services/syncPause";
import { compareVersions } from "./utils/compareVersions";
import { configurePDFForBeaver } from "./utils/configurePDFForBeaver";
import { initLocale } from "./utils/locale";
import { clearPref, getPref, setPref } from "./utils/prefs";
import { addPendingVersionNotification } from "./utils/versionNotificationPrefs";
import { createZToolkit } from "./utils/ztoolkit";

/** Timeout for individual async shutdown operations to prevent hangs. */
const SHUTDOWN_TIMEOUT_MS = 3000;

/**
 * Race a promise against a timeout. Returns the promise result if it
 * settles before the deadline, otherwise resolves with `undefined` and
 * logs a warning.  Never rejects – callers should still wrap in try/catch
 * for safety, but a stalled operation will not block shutdown.
 */
function withShutdownTimeout<T>(
    promise: Promise<T>,
    label: string,
): Promise<T | undefined> {
    let timeoutId: ReturnType<typeof setTimeout>;
    return Promise.race([
        promise,
        new Promise<undefined>((resolve) => {
            timeoutId = setTimeout(() => {
                Zotero.debug(`[beaver] onMainWindowUnload: ${label} timed out after ${SHUTDOWN_TIMEOUT_MS}ms, continuing shutdown`);
                resolve(undefined);
            }, SHUTDOWN_TIMEOUT_MS);
        }),
    ]).finally(() => clearTimeout(timeoutId));
}

function ensureDocumentRuntime(): void {
    addon.documents ??= new InstanceDocuments();
    configurePDFForBeaver({ onWorkerStartFailure: info => addon.runtime.publish('document-worker:failure', info) });
}

function stopLocalIngress(): void {
    const endpoints = addon.localEndpoints;
    addon.localEndpoints = undefined;
    try { endpoints?.dispose(); } catch (error) { ztoolkit.log(`disposeLocalEndpoints: ${error}`); }
}

async function disposeAccountServices(): Promise<void> {
    stopLocalIngress();
    addon.threads.dispose();
    addon.presence.dispose();
    try { addon.documents?.dispose(); } catch (error) { ztoolkit.log(`disposeDocuments: ${error}`); }
    addon.documents = undefined;
    try { if (addon.background) await withShutdownTimeout(addon.background.dispose(), "disposeBackground"); }
    catch (error) { ztoolkit.log(`disposeBackground: ${error}`); }
    addon.background = undefined;
    try { addon.preferences?.dispose(); } catch (error) { ztoolkit.log(`disposePreferences: ${error}`); }
    try { if (addon.account) await withShutdownTimeout(addon.account.dispose(), 'disposeAccount'); }
    catch (error) { ztoolkit.log(`disposeAccount: ${error}`); }
}

let pluginDatabaseClose: Promise<void> | undefined;

/**
 * Close beaver.sqlite. Shutdown paths overlap at a quit (each window's unload,
 * the quit observer, APP_SHUTDOWN), so callers share a close in flight rather
 * than closing a connection that is already closing. A failed close leaves the
 * connection on `addon` for a later path to retry.
 */
function closePluginDatabase(): Promise<void> {
    const db = addon.db;
    if (!db) return Promise.resolve();
    return pluginDatabaseClose ??= db.closeDatabase()
        .then(() => { if (addon.db === db) addon.db = undefined; })
        .finally(() => { pluginDatabaseClose = undefined; });
}

/**
 * A chat window closed: it stops viewing its chat. Runs go on with no window;
 * a session with nothing to do ends.
 */
function detachFromAgentRuns(win: Window | null | undefined): void {
    const runtime = win ? addon.runtime.getWindow(win) : undefined;
    if (!runtime) return;
    try {
        addon.agentRuns?.detachWindow(runtime.id);
    } catch (e) {
        ztoolkit.log(`detachFromAgentRuns: ${e}`);
    }
}

/**
 * Restore the note previews a closing window shows. Resolves to the session
 * of the chat they belong to when it showed any, for `handOverNotePreview`.
 */
function restoreClosingNotePreviews(runtime: WindowRuntime): Promise<string | null> {
    const viewed = addon.agentRuns?.viewedSession(runtime.id) ?? null;
    return addon.notePreviews.detachOwner(runtime.id).then(
        (restored) => (restored ? viewed : null),
        (error) => {
            ztoolkit.log('Failed to restore closing window note previews', error);
            return null;
        },
    );
}

/**
 * Once the closed window's preview is restored and its panel removed, another
 * window that shows that chat may show the preview, as when a window leaves a
 * chat. After the panel: its removal clears preview banners in every editor.
 */
function handOverNotePreview(restored: Promise<string | null>): void {
    void restored.then((sessionId) => {
        if (sessionId) addon.agentRuns?.portOf(sessionId)?.notePreviewReleased();
    });
}

/** End every run session; nothing starts a run afterwards. Never throws. */
function disposeAgentRuns(reason: string): void {
    const runs = addon.agentRuns;
    addon.agentRuns = undefined;
    try {
        runs?.dispose(reason);
    } catch (e) {
        ztoolkit.log(`disposeAgentRuns: ${e}`);
    }
    try {
        stopBusyContextHeartbeat();
    } catch (e) {
        ztoolkit.log(`stopBusyContextHeartbeat: ${e}`);
    }
}

/**
 * Let the writes in flight settle before runs end at a quit or shutdown:
 * the fill jobs stop and flush their last commits, which need the mutation
 * queue, before the queue closes. Never throws: whatever fails here, the runs
 * are ended afterwards.
 */
async function settleWritesForShutdown(label: string): Promise<void> {
    const fills = addon.tableFills;
    addon.tableFills = undefined;
    try {
        // `dispose` bounds itself (`shutdownFlushMs`): the last commit
        // renders the snapshot, which a generic shutdown timeout would cut.
        if (fills) await fills.dispose();
    } catch (e) {
        ztoolkit.log(`${label}: disposing the table fills failed:`, e);
    }
    try {
        await addon.mutations.dispose();
    } catch (e) {
        ztoolkit.log(`${label}: mutations.dispose failed:`, e);
    }
}

/**
 * How long a quit waits for library writes still running (a run's, a table
 * fill's last commit) before it ends the runs anyway. Below the 10 s after
 * which AsyncShutdown reports a blocker as taking too long.
 */
const QUIT_WRITE_WAIT_MS = 8_000;

/** The instance's ending of its runs (`endRuns`), once started. */
let runsEnding: { promise: Promise<void>; tighten(reason: string, waitMs: number | null, endSessions: boolean): void } | undefined;

/**
 * End every run: Zotero quits (`endRunsAtQuit`), or Beaver is disabled,
 * updated or uninstalled (`disposePlugin`). Runs once per instance; every
 * later caller shares it, and a stricter one tightens it: a quit that comes
 * while a plugin shutdown waits for a write bounds that wait and ends the
 * sessions. Never rejects.
 *
 * 1. At once and synchronously: no run starts or writes any more; each chat
 *    whose response is cut off is recorded, and marked when no window showed
 *    it (preference writes); each run's socket closes with 1000 and
 *    `reason`, so the server learns at once that the run ended. Only the run
 *    whose library write is executing keeps its socket, so the write is not
 *    cut off midway.
 * 2. That write settles, and its socket closes: its result reaches the
 *    server first. A result the server may not have read is kept by the
 *    instance (`UnrecordedResults`), which stores it and sends it after the
 *    next start: once a quit is confirmed, Gecko refuses new requests, so
 *    it cannot be sent before Zotero exits.
 * 3. Meanwhile the other writes settle: running table fills flush their
 *    last commits, then queued writes are cancelled, and the write running
 *    then completes.
 * 4. With `endSessions` (a quit): every session ends, and Zotero's sync is
 *    released.
 *
 * `waitMs` bounds steps 2 and 3 together; null waits for the writes as long
 * as they take. When the bound passes, the writing run's socket closes and
 * the runs end anyway: a write still inside a Zotero transaction then fails
 * its next check of its run (`checkAborted`), and Zotero rolls it back.
 */
function endRuns(reason: string, { waitMs, endSessions }: { waitMs: number | null; endSessions: boolean }): Promise<void> {
    if (runsEnding) {
        runsEnding.tighten(reason, waitMs, endSessions);
        return runsEnding.promise;
    }
    const runs = addon.agentRuns;
    let finished = false;
    let deadlineAt: number | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let passDeadline!: () => void;
    const deadline = new Promise<void>((resolve) => { passDeadline = resolve; });
    /** Bound the waits to `ms` from now, unless an earlier bound is set. */
    const bound = (ms: number) => {
        if (finished) return;
        const at = Date.now() + ms;
        if (deadlineAt !== null && deadlineAt <= at) return;
        deadlineAt = at;
        clearTimeout(deadlineTimer);
        deadlineTimer = setTimeout(() => {
            ztoolkit.log(`endRuns: stopped waiting for the writes after ${ms} ms`);
            passDeadline();
        }, ms);
    };
    const wait = (promise: Promise<unknown>): Promise<void> =>
        Promise.race([promise.then(() => undefined, () => undefined), deadline]);
    let sessionsWanted: string | null = null;
    let sessionsEnded = false;
    /** At a quit no session outlives this, and none leaves Zotero's sync paused. */
    const endSessionsNow = () => {
        if (sessionsEnded || sessionsWanted === null) return;
        sessionsEnded = true;
        try {
            runs?.shutdown(sessionsWanted);
        } catch (e) {
            ztoolkit.log(`endRuns: ending the run sessions failed:`, e);
        }
        try {
            // At once, not on the timer each ended run armed.
            addon.syncPause.resumeSyncNow();
        } catch (e) {
            ztoolkit.log(`endRuns: resuming sync failed:`, e);
        }
    };
    const tighten = (by: string, ms: number | null, end: boolean) => {
        if (ms !== null) bound(ms);
        if (end) sessionsWanted ??= by;
        if (finished) endSessionsNow();
    };
    tighten(reason, waitMs, endSessions);

    const promise = (async () => {
        let closeWritingRun: (() => void) | null = null;
        try {
            runs?.beginShutdown();
            closeWritingRun = runs?.cutOff(reason, { keepOpenOwner: addon.mutations.runningOwner() }) ?? null;
        } catch (e) {
            ztoolkit.log(`endRuns: cutting the runs off failed:`, e);
        }
        try {
            // Started at once: running fills flush their last commits, then
            // queued writes are cancelled before any of them starts.
            const settling = settleWritesForShutdown('endRuns');
            if (closeWritingRun) {
                await wait(addon.mutations.runningSettled());
                // A turn of the event loop: the write's result reaches its socket before it closes.
                await new Promise((resolve) => setTimeout(resolve, 0));
                closeWritingRun();
            }
            await wait(settling);
        } catch (e) {
            ztoolkit.log(`endRuns: ending the runs failed:`, e);
        } finally {
            clearTimeout(deadlineTimer);
            finished = true;
            endSessionsNow();
        }
    })();
    runsEnding = { promise, tighten };
    return promise;
}

/** End every run at a quit, bounded (`endRuns`). */
function endRunsAtQuit(): Promise<void> {
    return endRuns('Zotero quitting', { waitMs: QUIT_WRITE_WAIT_MS, endSessions: true });
}

async function cleanupDevTemporaryAnnotations(
    win: Window | null | undefined,
): Promise<void> {
    if (process.env.NODE_ENV !== "development") return;

    const cleanup = (win as any)?.BeaverReact?.cleanupTemporaryAnnotations;
    if (typeof cleanup !== "function") return;

    try {
        await withShutdownTimeout(cleanup(), "cleanupTemporaryAnnotations");
    } catch (e) {
        ztoolkit.log(`cleanupTemporaryAnnotations: ${e}`);
    }
}

let isAppQuitting = false;
/** Set once a quit's app-wide cleanup has started in a window's unload. */
let globalCleanupStarted = false;
let quitObserverRegistered = false;

/**
 * Holds Zotero's quit while Beaver ends its runs (`endRunsAtQuit`, bounded):
 * a blocker of the earliest AsyncShutdown phase of a quit the platform has.
 * Gecko spins the event loop until it resolves, before it leaves that phase
 * and before the network is torn down, so a write still running settles and
 * its result goes out on its run's socket, which is still open.
 *
 * Firefox 140 and 153 (Zotero 8–11) have `appShutdownConfirmed`, the
 * `quit-application` phase, entered once the windows have closed; Firefox 115
 * (Zotero 7) only has `quitApplicationGranted`, entered before they close.
 * Zotero's own database stays open meanwhile in every version: Zotero closes
 * it only after the plugins' APP_SHUTDOWN has settled, which waits for the
 * same promise (`disposeAppServices`).
 */
const quitBlocker = (): Promise<void> => runsEnding?.promise ?? Promise.resolve();
let quitPhase: { addBlocker(name: string, blocker: () => Promise<void>): void; removeBlocker(blocker: () => Promise<void>): void } | undefined;
const quitObserver = {
    observe(_subject: any, topic: string) {
        if (topic === "quit-application-granted" || topic === "quit-application") {
            stopLocalIngress();
            isAppQuitting = true;
            Zotero.__beaverShuttingDown = true;
            // While every window is still open and the network is up: the
            // runs are cut off, recorded and closed at once, and what is
            // left of them waits for the writes running.
            void endRunsAtQuit();
        }
        // Dispose the account and close beaver.sqlite only once the runs
        // have ended (a write that is still running checks the account), and
        // before the profile-before-change barrier where Sqlite.sys.mjs waits
        // for all connections.
        if (topic === "quit-application") {
            const teardown = () => {
                void disposeAccountServices();
                try {
                    if (addon) {
                        closePluginDatabase().catch((error: unknown) => {
                            Zotero.logError(error as Error);
                        });
                    }
                } catch (_) {
                    // Best-effort — process is dying
                }
            };
            void endRunsAtQuit().finally(teardown);
        }
    },
};

function registerQuitObserver(): void {
    if (quitObserverRegistered) return;
    try {
        Services.obs.addObserver(quitObserver, "quit-application-granted");
        Services.obs.addObserver(quitObserver, "quit-application");
        quitObserverRegistered = true;
    } catch (error) {
        ztoolkit.log(`registerQuitObserver: Failed to register quit observer: ${error}`);
    }
    try {
        const { AsyncShutdown } = ChromeUtils.importESModule('resource://gre/modules/AsyncShutdown.sys.mjs') as {
            AsyncShutdown: { appShutdownConfirmed?: NonNullable<typeof quitPhase>; quitApplicationGranted?: NonNullable<typeof quitPhase> };
        };
        quitPhase = AsyncShutdown.appShutdownConfirmed ?? AsyncShutdown.quitApplicationGranted;
        if (!quitPhase) throw new Error('no quit shutdown phase');
        quitPhase.addBlocker('Beaver: end chat runs', quitBlocker);
    } catch (error) {
        quitPhase = undefined;
        ztoolkit.log(`registerQuitObserver: Failed to register the quit blocker: ${error}`);
    }
}

function unregisterQuitObserver(): void {
    try {
        quitPhase?.removeBlocker(quitBlocker);
    } catch (error) {
        ztoolkit.log(`unregisterQuitObserver: Failed to remove the quit blocker: ${error}`);
    }
    quitPhase = undefined;
    if (!quitObserverRegistered) return;
    try {
        Services.obs.removeObserver(quitObserver, "quit-application-granted");
        Services.obs.removeObserver(quitObserver, "quit-application");
    } catch (error) {
        ztoolkit.log(`unregisterQuitObserver: Failed to unregister quit observer: ${error}`);
    } finally {
        quitObserverRegistered = false;
    }
}

/**
 * Handles upgrade tasks between plugin versions.
 * @param lastVersion The previously installed version
 * @param currentVersion The current plugin version
 */
async function handleUpgrade(lastVersion: string, currentVersion: string) {
    // Mark welcome onboarding as shown for existing users who are upgrading.
    // This prevents the first-install popup from showing to users who already have the plugin.
    // The reader tip is intentionally NOT suppressed — existing users should see it once.
    if (!getPref('onboardingWelcomeShown')) {
        setPref('onboardingWelcomeShown', true);
    }

    const knownVersions = getAllVersionUpdateMessageVersions();
    if (knownVersions.length && lastVersion) {
        const versionsToNotify = knownVersions
            .filter((versionToNotify) =>
                compareVersions(lastVersion, versionToNotify) < 0 &&
                compareVersions(currentVersion, versionToNotify) >= 0,
            )
            .sort(compareVersions);

        versionsToNotify.forEach((versionToNotify) => {
            addPendingVersionNotification(versionToNotify);
            ztoolkit.log(`handleUpgrade: Queued version notification for ${versionToNotify}.`);
        });
    }

    // Upgrade to 0.11.2 or newer: re-embed items with corrected title/date field mappings
    if (compareVersions(lastVersion, '0.11.2') < 0 && compareVersions(currentVersion, '0.11.2') >= 0) {
        setPref('runEmbeddingFullDiff', true);
        ztoolkit.log(`handleUpgrade: Upgrade detected to ${currentVersion}. Flag set for embedding full diff.`);
    }
}

/**
 * Open the plugin database, releasing Zotero's pane lock if the open takes it.
 *
 * Zotero 10 runs an integrity check whenever a database's WAL file wasn't
 * truncated by a clean shutdown (force quit, crash, `kill`). The check displays
 * the modal pane overlay ("Checking database integrity…") and locks the pane,
 * but only the corruption path restores the previous display — a check that
 * passes leaves the overlay up. That is invisible for Zotero's own database,
 * which is opened while the pane is still locked during startup and unlocked
 * afterwards by `ZoteroPane.makeVisible()`. We open after `uiReadyPromise`, so
 * the overlay would instead stay up for the rest of the session, with no way
 * for the user to dismiss it.
 *
 * Only clears a lock that this open introduced, so a lock held by another
 * operation is left alone. Zotero 7-9 put plugin databases in rollback-journal
 * mode and have no such check, so the lock never appears and this is a no-op.
 */
async function openPluginDatabase(dbConnection: _ZoteroTypes.DB): Promise<void> {
    const wasLocked = Zotero.locked;
    await dbConnection.test();
    if (!wasLocked && Zotero.locked) {
        ztoolkit.log("Database open locked the Zotero pane (unclean shutdown integrity check) — releasing it");
        Zotero.hideZoteroPaneOverlays();
    }
}

async function onStartup() {
    // -------- Beaver tabs: Zotero tab hooks, before any await --------
    // A main window restores its tabs as it loads, and a saved Beaver tab
    // without its `restoreState` hook costs every tab after it. The earlier the
    // hooks are in, the fewer windows can restore without them; the first
    // window of a cold start is repaired in `onMainWindowLoad`.
    initBeaverTabs();
    initTableTabs((ref, options) => openTable(ref, options));
    initTableWindows((ref) => openTable(ref, { openIn: 'window' }));
    // The first window's renderer waits for Zotero's UI; compiling its bundle
    // now, off the main thread, overlaps the two.
    void prepareRendererBundle();

    await Promise.all([
        Zotero.initializationPromise,
        Zotero.unlockPromise,
        Zotero.uiReadyPromise,
    ]);

    // If the user quit Zotero before plugins finished initializing, the
    // promises above still resolve but the app is already tearing down.
    // Bail out to avoid opening resources that can never be cleaned up.
    if (Services?.startup?.shuttingDown || Zotero.__beaverShuttingDown) {
        ztoolkit.log("Startup aborted: app is already shutting down");
        return;
    }

    registerQuitObserver();
    // Times the open Zotero transaction for the busy diagnostics.
    addon.transactionWatch.start();
    // Capture staging diagnostics without changing the profile's logging preferences.
    if (process.env.BUILD_ENV === 'staging' && !Zotero.Debug.storing) {
        Zotero.Debug.setStore(true);
    }
    initLocale();
    ztoolkit.log("Startup");

    // Retired preferences: nothing reads them, so a value left by an earlier
    // version is dropped rather than carried in the profile indefinitely.
    clearPref("backgroundProcessingContinuous");
    clearPref("autoApplyAnnotations");

    // -------- Configure the PDF package (esbuild bundle copy) --------
    // Idempotent. Must run before any PDF op. The webpack bundle calls the
    // same adapter from `react/index.tsx` for its own copy of the config.
    ensureDocumentRuntime();

    // -------- Declare the client actions are gated on --------
    // Each bundle holds its own copy of this seam, so the webpack bundle
    // registers the same value from `react/index.tsx`.
    setActionClient(ZOTERO_PLUGIN_CLIENT_TYPE);

    // -------- Store plugin version --------
    addon.pluginVersion = version;
    addon.preferences ??= new InstancePreferences();
    addon.account ??= createInstanceAccount();
    addon.threads.start(addon.account);
    addon.account.start();
    addon.localEndpoints ??= new InstanceLocalEndpoints();
    addon.localEndpoints.start(addon.account, addon.preferences);
    // Chat runs execute here; register the transport seams they read.
    registerZoteroBusyContext();
    registerZoteroSyncPause();
    addon.agentRuns ??= new InstanceAgentRuns();
    addon.agentRuns.start(addon.account);
    addon.tableFills ??= createInstanceTableFills();
    ztoolkit.log(`Plugin version: ${version}`);

    // -------- Initialize database --------
    // Wrap in try/catch so that if any later initialization step fails
    // (e.g. main window already destroyed), we still close the DB
    // connection.  An unclosed connection triggers a FATAL AsyncShutdown
    // timeout crash in Mozilla's Sqlite.sys.mjs shutdown blocker.
    const dbConnection = new Zotero.DBConnection("beaver");
    const beaverDB = new BeaverDB(dbConnection);
    addon.db = beaverDB;

    try {
        // Test connection and initialize schema
        await openPluginDatabase(dbConnection);
        await beaverDB.initDatabase(version);

        // -------- Initialize Document Cache --------
        const documentCache = new DocumentCache(beaverDB);
        await documentCache.init();
        await documentCache.runStartupGC();
        addon.documentCache = documentCache;
        ztoolkit.log("DocumentCache initialized successfully");

        // -------- Handle plugin upgrade --------
        const lastVersion = getPref('installedVersion');
        if (lastVersion && lastVersion !== version) {
            await handleUpgrade(lastVersion, version);
        }

        // -------- Set installed version --------
        setPref('installedVersion', version);
        ztoolkit.log(`Installed version: ${getPref('installedVersion')}`);

        // -------- Initialize background extraction processor --------
        const backgroundExtractor = new BackgroundExtractor();
        addon.backgroundExtractor = backgroundExtractor;
        addon.background = new InstanceBackground();
        await addon.background.start(addon.account!);
        backgroundExtractor.start();
        ztoolkit.log("BackgroundExtractor started");

        // Whole-library producers are independently pref-gated. They only
        // enumerate searchable libraries mirrored from the webpack profile.
        const processingReconciler = new ReconcilerService();
        addon.processingReconciler = processingReconciler;
        processingReconciler.start();
        const newItemWatcher = new NewItemWatcher();
        addon.newItemWatcher = newItemWatcher;
        newItemWatcher.start();
        ztoolkit.log("Background processing producers started");

        try {
            const legacyContentCache = PathUtils.join(Zotero.Profile.dir, "beaver", "content-cache");
            if (await IOUtils.exists(legacyContentCache)) {
                await IOUtils.remove(legacyContentCache, { recursive: true });
            }
        } catch (error) {
            ztoolkit.log(`Legacy content-cache cleanup failed: ${error}`);
        }

        // -------- Initialize Citation Service with caching --------
        const citationService = new CitationService(ztoolkit);
        addon.citationService = citationService;
        ztoolkit.log("CitationService initialized successfully");

        // -------- Register keyboard shortcuts --------
        BeaverUIFactory.registerShortcuts();

        // -------- Register protocol handler (zotero://beaver) --------
        registerBeaverProtocolHandler();

        // -------- Register Zotero 8 context menus (no-op on Zotero 7) --------
        initContextMenus();

        // -------- Register reader text selection popup & context menu --------
        initReaderIntegration();

        // -------- Register reader toolbar dropdown menu --------
        await initReaderToolbarMenu();

        // -------- "Export with Beaver" in the note editor's More menu --------
        initNoteEditorExportMenu();

        // -------- Readers on a stored table go to the Beaver tab --------
        // A reader tab is replaced when it is added (`initTableTabs`); this
        // catches restored reader tabs and reader windows as they load.
        initTableReaderRedirect();

        // -------- Publish the table surfaces to the other bundle --------
        // The reader redirect and the table tabs keep module state, so they
        // live in this bundle only. Anything on the webpack side reaches
        // them through `Zotero.__beaverTables` rather than importing them,
        // which would give it a second, permanently empty copy.
        registerTablesApi();

        // -------- Register Zotero preferences pane --------
        await Zotero.PreferencePanes.register({
            pluginID: addon.data.config.addonID,
            src: rootURI + 'content/beaverZoteroPrefs.xhtml',
            scripts: [rootURI + 'content/beaverZoteroPrefs.js'],
            id: 'beaver-prefpane',
            label: 'Beaver',
            image: rootURI + 'content/icons/beaver@0.5x.png',
        });

        // -------- Load UI for all windows --------
        watchMainWindows();
        const mainWindows = Zotero.getMainWindows();
        if (mainWindows.length > 0) {
            await Promise.all(
                mainWindows.map((win) => onMainWindowLoad(win)),
            );
        }
    } catch (error) {
        await disposeAccountServices();
        // If startup fails after opening the DB, close it immediately
        // to prevent AsyncShutdown timeout → FATAL ERROR crash.
        ztoolkit.log(`Startup failed, closing database: ${error}`);
        // Stop the background extractor
        try {
            addon.newItemWatcher?.stop();
            addon.newItemWatcher = undefined;
            addon.processingReconciler?.stop();
            addon.processingReconciler = undefined;
            if (addon.backgroundExtractor) {
                await addon.backgroundExtractor.stop();
                addon.backgroundExtractor = undefined;
            }
        } catch (stopError) {
            ztoolkit.log(`Failed to stop backgroundExtractor during startup error recovery: ${stopError}`);
        }
        try {
            await closePluginDatabase();
        } catch (closeError) {
            ztoolkit.log(`Failed to close database during startup error recovery: ${closeError}`);
        }
        throw error;
    }
}

function onStandaloneWindowLoad(win: Window): void {
    if (win.closed || addon.runtime.getWindow(win)) return;
    addon.runtime.attachWindow(win, "standalone");
    registerMainWindowFtl(win);
    BeaverUIFactory.registerChatPanel(win);
}

/** A table window loaded: its table (`tableWindow.ts`), and Beaver's shortcuts. */
function onTableWindowLoaded(win: Window): void {
    onTableWindowLoad(win);
    BeaverUIFactory.attachShortcuts(win);
}

function onStandaloneWindowUnload(win: Window): void {
    const runtime = addon.runtime.getWindow(win);
    if (!runtime || !addon.runtime.markClosing(win)) return;
    addon.mutations.cancelOwner(runtime.id);
    const previews = restoreClosingNotePreviews(runtime);
    detachFromAgentRuns(win);
    addon.syncPause.releaseOwnerRuns(runtime.id);
    BeaverUIFactory.closeWindowsRenderedBy(win);
    BeaverUIFactory.removeChatPanel(win);
    handOverNotePreview(previews);
    unregisterMainWindowFtl(win);
    addon.runtime.detachWindow(win);
}

async function onMainWindowLoad(win: Window): Promise<void> {
    // Zotero 11 calls this again for a window Beaver attached at startup
    // without a library view, once its first one loads. The renderer adds the
    // library sidebar itself when that view's tab is selected.
    if (win.closed || addon.runtime.getWindow(win)) return;
    const runtime = addon.runtime.attachWindow(win);

    // Zotero 11 reports main windows to plugins by their library views: a
    // window without a loaded one never reports its unload. Follow the
    // window's own unload as well; the second call is a no-op. Earlier
    // versions report every main window's close themselves.
    if (Array.isArray((win as any).ZoteroPane?.libraryViews)) {
        const onWindowUnload = () => { void onMainWindowUnload(win, { windowUnloading: true }); };
        win.addEventListener("unload", onWindowUnload);
        addon.runtime.addWindowCleanup(runtime, () => win.removeEventListener("unload", onWindowUnload));
    }

    // Create ztoolkit for every window
    addon.data.ztoolkit = createZToolkit();

    // Re-configure the PDF package on every main-window load. Required for
    // the macOS close-last-window-then-reopen lifecycle (see CLAUDE.md):
    // `onStartup()` does not re-run, but the package's module-scope config
    // must be configured before this window can dispatch document work.
    // Idempotent — `configurePDF()` overwrites prior config.
    ensureDocumentRuntime();

    registerMainWindowFtl(win);

    // Wait for the UI to be ready
    await Promise.all([
        Zotero.initializationPromise,
        Zotero.unlockPromise,
        Zotero.uiReadyPromise,
    ]);

    if (runtime.status === 'closing' || addon.runtime.getWindow(win) !== runtime) return;
    if (win.closed) {
        addon.runtime.detachWindow(win);
        return;
    }

    BeaverUIFactory.registerChatPanel(win);
    attachTableOpenLabels(win, (ref) => openTable(ref, { openIn: 'window' }));
    if (MENU_INTEGRITY_CHECKS_ENABLED) addon.runtime.addWindowCleanup(runtime, attachMenuIntegrityCheck(win));

    // Tabs a cold start's session restore lost to a saved Beaver tab, then
    // the Beaver tabs a quit, plugin reload or last-window close left for this
    // window (once its renderer can host them).
    void recoverTabsAfterBeaverTabs(win)
        .catch((error) => ztoolkit.log(`recoverTabsAfterBeaverTabs: ${error}`))
        .then(() => restoreBeaverTabs(win))
        .catch((error) => ztoolkit.log(`restoreBeaverTabs: ${error}`));
    // Table windows a quit or a Beaver shutdown left open. They need no main
    // window's renderer; the record is consumed, so only the first window to
    // load reopens them.
    void restoreTableWindows().catch((error) => ztoolkit.log(`restoreTableWindows: ${error}`));

    ztoolkit.log("UI ready");
    
    // Load styles for this window
    loadStylesheet();
    loadKatexStylesheet(win);
    ztoolkit.log("Styles loaded for window");
}

const MAIN_WINDOW_URL = "chrome://zotero/content/zoteroPane.xhtml";
type WindowMediatorListener = { onOpenWindow(xulWindow: any): void; onCloseWindow(xulWindow: any): void };
let mainWindowListener: WindowMediatorListener | null = null;

/**
 * Attach to main windows as they open. Zotero 11 reports a main window to
 * plugins only once a library view in it has loaded, so a window opened on a
 * reader (a tab moved to a new window) would otherwise have no Beaver until
 * its library tab is shown. Zotero 7–10 report every main window themselves.
 */
function watchMainWindows(): void {
    if (mainWindowListener) return;
    const listener: WindowMediatorListener = {
        onOpenWindow(xulWindow: any) {
            const win = xulWindow?.docShell?.domWindow as Window | undefined;
            win?.addEventListener("load", () => {
                const pane = (win as any).ZoteroPane;
                if (win.location?.href !== MAIN_WINDOW_URL || !Array.isArray(pane?.libraryViews)) return;
                // Resolves once the window has its tabs, context pane and the
                // tab it was opened for.
                Promise.resolve(pane.loadedPromise)
                    .then(() => {
                        if (mainWindowListener !== listener || win.closed || !addon.data.alive) return;
                        return onMainWindowLoad(win);
                    })
                    .catch((error: unknown) => Zotero.logError(error as Error));
            }, { once: true });
        },
        onCloseWindow() {},
    };
    mainWindowListener = listener;
    Services.wm.addListener(listener as any);
}

function unwatchMainWindows(): void {
    if (!mainWindowListener) return;
    Services.wm.removeListener(mainWindowListener as any);
    mainWindowListener = null;
}

/**
 * Whether Zotero reported a window unloaded only because its last library
 * view closed. Zotero 11 does that while the window and its reader tabs stay
 * open; Beaver keeps serving them and cleans up on the window's own unload.
 * When the window itself closes, its library views are still registered.
 */
function onlyLibraryViewsClosed(win: Window): boolean {
    if (win.closed || isAppQuitting || (Services?.startup?.shuttingDown ?? false)) return false;
    const views = (win as any).ZoteroPane?.libraryViews;
    return Array.isArray(views) && views.length === 0;
}

/**
 * Cleanup handler for main window unload.
 *
 * IMPORTANT: This is where ALL cleanup must happen because:
 * 1. onShutdown() is called AFTER Zotero's internal shutdown begins
 * 2. By the time onShutdown() runs, the crash has already occurred
 * 3. Cleanup must happen during window unload, before Zotero's internal cleanup
 *
 * The cleanup order matters to prevent SIGSEGV crashes:
 * 1. Dispose native resources (MuPDF WASM, database)
 * 2. Unregister Zotero.Reader event listeners
 * 3. Restore Zotero.Reader.onChangeSidebarWidth
 * 4. Unmount React components
 * 5. Unload stylesheets
 */
async function onMainWindowUnload(
    win: Window,
    { windowUnloading = false }: { windowUnloading?: boolean } = {},
): Promise<void> {
    if (!windowUnloading && onlyLibraryViewsClosed(win)) {
        ztoolkit.log("onMainWindowUnload: last library view closed, keeping the open window");
        return;
    }
    const runtime = addon.runtime.getWindow(win);
    if (!addon.runtime.markClosing(win)) return;
    let previews: Promise<string | null> | null = null;
    if (runtime) {
        addon.mutations.cancelOwner(runtime.id);
        previews = restoreClosingNotePreviews(runtime);
    }
    ztoolkit.log("onMainWindowUnload: Starting cleanup");

    try {
        // Close first: later steps can await, and the window may be gone when
        // this handler returns. Read quitting and the window count here — the
        // later scope check runs after those awaits.
        const appGoingAway = isAppQuitting || (Services?.startup?.shuttingDown ?? false);
        // Runs belong to the instance, not to this window: closing it only
        // stops it viewing its chat. A quit ends them (`endRunsAtQuit`,
        // started as the quit was granted): parked when they wait only on
        // cards, else closed and recorded so the next start offers to reopen
        // the chat.
        if (appGoingAway) await endRunsAtQuit();
        detachFromAgentRuns(win);

        // Determine cleanup scope BEFORE unmounting React, so we can set
        // the shutdown flag before React cleanup effects run.
        const remainingWindows = Zotero.getMainWindows().filter(w => w !== win && !w.closed);
        const isLastWindow = remainingWindows.length === 0;
        const isAppShuttingDown = Services?.startup?.shuttingDown ?? false;
        const shouldRunGlobalCleanup = isLastWindow && (isAppQuitting || isAppShuttingDown);

        // If this is a full shutdown, signal it BEFORE React unmount.
        // React cleanup effects (useEmbeddingIndex, etc.)
        // check this flag to skip fire-and-forget async operations that
        // would otherwise outlive the plugin and cause segfaults.
        if (shouldRunGlobalCleanup) {
            ztoolkit.log("onMainWindowUnload: Setting shutdown flag and cancelling in-flight operations");
            Zotero.__beaverShuttingDown = true;
            addon.data.alive = false;

            await disposeAccountServices();

            // Cancel all background tasks (sync, PDF fetch, metadata enrich)
            // and clear their 60-second cleanup timers that keep the event loop alive.
            cancelAllActiveTasks();
        }

        // Clean up window-specific resources

        // Clean up event bus for this window
        if (win.__beaverEventBus) {
            win.__beaverEventBus = null;
        }

        // Stop the busy-context heartbeat timer (registered by busyContext.ts in
        // the webpack bundle) so it doesn't outlive the window.
        try {
            win.__beaverStopBusyHeartbeat?.();
        } catch (e) {
            ztoolkit.log(`stopBusyHeartbeat: ${e}`);
        }

        // Release the sync pauses this window's own library writes hold
        // (a run's are its session's, released when the run ends).
        try {
            if (runtime) addon.syncPause.releaseOwnerRuns(runtime.id);
        } catch (e) {
            ztoolkit.log(`releaseOwnerRuns: ${e}`);
        }

        // Preferences borrows this renderer and must unmount before its owner.
        BeaverUIFactory.closeWindowsRenderedBy(win, isLastWindow);

        // Dev-only: visualizer highlights are temporary reader annotations
        // owned by the React bundle, so clear them before unmounting React.
        await cleanupDevTemporaryAnnotations(win);

        // Remove React components and DOM elements for this window.
        // React cleanup effects run here — they will see the shutdown
        // flag and skip any fire-and-forget DB/network operations.
        BeaverUIFactory.removeChatPanel(win);
        addon.runtime.detachWindow(win);
        detachTableOpenLabels(win);

        // Remove the <link rel="localization"> we added in onMainWindowLoad.
        // Leaving it behind after disable causes the locale bundle to log
        // "Missing resource" and emits an uncaught promise rejection on the
        // next popup translation, breaking Zotero's right-click menu.
        unregisterMainWindowFtl(win);

        if (!isLastWindow) {
            ztoolkit.log("onMainWindowUnload: Other windows remain, skipping global cleanup");
            return;
        }


        if (!shouldRunGlobalCleanup) {
            ztoolkit.log("onMainWindowUnload: Last window closed but app still running, skipping global cleanup");
            return;
        }

        // At a quit every window can read as closed, so each unload can take
        // itself for the last one. The app-wide cleanup disposes the window
        // registry, which would cut short the unload of a window still
        // attached, so it runs once, in the last window to finish its own.
        if (addon.runtime.getSnapshot().some((other) => other.kind === "main")) {
            ztoolkit.log("onMainWindowUnload: Other windows still closing, skipping global cleanup");
            return;
        }
        if (globalCleanupStarted) return;
        globalCleanupStarted = true;
        ztoolkit.log("onMainWindowUnload: Last window closing, running global cleanup");

        // Global cleanup - only run when last window closes

        addon.newItemWatcher?.stop();
        addon.newItemWatcher = undefined;
        addon.processingReconciler?.stop();
        addon.processingReconciler = undefined;

        // 2. Stop the background extraction processor. It owns the
        //    background MuPDFWorkerClient and an in-flight extraction may
        //    still be running; the stop() call aborts it cooperatively and
        //    disposes the worker.
        if (addon.backgroundExtractor) {
            await withShutdownTimeout(
                addon.backgroundExtractor.stop(),
                "backgroundExtractor.stop",
            );
            addon.backgroundExtractor = undefined;
        }

        // 3. Terminate the remaining MuPDF worker(s). Sentencex lives
        //    inside the worker and dies with `worker.terminate()`. With
        //    `name` omitted, disposes any slot still alive (the hot one
        //    in the steady state; the background slot was already
        //    disposed by step 2).
        await withShutdownTimeout(disposeMuPDFWorker(), "disposeMuPDFWorker");

        addon.documentCache = undefined;

        // 4. Close database connection
        await withShutdownTimeout(closePluginDatabase(), "closeDatabase");

        // 4. Dispose CitationService
        if (addon.citationService) {
            addon.citationService.dispose();
            addon.citationService = undefined;
        }

        // 5. Unregister keyboard shortcuts (clears interval, unregisters Zotero.Reader listeners)
        BeaverUIFactory.unregisterShortcuts();

        // Dispose the plugin-owned window registry and reader-width dispatcher.
        addon.runtime.disposeInstance();

        // 7. Unload stylesheets
        unloadKatexStylesheet(win);
        unloadStylesheet();

        // 8. Unregister ztoolkit
        ztoolkit.unregisterAll();
        addon.data.dialog?.window?.close();

        // 9. Close separate Beaver and preferences windows if any survived
        //    (normally already closed above, before React was torn down)
        BeaverUIFactory.closeBeaverWindow();
        BeaverUIFactory.closePreferencesWindow();

        // 10. Unregister quit observer and the main window watcher
        unregisterQuitObserver();
        unwatchMainWindows();

        // 11. Unregister context menus
        cleanupContextMenus();

        // 12. Unregister reader integration listeners, including the redirect
        //     of readers on a table.
        cleanupReaderIntegration();
        // The tabs close (and are remembered) while their kinds are still registered.
        cleanupBeaverTabs();
        cleanupTableTabs();
        stopTableTabProbe();
        unregisterTablesApi();
        cleanupTableReaderRedirect();

        // 13. Unregister reader toolbar menu and the note editor export entry
        cleanupReaderToolbarMenu();
        cleanupNoteEditorExportMenu();

        // 14. Unregister protocol handler
        unregisterBeaverProtocolHandler();

        // 15. Drop React-bundle cross-bundle globals attached to Zotero
        Zotero.__beaverShuttingDown = undefined;
        Zotero.__beaverWrittenAnnotationItems = undefined;
        Zotero.__beaverWrittenAnnotationKeys = undefined;

        ztoolkit.log("onMainWindowUnload: Cleanup completed successfully");
    } catch (error: any) {
        ztoolkit.log(`onMainWindowUnload: Error during cleanup: ${error.message}`);
    } finally {
        if (addon.runtime.getWindow(win) === runtime) {
            BeaverUIFactory.closeWindowsRenderedBy(win);
            BeaverUIFactory.removeChatPanel(win);
            addon.runtime.detachWindow(win);
        }
        if (previews) handOverNotePreview(previews);
    }
}

/**
 * Global AUTHOR_SHEETs, in cascade order.
 *
 * The `agent-ui-*` sheets come from `packages/agent-ui/src/theme/` and are copied
 * into `addon/content/styles/` at build time by `scripts/copy-agent-ui-css.mjs`,
 * so they are generated, not checked in. `agent-ui-tokens.css` holds Beaver's own
 * custom properties plus the documented contract of platform tokens Zotero
 * supplies; `agent-ui-utilities.css` holds the utility layer, scoped
 * `.beaver-root`; `agent-ui-components.css` holds the shared component rules —
 * the sign-in surface, the link vocabulary, the composer and the bars that dock
 * to it, the editor field and the tooltip family.
 *
 * Order is the cascade. The shared sheets are registered *before* `beaver.css` so
 * this client's own rules win at equal specificity — the package supplies the
 * shared baseline, this client adapts it. Tokens precede the utilities that
 * consume them, and the components sheet follows both: it is written in that
 * vocabulary and has to beat it where the two land on one element, which
 * `.text-link` beside `.font-color-secondary` does.
 *
 * Kept as separate sheets rather than concatenated, so provenance stays readable
 * and the shared files are byte-identical to what the Word add-in imports. Keep
 * this list in step with the `<?xml-stylesheet?>` links in `beaverWindow.xhtml`
 * and `beaverPreferences.xhtml`.
 */
const GLOBAL_STYLESHEETS = [
    "agent-ui-tokens.css",
    "agent-ui-utilities.css",
    "agent-ui-components.css",
    "agent-ui-table.css",
    "beaver.css",
];

function loadStylesheet() {
    const ssService = Cc["@mozilla.org/content/style-sheet-service;1"]
        .getService(Ci.nsIStyleSheetService);
    const sheetType = Ci.nsIStyleSheetService.AUTHOR_SHEET!;
    for (const name of GLOBAL_STYLESHEETS) {
        const styleURI = `chrome://${addon.data.config.addonRef}/content/styles/${name}`;
        const styleSheet = Services.io.newURI(styleURI);
        // Per sheet, so one missing file cannot cost the others. The agent-ui
        // sheets are copied in at build time rather than checked in, so a build
        // that skipped `copy:agent-ui-css` would otherwise take beaver.css down
        // with it and render the whole plugin unstyled.
        try {
            if (ssService.sheetRegistered(styleSheet, sheetType)) {
                ssService.unregisterSheet(styleSheet, sheetType);
            }
            ssService.loadAndRegisterSheet(styleSheet, sheetType);
        } catch (error) {
            Zotero.logError(
                new Error(`Beaver: failed to register ${name}: ${error}`),
            );
        }
    }
}

function unloadStylesheet() {
    const ssService = Cc["@mozilla.org/content/style-sheet-service;1"]
        .getService(Ci.nsIStyleSheetService);
    const sheetType = Ci.nsIStyleSheetService.AUTHOR_SHEET!;
    for (const name of GLOBAL_STYLESHEETS) {
        const styleURI = `chrome://${addon.data.config.addonRef}/content/styles/${name}`;
        const styleSheet = Services.io.newURI(styleURI);
        if (ssService.sheetRegistered(styleSheet, sheetType)) {
            ssService.unregisterSheet(styleSheet, sheetType);
        }
    }
}

/**
 * Load KaTeX stylesheet as a per-document <link> element instead of a global
 * AUTHOR_SHEET. This prevents the note editor iframe (resource://zotero/note-editor/)
 * from attempting to load chrome://beaver/ font resources, which its security
 * policy blocks.
 */
function loadKatexStylesheet(win: Window) {
    if (!win?.document) return;
    const doc = win.document;
    if (doc.getElementById("beaver-katex-stylesheet")) return;
    const link = doc.createElementNS("http://www.w3.org/1999/xhtml", "html:link") as HTMLLinkElement;
    link.id = "beaver-katex-stylesheet";
    link.rel = "stylesheet";
    link.type = "text/css";
    link.href = `chrome://${addon.data.config.addonRef}/content/styles/katex-embedded.css`;
    doc.documentElement.appendChild(link);
}

function unloadKatexStylesheet(win: Window) {
    if (!win?.document) return;
    const el = win.document.getElementById("beaver-katex-stylesheet");
    if (el) el.remove();
}

/**
 * Register Beaver's mainWindow.ftl as a <link rel="localization"> in the
 * window's DOM, mirroring MozXULElement.insertFTLIfNeeded
 */
function registerMainWindowFtl(win: Window): void {
    if (!win?.document) return;
    const doc = win.document;
    const ftlPath = `${addon.data.config.addonRef}-mainWindow.ftl`;
    const XUL_NS = 'http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul';
    const XHTML_NS = 'http://www.w3.org/1999/xhtml';
    let container: Element | null = doc.head || doc.querySelector('linkset');
    if (!container) {
        if (doc.documentElement.namespaceURI === XUL_NS) {
            container = doc.createXULElement('linkset');
            doc.documentElement.appendChild(container);
        } else {
            container = doc.documentElement;
        }
    }
    const alreadyPresent = Array.from(container.querySelectorAll('link')).some(
        (l: any) => l?.getAttribute('href') === ftlPath,
    );
    if (alreadyPresent) return;
    const link = doc.createElementNS(XHTML_NS, 'link');
    link.setAttribute('rel', 'localization');
    link.setAttribute('href', ftlPath);
    container.appendChild(link);
}

function unregisterMainWindowFtl(win: Window): void {
    if (!win?.document) return;
    const doc = win.document;
    const ftlPath = `${addon.data.config.addonRef}-mainWindow.ftl`;
    const link = doc.querySelector(`link[rel="localization"][href="${ftlPath}"]`);
    if (link) link.remove();
}

let appShutdownDisposal: Promise<void> | undefined;

/** APP_SHUTDOWN runs too late to access windows, React, or reader UI. */
function onAppShutdown(): Promise<void> {
    return appShutdownDisposal ??= disposeAppServices();
}

async function disposeAppServices(): Promise<void> {
    stopLocalIngress();
    Zotero.__beaverShuttingDown = true;
    addon.agentRuns?.beginShutdown();
    addon.data.alive = false;
    const attempt = async (label: string, cleanup: () => void | Promise<unknown>) => {
        try {
            await withShutdownTimeout(Promise.resolve(cleanup()), label);
        } catch (error) {
            ztoolkit.log(`onAppShutdown: ${label} failed:`, error);
        }
    };
    // Started as the quit was granted; Zotero closes its database only once
    // this has settled.
    await endRunsAtQuit();
    // Nothing of this instance's goes to the server from here on; a result
    // reported from now on is stored for the next start.
    await attempt('agentRuns.unrecorded.dispose', () => addon.agentRuns?.unrecorded?.dispose());
    await attempt('syncPause.resumeSyncNow', () => addon.syncPause.resumeSyncNow());
    addon.transactionWatch.stop();
    await attempt('disposeAccount', disposeAccountServices);
    await attempt('cancelAllActiveTasks', () => cancelAllActiveTasks());
    await attempt('newItemWatcher.stop', () => addon.newItemWatcher?.stop());
    addon.newItemWatcher = undefined;
    await attempt('processingReconciler.stop', () => addon.processingReconciler?.stop());
    addon.processingReconciler = undefined;
    await attempt('backgroundExtractor.stop', () => addon.backgroundExtractor?.stop());
    addon.backgroundExtractor = undefined;
    await attempt('disposeMuPDFWorker', () => disposeMuPDFWorker(undefined, { force: true }));
    addon.documentCache = undefined;
    // Keep a failed connection available to bootstrap's independent DB fallback.
    await attempt('closeDatabase', closePluginDatabase);
    await attempt('citationService.dispose', () => addon.citationService?.dispose());
    addon.citationService = undefined;
    await attempt('exporter.dispose', () => addon.exporter.dispose());
    await attempt('images.dispose', () => addon.images.dispose());
}

let instanceDisposal: Promise<void> | undefined;

/** Full cleanup for plugin disable/reload, while Zotero UI is still usable. */
function onShutdown(): Promise<void> {
    return instanceDisposal ??= disposePlugin();
}

async function disposePlugin(): Promise<void> {
    // Each step on its own: run sessions end and sync resumes below whatever
    // fails here.
    const attempt = (label: string, cleanup: () => void) => {
        try {
            cleanup();
        } catch (error) {
            ztoolkit.log(`onShutdown: ${label} failed:`, error);
        }
    };
    attempt("stopLocalIngress", stopLocalIngress);
    attempt("unwatchMainWindows", unwatchMainWindows);
    attempt("itemImport.dispose", () => addon.itemImport.dispose());
    attempt("images.dispose", () => addon.images.dispose());
    // The runs are cut off, recorded and closed while the windows still
    // show them, so a chat one shows is not marked as cut off unseen; they
    // end once the windows have let go of them (`disposeAgentRuns`).
    await endRuns("Beaver plugin shutting down", { waitMs: null, endSessions: false });
    attempt("transactionWatch.stop", () => addon.transactionWatch.stop());
    Zotero.__beaverShuttingDown = true;
    addon.data.alive = false;
    attempt("cancelAllActiveTasks", cancelAllActiveTasks);
    ztoolkit.log("onShutdown: Running fallback cleanup");

    try {
        try {
            BeaverUIFactory.closeBeaverWindow();
            // Recorded first, so the next start reopens them.
            cleanupTableWindows();
            const openWindows = Zotero.getMainWindows?.().filter(w => w && !w.closed) ?? [];
            for (const win of openWindows) addon.runtime.markClosing(win);
            for (const win of openWindows) {
                detachFromAgentRuns(win as Window);
                BeaverUIFactory.closeWindowsRenderedBy(win);
                await cleanupDevTemporaryAnnotations(win as Window);
                BeaverUIFactory.removeChatPanel(win as Window);
                addon.runtime.detachWindow(win);
            }
        } catch (error) {
            ztoolkit.log("onShutdown: Error closing windows:", error);
        }
        // Whatever failed above: no run session outlives the plugin, and
        // none leaves Zotero sync paused.
        disposeAgentRuns("Beaver plugin shutting down");
        addon.syncPause.resumeSyncNow();

        addon.newItemWatcher?.stop();
        addon.newItemWatcher = undefined;
        addon.processingReconciler?.stop();
        addon.processingReconciler = undefined;

        if (addon.backgroundExtractor) {
            try {
                await addon.backgroundExtractor.stop();
            } catch (_e) { /* best-effort */ }
            addon.backgroundExtractor = undefined;
        }

        addon.documentCache = undefined;
        await disposeAccountServices();

        await closePluginDatabase();

        if (addon.citationService) {
            addon.citationService.dispose();
            addon.citationService = undefined;
        }

        BeaverUIFactory.unregisterShortcuts();

        addon.runtime.disposeInstance();

        BeaverUIFactory.closeBeaverWindow();
        BeaverUIFactory.closePreferencesWindow();

        // Remove the FTL <link> from any still-open main windows so the
        // locale bundle doesn't try to resolve Beaver's FTL after disable,
        // which breaks Zotero's right-click menu.
        const openWins = Zotero.getMainWindows?.().filter(w => w && !w.closed) ?? [];
        for (const w of openWins) {
            unregisterMainWindowFtl(w as Window);
            unloadKatexStylesheet(w as Window);
        }
        unloadStylesheet();

        unregisterQuitObserver();
        cleanupContextMenus();
        cleanupReaderIntegration();
        // Rewrites the session without Beaver tabs: once Beaver is gone,
        // nothing could restore one. Beaver reopens them itself when it
        // starts again (`restoreBeaverTabs`). The tabs close while their
        // kinds are still registered.
        cleanupBeaverTabs({ saveSession: true });
        cleanupTableTabs();
        stopTableTabProbe();
        unregisterTablesApi();
        cleanupTableReaderRedirect();
        cleanupReaderToolbarMenu();
        cleanupNoteEditorExportMenu();
        unregisterBeaverProtocolHandler();

        ztoolkit.unregisterAll();
        addon.data.dialog?.window?.close();
        addon.data.alive = false;

        // Drop React-bundle cross-bundle globals so plugin disable doesn't
        // leak the Jotai store (dead atom-keyed entries).
        Zotero.__beaverWrittenAnnotationItems = undefined;
        Zotero.__beaverWrittenAnnotationKeys = undefined;
        // Note: the singleton is removed from Zotero in addon/bootstrap.js's
    } catch (error) {
        ztoolkit.log("onShutdown: Error during cleanup:", error);
    } finally {
        // Force-clear the cross-bundle MuPDF worker slots even if the cleanup
        // above threw
        try {
            await disposeMuPDFWorker(undefined, { force: true });
        } catch (e) {
            ztoolkit.log("onShutdown: disposeMuPDFWorker failed:", e);
        }
        // Also when cleanup threw: no run session and no sync pause of
        // this instance outlives it.
        disposeAgentRuns("Beaver plugin shutting down");
        try {
            addon.syncPause.resumeSyncNow();
        } catch (e) {
            ztoolkit.log("onShutdown: resumeSyncNow failed:", e);
        }
        // Cleared even when cleanup threw: a stale flag would short-circuit
        // the next onStartup() after a reload.
        Zotero.__beaverShuttingDown = undefined;
    }
}

export default {
    onStartup,
    onShutdown,
    onAppShutdown,
    onStandaloneWindowLoad,
    onStandaloneWindowUnload,
    onTableWindowLoad: onTableWindowLoaded,
    onTableWindowUnload,
    onTableWindowCommand,
    onTableWindowMenuShowing,
    onMainWindowLoad,
    onMainWindowUnload,
};
