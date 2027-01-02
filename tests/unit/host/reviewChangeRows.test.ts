import { describe, expect, it } from 'vitest';

import {
    buildEditedNoteArtifacts,
    buildReviewRows,
    getCreatedNoteExportTarget,
    pendingNoteChanges,
    summarizeNoteEdits,
    buildReviewRowsForRunChain,
    getChangesCardHeading,
    hasPendingReviewRows,
    getExportNoteTarget,
    getOpenNoteTarget,
    isArtifactAction,
    isBulkApplicable,
} from '../../../react/host/zotero/components/reviewChangeRows';
import type { AgentAction } from '@beaver/agent-core/agents/agentActionTypes';

let idCounter = 0;

/** `action_type` is a string so tests can pass tool-name aliases (`create_items`) and unknown kinds. */
const action = (
    overrides: Partial<Omit<AgentAction, 'action_type'>> & { action_type?: string } = {},
): AgentAction => ({
    id: `action-${++idCounter}`,
    run_id: 'run-1',
    toolcall_id: 'call-1',
    action_type: 'organize_items',
    status: 'pending',
    proposed_data: {},
    ...overrides,
} as AgentAction);

describe('buildReviewRows exclusions', () => {
    it('drops run-gating confirmations', () => {
        const rows = buildReviewRows([
            action({ action_type: 'confirm_extraction', toolcall_id: 'call-1' }),
            action({ action_type: 'confirm_external_search', toolcall_id: 'call-2' }),
            action({ toolcall_id: 'call-3' }),
        ]);

        expect(rows.map((row) => row.toolcallId)).toEqual(['call-3']);
    });

    it('drops legacy action types the shared executor cannot apply', () => {
        const rows = buildReviewRows([
            action({ action_type: 'edit_note', toolcall_id: 'call-1' }),
            action({ action_type: 'edit_note_batch', toolcall_id: 'call-2' }),
            action({ action_type: 'zotero_note', toolcall_id: 'call-3' }),
            action({ action_type: 'highlight_annotation', toolcall_id: 'call-4' }),
            action({ action_type: 'note_annotation', toolcall_id: 'call-5' }),
            action({ action_type: 'create_collection', toolcall_id: 'call-6' }),
        ]);

        expect(rows.map((row) => row.toolcallId)).toEqual(['call-1', 'call-2', 'call-6']);
    });

    it('drops actions with a live approval, by action id', () => {
        const live = action({ toolcall_id: 'call-1' });
        const other = action({ toolcall_id: 'call-2' });

        const rows = buildReviewRows([live, other], {
            liveApprovalActionIds: new Set([live.id]),
        });

        expect(rows.map((row) => row.toolcallId)).toEqual(['call-2']);
    });

    it('drops the whole tool call when one of its actions has a live approval', () => {
        const approved = action({ toolcall_id: 'call-1', action_type: 'manage_tags' });

        const rows = buildReviewRows([
            approved,
            action({ toolcall_id: 'call-1', action_type: 'manage_tags' }),
            action({ toolcall_id: 'call-1', action_type: 'manage_tags' }),
            action({ toolcall_id: 'call-2' }),
        ], {
            liveApprovalActionIds: new Set([approved.id]),
        });

        expect(rows.map((row) => row.toolcallId)).toEqual(['call-2']);
    });

    it('leaves every item import to the import card', () => {
        const rows = buildReviewRows([
            action({ toolcall_id: 'call-1', action_type: 'import_item' }),
            action({ toolcall_id: 'call-2', action_type: 'create_item' }),
            action({ toolcall_id: 'citations', action_type: 'import_item' }),
            action({ toolcall_id: 'call-3' }),
        ]);

        expect(rows.map((row) => row.toolcallId)).toEqual(['call-3']);
        expect(buildReviewRows([action({ toolcall_id: 'call-1', action_type: 'import_item' })], { include: 'artifacts' })).toEqual([]);
    });

    it('drops citation imports and actions without a tool call', () => {
        const rows = buildReviewRows([
            action({ toolcall_id: 'citations' }),
            action({ toolcall_id: undefined }),
            action({ toolcall_id: '' }),
            action({ toolcall_id: 'call-9' }),
        ]);

        expect(rows.map((row) => row.toolcallId)).toEqual(['call-9']);
    });

    it('keeps a change whatever became of it', () => {
        const rows = buildReviewRows([
            action({ toolcall_id: 'call-1', status: 'error' }),
            action({ toolcall_id: 'call-2', status: 'applied' }),
            action({ toolcall_id: 'call-3', status: 'rejected' }),
            action({ toolcall_id: 'call-4', status: 'undone' }),
            action({ toolcall_id: 'call-5' }),
        ]);

        // Pending first, then the settled rows in their original order.
        expect(rows.map((row) => row.toolcallId))
            .toEqual(['call-5', 'call-1', 'call-2', 'call-3', 'call-4']);
    });

    it('keeps every status of a mixed-status tool call in its one row', () => {
        const pending = action({ toolcall_id: 'call-1' });
        const rows = buildReviewRows([
            action({ toolcall_id: 'call-1', status: 'error' }),
            action({ toolcall_id: 'call-1', status: 'applied' }),
            action({ toolcall_id: 'call-1', status: 'rejected' }),
            pending,
        ]);

        expect(rows).toHaveLength(1);
        expect(rows[0].actions).toHaveLength(4);
        expect(rows[0].resolved).toBe(false);
    });
});

describe('buildReviewRows grouping', () => {
    it('groups a multi-action tool call into one row', () => {
        const first = action({ toolcall_id: 'call-1', action_type: 'manage_tags' });
        const rows = buildReviewRows([
            first,
            action({ toolcall_id: 'call-1', action_type: 'manage_tags' }),
            action({ toolcall_id: 'call-1', action_type: 'manage_tags' }),
        ]);

        expect(rows).toHaveLength(1);
        expect(rows[0].toolcallId).toBe('call-1');
        expect(rows[0].actionType).toBe('manage_tags');
        expect(rows[0].actions).toHaveLength(3);
        expect(rows[0].actions[0]).toBe(first);
    });

    it('preserves first-appearance order of tool calls and of actions inside a row', () => {
        const rows = buildReviewRows([
            action({ id: 'a1', toolcall_id: 'call-b' }),
            action({ id: 'a2', toolcall_id: 'call-a' }),
            action({ id: 'a3', toolcall_id: 'call-b' }),
        ]);

        expect(rows.map((row) => row.toolcallId)).toEqual(['call-b', 'call-a']);
        expect(rows[0].actions.map((item) => item.id)).toEqual(['a1', 'a3']);
    });

    it('puts undecided rows first so `Show all` cannot hide them', () => {
        const rows = buildReviewRows([
            action({ toolcall_id: 'call-1', status: 'applied' }),
            action({ toolcall_id: 'call-2', status: 'pending' }),
            action({ toolcall_id: 'call-3', status: 'undone' }),
            action({ toolcall_id: 'call-4', status: 'pending' }),
        ]);

        expect(rows.map((row) => row.toolcallId))
            .toEqual(['call-2', 'call-4', 'call-1', 'call-3']);
    });

    it('keeps a reused tool-call id separate across continuation runs', () => {
        const first = action({ id: 'a1', run_id: 'run-1', toolcall_id: 'call-1' });
        const continuation = action({ id: 'a2', run_id: 'run-2', toolcall_id: 'call-1' });

        const rows = buildReviewRowsForRunChain([[first], [continuation]]);

        expect(rows).toHaveLength(2);
        expect(rows.map((row) => row.runId)).toEqual(['run-1', 'run-2']);
        expect(rows[0].actions).toEqual([first]);
        expect(rows[1].actions).toEqual([continuation]);
    });

    it('scopes a live approval exclusion to its originating run', () => {
        const live = action({ id: 'a1', run_id: 'run-1', toolcall_id: 'call-1' });
        const continuation = action({ id: 'a2', run_id: 'run-2', toolcall_id: 'call-1' });

        const rows = buildReviewRowsForRunChain([[live], [continuation]], {
            liveApprovalActionIds: new Set([live.id]),
        });

        expect(rows).toHaveLength(1);
        expect(rows[0].runId).toBe('run-2');
        expect(rows[0].actions).toEqual([continuation]);
    });
});

describe('hasPendingReviewRows', () => {
    it('is true while any row is pending and false once all are decided', () => {
        const applied = action({ toolcall_id: 'call-1', status: 'applied' });
        const pending = action({ toolcall_id: 'call-2' });

        expect(hasPendingReviewRows(buildReviewRows([applied, pending]))).toBe(true);

        const settledRows = buildReviewRows([applied, { ...pending, status: 'rejected' }]);
        expect(settledRows).toHaveLength(2);
        expect(hasPendingReviewRows(settledRows)).toBe(false);
    });
});

describe('isBulkApplicable', () => {
    it('excludes annotation deletions', () => {
        expect(isBulkApplicable(action({
            action_type: 'edit_annotations',
            proposed_data: { operation: 'delete' },
        }))).toBe(false);
    });

    it('excludes destructive note rewrites', () => {
        expect(isBulkApplicable(action({
            action_type: 'edit_note_batch',
            proposed_data: { destructive_rewrite: true },
        }))).toBe(false);
    });

    it('includes ordinary edits, organization and creation', () => {
        expect(isBulkApplicable(action({
            action_type: 'edit_annotations',
            proposed_data: { operation: 'edit' },
        }))).toBe(true);
        expect(isBulkApplicable(action({ action_type: 'organize_items' }))).toBe(true);
        expect(isBulkApplicable(action({ action_type: 'create_item' }))).toBe(true);
        expect(isBulkApplicable(action({
            action_type: 'edit_note_batch',
            proposed_data: { destructive_rewrite: false },
        }))).toBe(true);
    });

    it('marks a row holding one non-applicable action as not bulk applicable', () => {
        const rows = buildReviewRows([
            action({ toolcall_id: 'call-1', action_type: 'edit_annotations', proposed_data: { operation: 'edit' } }),
            action({ toolcall_id: 'call-1', action_type: 'edit_annotations', proposed_data: { operation: 'delete' } }),
            action({ toolcall_id: 'call-2', action_type: 'organize_items' }),
        ]);

        expect(rows[0].bulkApplicable).toBe(false);
        expect(rows[1].bulkApplicable).toBe(true);
    });
});

describe('getChangesCardHeading trail', () => {
    const rowsOf = (actions: AgentAction[]) => buildReviewRows(actions);

    it('names the changes when the whole run applied cleanly', () => {
        const rows = rowsOf(Array.from({ length: 10 }, (_, index) =>
            action({
                toolcall_id: `call-${index}`,
                action_type: 'edit_metadata',
                status: 'applied',
                proposed_data: { library_id: 1, zotero_key: `ITEM${index}` },
            })));

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '10 edited items' });
    });

    it('counts a refused stale proposal apart from failures', () => {
        const rows = rowsOf([
            action({ toolcall_id: 'call-1', action_type: 'manage_tags', status: 'error', error_details: { error_code: 'stale_proposal' } }),
            action({ toolcall_id: 'call-2', action_type: 'manage_tags', status: 'error', error_details: { error_code: 'other' } }),
        ]);

        expect(getChangesCardHeading(rows).trail).toBe('1 changed since proposed, 1 failed');
    });

    it('leaves replaced merge attempts out of the counts unless there is nothing else', () => {
        const actions = [
            action({ id: 'first', toolcall_id: 'call-1', action_type: 'merge_items', status: 'error' }),
            action({ id: 'retry', toolcall_id: 'call-2', action_type: 'merge_items', status: 'applied' }),
        ];
        const replacedActionIds = new Set(['first']);
        const rows = buildReviewRows(actions, { replacedActionIds });
        expect(rows.map((row) => row.replaced ?? false)).toEqual([true, false]);
        expect(getChangesCardHeading(rows).trail).toBe('1 merged group');
        expect(getChangesCardHeading(buildReviewRows(actions.slice(0, 1), { replacedActionIds })).trail).toBe('1 replaced');
    });

    it('counts an undone item edit by the items it changed, not every item it named', () => {
        const rows = rowsOf([action({
            action_type: 'edit_item_tags',
            status: 'undone',
            proposed_data: {
                items: [
                    { item_id: 'u-AAAA2222', add_tags: ['x'] },
                    { item_id: 'u-BBBB3333', add_tags: ['x'] },
                    { item_id: 'u-CCCC4444', add_tags: ['x'], remove_tags: ['gone'] },
                ],
                current_state: {
                    'u-AAAA2222': { tags: [] },
                    'u-BBBB3333': { tags: ['x'] },
                    'u-CCCC4444': { tags: ['x'] },
                },
            },
        })]);

        expect(getChangesCardHeading(rows).trail).toMatch(/^1 /);
    });

    it('names underlines apart from highlights', () => {
        const created = (count: number) => ({
            created: Array.from({ length: count }, (_, index) => ({ client_item_id: `c${index}` })),
        });
        const underlines = rowsOf([action({
            action_type: 'create_highlight_annotations',
            status: 'applied',
            proposed_data: { style: 'underline' },
            result_data: created(3),
        })]);
        const highlights = rowsOf([action({
            action_type: 'create_highlight_annotations',
            status: 'applied',
            result_data: created(2),
        })]);

        expect(getChangesCardHeading(underlines))
            .toEqual({ lead: 'Library changes', trail: '3 created underlines' });
        expect(getChangesCardHeading(highlights))
            .toEqual({ lead: 'Library changes', trail: '2 created highlights' });
    });

    it('counts changes of mixed kinds rather than naming them', () => {
        const rows = rowsOf([
            action({ toolcall_id: 'call-1', action_type: 'create_collection', status: 'applied' }),
            action({ toolcall_id: 'call-2', action_type: 'manage_tags', status: 'applied' }),
        ]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '2 changes' });
    });

    it('counts changes of an unknown kind rather than naming them', () => {
        const rows = rowsOf([action({ action_type: 'future_tool', status: 'applied' })]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '1 change' });
    });

    it('reports what is still pending beside what has landed', () => {
        const rows = rowsOf([
            ...Array.from({ length: 10 }, (_, index) =>
                action({ toolcall_id: `applied-${index}`, action_type: 'create_collection', status: 'applied' })),
            action({ toolcall_id: 'call-a', action_type: 'create_collection' }),
            action({ toolcall_id: 'call-b', action_type: 'create_collection' }),
        ]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '2 pending, 10 applied' });
    });

    it('leads with failures and drops the applied count to stay short', () => {
        const rows = rowsOf([
            ...Array.from({ length: 3 }, (_, index) =>
                action({ toolcall_id: `failed-${index}`, action_type: 'create_collection', status: 'error' })),
            action({ toolcall_id: 'call-a', action_type: 'create_collection' }),
            action({ toolcall_id: 'call-b', action_type: 'create_collection' }),
            action({ toolcall_id: 'call-c', action_type: 'create_collection', status: 'applied' }),
        ]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '3 failed, 2 pending' });
    });

    it('separates an errored change still in the library from an apply that wrote nothing', () => {
        const rows = rowsOf([
            // No result: the apply wrote nothing.
            action({ toolcall_id: 'call-1', action_type: 'create_collection', status: 'error' }),
            // A surviving result: the note is in the library, undo or ack failed.
            action({
                toolcall_id: 'call-2',
                action_type: 'create_collection',
                status: 'error',
                result_data: { library_id: 1, zotero_key: 'NOTE1' },
            } as Partial<AgentAction>),
        ]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '1 failed, 1 applied with errors' });
    });

    it('keeps a change whose outcome Zotero never reported out of the failed count', () => {
        const rows = rowsOf([
            // Sent, then the plugin went quiet: whether it landed is unknown.
            action({
                toolcall_id: 'call-1',
                action_type: 'create_collection',
                status: 'error',
                error_details: { outcome: 'unconfirmed', reason: 'acked_cap' },
            } as Partial<AgentAction>),
            // Queued behind it and never sent: that one really did not land.
            action({
                toolcall_id: 'call-2',
                action_type: 'create_collection',
                status: 'error',
                error_details: { outcome: 'not_sent', reason: 'acked_cap' },
            } as Partial<AgentAction>),
        ]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '1 unconfirmed, 1 failed' });
    });

    it('does not report a change that landed and lost its acknowledgement as unconfirmed', () => {
        const rows = rowsOf([
            action({
                toolcall_id: 'call-1',
                action_type: 'create_collection',
                status: 'error',
                result_data: { library_id: 1, zotero_key: 'NOTE1' },
            } as Partial<AgentAction>),
        ]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '1 applied with errors' });
    });

    it('reports a run the user undid entirely', () => {
        const rows = rowsOf([
            action({ toolcall_id: 'call-1', action_type: 'create_collection', status: 'undone' }),
            action({ toolcall_id: 'call-2', action_type: 'create_collection', status: 'undone' }),
        ]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '2 undone' });
    });

    it('reports a run the user refused entirely', () => {
        const rows = rowsOf([
            action({ toolcall_id: 'call-1', action_type: 'create_collection', status: 'rejected' }),
            action({ toolcall_id: 'call-2', action_type: 'create_collection', status: 'rejected' }),
        ]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '2 rejected' });
    });

    it('counts a run that has done nothing yet', () => {
        expect(getChangesCardHeading(buildReviewRows([action({ action_type: 'create_collection' })])))
            .toEqual({ lead: 'Library changes', trail: '1 pending' });
    });

    it('counts the actions of a multi-item tool call, not its one row', () => {
        const rows = buildReviewRows(Array.from({ length: 5 }, () =>
            action({ toolcall_id: 'call-1', action_type: 'manage_tags' })));

        expect(rows).toHaveLength(1);
        expect(getChangesCardHeading(rows).trail).toBe('5 pending');
    });

    it('counts an action shared by two rows once', () => {
        const shared = action({ toolcall_id: 'call-1', action_type: 'manage_tags' });
        const rows = buildReviewRows([shared, action({ toolcall_id: 'call-2', action_type: 'manage_tags' })]);

        expect(getChangesCardHeading([...rows, rows[0]]).trail).toBe('2 pending');
    });
});

describe('getChangesCardHeading counting', () => {
    const rowsOf = (actions: AgentAction[]) => buildReviewRows(actions);

    it('counts an edit_note_batch as the one note it edits, not as its edits', () => {
        const rows = rowsOf([action({
            action_type: 'edit_note_batch',
            status: 'applied',
            proposed_data: {
                library_id: 1,
                zotero_key: 'NOTE1',
                edits: [{}, {}, {}, {}, {}, {}],
            },
        })]);

        expect(getChangesCardHeading(rows).trail).toBe('1 edited note');
    });

    it('treats the two note-edit tools as one kind', () => {
        const rows = rowsOf([
            action({
                toolcall_id: 'call-1',
                action_type: 'edit_note',
                status: 'applied',
                proposed_data: { library_id: 1, zotero_key: 'NOTE1' },
            }),
            action({
                toolcall_id: 'call-2',
                action_type: 'edit_note_batch',
                status: 'applied',
                proposed_data: { library_id: 1, zotero_key: 'NOTE2', edits: [{}, {}] },
            }),
        ]);

        expect(getChangesCardHeading(rows).trail).toBe('2 edited notes');
    });

    it('counts a note edited twice in one run once', () => {
        const rows = rowsOf([
            action({
                toolcall_id: 'call-1',
                action_type: 'edit_note',
                status: 'applied',
                proposed_data: { library_id: 1, zotero_key: 'NOTE1' },
            }),
            action({
                toolcall_id: 'call-2',
                action_type: 'edit_note_batch',
                status: 'applied',
                proposed_data: { library_id: 1, zotero_key: 'NOTE1', edits: [{}] },
            }),
        ]);

        expect(getChangesCardHeading(rows).trail).toBe('1 edited note');
    });

    it('counts a note-edit batch without an identifiable note by its one action', () => {
        const rows = rowsOf([action({
            action_type: 'edit_note_batch',
            status: 'applied',
            proposed_data: { edits: [{}, {}, {}] },
        })]);

        expect(getChangesCardHeading(rows).trail).toBe('1 edited note');
    });

    it('counts an item edited twice in one run once', () => {
        const rows = rowsOf([
            action({
                toolcall_id: 'call-1',
                action_type: 'edit_metadata',
                status: 'applied',
                proposed_data: { library_id: 1, zotero_key: 'ITEM1' },
            }),
            action({
                toolcall_id: 'call-2',
                action_type: 'edit_item',
                status: 'applied',
                proposed_data: { library_id: 1, zotero_key: 'ITEM1' },
            }),
        ]);

        expect(getChangesCardHeading(rows).trail).toBe('1 edited item');
    });

    it('reports the annotations a delete removed, not the ones it targeted', () => {
        const rows = rowsOf([action({
            action_type: 'edit_annotations',
            status: 'applied',
            proposed_data: { operation: 'delete', annotation_refs: [1, 2, 3] },
            result_data: { applied_refs: [1, 2] },
        } as Partial<AgentAction>)]);

        expect(getChangesCardHeading(rows).trail).toBe('2 deleted annotations');
    });

    it('reports what an organize_items apply modified, not what it proposed', () => {
        const rows = rowsOf([action({
            action_type: 'organize_items',
            status: 'applied',
            proposed_data: { item_ids: Array.from({ length: 45 }, (_, index) => index) },
            result_data: { items_modified: 40 },
        } as Partial<AgentAction>)]);

        expect(getChangesCardHeading(rows).trail).toBe('40 organized items');
    });

    it('reports the annotation edits that landed, not the ones proposed', () => {
        const rows = rowsOf([action({
            action_type: 'edit_annotations',
            status: 'applied',
            proposed_data: { operation: 'edit', edits: [{ annotation_refs: [1, 2] }, { annotation_refs: [3] }] },
            result_data: { applied_refs: [1, 2] },
        } as Partial<AgentAction>)]);

        expect(getChangesCardHeading(rows).trail).toBe('2 edited annotations');
    });

    it('counts the per-group shape of an annotation edit that has no result yet', () => {
        const rows = rowsOf([action({
            action_type: 'edit_annotations',
            status: 'applied',
            proposed_data: { operation: 'edit', edits: [{ annotation_refs: [1, 2] }, { annotation_ids: [3] }] },
        })]);

        expect(getChangesCardHeading(rows).trail).toBe('3 edited annotations');
    });

    it('names only the changes still in effect and counts the rest apart', () => {
        const rows = rowsOf([
            action({ toolcall_id: 'call-1', action_type: 'create_collection', status: 'undone' }),
            action({ toolcall_id: 'call-2', action_type: 'create_collection', status: 'applied' }),
        ]);

        expect(getChangesCardHeading(rows).trail).toBe('1 applied, 1 undone');
    });
});

describe('the changes / artifacts split', () => {
    const note = () => action({ toolcall_id: 'note-1', action_type: 'create_note', status: 'applied' });
    const edit = () => action({
        toolcall_id: 'edit-1',
        action_type: 'edit_metadata',
        status: 'applied',
        proposed_data: { library_id: 1, zotero_key: 'ITEM1' },
    });

    it('sends a created note to the artifacts surface and nowhere else', () => {
        const actions = [note(), edit()];

        expect(buildReviewRows(actions).map((row) => row.toolcallId)).toEqual(['edit-1']);
        expect(buildReviewRows(actions, { include: 'artifacts' }).map((row) => row.toolcallId))
            .toEqual(['note-1']);
    });

    it('keeps a note out of the changes heading, so nothing is counted twice', () => {
        const rows = buildReviewRows([note(), edit()]);

        expect(getChangesCardHeading(rows).trail).toBe('1 edited item');
    });

    it('leaves a run that only wrote a note with no changes rows at all', () => {
        expect(buildReviewRows([note()])).toEqual([]);
    });

    it('holds on to a note the user deleted, rather than moving it between surfaces', () => {
        const undone = [action({ toolcall_id: 'note-1', action_type: 'create_note', status: 'undone' })];

        expect(buildReviewRows(undone, { include: 'artifacts' }).map((row) => row.toolcallId))
            .toEqual(['note-1']);
        expect(buildReviewRows(undone)).toEqual([]);
    });

    it('offers an undecided note as an artifact, so approving it does not move it', () => {
        const pending = [action({ toolcall_id: 'note-1', action_type: 'create_note' })];

        expect(buildReviewRows(pending, { include: 'artifacts' })).toHaveLength(1);
        expect(buildReviewRows(pending)).toEqual([]);
    });

    it('applies the same exclusions to both surfaces', () => {
        const actions = [
            action({ toolcall_id: 'citations', action_type: 'create_note', status: 'applied' }),
            action({ toolcall_id: undefined, action_type: 'create_note', status: 'applied' }),
            action({ toolcall_id: 'note-1', action_type: 'create_note', status: 'applied' }),
        ];

        expect(buildReviewRows(actions, { include: 'artifacts' }).map((row) => row.toolcallId))
            .toEqual(['note-1']);
    });

    it('leaves a live approval to the in-stream card on either surface', () => {
        const live = action({ toolcall_id: 'note-1', action_type: 'create_note' });

        expect(buildReviewRows([live], {
            include: 'artifacts',
            liveApprovalActionIds: new Set([live.id]),
        })).toEqual([]);
    });

    it('names the note as an artifact and ordinary changes as changes', () => {
        expect(isArtifactAction(action({ action_type: 'create_note' }))).toBe(true);
        expect(isArtifactAction(action({ action_type: 'edit_note' }))).toBe(false);
        expect(isArtifactAction(action({ action_type: 'create_collection' }))).toBe(false);
        expect(isArtifactAction(action({ action_type: 'create_item' }))).toBe(false);
    });
});

describe('getChangesCardHeading applied-with-errors', () => {
    it('reports a lone errored change that is still in the library as that alone', () => {
        const rows = buildReviewRows([action({
            toolcall_id: 'call-1',
            action_type: 'create_collection',
            status: 'error',
            result_data: { library_id: 1, zotero_key: 'NOTE1' },
        } as Partial<AgentAction>)]);

        expect(getChangesCardHeading(rows))
            .toEqual({ lead: 'Library changes', trail: '1 applied with errors' });
    });

    it('keeps an errored change out of the count of clean applies', () => {
        const rows = buildReviewRows([
            ...Array.from({ length: 9 }, (_, index) =>
                action({ toolcall_id: `ok-${index}`, action_type: 'create_collection', status: 'applied' })),
            action({
                toolcall_id: 'call-x',
                action_type: 'create_collection',
                status: 'error',
                result_data: { library_id: 1, zotero_key: 'NOTE1' },
            } as Partial<AgentAction>),
        ]);

        expect(getChangesCardHeading(rows).trail).toBe('1 applied with errors, 9 applied');
    });
});

describe('getChangesCardHeading zero-target actions', () => {
    it('counts a tool call whose apply reports no targets as the one change it is', () => {
        const rows = buildReviewRows([
            action({
                toolcall_id: 'call-1',
                action_type: 'organize_items',
                status: 'applied',
                proposed_data: { item_ids: [] },
                result_data: { items_modified: 0 },
            } as Partial<AgentAction>),
            action({ toolcall_id: 'call-2', action_type: 'create_collection', status: 'undone' }),
        ]);

        // Without the fallback the organize row would vanish from the trail and
        // the heading would report only the undo.
        expect(getChangesCardHeading(rows).trail).toBe('1 applied, 1 undone');
    });

    it('always reports pending work, so the heading agrees with the bulk buttons', () => {
        const rows = buildReviewRows([
            action({ toolcall_id: 'call-1', action_type: 'organize_items', proposed_data: { item_ids: [] } }),
            action({ toolcall_id: 'call-2', action_type: 'create_collection', status: 'applied' }),
        ]);

        expect(hasPendingReviewRows(rows)).toBe(true);
        expect(getChangesCardHeading(rows).trail).toBe('1 pending, 1 applied');
    });
});

describe('getExportNoteTarget', () => {
    const noteRow = (overrides: Partial<AgentAction>) =>
        buildReviewRows([action({ action_type: 'create_note', ...overrides })], { include: 'artifacts' })[0];
    const result_data = { library_id: 1, library_ref: 'user', zotero_key: 'NOTE1' };

    it('exports the note of an applied action', () => {
        expect(getExportNoteTarget(noteRow({ status: 'applied', result_data } as Partial<AgentAction>)))
            .toEqual({ library_id: 1, library_ref: 'user', zotero_key: 'NOTE1' });
    });

    it('exports the note of an action whose undo failed, which may still exist', () => {
        expect(getExportNoteTarget(noteRow({ status: 'error', result_data } as Partial<AgentAction>)))
            .toEqual({ library_id: 1, library_ref: 'user', zotero_key: 'NOTE1' });
    });

    it('has no note before it is created, after an undo, or after a failed write', () => {
        expect(getExportNoteTarget(noteRow({ status: 'pending' }))).toBeNull();
        expect(getExportNoteTarget(noteRow({ status: 'undone', result_data } as Partial<AgentAction>))).toBeNull();
        expect(getExportNoteTarget(noteRow({ status: 'error' }))).toBeNull();
    });
});

describe('getOpenNoteTarget', () => {
    const noteRow = (overrides: Partial<AgentAction>) =>
        buildReviewRows([action({ action_type: 'create_note', ...overrides })], { include: 'artifacts' })[0];

    it('opens the note a run wrote', () => {
        const row = noteRow({
            status: 'applied',
            result_data: { library_id: 1, library_ref: 'user', zotero_key: 'NOTE1' },
        } as Partial<AgentAction>);

        expect(getOpenNoteTarget(row))
            .toEqual({ library_id: 1, library_ref: 'user', zotero_key: 'NOTE1' });
    });

    it('has nothing to open before the note exists', () => {
        expect(getOpenNoteTarget(noteRow({ status: 'pending' }))).toBeNull();
    });

    it('has nothing to open once the note has been deleted', () => {
        expect(getOpenNoteTarget(noteRow({
            status: 'undone',
            result_data: { library_id: 1, zotero_key: 'NOTE1' },
        } as Partial<AgentAction>))).toBeNull();
    });

    it('falls back to reveal when the write recorded no note key', () => {
        expect(getOpenNoteTarget(noteRow({ status: 'applied', result_data: {} } as Partial<AgentAction>)))
            .toBeNull();
    });

    it('is not offered for other kinds of change', () => {
        const rows = buildReviewRows([action({
            action_type: 'create_collection',
            status: 'applied',
            result_data: { library_id: 1, zotero_key: 'COLL1' },
        } as Partial<AgentAction>)]);

        expect(getOpenNoteTarget(rows[0])).toBeNull();
    });
});

describe('edited-note artifacts', () => {
    const edit = (overrides: Partial<Omit<AgentAction, 'action_type'>> & { action_type?: string } = {}) => action({
        action_type: 'edit_note',
        status: 'applied',
        proposed_data: { library_id: 1, library_ref: 'u', zotero_key: 'NOTE0001', new_string: 'x' },
        ...overrides,
    });

    it('gives one summary per note, counting each edit and every edit of a batch', () => {
        const summaries = summarizeNoteEdits([[
            edit({ toolcall_id: 'call-1' }),
            edit({ toolcall_id: 'call-2' }),
            edit({
                toolcall_id: 'call-3',
                action_type: 'edit_note_batch',
                proposed_data: { library_id: 1, library_ref: 'u', zotero_key: 'NOTE0001', edits: [{}, {}, {}] },
                result_data: { applied: [{}, {}] },
            }),
        ]]);

        expect(summaries).toEqual([{
            runId: 'run-1',
            toolcallId: 'call-1',
            note: { library_id: 1, library_ref: 'u', zotero_key: 'NOTE0001' },
            appliedChanges: 4,
            pendingChanges: 0,
        }]);
    });

    it('counts pending edits apart from applied ones, and skips rejected and undone edits', () => {
        const [summary] = summarizeNoteEdits([[
            edit({ toolcall_id: 'call-1' }),
            edit({ toolcall_id: 'call-2', status: 'pending' }),
            edit({ toolcall_id: 'call-3', status: 'rejected' }),
            edit({ toolcall_id: 'call-4', status: 'undone' }),
        ]]);

        expect(summary).toMatchObject({ appliedChanges: 1, pendingChanges: 1 });
    });

    it('drops a note whose edits were all rejected or undone, and leaves live approvals to the in-stream card', () => {
        const live = edit({ toolcall_id: 'call-2', status: 'pending', proposed_data: { library_ref: 'u', zotero_key: 'NOTE0002' } });

        const summaries = summarizeNoteEdits([[
            edit({ toolcall_id: 'call-1', status: 'undone' }),
            live,
        ]], { liveApprovalActionIds: new Set([live.id]) });

        expect(summaries).toEqual([]);
    });

    it('treats an edit whose apply failed after landing as applied', () => {
        const [summary] = summarizeNoteEdits([[
            edit({ status: 'error', result_data: { zotero_key: 'NOTE0001' } }),
            edit({ status: 'error' }),
        ]]);

        expect(summary).toMatchObject({ appliedChanges: 1, pendingChanges: 0 });
    });

    it('lists notes across a continued answer in the order they were first edited', () => {
        const summaries = summarizeNoteEdits([
            [edit({ run_id: 'run-1', proposed_data: { library_ref: 'g5', zotero_key: 'NOTE0002' } })],
            [edit({ run_id: 'run-2' }), edit({ run_id: 'run-2', proposed_data: { library_ref: 'g5', zotero_key: 'NOTE0002' } })],
        ]);

        expect(summaries.map((summary) => [summary.runId, summary.note.zotero_key, summary.appliedChanges])).toEqual([
            ['run-1', 'NOTE0002', 2],
            ['run-2', 'NOTE0001', 1],
        ]);
    });

    it('leaves out a note the answer also created, matched by library ref or local id', () => {
        const created = action({
            action_type: 'create_note',
            toolcall_id: 'call-1',
            status: 'applied',
            result_data: { library_id: 1, zotero_key: 'NOTE0001' },
        });

        const artifacts = buildEditedNoteArtifacts([[
            created,
            edit({ toolcall_id: 'call-2' }),
            edit({ toolcall_id: 'call-3', proposed_data: { library_ref: 'u', zotero_key: 'NOTE0002' } }),
        ]]);

        expect(artifacts.map((artifact) => artifact.note.zotero_key)).toEqual(['NOTE0002']);
    });

    it('finds the pending edits of a created note', () => {
        const summaries = summarizeNoteEdits([[edit({ status: 'pending' })]]);

        expect(pendingNoteChanges(summaries, { library_id: 1, zotero_key: 'NOTE0001' })).toBe(1);
        expect(pendingNoteChanges(summaries, { library_ref: 'u', zotero_key: 'OTHER001' })).toBe(0);
    });

    it('merges edits that name one note by local id, by library ref, or both', () => {
        const summaries = summarizeNoteEdits([[
            edit({ toolcall_id: 'call-1', proposed_data: { library_id: 1, zotero_key: 'NOTE0001' } }),
            edit({ toolcall_id: 'call-2', status: 'pending', proposed_data: { library_ref: 'u', zotero_key: 'NOTE0001' } }),
            edit({ toolcall_id: 'call-3', status: 'pending' }),
        ]]);

        expect(summaries).toEqual([{
            runId: 'run-1',
            toolcallId: 'call-1',
            note: { library_id: 1, library_ref: 'u', zotero_key: 'NOTE0001' },
            appliedChanges: 1,
            pendingChanges: 2,
        }]);
        expect(pendingNoteChanges(summaries, { library_ref: 'u', zotero_key: 'NOTE0001' })).toBe(2);
    });

    it('joins edits naming a note only by local id and only by library ref when the host completes identities', () => {
        const completeNoteIdentity = (note: { library_ref?: string; library_id?: number; zotero_key: string }) => ({
            ...note,
            library_ref: note.library_ref ?? (note.library_id === 1 ? 'u' : undefined),
            library_id: note.library_id ?? (note.library_ref === 'u' ? 1 : undefined),
        });
        const actionsByRun = [[
            edit({ toolcall_id: 'call-1', proposed_data: { library_id: 1, zotero_key: 'NOTE0001' } }),
            edit({ toolcall_id: 'call-2', status: 'pending', proposed_data: { library_ref: 'u', zotero_key: 'NOTE0001' } }),
        ]];

        expect(buildEditedNoteArtifacts(actionsByRun, { completeNoteIdentity })).toEqual([{
            runId: 'run-1',
            toolcallId: 'call-1',
            note: { library_id: 1, library_ref: 'u', zotero_key: 'NOTE0001' },
            appliedChanges: 1,
            pendingChanges: 1,
        }]);
    });

    it('names the note of an applied edit by what the apply reported, not by its proposal', () => {
        const [summary] = summarizeNoteEdits([[
            edit({
                proposed_data: { library_id: 2, zotero_key: 'NOTE0001' },
                result_data: { library_ref: 'g5', library_id: 3, zotero_key: 'NOTE0001' },
            }),
        ]]);

        expect(summary.note).toEqual({ library_ref: 'g5', library_id: 3, zotero_key: 'NOTE0001' });
    });

    it('counts pending edits under each identity when no edit names the note both ways', () => {
        const summaries = summarizeNoteEdits([[
            edit({ proposed_data: { library_id: 1, zotero_key: 'NOTE0001' } }),
            edit({ status: 'pending', proposed_data: { library_ref: 'u', zotero_key: 'NOTE0001' } }),
        ]]);

        expect(pendingNoteChanges(summaries, { library_ref: 'u', library_id: 1, zotero_key: 'NOTE0001' })).toBe(1);
    });
});

describe('getCreatedNoteExportTarget', () => {
    it('is the created note of an applied create_note action, and nothing for other actions', () => {
        const result_data = { library_ref: 'u', library_id: 1, zotero_key: 'NOTE0001' };

        expect(getCreatedNoteExportTarget(action({ action_type: 'create_note', status: 'applied', result_data })))
            .toEqual(result_data);
        expect(getCreatedNoteExportTarget(action({ action_type: 'create_note', status: 'undone', result_data }))).toBeNull();
        expect(getCreatedNoteExportTarget(action({ action_type: 'edit_note', status: 'applied', result_data }))).toBeNull();
    });
});
