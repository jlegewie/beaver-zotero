import { regenerateFromRunAtom } from './atoms/agentRunAtoms';
import { threadAdmissionAtom, threadConflictAtom } from '../src/services/agentRuns/threadAdmission';
import { openPreferencesWindow } from './ui/openPreferencesWindow';
import { attachThreadAdmission } from "./runtime/threadAdmission";
import { chatDraftsAtom, threadEntitiesAtom } from './atoms/threadList';
import { currentThreadIdAtom, currentThreadNameAtom, activeRunAtom } from '@beaver/agent-core/run-state/atoms';
import { sendWSMessageAtom, closeWSConnectionAtom } from './atoms/agentRunAtoms';
import { loadThreadAtom, newThreadAtom } from './atoms/threads';
import { userIdAtom } from './atoms/auth';
import { attachThreadProjection } from './runtime/threadProjection';
import type { WSAgentActionExecuteRequest } from '@beaver/agent-core/protocol/agentProtocol';
import { ZOTERO_AGENT_NAME, ZOTERO_PLUGIN_CLIENT_TYPE } from '@beaver/agent-core/protocol/agentProtocol';
import { getTransportConfigurationError, setTransportConfig } from '@beaver/agent-core/transport/config';
import { setCredentialAdapter } from '@beaver/agent-core/transport/credentials';
import { setSupabaseClientProvider } from '@beaver/agent-core/transport/supabaseClient';
import { setThreadAgentName } from '@beaver/agent-core/transport/threadService';
import type { ActionsListFilter } from '@beaver/agent-core/types/actions';
import { setActionClient } from '@beaver/agent-core/types/actions';
import React from 'react';
import type { WindowRuntime } from '../src/runtime/instance';
import { registerTableLocalCommands } from '../src/services/artifacts/tableStore';
import { activateStoredCitation } from './host/zotero/citationActivation';
import { handleAgentActionExecuteRequest } from '../src/services/agentDataProvider/handleAgentActionExecuteRequest';
import { registerZoteroBusyContext } from '../src/services/busyContext';
import { registerZoteroClientIdentity } from '../src/services/zoteroClientIdentity';
import { configurePDFForBeaver } from '../src/utils/configurePDFForBeaver';
import { registerZoteroLibraryIdentity } from '../src/utils/libraryIdentity';
import type { AgentAction } from './agents/agentActions';
import { attachWindowRunSession, disposeWindowRunSession } from './runtime/windowRunSession';
import { attachRunActivityProjection } from './runtime/runActivityProjection';
import { attachUnsentNoticeProjection } from './runtime/unsentNoticeProjection';
import { attachDeferredDiffPreview } from './utils/diffPreviewCoordinator';
import { buildZoteroApplicationState } from './atoms/applicationState';
import { sessionAtom } from './atoms/auth';
import { isBackgroundWorkerRunningAtom } from './atoms/backgroundExtraction';
import { currentMessageContentAtom, currentReaderAttachmentAtom, currentMessageItemsAtom, addItemToCurrentMessageItemsAtom, removeItemFromMessageAtom, hasComposerDraftAtom, readerActionContextAtom } from './atoms/messageComposition';
import { allRunsAtom } from '@beaver/agent-core/run-state/atoms';
import { isTableToolName } from '@beaver/agent-core/run-state/tableResults';
import { selectedModelAtom } from './atoms/models';
import { preferencesRevisionAtom } from './atoms/preferences';
import { accountGenerationAtom, accountRevisionAtom, isProfileLoadedAtom, profileWithPlanAtom, searchableLibraryIdsAtom } from './atoms/profile';
import { runStatusPopupEnabledAtom } from './atoms/runStatusPopup';
import { isLibraryTabAtom, isSidebarVisibleAtom, PreferencePageTab, selectedZoteroTabIdAtom } from './atoms/ui';
import { currentNoteItemAtom } from './atoms/zoteroContext';
import FloatingPopupRoot from './components/FloatingPopupRoot';
import PreferencesWindow from './components/PreferencesWindow';
import WindowSidebar from './components/WindowSidebar';
import SidebarErrorBoundary from './components/SidebarErrorBoundary';
import RenderErrorBoundary from '@beaver/agent-ui/chat/RenderErrorBoundary';
import TableTabView, { type TableViewCommands } from './components/tables/TableTabView';
import type { TableRef } from '../src/services/artifacts/tableItemIdentity';
import type { TableFocusTarget, TableTabHandle, TableTabMountOptions, TableTabRequest } from '../src/ui/tableTabTypes';
import { eventManager } from './events/eventManager';
import { useAuth } from './hooks/useAuth';
import { useBackgroundProcessingStatus } from './hooks/useBackgroundProcessingStatus';
import { useBackgroundProcessingWelcome } from './hooks/useBackgroundProcessingWelcome';
import { useOcrConsentPrompt } from './hooks/useOcrConsentPrompt';
import { useBackgroundWorkerStatus } from './hooks/useBackgroundWorkerStatus';
import { useContextMenuActionHandler } from './hooks/useContextMenuActionHandler';
import { useEmbeddingIndex } from './hooks/useEmbeddingIndex';
import { registerWindowTestCommands } from './hooks/useHttpEndpoints';
import { useInterruptedThreadPopup } from './hooks/useInterruptedThreadPopup';
import { useOnboardingPopups } from './hooks/useOnboardingPopups';
import { useProfileSync } from './hooks/useProfileSync';
import { useRevalidateOnOcrChange } from './hooks/useRevalidateOnOcrChange';
import { useReaderAnnotationActionHandler } from './hooks/useReaderAnnotationActionHandler';
import { useReaderSelectionActionHandler } from './hooks/useReaderSelectionActionHandler';
import { useReaderTabSelection } from './hooks/useReaderTabSelection';
import { useReaderVisualizerActionHandler } from './hooks/useReaderVisualizerActionHandler';
import { useRunStatusTip } from './hooks/useRunStatusTip';
import { useNoteExportTip } from './hooks/useNoteExportTip';
import { useFeatureCreditCompletions } from './hooks/useFeatureCreditCompletions';
import { useThreadProtocolHandler } from './hooks/useThreadProtocolHandler';
import { useToggleSidebar } from './hooks/useToggleSidebar';
import { useUpgradeHandler } from './hooks/useUpgradeHandler';
import { useZoteroContext } from './hooks/useZoteroContext';
import { useZoteroTabSelection } from './hooks/useZoteroTabSelection';
import { registerZoteroHost } from './host/zotero';
import { attachAccountProjection } from './runtime/accountProjection';
import { openNote, openReader } from './runtime/navigation';
import { captureOperationContext } from './runtime/operationContext';
import { getContextWindow, getWindowRuntime, initializeWindowRuntime } from './runtime/windowRuntime';
import { seedHistoryKind } from './atoms/historyKind';
import { store } from './store';
import { renderSidebar } from './ui/sidebarMount';
import { uiManager } from './ui/UIManager';
import { mountedSurfaceCount, mountSurface, unmountAllSurfaces, unmountFromElement } from './ui/surfaceRoots';
import { BeaverTemporaryAnnotations } from './utils/annotationUtils';
import { undoEditNoteOrBatchAction } from './utils/editNoteActions';
import { addPopupMessageAtom } from './utils/popupMessageUtils';
import { selectItemById } from './utils/selectItem';
import { disposeRemoteAttachmentCache } from '../src/services/documentExtraction/attachmentSource';
import { watchChatFills } from './atoms/tableChatFills';

// Configure the PDF package (webpack bundle copy). The esbuild bundle
// configures its own copy from `src/hooks.ts`. Both must run because each
// bundle has its own module-scope config in `src/beaver-extract/config.ts`.
// The cross-bundle `MuPDFWorkerClient` per-name singletons are shared via
// `Zotero.__beaverMuPDFWorkerClient_hot` / `_background` regardless.
configurePDFForBeaver();

// Register the Zotero client host so rendered chat-history components can
// resolve host-specific navigation and data lookups. Non-Zotero clients omit
// this and run the render surface with the default empty host.
registerZoteroHost();

// Register the Zotero library-identity resolvers: the object-id resolver used
// by citation and note-reference parsing (citationGrammar.ts) to resolve a
// portable library_ref to this device's local library_id, and the reverse
// lookup that stamps a local library_id with its portable ref. Must run before
// any note or citation is read.
registerZoteroLibraryIdentity();

// Register the Zotero client identity provider used to build the auth
// handshake's frontend_version/client_type/client_features/zotero_instance
// fields. Must run before ProviderConnection opens its first connection.
registerZoteroClientIdentity();

// Declare the client actions are gated on, so a shared action declaring which
// clients it supports is matched against this one. The esbuild bundle registers
// the same value from `src/hooks.ts` for its own copy of that module state.
setActionClient(ZOTERO_PLUGIN_CLIENT_TYPE);

// Scope every thread list to the Zotero agent, matching the agent name the
// backend stamps on threads this client creates. Without it the list would
// also show threads created by the user's other Beaver clients.
setThreadAgentName(ZOTERO_AGENT_NAME);

const instanceAccount = Zotero.Beaver.account;
if (!instanceAccount) throw new Error('Instance account service unavailable');
// Register the backend endpoints. The `process.env` reads live here rather
// than in the transport layer because they only work under a bundler that
// substitutes them at build time; other hosts resolve the same values at
// runtime. Must run before the first backend request or Supabase client use.
setTransportConfig({
    apiBaseUrl: process.env.API_BASE_URL ?? '',
    supabaseUrl: process.env.SUPABASE_URL ?? '',
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? '',
}, instanceAccount.getTransportConfig());
setSupabaseClientProvider(() => instanceAccount.client);
setCredentialAdapter({
    auth: instanceAccount.auth,
    getGeneration: () => instanceAccount.getGeneration(),
    reportSessionRejected: generation => { void instanceAccount.reportSessionRejected(generation); },
});

// Register the Zotero busy-context snapshot attached to outgoing WS
// diagnostics: an optional nicety rather than a requirement for a correct
// agent run, but the Zotero plugin always provides it.
registerZoteroBusyContext();

/**
 * Initializes hooks once per main-window renderer and populates its local store.
 */
const GlobalContextInitializer = () => {
    // Handle Supabase authentication
    useAuth();

    // Handle embedding index
    useEmbeddingIndex();

    // Handle plugin upgrade tasks
    useUpgradeHandler();

    // Realtime listener for user profile
    useProfileSync();

    // Re-check staged scans when OCR is turned on or off
    useRevalidateOnOcrChange();

    // Control visibility of the sidebar (e.g., setup global listeners/state)
    useToggleSidebar();

    // Handle zotero://beaver protocol links (thread deep-linking)
    useThreadProtocolHandler();

    // Handle context menu actions dispatched from Zotero 8 MenuManager
    useContextMenuActionHandler();

    // Handle reader text selection actions (Explain / Ask)
    useReaderSelectionActionHandler();

    // Handle reader annotation context menu actions (Explain / Ask)
    useReaderAnnotationActionHandler();

    // Handle dev-only extraction visualizer actions from the reader menu
    useReaderVisualizerActionHandler();

    // Handle first-install and first-reader onboarding popups
    useOnboardingPopups();

    // Offer to reopen a chat that was cut off when Beaver last shut down
    useInterruptedThreadPopup();

    // One-time tip that the corner card follows a run while the sidebar is closed
    useRunStatusTip();

    // One-time tip about exporting, once Beaver has created a note
    useNoteExportTip();

    // Completion cards for earned feature credits
    useFeatureCreditCompletions();

    // Mirror background extraction activity into the shared Jotai store
    useBackgroundWorkerStatus();

    useBackgroundProcessingWelcome();
    useOcrConsentPrompt();

    // The fills of chat runs, for their progress and the composer's Stop.
    React.useEffect(() => watchChatFills(), []);

    // Command readiness follows the subscription effects above, not createRoot().render().
    React.useEffect(() => {
        const runtime = getWindowRuntime();
        if (runtime.status === "attaching") runtime.status = "ready";
    }, []);

    const runtime = getWindowRuntime();
    const [contextRevision, setContextRevision] = React.useState(0);
    React.useEffect(() => {
        const changed = () => setContextRevision((value) => value + 1);
        runtime.events.addEventListener("contextWindowChanged", changed);
        return () =>
            runtime.events.removeEventListener("contextWindowChanged", changed);
    }, [runtime]);
    return <ZoteroContextInitializer key={contextRevision} />;
};

function ZoteroContextInitializer() {
    useZoteroTabSelection();
    useZoteroContext();
    useReaderTabSelection();
    return null;
}

/**
 * Renders the GlobalContextInitializer into a dedicated DOM element.
 * This should be called once per window.
 */
export function renderGlobalInitializer(domElement: HTMLElement) {
    return mountSurface(domElement, <GlobalContextInitializer />);
}

/**
 * Creates and renders a main window's sidebar, once. It serves library and
 * reader tabs alike (see `react/ui/sidebarMount.tsx`).
 */
export { renderSidebar };

/**
 * Renders the WindowSidebar into the separate Beaver window.
 * Uses this renderer’s own store and chat connection.
 */
export function renderWindowSidebar(domElement: HTMLElement) {
    return mountSurface(domElement, (
        <SidebarErrorBoundary>
            <WindowSidebar />
        </SidebarErrorBoundary>
    ));
}

/**
 * Renders a stored table into a Beaver tab of this main window
 * (`src/ui/tableTab.ts` owns the tab and calls this), or into a table window
 * (`src/ui/tableWindow.ts`, with `surface: 'window'`). The handle carries the
 * open's warning in after the mount, without remounting the table, and the
 * native menus' commands and state.
 */
export function renderTableTab(
    domElement: HTMLElement,
    tableRef: TableRef,
    options: TableTabMountOptions,
): TableTabHandle {
    let warning: string | null = null;
    const listeners = new Set<() => void>();
    const reloadListeners = new Set<() => void>();
    const focusListeners = new Set<(target: TableFocusTarget) => void>();
    const requestListeners = new Set<(request: TableTabRequest) => void>();
    const selectionListeners = new Set<() => void>();
    const commands = React.createRef<TableViewCommands>();
    const warnings = {
        get: () => warning,
        subscribe(listener: () => void) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        onReload(listener: () => void) {
            reloadListeners.add(listener);
            return () => { reloadListeners.delete(listener); };
        },
        onFocus(listener: (target: TableFocusTarget) => void) {
            focusListeners.add(listener);
            return () => { focusListeners.delete(listener); };
        },
        onRequest(listener: (request: TableTabRequest) => void) {
            requestListeners.add(listener);
            return () => { requestListeners.delete(listener); };
        },
        onSelectionChange(listener: () => void) {
            selectionListeners.add(listener);
            return () => { selectionListeners.delete(listener); };
        },
    };
    // A table window's renderer has no chat: it follows fill jobs here, so its
    // balance leaves out what fills in other windows hold.
    watchChatFills();
    // A table that fails to render shows a notice instead of an empty tab.
    // Its surface has no report form, so the notice offers the support email.
    mountSurface(domElement, (
        <RenderErrorBoundary
            scope="table"
            summary="This table couldn't be shown."
            detail="Your table is saved. Close it and open it again."
            reportable={false}
            layout="page"
            wrapFallback={(notice) => (
                <div className="h-full w-full display-flex flex-col justify-center overflow-y-auto">{notice}</div>
            )}
        >
            <TableTabView tableRef={tableRef} options={options} warnings={warnings} commandsRef={commands} />
        </RenderErrorBoundary>
    ));
    return {
        setWarning(next) {
            if (next === warning) return;
            warning = next;
            for (const listener of listeners) listener();
        },
        reload() {
            for (const listener of reloadListeners) listener();
        },
        focus(target) {
            for (const listener of focusListeners) listener(target);
        },
        request(request) {
            for (const listener of requestListeners) listener(request);
        },
        selectionChanged() {
            for (const listener of selectionListeners) listener();
        },
        command(command) {
            return commands.current?.command(command) ?? false;
        },
        menuState() {
            return commands.current?.menuState() ?? null;
        },
    };
}

/**
 * Renders the floating popup overlay into the main Zotero window.
 * Displays notifications independent of the sidebar (bottom-right corner).
 */
export function renderFloatingPopup(domElement: HTMLElement) {
    return mountSurface(domElement, <FloatingPopupRoot />);
}

/**
 * Renders the PreferencesWindow into the separate preferences window.
 * Uses the shared Jotai store for consistent state.
 */
export function renderPreferencesWindow(domElement: HTMLElement, initialTab?: PreferencePageTab | null, initialActionsFilter?: ActionsListFilter | null, initialActionId?: string | null) {
    return mountSurface(domElement, (
        <PreferencesWindow
            initialTab={initialTab ?? undefined}
            initialActionsFilter={initialActionsFilter ?? undefined}
            initialActionId={initialActionId ?? undefined}
        />
    ));
}

export { unmountFromElement };

/**
 * Dev-only cleanup hook called by the esbuild bundle before React unmounts.
 */
export async function cleanupTemporaryAnnotations() {
    if (process.env.NODE_ENV !== 'development') return;
    await BeaverTemporaryAnnotations.cleanupAll();
}

/** Called by the plugin before mounting any surface. */
export function initializeRuntime(runtime: WindowRuntime) {
    registerWindowTestCommands(runtime, inspectRuntime);
    initializeWindowRuntime(runtime);
    // Before anything that reads or clears the chat: its state is the session's.
    // A table window shows one table and has no chat, so it runs no session.
    if (runtime.kind !== "table") attachWindowRunSession(runtime);
    Zotero.Beaver.runtime.addWindowCleanup(runtime, registerTableLocalCommands(runtime.hostWindow, runtime.id, { activateCitation: activateStoredCitation }));
    runtime.hostWindow.__beaverJotaiStore = store;
    if (!getTransportConfigurationError()) attachAccountProjection(runtime);
    Zotero.Beaver.runtime.subscribeWindow(runtime, 'notification:popup', detail => {
        store.set(addPopupMessageAtom, detail);
    });
    // A table window shows one table: it has no chat, so it follows no thread.
    if (runtime.kind === "table") return;
    seedHistoryKind(store);
    attachThreadProjection(runtime);
    attachRunActivityProjection(runtime);
    attachUnsentNoticeProjection(runtime);
    attachDeferredDiffPreview(runtime);
    attachThreadAdmission(runtime);
}

export function disposeRuntime() {
    // A failing cleanup must not strand the remaining window resources.
    for (const cleanup of [
        () => eventManager.dispose(),
        unmountAllSurfaces,
        () => uiManager.cleanup(),
        disposeWindowRunSession,
        disposeRemoteAttachmentCache,
    ]) {
        try { cleanup(); } catch (error) { Zotero.logError(error as Error); }
    }
}

/** Native menu commands use the owning renderer's chat and preferences context. */
export async function handleWindowMenuCommand(command: 'new-chat' | 'settings'): Promise<void> {
    const runtime = getWindowRuntime();
    if (runtime.status === 'closing' || runtime.hostWindow.closed) return;
    if (command === 'new-chat') {
        await store.set(newThreadAtom, { window: runtime.hostWindow });
    } else if (command === 'settings') {
        openPreferencesWindow();
    }
}

/** Development commands execute inside the target renderer's atom graph. */
export function inspectRuntime(request?: { runId?: string; command?: string; threadId?: string; text?: string; itemId?: number; draft?: string; mutation?: WSAgentActionExecuteRequest; undo?: AgentAction }) {
    if (process.env.NODE_ENV !== 'development') return undefined;
    const runtime = getWindowRuntime();
    switch (request?.command) {
        case 'table-conversation': {
            const model = store.get(selectedModelAtom);
            return {
                selectedItems: store.get(currentMessageItemsAtom).map(item => ({ libraryID: item.libraryID, key: item.key })),
                model: model ? { id: model.id, name: model.name, isCustom: model.is_custom, allowByok: model.allow_byok } : null,
                runs: store.get(allRunsAtom).slice(-10).map(run => ({
                    id: run.id, status: run.status, attachments: run.user_prompt.attachments,
                    tables: run.model_messages.flatMap(message => message.kind === 'request'
                        ? message.parts.filter(part => part.part_kind === 'tool-return' && isTableToolName(part.tool_name)) : []),
                })),
            };
        }
        case 'table-attach':
        case 'table-remove': {
            if (request.itemId === undefined) return { error: 'item_required' };
            return Zotero.Items.getAsync(request.itemId).then(async item => {
                if (!item) return { error: 'item_not_found' };
                if (request.command === 'table-attach') await store.set(addItemToCurrentMessageItemsAtom, item);
                else store.set(removeItemFromMessageAtom, item);
                return { ok: true };
            });
        }
        case 'admission': return { snapshot: store.get(threadAdmissionAtom), conflict: store.get(threadConflictAtom) };
        case 'surface': return { contextId: runtime.contextWindow?.__beaverRuntime?.id ?? null };
        case 'open-preferences': openPreferencesWindow(); return { ok: true };
        case 'thread-retry':
            if (!request.runId) return { error: 'run_required' };
            return store.set(regenerateFromRunAtom, { runId: request.runId }).then((outcome) => ({ ok: outcome !== 'refused', outcome }));
        case 'thread-cache':
            return { entities: [...store.get(threadEntitiesAtom).values()] };
        case 'draft-state':
            return Zotero.Beaver.db.chatDrafts.flush().then(() => ({
                editing: store.get(hasComposerDraftAtom) || !!store.get(readerActionContextAtom),
                saved: store.get(chatDraftsAtom).map(({ id, threadId }) => ({ id, threadId })),
                error: Zotero.Beaver.db.chatDrafts.storageError,
            }));
        case 'draft-resume': {
            const resumeDraft = store.get(chatDraftsAtom).find(record => record.id === request.draft);
            if (!resumeDraft) return false;
            return store.set(newThreadAtom, { window: null, resumeDraft }).then(seq => seq !== undefined);
        }
        case 'thread-switch':
            if (!request.threadId) return store.set(newThreadAtom, { window: null, skipAutoPopulate: true }).then(seq => seq !== undefined);
            return store.set(loadThreadAtom, { window: null, threadId: request.threadId, user_id: store.get(userIdAtom) ?? '', skipInstanceMismatchConfirm: true });
        case 'thread-state':
            return { id: runtime.id, threadId: store.get(currentThreadIdAtom), name: store.get(currentThreadNameAtom), run: store.get(activeRunAtom), draft: store.get(currentMessageContentAtom), presence: Zotero.Beaver.presence.getSnapshot() };
        case 'thread-send':
            return store.set(sendWSMessageAtom, request.text ?? 'Reply with OK.').then((sent) => ({ ok: sent, sent }));
        case 'thread-stop':
            return store.set(closeWSConnectionAtom).then(() => ({ ok: true }));
        case 'thread-load':
            if (!request.threadId) return { error: 'thread_required' };
            return store.set(loadThreadAtom, { threadId: request.threadId, user_id: store.get(userIdAtom) ?? '', preserveDraft: true, skipInstanceMismatchConfirm: true });
        case 'execute-action':
            if (!request.mutation) return { error: 'mutation_required' };
            return handleAgentActionExecuteRequest({ ...request.mutation, operation: captureOperationContext() }, {
                receivedAt: Date.now(), owner: runtime.id, reportPhase: () => {},
                assertCurrent: () => {
                    if (runtime.status === 'closing') throw Object.assign(new Error('Window closed'), { code: 'window_unavailable' });
                },
            });
        case 'undo-note-action':
            if (!request.undo) return { error: 'action_required' };
            return undoEditNoteOrBatchAction(request.undo).then(() => ({ ok: true }));
        case 'account-state':
            return {
                generation: store.get(accountGenerationAtom), revision: store.get(accountRevisionAtom),
                authenticated: !!store.get(sessionAtom), profileLoaded: store.get(isProfileLoadedAtom),
                identityMatches: store.get(sessionAtom)?.user.id === store.get(profileWithPlanAtom)?.user_id,
                scope: store.get(searchableLibraryIdsAtom), preferencesRevision: store.get(preferencesRevisionAtom),
                runStatusPopupEnabled: store.get(runStatusPopupEnabledAtom),
            };
        case 'open-reader':
            if (request.itemId === undefined) return { error: 'item_required' };
            return openReader(request.itemId).then(reader => ({ itemID: reader?.itemID, targetMatches: reader?._window === runtime.hostWindow }));
        case 'open-note':
            if (request.itemId === undefined) return { error: 'item_required' };
            return openNote(request.itemId).then(editor => ({ itemID: editor?.itemID, tabID: editor?.tabID }));
        case 'context':
            return buildZoteroApplicationState(store.get);
        case 'reveal':
            if (request.itemId === undefined) return { error: 'item_required' };
            return selectItemById(request.itemId, true, undefined, getContextWindow());
        case 'draft':
            if (request.draft !== undefined) store.set(currentMessageContentAtom, request.draft);
            break;
    }
    return {
        id: runtime.id,
        draft: store.get(currentMessageContentAtom),
        visible: store.get(isSidebarVisibleAtom),
        isLibraryTab: store.get(isLibraryTabAtom),
        selectedTabId: store.get(selectedZoteroTabIdAtom),
        hasReaderAttachment: !!store.get(currentReaderAttachmentAtom),
        noteItemId: store.get(currentNoteItemAtom)?.id ?? null,
        backgroundRunning: store.get(isBackgroundWorkerRunningAtom),
        roots: mountedSurfaceCount(),
    };
}
