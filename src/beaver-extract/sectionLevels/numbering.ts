/**
 * The number a heading starts with ("2.3.1", "Chapter 4", "IV.", "(a)",
 * "第三章"): its scheme, its text and, where the number says so itself, its depth.
 */

import { int, pattern, squeeze, stripChars } from "./python";

export type Scheme = "decimal" | "appendix" | "roman" | "letter" | "lower_roman" | "lower_letter" | "cjk" | "word";

export interface Numbering {
    scheme: Scheme;
    text: string;
    /** "2.3.1" is three deep; missing where the number doesn't tell. */
    depth?: number;
    /** The division of a `word` number ("Chapter 4"), in English. */
    word?: string;
}

/** Division words of several languages. */
const DIVISIONS: Record<string, string> = {
    part: "part", teil: "part", partie: "part", parte: "part", book: "part",
    chapter: "chapter", kapitel: "chapter", chapitre: "chapter", "capítulo": "chapter",
    capitulo: "chapter", capitolo: "chapter", hoofdstuk: "chapter",
    section: "section", abschnitt: "section", "sección": "section", article: "article",
    appendix: "appendix", annex: "appendix", anhang: "appendix", annexe: "appendix",
    anexo: "appendix", supplement: "appendix",
};
const CJK_DIVISIONS: Record<string, string> = { 编: "part", 篇: "part", 部: "part", 章: "chapter", 节: "section", 節: "section" };
const CJK_NUMBERS = "一二三四五六七八九十百零〇";
const ROMAN = "(?=[IVXLC])(?:C{0,3})(?:XC|XL|L?X{0,3})(?:IX|IV|V?I{0,3})";

const WORD_NUMBER = pattern(
    `^(${Object.keys(DIVISIONS).join("|")})\\s+(\\d+(?:\\.\\d+)*|${ROMAN}|[A-Z]|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\\b[.:]?`,
    "i",
);
const CJK_WORD_NUMBER = pattern(`^第\\s*([\\d${CJK_NUMBERS}]+)\\s*([编篇部章节節])`);
const CJK_LIST_NUMBER = pattern(`^[（(]?([${CJK_NUMBERS}]+)[）)、.．]`);
// A letter right after the number is fine only in scripts without spaces ("3.1金融", not "3D").
const DECIMAL_NUMBER = pattern(
    "^§?\\s*([A-Z]\\.)?(\\d{1,3}(?:\\s?[.．]\\s?\\d{1,3})*)(?:[.．):]?(?=\\s|$|[\\u2e80-\\uffef])|[.):](?=\\D))",
);
const APPENDIX_NUMBER = pattern("^([A-Z](?:\\.\\d{1,3})+)[.)]?\\s");
const ROMAN_NUMBER = pattern(`^\\(?(${ROMAN})[.)]\\s`, "i");
const LETTER_NUMBER = pattern("^\\(?([A-Za-z])[.)]\\s");
const DOT = pattern("\\s?[.．]\\s?");
const UPPER = /[\p{Uppercase}\p{Lt}]/u;
/** A lone larger number is a year or a page number. */
const MAX_LONE_NUMBER = 60;

/**
 * The number `text` starts with, or null. A letter that is also a roman
 * numeral ("C.", "I.") is read as roman.
 */
export function parseNumbering(text: string): Numbering | null {
    const t = squeeze(text);
    let m = WORD_NUMBER.exec(t);
    if (m) return { scheme: "word", text: stripChars(m[0], ".:", false), word: DIVISIONS[m[1].toLowerCase()] };
    m = CJK_WORD_NUMBER.exec(t);
    if (m) return { scheme: "word", text: m[0], word: CJK_DIVISIONS[m[2]] };
    m = CJK_LIST_NUMBER.exec(t);
    if (m) return { scheme: "cjk", text: m[0] };
    m = APPENDIX_NUMBER.exec(t);
    if (m) return { scheme: "appendix", text: m[1], depth: m[1].split(".").length };
    m = DECIMAL_NUMBER.exec(t);
    if (m) {
        const parts = m[2].split(DOT).filter(Boolean);
        if (parts.length === 1 && int(parts[0]) > MAX_LONE_NUMBER) return null;
        return { scheme: "decimal", text: (m[1] ?? "") + parts.join("."), depth: parts.length + (m[1] ? 1 : 0) };
    }
    m = ROMAN_NUMBER.exec(t);
    if (m) return { scheme: UPPER.test(m[1]) ? "roman" : "lower_roman", text: m[1] };
    m = LETTER_NUMBER.exec(t);
    if (m) return { scheme: UPPER.test(m[1]) ? "letter" : "lower_letter", text: m[1] };
    return null;
}

const ROMAN_VALUES: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };

/** The value of a roman numeral, or null. */
export function romanValue(text: string): number | null {
    const values = [...text.toLowerCase()].map((c) => ROMAN_VALUES[c]);
    if (values.length === 0 || values.includes(undefined as never)) return null;
    return values.reduce((sum, v, i) => sum + (v < Math.max(0, ...values.slice(i + 1)) ? -v : v), 0);
}
