export interface ThreadClaim {
    readonly generation: number;
    /** The run session holding the claim (`session:<id>`); its claims end with it (`detach`). */
    readonly ownerId: string;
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
    claims: ThreadClaim[];
    history: Record<string, number>;
    deleted: string[];
}

/** Synchronous local admission. Backend admission remains authoritative across devices. */
export class ThreadPresence {
    private generation = 0;
    private sequence = 0;
    private claims = new Map<string, ThreadClaim>();
    private history = new Map<string, number>();
    private deleted = new Set<string>();
    /** Chats being deleted, by reservation token: no new claim on them. */
    private deleting = new Map<string, number>();
    /** Waiters for the end of each chat's deletion (`deletionEnded`). */
    private deletionWaiters = new Map<string, Array<() => void>>();
    private listeners = new Set<(snapshot: ThreadPresenceSnapshot) => void>();

    /**
     * `holderEnded` reports a run session that has left the registry: its
     * claims stop counting and a late claim from it is refused.
     */
    constructor(private readonly holderEnded: (holder: string) => boolean = () => false) {}

    getSnapshot(): ThreadPresenceSnapshot {
        return {
            claims: [...this.claims.values()].map((value) => ({ ...value })),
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
        for (const threadId of [...this.deletionWaiters.keys()]) this.wakeDeletionWaiters(threadId);
        this.publish();
    }
    claim(
        ownerId: string,
        threadId: string,
        generation: number,
    ): ThreadClaim | null {
        if (
            generation !== this.generation ||
            this.holderEnded(ownerId) ||
            this.deleted.has(threadId) ||
            this.deleting.has(threadId) ||
            this.claims.has(threadId)
        )
            return null;
        const claim = {
            ownerId,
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
    isClaimed(threadId: string): boolean {
        return this.claims.has(threadId);
    }
    /**
     * Reserve `threadId` for deletion: no new claim until `endDeletion`; a claim
     * already held stays until released. Null when a deletion is already under
     * way or the account changed. Not tied to a window, so the deletion
     * continues if the requesting window closes.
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
    /** End a deletion, successful or not; the chat is claimable again unless deleted. */
    endDeletion(reservation: DeletionReservation): void {
        if (!this.holdsDeletion(reservation)) return;
        this.deleting.delete(reservation.threadId);
        this.wakeDeletionWaiters(reservation.threadId);
    }
    /**
     * Resolves once no delete of `threadId` is under way: at once if none is,
     * else when it ends, successful or not (`isDeleted` tells which).
     */
    deletionEnded(threadId: string): Promise<void> {
        if (!this.deleting.has(threadId)) return Promise.resolve();
        return new Promise((resolve) => {
            this.deletionWaiters.set(threadId, [...(this.deletionWaiters.get(threadId) ?? []), resolve]);
        });
    }
    private wakeDeletionWaiters(threadId: string): void {
        const waiters = this.deletionWaiters.get(threadId) ?? [];
        this.deletionWaiters.delete(threadId);
        for (const wake of waiters) wake();
    }
    owns(claim: ThreadClaim): boolean {
        return (
            claim.generation === this.generation &&
            !this.holderEnded(claim.ownerId) &&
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
    /** Drop every claim `ownerId` holds. */
    detach(ownerId: string): void {
        let changed = false;
        for (const [id, claim] of this.claims) {
            if (claim.ownerId !== ownerId) continue;
            this.claims.delete(id);
            this.history.set(id, (this.history.get(id) ?? 0) + 1);
            changed = true;
        }
        if (changed) this.publish();
    }
    dispose(): void {
        this.listeners.clear();
        this.claims.clear();
        this.history.clear();
        this.deleted.clear();
        this.deleting.clear();
    }
}
