import { extract, isTable } from './documents';
import { tableHint } from './attachments';
import { sentenceResolver } from './passages';
import { captureInstanceOperation } from '../operation';
import type { WSFindAnnotationsRequest } from '@beaver/agent-core/protocol/agentProtocol';
import {
    handleAgentActionExecuteRequest,
    handleFindAnnotationsRequest,
    handleListLibrariesRequest,
    validateCreateHighlightAnnotationsAction,
    validateCreateNoteAnnotationsAction,
} from '../../agentDataProvider';
import { modelObjectIdFromReference, resolveObjectId, UNRESOLVED_LIBRARY_ID } from '../../../utils/libraryIdentity';
import { getZoteroSelectURI } from '../../../utils/zoteroUtils';
import { generateRequestId, mcpError } from './utils';

/** PDF query rows name the physical page. Only verified print is a model-facing label. */
export function mcpAnnotation<T extends { page?: number | null; page_label?: string | null; printed_page_label?: string }>(row: T) {
    const { printed_page_label, page_label, ...rest } = row;
    const label = printed_page_label?.trim();
    return { ...rest, ...(label && label !== '-' && { page_label: label }) };
}

export async function handleListLibraries(): Promise<any> {
    try {
        const response = await handleListLibrariesRequest({ event: 'list_libraries_request', request_id: generateRequestId() });
        if (response.error) return mcpError(response.error);
        return { libraries: response.libraries, total_count: response.total_count };
    } catch (error) { return mcpError(error); }
}

export async function handleFindAnnotations(args: any = {}): Promise<any> {
    try {
        if (args.attachment_id && await isTable(args.attachment_id)) return mcpError(tableHint(args.attachment_id));
        const { library, ...filters } = args;
        const request: WSFindAnnotationsRequest = {
            ...filters, event: 'find_annotations_request', request_id: generateRequestId(), library_id: library,
            recursive: args.recursive ?? true, sort_by: args.sort_by ?? 'date_modified', sort_order: args.sort_order ?? 'desc',
            limit: args.limit ?? 25, offset: args.offset ?? 0,
        };
        const response = await handleFindAnnotationsRequest(request);
        if (response.error) return mcpError(response.error);
        const next = request.offset + response.annotations.length;
        const hasMore = response.annotations.length > 0 && next < response.total_count;
        return {
            annotations: response.annotations.map(annotation => {
                const ref = resolveObjectId(annotation.annotation_id);
                return { ...mcpAnnotation(annotation), zotero_uri: ref && ref.library_id !== UNRESOLVED_LIBRARY_ID ? getZoteroSelectURI(ref.library_id, ref.zotero_key) : null };
            }),
            total_count: response.total_count, has_more: hasMore, next_offset: hasMore ? next : null,
            ...(response.note ? { note: response.note } : {}),
        };
    } catch (error) { return mcpError(error); }
}

async function createAnnotations(args: any, highlight: boolean): Promise<any> {
    let saved = 0;
    const operation = captureInstanceOperation();
    operation.onAnnotationProgress = count => { saved = count; };
    try {
        const ref = resolveObjectId(args.attachment_id);
        if (!ref) throw new Error('Invalid attachment_id. Use an ID returned by search or get_item_details.');
        if (ref.library_id === UNRESOLVED_LIBRARY_ID) throw new Error('The attachment library is not available on this computer.');
        for (const [index, item] of args.items.entries()) {
            for (const location of item.page_locations ?? []) {
                for (const box of location.boxes) {
                    if (box.r <= box.l || (box.coord_origin === 't' ? box.b <= box.t : box.t <= box.b)) {
                        throw new Error(`items[${index}] contains an empty or inverted bounding box.`);
                    }
                }
            }
        }
        const actionType = highlight ? 'create_highlight_annotations' : 'create_note_annotations';
        if (await isTable(args.attachment_id)) return mcpError(tableHint(args.attachment_id));
        const failed: { index: number; error: string }[] = [];
        let resolve;
        if (args.items.some((item: any) => item.loc)) {
            const read = await extract(args.attachment_id, true, 'annotate');
            if (read.ref.library_id !== ref.library_id || read.ref.zotero_key !== ref.zotero_key) {
                return mcpError('Use the exact attachment_id from read_attachment.');
            }
            resolve = sentenceResolver(read.result, !read.verified);
        }
        const items = [];
        for (const [index, item] of args.items.entries()) {
            try {
                if (item.loc && (item.reading_order_offset != null || item.page_locations || item.note_position || item.section_href || item.section_ordinal || item.anchor_id)) {
                    throw new Error('Use loc alone without another location.');
                }
                const resolved = item.loc ? resolve!(item, highlight)
                    : { ...item, loc_raw: '', loc: { kind: 'unknown', value: '', raw: '' } };
                if (highlight && !resolved.text) throw new Error('Supply loc or exact text for a highlight.');
                items.push({ ...resolved, index, client_item_id: String(index), title: '', color: item.color ?? 'yellow' });
            } catch (error) {
                failed.push({ index, error: mcpError(error).content[0].text });
            }
        }
        if (!items.length) return { failed, total_created: 0, total_failed: failed.length };
        const data = {
            requested_ref: ref, resolved_ref: ref, tags: args.tags, items,
            ...(highlight && args.style === 'underline' ? { style: 'underline' } : {}),
        };
        const validate = highlight ? validateCreateHighlightAnnotationsAction : validateCreateNoteAnnotationsAction;
        const validation = await validate({ event: 'agent_action_validate', request_id: generateRequestId(), action_type: actionType, action_data: data });
        if (!validation.valid) return mcpError(validation.error ?? 'Annotation validation failed.');
        const kind = validation.current_value?.content_kind;
        for (const item of items) {
            const index = item.index;
            if (kind === 'pdf' && !(highlight ? item.page_locations : item.note_position)) {
                throw new Error(`items[${index}] requires ${highlight ? 'page_locations' : 'note_position'} for a PDF. Read with include_annotation_locations=true first.`);
            }
            if (kind === 'epub' && !item.section_href && !item.section_ordinal) {
                throw new Error(`items[${index}] requires section_href or section_ordinal for an EPUB.`);
            }
            if (kind === 'snapshot' && !item.text && !item.anchor_id) {
                throw new Error(`items[${index}] requires text or anchor_id for a snapshot.`);
            }
        }
        const response = await handleAgentActionExecuteRequest({
            event: 'agent_action_execute', request_id: generateRequestId(), action_type: actionType, timeout_seconds: 120,
            action_data: { ...data, ...validation.normalized_action_data }, operation,
        });
        if (!response.success) throw new Error(response.error ?? 'Annotation creation failed.');
        const result = response.result_data ?? {};
        return {
            attachment_id: modelObjectIdFromReference(ref),
            created: (result.created ?? []).map((annotation: any) => ({
                ...Object.fromEntries(Object.entries(annotation).filter(([key, value]) =>
                    (key !== 'loc_raw' || value !== '') && (key !== 'page_label' || kind !== 'pdf'))), annotation_id: modelObjectIdFromReference(annotation),
                zotero_uri: getZoteroSelectURI(annotation.library_id, annotation.zotero_key),
            })),
            failed: failed.concat((result.failed ?? []).map((failure: any) =>
                Object.fromEntries(Object.entries(failure).filter(([key, value]) => key !== 'loc_raw' || value !== '')))),
            total_created: result.total_created ?? 0,
            total_failed: failed.length + (result.total_failed ?? 0),
        };
    } catch (error) {
        if (!saved) return mcpError(error);
        return {
            total_created: saved, total_failed: args.items.length - saved,
            warning: 'Annotation batch interrupted. Check Zotero before retrying.',
        };
    }
}
export const handleCreateHighlightAnnotations = (args: any) => createAnnotations(args, true);
export const handleCreateNoteAnnotations = (args: any) => createAnnotations(args, false);
