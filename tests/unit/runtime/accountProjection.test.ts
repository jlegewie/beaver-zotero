import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@beaver/agent-core/transport/supabaseClient", () => ({
    supabase: {},
}));
vi.mock("@beaver/agent-core/transport/agentService", () => ({
    agentService: { close: vi.fn() },
}));
vi.mock("@beaver/agent-core/transport/providerConnection", () => ({
    providerConnection: { close: vi.fn() },
}));
vi.mock("../../../react/atoms/agentRunAtoms", async () => {
    const { atom } = await import("jotai");
    return {
        clearThreadAtom: atom(null, () => {}),
        abandonActiveRunLocallyAtom: atom(null, () => {}),
    };
});
import { setCredentialAdapter } from "@beaver/agent-core/transport/credentials";
import * as prefs from "../../../src/utils/prefs";
import {
    googleApiKeyAtom,
    openAiApiKeyAtom,
    anthropicApiKeyAtom,
} from "../../../react/atoms/models";
import { firstRunPreviewAtom } from "../../../react/atoms/firstRun";
import { requestPlusToolsAtom } from "../../../react/atoms/ui";
import { store } from "../../../react/store";
import { recentThreadsAtom } from "../../../react/atoms/threads";
import { threadEntitiesAtom, pinsPendingAtom } from "../../../react/atoms/threadList";
import { attachAccountProjection } from "../../../react/runtime/accountProjection";
import { EMPTY_STACK_MEMORY, runStatusStackMemoryAtom } from "../../../react/atoms/runStatusStack";
import {
    loginStepAtom,
    otpResendCountdownAtom,
    loginLoadingAtom,
    sessionAtom,
} from "../../../react/atoms/auth";

describe("account projection transitions", () => {
    let publish: (snapshot: any) => void;
    let snapshot: any;
    const savedPrefs = new Map<string, any>();
    afterEach(() => {
        setCredentialAdapter(undefined);
        vi.restoreAllMocks();
    });
    beforeEach(() => {
        vi.clearAllMocks();
        savedPrefs.clear();
        vi.spyOn(prefs, "getPref").mockImplementation((key) =>
            savedPrefs.get(key),
        );
        vi.spyOn(prefs, "setPref").mockImplementation((key, value) => {
            savedPrefs.set(key, value);
        });
        setCredentialAdapter({
            auth: {} as any,
            getGeneration: () => snapshot.generation,
        });
        snapshot = {
            generation: 0,
            revision: 0,
            initialized: true,
            authenticating: false,
            session: null,
            data: null,
            libraries: [],
            scopeReady: false,
            migrating: false,
            status: { kind: "ok" },
        };
        Zotero.Beaver = {
            data: { env: "test" },
            account: {
                subscribe: (listener: any) => {
                    publish = listener;
                    listener(snapshot);
                    return () => {};
                },
            },
            runtime: { addWindowCleanup: vi.fn(), publish: vi.fn() },
            searchableLibraryIds: [],
        } as any;
        store.set(sessionAtom, null);
        attachAccountProjection({ status: "ready" } as any);
        store.set(loginStepAtom, "otp");
        store.set(otpResendCountdownAtom, 42);
    });
    const emit = (patch: any) => {
        snapshot = { ...snapshot, ...patch, revision: snapshot.revision + 1 };
        publish(snapshot);
    };
    it("leaves repository projections intact when account hydration follows repository publication", () => {
        const entities = new Map([['fresh', {
            id: 'fresh', name: 'Current account', createdAt: '', updatedAt: '', isPinned: false,
        }]]);
        const pins = new Map();
        const recent = [...entities.values()];
        store.set(recentThreadsAtom, recent);
        store.set(threadEntitiesAtom, entities);
        store.set(pinsPendingAtom, pins);
        emit({ generation: 1, session: { user: { id: 'a' }, access_token: 'token' } });
        expect(store.get(threadEntitiesAtom)).toBe(entities);
        expect(store.get(recentThreadsAtom)).toBe(recent);
        expect(store.get(pinsPendingAtom)).toBe(pins);
    });
    it("saves the outgoing composition once, before the next account clears it", async () => {
        const { ChatDraftStore } = await import('../../../src/services/threads/chatDrafts');
        const { MockDBConnection } = await import('../../mocks/mockDBConnection');
        const db = new MockDBConnection();
        const drafts = new ChatDraftStore((sql, args, options) => db.queryAsync(sql, [...(args ?? [])], options));
        await drafts.init();
        (Zotero as any).Beaver.db = { chatDrafts: drafts };
        const { currentMessageContentAtom } = await import('../../../react/atoms/messageComposition');
        const runtime = await import('../../../react/runtime/windowRuntime');
        vi.spyOn(runtime, 'tryGetWindowRuntime').mockReturnValue({ id: 'sidebar' } as any);
        emit({ generation: 1, session: { user: { id: "a" } } });
        store.set(currentMessageContentAtom, 'Edited after resuming');
        emit({ generation: 1, session: { user: { id: "a" } } });
        expect(drafts.list('a')).toHaveLength(0);
        emit({ generation: 2, session: null });
        expect(store.get(currentMessageContentAtom)).toBe('');
        emit({ generation: 3, session: { user: { id: "b" } } });
        await drafts.flush();
        expect((await drafts.read(drafts.list('a')[0]))?.content).toBe('Edited after resuming');
        expect(drafts.list('b')).toHaveLength(0);
        await db.closeDatabase();
    });
    it("forgets what the status popup remembered of the previous account's chats", () => {
        emit({ generation: 1, session: { user: { id: "a" }, access_token: "token" } });
        store.set(runStatusStackMemoryAtom, { keys: { s: 1 }, waits: {}, ends: { s: { threadId: "t", outcome: "finished", at: 1 } } });
        emit({ generation: 2, session: { user: { id: "b" }, access_token: "token" } });
        expect(store.get(runStatusStackMemoryAtom)).toBe(EMPTY_STACK_MEMORY);
    });
    it("preserves OTP entry and countdown through pending and failed verification", () => {
        emit({ generation: 1, authenticating: true });
        expect(store.get(loginLoadingAtom)).toBe(true);
        expect(store.get(loginStepAtom)).toBe("otp");
        expect(store.get(otpResendCountdownAtom)).toBe(42);
        emit({ authenticating: false });
        expect(store.get(loginLoadingAtom)).toBe(false);
        expect(store.get(loginStepAtom)).toBe("otp");
        expect(store.get(otpResendCountdownAtom)).toBe(42);
    });
    it("resets the form after successful authentication and when an existing account is revoked", () => {
        emit({
            generation: 1,
            session: { user: { id: "a" }, access_token: "token" },
        });
        expect(store.get(loginStepAtom)).toBe("method-selection");
        expect(store.get(otpResendCountdownAtom)).toBe(0);
        store.set(loginStepAtom, "otp");
        store.set(otpResendCountdownAtom, 42);
        emit({ generation: 2, session: null, authenticating: true });
        expect(store.get(loginStepAtom)).toBe("method-selection");
        expect(store.get(otpResendCountdownAtom)).toBe(0);
    });
    it("rehydrates all saved keys after same-account sign-in without preference events", () => {
        const session = { user: { id: "a" }, access_token: "token" };
        const atoms = [googleApiKeyAtom, openAiApiKeyAtom, anthropicApiKeyAtom];
        savedPrefs.set("googleGenerativeAiApiKey", "google-key");
        savedPrefs.set("openAiApiKey", "openai-key");
        savedPrefs.set("anthropicApiKey", "anthropic-key");
        emit({ session });
        expect(atoms.map((atom) => store.get(atom))).toEqual([
            "google-key",
            "openai-key",
            "anthropic-key",
        ]);
        emit({ generation: 1, session: null });
        expect(atoms.map((atom) => store.get(atom))).toEqual(["", "", ""]);
        emit({ generation: 2, authenticating: true });
        emit({ session, authenticating: false });
        expect(atoms.map((atom) => store.get(atom))).toEqual([
            "google-key",
            "openai-key",
            "anthropic-key",
        ]);
    });
    it("reads keys after different-account preference cleanup", () => {
        savedPrefs.set("openAiApiKey", "old-account-key");
        emit({ session: { user: { id: "a" } } });
        expect(store.get(openAiApiKeyAtom)).toBe("old-account-key");
        emit({ generation: 1, session: null, authenticating: true });
        savedPrefs.clear();
        emit({ session: { user: { id: "b" } }, authenticating: false });
        expect(store.get(openAiApiKeyAtom)).toBe("");
    });
    it("follows a Plus Tools preference changed outside this window", () => {
        let notify: (change: { key: string; revision: number }) => void = () => {};
        (Zotero.Beaver as any).preferences = {
            subscribe: (listener: any) => {
                notify = listener;
                return () => {};
            },
            getSnapshot: () => ({ revision: 0 }),
        };
        attachAccountProjection({ status: "ready" } as any);
        store.set(requestPlusToolsAtom, false);
        savedPrefs.set("requestPlusTools", true);
        notify({ key: "requestPlusTools", revision: 1 });
        expect(store.get(requestPlusToolsAtom)).toBe(true);
        savedPrefs.set("requestPlusTools", false);
        notify({ key: "requestPlusTools", revision: 2 });
        expect(store.get(requestPlusToolsAtom)).toBe(false);
    });
    it("closes a first-run preview when the account changes", () => {
        emit({ session: { user: { id: "a" } } });
        store.set(firstRunPreviewAtom, true);
        emit({ generation: 1, session: { user: { id: "b" } } });
        expect(store.get(firstRunPreviewAtom)).toBe(false);
    });
});
