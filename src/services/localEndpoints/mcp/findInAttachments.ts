import { modelObjectIdFromReference } from '../../../utils/libraryIdentity';
import { extract, type Extracted } from './documents';
import { passages, type Passage } from './passages';
import { mcpError } from './utils';

function tokens(text: string): string[] {
    return text.replace(/[ﬀ-ﬆ]/g, c => c.normalize('NFKC')).toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
}

// Give a short heading the length context of its lead paragraph. A match
// only in the padding belongs to the paragraph, never to the heading.
function* searchUnits(result: Extracted) {
    const headings: Passage[] = [];
    for (const unit of passages(result)) {
        if (!unit.parts.length || unit.kind === 'margin' || unit.kind === 'picture') continue;
        if (unit.kind === 'section_header') {
            headings.push(unit);
            continue;
        }
        if (headings.length) {
            const lead = unit.parts[0].text.slice(0, 300);
            for (const heading of headings) yield { unit: heading, lead };
            headings.length = 0;
        }
        yield { unit, lead: '' };
    }
    for (const unit of headings) yield { unit, lead: '' };
}

function snippet({ parts, page, section, page_label, start_line, end_line }: Passage, terms: Set<string>) {
    const index = Math.max(0, parts.findIndex(p => tokens(p.text).some(word => terms.has(word))));
    let first = index, last = index, size = parts[index].text.length;
    while (first && size + parts[first - 1].text.length < 600) size += parts[--first].text.length + 1;
    while (last + 1 < parts.length && size + parts[last + 1].text.length < 1200) size += parts[++last].text.length + 1;
    const selected = parts.slice(first, last + 1);
    const text = selected.map(part => part.text).join(' ');
    const ids = selected.flatMap(p => p.id ? [p.id] : []);
    let start = 0;
    if (text.length > 1200) {
        for (const match of text.matchAll(/[\p{L}\p{N}_]+/gu)) {
            if (terms.has(match[0].normalize('NFKC').toLowerCase())) {
                start = Math.max(0, match.index! - 400);
                break;
            }
        }
    }
    return {
        page, section, page_label,
        ...(start_line && { start_line: start_line + first, end_line: end_line! - (parts.length - last - 1) }),
        text: text.slice(start, start + 1200),
        ...(text.length > 1200 && { truncated: true }),
        ...(ids.length && { sentence_ids: ids, loc: ids.length === 1 ? ids[0] : ids[0] + '-' + ids[ids.length - 1] }),
    };
}

// Only keep postings for the query. Yield to the Zotero event loop during
// both passes, including when a very common word occurs in every paragraph.
export async function rankPassages(result: Extracted, query: string[], limit: number) {
    const terms = new Set(query);
    const frequencies = new Map<string, number>();
    const hits: { unit: Passage; counts: Map<string, number>; length: number }[] = [];
    let total = 0, count = 0, deadline = Date.now() + 12;
    for (const { unit, lead } of searchUnits(result)) {
        if (Date.now() >= deadline) {
            await Zotero.Promise.delay(0);
            deadline = Date.now() + 12;
        }
        const words = tokens(unit.parts.map(p => p.text).join(' '));
        if (!words.length) continue;
        const ownMatch = !lead || words.some(word => terms.has(word));
        if (lead) words.push(...tokens(lead));
        count++;
        total += words.length;
        const counts = new Map<string, number>();
        for (const word of words) if (terms.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
        if (!counts.size) continue;
        for (const term of counts.keys()) frequencies.set(term, (frequencies.get(term) ?? 0) + 1);
        if (ownMatch) hits.push({ unit, counts, length: words.length });
    }
    const best: { score: number; unit: Passage }[] = [];
    for (const { unit, counts, length } of hits) {
        if (Date.now() >= deadline) {
            await Zotero.Promise.delay(0);
            deadline = Date.now() + 12;
        }
        const norm = 1.5 * (0.25 + 0.75 * length * count / total);
        let score = 0;
        for (const term of query) {
            const tf = counts.get(term);
            if (!tf) continue;
            const df = frequencies.get(term)!;
            score += Math.log1p((count - df + 0.5) / (df + 0.5)) * tf * 2.5 / (tf + norm);
        }
        if (unit.kind === 'reference' || /^[\s#*\d.]*(references?( cited| and notes)?|bibliography|works cited|literature cited|reference list|list of references|online content)[\s.:*#]*$/i.test(unit.section ?? '')) score *= 0.3;
        if (best.length === limit && score <= best[limit - 1].score) continue;
        best.push({ score, unit });
        best.sort((a,b) => b.score - a.score);
        if (best.length > limit) best.pop();
    }
    return best.map(({ unit }) => snippet(unit, terms));
}

export async function handleFindInAttachments({ attachment_ids, query, limit = 5 }: any) {
    const words = tokens(query);
    if (!words.length || words.length > 100) return mcpError('Use 1–100 search words.');
    const results = [];
    for (const id of attachment_ids) {
        try {
            const { ref, result } = await extract(id, true, 'read');
            results.push({ attachment_id: modelObjectIdFromReference(ref), passages: await rankPassages(result, words, limit) });
        } catch (error) {
            results.push({ attachment_id: id, error: mcpError(error).content[0].text });
        }
    }
    return { results, ...(results.every(r => r.error) && { isError: true }) };
}
