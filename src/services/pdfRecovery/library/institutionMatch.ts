/**
 * Suggestions from the institutions list as the user types, matched locally.
 *
 * Case, accents and punctuation are ignored. Best first: the exact name,
 * initials ("MIT", "UCL": of the whole name or of its part before a comma, as in
 * "University College London, University of London"), names that start with the
 * text, names with a word starting with each typed word, in any order ("harvard
 * univ", "college trinity"), then names containing the text.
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
    /** The name's and country's words, for typed words in any order. */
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
        entries.push({ entry, folded, searchWords: [...words, ...country], initials });
    }
    return { entries };
}

function rank(item: IndexedInstitution, query: string, queryWords: string[]): number | null {
    if (item.folded === query) return 0;
    if (queryWords.length === 1 && query.length >= 2 && query.length <= 8 && item.initials.includes(query)) return 1;
    if (item.folded.startsWith(query)) return 2;
    if (queryWords.every((word) => item.searchWords.some((candidate) => candidate.startsWith(word)))) return 3;
    if (item.folded.includes(query)) return 4;
    return null;
}

/** The institutions `text` may mean, best first; none for text shorter than two characters. */
export function suggestInstitutions(index: InstitutionIndex, text: string): InstitutionEntry[] {
    const query = foldName(text);
    if (query.length < MIN_QUERY_LENGTH) return [];
    const queryWords = query.split(' ');
    const matches: { item: IndexedInstitution; score: number }[] = [];
    for (const item of index.entries) {
        const score = rank(item, query, queryWords);
        if (score !== null) matches.push({ item, score });
    }
    matches.sort((a, b) =>
        a.score - b.score
        || a.item.folded.length - b.item.folded.length
        || a.item.folded.localeCompare(b.item.folded));
    return matches.slice(0, MAX_SUGGESTIONS).map(({ item }) => item.entry);
}
