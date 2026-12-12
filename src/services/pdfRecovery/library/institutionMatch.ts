/**
 * Suggestions from the institutions list as the user types, matched locally.
 *
 * Case, accents and punctuation are ignored. Best first: the exact name,
 * initials ("MIT", "UCL": of the whole name or of its part before a comma, as in
 * "University College London, University of London"), names with a word starting
 * with each typed word, in any order ("oxford", "harvard univ", "college
 * trinity"), the same with the country's words too ("trinity ireland"), then
 * names containing the text. Within each of these,
 * better-known institutions come first (the list's `prominence`), then names
 * that start with the text, then shorter names.
 *
 * Pure: no Zotero, no React.
 */

import type { InstitutionEntry } from './lookup';

/** Words initials skip: "Massachusetts Institute of Technology" is "MIT". */
const LINKING_WORDS = new Set(['of', 'the', 'and', 'at', 'in', 'for', 'de', 'du', 'des', 'la', 'le', 'di', 'da', 'del', 'der', 'und']);
const MAX_SUGGESTIONS = 8;
/** Shorter text matches too much of the list to help. */
const MIN_QUERY_LENGTH = 2;

/** Lowercase, without accents, apostrophes or punctuation: "King's College, London" → "kings college london". */
export function foldName(text: string): string {
    return text
        .normalize('NFD')
        .replace(/\p{M}+/gu, '')
        .toLowerCase()
        .replace(/['’`]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

interface IndexedInstitution {
    entry: InstitutionEntry;
    folded: string;
    /** The name's words, for typed words in any order. */
    words: string[];
    /** The name's and country's words. */
    searchWords: string[];
    /** Initials of the whole name, and of its part before a comma. */
    initials: string[];
}

function initialsOf(name: string): string {
    return foldName(name).split(' ').filter((word) => word && !LINKING_WORDS.has(word)).map((word) => word[0]).join('');
}

export interface InstitutionIndex {
    readonly entries: readonly IndexedInstitution[];
}

export function buildInstitutionIndex(institutions: readonly InstitutionEntry[]): InstitutionIndex {
    const entries: IndexedInstitution[] = [];
    for (const entry of institutions) {
        const folded = foldName(entry.name);
        if (!folded) continue;
        const words = folded.split(' ');
        const initials = [...new Set([initialsOf(entry.name), initialsOf(entry.name.split(',')[0])])];
        const country = entry.country ? foldName(entry.country).split(' ') : [];
        entries.push({ entry, folded, words, searchWords: [...words, ...country], initials });
    }
    return { entries };
}

function rank(item: IndexedInstitution, query: string, queryWords: string[]): number | null {
    if (item.folded === query) return 0;
    if (queryWords.length === 1 && query.length >= 2 && query.length <= 8 && item.initials.includes(query)) return 1;
    // A name that starts with the text also matches here; it only breaks ties.
    const matches = (words: string[]) => queryWords.every((word) => words.some((candidate) => candidate.startsWith(word)));
    if (matches(item.words)) return 2;
    if (matches(item.searchWords)) return 3;
    if (item.folded.includes(query)) return 4;
    return null;
}

/** The institutions `text` may mean, best first; none for text shorter than two characters. */
export function suggestInstitutions(index: InstitutionIndex, text: string): InstitutionEntry[] {
    const query = foldName(text);
    if (query.length < MIN_QUERY_LENGTH) return [];
    const queryWords = query.split(' ');
    const matches: { item: IndexedInstitution; score: number; prefix: boolean }[] = [];
    for (const item of index.entries) {
        const score = rank(item, query, queryWords);
        if (score !== null) matches.push({ item, score, prefix: item.folded.startsWith(query) });
    }
    matches.sort((a, b) =>
        a.score - b.score
        || (b.item.entry.prominence ?? 0) - (a.item.entry.prominence ?? 0)
        || Number(b.prefix) - Number(a.prefix)
        || a.item.folded.length - b.item.folded.length
        || a.item.folded.localeCompare(b.item.folded));
    return matches.slice(0, MAX_SUGGESTIONS).map(({ item }) => item.entry);
}
