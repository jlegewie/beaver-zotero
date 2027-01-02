import type { BeaverExtractResult, DocumentItem, Rect, Sentence, StructuredExtractResult, StructuredPage } from '@beaver/agent-core/extract/schema';
import type { DocumentExtractResult, TextDocumentExtractResult } from '@beaver/agent-core/extract/document/shared/documentExtractResult';
import type { DomItem, DomSection } from '@beaver/agent-core/extract/document/dom/schema';
import type { EpubDocument } from '@beaver/agent-core/extract/document/epub/schema';
import type { SnapshotDocument } from '@beaver/agent-core/extract/document/snapshot/schema';

/** An extracted document in the form sent to the backend. */
export type BackendDocumentPayload =
    | Omit<EpubDocument, 'citationIndex'>
    | Omit<SnapshotDocument, 'citationIndex'>
    | BeaverExtractResult
    | TextDocumentExtractResult
    | Record<string, unknown>;

export interface BackendDocumentPayloadOptions {
    /**
     * Strip lossless, backend-derivable fields (`pageIndex`/`sectionIndex`,
     * sequential `order`, duplicate `item.text` when byte-identical to joined
     * `sentences[].text`, derivable `item.bbox`, `viewBox`, `rotation`,
     * `diagnostics`, `debug`). Requires a backend advertising compact-document
     * support.
     */
    compact?: boolean;
}

const SENTENCE_JOINABLE_KINDS = new Set(['text', 'list_item', 'caption', 'footnote', 'table']);

function isRedundantSentenceText(
    kind: string,
    text: string,
    sentences: readonly { text: string }[] | undefined,
): boolean {
    if (!sentences || !SENTENCE_JOINABLE_KINDS.has(kind)) return false;
    const joiner = kind === 'table' ? '\n' : ' ';
    return text === sentences.map((s) => s.text).join(joiner);
}

function mergedSentenceBboxMatches(itemBbox: Rect, sentences: readonly Sentence[]): boolean {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let count = 0;
    for (const sentence of sentences) {
        if (!Array.isArray(sentence.bboxes)) continue;
        for (const rect of sentence.bboxes) {
            if (!Array.isArray(rect) || rect.length !== 4) continue;
            if (rect[0] < minX) minX = rect[0];
            if (rect[1] < minY) minY = rect[1];
            if (rect[2] > maxX) maxX = rect[2];
            if (rect[3] > maxY) maxY = rect[3];
            count++;
        }
    }
    return count > 0
        && itemBbox[0] === minX
        && itemBbox[1] === minY
        && itemBbox[2] === maxX
        && itemBbox[3] === maxY;
}

function compactPdfSentence(sentence: Sentence, index: number): Record<string, unknown> {
    const out: Record<string, unknown> = {
        id: sentence.id,
        text: sentence.text,
        bboxes: sentence.bboxes,
    };
    if (sentence.order !== index) out.order = sentence.order;
    if (sentence.joinWithNext) out.joinWithNext = true;
    return out;
}

function compactPdfItem(item: DocumentItem, pageIndex: number, index: number): Record<string, unknown> {
    const out: Record<string, unknown> = {
        id: item.id,
        kind: item.kind,
    };
    if (item.pageIndex !== pageIndex) out.pageIndex = item.pageIndex;
    if (item.order !== index) out.order = item.order;

    const sentences = 'sentences' in item && Array.isArray(item.sentences) && item.sentences.length > 0
        ? item.sentences
        : undefined;

    if (!sentences || !mergedSentenceBboxMatches(item.bbox, sentences)) {
        out.bbox = item.bbox;
    }

    if ('level' in item && item.level !== undefined) {
        out.level = item.level;
    }
    if ('role' in item && item.role !== undefined) out.role = item.role;

    if ('text' in item && item.text !== undefined && !isRedundantSentenceText(item.kind, item.text, sentences)) {
        out.text = item.text;
    }

    if (sentences) {
        out.sentences = sentences.map((sentence, sIdx) => compactPdfSentence(sentence, sIdx));
    }
    return out;
}

function isDefaultPageViewBox(page: StructuredPage): boolean {
    const vb = page.viewBox;
    return Array.isArray(vb)
        && vb.length === 4
        && vb[0] === 0
        && vb[1] === 0
        && vb[2] === page.width
        && vb[3] === page.height;
}

function compactPdfPage(page: StructuredPage): Record<string, unknown> {
    const out: Record<string, unknown> = {
        index: page.index,
        width: page.width,
        height: page.height,
        items: page.items.map((item, idx) => compactPdfItem(item, page.index, idx)),
    };
    if (page.label !== undefined) out.label = page.label;
    if (page.viewBox !== undefined && !isDefaultPageViewBox(page)) out.viewBox = page.viewBox;
    if (page.rotation !== undefined && page.rotation !== 0) out.rotation = page.rotation;
    return out;
}

function compactStructuredPdf(document: StructuredExtractResult & Record<string, unknown>): Record<string, unknown> {
    const { diagnostics: _diagnostics, debug: _debug, ...topRest } = document;
    const inner = document.document as unknown as Record<string, unknown>;
    const { citationIndex: _citationIndex, ...docRest } = inner;
    return {
        ...topRest,
        document: {
            ...docRest,
            pages: document.document.pages.map(compactPdfPage),
        },
    };
}

function compactDomItem(item: DomItem, sectionIndex: number, index: number): Record<string, unknown> {
    const out: Record<string, unknown> = {
        id: item.id,
        kind: item.kind,
    };
    if (item.sectionIndex !== sectionIndex) out.sectionIndex = item.sectionIndex;
    if (item.order !== index) out.order = item.order;
    if (item.level !== undefined) out.level = item.level;
    if (item.anchorId !== undefined) out.anchorId = item.anchorId;
    if (item.pageLabel !== undefined) out.pageLabel = item.pageLabel;
    if (item.pageNumber !== undefined) out.pageNumber = item.pageNumber;

    const sentences = Array.isArray(item.sentences) && item.sentences.length > 0 ? item.sentences : undefined;
    if (item.text !== undefined && !isRedundantSentenceText(item.kind, item.text, sentences)) {
        out.text = item.text;
    }
    if (sentences) {
        out.sentences = sentences;
    }
    return out;
}

function compactDomSection(section: DomSection): Record<string, unknown> {
    const out: Record<string, unknown> = {
        index: section.index,
        rawHref: section.rawHref,
        items: section.items.map((item, idx) => compactDomItem(item, section.index, idx)),
    };
    if (section.label !== undefined) out.label = section.label;
    return out;
}

/**
 * Project an extracted document to what the backend consumes.
 *
 * EPUB and snapshot documents drop their `citationIndex`: it is derivable
 * from the sections, and the backend resolves ids from the document itself.
 * When `options.compact` is true, also strips lossless backend-derivable fields
 * (`pageIndex`/`sectionIndex`, sequential `order`, duplicate `item.text`,
 * derivable `item.bbox`, `viewBox`, `rotation`, `diagnostics`, `debug`).
 *
 * Never mutates the input (usually the local cache copy).
 */
export function toBackendDocumentPayload(
    document: DocumentExtractResult | BeaverExtractResult,
    options?: BackendDocumentPayloadOptions,
): BackendDocumentPayload {
    const compact = options?.compact === true;
    if ('sections' in document) {
        if (!compact) {
            const { citationIndex: _citationIndex, ...rest } = document;
            return rest;
        }
        const { citationIndex: _citationIndex, diagnostics: _diagnostics, ...rest } = document as EpubDocument | SnapshotDocument;
        return {
            ...rest,
            sections: document.sections.map(compactDomSection),
        };
    }
    if (
        compact
        && 'mode' in document
        && document.mode === 'structured'
        && 'document' in document
        && document.document
        && Array.isArray((document.document as StructuredExtractResult['document']).pages)
    ) {
        return compactStructuredPdf(document as StructuredExtractResult & Record<string, unknown>);
    }
    return document;
}
