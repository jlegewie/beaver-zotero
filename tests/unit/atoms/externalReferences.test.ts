import { beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "jotai";

const mocks = vi.hoisted(() => ({
  resolveItemReference: vi.fn(),
  findExistingReference: vi.fn(),
  loadFullItemDataWithAllTypes: vi.fn(),
}));

vi.mock("../../../src/utils/libraryIdentity", async () => {
  const actual = await vi.importActual<
    typeof import("../../../src/utils/libraryIdentity")
  >("../../../src/utils/libraryIdentity");
  return {
    ...actual,
    resolveItemReference: mocks.resolveItemReference,
  };
});

vi.mock("../../../src/utils/findExistingReference", () => ({
  findExistingReference: mocks.findExistingReference,
}));

vi.mock("../../../src/utils/zoteroUtils", () => ({
  loadFullItemDataWithAllTypes: mocks.loadFullItemDataWithAllTypes,
}));

vi.mock("@beaver/agent-core/platform/logger", () => ({
  logger: vi.fn(),
}));

import { checkExternalReferencesAtom, ingestCitationRecordsAtom, markExternalReferenceImportedAtom, restoreCitationRecordsAtom } from "../../../src/services/agentRuns/citationMatches";
import { activeRunAtom } from "@beaver/agent-core/run-state/atoms";
import { threadAgentActionsAtom } from "../../../src/services/agentRuns/chatAgentActions";
import { addExternalReferencesToMappingAtom, clearExternalReferenceCacheAtom, externalReferenceChecksAtom, externalReferenceItemMappingAtom, externalReferenceMappingAtom } from "@beaver/agent-core/citations/externalReferences";
import type { ExternalReference } from "@beaver/agent-core/types/externalReferences";

describe("checkExternalReferencesAtom", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      Libraries: { userLibraryID: 7 },
      Groups: {
        getLibraryIDFromGroupID: vi.fn((groupID: number) =>
          groupID === 42 ? 12 : false,
        ),
      },
    };
    mocks.resolveItemReference.mockImplementation(async (ref: any) => ({
      status: "found",
      item: {
        libraryID: ref.library_ref === "u" ? 7 : 12,
        key: ref.zotero_key,
      },
    }));
    mocks.loadFullItemDataWithAllTypes.mockResolvedValue(undefined);
  });

  it("keeps references of a local failure and the instance guard when reconciling", async () => {
    const store = createStore();
    const ref = { source: "openalex", source_id: "W1", title: "Local failure", library_items: [] };
    store.set(activeRunAtom, {
      id: "local", status: "error", error: { type: "connection_error" },
      model_messages: [{ kind: "request", parts: [{
        part_kind: "tool-return", tool_name: "search_external", tool_call_id: "call", content: "ok",
        metadata: { view: { view_type: "external_reference_list", tool_name: "search_external", references: [ref] } },
      }] }],
    } as any);
    store.set(threadAgentActionsAtom, [{
      id: "import", action_type: "import_item", status: "applied",
      proposed_data: { source: { external_id: "W2" } },
      result_data: { library_ref: "u", library_id: 7, zotero_key: "REMOTE01" },
    }] as any);
    store.set(restoreCitationRecordsAtom, true);
    store.set(markExternalReferenceImportedAtom, "W2", { library_ref: "u", library_id: 7, zotero_key: "REMOTE01" }, "remote");
    expect(store.get(externalReferenceItemMappingAtom).W2).toBeUndefined();
    store.set(restoreCitationRecordsAtom);
    expect(store.get(externalReferenceMappingAtom).W1).toMatchObject(ref);
    await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom)).toEqual({ W1: null, W2: null }));
    expect(mocks.resolveItemReference).not.toHaveBeenCalled();
  });

  it("does not replace a verified match with a streamed duplicate hint", async () => {
    const store = createStore();
    const ref = { source: "openalex", source_id: "W1", library_items: [] };
    mocks.findExistingReference.mockResolvedValueOnce({ libraryID: 7, key: "PERSON01" });
    await store.set(checkExternalReferencesAtom, [ref]);
    store.set(ingestCitationRecordsAtom, [], [{
      id: "duplicate", action_type: "create_item", status: "error", proposed_data: { item: ref },
      error_details: { error_code: "already_in_library", existing_item: { library_ref: "g42", zotero_key: "GROUP001" } },
    }] as any);
    expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe("PERSON01");
    expect(mocks.resolveItemReference).not.toHaveBeenCalled();
  });

  it("keeps a verified personal fallback while rechecking a historical group duplicate", async () => {
    const store = createStore();
    const ref = { source: "openalex", source_id: "W1", library_items: [] };
    const group = { library_ref: "g42", library_id: 12, zotero_key: "GROUP001" };
    const personal = { library_ref: "u", library_id: 7, zotero_key: "PERSON01" };
    store.set(markExternalReferenceImportedAtom, "W1", personal, "duplicate");
    store.set(threadAgentActionsAtom, [{
      id: "dup", action_type: "create_item", status: "error", proposed_data: { item: ref },
      error_details: { error_code: "already_in_library", existing_item: group },
    }] as any);
    mocks.resolveItemReference.mockResolvedValueOnce({ status: "not_found" });
    mocks.findExistingReference.mockResolvedValueOnce({ libraryID: 7, key: personal.zotero_key });
    store.set(restoreCitationRecordsAtom);
    expect(store.get(externalReferenceItemMappingAtom).W1).toEqual(personal);
    await vi.waitFor(() => expect(store.get(externalReferenceChecksAtom).get("W1")?.refreshing).toBeUndefined());
    // The key remains a hint, even though the personal copy is still the verified one.
    store.set(restoreCitationRecordsAtom);
    expect(store.get(externalReferenceItemMappingAtom).W1).toEqual(personal);
    await vi.waitFor(() => expect(store.get(externalReferenceItemMappingAtom).W1).toEqual(group));
  });

  it("skips trashed candidates and keeps looking for a live copy", async () => {
    const store = createStore();
    mocks.resolveItemReference.mockResolvedValueOnce({
      status: "found", item: { libraryID: 7, key: "TRASHED1", deleted: true },
    });
    await store.set(checkExternalReferencesAtom, [{
      source: "openalex", source_id: "W123", title: "Work",
      library_items: [
        { item_id: "first", library_id: 7, library_ref: "u", zotero_key: "TRASHED1" },
        { item_id: "second", library_id: 12, library_ref: "g42", zotero_key: "LIVEITEM" },
      ],
    }]);
    expect(store.get(externalReferenceItemMappingAtom).W123?.zotero_key).toBe("LIVEITEM");
    expect(mocks.loadFullItemDataWithAllTypes).toHaveBeenCalledWith([expect.objectContaining({ key: "LIVEITEM" })]);
  });

  it("keeps an import marked while the lookup ran over the lookup's stale \"not in library\"", async () => {
    const store = createStore();
    const imported = { library_id: 7, zotero_key: "NEWKEY12", library_ref: "u" };
    // The import lands while the library search is still out.
    mocks.findExistingReference.mockImplementationOnce(async () => {
      store.set(markExternalReferenceImportedAtom, "W555", imported);
      return null;
    });

    await store.set(checkExternalReferencesAtom, [{ source: "openalex", source_id: "W555", title: "Paper" } as ExternalReference]);

    expect(store.get(externalReferenceItemMappingAtom).W555).toEqual(imported);
  });

  it("lets library_ref win over a stale numeric id when prioritizing personal items", async () => {
    const store = createStore();
    const ref: ExternalReference = {
      source: "openalex",
      source_id: "W123",
      title: "Portable identities",
      library_items: [
        {
          item_id: "group-copy",
          library_id: 1,
          library_ref: "g42",
          zotero_key: "GROUP123",
        },
        {
          item_id: "personal-copy",
          library_id: 99,
          library_ref: "u",
          zotero_key: "USER1234",
        },
      ],
    };

    await store.set(checkExternalReferencesAtom, [ref]);

    expect(mocks.resolveItemReference).toHaveBeenCalledTimes(1);
    expect(mocks.resolveItemReference).toHaveBeenCalledWith(
      expect.objectContaining({
        library_ref: "u",
        zotero_key: "USER1234",
      }),
    );
    expect(store.get(externalReferenceItemMappingAtom).W123).toMatchObject({
      library_id: 7,
      library_ref: "u",
      zotero_key: "USER1234",
    });
  });

  it("checks again when another source's snapshot finds a copy the first check missed", async () => {
    const store = createStore();
    mocks.findExistingReference.mockResolvedValue(null);
    const openalex: ExternalReference = { source: "openalex", source_id: "W9", title: "Work", library_items: [] };
    await store.set(checkExternalReferencesAtom, [openalex]);
    expect(store.get(externalReferenceItemMappingAtom).W9).toBeNull();

    const combined: ExternalReference = {
      ...openalex,
      source: "pubmed",
      identifiers: { pmid: "41234567" },
      library_items: [{ item_id: "", library_id: 7, library_ref: "u", zotero_key: "PMIDCOPY" }],
    };
    await store.set(checkExternalReferencesAtom, [combined]);
    expect(store.get(externalReferenceItemMappingAtom).W9).toMatchObject({ zotero_key: "PMIDCOPY" });

    // A record that still lists no copy keeps the cached answer.
    mocks.findExistingReference.mockClear();
    await store.set(checkExternalReferencesAtom, [openalex]);
    expect(mocks.findExistingReference).not.toHaveBeenCalled();
  });

  it("withdraws an old miss during a group check and keeps it withdrawn on failure", async () => {
    const store = createStore();
    const ref = { source_id: "W1", source: "openalex", title: "Work", library_items: [] };
    mocks.findExistingReference.mockResolvedValue(null);
    await store.set(checkExternalReferencesAtom, [ref]);
    expect(store.get(externalReferenceItemMappingAtom).W1).toBeNull();
    mocks.resolveItemReference.mockRejectedValueOnce(new Error("unavailable"));
    const checking = store.set(checkExternalReferencesAtom, [{
      ...ref, library_items: [{ item_id: "group", library_id: 12, library_ref: "g42", zotero_key: "GROUP123" }],
    }]);
    expect(store.get(externalReferenceItemMappingAtom).W1).toBeUndefined();
    await checking;
    expect(store.get(externalReferenceItemMappingAtom).W1).toBeUndefined();
    expect(store.get(externalReferenceChecksAtom).get("W1")?.status).toBe("failed");
  });

  it("lets a new group copy supersede a pending personal-library search", async () => {
    const store = createStore();
    let finish!: (value: null) => void;
    mocks.findExistingReference.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const ref = { source_id: "W1", source: "openalex", title: "Work", library_items: [] };
    const initial = store.set(checkExternalReferencesAtom, [ref]);
    await store.set(checkExternalReferencesAtom, [{
      ...ref, library_items: [{ item_id: "group", library_id: 12, library_ref: "g42", zotero_key: "GROUP123" }],
    }]);
    finish(null);
    await initial;
    expect(store.get(externalReferenceItemMappingAtom).W1).toMatchObject({ zotero_key: "GROUP123" });
  });

  it("keeps a failed group read distinct from a confirmed miss", async () => {
    const store = createStore();
    mocks.resolveItemReference.mockRejectedValueOnce(new Error("group unavailable"));
    mocks.findExistingReference.mockResolvedValue(null);
    await store.set(checkExternalReferencesAtom, [{
      source_id: "W1", source: "openalex", title: "Work",
      library_items: [{ item_id: "copy", library_id: 12, library_ref: "g42", zotero_key: "GROUP123" }],
    }]);
    expect(store.get(externalReferenceItemMappingAtom)).toEqual({});
    expect(store.get(externalReferenceChecksAtom).get("W1")?.status).toBe("failed");
  });

  it.each(["import", "clear"])("drops a late match after a newer %s", async (mode) => {
    const store = createStore();
    let finish!: (item: unknown) => void;
    mocks.findExistingReference.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const checking = store.set(checkExternalReferencesAtom, [{
      source_id: "W1", source: "openalex", title: "Work", library_items: [],
    }]);
    const newer = { W1: { library_id: 12, zotero_key: "GROUP123" } };
    if (mode === "import") store.set(externalReferenceItemMappingAtom, newer);
    else store.set(clearExternalReferenceCacheAtom);
    finish({ libraryID: 7, key: "PERSONAL" });
    await checking;
    expect(store.get(externalReferenceItemMappingAtom)).toEqual(mode === "import" ? newer : {});
  });

  it("retains identifiers while a newer group copy supersedes a pending lookup", async () => {
    const store = createStore();
    const ref = { source_id: "W1", source: "openalex", title: "Work", library_items: [] };
    const doi = "10.1234/paper";
    let finish!: (value: null) => void;
    mocks.findExistingReference.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockImplementation(async (_, data) => data.DOI === doi ? { libraryID: 7, key: "PERSONAL" } : null);
    const initial = store.set(checkExternalReferencesAtom, [{ ...ref, identifiers: { doi } }]);
    mocks.resolveItemReference.mockResolvedValueOnce({ status: "not_found" });
    await store.set(checkExternalReferencesAtom, [{
      ...ref, source: "pubmed", identifiers: { pmid: "1234" },
      library_items: [{ item_id: "g", library_id: 12, library_ref: "g42", zotero_key: "GONE1234" }],
    }]);
    finish(null);
    await initial;
    expect(mocks.findExistingReference).toHaveBeenLastCalledWith(7, expect.objectContaining({ DOI: doi, PMID: "1234" }));
    expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe("PERSONAL");
  });

  it("retries from an older snapshot with the latest library check, including a newer empty list", async () => {
    const store = createStore();
    const old = { source_id: "W1", source: "openalex", title: "Work", library_checked_at: "2026-01-01T00:00:00Z",
      library_items: [{ item_id: "g", library_id: 12, library_ref: "g42", zotero_key: "STALE123" }] };
    const latest = { ...old, library_checked_at: "2026-02-01T00:00:00Z", library_items: [], identifiers: { doi: "10.1234/new" } };
    store.set(addExternalReferencesToMappingAtom, [latest]);
    mocks.findExistingReference.mockResolvedValue(null);
    await store.set(checkExternalReferencesAtom, [old]);
    expect(mocks.resolveItemReference).not.toHaveBeenCalled();
    expect(mocks.findExistingReference).toHaveBeenCalledWith(7, expect.objectContaining({ DOI: "10.1234/new" }));
    expect(store.get(externalReferenceItemMappingAtom).W1).toBeNull();
  });

  it("can retry a failed group lookup even if the triggering row was the only source of the copy", async () => {
    const store = createStore();
    const old = { source_id: "W1", source: "openalex", title: "Work", library_items: [] };
    mocks.resolveItemReference.mockRejectedValueOnce(new Error("group read failed"));
    mocks.findExistingReference.mockResolvedValue(null);
    await store.set(checkExternalReferencesAtom, [{
      ...old, library_items: [{ item_id: "g", library_id: 12, library_ref: "g42", zotero_key: "GROUP123" }],
    }]);
    await store.set(checkExternalReferencesAtom, [old]);
    expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe("GROUP123");
  });

  it("uses a newer confirmed copy in place of a previously recorded one", async () => {
    const store = createStore();
    const old = { source_id: "W1", source: "openalex", library_checked_at: "2026-01-01T00:00:00Z",
      library_items: [{ item_id: "g", library_ref: "g42", library_id: 12, zotero_key: "FIRSTKEY" }] };
    await store.set(checkExternalReferencesAtom, [old]);
    await store.set(checkExternalReferencesAtom, [{
      ...old, library_checked_at: "2026-02-01T00:00:00Z", library_items: [{ ...old.library_items[0], zotero_key: "NEWERKEY" }],
    }]);
    await store.set(checkExternalReferencesAtom, [old]);
    expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe("NEWERKEY");
    expect(mocks.resolveItemReference).toHaveBeenCalledTimes(2);
  });

  it("reuses a confirmed personal miss until the search changes", async () => {
    const store = createStore();
    const ref = { source_id: "W1", source: "openalex", title: "Work", library_items: [], identifiers: { doi: "10.1234/paper" } };
    mocks.findExistingReference.mockResolvedValue(null);
    await store.set(checkExternalReferencesAtom, [ref]);
    await store.set(checkExternalReferencesAtom, [{ ...ref, citation_count: 2 }]);
    expect(mocks.findExistingReference).toHaveBeenCalledTimes(1);
    expect(store.get(externalReferenceItemMappingAtom).W1).toBeNull();
    await store.set(checkExternalReferencesAtom, [{ ...ref, identifiers: { pmid: "123" } }]);
    expect(mocks.findExistingReference).toHaveBeenCalledTimes(2);
    expect(mocks.findExistingReference).toHaveBeenLastCalledWith(7, expect.objectContaining({ DOI: "10.1234/paper", PMID: "123" }));
  });

  it("publishes later rows while the first lookup is still pending", async () => {
    vi.useFakeTimers();
    try {
      const store = createStore();
      const refs = Array.from({ length: 12 }, (_, i) => ({
        source_id: 'W' + i, source: "openalex", title: "Work", library_items: [],
      }));
      let finish!: (value: null) => void;
      mocks.findExistingReference.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValue(null);
      const done = store.set(checkExternalReferencesAtom, refs);
      await vi.advanceTimersByTimeAsync(10);
      expect(store.get(externalReferenceItemMappingAtom).W0).toBeUndefined();
      expect(store.get(externalReferenceItemMappingAtom).W11).toBeNull();
      finish(null);
      await done;
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts stronger evidence at the instant a miss is published", async () => {
    const store = createStore();
    const ref = { source_id: "W1", source: "openalex", title: "Work", library_items: [] };
    mocks.findExistingReference.mockResolvedValue(null);
    const unsubscribe = store.sub(externalReferenceChecksAtom, () => {
      if (store.get(externalReferenceChecksAtom).get("W1")?.status === "miss") {
        void store.set(checkExternalReferencesAtom, [{
          ...ref, library_items: [{ item_id: "g", library_id: 12, library_ref: "g42", zotero_key: "LIVEITEM" }],
        }]);
      }
    });
    await store.set(checkExternalReferencesAtom, [ref]);
    unsubscribe();
    expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe("LIVEITEM");
  });

  it("lets an exact identifier improve a completed title match", async () => {
    const store = createStore();
    const ref = { source_id: "W1", source: "openalex", title: "Work", library_items: [] };
    mocks.findExistingReference.mockImplementation(async (_, data) => ({
      libraryID: 7, key: data.DOI ? "DOIITEM1" : "FUZZY001",
    }));
    await store.set(checkExternalReferencesAtom, [ref]);
    expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe("FUZZY001");
    await store.set(checkExternalReferencesAtom, [{ ...ref, identifiers: { doi: "10.1234/work" } }]);
    expect(store.get(externalReferenceItemMappingAtom).W1?.zotero_key).toBe("DOIITEM1");
  });

  it("shares the limit across separate calls and drops queued work on reset", async () => {
    const store = createStore();
    let release!: (item: null) => void;
    const slow = new Promise((resolve) => { release = resolve; });
    mocks.findExistingReference.mockReturnValue(slow);
    const jobs = Array.from({ length: 20 }, (_, n) => store.set(checkExternalReferencesAtom, [{
      source_id: "W" + n, source: "openalex", title: "Paper", library_items: [],
    }]));
    expect(mocks.findExistingReference).toHaveBeenCalledTimes(6);
    store.set(clearExternalReferenceCacheAtom);
    release(null);
    await Promise.all(jobs);
    expect(mocks.findExistingReference).toHaveBeenCalledTimes(6);
    expect(store.get(externalReferenceItemMappingAtom)).toEqual({});
  });

  it("starts the timeout when a lookup gets a turn in a large batch", async () => {
    vi.useFakeTimers();
    try {
      const store = createStore();
      let active = 0;
      let peak = 0;
      mocks.findExistingReference.mockImplementation(async () => {
        peak = Math.max(++active, peak);
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        active--;
        return null;
      });
      const refs = Array.from({ length: 40 }, (_, i) => ({
        source_id: 'W' + i, source: "openalex", title: "Work", library_items: [],
      }));
      const done = store.set(checkExternalReferencesAtom, refs);
      await vi.runAllTimersAsync();
      await done;
      expect(peak).toBe(6);
      expect(Object.keys(store.get(externalReferenceItemMappingAtom))).toHaveLength(40);
      expect([...store.get(externalReferenceChecksAtom).values()].every((check) => check.status === "miss")).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  // Reopening a thread starts the search and maps its applied imports while it
  // runs; a search that finds nothing must not erase that.
  it("keeps an item recorded while the search ran when the search finds nothing", async () => {
    const store = createStore();
    let finishSearch: (value: null) => void = () => {};
    mocks.findExistingReference.mockReturnValue(new Promise((resolve) => { finishSearch = resolve; }));
    const page: ExternalReference = { source: "exa", source_id: "web-NR67MTOGP2", url: "https://www.ipcc.ch/report.pdf" };

    const checking = store.set(checkExternalReferencesAtom, [page]);
    store.set(externalReferenceItemMappingAtom, { "web-NR67MTOGP2": { library_id: 7, zotero_key: "KX5JEL2Z" } });
    finishSearch(null);
    await checking;

    expect(store.get(externalReferenceItemMappingAtom)["web-NR67MTOGP2"]).toMatchObject({ zotero_key: "KX5JEL2Z" });
  });
});
