import { formatPdfPage } from '@beaver/agent-core/citations/pageDisplay';
import { createPrintedPageLookup } from '../../documentExtraction/cachedPrintedPageLabels';
import { annotationPageLabels } from '../../documentExtraction/pageLabels';
import type { WSZoteroDocumentRequest, WSZoteroDocumentResponse } from '@beaver/agent-core/protocol/agentProtocol';
import { handleZoteroDocumentRequest } from '../../agentDataProvider';
import { libraryRefForLibraryID, modelObjectIdFromReference, UNRESOLVED_LIBRARY_ID } from '../../../utils/libraryIdentity';
import { generateRequestId, mcpError } from './utils';
import { scanReasonForModel } from '../../ocr/ocrOnRead';
import { parseItemId } from './attachments';

/**
 * Handler for the MCP `read_attachment` tool.
 *
 * Exported so the dev-only `/beaver/test/read-attachment` endpoint can
 * exercise the exact tool code path (page-argument validation, document
 * request, page-window slicing) in automated tests.
 */
export async function handleReadAttachment(args: any): Promise<any> {
    const MAX_PAGES = 30;
    if (args.include_annotation_locations !== undefined && typeof args.include_annotation_locations !== 'boolean') {
        return mcpError('include_annotation_locations must be a boolean.');
    }

    const parsed = parseItemId(args.attachment_id);
    if (!parsed) {
        return mcpError(
            `Invalid attachment_id format: "${args.attachment_id}". Expected format: <library>-<zotero_key> (e.g., "u-ABC12345" or "1-ABC12345").`,
        );
    }
    if (parsed.libraryId === UNRESOLVED_LIBRARY_ID) {
        return mcpError(
            `The library for attachment "${args.attachment_id}" is not available on this computer.`,
        );
    }

    const startPage = args.start_page ?? 1;
    if (!Number.isInteger(startPage) || startPage < 1) {
        return mcpError('start_page must be a positive integer.');
    }

    const requestedEndPage = args.end_page ?? (startPage + MAX_PAGES - 1);
    if (!Number.isInteger(requestedEndPage) || requestedEndPage < 1) {
        return mcpError('end_page must be a positive integer.');
    }
    if (requestedEndPage < startPage) {
        return mcpError('end_page must be greater than or equal to start_page.');
    }

    const endPage = args.end_page != null
        ? Math.min(requestedEndPage, startPage + MAX_PAGES - 1)
        : startPage + MAX_PAGES - 1;

    const wsRequest: WSZoteroDocumentRequest = {
        event: 'zotero_document_request',
        request_id: generateRequestId(),
        attachment: {
            library_id: parsed.libraryId,
            zotero_key: parsed.key,
            library_ref: parsed.libraryRef ?? libraryRefForLibraryID(parsed.libraryId) ?? undefined,
        },
        mode: args.include_annotation_locations ? 'structured' : 'markdown',
    };

    // MCP reads may download a missing file like agent reads; they share a
    // ten-minute download cap, since MCP calls carry no run.
    const response: WSZoteroDocumentResponse = await handleZoteroDocumentRequest(wsRequest, {
        fileDownloadRunId: `mcp-${Math.floor(Date.now() / 600_000)}`,
    });

    if (response.error || !response.result) {
        if (response.error_code === 'no_text_layer' && response.ocr_reason) {
            return mcpError(`Cannot read "${args.attachment_id}". ${scanReasonForModel(response.ocr_reason, response.total_pages ?? null)}`);
        }
        return mcpError(response.error ?? 'Failed to read attachment');
    }
    const result = response.result;
    const includeLocations = args.include_annotation_locations === true;
    const isDom = result.content_kind === 'epub' || result.content_kind === 'snapshot';
    const attachmentId = response.resolved_attachment
        ? modelObjectIdFromReference(response.resolved_attachment)
        : args.attachment_id;
    let document: { pageCount: number; pages: AttachmentReadPage[] } | null = null;
    if (result.content_kind === 'epub' || result.content_kind === 'snapshot') {
        document = domDocumentToPages(result, includeLocations);
    } else if (result.content_kind !== 'text') {
        if (result.mode === 'markdown' && !includeLocations) {
            const printed = await createPrintedPageLookup()(response.resolved_attachment ?? wsRequest.attachment!);
            document = {
                pageCount: result.document.pageCount,
                pages: result.document.pages.map(page => ({
                    pageNumber: page.index + 1, printedLabel: printed?.[page.index], markdown: page.markdown ?? '',
                })),
            };
        } else if (result.mode === 'structured' && includeLocations) {
            // Highlight geometry is copied into Zotero, where the locator can be declared.
            const { pageCount, derivedPageLabels, pageLabels, pages } = result.document;
            const { printed, locator } = annotationPageLabels({
                pageCount,
                derivedPageLabels,
                pageLabels: Object.fromEntries(pages.map(page => [page.index, pageLabels?.[page.index] ?? page.label ?? ''])),
            });
            document = {
                pageCount: result.document.pageCount,
                pages: result.document.pages.map(page => ({
                    pageNumber: page.index + 1,
                    printedLabel: printed[page.index],
                    passages: page.items.flatMap(item => {
                        const parts = 'sentences' in item && item.sentences?.length
                            ? item.sentences.map(sentence => ({ text: sentence.text, boxes: sentence.bboxes }))
                            : 'text' in item ? [{ text: item.text, boxes: [item.bbox] }] : [];
                        return parts.filter(part => part.boxes.length > 0).map(part => ({
                            text: part.text,
                            page_locations: [{
                                page_idx: page.index,
                                page_label: locator(page.index),
                                boxes: part.boxes.map(([l, t, r, b]) => ({ l, t, r, b, coord_origin: 't' })),
                            }],
                            ...(printed[page.index] && { page_label: printed[page.index] }),
                            note_position: {
                                page_index: page.index, side: 'right', coord_origin: 't',
                                x: part.boxes[0][2], y: (part.boxes[0][1] + part.boxes[0][3]) / 2,
                            },
                        }));
                    }),
                })),
            };
        }
    }
    if (!document) {
        return mcpError('Attachment read returned an unsupported document format.');
    }

    const totalPages = document.pageCount;
    if (Number.isInteger(totalPages) && totalPages >= 0 && startPage > totalPages) {
        return mcpError(`Requested start_page ${startPage} is out of range; attachment has ${totalPages} pages.`);
    }

    const requestedPages = document.pages.filter(
        (page) => page.pageNumber >= startPage && page.pageNumber <= endPage,
    );
    if (requestedPages.length === 0) {
        return mcpError(`Requested page window ${startPage}-${endPage} is out of range or contains no extractable pages.`);
    }

    if (includeLocations) {
        return {
            attachment_id: attachmentId,
            total_pages: totalPages,
            ...(isDom
                ? { content_kind: result.content_kind, passages: requestedPages.flatMap(page => page.passages ?? []) }
                : { content_kind: 'pdf', pages: requestedPages.map(page => ({
                    page: page.pageNumber,
                    ...(page.printedLabel && { page_label: page.printedLabel }),
                    passages: page.passages ?? [],
                })) }),
        };
    }

    // Build plain text response with <pageN> tags
    const actualEnd = requestedPages.length > 0
        ? requestedPages[requestedPages.length - 1].pageNumber
        : startPage;
    const header = `Attachment: ${attachmentId} | Total pages: ${document.pageCount ?? 'unknown'} | Showing pages ${startPage}-${actualEnd}`;
    const pageTexts = requestedPages.map(p => {
        const locator = isDom ? '' : `${formatPdfPage(p.pageNumber, p.printedLabel)}\n`;
        return `<page${p.pageNumber}>\n${locator}${p.markdown}\n</page${p.pageNumber}>`;
    });

    return [header, '', ...pageTexts].join('\n');
}

interface AttachmentReadPage {
    pageNumber: number;
    printedLabel?: string;
    markdown?: string;
    passages?: Record<string, unknown>[];
}

type DomReadItem = {
    kind: string;
    sectionIndex: number;
    order: number;
    text?: string;
    level?: number;
    sentences?: Array<{ text: string }>;
    pageNumber?: number;
    sectionHref?: string;
    anchorId?: string;
};

// EPUB and snapshot both carry stamped per-item page numbers. Grouping items by
// that coordinate keeps MCP reads aligned with backend read pagination.
function domDocumentToPages(
    document: Extract<NonNullable<WSZoteroDocumentResponse['result']>, { content_kind: 'epub' | 'snapshot' }>,
    includeLocations: boolean,
): { pageCount: number; pages: AttachmentReadPage[] } {
    const pagesByNumber = new Map<number, DomReadItem[]>();
    const orderedItems = document.sections
        .slice()
        .sort((a, b) => a.index - b.index)
        .flatMap((section) => section.items
            .slice()
            .sort((a, b) => a.order - b.order)
            .map((item) => ({
                ...item,
                sectionHref: section.rawHref,
                sectionIndex: section.index,
                pageNumber: item.pageNumber ?? section.index + 1,
            })));

    for (const item of orderedItems) {
        const pageNumber = item.pageNumber ?? 1;
        const pageItems = pagesByNumber.get(pageNumber);
        if (pageItems) {
            pageItems.push(item);
        } else {
            pagesByNumber.set(pageNumber, [item]);
        }
    }

    // An item is stamped with the page of its first text node, so a single item
    // longer than the synthetic page interval (a long <p>/<pre> or a linearized
    // table) spans interior pages that no item is stamped to.
    const observedPageCount = Math.max(0, ...Array.from(pagesByNumber.keys()));
    const pageCount = Math.max(document.pageCount ?? observedPageCount, observedPageCount);
    const pages: AttachmentReadPage[] = [];
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
        const items = pagesByNumber.get(pageNumber) ?? [];
        pages.push({
            pageNumber,
            ...(includeLocations ? {
                passages: items.filter(item => item.kind !== 'picture').flatMap(item => {
                    const texts = item.sentences?.length ? item.sentences.map(sentence => sentence.text) : [item.text ?? ''];
                    return texts.filter(text => text.trim()).map(text => ({
                        text,
                        ...(document.content_kind === 'epub' ? { section_href: item.sectionHref, section_ordinal: item.sectionIndex + 1 } : {}),
                        ...(item.anchorId ? { anchor_id: item.anchorId } : {}),
                    }));
                }),
            } : {
                markdown: items.map(domItemToMarkdown).filter(text => text.length > 0).join('\n\n'),
            }),
        });
    }
    return { pageCount, pages };
}

function domItemToMarkdown(item: { kind: string; text?: string; level?: number; sentences?: Array<{ text: string }> }): string {
    const text = normalizeMarkdownText(
        item.text ?? item.sentences?.map((sentence) => sentence.text).join(' ') ?? '',
    );
    if (!text) return '';

    switch (item.kind) {
        case 'section_header': {
            const level = Math.min(Math.max(item.level ?? 2, 1), 6);
            return `${'#'.repeat(level)} ${text}`;
        }
        case 'list_item':
            return `- ${text}`;
        case 'caption':
            return `_${text}_`;
        case 'footnote':
            return `[^] ${text}`;
        default:
            return text;
    }
}

function normalizeMarkdownText(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}
