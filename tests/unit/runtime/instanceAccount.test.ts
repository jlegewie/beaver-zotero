import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({
    libraryAccess: vi.fn(),
    ocrConsent: vi.fn(),
    profile: vi.fn(),
    exclusion: vi.fn(),
    preference: vi.fn(),
    claim: vi.fn(),
    dispose: vi.fn(),
}));
vi.mock("@beaver/agent-core/transport/clients/accountService", () => ({
    accountService: {
        getProfileWithPlan: mocks.profile,
        updateExcludedLibraries: mocks.exclusion,
        updateLibraryAccess: mocks.libraryAccess,
        updateOcrConsent: mocks.ocrConsent,
        updatePreference: mocks.preference,
    },
}));
vi.mock("@beaver/agent-core/transport/threadService", () => ({
    threadService: { claimThreads: mocks.claim },
}));
vi.mock("@beaver/agent-core/transport/supabaseClient", () => ({
    supabase: {},
    disposeSupabaseClient: mocks.dispose,
    setSupabaseAuthPolicy: vi.fn(),
}));
vi.mock("../../../src/services/zoteroSupabaseStorage", () => ({
    registerZoteroSupabaseStorage: vi.fn(),
}));
vi.mock("../../../src/services/zoteroClientIdentity", () => ({
    registerZoteroClientIdentity: vi.fn(),
}));
vi.mock("../../../src/utils/libraryIdentity", () => ({
    libraryRefForLibraryID: () => "u",
}));
vi.mock("../../../src/utils/zoteroInstanceIdentity", () => ({
    getZoteroUserIdentifier: () => ({ localUserKey: "install" }),
}));
import { InstanceAccount } from "../../../src/services/instanceAccount";
import { getPref, setPref } from "../../../src/utils/prefs";

const session = (id = "a", token = "token") =>
    ({ user: { id }, access_token: token, expires_at: 9999999999 }) as any;
const profile = (id = "a") =>
    ({
        profile: {
            user_id: id,
            data_version: 1,
            excluded_libraries: [],
            ocr: { max_pages: 50, included: true },
        },
        model_configs: [],
        required_data_version: 1,
        minimum_frontend_version: "0",
    }) as any;
const deferred = <T>() => {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((a, b) => {
        resolve = a;
        reject = b;
    });
    return { promise, resolve, reject };
};

describe("instance account ownership", () => {
    let account: InstanceAccount;
    let event: (event: string, session: any) => void;
    let sdk: any;
    beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
        const prefs = new Map<string, unknown>();
        vi.mocked(Zotero.Prefs.get).mockImplementation((key) => prefs.get(key) as any);
        vi.mocked(Zotero.Prefs.set).mockImplementation((key, value) => { prefs.set(key, value); });
        setPref("backgroundProcessingEnabled", false);
        setPref("backgroundProcessingSearchInitialized", false);
        vi.stubGlobal("Services", {
            io: { offline: false },
            obs: { addObserver: vi.fn(), removeObserver: vi.fn() },
        });
        mocks.profile.mockResolvedValue(profile());
        mocks.exclusion.mockResolvedValue({});
        const beaver = {
            backgroundExtractor: { abortJobsWithoutAccess: vi.fn(), notify: vi.fn() },
            processingReconciler: { notify: vi.fn() },
            data: { env: "production" },
        };
        (Zotero as any).Beaver = beaver;
        (Zotero.Libraries.getAll as any).mockReturnValue([
            {
                libraryID: 1,
                libraryType: "user",
                name: "Library",
                editable: true,
                filesEditable: true,
            },
        ]);
        sdk = {
            auth: {
                onAuthStateChange: vi.fn((callback) => {
                    event = callback;
                    return { data: { subscription: { unsubscribe: vi.fn() } } };
                }),
                getSession: vi.fn().mockResolvedValue({
                    data: { session: session() },
                    error: null,
                }),
                refreshSession: vi.fn().mockResolvedValue({
                    data: { session: session("a", "refreshed") },
                    error: null,
                }),
                signOut: vi.fn().mockResolvedValue({ error: null }),
            },
            removeAllChannels: vi.fn().mockResolvedValue([]),
        };
        account = new InstanceAccount(sdk);
        account.start();
    });
    afterEach(async () => {
        await account.dispose();
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });
    const load = async () => {
        event("INITIAL_SESSION", session());
        await account.refresh();
    };
    it("does not let an earlier profile read replace a successful library edit", async () => {
        const original = { revision: 0, libraries: [] };
        const change = { ...original, libraries: [{ id: "one", kind: "vpn" as const, name: "East", prefix: "" }] };
        mocks.profile.mockResolvedValue({ ...profile(), library_access: original });
        await load();
        const old = deferred<any>();
        mocks.profile.mockReturnValueOnce(old.promise);
        const reading = account.refresh();
        const saved = { ...change, revision: 1 };
        mocks.libraryAccess.mockResolvedValueOnce(saved);
        await account.updateLibraryAccess(change, account.getGeneration());
        expect(mocks.libraryAccess).toHaveBeenCalledWith("a", change);
        old.resolve({ ...profile(), library_access: original });
        await reading;
        expect(account.getSnapshot().data?.library_access).toEqual(saved);
        await expect(account.updateLibraryAccess(change, account.getGeneration())).rejects.toThrow();
        expect(mocks.libraryAccess).toHaveBeenCalledOnce();
    });

    it("ignores a library save that returns after an account switch", async () => {
        const original = { revision: 0, libraries: [] };
        mocks.profile.mockResolvedValue({ ...profile(), library_access: original });
        await load();
        const pending = deferred<any>();
        mocks.libraryAccess.mockReturnValueOnce(pending.promise);
        const saving = account.updateLibraryAccess(original, account.getGeneration());
        event("SIGNED_IN", session("b"));
        mocks.profile.mockResolvedValue({ ...profile("b"), library_access: original });
        await account.refresh();
        pending.resolve({ ...original, revision: 1 });
        await expect(saving).rejects.toThrow();
        expect(account.getSnapshot().data?.library_access).toEqual(original);
    });

    it("coalesces rejection verification and retains valid credentials", async () => {
        await load();
        const pending = deferred<any>();
        mocks.profile.mockReturnValueOnce(pending.promise);
        const generation = account.getGeneration();
        const checks = Array.from({ length: 8 }, () => account.reportSessionRejected(generation));
        expect(mocks.profile).toHaveBeenCalledTimes(2);
        pending.resolve(profile());
        await Promise.all(checks);
        await account.reportSessionRejected(generation);
        await vi.advanceTimersByTimeAsync(100);
        expect(mocks.profile).toHaveBeenCalledTimes(2);
        expect(sdk.auth.signOut).not.toHaveBeenCalled();
        expect(account.getSnapshot().session).not.toBeNull();
    });

    it("joins an existing profile refresh without scheduling another verification", async () => {
        await load();
        const pending = deferred<any>();
        mocks.profile.mockReturnValueOnce(pending.promise);
        const refresh = account.refresh();
        const check = account.reportSessionRejected(account.getGeneration());
        pending.resolve(profile());
        await Promise.all([refresh, check]);
        await account.reportSessionRejected(account.getGeneration());
        await vi.advanceTimersByTimeAsync(100);
        expect(mocks.profile).toHaveBeenCalledTimes(2);
    });

    it("preserves the session when the network drops during verification", async () => {
        await load();
        const pending = deferred<any>();
        mocks.profile.mockReturnValueOnce(pending.promise);
        const check = account.reportSessionRejected(account.getGeneration());
        Services.io.offline = true;
        pending.reject({ code: "SESSION_EXPIRED" });
        await check;
        expect(sdk.auth.signOut).not.toHaveBeenCalled();
        expect(account.getSnapshot().status).toMatchObject({ kind: "transient", offline: true });
    });

    it("signs out only after a current verification confirms rejection", async () => {
        await load();
        mocks.profile.mockRejectedValueOnce({ code: "SESSION_EXPIRED" });
        await account.reportSessionRejected(account.getGeneration());
        expect(account.getSnapshot().session).toBeNull();
        await vi.advanceTimersByTimeAsync(0);
        expect(sdk.auth.signOut).toHaveBeenCalledTimes(1);
    });

    it("ignores obsolete rejection reports and verification results", async () => {
        await load();
        const generation = account.getGeneration();
        const pending = deferred<any>();
        mocks.profile.mockReturnValueOnce(pending.promise);
        const check = account.reportSessionRejected(generation);
        event("SIGNED_IN", session("b"));
        pending.reject({ code: "SESSION_EXPIRED" });
        await check;
        await account.reportSessionRejected(generation);
        expect(mocks.profile).toHaveBeenCalledTimes(2);
        expect(account.getSnapshot().session?.user.id).toBe("b");
        expect(sdk.auth.signOut).not.toHaveBeenCalled();
    });

    it.each([
        { code: "SESSION_REFRESH_FAILED", message: "Network failed" },
        { status: 429, message: "Rate limited" },
        { status: 503, message: "Unavailable" },
    ])("preserves outage backoff despite repeated rejection reports: %j", async error => {
        await load();
        mocks.profile.mockRejectedValue(error);
        const generation = account.getGeneration();
        await account.reportSessionRejected(generation);
        for (let i = 0; i < 5; i++) await account.reportSessionRejected(generation);
        expect(mocks.profile).toHaveBeenCalledTimes(2);
        expect(account.getSnapshot().status.kind).toBe("transient");
        expect(sdk.auth.signOut).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.profile).toHaveBeenCalledTimes(3);
    });

    it("does not verify or sign out offline", async () => {
        await load();
        Services.io.offline = true;
        await account.reportSessionRejected(account.getGeneration());
        expect(mocks.profile).toHaveBeenCalledTimes(1);
        expect(sdk.auth.signOut).not.toHaveBeenCalled();
    });

    it("cloud consent belongs to its account and rejects a previous account's open prompt", async () => {
        await load();
        const granted = profile();
        granted.profile.has_search_index_access = true;
        mocks.profile.mockResolvedValue(granted);
        await account.refresh();
        const generation = account.getGeneration();
        account.setCloudConsent(true, generation);
        expect(Zotero.Beaver.hasSearchIndexAccess).toBe(true);
        event("SIGNED_IN", session("b"));
        await account.refresh();
        account.setCloudConsent(true, generation);
        expect(account.getSnapshot().cloudConsent).toBe("pending");
        expect(Zotero.Beaver.hasSearchIndexAccess).toBe(false);
        event("SIGNED_IN", session("a"));
        await account.refresh();
        expect(account.getSnapshot().cloudConsent).toBe("accepted");
        expect(Zotero.Beaver.hasSearchIndexAccess).toBe(true);
    });

    it.each([[false, false], [true, false], [false, true], [true, true]])(
        "cloud consent covers full-text search only (OCR=%s search=%s); background OCR stays off",
        async (ocr, search) => {
            await load();
            setPref("backgroundProcessingEnabled", true);
            const entitled = profile();
            entitled.profile.ocr = { max_pages: 50, included: ocr };
            entitled.profile.has_search_index_access = search;
            mocks.profile.mockResolvedValue(entitled);
            await account.refresh();
            expect(Zotero.Beaver.hasSearchIndexAccess).toBe(false);
            account.setCloudConsent(false, account.getGeneration());
            expect(account.getSnapshot().cloudConsent).toBe(search ? "declined" : "pending");
            account.setCloudConsent(true, account.getGeneration());
            expect(Zotero.Beaver.hasSearchIndexAccess).toBe(search);
            expect(Zotero.Beaver.hasOcrAccess).toBe(false);
            expect(Zotero.Beaver.hasOcrEntitlement).toBe(ocr);
            // The cloud consent never stands in for the OCR upload consent.
            expect(Zotero.Beaver.ocrConsented).toBe(false);
            const lost = profile();
            lost.profile.ocr = null;
            lost.profile.has_search_index_access = false;
            mocks.profile.mockResolvedValue(lost);
            await account.refresh();
            expect(Zotero.Beaver.hasOcrEntitlement).toBe(false);
            expect(Zotero.Beaver.hasSearchIndexAccess).toBe(false);
        },
    );

    it("takes the OCR entitlement from ocr.included and ignores has_ocr_access and ocr_max_pages fields", async () => {
        await load();
        const legacy = profile();
        legacy.profile.has_ocr_access = true;
        legacy.profile.ocr_max_pages = 50;
        legacy.profile.ocr = null;
        mocks.profile.mockResolvedValue(legacy);
        await account.refresh();
        expect(Zotero.Beaver.hasOcrEntitlement).toBe(false);
        expect(Zotero.Beaver.ocrMaxPages).toBeNull();

        // Offered without the plan: the limit is known, the entitlement is not given.
        const offered = profile();
        offered.profile.ocr = { max_pages: 50, included: false };
        offered.profile.ocr_consent = "accepted";
        mocks.profile.mockResolvedValue(offered);
        await account.refresh();
        expect(Zotero.Beaver.hasOcrEntitlement).toBe(false);
        expect(Zotero.Beaver.ocrConsented).toBe(false);
        expect(Zotero.Beaver.ocrMaxPages).toBe(50);

        const current = profile();
        current.profile.ocr = { max_pages: 50, included: true };
        current.profile.ocr_consent = "accepted";
        mocks.profile.mockResolvedValue(current);
        await account.refresh();
        expect(Zotero.Beaver.hasOcrEntitlement).toBe(true);
        expect(Zotero.Beaver.ocrMaxPages).toBe(50);
        expect(Zotero.Beaver.ocrConsented).toBe(true);
        expect(Zotero.Beaver.hasOcrAccess).toBe(false);
    });

    it("publishes OCR on read from the backend: entitlement, page limit and upload consent", async () => {
        await load();
        const entitled = profile();
        entitled.profile.ocr = { max_pages: 300, included: true };
        entitled.profile.ocr_consent = null;
        mocks.profile.mockResolvedValue(entitled);
        await account.refresh();
        expect(Zotero.Beaver.hasOcrEntitlement).toBe(true);
        expect(Zotero.Beaver.ocrMaxPages).toBe(300);
        expect(Zotero.Beaver.ocrConsented).toBe(false);

        let resolveWrite!: () => void;
        mocks.ocrConsent.mockImplementationOnce(() => new Promise<{ message: string }>((resolve) => {
            resolveWrite = () => resolve({ message: "ok" });
        }));
        const accepted = { ...entitled, profile: { ...entitled.profile, ocr_consent: "accepted" } };
        mocks.profile.mockResolvedValue(accepted);
        const write = account.updateOcrConsent(true);
        // The consent takes effect only once the backend stored it.
        expect(Zotero.Beaver.ocrConsented).toBe(false);
        expect(mocks.ocrConsent).toHaveBeenCalledWith(true);
        resolveWrite();
        await write;
        expect(Zotero.Beaver.ocrConsented).toBe(true);

        mocks.ocrConsent.mockRejectedValueOnce(new Error("offline"));
        await expect(account.updateOcrConsent(false)).rejects.toThrow("offline");
        // A failed write leaves the stored answer.
        expect(Zotero.Beaver.ocrConsented).toBe(true);

        const withoutAccess = { ...accepted, profile: { ...accepted.profile, ocr: null } };
        mocks.profile.mockResolvedValue(withoutAccess);
        await account.refresh();
        expect(Zotero.Beaver.ocrConsented).toBe(false);
        expect(Zotero.Beaver.ocrMaxPages).toBeNull();
    });

    it("starts one SDK listener and hydrates subscribers without an update gap", async () => {
        account.start();
        await load();
        const seen: any[] = [];
        account.subscribe((value) => seen.push(value));
        expect(sdk.auth.onAuthStateChange).toHaveBeenCalledTimes(1);
        expect(seen[0].data.profile.user_id).toBe("a");
        expect(() =>
            seen[0].data.profile.excluded_libraries.push({ type: "user" }),
        ).toThrow();
        expect(account.getSnapshot().data?.profile.excluded_libraries).toEqual(
            [],
        );
    });
    it("preserves the account generation and loaded profile on same-user token rotation", async () => {
        await load();
        const before = account.getSnapshot();
        event("TOKEN_REFRESHED", session("a", "rotated"));
        expect(account.getGeneration()).toBe(before.generation);
        expect(account.getSnapshot().data).toEqual(before.data);
        expect(account.getSnapshot().session?.access_token).toBe("rotated");
    });
    it("continues refreshing after every renderer unsubscribes", async () => {
        await load();
        const remove = account.subscribe(() => {});
        remove();
        const count = mocks.profile.mock.calls.length;
        await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
        expect(mocks.profile.mock.calls.length).toBeGreaterThan(count);
        expect(account.getSnapshot().data).not.toBeNull();
    });
    it("refreshes every 4 hours while Beaver is hidden and every 15 minutes while visible", async () => {
        await load();
        const count = mocks.profile.mock.calls.length;
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(count);
        await vi.advanceTimersByTimeAsync(3 * 60 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(count + 1);

        account.setUIVisible("w1", true);
        await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(count + 2);
        await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(count + 3);

        account.setUIVisible("w1", false);
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(count + 3);
    });
    it("refreshes a stale profile as soon as Beaver becomes visible", async () => {
        await load();
        const count = mocks.profile.mock.calls.length;
        account.setUIVisible("w1", true);
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.profile).toHaveBeenCalledTimes(count);
        account.setUIVisible("w1", false);
        await vi.advanceTimersByTimeAsync(20 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(count);
        account.setUIVisible("w1", true);
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.profile).toHaveBeenCalledTimes(count + 1);
    });
    it("stays on the visible cadence until every window hides Beaver", async () => {
        await load();
        const count = mocks.profile.mock.calls.length;
        account.setUIVisible("main", true);
        account.setUIVisible("standalone", true);
        account.setUIVisible("main", false);
        await vi.advanceTimersByTimeAsync(15 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(count + 1);
        account.setUIVisible("standalone", false);
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(count + 1);
    });
    it("keeps the retry backoff when visibility changes during a transient failure", async () => {
        await load();
        const count = mocks.profile.mock.calls.length;
        mocks.profile.mockRejectedValueOnce(Object.assign(new Error("down"), { status: 503 }));
        await account.refresh(true);
        expect(account.getSnapshot().status.kind).toBe("transient");
        account.setUIVisible("w1", true);
        account.setUIVisible("w1", false);
        await vi.advanceTimersByTimeAsync(2000);
        expect(mocks.profile).toHaveBeenCalledTimes(count + 2);
        expect(account.getSnapshot().status.kind).toBe("ok");
    });
    it("pauses offline retries and resumes through one instance network observer", async () => {
        await load();
        account.start();
        expect(Services.obs.addObserver).toHaveBeenCalledTimes(1);
        const observer = vi.mocked(Services.obs.addObserver).mock
            .calls[0][0] as any;
        Services.io.offline = true;
        observer.observe(null, "network:offline-status-changed", "offline");
        const calls = mocks.profile.mock.calls.length;
        await account.refresh(true);
        await vi.advanceTimersByTimeAsync(30 * 60 * 1000);
        expect(mocks.profile).toHaveBeenCalledTimes(calls);
        expect(account.getSnapshot().status).toMatchObject({
            kind: "transient",
            offline: true,
            attempt: 0,
        });
        expect(account.getSnapshot().scopeReady).toBe(true);
        Services.io.offline = false;
        observer.observe(null, "network:offline-status-changed", "online");
        await account.refresh();
        expect(mocks.profile).toHaveBeenCalledTimes(calls + 1);
        expect(account.getSnapshot().status.kind).toBe("ok");
        await account.dispose();
        expect(Services.obs.removeObserver).toHaveBeenCalledWith(
            observer,
            "network:offline-status-changed",
        );
    });
    it("shares an immutable publication and avoids access work on token-only updates", async () => {
        await load();
        const first = vi.fn();
        const second = vi.fn();
        account.subscribe(first);
        account.subscribe(second);
        vi.mocked(
            Zotero.Beaver.backgroundExtractor!.abortJobsWithoutAccess,
        ).mockClear();
        vi.mocked(Zotero.Beaver.processingReconciler!.notify).mockClear();
        event("TOKEN_REFRESHED", session("a", "next"));
        const published = first.mock.calls.at(-1)![0];
        expect(published).toBe(second.mock.calls.at(-1)![0]);
        expect(() =>
            published.data.profile.excluded_libraries.push({ type: "user" }),
        ).toThrow();
        expect(
            Zotero.Beaver.backgroundExtractor!.abortJobsWithoutAccess,
        ).not.toHaveBeenCalled();
        expect(
            Zotero.Beaver.processingReconciler!.notify,
        ).not.toHaveBeenCalled();
    });
    it("awaits a fresh profile when invalidation supersedes a pending read", async () => {
        await load();
        const old = deferred<any>();
        const fresh = deferred<any>();
        mocks.profile
            .mockReturnValueOnce(old.promise)
            .mockReturnValueOnce(fresh.promise);
        const reading = account.refresh();
        let completed = false;
        const invalidation = account.invalidateProfile().then(() => {
            completed = true;
        });
        old.resolve(profile());
        await reading;
        await Promise.resolve();
        expect(completed).toBe(false);
        const next = profile();
        next.profile.has_completed_onboarding = true;
        fresh.resolve(next);
        await invalidation;
        expect(
            account.getSnapshot().data?.profile.has_completed_onboarding,
        ).toBe(true);
    });
    it("takes a fill's reported balance over a profile read already in flight", async () => {
        const withCredits = (subscription: number) => {
            const data = profile();
            data.profile.available_subscription_credits = subscription;
            data.profile.available_purchased_credits = 0;
            return data;
        };
        mocks.profile.mockResolvedValue(withCredits(5));
        await load();
        const old = deferred<any>();
        mocks.profile.mockReturnValueOnce(old.promise).mockResolvedValue(withCredits(4.8));
        const reading = account.refresh();
        account.applyCreditBalance({ subscription: 4.8, purchased: 0 }, account.getGeneration());
        expect(account.getSnapshot().data?.profile.available_subscription_credits).toBe(4.8);
        // The read started before the charge: it is discarded, not applied.
        old.resolve(withCredits(5));
        await reading;
        expect(account.getSnapshot().data?.profile.available_subscription_credits).toBe(4.8);
    });
    it("ignores a reported balance that is higher, or for another account", async () => {
        const data = profile();
        data.profile.available_subscription_credits = 3;
        data.profile.available_purchased_credits = 1;
        mocks.profile.mockResolvedValue(data);
        await load();
        const generation = account.getGeneration();
        // A response that arrived after a later one: it reports more than the profile shows.
        account.applyCreditBalance({ subscription: 3.2, purchased: 1 }, generation);
        account.applyCreditBalance({ subscription: 2, purchased: 1 }, generation + 1);
        expect(account.getSnapshot().data?.profile.available_subscription_credits).toBe(3);
        account.applyCreditBalance({ subscription: 2.8, purchased: 1 }, generation);
        expect(account.getSnapshot().data?.profile.available_subscription_credits).toBe(2.8);
    });
    it("discards a profile response from the previous account, including an ABA switch", async () => {
        await load();
        const pending = deferred<any>();
        mocks.profile.mockReturnValueOnce(pending.promise);
        const refresh = account.refresh();
        event("SIGNED_IN", session("b"));
        event("SIGNED_IN", session("a"));
        pending.resolve(profile());
        await refresh;
        expect(account.getSnapshot().data).toBeNull();
        expect(Zotero.Beaver.libraryScopeInitialized).toBe(false);
    });
    it.each(["Invalid OTP", "Network unavailable"])(
        "publishes a signed-out pending attempt and settles a failed verification: %s",
        async (message) => {
            event("INITIAL_SESSION", null);
            const pending = deferred<any>();
            sdk.auth.verifyOtp = vi.fn().mockReturnValue(pending.promise);
            sdk.auth.getSession.mockResolvedValue({
                data: { session: null },
                error: null,
            });
            const before = account.getGeneration();
            const attempt = account.auth.verifyOtp({
                email: "test@example.test",
                token: "123456",
                type: "email",
            });
            expect(account.getSnapshot()).toMatchObject({
                generation: before + 1,
                authenticating: true,
                session: null,
            });
            pending.resolve({ data: { session: null }, error: { message } });
            await expect(attempt).resolves.toMatchObject({
                error: { message },
            });
            expect(account.getSnapshot()).toMatchObject({
                generation: before + 1,
                authenticating: false,
                session: null,
            });
        },
    );
    it("revokes access synchronously before sign-out waits for the SDK", async () => {
        await load();
        const pending = deferred<any>();
        sdk.auth.signOut.mockReturnValueOnce(pending.promise);
        sdk.auth.getSession.mockResolvedValue({
            data: { session: null },
            error: null,
        });
        const logout = account.auth.signOut();
        expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
        expect(Zotero.Beaver.hasOcrAccess).toBe(false);
        expect(account.getSnapshot().session).toBeNull();
        pending.resolve({ error: null });
        await logout;
    });
    it("revokes scope before notifying renderers and before the preference request finishes", async () => {
        await load();
        const pending = deferred<any>();
        mocks.exclusion.mockReturnValueOnce(pending.promise);
        let scope: number[] | undefined;
        account.subscribe((s) => {
            if (s.data?.profile.excluded_libraries.length)
                scope = Zotero.Beaver.searchableLibraryIds;
        });
        const write = account.updateExcludedLibraries([{ type: "user" }]);
        expect(scope).toEqual([]);
        expect(
            Zotero.Beaver.backgroundExtractor?.abortJobsWithoutAccess,
        ).toHaveBeenCalled();
        pending.resolve({});
        await write;
    });
    it("waits for confirmation before opening a previously excluded library", async () => {
        const saved = profile();
        saved.profile.excluded_libraries = [{ type: "user" }];
        mocks.profile.mockResolvedValueOnce(saved);
        await load();
        const response = deferred<any>();
        mocks.exclusion.mockReturnValueOnce(response.promise);
        const save = account.updateExcludedLibraries([]);
        expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
        response.resolve({});
        await save;
        expect(Zotero.Beaver.searchableLibraryIds).toEqual([1]);
    });
    it("holds restrictions through a lost save reply and a stale in-flight profile read", async () => {
        await load();
        const response = deferred<any>();
        const stale = deferred<any>();
        mocks.exclusion.mockReturnValueOnce(response.promise);
        mocks.profile.mockReturnValueOnce(stale.promise);
        const save = account.updateExcludedLibraries([{ type: "user" }]);
        const refresh = account.refresh();
        response.reject(new Error("unknown outcome"));
        await expect(save).rejects.toThrow("unknown outcome");
        expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
        stale.resolve(profile());
        await refresh;
        expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
        await account.refresh(true);
        expect(Zotero.Beaver.searchableLibraryIds).toEqual([1]);
    });
    it("counts every revocation of library access, and nothing else", async () => {
        await load();
        const before = Zotero.Beaver.libraryRevocations ?? 0;
        await account.updateExcludedLibraries([{ type: "user" }]);
        expect(Zotero.Beaver.libraryRevocations).toBe(before + 1);
        // Restoring access is not a revocation.
        await account.updateExcludedLibraries([]);
        expect(Zotero.Beaver.libraryRevocations).toBe(before + 1);
        await account.updateExcludedLibraries([{ type: "user" }]);
        expect(Zotero.Beaver.libraryRevocations).toBe(before + 2);
    });
    it("cannot restore excluded scope from a profile fetch started before the write", async () => {
        await load();
        const pending = deferred<any>();
        const writePending = deferred<any>();
        mocks.profile.mockReturnValueOnce(pending.promise);
        mocks.exclusion.mockReturnValueOnce(writePending.promise);
        const refresh = account.refresh();
        const write = account.updateExcludedLibraries([{ type: "user" }]);
        pending.resolve(profile());
        await refresh;
        expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
        writePending.resolve({});
        await write;
    });
    describe("test exclusion override", () => {
        const savedExcluded = () => {
            const saved = profile();
            saved.profile.excluded_libraries = [{ type: "user" }];
            return saved;
        };
        beforeEach(() => {
            vi.stubEnv("NODE_ENV", "development");
            mocks.profile.mockResolvedValue(savedExcluded());
        });
        afterEach(() => {
            vi.unstubAllEnvs();
        });
        it("never widens saved scope and reset follows the latest profile even offline", async () => {
            await load();
            account.setExcludedLibrariesForTesting([]);
            expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
            account.setExcludedLibrariesForTesting([1]);
            mocks.profile.mockResolvedValue(profile());
            await account.refresh(true);
            expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
            expect(account.getSnapshot().data?.profile.excluded_libraries).toEqual([]);
            mocks.profile.mockRejectedValue(new Error("offline"));
            account.setExcludedLibrariesForTesting([]);
            expect(Zotero.Beaver.searchableLibraryIds).toEqual([1]);
            expect(mocks.exclusion).not.toHaveBeenCalled();
        });
        it("keeps a preference saved during a fixture after reset", async () => {
            mocks.profile.mockResolvedValue(profile());
            await load();
            account.setExcludedLibrariesForTesting([1]);
            expect(account.testPausedLibraryIds).toEqual([1]);
            mocks.profile.mockResolvedValue(savedExcluded());
            await account.updateExcludedLibraries([{ type: "user" }]);
            expect(account.testPausedLibraryIds).toEqual([]);
            account.setExcludedLibrariesForTesting([]);
            expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
        });
        it("keeps unrelated groups usable and honors a new exclusion learned during a fixture", async () => {
            const personal = Zotero.Libraries.getAll()[0];
            vi.mocked(Zotero.Libraries.getAll).mockReturnValue([
                personal,
                ...[2, 3].map(libraryID => ({
                    ...personal, libraryID, id: 100 + libraryID, libraryType: "group", isGroup: true,
                })),
            ] as any);
            await load();
            account.setExcludedLibrariesForTesting([2]);
            expect(Zotero.Beaver.searchableLibraryIds).toEqual([3]);
            const next = savedExcluded();
            next.profile.excluded_libraries.push({ type: "group", group_id: 103 });
            mocks.profile.mockResolvedValue(next);
            await account.refresh(true);
            expect(Zotero.Beaver.searchableLibraryIds).toEqual([]);
            account.setExcludedLibrariesForTesting([]);
            expect(Zotero.Beaver.searchableLibraryIds).toEqual([2]);
            expect(mocks.exclusion).not.toHaveBeenCalled();
        });
        it("drops fixture restrictions on account replacement", async () => {
            await load();
            account.setExcludedLibrariesForTesting([1]);
            mocks.profile.mockResolvedValue(profile("b"));
            event("SIGNED_IN", session("b"));
            await account.refresh();
            expect(Zotero.Beaver.searchableLibraryIds).toEqual([1]);
        });
    });
    it("rejects concurrent settings writes and never rolls back into a different account", async () => {
        await load();
        const pending = deferred<any>();
        mocks.exclusion.mockReturnValueOnce(pending.promise);
        const write = account.updateExcludedLibraries([{ type: "user" }]);
        await expect(account.updateExcludedLibraries([])).rejects.toThrow(
            "pending",
        );
        event("SIGNED_IN", session("b"));
        pending.reject(new Error("offline"));
        await expect(write).rejects.toThrow("offline");
        expect(account.getSnapshot().data).toBeNull();
    });
    it("does not apply a profile whose identity differs from the authenticated account", async () => {
        mocks.profile.mockResolvedValue(profile("b"));
        await load();
        expect(account.getSnapshot().data).toBeNull();
        expect(account.getSnapshot().status.kind).toBe("fatal");
    });
    it("rejects a credential result that crosses an account generation", async () => {
        await load();
        const pending = deferred<any>();
        sdk.auth.getSession.mockReturnValueOnce(pending.promise);
        const request = account.auth.getSession();
        event("SIGNED_IN", session("b"));
        pending.resolve({ data: { session: session() }, error: null });
        await expect(request).rejects.toMatchObject({
            code: "ACCOUNT_CHANGED",
        });
    });
    it("preserves the profile and schedules retry for a structural transient error", async () => {
        await load();
        mocks.profile.mockRejectedValueOnce({
            code: "SESSION_REFRESH_FAILED",
            message: "Offline",
        });
        await account.refresh();
        expect(account.getSnapshot().data).not.toBeNull();
        expect(account.getSnapshot().status.kind).toBe("transient");
        await vi.advanceTimersByTimeAsync(2000);
        expect(account.getSnapshot().status.kind).toBe("ok");
    });
    it("coalesces concurrent explicit token refreshes", async () => {
        await load();
        const pending = deferred<any>();
        sdk.auth.refreshSession.mockReturnValueOnce(pending.promise);
        const first = account.auth.refreshSession(),
            second = account.auth.refreshSession();
        expect(sdk.auth.refreshSession).toHaveBeenCalledOnce();
        pending.resolve({
            data: { session: session("a", "rotated") },
            error: null,
        });
        await Promise.all([first, second]);
    });
    it("does not restore access from a late SDK event after sign-out", async () => {
        await load();
        sdk.auth.getSession.mockResolvedValue({
            data: { session: null },
            error: null,
        });
        await account.auth.signOut();
        event("TOKEN_REFRESHED", session());
        expect(account.getSnapshot().session).toBeNull();
        expect((await account.auth.getSession()).data.session).toBeNull();
    });
    it("allows the new account to update settings while an old-account save is pending", async () => {
        await load();
        const pending = deferred<any>();
        mocks.exclusion.mockReturnValueOnce(pending.promise);
        const oldWrite = account.updateExcludedLibraries([{ type: "user" }]);
        event("SIGNED_IN", session("b"));
        mocks.profile.mockResolvedValue(profile("b"));
        await account.refresh();
        await account.updateExcludedLibraries([]);
        pending.reject(new Error("Old write failed"));
        await expect(oldWrite).rejects.toThrow("Old write failed");
        expect(account.getSnapshot().data?.profile.user_id).toBe("b");
        expect(account.getSnapshot().data?.profile.excluded_libraries).toEqual(
            [],
        );
    });
    it("removes a subscriber whose initial hydration throws", () => {
        const listener = vi.fn(() => {
            throw new Error("Renderer failed");
        });
        expect(() => account.subscribe(listener)).toThrow("Renderer failed");
        event("INITIAL_SESSION", null);
        expect(listener).toHaveBeenCalledOnce();
    });
    it("owns one sync identity observer across starts and removes it on disposal", async () => {
        const identity = account.zoteroSyncIdentity;
        expect(identity).toBeDefined();
        const dispose = vi.spyOn(identity!, "dispose");
        account.start();
        expect(account.zoteroSyncIdentity).toBe(identity);
        await account.dispose();
        await account.dispose();
        expect(dispose).toHaveBeenCalledOnce();
        expect(account.zoteroSyncIdentity).toBeUndefined();
    });
    it("disposes once and ignores late refresh completions", async () => {
        await load();
        const pending = deferred<any>();
        mocks.profile.mockReturnValueOnce(pending.promise);
        const refresh = account.refresh();
        await account.dispose();
        await account.dispose();
        pending.resolve(profile());
        await refresh;
        expect(account.getSnapshot().data).toBeNull();
        expect(sdk.removeAllChannels).toHaveBeenCalledTimes(1);
    });
    describe("restoring a saved session", () => {
        const retryable = () =>
            Object.assign(new Error("NetworkError when attempting to fetch resource."), {
                name: "AuthRetryableFetchError",
                status: 0,
            });
        const failOnce = () =>
            sdk.auth.getSession.mockResolvedValueOnce({
                data: { session: null },
                error: retryable(),
            });
        const network = () =>
            vi.mocked(Services.obs.addObserver).mock.calls[0][0] as unknown as {
                observe(subject: unknown, topic: string, state: string): void;
            };
        const failedRestore = async () => {
            failOnce();
            event("INITIAL_SESSION", null);
            await vi.advanceTimersByTimeAsync(0);
        };

        it("keeps a saved session that could not be refreshed instead of signing out", async () => {
            await failedRestore();
            const snapshot = account.getSnapshot();
            expect(snapshot.initialized).toBe(false);
            expect(snapshot.session).toBeNull();
            expect(snapshot.restore).toMatchObject({ attempt: 1, offline: false });
            expect(sdk.auth.signOut).not.toHaveBeenCalled();
        });

        it("signs in once a retry restores the session, and loads the profile", async () => {
            await failedRestore();
            await vi.advanceTimersByTimeAsync(5_000);
            // The profile load is scheduled once the session is accepted.
            await vi.advanceTimersByTimeAsync(10);
            const snapshot = account.getSnapshot();
            expect(snapshot.initialized).toBe(true);
            expect(snapshot.session?.user.id).toBe("a");
            expect(snapshot.restore).toBeNull();
            expect(mocks.profile).toHaveBeenCalled();
        });

        it("shows sign-in at once when nothing is saved", async () => {
            sdk.auth.getSession.mockResolvedValueOnce({ data: { session: null }, error: null });
            event("INITIAL_SESSION", null);
            await vi.advanceTimersByTimeAsync(0);
            const snapshot = account.getSnapshot();
            expect(snapshot.initialized).toBe(true);
            expect(snapshot.session).toBeNull();
            expect(snapshot.restore).toBeNull();
        });

        it("treats a throwing session read as transient", async () => {
            sdk.auth.getSession.mockRejectedValueOnce(new Error("Storage unavailable"));
            event("INITIAL_SESSION", null);
            await vi.advanceTimersByTimeAsync(0);
            expect(account.getSnapshot()).toMatchObject({
                initialized: false,
                restore: { attempt: 1 },
            });
        });

        it("backs off between attempts", async () => {
            sdk.auth.getSession.mockResolvedValue({ data: { session: null }, error: retryable() });
            event("INITIAL_SESSION", null);
            await vi.advanceTimersByTimeAsync(0);
            const attempts = () => sdk.auth.getSession.mock.calls.length;
            expect(attempts()).toBe(1);
            await vi.advanceTimersByTimeAsync(4_999);
            expect(attempts()).toBe(1);
            await vi.advanceTimersByTimeAsync(1);
            expect(attempts()).toBe(2);
            await vi.advanceTimersByTimeAsync(15_000);
            expect(attempts()).toBe(3);
            await vi.advanceTimersByTimeAsync(45_000);
            expect(attempts()).toBe(4);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(attempts()).toBe(5);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(attempts()).toBe(6);
            expect(account.getSnapshot().restore?.attempt).toBe(6);
        });

        it("waits for the network while offline and retries when it returns", async () => {
            await failedRestore();
            (Services as any).io.offline = true;
            network().observe(null, "network:offline-status-changed", "offline");
            expect(account.getSnapshot().restore?.offline).toBe(true);
            await vi.advanceTimersByTimeAsync(120_000);
            expect(sdk.auth.getSession).toHaveBeenCalledTimes(1);
            (Services as any).io.offline = false;
            network().observe(null, "network:offline-status-changed", "online");
            await vi.advanceTimersByTimeAsync(0);
            expect(sdk.auth.getSession).toHaveBeenCalledTimes(2);
            expect(account.getSnapshot().session?.user.id).toBe("a");
        });

        it("accepts a session the SDK restores on its own and stops retrying", async () => {
            await failedRestore();
            event("TOKEN_REFRESHED", session());
            expect(account.getSnapshot()).toMatchObject({ initialized: true, restore: null });
            await vi.advanceTimersByTimeAsync(120_000);
            expect(sdk.auth.getSession).toHaveBeenCalledTimes(1);
        });

        it("signs out when the SDK discards the session and ignores the late attempt", async () => {
            const pending = deferred<any>();
            sdk.auth.getSession.mockReturnValueOnce(pending.promise);
            event("INITIAL_SESSION", null);
            event("SIGNED_OUT", null);
            expect(account.getSnapshot()).toMatchObject({ initialized: true, session: null });
            pending.resolve({ data: { session: null }, error: retryable() });
            await vi.advanceTimersByTimeAsync(120_000);
            expect(account.getSnapshot().restore).toBeNull();
            expect(sdk.auth.getSession).toHaveBeenCalledTimes(1);
        });

        it("retries immediately on request and coalesces repeated requests", async () => {
            await failedRestore();
            const pending = deferred<any>();
            sdk.auth.getSession.mockReturnValueOnce(pending.promise);
            const first = account.retrySessionRestore();
            const second = account.retrySessionRestore();
            expect(sdk.auth.getSession).toHaveBeenCalledTimes(2);
            pending.resolve({ data: { session: session() }, error: null });
            await Promise.all([first, second]);
            expect(account.getSnapshot().session?.user.id).toBe("a");
        });

        it("offers sign-in when the first restore runs long, without asking the SDK again", async () => {
            await vi.advanceTimersByTimeAsync(14_999);
            expect(account.getSnapshot().restore).toBeNull();
            await vi.advanceTimersByTimeAsync(1);
            expect(account.getSnapshot()).toMatchObject({
                initialized: false,
                restore: { attempt: 0 },
            });
            await account.retrySessionRestore();
            expect(sdk.auth.getSession).not.toHaveBeenCalled();
            event("INITIAL_SESSION", session());
            expect(account.getSnapshot()).toMatchObject({ initialized: true, restore: null });
        });

        it("shows sign-in on request but still accepts a later SDK restore", async () => {
            await failedRestore();
            account.abandonSessionRestore();
            expect(account.getSnapshot()).toMatchObject({
                initialized: true,
                session: null,
                restore: null,
            });
            await vi.advanceTimersByTimeAsync(120_000);
            expect(sdk.auth.getSession).toHaveBeenCalledTimes(1);
            event("TOKEN_REFRESHED", session());
            expect(account.getSnapshot().session?.user.id).toBe("a");
        });

        it("records a restore the SDK completes on its own", async () => {
            await failedRestore();
            event("TOKEN_REFRESHED", session());
            expect(account.getAuthDiagnostics().at(-1)).toMatchObject({
                event: "restore_succeeded",
                detail: "after 1 failed attempts",
            });
        });

        it("records a session the SDK restores after the user chose to sign in", async () => {
            await failedRestore();
            account.abandonSessionRestore();
            event("TOKEN_REFRESHED", session());
            expect(account.getAuthDiagnostics().at(-1)).toMatchObject({
                event: "restore_succeeded",
                detail: "after the user chose to sign in",
            });
        });

        it("does not record a fresh sign-in after giving up on the restore as a restore", async () => {
            await failedRestore();
            account.abandonSessionRestore();
            const before = account.getAuthDiagnostics().length;
            sdk.auth.verifyOtp = vi.fn().mockResolvedValue({ data: { session: session("b") }, error: null });
            sdk.auth.getSession.mockResolvedValue({ data: { session: session("b") }, error: null });
            await account.auth.verifyOtp({ email: "b@example.test", token: "123456", type: "email" });
            expect(account.getSnapshot().session?.user.id).toBe("b");
            expect(
                account.getAuthDiagnostics().slice(before).map((entry) => entry.event),
            ).not.toContain("restore_succeeded");
        });

        it("labels sign-outs by who asked for them", async () => {
            await load();
            sdk.auth.signOut.mockImplementation(async () => {
                event("SIGNED_OUT", null);
                return { error: null };
            });
            await account.auth.signOut();
            expect(
                account.getAuthDiagnostics().filter((entry) => entry.event === "signed_out").at(-1)?.detail,
            ).toBe("sign-out command");
            event("SIGNED_OUT", null);
            expect(account.getAuthDiagnostics().at(-1)?.detail).toBe("session discarded by the SDK");
        });

        it("records how the restore went for error reports", async () => {
            await failedRestore();
            await vi.advanceTimersByTimeAsync(5_000);
            const events = account.getAuthDiagnostics().map((entry) => entry.event);
            expect(events).toEqual(
                expect.arrayContaining([
                    "initial_session_empty",
                    "restore_failed",
                    "restore_succeeded",
                ]),
            );
            const failure = account
                .getAuthDiagnostics()
                .find((entry) => entry.event === "restore_failed");
            expect(failure?.detail).toContain("AuthRetryableFetchError");
        });
    });
});
