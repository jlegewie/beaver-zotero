/**
 * Levels for the headings that have one, in reading order. Each heading's
 * possible levels are scored next to the headings before it, and the best
 * sequences go on. Where the numbers leave no choice ("2.4" after an open
 * "2.3") the level is theirs.
 */

import { binaryScore } from "../models/runtime";
import { History, historyKeys } from "./history";
import { LevelInputs } from "./levelInputs";
import type { SectionLevelModel } from "./model";
import { MAX_LEVEL } from "./rules";
import type { HeadingView } from "./view";

export interface LevelSearch {
    /** By heading, in the order of `leveled`. */
    levels: number[];
    /** Log probability of the sequence. */
    logp: number;
}

/** One heading's step of the search, for comparisons with the training code. */
export interface SearchStep {
    entry: number;
    sequences: ({ due: number } | { due: null; rows: number[][]; scores: number[] })[];
    kept: { from: number; level: number; total: number }[];
}

/** An open sequence: its last level and the sequence before it. */
interface Sequence {
    total: number;
    past: History;
    path: { level: number; before: Sequence["path"] } | null;
}

/** Number schemes whose parts name the sections above ("A.1" in "Appendix A"). */
const CONTAINERS: readonly unknown[] = ["decimal", "appendix", "word"];

/** The level the numbers demand of heading `i`, or 0: beside an open "6.1" for "6.2", one below an open "6" for "6.1". */
function dueLevel({ paths, forms }: HeadingView, i: number, past: History): number {
    const path = paths[i];
    const n = path.length;
    if (n === 0) return 0;
    for (let level = 1; level <= past.deepest; level++) {
        const j = past.open[level];
        if (j < 0) continue;
        const other = paths[j];
        const length = other.length;
        if (length !== n && length !== n - 1) continue;
        let same = length > 0;
        for (let k = 0; k < n - 1 && same; k++) same = other[k] === path[k];
        if (!same) continue;
        if (length === n && other[n - 1] === path[n - 1] - 1 && forms[j].head === forms[i].head) return level;
        if (length === n - 1 && CONTAINERS.includes(forms[j].parts[0])) return Math.min(level + 1, MAX_LEVEL);
    }
    return 0;
}

export function searchLevels(
    view: HeadingView,
    leveled: readonly number[],
    belief: readonly number[],
    model: SectionLevelModel,
    trace?: SearchStep[],
): LevelSearch {
    const inputs = new LevelInputs(view, leveled, belief);
    let open: Sequence[] = [{ total: 0, past: new History(historyKeys(view)), path: null }];
    for (const i of leveled) {
        const options: { total: number; from: number; level: number }[] = [];
        const step: SearchStep["sequences"] = [];
        open.forEach(({ total, past }, from) => {
            const due = dueLevel(view, i, past);
            if (due > 0 && due <= past.candidates) {
                options.push({ total, from, level: due });
                if (trace) step.push({ due });
                return;
            }
            const scores: number[] = [];
            const rows: number[][] = [];
            for (const row of inputs.rows(i, past)) {
                scores.push(binaryScore(model.level, row));
                if (trace) rows.push([...row]);
            }
            if (trace) step.push({ due: null, rows, scores });
            const best = Math.max(...scores);
            let sum = 0;
            for (const score of scores) sum += Math.exp(score - best);
            const rest = Math.log(sum);
            scores.forEach((score, k) => options.push({ total: total + (score - best - rest), from, level: k + 1 }));
        });
        options.sort((a, b) => b.total - a.total || a.from - b.from || a.level - b.level);
        const kept = options.slice(0, model.beam);
        trace?.push({ entry: i, sequences: step, kept });
        open = kept.map(({ total, from, level }, k) => {
            const { past, path } = open[from];
            // The last sequence to grow from a history takes it over.
            const own = kept.some((other, later) => later > k && other.from === from) ? past.copy() : past;
            own.push(i, level);
            return { total, past: own, path: { level, before: path } };
        });
    }
    const levels: number[] = [];
    for (let at = open[0].path; at; at = at.before) levels.push(at.level);
    return { levels: levels.reverse(), logp: open[0].total };
}
