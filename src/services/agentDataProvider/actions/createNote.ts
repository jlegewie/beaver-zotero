import { recheckCollectionMemberships, recheckExistingCollections } from '../../collections/collectionMutations';
import { collectionLibrariesMismatchError, resolveCollectionList } from '../../collections/collectionIdentity';
import { logger } from '@beaver/agent-core/platform/logger';
import {
    NoteResultItem,
    WSAgentActionExecuteResponse,
    WSAgentActionValidateResponse,
    WSDataError
} from '@beaver/agent-core/protocol/agentProtocol';
import { AttachmentDataWithStatus, ItemDataWithStatus } from '@beaver/agent-core/types/zotero';
import {
    libraryRefForLibraryID,
    resolveObjectId,
    resolveWriteTargetLibrary,
    UNRESOLVED_LIBRARY_ID,
    writeTargetLibraryError,
} from '../../../utils/libraryIdentity';
import { preloadNotePageLabels } from '../../../utils/noteCitationExpand';
import { getLatestNoteHtml } from '../../../utils/noteEditorIO';
import { getOrSimplify } from '../../../utils/noteHtmlSimplifier';
import { getBeaverNoteFooterHTML } from '../../../utils/noteProvenance';
import { escapeHtml } from '../../../utils/html';
import { TimingAccumulator } from '../../../utils/timing';
import { lookupZoteroReferences, LookupZoteroReferencesResult } from '../lookupZoteroReferences';
import { prepareNoteFigures } from '../../figures/noteFigures';
import type { ActionExecuteRequest, ActionValidateRequest, OperationContext } from '../operationContext';
import { checkAborted, TimeoutContext, TimeoutError } from '../timeout';
import { excludedLibraryMessage, getCollectionByIdOrName, getDeferredToolPreference, getLibraryByIdOrName } from '../utils';
import { ActionExecutionError, actionError, assertLibraryNotExcluded, toExecuteResponse } from './actionExecution';
import { extractCitationReferences } from './extractCitationReferences';
import { checkNoteMarkdownCitations, INVALID_NOTE_CITATION_CODE, renderNoteMarkdown, wrapNewNoteHtml } from './noteCitationRendering';
import { resolveCreateNoteParent } from './resolveCreateNoteParent';
import { rethrowWithDatabaseError, validateWithDatabaseErrors } from './zoteroDatabaseError';


/**
 * Data shape for create_note action_data.
 */
interface CreateNoteActionData {
    title: string;
    content: string;
    parent_item_id?: string | null;
    library_id?: number | null;
    library_ref?: string | null;
    library?: string | null;
    /** Legacy single collection (key or name). Backends only send this shape to
     * clients that do not declare create_note_tags_collections. */
    collection?: string | null;
    /** Collection keys or names (create_note_tags_collections feature). Preferred
     * over `collection` when present. */
    collections?: string[] | null;
    /** Tags to apply to the new note (create_note_tags_collections feature). */
    tags?: string[] | null;
}


/**
 * Citation resolution data included in result_data.
 * Mirrors the WSZoteroDataResponse shape plus invalid_keys.
 */
export interface CitedItemsData {
    items: ItemDataWithStatus[];
    attachments: AttachmentDataWithStatus[];
    notes?: NoteResultItem[];
    errors?: WSDataError[];
    /** Citation IDs with invalid Zotero key format (fabricated by the model) */
    invalid_keys?: string[];
}


/**
 * Typed shape of the result_data a create_note apply records.
 */
export interface CreateNoteResultData {
    library_id: number;
    zotero_key: string;
    library_ref?: string;
    parent_key?: string;
    collection_key?: string;
    /** All collection keys the note was added to (create_note_tags_collections). */
    collection_ids?: string[];
    collection_keys?: string[];
    /** Tags applied to the created note (create_note_tags_collections). */
    tags?: string[];
    note_content?: string;
    cited_items_data?: CitedItemsData;
    warning?: string;
    /** A sentence for the user for each figure whose image the note lacks. `warning` holds them too. */
    missing_figures?: string[];
    /** Non-fatal citation notes (locators saved without a page, file links unavailable). */
    warnings?: string[];
    related_item_key?: string;
}



/**
 * Validate a create_note action.
 * Resolves the target library, parent item, and collection.
 * Returns the user's preference for this tool.
 */
const validateCreateNoteAction = validateWithDatabaseErrors(validateCreateNote);

async function validateCreateNote(
    request: ActionValidateRequest
): Promise<WSAgentActionValidateResponse> {
    const start = Date.now();
    const ta = new TimingAccumulator();
    const buildTiming = (): Record<string, number> => ({
        total_ms: Date.now() - start,
        ...ta.getAll(),
    });

    const {
        title,
        content,
        parent_item_id: rawParentItemId,
        library_id: rawLibraryId,
        library_ref: libraryRef,
        library: libraryNameOrId,
        collection: collectionNameOrKey,
        collections: rawCollections,
        tags: rawTags,
    } = request.action_data as CreateNoteActionData;

    // Tags to apply to the new note (create_note_tags_collections feature).
    // Deduplicated so the normalized data and current_value report each tag once.
    const tagsInput: string[] = [...new Set(
        (rawTags ?? [])
            .map(t => (typeof t === 'string' ? t.trim() : ''))
            .filter(Boolean)
    )];

    // Validate required fields
    if (!title || !title.trim()) {
        return {
            type: 'agent_action_validate_response',
            request_id: request.request_id,
            valid: false,
            error: 'Note title cannot be empty',
            error_code: 'invalid_title',
            preference: 'always_ask',
            timing: buildTiming(),
        };
    }

    if (!content || !content.trim()) {
        return {
            type: 'agent_action_validate_response',
            request_id: request.request_id,
            valid: false,
            error: 'Note content cannot be empty',
            error_code: 'invalid_content',
            preference: 'always_ask',
            timing: buildTiming(),
        };
    }

    // pre_resolve_ms: any time spent before the first awaited resolution
    // begins. Today this is just sync arg destructuring; if the message
    // queue ever stalls before dispatch this captures it.
    ta.record('pre_resolve_ms', Date.now() - start);

    // Detect collection key passed as parent_id.
    let parentItemIdInput: string | null | undefined = rawParentItemId;
    // Prefer the plural shape (create_note_tags_collections feature); fall back
    // to the legacy singular field for older backends and stored actions.
    let collectionsInput: string[] = (rawCollections && rawCollections.length > 0)
        ? rawCollections.filter(c => typeof c === 'string' && c.trim())
        : (collectionNameOrKey ? [collectionNameOrKey] : []);
    let parentToCollectionWarning: string | null = null;
    let collectionDerivedLibraryId: number | null = null;

    if (parentItemIdInput) {
        // Accepts both the portable "<library_ref>-<zotero_key>" grammar and the
        // legacy numeric grammar; a bare key or name falls through unsplit.
        const parsedInput = resolveObjectId(parentItemIdInput);
        let candidateKey: string;
        let candidateLibraryId: number | null = null;
        if (parsedInput) {
            candidateLibraryId = parsedInput.library_id === UNRESOLVED_LIBRARY_ID
                ? null
                : parsedInput.library_id;
            candidateKey = parsedInput.zotero_key;
        } else {
            candidateKey = parentItemIdInput;
        }

        if (Zotero.Utilities.isValidObjectKey(candidateKey)) {
            await ta.track('parent_collection_swap_ms', async () => {
                let itemExists = false;
                if (candidateLibraryId !== null) {
                    try {
                        const item = await Zotero.Items.getByLibraryAndKeyAsync(candidateLibraryId, candidateKey);
                        itemExists = !!item;
                    } catch {
                        itemExists = false;
                    }
                }
                if (itemExists) return;

                const collectionMatch = getCollectionByIdOrName(
                    parentItemIdInput!,
                    candidateLibraryId ?? undefined,
                );
                if (!collectionMatch) return;

                // If the caller already supplied explicit collections, defer
                // to them
                if (collectionsInput.length > 0) {
                    logger(
                        `validateCreateNoteAction: parent_id "${parentItemIdInput}" looks like collection "${collectionMatch.collection.name}", but explicit collections were supplied; clearing parent_id and keeping the explicit collections`,
                        1,
                    );
                    parentToCollectionWarning =
                        `parent_id "${parentItemIdInput}" was a collection key, not an item ID, and was ignored. ` +
                        `The explicit 'collections' parameter was used instead. ` +
                        `Use the 'collections' parameter for collections.`;
                    parentItemIdInput = null;
                    return;
                }

                logger(
                    `validateCreateNoteAction: parent_id "${parentItemIdInput}" resolved as collection "${collectionMatch.collection.name}"; swapping to collection`,
                    1,
                );
                parentToCollectionWarning =
                    `parent_id "${parentItemIdInput}" was a collection key, not an item ID. ` +
                    `The note was added to collection "${collectionMatch.collection.name}" as a standalone note instead of as a child item. ` +
                    `Use the 'collections' parameter for collections.`;
                parentItemIdInput = null;
                collectionsInput = [collectionMatch.collection.key];
                collectionDerivedLibraryId = collectionMatch.libraryID;
            });
        }
    }

    // Resolve parent item if parent_item_id provided (format: "<library_id>-<zotero_key>").
    // The shared helper walks the item chain up to a regular item, or falls
    // back to standalone-with-related-item when the chain ends at a standalone.
    const parentResolution = await ta.track('parent_resolution_ms', () =>
        resolveCreateNoteParent(parentItemIdInput, libraryRef ?? undefined)
    );
    if (!parentResolution.ok) {
        return {
            type: 'agent_action_validate_response',
            request_id: request.request_id,
            valid: false,
            error: parentResolution.error,
            error_code: parentResolution.errorCode,
            preference: 'always_ask',
            timing: buildTiming(),
        };
    }
    const parentKey: string | null = parentResolution.parentKey;
    let resolvedLibraryId: number | null = parentResolution.resolvedLibraryId;
    const relatedItemKey: string | null = parentResolution.relatedItemKey;
    const parentFallbackWarning: string | null = parentResolution.warning;

    // Resolve target library from library parameter if not set from parent_item_id.
    // Sync, but groups all library-related lookups (getLibraryByIdOrName +
    // getAll fallback + Libraries.get + searchable check + editability) under
    // one bucket. Recorded before each early-return so failure paths attribute
    // their cost too.
    const tLib = Date.now();
    if (libraryRef) {
        const targetResolution = resolveWriteTargetLibrary({
            library_ref: libraryRef,
            library_id: rawLibraryId,
            library_name: null,
        });
        if (!targetResolution.ok) {
            ta.record('library_resolution_ms', Date.now() - tLib);
            return {
                type: 'agent_action_validate_response',
                request_id: request.request_id,
                valid: false,
                ...writeTargetLibraryError(targetResolution),
                preference: 'always_ask',
                timing: buildTiming(),
            };
        }
        if (resolvedLibraryId != null && resolvedLibraryId !== targetResolution.libraryID) {
            ta.record('library_resolution_ms', Date.now() - tLib);
            return {
                type: 'agent_action_validate_response',
                request_id: request.request_id,
                valid: false,
                error: `Parent reference "${rawParentItemId}" conflicts with requested library_ref "${libraryRef}". A child note must use its parent's library. Select the parent's library, or choose a parent from the intended library using item search.`,
                error_code: 'library_collection_mismatch',
                preference: 'always_ask',
                timing: buildTiming(),
            };
        }
        resolvedLibraryId = targetResolution.libraryID;
    }
    if (!libraryRef && rawLibraryId != null && rawLibraryId !== 0) {
        const targetResolution = resolveWriteTargetLibrary({
            library_id: rawLibraryId,
            library_name: null,
        });
        if (!targetResolution.ok) {
            ta.record('library_resolution_ms', Date.now() - tLib);
            return {
                type: 'agent_action_validate_response',
                request_id: request.request_id,
                valid: false,
                ...writeTargetLibraryError(targetResolution),
                preference: 'always_ask',
                timing: buildTiming(),
            };
        }
        if (resolvedLibraryId != null && resolvedLibraryId !== targetResolution.libraryID) {
            ta.record('library_resolution_ms', Date.now() - tLib);
            return {
                type: 'agent_action_validate_response',
                request_id: request.request_id,
                valid: false,
                error: `Parent reference "${rawParentItemId}" conflicts with requested library_id "${rawLibraryId}". A child note must use its parent's library. Select the parent's library, or choose a parent from the intended library using item search.`,
                error_code: 'library_collection_mismatch',
                preference: 'always_ask',
                timing: buildTiming(),
            };
        }
        resolvedLibraryId = targetResolution.libraryID;
    }
    if (resolvedLibraryId == null && libraryNameOrId) {
        const libraryResult = getLibraryByIdOrName(libraryNameOrId);
        if (libraryResult.wasExplicitlyRequested && !libraryResult.library) {
            ta.record('library_resolution_ms', Date.now() - tLib);
            // A portable token that doesn't resolve means this computer is not
            // a member of that library, not that no such library exists.
            const { portableRef } = libraryResult;
            return {
                type: 'agent_action_validate_response',
                request_id: request.request_id,
                valid: false,
                // Do not list library names: getAll() includes libraries the
                // user excluded from Beaver, so echoing them would leak
                // excluded (private) libraries to the model.
                error: portableRef
                    ? `The library "${portableRef}" is not available on this computer.`
                    : `Library not found: "${libraryNameOrId}". Omit the library parameter to use the default library.`,
                error_code: portableRef ? 'library_unavailable' : 'library_not_found',
                preference: 'always_ask',
                timing: buildTiming(),
            };
        }
        if (libraryResult.library) {
            resolvedLibraryId = libraryResult.library.libraryID;
        }
    }

    // If parent_id was a collection key, the note must end up in that
    // collection's library
    if (collectionDerivedLibraryId != null && resolvedLibraryId != null && resolvedLibraryId !== collectionDerivedLibraryId) {
        ta.record('library_resolution_ms', Date.now() - tLib);
        return {
            type: 'agent_action_validate_response',
            request_id: request.request_id,
            valid: false,
            error:
                `parent_id "${rawParentItemId}" identifies a collection that conflicts with the requested library. ` +
                `Pass it in 'collections' instead of 'parent_item_id' and select its intended library, ` +
                `or call list_collections in the requested library and choose a returned ID.`,
            error_code: 'library_collection_mismatch',
            preference: 'always_ask',
            timing: buildTiming(),
        };
    }
    if (resolvedLibraryId == null && collectionDerivedLibraryId != null) {
        resolvedLibraryId = collectionDerivedLibraryId;
    }

    // Explicit libraries and parent-derived libraries constrain memberships. Without
    // either, resolve across the allowed scope before choosing a default library.
    const resolvedCollectionKeys: string[] = [];
    if (collectionsInput.length > 0 && !parentKey) {
        const tColl = Date.now();
        const resolution = resolveCollectionList(collectionsInput, {
            libraryID: resolvedLibraryId ?? undefined,
        });
        if (resolution.failures.length) throw resolution.failures[0].error;
        const libraryIds = new Set(resolution.collections.map(entry => entry.libraryID));
        if (libraryIds.size !== 1) {
            throw collectionLibrariesMismatchError(resolution.collections, 'note');
        }
        resolvedLibraryId = resolution.collections[0].libraryID;
        resolvedCollectionKeys.push(...resolution.collections.map(entry => entry.key));
        ta.record('collection_resolution_ms', Date.now() - tColl);
    } else if (collectionsInput.length > 0 && parentKey) {
        // Child notes inherit membership from their parent and cannot be filed directly.
        logger('validateCreateNoteAction: Ignoring collection assignments for a child note', 1);
    }

    // Default to user's library
    if (resolvedLibraryId == null) {
        resolvedLibraryId = Zotero.Libraries.userLibraryID;
    }

    // Validate library exists
    const library = Zotero.Libraries.get(resolvedLibraryId);
    if (!library) {
        ta.record('library_resolution_ms', Date.now() - tLib);
        return {
            type: 'agent_action_validate_response',
            request_id: request.request_id,
            valid: false,
            error: `Library not found: ${resolvedLibraryId}`,
            error_code: 'library_not_found',
            preference: 'always_ask',
            timing: buildTiming(),
        };
    }

    // Validate library is searchable (synced with Beaver)
    const searchableLibraryIds = (Zotero.Beaver.libraryScopeInitialized ? (Zotero.Beaver.searchableLibraryIds ?? []) : []);
    if (!searchableLibraryIds.includes(resolvedLibraryId)) {
        ta.record('library_resolution_ms', Date.now() - tLib);
        return {
            type: 'agent_action_validate_response',
            request_id: request.request_id,
            valid: false,
            error: excludedLibraryMessage(resolvedLibraryId),
            error_code: 'library_not_searchable',
            preference: 'always_ask',
            timing: buildTiming(),
        };
    }

    // Validate library is editable
    if (!library.editable) {
        ta.record('library_resolution_ms', Date.now() - tLib);
        return {
            type: 'agent_action_validate_response',
            request_id: request.request_id,
            valid: false,
            error: `Library '${library.name}' is read-only and cannot be modified`,
            error_code: 'library_not_editable',
            preference: 'always_ask',
            timing: buildTiming(),
        };
    }
    ta.record('library_resolution_ms', Date.now() - tLib);

    let resolvedCollectionKey: string | null = resolvedCollectionKeys[0] ?? null;

    // Standalone fallback: if parent resolution dropped to a standalone related
    // item and no collection was explicitly provided, inherit the related item's
    // first collection so the note stays near it in the library tree.
    if (relatedItemKey && resolvedCollectionKeys.length === 0 && collectionsInput.length === 0) {
        await ta.track('collection_inherit_ms', async () => {
            const sourceItem = await Zotero.Items.getByLibraryAndKeyAsync(resolvedLibraryId!, relatedItemKey);
            if (sourceItem) {
                // getByLibraryAndKeyAsync only guarantees primaryData; getCollections()
                // requires the 'collections' data type, so load it explicitly.
                try {
                    await Zotero.Items.loadDataTypes([sourceItem], ['collections']);
                    const collectionIds = sourceItem.getCollections();
                    if (collectionIds && collectionIds.length > 0) {
                        const firstCollection = Zotero.Collections.get(collectionIds[0]);
                        if (firstCollection) {
                            resolvedCollectionKey = firstCollection.key;
                            resolvedCollectionKeys.push(firstCollection.key);
                        }
                    }
                } catch (collErr: any) {
                    logger(`validateCreateNoteAction: Failed to inherit collection from related item: ${collErr.message}`, 1);
                }
            }
        });
    }

    // Every citation must be storable: the write expands each one and fails
    // on the first it cannot store, so report that before approval.
    const citationCheck = await ta.track('citation_check_ms', () =>
        checkNoteMarkdownCitations(content, request.operation));
    if (citationCheck.error) {
        return {
            type: 'agent_action_validate_response',
            request_id: request.request_id,
            valid: false,
            error: citationCheck.error,
            error_code: INVALID_NOTE_CITATION_CODE,
            preference: 'always_ask',
            timing: buildTiming(),
        };
    }

    // Get user preference
    const preference = getDeferredToolPreference('create_note', undefined, request.operation);

    // Combine the parent→collection swap warning with any standalone-fallback
    // warning so the agent gets one coherent message about what we did.
    const combinedWarning =
        parentToCollectionWarning && parentFallbackWarning
            ? `${parentToCollectionWarning} ${parentFallbackWarning}`
            : parentToCollectionWarning || parentFallbackWarning;

    // Build normalized action data with resolved values
    const normalizedActionData: Record<string, any> = {
        title: title.trim(),
        content,
        library_id: resolvedLibraryId,
        library_ref: libraryRefForLibraryID(resolvedLibraryId) ?? undefined,
        parent_item_id: parentItemIdInput ?? null,
        collection: collectionsInput[0] ?? null,
        collections: collectionsInput,
        tags: tagsInput,
        parent_key: parentKey,
        collection_key: resolvedCollectionKey,
        collection_keys: resolvedCollectionKeys,
        collection_ids: recheckCollectionMemberships(resolvedCollectionKeys, resolvedLibraryId).map(entry => entry.collectionId),
        related_item_key: relatedItemKey,
        warning: combinedWarning,
    };

    return {
        type: 'agent_action_validate_response',
        request_id: request.request_id,
        valid: true,
        current_value: {
            library_id: resolvedLibraryId,
            library_ref: libraryRefForLibraryID(resolvedLibraryId) ?? undefined,
            library_name: library.name,
            parent_key: parentKey,
            collection_key: resolvedCollectionKey,
            collection_keys: resolvedCollectionKeys,
            tags: tagsInput,
        },
        normalized_action_data: normalizedActionData,
        ...(citationCheck.warnings.length > 0 ? { warnings: citationCheck.warnings } : {}),
        preference,
        timing: buildTiming(),
    };
}


/**
 * The data a create_note apply works from: the original arguments merged
 * with the target, parent and collections validation resolved.
 */
export interface CreateNoteApplyData {
    title: string;
    content: string;
    library_id?: number | null;
    library_ref?: string | null;
    /** Library name, for proposals stored before validation resolved an id. */
    library?: string | null;
    parent_key?: string | null;
    collection_key?: string | null;
    collection_ids?: string[] | null;
    collection_keys?: string[] | null;
    tags?: string[] | null;
    /** Set by validation when falling back to a standalone note related to this item. */
    related_item_key?: string | null;
    /** Surfaced to the agent after creation. */
    warning?: string | null;
    /** Views (`FigureView`) of the figures that `content` places (note_figures feature). */
    figures?: unknown[] | null;
}

export interface CreateNoteApplyOptions {
    /** The run the note is created for; linked from the note's Beaver footer. */
    runId?: string;
    /** Filled with per-phase durations for the execute response. */
    timing?: Record<string, number>;
    /** Read the saved note and its cited items back into the result (default true). */
    readBack?: boolean;
}

/**
 * Create the note of a create_note action and return its `result_data`: the
 * new note's identity, the collections and tags it got and, unless
 * `readBack` is false, its content as read_note shows it and the lookups of
 * the items it cites.
 *
 * Collections deleted since validation and tags Zotero refuses are skipped;
 * the note is still created.
 */
export async function applyCreateNote(
    actionData: CreateNoteApplyData,
    ctx: TimeoutContext,
    operationContext: OperationContext | undefined,
    options: CreateNoteApplyOptions = {},
): Promise<CreateNoteResultData> {
    const start = Date.now();
    const ta = new TimingAccumulator();
    try {
        return await createNote(actionData, ctx, operationContext, options.runId, options.readBack ?? true, ta);
    } finally {
        if (options.timing) Object.assign(options.timing, { total_ms: Date.now() - start, ...ta.getAll() });
    }
}

async function createNote(
    actionData: CreateNoteApplyData,
    ctx: TimeoutContext,
    operationContext: OperationContext | undefined,
    runId: string | undefined,
    readBack: boolean,
    ta: TimingAccumulator,
): Promise<CreateNoteResultData> {
    const {
        title,
        content,
        library_id: resolvedLibraryId,
        library_ref: libraryRef,
        parent_key: parentKey,
        collection_key: collectionKey,
        collection_keys: collectionKeys,
        tags,
        related_item_key: relatedItemKey,
        warning,
        figures,
    } = actionData;

    if (!title || !content) {
        throw actionError('missing_data', 'Title and content are required');
    }

    const targetResolution = resolveWriteTargetLibrary({
        library_ref: libraryRef,
        library_id: resolvedLibraryId,
        library_name: actionData.library ?? null,
    });
    if (!targetResolution.ok) {
        const { error, error_code } = writeTargetLibraryError(targetResolution);
        throw actionError(error_code, error);
    }
    const targetLibraryId = targetResolution.libraryID;

    // TOCTOU guard: never create in a library the user excluded from Beaver,
    // even if validation passed earlier or the action waited for approval.
    assertLibraryNotExcluded(targetLibraryId);

    try {
        const noteFigures = await ta.track('figures_ms', () =>
            prepareNoteFigures(content, figures, targetLibraryId, ctx, operationContext));
        // The title is plain text: escape it so `&` or `<` in it can't break the heading.
        const markdownContent = `<h1>${escapeHtml(title)}</h1>\n\n${noteFigures.markdown}`;
        const renderStart = Date.now();
        const rendered = await renderNoteMarkdown(markdownContent.trim(), operationContext);
        let htmlContent = noteFigures.withSources(rendered.html);
        ta.record('render_html_ms', Date.now() - renderStart);

        // Add Beaver footer with thread/run link
        const threadId = operationContext?.threadId ?? null;
        if (threadId) {
            htmlContent += getBeaverNoteFooterHTML(threadId, runId);
        }

        // Checkpoint: abort before creating the note
        checkAborted(ctx, 'create_note:before_save');

        // Create the Zotero note item
        const zoteroNote = new Zotero.Item('note');
        zoteroNote.libraryID = targetLibraryId;
        if (parentKey) {
            zoteroNote.parentKey = parentKey;
        }
        zoteroNote.setNote(wrapNewNoteHtml(noteFigures.withoutImages(htmlContent)));

        // Resolve the related item (standalone-fallback target) up front so we
        // can attach the forward relation before the initial save.
        let relatedItem: Zotero.Item | null = null;
        if (relatedItemKey) {
            try {
                const found = await Zotero.Items.getByLibraryAndKeyAsync(targetLibraryId, relatedItemKey);
                if (found) {
                    relatedItem = found;
                    zoteroNote.addRelatedItem(found);
                }
            } catch (relationError: any) {
                logger(`applyCreateNote: Failed to add relation to standalone parent: ${relationError.message}`, 1);
            }
        }

        // Stage the collection assignments on the in-memory item so saveTx persists them too.
        // Prefer the plural resolved keys (create_note_tags_collections); fall back to the
        // legacy singular key for actions validated by older code.
        // Child notes (with parentKey) cannot be in collections — Zotero's
        // fki_collectionItems_itemID_parentItemID trigger aborts saveTx if we try.
        // Validation should already have dropped the keys in that case; guard anyway.
        const collectionKeysToApply = [...actionData.collection_ids ?? ((collectionKeys && collectionKeys.length > 0)
            ? collectionKeys
            : (collectionKey ? [collectionKey] : []))];
        // A standalone fallback note joins its related item's first collection
        // when none was requested. Validation records that choice in
        // collection_keys, so this applies only to proposals stored before it did.
        if (relatedItem && collectionKeysToApply.length === 0 && !parentKey
            && !Object.prototype.hasOwnProperty.call(actionData, 'collection_keys')
            && !Object.prototype.hasOwnProperty.call(actionData, 'collection_ids')) {
            try {
                await Zotero.Items.loadDataTypes([relatedItem], ['collections']);
                const firstCollection = Zotero.Collections.get(relatedItem.getCollections()[0]);
                if (firstCollection) collectionKeysToApply.push(firstCollection.key);
            } catch (error: any) {
                logger(`applyCreateNote: Failed to inherit collection from standalone parent: ${error.message}`, 1);
            }
        }
        const appliedCollectionKeys: string[] = [];
        // Collections deleted since validation are skipped; the note is still created.
        const memberships = recheckExistingCollections(parentKey ? [] : collectionKeysToApply, targetLibraryId);
        if (collectionKeysToApply.length > 0 && !parentKey) {
            for (const entry of memberships) {
                zoteroNote.addToCollection(entry.collection.id);
                appliedCollectionKeys.push(entry.key);
            }
        } else if (collectionKeysToApply.length > 0 && parentKey) {
            logger(`applyCreateNote: Skipping addToCollection(${collectionKeysToApply.join(', ')}) because note has parent_key ${parentKey} (child notes cannot be in collections directly)`, 1);
        }

        // Stage tags (create_note_tags_collections). Tags are valid on child
        // notes too; addTag creates missing tags implicitly. Skip duplicates so
        // result_data reports each applied tag once.
        const appliedTags: string[] = [];
        for (const tag of tags ?? []) {
            const trimmed = typeof tag === 'string' ? tag.trim() : '';
            if (!trimmed || appliedTags.includes(trimmed)) continue;
            try {
                zoteroNote.addTag(trimmed);
                appliedTags.push(trimmed);
            } catch (tagError: any) {
                logger(`applyCreateNote: Failed to stage tag "${trimmed}": ${tagError.message}`, 1);
            }
        }

        checkAborted(ctx, 'create_note:commit');
        assertLibraryNotExcluded(targetLibraryId);
        await ta.track('save_tx_ms', () => zoteroNote.saveTx());

        logger(`applyCreateNote: Created note "${title}" with key ${zoteroNote.key} in library ${targetLibraryId}`, 1);

        const missingFigures = await ta.track('save_figures_ms', () =>
            noteFigures.save(zoteroNote, htmlContent, wrapNewNoteHtml));
        const resultWarning = [warning, ...missingFigures].filter(Boolean).join(' ');

        // A note created by the agent is a safe, narrow continuation target:
        // allow only edits to this exact note for the remainder of this run.
        if (runId && operationContext?.runId === runId) {
            operationContext.grantCreatedNote?.(zoteroNote.libraryID, zoteroNote.key);
        }

        // Mirror the relation on the related item so the "Related" pane shows
        // the link from either side. Requires the note's key, so runs post-save.
        if (relatedItem) {
            try {
                if (relatedItem.addRelatedItem(zoteroNote)) {
                    await relatedItem.saveTx({ skipDateModifiedUpdate: true });
                }
            } catch (reverseErr: any) {
                logger(`applyCreateNote: Failed to mirror relation on related item: ${reverseErr.message}`, 1);
            }
        }

        // Read back the saved note as simplified HTML (same format as read_note)
        let noteContent: string | undefined;
        if (readBack) {
            try {
                const noteId = `${zoteroNote.libraryID}-${zoteroNote.key}`;
                const rawHtml = getLatestNoteHtml(zoteroNote);
                if (rawHtml) {
                    const simplifyStart = Date.now();
                    const pageLabelsByItemId = await preloadNotePageLabels(rawHtml, zoteroNote.libraryID, { extractOnCacheMiss: true });
                    const { simplified } = getOrSimplify(noteId, rawHtml, zoteroNote.libraryID, pageLabelsByItemId);
                    ta.record('simplify_ms', Date.now() - simplifyStart);
                    noteContent = simplified;
                }
            } catch (simplifyError: any) {
                logger(`applyCreateNote: Failed to simplify note content (non-fatal): ${simplifyError.message}`, 1);
            }
        }

        // Resolve citation references for backend validation
        let citedItemsData: LookupZoteroReferencesResult | null = null;
        let invalidCitationKeys: string[] = [];
        if (readBack) {
            try {
                const { references: citationRefs, invalidKeys } = extractCitationReferences(content);
                invalidCitationKeys = invalidKeys;
                if (citationRefs.length > 0) {
                    logger(`applyCreateNote: Resolving ${citationRefs.length} citation reference(s)`, 1);
                    citedItemsData = await ta.track('lookup_references_ms', () =>
                        lookupZoteroReferences(citationRefs, {
                            include_attachments: true,
                            include_parents: true,
                            file_status_level: 'none',  // metadata only
                        })
                    );
                }
                if (invalidKeys.length > 0) {
                    logger(`applyCreateNote: Found ${invalidKeys.length} invalid citation key(s): ${invalidKeys.join(', ')}`, 1);
                }
            } catch (citationError: any) {
                logger(`applyCreateNote: Citation resolution failed (non-fatal): ${citationError.message}`, 1);
                // Citation resolution failure is non-fatal — note was created successfully
            }
        }

        // Build typed result_data
        const resultData: CreateNoteResultData = {
            library_id: zoteroNote.libraryID,
            zotero_key: zoteroNote.key,
            library_ref: libraryRefForLibraryID(zoteroNote.libraryID) ?? undefined,
            ...(zoteroNote.parentKey ? { parent_key: zoteroNote.parentKey } : {}),
            ...(appliedCollectionKeys.length > 0 ? { collection_key: appliedCollectionKeys[0] } : {}),
            ...(appliedCollectionKeys.length > 0 ? { collection_keys: appliedCollectionKeys, collection_ids: memberships.map(entry => entry.collectionId) } : {}),
            ...(appliedTags.length > 0 ? { tags: appliedTags } : {}),
            ...(noteContent ? { note_content: noteContent } : {}),
            ...(resultWarning ? { warning: resultWarning } : {}),
            ...(missingFigures.length > 0 ? { missing_figures: missingFigures } : {}),
            ...(rendered.warnings.length > 0 ? { warnings: rendered.warnings } : {}),
            ...(relatedItemKey ? { related_item_key: relatedItemKey } : {}),
        };

        if (citedItemsData || invalidCitationKeys.length > 0) {
            const cited: CitedItemsData = {
                items: citedItemsData?.items ?? [],
                attachments: citedItemsData?.attachments ?? [],
                ...(citedItemsData && citedItemsData.notes.length > 0 ? { notes: citedItemsData.notes } : {}),
                ...(citedItemsData && citedItemsData.errors.length > 0 ? { errors: citedItemsData.errors } : {}),
                ...(invalidCitationKeys.length > 0 ? { invalid_keys: invalidCitationKeys } : {}),
            };
            resultData.cited_items_data = cited;
        }

        return resultData;
    } catch (error: any) {
        if (error instanceof TimeoutError || error instanceof ActionExecutionError) throw error;
        const errorMsg = error?.message || String(error) || 'Failed to create note';
        logger(`applyCreateNote: Failed to create note: ${errorMsg}`, 1);
        throw actionError(error?.code ?? 'create_failed', errorMsg);
    }
}

/** Create a note for the backend during a run. */
async function executeCreateNoteAction(
    request: ActionExecuteRequest,
    ctx: TimeoutContext,
): Promise<WSAgentActionExecuteResponse> {
    const timing: Record<string, number> = {};
    // Backends that do not use the read-back send read_back: false.
    const readBack = (request.action_data as { read_back?: boolean | null } | undefined)?.read_back !== false;
    // Only the execute request can authoritatively associate this mutation
    // with a run. MCP/HTTP executions intentionally omit run_id.
    return toExecuteResponse(request.request_id, 'executeCreateNoteAction',
        () => applyCreateNote(request.action_data as CreateNoteApplyData, ctx, request.operation, { runId: request.run_id, timing, readBack })
            .catch(rethrowWithDatabaseError),
        () => timing);
}


export { executeCreateNoteAction, validateCreateNoteAction };
