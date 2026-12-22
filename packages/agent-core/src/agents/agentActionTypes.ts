import { readCollectionActionData } from '../identity/collectionActionData';
import { ZoteroItemReference } from '../types/zotero';
import { hasLibraryIdentity } from '../identity/libraryRef';
import {
    ActionStatus,
    ActionType,
    EditMetadataProposedData,
} from '../types/agentActions/base';
import {
    normalizePageLocations,
    normalizeSentenceIdList,
    normalizeNotePosition,
} from '../types/agentActions/annotations';
import type { CreateItemProposedData, CreateItemResultData } from '../types/agentActions/items';
import type { ImportItemProposedData, ImportItemResultData } from '../types/itemImport';
import type { ManageCollectionsProposedData, ManageCollectionsResultData } from '../types/agentActions/base';
import type {
    CreatedAnnotationResult,
    CreateHighlightAnnotationsProposedData,
    CreateHighlightAnnotationsResultData,
    CreateNoteAnnotationsProposedData,
    CreateNoteAnnotationsResultData,
    FailedAnnotationResult,
    HighlightAnnotationItem,
    NoteAnnotationItem,
} from '../types/agentActions/createAnnotations';
import { normalizeAnnotationTags, textAnnotationStyle } from '../types/agentActions/createAnnotations';
import type {
    AnnotationPlacementSnapshot,
    AnnotationPreviewSnapshot,
    AnnotationRelocation,
    EditAnnotationsProposedData,
    EditAnnotationsResultData,
} from '../types/agentActions/editAnnotations';

// =============================================================================
// Agent Action Types
// =============================================================================

/**
 * Agent action model
 * Created during agent runs via WebSocket streaming.
 */
export interface AgentAction {
    // Identity
    id: string;
    run_id: string;
    toolcall_id?: string;
    user_id?: string;

    // Action type
    action_type: ActionType;

    // Status
    status: ActionStatus;
    /** A locally refreshed merge is pending review again after a failed attempt. */
    refreshedMerge?: true;
    error_message?: string;
    error_details?: Record<string, any>;

    // Action-specific proposed data and result data
    proposed_data: Record<string, any>; // Will be cast to specific types based on action_type
    result_data?: Record<string, any>; // Populated after application

    // Timestamps
    created_at?: string;
    updated_at?: string;
}

/**
 * Type guard for highlight annotation actions
 */
export const isHighlightAnnotationAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'highlight_annotation';
};

/**
 * Type guard for note annotation actions
 */
export const isNoteAnnotationAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'note_annotation';
};

/**
 * Type guard for any annotation action
 */
export const isAnnotationAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'highlight_annotation' || action.action_type === 'note_annotation';
};

export const isCreateHighlightAnnotationsAgentAction = (action: AgentAction): action is CreateHighlightAnnotationsAgentAction => {
    return action.action_type === 'create_highlight_annotations';
};

export const isCreateNoteAnnotationsAgentAction = (action: AgentAction): action is CreateNoteAnnotationsAgentAction => {
    return action.action_type === 'create_note_annotations';
};

export const isCreateAnnotationsAgentAction = (action: AgentAction): action is CreateHighlightAnnotationsAgentAction | CreateNoteAnnotationsAgentAction => {
    return isCreateHighlightAnnotationsAgentAction(action) || isCreateNoteAnnotationsAgentAction(action);
};

export const isEditAnnotationsAgentAction = (action: AgentAction): action is EditAnnotationsAgentAction =>
    action.action_type === 'edit_annotations';

/**
 * Type guard for create note actions (via create_note tool)
 */
export const isCreateNoteAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'create_note';
};

/**
 * Type guard for create item actions
 */
export const isCreateItemAgentAction = (action: AgentAction): action is CreateItemAgentAction => {
    return action.action_type === 'create_item';
};

/**
 * Whether an action type is a `create_items` v2 import. `create_parent_item`
 * is an import that moved a standalone library attachment under the new item:
 * its own type, so a client that predates it never undoes it by erasing the
 * item, which would delete the attachment with it.
 */
export const isImportActionType = (actionType: string | undefined): boolean =>
    actionType === 'import_item' || actionType === 'create_parent_item';

/**
 * Type guard for import item actions (create_items v2), including `create_parent_item`.
 */
export const isImportItemAgentAction = (action: AgentAction): action is ImportItemAgentAction => {
    return isImportActionType(action.action_type);
};

/** Actions whose apply creates one new top-level library item: `create_item` and `import_item`. */
export type ItemCreatingAgentAction = CreateItemAgentAction | ImportItemAgentAction;

export const isItemCreatingAgentAction = (action: AgentAction): action is ItemCreatingAgentAction =>
    isCreateItemAgentAction(action) || isImportItemAgentAction(action);

/**
 * The library item an applied item-creating action created. Both result shapes
 * carry the same reference, so callers need not branch on the action type.
 */
export function createdItemRef(action: AgentAction): ZoteroItemReference | null {
    if (!isItemCreatingAgentAction(action)) return null;
    const result = action.result_data;
    if (!result?.zotero_key || !hasLibraryIdentity(result)) return null;
    return {
        library_id: result.library_id,
        zotero_key: result.zotero_key,
        ...(result.library_ref ? { library_ref: result.library_ref } : {}),
    };
}

/**
 * Whether a create_item result names an item the library already had rather
 * than one the action created. Results without the `linked` marker are read by
 * shape: a created item always records a PDF status other than `none`, a PDF
 * or its collections, so a result with none of them is taken as linked, which
 * keeps the item if it was in fact created.
 */
export function isLinkedCreateItemResult(result: Partial<CreateItemResultData> | null | undefined): boolean {
    if (!result) return false;
    if (result.linked === true) return true;
    return (result.attachment_status ?? 'none') === 'none'
        && !result.attachment_key
        && !Array.isArray(result.collection_ids)
        && !Array.isArray(result.collection_keys);
}

/** The search-provider id an item-creating action imports (external-reference markers), if any. */
export function itemActionExternalId(action: AgentAction): string | undefined {
    if (isCreateItemAgentAction(action)) return action.proposed_data?.item?.source_id || undefined;
    if (isImportItemAgentAction(action)) return action.proposed_data?.source?.external_id || undefined;
    return undefined;
}

/**
 * Type guard for edit metadata actions
 */
export const isEditMetadataAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'edit_metadata';
};

/**
 * Type guard for create collection actions
 */
export const isCreateCollectionAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'create_collection';
};

/** The action types that add or remove tags and collection memberships on items. */
export const ITEM_CHANGE_ACTION_TYPES: ReadonlySet<string> = new Set(['organize_items', 'edit_item_tags', 'edit_item_collections']);

/**
 * Type guard for the item tag / collection change actions: `organize_items`
 * and its successors `edit_item_tags` and `edit_item_collections`, which share
 * one executor and one undo.
 */
export const isItemChangeAgentAction = (action: AgentAction): boolean => {
    return ITEM_CHANGE_ACTION_TYPES.has(action.action_type);
};

/**
 * Type guard for manage tags actions
 */
export const isManageTagsAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'manage_tags';
};

/**
 * Type guard for manage collections actions
 */
export const isManageCollectionsAgentAction = (action: AgentAction): action is ManageCollectionsAgentAction => {
    return action.action_type === 'manage_collections';
};

/**
 * Type guard for edit note actions
 */
export const isEditNoteAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'edit_note';
};

/**
 * Type guard for batch edit note actions
 */
export const isEditNoteBatchAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'edit_note_batch';
};

/** edit_note OR edit_note_batch — any note-edit action against a single note. */
export const isAnyEditNoteAgentAction = (action: AgentAction): boolean =>
    isEditNoteAgentAction(action) || isEditNoteBatchAgentAction(action);

/**
 * Type guard for confirm extraction actions
 */
export const isConfirmExtractionAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'confirm_extraction';
};

/**
 * Type guard for confirm external search actions
 */
export const isConfirmExternalSearchAgentAction = (action: AgentAction): boolean => {
    return action.action_type === 'confirm_external_search';
};

/**
 * Typed agent action for import_item actions (create_items v2)
 */
export type ImportItemAgentAction = AgentAction & {
    action_type: 'import_item' | 'create_parent_item';
    proposed_data: ImportItemProposedData;
    result_data?: ImportItemResultData;
};

/**
 * Typed agent action for create_item actions
 */
export type CreateItemAgentAction = AgentAction & {
    action_type: 'create_item';
    proposed_data: CreateItemProposedData;
    result_data?: CreateItemResultData;
};

/**
 * Typed agent action for manage_collections actions
 */
export type ManageCollectionsAgentAction = AgentAction & {
    action_type: 'manage_collections';
    proposed_data: ManageCollectionsProposedData;
    result_data?: ManageCollectionsResultData;
};

export type CreateHighlightAnnotationsAgentAction = AgentAction & {
    action_type: 'create_highlight_annotations';
    proposed_data: CreateHighlightAnnotationsProposedData;
    result_data?: CreateHighlightAnnotationsResultData;
};

export type CreateNoteAnnotationsAgentAction = AgentAction & {
    action_type: 'create_note_annotations';
    proposed_data: CreateNoteAnnotationsProposedData;
    result_data?: CreateNoteAnnotationsResultData;
};

export type EditAnnotationsAgentAction = AgentAction & {
    action_type: 'edit_annotations';
    proposed_data: EditAnnotationsProposedData;
    result_data?: EditAnnotationsResultData;
};

/**
 * `error_details.outcome` when the backend closed an action out without an
 * answer from Zotero: the change was sent and the plugin stopped responding
 * before it reported what happened.
 */
const UNCONFIRMED_OUTCOME = 'unconfirmed';

/**
 * True when an errored action's effect on the library is unknown, rather than
 * known to have failed or known to have landed.
 *
 * Only the backend can tell these apart — it knows whether the plugin ever
 * received the request — so it says so explicitly instead of leaving the
 * client to read it out of `result_data`, which is absent both for a change
 * that never ran and for one whose outcome never came back.
 */
export function isUnconfirmedAction(action: Pick<AgentAction, 'status'> & { error_details?: Record<string, any> | null }): boolean {
    return action.status === 'error' && action.error_details?.outcome === UNCONFIRMED_OUTCOME;
}

/**
 * An errored action that kept its result: its change is in the library (an
 * undo that failed, or a write the server did not record). Undo is the way
 * back from it, never a second apply.
 */
export function errorKeepsChange(action: Pick<AgentAction, 'status'> & { result_data?: unknown }): boolean {
    return action.status === 'error' && action.result_data != null;
}

export const ACK_NOT_RECORDED = 'ack_not_recorded';

/** Zotero made the change, but Beaver could not confirm its status. */
export function isUnrecordedChange(action: AgentAction): boolean {
    return errorKeepsChange(action) && action.error_details?.error_code === ACK_NOT_RECORDED;
}

/** Whether an action has a change in the library that an undo reverses. */
export function isUndoable(action: Pick<AgentAction, 'status'> & { result_data?: unknown }): boolean {
    return action.status === 'applied' || errorKeepsChange(action);
}

/**
 * Check if an agent action has been applied and has a Zotero item reference.
 *
 * The library is tested through `hasLibraryIdentity`, not for a truthy rowid:
 * `toAgentAction` normalizes an absent `library_id` to `UNRESOLVED_LIBRARY_ID`
 * (`0`), so an applied action the backend named portably would otherwise read
 * as having no item at all — its title would never load, and
 * `validateAppliedAction` would report it valid without checking anything.
 */
export const hasAppliedZoteroItem = (action: AgentAction): boolean => {
    return action.status === 'applied' &&
           !!action.result_data?.zotero_key &&
           hasLibraryIdentity({
               library_id: action.result_data?.library_id,
               library_ref: action.result_data?.library_ref,
           });
};

export const hasAppliedBulkAnnotations = (action: AgentAction): boolean => {
    return isCreateAnnotationsAgentAction(action) &&
        action.status === 'applied' &&
        Array.isArray(action.result_data?.created) &&
        action.result_data.created.length > 0;
};

/**
 * Get Zotero item reference from an applied agent action
 */
export const getZoteroItemReferenceFromAgentAction = (action: AgentAction): ZoteroItemReference | null => {
    if (!hasAppliedZoteroItem(action)) {
        return null;
    }
    return {
        library_id: action.result_data!.library_id,
        zotero_key: action.result_data!.zotero_key,
        library_ref: action.result_data!.library_ref,
    } as ZoteroItemReference;
};

// =============================================================================
// Deserialization
// =============================================================================

function normalizeZoteroItemReference(raw: any): ZoteroItemReference {
    const libraryId = raw?.library_id ?? raw?.libraryId;
    const zoteroKey = raw?.zotero_key ?? raw?.zoteroKey;
    // Carry the device-portable library_ref through unchanged when the
    // backend sent one
    const libraryRef = raw?.library_ref ?? raw?.libraryRef;
    return {
        library_id: typeof libraryId === 'number' ? libraryId : Number(libraryId ?? 0),
        zotero_key: typeof zoteroKey === 'string' ? zoteroKey : String(zoteroKey ?? ''),
        ...(typeof libraryRef === 'string' && libraryRef ? { library_ref: libraryRef } : {}),
    };
}

function annotationPageFields(row: any) {
    const page = row?.page_number ?? row?.pageNumber;
    const printed = row?.printed_page_label ?? row?.printedPageLabel;
    return {
        ...(Number.isInteger(page) && page > 0 ? { page_number: page } : {}),
        ...(typeof printed === 'string' ? { printed_page_label: printed } : {}),
    };
}

/** Pre-change display state of the annotations an edit_annotations action targets. */
function normalizeAnnotationPreviews(raw: any): AnnotationPreviewSnapshot[] {
    if (!Array.isArray(raw)) return [];
    return raw.map((row: any) => ({
        ...normalizeZoteroItemReference(row ?? {}),
        annotation_id: String(row?.annotation_id ?? row?.annotationId ?? ''),
        ...(typeof row?.annotation_type === 'string' && row.annotation_type
            ? { annotation_type: row.annotation_type }
            : {}),
        color: typeof row?.color === 'string' ? row.color : '',
        comment: typeof row?.comment === 'string' ? row.comment : '',
        tags: normalizeAnnotationTags(row?.tags) ?? [],
        ...annotationPageFields(row),
        ...(typeof row?.page_label === 'string' ? { page_label: row.page_label } : {}),
        ...(typeof (row?.destination_printed_page_label ?? row?.destinationPrintedPageLabel) === 'string'
            ? { destination_printed_page_label: row.destination_printed_page_label ?? row.destinationPrintedPageLabel }
            : {}),
        ...(typeof row?.text === 'string' ? { text: row.text } : {}),
    }));
}

function normalizeCreateAnnotationBaseItem(item: any) {
    return {
        index: typeof item?.index === 'number' ? item.index : Number(item?.index ?? 0),
        client_item_id: String(item?.client_item_id ?? item?.clientItemId ?? ''),
        title: String(item?.title ?? ''),
        loc_raw: String(item?.loc_raw ?? item?.locRaw ?? ''),
        loc: item?.loc ?? { kind: 'unknown', value: '', raw: '' },
        page_label: item?.page_label ?? item?.pageLabel ?? null,
        ...(typeof (item?.printed_page_label ?? item?.printedPageLabel) === 'string'
            ? { printed_page_label: item.printed_page_label ?? item.printedPageLabel }
            : {}),
        section_href: item?.section_href ?? item?.sectionHref ?? null,
        section_ordinal: item?.section_ordinal ?? item?.sectionOrdinal ?? null,
        anchor_id: item?.anchor_id ?? item?.anchorId ?? null,
    };
}

function normalizeHighlightAnnotationItem(item: any): HighlightAnnotationItem {
    return {
        ...normalizeCreateAnnotationBaseItem(item),
        text: String(item?.text ?? ''),
        color: item?.color ?? 'yellow',
        comment: item?.comment ?? null,
        page_locations: normalizePageLocations({ locations: item?.page_locations ?? item?.pageLocations ?? item?.locations }) ?? [],
    };
}

function normalizeNoteAnnotationItem(item: any): NoteAnnotationItem {
    const rawReadingOrder = item?.reading_order_offset ?? item?.readingOrderOffset;
    const readingOrderOffset =
        typeof rawReadingOrder === 'number' && Number.isFinite(rawReadingOrder)
            ? rawReadingOrder
            : (rawReadingOrder === null ? null : undefined);
    return {
        ...normalizeCreateAnnotationBaseItem(item),
        comment: String(item?.comment ?? ''),
        color: item?.color ?? 'yellow',
        note_position: normalizeNotePosition({ note_position: item?.note_position ?? item?.notePosition }) ?? {
            page_index: 0,
            side: 'right',
            x: 0,
            y: 0,
        },
        text: item?.text != null ? String(item.text) : undefined,
        ...(readingOrderOffset !== undefined ? { reading_order_offset: readingOrderOffset } : {}),
    };
}

function normalizeCreatedAnnotation(item: any): CreatedAnnotationResult {
    // Rows of a page-spanning highlight share client_item_id, loc_raw and title,
    // so the page is the only thing that tells them apart. Carry it through, and
    // leave both fields absent for rows that predate them rather than inventing
    // a page 0.
    const rawPageIdx = item?.page_idx ?? item?.pageIdx;
    const pageIdx = typeof rawPageIdx === 'number' && Number.isFinite(rawPageIdx)
        ? rawPageIdx
        : undefined;
    const rawPageLabel = item?.page_label ?? item?.pageLabel;
    const pageLabel = typeof rawPageLabel === 'string' ? rawPageLabel : undefined;

    return {
        ...normalizeZoteroItemReference(item),
        client_item_id: String(item?.client_item_id ?? item?.clientItemId ?? ''),
        index: typeof item?.index === 'number' ? item.index : Number(item?.index ?? 0),
        loc_raw: String(item?.loc_raw ?? item?.locRaw ?? ''),
        ...(pageIdx !== undefined ? { page_idx: pageIdx } : {}),
        ...(pageLabel !== undefined ? { page_label: pageLabel } : {}),
    };
}

function normalizeFailedAnnotation(item: any): FailedAnnotationResult {
    return {
        client_item_id: String(item?.client_item_id ?? item?.clientItemId ?? ''),
        index: typeof item?.index === 'number' ? item.index : Number(item?.index ?? 0),
        loc_raw: String(item?.loc_raw ?? item?.locRaw ?? ''),
        error: String(item?.error ?? ''),
        error_code: item?.error_code ?? item?.errorCode ?? null,
    };
}

function normalizeCreateAnnotationsResultData(raw: any): Record<string, any> {
    const created = Array.isArray(raw?.created) ? raw.created.map(normalizeCreatedAnnotation) : [];
    const failed = Array.isArray(raw?.failed) ? raw.failed.map(normalizeFailedAnnotation) : [];
    return {
        requested_ref: normalizeZoteroItemReference(raw?.requested_ref ?? raw?.requestedRef ?? {}),
        resolved_ref: normalizeZoteroItemReference(raw?.resolved_ref ?? raw?.resolvedRef ?? {}),
        created,
        failed,
        total_created: typeof raw?.total_created === 'number' ? raw.total_created : Number(raw?.totalCreated ?? created.length),
        total_failed: typeof raw?.total_failed === 'number' ? raw.total_failed : Number(raw?.totalFailed ?? failed.length),
    };
}

function normalizeRelocation(raw: any): AnnotationRelocation | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const pageLocations = normalizePageLocations({
        locations: raw.page_locations ?? raw.pageLocations,
    });
    const notePosition = normalizeNotePosition({
        note_position: raw.note_position ?? raw.notePosition,
    });
    const attachment = raw.attachment_ref ?? raw.attachmentRef;
    if (!attachment) return undefined;
    return {
        loc_raw: String(raw.loc_raw ?? raw.locRaw ?? ''),
        content_kind: raw.content_kind ?? raw.contentKind,
        attachment_ref: normalizeZoteroItemReference(attachment),
        ...(pageLocations ? { page_locations: pageLocations } : {}),
        ...(notePosition ? { note_position: notePosition } : {}),
        ...(raw.text !== undefined ? { text: raw.text } : {}),
        ...(raw.page_label !== undefined || raw.pageLabel !== undefined
            ? { page_label: raw.page_label ?? raw.pageLabel }
            : {}),
        ...(raw.reading_order_offset !== undefined || raw.readingOrderOffset !== undefined
            ? { reading_order_offset: raw.reading_order_offset ?? raw.readingOrderOffset }
            : {}),
        ...(raw.section_href !== undefined || raw.sectionHref !== undefined
            ? { section_href: raw.section_href ?? raw.sectionHref }
            : {}),
        ...(raw.section_ordinal !== undefined || raw.sectionOrdinal !== undefined
            ? { section_ordinal: raw.section_ordinal ?? raw.sectionOrdinal }
            : {}),
        ...(raw.anchor_id !== undefined || raw.anchorId !== undefined
            ? { anchor_id: raw.anchor_id ?? raw.anchorId }
            : {}),
    } as AnnotationRelocation;
}

function normalizePlacementSnapshot(raw: any): AnnotationPlacementSnapshot | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const position = raw.position;
    if (typeof position !== 'string') return undefined;
    return {
        position,
        ...(typeof raw.text === 'string' ? { text: raw.text } : {}),
        ...(raw.page_label !== undefined || raw.pageLabel !== undefined
            ? { page_label: String(raw.page_label ?? raw.pageLabel ?? '') }
            : {}),
        ...(raw.sort_index !== undefined || raw.sortIndex !== undefined
            ? { sort_index: String(raw.sort_index ?? raw.sortIndex ?? '') }
            : {}),
    };
}

/**
 * Deserializes and normalizes a raw agent action object from the backend
 * into a typed AgentAction object.
 */
export function toAgentAction(raw: Record<string, any>): AgentAction {
    const actionType = (raw.action_type ?? raw.actionType) as ActionType;

    // Normalize proposed_data based on action type
    let proposedData: Record<string, any> = raw.proposed_data ?? raw.proposedData ?? {};

    if (actionType === 'highlight_annotation' || actionType === 'note_annotation') {
        const libraryIdRaw = proposedData.library_id ?? proposedData.libraryId;
        const attachmentKeyRaw = proposedData.attachment_key ?? proposedData.attachmentKey;
        const libraryRef = proposedData.library_ref ?? proposedData.libraryRef;
        const sentenceIds = normalizeSentenceIdList(proposedData.sentence_ids ?? proposedData.sentenceIds);

        const normalizedData: any = {
            title: proposedData.title ?? '',
            comment: proposedData.comment ?? '',
            library_id: typeof libraryIdRaw === 'number' ? libraryIdRaw : Number(libraryIdRaw ?? 0),
            ...(typeof libraryRef === 'string' && libraryRef ? { library_ref: libraryRef } : {}),
            attachment_key: typeof attachmentKeyRaw === 'string' ? attachmentKeyRaw : String(attachmentKeyRaw ?? ''),
            raw_sentence_ids: proposedData.raw_sentence_ids ?? proposedData.rawSentenceIds ?? null,
            sentence_ids: sentenceIds,
        };

        if (actionType === 'highlight_annotation') {
            normalizedData.text = proposedData.text ?? '';
            normalizedData.color = proposedData.color ?? proposedData.highlight_color ?? null;
            normalizedData.highlight_locations = normalizePageLocations(proposedData);
        } else if (actionType === 'note_annotation') {
            normalizedData.note_position = normalizeNotePosition(proposedData);
        }

        proposedData = normalizedData;
    } else if (actionType === 'create_highlight_annotations') {
        proposedData = {
            requested_ref: normalizeZoteroItemReference(proposedData.requested_ref ?? proposedData.requestedRef ?? {}),
            resolved_ref: normalizeZoteroItemReference(proposedData.resolved_ref ?? proposedData.resolvedRef ?? {}),
            items: Array.isArray(proposedData.items)
                ? proposedData.items.map(normalizeHighlightAnnotationItem)
                : [],
            tags: normalizeAnnotationTags(proposedData.tags),
            ...(textAnnotationStyle(proposedData.style) === 'underline' ? { style: 'underline' } : {}),
        } as CreateHighlightAnnotationsProposedData;
    } else if (actionType === 'create_note_annotations') {
        proposedData = {
            requested_ref: normalizeZoteroItemReference(proposedData.requested_ref ?? proposedData.requestedRef ?? {}),
            resolved_ref: normalizeZoteroItemReference(proposedData.resolved_ref ?? proposedData.resolvedRef ?? {}),
            items: Array.isArray(proposedData.items)
                ? proposedData.items.map(normalizeNoteAnnotationItem)
                : [],
            tags: normalizeAnnotationTags(proposedData.tags),
        } as CreateNoteAnnotationsProposedData;
    } else if (actionType === 'edit_annotations') {
        const skipped = Array.isArray(proposedData.skipped)
            ? proposedData.skipped.map((row: any) => ({
                annotation_id: String(row?.annotation_id ?? row?.annotationId ?? ''),
                reason: String(row?.reason ?? ''),
            }))
            : [];
        // The card renders its annotations from these, and they are the only
        // copy left once the action resolves and its result data is cleared.
        // This normalizer rebuilds proposed_data field by field, so anything
        // not carried here is dropped before the card ever sees it.
        const previews = normalizeAnnotationPreviews(
            proposedData.annotation_previews ?? proposedData.annotationPreviews,
        );
        const carried = {
            skipped,
            ...(previews.length ? { annotation_previews: previews } : {}),
        };
        if (proposedData.operation === 'delete') {
            proposedData = {
                operation: 'delete',
                annotation_refs: Array.isArray(proposedData.annotation_refs ?? proposedData.annotationRefs)
                    ? (proposedData.annotation_refs ?? proposedData.annotationRefs).map(normalizeZoteroItemReference)
                    : [],
                ...carried,
            } as EditAnnotationsProposedData;
        } else {
            proposedData = {
                operation: 'edit',
                edits: (Array.isArray(proposedData.edits) ? proposedData.edits : []).map((group: any) => {
                    const changes = group?.changes ?? {};
                    const patch = {
                        ...(changes.color !== undefined ? { color: changes.color } : {}),
                        ...(changes.comment !== undefined ? { comment: changes.comment } : {}),
                        ...(changes.add_tags !== undefined ? { add_tags: normalizeAnnotationTags(changes.add_tags) } : {}),
                        ...(changes.remove_tags !== undefined ? { remove_tags: normalizeAnnotationTags(changes.remove_tags) } : {}),
                    };
                    const relocation = normalizeRelocation(group?.relocation);
                    return {
                        annotation_refs: Array.isArray(group?.annotation_refs)
                            ? group.annotation_refs.map(normalizeZoteroItemReference)
                            : [],
                        ...(Object.keys(patch).length ? { changes: patch } : {}),
                        ...(relocation ? { relocation } : {}),
                    };
                }),
                ...carried,
            } as EditAnnotationsProposedData;
        }
    } else if (actionType === 'create_item') {
        const libraryIdRaw = proposedData.library_id ?? proposedData.libraryId;
        const parsedLibraryId = libraryIdRaw == null || libraryIdRaw === ''
            ? undefined
            : (typeof libraryIdRaw === 'number' ? libraryIdRaw : Number(libraryIdRaw));

        proposedData = {
            library_id: parsedLibraryId,
            library_ref: proposedData.library_ref ?? proposedData.libraryRef,
            library_name: proposedData.library_name ?? proposedData.libraryName,
            item: proposedData.item ?? {},
            reason: proposedData.reason,
            relevance_score: proposedData.relevance_score ?? proposedData.relevanceScore,
            file_available: proposedData.file_available ?? proposedData.fileAvailable ?? false,
            downloaded_url: proposedData.downloaded_url ?? proposedData.downloadedUrl,
            storage_path: proposedData.storage_path ?? proposedData.storagePath,
            text_path: proposedData.text_path ?? proposedData.textPath,
            collection_ids: proposedData.collection_ids,
            collection_keys: proposedData.collection_keys ?? proposedData.collectionKeys,
            suggested_tags: proposedData.suggested_tags ?? proposedData.suggestedTags,
        } as CreateItemProposedData;
    } else if (isImportActionType(actionType)) {
        const libraryIdRaw = proposedData.library_id ?? proposedData.libraryId;
        const parsedLibraryId = libraryIdRaw == null || libraryIdRaw === ''
            ? undefined
            : (typeof libraryIdRaw === 'number' ? libraryIdRaw : Number(libraryIdRaw));
        const source = proposedData.source && typeof proposedData.source === 'object'
            ? proposedData.source
            : { kind: 'identifier', input: '' };
        proposedData = {
            ...proposedData,
            library_id: Number.isNaN(parsedLibraryId) ? undefined : parsedLibraryId,
            library_ref: proposedData.library_ref ?? proposedData.libraryRef,
            source,
            pdf_candidates: Array.isArray(proposedData.pdf_candidates) ? proposedData.pdf_candidates : [],
            tags: Array.isArray(proposedData.tags) ? proposedData.tags : undefined,
        } as ImportItemProposedData;
    } else if (actionType === 'edit_metadata') {
        // Normalize edit_metadata proposed data
        const edits = Array.isArray(proposedData.edits) ? proposedData.edits : [];
        const creators = Array.isArray(proposedData.creators)
            ? proposedData.creators
            : (proposedData.creators && typeof proposedData.creators === 'object')
                ? [proposedData.creators]  // wrap single creator object in array (common LLM output error)
                : null;
        const oldCreators = Array.isArray(proposedData.old_creators)
            ? proposedData.old_creators
            : null;
        proposedData = {
            library_id: typeof proposedData.library_id === 'number'
                ? proposedData.library_id
                : Number(proposedData.library_id ?? proposedData.libraryId ?? 0),
            zotero_key: proposedData.zotero_key ?? proposedData.zoteroKey ?? '',
            library_ref: proposedData.library_ref ?? proposedData.libraryRef,
            edits: edits.map((edit: any) => ({
                field: edit.field ?? '',
                old_value: edit.old_value ?? edit.oldValue ?? null,
                new_value: edit.new_value ?? edit.newValue ?? null,
            })),
            creators,
            old_creators: oldCreators,
        } as EditMetadataProposedData;
    } else if (actionType === 'create_collection') {
        // Normalize create_collection proposed data. library_id always names a
        // resolved library: the agent may target a library by name, but the name
        // is resolved to an id during validation, before the action is emitted.
        proposedData = {
            library_id: typeof proposedData.library_id === 'number'
                ? proposedData.library_id
                : Number(proposedData.library_id ?? proposedData.libraryId ?? 0),
            library_ref: proposedData.library_ref ?? proposedData.libraryRef,
            name: proposedData.name ?? '',
            parent_collection_id: proposedData.parent_collection_id,
            parent_key: proposedData.parent_key ?? proposedData.parentKey ?? null,
            item_ids: proposedData.item_ids ?? proposedData.itemIds ?? [],
        };
    } else if (actionType === 'organize_items') {
        // Normalize organize_items proposed data
        proposedData = {
            item_ids: proposedData.item_ids ?? proposedData.itemIds ?? [],
            tags: proposedData.tags ?? null,
            collections: proposedData.collections ?? null,
            collection_ids: proposedData.collection_ids,
            current_state: proposedData.current_state ?? proposedData.currentState ?? null,
        };
    } else if (actionType === 'edit_item_tags' || actionType === 'edit_item_collections') {
        proposedData = {
            items: Array.isArray(proposedData.items) ? proposedData.items : [],
            current_state: proposedData.current_state ?? proposedData.currentState ?? null,
        };
    } else if (actionType === 'confirm_extraction') {
        // Normalize confirm_extraction proposed data
        proposedData = {
            attachment_count: proposedData.attachment_count ?? proposedData.attachmentCount ?? 0,
            extra_credits: proposedData.extra_credits ?? proposedData.extraCredits ?? 0,
            total_credits: proposedData.total_credits ?? proposedData.totalCredits ?? 0,
            included_free: proposedData.included_free ?? proposedData.includedFree ?? 0,
            attachment_ids: proposedData.attachment_ids ?? proposedData.attachmentIds ?? [],
            label: proposedData.label ?? null,
        };
    } else if (actionType === 'confirm_external_search') {
        // Normalize confirm_external_search proposed data
        proposedData = {
            extra_credits: proposedData.extra_credits ?? proposedData.extraCredits ?? 0,
            total_credits: proposedData.total_credits ?? proposedData.totalCredits ?? 0,
            label: proposedData.label ?? null,
        };
    }

    // Normalize result_data if present
    let resultData: Record<string, any> | undefined = raw.result_data ?? raw.resultData;
    if (resultData && (actionType === 'highlight_annotation' || actionType === 'note_annotation')) {
        const zoteroKey = resultData.zotero_key ?? resultData.zoteroKey;
        const libraryId = resultData.library_id ?? resultData.libraryId;
        const libraryRef = resultData.library_ref ?? resultData.libraryRef;
        const attachmentKey = resultData.attachment_key ?? resultData.attachmentKey;

        if (zoteroKey) {
            resultData = {
                zotero_key: zoteroKey,
                library_id: typeof libraryId === 'number' ? libraryId : Number(libraryId ?? 0),
                ...(typeof libraryRef === 'string' && libraryRef ? { library_ref: libraryRef } : {}),
                attachment_key: typeof attachmentKey === 'string' ? attachmentKey : String(attachmentKey ?? ''),
            };
        }
    } else if (resultData && (actionType === 'create_highlight_annotations' || actionType === 'create_note_annotations')) {
        resultData = normalizeCreateAnnotationsResultData(resultData);
    } else if (resultData && actionType === 'edit_annotations') {
        const appliedRefs = Array.isArray(resultData.applied_refs ?? resultData.appliedRefs)
            ? (resultData.applied_refs ?? resultData.appliedRefs).map(normalizeZoteroItemReference)
            : [];
        const before = Array.isArray(resultData.before) ? resultData.before.map((snapshot: any) => {
            const movedTo = normalizePlacementSnapshot(snapshot.moved_to ?? snapshot.movedTo);
            // Undo reads `tags` unconditionally and restores the automatic ones
            // by name, so an untagged annotation must keep an empty array and
            // `automatic_tags` has to survive the round trip through history.
            const automaticTags = normalizeAnnotationTags(snapshot.automatic_tags ?? snapshot.automaticTags);
            return {
                annotation_id: String(snapshot.annotation_id ?? snapshot.annotationId ?? ''),
                ...normalizeZoteroItemReference(snapshot),
                color: String(snapshot.color ?? ''),
                comment: String(snapshot.comment ?? ''),
                tags: normalizeAnnotationTags(snapshot.tags) ?? [],
                ...(automaticTags ? { automatic_tags: automaticTags } : {}),
                ...(typeof snapshot.deleted === 'boolean' ? { deleted: snapshot.deleted } : {}),
                ...(snapshot.annotation_type !== undefined || snapshot.annotationType !== undefined
                    ? { annotation_type: String(snapshot.annotation_type ?? snapshot.annotationType ?? '') }
                    : {}),
                ...(typeof snapshot.text === 'string' ? { text: snapshot.text } : {}),
                ...annotationPageFields(snapshot),
                ...(snapshot.page_label !== undefined || snapshot.pageLabel !== undefined
                    ? { page_label: String(snapshot.page_label ?? snapshot.pageLabel ?? '') }
                    : {}),
                ...(snapshot.sort_index !== undefined || snapshot.sortIndex !== undefined
                    ? { sort_index: String(snapshot.sort_index ?? snapshot.sortIndex ?? '') }
                    : {}),
                ...(typeof snapshot.position === 'string' ? { position: snapshot.position } : {}),
                ...(movedTo ? { moved_to: movedTo } : {}),
            };
        }) : [];
        const relocated = Array.isArray(resultData.relocated) ? resultData.relocated.map((mapping: any) => ({
            old_ref: normalizeZoteroItemReference(mapping.old_ref ?? mapping.oldRef ?? {}),
            new_ref: normalizeZoteroItemReference(mapping.new_ref ?? mapping.newRef ?? {}),
        })) : undefined;
        const skipped = Array.isArray(resultData.skipped)
            ? resultData.skipped.map((row: any) => ({
                annotation_id: String(row?.annotation_id ?? row?.annotationId ?? ''),
                reason: String(row?.reason ?? ''),
            }))
            : undefined;
        resultData = {
            operation: resultData.operation === 'delete' ? 'delete' : 'edit',
            applied_refs: appliedRefs,
            before,
            ...(skipped?.length ? { skipped } : {}),
            ...(relocated?.length ? { relocated } : {}),
        } as EditAnnotationsResultData;
    } else if (resultData && isImportActionType(actionType)) {
        const zoteroKey = resultData.zotero_key ?? resultData.zoteroKey;
        const libraryId = resultData.library_id ?? resultData.libraryId;
        const libraryRef = resultData.library_ref ?? resultData.libraryRef;
        if (zoteroKey) {
            resultData = {
                zotero_key: String(zoteroKey),
                library_id: typeof libraryId === 'number' ? libraryId : Number(libraryId ?? 0),
                ...(typeof libraryRef === 'string' && libraryRef ? { library_ref: libraryRef } : {}),
                collection_ids: resultData.collection_ids,
                collection_keys: resultData.collection_keys,
                attachment_status: resultData.attachment_status ?? resultData.attachmentStatus ?? 'none',
                attachment_key: resultData.attachment_key ?? resultData.attachmentKey,
                attachment_resolved_at: resultData.attachment_resolved_at ?? resultData.attachmentResolvedAt,
                file_attachment_key: resultData.file_attachment_key ?? resultData.fileAttachmentKey,
                // Undo needs it to make the moved attachment standalone again instead of erasing it.
                ...(typeof resultData.moved_attachment?.zotero_key === 'string'
                    ? { moved_attachment: resultData.moved_attachment }
                    : {}),
                ...(typeof resultData.blocked_host === 'string' && resultData.blocked_host
                    ? { blocked_host: resultData.blocked_host }
                    : {}),
                ...(typeof resultData.oa_status === 'string' && resultData.oa_status
                    ? { oa_status: resultData.oa_status }
                    : {}),
            } as ImportItemResultData;
        }
    } else if (resultData && actionType === 'create_item') {
        const zoteroKey = resultData.zotero_key ?? resultData.zoteroKey ?? resultData.item_key ?? resultData.itemKey;
        const libraryId = resultData.library_id ?? resultData.libraryId;
        const libraryRef = resultData.library_ref ?? resultData.libraryRef;

        if (zoteroKey) {
            resultData = {
                zotero_key: String(zoteroKey),
                library_id: typeof libraryId === 'number' ? libraryId : Number(libraryId ?? 0),
                ...(typeof libraryRef === 'string' && libraryRef ? { library_ref: libraryRef } : {}),
                collection_ids: resultData.collection_ids,
                collection_keys: resultData.collection_keys,
                attachment_status: resultData.attachment_status ?? resultData.attachmentStatus ?? 'none',
                attachment_key: resultData.attachment_key ?? resultData.attachmentKey,
                attachment_resolved_at: resultData.attachment_resolved_at ?? resultData.attachmentResolvedAt,
                ...(resultData.linked === true ? { linked: true } : {}),
            };
        }
    }

    if (['create_collection', 'manage_collections'].includes(actionType)) {
        proposedData = readCollectionActionData(proposedData);
        if (resultData) resultData = readCollectionActionData(resultData);
    }

    return {
        id: raw.id,
        run_id: raw.run_id ?? raw.runId,
        toolcall_id: raw.toolcall_id ?? raw.toolcallId,
        user_id: raw.user_id ?? raw.userId,
        action_type: actionType,
        status: raw.status ?? 'pending',
        error_message: raw.error_message ?? raw.errorMessage,
        proposed_data: proposedData,
        error_details: raw.error_details ?? raw.validationErrors,
        result_data: resultData,
        created_at: raw.created_at ?? raw.createdAt,
        updated_at: raw.updated_at ?? raw.updatedAt,
    };
}
