import { beforeEach, describe, expect, it, vi } from "vitest";
import { ThreadPresence } from "../../../src/services/threads/threadPresence";

let presence: ThreadPresence;
beforeEach(() => {
    presence = new ThreadPresence();
    presence.reset(3);
});
describe("instance thread admission", () => {
    it("tells waiters when a chat's delete ends, whatever its outcome, and at once when none is under way", async () => {
        const presence = new ThreadPresence();
        presence.reset(1);
        let ended = false;
        await presence.deletionEnded("t");
        const reservation = presence.reserveDeletion("t", 1)!;
        void presence.deletionEnded("t").then(() => { ended = true; });
        await Promise.resolve();
        expect(ended).toBe(false);
        presence.endDeletion(reservation);
        await Promise.resolve();
        expect(ended).toBe(true);
        // An account change ends every delete under way.
        presence.reserveDeletion("u", 1);
        let reset = false;
        void presence.deletionEnded("u").then(() => { reset = true; });
        presence.reset(2);
        await Promise.resolve();
        expect(reset).toBe(true);
    });
    it("admits exactly one simultaneous writer", async () => {
        const claims = await Promise.all(
            ["a", "b"].map((id) =>
                Promise.resolve().then(() => presence.claim(id, "thread", 3)),
            ),
        );
        expect(claims.filter(Boolean)).toHaveLength(1);
        for (const phase of [
            "prepare",
            "connect",
            "approval",
            "question",
            "credit",
            "batch",
            "continuation",
            "finalization",
        ]) {
            expect(presence.claim("b", "thread", 3), phase).toBeNull();
        }
    });
    it("records a claim as its holder's, and ends it when the holder detaches", () => {
        const claim = presence.claim("session:s1", "t", 3)!;
        expect(presence.getSnapshot().claims).toEqual([expect.objectContaining({ ownerId: "session:s1", threadId: "t" })]);
        presence.detach("session:s1");
        expect(presence.owns(claim)).toBe(false);
        expect(presence.claim("session:s2", "t", 3)?.ownerId).toBe("session:s2");
    });
    it("never lets a stale completion release a successor", () => {
        const first = presence.claim("a", "t", 3)!;
        presence.release(first);
        const next = presence.claim("b", "t", 3)!;
        presence.release(first);
        expect(presence.owns(next)).toBe(true);
        expect(presence.getSnapshot().history.t).toBe(1);
    });
    it("binds distinct provisional drafts and refuses a colliding server identity", () => {
        const a = presence.claim("a", "draft:a", 3)!;
        const b = presence.claim("b", "draft:b", 3)!;
        const bound = presence.bind(a, "t")!;
        expect(presence.bind(b, "t")).toBeNull();
        expect(presence.owns(bound)).toBe(true);
        expect(presence.owns(b)).toBe(true);
    });
    it("revokes closing and deleted owners before publishing; reset rejects prior accounts", () => {
        const claim = presence.claim("a", "t", 3)!;
        const observations: boolean[] = [];
        presence.subscribe(() => observations.push(presence.owns(claim)));
        presence.detach("a");
        expect(observations.at(-1)).toBe(false);
        const next = presence.claim("b", "t", 3)!;
        presence.invalidate("t", true);
        expect(presence.owns(next)).toBe(false);
        expect(presence.claim("b", "t", 3)).toBeNull();
        presence.reset(4);
        expect(presence.claim("b", "t", 3)).toBeNull();
        expect(presence.claim("b", "t", 4)).not.toBeNull();
    });
    it("isolates independent renderer modules and atom identities against one instance", async () => {
        (Zotero as any).Beaver = {
            presence,
            threads: { invalidateViews: vi.fn() },
        };
        const session = (id: string) => ({ id, writerLease: undefined, ended: false }) as any;
        vi.resetModules();
        const firstAtoms = await import("@beaver/agent-core/run-state/atoms");
        vi.resetModules();
        const secondAtoms = await import("@beaver/agent-core/run-state/atoms");
        expect(firstAtoms.currentThreadIdAtom).not.toBe(
            secondAtoms.currentThreadIdAtom,
        );
        // Each session holds its own lease, through one module.
        const writer = await import("../../../src/services/agentRuns/threadWriter");
        const a = session("a");
        const b = session("b");
        const lease = writer.acquireWriter(a, "t", 3)!;
        expect(writer.acquireWriter(b, "t", 3)).toBeNull();
        expect(writer.currentWriter(b)).toBeUndefined();
        writer.releaseWriter(a, lease);
        const successor = writer.acquireWriter(b, "t", 3)!;
        writer.releaseWriter(a, lease);
        expect(writer.ownsWriter(b, successor)).toBe(true);
        // A session's claim ends with the session, not with a window.
        presence.detach("b");
        expect(writer.ownsWriter(b, successor)).toBe(true);
        presence.detach("session:b");
        expect(writer.ownsWriter(b, successor)).toBe(false);
    });

    it("refuses the claims of a holder that ended, and its late claims", () => {
        const ended = new Set<string>();
        const bounded = new ThreadPresence((holder) => ended.has(holder));
        bounded.reset(3);
        const claim = bounded.claim("session:s1", "t1", 3)!;
        ended.add("session:s1");
        bounded.detach("session:s1");
        expect(bounded.getSnapshot().claims).toEqual([]);
        expect(bounded.owns(claim)).toBe(false);
        expect(bounded.claim("session:s1", "t2", 3)).toBeNull();
    });
});
