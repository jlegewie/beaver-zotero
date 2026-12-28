import {
    MessageAttachment,
    QuoteAttachment,
    SourceAttachment,
    AnnotationAttachment,
    NoteAttachment,
    Annotation,
    AnnotationPosition,
    ItemMetadataAttachment,
    ExternalFileAttachment
} from '@beaver/agent-core/types/attachments/apiTypes';
import { createPrintedPageLookup, type PrintedPageLookup } from '../../../src/services/documentExtraction/cachedPrintedPageLabels';
import { getParentItemAsync } from '../../../src/utils/zoteroDataLoading';
import { annotationPageNumber, epubAnnotationPageLabel, pdfPageFromIndex } from '../../../src/runtime/readerActionLocation';
import type { ReaderSelection } from '../../../src/runtime/readerSelection';
import { getContentKind } from '../../../src/services/documentExtraction/attachmentResolution';
import type { ExternalFileRecord } from '../../../src/services/database';
import { ZoteroItemReference } from '@beaver/agent-core/types/zotero';
import { safeStub, serializeAttachmentStub, serializeItemStub } from '../../../src/utils/zoteroSerializers';
import { libraryRefForLibraryID } from '../../../src/utils/libraryIdentity';
import { isTableAttachment, loadTableItemFields } from '../../../src/services/artifacts/tableItemIdentity';

/** Validate the embedded table and current access before creating a submitted reference. */
export async function toValidatedMessageAttachment(item: Zotero.Item, labelsFor = createPrintedPageLookup()): Promise<MessageAttachment | null> {
    if (item.isAttachment() && item.attachmentContentType === 'text/html') await loadTableItemFields([item]);
    if (!isTableAttachment(item)) {
        if (item.isAnnotation?.()) {
            await Zotero.Items.loadDataTypes([item], ['annotation', 'annotationDeferred']);
            if (item.parentID && annotationPageNumber(item.annotationPosition) == null) {
                await getParentItemAsync(item);
            }
        }
        const attachment = toMessageAttachment(item);
        if (attachment?.type === 'annotation') {
            const page = pdfPageFromIndex(attachment.position?.page_index);
            if (page && attachment.parent_key) {
                const printed = (await labelsFor({
                    library_id: attachment.library_id, library_ref: attachment.library_ref, zotero_key: attachment.parent_key,
                }))?.[page - 1];
                if (printed) attachment.printed_page_label = printed;
            }
        }
        return attachment;
    }
    const libraryRef = libraryRefForLibraryID(item.libraryID);
    if (!libraryRef) throw new Error('Table library unavailable.');
    const key = `${libraryRef}-${item.key}`;
    const provider = Zotero.Beaver?.libraryOperations;
    if (!provider) throw new Error('Table provider unavailable.');
    const response = await provider.run('artifact_request', [{
        event: 'artifact_request', request_id: Zotero.Utilities.randomString(16), op: 'list', keys: [key],
    }]);
    const entry = response.items?.find(entry => entry.key === key);
    if (!response.ok || !entry || entry.unavailable) {
        const code = entry?.unavailable ? entry.error_code : response.error_code ?? 'provider_unavailable';
        throw new Error(`Table unavailable (${code}).`);
    }
    // Match the current local display after validation; renaming the Zotero
    // item does not rewrite the title embedded in its snapshot.
    const title = String(item.getField('title', false, true) || entry.title || 'Untitled table');
    return { type: 'table', reference: { kind: 'table', key, title: title.slice(0, 300) } };
}


export function toAnnotation(item: Zotero.Item): Annotation | null {
    if(!item.isAnnotation()) return null;
    // parse position
    const position_parsed = JSON.parse(item.annotationPosition);
    const position: AnnotationPosition = {
        page_index: position_parsed.pageIndex,
        rects: position_parsed.rects,
    }
    const marker = position.page_index == null
        ? safeStub(() => epubAnnotationPageLabel(item.parentItem || null, item.annotationPageLabel))
        : undefined;
    return {
        library_id: item.libraryID,
        zotero_key: item.key,
        library_ref: libraryRefForLibraryID(item.libraryID) ?? undefined,
        parent_key: item.parentKey,
        annotation_type: item.annotationType,
        ...(item.annotationText && { text: item.annotationText }),
        ...(item.annotationComment && { comment: item.annotationComment }),
        color: item.annotationColor,
        ...(marker && { page_label: marker, printed_page_label: marker }),
        position: position,
        date_modified: Zotero.Date.sqlToISO8601(item.dateModified), // Convert UTC SQL datetime format to ISO string
    } as Annotation;
}


export function toMessageAttachment(item: Zotero.Item): MessageAttachment | null {
    // Stored tables require the asynchronous provider validation above.
    if (isTableAttachment(item)) return null;
    // Convert to MessageAttachment (backend models)
    const zoteroItemReference = {
        library_id: item.libraryID,
        zotero_key: item.key,
        library_ref: libraryRefForLibraryID(item.libraryID) ?? undefined,
    } as ZoteroItemReference;
    
    if(item.isRegularItem()) {
        return {
            type: "item",
            item: safeStub(() => serializeItemStub(item)),
            ...zoteroItemReference
        } as ItemMetadataAttachment;

    } else if (item.isAttachment()) {
        return {
            type: "source",
            attachment: safeStub(() => serializeAttachmentStub(item)),
            parent_item: safeStub(() => item.parentItem ? serializeItemStub(item.parentItem) : undefined),
            ...zoteroItemReference
        } as SourceAttachment;

    } else if (item.isAnnotation()) {
        return {
            type: "annotation",
            ...zoteroItemReference,
            ...toAnnotation(item)
        } as AnnotationAttachment;

    } else if (item.isNote()) {
        return {
            type: "note",
            ...zoteroItemReference,
            parent_key: item.parentKey || undefined,
            title: item.getNoteTitle() || undefined,
            date_modified: Zotero.Date.sqlToISO8601(item.dateModified),
        } as NoteAttachment;

    } else {
        return null;
    }
}

/**
 * Wire attachment for a file the user attached from disk. Metadata only — the
 * content stays local and is served on demand through the read/view paths.
 */
export function externalFileRecordToAttachment(record: ExternalFileRecord): ExternalFileAttachment {
    return {
        type: 'external_file',
        ext_key: record.extKey,
        filename: record.filename,
        content_kind: record.contentKind,
        mime_type: record.mimeType,
        file_size: record.fileSize,
        ...(record.pageCount ? { page_count: record.pageCount } : {}),
        date_added: new Date(record.createdAt).toISOString(),
    };
}

/**
 * A legacy message attachment with its missing display stubs filled from a
 * loaded item: a copy, or `att` itself when it lacks none.
 */
export function enrichMessageAttachmentStub(att: MessageAttachment, item: Zotero.Item): MessageAttachment {
    if (att.type === "item") {
        if (att.item) return att;
        return { ...att, item: safeStub(() => serializeItemStub(item)) };
    }
    if (att.type === "source") {
        if (att.attachment && att.parent_item) return att;
        return {
            ...att,
            attachment: att.attachment ?? safeStub(() => serializeAttachmentStub(item)),
            parent_item: att.parent_item
                ?? safeStub(() => item.parentItem ? serializeItemStub(item.parentItem) : undefined),
        };
    }
    return att;
}

/** Capture plain display and navigation data without retaining a reader or a live Zotero item. */
export function toQuoteAttachment(
    item: Zotero.Item,
    selection: ReaderSelection,
    origin: QuoteAttachment['origin'],
    kind = getContentKind(item),
): QuoteAttachment | null {
    const library_ref = libraryRefForLibraryID(item.libraryID);
    if (!library_ref || !selection.text.trim() || !item.isAttachment() || isTableAttachment(item)
        || (kind !== 'pdf' && kind !== 'epub' && kind !== 'snapshot')) return null;
    return {
        type: 'quote', quote_id: crypto.randomUUID(), origin, content_kind: kind,
        source: { library_id: item.libraryID, library_ref, zotero_key: item.key },
        text: selection.text,
        ...(kind === 'pdf' && selection.page && { page: selection.page }),
        ...(kind !== 'pdf' && selection.page_label && { page_label: selection.page_label }),
        ...(selection.position && (kind === 'pdf') === ('pageIndex' in selection.position) && { position: selection.position }),
        attachment: safeStub(() => serializeAttachmentStub(item, kind)),
        parent_item: safeStub(() => item.parentItem ? serializeItemStub(item.parentItem) : undefined),
    };
}

/** Resolve the first PDF page against this request's source, even for a restored draft. */
export async function withPrintedQuoteLabel(quote: QuoteAttachment, labelsFor: PrintedPageLookup): Promise<QuoteAttachment> {
    if (quote.content_kind !== 'pdf') return quote;
    const { page_label, printed_page_label, ...physical } = quote;
    const printed = quote.page && (await labelsFor(quote.source))?.[quote.page - 1];
    return printed ? { ...physical, printed_page_label: printed } : physical;
}
