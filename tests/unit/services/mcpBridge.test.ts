import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { publishBridge, getMcpBridgeScriptPath } from '../../../src/services/localEndpoints/mcp/bridge';

it('executes the published script, handles offline discovery and reconnects only to the matching route', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-'));
    const route = '/beaver/mcp/profile';
    let ready = false;
    const tools = [{ name: 'test' }, { name: 'write', annotations: { readOnlyHint: false } }];
    const server = createServer(async (req, res) => {
        if (req.url !== route) throw new Error('Unexpected instance route');
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) body += chunk;
        const msg = JSON.parse(body);
        if (ready && req.headers['mcp-method'] === 'tools/call' && req.headers['mcp-name'] === msg.params.name &&
            req.headers['mcp-protocol-version'] === '2026-07-28') {
            res.end(JSON.stringify({ jsonrpc: '2.0', id: 0, result: { resultType: 'complete', args: msg.params.arguments, timeout: req.headers['x-test-timeout'] } }));
        } else res.writeHead(404).end('No endpoint found');
    });
    const children: ReturnType<typeof spawn>[] = [];
    try {
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const { port } = server.address() as { port: number };
        server.close();
        await once(server, 'close');
        vi.stubGlobal('Zotero', { DataDirectory: { dir }, Server: { port } });
        vi.stubGlobal('PathUtils', { join });
        vi.stubGlobal('IOUtils', { exists: async () => true, writeUTF8: (path: string, data: string) => writeFile(path, data) });
        await publishBridge(route, tools);
        // Observe the actual request deadline without waiting for the socket to time out.
        const probe = join(dir, 'timeout.cjs');
        await writeFile(probe, `
            const { ClientRequest } = require('node:http');
            const setTimeout = ClientRequest.prototype.setTimeout;
            ClientRequest.prototype.setTimeout = function (ms, callback) {
                this.setHeader('X-Test-Timeout', ms);
                return setTimeout.call(this, ms, callback);
            };
        `);
        function start(...args: string[]) {
            const proc = spawn(process.execPath, ['--require', probe, getMcpBridgeScriptPath(), ...args]);
            children.push(proc);
            const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
            return async (method: string, params: any = {}) => {
                proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method, params }) + '\n');
                const body = JSON.parse((await lines.next()).value);
                expect(body).toMatchObject({ id: 0, jsonrpc: '2.0' });
                return body;
            };
        }
        const send = start('1');
        const params = { name: 'test', _meta: {
            'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            'io.modelcontextprotocol/clientCapabilities': {},
        } };
        expect((await send('initialize', { protocolVersion: '2025-06-18' })).result.protocolVersion).toBe('2025-06-18');
        expect((await send('initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion).toBe('2024-11-05');
        expect((await send('server/discover', params)).result.resultType).toBe('complete');
        expect((await send('tools/list')).result.tools).toEqual(tools);
        expect((await send('tools/call', params)).error.message).toMatch(/closed/);
        server.listen(port, '127.0.0.1');
        await once(server, 'listening');
        expect((await send('initialize')).result.protocolVersion).toBe('2024-11-05');
        expect((await send('server/discover', params)).result.resultType).toBe('complete');
        expect((await start()('tools/list')).result.tools).toEqual(tools);
        expect((await send('tools/call', params)).error.message).toMatch(/starting/);
        ready = true;
        const args = { text: 'copied\u2028text\u2029here' };
        expect((await send('tools/call', { ...params, arguments: args })).result).toEqual({
            resultType: 'complete', args, timeout: '180000',
        });
        expect((await send('tools/call', { ...params, name: 'write' })).result.timeout).toBe('600000');
        await publishBridge(null, []);
        expect((await send('tools/call', params)).error.message).toMatch(/MCP is off/);
    } finally {
        for (const child of children) child.kill();
        server.close();
        vi.unstubAllGlobals();
        await rm(dir, { recursive: true, force: true });
    }
});
