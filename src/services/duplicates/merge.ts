import type {
    MergeItemsProposedData,
    MergeItemsResultData,
    MergeItemSnapshot,
} from "@beaver/agent-core/protocol/duplicates";
import type { AgentAction } from "@beaver/agent-core/agents/agentActionTypes";
import type {
    ActionValidateRequest,
    ActionExecuteRequest,
} from "../agentDataProvider/operationContext";
import type {
    WSAgentActionValidateResponse,
    WSAgentActionExecuteResponse,
} from "@beaver/agent-core/protocol/agentProtocol";
import {
    getDeferredToolPreference,
    checkLibraryExcluded,
} from "../agentDataProvider/utils";
import {
    modelObjectId,
    parseItemReference,
    resolveLibraryRef,
} from "../../utils/libraryIdentity";
import {
    describeGroup,
    duplicateError,
    loadDuplicateItems,
    stableJSON,
} from "./discovery";
import {
    checkAborted,
    type TimeoutContext,
} from "../agentDataProvider/timeout";

import { logger } from "@beaver/agent-core/platform/logger";
import { waitForDeferredCommits } from "../committedTransaction";
import {
    isZoteroTransactionTimeout,
    SNAPSHOT_TRANSACTION_WAIT_MS,
    waitForOpenTransaction,
    ZOTERO_TRANSACTION_WAIT_MS,
} from "../openTransaction";
import { nativeMergeTransaction } from "./nativeMergeTransaction";
import { dismissNotePreviews } from "../notePreviews";
import { getAnnotationIDs } from "../../utils/zoteroDataLoading";

const OMIT = new Set(["key", "version", "dateModified", "lastRead"]);
async function snapshot(
    item: Zotero.Item,
    preserveReaderState = false,
): Promise<Record<string, unknown>> {
    await item.loadAllData();
    return JSON.parse(
        JSON.stringify(
            Object.fromEntries(
                Object.entries(item.toJSON({ mode: "full" })).filter(
                    ([k]) =>
                        !OMIT.has(k) ||
                        (preserveReaderState && k === "lastRead"),
                ),
            ),
        ),
    );
}
/** Includes children and the same-library inbound relations native merging rewrites. */
async function affectedItems(
    parents: Zotero.Item[],
    enforceLimit = true,
    ctx?: TimeoutContext,
): Promise<Zotero.Item[]> {
    const all = new Map<number, Zotero.Item>();
    async function visit(item: Zotero.Item): Promise<void> {
        if (ctx) checkAborted(ctx, "merge_items:inventory");
        if (all.has(item.id)) return;
        all.set(item.id, item);
        await item.loadAllData();
        const ids: number[] = item.isRegularItem()
            ? [...item.getAttachments(true), ...item.getNotes(true)]
            : item.isFileAttachment()
              ? await getAnnotationIDs(item, true)
              : [];
        for (const child of await Zotero.Items.getAsync(ids))
            await visit(child);
    }
    for (const parent of parents) await visit(parent);
    for (const item of [...all.values()]) {
        for (const relation of await (Zotero as any).Relations.getByObject(
            "item",
            Zotero.URI.getItemURI(item),
        )) {
            if (relation.subject.libraryID === parents[0].libraryID)
                all.set(relation.subject.id, relation.subject);
        }
    }
    if (enforceLimit && all.size > 2000)
        throw duplicateError(
            "This merge affects more than 2,000 objects. Merge a smaller group.",
        );
    return [...all.values()];
}
/**
 * Tear down any in-editor diff preview over the affected notes and wait for the
 * editor restore. This runs before any transaction is opened: the teardown
 * awaits iframe round trips and can take over a second, and the editor writes
 * it settles would otherwise wait on the very transaction that is holding the
 * database.
 */
async function settleNotePreviews(items: Zotero.Item[]): Promise<void> {
    for (const item of items)
        if (item.isNote() || item.isAttachment())
            await dismissNotePreviews(item.libraryID, item.key);
}
async function snapshots(
    items: Zotero.Item[],
    ctx?: TimeoutContext,
): Promise<Record<string, Record<string, unknown>>> {
    const state: Record<string, Record<string, unknown>> = {};
    for (const item of items) {
        if (ctx) checkAborted(ctx, "merge_items:snapshots");
        state[modelObjectId(item.libraryID, item.key)] = await snapshot(item);
    }
    return state;
}
/**
 * The part of a snapshot that decides whether a proposal is stale: the records
 * and, by the parents it holds, their children. Items that only link to them
 * are left out, and so are relations: the preview does not show them, merging
 * keeps whatever links exist, and merging a linked paper's duplicates redirects them.
 */
function reviewedState(
    state: Record<string, Record<string, unknown>>,
    records: Zotero.Item[],
): Record<string, Record<string, unknown>> {
    const { libraryID } = records[0];
    const recordIDs = new Set(records.map((i) => modelObjectId(libraryID, i.key)));
    const isReviewed = (id: string): boolean => {
        if (recordIDs.has(id)) return true;
        const parent = state[id]?.parentItem;
        return typeof parent === "string" && isReviewed(modelObjectId(libraryID, parent));
    };
    return Object.fromEntries(
        Object.entries(state)
            .filter(([id]) => isReviewed(id))
            .map(([id, value]) => [
                id,
                Object.fromEntries(
                    Object.entries(value).filter(
                        ([field]) => field !== "relations" && !OMIT.has(field),
                    ),
                ),
            ]),
    );
}
function checkWritable(items: Zotero.Item[]): void {
    const libraryID = items[0].libraryID;
    const excluded = checkLibraryExcluded(libraryID);
    if (excluded) throw duplicateError(excluded.message, "library_excluded");
    if (!(Zotero.Libraries.get(libraryID) as any)?.editable)
        throw duplicateError("Library is read-only.", "library_not_editable");
    if (new Set(items.map((i) => i.itemTypeID)).size !== 1)
        throw duplicateError("All items must have the same item type.");
}
function validateChoices(
    data: MergeItemsProposedData,
    items: Zotero.Item[],
): void {
    const memberIDs = new Set(
        items.map((i) => modelObjectId(i.libraryID, i.key)),
    );
    const master = items[0];
    for (const [field, source] of Object.entries(data.field_sources || {})) {
        const fieldID = Zotero.ItemFields.getID(field);
        if (
            !memberIDs.has(source) ||
            !fieldID ||
            !Zotero.ItemFields.isValidForType(fieldID, master.itemTypeID) ||
            ["dateAdded", "dateModified"].includes(field)
        ) {
            throw duplicateError(
                `Invalid field source for ${field}. Choose an editable field and a member of this merge.`,
            );
        }
    }
    if (
        data.creators_source_item_id &&
        !memberIDs.has(data.creators_source_item_id)
    )
        throw duplicateError("Creator source must be a member of this merge.");
}
/**
 * The reviewed form of a merge: normalized member ids, the preview the user
 * reviews, and the snapshot execute compares against before merging.
 */
async function buildMergeProposal(
    data: MergeItemsProposedData,
): Promise<MergeItemsProposedData> {
    const items = await loadDuplicateItems([
        data.master_item_id,
        ...(data.other_item_ids || []),
    ]);
    checkWritable(items);
    const normalized = {
        ...data,
        master_item_id: modelObjectId(items[0].libraryID, items[0].key),
        other_item_ids: items
            .slice(1)
            .map((i) => modelObjectId(i.libraryID, i.key)),
    };
    validateChoices(normalized, items);
    const preview = await describeGroup(items);
    // Previews stay open until execute: a diff preview never saves, so the
    // snapshot reads the saved notes, and a rejected merge leaves them intact.
    const affected = await affectedItems(items);
    const state = await snapshots(affected);
    checkWritable(items);
    return { ...normalized, preview, snapshot: state };
}
export async function validateMergeItemsAction(
    request: ActionValidateRequest,
): Promise<WSAgentActionValidateResponse> {
    const proposal = await buildMergeProposal(
        request.action_data as MergeItemsProposedData,
    );
    const { preview, snapshot: _snapshot, ...normalized } = proposal;
    return {
        type: "agent_action_validate_response",
        request_id: request.request_id,
        valid: true,
        preference: getDeferredToolPreference(
            "merge_items",
            normalized,
            request.operation,
        ),
        current_value: preview,
        normalized_action_data: proposal,
    };
}
/**
 * Propose a merge again after its records changed: the same members and
 * choices, with the current preview and snapshot. Waits for earlier writes to
 * land first, as validation does, so the new snapshot is not stale on arrival.
 */
export async function refreshMergeProposal(
    data: MergeItemsProposedData,
): Promise<MergeItemsProposedData> {
    await waitForDeferredCommits();
    await waitForOpenTransaction(SNAPSHOT_TRANSACTION_WAIT_MS);
    return buildMergeProposal(data);
}

/** An object whose current state differs from the reviewed snapshot. */
export interface StaleMergeObject {
    item_id: string;
    /** `added`: entered the merge's inventory; `removed`: left it. */
    change: "changed" | "added" | "removed";
    /** Top-level item JSON keys that differ, for `changed`. */
    fields?: string[];
}

/** The objects and keys that differ between two merge snapshots. Names only, never values. */
export function snapshotChanges(
    reviewed: Record<string, Record<string, unknown>>,
    current: Record<string, Record<string, unknown>>,
): StaleMergeObject[] {
    const changes: StaleMergeObject[] = [];
    const ids = [...new Set([...Object.keys(reviewed), ...Object.keys(current)])].sort();
    for (const item_id of ids) {
        const was = reviewed[item_id];
        const now = current[item_id];
        if (!was) {
            changes.push({ item_id, change: "added" });
            continue;
        }
        if (!now) {
            changes.push({ item_id, change: "removed" });
            continue;
        }
        const fields = [...new Set([...Object.keys(was), ...Object.keys(now)])]
            .filter((field) => stableJSON(was[field]) !== stableJSON(now[field]))
            .sort();
        if (fields.length) changes.push({ item_id, change: "changed", fields });
    }
    return changes;
}

const MAX_DESCRIBED_OBJECTS = 3;
const MAX_DESCRIBED_FIELDS = 6;

function describeSnapshotChanges(changes: StaleMergeObject[]): string {
    const parts = changes.slice(0, MAX_DESCRIBED_OBJECTS).map((c) => {
        if (c.change === "added") return `${c.item_id}: now part of the merge`;
        if (c.change === "removed") return `${c.item_id}: no longer part of the merge`;
        const fields = c.fields ?? [];
        const more = fields.length > MAX_DESCRIBED_FIELDS
            ? ` +${fields.length - MAX_DESCRIBED_FIELDS} more`
            : "";
        return `${c.item_id}: ${fields.slice(0, MAX_DESCRIBED_FIELDS).join(", ")}${more}`;
    });
    if (changes.length > MAX_DESCRIBED_OBJECTS)
        parts.push(`${changes.length - MAX_DESCRIBED_OBJECTS} more`);
    return parts.join("; ");
}

/** Reserved from an execute deadline for the merge itself after waiting on the database. */
const MERGE_RESERVE_MS = 10_000;

const DB_BUSY_MESSAGE =
    "Zotero is busy saving another change, so this merge did not start and nothing was changed. Try again in a moment.";

function databaseBusy(): Error {
    return duplicateError(DB_BUSY_MESSAGE, "db_busy", {
        open_transaction_ms: Zotero.Beaver?.transactionWatch?.openAgeMs() ?? 0,
    });
}

/**
 * Wait for another write's transaction to settle, commit callbacks included,
 * before starting the merge's own, within the execute deadline. Starting
 * earlier would tangle the merge's native undo entry with that write's, and
 * Zotero would otherwise wait 30 seconds itself and fail with an unexplained
 * timeout.
 */
async function waitForDatabase(ctx?: TimeoutContext): Promise<void> {
    if (!(Zotero.DB as any).inTransaction?.()) return;
    const remaining = ctx
        ? ctx.timeoutSeconds * 1000 - (Date.now() - ctx.startTime) - MERGE_RESERVE_MS
        : ZOTERO_TRANSACTION_WAIT_MS;
    ctx?.reportPhase?.("waiting_for_zotero_transaction");
    const free = await waitForOpenTransaction(
        Math.min(ZOTERO_TRANSACTION_WAIT_MS, remaining),
    );
    if (!free) throw databaseBusy();
    ctx?.reportPhase?.("running");
}
export async function applyMerge(
    data: MergeItemsProposedData,
    ctx?: TimeoutContext,
): Promise<MergeItemsResultData> {
    const items = await loadDuplicateItems([
        data.master_item_id,
        ...(data.other_item_ids || []),
    ]);
    checkWritable(items);
    validateChoices(data, items);
    if (!data.snapshot)
        throw duplicateError(
            "This merge has no reviewed snapshot. Propose it again.",
            "snapshot_required",
        );
    const affected = await affectedItems(items, true, ctx);
    await settleNotePreviews(affected);
    const preview = await describeGroup(items);
    // The native merge stages Zotero's own undo entry. An earlier write that
    // returned before its commit callbacks finished would otherwise record the
    // merge's entry half-staged when its UndoHistory callback runs.
    if (!(await waitForDeferredCommits()))
        logger(
            "applyMerge: earlier writes are still delivering Notifier events; Zotero's own undo entry for this merge may be incomplete",
            1,
        );
    await waitForDatabase(ctx);
    let mutationStarted = false;
    try {
        return await nativeMergeTransaction(
            items[0],
            items.slice(1),
            async (nativeMerge) => {
                checkWritable(items);
                if (ctx) checkAborted(ctx, "merge_items:before_merge");
                const before = await snapshots(affected, ctx);
                const changes = snapshotChanges(
                    reviewedState(data.snapshot!, items),
                    reviewedState(before, items),
                );
                if (changes.length) {
                    const summary = describeSnapshotChanges(changes);
                    throw duplicateError(
                        `Items changed since this merge was proposed${summary ? ` (${summary})` : ""}. Inspect and propose the merge again.`,
                        "stale_snapshot",
                        { stale_changes: changes },
                    );
                }
                // The high-water mark is read inside the native transaction, before
                // any native saves. It identifies genuinely new objects, including
                // embedded notes, independently of the scope of the before snapshot.
                const lastExistingID = Number(
                    await Zotero.DB.valueQueryAsync(
                        "SELECT COALESCE(MAX(itemID), 0) FROM items",
                    ),
                );
                if (ctx) checkAborted(ctx, "merge_items:before_native_merge");
                const byID = new Map(
                    items.map((i) => [modelObjectId(i.libraryID, i.key), i]),
                );
                mutationStarted = true;
                for (const [field, id] of Object.entries(
                    data.field_sources || {},
                ))
                    items[0].setField(field, byID.get(id)!.getField(field));
                if (data.creators_source_item_id)
                    items[0].setCreators(
                        byID.get(data.creators_source_item_id)!.getCreators(),
                    );
                await nativeMerge();
                if (ctx) checkAborted(ctx, "merge_items:after_native_merge");
                const afterItems = await affectedItems(items, false, ctx);
                for (const old of affected)
                    if (!afterItems.some((i) => i.id === old.id))
                        afterItems.push(old);
                const after = await snapshots(afterItems, ctx);
                const undoRecord: MergeItemSnapshot[] = [];
                for (const item of afterItems) {
                    const item_id = modelObjectId(item.libraryID, item.key);
                    const created = item.id > lastExistingID;
                    if (
                        !(item_id in before) &&
                        (!created ||
                            !item.isNote() ||
                            item.parentID !== items[0].id)
                    ) {
                        throw duplicateError(
                            "The native merge affected an object outside its reviewed inventory.",
                            "untracked_merge_object",
                        );
                    }
                    if (
                        stableJSON(before[item_id]) !==
                        stableJSON(after[item_id])
                    )
                        undoRecord.push({
                            item_id,
                            before: before[item_id] ?? null,
                            after: after[item_id],
                            created_by_merge: created,
                        });
                }
                const result: MergeItemsResultData = {
                    applied_choices: {
                        master_item_id: data.master_item_id,
                        field_sources: data.field_sources,
                        creators_source_item_id: data.creators_source_item_id,
                    },
                    master_item_id: data.master_item_id,
                    merged_item_ids: data.other_item_ids,
                    preview,
                    changes: undoRecord,
                };
                // Serialization and cancellation must succeed before SQLite commits.
                JSON.stringify(result);
                checkWritable(items);
                if (ctx) checkAborted(ctx, "merge_items:before_commit");
                return result;
            },
        );
    } catch (error) {
        if (mutationStarted)
            await Promise.all(
                affected.map((item) => (item as any).reload(undefined, true)),
            );
        // Another write began after the wait above, and Zotero gave up waiting
        // for it before the merge's transaction opened.
        if (!mutationStarted && isZoteroTransactionTimeout(error))
            throw databaseBusy();
        throw error;
    }
}

export async function executeMergeItemsRequest(
    request: ActionExecuteRequest,
    ctx?: TimeoutContext,
): Promise<WSAgentActionExecuteResponse> {
    const result_data = await applyMerge(
        request.action_data as MergeItemsProposedData,
        ctx,
    );
    return {
        type: "agent_action_execute_response",
        request_id: request.request_id,
        success: true,
        result_data,
    };
}
/** The "predicate object" pairs of an item JSON `relations` value. */
function relationPairs(value: unknown): Set<string> {
    const pairs = new Set<string>();
    for (const [predicate, objects] of Object.entries(
        (value ?? {}) as Record<string, string | string[]>,
    ))
        for (const object of [objects].flat()) pairs.add(`${predicate} ${object}`);
    return pairs;
}
/** Zotero's merge-tracking predicate (`Zotero.Relations.replacedItemPredicate`). */
const MERGE_TRACKING_PREDICATE = "dc:replaces";

function sameSet(a: Set<string>, b: Set<string>): boolean {
    return a.size === b.size && [...a].every((x) => b.has(x));
}

/**
 * Whether relations sit between their pre-merge and merged states in the one
 * way Zotero produces on its own: restoring a duplicate this merge trashed
 * drops the merge-tracking relation that points at it. Only those pairs may
 * each be in either state. Tracking inherited from an earlier merge must not
 * be missing: its target was not trashed by this merge, so undo could not
 * restore it consistently. All other relations, such as related-item links the
 * merge rewrote, must match one state as a whole; judged pair by pair, a link
 * the user deleted after the merge would pass and undo would recreate it.
 */
function relationsBetween(
    current: unknown,
    before: unknown,
    after: unknown,
    trashedByMerge: Set<string>,
): boolean {
    const split = (value: unknown) => {
        const tracking = new Set<string>();
        const other = new Set<string>();
        for (const pair of relationPairs(value))
            (pair.startsWith(`${MERGE_TRACKING_PREDICATE} `) ? tracking : other).add(pair);
        return { tracking, other };
    };
    const [now, was, merged] = [current, before, after].map(split);
    if (!sameSet(now.other, was.other) && !sameSet(now.other, merged.other))
        return false;
    for (const pair of new Set([...now.tracking, ...was.tracking, ...merged.tracking])) {
        if (now.tracking.has(pair) === merged.tracking.has(pair)) continue;
        const target = pair.slice(MERGE_TRACKING_PREDICATE.length + 1);
        if (now.tracking.has(pair) !== was.tracking.has(pair) || !trashedByMerge.has(target))
            return false;
    }
    return true;
}

/** Targets of the merge-tracking relations in an item JSON `relations` value. */
function trackingTargets(value: unknown): Set<string> {
    const objects = ((value ?? {}) as Record<string, string | string[]>)[MERGE_TRACKING_PREDICATE];
    return new Set(objects == null ? [] : [objects].flat());
}

/**
 * Refuse to write back a merge-tracking relation whose target has moved on.
 * Undo restores pre-merge relations, which can re-add tracking inherited from
 * an earlier merge (B replaced D before B was merged away). If D has since been
 * restored from the trash, or merged into an item outside this merge, the
 * relation would mark a live or re-merged item as replaced. A target that no
 * longer exists is fine: Zotero keeps tracking for purged items.
 */
async function assertTrackingRestorable(
    before: unknown,
    current: unknown,
    mergeItemIDs: Set<number>,
): Promise<void> {
    const present = trackingTargets(current);
    for (const target of trackingTargets(before)) {
        if (present.has(target)) continue;
        const item = await (Zotero.URI as any).getURIItem(target);
        if (!item) continue;
        const replacers = (await (Zotero as any).Relations.getByPredicateAndObject(
            "item",
            MERGE_TRACKING_PREDICATE,
            target,
        )) as Zotero.Item[];
        if (!item.deleted || replacers.some((r) => !mergeItemIDs.has(r.id)))
            throw duplicateError(
                "An item replaced by a record in this merge was restored or merged again afterwards. Undo was not applied.",
                "undo_conflict",
            );
    }
}
/**
 * Refuse to undo when an item this merge trashed now belongs to another merge.
 *
 * Undo restores those items from the trash, and Zotero's undelete removes
 * every merge-tracking relation that points at a restored item, including one
 * from a newer merge. The native merge tracks each item it trashes (records and
 * merged attachments alike) from an item of this merge, so each trashed item
 * must be tracked by no item outside it. When nothing tracks it, the only
 * legitimate cause is Zotero dropping the relation on restore: the item must
 * be out of the trash now. Otherwise it was restored and merged again (or the
 * relation was removed by hand), and undoing would disrupt that later state.
 */
async function assertDuplicatesRestorable(
    loaded: { item: Zotero.Item; change: MergeItemSnapshot }[],
    mergeItemIDs: Set<number>,
): Promise<Set<string>> {
    const trashed = new Set<string>();
    for (const { item, change } of loaded) {
        if (!change.after?.deleted || change.before?.deleted) continue;
        const uri = Zotero.URI.getItemURI(item);
        trashed.add(uri);
        const replacers = (await (Zotero as any).Relations.getByPredicateAndObject(
            "item",
            MERGE_TRACKING_PREDICATE,
            uri,
        )) as Zotero.Item[];
        const conflict = replacers.some((r) => !mergeItemIDs.has(r.id))
            ? "A record from this merge was merged into another item afterwards."
            : !replacers.length && item.deleted
              ? "A record from this merge was changed after the merge."
              : null;
        if (conflict)
            throw duplicateError(`${conflict} Undo was not applied.`, "undo_conflict");
    }
    return trashed;
}
export async function executeMergeItemsAction(
    action: AgentAction,
): Promise<MergeItemsResultData> {
    return applyMerge(action.proposed_data as MergeItemsProposedData);
}
/**
 * Whether `later` merged after `earlier` and rewrote links that `earlier` had
 * rewritten. Undoing `earlier` first would leave `later` impossible to undo.
 */
export function mergeBuildsOn(
    later: MergeItemsResultData | undefined,
    earlier: MergeItemsResultData | undefined,
): boolean {
    return !!earlier?.changes?.some(({ item_id, before, after }) => {
        const links = stableJSON(after.relations);
        if (links === stableJSON(before?.relations)) return false;
        const next = later?.changes?.find((change) => change.item_id === item_id);
        return !!next?.before
            && stableJSON(next.before.relations) === links
            && stableJSON(next.after.relations) !== links;
    });
}
export async function undoMergeItemsAction(action: AgentAction): Promise<void> {
    const data = action.result_data as MergeItemsResultData | undefined;
    if (!data?.changes?.length)
        throw duplicateError("The merge undo record is missing.");
    for (const change of data.changes) {
        if (change.before === null && change.created_by_merge !== true)
            throw duplicateError(
                "The undo record does not establish that this note was created by the merge.",
                "undo_conflict",
            );
        if (change.before !== null && change.created_by_merge === true)
            throw duplicateError(
                "Invalid merge creation record.",
                "undo_conflict",
            );
    }
    const loaded: { item: Zotero.Item; change: MergeItemSnapshot }[] = [];
    for (const change of data.changes) {
        const ref = parseItemReference(change.item_id);
        const libraryID = ref && resolveLibraryRef(ref);
        if (!ref || !libraryID)
            throw duplicateError("The merge library is unavailable.");
        const excluded = checkLibraryExcluded(libraryID);
        if (excluded)
            throw duplicateError(excluded.message, "library_excluded");
        if (!(Zotero.Libraries.get(libraryID) as any)?.editable)
            throw duplicateError("Library is read-only.");
        const item = await Zotero.Items.getByLibraryAndKeyAsync(
            libraryID,
            ref.zotero_key,
        );
        if (!item)
            throw duplicateError(
                "An affected item was permanently deleted; this merge cannot be undone.",
                "undo_conflict",
            );
        loaded.push({ item, change });
    }
    await settleNotePreviews(loaded.map(({ item }) => item));
    try {
        await Zotero.DB.executeTransaction(async () => {
            for (const { item } of loaded) {
                const excluded = checkLibraryExcluded(item.libraryID);
                if (excluded)
                    throw duplicateError(excluded.message, "library_excluded");
                if (!(Zotero.Libraries.get(item.libraryID) as any)?.editable)
                    throw duplicateError("Library is read-only.");
            }
            const mergeItemIDs = new Set(loaded.map(({ item }) => item.id));
            const trashedByMerge = await assertDuplicatesRestorable(loaded, mergeItemIDs);
            const restores: {
                item: Zotero.Item;
                json: Record<string, unknown>;
            }[] = [];
            for (const { item, change } of loaded) {
                const current = await snapshot(item, true);
                if (!change.before) {
                    if (stableJSON(current) !== stableJSON(change.after))
                        throw duplicateError(
                            "A note created by the merge was edited; undo would overwrite those changes.",
                            "undo_conflict",
                        );
                    continue;
                }
                const fields = new Set([
                    ...Object.keys(change.before),
                    ...Object.keys(change.after),
                ]);
                let restored = false;
                for (const field of fields) {
                    if (OMIT.has(field)) continue;
                    const before = stableJSON(change.before[field]);
                    if (before === stableJSON(change.after[field])) continue;
                    // A field already back at its pre-merge value needs no
                    // write. This covers a merge reverted outside Beaver, such
                    // as with Zotero's Edit → Undo or by restoring an item from
                    // the trash.
                    const now = stableJSON(current[field]);
                    if (now === before) continue;
                    if (
                        now !== stableJSON(change.after[field]) &&
                        !(
                            field === "relations" &&
                            relationsBetween(
                                current[field],
                                change.before[field],
                                change.after[field],
                                trashedByMerge,
                            )
                        )
                    )
                        throw duplicateError(
                            `An affected ${field} changed after the merge. Undo was not applied.`,
                            "undo_conflict",
                        );
                    if (field === "relations")
                        await assertTrackingRestorable(
                            change.before[field],
                            current[field],
                            mergeItemIDs,
                        );
                    if (field in change.before)
                        current[field] = change.before[field];
                    else delete current[field];
                    restored = true;
                }
                if (restored) restores.push({ item, json: current });
            }
            // Restore regular parents before restoring their children.
            restores.sort(
                (a, b) =>
                    Number(b.item.isRegularItem()) -
                    Number(a.item.isRegularItem()),
            );
            for (const { item, json } of restores) {
                item.fromJSON(json, { strict: true });
                await item.save({ skipEditCheck: true } as any);
            }
            for (const { item, change } of loaded)
                if (!change.before) {
                    if (!item.isNote())
                        throw duplicateError(
                            "Unexpected new object in merge undo record.",
                            "undo_conflict",
                        );
                    await item.erase();
                }
        });
    } catch (error) {
        await Promise.all(
            loaded.map(({ item }) => (item as any).reload(undefined, true)),
        );
        throw error;
    }
}
