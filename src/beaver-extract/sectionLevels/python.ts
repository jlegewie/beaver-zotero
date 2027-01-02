/**
 * Python's text and number rules where JavaScript's differ. The heading-level
 * model is trained on inputs computed in Python, so the runtime follows them.
 */

/** White space as `str.split()` and `\s` see it, for a character class. */
export const WS = "\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
/** Word characters (`\w`), for a character class. */
export const WORD = "\\p{L}\\p{N}_";
/** Word boundary (`\b`). */
export const EDGE = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;

/** Compiles a pattern written with Python's `\s`, `\S`, `\d`, `\D`, `\w`, `\W` and `\b`. */
export function pattern(source: string, flags = ""): RegExp {
    let inClass = false;
    let out = "";
    for (let i = 0; i < source.length; i++) {
        const c = source[i];
        if (c !== "\\") {
            if (c === "[") inClass = true;
            else if (c === "]") inClass = false;
            out += c;
            continue;
        }
        const next = source[++i];
        const set = next === "s" ? WS : next === "d" ? "\\p{Nd}" : next === "w" ? WORD : undefined;
        if (set) out += inClass ? set : `[${set}]`;
        else if (next === "S") out += `[^${WS}]`;
        else if (next === "D") out += "\\P{Nd}";
        else if (next === "W") out += `[^${WORD}]`;
        else if (next === "b") out += EDGE;
        else out += c + next;
        if (inClass && (next === "S" || next === "W" || next === "D" || next === "b")) throw new Error(`\\${next} in a character class`);
    }
    return new RegExp(out, `${flags}u`);
}

const SPACES = new RegExp(`[${WS}]+`, "u");
const EDGE_SPACES = new RegExp(`^[${WS}]+|[${WS}]+$`, "gu");

/** `text.split()`: parts between white space, without empty ones. */
export const words = (text: string): string[] => text.split(SPACES).filter(Boolean);
/** `" ".join(text.split())`. */
export const squeeze = (text: string): string => words(text).join(" ");
/** `text.strip()`. */
export const strip = (text: string): string => text.replace(EDGE_SPACES, "");

/** `text.strip(chars)`, `lstrip`, `rstrip`; `chars` are single UTF-16 units. */
export function stripChars(text: string, chars: string, left = true, right = true): string {
    let a = 0;
    let b = text.length;
    while (left && a < b && chars.includes(text[a])) a++;
    while (right && b > a && chars.includes(text[b - 1])) b--;
    return text.slice(a, b);
}

const ASTRAL = /[\ud800-\udbff]/;

/** `len(text)`: code points. */
export function length(text: string): number {
    if (!ASTRAL.test(text)) return text.length;
    let n = 0;
    for (const _ of text) n++;
    return n;
}

/** `text[start:end]` by code points, with Python's negative positions. */
export const slice = (text: string, start: number, end?: number): string =>
    ASTRAL.test(text) ? [...text].slice(start, end).join("") : text.slice(start, end);

/** `round(x)`: ties go to the even number. */
export function round(x: number): number {
    const low = Math.floor(x);
    const rest = x - low;
    return rest < 0.5 ? low : rest > 0.5 ? low + 1 : low % 2 === 0 ? low : low + 1;
}

/** `round(x, digits)`: the decimal nearest to the exact value, ties to the even digit. */
export function roundTo(x: number, digits: number): number {
    const scaled = Math.abs(x) * 10 ** digits;
    if (Math.abs(scaled - Math.floor(scaled) - 0.5) < 1e-6) {
        // 30 more digits tell an exact tie from a value next to it.
        const exact = x.toFixed(digits + 31);
        const cut = exact.length - 31;
        if (/^50*$/.test(exact.slice(cut))) {
            const down = Number(exact.slice(0, cut));
            return Number(exact[cut - 1]) % 2 === 0 ? down : Number(x.toFixed(digits));
        }
    }
    return Number(x.toFixed(digits));
}

const DIGIT = /\p{Nd}/u;

/** `int(text)` of decimal digits of any script. */
export function int(text: string): number {
    let value = 0;
    for (const c of text) {
        const code = c.codePointAt(0)!;
        let digit = code - 48;
        if (digit < 0 || digit > 9) {
            // Digits stand in runs of ten that start with zero.
            let zero = code;
            while (DIGIT.test(String.fromCodePoint(zero - 1))) zero--;
            digit = (code - zero) % 10;
        }
        value = value * 10 + digit;
    }
    return value;
}

/** `counts[key] += by` on a map. */
export const count = <K>(counts: Map<K, number>, key: K, by = 1): void => void counts.set(key, (counts.get(key) ?? 0) + by);

/** The first item with the largest key. */
export function maxBy<T>(items: Iterable<T>, key: (item: T) => number): T | undefined {
    let best: T | undefined;
    let top = -Infinity;
    for (const item of items) {
        const k = key(item);
        if (best === undefined || k > top) {
            best = item;
            top = k;
        }
    }
    return best;
}
