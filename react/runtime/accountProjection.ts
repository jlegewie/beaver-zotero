import { projectEditorAtom } from "../atoms/threadList";
import { backgroundProcessingStatusAtom, EMPTY_BACKGROUND_PROCESSING_STATUS } from '../atoms/backgroundProcessing';
import { EMPTY_STACK_MEMORY, runStatusStackMemoryAtom } from '../atoms/runStatusStack';
import { threadNavigationSeqAtom } from "../atoms/threadNavigation";
import { threadNavigationSettledAtom } from "../atoms/threadNavigation";
import { preferencesRevisionAtom } from "../atoms/preferences";
import { requestPlusToolsAtom } from "../atoms/ui";
import {
    refreshCustomModelsAtom,
    resetUserModelStateAtom,
    googleApiKeyAtom,
    openAiApiKeyAtom,
    anthropicApiKeyAtom,
} from "../atoms/models";
import { getPref } from "../../src/utils/prefs";
import type { WindowRuntime } from "../../src/runtime/instance";
import { store } from "../store";
import {
    sessionAtom,
    authLoadingAtom,
    sessionRestoreAtom,
    loginLoadingAtom,
    resetLoginFormState,
    isWaitingForProfileAtom,
} from "../atoms/auth";
import {
    cloudConsentAtom,
    accountGenerationAtom,
    accountRevisionAtom,
    profileProjectionAtom,
    isProfileLoadedAtom,
    profileSyncStatusAtom,
    localZoteroLibrariesAtom,
    testExcludedLibraryIdsAtom,
    localZoteroLibrariesInitializedAtom,
    isMigratingDataAtom,
    requiredDataVersionAtom,
    minimumFrontendVersionAtom,
} from "../atoms/profile";
import { setModelsAtom } from "../atoms/models";
import {
    clearThreadAtom,
} from "../atoms/agentRunAtoms";
import {
    clearComposerAtom,
    clearMessageContextAtom,
} from "../atoms/messageComposition";
import {
    firstRunNextStepsDismissedAtom,
    firstRunPreviewAtom,
} from "../atoms/firstRun";
import { deletedDraftsAtom } from "../atoms/threadList";
import { parkComposer } from "../atoms/chatDrafts";
import { whereToStartVisibleAtom } from "../atoms/whereToStart";

/** Hydrate before mounting and synchronously revoke account-scoped UI state. */
export function attachAccountProjection(runtime: WindowRuntime): void {
    const account = Zotero.Beaver.account;
    if (!account) throw new Error("Instance account service unavailable");
    const preferences = Zotero.Beaver.preferences;
    if (preferences) {
        const remove = preferences.subscribe((change) => {
            store.set(preferencesRevisionAtom, change.revision);
            if (change.key === "customChatModels")
                store.set(refreshCustomModelsAtom);
            if (change.key === "googleGenerativeAiApiKey")
                store.set(
                    googleApiKeyAtom,
                    getPref("googleGenerativeAiApiKey") || "",
                );
            if (change.key === "openAiApiKey")
                store.set(openAiApiKeyAtom, getPref("openAiApiKey") || "");
            // Plain atom written by its toggles in this window; a change made
            // elsewhere (another window, Settings) reaches it here.
            if (change.key === "requestPlusTools")
                store.set(requestPlusToolsAtom, !!getPref("requestPlusTools"));
            if (change.key === "anthropicApiKey")
                store.set(
                    anthropicApiKeyAtom,
                    getPref("anthropicApiKey") || "",
                );
        });
        store.set(preferencesRevisionAtom, preferences.getSnapshot().revision);
        Zotero.Beaver.runtime.addWindowCleanup(runtime, remove);
    }
    let generation = -1;
    let revision = -1;
    let modelsKey = "";
    let keysGeneration = -1;
    const unsubscribe = account.subscribe((snapshot) => {
        if (
            runtime.status === "closing" ||
            snapshot.revision <= revision ||
            snapshot.generation < generation
        )
            return;
        store.set(cloudConsentAtom, snapshot.cloudConsent ?? 'pending');
        // A library leaving the scope, or another account, also ends the
        // session's run; the instance does that (`addon.agentRuns`).
        if (generation !== snapshot.generation) {
            // The old user and chat still own the box until the projection changes.
            if (generation !== -1 && runtime.kind !== 'table') void parkComposer(store.get);
            store.set(deletedDraftsAtom, []);
            store.set(backgroundProcessingStatusAtom, EMPTY_BACKGROUND_PROCESSING_STATUS);
            modelsKey = "";
            store.set(threadNavigationSeqAtom, (value) => value + 1);
            // A table window has no chat to clear.
            if (runtime.kind !== "table") store.set(clearThreadAtom);
            if (generation !== -1) store.set(resetUserModelStateAtom);
            store.set(projectEditorAtom, null);
            store.set(clearComposerAtom);
            store.set(threadNavigationSettledAtom, store.get(threadNavigationSeqAtom));
            store.set(clearMessageContextAtom);
            // The status popup reports nothing of the previous account's chats.
            store.set(runStatusStackMemoryAtom, EMPTY_STACK_MEMORY);
            // A signed-out verification attempt revokes pending credentials too,
            // but its OTP step/countdown must survive a failed attempt.
            if (!snapshot.authenticating || store.get(sessionAtom))
                resetLoginFormState(store.set);
            store.set(firstRunNextStepsDismissedAtom, new Set());
            store.set(firstRunPreviewAtom, false);
            store.set(whereToStartVisibleAtom, false);
        }
        generation = snapshot.generation;
        revision = snapshot.revision;
        store.set(accountGenerationAtom, generation);
        store.set(accountRevisionAtom, revision);
        store.set(profileProjectionAtom, snapshot.data?.profile ?? null);
        store.set(testExcludedLibraryIdsAtom, snapshot.testExcludedLibraryIds ?? []);
        store.set(localZoteroLibrariesAtom, snapshot.libraries);
        store.set(localZoteroLibrariesInitializedAtom, snapshot.scopeReady);
        store.set(isProfileLoadedAtom, !!snapshot.data);
        store.set(profileSyncStatusAtom, snapshot.status);
        store.set(isMigratingDataAtom, snapshot.migrating);
        store.set(
            requiredDataVersionAtom,
            snapshot.data?.required_data_version ?? 0,
        );
        store.set(
            minimumFrontendVersionAtom,
            snapshot.data?.minimum_frontend_version ?? null,
        );
        // Session acceptance follows account-specific preference cleanup. Rehydrate
        // even when saved keys did not change and no preference event was emitted.
        if (snapshot.session && keysGeneration !== generation) {
            store.set(
                googleApiKeyAtom,
                getPref("googleGenerativeAiApiKey") || "",
            );
            store.set(openAiApiKeyAtom, getPref("openAiApiKey") || "");
            store.set(anthropicApiKeyAtom, getPref("anthropicApiKey") || "");
            keysGeneration = generation;
        }
        if (snapshot.data) {
            const key = JSON.stringify(snapshot.data.model_configs);
            if (key !== modelsKey) {
                modelsKey = key;
                store.set(setModelsAtom, snapshot.data.model_configs);
            }
            store.set(isWaitingForProfileAtom, false);
        }
        store.set(sessionAtom, snapshot.session);
        store.set(authLoadingAtom, !snapshot.initialized);
        store.set(sessionRestoreAtom, snapshot.restore);
        store.set(loginLoadingAtom, snapshot.authenticating);
    });
    Zotero.Beaver.runtime.addWindowCleanup(runtime, unsubscribe);
}
