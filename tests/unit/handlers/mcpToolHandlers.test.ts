vi.mock('../../../src/services/localEndpoints/operation', () => ({ captureInstanceOperation: () => ({ fullAccess: false }) }));
/**
 * Unit tests for MCP tool handlers defined in react/hooks/useMcpServer.ts
 *
 * Tests the tool handler logic, response formatting, argument validation,
 * pagination, and error handling for each MCP tool.
 *
 * Strategy: Mock backend handler functions and register a real MCPService. We intercept the
 * MCPService via the Zotero.Server.Endpoints mock and call tools via JSON-RPC.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Mocks — must come before imports (vi.mock is hoisted)
// ---------------------------------------------------------------------------

const mockHandleItemSearchByTopicRequest = vi.fn();
const mockHandleItemSearchByMetadataRequest = vi.fn();
const mockHandleZoteroDocumentRequest = vi.fn();
const mockSearchConditions = vi.fn();
const mockHandleGetMetadataRequest = vi.fn();
const mockHandleListCollectionsRequest = vi.fn();
const mockHandleListTagsRequest = vi.fn();
const mockHandleListItemsRequest = vi.fn();
const mockHandleReadNoteRequest = vi.fn();
const mockHandleListLibrariesRequest = vi.fn();
const mockHandleFindAnnotationsRequest = vi.fn();
const mockValidateHighlights = vi.fn();
const mockExecuteHighlights = vi.fn();
const mockValidateAnnotationNotes = vi.fn();
const mockExecuteAnnotationNotes = vi.fn();
const mockValidateCreateNoteAction = vi.fn();
const mockExecuteCreateNoteAction = vi.fn();
const mockMcpWriteToolsEnabled = vi.hoisted(() => ({ value: false }));

vi.mock('../../../src/services/agentDataProvider', () => ({
    handleAgentActionExecuteRequest: (request: any) => {
        const execute = request.action_type === 'create_note' ? mockExecuteCreateNoteAction
            : request.action_type === 'create_highlight_annotations' ? mockExecuteHighlights : mockExecuteAnnotationNotes;
        return execute(request);
    },
    handleItemSearchByTopicRequest: (...args: any[]) => mockHandleItemSearchByTopicRequest(...args),
    handleItemSearchByMetadataRequest: (...args: any[]) => mockHandleItemSearchByMetadataRequest(...args),
    handleZoteroDocumentRequest: (...args: any[]) => mockHandleZoteroDocumentRequest(...args),
    handleZoteroSearchRequest: (...args: any[]) => mockSearchConditions(...args),
    handleGetMetadataRequest: (...args: any[]) => mockHandleGetMetadataRequest(...args),
    handleListCollectionsRequest: (...args: any[]) => mockHandleListCollectionsRequest(...args),
    handleListTagsRequest: (...args: any[]) => mockHandleListTagsRequest(...args),
    handleListItemsRequest: (...args: any[]) => mockHandleListItemsRequest(...args),
    handleReadNoteRequest: (...args: any[]) => mockHandleReadNoteRequest(...args),
    handleListLibrariesRequest: (...args: any[]) => mockHandleListLibrariesRequest(...args),
    handleFindAnnotationsRequest: (...args: any[]) => mockHandleFindAnnotationsRequest(...args),
    validateCreateHighlightAnnotationsAction: (...args: any[]) => mockValidateHighlights(...args),
    executeCreateHighlightAnnotationsAction: (...args: any[]) => mockExecuteHighlights(...args),
    validateCreateNoteAnnotationsAction: (...args: any[]) => mockValidateAnnotationNotes(...args),
    executeCreateNoteAnnotationsAction: (...args: any[]) => mockExecuteAnnotationNotes(...args),
    validateCreateNoteAction: (...args: any[]) => mockValidateCreateNoteAction(...args),
    executeCreateNoteAction: (...args: any[]) => mockExecuteCreateNoteAction(...args),
}));

vi.mock('../../../src/utils/zoteroUtils', () => ({
    getZoteroSelectURI: vi.fn((libraryId: number, key: string) => `zotero://select/library/items/${key}`),
    getCitationKeyFromItem: vi.fn().mockResolvedValue(null),
}));

vi.mock('@beaver/agent-core/platform/logger', () => ({
    logger: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Zotero globals
// ---------------------------------------------------------------------------

const zotero = (globalThis as any).Zotero;

beforeEach(() => {
    mockMcpWriteToolsEnabled.value = false;
    zotero.Utilities = { randomString: vi.fn(() => 'test-request-id') };
    zotero.DataDirectory = { dir: '/mock/data' };
    zotero.Server = { Endpoints: {} };
    zotero.Beaver = { libraryScopeInitialized: true, searchableLibraryIds: [1, 7, 12345], account: { getGeneration: () => 1, getSnapshot: () => ({ session: { user: { id: "user" } } }) } };
    zotero.Items = { getByLibraryAndKeyAsync: vi.fn().mockResolvedValue(null) };
    zotero.Libraries = { get: vi.fn(() => ({ libraryType: 'user' })) };
});

// ---------------------------------------------------------------------------
// Import useMcpServer — mocks are already wired
// ---------------------------------------------------------------------------

import { TOOL_BASE_LABELS } from '@beaver/agent-core/run-state/toolCallRequest';
import { catalog } from '../../../src/services/localEndpoints/mcp/catalog';
import { CollectionResolutionError } from '../../../src/services/collections/collectionIdentity';
import { registerMcpServer, getMcpBridgeScriptPath, ensureMcpBridgeScript } from '../../../src/services/localEndpoints/mcp';

// ---------------------------------------------------------------------------
// Helper: register the instance MCP endpoint
// ---------------------------------------------------------------------------

type Endpoint = { init: (data: any) => Promise<[number, string, string]> };

function setupMcpEndpoint(): Endpoint {
    registerMcpServer(mockMcpWriteToolsEnabled.value);

    const EndpointCtor = zotero.Server.Endpoints['/beaver/mcp'];
    if (!EndpointCtor) {
        throw new Error('/beaver/mcp endpoint was not registered');
    }

    return new EndpointCtor();
}

/** Send a tools/call JSON-RPC request and return the parsed result. */
async function callTool(endpoint: Endpoint, toolName: string, args: any = {}) {
    const [, , body] = await endpoint.init({
        method: 'POST',
        pathname: '/beaver/mcp',
        pathParams: {},
        searchParams: new URLSearchParams(),
        headers: new Headers(),
        data: {
            jsonrpc: '2.0',
            method: 'tools/call',
            params: { name: toolName, arguments: args },
            id: 1,
        },
    });
    const parsed = JSON.parse(body);
    return parsed.result ?? { _error: parsed.error };
}

/** Send a tools/list request. */
async function listTools(endpoint: Endpoint) {
    const [, , body] = await endpoint.init({
        method: 'POST',
        pathname: '/beaver/mcp',
        pathParams: {},
        searchParams: new URLSearchParams(),
        headers: new Headers(),
        data: { jsonrpc: '2.0', method: 'tools/list', id: 1 },
    });
    return JSON.parse(body).result;
}

// ---------------------------------------------------------------------------
// Helpers for test data
// ---------------------------------------------------------------------------

function makeSearchResultItem(overrides: any = {}) {
    return {
        item: {
            library_id: 1,
            zotero_key: 'ABC12345',
            item_type: 'journalArticle',
            title: 'Test Paper',
            creators: [{ first_name: 'John', last_name: 'Smith' }],
            year: 2023,
            publication_title: 'Test Journal',
            abstract: 'A test abstract for a paper.',
            citation_key: 'smith2023',
            tags: [{ tag: 'methods' }, { tag: 'review' }],
            ...overrides.item,
        },
        attachments: overrides.attachments ?? [{
            attachment_id: '1-ATT00001',
            filename: 'paper.pdf',
            content_kind: 'pdf',
            page_count: 25,
            annotations_count: 2,
            status: 'readable',
        }],
        similarity: overrides.similarity ?? 0.95,
    };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('MCP Tool Handlers (via useMcpServer)', () => {
    let endpoint: Endpoint;

    beforeEach(() => {
        vi.clearAllMocks();
        // Re-setup Zotero globals
        zotero.Utilities = { randomString: vi.fn(() => 'test-request-id') };
        zotero.Server = { Endpoints: {} };
        zotero.Items = { getByLibraryAndKeyAsync: vi.fn().mockResolvedValue(null) };
        zotero.Libraries = { get: vi.fn(() => ({ libraryType: 'user' })) };

        endpoint = setupMcpEndpoint();
    });

    // =====================================================================
    // Tool registration
    // =====================================================================

    describe('tool registration', () => {
        it('registers all default tools without create_note', async () => {
            const result = await listTools(endpoint);
            const names = result.tools.map((t: any) => t.name);

            expect(names).toContain('search_by_topic');
            expect(names).toContain('search_by_metadata');
            expect(names).toContain('read_attachment');
            expect(names).toContain('read_note');
            expect(names).not.toContain('create_note');
            expect(names).toContain('get_item_details');
            expect(names).toContain('list_collections');
            expect(names).toContain('list_tags');
            expect(names).toContain('list_items');
            expect(result.tools).toHaveLength(16);
        });

        it('registers every write tool when enabled by preference', async () => {
            mockMcpWriteToolsEnabled.value = true;
            endpoint = setupMcpEndpoint();

            const result = await listTools(endpoint);
            const names = result.tools.map((t: any) => t.name);

            expect(names).toEqual(expect.arrayContaining([
                'create_note',
                'create_highlight_annotations',
                'create_note_annotations',
            ]));
            expect(result.tools).toHaveLength(19);
        });

        it('each tool has name, description, and inputSchema', async () => {
            const result = await listTools(endpoint);

            for (const tool of result.tools) {
                expect(tool.name).toBeTypeOf('string');
                expect(tool.description).toBeTypeOf('string');
                expect(tool.description.length).toBeGreaterThan(20);
                expect(tool.inputSchema).toBeDefined();
                expect(tool.inputSchema.type).toBe('object');
            }
        });

        it('describes read_attachment as supporting PDFs, EPUB pages and snapshots', async () => {
            const result = await listTools(endpoint);
            const readAttachmentTool = result.tools.find((tool: any) => tool.name === 'read_attachment');

            expect(readAttachmentTool?.description).toContain('HTML snapshot');
            expect(readAttachmentTool?.description).toContain('physical or synthetic extraction pages');
            expect(readAttachmentTool?.description).toContain('“p. N” is the printed label');
            expect(readAttachmentTool?.description).toContain('“PDF p. N”, page arguments and <pageN> tags use 1-based physical pages');
            expect(readAttachmentTool?.description).not.toContain('Only PDF attachments');
            expect(readAttachmentTool?.inputSchema.properties.start_page.description).toContain('extraction pages');
            expect(readAttachmentTool?.inputSchema.properties.end_page.description).toContain('extraction pages');
        });

        it('advertises MCP tool annotations', async () => {
            mockMcpWriteToolsEnabled.value = true;
            endpoint = setupMcpEndpoint();

            const result = await listTools(endpoint);
            const readNoteTool = result.tools.find((tool: any) => tool.name === 'read_note');
            const createNoteTool = result.tools.find((tool: any) => tool.name === 'create_note');

            expect(readNoteTool?.annotations).toMatchObject({
                readOnlyHint: true,
                destructiveHint: false,
                idempotentHint: true,
                openWorldHint: false,
            });
            expect(createNoteTool?.annotations).toMatchObject({
                readOnlyHint: false,
                destructiveHint: false,
                idempotentHint: false,
                openWorldHint: false,
            });
        });

        it('does not advertise annotations for list_items item_category', async () => {
            const result = await listTools(endpoint);
            const listItemsTool = result.tools.find((tool: any) => tool.name === 'list_items');

            expect(listItemsTool?.inputSchema.properties.item_category.enum).toEqual([
                'regular',
                'note',
                'attachment',
                'standalone_attachment',
                'table',
                'all',
            ]);
            expect(listItemsTool?.description).not.toContain('annotations');
        });
    });

    // =====================================================================
    // search_by_topic
    // =====================================================================

    describe('search_by_topic', () => {
        it('preserves partial collection diagnostics in the MCP result', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({ items: [], unresolved_collections: ['Missing'] });
            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            expect(JSON.parse(result.content[0].text).unresolved_collections).toEqual(['Missing']);
        });

        it('passes topic_query to handler', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', { topic_query: 'machine learning' });

            expect(mockHandleItemSearchByTopicRequest).toHaveBeenCalledOnce();
            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.topic_query).toBe('machine learning');
            expect(req.event).toBe('item_search_by_topic_request');
        });

        it('passes author_filter to handler', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'NLP',
                author_filter: ['Smith', 'Jones'],
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.author_filter).toEqual(['Smith', 'Jones']);
        });

        it('passes min_year and max_year as year_min and year_max', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'economics',
                min_year: 2020,
                max_year: 2024,
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.year_min).toBe(2020);
            expect(req.year_max).toBe(2024);
        });

        it('passes libraries_filter', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'test',
                libraries_filter: ['My Library'],
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.libraries_filter).toEqual(['My Library']);
        });

        it('passes tags_filter', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'test',
                tags_filter: ['important', 'review'],
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.tags_filter).toEqual(['important', 'review']);
        });

        it('passes collections_filter', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'test',
                collections_filter: ['COLL001'],
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.collections_filter).toEqual(['COLL001']);
        });

        it('defaults limit to 5 and requests limit+1 for pagination', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.limit).toBe(6); // 5 + 1
            expect(req.offset).toBe(0);
        });

        it('respects custom limit and offset', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'test',
                limit: 10,
                offset: 20,
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.limit).toBe(11); // 10 + 1
            expect(req.offset).toBe(20);
        });

        it('caps limit at 25', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'test',
                limit: 100,
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.limit).toBe(26); // min(100, 25) + 1
        });

        it('enforces minimum limit of 1', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'test',
                limit: -5,
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.limit).toBe(2); // max(1, -5) = 1, then +1 = 2
        });

        it('enforces minimum offset of 0', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
            });

            await callTool(endpoint, 'search_by_topic', {
                topic_query: 'test',
                offset: -10,
            });

            const req = mockHandleItemSearchByTopicRequest.mock.calls[0][0];
            expect(req.offset).toBe(0);
        });

        it('returns formatted results with similarity', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ similarity: 0.876 })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results).toHaveLength(1);
            expect(data.results[0].item_id).toBe('1-ABC12345');
            expect(data.results[0].title).toBe('Test Paper');
            expect(data.results[0].authors).toBe('Smith');
            expect(data.results[0].year).toBe(2023);
            expect(data.results[0].publication).toBe('Test Journal');
            expect(data.results[0].similarity).toBe(0.88); // rounded to 2 decimals
            expect(data.results[0].citation_key).toBe('smith2023');
            expect(data.results[0].zotero_uri).toContain('ABC12345');
        });

        it('includes attachment info in results', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem()],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);
            const att = data.results[0].attachments[0];

            expect(att.attachment_id).toBe('1-ATT00001');
            expect(att.filename).toBe('paper.pdf');
            expect(att.page_count).toBe(25);
            expect(att.annotations_count).toBe(2);
            expect(att.status).toBe('available');
        });

        it('accepts legacy nested attachment info in results', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    attachments: [{
                        attachment: {
                            library_id: 1,
                            zotero_key: 'ATT00001',
                            filename: 'paper.pdf',
                            annotations_count: 2,
                        },
                        file_status: {
                            status: 'available',
                            page_count: 25,
                        },
                    }],
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);
            const att = data.results[0].attachments[0];

            expect(att.attachment_id).toBe('1-ATT00001');
            expect(att.filename).toBe('paper.pdf');
            expect(att.page_count).toBe(25);
            expect(att.status).toBe('available');
        });

        it('explains a scan from its OCR reason, at either nesting', async () => {
            (globalThis as any).Zotero.Beaver = { ...(globalThis as any).Zotero.Beaver, ocrMaxPages: 50 };
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    attachments: [
                        {
                            attachment_id: '1-SCAN0001', status: 'unreadable', status_code: 'pdf_needs_ocr',
                            ocr_reason: 'off', page_count: 4,
                        },
                        {
                            attachment: { library_id: 1, zotero_key: 'SCAN0002' },
                            file_status: { status: 'unreadable', status_code: 'pdf_needs_ocr', ocr_reason: 'too_many_pages', page_count: 80 },
                        },
                    ],
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const [off, long] = JSON.parse(result.content[0].text).results[0].attachments;

            expect(off.status_reason).toBe('This PDF is a scan without a text layer. Reading scanned PDFs with OCR is turned off; it can be turned on in Beaver Settings → Libraries & Files.');
            expect(long.status_reason).toBe('This PDF is a scan without a text layer, and OCR is not available for it: it has 80 pages, more than the 50 pages OCR accepts. To let Beaver read its full text, the user can add a text layer to the PDF with an OCR app.');
        });

        it('includes tags in results', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem()],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].tags).toEqual(['methods', 'review']);
        });

        it('truncates abstract to 300 chars', async () => {
            const longAbstract = 'A'.repeat(400);
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ item: { abstract: longAbstract } })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].abstract).toHaveLength(303); // 300 + '...'
            expect(data.results[0].abstract).toMatch(/\.\.\.$/);
        });

        it('does not truncate short abstracts', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ item: { abstract: 'Short abstract' } })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].abstract).toBe('Short abstract');
        });

        it('sets has_more=true when more results exist', async () => {
            const items = Array.from({ length: 6 }, (_, i) =>
                makeSearchResultItem({ item: { zotero_key: `KEY${i}` } }),
            );
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items,
            });

            const result = await callTool(endpoint, 'search_by_topic', {
                topic_query: 'test',
                limit: 5,
            });
            const data = JSON.parse(result.content[0].text);

            expect(data.has_more).toBe(true);
            expect(data.next_offset).toBe(5);
            expect(data.results).toHaveLength(5);
        });

        it('sets has_more=false when no more results', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem()],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.has_more).toBe(false);
            expect(data.next_offset).toBeNull();
        });

        it('returns error when search fails', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [],
                error: 'Embedding service unavailable',
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Search failed');
            expect(result.content[0].text).toContain('Embedding service unavailable');
        });

        it('omits attachments key when no attachments', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ attachments: [] })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].attachments).toBeUndefined();
        });

        it('omits tags key when no tags', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ item: { tags: [] } })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].tags).toBeUndefined();
        });

        it('omits citation_key when not present', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ item: { citation_key: undefined } })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].citation_key).toBeUndefined();
        });

        it('shows Untitled for null title', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ item: { title: null } })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].title).toBe('Untitled');
        });
    });

    // =====================================================================
    // search_by_metadata
    // =====================================================================

    describe('search_by_metadata', () => {
        it('preserves partial collection diagnostics in the MCP result', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({ items: [], unresolved_collections: ['Missing'] });
            const result = await callTool(endpoint, 'search_by_metadata', { title_query: 'test' });
            expect(JSON.parse(result.content[0].text).unresolved_collections).toEqual(['Missing']);
        });

        it('passes author_query to handler', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', { author_query: 'Smith' });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.author_query).toBe('Smith');
        });

        it('passes title_query to handler', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', { title_query: 'colonial origins' });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.title_query).toBe('colonial origins');
        });

        it('passes publication_query to handler', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', { publication_query: 'American Economic Review' });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.publication_query).toBe('American Economic Review');
        });

        it('returns error when no search fields provided', async () => {
            const result = await callTool(endpoint, 'search_by_metadata', {});

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('At least one search field');
        });

        it('passes combined search fields', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', {
                author_query: 'Smith',
                title_query: 'origins',
                publication_query: 'AER',
            });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.author_query).toBe('Smith');
            expect(req.title_query).toBe('origins');
            expect(req.publication_query).toBe('AER');
        });

        it('passes min_year and max_year', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', {
                author_query: 'Smith',
                min_year: 2010,
                max_year: 2020,
            });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.year_min).toBe(2010);
            expect(req.year_max).toBe(2020);
        });

        it('passes libraries_filter', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', {
                author_query: 'Smith',
                libraries_filter: ['lib1'],
            });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.libraries_filter).toEqual(['lib1']);
        });

        it('passes tags_filter', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', {
                title_query: 'test',
                tags_filter: ['important'],
            });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.tags_filter).toEqual(['important']);
        });

        it('passes collections_filter', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', {
                author_query: 'Jones',
                collections_filter: ['COL1'],
            });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.collections_filter).toEqual(['COL1']);
        });

        it('defaults limit to 5 and offset to 0', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', { author_query: 'Smith' });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.limit).toBe(6); // 5 + 1
            expect(req.offset).toBe(0);
        });

        it('caps limit at 25', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
            });

            await callTool(endpoint, 'search_by_metadata', {
                author_query: 'Smith',
                limit: 50,
            });

            const req = mockHandleItemSearchByMetadataRequest.mock.calls[0][0];
            expect(req.limit).toBe(26); // 25 + 1
        });

        it('returns results without similarity scores', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [makeSearchResultItem({ similarity: 0.9 })],
            });

            const result = await callTool(endpoint, 'search_by_metadata', { author_query: 'Smith' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].similarity).toBeUndefined();
        });

        it('returns error on backend failure', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [],
                error: 'DB connection failed',
            });

            const result = await callTool(endpoint, 'search_by_metadata', { author_query: 'Smith' });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Search failed');
        });

        it('resumes at the extra metadata result when a skipped row leaves a gap', async () => {
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items: [makeSearchResultItem(), makeSearchResultItem()],
                incomplete: true,
                item_offsets: [4, 6],
            });
            const result = await callTool(endpoint, 'search_by_metadata', {
                author_query: 'Smith', limit: 1, offset: 4,
            });
            expect(JSON.parse(result.content[0].text)).toMatchObject({
                has_more: true, next_offset: 6, incomplete: true,
            });
        });

        it('handles has_more pagination correctly', async () => {
            const items = Array.from({ length: 4 }, () => makeSearchResultItem());
            mockHandleItemSearchByMetadataRequest.mockResolvedValue({
                type: 'item_search_by_metadata',
                items,
            });

            const result = await callTool(endpoint, 'search_by_metadata', {
                author_query: 'Smith',
                limit: 3,
            });
            const data = JSON.parse(result.content[0].text);

            expect(data.has_more).toBe(true);
            expect(data.next_offset).toBe(3);
            expect(data.results).toHaveLength(3);
        });
    });

    // =====================================================================
    // read_attachment
    // =====================================================================

    describe('read_attachment', () => {
        const mockDocumentResponse = (
            pages: Array<{ index: number; markdown: string }>,
            pageCount: number | null,
            error?: string,
        ) => ({
            type: 'zotero_document',
            result: error ? null : {
                mode: 'markdown',
                document: {
                    pageCount,
                    pages,
                },
            },
            error,
        });

        it('keeps physical page tags and shows only derived PDF labels', async () => {
            const getMetadata = vi.fn().mockResolvedValue({
                pageCount: 3, pageLabels: { 0: 'i' }, derivedPageLabels: { 1: '2', 2: '105' },
            });
            zotero.Beaver.documentCache = { getMetadata };
            zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({
                isAttachment: () => true, attachmentContentType: 'application/pdf',
                getFilePathAsync: async () => '/mock/paper.pdf',
            });
            mockHandleZoteroDocumentRequest.mockResolvedValue({ resolved_attachment: {
                library_id: 1, zotero_key: 'ATTACH01',
            }, result: {
                content_kind: 'pdf', mode: 'markdown', document: {
                    pageCount: 3, pageLabels: { 0: 'i', 1: 'ii' },
                    pages: [0, 1, 2].map(index => ({ index, label: 'declared', markdown: 'Text' })),
                },
            } });
            const response = await callTool(endpoint, 'read_attachment', { attachment_id: '1-ABC12345' });
            const text = response.content[0].text;
            expect(text).toContain('<page1>\nPDF p. 1\nText');
            expect(text).toContain('<page2>\np. 2\nText');
            expect(text).toContain('<page3>\np. 105\nText');
            expect(text).not.toContain('declared');
            expect(getMetadata).toHaveBeenCalledWith({ libraryId: 1, zoteroKey: 'ATTACH01' }, '/mock/paper.pdf', { keepOtherSource: true });
            expect(mockHandleZoteroDocumentRequest).toHaveBeenCalledOnce();
            getMetadata.mockResolvedValue(null);
            const miss = await callTool(endpoint, 'read_attachment', { attachment_id: '1-ABC12345' });
            expect(miss.content[0].text).toContain('<page2>\nPDF p. 2\nText');
            expect(miss.content[0].text).not.toContain('Printed');
            expect(mockHandleZoteroDocumentRequest).toHaveBeenCalledTimes(2);
        });

        it('parses attachment_id correctly', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([{ index: 0, markdown: 'Hello' }], 10));

            await callTool(endpoint, 'read_attachment', { attachment_id: '1-ABC12345' });

            const req = mockHandleZoteroDocumentRequest.mock.calls[0][0];
            expect(req.attachment).toEqual({ library_id: 1, zotero_key: 'ABC12345' });
            expect(req.event).toBe('zotero_document_request');
            expect(req.mode).toBe('markdown');
        });

        it('returns error for invalid attachment_id format (no dash)', async () => {
            const result = await callTool(endpoint, 'read_attachment', { attachment_id: 'invalid' });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Invalid attachment_id format');
        });

        it('returns error for empty key after dash', async () => {
            const result = await callTool(endpoint, 'read_attachment', { attachment_id: '1-' });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Invalid attachment_id format');
        });

        it('returns error for non-numeric library_id', async () => {
            const result = await callTool(endpoint, 'read_attachment', { attachment_id: 'abc-KEY' });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Invalid attachment_id format');
        });

        it('defaults to page 1 with 30-page range', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([{ index: 0, markdown: 'page 1' }], 5));

            await callTool(endpoint, 'read_attachment', { attachment_id: '1-KEY' });

            const text = (await callTool(endpoint, 'read_attachment', { attachment_id: '1-KEY' })).content[0].text;
            expect(text).toContain('Showing pages 1-1');
        });

        it('respects start_page argument', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([{ index: 4, markdown: 'page 5' }], 50));

            const result = await callTool(endpoint, 'read_attachment', {
                attachment_id: '1-KEY',
                start_page: 5,
            });

            expect(result.content[0].text).toContain('Showing pages 5-5');
        });

        it('respects end_page argument', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([
                { index: 0, markdown: 'p1' },
                { index: 5, markdown: 'p6' },
            ], 10));

            const result = await callTool(endpoint, 'read_attachment', {
                attachment_id: '1-KEY',
                start_page: 1,
                end_page: 5,
            });

            expect(result.content[0].text).toContain('<page1>');
            expect(result.content[0].text).not.toContain('<page6>');
        });

        it('caps page range to 30 pages max', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([
                { index: 38, markdown: 'page 39' },
                { index: 39, markdown: 'page 40' },
            ], 100));

            const result = await callTool(endpoint, 'read_attachment', {
                attachment_id: '1-KEY',
                start_page: 10,
                end_page: 100,
            });

            expect(result.content[0].text).toContain('<page39>');
            expect(result.content[0].text).not.toContain('<page40>');
        });

        it('returns formatted page text with XML tags', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([
                { index: 0, markdown: 'Introduction text' },
                { index: 1, markdown: 'Methods section' },
            ], 20));

            const result = await callTool(endpoint, 'read_attachment', { attachment_id: '1-KEY' });
            const text = result.content[0].text;

            expect(text).toContain('Attachment: 1-KEY');
            expect(text).toContain('Total pages: 20');
            expect(text).toContain('Showing pages 1-2');
            expect(text).toContain('<page1>');
            expect(text).toContain('Introduction text');
            expect(text).toContain('</page1>');
            expect(text).toContain('<page2>');
            expect(text).toContain('Methods section');
            expect(text).toContain('</page2>');
        });

        it('explains a scan read from its OCR reason', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue({
                ...mockDocumentResponse([], 4, 'The PDF file for 1-KEY is a scan without a text layer'),
                error_code: 'no_text_layer',
                ocr_reason: 'failed',
            });

            const result = await callTool(endpoint, 'read_attachment', { attachment_id: '1-KEY' });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain(
                'Cannot read "1-KEY". This PDF is a scan without a text layer, and OCR could not provide its text. To let Beaver read its full text, the user can add a text layer to the PDF with an OCR app.',
            );
        });

        it('returns error on backend failure', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([], null, 'File not found'));

            const result = await callTool(endpoint, 'read_attachment', { attachment_id: '1-KEY' });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('File not found');
        });

        it('renders EPUB sections as page-addressable markdown', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue({
                type: 'zotero_document',
                request_id: 'req-epub',
                content_kind: 'epub',
                result: {
                    content_kind: 'epub',
                    schemaVersion: '1',
                    sectionCount: 3,
                    sections: [
                        {
                            index: 0,
                            rawHref: 'EPUB/intro.xhtml',
                            items: [
                                { id: 'h1', kind: 'section_header', sectionIndex: 0, order: 0, level: 1, text: 'Intro' },
                                { id: 'p1', kind: 'text', sectionIndex: 0, order: 1, text: 'Opening text.' },
                            ],
                        },
                        {
                            index: 1,
                            rawHref: 'EPUB/chapter.xhtml',
                            items: [
                                { id: 'li1', kind: 'list_item', sectionIndex: 1, order: 0, text: 'First point' },
                            ],
                        },
                        {
                            index: 2,
                            rawHref: 'EPUB/end.xhtml',
                            items: [
                                { id: 'p2', kind: 'text', sectionIndex: 2, order: 0, sentences: [{ id: 's1', text: 'Final sentence.' }] },
                            ],
                        },
                    ],
                    citationIndex: {},
                    diagnostics: {
                        extractedTextChars: 41,
                        sourceTextChars: 41,
                        textCoverage: 1,
                    },
                },
            } as any);

            const result = await callTool(endpoint, 'read_attachment', {
                attachment_id: '1-KEY',
                start_page: 1,
                end_page: 2,
            });

            expect(result.isError).toBeFalsy();
            const text = result.content[0].text;
            expect(text).toContain('Total pages: 3');
            expect(text).toContain('Showing pages 1-2');
            expect(text).toContain('<page1>');
            expect(text).toContain('# Intro');
            expect(text).toContain('Opening text.');
            expect(text).toContain('<page2>');
            expect(text).toContain('- First point');
            expect(text).not.toContain('<page3>');
            expect(text).not.toContain('Final sentence.');
        });

        it('emits contiguous pages when a spanning item skips an interior page', async () => {
            // A single item longer than the synthetic page interval is stamped
            // with the page of its first text node, so the page(s) it spans get
            // no item. The next item resumes a couple of pages later. The read
            // must still emit every page from 1 to pageCount contiguously, with
            // the spanned interior page present but empty.
            mockHandleZoteroDocumentRequest.mockResolvedValue({
                type: 'zotero_document',
                request_id: 'req-snapshot',
                content_kind: 'snapshot',
                result: {
                    content_kind: 'snapshot',
                    schemaVersion: '1',
                    sectionCount: 1,
                    pageCount: 3,
                    sections: [
                        {
                            index: 0,
                            rawHref: 'snapshot.html',
                            items: [
                                { id: 'p1', kind: 'text', sectionIndex: 0, order: 0, text: 'Long spanning block.', pageNumber: 1 },
                                { id: 'p2', kind: 'text', sectionIndex: 0, order: 1, text: 'Resumes later.', pageNumber: 3 },
                            ],
                        },
                    ],
                    citationIndex: {},
                    diagnostics: {
                        extractedTextChars: 34,
                        sourceTextChars: 34,
                        textCoverage: 1,
                    },
                },
            } as any);

            const result = await callTool(endpoint, 'read_attachment', {
                attachment_id: '1-KEY',
                start_page: 1,
                end_page: 3,
            });

            expect(result.isError).toBeFalsy();
            const text = result.content[0].text;
            expect(text).toContain('Total pages: 3');
            expect(text).toContain('Showing pages 1-3');
            // Every page in the advertised range is present and ordered.
            expect(text).toContain('<page1>');
            expect(text).toContain('Long spanning block.');
            expect(text).toContain('<page2>');
            expect(text).toContain('<page3>');
            expect(text).toContain('Resumes later.');
            expect(text.indexOf('<page1>')).toBeLessThan(text.indexOf('<page2>'));
            expect(text.indexOf('<page2>')).toBeLessThan(text.indexOf('<page3>'));
        });

        it('returns an addressable empty page for a spanned interior page', async () => {
            // Reading a page that a long item spans over (but is not stamped to)
            // must succeed rather than fail "out of range" for a page the header
            // advertises.
            mockHandleZoteroDocumentRequest.mockResolvedValue({
                type: 'zotero_document',
                request_id: 'req-snapshot',
                content_kind: 'snapshot',
                result: {
                    content_kind: 'snapshot',
                    schemaVersion: '1',
                    sectionCount: 1,
                    pageCount: 3,
                    sections: [
                        {
                            index: 0,
                            rawHref: 'snapshot.html',
                            items: [
                                { id: 'p1', kind: 'text', sectionIndex: 0, order: 0, text: 'Long spanning block.', pageNumber: 1 },
                                { id: 'p2', kind: 'text', sectionIndex: 0, order: 1, text: 'Resumes later.', pageNumber: 3 },
                            ],
                        },
                    ],
                    citationIndex: {},
                    diagnostics: { extractedTextChars: 34, sourceTextChars: 34, textCoverage: 1 },
                },
            } as any);

            const result = await callTool(endpoint, 'read_attachment', {
                attachment_id: '1-KEY',
                start_page: 2,
                end_page: 2,
            });

            expect(result.isError).toBeFalsy();
            const text = result.content[0].text;
            expect(text).toContain('Showing pages 2-2');
            expect(text).toContain('<page2>');
            expect(text).not.toContain('Long spanning block.');
            expect(text).not.toContain('Resumes later.');
        });

        it('handles unknown total_pages', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([{ index: 0, markdown: 'text' }], null));

            const result = await callTool(endpoint, 'read_attachment', { attachment_id: '1-KEY' });
            const text = result.content[0].text;

            expect(text).toContain('Total pages: unknown');
        });

        it('handles library_id with multiple digits', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([{ index: 0, markdown: 'text' }], 1));

            await callTool(endpoint, 'read_attachment', { attachment_id: '12345-LONGKEY' });

            const req = mockHandleZoteroDocumentRequest.mock.calls[0][0];
            expect(req.attachment).toEqual({ library_id: 12345, zotero_key: 'LONGKEY' });
        });

        it('rejects start_page beyond the document page count', async () => {
            mockHandleZoteroDocumentRequest.mockResolvedValue(mockDocumentResponse([{ index: 0, markdown: 'text' }], 10));

            const result = await callTool(endpoint, 'read_attachment', {
                attachment_id: '1-KEY',
                start_page: 100,
            });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('out of range');
        });

        it('rejects an end_page before start_page', async () => {
            const result = await callTool(endpoint, 'read_attachment', {
                attachment_id: '1-KEY',
                start_page: 10,
                end_page: 5,
            });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('end_page must be greater than or equal to start_page');
            expect(mockHandleZoteroDocumentRequest).not.toHaveBeenCalled();
        });
    });

    // =====================================================================
    // read_note
    // =====================================================================

    describe('read_note', () => {
        it('passes note_id and pagination arguments to handler', async () => {
            mockHandleReadNoteRequest.mockResolvedValue({
                success: true,
                note_id: '1-NOTEKEY1',
                content: '<p>Note text</p>',
            });

            await callTool(endpoint, 'read_note', {
                note_id: '1-NOTEKEY1',
                offset: 5,
                limit: 10,
            });

            const req = mockHandleReadNoteRequest.mock.calls[0][0];
            expect(req.event).toBe('read_note_request');
            expect(req.note_id).toBe('1-NOTEKEY1');
            expect(req.offset).toBe(5);
            expect(req.limit).toBe(10);
        });

        it('returns error when note_id is missing', async () => {
            const result = await callTool(endpoint, 'read_note', {});

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('note_id is required');
            expect(mockHandleReadNoteRequest).not.toHaveBeenCalled();
        });

        it('formats read note response with cited items', async () => {
            mockHandleReadNoteRequest.mockResolvedValue({
                success: true,
                note_id: '1-NOTEKEY1',
                title: 'Synthesis note',
                parent_item_id: '1-PARENT1',
                parent_title: 'Parent Paper',
                total_lines: 20,
                lines_returned: 5,
                has_more: true,
                next_offset: 6,
                content: '<p>Note text</p>',
                cited_items: [{
                    library_id: 1,
                    zotero_key: 'ITEMKEY1',
                    item_type: 'journalArticle',
                    title: 'Cited Paper',
                }],
            });

            const result = await callTool(endpoint, 'read_note', { note_id: '1-NOTEKEY1' });
            const data = JSON.parse(result.content[0].text);

            expect(data).toMatchObject({
                note_id: '1-NOTEKEY1',
                title: 'Synthesis note',
                parent_item_id: '1-PARENT1',
                parent_title: 'Parent Paper',
                total_lines: 20,
                lines_returned: 5,
                has_more: true,
                next_offset: 6,
                content: '<p>Note text</p>',
            });
            expect(data.cited_items).toEqual([{
                item_id: '1-ITEMKEY1',
                item_type: 'journalArticle',
                title: 'Cited Paper',
            }]);
        });

        it('returns error on backend failure', async () => {
            mockHandleReadNoteRequest.mockResolvedValue({
                success: false,
                error: 'Note not found',
            });

            const result = await callTool(endpoint, 'read_note', { note_id: '1-MISSING' });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Note not found');
        });
    });

    // =====================================================================
    // create_note
    // =====================================================================

    describe('create_note', () => {
        beforeEach(() => {
            mockMcpWriteToolsEnabled.value = true;
            endpoint = setupMcpEndpoint();
        });

        it('validates and executes create_note action', async () => {
            mockValidateCreateNoteAction.mockResolvedValue({
                valid: true,
                normalized_action_data: {
                    library: '1',
                    collection: 'COL1',
                },
            });
            mockExecuteCreateNoteAction.mockResolvedValue({
                success: true,
                result_data: {
                    library_id: 1,
                    zotero_key: 'NOTEKEY1',
                    collection_key: 'COL1',
                    note_content: '<h1>Summary</h1>',
                    cited_items_data: {
                        invalid_keys: [],
                        errors: [],
                    },
                },
            });

            const result = await callTool(endpoint, 'create_note', {
                title: ' Summary ',
                content: 'Body with <citation id="1-ITEMKEY1"/>',
                library: 'My Library',
                collection: 'COL1',
            });
            const data = JSON.parse(result.content[0].text);

            const validateReq = mockValidateCreateNoteAction.mock.calls[0][0];
            expect(validateReq.event).toBe('agent_action_validate');
            expect(validateReq.action_type).toBe('create_note');
            expect(validateReq.action_data).toEqual({
                title: 'Summary',
                content: 'Body with <citation id="1-ITEMKEY1"/>',
                parent_item_id: undefined,
                library: 'My Library',
                collection: 'COL1',
            });

            const executeReq = mockExecuteCreateNoteAction.mock.calls[0][0];
            expect(executeReq.event).toBe('agent_action_execute');
            expect(executeReq.action_data).toMatchObject({
                title: 'Summary',
                library: '1',
                collection: 'COL1',
            });
            expect(executeReq.timeout_seconds).toBe(120);
            expect(executeReq.operation.fullAccess).toBe(false);
            expect(data).toMatchObject({
                note_id: '1-NOTEKEY1',
                collection_key: 'COL1',
                note_content: '<h1>Summary</h1>',
                citation_issues: {
                    invalid_keys: [],
                    errors: [],
                },
            });
        });

        it('omits excluded lookup records from a saved note with citation examples in code', async () => {
            mockValidateCreateNoteAction.mockResolvedValueOnce({ valid: true });
            const missing = { error_code: 'not_found', error: 'Missing reference' };
            mockExecuteCreateNoteAction.mockResolvedValueOnce({
                success: true,
                result_data: {
                    library_id: 1, zotero_key: 'NOTEKEY1',
                    cited_items_data: { errors: [
                        { error_code: 'library_excluded', error: 'The library "private" is excluded from Beaver.', reference: { library_id: 2 } },
                        missing,
                    ] },
                },
            });
            const result = await callTool(endpoint, 'create_note', {
                title: 'Example', content: '`<citation id="2-ABCD1234"/>`',
            });
            expect(JSON.parse(result.content[0].text).citation_issues.errors).toEqual([missing]);
        });

        it('omits collection when creating a child note', async () => {
            mockValidateCreateNoteAction.mockResolvedValue({ valid: true });
            mockExecuteCreateNoteAction.mockResolvedValue({
                success: true,
                result_data: {
                    library_id: 1,
                    zotero_key: 'NOTEKEY1',
                    parent_key: 'PARENT1',
                },
            });

            const result = await callTool(endpoint, 'create_note', {
                title: 'Child note',
                content: 'Body',
                parent_id: '1-PARENT1',
                collection: 'COL1',
            });
            const data = JSON.parse(result.content[0].text);

            expect(mockValidateCreateNoteAction.mock.calls[0][0].action_data.collection).toBeUndefined();
            expect(data.parent_item_id).toBe('1-PARENT1');
        });

        it('returns error when validation fails', async () => {
            mockValidateCreateNoteAction.mockResolvedValue({
                valid: false,
                error: 'Invalid citation',
            });

            const result = await callTool(endpoint, 'create_note', {
                title: 'Bad note',
                content: '<citation id="bad"/>',
            });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Invalid citation');
            expect(mockExecuteCreateNoteAction).not.toHaveBeenCalled();
        });

        it('returns error for blank title or content', async () => {
            const missingTitle = await callTool(endpoint, 'create_note', {
                title: '   ',
                content: 'Body',
            });
            const missingContent = await callTool(endpoint, 'create_note', {
                title: 'Title',
                content: '   ',
            });

            expect(missingTitle.isError).toBe(true);
            expect(missingTitle.content[0].text).toContain('title is required');
            expect(missingContent.isError).toBe(true);
            expect(missingContent.content[0].text).toContain('content is required');
            expect(mockValidateCreateNoteAction).not.toHaveBeenCalled();
        });
    });

    // =====================================================================
    // get_item_details
    // =====================================================================

    describe('get_item_details', () => {
        it('passes item_ids to handler', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [],
                not_found: [],
            });

            await callTool(endpoint, 'get_item_details', {
                item_ids: ['1-KEY1', '1-KEY2'],
            });

            const req = mockHandleGetMetadataRequest.mock.calls[0][0];
            expect(req.item_ids).toEqual(['1-KEY1', '1-KEY2']);
        });

        it('gives a directly requested Beaver table a reason MCP clients can act on', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [{
                    item_id: '1-TABLE1',
                    itemType: 'attachment',
                    status: 'unreadable',
                    status_reason: 'This is a Beaver table, not a document. Read it with read_table.',
                    is_table: true,
                }],
                not_found: [],
            });

            const result = await callTool(endpoint, 'get_item_details', { item_ids: ['1-TABLE1'] });
            const data = JSON.parse(result.content[0].text);

            expect(data.items[0]).toMatchObject({
                is_table: true,
                item_type: 'table',
            });
        });

        it('defaults include_attachments to false', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [],
                not_found: [],
            });

            await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY'] });

            const req = mockHandleGetMetadataRequest.mock.calls[0][0];
            expect(req.include_attachments).toBe(false);
        });

        it('passes include_attachments=true', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [],
                not_found: [],
            });

            await callTool(endpoint, 'get_item_details', {
                item_ids: ['1-KEY'],
                include_attachments: true,
            });

            const req = mockHandleGetMetadataRequest.mock.calls[0][0];
            expect(req.include_attachments).toBe(true);
        });

        it('defaults include_notes to false', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [],
                not_found: [],
            });

            await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY'] });

            const req = mockHandleGetMetadataRequest.mock.calls[0][0];
            expect(req.include_notes).toBe(false);
        });

        it('passes include_notes=true', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [],
                not_found: [],
            });

            await callTool(endpoint, 'get_item_details', {
                item_ids: ['1-KEY'],
                include_notes: true,
            });

            const req = mockHandleGetMetadataRequest.mock.calls[0][0];
            expect(req.include_notes).toBe(true);
        });

        it('returns error for empty item_ids', async () => {
            const result = await callTool(endpoint, 'get_item_details', { item_ids: [] });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('non-empty array');
        });

        it('returns error for missing item_ids', async () => {
            const result = await callTool(endpoint, 'get_item_details', {});

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('item_ids');
        });

        it('returns error for too many items (>25)', async () => {
            const ids = Array.from({ length: 26 }, (_, i) => `1-KEY${i}`);
            const result = await callTool(endpoint, 'get_item_details', { item_ids: ids });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Too many items');
            expect(result.content[0].text).toContain('26');
        });

        it('enriches items with zotero_uri', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [{ item_id: '1-KEY1' }],
                not_found: [],
            });

            const result = await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY1'] });
            const data = JSON.parse(result.content[0].text);

            expect(data.items[0].zotero_uri).toContain('KEY1');
        });

        it('removes internal fields from response', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [{
                    item_id: '1-KEY1',
                    item_metadata_hash: 'abc123',
                    zotero_version: 42,
                    zotero_synced: true,
                    item_json: '{}',
                }],
                not_found: [],
            });

            const result = await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY1'] });
            const data = JSON.parse(result.content[0].text);

            expect(data.items[0].item_metadata_hash).toBeUndefined();
            expect(data.items[0].zotero_version).toBeUndefined();
            expect(data.items[0].zotero_synced).toBeUndefined();
            expect(data.items[0].item_json).toBeUndefined();
        });

        it('transforms attachment format with available status', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [{
                    item_id: '1-KEY1',
                    attachments: [{
                        attachment_id: '1-ATT1',
                        filename: 'paper.pdf',
                        contentType: 'application/pdf',
                        path: '/some/path/paper.pdf',
                        annotations_count: 4,
                    }],
                }],
                not_found: [],
            });

            const result = await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY1'] });
            const data = JSON.parse(result.content[0].text);
            const att = data.items[0].attachments[0];

            expect(att.attachment_id).toBe('1-ATT1');
            expect(att.filename).toBe('paper.pdf');
            expect(att.content_type).toBe('application/pdf');
            expect(att.status).toBe('available');
            expect(att.page_count).toBeUndefined();
            expect(att.annotations_count).toBe(4);
        });

        it('maps readable attachment status to available without requiring path', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [{
                    item_id: '1-KEY1',
                    attachments: [{
                        attachment_id: '1-ATT1',
                        filename: 'paper.pdf',
                        content_kind: 'pdf',
                        status: 'readable',
                        page_count: 12,
                    }],
                }],
                not_found: [],
            });

            const result = await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY1'] });
            const data = JSON.parse(result.content[0].text);
            const att = data.items[0].attachments[0];

            expect(att.attachment_id).toBe('1-ATT1');
            expect(att.status).toBe('available');
            expect(att.page_count).toBe(12);
        });

        it('marks attachment as unavailable when path is missing', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [{
                    item_id: '1-KEY1',
                    attachments: [{
                        attachment_id: '1-ATT1',
                        filename: 'paper.pdf',
                        contentType: 'application/pdf',
                        path: null,
                        file_status: { status: 'unreadable', status_reason: 'File missing' },
                    }],
                }],
                not_found: [],
            });

            const result = await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY1'] });
            const data = JSON.parse(result.content[0].text);

            expect(data.items[0].attachments[0]).toMatchObject({ status: 'unavailable', status_reason: 'File missing' });
        });

        it('transforms child notes when requested', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [{
                    item_id: '1-KEY1',
                    notes: [{
                        item_id: '1-NOTE1',
                        title: '',
                        parent_item_id: '1-KEY1',
                        parent_title: 'Parent Paper',
                        date_modified: '2026-06-05T10:00:00Z',
                    }],
                }],
                not_found: [],
            });

            const result = await callTool(endpoint, 'get_item_details', {
                item_ids: ['1-KEY1'],
                include_notes: true,
            });
            const data = JSON.parse(result.content[0].text);

            expect(data.items[0].notes).toEqual([{
                item_id: '1-NOTE1',
                parent_item_id: '1-KEY1',
                parent_title: 'Parent Paper',
                date_modified: '2026-06-05T10:00:00Z',
            }]);
        });

        it('includes not_found in response', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [],
                not_found: ['1-MISSING'],
            });

            const result = await callTool(endpoint, 'get_item_details', { item_ids: ['1-MISSING'] });
            const data = JSON.parse(result.content[0].text);

            expect(data.not_found).toEqual(['1-MISSING']);
        });

        it('returns error on backend failure', async () => {
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [],
                not_found: [],
                error: 'DB error',
            });

            const result = await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY'] });

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Failed to get item details');
        });

        it('attempts to add citation key via Zotero lookup', async () => {
            const mockItem = { id: 1, key: 'KEY1', libraryID: 1 };
            zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue(mockItem);

            // getCitationKeyFromItem is already mocked to return null by default
            mockHandleGetMetadataRequest.mockResolvedValue({
                type: 'get_metadata',
                items: [{ item_id: '1-KEY1' }],
                not_found: [],
            });

            await callTool(endpoint, 'get_item_details', { item_ids: ['1-KEY1'] });

            expect(zotero.Items.getByLibraryAndKeyAsync).toHaveBeenCalledWith(1, 'KEY1');
        });
    });

    // =====================================================================
    // list_collections
    // =====================================================================

    describe('list_collections', () => {
        it('defaults limit to 50 and offset to 0', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_collections', {});

            const req = mockHandleListCollectionsRequest.mock.calls[0][0];
            expect(req.limit).toBe(50);
            expect(req.offset).toBe(0);
        });

        it('caps limit at 100', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_collections', { limit: 200 });

            const req = mockHandleListCollectionsRequest.mock.calls[0][0];
            expect(req.limit).toBe(100);
        });

        it('passes numeric strings to the shared library resolver', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_collections', { library: '42' });

            const req = mockHandleListCollectionsRequest.mock.calls[0][0];
            expect(req.library_id).toBe('42');
        });

        it('passes library as string when not numeric', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_collections', { library: 'My Library' });

            const req = mockHandleListCollectionsRequest.mock.calls[0][0];
            expect(req.library_id).toBe('My Library');
        });

        it('passes null library_id when not specified', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_collections', {});

            const req = mockHandleListCollectionsRequest.mock.calls[0][0];
            expect(req.library_id).toBeNull();
        });

        it('passes parent_collection', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_collections', { parent_collection: 'PARENT01' });

            const req = mockHandleListCollectionsRequest.mock.calls[0][0];
            expect(req.parent_collection_key).toBe('PARENT01');
        });

        it('defaults include_item_counts to true', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_collections', {});

            const req = mockHandleListCollectionsRequest.mock.calls[0][0];
            expect(req.include_item_counts).toBe(true);
        });

        it('passes include_item_counts=false', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_collections', { include_item_counts: false });

            const req = mockHandleListCollectionsRequest.mock.calls[0][0];
            expect(req.include_item_counts).toBe(false);
        });

        it('returns formatted collections', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [{
                    collection_key: 'COL1',
                    name: 'Machine Learning',
                    item_count: 42,
                    subcollection_count: 3,
                }],
                total_count: 1,
            });

            const result = await callTool(endpoint, 'list_collections', {});
            const data = JSON.parse(result.content[0].text);

            expect(data.total_count).toBe(1);
            expect(data.collections[0]).toEqual({
                collection_key: 'COL1',
                name: 'Machine Learning',
                // Null rather than absent: a recursive listing is flat, so the
                // caller reads parent_key on every row to rebuild the tree.
                parent_key: null,
                item_count: 42,
                subcollection_count: 3,
            });
        });

        it('sets has_more=true when more collections exist', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: Array.from({ length: 50 }, (_, i) => ({
                    collection_key: `COL${i}`,
                    name: `Collection ${i}`,
                    item_count: 0,
                    subcollection_count: 0,
                })),
                total_count: 100,
            });

            const result = await callTool(endpoint, 'list_collections', {});
            const data = JSON.parse(result.content[0].text);

            expect(data.has_more).toBe(true);
            expect(data.next_offset).toBe(50);
        });

        it('sets has_more=false when all collections returned', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [{ collection_key: 'COL1', name: 'Only One', item_count: 5, subcollection_count: 0 }],
                total_count: 1,
            });

            const result = await callTool(endpoint, 'list_collections', {});
            const data = JSON.parse(result.content[0].text);

            expect(data.has_more).toBe(false);
            expect(data.next_offset).toBeNull();
        });

        it('returns error on backend failure', async () => {
            mockHandleListCollectionsRequest.mockResolvedValue({
                type: 'list_collections',
                collections: [],
                total_count: 0,
                error: 'Library not found',
            });

            const result = await callTool(endpoint, 'list_collections', {});

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Failed to list collections');
        });
    });

    // =====================================================================
    // list_tags
    // =====================================================================

    describe('list_tags', () => {
        it('defaults limit to 50 and offset to 0', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_tags', {});

            const req = mockHandleListTagsRequest.mock.calls[0][0];
            expect(req.limit).toBe(50);
            expect(req.offset).toBe(0);
        });

        it('caps limit at 100', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_tags', { limit: 500 });

            const req = mockHandleListTagsRequest.mock.calls[0][0];
            expect(req.limit).toBe(100);
        });

        it('passes numeric strings to the shared library resolver', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_tags', { library: '7' });

            const req = mockHandleListTagsRequest.mock.calls[0][0];
            expect(req.library_id).toBe('7');
        });

        it('passes library as string name', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_tags', { library: 'Group Library' });

            const req = mockHandleListTagsRequest.mock.calls[0][0];
            expect(req.library_id).toBe('Group Library');
        });

        it('passes collection key', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_tags', { collection: 'COL1' });

            const req = mockHandleListTagsRequest.mock.calls[0][0];
            expect(req.collection_key).toBe('COL1');
        });

        it('defaults null for collection_key when not specified', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_tags', {});

            const req = mockHandleListTagsRequest.mock.calls[0][0];
            expect(req.collection_key).toBeNull();
        });

        it('defaults min_item_count to 1', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_tags', {});

            const req = mockHandleListTagsRequest.mock.calls[0][0];
            expect(req.min_item_count).toBe(1);
        });

        it('passes custom min_item_count', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_tags', { min_item_count: 5 });

            const req = mockHandleListTagsRequest.mock.calls[0][0];
            expect(req.min_item_count).toBe(5);
        });

        it('returns formatted tags with color', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [
                    { name: 'important', item_count: 15, color: '#ff0000' },
                    { name: 'review', item_count: 8, color: null },
                ],
                total_count: 2,
            });

            const result = await callTool(endpoint, 'list_tags', {});
            const data = JSON.parse(result.content[0].text);

            expect(data.total_count).toBe(2);
            expect(data.tags[0].name).toBe('important');
            expect(data.tags[0].item_count).toBe(15);
            expect(data.tags[0].color).toBe('#ff0000');
            // Null color should be excluded
            expect(data.tags[1].name).toBe('review');
            expect(data.tags[1].color).toBeUndefined();
        });

        it('calculates pagination', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: Array.from({ length: 10 }, (_, i) => ({
                    name: `tag${i}`,
                    item_count: 1,
                })),
                total_count: 30,
            });

            const result = await callTool(endpoint, 'list_tags', { limit: 10 });
            const data = JSON.parse(result.content[0].text);

            expect(data.has_more).toBe(true);
            expect(data.next_offset).toBe(10);
        });

        it('returns error on backend failure', async () => {
            mockHandleListTagsRequest.mockResolvedValue({
                type: 'list_tags',
                tags: [],
                total_count: 0,
                error: 'Failed',
            });

            const result = await callTool(endpoint, 'list_tags', {});

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Failed to list tags');
        });
    });

    // =====================================================================
    // list_items
    // =====================================================================

    describe('list_items', () => {
        it('defaults to dateModified desc sort', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', {});

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.sort_by).toBe('dateModified');
            expect(req.sort_order).toBe('desc');
        });

        it('defaults limit to 20 and offset to 0', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', {});

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.limit).toBe(20);
            expect(req.offset).toBe(0);
        });

        it('caps limit at 100', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { limit: 500 });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.limit).toBe(100);
        });

        it('passes numeric strings to the shared library resolver', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { library: '1' });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.library_id).toBe('1');
        });

        it('passes library as string name', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { library: 'Lab Group' });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.library_id).toBe('Lab Group');
        });

        it('passes collection key', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { collection: 'COL123' });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.collection_key).toBe('COL123');
        });

        it('passes tag filter', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { tag: 'important' });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.tag).toBe('important');
        });

        it('defaults recursive to true', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', {});

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.recursive).toBe(true);
        });

        it('passes recursive=false', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { recursive: false });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.recursive).toBe(false);
        });

        it('rejects unsupported annotation category without listing regular items', async () => {
            const result = await callTool(endpoint, 'list_items', { item_category: 'annotation' });
            expect(result.isError).toBe(true);
            expect(mockHandleListItemsRequest).not.toHaveBeenCalled();
        });

        it('rejects search-tool tag parameters rather than ignoring the filter', async () => {
            const result = await callTool(endpoint, 'list_items', { tags_filter: ['important'] });
            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('tags_filter');
            expect(mockHandleListItemsRequest).not.toHaveBeenCalled();
        });

        it('passes valid item_category values', async () => {
            for (const itemCategory of ['regular', 'note', 'attachment', 'standalone_attachment', 'all']) {
                vi.clearAllMocks();
                zotero.Server = { Endpoints: {} };
                endpoint = setupMcpEndpoint();

                mockHandleListItemsRequest.mockResolvedValue({
                    type: 'list_items',
                    items: [],
                    total_count: 0,
                });

                await callTool(endpoint, 'list_items', { item_category: itemCategory });

                const req = mockHandleListItemsRequest.mock.calls[0][0];
                expect(req.item_category).toBe(itemCategory);
            }
        });

        it('accepts all valid sort_by values', async () => {
            for (const sortBy of ['dateAdded', 'dateModified', 'title', 'creator', 'year']) {
                vi.clearAllMocks();
                zotero.Server = { Endpoints: {} };
                endpoint = setupMcpEndpoint();

                mockHandleListItemsRequest.mockResolvedValue({
                    type: 'list_items',
                    items: [],
                    total_count: 0,
                });

                await callTool(endpoint, 'list_items', { sort_by: sortBy });

                const req = mockHandleListItemsRequest.mock.calls[0][0];
                expect(req.sort_by).toBe(sortBy);
            }
        });

        it('falls back to dateModified for invalid sort_by', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { sort_by: 'invalidField' });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.sort_by).toBe('dateModified');
        });

        it('accepts asc sort_order', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { sort_order: 'asc' });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.sort_order).toBe('asc');
        });

        it('defaults invalid sort_order to desc', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', { sort_order: 'random' });

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.sort_order).toBe('desc');
        });

        it('defaults item_category to regular', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
            });

            await callTool(endpoint, 'list_items', {});

            const req = mockHandleListItemsRequest.mock.calls[0][0];
            expect(req.item_category).toBe('regular');
        });

        it('returns formatted item list with zotero_uri', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [{
                    item_id: '1-KEY1',
                    result_type: 'regular',
                    item_type: 'journalArticle',
                    title: 'A Great Paper',
                    creators: 'Smith & Jones',
                    year: 2022,
                    date_added: '2022-01-15',
                    date_modified: '2022-06-20',
                }],
                total_count: 1,
            });

            const result = await callTool(endpoint, 'list_items', {});
            const data = JSON.parse(result.content[0].text);

            expect(data.total_count).toBe(1);
            expect(data.items[0].item_id).toBe('1-KEY1');
            expect(data.items[0].item_type).toBe('journalArticle');
            expect(data.items[0].title).toBe('A Great Paper');
            expect(data.items[0].authors).toBe('Smith & Jones');
            expect(data.items[0].year).toBe(2022);
            expect(data.items[0].date_added).toBe('2022-01-15');
            expect(data.items[0].date_modified).toBe('2022-06-20');
            expect(data.items[0].zotero_uri).toContain('KEY1');
        });

        it('formats note items', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [{
                    item_id: '1-NOTE1',
                    result_type: 'note',
                    title: 'Reading note',
                    parent_item_id: '1-PARENT1',
                    parent_title: 'Parent Paper',
                    date_modified: '2026-06-05T10:00:00Z',
                }],
                total_count: 1,
            });

            const result = await callTool(endpoint, 'list_items', { item_category: 'note' });
            const data = JSON.parse(result.content[0].text);

            expect(data.items[0]).toMatchObject({
                item_id: '1-NOTE1',
                item_type: 'note',
                title: 'Reading note',
                parent_item_id: '1-PARENT1',
                parent_title: 'Parent Paper',
                date_modified: '2026-06-05T10:00:00Z',
            });
            expect(data.items[0].zotero_uri).toContain('NOTE1');
        });

        it('formats attachment items', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [{
                    item_id: '1-ATT1',
                    result_type: 'attachment',
                    title: 'Supplement',
                    filename: 'supplement.pdf',
                    content_type: 'application/pdf',
                    parent_item_id: '1-PARENT1',
                    parent_title: 'Parent Paper',
                    annotations_count: 3,
                    date_modified: '2026-06-05T11:00:00Z',
                }],
                total_count: 1,
            });

            const result = await callTool(endpoint, 'list_items', { item_category: 'attachment' });
            const data = JSON.parse(result.content[0].text);

            expect(data.items[0]).toMatchObject({
                item_id: '1-ATT1',
                item_type: 'attachment',
                title: 'Supplement',
                filename: 'supplement.pdf',
                content_type: 'application/pdf',
                parent_item_id: '1-PARENT1',
                parent_title: 'Parent Paper',
                annotations_count: 3,
                date_modified: '2026-06-05T11:00:00Z',
            });
            expect(data.items[0].zotero_uri).toContain('ATT1');
            expect(data.items[0]).not.toHaveProperty('is_table');
        });

        it('flags a Beaver table among the rows', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [{
                    item_id: '1-TABLE1',
                    result_type: 'attachment',
                    title: 'Effects of class size',
                    content_kind: 'snapshot',
                    status: 'unreadable',
                    status_reason: 'This is a Beaver table, not a document. Read it with read_table.',
                    is_table: true,
                }],
                total_count: 1,
            });

            const result = await callTool(endpoint, 'list_items', { item_category: 'all' });
            const data = JSON.parse(result.content[0].text);

            expect(data.items[0]).toMatchObject({
                item_id: '1-TABLE1',
                is_table: true,
                item_type: 'table',
            });
        });

        it('calculates pagination', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: Array.from({ length: 20 }, (_, i) => ({
                    item_id: `1-KEY${i}`,
                    result_type: 'regular',
                    item_type: 'journalArticle',
                    title: `Paper ${i}`,
                })),
                total_count: 50,
            });

            const result = await callTool(endpoint, 'list_items', {});
            const data = JSON.parse(result.content[0].text);

            expect(data.has_more).toBe(true);
            expect(data.next_offset).toBe(20);
        });

        it('handles last page with no more items', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [{ item_id: '1-KEY1', result_type: 'regular', item_type: 'book', title: 'Book' }],
                total_count: 1,
            });

            const result = await callTool(endpoint, 'list_items', {});
            const data = JSON.parse(result.content[0].text);

            expect(data.has_more).toBe(false);
            expect(data.next_offset).toBeNull();
        });

        it('returns error on backend failure', async () => {
            mockHandleListItemsRequest.mockResolvedValue({
                type: 'list_items',
                items: [],
                total_count: 0,
                error: 'Query failed',
            });

            const result = await callTool(endpoint, 'list_items', {});

            expect(result.isError).toBe(true);
            expect(result.content[0].text).toContain('Failed to list items');
        });
    });

    // =====================================================================
    // Author formatting (via search results)
    // =====================================================================

    describe('author formatting', () => {
        it('formats single author by last name', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    item: { creators: [{ first_name: 'John', last_name: 'Smith' }] },
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].authors).toBe('Smith');
        });

        it('formats two authors with ampersand', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    item: {
                        creators: [
                            { first_name: 'Alice', last_name: 'Smith' },
                            { first_name: 'Bob', last_name: 'Jones' },
                        ],
                    },
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].authors).toBe('Smith & Jones');
        });

        it('formats three+ authors with commas and ampersand', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    item: {
                        creators: [
                            { first_name: 'A', last_name: 'Smith' },
                            { first_name: 'B', last_name: 'Jones' },
                            { first_name: 'C', last_name: 'Lee' },
                        ],
                    },
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].authors).toBe('Smith, Jones & Lee');
        });

        it('returns Unknown for empty creators', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ item: { creators: [] } })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].authors).toBe('Unknown');
        });

        it('returns Unknown for null creators', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({ item: { creators: null } })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].authors).toBe('Unknown');
        });

        it('uses first_name when last_name is null', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    item: { creators: [{ first_name: 'Madonna', last_name: null }] },
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].authors).toBe('Madonna');
        });
    });

    // =====================================================================
    // Tag normalization (via search results)
    // =====================================================================

    describe('tag normalization', () => {
        it('normalizes string tags', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    item: { tags: ['tag1', 'tag2'] },
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].tags).toEqual(['tag1', 'tag2']);
        });

        it('normalizes object tags with tag property', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    item: { tags: [{ tag: 'important' }, { tag: 'review' }] },
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].tags).toEqual(['important', 'review']);
        });

        it('normalizes object tags with name property', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    item: { tags: [{ name: 'tag1' }] },
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].tags).toEqual(['tag1']);
        });

        it('filters out empty tags', async () => {
            mockHandleItemSearchByTopicRequest.mockResolvedValue({
                type: 'item_search_by_topic',
                items: [makeSearchResultItem({
                    item: { tags: ['good', '', { tag: '' }, { name: 'also-good' }] },
                })],
            });

            const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
            const data = JSON.parse(result.content[0].text);

            expect(data.results[0].tags).toEqual(['good', 'also-good']);
        });
    });
});

// =============================================================================
// Bridge script utilities
// =============================================================================

describe('MCP bridge script utilities', () => {
    it('getMcpBridgeScriptPath returns path in Zotero data directory', () => {
        const path = getMcpBridgeScriptPath();
        expect(path).toContain('beaver-mcp-stdio.mjs');
    });

    it('ensureMcpBridgeScript writes script and returns path', async () => {
        const mockIOUtils = (globalThis as any).IOUtils as { writeUTF8: ReturnType<typeof vi.fn> };
        mockIOUtils.writeUTF8.mockClear();
        mockIOUtils.writeUTF8.mockResolvedValue(undefined);

        const path = await ensureMcpBridgeScript();

        expect(path).toContain('beaver-mcp-stdio.mjs');
        expect(mockIOUtils.writeUTF8).toHaveBeenCalledOnce();

        const writtenContent = mockIOUtils.writeUTF8.mock.calls[0][1];
        expect(writtenContent).toContain('#!/usr/bin/env node');
        expect(writtenContent).toContain('/beaver/mcp');
        expect(writtenContent).toContain('JSON.parse');
    });
});

// ---------------------------------------------------------------------------
// Portable ids ("u-KEY" / "g<groupID>-KEY") across the MCP surface
// ---------------------------------------------------------------------------

describe('MCP portable ids', () => {
    let endpoint: Endpoint;

    beforeEach(() => {
        vi.clearAllMocks();
        zotero.Libraries.userLibraryID = 1;
        zotero.Groups = {
            getLibraryIDFromGroupID: vi.fn((groupID: number) => (groupID === 4321 ? 7 : false)),
            getGroupIDFromLibraryID: vi.fn((libraryID: number) => {
                if (libraryID === 7) return 4321;
                throw new Error('Group not found');
            }),
        };
        endpoint = setupMcpEndpoint();
    });

    it('read_attachment resolves a portable personal-library id', async () => {
        mockHandleZoteroDocumentRequest.mockResolvedValue({
            type: 'zotero_document',
            result: { mode: 'markdown', document: { pageCount: 1, pages: [{ index: 0, markdown: 'Hello' }] } },
        });

        await callTool(endpoint, 'read_attachment', { attachment_id: 'u-ABC12345' });

        const req = mockHandleZoteroDocumentRequest.mock.calls[0][0];
        expect(req.attachment).toEqual({ library_id: 1, zotero_key: 'ABC12345', library_ref: 'u' });
    });

    it('read_attachment resolves a portable group id via the local mapping', async () => {
        mockHandleZoteroDocumentRequest.mockResolvedValue({
            type: 'zotero_document',
            result: { mode: 'markdown', document: { pageCount: 1, pages: [{ index: 0, markdown: 'Hello' }] } },
        });

        await callTool(endpoint, 'read_attachment', { attachment_id: 'g4321-ABC12345' });

        const req = mockHandleZoteroDocumentRequest.mock.calls[0][0];
        expect(req.attachment).toEqual({ library_id: 7, zotero_key: 'ABC12345', library_ref: 'g4321' });
    });

    it('read_attachment reports an unavailable library for an unmapped group ref', async () => {
        const result = await callTool(endpoint, 'read_attachment', { attachment_id: 'g999-ABC12345' });

        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('not available on this computer');
        expect(mockHandleZoteroDocumentRequest).not.toHaveBeenCalled();
    });

    it('read_attachment still accepts the legacy numeric form', async () => {
        mockHandleZoteroDocumentRequest.mockResolvedValue({
            type: 'zotero_document',
            result: { mode: 'markdown', document: { pageCount: 1, pages: [{ index: 0, markdown: 'Hello' }] } },
        });

        await callTool(endpoint, 'read_attachment', { attachment_id: '1-ABC12345' });

        const req = mockHandleZoteroDocumentRequest.mock.calls[0][0];
        expect(req.attachment).toEqual({ library_id: 1, zotero_key: 'ABC12345', library_ref: 'u' });
    });

    it('search results emit the portable item id when the row carries a library_ref', async () => {
        mockHandleItemSearchByTopicRequest.mockResolvedValue({
            type: 'item_search_by_topic',
            items: [makeSearchResultItem({ item: { library_ref: 'u' } })],
        });

        const result = await callTool(endpoint, 'search_by_topic', { topic_query: 'test' });
        const data = JSON.parse(result.content[0].text);

        expect(data.results[0].item_id).toBe('u-ABC12345');
    });

    it('create_note returns portable note ids', async () => {
        mockMcpWriteToolsEnabled.value = true;
        endpoint = setupMcpEndpoint();
        mockValidateCreateNoteAction.mockResolvedValue({ valid: true });
        mockExecuteCreateNoteAction.mockResolvedValue({
            success: true,
            result_data: {
                library_id: 1,
                zotero_key: 'NOTE0001',
                parent_key: 'PARENT01',
                note_content: '<p>x</p>',
            },
        });

        const result = await callTool(endpoint, 'create_note', { title: 'T', content: 'C' });
        const data = JSON.parse(result.content[0].text);

        expect(data.note_id).toBe('u-NOTE0001');
        expect(data.parent_item_id).toBe('u-PARENT01');
    });
});

describe('MCP libraries and annotations', () => {
    let endpoint: Endpoint;
    const box = { l: 10, t: 20, r: 80, b: 30, coord_origin: 't' };
    const highlight = { text: 'A source sentence.', page_locations: [{ page_idx: 0, boxes: [box] }] };
    const note = { comment: 'A reading note.', note_position: { page_index: 0, x: 80, y: 25, side: 'right', coord_origin: 't' } };
    const created = { library_id: 1, library_ref: 'u', zotero_key: 'ANNOT001', index: 0, client_item_id: '0' };

    beforeEach(() => {
        vi.clearAllMocks();
        zotero.Libraries.userLibraryID = 1;
        mockMcpWriteToolsEnabled.value = true;
        endpoint = setupMcpEndpoint();
        for (const validate of [mockValidateHighlights, mockValidateAnnotationNotes]) {
            validate.mockResolvedValue({ valid: true, current_value: { content_kind: 'pdf' } });
        }
        for (const execute of [mockExecuteHighlights, mockExecuteAnnotationNotes]) {
            execute.mockResolvedValue({ success: true, result_data: { created: [created], failed: [], total_created: 1, total_failed: 0 } });
        }
    });

    it('advertises reads by default and writes only with the write tools preference', async () => {
        let tools = (await listTools(endpoint)).tools;
        for (const name of ['list_libraries', 'find_annotations']) {
            expect(tools.find((tool: any) => tool.name === name).annotations.readOnlyHint).toBe(true);
        }
        for (const name of ['create_highlight_annotations', 'create_note_annotations']) {
            expect(tools.find((tool: any) => tool.name === name).annotations).toMatchObject({ readOnlyHint: false, idempotentHint: false, destructiveHint: false });
        }
        mockMcpWriteToolsEnabled.value = false;
        endpoint = setupMcpEndpoint();
        tools = (await listTools(endpoint)).tools;
        expect(tools.map((tool: any) => tool.name)).not.toContain('create_highlight_annotations');
        expect(tools.map((tool: any) => tool.name)).not.toContain('create_note_annotations');
        expect((await callTool(endpoint, 'create_note_annotations', { attachment_id: 'u-ATT00001', items: [note] }))._error).toBeDefined();
        expect(mockExecuteAnnotationNotes).not.toHaveBeenCalled();
    });

    it('lists available library identities, permissions, and counts', async () => {
        const libraries = [{ library_ref: 'u', library_id: 1, name: 'My Library', read_only: false, item_count: 12 }];
        mockHandleListLibrariesRequest.mockResolvedValue({ libraries, total_count: 1 });
        const result = JSON.parse((await callTool(endpoint, 'list_libraries')).content[0].text);
        expect(result).toEqual({ libraries, total_count: 1 });
        expect(mockHandleListLibrariesRequest).toHaveBeenCalledWith(expect.objectContaining({ event: 'list_libraries_request' }));
    });

    it('returns an empty library set without fabricating a default library', async () => {
        mockHandleListLibrariesRequest.mockResolvedValue({ libraries: [], total_count: 0 });
        expect(JSON.parse((await callTool(endpoint, 'list_libraries')).content[0].text)).toEqual({ libraries: [], total_count: 0 });
    });

    it('reports library listing failures as MCP tool errors', async () => {
        mockHandleListLibrariesRequest.mockRejectedValue(new Error('Database unavailable'));
        expect(await callTool(endpoint, 'list_libraries')).toMatchObject({ isError: true });
    });

    it('forwards annotation filters and formats pagination and links', async () => {
        const args = { library: 'u', text_contains: 'source', comment_contains: 'note', tag: 'review', color: 'yellow',
            annotation_type: 'highlight', author: 'Beaver', attachment_id: 'u-ATT00001', collection: 'Reading',
            recursive: false, modified_in_last: '7 days', sort_by: 'reading_order', sort_order: 'asc', offset: 1, limit: 1 };
        mockHandleFindAnnotationsRequest.mockResolvedValue({ annotations: [{ annotation_id: 'u-ANNOT001', text: 'source', attachment_id: 'u-ATT00001' }], total_count: 3, note: 'Scan capped' });
        const result = JSON.parse((await callTool(endpoint, 'find_annotations', args)).content[0].text);
        const { library, ...filters } = args;
        expect(mockHandleFindAnnotationsRequest).toHaveBeenCalledWith(expect.objectContaining({ ...filters, library_id: library }));
        expect(result).toMatchObject({ total_count: 3, has_more: true, next_offset: 2, note: 'Scan capped' });
        expect(result.annotations[0].zotero_uri).toContain('ANNOT001');
    });

    it('returns only the printed label for PDF annotation results while preserving EPUB labels', async () => {
        mockHandleFindAnnotationsRequest.mockResolvedValue({ annotations: [
            { annotation_id: 'u-ANNOT001', page: 2, page_label: 'native', printed_page_label: 'ii' },
            { annotation_id: 'u-ANNOT002', page: 4, page_label: 'native' },
            { annotation_id: 'u-ANNOT003', page: null, page_label: 'chapter', printed_page_label: 'iv' },
            { annotation_id: 'u-ANNOT004', page: null, page_label: 'native' },
        ], total_count: 4 });
        const result = JSON.parse((await callTool(endpoint, 'find_annotations', {})).content[0].text);
        expect(result.annotations[0]).toMatchObject({ page: 2, page_label: 'ii' });
        expect(result.annotations[0]).not.toHaveProperty('printed_page_label');
        expect(result.annotations[1]).not.toHaveProperty('page_label');
        expect(result.annotations[2].page_label).toBe('iv');
        expect(result.annotations[3]).not.toHaveProperty('page_label');
    });

    it('supplies search defaults and terminates pagination on an empty page', async () => {
        mockHandleFindAnnotationsRequest.mockResolvedValue({ annotations: [], total_count: 0 });
        const result = JSON.parse((await callTool(endpoint, 'find_annotations', { tag: 'missing' })).content[0].text);
        expect(mockHandleFindAnnotationsRequest).toHaveBeenCalledWith(expect.objectContaining({ limit: 25, offset: 0, recursive: true, sort_by: 'date_modified', sort_order: 'desc' }));
        expect(result).toMatchObject({ has_more: false, next_offset: null });
    });

    it.each([{ limit: 0 }, { limit: 51 }, { offset: -1 }, { offset: 1.5 }, { recursive: 'yes' }, { tag: [] }, { annotation_type: 'ink' }, { sort_by: 'bogus' }])('rejects invalid search inputs %j', async args => {
        expect((await callTool(endpoint, 'find_annotations', args)).isError).toBe(true);
        expect(mockHandleFindAnnotationsRequest).not.toHaveBeenCalled();
    });

    it('preserves exclusion failures from the annotation search handler', async () => {
        mockHandleFindAnnotationsRequest.mockResolvedValue({ error: 'Library is excluded', error_code: 'library_not_searchable' });
        const result = await callTool(endpoint, 'find_annotations', { library: 'u', tag: 'review' });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('excluded');
    });

    for (const [name, item, validate, execute] of [
        ['create_highlight_annotations', highlight, mockValidateHighlights, mockExecuteHighlights],
        ['create_note_annotations', note, mockValidateAnnotationNotes, mockExecuteAnnotationNotes],
    ] as const) {
        describe(name, () => {
            it('validates then executes with portable references and returns created IDs', async () => {
                validate.mockResolvedValue({ valid: true, current_value: { content_kind: 'pdf' }, normalized_action_data: { tags: ['normalized'] } });
                const result = await callTool(endpoint, name, { attachment_id: 'u-ATT00001', items: [item], tags: ['review'] });
                expect(result.isError).not.toBe(true);
                expect(validate).toHaveBeenCalledWith(expect.objectContaining({ action_type: name, action_data: expect.objectContaining({ resolved_ref: { library_id: 1, library_ref: 'u', zotero_key: 'ATT00001' } }) }));
                expect(execute).toHaveBeenCalledWith(expect.objectContaining({ action_data: expect.objectContaining({ tags: ['normalized'], items: [expect.objectContaining({ ...item, index: 0, color: 'yellow' })] }) , timeout_seconds: 120 }));
                expect(JSON.parse(result.content[0].text).created[0]).toMatchObject({ annotation_id: 'u-ANNOT001', zotero_uri: expect.stringContaining('ANNOT001') });
            });

            it.each(['Library is excluded', 'Library is read-only', 'Attachment file is not available locally'])('does not execute when validation fails: %s', async error => {
                validate.mockResolvedValue({ valid: false, error });
                const result = await callTool(endpoint, name, { attachment_id: 'u-ATT00001', items: [item] });
                expect(result).toMatchObject({ isError: true });
                expect(result.content[0].text).toContain(error);
                expect(execute).not.toHaveBeenCalled();
            });

            it.each([[], [null], Array(51).fill(item), [{ ...item, color: 'invisible' }]])('rejects invalid batches before validation', async items => {
                expect((await callTool(endpoint, name, { attachment_id: 'u-ATT00001', items })).isError).toBe(true);
                expect(validate).not.toHaveBeenCalled();
                expect(execute).not.toHaveBeenCalled();
            });

            it('returns partial successes together with failures and sets isError', async () => {
                execute.mockResolvedValue({ success: true, result_data: { created: [created], failed: [{ index: 1, error: 'Missing geometry' }], total_created: 1, total_failed: 1 } });
                const result = await callTool(endpoint, name, { attachment_id: 'u-ATT00001', items: [item, item] });
                expect(result.isError).toBe(true);
                expect(JSON.parse(result.content[0].text)).toMatchObject({ total_created: 1, total_failed: 1, failed: [{ index: 1, error: 'Missing geometry' }] });
            });

            it('reports partial writes without identifiers across a change in access', async () => {
                execute.mockImplementationOnce(async () => {
                    Zotero.Beaver.searchableLibraryIds = [999];
                    return { success: true, result_data: { created: [created], failed: [{ index: 1, error: 'private' }], total_created: 1, total_failed: 1 } };
                });
                const result = await callTool(endpoint, name, { attachment_id: 'u-ATT00001', items: [item, item] });
                expect(JSON.parse(result.content[0].text)).toEqual({ total_created: 1, total_failed: 1, warning: expect.stringContaining('access changed') });
                expect(result.isError).toBe(true);
            });

            it('acknowledges saved items even when the executor aborts the rest of the batch', async () => {
                execute.mockImplementationOnce(async request => {
                    request.operation.onAnnotationProgress(1);
                    zotero.Beaver.account.getGeneration = () => 2;
                    return { success: false, error: 'Account changed' };
                });
                const result = await callTool(endpoint, name, { attachment_id: 'u-ATT00001', items: [item, item] });
                expect(JSON.parse(result.content[0].text)).toEqual({ total_created: 1, total_failed: 1, warning: expect.stringContaining('access changed') });
            });

            it('reports execution errors without pretending annotations were created', async () => {
                execute.mockResolvedValue({ success: false, error: 'Library became excluded' });
                expect((await callTool(endpoint, name, { attachment_id: '1-ATT00001', items: [item] })).isError).toBe(true);
            });

            it('requires PDF geometry instead of accepting a DOM locator', async () => {
                const domItem = name === 'create_highlight_annotations' ? { text: 'Source', section_ordinal: 1 } : { comment: 'Note', anchor_id: 'p1' };
                expect((await callTool(endpoint, name, { attachment_id: 'u-ATT00001', items: [domItem] })).isError).toBe(true);
                expect(execute).not.toHaveBeenCalled();
            });

            it('accepts EPUB section and text locators without PDF geometry', async () => {
                validate.mockResolvedValue({ valid: true, current_value: { content_kind: 'epub' } });
                const result = await callTool(endpoint, name, { attachment_id: 'u-ATT00001', items: [{ text: 'Source passage', comment: 'Note', section_ordinal: 2 }] });
                expect(result.isError).not.toBe(true);
                expect(execute).toHaveBeenCalledOnce();
            });
        });
    }

    it('rejects inverted highlight boxes', async () => {
        expect((await callTool(endpoint, 'create_highlight_annotations', { attachment_id: 'u-ATT00001', items: [{ ...highlight, page_locations: [{ page_idx: 0, boxes: [{ ...box, r: 1 }] }] }] })).isError).toBe(true);
        expect(mockExecuteHighlights).not.toHaveBeenCalled();
    });

    it.each(['epub', 'snapshot'])('returns copyable %s locators using section identities rather than synthetic page numbers', async content_kind => {
        mockHandleZoteroDocumentRequest.mockResolvedValue({ result: { content_kind, pageCount: 3, sections: [
            { index: 0, rawHref: 'chapter.xhtml', items: [{ kind: 'picture', order: 0, sectionIndex: 0, anchorId: 'cover', pageNumber: 3, text: 'Image alt text' }, { kind: 'text', order: 1, sectionIndex: 0, anchorId: 'intro', pageNumber: 3, text: 'Source passage.' }] },
        ] } });
        const result = JSON.parse((await callTool(endpoint, 'read_attachment', { attachment_id: 'u-ATT00001', start_page: 3, include_annotation_locations: true })).content[0].text);
        expect(result.passages).toEqual([{ text: 'Source passage.', anchor_id: 'intro', ...(content_kind === 'epub' ? { section_href: 'chapter.xhtml', section_ordinal: 1 } : {}) }]);
    });

    it.each(['pdf', 'epub', 'snapshot'])('uses the same range error for %s annotation locations', async content_kind => {
        const result = content_kind === 'pdf'
            ? { content_kind, mode: 'structured', document: { pageCount: 1, pages: [{ index: 0, items: [] }] } }
            : { content_kind, pageCount: 1, sections: [{ index: 0, rawHref: 'chapter.xhtml', items: [] }] };
        mockHandleZoteroDocumentRequest.mockResolvedValue({ result });
        const response = await callTool(endpoint, 'read_attachment', { attachment_id: 'u-ATT00001', start_page: 2, include_annotation_locations: true });
        expect(response.isError).toBe(true);
        expect(response.content[0].text).toContain('Requested start_page 2 is out of range; attachment has 1 pages.');
    });

    it('rejects an empty structured PDF page window', async () => {
        mockHandleZoteroDocumentRequest.mockResolvedValue({ result: { content_kind: 'pdf', mode: 'structured', document: { pageCount: 2, pages: [{ index: 0, items: [] }] } } });
        const response = await callTool(endpoint, 'read_attachment', { attachment_id: 'u-ATT00001', start_page: 2, include_annotation_locations: true });
        expect(response.isError).toBe(true);
        expect(response.content[0].text).toContain('contains no extractable pages');
    });

    it('does not silently return empty locations when extraction returns markdown', async () => {
        mockHandleZoteroDocumentRequest.mockResolvedValue({ result: { content_kind: 'pdf', mode: 'markdown', document: { pageCount: 1, pages: [{ index: 0, markdown: 'Source' }] } } });
        expect((await callTool(endpoint, 'read_attachment', { attachment_id: 'u-ATT00001', include_annotation_locations: true })).isError).toBe(true);
    });

    it('rejects a mixed PDF note batch before any write when one item lacks a position', async () => {
        const response = await callTool(endpoint, 'create_note_annotations', { attachment_id: 'u-ATT00001', items: [note, { comment: 'Missing position' }] });
        expect(response.isError).toBe(true);
        expect(mockValidateAnnotationNotes).toHaveBeenCalledOnce();
        expect(mockExecuteAnnotationNotes).not.toHaveBeenCalled();
    });

    it.each([undefined, { 0: '1' }])('keeps native labels confined to highlight locations (derived %j)', async derivedPageLabels => {
        mockHandleZoteroDocumentRequest.mockResolvedValue({ result: { content_kind: 'pdf', mode: 'structured', document: {
            pageCount: 2, derivedPageLabels, pages: [
                { index: 0, items: [] },
                { index: 1, label: 'iv', items: [{ kind: 'text', text: 'Source.', bbox: [10, 20, 80, 30] }] },
            ],
        } } });
        const response = await callTool(endpoint, 'read_attachment', {
            attachment_id: 'u-ATT00001', start_page: 2, include_annotation_locations: true,
        });
        const page = JSON.parse(response.content[0].text).pages[0];
        expect(page.page).toBe(2);
        expect(page).not.toHaveProperty('page_label');
        expect(page.passages[0]).not.toHaveProperty('page_label');
        expect(page.passages[0].page_locations[0]).toEqual({
            page_idx: 1, boxes: [box], page_label: derivedPageLabels ? '-' : 'iv',
        });
    });

    it('returns copyable PDF geometry from read_attachment', async () => {
        mockHandleZoteroDocumentRequest.mockResolvedValue({ result: { content_kind: 'pdf', mode: 'structured', document: { pageCount: 2, derivedPageLabels: { 1: 'iii' }, pages: [
            { index: 0, items: [] },
            { index: 1, label: 'declared', items: [{ kind: 'text', text: 'Source.', bbox: [10, 20, 80, 30], sentences: [{ text: 'Source.', bboxes: [[10, 20, 80, 30]] }] }] },
        ] } } });
        const result = JSON.parse((await callTool(endpoint, 'read_attachment', { attachment_id: 'u-ATT00001', start_page: 2, include_annotation_locations: true })).content[0].text);
        expect(mockHandleZoteroDocumentRequest).toHaveBeenCalledWith(
            expect.objectContaining({ mode: 'structured' }),
            { fileDownloadRunId: expect.stringMatching(/^mcp-/) },
        );
        expect(result.pages).toHaveLength(1);
        expect(result.pages[0]).toMatchObject({ page: 2, page_label: 'iii' });
        expect(result.pages[0].passages[0]).toEqual({ text: 'Source.', page_label: 'iii', page_locations: [{ page_idx: 1, page_label: 'iii', boxes: [box] }], note_position: { ...note.note_position, page_index: 1 } });
    });
});

it('keeps discovery available but blocks tool calls until library access is ready', async () => {
    const endpoint = setupMcpEndpoint();
    Zotero.Beaver.libraryScopeInitialized = false;
    Zotero.Beaver.searchableLibraryIds = [];
    expect((await listTools(endpoint)).tools.length).toBeGreaterThan(0);
    mockHandleListItemsRequest.mockClear().mockResolvedValueOnce({ items: [], total_count: 0 });
    const blocked = await callTool(endpoint, 'list_items');
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toContain('Library access is not ready');
    expect(mockHandleListItemsRequest).not.toHaveBeenCalled();
    Zotero.Beaver.libraryScopeInitialized = true;
    expect((await callTool(endpoint, 'list_items')).isError).toBeUndefined();
    expect(mockHandleListItemsRequest).toHaveBeenCalledOnce();
});

it('discards an MCP read that completes after library access is revoked', async () => {
    Zotero.Beaver.searchableLibraryIds = [1];
    const endpoint = setupMcpEndpoint();
    mockHandleListLibrariesRequest.mockImplementationOnce(async () => {
        Zotero.Beaver.searchableLibraryIds = [];
        return { type: 'list_libraries', libraries: [], total_count: 0 };
    });
    const result = await callTool(endpoint, 'list_libraries');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('MCP access changed');
});

it.each([
    ['list_items', mockHandleListItemsRequest],
    ['list_tags', mockHandleListTagsRequest],
    ['list_collections', mockHandleListCollectionsRequest],
] as const)('preserves digit-prefixed names in %s', async (name, handler) => {
    const endpoint = setupMcpEndpoint();
    for (const library of ['2024 Papers', '2 Projects', '2', 2]) {
        handler.mockResolvedValueOnce({ error: 'The library "private" is excluded from Beaver' });
        const result = await callTool(endpoint, name, { library });
        expect(handler.mock.lastCall?.[0]).toMatchObject({ library_id: library });
        expect(result.content[0].text).not.toContain('private');
    }
});

it.each([
    ['collection_not_found', 'Collection not found: "Excluded studies". Call list_collections.'],
    ['library_not_searchable', 'Library access is still loading. Retry after initialization.'],
])('preserves collection recovery guidance for %s', async (code, message) => {
    mockMcpWriteToolsEnabled.value = true;
    mockValidateCreateNoteAction.mockRejectedValueOnce(new CollectionResolutionError(code as CollectionResolutionError['code'], message));
    const result = await callTool(setupMcpEndpoint(), 'create_note', { title: 'title', content: 'body', collection: 'Excluded studies' });
    expect(result.content[0].text).toBe(message);
});

it('reports a committed note across account change and endpoint shutdown without returning content', async () => {
    const stop = registerMcpServer(true);
    const endpoint = new zotero.Server.Endpoints['/beaver/mcp']();
    mockValidateCreateNoteAction.mockResolvedValueOnce({ valid: true });
    mockExecuteCreateNoteAction.mockImplementationOnce(async () => {
        stop();
        zotero.Beaver.account.getGeneration = () => 2;
        return { success: true, result_data: { library_id: 1, zotero_key: 'PRIVATE1', note_content: 'private' } };
    });
    const result = await callTool(endpoint, 'create_note', { title: 'title', content: 'body' });
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual({ total_created: 1, total_failed: 0, warning: expect.stringContaining('access changed') });
});


it('accounts for every named agent tool with an MCP equivalent or an omission reason', () => {
    const aliases: Record<string, string> = {
        item_search_by_topic: 'search_by_topic', item_search_by_metadata: 'search_by_metadata',
        read: 'read_attachment', read_pages: 'read_attachment', get_metadata: 'get_item_details',
        get_annotations: 'find_annotations', add_highlight_annotations: 'create_highlight_annotations',
        zotero_search: 'search_by_conditions', view: 'view_attachment', view_pages: 'view_attachment', view_page_images: 'view_attachment',
        search_in_documents: 'find_in_attachments', search_in_attachment: 'find_in_attachments', search_in_attachments: 'find_in_attachments',
        add_note_annotations: 'create_note_annotations',
    };
    const omitted = {
        'Chat interaction and orchestration': ['load_capability', 'search_tools', 'return_suggestions', 'ask_user_question', 'load_tool_results', 'batch_start', 'batch_resolve', 'batch_digest', 'batch_results'],
        'Internal files and help': ['read_documentation', 'read_file'],
        'Requires external research services': ['fulltext_search', 'fulltext_search_keywords', 'search_external_references', 'external_search', 'web_search', 'lookup_work', 'find_related_works', 'find_book_chapters', 'pubmed_search', 'openalex_search_by_topic', 'openalex_search_by_keywords', 'openalex_resolve_names', 'trials_search', 'search_trials', 'get_trial'],
        'Generic search': ['item_search'],
        'Requires table or extraction jobs': ['create_table', 'edit_table', 'fill_table', 'extract', 'find_highlight_passages'],
        'Outside note and annotation creation permissions': ['edit_metadata', 'edit_annotations', 'delete_annotations', 'edit_note', 'organize_items', 'edit_item_tags', 'edit_item_collections', 'create_collection', 'merge_items', 'manage_tags', 'manage_collections', 'create_zotero_item', 'create_items'],
    };
    const names = new Set(catalog.map(entry => entry.def.name));
    expect(names.size).toBe(19);
    const uncovered = Object.keys(TOOL_BASE_LABELS).filter(name => !names.has(aliases[name] ?? name));
    expect(uncovered.sort()).toEqual(Object.values(omitted).flat().sort());
    for (const { def, group } of catalog) expect(def.annotations.readOnlyHint).toBe(group === 'research');
});

it('preserves the supplied citation ID while removing the excluded library name', async () => {
    mockMcpWriteToolsEnabled.value = true;
    mockValidateCreateNoteAction.mockResolvedValueOnce({
        valid: false, error: 'Cannot cite id="2-ABCD1234": The library "private "name"\n" is excluded from Beaver.',
    });
    const result = await callTool(setupMcpEndpoint(), 'create_note', { title: 'title', content: 'body' });
    expect(result.content[0].text).toBe('Cannot cite id="2-ABCD1234": This library is excluded from Beaver.');
});

describe('MCP read tools', () => {
    beforeEach(() => {
        zotero.Libraries.userLibraryID = 1;
        vi.clearAllMocks();
    });

    it('rejects unsupported, ambiguous and malformed conditions before searching', async () => {
        const endpoint = setupMcpEndpoint();
        for (const condition of [
            { field: 'savedSearch', operator: 'is', value: 'u-ABCDEFGH' },
            { field: 'note', operator: 'is', value: 'keyword' },
            { field: 'itemType', operator: 'is', value: 'annotation' },
            { field: 'dateAdded', operator: 'isInTheLast', value: 'yesterday' },
            { field: 'DOI', operator: 'is' },
            { field: 'unfiled', operator: 'true', value: 'no' },
        ]) {
            const result = await callTool(endpoint, 'search_by_conditions', { conditions: [condition] });
            expect(result.isError).toBe(true);
            expect(result.content[0].text).not.toContain('MCP tool failed');
        }
    });

    it('does not return a broadened result page after a dropped condition', async () => {
        mockSearchConditions.mockResolvedValueOnce({ warnings: ['Dropped condition field=author'], items: [{ title: 'unfiltered' }] });
        const result = await callTool(setupMcpEndpoint(), 'search_by_conditions', { conditions: [{ field: 'author', operator: 'contains', value: 'Doe' }] });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toContain('author');
        expect(result.content[0].text).not.toContain('unfiltered');
    });

    it('ranks matching paragraphs and preserves their IDs and labels across reads', async () => {
        const endpoint = setupMcpEndpoint();
        const attachment_id = 'ABC23456';
        const result = { content_kind: 'pdf', mode: 'structured', document: { pageCount: 2, derivedPageLabels: { 0: 'i', 1: 'ii' },
            pages: ['cohort background', 'cohort attrition'].map((text, index) => ({ index, items: [
                { kind: 'text', sentences: [{ id: 's' + (index + 1) + '.1', text, bboxes: [[1,1,2,2]] }] },
            ] })) } };
        mockHandleZoteroDocumentRequest.mockResolvedValue({ result });
        const search = await callTool(endpoint, 'find_in_attachments', { attachment_ids: [attachment_id, '2-PRIVATE1'], query: 'cohort attrition' });
        const [file, denied] = JSON.parse(search.content[0].text).results;
        expect(denied.error).toMatch(/excluded/);
        expect(mockHandleZoteroDocumentRequest).toHaveBeenCalledTimes(1);
        expect(file.passages[0]).toMatchObject({ page: 2, loc: 's2.1', page_label: 'ii' });
        expect(file.passages[0]).not.toHaveProperty('truncated');
        const read = await callTool(endpoint, 'read_attachment', { attachment_id, start_page: 2, include_sentence_ids: true });
        expect(JSON.parse(read.content[0].text).pages[0].passages[0].sentence_id).toBe(file.passages[0].loc);
    });

    it('keeps the strongest matching sentence and marks omitted context', async () => {
        const sentences = ['Cohort background.', 'Details. '.repeat(150), 'Cohort attrition fell.', 'See appendix.']
            .map((text, i) => ({ id: 's' + (i + 1), text }));
        mockHandleZoteroDocumentRequest.mockResolvedValueOnce({ result: { content_kind: 'snapshot', sections: [
            { index: 0, items: [{ kind: 'text', sentences }] },
        ] } });
        const search = await callTool(setupMcpEndpoint(), 'find_in_attachments', {
            attachment_ids: ['ABC23456'], query: 'cohort attrition',
        });
        expect(JSON.parse(search.content[0].text).results[0].passages[0]).toMatchObject({
            text: 'Cohort attrition fell. See appendix.', truncated: true, sentence_ids: ['s3', 's4'], loc: 's3-s4',
        });
    });

    it('reports just the lines shown when the best line is longer than the snippet', async () => {
        const lines = ['Cohort', 'Background '.repeat(140) + 'cohort attrition', 'Appendix']
            .map((text, i) => ({ line: i + 1, text }));
        mockHandleZoteroDocumentRequest.mockResolvedValueOnce({ result: { content_kind: 'text', document: { lines, lineCount: 3 } } });
        const search = await callTool(setupMcpEndpoint(), 'find_in_attachments', {
            attachment_ids: ['ABC23456'], query: 'cohort attrition',
        });
        const passage = JSON.parse(search.content[0].text).results[0].passages[0];
        expect(passage).toMatchObject({ start_line: 2, end_line: 2, truncated: true, text: expect.stringContaining('cohort attrition') });
        expect(passage.text.length).toBeLessThanOrEqual(1200);
    });

    it('rejects unknown, reversed and mismatched sentence anchors without a write', async () => {
        mockMcpWriteToolsEnabled.value = true;
        mockHandleZoteroDocumentRequest.mockResolvedValueOnce({ result: { content_kind: 'snapshot', sections: [
            { index: 0, items: [{ kind: 'text', sentences: [{ id: 's1', text: 'Now' }, { id: 's2', text: 'Next' }] }] },
        ] } });
        const result = await callTool(setupMcpEndpoint(), 'create_highlight_annotations', { attachment_id: 'ABC23456',
            items: [{ loc: 's9' }, { loc: 's2-s1' }, { loc: 's1', text: 'Old' }] });
        expect(JSON.parse(result.content[0].text).total_failed).toBe(3);
        expect(mockExecuteHighlights).not.toHaveBeenCalled();
    });

    it('uses a frontmost reader window and checks access before loading its attachment', async () => {
        const reader = { itemID: 42, type: 'pdf', _internalReader: { _primaryView: {
            _iframeWindow: { PDFViewerApplication: { pdfViewer: { currentPageNumber: 7 } } },
        } } };
        const main = { ZoteroPane: { getSelectedItems: () => [] } };
        const detached = { reader };
        let front: typeof main | typeof detached = detached;
        vi.stubGlobal('Services', { wm: { getMostRecentWindow: (type: string) =>
            type === 'navigator:browser' ? main : type === 'zotero:reader' ? detached : front } });
        zotero.Items.getLibraryAndKeyFromID = () => ({ libraryID: 1, key: 'ABC23456' });
        zotero.Items.getAsync = vi.fn().mockResolvedValue([{
            libraryID: 1, key: 'ABC23456', itemType: 'attachment', isNote: () => false,
            isAttachment: () => true, getDisplayTitle: () => 'Study',
        }]);
        zotero.Items.loadDataTypes = vi.fn();
        try {
            const endpoint = setupMcpEndpoint();
            const result = await callTool(endpoint, 'get_context');
            expect(JSON.parse(result.content[0].text)).toMatchObject({
                view: 'file_reader', page: 7, attachment: { attachment_id: 'u-ABC23456' },
            });
            zotero.Beaver.searchableLibraryIds = [7];
            const denied = await callTool(endpoint, 'get_context');
            expect(JSON.parse(denied.content[0].text)).toEqual({ view: 'none' });
            expect(zotero.Items.getAsync).toHaveBeenCalledTimes(1);
            front = main;
            const library = await callTool(endpoint, 'get_context');
            expect(JSON.parse(library.content[0].text).view).toBe('library');
        } finally { vi.unstubAllGlobals(); }
    });

    it('returns empty context when all main windows have closed', async () => {
        vi.stubGlobal('Services', { wm: { getMostRecentWindow: () => null } });
        try {
            const result = await callTool(setupMcpEndpoint(), 'get_context');
            expect(JSON.parse(result.content[0].text)).toEqual({ view: 'none' });
        } finally { vi.unstubAllGlobals(); }
    });
});

it('does not guess a location when DOM sentences repeat in one section', async () => {
    zotero.Libraries.userLibraryID = 1;
    mockMcpWriteToolsEnabled.value = true;
    mockHandleZoteroDocumentRequest.mockResolvedValueOnce({ result: { content_kind: 'snapshot', sections: [
        { index: 0, items: [{ kind: 'text', sentences: [{ id: 's1', text: 'Repeat.' }, { id: 's2', text: 'Repeat.' }] }] },
    ] } });
    const result = await callTool(setupMcpEndpoint(), 'create_highlight_annotations', { attachment_id: 'ABC23456', items: [{ loc: 's2', text: 'Repeat.' }] });
    expect(JSON.parse(result.content[0].text).failed[0].error).toContain('more than once');
});

it('uses only searchable library identities before loading context records', async () => {
    const pane = { getSelectedLibraryID: () => 2, getSelectedCollection: () => null, getSelectedItems: () => [42] };
    vi.stubGlobal('Services', { wm: { getMostRecentWindow: () => ({ ZoteroPane: pane }) } });
    zotero.Items.getLibraryAndKeyFromID = () => ({ libraryID: 2, key: 'PRIVATE1' });
    zotero.Items.getAsync = vi.fn();
    try {
        const result = await callTool(setupMcpEndpoint(), 'get_context');
        expect(JSON.parse(result.content[0].text)).toMatchObject({ libraries: [], selected_items: [] });
        expect(zotero.Items.getAsync).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
});

it('keeps the five-page image limit and per-file count limit at the MCP boundary', async () => {
    const endpoint = setupMcpEndpoint();
    for (const [name, args] of [
        ['view_attachment', { attachment_id: 'ABC23456', start_page: 1, end_page: 6 }],
        ['find_in_attachments', { attachment_ids: Array(6).fill('ABC23456'), query: 'cohort' }],
    ] as const) {
        const result = await callTool(endpoint, name, args);
        expect(result.isError).toBe(true);
        expect(result.content[0].text).not.toContain('MCP tool failed');
    }
});

it('keeps evidence opt-in and checks library references embedded in table answers', async () => {
    zotero.Libraries.userLibraryID = 1;
    const identity = await import('../../../src/services/artifacts/tableItemIdentity');
    const spec = {
        columns: [{ id: 'finding', header: 'Finding' }, { id: 'notes', header: 'Notes', role: 'manual' }],
        rows: [{ id: 'r1', failure: 'Source missing', cells: { finding: { stale: true,
            outcome: 'answered', value: { kind: 'text', text: 'answer' },
            evidence: [{ document: 'u-ABC23456', locator: 's2.1', page: 1, quote: 'private evidence' }],
        } } }],
    };
    const read = vi.spyOn(identity, 'readTable').mockResolvedValue({ spec, version: 1 } as any);
    try {
        const endpoint = setupMcpEndpoint();
        const args = { item_id: 'TABLE123' };
        const summary = await callTool(endpoint, 'read_table', args);
        expect(summary.content[0].text).not.toContain('private evidence');
        expect(JSON.parse(summary.content[0].text).columns[1]).toMatchObject({ id: 'notes', role: 'manual' });
        expect(JSON.parse(summary.content[0].text).rows[0]).toMatchObject({
            failure: 'Source missing', cells: { finding: { stale_reason: 'question' } },
        });
        expect(JSON.parse(summary.content[0].text).rows[0].cells.finding.citations[0]).toMatchObject({ loc: 's2.1', pages: [{ page_number: 2 }] });
        const full = await callTool(endpoint, 'read_table', { ...args, include_evidence: true });
        expect(full.content[0].text).toContain('private evidence');
        zotero.Libraries.get.mockImplementation((id: number) => id === 2020 ? false : { libraryType: 'user' });
        spec.rows[0].cells.finding.value.text = 'Registration 2020-12345678';
        expect((await callTool(endpoint, 'read_table', args)).isError).not.toBe(true);
        zotero.Groups = { getLibraryIDFromGroupID: (id: number) => id === 123 ? 2 : id === 456 ? 7 : false };
        zotero.Items.getLibraryAndKeyFromID = (id: number) => id === 42 ? { libraryID: 2, key: 'PRIVATE1' } : false;
        const answer = spec.rows[0].cells.finding.value;
        answer.text = '[Allowed](zotero://select/groups/456/items/ABC23456)';
        expect((await callTool(endpoint, 'read_table', args)).isError).not.toBe(true);
        answer.text = '[Unknown](zotero://select/groups/999/items/ABC23456)';
        expect((await callTool(endpoint, 'read_table', args)).content[0].text).toBe('Library unavailable.');
        for (const text of [
            '<citation id="2-PRIVATE1"/>',
            '[Private title](zotero://select/groups/123/items/PRIVATE1)',
            'zotero://select/groups/123/items?itemKey=PRIVATE1,PRIVATE2',
            'zotero://select/groups/123/searches/SEARCH01/items/PRIVATE1',
            'zotero://attachment/groups/123/items/PRIVATE1',
            'zotero://open/groups/123/items/PRIVATE1?page=4',
            'zotero://open-pdf/groups/123/items/PRIVATE1?annotation=ABC23456',
            'zotero://select/items/2_PRIVATE1',
            '_zotero://select/items/2_PRIVATE1_',
            '[Private](zotero://open-pdf/2\\_PRIVATE1/4)',
            'zotero://report/items/2_PRIVATE1/html/report.html',
            'zotero://open-pdf/2_PRIVATE1/4',
            'zotero://select/items/42',
        ]) {
            answer.text = text;
            const denied = await callTool(endpoint, 'read_table', args);
            expect(denied.isError).toBe(true);
            expect(denied.content[0].text).toBe('Table unavailable.');
        }
        answer.text = '[Personal](zotero://select/library/items/ABC23456)';
        zotero.Beaver.searchableLibraryIds = [7];
        const personal = await callTool(endpoint, 'read_table', { item_id: 'g456-TABLE123' });
        expect(personal.content[0].text).toBe('Table unavailable.');
    } finally { read.mockRestore(); }
});

it('keeps old sentence IDs unverified after a second client reads a replacement file', async () => {
    zotero.Libraries.userLibraryID = 1;
    const source = await import('../../../src/services/documentExtraction/sourceObservation');
    const observe = vi.spyOn(source, 'observeAttachmentSource');
    const { extract } = await import('../../../src/services/localEndpoints/mcp/documents');
    zotero.Items.getByLibraryAndKeyAsync.mockResolvedValue({});
    mockHandleZoteroDocumentRequest.mockResolvedValue({ result: { content_kind: 'pdf' } });
    const id = 'u-NEWFILE1';
    try {
        observe.mockResolvedValue({ identity: 'original', signature: null });
        await extract(id, true, 'read');
        expect((await extract(id, true, 'annotate')).verified).toBe(true);
        observe.mockResolvedValue({ identity: 'replacement', signature: null });
        await extract(id, true, 'read');
        expect((await extract(id, true, 'annotate')).verified).toBe(false);
    } finally { observe.mockRestore(); }
});

it('anchors a unique DOM range even when the first sentence repeats', async () => {
    const { sentenceResolver } = await import('../../../src/services/localEndpoints/mcp/passages');
    const resolve = sentenceResolver({ content_kind: 'snapshot', sections: [{ index: 0, items: [
        { kind: 'section_header', text: 'Specifically here.' },
        { kind: 'text', sentences: [{ id: 's1', text: 'Yes.' }] },
        { kind: 'text', sentences: [{ id: 's2', text: 'Yes.' }, { id: 's3', text: 'Specifically here.' }] },
    ] }] } as any, false);
    expect(resolve({ loc: 's2-s3' }, true).text).toBe('Yes. Specifically here.');
    expect(() => resolve({ loc: 's3' }, true)).toThrow(/more than once/);
    expect(() => resolve({ loc: 's1-s2' }, true)).toThrow(/separate loc/);
});
