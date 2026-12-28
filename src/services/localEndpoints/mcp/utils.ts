import type { TimeoutContext } from '../../agentDataProvider/timeout';

export function generateRequestId(): string {
    if (typeof Zotero !== 'undefined' && Zotero.Utilities?.randomString) {
        return Zotero.Utilities.randomString(16);
    }
    return `${Date.now()}-${Math.random().toString(36).substring(2, 10)}`;
}

export function mcpError(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    // Shared handlers may name an excluded library in a user-facing diagnostic.
    const text = message.replace(/The library "[\s\S]*" is excluded from Beaver/g, 'This library is excluded from Beaver');
    return {
        content: [{ type: 'text', text }],
        isError: true,
    };
}

export function buildNoopTimeoutContext(): TimeoutContext {
    return {
        signal: new AbortController().signal,
        timeoutSeconds: 120,
        startTime: Date.now(),
    };
}
