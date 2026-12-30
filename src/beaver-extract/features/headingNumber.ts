/**
 * Numbering of headings: "2.3.1 Results", "IV. DISCUSSION", "Appendix B",
 * "第三章 …". Read from the text alone, so what it gives is a reading, not a
 * decision: "I." is a roman numeral here and a letter in "H., I., J.".
 *
 * Worker-safe: imports only sibling modules.
 */

import { CJK_LETTERS } from "./text";

export type HeadingNumberKind =
    /** Arabic numbers: "2", "2.3.1". */
    | "decimal"
    /** A roman numeral: "IV.", "ii)". */
    | "roman"
    /** A letter, with numbers after it or not: "B.", "(b)", "A.1". */
    | "letter"
    /** A Chinese numeral: "三、", "（一）". */
    | "chinese";

export interface HeadingNumber {
    /** The numbering as printed, marks included ("2.3.1", "Chapter IV:", "（一）"). */
    label: string;
    kind: HeadingNumberKind;
    /** Values from the outermost: [2, 3, 1]; a letter counts from A = 1. */
    path: number[];
    /** The word the number follows, in English ("chapter", "part", "appendix", …). */
    word?: HeadingWord;
    /** Set in parentheses: "(a)", "a)", "（一）". */
    parenthesized?: true;
}

export type HeadingWord = "volume" | "part" | "chapter" | "section" | "appendix" | "article" | "lecture";

const WORDS: Record<HeadingWord, string> = {
    volume: "volume|band|tome|tomo",
    part: "part|teil|partie|parte|deel|część|часть",
    chapter: "chapter|kapitel|chapitre|cap[ií]tulo|capitolo|hoofdstuk|rozdział|глава",
    section: "section|abschnitt|secci[oó]n|sezione|seção|paragraaf|§",
    appendix: "appendix|appendices|annex|annexe|anhang|anexo|ap[eé]ndice|apêndice|appendice|bijlage|приложение",
    article: "article|artikel|art[ií]culo|articolo|artigo|art\\.",
    lecture: "lecture|lesson|unit|module|vorlesung|le[cç]on|lección|lezione",
};
/** Units counted after "第" and "제". */
const CJK_UNITS: Record<string, HeadingWord> = {
    编: "part", 編: "part", 篇: "part", 部: "part", 편: "part", 부: "part",
    章: "chapter", 장: "chapter",
    节: "section", 節: "section", 절: "section",
    条: "article", 條: "article", 조: "article",
    卷: "volume", 권: "volume",
};

const NUMBER_WORDS: Record<string, number> = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

const ROMAN = "[ivxlc]{1,8}";
const CHINESE = "[〇零一二三四五六七八九十百]{1,5}";
const DOT = String.raw`\s?[.]\s?`;

const WORD_RE = new RegExp(`^(${Object.values(WORDS).join("|")})(?:\\s*(\\d{1,3}(?:${DOT}\\d{1,3}){0,4})|\\s+(?:(${ROMAN})|([a-z])(?:[.]?(\\d{1,3}))?|(${Object.keys(NUMBER_WORDS).join("|")})))(?![\\p{L}\\p{N}])\\s*[.:)]?`, "iu");
const CJK_WORD_RE = new RegExp(`^[第제]\\s*(?:(\\d{1,3})|(${CHINESE}))\\s*([${Object.keys(CJK_UNITS).join("")}])`, "u");
const PAREN_RE = new RegExp(`^(\\()?\\s*(?:(\\d{1,2})|(${ROMAN})|([a-z])|(${CHINESE}))\\s*\\)`, "iu");
/** A bare number needs a title after it; one with a dot or several levels is numbering by itself. */
const DECIMAL_RE = new RegExp(`^(\\d{1,2}(?:${DOT}\\d{1,3}){1,9}|\\d{1,3})(?![\\d\\p{Ll}%,/-])(\\s*[.:、])?(?=\\s|$|\\p{Lu}\\p{L}|[${CJK_LETTERS}])`, "u");
const LETTER_PATH_RE = /^([A-Z])[.-]?(\d{1,2}(?:\.\d{1,2}){0,3})(?=[.:]?(?:\s|$))[.:]?/u;
const ROMAN_RE = /^((?=[IVXLC])(?:X{0,3}|XL|LX{0,3}|XC|C{1,3})(?:IX|IV|V?I{0,3}))(?:[.:]|(?=\s+\p{Lu}\p{L}))/u;
const LETTER_RE = /^([A-Z])[.:](?=\s|$)/u;
const CHINESE_RE = new RegExp(`^(${CHINESE})\\s*[、.]`, "u");
/** Letters that a single-character numeral is read as roman for; others are letters. */
const ROMAN_SINGLES = /^[ivx]$/iu;
const ROMAN_NUMERAL = /^(?=.)c{0,3}(?:xc|xl|l?x{0,3})(?:ix|iv|v?i{0,3})$/iu;

const ROMAN_VALUES: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };

function romanValue(text: string): number | null {
    if (!ROMAN_NUMERAL.test(text)) return null;
    let sum = 0;
    const values = [...text.toLowerCase()].map((ch) => ROMAN_VALUES[ch]);
    values.forEach((v, i) => (sum += v < (values[i + 1] ?? 0) ? -v : v));
    return sum;
}

const CHINESE_DIGITS = "〇一二三四五六七八九";

function chineseValue(text: string): number | null {
    let total = 0;
    let digit: number | null = null;
    for (const ch of text.replace(/零/gu, "〇")) {
        const d = CHINESE_DIGITS.indexOf(ch);
        if (d >= 0) digit = d;
        else {
            total += (digit ?? 1) * (ch === "百" ? 100 : 10);
            digit = null;
        }
    }
    total += digit ?? 0;
    return total > 0 ? total : null;
}

const letterValue = (ch: string) => ch.toLowerCase().charCodeAt(0) - 96;
const decimalPath = (text: string) => text.split(".").map((part) => parseInt(part, 10));

/** A single letter or a roman numeral; null when it is neither ("civil"). */
function numeral(text: string): Pick<HeadingNumber, "kind" | "path"> | null {
    if (text.length > 1 || ROMAN_SINGLES.test(text)) {
        const value = romanValue(text);
        return value === null ? null : { kind: "roman", path: [value] };
    }
    return { kind: "letter", path: [letterValue(text)] };
}

/** The numbering a heading's text opens with, or null. */
export function parseHeadingNumber(heading: string): HeadingNumber | null {
    // NFKC turns full-width digits, letters, dots and parentheses into plain ones.
    const text = heading.normalize("NFKC").trim();
    const found = (match: RegExpExecArray, number: Pick<HeadingNumber, "kind" | "path"> | null, extra: Partial<HeadingNumber> = {}): HeadingNumber | null =>
        number && { label: match[0].trim(), ...number, ...extra };

    let m = WORD_RE.exec(text);
    if (m) {
        const word = (Object.keys(WORDS) as HeadingWord[]).find((key) => new RegExp(`^(?:${WORDS[key]})$`, "iu").test(m![1]))!;
        const [, , decimal, roman, letter, letterNumber, spelled] = m;
        const number = decimal
            ? { kind: "decimal" as const, path: decimalPath(decimal) }
            : spelled
              ? { kind: "decimal" as const, path: [NUMBER_WORDS[spelled.toLowerCase()]] }
              : roman
                ? numeral(roman)
                : { kind: "letter" as const, path: [letterValue(letter), ...(letterNumber ? [parseInt(letterNumber, 10)] : [])] };
        if (number) return found(m, number, { word });
    }
    m = CJK_WORD_RE.exec(text);
    if (m) {
        const value = m[1] ? parseInt(m[1], 10) : chineseValue(m[2]);
        return found(m, value ? { kind: m[1] ? "decimal" : "chinese", path: [value] } : null, { word: CJK_UNITS[m[3]] });
    }
    m = PAREN_RE.exec(text);
    if (m) {
        const [, , digits, roman, letter, chinese] = m;
        const value = chinese ? chineseValue(chinese) : null;
        const number = digits
            ? { kind: "decimal" as const, path: [parseInt(digits, 10)] }
            : chinese
              ? value && { kind: "chinese" as const, path: [value] }
              : numeral(roman ?? letter);
        return found(m, number || null, { parenthesized: true });
    }
    m = DECIMAL_RE.exec(text);
    // Three digits need a mark ("100 years").
    if (m && !(/^\d{3}$/u.test(m[1]) && !m[2])) return found(m, { kind: "decimal", path: decimalPath(m[1]) });
    m = LETTER_PATH_RE.exec(text);
    if (m) return found(m, { kind: "letter", path: [letterValue(m[1]), ...decimalPath(m[2])] });
    m = ROMAN_RE.exec(text);
    // A capital before a title without a mark ("I Introduction", but not "C Major"): only I, V, X and longer numerals.
    if (m && (m[1].length > 1 || ROMAN_SINGLES.test(m[1]))) return found(m, numeral(m[1]));
    m = LETTER_RE.exec(text);
    if (m) return found(m, numeral(m[1]));
    m = CHINESE_RE.exec(text);
    if (m) {
        const value = chineseValue(m[1]);
        return found(m, value ? { kind: "chinese", path: [value] } : null);
    }
    return null;
}
