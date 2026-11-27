/**
 * Chat runs as the window sees them.
 *
 * Execution lives in the run engine (`src/services/agentRuns/runEngine`), whose atoms
 * this module re-exports; it runs in the plugin realm, in the run session of
 * the chat the window shows, which the window reaches through its port. What
 * stays here is the window's half of a send: assembling the prompt from the
 * composer and the window's context, and clearing the composer once the run
 * is accepted.
 */

import { atom, Getter, Setter } from 'jotai';
import { getCredentialGeneration, assertCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { logger } from '@beaver/agent-core/platform/logger';
import type { ChargingPermissions } from '@beaver/agent-core/protocol/agentProtocol';
import { MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
import type { ZoteroCollection } from '@beaver/agent-core/types/zotero';
import { isAnnotationAttachment, isViewAttachment, messageAttachmentKey, zoteroReferenceLookupKeys } from '@beaver/agent-core/types/attachments/apiTypes';
import { AgentRun, BeaverAgentPrompt, MessageSearchFilters, PromptAction, PromptOrigin, ToolRequest } from '@beaver/agent-core/agents/types';
import {
    threadRunsAtom,
    activeRunAtom,
    currentThreadIdAtom,
    currentThreadNameAtom,
    allRunsAtom,
    userAttachmentKeysOf,
    userAttachmentsOf,
    resetRunSelectorCaches,
} from '@beaver/agent-core/run-state/atoms';
import { citationsAtom, resetCitationMarkersAtom } from '@beaver/agent-core/citations/atoms';
import { clearAllPendingQuestionsAtom } from '@beaver/agent-core/run-state/pendingQuestions';
import { clearAllPendingCreditConfirmationsAtom } from '@beaver/agent-core/run-state/pendingCreditConfirmations';
import { clearAllPendingBatchApprovalsAtom } from '@beaver/agent-core/run-state/pendingBatchApprovals';
import { clearAllPendingTableCardsAtom } from '@beaver/agent-core/run-state/pendingTableCards';
import { selectedModelAtom } from './models';
import { getPref } from '../../src/utils/prefs';
import { toMessageAttachment, toValidatedMessageAttachment, externalFileRecordToAttachment } from '../types/attachments/converters';
import { serializeCollection, serializeZoteroLibrary } from '../../src/utils/zoteroSerializers';
import { searchableLibraryIdsAtom } from './profile';
import { addPopupMessageAtom } from '../utils/popupMessageUtils';
import { completeCreditsFirstRunAtom } from './firstRun';
import {
    readComposerDraft,
    restoreMissingComposerDraft,
    currentMessageItemsAtom,
    currentMessageCollectionsAtom, currentMessageViewsAtom,
    currentMessageExternalFilesAtom,
    currentReaderAttachmentAtom,
    stagedReaderActionContextAtom,
    currentMessageFiltersAtom,
    clearComposerAtom,
    composerResetTokenAtom,
    currentMessageContentAtom,
} from './messageComposition';
import { isWebSearchEnabledAtom, removePopupMessagesByTypeAtom, isWebSearchAllowedAtom } from './ui';
import { currentNoteItemAtom } from './zoteroContext';
import { getApplicationStateProvider } from './applicationState';
import { uint8ArrayToBase64 } from '../utils/fileUtils';
import { userIdAtom } from './auth';
import { sanitizeMessageFiltersForSearchableLibraries } from '../utils/messageFilters';
import { clearAgentActionsAtom, resetAgentActionSelectorCaches } from '../agents/agentActions';
import { clearParkedAnswersAtom } from '../../src/services/agentRuns/parkedRuns';
import { clearWarningsAtom } from './warnings';
import { clearRunApprovalPolicyAtom } from '../../src/services/agentRuns/runApprovalPolicy';
import { libraryRefForLibraryID } from '../../src/utils/libraryIdentity';
import { isTargetInLibraries } from '../utils/zoteroReferences';
import { prewarmMuPDFWorker } from '../../src/beaver-extract';
import { isRejectedItemValidation, itemValidationResultsAtom } from './itemValidation';
import { showChatSession } from '../runtime/windowRunSession';
import { getSessionPort } from '../../src/services/agentRuns/runSession';
import { store as windowStore } from '../store';
import { threadNavigationSeqAtom } from './threadNavigation';
import type { SessionPort, WriterScope } from '../../src/services/agentRuns/sessionPort';
import { toUnsentDraft } from './unsentMessages';
import { sessionAtomName } from '../../src/services/agentRuns/sessionState';
import { runSessionStore } from '../runtime/runSessionStore';
import { dismissDiffPreview } from '../utils/noteEditorDiffPreview';
import {
    buildModelSelectionOptions,
    isWSChatPendingAtom,
    prepareForNewRunAtom,
    resetWSStateAtom,
    wsErrorAtom,
} from '../../src/services/agentRuns/runEngine';

export * from '../../src/services/agentRuns/runEngine';

type ComposerDraft = ReturnType<typeof readComposerDraft>;

/**
 * A message on its way, bound to the chat it was typed in. A message goes
 * out in its chat also when the window shows another by the time it can go,
 * so everything the send reads of the window is read when the user sends it
 * (`captureSend`): the window's state then belongs to the chat it shows.
 */
export interface SendTicket {
    /** The port of the chat's session, as the window viewed it when the message was sent. */
    port: SessionPort;
    /** The window's navigation when the message was sent. */
    navigation: number;
    generation: number;
    /** The message box as it was when the message was sent. */
    composer: ComposerDraft;
    /** What goes back to the chat if the message is not sent: the box, or the message itself when the box was empty. */
    draft: ComposerDraft;
    inputs: SendInputs;
    /** Set once the message's run is installed: from then on its chat has it. */
    accepted: boolean;
    /** The message's run, once installed. */
    runId?: string;
    /** The send as the instance follows it (`SessionPort.beginSend`). */
    sendToken?: string | null;
    /** The limit let the message through before it parked the chat's resume: it is not refused for it after. */
    capacityChecked?: boolean;
    /**
     * `libraryRevocations` when the message was sent: a library leaving the
     * searchable scope since makes what was read for it stale, and the
     * message is not sent.
     */
    revocations: number;
    /** The chat's refusal before this send, to tell a refusal of this send from an earlier one. */
    refusalBefore: { title: string; text: string } | null;
    /** The chat's Stops before this send, to tell that the user stopped it. */
    stopsBefore: number;
}

/** What a send reads of the window, read when the user sends. */
function readSendInputs(get: Getter) {
    const applicationState = getApplicationStateProvider()(get);
    // Attach a rejection handler at once: a refused send never reads it.
    void applicationState.catch(() => {});
    return {
        threadId: get(currentThreadIdAtom),
        userId: get(userIdAtom),
        model: get(selectedModelAtom),
        readerActionContext: get(stagedReaderActionContextAtom),
        readerAttachment: get(currentReaderAttachmentAtom),
        noteItem: get(currentNoteItemAtom),
        validationResults: get(itemValidationResultsAtom),
        searchableLibraryIds: get(searchableLibraryIdsAtom),
        items: get(currentMessageItemsAtom),
        collections: get(currentMessageCollectionsAtom),
        views: get(currentMessageViewsAtom),
        externalFiles: get(currentMessageExternalFilesAtom),
        filters: get(currentMessageFiltersAtom),
        webSearch: get(isWebSearchEnabledAtom) && get(isWebSearchAllowedAtom),
        allUserAttachmentKeys: attachmentKeysOf(get(allRunsAtom)),
        applicationState,
    };
}

/** The keys of what the chat's runs attached, worked out when first asked for. */
function attachmentKeysOf(runs: readonly AgentRun[]): () => Set<string> {
    let keys: Set<string> | null = null;
    return () => (keys ??= userAttachmentKeysOf(userAttachmentsOf(runs)));
}

type SendInputs = ReturnType<typeof readSendInputs>;

/** Bind a message the user sends now (`message`) to the chat the window shows. */
export function captureSend(get: Getter, message: string): SendTicket {
    const composer = readComposerDraft(get);
    const port = getSessionPort();
    return {
        port,
        navigation: windowStore.get(threadNavigationSeqAtom),
        generation: getCredentialGeneration(),
        composer,
        draft: composer.content ? composer : { ...composer, content: message },
        inputs: readSendInputs(get),
        accepted: false,
        revocations: Zotero.Beaver?.libraryRevocations ?? 0,
        refusalBefore: port.lastRefusal(),
        stopsBefore: port.stops(),
    };
}

/** Whether the message box holds the text of `composer` as it was read: not cleared or written in since. */
function composerUnchanged(get: Getter, composer: ComposerDraft): boolean {
    const now = readComposerDraft(get);
    return now.resetToken === composer.resetToken
        && now.content === composer.content
        && JSON.stringify(now.pills) === JSON.stringify(composer.pills);
}

/** Whether the window still shows the chat `ticket`'s message was typed in, with nothing navigated since. */
function stillShown(ticket: SendTicket): boolean {
    return windowStore.get(threadNavigationSeqAtom) === ticket.navigation;
}

/** Chats this window is sending a message in, so a second click while the first is on its way sends nothing. */
const sendsInFlight = new Set<string>();

/**
 * Send the message of `ticket` with `send`, then give it back to its chat
 * when it did not go: to the message box when the window still shows that
 * chat, else to the instance, which keeps it for the chat and says so.
 * Returns whether the message went (its run was installed).
 */
export async function sendFromTicket(get: Getter, set: Setter, ticket: SendTicket, send: () => Promise<unknown>): Promise<boolean> {
    const chat = ticket.port.sessionId;
    if (sendsInFlight.has(chat)) {
        logger('sendWSMessageAtom: Blocked - a message of this chat is already on its way', 1);
        return false;
    }
    sendsInFlight.add(chat);
    // A message refused earlier and left in the box is sent now, or refused again.
    stopKeepWhenLeft?.();
    // The instance follows the message until its outcome is known, also
    // should this window close meanwhile.
    ticket.sendToken = ticket.port.beginSend(toUnsentDraft(ticket.draft));
    try {
        await send();
    } catch (error) {
        logger(`sendWSMessageAtom: the send failed: ${error}`, 1);
    } finally {
        sendsInFlight.delete(chat);
    }
    if (ticket.accepted || ticket.generation !== getCredentialGeneration()) return ticket.accepted;
    const inMessageBox = stillShown(ticket);
    // Why this send was refused, when the chat said so.
    const refusal = ticket.port.lastRefusal();
    const reason = refusal && refusal !== ticket.refusalBefore ? refusal : null;
    // A Stop is the user's own doing: the message is kept without a word.
    const stopped = ticket.port.stops() !== ticket.stopsBefore;
    if (inMessageBox) {
        // A message that was not the box's own (a suggestion) goes in an empty box.
        restoreMissingComposerDraft(get, set, ticket.draft);
        keepWhenLeft(ticket);
        // A refusal said why already.
        if (!reason && !stopped) set(addPopupMessageAtom, { type: 'warning', title: 'Message not sent', text: 'Your message is still in the message box.', expire: true });
    }
    if (ticket.sendToken) ticket.port.sendNotInstalled(ticket.sendToken, inMessageBox, reason?.title ?? null, { silent: stopped });
    else if (!inMessageBox && !ticket.port.keepUnsentMessage(toUnsentDraft(ticket.draft), reason?.title ?? null, { silent: stopped })) {
        logger('sendWSMessageAtom: a message that was not sent could not be kept', 1);
    }
    return false;
}

/** Stops following the refused message the message box holds (`keepWhenLeft`). */
let stopKeepWhenLeft: (() => void) | null = null;

/**
 * A message refused while the window shows its chat stays in the message
 * box; when the window opens another chat before the user sends or edits it,
 * it is kept for its chat, as one refused after the window left it is. One
 * such message at a time, of the account that sent it.
 */
function keepWhenLeft(ticket: SendTicket): void {
    stopKeepWhenLeft?.();
    const content = windowStore.get(currentMessageContentAtom);
    const resetToken = windowStore.get(composerResetTokenAtom);
    if (!content.trim()) return;
    const unchanged = () => windowStore.get(currentMessageContentAtom) === content
        && windowStore.get(composerResetTokenAtom) === resetToken
        && ticket.generation === getCredentialGeneration();
    const subscriptions: Array<() => void> = [];
    const stop = () => {
        subscriptions.splice(0).forEach((unsubscribe) => unsubscribe());
        if (stopKeepWhenLeft === stop) stopKeepWhenLeft = null;
    };
    stopKeepWhenLeft = stop;
    subscriptions.push(
        // A navigation moves its counter before it clears the message box.
        windowStore.sub(threadNavigationSeqAtom, () => {
            const leaving = unchanged();
            stop();
            // The user saw it refused: kept quietly, put back when the chat opens.
            if (leaving) ticket.port.keepUnsentMessage(toUnsentDraft(readComposerDraft(windowStore.get)), null, { silent: true });
        }),
        windowStore.sub(currentMessageContentAtom, () => { if (!unchanged()) stop(); }),
        windowStore.sub(composerResetTokenAtom, stop),
    );
}

/**
 * Run a send under the chat's writer lease, held by the session of the chat
 * the message was typed in (`ticket`): it claims the chat and reads
 * admission first. `operation` gets the window's setter and the session's,
 * both guarded by the lease, and the lease's scope. Neither depends on the
 * chat the window shows: the message goes out in its own.
 */
export function withThreadWriter<T>(
    set: Setter,
    operation: (set: Setter, sessionSet: Setter, scope: WriterScope) => Promise<T>,
    ticket: SendTicket,
): Promise<T | undefined> {
    return ticket.port.withThreadWriter((scope) => {
        const guardedSet = ((...args: Parameters<Setter>) => {
            scope.assertCurrent();
            return (set as (...a: unknown[]) => unknown)(...args);
        }) as Setter;
        const sessionSet = ((atom: object, ...args: unknown[]) =>
            scope.set(sessionAtomName(atom), ...args)) as unknown as Setter;
        return operation(guardedSet, sessionSet, scope);
    }, { capacityChecked: ticket.capacityChecked });
}

/**
 * Before a message is sent while the chat's resume waits for the cards it
 * shows again, park the resume (`parkResumeForMessageAtom`), unless the
 * message cannot go now anyway. Returns whether the message may be sent.
 */
export async function parkResumeForMessage(ticket: SendTicket): Promise<boolean> {
    if (!ticket.port.messageParksResume()) return true;
    if (ticket.port.refuseAtCapacity()) return false;
    // Let through now: parking changes the response, so the send is not
    // refused for the limit after it.
    ticket.capacityChecked = true;
    return !!(await ticket.port.set('parkResumeForMessage'));
}

// =============================================================================
// Prompt assembly
// =============================================================================

/**
 * Processes annotation attachments of type image to add base64 data.
 *
 * @param attachments - Array of MessageAttachment objects to process
 * @returns Array of MessageAttachment objects with base64 data
 */
export async function processImageAnnotations(attachments: MessageAttachment[]): Promise<MessageAttachment[]> {
    // Process image annotations to add base64 data
    const processedAttachments = await Promise.all(
        attachments.map(async (attachment) => {
            // Only process AnnotationAttachment of type image
            if (!isAnnotationAttachment(attachment)) return attachment;
            if (attachment.annotation_type !== 'image') return attachment;

            // Create a reference to the Zotero item
            const item = {
                libraryID: attachment.library_id,
                key: attachment.zotero_key
            };

            // Check if image exists in cache
            const hasCachedImage = await Zotero.Annotations.hasCacheImage(item);
            if (!hasCachedImage) {
                logger(`processImageAnnotations: No cached image found for attachment ${attachment.zotero_key}`);
                return attachment;
            }

            try {
                // Get image path
                const imagePath = Zotero.Annotations.getCacheImagePath(item);

                // Read the image file and convert to base64
                const imageData = await IOUtils.read(imagePath);
                const image_base64 = uint8ArrayToBase64(imageData);

                // Return attachment with image data
                return {
                    ...attachment,
                    image_base64: image_base64
                };
            } catch (error) {
                logger(`processImageAnnotations: Failed to process image for attachment ${attachment.zotero_key}: ${error}`);
                return attachment;
            }
        })
    );
    return processedAttachments;
}

/** How a message sent from the window is started. */
export interface SendWSMessageOptions {
    runIdOverride?: string;
    permissionsOverride?: Partial<ChargingPermissions>;
    origin?: PromptOrigin;
    /** Saved actions invoked as /command tokens in the message content */
    actions?: PromptAction[];
    /** The feature-credit task this message was started for, from its setup card. */
    featureTask?: string;
    /**
     * The message's ticket, when a caller bound it to its chat already
     * (`captureSend`) and gives it back itself (`sendFromTicket`).
     */
    ticket?: SendTicket;
}

/**
 * Send a chat message: assemble the prompt from what the window held when
 * the user sent it (`ticket`), then hand it to the engine, which starts its
 * run in the message's chat. `set` writes the window's state and
 * `sessionSet` the chat's, in the session's store; the message box is
 * written only while the window still shows the chat.
 */
const sendWSMessage = async (
        get: Getter,
        set: Setter,
        sessionSet: Setter,
        scope: WriterScope,
        ticket: SendTicket,
        message: string,
        options?: SendWSMessageOptions,
    ) => {
        const { port, inputs } = ticket;
        const accountGeneration = ticket.generation;
        const inAccount = (target: Setter): Setter => ((...args: Parameters<Setter>) => {
            assertCredentialGeneration(accountGeneration);
            return target(...args);
        }) as Setter;
        set = inAccount(set);
        sessionSet = inAccount(sessionSet);
        // The message box and the window's context are the chat's only while
        // the window shows it.
        const composerSet = ((...args: Parameters<Setter>) => {
            if (stillShown(ticket)) return (set as (...a: unknown[]) => unknown)(...args);
        }) as Setter;
        const { runIdOverride, permissionsOverride, origin, actions, featureTask } = options ?? {};
        const isPending = port.get('isWSChatPending') as boolean;
        logger('sendWSMessageAtom: Called at ' + Date.now() + ' with message: ' + message.substring(0, 50) + ' (isPending: ' + isPending + ')', 1);

        // Guard: Don't allow concurrent requests. The retry lock is checked
        // separately because the failed run's dying socket can clear the
        // pending flag mid-commit — the lock is released only by the retry
        // flow itself.
        if (isPending) {
            logger('sendWSMessageAtom: Blocked - already have request in progress', 1);
            return;
        }
        if (port.retryCommitInFlight('sendWSMessageAtom')) return;

        // A first message ends a feature-credits first run, as picking a task does.
        void set(completeCreditsFirstRunAtom, featureTask ?? 'chat');

        // Dismiss any open diff preview before sending
        dismissDiffPreview();

        // Reset state
        sessionSet(prepareForNewRunAtom);
        prewarmMuPDFWorker();
        sessionSet(isWSChatPendingAtom, true);

        try {
            const readerActionContext = inputs.readerActionContext;
            // Routed reader actions carry their own document; destination tabs
            // must not add unrelated reader or note attachments.
            const submissionReaderAttachment = readerActionContext ? null : inputs.readerAttachment;
            const submissionNoteItem = readerActionContext ? null : inputs.noteItem;
            // Get current model and build model selection options for the request
            const model = inputs.model;
            const modelOptions = buildModelSelectionOptions(model);

            // Log model and model selection info
            logger('Selected model:', model ? {
                id: model.id,
                name: model.name,
                provider: model.provider,
                is_custom: model.is_custom,
                allow_app_key: model.allow_app_key,
                allow_byok: model.allow_byok,
                access_mode: model.access_mode,
            } : null);
            logger('Model selection options:', {
                model_id: modelOptions.model_id || '(not set - using custom model or plan default)',
                hasApiKey: !!modelOptions.api_key,
            });

            // Custom instructions (if any)
        const customInstructions = getPref('customInstructions') || undefined;

        // Build attachments from current message items. Final send gate: drop
        // anything validation already rejected AND anything in a library the user
        // excluded from Beaver
        const validationResults = inputs.validationResults;
        const searchableLibraryIds = inputs.searchableLibraryIds;
        const rawSelectedItems = inputs.items;
        const rejectedSelectedItems = rawSelectedItems.filter((item) =>
            !searchableLibraryIds.includes(item.libraryID) ||
            isRejectedItemValidation(item, validationResults.get(`${item.libraryID}-${item.key}`))
        );
        const selectedItems = rejectedSelectedItems.length > 0
            ? rawSelectedItems.filter((item) => !rejectedSelectedItems.includes(item))
            : rawSelectedItems;
        if (rejectedSelectedItems.length > 0) {
            composerSet(currentMessageItemsAtom, selectedItems);
            set(addPopupMessageAtom, {
                type: 'error',
                title: rejectedSelectedItems.length === 1 ? 'Item Removed' : 'Items Removed',
                text: rejectedSelectedItems.length === 1
                    ? 'An item that Beaver cannot use was removed from this message.'
                    : `${rejectedSelectedItems.length} items that Beaver cannot use were removed from this message.`,
                expire: true,
                duration: 4000,
            });
        }

        // Load note data for any note items (getNoteTitle() requires 'note' data type)
        const currentNoteTabItem = submissionNoteItem;
        const noteItems = selectedItems.filter(item => item.isNote());
        const allNoteItems = currentNoteTabItem
            ? [...noteItems, currentNoteTabItem]
            : noteItems;
        if (allNoteItems.length > 0) {
            await Promise.all(allNoteItems.map(item => item.loadDataType('note')));
        }
        const regularItems = selectedItems.filter(item => item.isRegularItem());
        if (regularItems.length > 0) {
            await Zotero.Items.loadDataTypes(regularItems, ['itemData', 'creators']);
        }
        const attachmentItems = selectedItems.filter(item => item.isAttachment());
        if (attachmentItems.length > 0) {
            await Zotero.Items.loadDataTypes(attachmentItems, ['itemData']);
        }
        const attachmentParentItemsById = new Map<number, Zotero.Item>();
        for (const attachment of attachmentItems) {
            const parent = attachment.parentItem;
            if (parent) attachmentParentItemsById.set(parent.id, parent);
        }
        const attachmentParentItems = Array.from(attachmentParentItemsById.values());
        if (attachmentParentItems.length > 0) {
            await Zotero.Items.loadDataTypes(attachmentParentItems, ['itemData', 'creators']);
        }

        let attachments: MessageAttachment[] =
            (await Promise.all(selectedItems.map(item => toValidatedMessageAttachment(item))))
                .filter((attachment): attachment is MessageAttachment => attachment !== null);
        attachments = await processImageAnnotations(attachments);

        // Add collection attachments if set
        const messageCollections = inputs.collections
            .filter(col => searchableLibraryIds.includes(col.library_id));
        for (const col of messageCollections) {
            attachments.push({
                type: 'collection',
                collection_id: col.collection_id,
                parent_collection_id: col.parent_collection_id,
                library_id: col.library_id,
                zotero_key: col.zotero_key,
                library_ref: col.library_ref,
                name: col.name,
                parent_key: col.parent_key,
            });
        }

        // Add saved-search and built-in-view attachments (Unfiled Items, …)
        attachments.push(...inputs.views
            .filter(view => isTargetInLibraries(view, searchableLibraryIds)));

        // Add external file attachments (metadata only; content stays local and
        // is served on demand through the read/view request paths). Files whose
        // managed copy disappeared since attach are dropped with a popup.
        const externalFiles = inputs.externalFiles;
        for (const file of externalFiles) {
            const exists = await IOUtils.exists(file.storedPath).catch(() => false);
            if (!exists) {
                logger(`sendWSMessageAtom: External file copy missing, dropping: ext-${file.extKey} ('${file.filename}')`, 1);
                set(addPopupMessageAtom, {
                    type: 'warning',
                    title: 'File unavailable',
                    text: `"${file.filename}" is no longer available and was removed from the message.`,
                    expire: true,
                });
                continue;
            }
            attachments.push(externalFileRecordToAttachment(file));
        }

        // Add the current reader attachment as a source if it is not already in
        // the thread. Reader position is captured in application state. Send gate:
        // never auto-attach a reader source in a library the user excluded from
        // Beaver — this path bypasses the currentMessageItems gate above.
        const readerAttachment = submissionReaderAttachment;
        // Set when the tab's table is dropped below, so the captured
        // application state stops naming it as the open table.
        let droppedTableContextKey: string | null = null;
        if (readerAttachment && searchableLibraryIds.includes(readerAttachment.libraryID)) {
            const allUserAttachmentKeys = inputs.allUserAttachmentKeys();
            const existingKeys = new Set([
                // Saved-search keys share the item key format
                ...attachments.filter(a => !isViewAttachment(a)).map(messageAttachmentKey),
                ...allUserAttachmentKeys
            ]);
            logger(`sendWSMessageAtom: Handeling reader attachment - existingKeys: ${JSON.stringify(existingKeys)}`, 1);
            const readerKeys = zoteroReferenceLookupKeys({
                library_id: readerAttachment.libraryID,
                zotero_key: readerAttachment.key,
                library_ref: libraryRefForLibraryID(readerAttachment.libraryID),
            });
            if (!readerKeys.some(key => existingKeys.has(key))) {
                logger(`sendWSMessageAtom: Handeling reader attachment - Adding reader attachment: ${readerKeys[0]}`, 1);
                await Zotero.Items.loadDataTypes([readerAttachment], ['itemData']);
                if (readerAttachment.parentItem) {
                    await Zotero.Items.loadDataTypes([readerAttachment.parentItem], ['itemData', 'creators']);
                }
                // The tab context is attached automatically, so a table that
                // stopped being sendable since it became the context (corrupt,
                // write pending, newly cites an excluded library) is dropped
                // with a notice instead of failing the whole send.
                try {
                    const readerMessageAttachment = await toValidatedMessageAttachment(readerAttachment);
                    if (readerMessageAttachment) attachments.push(readerMessageAttachment);
                } catch (error: any) {
                    droppedTableContextKey = readerAttachment.key;
                    logger(`sendWSMessageAtom: Dropping unavailable tab context ${readerKeys[0]}: ${error?.message ?? error}`, 1);
                    // Stop offering it as context, so the next send does not
                    // warn again; selecting the tab again re-checks it.
                    if (get(currentReaderAttachmentAtom)?.id === readerAttachment.id) {
                        set(currentReaderAttachmentAtom, null);
                    }
                    set(addPopupMessageAtom, {
                        type: 'warning',
                        title: 'Table not attached',
                        text: 'The open table is unavailable and was not added to the message.',
                        expire: true,
                    });
                }
            } else {
                logger(`sendWSMessageAtom: Handeling reader attachment - Skipping reader attachment: ${readerKeys[0]}`, 1);
            }
        }

        // Add current note tab item as note attachment if not already present.
        // Send gate: never auto-attach a note in a library the user excluded from
        // Beaver — this path bypasses the currentMessageItems gate above.
        if (currentNoteTabItem && searchableLibraryIds.includes(currentNoteTabItem.libraryID)) {
            const allUserAttachmentKeys = inputs.allUserAttachmentKeys();
            const existingKeys = new Set([
                // Saved-search keys share the item key format
                ...attachments.filter(a => !isViewAttachment(a)).map(messageAttachmentKey),
                ...allUserAttachmentKeys
            ]);
            const noteKeys = zoteroReferenceLookupKeys({
                library_id: currentNoteTabItem.libraryID,
                zotero_key: currentNoteTabItem.key,
                library_ref: libraryRefForLibraryID(currentNoteTabItem.libraryID),
            });
            if (!noteKeys.some(key => existingKeys.has(key))) {
                const noteAttachment = toMessageAttachment(currentNoteTabItem);
                if (noteAttachment) {
                    attachments.push(noteAttachment);
                }
            }
        }

        // Build filters payload
        const rawFilterState = inputs.filters;
        const sanitizedFilters = sanitizeMessageFiltersForSearchableLibraries(
            rawFilterState,
            searchableLibraryIds,
        );
        const filterState = sanitizedFilters.state;
        if (sanitizedFilters.changed) {
            composerSet(currentMessageFiltersAtom, filterState);
        }
        const filterLibraries = filterState.libraryIds.length > 0
            ? filterState.libraryIds
                .map(id => Zotero.Libraries.get(id))
                .filter((l): l is Zotero.Library => !!l)
                .map(serializeZoteroLibrary)
            : null;
        const filterCollections = filterState.collectionIds.length > 0
            ? (await Promise.all(filterState.collectionIds.map((id) => {
                const collection = Zotero.Collections.get(id);
                return collection ? serializeCollection(collection) : null;
            }))).filter((collection): collection is ZoteroCollection => collection !== null)
            : null;
        const filterTags = filterState.tagSelections.length > 0
            ? filterState.tagSelections.map(tag => ({ ...tag }))
            : null;
        const filtersPayload: MessageSearchFilters = {
            libraries: filterLibraries,
            collections: filterCollections,
            tags: filterTags
        };

        // Tool requests (web search)
        const toolRequests = inputs.webSearch
            ? [{ function: "search_external_references", parameters: {} } as ToolRequest]
            : undefined;

        // Application state (current view, reader/note state, library context,
        // indexing status). Built via the injectable provider so a non-Zotero
        // host can supply its own document state through the same slot.
        let applicationState = await inputs.applicationState;
        if (droppedTableContextKey && applicationState?.table_state?.zotero_key === droppedTableContextKey) {
            const { table_state: _dropped, ...rest } = applicationState;
            applicationState = rest;
        }
        // Build the message
        const userPrompt: BeaverAgentPrompt = {
            content: message,
            ...(attachments.length > 0 ? { attachments } : {}),
            application_state: applicationState,
            filters: filtersPayload,
            ...(toolRequests ? { tool_requests: toolRequests } : {}),
            ...(origin ? { origin } : {}),
            ...(actions?.length ? { actions } : {}),
            ...(featureTask ? { feature_task: featureTask } : {}),
        };

        // The chat's thread ID (null for a new thread)
        const threadId = inputs.threadId;

            // Set temporary thread name for new threads (mirrors backend thread_name_hint[:35])
            if (!threadId && message) {
                sessionSet(currentThreadNameAtom, message.substring(0, 35));
            }

            assertCredentialGeneration(accountGeneration);
            // A library left the searchable scope since the message was sent:
            // what was read for it may name the library, and it does not go.
            if ((Zotero.Beaver?.libraryRevocations ?? 0) !== ticket.revocations) {
                logger('sendWSMessageAtom: the library scope changed while the message was prepared; not sent', 1);
                sessionSet(isWSChatPendingAtom, false);
                return;
            }
            // Get user ID for the run
            const userId = inputs.userId;
            if (!userId) {
                logger('User ID not found', 1);
                sessionSet(isWSChatPendingAtom, false);
                return;
            }

            await scope.startMessageRun({
                prompt: userPrompt,
                threadId,
                userId,
                model,
                modelOptions,
                customInstructions,
                runIdOverride,
                permissionsOverride,
                sendToken: ticket.sendToken ?? null,
            }, () => {
                ticket.accepted = true;
                ticket.runId = (port.get('activeRun') as AgentRun | null)?.id;
                // Clear the message box of what was sent, unless it changed
                // since: a chat opened since cleared it (and the user may be
                // writing the next message there), or the user went on writing.
                if (composerUnchanged(get, ticket.composer)) {
                    set(clearComposerAtom);
                    set(removePopupMessagesByTypeAtom, ['items_summary']);
                    set(currentMessageItemsAtom, []);
                    set(currentMessageCollectionsAtom, []);
                    set(currentMessageViewsAtom, []);
                    set(currentMessageExternalFilesAtom, []);
                }
                const draft = ticket.draft;
                return () => restoreMissingComposerDraft(get, set, draft);
            });
        } catch (error) {
            if (accountGeneration !== getCredentialGeneration()) return;
            if ((error as { code?: string } | null)?.code === 'thread_operation_canceled') {
                // The chat stopped being this send's to write (its writer
                // lease ended): nothing was sent, and the chat is free.
                sessionSet(isWSChatPendingAtom, false);
                return;
            }
            // Catch any unexpected errors during message preparation
            logger('sendWSMessageAtom: Unexpected error:', error, 1);
            sessionSet(wsErrorAtom, {
                event: 'error',
                type: 'preparation_error',
                message: error instanceof Error ? error.message : 'Failed to prepare message',
                is_retryable: true,
            });
            // Only this message's run: one the chat shows from before (a
            // failed message's card) stays.
            if (ticket.runId) sessionSet(activeRunAtom, (prev: AgentRun | null) => (prev?.id === ticket.runId ? null : prev));
            sessionSet(isWSChatPendingAtom, false);
        }
    };

/**
 * Send a chat message in the chat the window shows. Once sent, it goes out in
 * that chat whatever the window shows next; if it cannot go, it goes back to
 * that chat's message box (`sendFromTicket`). Resolves to whether it went.
 */
export const sendWSMessageAtom = atom(null, (get, set, message: string, options?: SendWSMessageOptions): Promise<boolean> => {
    const send = (ticket: SendTicket) => withThreadWriter(set, (guardedSet, guardedSessionSet, scope) =>
        sendWSMessage(get, guardedSet, guardedSessionSet, scope, ticket, message, options), ticket);
    // Sent as part of a composed message, which gives it back itself.
    if (options?.ticket) {
        const ticket = options.ticket;
        return send(ticket).then(() => ticket.accepted);
    }
    const ticket = captureSend(get, message);
    return sendFromTicket(get, set, ticket, async () => {
        // Claims the writer in the same tick as the click unless a resume
        // must be parked first, so a second click finds it taken.
        if (!ticket.port.messageParksResume()) return send(ticket);
        if (await parkResumeForMessage(ticket)) return send(ticket);
    });
});

/**
 * Clear the current thread and start fresh
 */
export const clearThreadAtom = atom(null, (_get, set) => {
    // A run going in the chat shown goes on in its session.
    showChatSession(null);
    const chat = runSessionStore();
    chat.set(threadRunsAtom, []);
    chat.set(activeRunAtom, null);
    chat.set(currentThreadIdAtom, null);
    chat.set(resetWSStateAtom);
    // Clear agent actions, citations, and warnings for the thread
    set(clearAgentActionsAtom);
    chat.set(citationsAtom, []);
    set(resetCitationMarkersAtom);  // Reset citation markers for cleared thread
    resetRunSelectorCaches();  // Drop scoped run selectors keyed by the cleared thread's runs
    resetAgentActionSelectorCaches();  // ...and the action/approval selectors keyed by its tool calls
    set(clearWarningsAtom);
    // Clear pending questions so a reset never leaves the composer disabled
    // behind an unanswerable card (pending approvals are left as-is here).
    chat.set(clearAllPendingQuestionsAtom);
    chat.set(clearAllPendingCreditConfirmationsAtom);
    chat.set(clearAllPendingBatchApprovalsAtom);
    chat.set(clearAllPendingTableCardsAtom);
    chat.set(clearRunApprovalPolicyAtom);
    chat.set(clearParkedAnswersAtom);
});

