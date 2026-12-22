/**
 * Chat runs as the window sees them.
 *
 * Execution lives in the run engine (`src/services/agentRuns/runEngine`), whose atoms
 * this module re-exports; it runs in the plugin realm, in the session of the
 * chat the window shows, reached through its port. What stays here is the
 * window's half of a send: assembling the prompt from the composer and window
 * context, and clearing the composer once the run is accepted.
 */

import { atom, Getter, Setter } from 'jotai';
import { getCredentialGeneration } from '@beaver/agent-core/transport/credentials';
import { logger } from '@beaver/agent-core/platform/logger';
import type { ChargingPermissions } from '@beaver/agent-core/protocol/agentProtocol';
import { MAX_QUOTE_TEXT_BYTES, type MessageAttachment } from '@beaver/agent-core/types/attachments/apiTypes';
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
import { toMessageAttachment, toValidatedMessageAttachment, withPrintedQuoteLabel, externalFileRecordToAttachment } from '../types/attachments/converters';
import { serializeCollection, serializeZoteroLibrary } from '../../src/utils/zoteroSerializers';
import { searchableLibraryIdsAtom } from './profile';
import { addPopupMessageAtom } from '../utils/popupMessageUtils';
import { completeCreditsFirstRunAtom } from './firstRun';
import {
    readComposerDraft,
    liveQuoteAtom,
    createDefaultMessageFilters,
    currentMessageItemsAtom,
    currentMessageCollectionsAtom, currentMessageViewsAtom,
    currentMessageExternalFilesAtom,
    currentReaderAttachmentAtom,
    stagedReaderActionContextAtom,
    currentMessageFiltersAtom,
    clearComposerAtom,
} from './messageComposition';
import { keepFeatureTaskModelAtom } from './featureCreditRuns';
import { isWebSearchEnabledAtom, removePopupMessagesByTypeAtom, isWebSearchAllowedAtom } from './ui';
import { currentNoteItemAtom } from './zoteroContext';
import { createPrintedPageLookup } from '../../src/services/documentExtraction/cachedPrintedPageLabels';
import { getPromptContextProvider } from './applicationState';
import { uint8ArrayToBase64 } from '../utils/fileUtils';
import { userIdAtom } from './auth';
import { sanitizeMessageFiltersForSearchableLibraries } from '../utils/messageFilters';
import { resetAgentActionSelectorCaches, threadAgentActionsAtom } from '../agents/agentActions';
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
import { followMessageBox, restoreUnsentDraftAtom, stopFollowingMessageBox, toUnsentDraft } from './unsentMessages';
import { messagesOnTheirWayAtom, withMessageOnItsWay } from './messagesOnTheirWay';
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
 * A message on its way, bound to the chat it was typed in. The message goes
 * out in that chat even if the window shows another one by then, so every
 * window read happens at send time (`captureSend`), while the window state
 * still belongs to that chat.
 */
export interface SendTicket {
    /** The chat's session port at send time. */
    port: SessionPort;
    /** `threadNavigationSeqAtom` at send time. */
    navigation: number;
    generation: number;
    /** What goes back if not sent: the whole box if the message owns it, else its text alone. */
    draft: ComposerDraft;
    /** The message owns the message box and takes it along (`captureSend`). */
    fromComposer: boolean;
    inputs: SendInputs;
    /** Set once the message's run is installed in its chat. */
    accepted: boolean;
    runId?: string;
    /** The instance's handle on this send (`SessionPort.beginSend`). */
    sendToken?: string;
    /** Passed the capacity check before parking the chat's resume; not refused for capacity again. */
    capacityChecked?: boolean;
    /** `libraryRevocations` at send time; a later revocation makes the inputs stale and the message is not sent. */
    revocations: number;
    /** The chat's Stop count at send time, to detect a Stop. */
    stopsBefore: number;
}

/**
 * Read the window state a send needs. Without `ownsBox`, nothing of the
 * message box is read: no attachments, filters or staged reader selection,
 * not even in the reported application state.
 */
function readSendInputs(get: Getter, ownsBox: boolean) {
    const readState: Getter = ownsBox ? get : (((atom: Parameters<Getter>[0]) =>
        (atom === stagedReaderActionContextAtom ? null : get(atom))) as Getter);
    const labelsFor = createPrintedPageLookup();
    const promptContext = getPromptContextProvider()(readState, labelsFor);
    // Handle rejection now: a refused send never awaits it.
    void promptContext.catch(() => {});
    return {
        threadId: get(currentThreadIdAtom),
        userId: get(userIdAtom),
        model: get(selectedModelAtom),
        readerActionContext: ownsBox ? get(stagedReaderActionContextAtom) : null,
        readerAttachment: get(currentReaderAttachmentAtom),
        noteItem: get(currentNoteItemAtom),
        validationResults: get(itemValidationResultsAtom),
        searchableLibraryIds: get(searchableLibraryIdsAtom),
        items: ownsBox ? get(currentMessageItemsAtom) : [],
        collections: ownsBox ? get(currentMessageCollectionsAtom) : [],
        views: ownsBox ? get(currentMessageViewsAtom) : [],
        externalFiles: ownsBox ? get(currentMessageExternalFilesAtom) : [],
        filters: ownsBox ? get(currentMessageFiltersAtom) : createDefaultMessageFilters(),
        webSearch: get(isWebSearchEnabledAtom) && get(isWebSearchAllowedAtom),
        allUserAttachmentKeys: attachmentKeysOf(get(allRunsAtom)),
        promptContext,
        labelsFor,
    };
}

/** Lazily computed keys of the attachments in the chat's runs. */
function attachmentKeysOf(runs: readonly AgentRun[]): () => Set<string> {
    let keys: Set<string> | null = null;
    return () => (keys ??= userAttachmentKeysOf(userAttachmentsOf(runs)));
}

type SendInputs = ReturnType<typeof readSendInputs>;

/** Attached items the send leaves out: rejected by validation or in an excluded library. */
function rejectedItemsOf(inputs: SendInputs): Zotero.Item[] {
    return inputs.items.filter((item) =>
        !inputs.searchableLibraryIds.includes(item.libraryID) ||
        isRejectedItemValidation(item, inputs.validationResults.get(`${item.libraryID}-${item.key}`)));
}

/**
 * Bind a message the user sends now (`message`) to the chat the window shows.
 *
 * Whether the message is the message box's own is decided here, once, and
 * everything else follows from it. It is when its caller says so
 * (`fromComposer`: the composer's Send), or when the box holds no text or
 * that very text (a reader action or a starter stages its attachments in an
 * empty box). Such a message takes the box: its attachments, filters and
 * staged reader selection go with it, the box is emptied, and the box is what
 * goes back if it is not sent. A message from elsewhere (a suggestion) next
 * to text of the user's own takes nothing of the box, leaves it as it is, and
 * only its own text goes back.
 */
export function captureSend(get: Getter, message: string, fromComposer?: boolean): SendTicket {
    const composer = readComposerDraft(get);
    const blank = !composer.content.trim();
    const ownsBox = fromComposer ?? (blank || composer.content.trim() === message.trim());
    const port = getSessionPort();
    const inputs = readSendInputs(get, ownsBox);
    // The draft that goes back excludes the items the send excludes.
    const live = ownsBox ? get(liveQuoteAtom) : null;
    if (live) composer.quotes = [...composer.quotes, live];
    const rejected = rejectedItemsOf(inputs);
    const kept = rejected.length ? { ...composer, items: composer.items.filter((item) => !rejected.includes(item)) } : composer;
    return {
        port,
        navigation: windowStore.get(threadNavigationSeqAtom),
        generation: getCredentialGeneration(),
        draft: ownsBox ? (blank ? { ...kept, content: message } : kept) : messageOnly(composer, message),
        fromComposer: ownsBox,
        inputs,
        accepted: false,
        revocations: Zotero.Beaver?.libraryRevocations ?? 0,
        stopsBefore: port.stops(),
    };
}

/** A draft holding only `message`, for a message that does not own the box. */
function messageOnly(composer: ComposerDraft, message: string): ComposerDraft {
    return {
        ...composer,
        content: message,
        pills: [],
        pendingPills: [],
        readerAction: null,
        quotes: [],
        items: [],
        collections: [],
        views: [],
        files: [],
        automaticItemKeys: new Set(),
        automaticCollections: [],
    };
}

/** Whether the window has not navigated since `ticket` was captured. */
function stillShown(ticket: SendTicket): boolean {
    return windowStore.get(threadNavigationSeqAtom) === ticket.navigation;
}

export { sendingInShownChatAtom, stopMessageOnItsWayAtom } from './messagesOnTheirWay';

/**
 * Whether the message was stopped: its own Stop (`SessionPort.cancelSend`), a
 * Stop of its chat, or the instance no longer following it.
 */
function stoppedSince(ticket: SendTicket): boolean {
    return !ticket.port.sendGoesOn(ticket.sendToken) || ticket.port.stops() !== ticket.stopsBefore;
}

/**
 * The window-side cancellation check of a send. A send awaits several times
 * (slash actions, parking a resume, the chat check, prompt assembly); call
 * this after every await and before writing anything to the chat. The engine
 * checks the same record (`SessionPort.sendGoesOn`). Throws
 * `thread_operation_canceled` once the message was stopped, its window closed
 * or the account changed; `sendFromTicket` then gives the message back.
 */
export function assertSendGoesOn(ticket: SendTicket): void {
    if (!sendGoesOn(ticket)) {
        throw Object.assign(new Error('The message is no longer on its way'), { code: 'thread_operation_canceled' });
    }
}

/** See `assertSendGoesOn`. */
function sendGoesOn(ticket: SendTicket): boolean {
    return !stoppedSince(ticket) && ticket.generation === getCredentialGeneration();
}

/** Empty the message box once its message is on its way. */
function emptyMessageBox(set: Setter): void {
    // Keep the model selected for this send when clearing a feature task's setup.
    set(keepFeatureTaskModelAtom);
    set(clearComposerAtom);
    set(removePopupMessagesByTypeAtom, ['items_summary']);
    set(currentMessageItemsAtom, []);
    set(currentMessageCollectionsAtom, []);
    set(currentMessageViewsAtom, []);
    set(currentMessageExternalFilesAtom, []);
}

/**
 * Send `ticket`'s message with `send`. If its run is not installed, give the
 * message back: to the message box while the window still shows its chat,
 * else to the instance, which keeps it for the chat and tells the user.
 * Returns whether the run was installed.
 *
 * An owning message leaves the box at the click, so text typed meanwhile is a
 * new message; a message that comes back is appended after it.
 */
export async function sendFromTicket(get: Getter, set: Setter, ticket: SendTicket, send: () => Promise<unknown>): Promise<boolean> {
    const chat = ticket.port.sessionId;
    if (get(messagesOnTheirWayAtom).has(chat)) {
        logger('sendWSMessageAtom: Blocked - a message of this chat is already on its way', 1);
        return false;
    }
    // Match the server's per-message UTF-8 budget. Keep the complete draft,
    // including the current selection, so the user chooses what to shorten.
    if (ticket.draft.quotes.length) {
        const encoder = new TextEncoder();
        const bytes = ticket.draft.quotes.reduce((sum, quote) => sum + encoder.encode(quote.text).length, 0);
        if (bytes > MAX_QUOTE_TEXT_BYTES) {
            set(addPopupMessageAtom, {
                type: 'warning', title: 'Quoted text exceeds 64,000 bytes',
                text: 'Shorten the selection or remove a quote before sending.', expire: true,
            });
            return false;
        }
    }
    set(messagesOnTheirWayAtom, withMessageOnItsWay(chat, ticket));
    // Restored text in the box goes with an owning message; otherwise the box stays followed.
    if (ticket.fromComposer) stopFollowingMessageBox();
    // The instance tracks the message until its outcome is known, even if the window closes.
    const sendToken = ticket.port.beginSend(toUnsentDraft(ticket.draft));
    ticket.sendToken = sendToken;
    if (ticket.fromComposer) emptyMessageBox(set);
    try {
        await send();
    } catch (error) {
        logger(`sendWSMessageAtom: the send failed: ${error}`, 1);
    } finally {
        set(messagesOnTheirWayAtom, withMessageOnItsWay(chat, null));
    }
    if (ticket.accepted) return true;
    // A stopped message is kept without a notice.
    const stopped = stoppedSince(ticket);
    // The instance decides whether it is the box's again: only while it still
    // follows the send as preparing, the window shows its chat, and the chat
    // is not gone or being deleted. A preparing send it does not hand back is
    // kept by the instance for its chat, or for a new chat. One it no longer
    // follows (an account change dropped it) or follows past preparing
    // (installed, on a card) is not restored anywhere from here.
    const { inMessageBox, refused } = ticket.port.sendNotInstalled(sendToken, stillShown(ticket), { silent: stopped });
    if (inMessageBox) {
        // Appended after the box's current content. Announce the restore
        // unless a refusal already explained it or the user stopped it.
        const draft = ticket.draft;
        const notice = refused || stopped ? undefined : '';
        set(restoreUnsentDraftAtom, { draft: { ...toUnsentDraft(draft), notice }, items: draft.items, readerItem: draft.readerAction?.item ?? null });
        followMessageBox(ticket.port, ticket.generation);
    }
    return false;
}

/**
 * Run a send under the writer lease of the ticket's session (claims the chat
 * and reads admission first). `operation` gets the window and session
 * setters, both guarded by the lease, and the lease scope. Neither depends on
 * which chat the window shows now.
 */
function withThreadWriter<T>(
    set: Setter,
    operation: (set: Setter, sessionSet: Setter, scope: WriterScope) => Promise<T>,
    ticket: SendTicket,
): Promise<T | undefined> {
    assertSendGoesOn(ticket);
    return ticket.port.withThreadWriter((scope) => {
        const guardedSet = ((...args: Parameters<Setter>) => {
            scope.assertCurrent();
            return (set as (...a: unknown[]) => unknown)(...args);
        }) as Setter;
        const sessionSet = ((atom: object, ...args: unknown[]) =>
            scope.set(sessionAtomName(atom), ...args)) as unknown as Setter;
        return operation(guardedSet, sessionSet, scope);
    }, { capacityChecked: ticket.capacityChecked, sendToken: ticket.sendToken });
}

/**
 * If the chat's resume waits on its cards, park it before the message is sent
 * (`parkResumeForMessageAtom`), unless the message would be refused anyway.
 * Returns whether the message may be sent.
 */
export async function parkResumeForMessage(ticket: SendTicket): Promise<boolean> {
    if (!ticket.port.messageParksResume()) return true;
    assertSendGoesOn(ticket);
    if (ticket.port.refuseAtCapacity(ticket.sendToken)) return false;
    // Parking changes the response, so capacity must not refuse the send later.
    ticket.capacityChecked = true;
    return !!(await ticket.port.set('parkResumeForMessage', ticket.sendToken ?? null));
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
async function processImageAnnotations(attachments: MessageAttachment[]): Promise<MessageAttachment[]> {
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
interface SendWSMessageOptions {
    runIdOverride?: string;
    permissionsOverride?: Partial<ChargingPermissions>;
    origin?: PromptOrigin;
    /** Saved actions invoked as /command tokens in the message content */
    actions?: PromptAction[];
    hasUserText?: boolean;
    /** The feature-credit task this message was started for, from its setup card. */
    featureTask?: string;
    /** The message owns the message box (`captureSend`). */
    fromComposer?: boolean;
    /**
     * A ticket the caller already captured (`captureSend`); the caller then
     * gives the message back itself (`sendFromTicket`).
     */
    ticket?: SendTicket;
}

/**
 * Assemble the prompt from the ticket's send-time inputs and have the engine
 * start the run in the ticket's chat. `set` writes window state, `sessionSet`
 * the session's; the message box is written only while the window still
 * shows the chat.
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
        // The writer lease awaited admission. From here on, follow every await
        // with this check before writing anything.
        assertSendGoesOn(ticket);
        const { port, inputs } = ticket;
        const accountGeneration = ticket.generation;
        // Box and window context belong to the chat only while the window shows it.
        const composerSet = ((...args: Parameters<Setter>) => {
            if (stillShown(ticket)) return (set as (...a: unknown[]) => unknown)(...args);
        }) as Setter;
        const { runIdOverride, permissionsOverride, origin, actions, hasUserText, featureTask } = options ?? {};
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
        scope.beginPending();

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
        const searchableLibraryIds = inputs.searchableLibraryIds;
        const rawSelectedItems = inputs.items;
        const rejectedSelectedItems = rejectedItemsOf(inputs);
        const selectedItems = rejectedSelectedItems.length > 0
            ? rawSelectedItems.filter((item) => !rejectedSelectedItems.includes(item))
            : rawSelectedItems;
        if (rejectedSelectedItems.length > 0) {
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
            (await Promise.all(selectedItems.map(item => toValidatedMessageAttachment(item, inputs.labelsFor))))
                .filter((attachment): attachment is MessageAttachment => attachment !== null);
        attachments = await processImageAnnotations(attachments);
        assertSendGoesOn(ticket);

        // The ticket freezes the exact passages shown at Send, including live text.
        const quotes = ticket.draft.quotes;
        if (quotes.some(q => !isTargetInLibraries(q.source, searchableLibraryIds))) {
            composerSet(addPopupMessageAtom, {
                type: 'error', title: 'Quote unavailable',
                text: 'Remove quotes from unavailable or excluded libraries before sending.', expire: true,
            });
            return;
        }
        attachments.push(...await Promise.all(quotes.map(quote => withPrintedQuoteLabel(quote, inputs.labelsFor))));
        assertSendGoesOn(ticket);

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
            assertSendGoesOn(ticket);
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
                    assertSendGoesOn(ticket);
                    if (readerMessageAttachment) attachments.push(readerMessageAttachment);
                } catch (error: any) {
                    assertSendGoesOn(ticket);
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

        const context = await inputs.promptContext;
        assertSendGoesOn(ticket);
        let applicationState = context.application_state;
        if (droppedTableContextKey && applicationState?.table_state?.zotero_key === droppedTableContextKey) {
            const { table_state: _dropped, ...rest } = applicationState;
            applicationState = rest;
        }
        // Build the message
        const userPrompt: BeaverAgentPrompt = {
            content: message,
            ...(attachments.length > 0 ? { attachments } : {}),
            application_state: applicationState,
            library_context: context.library_context,
            client_context: context.client_context,
            filters: filtersPayload,
            ...(toolRequests ? { tool_requests: toolRequests } : {}),
            ...(origin ? { origin } : {}),
            ...(actions?.length ? { actions } : {}),
            ...(actions?.length && hasUserText !== undefined ? { has_user_text: hasUserText } : {}),
            ...(featureTask ? { feature_task: featureTask } : {}),
        };

        const threadId = inputs.threadId;

            // Set temporary thread name for new threads (mirrors backend thread_name_hint[:35])
            if (!threadId && message) {
                sessionSet(currentThreadNameAtom, message.substring(0, 35));
            }

            // A library left the searchable scope since send time; the inputs
            // may reference it, so the message is not sent.
            if ((Zotero.Beaver?.libraryRevocations ?? 0) !== ticket.revocations) {
                logger('sendWSMessageAtom: the library scope changed while the message was prepared; not sent', 1);
                return;
            }
            // Get user ID for the run
            const userId = inputs.userId;
            if (!userId) {
                logger('User ID not found', 1);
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
            });
        } catch (error) {
            // Installed runs are settled by the engine (`startMessageRun`); never write after an account change.
            if (ticket.accepted || accountGeneration !== getCredentialGeneration()) return;
            // The writer lease ended: nothing was sent and the chat is free.
            if ((error as { code?: string } | null)?.code === 'thread_operation_canceled') return;
            logger('sendWSMessageAtom: Unexpected error:', error, 1);
            // A stopped or canceled message shows no error.
            if (!sendGoesOn(ticket)) return;
            sessionSet(wsErrorAtom, {
                event: 'error',
                type: 'preparation_error',
                message: error instanceof Error ? error.message : 'Failed to prepare message',
                is_retryable: true,
            });
        } finally {
            if (!ticket.accepted && accountGeneration === getCredentialGeneration()) sessionSet(isWSChatPendingAtom, false);
        }
    };

/**
 * Send a message in the chat the window shows. It stays bound to that chat
 * whatever the window shows next; if it cannot go, it returns to that chat's
 * message box (`sendFromTicket`). Resolves to whether its run was installed.
 */
export const sendWSMessageAtom = atom(null, (get, set, message: string, options?: SendWSMessageOptions): Promise<boolean> => {
    const send = (ticket: SendTicket) => withThreadWriter(set, (guardedSet, guardedSessionSet, scope) =>
        sendWSMessage(get, guardedSet, guardedSessionSet, scope, ticket, message, options), ticket);
    // The caller captured the ticket and gives the message back itself.
    if (options?.ticket) {
        const ticket = options.ticket;
        return send(ticket).then(() => ticket.accepted);
    }
    const ticket = captureSend(get, message, options?.fromComposer);
    return sendFromTicket(get, set, ticket, async () => {
        // Claim the writer in the click's tick (unless a resume must be parked
        // first), so a second click finds it taken.
        if (!ticket.port.messageParksResume()) return send(ticket);
        if (await parkResumeForMessage(ticket)) return send(ticket);
    });
});

/**
 * Clear the current thread and start fresh
 */
export const clearThreadAtom = atom(null, (_get, set) => {
    // A running chat keeps running in its session. After shutdown, clear nothing.
    if (!showChatSession(null)) return;
    const chat = runSessionStore();
    chat.set(threadRunsAtom, []);
    chat.set(activeRunAtom, null);
    chat.set(currentThreadIdAtom, null);
    chat.set(resetWSStateAtom);
    // Clear agent actions, citations, and warnings for the thread
    chat.set(threadAgentActionsAtom, []);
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

