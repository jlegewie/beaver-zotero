/**
 * The heading-level model: for every heading of a document its level, or that
 * it is the document's title or no heading at all.
 *
 * 1. The headings' places, styles and numbers (`entries.ts`), matched with the
 *    PDF's outline (`outline.ts`) and the printed contents page (`contents.ts`).
 * 2. Trees give each heading the chances of being a heading with a level, the
 *    title or none (`kindInputs.ts`); headings that look alike pull together.
 * 3. A search over the headings in order gives the levels (`search.ts`).
 * 4. A last set of trees gives the chance that the result is a poor one.
 *
 * It reads a whole document: part of one has other styles, numbers and
 * contents rows.
 */

import { binaryProbability, modelProbabilities } from "../models/runtime";
import { findContents, type Contents, type FrontLine } from "./contents";
import { headingEntries, type LevelHeading, type PageSize } from "./entries";
import { kindInputs, settledKinds } from "./kindInputs";
import type { Kind, SectionLevelModel } from "./model";
import { matchOutline, outlineProblem, type OutlineItem, type OutlineRow } from "./outline";
import { entriesByPage, NOT_A_HEADING, ruleLevels, TITLE } from "./rules";
import { searchLevels, type SearchStep } from "./search";
import { sureInputs } from "./sureInputs";
import { headingView, maskedTexts, type HeadingView } from "./view";
import { SECTION_LEVEL_MODEL } from "./weights";

export interface LevelInput {
    /** Pages of the document. */
    page_count: number;
    /** The document's body size in points; null if unknown. */
    body_size: number | null;
    /** Names of the headings' `probs`. */
    classes: readonly string[];
    pages: readonly PageSize[];
    /** In reading order. */
    headings: readonly LevelHeading[];
    /** The PDF's outline; empty without one. */
    outline: readonly OutlineItem[];
    /** Text lines of the first pages (`frontPageCount`). */
    front: readonly (readonly FrontLine[])[];
}

/** "1" (the largest division) to "8", the document's title, or no section heading. */
export type LevelValue = `${number}` | "title" | "none";

export interface HeadingLevels {
    /** One per heading. */
    values: LevelValue[];
    /** Chance that fewer than 70% of the headings are in the right place. */
    poor: number;
}

/** Everything worked out on the way, for comparisons with the training code. */
export interface LevelSteps {
    view: HeadingView;
    outline: OutlineRow[];
    /** The check the outline failed. */
    outlineProblem: string | null;
    contents: Contents;
    kindInputs: number[][];
    kindProbabilities: number[][];
    settled: Map<number, number | null>;
    kinds: Kind[];
    search: SearchStep[];
    levelLogp: number;
    sureInputs: number[];
}

/** Order of the kind probabilities in the model's other inputs. */
const KINDS: readonly Kind[] = ["level", "none", "title"];

/**
 * Each heading's kind: the mean of its own log probabilities and those of all
 * headings with its look, then the kinds that need no model.
 */
function chooseKinds(
    view: HeadingView,
    probabilities: readonly (readonly number[])[],
    settled: ReadonlyMap<number, number | null>,
    { smooth, bias }: SectionLevelModel,
): Kind[] {
    const logs = probabilities.map((row) => row.map((p) => Math.log(Math.min(1, Math.max(1e-9, p)))));
    const byLook = new Map<string, { sums: number[]; n: number }>();
    logs.forEach((row, i) => {
        const look = byLook.get(view.looks[i]);
        if (!look) {
            byLook.set(view.looks[i], { sums: [...row], n: 1 });
            return;
        }
        row.forEach((v, k) => (look.sums[k] += v));
        look.n++;
    });
    const kinds = logs.map((row, i) => {
        const { sums, n } = byLook.get(view.looks[i])!;
        const scores = row.map((v, k) => (1 - smooth) * v + smooth * (sums[k] / n) + (k === 0 ? bias : 0));
        return KINDS[scores.indexOf(Math.max(...scores))];
    });
    for (const [i, same] of settled) {
        const before = same === null ? "none" : kinds[same];
        kinds[i] = before === "level" ? "none" : before;
    }
    return kinds;
}

/** @param onSteps receives what was worked out on the way */
export function levelHeadings(
    input: LevelInput,
    onSteps?: (steps: LevelSteps) => void,
    model: SectionLevelModel = SECTION_LEVEL_MODEL,
): HeadingLevels {
    const entries = headingEntries(input.headings, input.pages, input.body_size, input.classes.indexOf("heading"));
    const pages = entriesByPage(entries);
    const masked = maskedTexts(entries);
    const rules = ruleLevels(entries, masked);
    const outline = matchOutline(input.outline, entries, pages);
    const problem = outlineProblem(outline, entries, rules);
    const inOutline = new Map<number, number>();
    if (problem === null) for (const { entry, level } of outline) if (entry !== null) inOutline.set(entry, level);
    const contents = findContents(input.front, entries);
    const view = headingView({ entries, pages, rules, masked, contents, inOutline });

    const inputs = kindInputs(view, input.page_count);
    const order = KINDS.map((kind) => model.kind.classes.indexOf(kind));
    const probabilities = inputs.map((row) => {
        const all = modelProbabilities(model.kind, row);
        return order.map((k) => all[k]);
    });
    const settled = settledKinds(view);
    const kinds = chooseKinds(view, probabilities, settled, model);

    const leveled = kinds.flatMap((kind, i) => (kind === "level" ? [i] : []));
    const steps: SearchStep[] | undefined = onSteps && [];
    const { levels, logp } = searchLevels(view, leveled, probabilities.map(([level]) => level), model, steps);
    const values = kinds.map((kind): number => (kind === "title" ? TITLE : NOT_A_HEADING));
    leveled.forEach((i, k) => (values[i] = levels[k]));
    const about = sureInputs(view, outline, values, probabilities, logp, input.page_count);
    onSteps?.({
        view, outline, outlineProblem: problem, contents, kindInputs: inputs, kindProbabilities: probabilities, settled, kinds,
        search: steps!, levelLogp: logp, sureInputs: about,
    });
    return {
        values: values.map((value): LevelValue => (value === TITLE ? "title" : value === NOT_A_HEADING ? "none" : `${value}`)),
        poor: binaryProbability(model.sure, about),
    };
}
