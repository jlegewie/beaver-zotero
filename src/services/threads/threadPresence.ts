export interface ThreadClaim {
    readonly generation: number;
    /** Who holds the claim: a run session (`session:<id>`). */
    readonly ownerId: string;
    /** What the claim acts for: the same run session. Its claims end when it ends (`detach`). */
    readonly windowId: string;
    readonly threadId: string;
    readonly token: number;
}
/** A chat reserved for its deletion (`reserveDeletion`). */
export interface DeletionReservation {
    readonly generation: number;
    readonly threadId: string;
    readonly token: number;
}
export interface ThreadPresenceSnapshot {
    revision: number;
    claims: ThreadClaim[];
    viewers: Array<{ windowId: string; threadId: string }>;
    history: Record<string, number>;
    deleted: string[];
}

/** Synchronous local admission. Backend admission remains authoritative across devices. */
export class ThreadPresence {
    private generation = 0;
    private sequence = 0;
    private revision = 0;
    private claims = new Map<string, ThreadClaim>();
    private viewers = new Map<string, string>();
    private history = new Map<string, number>();
    private deleted = new Set<string>();
    /** Chats being deleted, by reservation token: no new claim on them. */
    private deleting = new Map<string, number>();
    private listeners = new Set<(snapshot: ThreadPresenceSnapshot) => void>();
    /**
     * Windows and claim holders that detached: a late view or claim of theirs
     * (from work of theirs still settling) is refused. A holder whose end
     * `holderEnded` reports is not recorded here: its creator refuses for it,
     * so a run session that ended adds nothing that lasts.
     */
    private closed = new Set<string>();

    /** `holderEnded` tells whether a holder ended without a record here (a run session's). */
    constructor(private readonly holderEnded: (holder: string) => boolean = () => false) {}

    private isClosed(holder: string): boolean {
        return this.closed.has(holder) || this.holderEnded(holder);
    }

    getSnapshot(): ThreadPresenceSnapshot {
        return {
            revision: this.revision,
            claims: [...this.claims.values()].map((value) => ({ ...value })),
            viewers: [...this.viewers].map(([windowId, threadId]) => ({
                windowId,
                threadId,
            })),
            history: Object.fromEntries(this.history),
            deleted: [...this.deleted],
        };
    }
    subscribe(
        listener: (snapshot: ThreadPresenceSnapshot) => void,
    ): () => void {
        this.listeners.add(listener);
        listener(this.getSnapshot());
        return () => {
            this.listeners.delete(listener);
        };
    }
    private publish(): void {
        this.revision++;
        for (const listener of [...this.listeners]) {
            try {
                listener(this.getSnapshot());
            } catch (error) {
                Zotero.logError(error as Error);
            }
        }
    }
    reset(generation: number): void {
        if (generation === this.generation) return;
        this.generation = generation;
        this.claims.clear();
        this.history.clear();
        this.deleted.clear();
        this.deleting.clear();
        this.viewers.clear();
        this.publish();
    }
    view(windowId: string, threadId: string | null): void {
        if (this.isClosed(windowId)) return;
        if (threadId === (this.viewers.get(windowId) ?? null)) return;
        if (threadId) this.viewers.set(windowId, threadId);
        else this.viewers.delete(windowId);
        this.publish();
    }
    claim(
        windowId: string,
        threadId: string,
        generation: number,
        ownerId: string = windowId,
    ): ThreadClaim | null {
        if (
            generation !== this.generation ||
            this.isClosed(windowId) ||
            this.deleted.has(threadId) ||
            this.deleting.has(threadId) ||
            this.claims.has(threadId)
        )
            return null;
        const claim = {
            ownerId,
            windowId,
            threadId,
            generation,
            token: ++this.sequence,
        };
        this.claims.set(threadId, claim);
        this.publish();
        return { ...claim };
    }
    /** Whether `threadId` was deleted in this account's session of the instance. */
    isDeleted(threadId: string): boolean {
        return this.deleted.has(threadId);
    }
    /** Whether a delete of `threadId` is under way (`reserveDeletion`). */
    isBeingDeleted(threadId: string): boolean {
        return this.deleting.has(threadId);
    }
    /** Whether someone holds a claim on `threadId`. */
    isClaimed(threadId: string): boolean {
        return this.claims.has(threadId);
    }
    /**
     * Reserve `threadId` for its deletion: from now until `endDeletion`, no one
     * claims it. A claim already held stays until released. Null when it is
     * being deleted already, or the account changed. Not tied to a window: a
     * deletion goes on when the window that asked for it closes.
     */
    reserveDeletion(threadId: string, generation: number): DeletionReservation | null {
        if (generation !== this.generation || this.deleting.has(threadId)) return null;
        const reservation = { generation, threadId, token: ++this.sequence };
        this.deleting.set(threadId, reservation.token);
        return reservation;
    }
    /** Whether `reservation` still holds its chat for deletion. */
    holdsDeletion(reservation: DeletionReservation): boolean {
        return reservation.generation === this.generation
            && this.deleting.get(reservation.threadId) === reservation.token;
    }
    /** The deletion ended, done or not: the chat may be claimed again unless it was deleted. */
    endDeletion(reservation: DeletionReservation): void {
        if (this.holdsDeletion(reservation)) this.deleting.delete(reservation.threadId);
    }
    owns(claim: ThreadClaim): boolean {
        return (
            claim.generation === this.generation &&
            !this.isClosed(claim.windowId) &&
            this.claims.get(claim.threadId)?.token === claim.token
        );
    }
    /** Bind a provisional chat without ever aliasing another window's draft. */
    bind(claim: ThreadClaim, threadId: string): ThreadClaim | null {
        if (!this.owns(claim) || this.deleted.has(threadId)) return null;
        if (claim.threadId === threadId) return claim;
        if (this.claims.has(threadId)) return null;
        this.claims.delete(claim.threadId);
        const bound = { ...claim, threadId };
        this.claims.set(threadId, bound);
        this.publish();
        return { ...bound };
    }
    release(claim: ThreadClaim): void {
        if (!this.owns(claim)) return;
        this.claims.delete(claim.threadId);
        this.invalidate(claim.threadId);
    }
    invalidate(threadId: string, deleted = false): void {
        if (deleted) {
            this.deleted.add(threadId);
            this.claims.delete(threadId);
        }
        this.history.set(threadId, (this.history.get(threadId) ?? 0) + 1);
        this.publish();
    }
    detach(windowId: string): void {
        if (!this.holderEnded(windowId)) this.closed.add(windowId);
        this.viewers.delete(windowId);
        for (const [id, claim] of this.claims) {
            if (claim.windowId !== windowId) continue;
            this.claims.delete(id);
            this.history.set(id, (this.history.get(id) ?? 0) + 1);
        }
        this.publish();
    }
    dispose(): void {
        this.listeners.clear();
        this.claims.clear();
        this.viewers.clear();
        this.history.clear();
        this.deleted.clear();
        this.deleting.clear();
        this.closed.clear();
    }
}
