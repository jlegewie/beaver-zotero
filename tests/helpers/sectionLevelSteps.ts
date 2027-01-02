/**
 * `levelHeadings` with its steps in the layout of the training repository's
 * comparison cases (`bxm-h1-case-v1`).
 */
import { levelHeadings as run, type LevelInput, type LevelSteps } from "../../src/beaver-extract/sectionLevels/levelHeadings";
import { NOT_A_HEADING, TITLE } from "../../src/beaver-extract/sectionLevels/rules";

const rule = (level: number) => (level === TITLE ? "title" : level === NOT_A_HEADING ? "none" : String(level));

function look(entry: LevelSteps["view"]["entries"][number]) {
    return [entry.points, entry.bold, entry.italic, entry.caps, entry.font.split("+").pop(), entry.centered];
}

function layout(s: LevelSteps) {
    const { view, contents } = s;
    return {
        entries: view.entries.map((e) => ({
            page_index: e.page, text: e.text, bbox: e.bbox, size: e.size, size_ratio: e.sizeRatio, font: e.font, bold: e.bold,
            italic: e.italic, caps: e.caps, centered: e.centered, numbering: e.numbering, score: e.score,
        })),
        outline: {
            dropped: s.outlineProblem,
            trusted: s.outlineProblem === null,
            rows: s.outline.map(({ level, title, page, entry }) => ({ level, title, page_index: page, entry })),
        },
        contents: {
            ...contents,
            rows: contents.rows.map(({ page, ...row }) => ({ ...row, page_index: page })),
        },
        view: {
            rules: view.rules.map(rule),
            paths: view.paths,
            masked: view.masked,
            bare: view.bare,
            forms: view.forms.map((form) => form.parts),
            looks: view.entries.map(look),
            in_contents: view.inContents,
            in_outline: view.inOutline,
        },
        kind_inputs: s.kindInputs,
        kind_probabilities: s.kindProbabilities,
        bound: Object.fromEntries(s.settled),
        kinds: s.kinds,
        search: s.search,
        level_logp: s.levelLogp,
        sure_inputs: s.sureInputs,
    };
}

export function levelHeadings(input: LevelInput, { trace = false } = {}) {
    if (!trace) return { output: run(input) };
    let steps: ReturnType<typeof layout> | undefined;
    const output = run(input, (all) => (steps = layout(all)));
    return { output, steps };
}
