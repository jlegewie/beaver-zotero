import { cachePolicy, complete, discovery, handshakes, legacyVersions, modernVersion, prefix, serverInfo, supported } from './protocol';

export function getMcpBridgeScriptPath(): string {
    return PathUtils.join(Zotero.DataDirectory.dir, 'beaver-mcp-stdio.mjs');
}

export async function ensureMcpBridgeScript(): Promise<string> {
    const path = getMcpBridgeScriptPath();
    await IOUtils.writeUTF8(path, script, { tmpPath: path + '.tmp' });
    return path;
}

// Serialize preference changes so an older tool list cannot win a race with
// disabling writes. One atomic file binds the cache to the instance route.
let pending = Promise.resolve();
export async function publishBridge(route: string | null, tools: unknown[]) {
    const path = PathUtils.join(Zotero.DataDirectory.dir, 'beaver-mcp.json');
    let port;
    try { port = (Zotero.Server as any).port; } catch { /* HTTP server still starting */ }
    port ||= Zotero.Prefs.get('httpServer.port') || 23119;
    const state = JSON.stringify({ port, route, tools, discovery, serverInfo, supported, handshakes, preferred: legacyVersions[0], modernVersion, complete, cachePolicy });
    pending = pending.catch(() => {}).then(async () => {
        // Upgrade previously copied scripts even if the server is now off.
        if (!route && !await IOUtils.exists(getMcpBridgeScriptPath())) return;
        await IOUtils.writeUTF8(path, state, { tmpPath: path + '.tmp' });
        await ensureMcpBridgeScript();
    });
    return pending;
}

const script = String.raw`#!/usr/bin/env node
import { argv, env } from 'node:process';
import { request } from 'node:http';
import { readFile } from 'node:fs/promises';

const prefix = '${prefix}';
const disabled = 'Beaver MCP is off, the plugin is not loaded, or this is a different Zotero instance. Enable MCP in Beaver settings.';
const starting = new Error('Zotero may still be starting. If Beaver MCP stays unavailable, check the profile and make sure Beaver and MCP are enabled.');
const closed = 'Zotero is closed or unreachable. Open Zotero with the configured profile.';
let client = '';
let negotiated;

function post(msg, state) {
    const meta = msg.params?._meta;
    const version = meta?.[prefix + 'protocolVersion'];
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (version || msg.method === 'server/discover') {
        headers['Mcp-Method'] = msg.method;
        if (version) headers['MCP-Protocol-Version'] = version;
        const name = msg.method === 'resources/read' ? msg.params.uri : msg.params?.name;
        if (typeof name === 'string' && ['tools/call', 'resources/read', 'prompts/get'].includes(msg.method)) {
            headers['Mcp-Name'] = /^[!-~]+$/.test(name) && !name.startsWith('=?base64?')
                ? name : '=?base64?' + Buffer.from(name).toString('base64') + '?=';
        }
    } else {
        if (client) headers['X-Beaver-Client'] = client;
        if (negotiated && msg.method !== 'initialize') headers['MCP-Protocol-Version'] = negotiated;
    }
    return new Promise((resolve, reject) => {
        const req = request({
            hostname: '127.0.0.1', port: state.port || argv[2] || env.BEAVER_MCP_PORT || 23119,
            path: state.route, method: 'POST', headers,
        }, res => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('error', reject);
            res.on('end', () => {
                let reply;
                try { reply = JSON.parse(body); } catch {}
                if (reply?.jsonrpc === '2.0' && reply.id === msg.id &&
                    ((res.statusCode === 200 && reply.result && !reply.error) ||
                     (!('result' in reply) && Number.isInteger(reply.error?.code) && typeof reply.error.message === 'string'))) {
                    resolve(reply);
                } else if (res.statusCode === 404 && body.trim() === 'No endpoint found') {
                    // Zotero can start listening before the plugin registers its route.
                    reject(starting);
                } else reject(new Error(disabled));
            });
        });
        req.on('error', reject);
        // The write deadline starts after the library mutation queue releases.
        const write = msg.method === 'tools/call' && state.tools.some(tool =>
            tool.name === msg.params?.name && tool.annotations?.readOnlyHint === false);
        req.setTimeout(write ? 600000 : 180000, () => req.destroy(new Error('timeout')));
        req.end(JSON.stringify(msg));
    });
}

async function send(msg) {
    const state = JSON.parse(await readFile(new URL('./beaver-mcp.json', import.meta.url), 'utf8'));
    if (!state.route?.startsWith('/beaver/mcp/')) throw new Error(disabled);
    if (msg.method === 'initialize') {
        const name = msg.params?.clientInfo?.name;
        client = typeof name === 'string' && /^[a-z0-9_-]{1,48}$/i.test(name) ? name : '';
    }
    try {
        return await post(msg, state);
    } catch (error) {
        if (error.code !== 'ECONNREFUSED' && error !== starting) throw error;
        const meta = msg.params?._meta;
        const version = meta?.[prefix + 'protocolVersion'];
        const modern = version !== undefined || msg.method === 'server/discover';
        const caps = meta?.[prefix + 'clientCapabilities'];
        if (modern && (typeof version !== 'string' || !caps || typeof caps !== 'object' || Array.isArray(caps))) {
            return { error: { code: -32602, message: 'Invalid MCP request metadata' } };
        }
        if (modern && version !== state.modernVersion) {
            return { error: { code: -32022, message: 'Unsupported protocol version', data: { requested: version, supported: state.supported } } };
        }
        if (msg.method === 'initialize' && !modern) {
            const requested = msg.params?.protocolVersion ?? '2024-11-05';
            const protocolVersion = Object.hasOwn(state.handshakes, requested) ? state.handshakes[requested] : state.preferred;
            return { result: { ...state.discovery, serverInfo: state.serverInfo, protocolVersion } };
        }
        const fields = modern ? { ...state.complete, ...state.cachePolicy } : {};
        if (msg.method === 'server/discover') return { result: { ...fields, ...state.discovery, supportedVersions: state.supported } };
        if (msg.method === 'tools/list') return { result: { ...fields, tools: state.tools } };
        throw error;
    }
}

async function handle(line) {
    let msg, reply;
    try {
        msg = JSON.parse(line);
        if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string' || (msg.id != null && typeof msg.id !== 'string' && !Number.isSafeInteger(msg.id))) {
            msg = null;
            reply = { error: { code: -32600, message: 'Invalid Request' } };
        } else {
            if (msg.id == null) return;
            reply = await send(msg);
            if (msg.method === 'initialize') negotiated = reply.result?.protocolVersion;
        }
    } catch (error) {
        reply = { error: msg === undefined ? { code: -32700, message: 'Parse error' } :
            { code: -32000, message: error.message === disabled || error.code === 'ENOENT' ? disabled :
                error === starting ? starting.message : error.code === 'ECONNREFUSED' ? closed : 'Zotero connection failed. Check for completed writes before retrying.' } };
    }
    // Some clients also split on Unicode line separators. Escape them on output.
    const json = JSON.stringify({ jsonrpc: '2.0', id: msg?.id ?? null, ...reply });
    process.stdout.write(json.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029') + '\n');
}

// MCP frames end at LF. U+2028 and U+2029 are valid inside JSON strings.
let pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
    const lines = chunk.split('\n');
    lines[0] = pending + lines[0];
    pending = lines.pop();
    for (const line of lines) if (line.trim()) void handle(line);
});
process.stdin.on('end', () => { if (pending.trim()) void handle(pending); });
`;
