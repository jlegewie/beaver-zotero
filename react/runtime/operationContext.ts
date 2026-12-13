import type { OperationContext } from '../../src/services/agentDataProvider/operationContext';

/**
 * Context for a library operation a window starts without a run (development
 * commands): no chat, run, extra approvals or citation mappings. Runs build
 * theirs per session in the plugin realm.
 */
export function captureOperationContext(): OperationContext {
    return {
        accountGeneration: Zotero.Beaver.account?.getGeneration(),
        userId: Zotero.Beaver.account?.getSnapshot().session?.user.id,
        threadId: null,
        fullAccess: false,
        externalRefs: {},
        externalItemMapping: {},
    };
}
