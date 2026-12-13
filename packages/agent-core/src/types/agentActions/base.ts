import type { MergeItemsProposedData, MergeItemsResultData } from '../../protocol/duplicates';
import type {
    AnnotationProposedData,
    AnnotationResultData
} from './annotations';
import type {
    CreateItemProposedData,
    CreateItemResultData
} from './items';
import type { ImportItemProposedData, ImportItemResultData } from '../itemImport';
import type {
    EditNoteProposedData,
    EditNoteResultData
} from './editNote';
import type {
    EditNoteBatchProposedData,
    EditNoteBatchResultData
} from './editNoteBatch';
import type {
    CreateHighlightAnnotationsProposedData,
    CreateHighlightAnnotationsResultData,
    CreateNoteAnnotationsProposedData,
    CreateNoteAnnotationsResultData,
} from './createAnnotations';
import type { EditAnnotationsProposedData, EditAnnotationsResultData } from './editAnnotations';


/**
 * Status of a proposed action in its lifecycle
 */
export type ActionStatus = 'pending' | 'applied' | 'rejected' | 'undone' | 'error';

// =============================================================================
// Edit Metadata Types
// =============================================================================

/**
 * A single metadata field edit with before/after values.
 * Matches backend MetadataEdit model.
 */
export interface MetadataEdit {
    /** The metadata field name being edited */
    field: string;
    /** The original value before the edit */
    old_value: any;
    /** The new value after the edit */
    new_value: any;
}

/**
 * A creator in Zotero's JSON API format.
 * Person creators use firstName + lastName.
 * Organization creators use name.
 */
export interface CreatorJSON {
    /** First name (for person creators) */
    firstName?: string;
    /** Last name (for person creators) */
    lastName?: string;
    /** Full name (for organization creators) */
    name?: string;
    /** Creator type (e.g., 'author', 'editor') */
    creatorType: string;
}

/**
 * Proposed data for editing metadata.
 * Matches backend EditMetadataProposedData model.
 * Inherits library_id and zotero_key (ZoteroItemReference).
 * At least one of edits (non-empty) or creators must be provided.
 */
export interface EditMetadataProposedData {
    /** Library ID of the item to edit */
    library_id: number;
    /** Zotero key of the item to edit */
    zotero_key: string;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    /** List of field edits to apply */
    edits: MetadataEdit[];
    /** New creators list (replaces all existing creators when provided) */
    creators?: CreatorJSON[] | null;
    /** Original creators before the edit (for undo display) */
    old_creators?: CreatorJSON[] | null;
}

/**
 * A single applied metadata field edit.
 */
export interface AppliedMetadataEdit {
    /** The field that was edited */
    field: string;
    /** The value that was applied */
    applied_value: any;
    /** The original value before the edit (for undo) */
    old_value?: any;
}

/**
 * A single failed metadata field edit.
 */
export interface FailedMetadataEdit {
    /** The field that failed to be edited */
    field: string;
    /** The error message explaining why the edit failed */
    error: string;
}

/**
 * Result data after applying an edit metadata action.
 * Extends ZoteroItemReference (library_id + zotero_key).
 */
export interface EditMetadataResultData {
    /** Library ID of the edited item */
    library_id: number;
    /** Zotero key of the edited item */
    zotero_key: string;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    /** List of field edits that were successfully applied */
    applied_edits: AppliedMetadataEdit[];
    /** List of field names that were rejected by the user */
    rejected_edits: string[];
    /** List of field edits that failed with errors */
    failed_edits: FailedMetadataEdit[];
    /** Original creators before the edit (for undo, present only when creators were modified) */
    old_creators?: CreatorJSON[] | null;
    /** New creators after the edit (present only when creators were modified) */
    new_creators?: CreatorJSON[] | null;
}

// =============================================================================
// Create Collection Types
// =============================================================================

/**
 * Proposed data for creating a collection
 */
export interface CreateCollectionProposedData {
    /** Library ID where the collection will be created */
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    /** Name of the collection to create */
    name: string;
    /** Parent collection key (optional, for subcollections) */
    parent_collection_id?: string | null;
    parent_key?: string | null;
    /** Item IDs to add to the collection after creation (optional) */
    item_ids?: string[];
}

/**
 * Result data after applying a create collection action.
 */
export interface CreateCollectionResultData {
    /** Library ID of the created collection */
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    /** Zotero key of the created collection */
    collection_id?: string;
    collection_key: string;
    /** Number of items added to the collection (if any were requested) */
    items_added?: number;
    /** Requested item_ids that were not added */
    skipped_item_ids?: string[];
}

// =============================================================================
// Organize Items Types
// =============================================================================

/**
 * Tag changes for organize_items
 */
export interface TagChanges {
    add?: string[];
    remove?: string[];
}

/**
 * Collection changes for organize_items
 */
export interface CollectionChanges {
    add?: string[];
    remove?: string[];
}

/**
 * Proposed data for organizing items (tags and collections)
 */
export interface OrganizeItemsProposedData {
    /**
     * List of item IDs to organize. Portable form "<library_ref>-<zotero_key>"
     * (e.g. "u-ABCD1234", "g12345-ABCD1234"); legacy rows may still hold the
     * device-local "<library_id>-<zotero_key>" form. Both parse via
     * `parseItemReference`.
     */
    item_ids: string[];
    /** Tags to add/remove */
    tags?: TagChanges | null;
    /** Collections to add/remove */
    collections?: CollectionChanges | null;
    /** Current state of items for undo (item_id -> {tags: [...], collections: [...]}), keyed by the same item ids as item_ids */
    current_state?: Record<string, { tags: string[]; collections: string[] }>;
}

/**
 * Result data after applying an organize items action
 */
export interface OrganizeItemsResultData {
    collection_ids_added?: string[];
    collection_ids_removed?: string[];
    current_state?: Record<string, { tags: string[]; collections: string[] }>;
    /** Number of items that were successfully modified */
    items_modified: number;
    /** Tags that were added */
    tags_added?: string[];
    /** Tags that were removed */
    tags_removed?: string[];
    /** Collection keys that items were added to */
    collections_added?: string[];
    /** Collection keys that items were removed from */
    collections_removed?: string[];
    /** Items that failed (item_id -> error message) */
    failed_items?: Record<string, string>;
    /** Items that could not be resolved on this device (not found, or library unavailable) */
    skipped_items?: string[];
    /** Items that already held every requested change so nothing was written for them. */
    unchanged_items?: string[];
    /**
     * Tags this write created that differ from tags already in their library
     * only in case, spacing, hyphens or a plural ending. Advisory.
     */
    similar_existing_tags?: Array<{ tag: string; library_ref: string | null; existing: string[] }>;
    /**
     * Added tags that did not exist in their library before this write; an
     * empty list means every added tag already existed. Absent when no tag was
     * added or the pre-write lookup failed.
     */
    tags_created?: Array<{ tag: string; library_ref: string | null }>;
}

// =============================================================================
// Item Tag / Collection Edit Types (edit_item_tags, edit_item_collections)
// =============================================================================

/**
 * One item's tag changes in an `edit_item_tags` plan. The backend merges the
 * model's entries per item, so each item appears once; empty lists are omitted.
 */
export interface ItemTagEditEntry {
    /** Portable item id ("u-KEY", "g<groupID>-KEY"); legacy "<libraryID>-KEY" also parses. */
    item_id: string;
    add_tags?: string[];
    remove_tags?: string[];
}

/**
 * One item's collection changes in an `edit_item_collections` plan. Collection
 * refs are library-qualified and must be in the item's own library.
 */
export interface ItemCollectionEditEntry {
    item_id: string;
    add_to_collections?: string[];
    remove_from_collections?: string[];
}

/** Persisted `edit_item_tags` proposal: the per-item plan and the validate-time snapshot. */
export interface EditItemTagsProposedData {
    items: ItemTagEditEntry[];
    current_state?: Record<string, { tags: string[] }> | null;
}

/** Persisted `edit_item_collections` proposal; snapshot collections are portable collection ids. */
export interface EditItemCollectionsProposedData {
    items: ItemCollectionEditEntry[];
    current_state?: Record<string, { collections: string[] }> | null;
}

/** What an item-edit apply actually changed on one item: tag names, or portable collection ids. */
export interface ItemChange {
    added?: string[];
    removed?: string[];
}

/** Result fields shared by `edit_item_tags` and `edit_item_collections`. */
interface ItemEditsResultBase {
    items_modified: number;
    /** Actual changes per item, only for items that changed. */
    item_changes?: Record<string, ItemChange>;
    /** Items already in the requested state. */
    unchanged_items?: string[];
    /** Items Zotero refused (item id → message). */
    failed_items?: Record<string, string>;
    /** Items not found, or whose library is unavailable, at apply time. */
    skipped_items?: string[];
}

export interface EditItemTagsResultData extends ItemEditsResultBase {
    tags_added?: string[];
    tags_removed?: string[];
    /** Added tags new to their library; [] when every added tag existed; absent when none was added or the lookup failed. */
    tags_created?: Array<{ tag: string; library_ref: string | null }>;
    similar_existing_tags?: Array<{ tag: string; library_ref: string | null; existing: string[] }>;
    /** Execute-time tags of every touched item: the undo source. */
    current_state?: Record<string, { tags: string[] }>;
}

export interface EditItemCollectionsResultData extends ItemEditsResultBase {
    /** Portable collection ids. */
    collections_added?: string[];
    collections_removed?: string[];
    /** Execute-time memberships (portable collection ids) of every touched item: the undo source. */
    current_state?: Record<string, { collections: string[] }>;
}

// =============================================================================
// Manage Tags Types
// =============================================================================

/** Tag color snapshot (mirrors Zotero.Tags.getColor output) */
export interface TagColorSnapshot {
    color: string;
    position?: number;
}

/**
 * Proposed data for a library-wide tag operation.
 *
 * Rename merges if new_name already exists (Zotero-native atomic merge).
 * This is the immutable agent proposal; it does NOT carry pre-action
 * snapshots. Snapshots live on ManageTagsResultData and are captured at
 * execute time so a re-apply after manual library edits produces a fresh,
 * correct snapshot for the next undo.
 */
export interface ManageTagsProposedData {
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    action: 'rename' | 'delete';
    name: string;
    new_name?: string | null;
    /** The library as the user saw it when proposed; absent on older proposals. */
    baseline?: ManageTagsBaseline | null;
}

/**
 * The tag as it was when a manage_tags action was proposed, compared before a
 * later apply. Not an undo snapshot: undo reads `result_data` only.
 */
export interface ManageTagsBaseline {
    /** Items carrying the tag. */
    item_count?: number | null;
    /** Whether `new_name` was already in the library (rename only; null for delete). */
    is_merge?: boolean | null;
}

/**
 * Result data after applying a manage_tags action.
 *
 * Carries the authoritative pre-apply snapshot (affected_item_ids, old_color,
 * is_merge), captured at execute time. Undo consumes these fields. A re-apply
 * overwrites them with a fresh snapshot.
 */
export interface ManageTagsResultData {
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    action: 'rename' | 'delete';
    name: string;
    new_name?: string | null;
    items_affected: number;
    /** Items that had the tag immediately before the execute op */
    affected_item_ids?: string[];
    /** Tag color at execute time (restored on undo) */
    old_color?: TagColorSnapshot | null;
    /** True iff a rename merged into an existing tag (re-checked at execute) */
    is_merge?: boolean | null;
    /**
     * Merge only: the `affected_item_ids` that already carried `new_name`,
     * which keep it on undo. Absent on older results.
     */
    target_item_ids?: string[];
    /**
     * Merge only: the color `new_name` had before the merge (null when none),
     * which the rename replaces with the source tag's color. Absent on older
     * results.
     */
    target_color?: TagColorSnapshot | null;
}

// =============================================================================
// Manage Collections Types
// =============================================================================

/**
 * Proposed data for a library-wide collection operation.
 *
 * This is the immutable agent proposal; it does NOT carry pre-action
 * snapshots. Snapshots live on ManageCollectionsResultData and are captured
 * at execute time so a re-apply after manual library edits produces a fresh,
 * correct snapshot for the next undo.
 */
export interface ManageCollectionsProposedData {
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    action: 'rename' | 'move' | 'delete';
    collection_id?: string;
    collection_key: string;
    new_name?: string | null;
    /** Target parent key for move; null means top-level */
    new_parent_collection_id?: string | null;
    new_parent_key?: string | null;
    /** The collection as the user saw it when proposed; absent on older proposals. */
    baseline?: ManageCollectionsBaseline | null;
}

/**
 * The collection as it was when a manage_collections action was proposed,
 * compared before a later apply. Not an undo snapshot: undo reads
 * `result_data` only.
 */
export interface ManageCollectionsBaseline {
    name?: string | null;
    /**
     * Parent collection key; null means top-level, unless `name` and
     * `item_count` are null too, in which case nothing was recorded.
     */
    parent_key?: string | null;
    /** Items in the collection (recorded for delete). */
    item_count?: number | null;
}

/**
 * Result data after applying a manage_collections action.
 *
 * Carries the authoritative pre-apply snapshot (old_name, old_parent_key)
 * captured at execute time; a re-apply overwrites it with a fresh snapshot.
 * Delete undo is a pure restore-from-trash — no item-level snapshot needed.
 */
export interface ManageCollectionsResultData {
    library_id: number;
    /** Device-portable library identity ("u" | "g<groupID>"). See `src/utils/libraryIdentity.ts`. */
    library_ref?: string;
    action: 'rename' | 'move' | 'delete';
    collection_id?: string;
    collection_key: string;
    new_name?: string | null;
    new_parent_collection_id?: string | null;
    new_parent_key?: string | null;
    /** Items in the collection at apply time (delete only, for preview display) */
    items_affected?: number | null;
    /** Collection name immediately before the execute op (undo + rejected-preview fallback) */
    old_name?: string | null;
    /** Parent key immediately before the execute op (undo) */
    old_parent_collection_id?: string | null;
    old_parent_key?: string | null;
}

// =============================================================================
// Confirm Extraction Types
// =============================================================================

/**
 * Proposed data for confirming a large extraction cost.
 * Shown when extraction exceeds the free attachment threshold.
 */
export interface ConfirmExtractionProposedData {
    /** Total number of attachments to extract from */
    attachment_count: number;
    /** Number of additional credits (surcharge) */
    extra_credits: number;
    /** Total credits including base cost */
    total_credits: number;
    /** Number of papers included in base cost (free) */
    included_free: number;
    /** Attachment IDs for frontend pre-validation of file existence */
    attachment_ids?: string[];
    /** Brief UI label for progress display (e.g., "Extracting wealth measures") */
    label?: string | null;
}

// =============================================================================
// Confirm External Search Types
// =============================================================================

/**
 * Proposed data for confirming an external search extra credit charge.
 * Shown when an external search would incur additional credit charges.
 */
export interface ConfirmExternalSearchProposedData {
    /** Number of additional credits for this search */
    extra_credits: number;
    /** Total credits including base cost */
    total_credits: number;
    /** Brief UI label for progress display (e.g., "Searching for recent papers") */
    label?: string | null;
}

/**
 * Types of actions that can be proposed by the AI
 */
export type ActionType = 'highlight_annotation' | 'note_annotation' | 'create_highlight_annotations' | 'create_note_annotations' | 'edit_annotations' | 'create_item' | 'import_item' | 'create_parent_item' | 'edit_metadata' | 'create_collection' | 'organize_items' | 'edit_item_tags' | 'edit_item_collections' | 'manage_tags' | 'merge_items' | 'manage_collections' | 'confirm_extraction' | 'confirm_external_search' | 'edit_note' | 'edit_note_batch' | 'create_note';

/**
 * Union type for all proposed data types
 */
export type ProposedData =
    MergeItemsProposedData |
    AnnotationProposedData |
    CreateItemProposedData |
    ImportItemProposedData |
    EditMetadataProposedData |
    CreateCollectionProposedData |
    OrganizeItemsProposedData |
    EditItemTagsProposedData |
    EditItemCollectionsProposedData |
    ConfirmExtractionProposedData |
    ConfirmExternalSearchProposedData |
    EditNoteProposedData |
    EditNoteBatchProposedData |
    CreateHighlightAnnotationsProposedData |
    CreateNoteAnnotationsProposedData |
    EditAnnotationsProposedData;

/**
 * Type of result data after applying an action
 */
export type ActionResultDataType =
    MergeItemsResultData |
    AnnotationResultData |
    CreateItemResultData |
    ImportItemResultData |
    CreateCollectionResultData |
    OrganizeItemsResultData |
    EditItemTagsResultData |
    EditItemCollectionsResultData |
    ManageTagsResultData |
    ManageCollectionsResultData |
    EditMetadataResultData |
    EditNoteResultData |
    EditNoteBatchResultData |
    CreateHighlightAnnotationsResultData |
    CreateNoteAnnotationsResultData |
    EditAnnotationsResultData;

/**
 * Core proposed action model matching the backend schema
 */
export interface ProposedAction {
    // Identity
    id: string;
    message_id: string;
    toolcall_id?: string;
    user_id: string;

    // Action type
    action_type: ActionType;

    // Status
    status: ActionStatus;
    error_message?: string;
    error_details?: Record<string, any>;

    // Action-specific proposed data and result data
    proposed_data: Record<string, any>; // Will be cast to specific types based on action_type
    result_data?: Record<string, any>; // Populated after application
    // proposed_data: ProposedData;
    // result_data?: ActionResultDataType; // Populated after application

    // Timestamps
    created_at: string;
    updated_at: string;
}

// Re-export annotation types for convenience
export type {
    AnnotationProposedAction,
    AnnotationProposedData,
    AnnotationResultData,
    HighlightAnnotationProposedData,
    NoteAnnotationProposedData,
    NotePosition,
    ToolAnnotationColor
} from './annotations';

export type {
    AnnotationBeforeSnapshot,
    EditAnnotationsPatch,
    EditAnnotationsProposedData,
    EditAnnotationsResultData,
    NativeAnnotationColor,
} from './editAnnotations';


// Re-export annotation type guards and utilities for convenience
export {
    isHighlightAnnotationAction,
    isNoteAnnotationAction,
    isAnnotationAction,
    isAnnotationTool
} from './annotations';

export type {
    BackendLocator,
    CreatedAnnotationResult,
    CreateHighlightAnnotationsProposedData,
    CreateHighlightAnnotationsResultData,
    CreateNoteAnnotationsProposedData,
    CreateNoteAnnotationsResultData,
    FailedAnnotationResult,
    HighlightAnnotationItem,
    NoteAnnotationItem,
} from './createAnnotations';
