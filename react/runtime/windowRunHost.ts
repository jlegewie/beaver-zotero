/**
 * A Zotero renderer as a viewer of run sessions: what a session reaches in a
 * window that shows its chat (selections, popups and dialogs, display
 * enrichment of stream events, and the window-side effects of a run).
 */

import type { createStore, Setter } from 'jotai';
import { logger } from '@beaver/agent-core/platform/logger';
import { getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import type { WSMissingZoteroDataEvent } from '@beaver/agent-core/protocol/agentProtocol';
import { pendingApprovalFromRequest } from '@beaver/agent-core/run-state/pendingApprovals';
import type { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { extractZoteroReferencesFromToolCall } from '@beaver/agent-core/run-state/toolLabels';
import type { UndoConfirmResult } from '../../src/services/agentRuns/runHost';
import type { RunGate, RunViewer } from '../../src/services/agentRuns/runViewer';
import { CAPACITY_NOTICE_ID } from '../../src/services/agentRuns/runActivity';
import { externalReferenceItemMappingAtom, externalReferenceMappingAtom } from '@beaver/agent-core/citations/externalReferences';
import { isSidebarVisibleAtom, isThreadListViewAtom } from '../atoms/ui';
import { mergePageLabelsByAttachmentIdAtom } from '@beaver/agent-core/citations/atoms';
import { zoteroDialogs } from '../host/zotero/dialogs';
import { getHostWindow, tryGetWindowRuntime } from './windowRuntime';
import { selectedModelAtom } from '../atoms/models';
import { userIdAtom } from '../atoms/auth';
import { loadThreadAtom, newThreadAtom } from '../atoms/threads';
import { takeUnsentMessageAtom, unsentNoticeId } from '../atoms/unsentMessages';
import { currentThreadIdAtom } from '@beaver/agent-core/run-state/atoms';
import { deletionAsKnownNow, unsentWhy, type UnsentNotice } from '../../src/services/agentRuns/unsentMessages';
import { mergeItemsChoicesAtom } from '../atoms/mergeItemsChoices';
import { addPopupMessageAtom, removePopupMessageAtom } from '../utils/popupMessageUtils';
import { POPUP_MESSAGE_DURATION } from '../types/popupMessage';
import { addWarningAtom } from '../atoms/warnings';
import { promptEditDraftsAtom } from '../atoms/promptEdits';
import { profileSyncStatusAtom, searchableLibraryIdsAtom, syncWithZoteroAtom } from '../atoms/profile';
import { triggerProfileRefresh } from '../hooks/useProfileSync';
import { recordFeatureCreditGrantAtom } from '../atoms/featureCreditRuns';
import { backendHighTokenUsageRunsAtom } from '../atoms/messageUIState';
import { maybeShowCitationTipAtom } from '../atoms/citationTip';
import { preloadPageLabelsForCitations } from '../utils/pageLabels';
import { markExternalReferenceDeletedAtom, markExternalReferenceImportedAtom } from '../atoms/externalReferences';
import { BeaverTemporaryAnnotations } from '../utils/annotationUtils';
import { writeAnnotationsInReader } from '../utils/annotationActions';
import { dismissDiffPreview } from '../utils/noteEditorDiffPreview';
import { clearDiffPreviewNoteKey, refreshNotePreviews, showDiffPreviewsOfShownChat } from '../utils/diffPreviewCoordinator';
import { processToolReturnResults } from '../agents/toolResultProcessing';
import { upgradeToolReturn } from '../compat/legacyToolResults';
import { loadItemDataForAgentActions } from '../utils/agentActionUtils';
import { openCreatedTable } from '../host/zotero/tables';
import { dismissEditNotePreviewOf } from '../host/zotero/editNotePreviewLifecycle';
import { loadFullItemDataWithAllTypes, safeIsInTrash } from '../../src/utils/zoteroUtils';
import { resolveItemReference, resolveLibraryRef } from '../../src/utils/libraryIdentity';
import { agentItemFilterAsync } from '../../src/utils/agentItemSupport';
import { isAttachmentOnServer } from '../../src/utils/webAPI';
import { willDownloadOnRead } from '../../src/services/documentExtraction/fileDownload';
import { wasItemAddedBeforeLastSync } from '../utils/sourceUtils';
import { getAppliedPdfAnnotationCount } from '../agents/agentActionCounts';
import {
    AgentAction,
    isAnnotationAgentAction,
    isEditAnnotationsAgentAction,
    isEditMetadataAgentAction,
    isCreateItemAgentAction,
    isItemCreatingAgentAction,
    isAnyEditNoteAgentAction,
    isImportItemAgentAction,
    isCreateCollectionAgentAction,
    isItemChangeAgentAction,
    isManageTagsAgentAction,
    isManageCollectionsAgentAction,
    isEditNoteAgentAction,
    isEditNoteBatchAgentAction,
    isCreateNoteAgentAction,
    isCreateAnnotationsAgentAction,
} from '../agents/agentActions';
import { retryUndoes } from '../../src/services/agentRuns/undoAppliedActions';

/** Applied actions a retry would remove, by kind, for the undo confirmation. */
interface ActionsToUndo {
    annotations: AgentAction[];
    annotationEdits: AgentAction[];
    metadataEdits: AgentAction[];
    noteEdits: AgentAction[];
    createItems: AgentAction[];
    createCollections: AgentAction[];
    organizeItems: AgentAction[];
    manageTags: AgentAction[];
    manageCollections: AgentAction[];
    createNotes: AgentAction[];
    mergeItems: AgentAction[];
}

/** Sort the actions among `actions` that a retry undoes (`retryUndoes`) by kind; the rest are left out. */
function appliedActionsByKind(actions: AgentAction[]): ActionsToUndo {
    const undone = actions.filter(retryUndoes);
    const applied = (isKind: (action: AgentAction) => boolean) => undone.filter(isKind);
    return {
        annotations: applied((action) => isAnnotationAgentAction(action) || isCreateAnnotationsAgentAction(action)),
        annotationEdits: applied(isEditAnnotationsAgentAction),
        metadataEdits: applied(isEditMetadataAgentAction),
        noteEdits: applied(isAnyEditNoteAgentAction),
        createItems: applied(isItemCreatingAgentAction),
        createCollections: applied(isCreateCollectionAgentAction),
        organizeItems: applied(isItemChangeAgentAction),
        manageTags: applied(isManageTagsAgentAction),
        manageCollections: applied(isManageCollectionsAgentAction),
        createNotes: applied(isCreateNoteAgentAction),
        mergeItems: applied((action) => action.action_type === 'merge_items'),
    };
}

/** Why a retry of a response that wrote tables asks first. */
const TABLES_NOTE = 'This response created or filled tables. Retrying leaves those tables unchanged, '
    + 'but Beaver might create or fill a table again. To go back, use Version history in the table.';

/**
 * Prompt user to confirm undoing applied agent actions during regeneration.
 * Shows a combined dialog listing all types of changes that will be undone.
 * Returns 'undo' to undo and regenerate, 'skip' to regenerate without undoing,
 * or 'cancel' to abort regeneration entirely.
 *
 * Table changes are never undone here: a fill's answers cost credits, and each
 * table keeps its own version history. A retry that removes runs which wrote
 * tables still asks, since the retried response may write them again.
 */
function confirmUndoAppliedActions(actionsInRemovedRuns: AgentAction[], tablesChanged: boolean, win?: Window): UndoConfirmResult {
    const actions = appliedActionsByKind(actionsInRemovedRuns);
    const { annotations, annotationEdits, metadataEdits, noteEdits, createItems, createCollections, organizeItems, manageTags, manageCollections, createNotes, mergeItems } = actions;

    // Build a list of changes
    const changeLines: string[] = [];
    if (annotations.length > 0) {
        const annotationCount = annotations.reduce(
            // Counted as applied: an error that kept its result is undone too.
            (sum, action) => sum + getAppliedPdfAnnotationCount({ ...action, status: 'applied' }),
            0,
        );
        changeLines.push(`• ${annotationCount} PDF annotation${annotationCount === 1 ? '' : 's'}`);
    }
    if (annotationEdits.length > 0) {
        const annotationCount = annotationEdits.reduce((sum, action) => {
            const before = action.result_data?.before;
            const appliedRefs = action.result_data?.applied_refs;
            const count = Array.isArray(before)
                ? before.length
                : Array.isArray(appliedRefs)
                    ? appliedRefs.length
                    : 1;
            return sum + count;
        }, 0);
        changeLines.push(`• ${annotationCount} PDF annotation change${annotationCount === 1 ? '' : 's'}`);
    }
    if (metadataEdits.length > 0) {
        changeLines.push(`• ${metadataEdits.length} metadata edit${metadataEdits.length === 1 ? '' : 's'}`);
    }
    if (noteEdits.length > 0) {
        changeLines.push(`• ${noteEdits.length} note edit${noteEdits.length === 1 ? '' : 's'}`);
    }
    if (createItems.length > 0) {
        changeLines.push(`• ${createItems.length} created item${createItems.length === 1 ? '' : 's'}`);
    }
    if (createCollections.length > 0) {
        changeLines.push(`• ${createCollections.length} created collection${createCollections.length === 1 ? '' : 's'}`);
    }
    if (organizeItems.length > 0) {
        changeLines.push(`• ${organizeItems.length} tag or collection edit${organizeItems.length === 1 ? '' : 's'}`);
    }
    if (manageTags.length > 0) {
        changeLines.push(`• ${manageTags.length} tag change${manageTags.length === 1 ? '' : 's'}`);
    }
    if (manageCollections.length > 0) {
        changeLines.push(`• ${manageCollections.length} collection change${manageCollections.length === 1 ? '' : 's'}`);
    }
    if (createNotes.length > 0) {
        changeLines.push(`• ${createNotes.length} created note${createNotes.length === 1 ? '' : 's'}`);
    }
    if (mergeItems.length > 0) {
        changeLines.push(`• ${mergeItems.length} duplicate merge${mergeItems.length === 1 ? '' : 's'}`);
    }

    if (changeLines.length === 0) {
        if (!tablesChanged) return 'skip';
        const retry = zoteroDialogs.confirm({ title: 'Retry?', text: TABLES_NOTE, confirmLabel: 'Retry', window: win });
        return retry ? 'skip' : 'cancel';
    }

    const title = 'Retry?';
    const tablesNote = tablesChanged ? `\n\n${TABLES_NOTE}` : '';
    const message = `The following changes were applied and can be undone:\n\n${changeLines.join('\n')}${tablesNote}\n\nUndo them and retry, or retry without undoing?`;

    const buttonIndex = Zotero.Prompt.confirm({
        window: win ?? getHostWindow(),
        title,
        text: message,
        button0: 'Undo && Retry',
        // Cancel must be at button1 so Escape/dialog-close routes here
        // (Services.prompt.confirmEx returns index 1 on Esc).
        button1: Zotero.Prompt.BUTTON_TITLE_CANCEL,
        button2: 'Retry',
        defaultButton: 1,
    });

    if (buttonIndex === 0) return 'undo';
    if (buttonIndex === 2) return 'skip';
    return 'cancel';
}


/**
 * Prompt user to confirm overwriting manually modified fields during undo.
 * Returns true if user confirms, false otherwise.
 */
function confirmOverwriteManualChanges(modifiedFields: string[], win: Window): boolean {
    const fieldList = modifiedFields.join(', ');
    const title = 'Overwrite manual changes?';
    const message = modifiedFields.length === 1
        ? `The field "${fieldList}" has been manually modified since the edit was applied. Do you want to overwrite your changes and revert to the original value?`
        : `The following fields have been manually modified since the edit was applied: ${fieldList}. Do you want to overwrite your changes and revert to the original values?`;

    const buttonIndex = Zotero.Prompt.confirm({
        window: win,
        title,
        text: message,
        button0: Zotero.Prompt.BUTTON_TITLE_YES,
        button1: Zotero.Prompt.BUTTON_TITLE_NO,
        defaultButton: 1,
    });

    return buttonIndex === 0;
}

// =============================================================================
// Missing Zotero Data Handling
// =============================================================================

/** Reason why an item might be missing from the backend */
type MissingItemReason =
    | 'not_found'           // Item doesn't exist in Zotero
    | 'library_unavailable' // Library is not available on this computer
    | 'in_trash'            // Item is in trash
    | 'library_not_synced'  // Library not configured to sync
    | 'filtered_from_sync'  // Doesn't pass sync filters (e.g., not a PDF)
    | 'pending_sync'        // Added after last sync
    | 'file_unavailable_locally_and_on_server' // File unavailable locally and on server
    | 'unknown';            // Unknown reason

/**
 * Determine why an item is missing from the backend.
 * Returns the most likely reason based on item status checks.
 */
async function determineMissingReason(view: Store, ref: ZoteroItemReference, userId: string | null): Promise<MissingItemReason> {
    try {
        // Get searchable libraries from store
        const searchableLibraryIds = view.get(searchableLibraryIdsAtom);
        const syncWithZotero = view.get(syncWithZoteroAtom);
        const resolvedLibraryId = resolveLibraryRef(ref);
        if (!resolvedLibraryId) {
            return 'library_unavailable';
        }

        // Check if library is searchable (synced for Pro, all local for Free)
        if (!searchableLibraryIds.includes(resolvedLibraryId)) {
            return 'library_not_synced';
        }

        // Try to get the item from Zotero
        const item = await Zotero.Items.getByLibraryAndKeyAsync(resolvedLibraryId, ref.zotero_key);
        if (!item) {
            return 'not_found';
        }

        // Load item and parent item data for proper status checks
        await Zotero.Items.loadDataTypes([item], ["primaryData"]);
        if (item.parentID) {
            const parentItem = await Zotero.Items.getAsync(item.parentID);
            if (parentItem) {
                await Zotero.Items.loadDataTypes([parentItem], ["primaryData"]);
            }
        }

        // Check if in trash
        const trashState = safeIsInTrash(item);
        if (trashState === true) {
            return 'in_trash';
        }

        // Check if the item is a kind Beaver supports and is available
        const passesAgentFilters = await agentItemFilterAsync(item);
        if (!passesAgentFilters) {
            return 'filtered_from_sync';
        }

        // Check if available locally or on server
        const availableLocallyOrOnServer = !item.isAttachment()
            || (await item.fileExists())
            || isAttachmentOnServer(item)
            || willDownloadOnRead(item);
        if (!availableLocallyOrOnServer) {
            return 'file_unavailable_locally_and_on_server';
        }

        // Check if pending sync (added after last sync)
        if (userId) {
            try {
                const wasAddedBeforeSync = await wasItemAddedBeforeLastSync(item, syncWithZotero, userId);
                if (!wasAddedBeforeSync) {
                    return 'pending_sync';
                }
            } catch {
                // Unable to determine pending status
            }
        }

        // If we get here and item exists but wasn't found in backend, it's unknown
        return 'unknown';
    } catch (error) {
        logger(`determineMissingReason: Error checking item ${ref.library_id}-${ref.zotero_key}: ${error}`, 1);
        return 'unknown';
    }
}

/** Human-readable messages for each missing reason */
const MISSING_REASON_MESSAGES: Record<MissingItemReason, string> = {
    not_found: 'Item not found in your Zotero library',
    library_unavailable: "Library is not available on this computer. It may be a group library you haven't joined on this device",
    in_trash: 'Item is in trash',
    library_not_synced: 'Library is not configured to sync with Beaver',
    filtered_from_sync: 'Item type not supported',
    pending_sync: 'Item was added after the last sync. Please wait for sync to complete or sync manually in settings',
    file_unavailable_locally_and_on_server: 'File is unavailable',
    unknown: `Unexpected error. Please read about <a href="${process.env.WEBAPP_BASE_URL + '/docs/trouble-file-sync'}" className="text-link">sync issues</a> in the documentation and contact support if the issue persists.`,
};

/**
 * Process missing Zotero data event and generate a warning message.
 * Determines reasons for all items and creates a warning with a list of reasons and counts.
 */
async function handleMissingZoteroData(
    view: Store,
    event: WSMissingZoteroDataEvent,
    userId: string | null,
    addWarning: (params: { run_id: string; type: string; message: string; data?: Record<string, unknown> }) => void
): Promise<void> {
    if (event.items.length === 0) return;

    // Determine reasons for each item
    const reasons = await Promise.all(
        event.items.map(async (item) => ({
            item,
            reason: await determineMissingReason(view, item, userId)
        }))
    );
    logger('handleMissingZoteroData: reasons', reasons, 1);

    // Count reasons
    const reasonCounts = new Map<MissingItemReason, number>();
    for (const { reason } of reasons) {
        reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
    }

    // Sort reasons by count (descending) for better readability
    const sortedReasons = Array.from(reasonCounts.entries())
        .sort((a, b) => b[1] - a[1]);

    // Determine the primary reason to show
    // Prioritize 'unknown' as it's most severe, otherwise show the most common reason
    const unknownEntry = sortedReasons.find(([reason]) => reason === 'unknown');
    const [primaryReason, primaryCount] = unknownEntry || sortedReasons[0];

    // Build user-friendly message
    const itemCount = event.items.length;
    const itemWord = itemCount === 1 ? 'attachment' : 'attachments';
    const otherCount = itemCount - primaryCount;

    let message = `Unable to process ${itemCount} ${itemWord}: ${MISSING_REASON_MESSAGES[primaryReason]}`;

    // Add count if not all items have the same reason
    if (primaryCount < itemCount) {
        message += ` (${primaryCount}/${itemCount})`;
    }

    // Mention other reasons exist without listing them all
    if (otherCount > 0) {
        message += `\n\n${otherCount} other ${itemWord} ${otherCount === 1 ? 'has a' : 'have'} different reason.`;
    }

    // Add sync documentation link if any sync-related reasons are present
    const syncRelatedReasons: MissingItemReason[] = ['pending_sync'];
    const hasSyncRelatedReason = sortedReasons.some(([reason]) => syncRelatedReasons.includes(reason));
    if (hasSyncRelatedReason) {
        const syncDocUrl = process.env.WEBAPP_BASE_URL + '/docs/trouble-file-sync';
        message += `\n\n<a href="${syncDocUrl}" className="text-link">Learn more</a> about fixing sync issues.`;
    }

    // Add warning
    addWarning({
        run_id: event.run_id,
        type: 'missing_zotero_data',
        message,
        data: {
            items: event.items,
            reason_counts: Object.fromEntries(reasonCounts),
        },
    });
}

type Store = ReturnType<typeof createStore>;

/**
 * A message from this window was not sent and is kept for its chat (or the
 * next new chat, if the chat was deleted). Put it back in the box if the
 * window shows that chat, else show a notice whose button opens the chat.
 * Another window showing the chat may take it first (`attachUnsentNoticeProjection`).
 */
async function messageNotSent(view: Store, { threadId, threadName, reason, deletedChat }: UnsentNotice, generation: number): Promise<void> {
    if (deletedChat && view.get(currentThreadIdAtom) === deletedChat.threadId) {
        // The window still shows the chat whose delete gave the message up.
        // Once deleted, the window moves to a new chat, which takes the message
        // and says why (`attachThreadProjection`); only a delete that failed
        // leaves it to this notice.
        const presence = Zotero.Beaver?.presence;
        await presence?.deletionEnded(deletedChat.threadId);
        // Still on the chat (its move is on the way) or already moved to a
        // new chat: that move takes the message. A window the user took to
        // another chat meanwhile gets the notice.
        const shown = view.get(currentThreadIdAtom);
        if (presence?.isDeleted(deletedChat.threadId) && (shown === deletedChat.threadId || shown === null)) return;
    }
    if (await view.set(takeUnsentMessageAtom, threadId)) return;
    // No notice after an account change, or once another window took the
    // message or it was dropped.
    if (generation !== getCredentialGeneration()) return;
    const runtime = tryGetWindowRuntime(true);
    if (runtime && !Zotero.Beaver?.agentRuns?.peekUnsentMessage(runtime.id, threadId)) return;
    const why = unsentWhy(reason, deletedChat && deletionAsKnownNow(deletedChat));
    const name = threadName?.trim() ? `“${threadName.trim()}”` : 'that chat';
    view.set(addPopupMessageAtom, {
        // One per chat; closed once the message is back in any window's box
        // (`attachUnsentNoticeProjection`).
        id: unsentNoticeId(threadId),
        type: 'warning',
        title: 'Message not sent',
        text: threadId
            ? `${why}Your message in ${name} is back in that chat's message box.`
            : deletedChat
                ? `${why}Your message is in the message box of your next new chat.`
                : `${why}Your message for a new chat is back in the message box of your next new chat.`,
        expire: false,
        button: {
            text: threadId ? 'Open chat' : 'New chat',
            onClick: () => {
                view.set(isThreadListViewAtom, false);
                if (!threadId) void view.set(newThreadAtom, {});
                else if (view.get(currentThreadIdAtom) === threadId) void view.set(takeUnsentMessageAtom, threadId);
                else void view.set(loadThreadAtom, { user_id: view.get(userIdAtom) ?? '', threadId });
            },
        },
    });
}

/** Ids for notices about a chat the window has left. */
let lateNoticeSeq = 0;

/** The renderer whose store is `view`, as the viewer of the sessions it shows. */
export function createWindowRunViewer(view: Store): RunViewer {
    /**
     * The window's setter, behind a run's gate: each write happens only while
     * that run still owns the chat.
     */
    const windowSet = (gate: RunGate): Setter => ((...args: Parameters<Setter>) => {
        let result: unknown;
        gate(() => { result = (view.set as Setter)(...args); });
        return result;
    }) as Setter;
    const hostWindow = (): Window | null => {
        const runtime = tryGetWindowRuntime(true);
        return runtime && !runtime.hostWindow.closed ? runtime.hostWindow : null;
    };
    return {
        hostWindow,
        sidebarVisible: () => view.get(isSidebarVisibleAtom) === true,
        getModel: () => view.get(selectedModelAtom),
        getUserId: () => view.get(userIdAtom),
        actionChanges: (actionId: string) => view.get(mergeItemsChoicesAtom)[actionId],
        externalReferences: () => ({
            externalRefs: view.get(externalReferenceMappingAtom),
            externalItemMapping: view.get(externalReferenceItemMappingAtom),
        }),

        notify: (gate, notice) => {
            const { threadId, ...message } = notice;
            if (!threadId) return windowSet(gate)(addPopupMessageAtom, message);
            // The capacity warning keeps its id even across navigation so the
            // next available slot can clear it in the issuing window.
            if (view.get(currentThreadIdAtom) === threadId || message.id === CAPACITY_NOTICE_ID) {
                return windowSet(gate)(addPopupMessageAtom, { ...message, chatId: threadId });
            }
            // The window left this chat (closing its notices). Show a passing
            // notice timed from now, on screen or not, so it never surfaces
            // later behind newer notices.
            const id = `late-chat-notice:${++lateNoticeSeq}`;
            windowSet(gate)(addPopupMessageAtom, { ...message, id, chatId: threadId, expire: true });
            setTimeout(() => view.set(removePopupMessageAtom, id), message.duration ?? POPUP_MESSAGE_DURATION);
        },
        addWarning: (gate, warning) => windowSet(gate)(addWarningAtom, warning),
        reportMissingZoteroData: (gate, event) => {
            handleMissingZoteroData(
                view,
                event,
                view.get(userIdAtom),
                (params) => windowSet(gate)(addWarningAtom, params),
            ).catch(err =>
                logger(`WS onMissingZoteroData: Failed to handle missing data: ${err}`, 1)
            );
        },
        confirmUndo: (actions, tablesChanged, win) => confirmUndoAppliedActions(actions, tablesChanged, win),
        confirmOverwrite: (modifiedFields) => {
            const win = hostWindow();
            return !!win && confirmOverwriteManualChanges(modifiedFields, win);
        },
        messageNotSent: (notice) => {
            // Deferred a microtask: the window may be switching chats right now.
            // Dropped if the account changed meanwhile.
            const generation = getCredentialGeneration();
            void Promise.resolve().then(() => {
                if (generation === getCredentialGeneration()) return messageNotSent(view, notice, generation);
            }).catch((error) => logger(`unsentMessages: telling a message was not sent failed: ${error}`, 1));
        },

        approvalRequested: (event) => refreshNotePreviews([pendingApprovalFromRequest(event)]),
        approvalsRemoved: (removed) => refreshNotePreviews(removed),
        approvalsCleared: () => {
            dismissDiffPreview();
            clearDiffPreviewNoteKey();
        },
        showNotePreviews: () => showDiffPreviewsOfShownChat(),
        dismissDiffPreview: (actionIds) => {
            if (actionIds) void dismissEditNotePreviewOf(actionIds);
            else void dismissDiffPreview();
        },
        writeAnnotations: (actions) => writeAnnotationsInReader(actions),
        reloadThread: (threadId, userId) =>
            view.set(loadThreadAtom, { user_id: userId, threadId, preserveDraft: true }),
        dropPromptEditDrafts: (gate, runIds) => {
            windowSet(gate)(promptEditDraftsAtom, (prev) => {
                const next = { ...prev };
                let changed = false;
                for (const id of runIds) {
                    if (id in next) {
                        delete next[id];
                        changed = true;
                    }
                }
                return changed ? next : prev;
            });
        },
        backendReachable: () => {
            // If the profile sync was stuck in transient/fatal (and its retry
            // backoff or the OS online event hasn't cleared it), force a
            // refresh so the header indicator drops promptly instead of
            // lingering until the next backoff tick.
            if (view.get(profileSyncStatusAtom).kind !== 'ok') {
                triggerProfileRefresh();
            }
        },
        recordFeatureCredit: (gate, grant) => windowSet(gate)(recordFeatureCreditGrantAtom, grant),
        markHighTokenUsage: (gate, runId) =>
            windowSet(gate)(backendHighTokenUsageRunsAtom, (prev) => ({ ...prev, [runId]: true })),
        citationsChanged: (gate) => windowSet(gate)(maybeShowCitationTipAtom),
        preloadPageLabels: (citations) => preloadPageLabelsForCitations(citations),
        mergePageLabels: (labels) => view.set(mergePageLabelsByAttachmentIdAtom, labels),
        markExternalReferenceImported: (gate, externalId, ref: ZoteroItemReference) =>
            windowSet(gate)(markExternalReferenceImportedAtom, externalId, ref),
        markExternalReferenceDeleted: (gate, externalId) => windowSet(gate)(markExternalReferenceDeletedAtom, externalId),
        cleanupTemporaryAnnotations: async (logPrefix) => {
            // Reader-only citation highlights go before the runs that created them.
            try {
                await BeaverTemporaryAnnotations.cleanupAll();
            } catch (error) {
                logger(`${logPrefix}: Error cleaning up temporary annotations: ${error}`);
            }
        },

        enrichToolCall: (part) => {
            const itemReferences = extractZoteroReferencesFromToolCall(part);
            if (itemReferences.length === 0) return undefined;
            logger(`WS onPart: Loading ${itemReferences.length} item data for tool call`, 1);
            return (async () => {
                const itemPromises = itemReferences.map(async ref => {
                    const resolved = await resolveItemReference(ref);
                    return resolved.status === 'found' ? resolved.item : null;
                });
                const items = (await Promise.all(itemPromises)).filter((item): item is Zotero.Item => !!item);
                if (items.length > 0) {
                    await loadFullItemDataWithAllTypes(items).catch(err =>
                        logger(`WS onPart: Failed to load item data for tool call: ${err}`, 1)
                    );
                }
            })();
        },
        processToolReturn: (part, gate) => processToolReturnResults(part, windowSet(gate)),
        upgradeToolReturn: (part, toolCallArgs) => upgradeToolReturn(part, toolCallArgs),
        prepareAgentActions: async (actions) => {
            await loadItemDataForAgentActions(actions).catch(err =>
                logger(`WS agent actions: Failed to load item data for agent actions: ${err}`, 1)
            );
        },
        openCreatedTable: (tableKey, runId, toolCallId) => {
            void openCreatedTable(tableKey, getHostWindow(), runId, toolCallId);
        },
    };
}
