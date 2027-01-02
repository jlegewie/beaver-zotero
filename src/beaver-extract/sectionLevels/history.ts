/**
 * The levels given so far, as the level inputs need them: how often each group
 * of headings (style, number, look, words, …) stood on which level.
 *
 * The search keeps several histories that differ in a few headings. Groups are
 * numbered once per document (`HistoryKeys`), and a history is a flat array
 * with the place of each group's tally. A tally is never changed after it is
 * written, so histories share them and copying one is copying an array.
 */

import { length } from "./python";
import { MAX_LEVEL } from "./rules";
import type { HeadingView } from "./view";

/** Groups of headings that usually share a level. */
export const GROUPS = ["look", "form", "formLook", "words", "style", "number", "contents", "outline"] as const;
export type Group = (typeof GROUPS)[number];

/** Each heading's groups, and the places of its number in the history; -1 for none. */
export interface HistoryKeys {
    groups: Record<Group, Int32Array>;
    /** The number, written the same way. */
    path: Int32Array;
    /** The number one before it ("2.3" for "2.4"). */
    predecessor: Int32Array;
    /** The number, however it is written, and the one that contains it ("2" for "2.4"). */
    place: Int32Array;
    container: Int32Array;
    size: number;
}

export function historyKeys(view: HeadingView): HistoryKeys {
    const { entries, looks, forms, bare, numbers, paths, inContents, inOutline } = view;
    const ids = new Map<string, number>();
    const id = (kind: string, key: string | number | undefined): number => {
        if (key === "" || key === undefined) return -1;
        const name = `${kind}|${key}`;
        let k = ids.get(name);
        if (k === undefined) ids.set(name, (k = ids.size));
        return k;
    };
    const keys = (key: (i: number) => number): Int32Array => Int32Array.from(entries, (_, i) => key(i));
    const inside = (i: number) => paths[i].slice(0, -1);
    return {
        groups: {
            look: keys((i) => id("look", looks[i])),
            form: keys((i) => id("form", forms[i].key)),
            formLook: keys((i) => id("formLook", forms[i].key && `${forms[i].key}|${looks[i]}`)),
            words: keys((i) => id("words", length(bare[i]) > 2 ? bare[i] : "")),
            style: keys((i) => id("style", entries[i].style)),
            number: keys((i) => id("number", numbers[i])),
            contents: keys((i) => id("contents", inContents.get(i))),
            outline: keys((i) => id("outline", inOutline.get(i))),
        },
        path: keys((i) => id("path", paths[i].length > 0 ? `${forms[i].head}|${paths[i].join()}` : "")),
        predecessor: keys((i) => {
            const path = paths[i];
            return id("path", path.length > 0 ? `${forms[i].head}|${[...inside(i), path[path.length - 1] - 1].join()}` : "");
        }),
        place: keys((i) => id("place", paths[i].join())),
        container: keys((i) => id("place", paths[i].length > 1 ? inside(i).join() : "")),
        size: ids.size,
    };
}

/** How often a group stood on each level. */
export interface Tally {
    /** By level; place 0 is unused. */
    levels: Uint32Array;
    total: number;
    /** The level of its last heading. */
    last: number;
}

/** A tally with one more heading on `level`. */
function grown(tally: Tally | undefined, level: number): Tally {
    const levels = tally ? tally.levels.slice() : new Uint32Array(MAX_LEVEL + 1);
    levels[level]++;
    return { levels, total: (tally?.total ?? 0) + 1, last: level };
}

/** The level most of a tally's headings have, the deepest of equal ones. */
export function usualLevel({ levels }: Tally): number {
    let best = 1;
    for (let level = 2; level <= MAX_LEVEL; level++) if (levels[level] >= levels[best]) best = level;
    return best;
}

export class History {
    /** Open heading by level, -1 without one. */
    open = new Int32Array(MAX_LEVEL + 1).fill(-1);
    deepest = 0;
    levels: Tally = { levels: new Uint32Array(MAX_LEVEL + 1), total: 0, last: 0 };
    /** The last heading, -1 before any. */
    last = -1;
    lastInContents = 0;
    lastInOutline = 0;
    /** By place: 1 + a tally's place in `tallies`, or the level of a number's last heading; 0 for none. */
    private slots: Int32Array;

    constructor(
        private readonly keys: HistoryKeys,
        /** Every tally of the document, shared by its histories. */
        private readonly tallies: Tally[] = [],
        slots?: Int32Array,
    ) {
        this.slots = slots ?? new Int32Array(keys.size);
    }

    copy(): History {
        const out = new History(this.keys, this.tallies, this.slots.slice());
        out.open = this.open.slice();
        out.deepest = this.deepest;
        out.levels = this.levels;
        out.last = this.last;
        out.lastInContents = this.lastInContents;
        out.lastInOutline = this.lastInOutline;
        return out;
    }

    /** The tally of heading `i`'s group. */
    tally(group: Group, i: number): Tally | undefined {
        const key = this.keys.groups[group][i];
        return key < 0 || this.slots[key] === 0 ? undefined : this.tallies[this.slots[key] - 1];
    }

    /** The level of the last heading with that number, 0 without one. */
    levelAt(number: "path" | "predecessor" | "container", i: number): number {
        const key = this.keys[number][i];
        return key < 0 ? 0 : this.slots[key];
    }

    /** The next heading may be one deeper than the last, or two where one in between is missing. */
    get candidates(): number {
        return Math.min(MAX_LEVEL, this.levels.last + 2);
    }

    push(i: number, level: number): void {
        const { groups, path, place } = this.keys;
        this.open.fill(-1, level);
        this.open[level] = i;
        this.deepest = level;
        this.levels = grown(this.levels, level);
        this.last = i;
        for (const group of GROUPS) {
            const key = groups[group][i];
            if (key < 0) continue;
            this.slots[key] = this.tallies.push(grown(this.tally(group, i), level));
        }
        if (groups.contents[i] >= 0) this.lastInContents = level;
        if (groups.outline[i] >= 0) this.lastInOutline = level;
        if (path[i] >= 0) {
            this.slots[path[i]] = level;
            this.slots[place[i]] = level;
        }
    }
}
