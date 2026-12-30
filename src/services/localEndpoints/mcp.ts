import { logger } from '@beaver/agent-core/platform/logger';
import { isLibraryAccessReady } from '../agentDataProvider/utils';
import { MCPService } from '../mcpService';
import { publishBridge } from './mcp/bridge';
import { catalog } from './mcp/catalog';
import { generateRequestId, mcpError } from './mcp/utils';

export { ensureMcpBridgeScript, getMcpBridgeScriptPath } from './mcp/bridge';
export { handleReadAttachment } from './mcp/readAttachment';
export { handleReadNote, handleCreateNote } from './mcp/notes';

export function registerMcpServer(writeToolsEnabled: boolean) {
    // A stale port can now belong to another profile. Its server won't have
    // this route, even if it's running an older plugin.
    const route = '/beaver/mcp/' + generateRequestId();
    const service = new MCPService(route);
    service.setAuthCheck(() => !!Zotero.Beaver.account?.getSnapshot().session);
    let active = true;
    for (const { group, def, handler } of catalog) {
        if (group === 'create' && !writeToolsEnabled) continue;
        service.registerTool(def.name, def, async args => {
            const account = Zotero.Beaver.account;
            const generation = account?.getGeneration();
            if (!isLibraryAccessReady()) {
                return mcpError('Library access is not ready. Check Beaver’s connection in Zotero and try again shortly.');
            }
            const revocations = Zotero.Beaver.libraryRevocations;
            const scope = JSON.stringify(Zotero.Beaver.searchableLibraryIds);
            const current = () => active && isLibraryAccessReady() && account === Zotero.Beaver.account && account?.getSnapshot().session
                && revocations === Zotero.Beaver.libraryRevocations
                && generation === account.getGeneration() && scope === JSON.stringify(Zotero.Beaver.searchableLibraryIds);
            if (!current()) return mcpError('MCP access unavailable');
            let result;
            try {
                const qualify = (id: string) => /^[A-Z0-9]{8}$/.test(id) ? 'u-' + id : id;
                for (const field of ['item_id', 'attachment_id', 'note_id', 'parent_id']) {
                    if (args[field]) args[field] = qualify(args[field]);
                }
                for (const field of ['item_ids', 'attachment_ids']) {
                    if (args[field]) args[field] = args[field].map(qualify);
                }
                result = await handler(args);
            } catch {
                if (!current()) return mcpError('MCP access changed');
                logger(`MCP: Unexpected error in ${def.name}`, 1);
                return mcpError('MCP tool failed. Check Zotero and Beaver before retrying.');
            }
            if (current()) return result;
            if (group !== 'create' || result.isError || result.total_created === 0) return mcpError('MCP access changed');
            // Never return identifiers, titles, or per-item errors across a change of access.
            return {
                total_created: result.total_created ?? 1,
                total_failed: result.total_failed ?? 0,
                warning: 'Write completed, but MCP access changed. Details withheld. Do not repeat completed writes.',
            };
        });
    }
    if (service.register()) {
        publishBridge(route, service.listTools().tools).catch(() => logger('MCP: Could not publish bridge files', 1));
    }
    return () => {
        active = false;
        service.unregister();
    };
}
