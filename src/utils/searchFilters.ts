// Only the ends of a literal substring can run into another word. Check the
// boundary at that occurrence, so "Hepatitis Care with vitamin C" is not a hit.
const wordCharacter = String.raw`[\p{L}\p{N}\p{M}]`;
const firstLetter = new RegExp('^\\p{L}(?!' + wordCharacter + ')', 'u');
const lastLetter = new RegExp('(?<!' + wordCharacter + ')\\p{L}$', 'u');

// A label can touch uncased text ("Cの効果"), but not another cased letter
// or a number ("Care", "C4").
const labelContinuation = String.raw`[\p{Cased_Letter}\p{N}]`;

const accents = new RegExp('\\p{M}+', 'gu');
const foldAccents = (text: string) => text.normalize('NFD').replace(accents, '');

/** Extra checks for standalone letters in a Zotero title substring search. */
export function titleLabelFilter(query?: string | null): ((title: string) => boolean) | undefined {
    const phrase = query?.trim();
    if (!phrase) return;
    // Detect labels before Zotero lowercases A/Y. Keep marks in the phrase
    // itself so Zotero can normalize it the same way as the title.
    const labelText = foldAccents(phrase);
    const first = firstLetter.exec(labelText)?.[0];
    const last = lastLetter.exec(labelText)?.[0];
    const isLabel = (letter?: string) => letter && letter !== 'a' && letter !== 'y'
        && letter.toLowerCase() !== letter.toUpperCase();
    const left = isLabel(first) ? '(?<!' + labelContinuation + ')' : '';
    const right = isLabel(last) ? '(?!' + labelContinuation + ')' : '';
    if (!left && !right) return;
    const internal = Zotero.Utilities.Internal as { normalizeForSearch?: (value: string) => string };
    const normalize = internal?.normalizeForSearch ?? foldAccents;
    const literal = normalize(phrase).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(left + literal + right, 'iu');
    return title => pattern.test(normalize(title));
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
