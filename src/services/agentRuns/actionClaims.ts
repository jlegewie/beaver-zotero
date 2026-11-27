/**
 * Which agent actions a window is applying, undoing or refreshing, for the
 * whole instance (`addon.agentRuns.actionClaims`).
 *
 * Any number of windows can show a chat, and each offers Apply and Undo on
 * its actions. While one window works on an action, it holds the action's id
 * here; another window asking for it is refused and leaves the action alone,
 * as a window leaves alone an action it is already working on itself. Every
 * window shows a claimed action in progress (`ACTION_CLAIMS_EVENT`).
 *
 * What a window holds is freed when it releases it, when the window closes,
 * when the account changes and at shutdown.
 */

import { copyIn } from './copyIn';

/** Published to every window whenever the claims change: the claimed action ids. */
export const ACTION_CLAIMS_EVENT = 'agent-actions:claims';

export class ActionClaims {
    /** The window holding each claimed action id. */
    private readonly holders = new Map<string, string>();
    private disposed = false;

    /** `publish` tells every window the claimed ids. */
    constructor(private readonly publish: (actionIds: string[]) => void = () => {}) {}

    /** Claim `actionIds` for window `windowId`. Returns the ids granted: those no window holds. */
    tryClaim(actionIds: readonly string[], windowId: string): string[] {
        if (this.disposed) return [];
        const granted = [...new Set(copyIn(actionIds))].filter((id) => !this.holders.has(id));
        for (const id of granted) this.holders.set(id, windowId);
        if (granted.length > 0) this.changed();
        return granted;
    }

    /** Free the ids of `actionIds` that window `windowId` holds. */
    release(actionIds: readonly string[], windowId: string): void {
        let freed = false;
        for (const id of actionIds) {
            if (this.holders.get(id) !== windowId) continue;
            this.holders.delete(id);
            freed = true;
        }
        if (freed) this.changed();
    }

    /** The claimed action ids, for a window that opens. */
    held(): string[] {
        return [...this.holders.keys()];
    }

    /** Window `windowId` closed: everything it holds is freed. */
    windowDetached(windowId: string): void {
        this.release([...this.holders].filter(([, holder]) => holder === windowId).map(([id]) => id), windowId);
    }

    /** The account changed: every claim is freed. */
    clear(): void {
        if (this.holders.size === 0) return;
        this.holders.clear();
        this.changed();
    }

    /** The instance shuts down: every claim is freed, and none is granted any more. */
    dispose(): void {
        this.disposed = true;
        this.clear();
    }

    private changed(): void {
        this.publish(this.held());
    }
}

let fallback: ActionClaims | null = null;

/** The instance's action claims. A host with no run registry keeps its own. */
export function actionClaims(): ActionClaims {
    return Zotero.Beaver?.agentRuns?.actionClaims ?? (fallback ??= new ActionClaims());
}
