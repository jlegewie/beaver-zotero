import { isTable } from './documents';
import { tableHint, tableRow } from './attachments';
import { CollectionResolutionError } from '../../collections/collectionIdentity';
import { captureInstanceOperation } from '../operation';
import type { WSDataError, WSAgentActionExecuteRequest, WSAgentActionExecuteResponse, WSAgentActionValidateRequest, WSReadNoteRequest, WSReadNoteResponse } from '@beaver/agent-core/protocol/agentProtocol';
import { handleAgentActionExecuteRequest, handleReadNoteRequest, validateCreateNoteAction } from '../../agentDataProvider';
import { modelObjectId, modelObjectIdFromReference } from '../../../utils/libraryIdentity';
import { generateRequestId, mcpError } from './utils';

/**
 * Handler for the MCP `read_note` tool.
 *
 * Exported so dev-only endpoints can exercise the same MCP adapter used by
 * external clients.
 */
export async function handleReadNote(args: any): Promise<any> {
    args = args ?? {};
    if (!args.note_id || typeof args.note_id !== 'string') {
        return mcpError('note_id is required and must be a string.');
    }

    const wsRequest: WSReadNoteRequest = {
        event: 'read_note_request',
        request_id: generateRequestId(),
        note_id: args.note_id,
        offset: args.offset,
        limit: args.limit,
    };

    const response: WSReadNoteResponse = await handleReadNoteRequest(wsRequest);

    if (!response.success) {
        if (response.error?.includes('not a note') && await isTable(args.note_id).catch(() => false)) return mcpError(tableHint(args.note_id));
        return mcpError(response.error?.replace('the read_pages tool', 'the read_attachment tool') ?? 'Failed to read note');
    }

    return {
        ...(response.parent_item_id && await isTable(response.parent_item_id) && { parent: tableRow(response.parent_item_id, response.parent_title) }),
        note_id: response.note_id,
        title: response.title ?? null,
        parent_item_id: response.parent_item_id ?? null,
        parent_title: response.parent_title ?? null,
        total_lines: response.total_lines ?? null,
        lines_returned: response.lines_returned ?? null,
        has_more: response.has_more ?? false,
        next_offset: response.next_offset ?? null,
        content: response.content ?? '',
        cited_items: (response.cited_items ?? []).map((item) => ({
            item_id: modelObjectIdFromReference(item),
            item_type: item.item_type,
            ...(item.item_type === 'table' && { is_table: true }),
            title: item.title ?? null,
        })),
    };
}

/**
 * Handler for the MCP `create_note` tool.
 *
 * The host MCP client owns approval UX, so this adapter validates and then
 * executes directly instead of entering Beaver's deferred-action queue.
 */
export async function handleCreateNote(args: any): Promise<any> {
    const operation = captureInstanceOperation();
    args = args ?? {};
    const title = typeof args.title === 'string' ? args.title.trim() : '';
    const content = typeof args.content === 'string' ? args.content : '';

    if (!title) {
        return mcpError('title is required and cannot be empty.');
    }
    if (!content.trim()) {
        return mcpError('content is required and cannot be empty.');
    }

    const effectiveCollection = args.parent_id ? undefined : args.collection;
    const actionData = {
        title,
        content,
        parent_item_id: args.parent_id,
        library: args.library,
        collection: effectiveCollection,
    };

    const validateRequest: WSAgentActionValidateRequest = {
        event: 'agent_action_validate',
        request_id: generateRequestId(),
        action_type: 'create_note',
        action_data: actionData,
    };

    // Validation checks citations against the same operation (grants and
    // reference mappings) that execution uses.
    let validation;
    try {
        validation = await validateCreateNoteAction({ ...validateRequest, operation });
    } catch (error) {
        if (error instanceof CollectionResolutionError) return mcpError(error);
        throw error;
    }
    if (!validation.valid) {
        return mcpError(validation.error ?? 'Create note validation failed');
    }

    const mergedActionData = {
        ...actionData,
        ...(validation.normalized_action_data ?? {}),
    };

    const executeRequest: WSAgentActionExecuteRequest = {
        event: 'agent_action_execute',
        request_id: generateRequestId(),
        action_type: 'create_note',
        action_data: mergedActionData,
    };

    const response: WSAgentActionExecuteResponse = await handleAgentActionExecuteRequest({
        ...executeRequest, timeout_seconds: 120, operation,
    });

    if (!response.success) {
        return mcpError(response.error ?? 'Failed to create note');
    }

    const result = response.result_data ?? {};
    const libraryId = result.library_id;
    const noteKey = result.zotero_key;
    const citedItemsData = result.cited_items_data ?? {};

    return {
        note_id: libraryId != null && noteKey ? modelObjectId(libraryId, noteKey) : null,
        parent_item_id: libraryId != null && result.parent_key ? modelObjectId(libraryId, result.parent_key) : null,
        related_item_id: libraryId != null && result.related_item_key ? modelObjectId(libraryId, result.related_item_key) : null,
        collection_key: result.collection_key ?? null,
        note_content: result.note_content ?? null,
        warning: result.warning ?? null,
        citation_issues: {
            invalid_keys: citedItemsData.invalid_keys ?? [],
            // Raw post-save lookup also sees citation examples inside code.
            // Exclusion records include the library name and resolved reference.
            errors: (citedItemsData.errors ?? []).filter((issue: WSDataError) => issue.error_code !== 'library_excluded'),
        },
    };
}
