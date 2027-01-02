/**
 * Inputs of the level trees: one row per heading and level it may take. They
 * ask how well the heading fits as the next one on that level: against the open
 * heading of the level (its sibling) and one above (its parent), and against
 * the levels that its style, number and words had so far.
 */

import { TEXT } from "./patterns";
import { count, length } from "./python";
import { prominence } from "./rules";
import { usualLevel, type Group, type History, type Tally } from "./history";
import { endsWithColon, schemeIndex } from "./kindInputs";
import type { HeadingView } from "./view";

/** Column names, in order. */
export const LEVEL_COLUMNS = [
    "level", "to_previous", "to_rule", "deepest_open", "has_sibling", "sibling_same_style", "sibling_size", "sibling_weight",
    "sibling_same_number_kind", "sibling_step", "sibling_same_parent_number", "sibling_same_role", "has_parent",
    "parent_same_style", "parent_size", "parent_weight", "parent_number_contains", "parent_same_number_kind",
    "parent_has_number", "style_share_here", "style_seen", "style_last", "number_share_here", "number_seen", "number_last",
    "levels_used", "level_share", "scheme", "number_depth", "first_of_series", "role", "ends_colon", "bold", "caps", "italic",
    "centered", "size_ratio", "style_share", "previous_same_style", "previous_size", "previous_same_page", "previous_gap",
    "next_contained", "next_same_style", "next_size", "order", "prominence_rank", "styles",
    "look_share_here", "look_last", "look_seen", "form_share_here", "form_last", "form_seen", "form_look_share_here",
    "form_look_last", "form_look_seen", "words_share_here", "words_last", "words_seen", "to_predecessor", "to_container",
    "restarts", "sibling_same_look", "sibling_same_form", "parent_same_form", "parent_centered", "same_words_as_sibling",
    "word_rank_to_parent", "same_look_ahead", "same_form_ahead",
    "parent_then_me", "parent_me_then", "parent_ratio", "parent_holds_me", "parent_i_hold", "parent_same_group",
    "parent_first_before", "sibling_then_me", "sibling_me_then", "sibling_ratio", "sibling_holds_me", "sibling_i_hold",
    "sibling_same_group", "sibling_first_before",
    "evidence:contents_known", "evidence:in_contents", "evidence:contents_share_here", "evidence:contents_last",
    "evidence:to_last_in_contents", "evidence:contents_to_sibling", "evidence:contents_to_parent",
    "evidence:contents_deeper_next", "evidence:outline_known", "evidence:in_outline", "evidence:outline_share_here",
    "evidence:outline_last", "evidence:to_last_in_outline", "evidence:outline_to_sibling", "evidence:outline_to_parent",
    "evidence:score",
    "belief", "belief_parent", "belief_sibling",
] as const;

const DIVISION_RANK: Record<string, number> = { part: 1, chapter: 2, appendix: 2, article: 3, section: 3 };
const SERIES: readonly Group[] = ["look", "form", "formLook", "words"];

/**
 * How groups of headings follow and enclose each other over the whole document.
 * A group has the same words if they come back, else the same number form and
 * look.
 */
class Nesting {
    private readonly group = new Map<number, number>();
    private readonly counts: number[] = [];
    private readonly first: number[] = [];
    /** By pair of groups: how often the second comes directly after the first. */
    private readonly follows = new Map<number, number>();
    /**
     * By pair of groups: stretches after a heading of the first group, up to
     * its next one, that hold one of the second. The stretches before the second
     * group's first heading aren't counted here (`holds`).
     */
    private readonly holdsAgain = new Map<number, number>();
    /** A pair's key is the first group times this, plus the second. */
    private readonly pairs: number;

    constructor(view: HeadingView, leveled: readonly number[]) {
        this.pairs = leveled.length + 1;
        const words = new Map<string, number>();
        for (const i of leveled) if (length(view.bare[i]) > 2) count(words, view.bare[i]);
        const names = new Map<string, number>();
        /** Groups by their last heading, the latest last. */
        const recent: number[] = [];
        let previous = -1;
        const { pairs } = this;
        leveled.forEach((i, k) => {
            const name = (words.get(view.bare[i]) ?? 0) > 1 ? `words|${view.bare[i]}` : `${view.forms[i].key}||${view.looks[i]}`;
            let g = names.get(name);
            if (g === undefined) {
                names.set(name, (g = names.size));
                this.counts.push(0);
                this.first.push(k);
            } else {
                // Groups with a heading since this one's last: its next stretch.
                let at = recent.length - 1;
                for (; recent[at] !== g; at--) count(this.holdsAgain, recent[at] * pairs + g);
                recent.splice(at, 1);
            }
            this.group.set(i, g);
            this.counts[g]++;
            if (previous >= 0) count(this.follows, previous * pairs + g);
            previous = g;
            recent.push(g);
        });
    }

    private holds(a: number, b: number): number {
        return (this.holdsAgain.get(a * this.pairs + b) ?? 0) + (this.first[a] < this.first[b] ? 1 : 0);
    }

    /** Writes the 7 columns for heading `i` and the open heading `j`. */
    write(row: Float64Array, at: number, i: number, j: number): void {
        if (j < 0) {
            row.fill(NaN, at, at + 7);
            return;
        }
        const me = this.group.get(i)!;
        const g = this.group.get(j)!;
        const { counts, follows, pairs } = this;
        row[at] = (follows.get(g * pairs + me) ?? 0) / counts[g];
        row[at + 1] = (follows.get(me * pairs + g) ?? 0) / counts[me];
        row[at + 2] = counts[me] / counts[g];
        row[at + 3] = this.holds(g, me) / counts[g];
        row[at + 4] = this.holds(me, g) / counts[me];
        row[at + 5] = +(g === me);
        row[at + 6] = +(this.first[g] < this.first[me]);
    }
}

const ratio = (a: number, b: number): number => (b ? a / b : NaN);
const share = (tally: Tally | undefined, level: number): number => (tally ? tally.levels[level] / tally.total : NaN);
const toLast = (tally: Tally | undefined, level: number): number => (tally ? level - tally.last : NaN);
const samePath = (a: readonly number[], b: readonly number[], n: number): boolean => {
    for (let k = 0; k < n; k++) if (a[k] !== b[k]) return false;
    return true;
};

/** Writes the level trees' rows of one document. */
export class LevelInputs {
    private readonly after = new Map<number, number>();
    private readonly order = new Map<number, number>();
    private readonly styles = new Map<string, number>();
    private readonly ranks: ReadonlyMap<number, number>;
    private readonly nesting: Nesting;
    private readonly role: readonly number[];
    private readonly row = new Float64Array(LEVEL_COLUMNS.length);

    /**
     * @param leveled the headings that get a level, in order
     * @param belief how sure the kind trees are that each entry is a heading
     */
    constructor(
        private readonly view: HeadingView,
        private readonly leveled: readonly number[],
        private readonly belief: readonly number[],
    ) {
        leveled.forEach((i, k) => {
            this.order.set(i, k);
            if (k > 0) this.after.set(leveled[k - 1], i);
            count(this.styles, view.entries[i].style);
        });
        this.ranks = new Map(
            [...new Set(leveled.map((i) => prominence(view.entries[i])))].sort((a, b) => b - a).map((p, k) => [p, k]),
        );
        this.nesting = new Nesting(view, leveled);
        this.role = view.entries.map((e) => +TEXT.matter.test(e.text));
    }

    /** The rows of heading `i` after `past`, for the levels 1 to `past.candidates`. The array is reused. */
    *rows(i: number, past: History): Generator<Float64Array> {
        const { view, row, leveled, role } = this;
        const { entries, paths, numbers, looks, forms, bare } = view;
        const e = entries[i];
        const path = paths[i];
        const number = numbers[i];
        const form = forms[i];
        const weight = +e.bold + +e.caps;
        const previous = past.last >= 0 ? entries[past.last] : undefined;
        const nextIndex = this.after.get(i);
        const next = nextIndex === undefined ? undefined : entries[nextIndex];
        const nextPath = nextIndex === undefined ? [] : paths[nextIndex];
        const samePage = previous?.page === e.page;
        const style = past.tally("style", i);
        const numbered = past.tally("number", i);
        const before = past.levelAt("predecessor", i);
        const container = past.levelAt("container", i);
        const rank = DIVISION_RANK[form.word ?? ""];
        const styledLevels = past.levels;
        let used = 0;
        for (const n of styledLevels.levels) if (n > 0) used++;

        // The columns that don't depend on the level.
        let k = 27;
        row[k++] = schemeIndex(e);
        row[k++] = path.length;
        row[k++] = path.length > 0 ? +(path[path.length - 1] === 1) : NaN;
        row[k++] = role[i];
        row[k++] = +endsWithColon(e.text);
        row[k++] = +e.bold;
        row[k++] = +e.caps;
        row[k++] = +e.italic;
        row[k++] = +e.centered;
        row[k++] = e.sizeRatio ?? NaN;
        row[k++] = this.styles.get(e.style)! / leveled.length;
        row[k++] = +(previous?.style === e.style);
        row[k++] = previous ? ratio(e.size, previous.size) : NaN;
        row[k++] = +samePage;
        row[k++] = samePage ? e.bbox[1] - previous!.bbox[3] : NaN;
        row[k++] = +(path.length > 0 && nextPath.length > path.length && samePath(nextPath, path, path.length));
        row[k++] = +(next?.style === e.style);
        row[k++] = next ? ratio(e.size, next.size) : NaN;
        row[k++] = this.order.get(i)! / leveled.length;
        row[k++] = this.ranks.get(prominence(e))!;
        row[k] = this.ranks.size;
        row[62] = +(path.length > 0 && path[path.length - 1] === 1 && past.levelAt("path", i) > 0);
        row[69] = nextIndex === undefined ? NaN : +(looks[nextIndex] === looks[i]);
        row[70] = nextIndex === undefined ? NaN : +(forms[nextIndex].key === form.key);
        const contentsDepth = view.inContents.get(i);
        const contentsNext = nextIndex === undefined ? undefined : view.inContents.get(nextIndex);
        row[85] = +(view.inContents.size > 0);
        row[92] = contentsDepth && contentsNext ? contentsNext - contentsDepth : NaN;
        row[93] = +(view.inOutline.size > 0);
        row[100] = e.score ?? NaN;
        row[101] = this.belief[i];

        for (let level = 1; level <= past.candidates; level++) {
            const sibling = past.open[level];
            const parent = past.open[level - 1];
            const s = sibling >= 0 ? entries[sibling] : undefined;
            const p = parent >= 0 ? entries[parent] : undefined;
            const sPath = s ? paths[sibling] : [];
            const pPath = p ? paths[parent] : [];
            k = 0;
            row[k++] = level;
            row[k++] = level - styledLevels.last;
            row[k++] = view.rules[i] > 0 ? level - view.rules[i] : NaN;
            row[k++] = past.deepest;
            row[k++] = s ? 1 : 0;
            row[k++] = s ? +(s.style === e.style) : NaN;
            row[k++] = s ? ratio(e.size, s.size) : NaN;
            row[k++] = s ? weight - (+s.bold + +s.caps) : NaN;
            row[k++] = s ? +(numbers[sibling] === number) : NaN;
            row[k++] = path.length > 0 && path.length === sPath.length && samePath(path, sPath, path.length - 1)
                ? path[path.length - 1] - sPath[sPath.length - 1] : NaN;
            row[k++] = path.length > 1 && sPath.length > 1
                ? +(path.length === sPath.length && samePath(path, sPath, path.length - 1)) : NaN;
            row[k++] = s ? +(role[sibling] === role[i]) : NaN;
            row[k++] = level > 1 ? (p ? 1 : 0) : NaN;
            row[k++] = p ? +(p.style === e.style) : NaN;
            row[k++] = p ? ratio(e.size, p.size) : NaN;
            row[k++] = p ? weight - (+p.bold + +p.caps) : NaN;
            row[k++] = path.length > 1 && pPath.length > 0
                ? +(path.length === pPath.length + 1 && samePath(path, pPath, pPath.length)) : NaN;
            row[k++] = p && number ? +(numbers[parent] === number) : NaN;
            row[k++] = p ? +(pPath.length > 0) : NaN;
            row[k++] = share(style, level);
            row[k++] = style?.total ?? 0;
            row[k++] = toLast(style, level);
            row[k++] = share(numbered, level);
            row[k++] = numbered?.total ?? 0;
            row[k++] = toLast(numbered, level);
            row[k++] = used;
            row[k++] = styledLevels.total > 0 ? styledLevels.levels[level] / styledLevels.total : NaN;

            k = 48;
            for (const group of SERIES) {
                const seen = past.tally(group, i);
                row[k++] = share(seen, level);
                row[k++] = toLast(seen, level);
                row[k++] = seen?.total ?? 0;
            }
            row[k++] = before > 0 ? level - before : NaN;
            row[k++] = container > 0 ? level - container : NaN;
            k++;
            row[k++] = s ? +(looks[sibling] === looks[i]) : NaN;
            row[k++] = s ? +(forms[sibling].key === form.key) : NaN;
            row[k++] = p && form.key ? +(forms[parent].key === form.key) : NaN;
            row[k++] = p ? +p.centered - +e.centered : NaN;
            row[k++] = s ? +(bare[sibling] === bare[i]) : NaN;
            const parentRank = p ? DIVISION_RANK[forms[parent].word ?? ""] : undefined;
            row[k] = rank && parentRank ? rank - parentRank : NaN;

            this.nesting.write(row, 71, i, parent);
            this.nesting.write(row, 78, i, sibling);
            this.writeDepths(86, view.inContents, past.tally("contents", i), past.lastInContents, i, level, sibling, parent);
            this.writeDepths(94, view.inOutline, past.tally("outline", i), past.lastInOutline, i, level, sibling, parent);
            row[102] = p ? this.belief[parent] : NaN;
            row[103] = s ? this.belief[sibling] : NaN;
            yield row;
        }
    }

    /**
     * Writes 6 columns: how the level fits a list of headings with depths (the
     * contents page, the outline).
     */
    private writeDepths(
        at: number, depths: ReadonlyMap<number, number>, seen: Tally | undefined, last: number,
        i: number, level: number, sibling: number, parent: number,
    ): void {
        const { row } = this;
        if (depths.size === 0) {
            row.fill(NaN, at, at + 6);
            return;
        }
        const mine = depths.get(i);
        row[at] = mine === undefined ? 0 : 1;
        row[at + 1] = share(seen, level);
        row[at + 2] = seen ? level - usualLevel(seen) : NaN;
        row[at + 3] = last > 0 ? level - last : NaN;
        row[at + 4] = (mine ?? NaN) - (depths.get(sibling) ?? NaN);
        row[at + 5] = (mine ?? NaN) - (depths.get(parent) ?? NaN);
    }
}
