// Only the ends of a literal substring can run into another word. Check the
// boundary at that occurrence, so "Hepatitis Care with vitamin C" is not a hit.
const wordCharacter = String.raw`[\p{L}\p{N}\p{M}]`;
const firstLetter = new RegExp('^\\p{L}(?!' + wordCharacter + ')', 'u');
const lastLetter = new RegExp('(?<!' + wordCharacter + ')\\p{L}$', 'u');

const accents = new RegExp('\\p{M}+', 'gu');
const foldAccents = (text: string) => text.normalize('NFD').replace(accents, '');

/** Extra checks for standalone letters in a Zotero title substring search. */
export function titleLabelFilter(query?: string | null): ((title: string) => boolean) | undefined {
    const text = query && foldAccents(query.trim());
    if (!text) return;
    const first = firstLetter.exec(text)?.[0];
    const last = lastLetter.exec(text)?.[0];
    const isLabel = (letter?: string) => letter && letter !== 'a' && letter !== 'y'
        && letter.toLowerCase() !== letter.toUpperCase();
    const left = isLabel(first) ? '(?<!' + wordCharacter + ')' : '';
    const right = isLabel(last) ? '(?!' + wordCharacter + ')' : '';
    if (!left && !right) return;
    const literal = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(left + literal + right, 'iu');
    return title => pattern.test(foldAccents(title));
}

/** Inclusive publication-year matching; unknown years never satisfy a bound. */
export function matchesPublicationYear(
    date: unknown,
    min?: number | null,
    max?: number | null,
): boolean {
    if (min == null && max == null) return true;
    const match = String(date ?? '').match(/\b(\d{4})\b/);
    const year = match ? Number(match[1]) : 0;
    return (
        year > 0 && (min == null || year >= min) && (max == null || year <= max)
    );
}

/** Match name tokens within one creator, including institutional creators. */
export function matchesCreatorName(
    creators: { firstName?: string; lastName?: string; name?: string }[],
    query: string,
): boolean {
    const tokens = query
        .toLowerCase()
        .trim()
        .split(/[\s,]+/)
        .filter(Boolean);
    return (
        tokens.length > 0 &&
        creators.some((creator) => {
            const name =
                `${creator.firstName ?? ''} ${creator.lastName ?? creator.name ?? ''}`.toLowerCase();
            return tokens.every((token) => name.includes(token));
        })
    );
}
