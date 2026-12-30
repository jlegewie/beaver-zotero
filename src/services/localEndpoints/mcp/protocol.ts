export const legacyVersions = ['2025-11-25', '2025-06-18', '2024-11-05'];
// March clients can negotiate the November 2024 handshake.
export const handshakes: Record<string, string> = {
    ...Object.fromEntries(legacyVersions.map(version => [version, version])),
    '2025-03-26': '2024-11-05',
};
export const modernVersion = '2026-07-28';
export const supported = [modernVersion, ...legacyVersions];
export const prefix = 'io.modelcontextprotocol/';
export const serverInfo = { name: 'beaver-zotero', version: '1.0.0' };
export const discovery = {
    capabilities: { tools: {} },
    instructions: 'Search the user’s Zotero reference library. Use get_context for what is open or selected. Find papers by topic with search_by_topic or by author, title or journal with search_by_metadata. Browse collections and tags via list_items. Filter records or search note text with search_by_conditions. Review duplicates with find_duplicates. ' +
        'Find highlights and comments with find_annotations. Search inside known files with find_in_attachments, read text with read_attachment and see pages with view_attachment. Use read_note for notes and read_table for Beaver tables. ' +
        'Use returned IDs (u-KEY or g123-KEY, bare keys mean My Library). Use list_libraries for library refs. Citations should use only returned sources with author, year and a Markdown link to zotero_uri, or citation_key in LaTeX. Never guess sentence IDs. Writes take effect immediately after client approval.',
};
export const cachePolicy = { ttlMs: 0, cacheScope: 'private' };
export const complete = { resultType: 'complete', _meta: { [prefix + 'serverInfo']: serverInfo } };

export function header(headers: any, name: string): string | undefined {
    if (typeof headers?.get === 'function') return headers.get(name) ?? undefined;
    // Early Zotero 7 preserves the original capitalization in a plain object.
    const key = Object.keys(headers ?? {}).find(key => key.toLowerCase() === name.toLowerCase());
    return key === undefined ? undefined : headers[key];
}

function matchesName(value: string | undefined, name: unknown) {
    if (!value || typeof name !== 'string') return false;
    const encoded = /^=\?base64\?(.+)\?=$/.exec(value);
    if (!encoded) return value === name;
    try {
        const bytes = Uint8Array.from(atob(encoded[1]), c => c.charCodeAt(0));
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes) === name;
    } catch { return false; }
}

// Legacy requests may omit headers. Modern HTTP mirrors metadata from the body.
export function checkProtocol(method: string, params: any, headers: Headers) {
    const meta = params?._meta;
    const version = meta?.[prefix + 'protocolVersion'];
    // Handshake clients negotiate in params before using the version header.
    if (method === 'initialize' && version === undefined) return false;
    const httpVersion = header(headers, 'MCP-Protocol-Version');
    const httpMethod = header(headers, 'Mcp-Method');
    const modern = method === 'server/discover' || version !== undefined || httpVersion === modernVersion ||
        (httpMethod && !legacyVersions.includes(httpVersion ?? ''));
    if (modern) {
        const capabilities = meta?.[prefix + 'clientCapabilities'];
        const client = meta?.[prefix + 'clientInfo'];
        if (typeof version !== 'string' || !capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)
            || (client !== undefined && (typeof client?.name !== 'string' || typeof client?.version !== 'string'))) {
            throw Object.assign(new Error('Invalid MCP request metadata'), { code: -32602, status: 400 });
        }
        const name = method === 'resources/read' ? params.uri : params.name;
        if (httpVersion !== version || httpMethod !== method ||
            (['tools/call', 'resources/read', 'prompts/get'].includes(method) && !matchesName(header(headers, 'Mcp-Name'), name))) {
            throw Object.assign(new Error('MCP header mismatch'), { code: -32020, status: 400 });
        }
    }
    if (modern ? version !== modernVersion : httpVersion && !legacyVersions.includes(httpVersion)) {
        throw Object.assign(new Error('Unsupported protocol version'), {
            code: -32022, status: 400, data: { requested: version ?? httpVersion, supported },
        });
    }
    return !!modern;
}
