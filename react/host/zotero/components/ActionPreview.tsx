import { MergeItemsPreview } from './MergeItemsPreview';
import React, { useEffect, useState } from 'react';
import type { AgentAction } from '../../../agents/agentActions';
import type { OrganizeItemsResultData } from '@beaver/agent-core/types/agentActions/base';
import { isImportActionType } from '@beaver/agent-core/agents/agentActionTypes';
import { EditMetadataPreview } from './EditMetadataPreview';
import { CreateCollectionPreview } from './CreateCollectionPreview';
import { OrganizeItemsPreview } from './OrganizeItemsPreview';
import { ItemEditsActionPreview } from './ItemEditsActionPreview';
import { CreateItemsPreview } from './CreateItemsPreview';
import { ImportItemsPreview } from './ImportItemsPreview';
import { EditNotePreview } from '../../../components/agentRuns/EditNotePreview';
import { CreateNotePreview } from './CreateNotePreview';
import { ManageTagsPreview } from './ManageTagsPreview';
import { ManageCollectionsPreview } from './ManageCollectionsPreview';
import { CreateAnnotationsPreview } from './CreateAnnotationsPreview';
import { EditAnnotationsPreview } from './EditAnnotationsPreview';
import { DeleteAnnotationsPreview } from './DeleteAnnotationsPreview';
import { resolveLibraryRef } from '../../../../src/utils/libraryIdentity';
import { isStaleProposal, type ActionStatus, type PdfRecoveryRowState, type PreviewData } from './agentActionViewHelpers';
import {
    getBatchRewriteOldContent,
    getEditNotePreviewKind,
} from './editNoteBatchPreviewData';

/** Synchronous item-type lookup; undefined when the item is missing or not loaded yet. */
function readItemTypeID(libraryId: number, zoteroKey: string): number | undefined {
    try {
        const item = Zotero.Items.getByLibraryAndKey(libraryId, zoteroKey);
        return item ? item.itemTypeID : undefined;
    } catch {
        // Items of a library Zotero has not loaded yet throw on sync lookup.
        return undefined;
    }
}

/**
 * Resolve an item's type id, reading synchronously when the item is cached
 * and otherwise loading it once in an effect.
 */
function useItemTypeID(libraryId: number | null, zoteroKey: string | undefined): number | undefined {
    const syncValue = libraryId && zoteroKey ? readItemTypeID(libraryId, zoteroKey) : undefined;
    const lookupKey = `${libraryId}:${zoteroKey}`;
    const [loaded, setLoaded] = useState<{ lookupKey: string; itemTypeID: number } | null>(null);
    const needsAsync = !!libraryId && !!zoteroKey && syncValue === undefined;

    useEffect(() => {
        if (!needsAsync || !libraryId || !zoteroKey) return;
        let cancelled = false;
        (async () => {
            try {
                const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryId, zoteroKey);
                if (!cancelled && item) setLoaded({ lookupKey, itemTypeID: item.itemTypeID });
            } catch {
                // Leave the type unresolved; the preview falls back to the agent-supplied label.
            }
        })();
        return () => { cancelled = true; };
    }, [needsAsync, libraryId, zoteroKey, lookupKey]);

    return syncValue ?? (loaded?.lookupKey === lookupKey ? loaded.itemTypeID : undefined);
}

const EditMetadataActionPreview: React.FC<{
    libraryId: number | null;
    zoteroKey: string | undefined;
} & Omit<React.ComponentProps<typeof EditMetadataPreview>, 'itemTypeID'>> = ({ libraryId, zoteroKey, ...props }) => {
    const itemTypeID = useItemTypeID(libraryId, zoteroKey);
    return <EditMetadataPreview {...props} itemTypeID={itemTypeID} />;
};

/**
 * Dispatches to action-specific preview components
 */
export const ActionPreview: React.FC<{
    toolName: string;
    previewData: PreviewData;
    status: ActionStatus | 'awaiting';
    /** All actions for the tool call (for multi-item create_items) */
    actions?: AgentAction[];
    /** Whether tool call arguments are actively streaming */
    isStreaming?: boolean;
    /** Use the compact presentation intended for the end-of-run review card. */
    compact?: boolean;
    disabled?: boolean;
    /** `create_items` only: whether the call is still open (see `ImportItemsPreview`). */
    isCallOpen?: boolean;
    /** `create_items` only: each created item's full text, from the call's return. */
    fullTextByKey?: ReadonlyMap<string, string | null>;
    /** Created items the PDF recovery card offers right now. */
    /** The PDF recovery card's progress with created items, by item key. */
    recoveryByKey?: ReadonlyMap<string, PdfRecoveryRowState>;
}> = ({ toolName, previewData, status, actions, isStreaming, compact = false, disabled = false, isCallOpen, fullTextByKey, recoveryByKey }) => {
    if (toolName === 'merge_items') {
        // A failed undo leaves the merge in place, and the action keeps its
        // result: show it as merged, not as the proposal.
        const merged = status === 'applied' || (status === 'error' && previewData.resultData != null);
        return (
            <MergeItemsPreview
                compact={compact}
                action={actions?.[0]}
                actionId={actions?.[0]?.id}
                data={previewData.actionData as any}
                result={merged ? previewData.resultData as any : undefined}
                editable={!disabled && (status === 'pending' || status === 'awaiting' || status === 'undone' || status === 'rejected')}
            />
        );
    }
    const editNotePreviewKind = getEditNotePreviewKind(toolName, previewData.actionType);
    // A refused stale proposal wrote nothing and still awaits a decision; the
    // card header says what changed, so the preview shows it as a proposal.
    const tagOrCollectionStatus = actions?.some(isStaleProposal) ? 'pending' : status;
    if (toolName === 'edit_metadata' || previewData.actionType === 'edit_metadata') {
        const edits = previewData.actionData.edits || [];

        // Get current values from previewData.currentValue (pending approval)
        // or extract from edits[].old_value (stored actions)
        let currentValues = previewData.currentValue || {};
        if (Object.keys(currentValues).length === 0 && edits.length > 0) {
            currentValues = {};
            for (const edit of edits) {
                if (edit.old_value !== undefined) {
                    currentValues[edit.field] = edit.old_value;
                }
            }
        }

        // For applied actions, show the applied values if available
        const appliedEdits = previewData.resultData?.applied_edits;
        // Fields an apply could not set, while the rest of the edit was saved.
        const failedEdits = previewData.resultData?.failed_edits;

        // Creator data: old from resultData, proposed_data, or currentValue
        const oldCreators = previewData.resultData?.old_creators
            ?? previewData.actionData.old_creators
            ?? previewData.currentValue?.current_creators
            ?? null;
        const newCreators = previewData.resultData?.new_creators
            ?? previewData.actionData.creators
            ?? null;

        // Resolve the edited item's type so the preview can display the field
        // that will actually change (the edit handler remaps wrong-type labels
        // to the type's equivalent field). Falls back to the agent-supplied
        // label when the item is not available.
        const zoteroKey = previewData.actionData.zotero_key;
        // Resolve the portable library_ref to a local library id first: a group
        // item's device-local library_id is UNRESOLVED_LIBRARY_ID (0) — its
        // identity is the ref — so keying off library_id alone would skip the
        // lookup for an available group item. resolveLibraryRef returns the
        // local id (or null when the library isn't on this device); fall back
        // to the agent-supplied label when the item isn't available here.
        const libraryId = resolveLibraryRef({
            library_ref: previewData.actionData.library_ref,
            library_id: previewData.actionData.library_id,
        });

        return (
            <EditMetadataActionPreview
                libraryId={libraryId}
                zoteroKey={zoteroKey}
                edits={edits}
                currentValues={currentValues}
                appliedEdits={appliedEdits}
                failedEdits={failedEdits}
                status={status}
                oldCreators={oldCreators}
                newCreators={newCreators}
            />
        );
    }

    if (toolName === 'create_collection' || previewData.actionType === 'create_collection') {
        const name = previewData.actionData.name || '';
        const parentKey = previewData.actionData.parent_collection_id ?? previewData.actionData.parent_key;
        const itemIds = previewData.actionData.item_ids || [];

        // Resolve the library id from the sources that survive into stored
        // actions (current_value is only present while an approval is pending).
        // Without this the preview cannot reveal collections in group libraries.
        const rawLibraryId = previewData.resultData?.library_id
            ?? previewData.currentValue?.library_id
            ?? previewData.actionData.library_id;
        const libraryId = typeof rawLibraryId === 'number' && rawLibraryId > 0 ? rawLibraryId : null;
        const libraryRef = previewData.resultData?.library_ref
            ?? previewData.currentValue?.library_ref
            ?? previewData.actionData.library_ref;

        // Get library name and item count from current_value
        const libraryName = previewData.currentValue?.library_name;
        const itemCount = previewData.currentValue?.item_count ?? itemIds.length;

        return (
            <CreateCollectionPreview
                name={name}
                libraryId={libraryId}
                libraryRef={libraryRef}
                libraryName={libraryName}
                parentKey={parentKey}
                itemCount={itemCount}
                status={status}
                resultData={previewData.resultData}
            />
        );
    }

    if (toolName === 'organize_items' || previewData.actionType === 'organize_items') {
        const itemIds = previewData.actionData.item_ids || [];
        const tags = previewData.actionData.tags;
        const collections = previewData.actionData.collections;

        return (
            <OrganizeItemsPreview
                itemIds={itemIds}
                tags={tags}
                collections={collections}
                status={status}
                resultData={previewData.resultData as OrganizeItemsResultData | undefined}
            />
        );
    }

    if (toolName === 'edit_item_tags' || toolName === 'edit_item_collections'
        || previewData.actionType === 'edit_item_tags' || previewData.actionType === 'edit_item_collections') {
        return (
            <ItemEditsActionPreview
                view={previewData.view}
                actionData={previewData.actionData}
                status={status}
                isStreaming={isStreaming}
            />
        );
    }

    if (toolName === 'manage_tags' || previewData.actionType === 'manage_tags') {
        return (
            <ManageTagsPreview
                actionData={previewData.actionData}
                currentValue={previewData.currentValue}
                status={tagOrCollectionStatus}
                resultData={previewData.resultData as any}
                errorMessage={previewData.errorMessage}
            />
        );
    }

    if (toolName === 'manage_collections' || previewData.actionType === 'manage_collections') {
        return (
            <ManageCollectionsPreview
                actionData={previewData.actionData}
                currentValue={previewData.currentValue}
                status={tagOrCollectionStatus}
                resultData={previewData.resultData as any}
                errorMessage={previewData.errorMessage}
            />
        );
    }

    if (toolName === 'create_highlight_annotations' || previewData.actionType === 'create_highlight_annotations') {
        return (
            <CreateAnnotationsPreview
                kind="highlight"
                actionData={previewData.actionData}
                currentValue={previewData.currentValue}
                resultData={previewData.resultData as any}
                status={status}
                isStreaming={isStreaming}
            />
        );
    }

    if (toolName === 'create_note_annotations' || previewData.actionType === 'create_note_annotations') {
        return (
            <CreateAnnotationsPreview
                kind="note"
                actionData={previewData.actionData}
                currentValue={previewData.currentValue}
                resultData={previewData.resultData as any}
                status={status}
                isStreaming={isStreaming}
            />
        );
    }

    if (
        toolName === 'edit_annotations' ||
        toolName === 'delete_annotations' ||
        previewData.actionType === 'edit_annotations'
    ) {
        const isDelete =
            toolName === 'delete_annotations' ||
            previewData.actionData.operation === 'delete';
        const AnnotationPreview = isDelete
            ? DeleteAnnotationsPreview
            : EditAnnotationsPreview;
        return (
            <AnnotationPreview
                actionData={previewData.actionData}
                currentValue={previewData.currentValue}
                resultData={previewData.resultData as any}
                status={status}
            />
        );
    }

    // Older servers asked per tool. A stored proposal is neither a current quote nor a receipt.
    const extraction = toolName === 'confirm_extraction' || previewData.actionType === 'confirm_extraction';
    if (extraction || toolName === 'confirm_external_search' || previewData.actionType === 'confirm_external_search') {
        const { attachment_count: count, label, total_credits: total, extra_credits: extra } = previewData.actionData;
        const operation = extraction
            ? (count > 0 ? `extraction from ${count} file${count === 1 ? '' : 's'}` : 'extraction')
            : 'literature search';
        const declined = status === 'rejected' || status === 'undone';
        const decision = status === 'applied' ? 'Approved' : declined ? 'Declined' : 'Requested';
        const hasTotal = Number.isFinite(total) && total > 0;
        const quoted = hasTotal ? total : extra;
        return (
            <div className={`confirm-extraction-preview overflow-hidden ${declined ? 'opacity-60' : ''}`}>
                <div className="px-3 py-3 text-sm font-color-secondary">
                    {decision} {operation}{label ? ` — ${label}` : ''}.
                    {status === 'awaiting' && Number.isFinite(quoted) && quoted > 0 && (
                        <> Earlier pricing applies. Up to <strong>{quoted} credit{quoted === 1 ? '' : 's'}</strong> {hasTotal ? 'in total' : 'extra'}.</>
                    )}
                </div>
            </div>
        );
    }

    if (toolName === 'create_items' || toolName === 'create_item' || previewData.actionType === 'create_item' || isImportActionType(previewData.actionType)) {
        if (actions && actions.length > 0 && isImportActionType(actions[0].action_type)) {
            return <ImportItemsPreview actions={actions} status={status} isCallOpen={isCallOpen} fullTextByKey={fullTextByKey} recoveryByKey={recoveryByKey} />;
        }
        // If no actions array provided, return fallback
        if (!actions || actions.length === 0) {
            return (
                <div className="text-sm font-color-secondary px-3 py-2">
                    No item data available
                </div>
            );
        }

        return (
            <CreateItemsPreview
                actions={actions}
                status={status}
            />
        );
    }

    if (editNotePreviewKind === 'batch') {
        const edits: any[] = Array.isArray(previewData.actionData.edits) ? previewData.actionData.edits : [];
        const applied: any[] = Array.isArray(previewData.resultData?.applied) ? previewData.resultData!.applied : [];
        const occurrencesByIndex = new Map<number, number>(
            applied
                .filter((entry) => typeof entry?.index === 'number')
                .map((entry) => [entry.index, entry.occurrences_replaced]),
        );

        // Resolve the portable library_ref to a local id, same as the edit_note
        // branch below — passed to every stacked EditNotePreview so each can
        // fetch note context (page labels, surrounding text) when needed.
        const resolvedNoteLibraryId = resolveLibraryRef({
            library_ref: previewData.actionData.library_ref,
            library_id: previewData.actionData.library_id,
        });
        const noteLibraryId = resolvedNoteLibraryId ?? undefined;

        return (
            <div className="display-flex flex-col gap-3">
                {edits.map((edit, position) => {
                    const editIndex = typeof edit?.index === 'number' ? edit.index : position;
                    const op = (edit?.operation ?? 'str_replace') as import('@beaver/agent-core/types/agentActions/editNote').EditNoteOperation;
                    const isRewrite = op === 'rewrite';
                    const oldString = isRewrite ? '' : (edit?.old_string || '');
                    const newString = edit?.new_string || '';
                    const oldContent = isRewrite
                        ? getBatchRewriteOldContent(previewData, editIndex)
                        : undefined;

                    return (
                        <div key={`edit-${editIndex}`} className="display-flex flex-col gap-1">
                            {/* Row labels only separate STACKED diffs (full edits[]
                                render). Group rows slice to one edit each and are
                                already delimited by row borders — no label there.
                                A rewrite needs no label here: it is always the only
                                edit in its batch, and EditNotePreview heads it with
                                its own scope line. */}
                            {edits.length > 1 && !isRewrite && (
                                <div className="text-sm font-color-secondary px-3 py-1">
                                    {`Edit ${position + 1}`}
                                </div>
                            )}
                            <EditNotePreview
                                oldString={oldString}
                                newString={newString}
                                operation={op}
                                oldContent={oldContent}
                                occurrencesReplaced={occurrencesByIndex.get(editIndex)}
                                status={status}
                                libraryId={noteLibraryId}
                                zoteroKey={previewData.actionData.zotero_key}
                            />
                        </div>
                    );
                })}
            </div>
        );
    }

    if (editNotePreviewKind === 'legacy') {
        const op = (previewData.actionData.operation ?? 'str_replace') as import('@beaver/agent-core/types/agentActions/editNote').EditNoteOperation;
        const isRewrite = op === 'rewrite';
        const oldString = isRewrite ? '' : (previewData.actionData.old_string || '');
        const newString = previewData.actionData.new_string || '';
        const occurrencesReplaced = previewData.resultData?.occurrences_replaced;
        const warnings = previewData.resultData?.warnings;
        // For rewrite, get old content from validation's current_value
        // or from undo_full_html in result_data (post-apply)
        const oldContent = isRewrite
            ? (previewData.currentValue?.old_content ?? previewData.resultData?.undo_full_html)
            : undefined;

        // Resolve the portable library_ref to a local id before handing it to
        // EditNotePreview, which fetches note HTML + page labels. Pass
        // undefined when unresolvable so the preview's own guard treats it as
        // unavailable.
        const resolvedNoteLibraryId = resolveLibraryRef({
            library_ref: previewData.actionData.library_ref,
            library_id: previewData.actionData.library_id,
        });
        const noteLibraryId = resolvedNoteLibraryId ?? undefined;

        return (
            <EditNotePreview
                oldString={oldString}
                newString={newString}
                operation={op}
                oldContent={oldContent}
                occurrencesReplaced={occurrencesReplaced}
                warnings={warnings}
                status={status}
                libraryId={noteLibraryId}
                zoteroKey={previewData.actionData.zotero_key}
            />
        );
    }

    if (toolName === 'create_note' || previewData.actionType === 'create_note') {
        const noteContent = previewData.actionData.content || '';

        return (
            <CreateNotePreview
                content={noteContent}
                figures={previewData.actionData.figures}
                resultData={previewData.resultData}
                status={status}
                isStreaming={isStreaming}
                compact={compact}
            />
        );
    }

    // Fallback for unsupported action types
    return (
        <div className="text-sm font-color-secondary">
            <div className="font-medium mb-1">Action: {previewData.actionType}</div>
            <pre className="text-xs overflow-auto max-h-32 p-2 rounded">
                {JSON.stringify(previewData.actionData, null, 2)}
            </pre>
        </div>
    );
};
