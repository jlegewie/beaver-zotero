/**
 * Margin Filter
 *
 * Handles margin-based filtering of text content:
 * 1. Simple filtering: Exclude content entirely within margin thresholds
 * 2. Smart filtering: Identify and remove repeating elements in margin zones
 */

import type {
    BoundingBox,
    RawPageData,
    RawLine,
    RawStyleRun,
    MarginSettings,
    MarginPosition,
    MarginElement,
    MarginAnalysis,
    RemovalCandidate,
    MarginRemovalResult,
    TextStyle,
} from "@beaver/agent-core/extract/types";
import type { PageNumberObservation } from "./derivedPageLabels";
import { bboxHeight } from "@beaver/agent-core/extract/types";
import { pdfLog, isAnalyzerLoggingEnabled } from "./logging";
import { StyleAnalyzer } from "./StyleAnalyzer";
import { CURRENT_PDF_EXTRACTION_PRESET } from "./schema/presets";

// ============================================================================
// Page Number Detection — multilingual prefixes, anchored parser
// ============================================================================

/** Lowercase prefix words for "page" across major languages. */
const PAGE_WORDS = [
    "page", "página", "pagina", "seite", "strona",
    "страница", "sayfa", "صفحة", "ページ", "페이지",
];

/** Pre-escaped abbreviations (already regex fragments — note `\.`). */
const PAGE_ABBREVS = ["p\\.", "pp\\.", "pág\\.", "pag\\.", "str\\.", "стр\\."];

/**
 * Bare-connector list: word connectors ("of", "de", "von", "di", "van", "из")
 * and "/". NO hyphens — those would parse "2024-05" / "2025-06" as page
 * numbers and form a strictly increasing sequence, causing date and
 * ISO-range strings in margins to be falsely flagged.
 */
const BARE_CONNECTOR_WORDS = ["of", "de", "von", "di", "van", "из", "/"];

/**
 * Prefix-anchored connector list: allows hyphens because the prefix word
 * (page/seite/p./...) is the strong signal that disambiguates from dates.
 */
const PREFIX_CONNECTOR_WORDS = [...BARE_CONNECTOR_WORDS, "-", "—", "–"];

const PAGE_PREFIX_RE = [...PAGE_WORDS, ...PAGE_ABBREVS].join("|");
const BARE_CONNECTOR_RE = BARE_CONNECTOR_WORDS
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
const PREFIX_CONNECTOR_RE = PREFIX_CONNECTOR_WORDS
    .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");

/**
 * Middle-dot characters that wrap page numbers in Chinese journals
 * (e.g. `·2466·`, `・100・`, `‧42‧`). Single source of truth for the
 * matcher and the parser below.
 *
 * - U+00B7 MIDDLE DOT (Latin / common in Chinese typesetting)
 * - U+30FB KATAKANA MIDDLE DOT
 * - U+2027 HYPHENATION POINT
 */
const MIDDOT_CHARS = "·・‧";
const MIDDOT_WRAPPED_RE = new RegExp(
    `^[${MIDDOT_CHARS}]\\s*\\d+\\s*[${MIDDOT_CHARS}]$`,
    "u",
);
const PARSE_MIDDOT_WRAPPED = new RegExp(
    `^[${MIDDOT_CHARS}]\\s*(\\d+)\\s*[${MIDDOT_CHARS}]$`,
    "u",
);

/**
 * Bare-Roman gatekeeper pattern. Permissive (accepts e.g. "iiii", "vx"); the
 * strict Roman validator (`ROMAN_RE` below) rejects malformed strings inside
 * `parseRoman`, so anything that survives both into `pageNumberElements` is
 * a real Roman page number. Reused by `isBareRoman` so script-bucketing in
 * `identifyElementsToRemove` matches the same shape the gatekeeper recognized.
 */
const BARE_ROMAN_RE = /^[ivxlcdm]+$/iu;

/** Patterns the gatekeeper accepts. Always run on digit-normalized text. */
const PAGE_NUMBER_PATTERNS: RegExp[] = [
    /^\d+$/u,
    new RegExp(`^(?:${PAGE_PREFIX_RE})\\s*\\d+$`, "iu"),
    new RegExp(`^\\d+\\s*(?:${BARE_CONNECTOR_RE})\\s*\\d+$`, "iu"),
    new RegExp(
        `^(?:${PAGE_PREFIX_RE})\\s*\\d+\\s*(?:${PREFIX_CONNECTOR_RE})\\s*\\d+$`,
        "iu",
    ),
    /^第\s*\d+\s*(?:页|頁)$/u,
    /^\d+\s*(?:页|頁|쪽|ページ)$/u,
    MIDDOT_WRAPPED_RE,
    BARE_ROMAN_RE,
];

// Parser-specific regexes (anchored, with capture groups). Same source of
// truth (PAGE_PREFIX_RE / *_CONNECTOR_RE), so patterns and parser stay in
// lockstep.
const PARSE_PREFIX_RANGE_RE = new RegExp(
    `^(?:${PAGE_PREFIX_RE})\\s*(\\d+)\\s*(?:${PREFIX_CONNECTOR_RE})\\s*(\\d+)$`,
    "iu",
);
const PARSE_PREFIX_RE = new RegExp(`^(?:${PAGE_PREFIX_RE})\\s*(\\d+)$`, "iu");
const PARSE_RANGE_RE = new RegExp(
    `^(\\d+)\\s*(?:${BARE_CONNECTOR_RE})\\s*(\\d+)$`,
    "iu",
);
const PARSE_CJK_WRAPPED = /^第\s*(\d+)\s*(?:页|頁)$/u;
const PARSE_CJK_SUFFIX = /^(\d+)\s*(?:页|頁|쪽|ページ)$/u;

// Roman numerals — bounded to a practical preface range. A full parser up to
// 3999 would let stray single-letter glyphs (C, D, M) become valid page
// numbers.
const ROMAN_RE = /^M{0,3}(?:CM|CD|D?C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})$/i;
const ROMAN_VALUES: Record<string, number> = {
    M: 1000, D: 500, C: 100, L: 50, X: 10, V: 5, I: 1,
};
const ROMAN_MAX = 50;

function parseRoman(text: string): number | null {
    const upper = text.toUpperCase();
    if (!upper || !ROMAN_RE.test(upper)) return null;
    let total = 0;
    for (let i = 0; i < upper.length; i++) {
        const cur = ROMAN_VALUES[upper[i]];
        const next = ROMAN_VALUES[upper[i + 1]];
        total += next && next > cur ? -cur : cur;
    }
    return total > ROMAN_MAX ? null : total;
}

/**
 * Fold full-width / superscript / compatibility digits via NFKC, then map
 * common non-Latin script digits to ASCII. NOT a full \p{Nd} fold — only
 * the scripts listed here.
 */
const DIGIT_ZERO_BASES = [
    0x0660, // Arabic-Indic
    0x06F0, // Extended Arabic-Indic (Persian)
    0x0966, // Devanagari
    0x09E6, // Bengali
    0x0E50, // Thai
];

const NON_ASCII_RE = /\P{ASCII}/u;

export function normalizeDigits(text: string): string {
    // NFKC leaves ASCII as it is, and every digit mapped below is non-ASCII.
    if (!NON_ASCII_RE.test(text)) return text;
    const nfkc = text.normalize("NFKC");
    return nfkc.replace(/[٠-٩۰-۹०-९০-৯๐-๙]/g,
        (ch) => {
            const code = ch.codePointAt(0)!;
            for (const base of DIGIT_ZERO_BASES) {
                if (code >= base && code <= base + 9) return String(code - base);
            }
            return ch;
        });
}

function isPageNumberPattern(text: string): boolean {
    const cleaned = normalizeDigits(text).trim().toLowerCase();
    if (!cleaned) return false;
    return PAGE_NUMBER_PATTERNS.some((pattern) => pattern.test(cleaned));
}

/**
 * The page number a margin text gives ("12", "p. 12", "12 of 30", "xii", "第 12 页"),
 * or null when it gives none.
 */
export function parsePageNumber(text: string): number | null {
    const cleaned = normalizeDigits(text).trim().toLowerCase();
    if (!cleaned) return null;

    if (/^\d+$/u.test(cleaned)) return parseInt(cleaned, 10);

    // Prefix + range first (more specific), so the prefix branch doesn't
    // anchor on "page 3" of a "page 3 of 13" string.
    const prefixRange = cleaned.match(PARSE_PREFIX_RANGE_RE);
    if (prefixRange) return parseInt(prefixRange[1], 10);

    const prefix = cleaned.match(PARSE_PREFIX_RE);
    if (prefix) return parseInt(prefix[1], 10);

    // Bare range: "X of Y" / "X/Y" — return X (the changing component).
    const range = cleaned.match(PARSE_RANGE_RE);
    if (range) return parseInt(range[1], 10);

    const cjkWrapped = cleaned.match(PARSE_CJK_WRAPPED);
    if (cjkWrapped) return parseInt(cjkWrapped[1], 10);

    const cjkSuffix = cleaned.match(PARSE_CJK_SUFFIX);
    if (cjkSuffix) return parseInt(cjkSuffix[1], 10);

    const middot = cleaned.match(PARSE_MIDDOT_WRAPPED);
    if (middot) return parseInt(middot[1], 10);

    return parseRoman(cleaned);
}

/**
 * True when the cleaned text is a bare Roman page number (e.g. "iii", "iv").
 * Uses the same digit-normalization + trim + lowercase pipeline as the rest
 * of the page-number classifiers so callers can pass raw element text.
 *
 * Used to split parser-only page-number candidates by numeral system before
 * the increasing-sequence check, so a Roman preface followed by an Arabic
 * body (the standard dissertation / book layout) is recognized as two
 * sequences instead of one non-monotone list.
 */
function isBareRoman(text: string): boolean {
    const cleaned = normalizeDigits(text).trim().toLowerCase();
    if (!cleaned) return false;
    return BARE_ROMAN_RE.test(cleaned);
}

/**
 * Templating gate: true only for forms with a non-numeric structural anchor
 * (a page word or CJK page marker). Bare digits, bare romans, and bare
 * connector forms are excluded — they rely on the sequence-detection path
 * (which checks values strictly increase across pages).
 */
function isStructuredPageNumber(text: string): boolean {
    const cleaned = normalizeDigits(text).trim().toLowerCase();
    if (!cleaned) return false;
    if (PARSE_PREFIX_RANGE_RE.test(cleaned)) return true;
    if (PARSE_PREFIX_RE.test(cleaned)) return true;
    if (PARSE_CJK_WRAPPED.test(cleaned)) return true;
    if (PARSE_CJK_SUFFIX.test(cleaned)) return true;
    if (PARSE_MIDDOT_WRAPPED.test(cleaned)) return true;
    return false;
}

/**
 * Replace digit runs with a sentinel so paginated headers ("Page 1",
 * "Page 2", …) collapse to a single template key. Operates on
 * digit-normalized text so "page １" and "page 1" share a template.
 */
/**
 * Key for matching joined rows with their digits aside: rows that carry
 * text, and a single number with its ornaments ("-119 -", "— 5 —"). Rows of
 * several bare numbers (table values, figure ticks) would all share one
 * template, so they keep exact matching and are left to page-number
 * detection.
 */
function rowTemplateKey(text: string): string {
    const letters = text.match(/\p{L}/gu)?.length ?? 0;
    const numbers = normalizeDigits(text).match(/\d+/gu)?.length ?? 0;
    return letters >= 3 || numbers <= 1
        ? `tpl:${templateKey(text)}`
        : `txt:${normalizeText(text)}`;
}

function templateKey(text: string): string {
    return normalizeDigits(text).trim().toLowerCase().replace(/\d+/gu, "§N");
}

function isIncreasingSequence(numbers: number[]): boolean {
    if (numbers.length < 2) return false;
    for (let i = 1; i < numbers.length; i++) {
        if (numbers[i] <= numbers[i - 1]) {
            return false;
        }
    }
    return true;
}

type PageNumberEntry = { el: MarginElement; value: number };

/** A bare number or Roman numeral, as the edge word of a margin line. */
const EDGE_PAGE_NUMBER_RE = /^(?:\d{1,5}|[ivxlcdm]+|[IVXLCDM]+)$/u;

/** A number between dashes ("- 112 -"). */
const DASH_WRAPPED_RE = /^[-–—]\s*(\d{1,5})\s*[-–—]$/u;

/** A number set with spaces between its digits ("2 1"). */
const SPACED_DIGITS_RE = /^\d(?:\s+\d){1,4}$/u;

/**
 * A letter-spaced number between two middle dots or two dashes ("· 9 3 ·",
 * "— 1 0 0 —"), the marks `MIDDOT_WRAPPED_RE` and `DASH_WRAPPED_RE` accept.
 * A fullwidth hyphen ("－") is a hyphen once digits are normalized.
 */
const WRAPPED_SPACED_DIGITS_RES = [MIDDOT_CHARS, "-–—"].map((marks) => new RegExp(
    `^([${marks}])\\s*(\\d(?:\\s+\\d){1,4})\\s*([${marks}])$`,
    "u",
));

/** Ems a number's two wrapping marks take, with the space that sets each off. */
const WRAPPING_MARKS_EMS = 3;

/**
 * A page number after one letter ("S12", "e3", "F358"). Not after a letter
 * a scan's text layer reads for a digit (I, i, l, T, t for 1; O, o for 0):
 * "I3" for 13, "T53" for 153.
 */
const LETTER_FOLIO_RE = /^([A-HJ-NP-SU-Za-hjkmnp-su-z])(\d{1,5})$/u;

/**
 * A page number after an article number and a hyphen or colon ("014105-3",
 * "212:3"). Not after a point: "4.2" is as often a section number, and a
 * table of contents lists them one after another.
 */
const COMPOUND_FOLIO_RE = /^(\d{1,7}[-–:])(\d{1,4})$/u;

/**
 * A year and month ("2024-01", "2024-1"), which a dated sheet prints, not a
 * folio. An article number in that range with a counter up to 12 reads the
 * same and is given up with it.
 */
const YEAR_MONTH_RE = /^(?:1[89]|20)\d{2}[-–](?:0?[1-9]|1[0-2])$/u;

/**
 * What separates the words of a header or footer row: white space, a bar
 * ("Page | 3"), and U+FFFD, which a text layer gives for a glyph it cannot
 * map to a character, most often the space between a folio and its
 * running head ("-\uFFFD1\uFFFD-", "x\uFFFDACKNOWLEDGMENTS").
 */
const ROW_WORD_SEPARATOR_RE = /[\s|\uFFFD]+/u;

/** A row whose last word follows a letter and a space, with no separator between. */
const CAPTIONED_TAIL_RE = /\p{L}[\s\uFFFD]+[^\s|\uFFFD]+$/u;

/**
 * Whether `text` names itself a page number ("Page 3", "p. 3", "第3页",
 * "·12·", "Page 3 of 12", "3 of 12", "3/12"), unlike a bare numeral, which
 * can be a year or a chapter number.
 */
export function isPageCounter(text: string): boolean {
    if (isStructuredPageNumber(text)) return true;
    // A bare counter ("3 of 12", "3/12") counts when the page is within
    // the total.
    const counter = parseCounter(text);
    return !!counter && counter.page >= 1 && counter.page <= counter.total;
}

/**
 * The page and total of a counter ("3 of 12", "3/12", "Page 3 of 12",
 * "Seite 3 von 12"), or `null`. Same connectors as page-number removal.
 */
export function parseCounter(text: string): { page: number; total: number } | null {
    const cleaned = normalizeDigits(text).trim().toLowerCase();
    const match = cleaned.match(PARSE_PREFIX_RANGE_RE) ?? cleaned.match(PARSE_RANGE_RE);
    return match ? { page: parseInt(match[1], 10), total: parseInt(match[2], 10) } : null;
}

/**
 * The page number `text` prints ("12", "Page 12", "xiv", "·12·", "S12"),
 * or `null` when the text is not page-number shaped. `roman` marks a bare
 * Roman numeral, `prefix` the printed text before a prefixed folio's number
 * (see `parsePrefixedFolio`).
 */
export function parsePrintedPageNumber(text: string): { value: number; roman: boolean; prefix?: string } | null {
    const dashed = parseDashWrapped(text);
    if (dashed !== null) return { value: dashed, roman: false };
    const folio = parsePrefixedFolio(text);
    if (folio) return { value: folio.value, roman: false, prefix: folio.prefix };
    if (!isPageNumberPattern(text)) return null;
    const value = parsePageNumber(text);
    return value === null ? null : { value, roman: isBareRoman(text) };
}

/**
 * A folio whose number follows a fixed prefix, or `null`: a letter
 * ("S12" in a supplement, "e3" on online-only pages, "F358") or an article
 * number and a separator ("014105-3", "212:3"). Only the
 * number advances with the pages; the prefix is part of the label. Read by
 * label derivation only, like `parseDashWrapped`.
 */
export function parsePrefixedFolio(text: string): { value: number; prefix: string } | null {
    // Longer than any folio either pattern accepts ("1234567-1234").
    const trimmed = text.trim();
    if (trimmed.length > 24) return null;
    return prefixedFolioWord(normalizeDigits(trimmed).trim());
}

/** `parsePrefixedFolio` of a word whose digits are already ASCII. */
function prefixedFolioWord(word: string): { value: number; prefix: string } | null {
    const match = word.match(LETTER_FOLIO_RE)
        ?? (YEAR_MONTH_RE.test(word) ? null : word.match(COMPOUND_FOLIO_RE));
    if (!match) return null;
    const value = parseInt(match[2], 10);
    return value >= 1 ? { value, prefix: match[1] } : null;
}

/**
 * A number between dashes ("- 112 -", "-119-", "— 7 —"), or `null`. Read
 * as a page number by label derivation only: margin removal does not use
 * it, so extracted text stays as it was.
 */
export function parseDashWrapped(text: string): number | null {
    const normalized = normalizeDigits(text);
    const spaced = normalized.includes("\uFFFD") ? normalized.replace(/\uFFFD/gu, " ") : normalized;
    const match = spaced.trim().match(DASH_WRAPPED_RE);
    return match ? parseInt(match[1], 10) : null;
}

/**
 * A letter-spaced row's number set solid ("2 1" → "21"), keeping a mark on
 * each side ("· 9 3 ·" → "·93·", "— 1 0 0 —" → "—100—") so that it reads
 * as the same folio printed solid would. `null` when the row is not one.
 * The row must be about as narrow as its digits set solid (`width` at most
 * one `fontSize` per digit, plus `WRAPPING_MARKS_EMS` for the marks): the
 * same page number printed at both ends of a footer ("4 … 4") is not one
 * number. A mark on one side only does not count. Like `parseDashWrapped`,
 * read by label derivation only.
 */
export function spacedRowNumber(text: string, width: number, fontSize: number): string | null {
    const normalized = normalizeDigits(text).trim();
    const fits = (ems: number) => fontSize > 0 && width <= ems * fontSize;
    // U+FFFD between the marks and the digits stands for a space, as in
    // `parseDashWrapped`. Without marks around them it may be any glyph.
    const marked = normalized.replace(/\uFFFD/gu, " ").trim();
    for (const re of WRAPPED_SPACED_DIGITS_RES) {
        const wrapped = marked.match(re);
        if (!wrapped) continue;
        const digits = wrapped[2].replace(/\s+/gu, "");
        return fits(digits.length + WRAPPING_MARKS_EMS) ? `${wrapped[1]}${digits}${wrapped[3]}` : null;
    }
    if (!SPACED_DIGITS_RE.test(normalized)) return null;
    const digits = normalized.replace(/\s+/gu, "");
    return fits(digits.length) ? digits : null;
}

/**
 * Largest size of a footnote marker relative to the text it leads. Page
 * numbers are set about as large as the running head beside them.
 */
const FOOTNOTE_MARKER_SIZE_RATIO = 0.7;

/** Leading numeral of a footnote line ("1", "12 See also"). */
const LEADING_NUMERAL_RE = /^\d{1,3}(?:\s|$)/u;

function styleRunSize(run: RawStyleRun): number {
    return run.exactSize ?? run.font.size;
}

/**
 * Whether `line` opens with a footnote marker: a numeral set clearly
 * smaller than the words right after it, either in the line itself (per
 * `styleRuns`) or in a line of `pageLines` that starts beside it. A footnote
 * area's markers step one per page as often as page numbers do.
 */
export function isFootnoteMarker(line: RawLine, pageLines: readonly RawLine[]): boolean {
    const text = normalizeDigits(line.text).trim();
    if (!LEADING_NUMERAL_RE.test(text)) return false;
    const runs = line.styleRuns;
    if (runs && runs.length > 1 && runs[0].letters === 0) {
        const textSize = Math.max(...runs.slice(1).filter(run => run.letters > 0).map(styleRunSize));
        if (styleRunSize(runs[0]) <= FOOTNOTE_MARKER_SIZE_RATIO * textSize) return true;
    }
    if (!/^\d+$/u.test(text)) return false;
    const size = line.font?.size ?? 0;
    if (!(size > 0)) return false;
    // Position and size first: the letter test is the costly one, and few
    // lines of a page start beside the numeral.
    return pageLines.some(other => {
        if (other === line || other.bbox.t >= line.bbox.b || line.bbox.t >= other.bbox.b) return false;
        const gap = other.bbox.l - line.bbox.r;
        const otherSize = other.font?.size;
        return gap >= -0.25 * size
            && otherSize > 0
            && gap <= otherSize
            && size <= FOOTNOTE_MARKER_SIZE_RATIO * otherSize
            && /\p{L}/u.test(other.text);
    });
}

/**
 * Whether a row's characters stand apart without forming words ("2 1 0 7 i
 * l"): broken-up text whose single digits repeat on a page by chance. A
 * letter-spaced number is caught as such (`spacedRowNumber`) before this.
 */
export function isScatteredRow(text: string): boolean {
    const words = normalizeDigits(text).trim().split(/[\s|]+/u).filter(Boolean);
    return words.length >= SCATTERED_MIN_CHARACTERS && words.every(word => [...word].length === 1);
}

/** Single characters that make a row or zone broken-up text. */
export const SCATTERED_MIN_CHARACTERS = 3;

/** The one place all single digits of broken-up text share. */
export const SCATTERED_PLACE: BoundingBox = { l: 0, t: 0, r: 0, b: 0, origin: "top-left" };

/** A line's em: its font size, or most of its height. */
export function emOf(line: RawLine): number {
    return line.font?.size > 0 ? line.font.size : 0.7 * (line.bbox.b - line.bbox.t);
}

/** Whether `inner` lies inside `outer`, give or take `slack` on each side. */
export function containsBox(outer: BoundingBox, inner: BoundingBox, slack = 1): boolean {
    return inner.l >= outer.l - slack && inner.r <= outer.r + slack
        && inner.t >= outer.t - slack && inner.b <= outer.b + slack;
}

/** Distance, in em, between two printings of a numeral that count apart. */
const DISTINCT_PLACE_EMS = 3;

/**
 * How many distinct places `boxes` mark: boxes whose centers lie within
 * `DISTINCT_PLACE_EMS` em of each other are one place. The pieces of one
 * number split into lines or glyphs ("9" and "9" of a spaced "99") are one
 * place; a fixed numeral and a page number at opposite ends of a footer are
 * two.
 */
export function distinctPlaces(boxes: readonly BoundingBox[], em: number): number {
    const reach = DISTINCT_PLACE_EMS * Math.max(em, 1);
    const places: { x: number; y: number }[] = [];
    for (const box of boxes) {
        const x = (box.l + box.r) / 2;
        const y = (box.t + box.b) / 2;
        if (!places.some((place) => Math.hypot(place.x - x, place.y - y) <= reach)) places.push({ x, y });
    }
    return places.length;
}

/**
 * Boxes for the ends of a row whose first and last word are the same
 * numeral ("16 Journal of Things 16"): one em at each end of `box`.
 */
export function rowEndBoxes(box: BoundingBox, em: number): BoundingBox[] {
    return [
        { ...box, r: Math.min(box.r, box.l + em) },
        { ...box, l: Math.max(box.l, box.r - em) },
    ];
}

function spacedElementNumber(el: MarginElement): string | null {
    return spacedRowNumber(el.text, el.bbox.r - el.bbox.l, el.line.font?.size ?? 0);
}

/**
 * Words of a header or footer row that may be its page number: its first
 * and last word when a bare number, a Roman numeral or a prefixed folio
 * ("644 R. Allen and A. Vignoles", "Page | 3", "Cell Reports 40 e2").
 * Digits come back ASCII. See `spacedRowNumber` for letter-spaced numbers.
 */
export function rowPageNumberWords(text: string): string[] {
    const ends = rowEndWords(text);
    const [first, last] = [ends[0], ends[ends.length - 1]];
    // A prefixed number that ends a row right after a word ("Figure S1",
    // "Table A1", "the inductor L2") is a caption's or a formula's label; a
    // folio ending a running foot follows a date or a separator
    // ("Supplement | S1"). U+FFFD stands for a space here.
    const captioned = ends.length > 1
        && CAPTIONED_TAIL_RE.test(normalizeDigits(text).trim());
    return [...new Set(ends)].filter((word) =>
        EDGE_PAGE_NUMBER_RE.test(word)
        || (prefixedFolioWord(word) !== null && !(captioned && word === last && word !== first)));
}

/**
 * A row's first and last word (one word when the row has one), digits
 * ASCII. The same word at both ends appears twice.
 */
export function rowEndWords(text: string): string[] {
    const words = normalizeDigits(text).trim().split(ROW_WORD_SEPARATOR_RE).filter(Boolean);
    if (words.length === 0) return [];
    return words.length === 1 ? [words[0]] : [words[0], words[words.length - 1]];
}

/**
 * Margin numerals that may be printed page numbers. Consumers group them by
 * `value - pageIndex` to tell page numbers from other numerals.
 *
 * - Every removed margin element shaped like a page number, whichever pass
 *   removed it. A long book's bare page numbers recur often enough for the
 *   repeat pass to take them ("2" on many pages) before the page-number
 *   passes see them, so the reason for removal is no guide.
 * - The candidate words of every other header or footer element
 *   (`rowPageNumberWords`, marked `edge`). A running head set as one line
 *   with its page number changes text on every page, so no removal pass
 *   takes it.
 *
 * `removalsByPage` is `identifyElementsToRemove`'s; `pages` are the analyzed
 * pages, whose lines tell footnote markers apart (`isFootnoteMarker`).
 */
export function pageNumberObservations(
    analysis: MarginAnalysis,
    removalsByPage: ReadonlyMap<number, ReadonlySet<string>>,
    pages: ReadonlyMap<number, RawPageData>,
): PageNumberObservation[] {
    const observations: PageNumberObservation[] = [];
    const seen = new Map<string, PageNumberObservation>();
    // Where each key is printed (see `distinctPlaces`). A row-end number is
    // also its row's edge word, so only the row places it.
    const places = new Map<string, { boxes: BoundingBox[]; em: number }>();
    // Zones whose text is broken into single characters (a letter-spaced
    // footer set glyph by glyph): their single digits count as one place.
    const singles = new Map<string, number>();
    for (const elements of analysis.elements.values()) {
        for (const el of elements) {
            if ([...el.text.trim()].length !== 1) continue;
            const zone = `${el.pageIndex}\u0000${el.position}`;
            singles.set(zone, (singles.get(zone) ?? 0) + 1);
        }
    }
    const observe = (el: MarginElement, text: string, edge: boolean, spaced = false, boxes = [el.bbox]) => {
        const printed = parsePrintedPageNumber(text);
        const value = printed?.value ?? parsePageNumber(text);
        if (value === null) return;
        const key = `${el.pageIndex}\u0000${el.position}\u0000${text}`;
        let place = places.get(key);
        if (!place) {
            place = { boxes: [], em: 0 };
            places.set(key, place);
        }
        const scattered = [...text].length === 1
            && (singles.get(`${el.pageIndex}\u0000${el.position}`) ?? 0) >= SCATTERED_MIN_CHARACTERS;
        if (!el.rowEndNumber) place.boxes.push(...(scattered ? [SCATTERED_PLACE] : boxes));
        place.em = Math.max(place.em, emOf(el.line));
        const existing = seen.get(key);
        if (existing) {
            // The same number seen twice (a running head's edge word and
            // its removed row-end number): removal is the stronger evidence.
            if (!edge) delete existing.edge;
            return;
        }
        const observation: PageNumberObservation = {
            pageIndex: el.pageIndex,
            value,
            text,
            roman: isBareRoman(text),
            ...(printed?.prefix ? { prefix: printed.prefix } : {}),
            position: el.position,
            bbox: el.bbox,
            em: emOf(el.line),
            ...(edge ? { edge } : {}),
            ...(spaced ? { spaced } : {}),
        };
        seen.set(key, observation);
        observations.push(observation);
    };
    // Letter-spaced page numbers ("2 1" for 21) arrive as one line per
    // digit: the joined row reads as the number, and its digits are also
    // collected one by one as row-end numbers. The last digit alone steps
    // with the page index until it wraps, so it must not count.
    const spacedRows = new Set<MarginElement>();
    const spacedRowsByPage = new Map<number, MarginElement[]>();
    for (const elements of analysis.elements.values()) {
        for (const el of elements) {
            if (el.rowEndNumber || !spacedElementNumber(el)) continue;
            spacedRows.add(el);
            const rows = spacedRowsByPage.get(el.pageIndex);
            if (rows) rows.push(el);
            else spacedRowsByPage.set(el.pageIndex, [el]);
        }
    }
    const insideSpacedRow = (el: MarginElement) => (spacedRowsByPage.get(el.pageIndex) ?? []).some((row) =>
        row.position === el.position && containsBox(row.bbox, el.bbox));
    const linesByPage = new Map<number, RawLine[]>();
    const footnoteMarker = (el: MarginElement) => {
        let lines = linesByPage.get(el.pageIndex);
        if (!lines) {
            lines = (pages.get(el.pageIndex)?.blocks ?? []).flatMap((block) =>
                block.type === "text" && block.lines ? block.lines : []);
            linesByPage.set(el.pageIndex, lines);
        }
        return isFootnoteMarker(el.line, lines);
    };

    for (const elements of analysis.elements.values()) {
        for (const el of elements) {
            if (el.rowEndNumber && insideSpacedRow(el)) continue;
            // A footnote marker that a page-number pass removed is still a
            // footnote marker.
            const pageNumberShaped = isPageNumberPattern(el.text);
            if (pageNumberShaped && footnoteMarker(el)) continue;
            if (
                !spacedRows.has(el)
                && pageNumberShaped
                && removalsByPage.get(el.pageIndex)?.has(normalizeText(el.text))
            ) {
                observe(el, el.text, false);
                continue;
            }
            if (el.rowEndNumber || (el.position !== "top" && el.position !== "bottom")) continue;
            const spaced = spacedElementNumber(el);
            if (spaced) {
                observe(el, spaced, true, true);
                continue;
            }
            if (parseDashWrapped(el.text) !== null) {
                observe(el, el.text.trim(), true);
                continue;
            }
            const words = rowPageNumberWords(el.text);
            if (words.length === 0) continue;
            const ends = rowEndWords(el.text);
            // A footnote line's marker steps with the pages as well.
            const marker = words.includes(ends[0]) && footnoteMarker(el) ? ends[0] : undefined;
            const bothEnds = ends.length === 2 && ends[0] === ends[1] && !isScatteredRow(el.text);
            for (const word of words) {
                if (word === marker) continue;
                observe(el, word, true, false, bothEnds ? rowEndBoxes(el.bbox, emOf(el.line)) : [el.bbox]);
            }
        }
    }
    for (const [key, observation] of seen) {
        const { boxes, em } = places.get(key)!;
        const count = distinctPlaces(boxes, em);
        if (count > 1) observation.occurrences = count;
    }
    return observations.sort((a, b) => a.pageIndex - b.pageIndex);
}

/**
 * Whether page numbers advance with the pages: most steps between the pages
 * of `onePerPage` raise the value by at most two per page (one per page,
 * every other page in an alternating zone, two pages per sheet in a two-up
 * scan), plus one. The numbers a contents page or an index lists in its
 * margin increase from page to page too, but by far more.
 */
function advancesWithPages(onePerPage: PageNumberEntry[]): boolean {
    let steps = 0;
    let paced = 0;
    for (let i = 1; i < onePerPage.length; i++) {
        const pages = onePerPage[i].el.pageIndex - onePerPage[i - 1].el.pageIndex;
        const values = onePerPage[i].value - onePerPage[i - 1].value;
        steps++;
        if (values <= 2 * pages + 1) paced++;
    }
    return steps > 0 && paced >= 0.75 * steps;
}

/**
 * The header and footer zone numerals of a page (`corner`, all in the left
 * zone too) that continue its left-zone numerals (`left`) by one, above the
 * first or below the last, read outward: manuscript line numbers of body
 * rows that reach into the header or footer zone, which `getMarginPosition`
 * reads before the left zone. Sets `leftCorner` on them and returns them.
 */
function markLeftCornerNumerals(left: MarginElement[], corner: MarginElement[]): MarginElement[] {
    const numbered = (els: MarginElement[]): PageNumberEntry[] =>
        els.flatMap((el) => {
            const value = isPageNumberPattern(el.text) ? parsePageNumber(el.text) : null;
            return value === null ? [] : [{ el, value }];
        });
    const leftEntries = numbered(left).sort((a, b) => a.el.bbox.t - b.el.bbox.t);
    if (leftEntries.length === 0) return [];
    const corners = numbered(corner);
    const out: MarginElement[] = [];
    let first = leftEntries[0];
    for (const entry of corners.filter((c) => c.el.bbox.b <= first.el.bbox.t).sort((a, b) => b.el.bbox.t - a.el.bbox.t)) {
        if (entry.value !== first.value - 1) break;
        out.push(entry.el);
        first = entry;
    }
    let last = leftEntries[leftEntries.length - 1];
    for (const entry of corners.filter((c) => c.el.bbox.t >= last.el.bbox.b).sort((a, b) => a.el.bbox.t - b.el.bbox.t)) {
        if (entry.value !== last.value + 1) break;
        out.push(entry.el);
        last = entry;
    }
    for (const el of out) el.leftCorner = true;
    return out;
}

/**
 * Set `unnumberedRowsAbove` on each of a page's left-zone `numerals` (the
 * body text `rows` between it and the numeral above it, or above it for the
 * first, that share a row with neither) and `unnumberedRowsBelow` on the
 * last.
 */
function countUnnumberedRows(numerals: MarginElement[], rows: BoundingBox[]): void {
    const sameRow = (a: BoundingBox, b: BoundingBox) =>
        Math.min(a.b, b.b) - Math.max(a.t, b.t) > 0.5 * Math.min(bboxHeight(a), bboxHeight(b));
    const centerY = (box: BoundingBox) => (box.t + box.b) / 2;
    const unnumberedBetween = (above: BoundingBox | undefined, below: BoundingBox | undefined) =>
        rows.filter((row) =>
            (!above || (centerY(row) > centerY(above) && !sameRow(row, above))) &&
            (!below || (centerY(row) < centerY(below) && !sameRow(row, below))),
        ).length;
    const sorted = [...numerals].sort((a, b) => a.bbox.t - b.bbox.t);
    sorted.forEach((numeral, i) => {
        numeral.unnumberedRowsAbove = unnumberedBetween(sorted[i - 1]?.bbox, numeral.bbox);
    });
    const last = sorted[sorted.length - 1];
    if (last) last.unnumberedRowsBelow = unnumberedBetween(last.bbox, undefined);
}

/** Fewest numbers a page of manuscript line numbering holds (a title page has few rows). */
const MIN_LINE_NUMBERS_PER_PAGE = 5;

/** Fewest numbers the pages of manuscript line numbering hold on average: one per text row. */
const MIN_LINE_NUMBERS_PER_PAGE_MEAN = 10;

/** Most text rows without a line number, as a share of a page's line numbers. */
const MAX_UNNUMBERED_ROW_SHARE = 0.25;

/**
 * Pages whose numbers in the left zone are manuscript line numbers: at least
 * `MIN_LINE_NUMBERS_PER_PAGE` numbers stepping by one from top to bottom,
 * the count going on from such a page just before, or rising past the last
 * such page across pages between (not analysed, or without numbers). They
 * increase across pages far faster than page numbers. Read for the left
 * zone only: line numbers stand before the text rows they number, while a
 * contents page sets its page references after its entries, at the right. A numbered list can step by
 * one too, so the numbering must also cover at least half of the
 * `analysedPages` pages, with `MIN_LINE_NUMBERS_PER_PAGE_MEAN` numbers per
 * page on average, and few body text rows on the page without one: line
 * numbers run down every text row of the manuscript, while a numbered list
 * leaves the wrapped rows of its items and the prose around it unnumbered.
 * Unnumbered rows above the numbers count except on the page the numbering
 * starts on (a title page's front matter), and a few are allowed for
 * (headings, display equations). Empty unless two pages qualify.
 */
function lineNumberingPages(entries: PageNumberEntry[], analysedPages: number): Set<number> {
    const byPage = new Map<number, PageNumberEntry[]>();
    for (const entry of entries) {
        const list = byPage.get(entry.el.pageIndex) ?? [];
        list.push(entry);
        byPage.set(entry.el.pageIndex, list);
    }
    const pages = new Set<number>();
    let numbers = 0;
    let last: number | undefined;
    let lastPage = -1;
    for (const pageIndex of [...byPage.keys()].sort((a, b) => a - b)) {
        const values = byPage.get(pageIndex)!.sort((a, b) => a.el.bbox.t - b.el.bbox.t).map((e) => e.value);
        if (values.length < MIN_LINE_NUMBERS_PER_PAGE || values.some((v, i) => i > 0 && v !== values[i - 1] + 1)) continue;
        // The count goes on from the page before; across pages the analysis
        // skipped, it only goes up.
        if (last !== undefined && (pageIndex === lastPage + 1 ? values[0] !== last + 1 : values[0] <= last)) continue;
        const onPage = byPage.get(pageIndex)!;
        // Without row evidence (text rows off), nothing reads as line numbers.
        if (onPage[0].el.unnumberedRowsAbove === undefined) return new Set();
        const unnumbered = onPage.reduce(
            (sum, e, i) => sum + (i === 0 && last === undefined ? 0 : e.el.unnumberedRowsAbove ?? 0),
            onPage[onPage.length - 1].el.unnumberedRowsBelow ?? 0,
        );
        if (unnumbered > MAX_UNNUMBERED_ROW_SHARE * values.length) continue;
        pages.add(pageIndex);
        numbers += values.length;
        last = values[values.length - 1];
        lastPage = pageIndex;
    }
    const lineNumbered = pages.size >= 2 && 2 * pages.size >= analysedPages &&
        numbers >= MIN_LINE_NUMBERS_PER_PAGE_MEAN * pages.size;
    return lineNumbered ? pages : new Set();
}

/**
 * Minimum pages a run of page numbers needs. Not relaxed for short documents:
 * a run is accepted without the rest of its zone's numerals agreeing.
 */
const MIN_OFFSET_RUN_PAGES = 3;

/**
 * Runs of page numbers in one margin zone.
 *
 * A printed page number advances in lockstep with the page index, so
 * `value - pageIndex` is constant across a run of numbered pages. Grouping
 * by that offset finds the runs even when the zone also holds stray numerals
 * (wrapped DOI tails or table cells in a reference list or table that reaches
 * the bottom margin) or when numbering restarts (compiled theses and edited
 * volumes that reprint each part with its own pagination). Chapter numbers,
 * footnote numbers and years do not advance with the page index. Unnumbered
 * pages that the numbering skips shift the offset and split a run in two.
 *
 * Expects at most one entry per page. Returns the entries of every run that
 * spans `minPages` pages or more.
 */
function constantOffsetRuns(
    entries: PageNumberEntry[],
    minPages: number,
): PageNumberEntry[] {
    const runs = new Map<number, PageNumberEntry[]>();
    for (const entry of entries) {
        const offset = entry.value - entry.el.pageIndex;
        let run = runs.get(offset);
        if (!run) {
            run = [];
            runs.set(offset, run);
        }
        run.push(entry);
    }
    return Array.from(runs.values())
        .filter((run) => run.length >= minPages)
        .flat();
}

/**
 * Page-number-shaped elements of one margin zone, skipping texts in
 * `covered`, split into a bare-Roman and a non-Roman bucket.
 *
 * The split keeps a document with a Roman preface (iii, iv, …) followed by an
 * Arabic body (1, 2, …) — the standard dissertation, thesis, and book layout
 * — from being rejected because the concatenated value list resets at the
 * script boundary (e.g. [3,4,5,…,11,1,2,3,…] never strictly increases).
 *
 * `onePerPage` collapses each bucket to one entry per page, sorted by page
 * index. If a page emits two numeric margin elements (e.g. `1` in left
 * header + `1` in right header), the raw value list `[1, 1, 2, 2, 3, 3, …]`
 * never strictly increases and a real page sequence is missed. It keeps the
 * lowest value per page — for the typical failure shape (two slots showing
 * the same page number) the choice doesn't matter; for the rarer case of two
 * legitimately-different numbers per page, the lowest is the better proxy
 * for "the page label."
 */
function pageNumberBuckets(
    elements: MarginElement[],
    covered: ReadonlySet<string>,
): { entries: PageNumberEntry[]; onePerPage: PageNumberEntry[] }[] {
    const romanBucket: PageNumberEntry[] = [];
    const nonRomanBucket: PageNumberEntry[] = [];
    for (const el of elements) {
        if (covered.has(normalizeText(el.text))) continue;
        if (!isPageNumberPattern(el.text)) continue;
        const value = parsePageNumber(el.text);
        if (value === null) continue;
        (isBareRoman(el.text) ? romanBucket : nonRomanBucket).push({ el, value });
    }

    return [romanBucket, nonRomanBucket]
        .filter((entries) => entries.length > 0)
        .map((entries) => {
            const perPage = new Map<number, PageNumberEntry>();
            for (const entry of entries) {
                const existing = perPage.get(entry.el.pageIndex);
                if (!existing || entry.value < existing.value) {
                    perPage.set(entry.el.pageIndex, entry);
                }
            }
            const onePerPage = Array.from(perPage.values())
                .sort((a, b) => a.el.pageIndex - b.el.pageIndex);
            return { entries, onePerPage };
        });
}

// ============================================================================
// Margin Zone Detection
// ============================================================================

/**
 * Check if a bounding box is ENTIRELY within a specific margin zone.
 */
function isEntirelyInMarginZone(
    bbox: BoundingBox,
    pageWidth: number,
    pageHeight: number,
    margins: MarginSettings,
    position?: MarginPosition
): boolean {
    const x0 = bbox.l;
    const y0 = bbox.t;
    const x1 = bbox.r;
    const y1 = bbox.b;

    const inTop = y1 <= margins.top;
    const inBottom = y0 >= pageHeight - margins.bottom;
    const inLeft = x1 <= margins.left;
    const inRight = x0 >= pageWidth - margins.right;

    if (position) {
        switch (position) {
            case "top": return inTop;
            case "bottom": return inBottom;
            case "left": return inLeft;
            case "right": return inRight;
        }
    }

    return inTop || inBottom || inLeft || inRight;
}

/**
 * Determine which margin zone an element is ENTIRELY within.
 *
 * With `acrossEdge` (running heads on, `MarginAnalysis.runningHeads`), a box
 * that starts in the header zone and has its middle in it counts as in the
 * header zone: a line's box reaches past its glyphs, so a running head set
 * just inside the zone can end just outside it. The footer zone keeps its
 * edge: the last lines of footnotes sit there.
 */
function getMarginPosition(
    bbox: BoundingBox,
    pageWidth: number,
    pageHeight: number,
    margins: MarginSettings,
    acrossEdge = false,
): MarginPosition | null {
    const y0 = bbox.t;
    const y1 = bbox.b;
    const x0 = bbox.l;
    const x1 = bbox.r;

    if (y1 <= margins.top) return "top";
    if (y0 >= pageHeight - margins.bottom) return "bottom";
    if (x1 <= margins.left) return "left";
    if (x0 >= pageWidth - margins.right) return "right";

    if (acrossEdge && y0 < margins.top && (y0 + y1) / 2 <= margins.top) return "top";

    return null;
}

/** Fewest pages on which a row read across the header zone's edge repeats. */
const MIN_ACROSS_EDGE_REPEAT_PAGES = 3;

/** Largest em, in typical ems (`typicalEm`), of a row read across the header zone's edge. */
const ACROSS_EDGE_MAX_EM = 1.5;

/** The median em (`emOf`) of the text lines of `pages`. */
function typicalEm(pages: readonly RawPageData[]): number {
    const ems: number[] = [];
    for (const page of pages) {
        for (const block of page.blocks) {
            if (block.type !== "text") continue;
            for (const line of block.lines ?? []) if ((line.text || "").trim()) ems.push(emOf(line));
        }
    }
    if (ems.length === 0) return 0;
    ems.sort((a, b) => a - b);
    return ems[Math.floor(ems.length / 2)];
}

/** Gap, in em, beyond the body's own line spacing that sets a running head apart (`standsApart`). */
const APART_GAP_EM = 0.3;

/**
 * Whether a header (footer) row stands apart from the page's other text: the
 * nearest line it overlaps across below (above) it lies further from it than
 * that line lies from the next one, by `APART_GAP_EM` em. A paragraph's lines
 * keep their line spacing; a running head sits a line space or more from the
 * body. Lines on the row itself don't count, nor do negative gaps (line boxes
 * that overlap the next line's).
 */
function standsApart(
    box: BoundingBox,
    em: number,
    position: "top" | "bottom",
    lines: readonly RawLine[],
): boolean {
    // The nearest line past `from` (below it in the header, above it in the
    // footer) that overlaps `l`–`r` across.
    const nextPast = (from: BoundingBox, l: number, r: number): { line: RawLine; gap: number } | null => {
        let best: { line: RawLine; gap: number } | null = null;
        for (const line of lines) {
            const b = line.bbox;
            if (b === from || Math.min(b.r, r) - Math.max(b.l, l) <= 0) continue;
            const middle = (b.t + b.b) / 2;
            if (position === "top" ? middle <= from.b : middle >= from.t) continue;
            const gap = position === "top" ? b.t - from.b : from.t - b.b;
            if (!best || gap < best.gap) best = { line, gap };
        }
        return best;
    };
    const first = nextPast(box, box.l, box.r);
    if (!first) return true;
    const near = first.line.bbox;
    const second = nextPast(near, Math.min(near.l, box.l), Math.max(near.r, box.r));
    const spacing = second ? Math.max(second.gap, 0) : 0;
    return first.gap >= spacing + APART_GAP_EM * Math.max(em, 1);
}

interface CandidateLookups {
    /** A removal text's reason (its first candidate's). */
    reasonByText: Map<string, RemovalCandidate["reason"]>;
    /**
     * `position|text` of candidates other than page numbers and running heads
     * (both removed on their own pages only), matching a row's end line.
     */
    endTexts: Set<string>;
    /** `position|template` of substantial ones (`rowTemplateKey`), matching a row's end run. */
    endKeys: Set<string>;
}

/** Per removal result: every page filtered with it reads the same lookups. */
const candidateLookupsCache = new WeakMap<readonly RemovalCandidate[], { length: number; lookups: CandidateLookups }>();

/** The lookups `filterPageWithSmartRemoval` matches a page's rows against. */
function candidateLookups(candidates: readonly RemovalCandidate[]): CandidateLookups {
    const cached = candidateLookupsCache.get(candidates);
    if (cached && cached.length === candidates.length) return cached.lookups;
    const lookups: CandidateLookups = { reasonByText: new Map(), endTexts: new Set(), endKeys: new Set() };
    for (const c of candidates) {
        if (!lookups.reasonByText.has(c.text)) lookups.reasonByText.set(c.text, c.reason);
    }
    for (const c of candidates) {
        if (c.reason === "page_number" || c.reason === "running_head") continue;
        lookups.endTexts.add(`${c.position}|${c.text}`);
        if (isSubstantialSideMarginText(c.text)) lookups.endKeys.add(`${c.position}|${rowTemplateKey(c.text)}`);
    }
    candidateLookupsCache.set(candidates, { length: candidates.length, lookups });
    return lookups;
}

/** Normalize text for exact-match comparison (does NOT fold digits). */
function normalizeText(text: string): string {
    return text.trim().toLowerCase();
}

const STANDALONE_URL_RE =
    /^(?:(?:https?:\/\/|www\.)\S+|\S+\.(?:edu|gov|org|com|net|io|ac|uk)(?:\/\S*)?)$/iu;
const STANDALONE_DOI_RE =
    /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?10\.\d{4,9}\/\S+$/iu;
const STANDALONE_ARXIV_RE =
    /^arxiv:\s*\d{4}\.\d{4,5}(?:v\d+)?(?:\s+\[[^\]]+\])?(?:\s+\d{1,2}\s+\p{L}{3}\s+\d{4})?$/iu;

function isStandaloneExternalIdentifier(text: string): boolean {
    const cleaned = text.trim();
    if (!cleaned) return false;
    return (
        STANDALONE_URL_RE.test(cleaned) ||
        STANDALONE_DOI_RE.test(cleaned) ||
        STANDALONE_ARXIV_RE.test(cleaned)
    );
}

/**
 * Substance gate for left/right repeating-margin candidates.
 *
 * A line is "substantial enough" to be genuine side marginalia when it has
 * ≥ 2 word tokens OR ≥ 8 alphanumeric characters. Single short words fail.
 *
 * In justified multi-column layouts MuPDF often emits each word as its own
 * line. The trailing/leading words of a body column poke into the wide
 * margin *zone*, and because common function words ("the", "of", "and", …)
 * recur on most pages, the cross-page repeat detector would otherwise flag
 * them as repeating side-margin elements and delete real body text. Genuine
 * repeating left/right marginalia (vertical journal watermarks, "Downloaded
 * from …" stripes, side identifiers) are essentially always multi-word or a
 * long token, so this bar lets them through while sparing body edge words.
 *
 * Scoped to left/right only — top/bottom running headers are legitimately
 * short (e.g. an author surname), and page numbers / standalone identifiers
 * are handled by their own classification paths, not the repeat path.
 */
function isSubstantialSideMarginText(text: string): boolean {
    const trimmed = text.trim();
    const alnumMatches = trimmed.match(/[\p{L}\p{N}]/gu);
    if (alnumMatches && alnumMatches.length >= 8) return true;
    const tokens = trimmed
        .split(/\s+/)
        .filter((t) => /[\p{L}\p{N}]/u.test(t));
    return tokens.length >= 2;
}

// ============================================================================
// Text rows
// ============================================================================

/** Lines MuPDF emitted separately on one baseline, read as one line. */
interface TextRow {
    /** Row text: the line's own trimmed text, or the lines' joined text. */
    text: string;
    bbox: BoundingBox;
    lines: RawLine[];
}

export function unionBBox(lines: readonly RawLine[]): BoundingBox {
    return {
        l: Math.min(...lines.map(line => line.bbox.l)),
        t: Math.min(...lines.map(line => line.bbox.t)),
        r: Math.max(...lines.map(line => line.bbox.r)),
        b: Math.max(...lines.map(line => line.bbox.b)),
        origin: lines[0].bbox.origin,
    };
}

function joinRowText(lines: RawLine[]): string {
    return lines.map(line => line.text).join(" ").replace(/\s+/gu, " ").trim();
}

/**
 * Group a page's text lines into rows, the unit of smart margin removal.
 *
 * Some PDFs draw text word by word or out of reading order, and MuPDF then
 * emits each word, or a line's opening word, as a line of its own. Judged
 * word by word, common words of body rows that reach into a margin zone
 * repeat across pages like a running head does, and a body word that also
 * appears in a running head is removed with it. Joining such lines back
 * into the row they belong to restores the unit MuPDF produces for
 * ordinary PDFs: a running head still repeats as a whole, a body row does
 * not, and a body row that leaves the margin zone is not margin text.
 *
 * Upright lines join when they overlap vertically by at least half the
 * shorter line, neither is more than twice as tall as the other, and the
 * gap between them is at most 0.3 em of the smaller font. Word-split lines
 * carry their word space, so they nearly touch. MuPDF itself splits a line
 * only at a wider gap, so lines it split for that reason (a running head
 * and its page number or separator dots, columns) stay apart. Lines that
 * overlap horizontally by more than a quarter em are text printed over
 * other text (a download stamp across a footer), not one row. The em comes
 * from the reported font size rather than the line box, whose height
 * differs between extraction passes. Rows keep the order of their first
 * line.
 */
function collectTextRows(page: RawPageData, joinLines: boolean): TextRow[] {
    const lines: RawLine[] = [];
    for (const block of page.blocks) {
        if (block.type !== "text" || !block.lines) continue;
        for (const line of block.lines) {
            if ((line.text || "").trim()) lines.push(line);
        }
    }

    const n = lines.length;
    const parent = Array.from({ length: n }, (_, i) => i);
    const find = (i: number): number => {
        while (parent[i] !== i) {
            parent[i] = parent[parent[i]];
            i = parent[i];
        }
        return i;
    };
    const upright = lines.map(line => joinLines && line.wmode !== 1 && (line.rotation ?? 0) === 0);
    const em = lines.map(emOf);
    const order = lines.map((_, i) => i)
        .filter(i => upright[i])
        .sort((a, b) => lines[a].bbox.t - lines[b].bbox.t);
    for (let x = 0; x < order.length; x++) {
        const a = lines[order[x]].bbox;
        const ha = a.b - a.t;
        if (!(ha > 0)) continue;
        for (let y = x + 1; y < order.length; y++) {
            const b = lines[order[y]].bbox;
            if (b.t >= a.b) break;
            const hb = b.b - b.t;
            if (!(hb > 0)) continue;
            const minH = Math.min(ha, hb);
            if (Math.max(ha, hb) > 2 * minH) continue;
            if (Math.min(a.b, b.b) - b.t < 0.5 * minH) continue;
            const minEm = Math.min(em[order[x]], em[order[y]]);
            const gap = Math.max(b.l - a.r, a.l - b.r);
            if (gap > 0.3 * minEm || gap < -0.25 * minEm) continue;
            const ra = find(order[x]);
            const rb = find(order[y]);
            if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
        }
    }

    const groups = new Map<number, RawLine[]>();
    for (let i = 0; i < n; i++) {
        const root = find(i);
        let group = groups.get(root);
        if (!group) {
            group = [];
            groups.set(root, group);
        }
        group.push(lines[i]);
    }
    return Array.from(groups.values(), (group): TextRow => {
        if (group.length === 1) {
            return { text: group[0].text.trim(), bbox: group[0].bbox, lines: group };
        }
        group.sort((a, b) => a.bbox.l - b.bbox.l);
        return {
            text: joinRowText(group),
            bbox: unionBBox(group),
            lines: group,
        };
    });
}

/** Widest word space, in em, of a justified line MuPDF split word by word. */
const JUSTIFIED_WORD_GAP_EM = 4;

/** A lowercase word, with trailing punctuation: the bulk of a prose line. */
const LOWERCASE_WORD_RE = /^[(“‘"']?\p{Ll}[\p{L}\p{M}'’-]*[.,;:!?)”’"']*$/u;

/**
 * A single lowercase word ("the", "and", "et"). In a header or footer zone,
 * one that belongs to a paragraph block (`paragraphBlockLines`) is a word of
 * a body row MuPDF split apart, not a running head; a lowercase running head
 * ("nature") stands in a block of its own. Single letters (figure panel
 * labels), words with capitals, digits or symbols (journal names, URLs) and
 * vowelless strings (logo glyphs decoded as "ll") don't count.
 */
function isLoneLowercaseWord(text: string): boolean {
    const word = text.trim();
    if (word.length < 2 || word.includes(" ")) return false;
    return /^\p{Ll}[\p{Ll}\p{M}'’-]*\p{Ll}[.,;:]?$/u.test(word)
        && /[aeiouy]/u.test(word.normalize("NFD"));
}

/**
 * Lines of the page's paragraphs: runs of at least three rows of one MuPDF
 * block set at most two line heights apart. Running heads and footers, even
 * with a page number or a second line, don't reach that, also when MuPDF puts
 * them in a paragraph's block: a gap wider than that sets them apart.
 */
function paragraphBlockLines(page: RawPageData): Set<RawLine> {
    const out = new Set<RawLine>();
    for (const block of page.blocks) {
        if (block.type !== "text" || !block.lines || block.lines.length < 3) continue;
        const lines = block.lines.filter(line => (line.text || "").trim() && line.bbox.b > line.bbox.t);
        const sorted = [...lines].sort((a, b) => a.bbox.t - b.bbox.t);
        let run: RawLine[] = [];
        let rows = 0;
        let rowTop = -Infinity;
        let rowHeight = 0;
        const endRun = () => {
            if (rows >= 3) for (const line of run) out.add(line);
            run = [];
            rows = 0;
        };
        for (const line of sorted) {
            const h = line.bbox.b - line.bbox.t;
            if (line.bbox.t >= rowTop + 0.5 * rowHeight) {
                // A new row more than two line heights below the last breaks the run.
                if (rows > 0 && line.bbox.t - rowTop > 2 * Math.max(h, rowHeight)) endRun();
                rows++;
                rowTop = line.bbox.t;
                rowHeight = h;
            }
            run.push(line);
        }
        endRun();
    }
    return out;
}

/**
 * Rows of a page that are a justified prose line MuPDF split word by word,
 * each as its lines left to right.
 *
 * A justified line stretches its word spaces, to one or two em when it holds
 * few words, and some PDFs then come out of MuPDF with every word as a line
 * of its own, too far apart for `collectTextRows` to join. Common words of
 * such rows ("the", "and", "climate") recur in a margin zone across pages
 * like a running head does and would be removed from the body text. A prose
 * row is lines of one MuPDF block on one baseline, set in sizes within a
 * quarter of each other and at most `JUSTIFIED_WORD_GAP_EM` apart, at least
 * one gap wider than `collectTextRows` joins, holding at least three
 * lowercase words. A running head set with wide word spaces looks the same
 * on its page; it is told apart by recurring (see `proseRowLines`). Only
 * blocks that reach a margin zone are read: other lines are never margin
 * elements.
 */
function justifiedProseRows(page: RawPageData, marginZone: MarginSettings, acrossEdge: boolean): RawLine[][] {
    const rows: RawLine[][] = [];
    for (const block of page.blocks) {
        if (block.type !== "text" || !block.lines || block.lines.length < 2) continue;
        // Only lines in a margin zone are ever matched or removed.
        if (!block.lines.some(line => getMarginPosition(line.bbox, page.width, page.height, marginZone, acrossEdge))) continue;
        const lines = block.lines.filter(line =>
            (line.text || "").trim() && line.wmode !== 1 && (line.rotation ?? 0) === 0 && line.bbox.b > line.bbox.t,
        );
        const sameRow = (a: RawLine, b: RawLine) => {
            const ha = a.bbox.b - a.bbox.t;
            const hb = b.bbox.b - b.bbox.t;
            const minH = Math.min(ha, hb);
            if (Math.max(ha, hb) > 2 * minH) return false;
            if (Math.min(a.bbox.b, b.bbox.b) - Math.max(a.bbox.t, b.bbox.t) < 0.5 * minH) return false;
            const minEm = Math.min(emOf(a), emOf(b));
            if (Math.max(emOf(a), emOf(b)) > 1.25 * minEm) return false;
            const gap = b.bbox.l - a.bbox.r;
            return gap <= JUSTIFIED_WORD_GAP_EM * minEm && gap >= -0.25 * minEm;
        };
        const used = new Set<RawLine>();
        const byLeft = [...lines].sort((a, b) => a.bbox.l - b.bbox.l);
        for (const start of byLeft) {
            if (used.has(start)) continue;
            const row = [start];
            used.add(start);
            for (const next of byLeft) {
                if (!used.has(next) && sameRow(row[row.length - 1], next)) {
                    row.push(next);
                    used.add(next);
                }
            }
            if (row.length < 2) continue;
            const wide = row.some((line, k) => k > 0 && line.bbox.l - row[k - 1].bbox.r > 0.3 * Math.min(emOf(line), emOf(row[k - 1])));
            if (!wide) continue;
            const words = row.flatMap(line => line.text.trim().split(/\s+/u));
            if (words.filter(word => LOWERCASE_WORD_RE.test(word)).length < 3) continue;
            rows.push(row);
        }
    }
    return rows;
}

/**
 * A prose row's lines that are spared: short ones without digits, so a page
 * number set beside the row is still found.
 */
function proseRowWords(row: RawLine[]): RawLine[] {
    return row.filter(line => {
        const text = line.text.trim();
        return text.split(/\s+/u).length <= 3 && !/\p{N}/u.test(text);
    });
}

/** A prose row's zone and text, digits aside: equal for a running head on every page. */
function proseRowKey(page: RawPageData, row: RawLine[], marginZone: MarginSettings, acrossEdge: boolean): string {
    const position = getMarginPosition(unionBBox(row), page.width, page.height, marginZone, acrossEdge) ?? "body";
    return `${position}|${templateKey(joinRowText(row))}`;
}

/**
 * Lines of a page's justified prose rows (`justifiedProseRows`) that are
 * body text: words of the row that are not margin elements and are never
 * removed (`proseRowWords`). A row `isRunningHead` says is a running head
 * set with wide word spaces is left to the margin filter.
 */
function proseRowLines(
    page: RawPageData,
    marginZone: MarginSettings,
    acrossEdge: boolean,
    isRunningHead: (row: RawLine[]) => boolean = () => false,
): Set<RawLine> {
    const out = new Set<RawLine>();
    for (const row of justifiedProseRows(page, marginZone, acrossEdge)) {
        if (isRunningHead(row)) continue;
        for (const line of proseRowWords(row)) out.add(line);
    }
    return out;
}

/**
 * Most page-number-like lines a page may have in one margin zone for a
 * standalone one to support a page-number run found beside running heads.
 */
const MAX_PAGE_NUMBER_CANDIDATES = 3;

/** Smallest reported font size of a page number in such a run. */
const MIN_PAGE_NUMBER_FONT_SIZE = 5;

/** Longest running head read with its page number (`inlineFolioHeads`), in characters. */
const RUNNING_HEAD_MAX_CHARS = 120;

/**
 * A numbered caption label ("Table 6", "Fig. 2", "Exhibit 3"): a table or
 * figure set at the top of consecutive pages can number its captions as the
 * pages step.
 */
const CAPTION_LABEL_RE =
    /^\s*(?:(?:appendix|online|supplementary|supplemental|supporting|extended\s+data)\s+)?(?:table|tab\.|figure|fig\.?|exhibit|chart|scheme|plate|map|graph|box|panel)\s*[A-Z]?\d/iu;

/** Text a running head can be: some letters, short, and no caption. */
function isRunningHeadText(text: string): boolean {
    const trimmed = text.trim();
    return trimmed.length <= RUNNING_HEAD_MAX_CHARS
        && (trimmed.match(/\p{L}/gu)?.length ?? 0) >= 2
        && !CAPTION_LABEL_RE.test(trimmed);
}

const EDGE_FOLIO = "(\\d{1,4}|[ivxlcdm]{1,7}|[IVXLCDM]{1,7})";
const FOLIO_SEPARATOR = "(?:\\s*[|•·]\\s*|\\s+)";
const LEADING_FOLIO_RE = new RegExp(`^${EDGE_FOLIO}${FOLIO_SEPARATOR}(\\S.*)$`, "u");
const TRAILING_FOLIO_RE = new RegExp(`^(.*\\S)${FOLIO_SEPARATOR}${EDGE_FOLIO}$`, "u");

/**
 * A line's page number set at its start or end ("xiv Preface", "Preface xv",
 * "22 | Tensors") and the rest of its text, which must hold at least three
 * letters. Roman numbers are read up to `ROMAN_MAX`. Format characters (a soft
 * hyphen before the number) are dropped.
 */
export function splitEdgeFolio(text: string): { value: number; roman: boolean; title: string } | null {
    const clean = normalizeDigits(text).replace(/\p{Cf}/gu, "").trim();
    let folio: string;
    let title: string;
    const leading = LEADING_FOLIO_RE.exec(clean);
    if (leading) {
        [, folio, title] = leading;
    } else {
        const trailing = TRAILING_FOLIO_RE.exec(clean);
        if (!trailing) return null;
        [, title, folio] = trailing;
    }
    if ((title.match(/\p{L}/gu)?.length ?? 0) < 3) return null;
    const roman = !/^\d/u.test(folio);
    const value = roman ? parseRoman(folio) : parseInt(folio, 10);
    return value === null ? null : { value, roman, title: normalizeText(title) };
}

/** Fewest pages that establish running heads carrying their page numbers. */
const MIN_INLINE_FOLIO_PAGES = 3;

/**
 * Lines of a zone that carry their own page number (`splitEdgeFolio`), where
 * that number steps with the page index: value minus page index stays the
 * same, Roman and Arabic numbers apart. Lines standing apart from the body
 * (`MarginElement.apart`) establish it: at least `required` pages (and
 * `MIN_INLINE_FOLIO_PAGES`) of them, with some heading text, digits aside,
 * recurring on two of those pages, as a chapter's running head does (numbered
 * notes or list entries at the top of consecutive pages change their text each
 * time). The group's other lines count when their heading text recurs in it:
 * a page's running head can sit close above a heading or a table's title.
 */
function inlineFolioHeads(elements: readonly MarginElement[], required: number): MarginElement[] {
    const groups = new Map<string, { el: MarginElement; title: string }[]>();
    for (const el of elements) {
        if (el.rowEndNumber || !isRunningHeadText(el.text)) continue;
        const split = splitEdgeFolio(el.text);
        if (!split || CAPTION_LABEL_RE.test(`${split.title} ${split.value}`)) continue;
        const key = `${split.roman ? "r" : "a"}|${split.value - el.pageIndex}`;
        const group = groups.get(key);
        const entry = { el, title: templateKey(split.title) };
        if (group) group.push(entry);
        else groups.set(key, [entry]);
    }
    const out: MarginElement[] = [];
    for (const group of groups.values()) {
        const apart = group.filter(({ el }) => el.apart);
        if (new Set(apart.map(({ el }) => el.pageIndex)).size < Math.max(required, MIN_INLINE_FOLIO_PAGES)) continue;
        const titlePages = new Map<string, Set<number>>();
        for (const { el, title } of group) {
            const pages = titlePages.get(title) ?? new Set<number>();
            pages.add(el.pageIndex);
            titlePages.set(title, pages);
        }
        const recurs = (title: string) => (titlePages.get(title)?.size ?? 0) >= 2;
        if (!apart.some(({ title }) => recurs(title))) continue;
        for (const { el, title } of group) if (el.apart || recurs(title)) out.push(el);
    }
    return out;
}

// ============================================================================
// Effective repeat-threshold helper
// ============================================================================

export interface RepeatThresholdInput {
    /** Caller-supplied threshold (or undefined when not specified). */
    requested?: number;
    /**
     * Total number of pages in the **source document** — what determines
     * whether the document itself is short. Pass this when known so a
     * caller extracting a 5-page subset of a 100-page paper does NOT
     * relax the threshold.
     *
     * If both `totalPageCount` and `analysisPageCount` are omitted, no
     * relaxation is applied. If only `analysisPageCount` is provided (no
     * total), it is used as a best-effort proxy — acceptable when the
     * caller's analysis window IS the whole document (typical), but it
     * will incorrectly relax for short subsets of long documents. Prefer
     * passing `totalPageCount` whenever the value is available.
     */
    totalPageCount?: number;
    /**
     * Pages in the current analysis window. Used as a fallback when
     * `totalPageCount` is unknown. Required so the caller declares its
     * intent — passing 0 disables relaxation.
     */
    analysisPageCount: number;
}

/**
 * Per-position repeat threshold for `identifyElementsToRemove`.
 *
 * Short academic papers (≤6 pages) frequently use **alternating** verso/recto
 * running headers (e.g. journal title on even pages, author/article title on
 * odd pages) so a given header text appears on at most ⌈N/2⌉ pages. The
 * conservative default of 3 means short documents miss the header entirely.
 * For top/bottom positions on short docs we relax to 2; left/right (vertical
 * watermarks, side stripes) keep the conservative default.
 *
 * The relaxation only applies when the caller did NOT pass an explicit
 * threshold — explicit values win for both positions, so debug endpoints
 * with `repeat_threshold: 3` keep deterministic behavior.
 *
 * `requested` is sanitized: only a positive integer counts as explicit. 0,
 * negative, NaN, non-integer (and undefined) all fall back to the adaptive
 * default. Call sites can hand us `ctx.repeatThreshold` without their own
 * validation.
 */
export function getEffectiveRepeatThreshold(
    input: RepeatThresholdInput,
): { topBottom: number; leftRight: number } {
    const SHORT_DOC_PAGE_LIMIT = 6;
    const DEFAULT_THRESHOLD = 3;
    const explicit =
        input.requested !== undefined &&
        Number.isInteger(input.requested) &&
        input.requested > 0
            ? input.requested
            : undefined;
    if (explicit !== undefined) {
        return { topBottom: explicit, leftRight: explicit };
    }
    // "Short document" check uses total page count when provided, falling
    // back to the analysis window size only when total is unknown. This
    // prevents relaxing for a 5-page subset of a 100-page paper.
    const docPages =
        input.totalPageCount !== undefined && input.totalPageCount > 0
            ? input.totalPageCount
            : input.analysisPageCount;
    const relaxed =
        docPages > 0 && docPages <= SHORT_DOC_PAGE_LIMIT
            ? 2
            : DEFAULT_THRESHOLD;
    return { topBottom: relaxed, leftRight: DEFAULT_THRESHOLD };
}

// ============================================================================
// MarginFilter Class
// ============================================================================

/** A text of a page's margin zones, as the margin analysis collects it (`marginTexts`). */
export interface MarginText {
    text: string;
    position: MarginPosition;
    bbox: BoundingBox;
    /** The page's lines it is made of. */
    lines: RawLine[];
    /** A page number at the start or end of a row, collected on its own too. */
    rowEndNumber?: boolean;
}

/**
 * The margin texts of a page's text rows (`collectTextRows`), in row order: each
 * row in a margin zone (`positionOf`), with a page number at either end of a row
 * of several lines also on its own; and the lines one by one of a row that spans
 * two zones without reaching the content area. Rows and lines of justified prose
 * (`prose`) are body text, not margin text.
 */
function marginTexts(
    rows: readonly TextRow[],
    positionOf: (bbox: BoundingBox) => MarginPosition | null,
    prose: ReadonlySet<RawLine> | null,
): MarginText[] {
    const out: MarginText[] = [];
    for (const row of rows) {
        if (prose && row.lines.every(line => prose.has(line))) continue;
        const position = positionOf(row.bbox);
        if (position) {
            out.push({ text: row.text, position, bbox: row.bbox, lines: row.lines });
            // A page number set beside a running head that changes
            // from page to page ("1 Introduction", "2 Methods") is
            // only found by the page-number sequence, so a leading
            // or trailing page number is also collected on its own
            // (see `rowEndNumber`).
            const ends = row.lines.length > 1
                ? [row.lines[0], row.lines[row.lines.length - 1]]
                : [];
            for (const line of ends) {
                const linePosition = positionOf(line.bbox);
                if (linePosition && isPageNumberPattern(line.text.trim())) {
                    out.push({ text: line.text.trim(), position: linePosition, bbox: line.bbox, lines: [line], rowEndNumber: true });
                }
            }
            continue;
        }
        if (row.lines.length < 2 || !row.lines.every(line => positionOf(line.bbox))) continue;
        for (const line of row.lines) {
            if (prose?.has(line)) continue;
            out.push({ text: line.text.trim(), position: positionOf(line.bbox)!, bbox: line.bbox, lines: [line] });
        }
    }
    return out;
}

/**
 * MarginFilter class for handling margin-based content filtering.
 */
export class MarginFilter {
    /**
     * Simple filter: Check if a line is inside the content area.
     */
    static isInsideContentArea(
        line: RawLine,
        pageWidth: number,
        pageHeight: number,
        margins: MarginSettings
    ): boolean {
        return !isEntirelyInMarginZone(line.bbox, pageWidth, pageHeight, margins);
    }

    /**
     * Classify a bbox by which margin zone it falls *entirely* within, or
     * `null` if it overlaps the content area.
     *
     * Public surface for debug/agent endpoints — same logic the simple
     * filter uses, exposed without forcing callers to instantiate a Line.
     * `acrossEdge` follows the margin analysis's `runningHeads`.
     */
    static getMarginPosition(
        bbox: BoundingBox,
        pageWidth: number,
        pageHeight: number,
        margins: MarginSettings,
        acrossEdge = false,
    ): MarginPosition | null {
        return getMarginPosition(bbox, pageWidth, pageHeight, margins, acrossEdge);
    }

    /**
     * Simple filter: Filter a page's lines to exclude those entirely in margins.
     *
     * `bodyStyles` (optional) spares lines whose font matches the document's
     * body styles even when their bbox is entirely within the simple-margin
     * band.
     */
    static filterPageByMargins(
        page: RawPageData,
        margins: MarginSettings,
        bodyStyles?: TextStyle[]
    ): RawPageData {
        const filteredBlocks = page.blocks.map(block => {
            if (block.type !== "text" || !block.lines) {
                return block;
            }

            const filteredLines = block.lines.filter(line =>
                this.isInsideContentArea(line, page.width, page.height, margins)
                || (bodyStyles && StyleAnalyzer.looksLikeBodyContent(line, bodyStyles))
            );

            return {
                ...block,
                lines: filteredLines,
            };
        }).filter(block => {
            if (block.type === "text") {
                return block.lines && block.lines.length > 0;
            }
            return true;
        });

        return {
            ...page,
            blocks: filteredBlocks,
        };
    }

    /**
     * A page's margin texts as `collectMarginElements` reads them (`marginTexts`):
     * its text rows (with `textRows`; otherwise every line is a row) in the margin
     * zones, before the analysis sets justified prose and lone words aside.
     * `runningHeads` must match the analysis's (`MarginAnalysis.runningHeads`).
     */
    static marginTexts(
        page: RawPageData,
        marginZone: MarginSettings,
        textRows: boolean = CURRENT_PDF_EXTRACTION_PRESET.marginTextRows,
        runningHeads: boolean = CURRENT_PDF_EXTRACTION_PRESET.runningHeads,
    ): MarginText[] {
        return marginTexts(
            collectTextRows(page, textRows),
            bbox => getMarginPosition(bbox, page.width, page.height, marginZone, runningHeads),
            null,
        );
    }

    /**
     * Smart filter: Collect all elements in margin zones for analysis.
     * With `textRows` off, every line is its own row (PDF schema 4).
     * With `runningHeads`, header rows reaching past the zone's edge count
     * (see `getMarginPosition`), and header and footer rows carry `apart`.
     * Both default to the current schema's preset.
     */
    static collectMarginElements(
        pages: RawPageData[],
        marginZone: MarginSettings,
        textRows: boolean = CURRENT_PDF_EXTRACTION_PRESET.marginTextRows,
        runningHeads: boolean = CURRENT_PDF_EXTRACTION_PRESET.runningHeads,
    ): MarginAnalysis {
        const elements = new Map<MarginPosition, MarginElement[]>([
            ["top", []],
            ["bottom", []],
            ["left", []],
            ["right", []],
        ]);

        // One element per text row (see `collectTextRows`); `line` is the
        // row's first line. A row that spans two zones without reaching the
        // content area, such as a running head with its page number in the
        // corner, contributes its lines one by one. Words of a justified
        // prose row are body text, not margin elements (see `proseRowLines`).
        // A prose row whose text recurs in its zone on another page is a
        // running head set with wide word spaces, not body text.
        const proseRowPages = new Map<string, Set<number>>();
        if (textRows) {
            for (const page of pages) {
                for (const row of justifiedProseRows(page, marginZone, runningHeads)) {
                    const key = proseRowKey(page, row, marginZone, runningHeads);
                    const seen = proseRowPages.get(key) ?? new Set<number>();
                    seen.add(page.pageIndex);
                    proseRowPages.set(key, seen);
                }
            }
        }
        // Running heads are set at text size: a row reaching past the zone's
        // edge in display type (a chapter number) is not one.
        const textEm = runningHeads ? typicalEm(pages) : 0;
        for (const page of pages) {
            const prose = textRows
                ? proseRowLines(page, marginZone, runningHeads, row => (proseRowPages.get(proseRowKey(page, row, marginZone, runningHeads))?.size ?? 0) >= 2)
                : null;
            const paragraphLines = textRows ? paragraphBlockLines(page) : null;
            const positionOf = (bbox: BoundingBox) =>
                getMarginPosition(bbox, page.width, page.height, marginZone, runningHeads);
            let pageLines: RawLine[] | undefined;
            const apart = (bbox: BoundingBox, line: RawLine, position: MarginPosition): boolean => {
                if (position !== "top" && position !== "bottom") return false;
                pageLines ??= page.blocks.flatMap(block =>
                    block.type === "text" ? (block.lines ?? []).filter(l => (l.text || "").trim()) : [],
                );
                return standsApart(bbox, emOf(line), position, pageLines);
            };
            const push = (
                text: string,
                position: MarginPosition,
                bbox: BoundingBox,
                lines: RawLine[],
                rowEndNumber = false,
            ) => {
                // A Roman page number ("iii", "iv") reads as a lone word but
                // is still collected for the page-number sequence.
                if (
                    paragraphLines && (position === "top" || position === "bottom") &&
                    isLoneLowercaseWord(text) && parseRoman(text.trim()) === null &&
                    lines.every(line => paragraphLines.has(line))
                ) return;
                const isApart = runningHeads && apart(bbox, lines[0], position);
                const acrossEdge = runningHeads && getMarginPosition(bbox, page.width, page.height, marginZone) !== position;
                // A row only partly in the zone (see `getMarginPosition`) is
                // a running head only when it stands apart from the body: the
                // first or last row of a page's body text reaches past the
                // zone's edge too. A lone lowercase word there is a
                // paragraph's last line, a lone web address a footnote (the
                // identifier pass removes one from a single page), and a
                // caption's first line repeats from table to table.
                if (
                    acrossEdge && (
                        !isApart
                        || emOf(lines[0]) > ACROSS_EDGE_MAX_EM * textEm
                        || CAPTION_LABEL_RE.test(text)
                        || (isLoneLowercaseWord(text) && parseRoman(text.trim()) === null)
                        || isStandaloneExternalIdentifier(text)
                    )
                ) return;
                elements.get(position)!.push({
                    text,
                    position,
                    bbox,
                    pageIndex: page.pageIndex,
                    line: lines[0],
                    ...(lines.length > 1 ? { lineCount: lines.length } : {}),
                    ...(rowEndNumber ? { rowEndNumber } : {}),
                    ...(isApart ? { apart: true } : {}),
                    ...(acrossEdge ? { acrossEdge: true } : {}),
                });
            };
            const rows = collectTextRows(page, textRows);
            for (const text of marginTexts(rows, positionOf, prose)) {
                push(text.text, text.position, text.bbox, text.lines, text.rowEndNumber);
            }
            if (textRows) {
                const leftNumerals = elements.get("left")!.filter(
                    el => el.pageIndex === page.pageIndex && isPageNumberPattern(el.text),
                );
                const cornerNumerals = markLeftCornerNumerals(
                    leftNumerals,
                    [...elements.get("top")!, ...elements.get("bottom")!].filter(
                        el => el.pageIndex === page.pageIndex && el.bbox.r <= marginZone.left,
                    ),
                );
                countUnnumberedRows(
                    [...leftNumerals, ...cornerNumerals],
                    rows.filter(row => !positionOf(row.bbox)).map(row => row.bbox),
                );
            }
        }

        const counts: Record<MarginPosition, number> = {
            top: elements.get("top")!.length,
            bottom: elements.get("bottom")!.length,
            left: elements.get("left")!.length,
            right: elements.get("right")!.length,
        };

        return { elements, counts, pageCount: pages.length, ...(runningHeads ? { runningHeads } : {}) };
    }

    /**
     * Identify elements to remove based on frequency and page number detection.
     *
     * @param analysis - Margin analysis results
     * @param requiredCount - Minimum pages for text to be considered repeating.
     *   Pass a number for a uniform threshold (back-compat) or an object
     *   `{ topBottom, leftRight }` for per-position thresholds (used by the
     *   short-doc relaxation in `getEffectiveRepeatThreshold`).
     * @param detectPageSequences - Whether to detect page number sequences
     * @param pageNumberRuns - Also detect runs of page numbers that advance
     *   with the page index in the header and footer zones (see
     *   `constantOffsetRuns`), and require a zone's increasing sequence to
     *   advance with the pages (see `advancesWithPages`), marking only each
     *   page's own number. Off in the schema-4 preset; defaults to the
     *   current schema's preset.
     * @returns Removal result with candidates and lookup structures
     */
    static identifyElementsToRemove(
        analysis: MarginAnalysis,
        requiredCount:
            | number
            | { topBottom: number; leftRight: number } = 3,
        detectPageSequences: boolean = true,
        pageNumberRuns: boolean = CURRENT_PDF_EXTRACTION_PRESET.pageNumberRuns,
    ): MarginRemovalResult {
        const candidates: RemovalCandidate[] = [];
        const textsToRemove = new Set<string>();
        // `textsToRemove` minus what page-number runs added. The whole-zone
        // sequence check reads this, so runs never change what it sees.
        const textsBeforeRuns = new Set<string>();
        const removalsByPage = new Map<number, Set<string>>();
        const runningHeads = analysis.runningHeads === true;
        const runningHeadBoxes = new Map<number, BoundingBox[]>();
        // `page|position|text` of every removal (see `MarginRemovalResult.removalPlaces`).
        const removalPlaces = new Set<string>();
        // The pages the analysis read (or, for an analysis without the
        // count, those with any margin element).
        const analysedPages = analysis.pageCount ?? new Set(
            [...analysis.elements.values()].flatMap((els) => els.map((el) => el.pageIndex)),
        ).size;

        // Process each margin position
        for (const [position, positionElements] of analysis.elements) {
            const elements = positionElements.filter(el => !el.rowEndNumber);
            const rowEndNumbers = positionElements.filter(el => el.rowEndNumber);
            const requiredForPosition =
                typeof requiredCount === "number"
                    ? requiredCount
                    : position === "top" || position === "bottom"
                        ? requiredCount.topBottom
                        : requiredCount.leftRight;
            // Texts this position's repeat and identifier passes remove.
            const positionTexts = new Set<string>();

            // Group elements by structural template if structured, else by
            // normalized exact text. The bucket tracks each variant's own
            // page set so removalsByPage only receives variants that
            // actually appeared on that page (not the whole template family).
            type Bucket = {
                firstNormalized: string;
                firstOriginal: string;
                variantPages: Map<string, Set<number>>;
                pageIndices: Set<number>;
            };
            const buckets = new Map<string, Bucket>();

            // A joined row often carries the page number next to the running
            // head ("166 | Elegies of Diaspora"), so its digits don't count
            // (see `rowTemplateKey`); a single line keeps exact text matching. MuPDF can emit the same
            // running head as one line on some pages and as several on
            // others, so a single line whose text a joined row also has counts
            // with that row.
            const rowKey = (el: MarginElement, normalized: string) =>
                isStructuredPageNumber(el.text) ? null : `row:${rowTemplateKey(normalized)}`;
            const rowKeyByText = new Map<string, string>();
            for (const el of elements) {
                if (!el.lineCount) continue;
                const normalized = normalizeText(el.text);
                const key = rowKey(el, normalized);
                if (key) rowKeyByText.set(normalized, key);
            }

            // Rows in the zone only across its edge repeat only with each
            // other: a word of a running head that reaches past the edge must
            // not join the same word of the body's first row on other pages.
            for (const el of elements) {
                const normalized = normalizeText(el.text);
                const key = (el.acrossEdge ? "edge|" : "") + (isStructuredPageNumber(el.text)
                    ? `tpl:${templateKey(el.text)}`
                    : el.lineCount
                        ? rowKey(el, normalized)!
                        : rowKeyByText.get(normalized) ?? `txt:${normalized}`);
                let bucket = buckets.get(key);
                if (!bucket) {
                    bucket = {
                        firstNormalized: normalized,
                        firstOriginal: el.text,
                        variantPages: new Map(),
                        pageIndices: new Set(),
                    };
                    buckets.set(key, bucket);
                }
                let pagesForVariant = bucket.variantPages.get(normalized);
                if (!pagesForVariant) {
                    pagesForVariant = new Set();
                    bucket.variantPages.set(normalized, pagesForVariant);
                }
                pagesForVariant.add(el.pageIndex);
                bucket.pageIndices.add(el.pageIndex);
            }

            for (const [key, bucket] of buckets) {
                // Rows read across the zone's edge need three pages, also in
                // short documents: a heading repeated on two pages ("Method")
                // reaches past the edge too.
                const required = key.startsWith("edge|")
                    ? Math.max(requiredForPosition, MIN_ACROSS_EDGE_REPEAT_PAGES)
                    : requiredForPosition;
                if (bucket.pageIndices.size < required) continue;

                // Left/right repeats must clear a substance bar so common
                // body edge words (the, of, and, …) that recur in the wide
                // side-margin zone of justified multi-column layouts are not
                // mistaken for repeating side marginalia. See
                // `isSubstantialSideMarginText`.
                if (
                    (position === "left" || position === "right")
                    && !isSubstantialSideMarginText(bucket.firstNormalized)
                ) {
                    continue;
                }

                const pages = Array.from(bucket.pageIndices).sort((a, b) => a - b);

                // candidate.text stays as exact normalized text — external
                // consumers (testPdfHandlers, extractionOverlay) match
                // candidate.text against line text. Internal Map/Set keys
                // (tpl:/row:/txt:) are scoped to this function only. A
                // joined-row bucket lists every variant, so the smart filter
                // finds each one's reason (and spares heading-sized ones).
                if (key.replace(/^edge\|/u, "").startsWith("row:")) {
                    for (const [variant, variantPages] of bucket.variantPages) {
                        candidates.push({
                            text: variant,
                            originalText: variant === bucket.firstNormalized ? bucket.firstOriginal : variant,
                            pageIndices: Array.from(variantPages).sort((a, b) => a - b),
                            reason: "repeat",
                            position,
                        });
                    }
                } else {
                    candidates.push({
                        text: bucket.firstNormalized,
                        originalText: bucket.firstOriginal,
                        pageIndices: pages,
                        reason: "repeat",
                        position,
                    });
                }

                for (const [variant, variantPages] of bucket.variantPages) {
                    textsToRemove.add(variant);
                    textsBeforeRuns.add(variant);
                    positionTexts.add(variant);
                    for (const p of variantPages) {
                        if (!removalsByPage.has(p)) {
                            removalsByPage.set(p, new Set());
                        }
                        removalsByPage.get(p)!.add(variant);
                        removalPlaces.add(`${p}|${position}|${variant}`);
                    }
                }
            }

            // Single-page margin links / repository identifiers are usually
            // publisher chrome, preprint side labels, or footer link-outs.
            // Unlike running heads, they often appear only once, so the
            // repeat threshold cannot catch them. Keep this anchored to
            // standalone identifiers; prose lines that merely contain a URL
            // or email remain eligible for extraction.
            const identifierBuckets = new Map<string, {
                originalText: string;
                pageIndices: Set<number>;
            }>();
            for (const el of elements) {
                const normalized = normalizeText(el.text);
                if (textsToRemove.has(normalized)) continue;
                if (!isStandaloneExternalIdentifier(el.text)) continue;

                let bucket = identifierBuckets.get(normalized);
                if (!bucket) {
                    bucket = {
                        originalText: el.text,
                        pageIndices: new Set(),
                    };
                    identifierBuckets.set(normalized, bucket);
                }
                bucket.pageIndices.add(el.pageIndex);

                textsToRemove.add(normalized);
                textsBeforeRuns.add(normalized);
                positionTexts.add(normalized);
                if (!removalsByPage.has(el.pageIndex)) {
                    removalsByPage.set(el.pageIndex, new Set());
                }
                removalsByPage.get(el.pageIndex)!.add(normalized);
                removalPlaces.add(`${el.pageIndex}|${position}|${normalized}`);
            }

            for (const [text, bucket] of identifierBuckets) {
                candidates.push({
                    text,
                    originalText: bucket.originalText,
                    pageIndices: Array.from(bucket.pageIndices).sort(
                        (a, b) => a - b,
                    ),
                    reason: "identifier",
                    position,
                });
            }

            // Detect page number sequences
            if (detectPageSequences) {
                // Mark `entries` as page numbers on their pages.
                const markPageNumbers = (entries: PageNumberEntry[], fromRuns: boolean) => {
                    const seenTexts = new Set<string>();
                    for (const { el } of entries) {
                        const normalized = normalizeText(el.text);

                        if (!seenTexts.has(normalized) && !textsToRemove.has(normalized)) {
                            seenTexts.add(normalized);

                            candidates.push({
                                text: normalized,
                                originalText: el.text,
                                pageIndices: [el.pageIndex],
                                reason: "page_number",
                                position,
                            });
                        }

                        textsToRemove.add(normalized);
                        if (!fromRuns) textsBeforeRuns.add(normalized);

                        if (!removalsByPage.has(el.pageIndex)) {
                            removalsByPage.set(el.pageIndex, new Set());
                        }
                        removalsByPage.get(el.pageIndex)!.add(normalized);
                        removalPlaces.add(`${el.pageIndex}|${position}|${normalized}`);
                    }
                };

                // Manuscript line numbers in the left zone, read from all
                // of the zone's numerals (a footer's page numbers removed
                // on other pages are line numbers here) and removed whole,
                // on the pages they number. They do not feed
                // `textsBeforeRuns`: other zones' page numbers are not
                // line numbers.
                if (pageNumberRuns && position === "left") {
                    // With the numbers of rows in the header and footer
                    // zones (`leftCorner`).
                    const corners = [...(analysis.elements.get("top") ?? []), ...(analysis.elements.get("bottom") ?? [])]
                        .filter((el) => el.leftCorner);
                    for (const { entries } of pageNumberBuckets([...elements, ...corners], new Set())) {
                        const lineNumbered = lineNumberingPages(entries, analysedPages);
                        markPageNumbers(entries.filter(({ el }) => lineNumbered.has(el.pageIndex)), true);
                    }
                }

                // Skip elements already covered by the repeat/templating
                // pass — otherwise a co-located "Page K" family (already
                // removed) and a "K of 13" family would interleave into
                // [1,1,2,2,3,3,...], breaking strict increase and silently
                // dropping the second family. This pass skips texts removed
                // in ANY position so far, which also keeps numerals that
                // another zone's page numbers account for out of this
                // zone's increasing-sequence check.
                for (const { entries, onePerPage } of pageNumberBuckets(elements, textsBeforeRuns)) {
                    // Distinct-page guard: count distinct pages, not raw
                    // element count. With the relaxed threshold of 2, a
                    // single page that emits two numeric-looking margin
                    // elements would otherwise pass the gate and be
                    // classified as a "sequence" of length 1.
                    if (onePerPage.length < requiredForPosition) continue;

                    // Check if values form an increasing sequence (one per page)
                    const values = onePerPage.map((p) => p.value);
                    if (!isIncreasingSequence(values)) continue;
                    // With page-number runs on (PDF schema 5), the values
                    // must also advance with the pages, and only each
                    // page's own number (or the next, on a two-up scan) is
                    // marked: the other numbers in the zone are content,
                    // such as a contents page's page references.
                    if (pageNumberRuns && !advancesWithPages(onePerPage)) continue;

                    // These are page numbers - mark all bucket-local
                    // elements on the matched pages. Iterating the
                    // bucket (not the combined page-number elements)
                    // keeps cross-bucket text from being marked when a
                    // page legitimately carries both scripts.
                    const valueByPage = new Map(
                        onePerPage.map((p) => [p.el.pageIndex, p.value]),
                    );
                    markPageNumbers(
                        entries.filter(({ el, value }) => {
                            const pageValue = valueByPage.get(el.pageIndex);
                            if (pageValue === undefined) return false;
                            return !pageNumberRuns || value === pageValue || value === pageValue + 1;
                        }),
                        false,
                    );

                    if (isAnalyzerLoggingEnabled()) {
                        pdfLog(`[MarginFilter] Detected page number sequence in ${position} zone: ${values.slice(0, 5).join(", ")}...`, 3);
                    }
                }

                // Runs of page numbers that advance with the page index.
                // They catch what the whole-zone check above misses: a
                // zone whose numerals do not form one increasing sequence
                // (stray numerals, numbering restarts), and page numbers
                // skipped there because another zone removed the same
                // text on other pages (a reprinted article's own
                // pagination in the header of a thesis numbered in the
                // footer). A run is strong evidence on its own, so this
                // pass reads every numeral in this zone that its repeat
                // and identifier passes left, and marks only the run's
                // value on each page. Header and footer only: in the side
                // zones, footnote markers and numbered items at the text
                // edge also advance one per page.
                if (pageNumberRuns && (position === "top" || position === "bottom")) {
                    for (const { entries, onePerPage } of pageNumberBuckets(elements, positionTexts)) {
                        const runs = constantOffsetRuns(
                            onePerPage,
                            Math.max(requiredForPosition, MIN_OFFSET_RUN_PAGES),
                        );
                        if (runs.length === 0) continue;
                        const runValueByPage = new Map(
                            runs.map((p) => [p.el.pageIndex, p.value]),
                        );
                        markPageNumbers(
                            entries.filter(({ el, value }) => runValueByPage.get(el.pageIndex) === value),
                            true,
                        );

                        if (isAnalyzerLoggingEnabled()) {
                            pdfLog(`[MarginFilter] Detected page number runs in ${position} zone: ${runs.slice(0, 5).map((p) => p.value).join(", ")}...`, 3);
                        }
                    }
                }

                // Page numbers at the end of joined rows (see
                // `rowEndNumber`). Joined rows also hold running text, whose
                // numbers (subscripts, years, table values) can increase by
                // chance, so these count only when value minus page index
                // stays the same on enough pages: they step with the pages.
                // Page numbers that stand apart on other pages (where the
                // running head sat further away) count toward the same run,
                // so changing header spacing does not split the evidence; a
                // run needs joined-row numbers on two pages. A standalone
                // number counts only on a page with few numbers in this zone:
                // pages of formulas or tables offer so many that one steps
                // with the pages by chance.
                // Numbers this zone already removes (the passes above found
                // them) are evidence too, whatever the page around them. Like
                // the runs above, these never feed `textsBeforeRuns`.
                const isRemoved = (el: MarginElement) =>
                    removalsByPage.get(el.pageIndex)?.has(normalizeText(el.text)) ?? false;
                const byOffset = new Map<number, MarginElement[]>();
                if (rowEndNumbers.length > 0) {
                    const numberLike = [...rowEndNumbers, ...elements.filter(
                        el => !el.lineCount && isPageNumberPattern(el.text),
                    )];
                    const numbersOnPage = new Map<number, number>();
                    for (const el of numberLike) {
                        numbersOnPage.set(el.pageIndex, (numbersOnPage.get(el.pageIndex) ?? 0) + 1);
                    }
                    const standaloneNumbers = numberLike.filter(
                        el => !el.rowEndNumber
                            && (isRemoved(el) || numbersOnPage.get(el.pageIndex)! <= MAX_PAGE_NUMBER_CANDIDATES),
                    );
                    for (const el of [...rowEndNumbers, ...standaloneNumbers]) {
                        // Figure tick labels and exponents are set tiny.
                        if (!isRemoved(el) && !(el.line.font?.size >= MIN_PAGE_NUMBER_FONT_SIZE)) continue;
                        const value = parsePageNumber(el.text);
                        if (value === null) continue;
                        const offset = value - el.pageIndex;
                        let group = byOffset.get(offset);
                        if (!group) {
                            group = [];
                            byOffset.set(offset, group);
                        }
                        group.push(el);
                    }
                }
                for (const group of byOffset.values()) {
                    if (new Set(group.filter(el => el.rowEndNumber).map(el => el.pageIndex)).size < 2) continue;
                    if (new Set(group.map(el => el.pageIndex)).size < Math.max(2, requiredForPosition)) continue;
                    for (const el of group) {
                        if (isRemoved(el)) continue;
                        const normalized = normalizeText(el.text);
                        candidates.push({
                            text: normalized,
                            originalText: el.text,
                            pageIndices: [el.pageIndex],
                            reason: "page_number",
                            position,
                        });
                        textsToRemove.add(normalized);
                        if (!removalsByPage.has(el.pageIndex)) {
                            removalsByPage.set(el.pageIndex, new Set());
                        }
                        removalsByPage.get(el.pageIndex)!.add(normalized);
                        removalPlaces.add(`${el.pageIndex}|${position}|${normalized}`);
                    }
                }

                // Running heads that carry their own page number ("xiv
                // Preface", "22 Tensors", PDF schema 5): the number changes
                // the text on every page, so no repeat removes them. Header
                // zone only (see `inlineFolioHeads`). They are removed by their
                // place (`runningHeadBoxes`): a heading lower in the zone may
                // say the same.
                if (runningHeads && position === "top") {
                    for (const el of inlineFolioHeads(elements, requiredForPosition)) {
                        if (isRemoved(el)) continue;
                        candidates.push({
                            text: normalizeText(el.text),
                            originalText: el.text,
                            pageIndices: [el.pageIndex],
                            reason: "running_head",
                            position,
                        });
                        const boxes = runningHeadBoxes.get(el.pageIndex);
                        if (boxes) boxes.push(el.bbox);
                        else runningHeadBoxes.set(el.pageIndex, [el.bbox]);
                    }
                }
            }
        }

        return {
            candidates,
            textsToRemove,
            removalsByPage,
            ...(runningHeads ? { runningHeads, runningHeadBoxes, removalPlaces } : {}),
        };
    }

    /**
     * Filter a page using smart removal results.
     * Removes lines that match identified repeating/page-number elements.
     *
     * `bodyStyles` (optional) spares the simple-margin drop for lines whose
     * font matches a document body style, so tight-margin layouts
     * keep body text packed near the page edge.
     *
     * `primaryBodyStyle` (optional) spares the smart-removal drop for
     * heading-sized lines (font size > primary body size × 1.2). Running
     * headers are body-sized or smaller by convention, so a candidate-text
     * match on a heading-sized line is almost always the document's actual
     * title or section heading sharing text with a small-font running
     * header elsewhere — keep it.
     *
     * `textRows` must match the setting the removal result was computed
     * with (see `collectMarginElements`). `proseRows` spares the words of
     * justified prose rows (see `proseRowLines`). Both follow the preset's
     * `marginTextRows`; they default to the current schema's.
     */
    static filterPageWithSmartRemoval(
        page: RawPageData,
        margins: MarginSettings,
        marginZone: MarginSettings,
        removalResult: MarginRemovalResult,
        bodyStyles?: TextStyle[],
        primaryBodyStyle?: TextStyle,
        textRows: boolean = CURRENT_PDF_EXTRACTION_PRESET.marginTextRows,
        proseRows: boolean = textRows,
    ): RawPageData {
        const pageRemovals = removalResult.removalsByPage.get(page.pageIndex);
        // Per-text reason lookup so the heading-spare can apply only to
        // `repeat` removals — page-number sequences and identifier matches
        // are structural classifications that must NOT be overridden by
        // font size (a large page-number stamp is still a page number).
        const { reasonByText, endTexts, endKeys } = candidateLookups(removalResult.candidates);

        // Smart removal matches text rows, as the analysis collected them
        // (see `collectTextRows`), and removes or keeps a row's lines
        // together. A heading-sized row whose text matches a `repeat` or
        // `running_head` candidate is spared: a line whose font already meets
        // the heading-size threshold cannot be a running header/footer on this
        // page regardless of textual identity with a small-font running header
        // elsewhere. This protects article titles and section headings whose
        // text happens to recur as a running header on subsequent pages. The
        // spare is gated to those reasons so page-number sequences and
        // identifier matches (URLs, DOIs in margins) remain force-removed.
        //
        // The analysis pass reports slightly different line boxes, so it may
        // have read a row's lines as rows of their own; such lines still
        // match on their own text. A running head can also share its row with
        // other text set right beside it, such as a figure label or a photo
        // credit: a row's leading or trailing run of lines matching a repeat
        // or identifier candidate in the same zone is removed, by exact text
        // for one line and digits aside for a substantial run of several
        // that carries text (see `rowTemplateKey`).
        //
        // Words of a justified prose row are never removed (see
        // `proseRowLines`): a common word at the edge of a body row may
        // match a running head's text.
        const removedLines = new Set<RawLine>();
        let pageRows: TextRow[] | undefined;
        const rows = () => (pageRows ??= collectTextRows(page, textRows));
        // A running head set with wide word spaces is a prose row on its page
        // too: one whose lines are all removals here, page numbers aside, by
        // their own text or that of the text row they joined ("journal of"
        // of a head with mixed word spaces), is not spared. A body row holds
        // lines no running head repeats.
        let rowTexts: Map<RawLine, string> | undefined;
        const removedHere = (line: RawLine) => {
            if (pageRemovals!.has(normalizeText(line.text))) return true;
            if (!rowTexts) {
                rowTexts = new Map();
                for (const row of rows()) for (const l of row.lines) rowTexts.set(l, normalizeText(row.text));
            }
            return pageRemovals!.has(rowTexts.get(line) ?? "");
        };
        const acrossEdge = removalResult.runningHeads === true;
        const prose = textRows && proseRows
            ? proseRowLines(page, marginZone, acrossEdge, row => {
                if (!pageRemovals || pageRemovals.size === 0) return false;
                const lines = row.filter(line => !/\p{N}/u.test(line.text));
                return lines.length > 0 && lines.every(removedHere);
            })
            : null;
        const inZone = (bbox: BoundingBox) =>
            getMarginPosition(bbox, page.width, page.height, marginZone, acrossEdge) !== null;
        // A row in a zone only across its edge matches only what that zone
        // removes: a section number at the top of the page is not the page
        // number found in the footer.
        const removable = (bbox: BoundingBox, text: string): boolean => {
            if (!pageRemovals?.has(text)) return false;
            const position = getMarginPosition(bbox, page.width, page.height, marginZone, acrossEdge);
            if (!position) return false;
            return position === getMarginPosition(bbox, page.width, page.height, marginZone)
                || (removalResult.removalPlaces?.has(`${page.pageIndex}|${position}|${text}`) ?? false);
        };
        // Running heads found by their place (`runningHeadBoxes`): the row
        // at that place, not every row with its text.
        const headBoxes = removalResult.runningHeadBoxes?.get(page.pageIndex) ?? [];
        const isHeadBox = (bbox: BoundingBox) => headBoxes.some(box =>
            Math.abs(box.l - bbox.l) <= 1 && Math.abs(box.t - bbox.t) <= 1
            && Math.abs(box.r - bbox.r) <= 1 && Math.abs(box.b - bbox.b) <= 1);
        // A joined row is judged as a heading by its whole text, set in
        // heading-sized type throughout.
        const remove = (lines: RawLine[], reason: RemovalCandidate["reason"] | undefined) => {
            if (prose) lines = lines.filter(line => !prose.has(line));
            if (lines.length === 0) return;
            const text = lines.length > 1 ? joinRowText(lines) : null;
            if (
                (reason === "repeat" || reason === "running_head")
                && lines.every(line =>
                    StyleAnalyzer.isHeadingLine(text === null ? line : { ...line, text }, primaryBodyStyle),
                )
            ) {
                return;
            }
            for (const line of lines) removedLines.add(line);
        };
        const removeEndRun = (lines: RawLine[]): boolean => {
            const position = getMarginPosition(unionBBox(lines), page.width, page.height, marginZone, acrossEdge);
            if (!position) return false;
            const matches = lines.length === 1
                ? endTexts.has(`${position}|${normalizeText(lines[0].text)}`)
                : endKeys.has(`${position}|${rowTemplateKey(joinRowText(lines))}`);
            if (!matches) return false;
            remove(lines, "repeat");
            return true;
        };
        if ((pageRemovals && pageRemovals.size > 0) || endTexts.size > 0 || headBoxes.length > 0) {
            for (const row of rows()) {
                const normalized = normalizeText(row.text);
                if (removable(row.bbox, normalized)) {
                    remove(row.lines, reasonByText.get(normalized));
                    continue;
                }
                if (isHeadBox(row.bbox) && inZone(row.bbox)) {
                    remove(row.lines, "running_head");
                    continue;
                }
                const n = row.lines.length;
                if (n === 1) continue;
                for (const [k, line] of row.lines.entries()) {
                    const text = normalizeText(line.text);
                    if (isHeadBox(line.bbox) && inZone(line.bbox)) {
                        remove([line], "running_head");
                        continue;
                    }
                    if (!removable(line.bbox, text)) continue;
                    // A page number only ever opens or closes a row; the
                    // same digits inside running text stay.
                    const reason = reasonByText.get(text);
                    if (reason === "page_number" && k !== 0 && k !== n - 1) continue;
                    remove([line], reason);
                }
                let headEnd = 0;
                for (let k = n - 1; k >= 1; k--) {
                    if (removeEndRun(row.lines.slice(0, k))) {
                        headEnd = k;
                        break;
                    }
                }
                for (let k = Math.max(1, headEnd); k < n; k++) {
                    if (removeEndRun(row.lines.slice(k))) break;
                }
            }
        }

        const filteredBlocks = page.blocks.map(block => {
            if (block.type !== "text" || !block.lines) {
                return block;
            }

            const filteredLines = block.lines.filter(line => {
                // Drop if entirely in simple margins UNLESS the line looks
                // like body content packed near the page edge: same font
                // as a body style AND substantive multi-word text. Single-
                // token strings in the body font (page numbers, short
                // labels) are still treated as marginalia.
                if (!this.isInsideContentArea(line, page.width, page.height, margins)) {
                    if (!bodyStyles || !StyleAnalyzer.looksLikeBodyContent(line, bodyStyles)) {
                        return false;
                    }
                }

                return !removedLines.has(line);
            });

            return {
                ...block,
                lines: filteredLines,
            };
        }).filter(block => {
            if (block.type === "text") {
                return block.lines && block.lines.length > 0;
            }
            return true;
        });

        return {
            ...page,
            blocks: filteredBlocks,
        };
    }

    /**
     * Log removal candidates when {@link ExtractionSettings.analyzerLogging} is enabled.
     */
    static logRemovalCandidates(result: MarginRemovalResult): void {
        if (!isAnalyzerLoggingEnabled()) return;

        if (result.candidates.length === 0) {
            pdfLog("[MarginFilter] No margin elements identified for removal", 3);
            return;
        }

        pdfLog(`[MarginFilter] Identified ${result.candidates.length} elements for removal:`, 3);

        // Group by position for cleaner output
        const byPosition = new Map<MarginPosition, RemovalCandidate[]>();
        for (const candidate of result.candidates) {
            if (!byPosition.has(candidate.position)) {
                byPosition.set(candidate.position, []);
            }
            byPosition.get(candidate.position)!.push(candidate);
        }

        for (const [position, candidates] of byPosition) {
            pdfLog(`\n  ${position.toUpperCase()} zone:`, 3);

            for (const candidate of candidates) {
                const pages = candidate.pageIndices;
                const pageStr = pages.length > 10
                    ? `pages ${pages.slice(0, 5).join(", ")}... (${pages.length} total)`
                    : `pages ${pages.join(", ")}`;

                const reasonTag = candidate.reason === "page_number" ? " [PAGE#]" : "";
                const displayText = candidate.originalText.slice(0, 50);

                pdfLog(`    "${displayText}"${reasonTag} (${pageStr})`, 3);
            }
        }
    }
}
