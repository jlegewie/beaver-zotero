/**
 * Inputs of the kind trees, one row per heading: is it a heading with a level,
 * the document's title, or none? Style and place, the style's standing in the
 * document, the form of the text, whether it comes back elsewhere, and what the
 * rules and the contents page say.
 */

import type { Entry } from "./entries";
import { ANY_DIGIT, BETWEEN_NAMES, isCaptionOrLeaders, KEYWORDS, PARTICLES, SMALL_WORDS, TEXT } from "./patterns";
import { count, length, pattern, slice, stripChars, words } from "./python";
import { middle, NOT_A_HEADING, PAGE_BOTTOM, PAGE_TOP, prominence, TITLE } from "./rules";
import type { HeadingView } from "./view";

/** Column names, in order. */
export const KIND_COLUMNS = [
    "score", "size", "size_ratio", "bold", "italic", "caps", "centered", "style_share", "style_count", "size_of_max",
    "size_of_median", "prominence_rank", "left", "width", "y", "at_top", "at_bottom", "page", "page_share", "log_pages",
    "words", "chars", "digit_share", "ends_colon", "ends_stop", "ends_open", "starts_lower", "trailing_number", "text_doubt",
    "single_letter", "scheme", "number_depth", "number_last", "role", "contents_heading", "text_pages", "text_before",
    "text_after", "same_as_previous", "page_entries", "page_order", "page_recurs", "since_contents", "space_before",
    "space_after", "previous_same_style", "next_same_style", "largest_in_front", "size_to_next", "rule_none", "rule_title",
    "rule_level",
    "symbols_only", "label_word", "meta_word", "see_also", "continued", "small_words", "capitalized_share", "name_like",
    "initials", "commas", "year", "brackets", "latin_share", "mean_word", "same_as_largest", "short_form_pages",
    "pattern_count", "pattern_share", "after_same_look", "follows_look", "follows_gap", "before_look", "lone_number",
    "evidence:near_repeats", "evidence:near_repeats_share", "evidence:contents_known", "evidence:in_contents",
    "evidence:on_contents_page", "evidence:before_contents", "evidence:style_in_contents",
] as const;

const SCHEMES: readonly string[] = ["decimal", "appendix", "roman", "letter", "lower_roman", "lower_letter", "cjk", "word"];

/** The number's scheme as a column. */
export const schemeIndex = ({ numbering }: Entry): number => (numbering ? SCHEMES.indexOf(numbering.scheme) : -1);

/** Pages counted as the document's front. */
const FRONT = 3;
/** Running heads of scans differ by a letter or two: a shared start or end of this length is enough. */
const NEAR_LENGTH = 8;

const ENDS_COLON = /[:：]$/u;
const ENDS_STOP = /[.。!?？]$/u;
const ENDS_OPEN = /[,\-–，、;]$/u;
const STARTS_LOWER = /^\p{Lowercase}/u;
const STARTS_UPPER = /^\p{Uppercase}/u;
const OPENS = /^(?:[([（]|$)/u;
const CLOSES = /(?:[)\]）]|^)$/u;
const LETTER = /\p{L}/u;
const LETTERS = /\p{L}/gu;
const LATIN = /^[\0-\u024f]$/u;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;
const WORD_GAP = pattern("[\\s/]+");

export const endsWithColon = (text: string): boolean => ENDS_COLON.test(text);

const matches = (text: string, all: RegExp): number => text.match(all)?.length ?? 0;

/** All letters with case are capitals, and there is one. */
const isUpper = (text: string): boolean => /\p{Uppercase}/u.test(text) && !/[\p{Lowercase}\p{Lt}]/u.test(text);

/** People: every part between commas and "and" is two to four capitalized words. */
function isNameLike(text: string): boolean {
    if (matches(text, ANY_DIGIT) > 0 || isUpper(text)) return false;
    return stripChars(text, " .*†‡").split(BETWEEN_NAMES).every((part) => {
        const names = words(part);
        if (names.length < 2 || names.length > 4) return false;
        return names.every((name) => {
            const lower = name.toLowerCase();
            const particle = PARTICLES.has(lower);
            return particle || (STARTS_UPPER.test(name) && !SMALL_WORDS.has(lower));
        });
    });
}

/**
 * Headings whose kind needs no model. The value is null for none, or the entry
 * whose kind it shares unless that is a level: a title printed again is still a
 * title.
 */
export function settledKinds({ entries, bare }: HeadingView): Map<number, number | null> {
    const settled = new Map<number, number | null>();
    entries.forEach(({ text, normalized }, i) => {
        if (i > 0 && normalized.codes.length > 3 && normalized.text === entries[i - 1].normalized.text) settled.set(i, i - 1);
        else if (KEYWORDS.has(bare[i]) || isCaptionOrLeaders(text) || !LETTER_OR_NUMBER.test(text)) settled.set(i, null);
    });
    return settled;
}

const push = <K, V>(map: Map<K, V[]>, key: K, value: V): void => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
};
const add = <K, V>(map: Map<K, Set<V>>, key: K, value: V): void => {
    const set = map.get(key);
    if (set) set.add(value);
    else map.set(key, new Set([value]));
};

/** What usually stands next to each look; "" is the page's edge. */
class Neighbors {
    private readonly counts = new Map<string, Map<string, number>>();

    add(look: string, neighbor: string): void {
        let counts = this.counts.get(look);
        if (!counts) this.counts.set(look, (counts = new Map()));
        count(counts, neighbor);
    }

    /** Share of the most usual other look; below 0 if that is the page's edge. */
    usual(look: string): number {
        let total = 0;
        let most = 0;
        const counts = this.counts.get(look);
        if (!counts) return 0;
        for (const [neighbor, n] of counts) {
            total += n;
            if (neighbor !== look && n > most) most = n;
        }
        if (most === 0) return 0;
        return (counts.get("") === most ? -most : most) / total;
    }
}

/** One row per heading, columns `KIND_COLUMNS`; a missing value is NaN. */
export function kindInputs(view: HeadingView, pageCount: number): number[][] {
    const { entries, bare, masked, looks, rules, paths, forms, pages } = view;
    const n = entries.length;
    if (n === 0) return [];
    const styles = new Map<string, number>();
    const textAt = new Map<string, number[]>();
    /** Place among the headings of the same text. */
    const textPlace: number[] = [];
    const firstWords: string[] = [];
    const patternCount = new Map<string, number>();
    const patternPages = new Map<string, Set<number>>();
    const starts = new Map<string, Set<number>>();
    const ends = new Map<string, Set<number>>();
    const near = masked.map((text) => (length(text) >= NEAR_LENGTH ? [slice(text, 0, NEAR_LENGTH), slice(text, -NEAR_LENGTH)] : null));
    const styleInContents = new Map<string, number>();
    let largest = -1;
    entries.forEach((e, i) => {
        count(styles, e.style);
        textPlace.push(textAt.get(bare[i])?.length ?? 0);
        push(textAt, bare[i], i);
        const key = `${stripChars((words(e.text)[0] ?? "").toLowerCase(), ".:")}|${e.style}`;
        firstWords.push(key);
        count(patternCount, key);
        add(patternPages, key, e.page);
        const ends_ = near[i];
        if (ends_) {
            add(starts, ends_[0], e.page);
            add(ends, ends_[1], e.page);
        }
        if (view.inContents.has(i)) count(styleInContents, e.style);
        if (e.page < FRONT && (largest < 0 || e.size > entries[largest].size)) largest = i;
    });
    const above = new Neighbors();
    const below = new Neighbors();
    const gaps = new Map<string, number[]>();
    for (let i = 1; i < n; i++) {
        const same = entries[i - 1].page === entries[i].page;
        above.add(looks[i], same ? looks[i - 1] : "");
        below.add(looks[i - 1], same ? looks[i] : "");
        if (same) push(gaps, looks[i], entries[i].bbox[1] - entries[i - 1].bbox[3]);
    }
    /** What a look says alike for all its headings. */
    const ofLook = new Map<string, { above: number; gap: number; below: number }>();
    for (const look of looks) {
        if (ofLook.has(look)) continue;
        const sorted = gaps.get(look)?.sort((a, b) => a - b);
        ofLook.set(look, { above: above.usual(look), gap: sorted ? sorted[sorted.length >> 1] : NaN, below: below.usual(look) });
    }
    const textPages = new Map<string, number>();
    for (const [text, at] of textAt) textPages.set(text, new Set(at.map((i) => entries[i].page)).size);
    const recurs = new Map<number, number>();
    for (const [page, on] of pages) {
        const last = on[on.length - 1];
        recurs.set(page, on.filter((i) => textAt.get(bare[i])!.at(-1)! > last).length / on.length);
    }
    const sizes = entries.map((e) => e.size).sort((a, b) => a - b);
    const medianSize = sizes[n >> 1] || 1;
    const largestSize = sizes[n - 1] || 1;
    const ranks = new Map([...new Set(entries.map(prominence))].sort((a, b) => b - a).map((p, k) => [p, k]));
    const contentsPages = new Set(view.contents.reliable ? view.contents.pages : []);
    const known = contentsPages.size > 0;
    const firstContentsPage = Math.min(...contentsPages);
    const logPages = Math.log(Math.max(1, pageCount));
    let contentsHeadingPage = NaN;
    let onPage = 0;
    return entries.map((e, i) => {
        const { text, numbering, bbox } = e;
        const before = i > 0 ? entries[i - 1] : undefined;
        const after = entries[i + 1];
        onPage = before?.page === e.page ? onPage + 1 : 0;
        const page = pages.get(e.page)!;
        const isContents = TEXT.contents.test(text);
        if (isContents) contentsHeadingPage = e.page;
        const y = middle(e);
        const chars = length(text);
        const path = paths[i];
        const look = ofLook.get(looks[i])!;
        const repeats = textAt.get(bare[i])!.length;

        const rest = numbering ? slice(text, length(numbering.text)) : text;
        const parts = rest.split(WORD_GAP).filter((word) => LETTER.test(word));
        let small = 0;
        let capital = 0;
        let partChars = 0;
        for (const word of parts) {
            if (SMALL_WORDS.has(stripChars(word, ".,;:()[]«»„“”\"'’").toLowerCase())) small++;
            if (STARTS_UPPER.test(stripChars(word, "(\"'“„«", true, false))) capital++;
            partChars += length(word);
        }
        const letters = text.match(LETTERS) ?? [];
        const digits = matches(text, ANY_DIGIT);
        const top = largest >= 0 ? bare[largest] : "";
        const ends_ = near[i];
        const nearRepeats = ends_ ? Math.max(starts.get(ends_[0])!.size, ends.get(ends_[1])!.size) : 0;
        return [
            e.score ?? NaN, e.size, e.sizeRatio ?? NaN, +e.bold, +e.italic, +e.caps, +e.centered,
            styles.get(e.style)! / n, styles.get(e.style)!, e.size / largestSize, e.size / medianSize,
            ranks.get(prominence(e))!, bbox[0], bbox[2] - bbox[0], y, +(y < PAGE_TOP), +(y > PAGE_BOTTOM),
            e.page, e.page / Math.max(1, pageCount), logPages,
            words(text).length, chars, digits / Math.max(1, chars),
            +ENDS_COLON.test(text), +ENDS_STOP.test(text), +ENDS_OPEN.test(text), +STARTS_LOWER.test(text),
            +TEXT.trailingNumber.test(text), +isCaptionOrLeaders(text),
            +(length(bare[i]) <= 1 && !numbering), schemeIndex(e),
            path.length, path.length > 0 ? path[path.length - 1] : -1,
            +TEXT.matter.test(text), +isContents,
            textPages.get(bare[i])!, textPlace[i], repeats - 1 - textPlace[i],
            +(i > 0 && bare[i] !== "" && bare[i] === bare[i - 1]),
            page.length, onPage, recurs.get(e.page)!, e.page - contentsHeadingPage,
            onPage > 0 ? bbox[1] - before!.bbox[3] : NaN,
            onPage + 1 < page.length ? after.bbox[1] - bbox[3] : NaN,
            +(before?.style === e.style), +(after?.style === e.style),
            +(e.page < FRONT && e.size === entries[largest].size),
            after?.size ? e.size / after.size : NaN,
            +(rules[i] === NOT_A_HEADING), +(rules[i] === TITLE), Math.max(0, rules[i]),

            +(letters.length === 0 && digits === 0),
            +TEXT.label.test(text), +TEXT.publication.test(text), +TEXT.seeAlso.test(text), +TEXT.continued.test(text),
            small, capital / Math.max(1, parts.length),
            +(!numbering && isNameLike(rest)), +TEXT.initials.test(rest), rest.split(",").length - 1, +TEXT.year.test(rest),
            +(OPENS.test(text) && CLOSES.test(text)),
            letters.length > 0 ? letters.filter((c) => LATIN.test(c)).length / letters.length : NaN,
            parts.length > 0 ? partChars / parts.length : NaN,
            +(largest >= 0 && i !== largest && bare[i] !== "" && (top.includes(bare[i]) || bare[i].includes(top))),
            patternPages.get(firstWords[i])!.size, patternCount.get(firstWords[i])!, patternCount.get(firstWords[i])! / n,
            +(i > 0 && looks[i - 1] === looks[i]), look.above, look.gap, look.below, +forms[i].alone,

            nearRepeats, nearRepeats / pages.size,
            +known, known ? +view.inContents.has(i) : NaN, known ? +contentsPages.has(e.page) : NaN,
            known ? +(e.page < firstContentsPage) : NaN,
            known ? (styleInContents.get(e.style) ?? 0) / styles.get(e.style)! : NaN,
        ];
    });
}
