import { installMutationInstance } from '../../helpers/mutationInstance';
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@beaver/agent-core/platform/logger", () => ({
  logger: vi.fn(),
}));

import {
  executeManageTagsAction,
  undoManageTagsAction,
} from "../../../src/services/manualActions/manageTagsActions";

describe("undoManageTagsAction", () => {
  let item: {
    getTags: ReturnType<typeof vi.fn>;
    addTag: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    item = {
      getTags: vi.fn(() => []),
      addTag: vi.fn(),
      save: vi.fn().mockResolvedValue(undefined),
    };

    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      Libraries: {
        userLibraryID: 1,
      },
      Groups: {
        getLibraryIDFromGroupID: vi.fn((groupID: number) =>
          groupID === 42 ? 12 : null,
        ),
        getGroupIDFromLibraryID: vi.fn((libraryID: number) =>
          libraryID === 12 ? 42 : null,
        ),
      },
      Items: {
        getAsync: vi.fn(async () => [{ key: "ITEMKEY" }]),
        getByLibraryAndKeyAsync: vi.fn(
          async (libraryID: number, key: string) =>
            libraryID === 12 && key === "ITEMKEY" ? item : null,
        ),
        loadDataTypes: vi.fn().mockResolvedValue(undefined),
      },
      Tags: {
        getID: vi.fn(() => 33),
        getTagItems: vi.fn().mockResolvedValue([101]),
        getColor: vi.fn(() => null),
        removeFromLibrary: vi.fn().mockResolvedValue(undefined),
        setColor: vi.fn().mockResolvedValue(undefined),
      },
      DB: {
        executeTransaction: vi.fn(async (callback: () => Promise<void>) =>
          callback(),
        ),
      },
    };
  });

  it("uses the portable action library when a numeric snapshot prefix came from another device", async () => {
    await undoManageTagsAction({
      proposed_data: {
        library_id: 7,
        library_ref: "g42",
        action: "delete",
        name: "reviewed",
      },
      result_data: {
        // Device A stored its local group-library rowid (7). On this
        // device the same group resolves to rowid 12.
        affected_item_ids: ["7-ITEMKEY"],
      },
    } as any);

    expect(Zotero.Items.getByLibraryAndKeyAsync).toHaveBeenCalledWith(
      12,
      "ITEMKEY",
    );
    expect(Zotero.Items.getByLibraryAndKeyAsync).not.toHaveBeenCalledWith(
      7,
      "ITEMKEY",
    );
    expect(Zotero.Items.loadDataTypes).toHaveBeenCalledWith([item], ["tags"]);
    expect(item.addTag).toHaveBeenCalledWith("reviewed");
    expect(item.save).toHaveBeenCalledTimes(1);
  });

  it("writes portable item IDs into new snapshots", async () => {
    const result = await executeManageTagsAction({
      proposed_data: {
        library_id: 7,
        library_ref: "g42",
        action: "delete",
        name: "reviewed",
      },
    } as any);

    expect(result).toMatchObject({
      library_id: 12,
      library_ref: "g42",
      affected_item_ids: ["g42-ITEMKEY"],
    });
    expect(Zotero.Tags.getTagItems).toHaveBeenCalledWith(12, 33);
    expect(Zotero.Tags.removeFromLibrary).toHaveBeenCalledWith(12, [33]);
  });

  it("treats a delete as a no-op when the tag has no items in the target library", async () => {
    (Zotero.Tags.getTagItems as any).mockResolvedValue([]);

    const result = await executeManageTagsAction({
      proposed_data: {
        library_id: 7,
        library_ref: "g42",
        action: "delete",
        name: "reviewed",
      },
    } as any);

    expect(result).toMatchObject({ items_affected: 0, affected_item_ids: [] });
    expect(Zotero.Tags.removeFromLibrary).not.toHaveBeenCalled();
  });

  it("refuses a delete without writing when the tag's item count changed since the proposal", async () => {
    (Zotero.Tags.getTagItems as any).mockResolvedValue([101, 102, 103]);

    await expect(executeManageTagsAction({
      proposed_data: {
        library_id: 7,
        library_ref: "g42",
        action: "delete",
        name: "reviewed",
        baseline: { item_count: 1, is_merge: null },
      },
    } as any)).rejects.toMatchObject({
      code: "stale_proposal",
      message: expect.stringContaining("is now on 3 items, not 1"),
    });
    expect(Zotero.Tags.removeFromLibrary).not.toHaveBeenCalled();
  });

  it("deletes anyway when the user skips the check", async () => {
    (Zotero.Tags.getTagItems as any).mockResolvedValue([101, 102, 103]);

    await executeManageTagsAction({
      proposed_data: {
        library_id: 7,
        library_ref: "g42",
        action: "delete",
        name: "reviewed",
        baseline: { item_count: 1 },
      },
    } as any, { skipStaleCheck: true });

    expect(Zotero.Tags.removeFromLibrary).toHaveBeenCalledWith(12, [33]);
  });

  it("refuses a rename that would now merge into a tag created since the proposal", async () => {
    (Zotero.Tags as any).rename = vi.fn().mockResolvedValue(undefined);
    (Zotero.Tags.getID as any).mockImplementation((name: string) => (name === "reviewed" || name === "done" ? 33 : false));

    await expect(executeManageTagsAction({
      proposed_data: {
        library_id: 7,
        library_ref: "g42",
        action: "rename",
        name: "reviewed",
        new_name: "done",
        baseline: { item_count: 1, is_merge: false },
      },
    } as any)).rejects.toMatchObject({
      code: "stale_proposal",
      message: expect.stringContaining("'done' now exists"),
    });
    expect((Zotero.Tags as any).rename).not.toHaveBeenCalled();
  });

  it("applies a proposal whose tag is as the user saw it", async () => {
    (Zotero.Tags as any).rename = vi.fn().mockResolvedValue(undefined);
    (Zotero.Tags.getID as any).mockImplementation((name: string) => (name === "reviewed" ? 33 : false));

    await executeManageTagsAction({
      proposed_data: {
        library_id: 7,
        library_ref: "g42",
        action: "rename",
        name: "reviewed",
        new_name: "done",
        baseline: { item_count: 1, is_merge: false },
      },
    } as any);

    expect((Zotero.Tags as any).rename).toHaveBeenCalledWith(12, "reviewed", "done");
  });
});


describe("manage_tags rename merge undo", () => {
  type FakeItem = {
    id: number;
    key: string;
    tags: Set<string>;
    getTags: () => { tag: string }[];
    addTag: ReturnType<typeof vi.fn>;
    removeTag: ReturnType<typeof vi.fn>;
    save: ReturnType<typeof vi.fn>;
  };

  const makeItem = (id: number, key: string, tags: string[]): FakeItem => {
    const item: FakeItem = {
      id,
      key,
      tags: new Set(tags),
      getTags: () => [...item.tags].map((tag) => ({ tag })),
      addTag: vi.fn((tag: string) => item.tags.add(tag)),
      removeTag: vi.fn((tag: string) => item.tags.delete(tag)),
      save: vi.fn().mockResolvedValue(undefined),
    };
    return item;
  };

  const tagIDs: Record<string, number> = { "Ocean Threats": 33, "Fishing Policy": 44 };
  let itemsByID: Map<number, FakeItem>;
  // Items per tagID in library 12 (group 42).
  let tagItems: Record<number, number[]>;

  const proposal = {
    library_id: 12,
    library_ref: "g42",
    action: "rename",
    name: "Ocean Threats",
    new_name: "Fishing Policy",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    itemsByID = new Map([
      [201, makeItem(201, "ONLYSRC1", ["Ocean Threats"])],
      [202, makeItem(202, "BOTHTAGS", ["Ocean Threats", "Fishing Policy"])],
      [203, makeItem(203, "ONLYTGT1", ["Fishing Policy"])],
    ]);
    tagItems = { 33: [201, 202], 44: [202, 203] };

    (globalThis as any).Zotero = {
      ...(globalThis as any).Zotero,
      Libraries: { userLibraryID: 1, get: () => ({ name: "Group" }) },
      Beaver: { ...Zotero.Beaver, searchableLibraryIds: [1, 12] },
      Groups: {
        getLibraryIDFromGroupID: vi.fn((groupID: number) => (groupID === 42 ? 12 : null)),
        getGroupIDFromLibraryID: vi.fn((libraryID: number) => (libraryID === 12 ? 42 : null)),
      },
      Items: {
        getAsync: vi.fn(async (ids: number[]) => ids.map((id) => itemsByID.get(id) ?? null)),
        getByLibraryAndKeyAsync: vi.fn(async (libraryID: number, key: string) =>
          libraryID === 12 ? [...itemsByID.values()].find((i) => i.key === key) ?? null : null,
        ),
        loadDataTypes: vi.fn().mockResolvedValue(undefined),
      },
      Tags: {
        getID: vi.fn((name: string) => tagIDs[name.normalize()] ?? false),
        getTagItems: vi.fn(async (libraryID: number, tagID: number) =>
          libraryID === 12 ? tagItems[tagID] ?? [] : [],
        ),
        getColor: vi.fn(() => null),
        rename: vi.fn().mockResolvedValue(undefined),
        setColor: vi.fn().mockResolvedValue(undefined),
      },
      DB: {
        executeTransaction: vi.fn(async (callback: () => Promise<void>) => callback()),
      },
    };
  });

  /** Mimic Zotero's merge: every item with the source tag now has only the target. */
  const mergeInZotero = () => {
    for (const id of tagItems[33]) {
      const item = itemsByID.get(id)!;
      item.tags.delete("Ocean Threats");
      item.tags.add("Fishing Policy");
    }
  };

  it("checks the portable target before undoing a rename in an excluded group", async () => {
    (Zotero as any).Beaver.searchableLibraryIds = [1, 7];
    await expect(undoManageTagsAction({ proposed_data: { ...proposal, library_id: 7 }, result_data: {} } as any))
      .rejects.toMatchObject({ code: "library_not_searchable" });
    expect(Zotero.Tags.rename).not.toHaveBeenCalled();
    expect(Zotero.Tags.setColor).not.toHaveBeenCalled();
  });

  it("skips color restoration if access is revoked after the rename", async () => {
    vi.mocked(Zotero.Tags.rename).mockImplementationOnce(async () => {
      (Zotero as any).Beaver.searchableLibraryIds = [];
    });
    await undoManageTagsAction({
      proposed_data: proposal,
      result_data: { old_color: { color: "#111111", position: 0 } },
    } as any);
    expect(Zotero.Tags.rename).toHaveBeenCalledOnce();
    expect(Zotero.Tags.setColor).not.toHaveBeenCalled();
  });

  it("stops before restoring a tag if access changes while loading items", async () => {
    vi.mocked(Zotero.Items.loadDataTypes).mockImplementationOnce(async () => {
      (Zotero as any).Beaver.searchableLibraryIds = [];
    });
    await expect(undoManageTagsAction({
      proposed_data: { ...proposal, action: "delete" },
      result_data: { affected_item_ids: ["g42-ONLYSRC1"] },
    } as any)).rejects.toMatchObject({ code: "library_not_searchable" });
    expect(itemsByID.get(201)!.save).not.toHaveBeenCalled();
  });

  it("records which merged items already had the target tag", async () => {
    const result = await executeManageTagsAction({ proposed_data: proposal } as any);

    expect(result).toMatchObject({
      is_merge: true,
      affected_item_ids: ["g42-ONLYSRC1", "g42-BOTHTAGS"],
      target_item_ids: ["g42-BOTHTAGS"],
    });
  });

  it("removes the target tag on undo only from items that lacked it before the merge", async () => {
    const result = await executeManageTagsAction({ proposed_data: proposal } as any);
    mergeInZotero();

    await undoManageTagsAction({ proposed_data: proposal, result_data: result } as any);

    const [onlySource, both, onlyTarget] = [201, 202, 203].map((id) => itemsByID.get(id)!);
    expect([...onlySource.tags]).toEqual(["Ocean Threats"]);
    expect([...both.tags].sort()).toEqual(["Fishing Policy", "Ocean Threats"]);
    expect([...onlyTarget.tags]).toEqual(["Fishing Policy"]);
    expect(both.removeTag).not.toHaveBeenCalled();
    expect(onlyTarget.save).not.toHaveBeenCalled();
    expect(onlySource.save).toHaveBeenCalledTimes(1);
    expect(Zotero.Tags.rename).toHaveBeenCalledTimes(1);
  });

  it("keeps the target tag on every item when undoing a merge recorded without target items", async () => {
    mergeInZotero();

    await undoManageTagsAction({
      proposed_data: proposal,
      result_data: {
        is_merge: true,
        affected_item_ids: ["g42-ONLYSRC1", "g42-BOTHTAGS"],
      },
    } as any);

    const [onlySource, both] = [201, 202].map((id) => itemsByID.get(id)!);
    expect([...onlySource.tags].sort()).toEqual(["Fishing Policy", "Ocean Threats"]);
    expect([...both.tags].sort()).toEqual(["Fishing Policy", "Ocean Threats"]);
    expect(onlySource.removeTag).not.toHaveBeenCalled();
  });

  const useColors = (colors: Record<string, { color: string; position: number }>) => {
    (Zotero.Tags.getColor as any).mockImplementation((libraryID: number, name: string) =>
      libraryID === 12 ? colors[name] ?? null : null,
    );
  };

  it("restores both tags' colors in their original order on merge undo", async () => {
    useColors({
      "Ocean Threats": { color: "#AA0000", position: 2 },
      "Fishing Policy": { color: "#0000BB", position: 0 },
    });
    const result = await executeManageTagsAction({ proposed_data: proposal } as any);
    expect(result.target_color).toEqual({ color: "#0000BB", position: 0 });
    mergeInZotero();

    await undoManageTagsAction({ proposed_data: proposal, result_data: result } as any);

    expect((Zotero.Tags.setColor as any).mock.calls).toEqual([
      [12, "Fishing Policy", false],
      [12, "Fishing Policy", "#0000BB", 0],
      [12, "Ocean Threats", "#AA0000", 2],
    ]);
  });

  it("removes the source color from a target that had none on merge undo", async () => {
    useColors({ "Ocean Threats": { color: "#AA0000", position: 1 } });
    const result = await executeManageTagsAction({ proposed_data: proposal } as any);
    expect(result.target_color).toBeNull();
    mergeInZotero();

    await undoManageTagsAction({ proposed_data: proposal, result_data: result } as any);

    expect((Zotero.Tags.setColor as any).mock.calls).toEqual([
      [12, "Fishing Policy", false],
      [12, "Ocean Threats", "#AA0000", 1],
    ]);
  });

  it("detects a colored target and records its color when the new name is spelled in decomposed form", async () => {
    tagIDs["Caf\u00e9"] = 44;
    // Only the color puts the target in the library.
    tagItems[44] = [];
    useColors({ "Caf\u00e9": { color: "#0000BB", position: 0 } });

    const result = await executeManageTagsAction({
      proposed_data: { ...proposal, new_name: "Cafe\u0301" },
    } as any);

    expect(result.is_merge).toBe(true);
    expect(result.target_color).toEqual({ color: "#0000BB", position: 0 });
    delete tagIDs["Caf\u00e9"];
  });

  it("leaves the target color alone when undoing a merge recorded without it", async () => {
    mergeInZotero();

    await undoManageTagsAction({
      proposed_data: proposal,
      result_data: {
        is_merge: true,
        affected_item_ids: ["g42-ONLYSRC1", "g42-BOTHTAGS"],
        old_color: { color: "#AA0000", position: 1 },
      },
    } as any);

    expect((Zotero.Tags.setColor as any).mock.calls).toEqual([
      [12, "Ocean Threats", "#AA0000", 1],
    ]);
  });

  it("treats a target tag that exists only in another library as a plain rename", async () => {
    // The global tag row exists, but no item in library 12 carries it.
    tagItems[44] = [];

    const result = await executeManageTagsAction({
      proposed_data: { ...proposal, baseline: { item_count: 2, is_merge: false } },
    } as any);

    expect(result.is_merge).toBe(false);
    expect(result).not.toHaveProperty("target_item_ids");
    expect(Zotero.Tags.rename).toHaveBeenCalledWith(12, "Ocean Threats", "Fishing Policy");

    await undoManageTagsAction({ proposed_data: proposal, result_data: result } as any);
    expect(Zotero.Tags.rename).toHaveBeenLastCalledWith(12, "Fishing Policy", "Ocean Threats");
  });

  it("refuses a rename proposed as a merge once the target is gone from the library", async () => {
    tagItems[44] = [];

    await expect(executeManageTagsAction({
      proposed_data: { ...proposal, baseline: { is_merge: true } },
    } as any)).rejects.toMatchObject({ code: "stale_proposal" });
    expect(Zotero.Tags.rename).not.toHaveBeenCalled();
  });
});

beforeEach(installMutationInstance);
