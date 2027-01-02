import { isUnconfirmedAction, isUndoable, type AgentAction } from '@beaver/agent-core/agents/agentActionTypes';
import { textAnnotationStyle } from '@beaver/agent-core/types/agentActions/createAnnotations';
import { getActionToolGroup } from '../../../../src/services/agentRuns/runApprovalPolicy';
import { isStaleProposal } from '../../../../src/services/manualActions/staleProposal';

/** A tool call the changes card lists, with all of its actions. */
export interface ReviewRow {
    /** Run that owns this row. Tool-call ids are unique only within a run. */
    runId: string;
    /** Tool call this row represents. */
    toolcallId: string;
    /** action_type of the row's first action (all actions in a row share it). */
    actionType: string;
    /** The row's actions, in input order. */
    actions: AgentAction[];
    /** False when the card's bulk apply must skip this row. */
    bulkApplicable: boolean;
    /** True when nothing in the row is pending any more. */
    resolved: boolean;
    /** True for a failed merge whose records a later attempt merged (`replacedMergeIds`). */
    replaced?: boolean;
}

export interface BuildReviewRowsOptions {
    /** Ids of failed merges a later attempt took the place of. */
    replacedActionIds?: ReadonlySet<string>;
    /** Action ids with a live approval (pendingApprovalsAtom) — those belong to the in-stream card. */
    liveApprovalActionIds?: ReadonlySet<string>;
    /** Which half of the run's actions to build. Defaults to `'changes'`. */
    include?: RunActionRowSet;
}

/**
 * The two bottom-of-run surfaces an action can belong to, and never both.
 *
 * `'changes'` is the record of what the run did to the library; `'artifacts'`
 * is what it produced for the user to open. Splitting them at membership rather
 * than layering one over the other is what keeps a created note from being
 * reported twice.
 */
export type RunActionRowSet = 'changes' | 'artifacts';

/** Stable identity for a row within an answer that may span several runs. */
export function getReviewRowKey(row: ReviewRow): string {
    return `${row.runId}:${row.toolcallId}`;
}

/** These gate a run rather than propose a change, so they are never review material. */
const GATING_ACTION_TYPES = new Set<string>(['confirm_extraction', 'confirm_external_search']);

/** Citation imports have their own card. */
const CITATIONS_TOOLCALL_ID = 'citations';

/**
 * Whether this action imports an item, from a citation or a `create_items`
 * call. Imports are neither changes nor artifacts: the answer's import card
 * lists them all, with the PDFs they still lack.
 */
export function isImportAction(action: AgentAction): boolean {
    return changeTypeKey(action) === 'create_item';
}

/**
 * Types whose result is a thing the user opens rather than a change to record.
 *
 * Deliberately narrow: a note has content worth reading, so at the bottom of a
 * long answer it has to be reachable without scrolling back to the in-stream
 * card. A created collection or an edited item has nothing to open and stays an
 * ordinary change. Membership is by type and not by status, so undoing a note
 * leaves it where the user last saw it instead of moving it to the other card.
 */
const ARTIFACT_ACTION_TYPES = new Set<string>(['create_note']);

/** Whether this action belongs to the artifacts surface rather than the changes card. */
export function isArtifactAction(action: AgentAction): boolean {
    return ARTIFACT_ACTION_TYPES.has(changeTypeKey(action));
}

/** Where a row's note lives, for the surfaces that open it. */
export interface OpenNoteTarget {
    library_ref?: string;
    library_id?: number;
    zotero_key: string;
}

/**
 * The note a row opens, or null when the row has no note to open.
 *
 * A created note is opened rather than revealed: its content is the point of
 * the row, so the same glyph that shows an item in the library takes the user
 * into the note instead. Only an applied action has one — a proposal has no
 * note yet, and an undone one has had it deleted.
 */
export function getOpenNoteTarget(row: ReviewRow): OpenNoteTarget | null {
    if (row.actions.length !== 1) return null;
    return createdNoteTarget(row.actions[0], action => action.status === 'applied');
}

/**
 * The note a row's Export reads, or null when the row has no note in the
 * library: an applied action's note, or the note of an action whose undo
 * failed (it keeps its result, and the note may still exist). The exporter
 * reports a note that no longer exists.
 */
export function getExportNoteTarget(row: ReviewRow): OpenNoteTarget | null {
    return row.actions.length === 1 ? getCreatedNoteExportTarget(row.actions[0]) : null;
}

/** The note a `create_note` action's Export reads; see `getExportNoteTarget`. */
export function getCreatedNoteExportTarget(action: AgentAction): OpenNoteTarget | null {
    return createdNoteTarget(action, isUndoable);
}

function createdNoteTarget(action: AgentAction, hasNote: (action: AgentAction) => boolean): OpenNoteTarget | null {
    if (changeTypeKey(action) !== 'create_note' || !hasNote(action)) return null;

    const result = action.result_data as Record<string, any> | undefined;
    if (!result?.zotero_key) return null;
    return {
        library_ref: result.library_ref,
        library_id: result.library_id,
        zotero_key: result.zotero_key,
    };
}

/** Identity of a note across actions: its library and key. */
export function noteIdentityKey(target: OpenNoteTarget): string {
    return `${target.library_ref ?? `id:${target.library_id}`}:${target.zotero_key}`;
}

/** Every identity a note target answers to: by portable library ref and by local library id. */
function noteIdentityKeys(target: OpenNoteTarget): string[] {
    const keys: string[] = [];
    if (target.library_ref != null) keys.push(`${target.library_ref}:${target.zotero_key}`);
    if (target.library_id != null) keys.push(`id:${target.library_id}:${target.zotero_key}`);
    return keys;
}

/** What one answer's edits did to one note. */
export interface NoteEditSummary {
    /** Run and tool call of the note's first edit: they key its row and its cached title. */
    runId: string;
    toolcallId: string;
    note: OpenNoteTarget;
    /** Edits in the library now. */
    appliedChanges: number;
    /** Edits awaiting a decision. */
    pendingChanges: number;
}

/**
 * The edits an action carries, by state. A batch carries many edits in one
 * action, and what an apply reports having done is preferred over what it
 * proposed. An action whose apply failed but left a result is in the library.
 */
function countNoteEdits(action: AgentAction): { applied: number; pending: number } {
    const isBatch = action.action_type === 'edit_note_batch';
    const proposed = isBatch ? Math.max((action.proposed_data as any)?.edits?.length ?? 0, 1) : 1;
    if (action.status === 'pending') return { applied: 0, pending: proposed };
    if (!isUndoable(action)) return { applied: 0, pending: 0 };
    const applied = isBatch ? (action.result_data as any)?.applied?.length ?? proposed : 1;
    return { applied, pending: 0 };
}

/**
 * Every note an answer edited that still has an applied or pending edit, one
 * summary per note in the order it was first edited. Edits that were rejected,
 * undone or never landed do not count, and live approvals belong to the
 * in-stream card until they are decided.
 */
/** Options for the note-edit summaries. */
export interface NoteEditOptions extends Pick<BuildReviewRowsOptions, 'liveApprovalActionIds'> {
    /**
     * Fill in the identity a note target lacks (its library ref from its local
     * library id, or the reverse), so edits naming one note differently are
     * recognized as one. Without it, only an edit naming both joins them.
     */
    completeNoteIdentity?: (note: OpenNoteTarget) => OpenNoteTarget;
}

export function summarizeNoteEdits(
    actionsByRun: AgentAction[][],
    options: NoteEditOptions = {},
): NoteEditSummary[] {
    const complete = options.completeNoteIdentity ?? ((note: OpenNoteTarget) => note);
    // An action may name its note by portable library ref, by local library
    // id, or by both; one naming both ties the other two forms together, so
    // summaries are found by either and merged when an action joins them.
    let summaries: NoteEditSummary[] = [];
    const byIdentity = new Map<string, NoteEditSummary>();
    for (const action of actionsByRun.flat()) {
        if (changeTypeKey(action) !== 'edit_note') continue;
        if (options.liveApprovalActionIds?.has(action.id)) continue;
        // What an apply reports is the note it wrote, and names it more
        // reliably than the proposal: an older proposal may carry only a
        // device-local library id. A pending edit has only its proposal.
        const result = action.result_data as Record<string, any> | undefined;
        const data = result?.zotero_key && (result.library_ref != null || result.library_id != null)
            ? result
            : action.proposed_data as Record<string, any> | undefined;
        if (!data?.zotero_key || (data.library_ref == null && data.library_id == null)) continue;
        const note = complete({
            library_ref: data.library_ref,
            library_id: data.library_id,
            zotero_key: data.zotero_key,
        });

        const matched = new Set<NoteEditSummary>();
        for (const key of noteIdentityKeys(note)) {
            const found = byIdentity.get(key);
            if (found) matched.add(found);
        }
        let summary: NoteEditSummary;
        if (matched.size === 0) {
            summary = {
                runId: action.run_id,
                toolcallId: action.toolcall_id ?? action.id,
                note,
                appliedChanges: 0,
                pendingChanges: 0,
            };
            summaries.push(summary);
        } else {
            // The earliest summary keeps its place and absorbs the others.
            summary = summaries.find((candidate) => matched.has(candidate))!;
            for (const other of matched) {
                if (other === summary) continue;
                summary.appliedChanges += other.appliedChanges;
                summary.pendingChanges += other.pendingChanges;
                summary.note = { ...other.note, ...definedFields(summary.note) };
                for (const key of noteIdentityKeys(other.note)) byIdentity.set(key, summary);
            }
            summaries = summaries.filter((candidate) => candidate === summary || !matched.has(candidate));
            summary.note = { ...note, ...definedFields(summary.note) };
        }
        for (const key of noteIdentityKeys(summary.note)) byIdentity.set(key, summary);

        const { applied, pending } = countNoteEdits(action);
        summary.appliedChanges += applied;
        summary.pendingChanges += pending;
    }
    return summaries.filter((summary) => summary.appliedChanges + summary.pendingChanges > 0);
}

/** A note target without its absent fields, so spreading it never erases a known one. */
function definedFields(target: OpenNoteTarget): Partial<OpenNoteTarget> {
    return Object.fromEntries(Object.entries(target).filter(([, value]) => value != null));
}

/**
 * The notes an answer edited without creating them, for the artifacts list:
 * the note the answer revised is what the user opens or exports next. A note
 * the answer also created already has its row. The edits themselves stay in
 * the changes card, which is where they are reviewed and undone.
 */
export function buildEditedNoteArtifacts(
    actionsByRun: AgentAction[][],
    options: NoteEditOptions = {},
): NoteEditSummary[] {
    const complete = options.completeNoteIdentity ?? ((note: OpenNoteTarget) => note);
    const created = new Set<string>();
    for (const action of actionsByRun.flat()) {
        if (changeTypeKey(action) !== 'create_note') continue;
        const result = action.result_data as Record<string, any> | undefined;
        if (!result?.zotero_key) continue;
        for (const key of noteIdentityKeys(complete({
            library_ref: result.library_ref,
            library_id: result.library_id,
            zotero_key: result.zotero_key,
        }))) created.add(key);
    }
    return summarizeNoteEdits(actionsByRun, options)
        .filter((summary) => !noteIdentityKeys(summary.note).some((key) => created.has(key)));
}

/**
 * Edits awaiting a decision to a note, matched by library ref or local
 * library id. Every matching summary counts: without an edit naming the note
 * both ways, one note can have a summary under each.
 */
export function pendingNoteChanges(summaries: NoteEditSummary[], target: OpenNoteTarget): number {
    const keys = new Set(noteIdentityKeys(target));
    return summaries
        .filter((summary) => noteIdentityKeys(summary.note).some((key) => keys.has(key)))
        .reduce((total, summary) => total + summary.pendingChanges, 0);
}

/**
 * Types the shared executor has no apply path for, all of them retired: the
 * per-annotation types, and `zotero_note` from before note creation moved to
 * the `create_note` tool. Threads still hold their records, and a row here
 * would offer a ✓ and an Undo that no executor answers.
 */
const UNAPPLIABLE_ACTION_TYPES = new Set<string>([
    'zotero_note',
    'highlight_annotation',
    'note_annotation',
]);

/**
 * Groups the bulk ✓ must never carry along. They are separate approval groups
 * in runApprovalPolicy precisely so approving annotation or note edits cannot
 * include them; a bulk apply must not re-open that.
 */
const NON_BULK_TOOL_GROUPS = new Set<string>(['annotation_deletion', 'note_rewrite']);

/** False for annotation deletions and destructive note rewrites. */
export function isBulkApplicable(action: AgentAction): boolean {
    const group = getActionToolGroup(action.action_type, action.proposed_data);
    return group === null || !NON_BULK_TOOL_GROUPS.has(group);
}

/**
 * Build one bottom-of-run surface's rows from the actions of one terminal run:
 * one row per tool call, the same unit the in-stream card renders. `include`
 * picks the surface; every other exclusion here applies to both.
 *
 * Every change the run proposed belongs here whatever became of it, so the card
 * is the run's durable record and a row does not vanish out from under the click
 * that resolved it. The only actions held back are the ones another surface
 * owns: a live approval, an import (the import card's), and the types with no
 * apply path.
 */
export function buildReviewRows(
    actions: AgentAction[],
    options: BuildReviewRowsOptions = {},
): ReviewRow[] {
    const { liveApprovalActionIds, replacedActionIds, include = 'changes' } = options;
    const rowsByToolcall = new Map<string, ReviewRow>();

    // A live approval claims its whole tool call, not just the action it names:
    // the in-stream card renders and applies a call as one unit, so a create_items
    // approval covering one of five actions must not leave the other four here.
    const approvedToolcallIds = new Set<string>();
    if (liveApprovalActionIds) {
        for (const action of actions) {
            if (action.toolcall_id && liveApprovalActionIds.has(action.id)) {
                approvedToolcallIds.add(action.toolcall_id);
            }
        }
    }

    for (const action of actions) {
        if (GATING_ACTION_TYPES.has(action.action_type)) continue;
        if (UNAPPLIABLE_ACTION_TYPES.has(action.action_type)) continue;
        if (liveApprovalActionIds?.has(action.id)) continue;

        if (isImportAction(action)) continue;
        if (isArtifactAction(action) !== (include === 'artifacts')) continue;

        const toolcallId = action.toolcall_id;
        if (!toolcallId || toolcallId === CITATIONS_TOOLCALL_ID) continue;
        if (approvedToolcallIds.has(toolcallId)) continue;

        const row = rowsByToolcall.get(toolcallId);
        if (row) {
            row.actions.push(action);
        } else {
            rowsByToolcall.set(toolcallId, {
                runId: action.run_id,
                toolcallId,
                actionType: action.action_type,
                actions: [action],
                bulkApplicable: true,
                resolved: true,
            });
        }
    }

    const rows = Array.from(rowsByToolcall.values());
    for (const row of rows) {
        row.bulkApplicable = row.actions.every(isBulkApplicable);
        row.resolved = !row.actions.some((action) => action.status === 'pending');
        if (replacedActionIds && row.actions.every((action) => replacedActionIds.has(action.id))) row.replaced = true;
    }
    // Undecided rows first, so the card's row cap cuts into settled rows before
    // it reaches work the user still has to decide. This seeds the order the
    // card then freezes; it is not an invariant the card holds, since rows
    // resolved after it mounts keep the place they were given here. Stable
    // within each half, so rows keep their tool-call order.
    return [...rows.filter((row) => !row.resolved), ...rows.filter((row) => row.resolved)];
}

/**
 * Build the rows for a continued answer without widening tool-call identity
 * beyond its owning run. Pending rows still lead across the complete answer.
 */
export function buildReviewRowsForRunChain(
    actionsByRun: AgentAction[][],
    options: BuildReviewRowsOptions = {},
): ReviewRow[] {
    const rows = actionsByRun.flatMap((actions) => buildReviewRows(actions, options));
    return [...rows.filter((row) => !row.resolved), ...rows.filter((row) => row.resolved)];
}

/** Whether the current card snapshot still has work awaiting a decision. */
export function hasPendingReviewRows(rows: ReviewRow[]): boolean {
    return rows.some((row) => !row.resolved);
}

function pluralNoun(count: number, noun: string): string {
    return count === 1 ? noun : `${noun}s`;
}

function plural(count: number, noun: string): string {
    return `${count} ${pluralNoun(count, noun)}`;
}

function countAnnotationTargets(data: any): number {
    return data?.annotation_refs?.length ?? data?.annotation_ids?.length ?? 0;
}

/**
 * Annotations an edit_annotations action targets. A delete carries a flat list;
 * an edit carries them inside its per-group `edits` entries. Both an approved
 * action (`annotation_refs`) and streaming tool arguments (`annotation_ids`) are
 * counted.
 */
export function countEditAnnotationTargets(actionData?: Record<string, any>): number {
    const flat = countAnnotationTargets(actionData);
    if (flat) return flat;
    return (actionData?.edits ?? []).reduce(
        (sum: number, group: any) => sum + countAnnotationTargets(group),
        0,
    );
}

/**
 * Items an item edit changes, before or without a write result: the plan's
 * items minus those whose validate-time snapshot already holds every change.
 */
function countItemsToChange(data: Record<string, any> | undefined, tags: boolean): number {
    const items: Array<Record<string, any>> = Array.isArray(data?.items) ? data!.items : [];
    const snapshot: Record<string, Record<string, string[]>> = data?.current_state ?? {};
    const [add, remove, field] = tags
        ? ['add_tags', 'remove_tags', 'tags']
        : ['add_to_collections', 'remove_from_collections', 'collections'];
    return items.filter((item) => {
        const held = snapshot[item.item_id]?.[field];
        if (!Array.isArray(held)) return true;
        const current = new Set(held);
        return (item[add] ?? []).some((value: string) => !current.has(value))
            || (item[remove] ?? []).some((value: string) => current.has(value));
    }).length;
}

/**
 * How many things one completed action changed. Most tools store one action per
 * change, but the batch tools carry all of their targets inside a single action,
 * and what an apply reports having done is preferred over what it proposed —
 * a partial failure changed fewer things than it set out to.
 */
function countChangedUnits(action: AgentAction): number {
    const data = action.proposed_data as Record<string, any> | undefined;
    switch (changeTypeKey(action)) {
        case 'organize_items':
            return action.result_data?.items_modified ?? data?.item_ids?.length ?? 0;
        case 'edit_item_tags':
        case 'edit_item_collections':
            return action.result_data?.items_modified ?? countItemsToChange(data, changeTypeKey(action) === 'edit_item_tags');
        case 'create_highlight_annotations':
        case 'create_underline_annotations':
        case 'create_note_annotations':
            return action.result_data?.created?.length ?? data?.items?.length ?? 0;
        case 'edit_annotations':
        case 'delete_annotations':
            return action.result_data?.applied_refs?.length ?? countEditAnnotationTargets(data);
        default:
            // Reached by edit_note_batch as `edit_note`: its many edits all land
            // in one note, so the batch is one changed note.
            return 1;
    }
}

/**
 * The thing an action changed, when changing it twice in one run must not count
 * twice: two edits to one note are one edited note. Null for the tools whose
 * unit is a count rather than an identity.
 */
function changedUnitKey(action: AgentAction): string | null {
    const data = action.proposed_data as Record<string, any> | undefined;
    switch (changeTypeKey(action)) {
        case 'edit_metadata':
        case 'edit_note': {
            const library = data?.library_ref ?? data?.library_id;
            if (library == null || !data?.zotero_key) return null;
            return `${changeTypeKey(action)}:${library}:${data.zotero_key}`;
        }
        default:
            return null;
    }
}

/**
 * The action type for header purposes. Aliases collapse onto the type actually
 * stored, and an annotation deletion splits back out of the edit type it shares,
 * so the header can say "Deleted" rather than "Edited".
 */
function changeTypeKey(action: AgentAction): string {
    // Widened: callers may hold either the stored type or the tool name it came
    // from, and two tool names differ from the type they store.
    const actionType: string = action.action_type;
    if (actionType === 'create_items' || actionType === 'import_item' || actionType === 'create_parent_item') return 'create_item';
    if (actionType === 'edit_item') return 'edit_metadata';
    // One kind of change for the heading: both tools edit a note.
    if (actionType === 'edit_note_batch') return 'edit_note';
    if (actionType === 'edit_annotations' && (action.proposed_data as any)?.operation === 'delete') {
        return 'delete_annotations';
    }
    // Underlines are written by the highlight action but counted on their own.
    if (actionType === 'create_highlight_annotations' && textAnnotationStyle((action.proposed_data as any)?.style) === 'underline') {
        return 'create_underline_annotations';
    }
    return actionType;
}

/** Past-tense label for a single kind of change. */
const CHANGE_KINDS: Record<string, { verb: string; noun: string }> = {
    create_item: { verb: 'imported', noun: 'item' },
    create_note: { verb: 'created', noun: 'note' },
    create_collection: { verb: 'created', noun: 'collection' },
    edit_metadata: { verb: 'edited', noun: 'item' },
    edit_note: { verb: 'edited', noun: 'note' },
    organize_items: { verb: 'organized', noun: 'item' },
    edit_item_tags: { verb: 'tagged', noun: 'item' },
    edit_item_collections: { verb: 'filed', noun: 'item' },
    merge_items: { verb: 'merged', noun: 'group' },
    manage_tags: { verb: 'updated', noun: 'tag' },
    manage_collections: { verb: 'updated', noun: 'collection' },
    create_highlight_annotations: { verb: 'created', noun: 'highlight' },
    create_underline_annotations: { verb: 'created', noun: 'underline' },
    create_note_annotations: { verb: 'created', noun: 'sticky note' },
    edit_annotations: { verb: 'edited', noun: 'annotation' },
    delete_annotations: { verb: 'deleted', noun: 'annotation' },
};

/** Compact trail for a single kind: "10 edited items". */
function changeTrailLabel(typeKey: string, count: number): string | null {
    const kind = CHANGE_KINDS[typeKey];
    if (!kind) return null;
    return `${count} ${kind.verb} ${pluralNoun(count, kind.noun)}`;
}

function uniqueActionsFromRows(rows: ReviewRow[]): AgentAction[] {
    const counted = new Map<string, AgentAction>();
    for (const row of rows) {
        for (const action of row.actions) counted.set(action.id, action);
    }
    return Array.from(counted.values());
}

/**
 * How many library things a set of actions covers. A batch tool carries all of
 * its targets inside one action, and an action that names the thing it changed
 * is deduplicated, so a note edited twice in one run is one edited note.
 */
function countUnits(actions: AgentAction[]): number {
    const seenUnits = new Set<string>();
    let units = 0;
    for (const action of actions) {
        const unitKey = changedUnitKey(action);
        if (unitKey === null) {
            units += countChangedUnits(action);
        } else if (!seenUnits.has(unitKey)) {
            seenUnits.add(unitKey);
            units += 1;
        }
    }
    return units;
}

export { isUnconfirmedAction };

/** The card's heading names the surface; its trail carries all of the state. */
const CHANGES_CARD_LEAD = 'Library changes';

/** Trail clauses beyond this read as a list rather than a summary. */
const MAX_TRAIL_CLAUSES = 2;

/**
 * Heading for the changes card: a fixed lead and a trail of what the run's
 * changes currently are ("3 failed, 2 pending").
 *
 * The trail is ordered by what the user most needs to see and capped, so an
 * unfinished decision is never crowded out by a count of settled changes. A run
 * that applied cleanly has nothing to flag, so its trail names the changes
 * ("10 edited items") instead of counting them. Replaced attempts are counted
 * only when there is nothing else: their records are merged.
 */
export function getChangesCardHeading(rows: ReviewRow[]): { lead: string; trail?: string } {
    const current = rows.filter((row) => !row.replaced);
    if (rows.length > 0 && current.length === 0) return { lead: CHANGES_CARD_LEAD, trail: `${rows.length} replaced` };
    const actions = uniqueActionsFromRows(current);
    const applied = actions.filter((action) => action.status === 'applied');

    // `error` splits three ways, because the card states what the library now
    // holds and the three cases disagree about that. An action the backend
    // marked unconfirmed reached Zotero but never reported back, so whether it
    // landed is unknown (see `isUnconfirmedAction`) — it leads the trail
    // because it is the only state that asks the user to go and look. Of the
    // rest, one without a result never landed, so the change is not in the
    // library; one with a result is in it, either because an undo failed or
    // because an apply succeeded and only its acknowledgement failed (see
    // `errorKeepsChange`). The copy must not name the failed operation, since the
    // record cannot tell those two apart — only that the change is applied and
    // something went wrong. Reporting them under one word would misstate what
    // the library holds, and none is counted among the clean applies.
    const errored = actions.filter((action) => action.status === 'error');
    const settledErrors = errored.filter((action) => !isUnconfirmedAction(action));
    const groups = [
        {
            key: 'unconfirmed',
            actions: errored.filter(isUnconfirmedAction),
            label: (count: number) => `${count} unconfirmed`,
        },
        {
            // Refused because the library changed since the proposal: nothing
            // was written, and the row offers "Apply anyway".
            key: 'stale',
            actions: settledErrors.filter(isStaleProposal),
            label: (count: number) => `${count} changed since proposed`,
        },
        {
            key: 'failed',
            actions: settledErrors.filter((action) => action.result_data == null && !isStaleProposal(action)),
            label: (count: number) => `${count} failed`,
        },
        {
            key: 'applied-with-errors',
            actions: settledErrors.filter((action) => action.result_data != null),
            label: (count: number) => `${count} applied with errors`,
        },
        {
            key: 'pending',
            actions: actions.filter((action) => action.status === 'pending'),
            label: (count: number) => `${count} pending`,
        },
        { key: 'applied', actions: applied, label: (count: number) => `${count} applied` },
        {
            key: 'undone',
            actions: actions.filter((action) => action.status === 'undone'),
            label: (count: number) => `${count} undone`,
        },
        {
            key: 'rejected',
            actions: actions.filter((action) => action.status === 'rejected'),
            label: (count: number) => `${count} rejected`,
        },
    ];

    const present = groups
        // A tool whose apply reports having changed nothing still changed one
        // thing as far as this card is concerned — the tool call itself. Without
        // the fallback such a group drops out of the trail entirely, and a
        // pending one would leave the card's apply/reject buttons above a
        // heading that never mentions anything to decide.
        .map((group) => ({
            key: group.key,
            units: countUnits(group.actions) || group.actions.length,
            label: group.label,
        }))
        .filter((group) => group.units > 0);

    if (present.length === 1 && present[0].key === 'applied') {
        const typeKeys = new Set(applied.map(changeTypeKey));
        const label = typeKeys.size === 1
            ? changeTrailLabel([...typeKeys][0], present[0].units)
            : null;
        return { lead: CHANGES_CARD_LEAD, trail: label ?? plural(present[0].units, 'change') };
    }

    const trail = present
        .slice(0, MAX_TRAIL_CLAUSES)
        .map((group) => group.label(group.units))
        .join(', ');
    return { lead: CHANGES_CARD_LEAD, trail: trail || undefined };
}
