/**
 * Completeness lock for the Zotero data-provider dispatch map.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
vi.mock('../../../src/services/agentDataProvider', () => ({
    handleZoteroDataRequest: vi.fn(),
    handleExternalReferenceCheckRequest: vi.fn(),
    handleZoteroDocumentRequest: vi.fn(),
    handleZoteroAttachmentPageImagesRequest: vi.fn(),
    handleZoteroAttachmentImageRequest: vi.fn(),
    handleZoteroViewImagesRequest: vi.fn(),
    handleZoteroAttachmentSearchRequest: vi.fn(),
    handleItemSearchByMetadataRequest: vi.fn(),
    handleItemSearchByTopicRequest: vi.fn(),
    handleResolveSearchFiltersRequest: vi.fn(),
    handleItemQuickSearchRequest: vi.fn(),
    handleZoteroSearchRequest: vi.fn(),
    handleListItemsRequest: vi.fn(),
    handleResolvePopulationRequest: vi.fn(),
    handleItemDisplayRequest: vi.fn(),
    handleListCollectionsRequest: vi.fn(),
    handleListTagsRequest: vi.fn(),
    handleListLibrariesRequest: vi.fn(),
    handleGetMetadataRequest: vi.fn(),
    handleGetAnnotationsRequest: vi.fn(),
    handleFindAnnotationsRequest: vi.fn(),
    handleAgentActionValidateRequest: vi.fn(),
    handleAgentActionExecuteRequest: vi.fn(),
    handleReadNoteRequest: vi.fn(),
}));
vi.mock('../../../src/services/syncPause', () => ({
    LOCAL_MUTATING_RUN_SYNC_PAUSE_OWNER: 'local-mutating-run',
    pauseSyncForMutatingRun: vi.fn(),
    scheduleResumeAfterRun: vi.fn(),
}));

import { createZoteroDataProvider } from '../../../src/services/zoteroDataProvider';
import { handleAgentActionExecuteRequest, handleZoteroDocumentRequest } from '../../../src/services/agentDataProvider';
import { pauseSyncForMutatingRun } from '../../../src/services/syncPause';

// The full set of backend data-request events the Zotero plugin answers. If the
// backend adds a new data-request type for the Zotero data plane, add it here
// AND to the provider map — this list is the deliberate contract.
const EXPECTED_EVENTS = [
    'artifact_request',
    'zotero_document_request',
    'zotero_attachment_page_images_request',
    'zotero_attachment_image_request',
    'zotero_view_images_request',
    'zotero_attachment_search_request',
    'external_reference_check_request',
    'zotero_data_request',
    'item_search_by_metadata_request',
    'item_search_by_topic_request',
    'resolve_search_filters_request',
    'item_quick_search_request',
    'zotero_search_request',
    'list_items_request',
    'resolve_population_request',
    'item_display_request',
    'get_metadata_request',
    'get_annotations_request',
    'find_annotations_request',
    'duplicates_request',
    'list_collections_request',
    'list_tags_request',
    'list_libraries_request',
    'read_note_request',
    'job_wait_request',
    'ocr_wait_request',
    'agent_action_validate',
    'agent_action_execute',
];

describe('createZoteroDataProvider dispatch map', () => {
    it('covers exactly the expected backend data-request events', () => {
        const map = createZoteroDataProvider({ operationContext: () => ({ owner: 'window-A', runId: 'run-A' }) });
        expect(Object.keys(map).sort()).toEqual([...EXPECTED_EVENTS].sort());
    });

    it('every entry has a handler and a well-formed error fallback', () => {
        const map = createZoteroDataProvider({ operationContext: () => ({ owner: 'window-A', runId: 'run-A' }) });
        for (const [event, entry] of Object.entries(map)) {
            expect(typeof entry.handle, `${event}.handle`).toBe('function');
            expect(typeof entry.errorResponse, `${event}.errorResponse`).toBe('function');
            const resp = entry.errorResponse({ request_id: 'req-1', items: [] } as any, new Error('boom'));
            // The fallback must echo the request_id so the backend can resolve
            // the pending future, and carry a response `type`.
            expect(resp.request_id, `${event} fallback request_id`).toBe('req-1');
            expect(typeof (resp as any).type, `${event} fallback type`).toBe('string');
        }
    });

    it('leaves serialization to the instance mutation queue', () => {
        const map = createZoteroDataProvider({ operationContext: () => ({ owner: 'window-A', runId: 'run-A' }) });
        const serialized = Object.entries(map)
            .filter(([, entry]) => entry.serialize)
            .map(([event]) => event);
        expect(serialized).toEqual([]);
    });

    it('pauses Zotero sync before running mutating agent actions', async () => {
        const execute = vi.mocked(handleAgentActionExecuteRequest);
        const pause = vi.mocked(pauseSyncForMutatingRun);
        execute.mockResolvedValueOnce({ type: 'agent_action_execute_response', request_id: 'req-1' });

        const map = createZoteroDataProvider({ operationContext: () => ({ owner: 'window-A', runId: 'run-A' }) });
        const response = await map.agent_action_execute.handle({ request_id: 'req-1' });

        expect(response).toEqual({ type: 'agent_action_execute_response', request_id: 'req-1' });
        expect(pause).toHaveBeenCalledWith('chat:window-A:run-A');
        expect(execute).toHaveBeenCalledTimes(1);
        expect(pause.mock.invocationCallOrder[0]).toBeLessThan(execute.mock.invocationCallOrder[0]);
    });

    it('leaves originless sync ownership to the plugin mutation queue', async () => {
        const execute = vi.mocked(handleAgentActionExecuteRequest);
        const pause = vi.mocked(pauseSyncForMutatingRun);
        execute.mockResolvedValueOnce({ type: 'agent_action_execute_response', request_id: 'req-1' });

        pause.mockClear();
        const map = createZoteroDataProvider();
        await map.agent_action_execute.handle({ request_id: 'req-1' });

        expect(pause).not.toHaveBeenCalled();
    });

    it('reports a scan read without OCR when the user can change why, with its run', async () => {
        const read = vi.mocked(handleZoteroDocumentRequest);
        const onScanReadWithoutOcr = vi.fn();
        const map = createZoteroDataProvider({
            operationContext: () => ({ owner: 'window-A', runId: 'run-A' }),
            onScanReadWithoutOcr,
        });
        const request = { request_id: 'r', attachment: { library_id: 1, zotero_key: 'SCAN' } } as any;
        const scan = { type: 'zotero_document', request_id: 'r', error: 'scan', error_code: 'no_text_layer', total_pages: 12 };

        for (const ocr_reason of ['off', 'not_available'] as const) {
            read.mockResolvedValueOnce({ ...scan, ocr_reason } as any);
            await map.zotero_document_request.handle(request);
        }
        // Reasons the user can't change, and readable documents, are not reported.
        for (const ocr_reason of ['too_many_pages', 'failed', undefined]) {
            read.mockResolvedValueOnce({ ...scan, ocr_reason } as any);
            await map.zotero_document_request.handle(request);
        }

        expect(onScanReadWithoutOcr.mock.calls).toEqual([
            [{ runId: 'run-A', libraryId: 1, zoteroKey: 'SCAN', reason: 'off', pageCount: 12 }],
            [{ runId: 'run-A', libraryId: 1, zoteroKey: 'SCAN', reason: 'not_available', pageCount: 12 }],
        ]);
    });

    it('records the PDF a read of a paper served, so it matches the attached file', async () => {
        const read = vi.mocked(handleZoteroDocumentRequest);
        const onScanReadWithoutOcr = vi.fn();
        const map = createZoteroDataProvider({ operationContext: () => ({ owner: 'w', runId: 'run-A' }), onScanReadWithoutOcr });
        read.mockResolvedValueOnce({
            type: 'zotero_document', request_id: 'r', error: 'scan', error_code: 'no_text_layer', total_pages: 3,
            ocr_reason: 'off', served_attachment: { attachment_id: '1-PDF', content_kind: 'pdf' },
        } as any);
        await map.zotero_document_request.handle({ request_id: 'r', attachment: { library_id: 1, zotero_key: 'PAPER' } } as any);
        expect(onScanReadWithoutOcr).toHaveBeenCalledWith(expect.objectContaining({ libraryId: 1, zoteroKey: 'PDF' }));
    });
});
