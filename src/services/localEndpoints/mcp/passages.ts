import type { DocumentItem, Rect } from '@beaver/agent-core/extract/schema';
import { parseLoc } from '@beaver/agent-core/citations/citationGrammar';
import { annotationPageLabels } from '../../documentExtraction/pageLabels';
import type { Extracted } from './documents';

export interface Part {
    text: string;
    id?: string;
    boxes?: Rect[];
    anchor_id?: string;
    section_href?: string;
    section_ordinal?: number;
}
export interface Passage {
    kind?: string;
    page?: number;
    page_label?: string;
    locator?: string;
    section?: string;
    start_line?: number;
    end_line?: number;
    parts: Part[];
}

// A sentence can continue past a footnote or caption into the next
// text block. Keep its parts adjacent for both ranking and range resolution.
function* readingOrder(items: DocumentItem[]) {
    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.kind !== 'text' || !item.sentences?.at(-1)?.joinWithNext) {
            yield item;
            continue;
        }
        const sentences = [...item.sentences];
        const held = [];
        while (sentences.at(-1)?.joinWithNext) {
            let next = i + 1;
            while (next < items.length && items[next].kind !== 'text') next++;
            const continuation = items[next];
            if (continuation?.kind !== 'text' || !continuation.sentences?.length) break;
            held.push(...items.slice(i + 1, next));
            sentences.push(...continuation.sentences);
            i = next;
        }
        yield { ...item, sentences };
        yield* held;
    }
}

export function* passages(result: Extracted): Generator<Passage> {
    if (result.content_kind === 'text') {
        let block: Part[] = [];
        for (const { line, text } of result.document.lines) {
            if (text.trim()) block.push({ text });
            if (block.length && (!text.trim() || block.length === 20 || line === result.document.lineCount)) {
                const end_line = text.trim() ? line : line - 1;
                yield { start_line: end_line - block.length + 1, end_line, parts: block };
                block = [];
            }
        }
        return;
    }
    if (result.content_kind === 'epub' || result.content_kind === 'snapshot') {
        for (const chapter of result.sections) {
            let section = chapter.label;
            for (const item of chapter.items) {
                if (item.kind === 'picture') continue;
                if (item.kind === 'section_header') section = item.text;
                const parts = item.sentences?.length ? item.sentences : [{ text: item.text ?? '', id: undefined }];
                yield { kind: item.kind, page: item.pageNumber ?? chapter.index + 1, page_label: item.pageLabel, section,
                    parts: parts.map(({ id, text }) => ({ id, text, anchor_id: item.anchorId,
                        ...(result.content_kind === 'epub' && { section_href: chapter.rawHref, section_ordinal: chapter.index + 1 }) })) };
            }
        }
        return;
    }
    if (result.mode !== 'structured') throw new Error('Structured extraction unavailable.');
    const doc = result.document;
    const labels = annotationPageLabels({
        pageCount: doc.pageCount,
        derivedPageLabels: doc.derivedPageLabels,
        pageLabels: Object.fromEntries(doc.pages.map(p => [p.index, doc.pageLabels?.[p.index] ?? p.label ?? ''])),
    });
    let section: string | undefined;
    for (const page of doc.pages) {
        const position = { page: page.index + 1, page_label: labels.printed[page.index], locator: labels.locator(page.index) };
        // Keep empty pages addressable, including scanned pages in mixed PDFs.
        yield { ...position, parts: [] };
        for (const item of readingOrder(page.items)) {
            if (item.kind === 'section_header') section = item.text;
            const parts = 'sentences' in item && item.sentences?.length
                ? item.sentences.map(s => ({ id: s.id, text: s.text, boxes: s.bboxes }))
                : item.text ? [{ text: item.text, boxes: [item.bbox] }] : [];
            yield { ...position, kind: item.kind, section, parts };
        }
    }
}

function geometry(page: Passage, boxes: Rect[]) {
    return {
        page_idx: page.page! - 1, page_label: page.locator,
        boxes: boxes.map(([l,t,r,b]) => ({ l,t,r,b,coord_origin: 't' })),
    };
}

export function location(page: Passage, part: Part) {
    const { boxes, anchor_id, section_href, section_ordinal } = part;
    if (!boxes) return { anchor_id, section_href, section_ordinal };
    if (!boxes.length) return {};
    const [,top,right,bottom] = boxes[0];
    return { page_locations: [geometry(page, boxes)], page_label: page.page_label,
        note_position: { page_index: page.page! - 1, side: 'right', coord_origin: 't', x: right, y: (top + bottom) / 2 } };
}

export function sentenceResolver(result: Extracted, requireText: boolean) {
    const sentences: { page: Passage; part: Part }[] = [];
    const positions = new Map<string, number>();
    for (const page of passages(result)) {
        for (const part of page.parts) {
            // DOM text matching searches headings and other unnumbered text too.
            if (part.id) positions.set(part.id, sentences.length);
            else if (part.boxes) continue;
            sentences.push({ page, part });
        }
    }
    return (item: { loc: string; text?: string }, highlight: boolean) => {
        const loc = parseLoc(item.loc);
        const [first, last = first] = item.loc.split('-');
        const start = positions.get(first), end = positions.get(last);
        if (loc?.kind !== 'sentence' || start == null || end == null || start > end || !/^s\d+(?:\.\d+)?(?:-s\d+(?:\.\d+)?)?$/.test(item.loc)) {
            throw new Error('Unknown, stale or reversed sentence ID. Read the attachment again with include_sentence_ids.');
        }
        const firstPart = sentences[start];
        const lastPart = sentences[end];
        if (firstPart.part.boxes && lastPart.page.page! - firstPart.page.page! > 1) {
            throw new Error('Choose a range on one or two consecutive pages.');
        }
        const range = sentences.slice(start, end + 1);
        const text = range.map(s => s.part.text).join(' ');
        if (requireText && !item.text) throw new Error('Unverified or stale sentence ID. Read again with include_sentence_ids and supply the exact text.');
        if (item.text && item.text.replace(/\s+/g, ' ').trim() !== text.replace(/\s+/g, ' ').trim()) {
            throw new Error('Sentence text has changed or does not match loc. Read the attachment again.');
        }
        const { page, part } = range[0];
        const base = { ...item, loc, loc_raw: item.loc, text };
        if (!part.boxes) {
            if (firstPart.page !== lastPart.page) throw new Error('Use separate loc ranges for different paragraphs or table rows.');
            const section = sentences.filter(s => s.part.section_ordinal === part.section_ordinal)
                .map(s => s.part.text).join(' ').replace(/\s+/g, ' ');
            const needle = text.replace(/\s+/g, ' ');
            if (section.indexOf(needle) !== section.lastIndexOf(needle)) {
                throw new Error('This text occurs more than once in the same section. Choose a unique range.');
            }
            // DOM locators with an anchor may fall back to highlighting the
            // entire element if its text changed. Require an exact text match.
            // The EPUB resolver matches hrefs by basename, which may be
            // identical for chapters in different directories.
            return { ...base, ...(page.page_label && { page_label: page.page_label }), section_ordinal: part.section_ordinal };
        }
        const pages = new Map<number, ReturnType<typeof geometry>>();
        for (const s of range) {
            if (!s.part.boxes?.length) throw new Error('Choose sentences with geometry on one or two consecutive pages.');
            const entry = geometry(s.page, s.part.boxes);
            const previous = pages.get(entry.page_idx);
            if (previous) previous.boxes.push(...entry.boxes);
            else pages.set(entry.page_idx, entry);
        }
        return { ...base, page_label: page.page_label, ...(highlight ? { page_locations: [...pages.values()] } : { note_position: location(page, part).note_position }) };
    };
}
