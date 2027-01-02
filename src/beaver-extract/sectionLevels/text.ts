/** Comparing heading texts: with the PDF's outline, the contents page and each other. */

import { length } from "./python";

const OTHER = /[^\p{L}\p{N}]+/gu;
const PLAIN = /^[a-z0-9]*$/;

/** Compatible forms, lower case, letters and numbers only. */
export function normalize(text: string): string {
    if (PLAIN.test(text)) return text;
    return text.normalize("NFKC").toLowerCase().replace(OTHER, "");
}

/** Two texts are the same from this ratio of matching characters on. */
const SAME_RATIO = 0.85;
/** A text that starts or ends another one needs this many characters. */
const PART_LENGTH = 5;
const BUCKETS = 32;

/** A normalized text, prepared for many comparisons. */
export class Comparable {
    /** Code points. */
    readonly codes: Int32Array;
    /** Characters per bucket of code points; compared before the characters themselves. */
    private readonly buckets = new Uint16Array(BUCKETS);

    constructor(readonly text: string) {
        const n = length(text);
        this.codes = new Int32Array(n);
        let k = 0;
        for (const c of text) {
            const code = c.codePointAt(0)!;
            this.codes[k++] = code;
            this.buckets[code % BUCKETS]++;
        }
    }

    /** At most this many characters match: what the two texts have in common by bucket. */
    common(other: Comparable): number {
        let n = 0;
        for (let i = 0; i < BUCKETS; i++) {
            const a = this.buckets[i];
            const b = other.buckets[i];
            n += a < b ? a : b;
        }
        return n;
    }
}

/** The same text or nearly so. The order matters for the last check. */
export function same(a: Comparable, b: Comparable): boolean {
    const la = a.codes.length;
    const lb = b.codes.length;
    if (la === 0 || lb === 0) return false;
    if (a.text === b.text) return true;
    const [short, long] = la <= lb ? [a, b] : [b, a];
    if (short.codes.length >= PART_LENGTH && (long.text.startsWith(short.text) || long.text.endsWith(short.text))) return true;
    // Two upper bounds of the ratio, which are much cheaper.
    const total = la + lb;
    if ((2 * short.codes.length) / total < SAME_RATIO || (2 * a.common(b)) / total < SAME_RATIO) return false;
    return (2 * matchingCharacters(a.codes, b.codes)) / total >= SAME_RATIO;
}

/**
 * Characters in matching blocks: the longest common block, the leftmost of
 * equal ones, then the same to its left and right (`difflib.SequenceMatcher`
 * without junk).
 */
export function matchingCharacters(a: Int32Array, b: Int32Array): number {
    const lengths = new Int32Array(b.length + 1);
    let matched = 0;
    const open: [number, number, number, number][] = [[0, a.length, 0, b.length]];
    for (let range = open.pop(); range; range = open.pop()) {
        const [aStart, aEnd, bStart, bEnd] = range;
        let size = 0;
        let aBest = aStart;
        let bBest = bStart;
        lengths.fill(0, bStart, bEnd + 1);
        for (let i = aStart; i < aEnd; i++) {
            // `lengths[j + 1]`: common characters that end at a[i - 1] and b[j].
            let before = 0;
            for (let j = bStart; j < bEnd; j++) {
                const above = lengths[j + 1];
                const k = a[i] === b[j] ? before + 1 : 0;
                lengths[j + 1] = k;
                before = above;
                if (k > size) {
                    size = k;
                    aBest = i - k + 1;
                    bBest = j - k + 1;
                }
            }
        }
        if (size === 0) continue;
        matched += size;
        if (aStart < aBest && bStart < bBest) open.push([aStart, aBest, bStart, bBest]);
        if (aBest + size < aEnd && bBest + size < bEnd) open.push([aBest + size, aEnd, bBest + size, bEnd]);
    }
    return matched;
}
