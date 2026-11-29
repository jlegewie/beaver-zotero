export interface ThreadClaim {
    readonly generation: number;
    /** Who holds the claim: a run session (`session:<id>`). Its claims end when it ends (`detach`). */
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
    private listeners = new Set<(snapshot: ThreadPresenceSnapshot) => void>();

    /**
     * `holderEnded` tells whether a holder has ended (a run session that left
     * its registry): its claims no longer count, and a late claim from its
     * work still settling is refused.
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
    /** `ownerId` ended: its claims go. */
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
