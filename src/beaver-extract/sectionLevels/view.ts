/** A document's headings with everything the model's inputs need worked out once. */

import type { Contents } from "./contents";
import type { Entry } from "./entries";
import { romanValue } from "./numbering";
import { int, length, pattern, slice, strip, stripChars, words } from "./python";
import { normalize } from "./text";

/** How a heading's number is written: "一、" and "（一）" are two series, and so are "1." and "1)". */
export interface NumberForm {
    /** Empty without a number. */
    key: string;
    /** The key without the signs around the number. */
    head: string;
    /** The number stands alone on its line. */
    alone: boolean;
    word?: string;
    /** What the key is made of. */
    parts: readonly (string | boolean | null)[];
}

export interface HeadingView {
    entries: readonly Entry[];
    /** Entry indexes by page. */
    pages: ReadonlyMap<number, readonly number[]>;
    /** `ruleLevels`. */
    rules: readonly number[];
    /** The number's values from the outermost: "2.3.1" is [2, 3, 1]. */
    paths: readonly (readonly number[])[];
    /** Normalized text without digits. */
    masked: readonly string[];
    /** Normalized text without its number. */
    bare: readonly string[];
    /** Scheme, word and depth of the number; empty without one. */
    numbers: readonly string[];
    forms: readonly NumberForm[];
    /** Style, and whether the heading is centered. */
    looks: readonly string[];
    contents: Contents;
    /** Entry to depth of its row, in a reliable contents page. */
    inContents: ReadonlyMap<number, number>;
    /** Entry to depth of its row, in a trusted outline. */
    inOutline: ReadonlyMap<number, number>;
}

const DIGITS = /\p{Nd}+/gu;
const FIRST_DIGITS = /\p{Nd}+/u;
const CJK_VALUES = new Map([..."〇一二三四五六七八九"].map((c, i): [string, number] => [c, i]));
CJK_VALUES.set("零", 0);

function cjkValue(text: string): number {
    let total = 0;
    let digit: number | null = null;
    for (const c of text) {
        if (c === "十" || c === "百") {
            total += (digit ?? 1) * (c === "十" ? 10 : 100);
            digit = null;
        } else {
            digit = CJK_VALUES.get(c) ?? digit;
        }
    }
    return total + (digit ?? 0);
}

/** A letter's place in the alphabet. */
const letterValue = (text: string): number => (slice(text, 0, 1).toUpperCase() || "@").codePointAt(0)! - 64;

function numberPath({ numbering }: Entry): readonly number[] {
    if (!numbering) return [];
    const text = stripChars(numbering.text, "()（）. ");
    let value: number | null;
    switch (numbering.scheme) {
        case "decimal":
        case "appendix":
            return text.split(/[.．]/u).map((part) => {
                const own = strip(part);
                return /^\p{Nd}+$/u.test(own) ? int(own) : letterValue(own);
            });
        case "roman":
        case "lower_roman":
            value = romanValue(text);
            break;
        case "letter":
        case "lower_letter":
            value = letterValue(text);
            break;
        case "cjk":
            value = cjkValue(text);
            break;
        case "word": {
            const digits = FIRST_DIGITS.exec(text);
            value = digits ? int(digits[0]) : cjkValue(text) || romanValue(text.includes(" ") ? words(text).pop()! : text);
        }
    }
    return value ? [value] : [];
}

const LONE_NUMBER = pattern("^\\W*([IVXLC]+|\\d{1,3}|[A-Z]|[ivx]+|[一二三四五六七八九十]+)\\W*$");
const NUMBER_TEXT = /\p{Nd}+|[〇零一二三四五六七八九十百]+/gu;
const AFTER_NUMBER = ".):：、）";
const LETTER_SCHEMES: readonly string[] = ["roman", "lower_roman", "letter", "lower_letter"];
const NO_FORM: NumberForm = { key: "", head: "", alone: false, parts: [] };

function numberForm({ text, numbering }: Entry): NumberForm {
    const lone = LONE_NUMBER.exec(text)?.[1];
    if (lone !== undefined) {
        const kind = /^\p{Nd}+$/u.test(lone) ? "digit" : romanValue(lone) && lone !== "C" ? "roman" : "other";
        return { key: `alone|${kind}`, head: `alone|${kind}`, alone: true, parts: ["alone", kind] };
    }
    if (!numbering) return NO_FORM;
    const own = strip(numbering.text);
    const rest = slice(strip(slice(text, length(numbering.text))), 0, 1);
    const shape = LETTER_SCHEMES.includes(numbering.scheme) ? "#" : own.replace(NUMBER_TEXT, "#");
    const after = AFTER_NUMBER.includes(rest) ? rest : "";
    const opens = own.startsWith("(") || own.startsWith("（");
    const head = `${numbering.scheme}|${numbering.word ?? ""}|${+opens}`;
    return {
        key: `${head}|${shape}|${after}`,
        head,
        alone: false,
        word: numbering.word,
        parts: [numbering.scheme, numbering.word ?? null, opens, shape, after],
    };
}

/** Normalized texts without digits (`HeadingView.masked`). */
export const maskedTexts = (entries: readonly Entry[]): string[] => entries.map((e) => e.normalized.text.replace(DIGITS, ""));

export function headingView(
    base: Pick<HeadingView, "entries" | "pages" | "rules" | "masked" | "contents" | "inOutline">,
): HeadingView {
    const { entries, contents } = base;
    const inContents = new Map<number, number>();
    if (contents.reliable) for (const { entry, depth } of contents.rows) if (entry !== null) inContents.set(entry, depth);
    return {
        ...base,
        inContents,
        paths: entries.map(numberPath),
        bare: entries.map(({ text, numbering, normalized }) => (numbering ? normalize(slice(text, length(numbering.text))) : normalized.text)),
        numbers: entries.map(({ numbering: n }) => (n ? `${n.scheme}|${n.word ?? ""}|${n.depth ?? ""}` : "")),
        forms: entries.map(numberForm),
        looks: entries.map((e) => `${e.style}|${+e.centered}`),
    };
}
