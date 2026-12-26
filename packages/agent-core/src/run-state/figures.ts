/**
 * Figures of a PDF that an answer shows.
 *
 * `capture_figure` returns a {@link FigureView}, and the answer places the
 * figure with `<figure id="fig-…"/>`. The view says where the figure is on its
 * page; each client renders it from the user's own copy of the document.
 */

import { atom } from "jotai/vanilla";
import type { Atom } from "jotai/vanilla";
import { toolResultsMapAtom } from "./atoms";
import { isToolResultView, type FigureBox, type FigureMark, type FigureMarks, type FigureView } from "./toolResultViews";

const FIGURE_ID = "fig-[A-Za-z0-9]+";

/** A figure tag, or the Markdown image a model may write in its place. */
const FIGURE_REFERENCE = new RegExp(
    `\`?(?:<figure\\s+id\\s*=\\s*["']?(${FIGURE_ID})["']?\\s*(?:/>|>(?:\\s*</figure>)?)|!\\[[^\\]\\n]*\\]\\(\\s*(${FIGURE_ID})\\s*\\))\`?`,
    "gi",
);

/** Replaces each reference to a figure with what `replacement` returns for its id. */
export function replaceFigureReferences(markdown: string, replacement: (figureId: string) => string): string {
    if (!markdown.includes("fig-")) return markdown;
    return markdown.replace(FIGURE_REFERENCE, (_, tagId?: string, imageId?: string) => replacement((tagId ?? imageId)!));
}

/** What a link in an answer names: a mark of a figure by its number, or the whole figure (null). */
export interface FigureLinkTarget {
    figureId: string;
    mark: number | null;
}

const FIGURE_HREF = new RegExp(`^(${FIGURE_ID})(?:#(.*))?$`);

/**
 * Reads the href of a link to a figure, `fig-…` or `fig-…#1`. Null for every
 * other href. A fragment that is no number gives NaN, which names no mark.
 */
export function parseFigureHref(href: string | null | undefined): FigureLinkTarget | null {
    const match = href ? FIGURE_HREF.exec(href.trim()) : null;
    if (!match) return null;
    const [, figureId, fragment] = match;
    return { figureId, mark: !fragment ? null : /^\d+$/.test(fragment) ? Number(fragment) : NaN };
}

interface ToolReturnLike {
    metadata?: { view?: unknown } | null;
}

/** The figures among these views, by figure id. */
export function figuresById(views: Iterable<unknown>): Map<string, FigureView> {
    const figures = new Map<string, FigureView>();
    for (const view of views) {
        if (isToolResultView(view) && view.view_type === "figure") figures.set(view.figure_id, view);
    }
    return figures;
}

/** The figures captured by these tool results, by figure id. */
export function figuresOf(results: Iterable<unknown>): Map<string, FigureView> {
    return figuresById(Array.from(results, (result) => (result as ToolReturnLike | undefined)?.metadata?.view));
}

const figureAtoms = new Map<string, Atom<FigureView | null>>();

/** The figure an id names in the open thread. The view object is the persisted one, so its identity is stable. */
export function figureAtom(figureId: string): Atom<FigureView | null> {
    let cached = figureAtoms.get(figureId);
    if (!cached) {
        cached = atom((get) => figuresOf(get(toolResultsMapAtom).values()).get(figureId) ?? null);
        figureAtoms.set(figureId, cached);
    }
    return cached;
}

/** The marks of a figure, or null when it has none that can be drawn. */
export function figureMarks(figure: FigureView): FigureMarks | null {
    const marks = figure.marks;
    if (!marks || !Array.isArray(marks.items) || !marks.items.length || !(marks.font_size > 0)) return null;
    const { frame } = marks;
    return frame && frame.right > frame.left && frame.bottom > frame.top ? marks : null;
}

/** The marks that a number names in a figure. */
export function linkedMarks(figure: FigureView, number: number): FigureMark[] {
    return figureMarks(figure)?.items.filter((mark) => mark.number === number) ?? [];
}

/** Half the side of the area that stands for the tip of an arrow, as a fraction of the page. */
const ARROW_TIP = 0.01;

/** Where marks are on the page. An arrow has only a tip, so a small area around it. */
export function markAreas(marks: readonly FigureMark[]): FigureBox[] {
    return marks.flatMap(({ box, end }) => {
        if (box) return [box];
        if (!end) return [];
        return [{ left: end.x - ARROW_TIP, top: end.y - ARROW_TIP, right: end.x + ARROW_TIP, bottom: end.y + ARROW_TIP }];
    });
}

/** A mark or figure that is called out, by a link to it, by the pointer over it in a figure, or by a flash. */
export interface ActiveMark extends FigureLinkTarget {
    by: "link" | "figure" | "flash";
}

/** What the user points at, and what flashes because its link was followed. Links and figures both read it. */
export const activeMarksAtom = atom<{ pointed: ActiveMark | null; flashed: ActiveMark | null }>({
    pointed: null,
    flashed: null,
});

/** Figures whose marks the user hid, by id. Shared by all views of the thread, until the app closes. */
export const hiddenMarksAtom = atom<ReadonlySet<string>>(new Set<string>());

export const toggleMarksAtom = atom(null, (get, set, figureId: string) => {
    const hidden = new Set(get(hiddenMarksAtom));
    if (!hidden.delete(figureId)) hidden.add(figureId);
    set(hiddenMarksAtom, hidden);
});

/** "Smith 2020, p. 4". */
export function figureSourceLabel(figure: FigureView): string {
    const page = `p. ${figure.page_label || figure.page_number}`;
    return figure.display_name ? `${figure.display_name}, ${page}` : page;
}

/** The caption without the label it starts with. */
export function figureCaptionText(figure: FigureView): string {
    const caption = figure.caption?.trim() ?? "";
    const number = figure.label.split(" ").pop() ?? "";
    const escaped = number.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const label = new RegExp(`^(?:supplementary\\s+|extended data\\s+)?\\p{L}+\\.?\\s*${escaped}(?![\\p{L}\\p{N}])[\\s.:|—–-]*`, "iu");
    return caption.replace(label, "");
}

const FINGERPRINT_SIDE = 16;
/** Renderings of one figure correlate above 0.93, and a moved or different one below 0.82. */
const SAME_FIGURE_AT = 0.87;

/**
 * Whether an image of a figure's area still shows the captured figure. It does
 * not when the PDF was replaced by another version since.
 *
 * @param pixels RGBA rows of the rendered area
 */
export function showsSameFigure(
    fingerprint: string,
    pixels: ArrayLike<number>,
    width: number,
    height: number,
): boolean {
    const sums = new Float64Array(FINGERPRINT_SIDE ** 2);
    const counts = new Uint32Array(FINGERPRINT_SIDE ** 2);
    // Every pixel of a large image adds nothing to a mean over thousands of them.
    const step = Math.max(1, Math.floor(Math.min(width, height) / 400));
    for (let y = 0; y < height; y += step) {
        const row = Math.floor((y * FINGERPRINT_SIDE) / height) * FINGERPRINT_SIDE;
        for (let x = 0; x < width; x += step) {
            const cell = row + Math.floor((x * FINGERPRINT_SIDE) / width);
            const at = (y * width + x) * 4;
            sums[cell] += 255 - (0.299 * pixels[at] + 0.587 * pixels[at + 1] + 0.114 * pixels[at + 2]);
            counts[cell] += 1;
        }
    }
    const captured = [...fingerprint].map((digit) => parseInt(digit, 16));
    if (captured.length !== sums.length || captured.some(Number.isNaN)) return true;
    return correlation(captured, [...sums].map((sum, cell) => sum / Math.max(1, counts[cell]))) >= SAME_FIGURE_AT;
}

function correlation(a: number[], b: number[]): number {
    const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
    const meanA = mean(a);
    const meanB = mean(b);
    let both = 0;
    let varianceA = 0;
    let varianceB = 0;
    for (let index = 0; index < a.length; index++) {
        both += (a[index] - meanA) * (b[index] - meanB);
        varianceA += (a[index] - meanA) ** 2;
        varianceB += (b[index] - meanB) ** 2;
    }
    // A uniform area has no pattern to compare.
    if (!varianceA || !varianceB) return varianceA === varianceB ? 1 : 0;
    return both / Math.sqrt(varianceA * varianceB);
}

/** What a text export writes in place of the image: a link to the page of the PDF. */
export function figureExportMarkdown(figure: FigureView): string {
    const label = `${figure.label} (${figureSourceLabel(figure)})`.replace(/[[\]]/g, "\\$&");
    const group = /^g(\d+)$/.exec(figure.library_ref ?? "");
    if (!group && figure.library_ref !== "u") return label;
    const library = group ? `groups/${group[1]}` : "library";
    return `[${label}](zotero://open-pdf/${library}/items/${figure.zotero_key}?page=${figure.page_number})`;
}
