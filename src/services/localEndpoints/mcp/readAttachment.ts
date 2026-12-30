import { formatPdfPage } from '@beaver/agent-core/citations/pageDisplay';
import { createPrintedPageLookup } from '../../documentExtraction/cachedPrintedPageLabels';
import { modelObjectIdFromReference } from '../../../utils/libraryIdentity';
import { extract, type Extracted } from './documents';
import { location, passages } from './passages';
import { mcpError } from './utils';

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

    const endPage = Math.min(requestedEndPage, startPage + MAX_PAGES - 1);

    const includeLocations = args.include_annotation_locations === true;
    const structured = includeLocations || args.include_sentence_ids === true;
    let read;
    try { read = await extract(args.attachment_id, structured, args.include_sentence_ids ? 'read' : undefined); }
    catch (error) { return mcpError(error); }
    const { result, ref } = read;
    const attachmentId = modelObjectIdFromReference(ref);
    const maxChars = args.max_chars ?? 40000;
    if (result.content_kind === 'text') {
        if (args.start_page != null || args.end_page != null) return mcpError('Use start_line and end_line for text files.');
        const { lines, lineCount } = result.document;
        const start = args.start_line ?? 1, end = Math.min(args.end_line ?? lineCount, lineCount);
        if (start > end) return mcpError(`Invalid line range. Attachment has ${lineCount} lines.`);
        const content: string[] = [];
        let size = 0;
        for (let i = start - 1; i < end; i++) {
            size += lines[i].text.length + 1;
            if (content.length && size > maxChars) break;
            content.push(lines[i].text);
        }
        const last = start + content.length - 1;
        return { attachment_id: attachmentId, total_lines: lineCount, start_line: start, end_line: last,
            next_line: last < lineCount ? last + 1 : undefined, content: content.join('\n') };
    }
    if (args.start_line != null || args.end_line != null) return mcpError('Use start_page and end_page for paged documents.');
    const isDom = result.content_kind === 'epub' || result.content_kind === 'snapshot';
    let document: { pageCount: number; pages: AttachmentReadPage[] };
    if (structured) {
        const pages = new Map<number, AttachmentReadPage>();
        let pageCount = isDom ? result.pageCount ?? 0 : result.document.pageCount;
        for (const unit of passages(result)) {
            const n = unit.page!;
            pageCount = Math.max(pageCount, n);
            if (n < startPage || n > endPage) continue;
            const page = pages.get(n) ?? { pageNumber: n, printedLabel: unit.page_label, passages: [] };
            pages.set(n, page);
            for (const part of unit.parts) {
                if (!part.text.trim() || (!args.include_sentence_ids && part.boxes?.length === 0)) continue;
                page.passages!.push({ text: part.text, ...(args.include_sentence_ids && {
                    sentence_id: part.id, section: unit.section, ...(isDom && { page: n, page_label: unit.page_label }),
                }), ...(includeLocations && location(unit, part)) });
            }
        }
        if (isDom) for (let n = startPage; n <= Math.min(endPage, pageCount); n++) {
            if (!pages.has(n)) pages.set(n, { pageNumber: n, passages: [] });
        }
        document = { pageCount, pages: [...pages.values()].sort((a,b) => a.pageNumber - b.pageNumber) };
    } else if (isDom) {
        document = domDocumentToPages(result, startPage, endPage);
    } else if (result.mode === 'markdown') {
        const printed = await createPrintedPageLookup()(ref);
        document = { pageCount: result.document.pageCount, pages: result.document.pages.map(page => ({
            pageNumber: page.index + 1, printedLabel: printed?.[page.index], markdown: page.markdown ?? '',
        })) };
    } else return mcpError('Attachment read returned an unsupported document format.');

    const totalPages = document.pageCount;
    if (Number.isInteger(totalPages) && totalPages >= 0 && startPage > totalPages) {
        return mcpError(`Requested start_page ${startPage} is out of range; attachment has ${totalPages} pages.`);
    }

    const requestedPages = [];
    let size = 0;
    for (const page of document.pages) {
        if (page.pageNumber < startPage || page.pageNumber > endPage) continue;
        size += page.markdown?.length ?? JSON.stringify(page.passages).length;
        if (requestedPages.length && size > maxChars) break;
        requestedPages.push(page);
    }
    if (requestedPages.length === 0) {
        return mcpError(`Requested page window ${startPage}-${endPage} is out of range or contains no extractable pages.`);
    }

    const actualEnd = requestedPages[requestedPages.length - 1].pageNumber;
    const next_page = actualEnd < totalPages ? actualEnd + 1 : undefined;
    if (structured) {
        return {
            attachment_id: attachmentId,
            total_pages: totalPages, next_page,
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
    const header = `Attachment: ${attachmentId} | Total pages: ${document.pageCount ?? 'unknown'} | Showing pages ${startPage}-${actualEnd}${next_page ? ' | next_page: ' + next_page : ''}`;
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

// Extraction stamps the page of an item's first text node. Long items
// can span synthetic pages with no start of their own.
function domDocumentToPages(
    document: Extract<Extracted, { content_kind: 'epub' | 'snapshot' }>,
    start: number,
    end: number,
) {
    let pageCount = document.pageCount ?? 0;
    const byPage = new Map<number, string[]>();
    for (const section of [...document.sections].sort((a, b) => a.index - b.index)) {
        for (const item of [...section.items].sort((a, b) => a.order - b.order)) {
            const n = item.pageNumber ?? section.index + 1;
            pageCount = Math.max(pageCount, n);
            if (n < start || n > end) continue;
            const text = domItemToMarkdown(item);
            if (!text) continue;
            const lines = byPage.get(n) ?? [];
            lines.push(text);
            byPage.set(n, lines);
        }
    }
    const pages = [];
    for (let n = start; n <= Math.min(pageCount, end); n++) {
        pages.push({ pageNumber: n, markdown: byPage.get(n)?.join('\n\n') ?? '' });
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
