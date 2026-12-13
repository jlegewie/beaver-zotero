import { beforeEach, describe, expect, it, vi } from "vitest";
const api = vi.hoisted(() => ({
    getPaginatedThreads: vi.fn(),
    searchThreads: vi.fn(),
    findThreadsByItem: vi.fn(),
    unstarThread: vi.fn(),
    getStarredThreads: vi.fn(),
    renameThread: vi.fn(),
    deleteThread: vi.fn(),
    starThread: vi.fn(),
    getThread: vi.fn(),
}));
vi.mock("@beaver/agent-core/transport/threadService", async (importOriginal) => ({
    ...await importOriginal<typeof import("@beaver/agent-core/transport/threadService")>(),
    threadService: api,
    PIN_RECONCILE_TIMEOUT_MS: 100,
}));
import { MAX_IDLE_THREAD_VIEWS, ThreadRepository, resolveThreadView, threadViewKey } from "../../../src/services/threads/threadRepository";
import { ThreadPresence } from "../../../src/services/threads/threadPresence";
import { ApiError } from "@beaver/agent-core/types/apiErrors";
const row = (name = "old") => ({
    id: "t",
    name,
    created_at: "2026-09-01",
    updated_at: "2026-09-02",
    starred: false,
});
const entity = {
    id: "t",
    name: "old",
    createdAt: "2026-09-01",
    updatedAt: "2026-09-02",
    isPinned: false,
};
const params = { key: "u|all", query: "", includeOtherCount: false };
const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => {
        resolve = r;
    });
    return { promise, resolve };
};
let repo: ThreadRepository;
beforeEach(() => {
    vi.clearAllMocks();
    repo = new ThreadRepository();
    (Zotero as any).Beaver = { threads: repo, presence: new ThreadPresence() };
});
describe("shared thread cache", () => {
    it("deduplicates concurrent list loads and gives viewers independent snapshot objects", async () => {
        const pending = deferred<any>();
        api.getPaginatedThreads.mockReturnValue(pending.promise);
        let a: any, b: any;
        repo.subscribe((value) => {
            a = value;
        });
        repo.subscribe((value) => {
            b = value;
        });
        const first = repo.loadThreadPage(params);
        await repo.loadThreadPage(params);
        expect(api.getPaginatedThreads).toHaveBeenCalledOnce();
        pending.resolve({ data: [row()], next_cursor: null, has_more: false });
        await first;
        a.entities.get("t").name = "mutated";
        a.views.get(params.key).ids.length = 0;
        expect(b.entities.get("t").name).toBe("old");
        expect(repo.getSnapshot().views.get(params.key)?.ids).toEqual(["t"]);
    });
    it("does not resurrect a deletion or overwrite a rename from a late list response", async () => {
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        const pending = deferred<any>();
        api.getPaginatedThreads.mockReturnValue(pending.promise);
        const load = repo.loadThreadPage(params);
        repo.patchThread("t", { name: "new" });
        pending.resolve({ data: [row()], next_cursor: null, has_more: false });
        await load;
        expect(repo.getSnapshot().entities.get("t")?.name).toBe("new");
        repo.removeThread("t");
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        expect(repo.getSnapshot().entities.has("t")).toBe(false);
    });
    it("serializes metadata mutations through settlement and ignores old-account responses", async () => {
        const first = deferred<any>();
        api.renameThread
            .mockReturnValueOnce(first.promise)
            .mockResolvedValueOnce(row("two"));
        const one = repo.renameThread("t", "one");
        const two = repo.renameThread("t", "two");
        await vi.waitFor(() =>
            expect(api.renameThread).toHaveBeenCalledTimes(1),
        );
        first.resolve(row("one"));
        await one;
        await two;
        expect(repo.getSnapshot().entities.get("t")?.name).toBe("two");
        const late = deferred<any>();
        api.renameThread.mockReturnValue(late.promise);
        const operation = repo.renameThread("t", "late");
        await vi.waitFor(() =>
            expect(api.renameThread).toHaveBeenCalledTimes(3),
        );
        repo.resetThreadStore();
        late.resolve(row("late"));
        await operation;
        expect(repo.getSnapshot().entities.size).toBe(0);
    });
    it("gives up a delete the server never answers, and lets the chat be deleted again", async () => {
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        const timeout = Object.assign(new Error("Request timed out"), { name: "RequestTimeoutError" });
        // The request's deadline ends it (`ThreadService`); the stand-in fails as it would.
        api.deleteThread.mockRejectedValueOnce(timeout);
        await expect(repo.deleteThread("t", "a", 0)).rejects.toBe(timeout);
        // Nothing holds the chat: no reservation, no queued metadata write.
        expect(Zotero.Beaver.presence.reserveDeletion("t", 0)).not.toBeNull();
        expect((repo as any).mutationTails.size).toBe(0);
    });
    it("rejects a deletion while another window owns the writer claim", async () => {
        Zotero.Beaver.presence.claim("a", "t", 0);
        await expect(repo.deleteThread("t", "b", 0)).rejects.toMatchObject({
            code: "thread_busy",
        });
        expect(api.deleteThread).not.toHaveBeenCalled();
    });
    it("reconciles a confirmed deletion after its requesting window closes", async () => {
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        const pending = deferred<void>();
        api.deleteThread.mockReturnValue(pending.promise);
        const operation = repo.deleteThread("t", "a", 0);
        await vi.waitFor(() => expect(api.deleteThread).toHaveBeenCalledWith("t"));
        Zotero.Beaver.presence.detach("a");
        pending.resolve();
        await operation;

        expect(repo.getSnapshot().entities.has("t")).toBe(false);
        expect(Zotero.Beaver.presence.getSnapshot().deleted).toContain("t");
        expect(Zotero.Beaver.presence.claim("b", "t", 0)).toBeNull();
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        expect(repo.getSnapshot().entities.has("t")).toBe(false);
    });
    describe("deleting a chat that is still responding", () => {
        const busy = Object.assign(new Error("busy"), { code: "thread_busy" });
        /** A run session holding its claim on the chat until it is stopped. */
        const respondingChat = () => {
            const presence = Zotero.Beaver.presence;
            const sessionClaim = presence.claim("session:s1", "t", 0)!;
            const agentRuns = {
                stopForDeletion: vi.fn(async () => {
                    presence.release(sessionClaim);
                    return true;
                }),
                chatDeleted: vi.fn(),
                giveUpMessages: vi.fn(),
                isShutDown: () => false,
            };
            const publish = vi.fn();
            Object.assign(Zotero.Beaver, { agentRuns, runtime: { publish } });
            repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
            return { agentRuns, publish };
        };

        it("stops it first, then deletes it once the server has ended the response", async () => {
            const { agentRuns, publish } = respondingChat();
            // The server is still ending the stopped response at first.
            api.deleteThread.mockRejectedValueOnce(busy).mockResolvedValueOnce(undefined);

            await repo.deleteThread("t", "a", 0);

            expect(agentRuns.stopForDeletion).toHaveBeenCalledWith("t");
            expect(agentRuns.stopForDeletion.mock.invocationCallOrder[0]).toBeLessThan(api.deleteThread.mock.invocationCallOrder[0]);
            expect(api.deleteThread).toHaveBeenCalledTimes(2);
            expect(repo.getSnapshot().entities.has("t")).toBe(false);
            expect(Zotero.Beaver.presence.getSnapshot().deleted).toEqual(["t"]);
            // What the instance kept of the chat goes, and every window leaves it.
            expect(agentRuns.chatDeleted).toHaveBeenCalledWith("t", expect.objectContaining({ deletedHere: expect.any(Boolean) }));
            expect(publish).toHaveBeenCalledWith("threads:deleted", { threadId: "t", deletedHere: true });
        });

        it("lets no one start writing to it while it is deleted, also once the asking window closed", async () => {
            const { agentRuns } = respondingChat();
            const pending = deferred<void>();
            api.deleteThread.mockReturnValue(pending.promise);
            const operation = repo.deleteThread("t", "a", 0);
            // Reserved before the stop releases the session's claim.
            expect(Zotero.Beaver.presence.claim("b", "t", 0)).toBeNull();
            await vi.waitFor(() => expect(api.deleteThread).toHaveBeenCalled());
            Zotero.Beaver.presence.detach("a");
            expect(Zotero.Beaver.presence.claim("b", "t", 0)).toBeNull();
            // A second delete of the same chat is refused.
            await expect(repo.deleteThread("t", "b", 0)).rejects.toMatchObject({ code: "thread_busy" });

            pending.resolve();
            await operation;
            expect(agentRuns.chatDeleted).toHaveBeenCalledWith("t", expect.objectContaining({ deletedHere: expect.any(Boolean) }));
            expect(repo.getSnapshot().entities.has("t")).toBe(false);
        });

        it("gives up with thread_busy when the server never ends the response", async () => {
            vi.useFakeTimers();
            try {
                const { agentRuns } = respondingChat();
                api.deleteThread.mockRejectedValue(busy);
                const operation = repo.deleteThread("t", "a", 0);
                const outcome = expect(operation).rejects.toMatchObject({ code: "thread_busy" });
                await vi.advanceTimersByTimeAsync(31_000);
                await outcome;
                expect(repo.getSnapshot().entities.has("t")).toBe(true);
                expect(agentRuns.chatDeleted).not.toHaveBeenCalled();
                // The chat is free again.
                expect(Zotero.Beaver.presence.claim("b", "t", 0)).not.toBeNull();
            } finally {
                vi.useRealTimers();
            }
        });

        it("waits for a retry still committing its removal to let go of the chat, then deletes it", async () => {
            vi.useFakeTimers();
            try {
                const presence = Zotero.Beaver.presence;
                const sessionClaim = presence.claim("session:s1", "t", 0)!;
                // The Stop is held until the retry's removal has committed.
                const agentRuns = { stopForDeletion: vi.fn(async () => true), chatDeleted: vi.fn(), giveUpMessages: vi.fn(), isShutDown: () => false };
                Object.assign(Zotero.Beaver, { agentRuns, runtime: { publish: vi.fn() } });
                repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
                api.deleteThread.mockResolvedValue(undefined);

                const operation = repo.deleteThread("t", "a", 0);
                await vi.advanceTimersByTimeAsync(8_000);
                expect(api.deleteThread).not.toHaveBeenCalled();
                presence.release(sessionClaim);
                await vi.advanceTimersByTimeAsync(500);
                await operation;

                expect(api.deleteThread).toHaveBeenCalledOnce();
                expect(agentRuns.chatDeleted).toHaveBeenCalledWith("t", expect.objectContaining({ deletedHere: expect.any(Boolean) }));
            } finally {
                vi.useRealTimers();
            }
        });

        it("waits for the server to end a response a Stop just ended, though nothing runs here any more", async () => {
            // The registry reports the Stop asked of the chat's session just before.
            const agentRuns = { stopForDeletion: vi.fn(async () => true), chatDeleted: vi.fn(), giveUpMessages: vi.fn(), isShutDown: () => false };
            Object.assign(Zotero.Beaver, { agentRuns, runtime: { publish: vi.fn() } });
            repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
            api.deleteThread.mockRejectedValueOnce(busy).mockResolvedValueOnce(undefined);

            await repo.deleteThread("t", "a", 0);

            expect(api.deleteThread).toHaveBeenCalledTimes(2);
            expect(agentRuns.chatDeleted).toHaveBeenCalledWith("t", expect.objectContaining({ deletedHere: expect.any(Boolean) }));
        });

        it("does not wait on a chat that responds on another device", async () => {
            const agentRuns = { stopForDeletion: vi.fn(async () => false), chatDeleted: vi.fn(), giveUpMessages: vi.fn(), isShutDown: () => false };
            Object.assign(Zotero.Beaver, { agentRuns, runtime: { publish: vi.fn() } });
            api.deleteThread.mockRejectedValue(busy);

            await expect(repo.deleteThread("t", "a", 0)).rejects.toMatchObject({ code: "thread_busy" });
            expect(api.deleteThread).toHaveBeenCalledOnce();
        });

        it("counts a chat another window found gone while the delete waited as deleted", async () => {
            const { agentRuns, publish } = respondingChat();
            // A rename queued before the delete is still on its way.
            const rename = deferred<any>();
            api.renameThread.mockReturnValue(rename.promise);
            const renaming = repo.renameThread("t", "new").catch(() => {});
            const operation = repo.deleteThread("t", "a", 0);
            await vi.waitFor(() => expect(agentRuns.stopForDeletion).toHaveBeenCalled());
            // Another window's fetch reports the chat gone.
            repo.markThreadDeleted("t");
            rename.resolve(row("new"));
            await renaming;

            await operation;
            expect(api.deleteThread).not.toHaveBeenCalled();
            expect(agentRuns.chatDeleted).toHaveBeenCalledWith("t", expect.objectContaining({ deletedHere: expect.any(Boolean) }));
            expect(publish).toHaveBeenCalledWith("threads:deleted", { threadId: "t", deletedHere: false });
        });

        it("counts a chat the server no longer has as deleted", async () => {
            const { agentRuns, publish } = respondingChat();
            api.deleteThread.mockRejectedValue(Object.assign(new Error("gone"), { code: "thread_not_found", status: 404 }));

            await repo.deleteThread("t", "a", 0);

            expect(repo.getSnapshot().entities.has("t")).toBe(false);
            expect(agentRuns.chatDeleted).toHaveBeenCalledWith("t", expect.objectContaining({ deletedHere: expect.any(Boolean) }));
            // Another device deleted it first: a window's message box hears so.
            expect(publish).toHaveBeenCalledWith("threads:deleted", { threadId: "t", deletedHere: false });
        });
    });
    it("does not apply an old-account deletion to the replacement cache", async () => {
        const pending = deferred<void>();
        api.deleteThread.mockReturnValue(pending.promise);
        const operation = repo.deleteThread("t", "a", 0);
        await vi.waitFor(() => expect(api.deleteThread).toHaveBeenCalledWith("t"));
        repo.resetThreadStore();
        Zotero.Beaver.presence.reset(1);
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        const successor = Zotero.Beaver.presence.claim("b", "t", 1)!;
        pending.resolve();
        await operation;

        expect(repo.getSnapshot().entities.has("t")).toBe(true);
        expect(Zotero.Beaver.presence.getSnapshot().deleted).toEqual([]);
        expect(Zotero.Beaver.presence.owns(successor)).toBe(true);
    });
    it("marks a thread deleted for every viewer when a fetch reports it gone", () => {
        repo.upsertThreads({ threads: [entity, { ...entity, id: "t2" }], stamp: repo.stamp() });
        // A deletion this instance only learns of from a failed fetch.
        repo.markThreadDeleted("t2");
        expect(repo.getSnapshot().entities.has("t2")).toBe(false);
        expect(repo.getSnapshot().entities.has("t")).toBe(true);
        expect(Zotero.Beaver.presence.getSnapshot().deleted).toEqual(["t2"]);
        expect(Zotero.Beaver.presence.claim("a", "t2", 0)).toBeNull();
        // It does not come back through a late list response.
        repo.upsertThreads({ threads: [{ ...entity, id: "t2", name: "late" }], stamp: repo.stamp() });
        expect(repo.getSnapshot().entities.has("t2")).toBe(false);
    });
    it("propagates a rename to every subscriber and marks their views stale", async () => {
        api.renameThread.mockResolvedValue({ ...row("renamed") });
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        const views = new Map([[params.key, { ids: ["t"], cursor: null, hasMore: false, otherInstanceCount: null, pinnedLoadedAt: Date.now(), status: "ready" as const, error: null, loadedAt: Date.now() }]]);
        (repo as any).views = views;
        const seen: string[] = [];
        repo.subscribe((snapshot) => { seen.push(snapshot.entities.get("t")?.name ?? ""); });
        await repo.renameThread("t", "renamed");
        expect(seen.at(-1)).toBe("renamed");
        expect(repo.getSnapshot().views.get(params.key)!.loadedAt).toBeLessThan(0);
    });
    it('resets the cache and presence on account replacement, preserving same-user refresh, and never opens a realtime channel', () => {
        let notify!: (snapshot: any) => void;
        const subscribe = vi.fn();
        const account = {
            subscribe: (listener: typeof notify) => { notify = listener; listener({ generation: 0, session: null }); return vi.fn(); },
            realtime: { subscribe },
        };
        repo.start(account as any);
        notify({ generation: 1, session: { user: { id: 'u' } } });
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        const claim = Zotero.Beaver.presence.claim('a', 't', 1);
        notify({ generation: 1, session: { user: { id: 'u' }, access_token: 'refreshed' } });
        expect(repo.getSnapshot().entities.has('t')).toBe(true);
        expect(claim && Zotero.Beaver.presence.owns(claim)).toBe(true);
        notify({ generation: 2, session: { user: { id: 'other' } } });
        expect(repo.getSnapshot().entities.size).toBe(0);
        expect(Zotero.Beaver.presence.getSnapshot().claims).toEqual([]);
        expect(subscribe).not.toHaveBeenCalled();
    });

    it('loads the list every history surface starts from once per sign-in, before any list opens', async () => {
        api.getPaginatedThreads.mockResolvedValue({ data: [{ ...row(), awaiting_input: { ask_user_question: 1 } }], next_cursor: null, has_more: false });
        api.getStarredThreads.mockResolvedValue([]);
        let notify!: (snapshot: any) => void;
        repo.start({ subscribe: (listener: typeof notify) => { notify = listener; listener({ generation: 0, session: null }); return vi.fn(); } } as any);
        expect(api.getPaginatedThreads).not.toHaveBeenCalled();
        notify({ generation: 1, session: { user: { id: 'u' } } });
        await vi.waitFor(() => expect(repo.getSnapshot().entities.get('t')?.awaitingInput).toEqual({ ask_user_question: 1 }));
        expect(api.getStarredThreads).toHaveBeenCalledOnce();
        // A token refresh is the same sign-in.
        notify({ generation: 1, session: { user: { id: 'u' }, access_token: 'refreshed' } });
        expect(api.getPaginatedThreads).toHaveBeenCalledOnce();
        notify({ generation: 2, session: { user: { id: 'u' } } });
        expect(api.getPaginatedThreads).toHaveBeenCalledTimes(2);
    });

    it('dates a chat now when a response in it starts or ends here, and no server row older than that moves it back', async () => {
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        repo.touchThread('t');
        const touched = repo.getSnapshot().entities.get('t')!.updatedAt;
        expect(Date.parse(touched)).toBeGreaterThan(Date.parse('2026-09-02'));

        // The server answers before it has stored the run: the date stays.
        api.getPaginatedThreads.mockResolvedValue({ data: [row('Server name')], next_cursor: null, has_more: false });
        await repo.loadThreadPage({ ...params, force: true });
        expect(repo.getSnapshot().entities.get('t')).toMatchObject({ name: 'Server name', updatedAt: touched });

        // A later server date is the chat's; an older one answering after it
        // (another list's load) moves it back no further than the touch.
        const later = new Date(Date.parse(touched) + 1000).toISOString();
        api.getPaginatedThreads.mockResolvedValue({ data: [{ ...row(), updated_at: later }], next_cursor: null, has_more: false });
        await repo.loadThreadPage({ ...params, force: true });
        expect(repo.getSnapshot().entities.get('t')?.updatedAt).toBe(later);
        api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: null, has_more: false });
        await repo.loadThreadPage({ ...params, force: true });
        expect(repo.getSnapshot().entities.get('t')?.updatedAt).toBe(touched);

        // A chat the cache does not know is left to the list loads.
        repo.touchThread('unknown');
        expect(repo.getSnapshot().entities.has('unknown')).toBe(false);
    });

    it('lists a new chat from what the instance knows, until a list load brings the server\'s row', async () => {
        api.getPaginatedThreads.mockResolvedValue({ data: [], next_cursor: null, has_more: false });
        await repo.loadThreadPage({ ...params, key: 'u|||scoped:1:L' });
        await repo.loadThreadPage({ ...params, key: 'u||alpha|scoped:1:L', query: 'alpha' });
        repo.rememberNewChat('t', 'Count to ten');
        // In the unfiltered list too, so it stays listed once it stops responding.
        expect(repo.getSnapshot().views.get('u|||scoped:1:L')?.ids).toEqual(['t']);
        expect(repo.getSnapshot().views.get('u||alpha|scoped:1:L')?.ids).toEqual([]);
        expect(repo.getSnapshot().entities.get('t')).toMatchObject({ id: 't', name: 'Count to ten', isPinned: false, awaitingInput: null });
        // Never over a chat the cache knows, or one deleted.
        repo.rememberNewChat('t', 'other');
        expect(repo.getSnapshot().entities.get('t')?.name).toBe('Count to ten');
        repo.removeThread('gone');
        repo.rememberNewChat('gone', 'x');
        expect(repo.getSnapshot().entities.has('gone')).toBe(false);

        api.getPaginatedThreads.mockResolvedValue({ data: [row('Server name')], next_cursor: null, has_more: false });
        await repo.loadThreadPage({ ...params, force: true });
        expect(repo.getSnapshot().entities.get('t')?.name).toBe('Server name');
    });

    describe('a new chat this instance listed itself', () => {
        const scoped = 'u|||scoped:1:L';
        const all = 'u|||all';
        const page = (...ids: string[]) => ({ data: ids.map((id) => ({ ...row(), id })), next_cursor: null, has_more: false });
        const rowsOf = (key: string) => {
            const snapshot = repo.getSnapshot();
            return resolveThreadView(snapshot.views.get(key)!, snapshot.entities).map((t) => t.id).sort();
        };
        /** Page loads of both lists, started now and answered when the test says. */
        function pending() {
            const answers = { [scoped]: deferred<any>(), [all]: deferred<any>() };
            api.getPaginatedThreads.mockImplementation((_limit: number, _after: unknown, scope: unknown) =>
                (scope ? answers[scoped] : answers[all]).promise);
            const loads = {
                [scoped]: repo.loadThreadPage({ ...params, key: scoped, scope: { zoteroUserId: '1', zoteroLocalId: 'L' }, force: true }),
                [all]: repo.loadThreadPage({ ...params, key: all, force: true }),
            };
            return async (key: string, ...ids: string[]) => {
                answers[key].resolve(page(...ids));
                await loads[key];
            };
        }

        it('stays in every unfiltered list whatever the page loads answer, in either order', async () => {
            for (const order of [[scoped, all], [all, scoped]]) {
                repo = new ThreadRepository();
                (Zotero as any).Beaver = { threads: repo, presence: new ThreadPresence() };
                // Requested before the chat was listed: neither answer has it.
                const before = pending();
                repo.rememberNewChat('new', 'Count to ten');
                for (const key of order) await before(key, 'old');
                expect(rowsOf(scoped)).toEqual(['new', 'old']);
                expect(rowsOf(all)).toEqual(['new', 'old']);
                // One requested after, which has it, then one requested before, which has not.
                const after = pending();
                await after(order[1], 'new', 'old');
                await after(order[0], 'old');
                expect(rowsOf(scoped)).toEqual(['new', 'old']);
                expect(rowsOf(all)).toEqual(['new', 'old']);
            }
        });

        it('stays when one list\'s load, requested after it was listed, answers before another list\'s older load', async () => {
            for (const [older, newer] of [[scoped, all], [all, scoped]]) {
                repo = new ThreadRepository();
                (Zotero as any).Beaver = { threads: repo, presence: new ThreadPresence() };
                const start = (key: string) => {
                    const answer = deferred<any>();
                    api.getPaginatedThreads.mockReturnValueOnce(answer.promise);
                    const load = repo.loadThreadPage({ ...params, key, scope: key === scoped ? { zoteroUserId: '1', zoteroLocalId: 'L' } : undefined, force: true });
                    return async (...ids: string[]) => { answer.resolve(page(...ids)); await load; };
                };
                const olderLoad = start(older);
                repo.rememberNewChat('new', 'Count to ten');
                const newerLoad = start(newer);
                await newerLoad('new', 'old');
                await olderLoad('old');
                expect(rowsOf(scoped)).toEqual(['new', 'old']);
                expect(rowsOf(all)).toEqual(['new', 'old']);
            }
        });

        it('stays in another list when one list\'s load brought the chat before the server named it here', async () => {
            const loads = pending();
            // One list's load already has the chat; the other's does not.
            await loads(all, 'new', 'old');
            repo.rememberNewChat('new', 'Count to ten');
            await loads(scoped, 'old');
            expect(rowsOf(scoped)).toEqual(['new', 'old']);
            expect(rowsOf(all)).toEqual(['new', 'old']);
        });

        it('is gone once deleted, also when a page load answers with it afterwards', async () => {
            repo.rememberNewChat('new', 'Count to ten');
            const loads = pending();
            repo.removeThread('new');
            await loads(scoped, 'old');
            await loads(all, 'new', 'old');
            expect(rowsOf(scoped)).toEqual(['old']);
            expect(rowsOf(all)).toEqual(['old']);
            expect(repo.getSnapshot().views.get(scoped)?.ids).toEqual(['old']);
        });

        it('is forgotten when the account changes', async () => {
            repo.rememberNewChat('new', 'Count to ten');
            repo.resetThreadStore();
            const loads = pending();
            await loads(scoped, 'old');
            expect(repo.getSnapshot().views.get(scoped)?.ids).toEqual(['old']);
        });

        it('leaves searches alone', async () => {
            repo.rememberNewChat('new', 'Count to ten');
            api.getPaginatedThreads.mockResolvedValue(page('old'));
            (api as any).searchThreads = vi.fn(async () => page('old'));
            await repo.loadThreadPage({ ...params, key: 'u||alpha|all', query: 'alpha', force: true });
            expect(repo.getSnapshot().views.get('u||alpha|all')?.ids).toEqual(['old']);
        });
    });

    it('records what a chat\'s run parked on when it ends here, and leaves a chat it does not know alone', () => {
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
        const seen: unknown[] = [];
        repo.subscribe((snapshot) => { seen.push(snapshot.entities.get('t')?.awaitingInput ?? null); });
        seen.length = 0;
        repo.setAwaitingInput('t', { agent_action_approval: 2 });
        repo.setAwaitingInput('t', { agent_action_approval: 2 });
        repo.setAwaitingInput('t', null);
        expect(seen).toEqual([{ agent_action_approval: 2 }, null]);
        repo.setAwaitingInput('unknown', { agent_action_approval: 1 });
        expect(repo.getSnapshot().entities.has('unknown')).toBe(false);
    });

    it.each([
        ['its metadata is read', (r: any) => r.getThread('t')],
        ['it is renamed', (r: any) => r.renameThread('t', 'new')],
        ['it is pinned', (r: any) => r.setThreadPinned({ threadId: 't', pinned: true })],
    ])('records a chat the server answers 404 for when %s as deleted', async (_case, request) => {
        const gone = Object.assign(new Error('Not Found'), { status: 404, statusText: 'Not Found' });
        api.getThread.mockRejectedValue(gone);
        api.renameThread.mockRejectedValue(gone);
        api.starThread.mockRejectedValue(gone);
        repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });

        await Promise.resolve(request(repo)).catch(() => {});

        expect(repo.getSnapshot().entities.has('t')).toBe(false);
        expect(Zotero.Beaver.presence.isDeleted('t')).toBe(true);
    });

    describe('a chat waiting for the user that the server no longer lists (deleted on another device)', () => {
        const waiting = (id: string, updatedAt: string) => ({ ...entity, id, updatedAt, awaitingInput: { ask_user_question: 1 } });
        const awaiting = (id: string) => repo.getSnapshot().entities.get(id)?.awaitingInput ?? null;

        it('stops waiting once a first page that reaches back past it comes without it', async () => {
            repo.upsertThreads({ threads: [waiting('gone', '2026-09-05'), waiting('older', '2026-08-01')], stamp: repo.stamp() });
            api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: 't', has_more: true });

            await repo.loadThreadPage({ ...params, force: true });
            expect(awaiting('gone')).toBeNull();
            // Older than the page's oldest row: it may be on a later page.
            expect(awaiting('older')).toEqual({ ask_user_question: 1 });

            // The whole list in one page: every chat it does not have is gone.
            api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: null, has_more: false });
            await repo.loadThreadPage({ ...params, force: true });
            expect(awaiting('older')).toBeNull();
        });

        it('places a chat dated here by the server\'s date, which ranks it past a first page', async () => {
            repo.upsertThreads({ threads: [waiting('older', '2026-08-01')], stamp: repo.stamp() });
            // Dated here after the page's oldest row.
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date('2026-10-01'));
            try {
                repo.touchThread('older');
            } finally {
                vi.useRealTimers();
            }
            const touched = repo.getSnapshot().entities.get('older')!.updatedAt;
            api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: 't', has_more: true });

            await repo.loadThreadPage({ ...params, force: true });
            // Newer here than the page's oldest row, yet on a later page for the server.
            expect(awaiting('older')).toEqual({ ask_user_question: 1 });

            // The whole list in one page: gone, and still dated as it was here.
            api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: null, has_more: false });
            await repo.loadThreadPage({ ...params, force: true });
            expect(repo.getSnapshot().entities.get('older')).toMatchObject({ awaitingInput: null, updatedAt: touched });
        });

        it('is left alone by a search, and by a page that returns it', async () => {
            repo.upsertThreads({ threads: [waiting('gone', '2026-09-05')], stamp: repo.stamp() });
            api.searchThreads = vi.fn().mockResolvedValue({ data: [row()], next_cursor: null, has_more: false });
            await repo.loadThreadPage({ ...params, key: 'u|search', query: 'old', force: true });
            expect(awaiting('gone')).toEqual({ ask_user_question: 1 });

            api.getPaginatedThreads.mockResolvedValue({ data: [{ ...row(), id: 'gone', updated_at: '2026-09-05', awaiting_input: { ask_user_question: 1 } }], next_cursor: null, has_more: false });
            await repo.loadThreadPage({ ...params, force: true });
            expect(awaiting('gone')).toEqual({ ask_user_question: 1 });
        });

        it('clears a chat started here once a page has returned it, then no longer does', async () => {
            vi.useFakeTimers();
            try {
                repo.rememberNewChat('mine', 'Mine');
                api.getPaginatedThreads.mockResolvedValue({ data: [{ ...row(), id: 'mine', updated_at: '2026-09-05' }], next_cursor: null, has_more: false });
                await repo.loadThreadPage({ ...params, force: true });
                repo.setAwaitingInput('mine', { ask_user_question: 1 });
                vi.advanceTimersByTime(16_000);
                // Deleted on another device.
                api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: null, has_more: false });
                await repo.loadThreadPage({ ...params, force: true });
                expect(awaiting('mine')).toBeNull();
            } finally {
                vi.useRealTimers();
            }
        });

        it('clears a chat started here that a later page returned, once a first page no longer does', async () => {
            vi.useFakeTimers();
            try {
                api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: 't', has_more: true });
                await repo.loadThreadPage({ ...params, force: true });
                repo.rememberNewChat('mine', 'Mine');
                api.getPaginatedThreads.mockResolvedValue({ data: [{ ...row(), id: 'mine', updated_at: '2026-09-05' }], next_cursor: null, has_more: false });
                await repo.loadMoreThreads({ key: params.key, query: '' });
                repo.setAwaitingInput('mine', { ask_user_question: 1 });
                vi.advanceTimersByTime(16_000);
                api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: null, has_more: false });
                await repo.loadThreadPage({ ...params, force: true });
                expect(awaiting('mine')).toBeNull();
            } finally {
                vi.useRealTimers();
            }
        });

        it('is left alone while its parked cards were just set here', async () => {
            repo.upsertThreads({ threads: [{ ...entity, id: 'parked', updatedAt: '2026-09-05' }], stamp: repo.stamp() });
            repo.setAwaitingInput('parked', { ask_user_question: 1 });
            api.getPaginatedThreads.mockResolvedValue({ data: [row()], next_cursor: null, has_more: false });
            await repo.loadThreadPage({ ...params, force: true });
            expect(awaiting('parked')).toEqual({ ask_user_question: 1 });
        });
    });

    it('keeps the cards a chat parked on, set here, over a list load that read the chat before it parked', () => {
        vi.useFakeTimers();
        try {
            repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
            repo.setAwaitingInput('t', { ask_user_question: 1 });
            // A load answered before the server parked the run.
            repo.upsertThreads({ threads: [{ ...entity, awaitingInput: null }], stamp: repo.stamp() });
            expect(repo.getSnapshot().entities.get('t')?.awaitingInput).toEqual({ ask_user_question: 1 });

            // Once the hold is over, the server's answer wins.
            vi.advanceTimersByTime(16_000);
            repo.upsertThreads({ threads: [{ ...entity, awaitingInput: null }], stamp: repo.stamp() });
            expect(repo.getSnapshot().entities.get('t')?.awaitingInput).toBeNull();
        } finally {
            vi.useRealTimers();
        }
    });

    it('takes a chat found deleted on the server down the path of a local delete, once', () => {
        const chatDeleted = vi.fn();
        const publish = vi.fn();
        const beaver = (Zotero as any).Beaver;
        const { agentRuns, runtime } = beaver;
        beaver.agentRuns = { chatDeleted, isShutDown: () => false };
        beaver.runtime = { ...runtime, publish };
        try {
            repo.upsertThreads({ threads: [entity], stamp: repo.stamp() });
            repo.markThreadDeleted('t');
            repo.markThreadDeleted('t');
            expect(repo.getSnapshot().entities.has('t')).toBe(false);
            expect(beaver.presence.isDeleted('t')).toBe(true);
            expect(chatDeleted).toHaveBeenCalledExactlyOnceWith('t', { deletedHere: false, name: 'old' });
            // Every window that shows the chat leaves it, once.
            expect(publish).toHaveBeenCalledExactlyOnceWith('threads:deleted', { threadId: 't', deletedHere: false });
        } finally {
            Object.assign(beaver, { agentRuns, runtime });
        }
    });

    it('changes nothing for an answer that arrives once the instance has begun to shut down', () => {
        const chatDeleted = vi.fn();
        const beaver = (Zotero as any).Beaver;
        const { agentRuns } = beaver;
        let shutDown = false;
        beaver.agentRuns = { chatDeleted, isShutDown: () => shutDown };
        try {
            const stamp = repo.stamp();
            shutDown = true;
            // A list answer and a 404 sent before the shutdown began.
            repo.upsertThreads({ threads: [entity], stamp });
            repo.recordNotFound('t', stamp.generation, new ApiError(404, 'Not Found'));
            expect(repo.getSnapshot().entities.has('t')).toBe(false);
            expect(beaver.presence.isDeleted('t')).toBe(false);
            expect(chatDeleted).not.toHaveBeenCalled();
        } finally {
            beaver.agentRuns = agentRuns;
        }
    });

    it('copies metadata supplied by a renderer rather than retaining its realm object', () => {
        const supplied = { ...entity };
        repo.upsertThreads({ threads: [supplied], stamp: repo.stamp() });
        supplied.name = 'changed by caller';
        expect(repo.getSnapshot().entities.get('t')?.name).toBe('old');
    });

});

describe("inactive history lists", () => {
    const base = { userId: "u", showAll: true };
    const page = (query: string) => ({
        key: threadViewKey({ ...base, query }), query, includeOtherCount: false,
    });
    const empty = { data: [], has_more: false, next_cursor: null };
    async function churn(prefix: string) {
        for (let i = 0; i < MAX_IDLE_THREAD_VIEWS + 1; i++) {
            const filter = { libraryId: 1, keys: [prefix + i], itemKey: prefix + i, itemType: "", label: "" };
            await repo.loadThreadsByItem({ key: threadViewKey({ ...base, filter }), filter });
        }
    }
    beforeEach(() => {
        api.getPaginatedThreads.mockResolvedValue(empty);
        api.searchThreads.mockResolvedValue(empty);
        api.findThreadsByItem.mockResolvedValue([]);
    });
    it("keeps the default list and both windows' current search, then evicts on last release", async () => {
        const search = page("|all");
        await repo.loadThreadPage(page(""));
        await repo.loadThreadPage(search);
        const first = repo.retainView(search.key);
        const second = repo.retainView(search.key);
        first();
        first();
        await churn("first");
        const snapshot = repo.getSnapshot();
        expect(snapshot.views.size).toBe(MAX_IDLE_THREAD_VIEWS + 2);
        expect(snapshot.views.has(search.key)).toBe(true);
        expect(snapshot.views.has(page("").key)).toBe(true);
        second();
        await churn("second");
        expect(repo.getSnapshot().views.has(search.key)).toBe(false);
        await repo.loadThreadPage(search);
        expect(api.searchThreads).toHaveBeenCalledTimes(2);
    });
    it("keeps pending loads and unpins, and drops retry backoff with a failed view", async () => {
        const search = page("pending");
        const failed = page("failed");
        const pending = deferred<typeof empty>();
        api.searchThreads.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error("offline"));
        const load = repo.loadThreadPage(search);
        await repo.loadThreadPage(failed);
        expect(repo.getSnapshot().views.get(failed.key)?.status).toBe("error");
        await churn("first");
        expect(repo.getSnapshot().views.get(search.key)?.status).toBe("loading");
        expect(repo.getSnapshot().views.has(failed.key)).toBe(false);
        await repo.loadThreadPage(failed);
        expect(repo.getSnapshot().views.get(failed.key)?.status).toBe("ready");
        pending.resolve(empty);
        await load;
        const unpin = deferred<ReturnType<typeof row>>();
        api.unstarThread.mockReturnValueOnce(unpin.promise);
        const action = repo.setThreadPinned({ threadId: "t", pinned: false, viewKey: search.key });
        await churn("second");
        expect(repo.getSnapshot().views.has(search.key)).toBe(true);
        unpin.resolve(row());
        expect(await action).toBe(true);
        expect(repo.getSnapshot().views.get(search.key)?.ids).toContain("t");
        repo.resetThreadStore();
        expect(repo.getSnapshot().views.size).toBe(0);
    });
});
