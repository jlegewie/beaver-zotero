// What may not touch an edge of the phrase. A single letter ("Vitamin D") or a
// small Roman numeral ("Volume II") is a label: a digit may follow it ("D3"),
// but not precede it ("3D"). A numeral may also take one subtype letter, a-d or
// α-δ ("Stage IIIB"), except VI, where VI + a is the word "via". Uncased text can
// touch a label ("Cの効果"). Other words can sit inside a longer one ("p53" in
// "TP53"), as long as no number is split.
// Numerals with L, C, D or M are mostly abbreviations ("CD", "MI").
const romanNumeral = /^X{0,3}(IX|IV|V?I{0,3})$/i;

function continuation(word: string, edge: 'left' | 'right'): string | undefined {
    if (!word || word === 'a' || word === 'y') return;
    const isNumeral = romanNumeral.test(word);
    if (isNumeral || /^\p{Cased_Letter}$/u.test(word)) {
        if (edge === 'left') return '[\\p{Cased_Letter}\\p{N}]';
        return (isNumeral && !/^vi$/i.test(word) ? '(?![a-dα-δ](?!\\p{Cased_Letter}))' : '') + '\\p{Cased_Letter}';
    }
    if ((edge === 'left' ? /^\p{Nd}/u : /\p{Nd}$/u).test(word)) return '\\p{Nd}';
}

// Inline formatting doesn't split a word. Older hosts lack normalizeForSearch.
const formatting = /<\/?(?:i|b|sub|sup)>|<span (?:style="font-variant:small-caps;"|class="nocase")>|<\/span>/gi;

function normalize(text: string): string {
    const internal = Zotero.Utilities.Internal as { normalizeForSearch?: (value: string) => string };
    return internal?.normalizeForSearch?.(text)
        ?? text.replace(formatting, '').normalize('NFKD').replace(/\p{M}+/gu, '');
}

// Check the boundaries at the matching occurrence. Another label elsewhere
// in the title cannot turn "Atlas Volume III" into a hit for "Atlas Volume II".
function labelPattern(phrase: string): RegExp | undefined {
    // Detect labels before Zotero lowercases A/Y or folds Roman numerals.
    const text = phrase.replace(formatting, '').normalize('NFKC');
    // Only the run touching each edge needs a boundary. In "卷6" that is
    // the 6 on the right, in "COVID19感染" only COVID19 on the left.
    const left = continuation(text.match(/^[\p{Cased_Letter}\p{Nd}]+/u)?.[0] ?? '', 'left');
    const right = continuation(text.match(/(?<![\p{Cased_Letter}\p{Nd}])[\p{Cased_Letter}\p{Nd}]+$/u)?.[0] ?? '', 'right');
    if (!left && !right) return;
    const literal = normalize(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp((left ? '(?<!' + left + ')' : '') + literal + (right ? '(?!' + right + ')' : ''), 'iu');
}

export function titleLabelFilter(query?: string | null): ((title: string) => boolean) | undefined {
    const pattern = query && labelPattern(query.trim());
    if (pattern) return title => pattern.test(normalize(title));
}

/** Check labels before a different volume or part can win duplicate selection. */
export function titleTermFilter(terms?: string[]): ((title: string) => boolean) | undefined {
    const patterns = terms?.map(labelPattern).filter((p): p is RegExp => !!p);
    if (!patterns?.length) return;
    return title => {
        // Neither the s in "trader's" nor the l in "l'art" is a label.
        const text = normalize(title)
            .replace(/(?<=[\p{L}\p{N}])['’‘ʼ`]\p{L}(?![\p{L}\p{N}])/gu, '')
            .replace(/(?<![\p{L}\p{N}])\p{L}['’‘ʼ`](?=[\p{L}\p{N}]{2})/gu, '');
        return patterns.every(pattern => pattern.test(text));
    };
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
