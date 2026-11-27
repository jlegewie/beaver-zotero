import { ACTION_CLAIMS_EVENT } from '../../src/services/agentRuns/actionClaims';
import type { WindowRuntime } from '../../src/runtime/instance';
import { instanceActionClaimsAtom } from '../atoms/agentActionClaims';
import { store } from '../store';

function applyClaims(actionIds: unknown): void {
    store.set(instanceActionClaimsAtom, new Set(Array.isArray(actionIds) ? actionIds.map(String) : []));
}

/**
 * Follow the instance's claimed agent actions in this window's store: hydrate
 * from the registry, then apply each change it publishes. The subscription
 * ends with the window.
 */
export function attachActionClaimsProjection(runtime: WindowRuntime): void {
    const claims = Zotero.Beaver?.agentRuns?.actionClaims;
    if (!claims) return;
    Zotero.Beaver.runtime.subscribeWindow(runtime, ACTION_CLAIMS_EVENT, applyClaims);
    applyClaims(JSON.parse(JSON.stringify(claims.held())));
}
