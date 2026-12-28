import { validateInput } from './mcpInputValidation';
import { registerEndpoint } from "./localEndpoints/registration";
import { cachePolicy, checkProtocol, complete, discovery, header, handshakes, legacyVersions, prefix, serverInfo, supported } from './localEndpoints/mcp/protocol';
import { countCall } from './localEndpoints/mcp/usage';
import { logger } from '@beaver/agent-core/platform/logger';

// =============================================================================
// Types
// =============================================================================

interface JsonRpcRequest {
    jsonrpc: '2.0';
    method: string;
    params?: any;
    id?: string | number | null;
}

interface JsonRpcResponse {
    jsonrpc: '2.0';
    id: string | number | null;
    result?: any;
    error?: { code: number; message: string; data?: any };
}

interface McpToolDefinition {
    name: string;
    description: string;
    inputSchema: Record<string, any>;
    annotations?: {
        title?: string;
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
}

interface McpToolEntry {
    definition: McpToolDefinition;
    handler: (args: any) => Promise<any>;
}

interface ZoteroRequestData {
    method: string;
    pathname: string;
    pathParams: Record<string, string>;
    searchParams: URLSearchParams;
    headers: Headers;
    data: any;
}

export class MCPService {
    private tools: Map<string, McpToolEntry> = new Map();
    constructor(private readonly bridgePath?: string) {}
    private authCheck: (() => boolean) | null = null;

    /**
     * Set a callback that returns whether the user is authenticated.
     * When set, tools/call will return an error if the user is logged out.
     */
    setAuthCheck(check: () => boolean): void {
        this.authCheck = check;
    }

    /**
     * Register a tool that MCP clients can call.
     */
    registerTool(
        name: string,
        definition: McpToolDefinition,
        handler: (args: any) => Promise<any>,
    ): void {
        this.tools.set(name, { definition: { ...definition, inputSchema: { ...definition.inputSchema, additionalProperties: false } }, handler });
    }

    /**
     * Register the /beaver/mcp endpoint on Zotero's HTTP server.
     */
    register(): boolean {
        this.unregister();
        if (!Zotero?.Server?.Endpoints) {
            logger('MCPService: Zotero.Server.Endpoints not available', 2);
            return false;
        }

        // Zotero endpoint constructor pattern (same as useHttpEndpoints)
        //
        // GET is declared alongside POST so the optional Streamable HTTP
        // server->client SSE stream gets a proper 405 instead of Zotero's
        // generic 400. Beaver implements a stateless POST-only subset of
        // Streamable HTTP (no SSE), and the spec prescribes 405 Method Not
        // Allowed when the server does not offer a GET stream. Spec-compliant
        // clients (e.g. Cursor) treat 405 as "no stream available" and stop
        // retrying, rather than surfacing a "Failed to open SSE stream" error.
        const Endpoint = function (this: any) {} as any;
        Endpoint.prototype = {
            supportedMethods: ['POST', 'GET'],
            supportedDataTypes: ['application/json'],

            init: async (requestData: ZoteroRequestData): Promise<[number, string, string]> => {
                if (requestData.method === 'GET') {
                    return [405, 'text/plain', 'Method Not Allowed'];
                }
                return this.handleRequest(requestData);
            },
        };

        const release = registerEndpoint('/beaver/mcp', Endpoint, { finishInFlight: true });
        const bridge = this.bridgePath && registerEndpoint(this.bridgePath, Endpoint, { finishInFlight: true });
        this.releaseEndpoint = () => { release(); if (bridge) bridge(); };
        logger(`MCPService: Registered /beaver/mcp endpoint with ${this.tools.size} tools`, 3);
        return true;
    }

    private releaseEndpoint?: () => void;

    /** Unregister only this service’s endpoint ownership. */
    unregister(): void {
        this.releaseEndpoint?.();
        this.releaseEndpoint = undefined;
    }

    // =========================================================================
    // Request handling
    // =========================================================================

    private async handleRequest(
        requestData: ZoteroRequestData,
    ): Promise<[number, string, string]> {
        let body: JsonRpcRequest;
        try {
            body = typeof requestData.data === 'string'
                ? JSON.parse(requestData.data)
                : requestData.data;
        } catch {
            return this.jsonRpcError(null, -32700, 'Parse error');
        }


        const headers = requestData.headers;
        const origin = header(headers, 'Origin');
        if (origin !== undefined && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin)) {
            return this.jsonRpcError(null, -32600, 'Invalid origin', 403);
        }
        if (body?.jsonrpc !== '2.0' || typeof body.method !== 'string' || !body.method ||
            (body.id != null && typeof body.id !== 'string' && !Number.isSafeInteger(body.id))) {
            return this.jsonRpcError(null, -32600, 'Invalid Request');
        }
        try {
            const modern = checkProtocol(body.method, body.params, headers);
            if (body.id == null) return [202, 'application/json', ''];
            const result = await this.dispatch(body, modern, headers);
            return this.jsonRpcSuccess(body.id, modern ? { ...complete, ...result } : result);
        } catch (err: any) {
            const code = Number.isInteger(err?.code) ? err.code : -32603;
            return this.jsonRpcError(body.id ?? null, code, err?.message ?? String(err), err?.status ?? 200, err?.data);
        }
    }

    private async dispatch({ method, params }: JsonRpcRequest, modern: boolean, headers: Headers): Promise<any> {
        switch (method) {
            case 'initialize': {
                if (modern) break;
                const requested = params?.protocolVersion ?? '2024-11-05';
                const protocolVersion = Object.hasOwn(handshakes, requested) ? handshakes[requested] : legacyVersions[0];
                return { ...discovery, serverInfo, protocolVersion };
            }
            case 'server/discover':
                return { ...discovery, supportedVersions: supported, ...cachePolicy };
            case 'tools/list':
                return { ...this.listTools(), ...(modern && cachePolicy) };
            case 'tools/call':
                return this.handleToolsCall(params, params?._meta?.[prefix + 'clientInfo']?.name ?? header(headers, 'X-Beaver-Client'));
            case 'ping':
                return {};
        }
        throw Object.assign(new Error('Method not found'), { code: -32601, status: modern ? 404 : 200 });
    }

    listTools() {
        return { tools: Array.from(this.tools.values(), entry => entry.definition) };
    }

    private async handleToolsCall(params: any, client: unknown) {
        const name = params?.name;
        const entry = this.tools.get(name);
        const tool = entry ? name : 'unknown';
        if (this.authCheck && !this.authCheck()) {
            countCall(tool, client, 'signed_out');
            throw Object.assign(new Error('Signed out of Beaver. Open Zotero and sign in to Beaver.'), { code: -33001 });
        }
        if (!entry) {
            countCall(tool, client, 'invalid');
            throw Object.assign(new Error(name ? 'Unknown tool' : 'Missing tool name'), { code: -32602 });
        }
        const args = Object.prototype.hasOwnProperty.call(params, 'arguments') ? params.arguments : {};
        try {
            validateInput(args, entry.definition.inputSchema);
        } catch (error) {
            countCall(tool, client, 'invalid');
            return { content: [{ type: 'text', text: `Invalid arguments for ${name}: ${String(error)}` }], isError: true };
        }
        try {
            const result = await entry.handler(args);
            const partial = result?.total_failed > 0 && result?.total_created > 0;
            const failed = result?.isError || result?.total_failed > 0;
            const response = Array.isArray(result?.content) ? result : {
                content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, compactField) }],
                ...(failed && { isError: true }),
            };
            countCall(tool, client, partial ? 'partial' : failed ? 'error' : 'success');
            return response;
        } catch (error) {
            countCall(tool, client, 'error');
            throw error;
        }
    }

    private jsonRpcSuccess(
        id: string | number | null,
        result: any,
    ): [number, string, string] {
        const response: JsonRpcResponse = { jsonrpc: '2.0', id, result };
        return [200, 'application/json', JSON.stringify(response)];
    }

    private jsonRpcError(
        id: string | number | null,
        code: number,
        message: string,
        status = 200,
        data?: unknown,
    ): [number, string, string] {
        const response: JsonRpcResponse = {
            jsonrpc: '2.0',
            id,
            error: { code, message, data },
        };
        return [status, 'application/json', JSON.stringify(response)];
    }
}

// Preserve empty result sets, requested relationships, pagination sentinels,
// and geometry. Drop missing optional metadata, never zero or false.
function compactField(key: string, value: unknown) {
    if (value == null && !['next_offset', 'parent_key', 'collection_key'].includes(key)) return undefined;
    if (value === '' && key !== 'text' && key !== 'content') return undefined;
    if (Array.isArray(value) && !value.length && ['creators', 'authors', 'not_found', 'unresolved_collections'].includes(key)) return undefined;
    return value;
}
