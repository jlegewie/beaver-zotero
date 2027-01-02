/** What a finished set of levels looks like, for the chance that it is a poor one. */

import { rulesWithOutline, type OutlineRow } from "./outline";
import { length } from "./python";
import { NOT_A_HEADING, TITLE } from "./rules";
import type { HeadingView } from "./view";

/** Column names, in order. */
export const SURE_COLUMNS = [
    "level_logp", "kind_logp", "doubtful", "known", "like_rules", "like_flat", "same_look", "same_style", "same_words",
    "entries", "pages", "none_share", "top_share", "levels_used", "bigger_parent", "contents_kept", "contents_tree",
    "outline_tree",
] as const;

/** The heading each entry hangs below, -1 for a top one; only entries with a level. */
function parents(levels: readonly (readonly [entry: number, level: number])[]): Map<number, number> {
    const out = new Map<number, number>();
    const above: (readonly [number, number])[] = [];
    for (const row of levels) {
        while (above.length > 0 && above[above.length - 1][1] >= row[1]) above.pop();
        out.set(row[0], above.length > 0 ? above[above.length - 1][0] : -1);
        above.push(row);
    }
    return out;
}

function agreement(a: ReadonlyMap<number, number>, b: ReadonlyMap<number, number>): number {
    if (a.size === 0 || b.size === 0) return 0;
    let same = 0;
    for (const [i, parent] of a) if (b.get(i) === parent) same++;
    return (2 * same) / (a.size + b.size);
}

/** Share of the headings on the usual level of their group, over the groups with several. */
function onUsualLevel(keys: readonly string[], levels: ReadonlyMap<number, number>): number {
    const groups = new Map<string, number[]>();
    for (const [i, level] of levels) {
        if (!keys[i]) continue;
        let counts = groups.get(keys[i]);
        if (!counts) groups.set(keys[i], (counts = []));
        counts[level] = (counts[level] ?? 0) + 1;
    }
    let usual = 0;
    let total = 0;
    for (const counts of groups.values()) {
        let most = 0;
        let sum = 0;
        for (const n of counts) {
            if (!n) continue;
            sum += n;
            most = Math.max(most, n);
        }
        if (sum < 2) continue;
        usual += most;
        total += sum;
    }
    return total > 0 ? usual / total : NaN;
}

/** Share of the headings of a contents page or outline with the parent that gives them. */
function sameTree(levels: ReadonlyMap<number, number>, depths: ReadonlyMap<number, number>): number {
    const both = [...levels.keys()].filter((i) => depths.has(i));
    if (both.length === 0) return NaN;
    const mine = parents(both.map((i) => [i, levels.get(i)!]));
    const theirs = parents(both.map((i) => [i, depths.get(i)!]));
    return both.filter((i) => mine.get(i) === theirs.get(i)).length / both.length;
}

/**
 * The row of `SURE_COLUMNS`.
 *
 * @param values level, `TITLE` or `NOT_A_HEADING` per entry
 * @param probabilities level, none and title per entry
 */
export function sureInputs(
    view: HeadingView,
    outline: readonly OutlineRow[],
    values: readonly number[],
    probabilities: readonly (readonly number[])[],
    levelLogp: number,
    pageCount: number,
): number[] {
    const { entries, inContents } = view;
    const n = Math.max(1, entries.length);
    const levels = new Map<number, number>();
    values.forEach((value, i) => value > 0 && levels.set(i, value));
    const leveled = Math.max(1, levels.size);
    const up = parents([...levels]);
    const rules = rulesWithOutline(outline, view.rules).flatMap((level, i): [number, number][] => (level > 0 ? [[i, level]] : []));
    let kindLogp = 0;
    let doubtful = 0;
    let known = 0;
    values.forEach((value, i) => {
        const [level, none, title] = probabilities[i];
        const taken = value === NOT_A_HEADING ? none : value === TITLE ? title : level;
        kindLogp += Math.log(Math.min(1, Math.max(1e-6, taken)));
        if (level > 0.2 && level < 0.8) doubtful++;
        if (value > 0) known += level;
    });
    let below = 0;
    let bigger = 0;
    for (const [i, parent] of up) {
        if (parent < 0) continue;
        below++;
        if (entries[parent].size >= entries[i].size) bigger++;
    }
    const outlineDepths = new Map(outline.flatMap(({ entry, level }): [number, number][] => (entry === null ? [] : [[entry, level]])));
    const used = [...levels.values()];
    return [
        levelLogp / leveled,
        values.length > 0 ? kindLogp / values.length : 0,
        doubtful / n,
        known / leveled,
        agreement(up, parents(rules)),
        agreement(up, new Map(entries.map((_, i) => [i, -1]))),
        onUsualLevel(view.looks, levels),
        onUsualLevel(entries.map((e) => e.style), levels),
        onUsualLevel(view.bare.map((text) => (length(text) > 2 ? text : "")), levels),
        entries.length,
        pageCount,
        values.filter((value) => value === NOT_A_HEADING).length / n,
        used.filter((level) => level === 1).length / leveled,
        new Set(used).size,
        below > 0 ? bigger / below : NaN,
        inContents.size > 0 ? [...inContents.keys()].filter((i) => levels.has(i)).length / inContents.size : NaN,
        sameTree(levels, inContents),
        sameTree(levels, outlineDepths),
    ];
}
