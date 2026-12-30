import { handleDuplicatesRequest } from './duplicates/discovery';
import { handlePrepareCitationRequest, citationFailure } from './agentDataProvider/handlePrepareCitationRequest';
import { handleRefreshCitationsRequest, refreshFailure } from './agentDataProvider/handleRefreshCitationsRequest';
import { handleArtifactRequest, artifactFailure } from './artifacts/artifactProvider';
import type { OperationContext } from './agentDataProvider/operationContext';
import { handleJobWaitRequest, jobWaitFailure } from './jobCalls/handlers';
import { handleOcrWaitRequest, ocrWaitResponse } from './agentDataProvider/handleOcrWaitRequest';
/**
 * Zotero implementation of the agent data-provider map.
 *
 * Builds the `AgentDataProviderMap` (see `agentDataDispatch.ts`) backed by the
 * Zotero plugin's handlers, and registers it as the default provider via
 * `setDefaultAgentDataProvider`. This is the module that pulls in the full
 * handler tree, so shared transport code stays free of it until this file is
 * actually imported (see `registerZoteroDataProvider` below).
 */

import { AgentDataProviderMap, setDefaultAgentDataProvider, type AgentDataRequestContext } from '@beaver/agent-core/transport/agentDataDispatch';
import {
    handleAgentActionExecuteRequest,
    handleAgentActionValidateRequest,
    handleExternalReferenceCheckRequest,
    handleFindAnnotationsRequest,
    handleGetAnnotationsRequest,
    handleGetMetadataRequest,
    handleItemDisplayRequest,
    handleItemQuickSearchRequest,
    handleItemSearchByMetadataRequest,
    handleItemSearchByTopicRequest,
    handleListCollectionsRequest,
    handleListItemsRequest,
    handleListLibrariesRequest,
    handleListTagsRequest,
    handleReadNoteRequest,
    handleResolvePopulationRequest,
    handleResolveSearchFiltersRequest,
    handleZoteroAttachmentImageRequest,
    handleZoteroAttachmentPageImagesRequest,
    handleZoteroAttachmentSearchRequest,
    handleZoteroDataRequest,
    handleZoteroDocumentRequest,
    handleZoteroSearchRequest,
    handleZoteroViewImagesRequest,
} from './agentDataProvider';
import {
    pauseSyncForMutatingRun
} from './syncPause';
import type { AgentReadOptions } from './documentExtraction/fileDownload';
import type { ScanReadWithoutOcr } from './agentRuns/runActivity';
import type { WSZoteroDocumentRequest } from '@beaver/agent-core/protocol/agentProtocol';
import { isPreparedJsonMessage } from '@beaver/agent-core/transport/preparedJsonMessage';
import { resolveObjectId, UNRESOLVED_LIBRARY_ID } from '../utils/libraryIdentity';

export interface ZoteroDataProviderOptions {
    source?: "local" | "provider";
    operationContext?: () => OperationContext;
    /** A document read found a scan OCR didn't read, for a reason the user can change. */
    onScanReadWithoutOcr?: (scan: ScanReadWithoutOcr) => void;
}

/** The scan a document response reports OCR didn't read, when the user can change why. */
function scanReadWithoutOcr(
    request: WSZoteroDocumentRequest,
    response: Awaited<ReturnType<typeof handleZoteroDocumentRequest>>,
    runId: string | null,
): ScanReadWithoutOcr | null {
    if (isPreparedJsonMessage(response) || !request.attachment) return null;
    const reason = response.ocr_reason;
    if (reason !== 'off' && reason !== 'not_available') return null;
    // The PDF itself, not the paper a read may name, so it matches the
    // composer's attached file.
    const served = response.served_attachment ? resolveObjectId(response.served_attachment.attachment_id) : null;
    const file = served && served.library_id !== UNRESOLVED_LIBRARY_ID ? served : request.attachment;
    return {
        runId,
        libraryId: file.library_id,
        zoteroKey: file.zotero_key,
        reason,
        pageCount: response.total_pages ?? null,
    };
}

/**
 * Build the data-provider map backed by the Zotero plugin's handlers. This is
 * the default provider for `AgentService` and preserves the exact handlers and
 * per-request error fallbacks the plugin has always sent.
 */
export function createZoteroDataProvider(options: ZoteroDataProviderOptions = {}): AgentDataProviderMap {
    // Reads may download a missing file into Zotero's storage, counted against
    // the run that asked for it. A read without a run (the provider socket)
    // counts against a ten-minute window instead, so the cap never sticks.
    const runIdOf = (context?: AgentDataRequestContext): string | null =>
        context?.run?.runId ?? options.operationContext?.()?.runId ?? null;
    const readOptions = (context?: AgentDataRequestContext, runId = runIdOf(context)): AgentReadOptions => ({
        fileDownloadRunId: runId ?? `no-run-${Math.floor(Date.now() / 600_000)}`,
        runStopped: context?.runStopped,
    });

    // The connected-app opt-in covers library reads. Pick the handlers once
    // from the socket's origin, never from a client-supplied feature or run ID.
    const connected = options.source === 'provider';
    const reads: AgentDataProviderMap = {
        ocr_wait_request: {
            handle: (event, context) => handleOcrWaitRequest(event, context),
            errorResponse: (event) => ocrWaitResponse(event, 'running'),
        },
        zotero_document_request: {
            handle: async (event, context) => {
                const runId = runIdOf(context);
                const response = await handleZoteroDocumentRequest(event, {
                    ...readOptions(context, runId),
                    responseMode: 'websocket',
                    waitSignals: [context?.signal, context?.runStopped],
                });
                const scan = options.onScanReadWithoutOcr ? scanReadWithoutOcr(event, response, runId) : null;
                if (scan) options.onScanReadWithoutOcr?.(scan);
                return response;
            },
            errorResponse: (event, err) => ({
                type: 'zotero_document',
                request_id: event.request_id,
                external_file_key: event.external_file_key ?? null,
                content_kind: null,
                total_pages: null,
                error: String(err),
                error_code: 'extraction_failed',
            }),
        },
        zotero_attachment_page_images_request: {
            handle: (event, context) => handleZoteroAttachmentPageImagesRequest(event, readOptions(context)),
            errorResponse: (event, err) => ({
                type: 'zotero_attachment_page_images',
                request_id: event.request_id,
                attachment: event.attachment,
                pages: [],
                total_pages: null,
                error: String(err),
                error_code: 'render_failed',
            }),
        },
        zotero_attachment_image_request: {
            handle: (event, context) => handleZoteroAttachmentImageRequest(event, readOptions(context)),
            errorResponse: (event, err) => ({
                type: 'zotero_attachment_image',
                request_id: event.request_id,
                attachment: event.attachment,
                resolved_attachment: null,
                image: null,
                error: String(err),
                error_code: 'image_processing_failed',
            }),
        },
        zotero_view_images_request: {
            handle: (event, context) => handleZoteroViewImagesRequest(event, readOptions(context)),
            errorResponse: (event, err) => ({
                type: 'zotero_view_images',
                request_id: event.request_id,
                // Echo whichever identity the request carried (external-file
                // requests have no attachment reference).
                attachment: event.attachment ?? null,
                external_file_key: event.external_file_key ?? null,
                resolved_attachment: null,
                kind: null,
                images: [],
                total_pages: null,
                error: String(err),
                error_code: 'view_failed',
            }),
        },
        zotero_attachment_search_request: {
            handle: handleZoteroAttachmentSearchRequest,
            errorResponse: (event, err) => ({
                type: 'zotero_attachment_search',
                request_id: event.request_id,
                attachment: event.attachment,
                query: event.query,
                total_matches: 0,
                pages_with_matches: 0,
                total_pages: null,
                pages: [],
                error: String(err),
                error_code: 'search_failed',
            }),
        },
        external_reference_check_request: {
            handle: handleExternalReferenceCheckRequest,
            // Empty results - backend treats as "none found"
            errorResponse: (event) => ({
                type: 'external_reference_check',
                request_id: event.request_id,
                results: [],
            }),
        },
        zotero_data_request: {
            handle: handleZoteroDataRequest,
            errorResponse: (event, err) => ({
                type: 'zotero_data',
                request_id: event.request_id,
                items: [],
                attachments: [],
                errors: (event.items ?? []).map((ref: any) => ({
                    reference: ref,
                    error: String(err),
                    error_code: 'load_failed',
                })),
            }),
        },
        item_search_by_metadata_request: {
            handle: handleItemSearchByMetadataRequest,
            errorResponse: (event, err) => ({
                type: 'item_search_by_metadata',
                request_id: event.request_id,
                items: [],
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        item_search_by_topic_request: {
            handle: handleItemSearchByTopicRequest,
            errorResponse: (event, err) => ({
                type: 'item_search_by_topic',
                request_id: event.request_id,
                items: [],
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        resolve_search_filters_request: {
            handle: handleResolveSearchFiltersRequest,
            errorResponse: (event, err) => ({
                type: 'resolve_search_filters',
                request_id: event.request_id,
                attachments: [],
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        item_quick_search_request: {
            handle: handleItemQuickSearchRequest,
            errorResponse: (event, err) => ({
                type: 'item_quick_search',
                request_id: event.request_id,
                items: [],
                detail: event.detail === 'full' ? 'full' : 'compact',
                total_count: 0,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        zotero_search_request: {
            handle: event => handleZoteroSearchRequest(event),
            errorResponse: (event, err) => ({
                type: 'zotero_search',
                request_id: event.request_id,
                items: [],
                total_count: 0,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        list_items_request: {
            handle: handleListItemsRequest,
            errorResponse: (event, err) => ({
                type: 'list_items',
                request_id: event.request_id,
                items: [],
                total_count: 0,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        resolve_population_request: {
            handle: handleResolvePopulationRequest,
            errorResponse: (event, err) => ({
                type: 'resolve_population',
                request_id: event.request_id,
                item_ids: [],
                total_count: 0,
                truncated: false,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        item_display_request: {
            handle: handleItemDisplayRequest,
            errorResponse: (event, err) => ({
                type: 'item_display',
                request_id: event.request_id,
                items: [],
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        get_metadata_request: {
            handle: handleGetMetadataRequest,
            errorResponse: (event, err) => ({
                type: 'get_metadata',
                request_id: event.request_id,
                items: [],
                not_found: event.item_ids,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        get_annotations_request: {
            handle: handleGetAnnotationsRequest,
            errorResponse: (event, err) => ({
                type: 'get_annotations',
                request_id: event.request_id,
                annotations: [],
                total_count: 0,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        duplicates_request: {
            handle: handleDuplicatesRequest,
            errorResponse: (event, err) => ({ type: 'duplicates', request_id: event.request_id, view_type: 'duplicates', mode: event.mode, groups: [], total_count: 0, has_more: false, next_offset: null, snapshot_id: '', error: String(err), error_code: 'internal_error' }),
        },
        find_annotations_request: {
            handle: handleFindAnnotationsRequest,
            errorResponse: (event, err) => ({
                type: 'find_annotations',
                request_id: event.request_id,
                annotations: [],
                total_count: 0,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        list_collections_request: {
            handle: handleListCollectionsRequest,
            errorResponse: (event, err) => ({
                type: 'list_collections',
                request_id: event.request_id,
                collections: [],
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        list_tags_request: {
            handle: event => handleListTagsRequest(event),
            errorResponse: (event, err) => ({
                type: 'list_tags',
                request_id: event.request_id,
                tags: [],
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        list_libraries_request: {
            handle: handleListLibrariesRequest,
            errorResponse: (event, err) => ({
                type: 'list_libraries',
                request_id: event.request_id,
                libraries: [],
                total_count: 0,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
        read_note_request: {
            handle: handleReadNoteRequest,
            errorResponse: (event, err) => ({
                type: 'read_note',
                request_id: event.request_id,
                success: false,
                error: String(err),
            }),
        },
    };

    const localOnly: AgentDataProviderMap = {
        // Opening a table can repair its history and save tags on the item.
        artifact_request: {
            handle: (event, context) => {
                const operation = options.operationContext?.();
                return handleArtifactRequest(event, {
                    ...context,
                    owner: operation?.owner ?? context?.owner,
                });
            },
            errorResponse: (event) => artifactFailure(event, connected ? 'unsupported_op' : undefined),
        },
        job_wait_request: {
            handle: (event, context) => handleJobWaitRequest(event, context),
            errorResponse: (event) => jobWaitFailure(event),
        },
        agent_action_validate: {
            handle: event => handleAgentActionValidateRequest({ ...event, operation: options.operationContext?.() }),
            errorResponse: (event, err) => ({
                type: 'agent_action_validate_response',
                request_id: event.request_id,
                valid: false,
                error: String(err),
                error_code: 'internal_error',
                preference: 'always_ask',
            }),
        },
        agent_action_execute: {
            handle: async (event, context) => {
                // Capture source state immediately; the instance queue owns waiting
                // and starts the execution deadline when the operation enters.
                const operation = options.operationContext?.();
                if (operation?.runId && event.run_id && operation.runId !== event.run_id) {
                    throw Object.assign(new Error('Request belongs to another run'), { code: 'operation_cancelled' });
                }
                // Only local chats hold sync across requests.
                if (operation?.owner && operation.runId) {
                    pauseSyncForMutatingRun(`chat:${operation.owner}:${operation.runId}`);
                }
                return handleAgentActionExecuteRequest({ ...event, operation }, {
                    ...context,
                    receivedAt: context?.receivedAt ?? Date.now(),
                    reportPhase: context?.reportPhase ?? (() => {}),
                    owner: operation?.owner ?? context?.owner,
                });
            },
            // No transport-local queue: capture identity/citations at receipt, then
            // serialize all clients through the instance mutation service.
            errorResponse: (event, err) => ({
                type: 'agent_action_execute_response',
                request_id: event.request_id,
                success: false,
                error: String(err),
                error_code: 'internal_error',
            }),
        },
    };
    if (!connected) return { ...reads, ...localOnly };

    // These two reads also accept files attached to a local chat outside Zotero.
    for (const name of ['zotero_document_request', 'zotero_view_images_request']) {
        const entry = reads[name];
        const read = entry.handle;
        entry.handle = async (event, context) => event.external_file_key != null
            ? {
                ...entry.errorResponse(event, 'Connected apps can only read library attachments.'),
                error_code: 'not_found',
            }
            : read(event, context);
    }
    // Return the expected terminal frame even to an older relay. Omitting the
    // handlers would leave pending requests waiting for a timeout.
    const provider: AgentDataProviderMap = Object.assign(Object.create(null), reads);
    provider.prepare_citation_request = {
        handle: handlePrepareCitationRequest,
        errorResponse: event => citationFailure(event),
    };
    provider.refresh_citations_request = {
        handle: handleRefreshCitationsRequest,
        errorResponse: event => refreshFailure(event),
    };
    for (const [name, { errorResponse }] of Object.entries(localOnly)) {
        provider[name] = {
            handle: async event => errorResponse(event, 'Connected apps have read-only library access.'),
            errorResponse,
        };
    }
    return provider;
}

/**
 * Register the Zotero data-provider factory as the default. Call once at
 * webpack bundle init (from `react/index.tsx`), alongside `registerZoteroHost()`.
 */
export function registerZoteroDataProvider(factory = createZoteroDataProvider): void {
    setDefaultAgentDataProvider(factory);
}
