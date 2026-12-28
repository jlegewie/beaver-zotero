// Only bounded labels cross the persistence boundary. Both fields come from
// untrusted callers and can otherwise contain arbitrary library content.
const clients = ['claude-code', 'claude-desktop', 'claude-ai', 'cursor', 'codex', 'codex-mcp-client', 'vscode', 'windsurf', 'mcp-inspector'];

export function countCall(tool: string, clientName: unknown, outcome: 'success' | 'error' | 'signed_out' | 'invalid' | 'partial') {
    const client = typeof clientName === 'string' && clients.includes(clientName.toLowerCase()) ? clientName.toLowerCase() : 'unknown';
    const key = 'beaver.mcpUsage.' + tool + '.' + client + '.' + outcome;
    try {
        const count = Number(Zotero.Prefs.get(key)) || 0;
        Zotero.Prefs.set(key, count + 1);
    } catch { /* Usage accounting must never change a tool result. */ }
}
