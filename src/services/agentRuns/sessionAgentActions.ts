/**
 * The agent actions of a session's chat, as they changed while it lived.
 *
 * Agent actions are window state: each window that shows a chat keeps its own
 * list, loaded with the chat and changed by the chat's runs and by the user
 * (apply, undo, reject). A window that opens a chat loads the actions from the
 * server, and its read may miss changes made around it: an action a run is
 * applying, one the server has no row for yet, or one another window changed
 * while the change was still on its way to the server. The session keeps each
 * action it saw change, with when, so a window that opens the chat shows the
 * changes its read could have missed over the copies it loaded
 * (`withSeenAgentActions`), and passes each change a window makes on to the
 * other windows that show the chat.
 */

import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { awaitsRecord } from './unrecordedResults';

/**
 * How long before a read of the chat a change may still have been on its way
 * to the server, so the read can lack it: a change to an action is sent as it
 * is made, and an acknowledgement gives up after 20 seconds. Action rows carry
 * no version the client and the server both write, so the time of the change
 * against the start of the read decides which copy is newer: one changed
 * earlier is in the server's copy, which may have changed since (in another
 * Zotero, for one).
 */
export const CHANGE_IN_FLIGHT_MS = 20_000;

/** An action the session saw change. */
export interface SeenAgentAction {
    action: AgentAction;
    /**
     * Built from a run's update alone, which may leave out the action's data:
     * it is merged over the copy a window loaded rather than replacing it.
     */
    partial: boolean;
}

/** Whether `data` holds something: a status update may carry an empty object in its place. */
function hasData(data: Record<string, unknown> | null | undefined): boolean {
    return !!data && Object.keys(data).length > 0;
}

/**
 * `existing` with a run's update of it applied. The backend may send a status
 * update without the action's data, so data the update leaves empty is kept.
 */
export function mergeAgentActionUpdate(existing: AgentAction, update: AgentAction): AgentAction {
    const merged = { ...existing, ...update };
    if (hasData(existing.proposed_data) && !hasData(update.proposed_data)) merged.proposed_data = existing.proposed_data;
    if (hasData(existing.result_data) && !hasData(update.result_data)) merged.result_data = existing.result_data;
    return merged;
}

export class SessionAgentActions {
    private readonly byId = new Map<string, SeenAgentAction & { changedAt: number }>();

    /** Whole actions: those a run completed with, or as a window changed them (applied, undone, rejected). */
    replace(actions: readonly AgentAction[]): void {
        const now = Date.now();
        for (const action of actions) this.byId.set(action.id, { action, partial: false, changedAt: now });
    }

    /** A run's updates of actions, merged as a window merges them. */
    upsert(actions: readonly AgentAction[]): void {
        const now = Date.now();
        for (const action of actions) {
            const seen = this.byId.get(action.id);
            this.byId.set(action.id, seen
                ? { action: mergeAgentActionUpdate(seen.action, action), partial: seen.partial, changedAt: now }
                : { action, partial: true, changedAt: now });
        }
    }

    /** A retry removed these runs, with their actions. */
    removeRuns(runIds: readonly string[]): void {
        const removed = new Set(runIds);
        for (const [id, seen] of this.byId) if (removed.has(seen.action.run_id)) this.byId.delete(id);
    }

    /** The chat was settled against the server's history: its copies stand. */
    reset(actions: readonly AgentAction[]): void {
        this.byId.clear();
        this.replace(actions);
    }

    /** The actions that changed at or after `since` (ms), as copies for a window. */
    list(since: number): SeenAgentAction[] {
        const changed = [...this.byId.values()]
            .filter((seen) => seen.changedAt >= since)
            .map(({ action, partial }) => ({ action, partial }));
        return JSON.parse(JSON.stringify(changed)) as SeenAgentAction[];
    }
}

/**
 * `loaded`, the chat's actions as a load read them, with the changes the
 * session saw around the read in their place, and with the actions of the
 * chat's runs (`runIds`) the load did not have: the server had not created
 * them when it was read. Which copy wins:
 *
 * 1. A copy that still waits for its record (`awaitsRecord`: pending, or
 *    unconfirmed) never replaces a settled one (applied, undone, rejected,
 *    failed).
 * 2. Between two settled copies, the session's wins: it saw the change
 *    around the read, which may lack it. A run's partial update is merged
 *    over the loaded copy. The copies carry no revision both sides write,
 *    and the two clocks cannot be compared, so this holds in either order:
 *    a row changed on another device after the session's change, within
 *    `CHANGE_IN_FLIGHT_MS` before the read, shows as the session had it
 *    until the chat is loaded again. Apply and Undo read the server's row
 *    before they act (`withoutActionsAppliedElsewhereAtom`,
 *    `withoutActionsUndoneElsewhereAtom`), so such a stale copy does not
 *    write the change twice.
 * 3. Each copy shown is then as the instance knows it (`latest`, which is
 *    `UnrecordedResults.latest` in a window): Zotero's applied write wins
 *    over any copy still waiting for its record.
 */
export function withSeenAgentActions(
    loaded: AgentAction[],
    seen: readonly SeenAgentAction[],
    runIds: ReadonlySet<string>,
    latest: (action: AgentAction) => AgentAction = (action) => action,
): AgentAction[] {
    const seenById = new Map(seen.map((entry) => [entry.action.id, entry]));
    const shown = loaded.map((action) => {
        const entry = seenById.get(action.id);
        if (!entry || (!awaitsRecord(action) && awaitsRecord(entry.action))) return latest(action);
        return latest(entry.partial ? mergeAgentActionUpdate(action, entry.action) : entry.action);
    });
    const known = new Set(loaded.map((action) => action.id));
    for (const entry of seen) {
        if (!known.has(entry.action.id) && runIds.has(entry.action.run_id)) shown.push(latest(entry.action));
    }
    return shown;
}
