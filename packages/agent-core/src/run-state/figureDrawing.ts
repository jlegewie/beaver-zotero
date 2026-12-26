/**
 * The drawing of a figure with its marks, as a tree of SVG elements.
 *
 * Clients render the tree with what they have: the chat as React elements,
 * others as SVG markup ({@link svgMarkup}). All positions come laid out from
 * the backend, as fractions of the page.
 */

import type { FigureMark, FigureMarkColor, FigureMarks, FigureView } from "./toolResultViews";

const COLORS: Record<FigureMarkColor, string> = {
    yellow: "#ffe85a",
    red: "#d62246",
    blue: "#0062cc",
    green: "#008552",
    orange: "#c85500",
    purple: "#7e2fb4",
};
/** The glow of a yellow mark, whose own colour does not show on white paper. */
const YELLOW_GLOW = "#b87900";
const LABEL_FONT = '-apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const LINE_HEIGHT = 1.2;

export interface FigurePoint { x: number; y: number }

/** An SVG element. Attributes are named as React names them (`strokeWidth`). */
export interface DrawnElement {
    tag: string;
    attributes: Record<string, string | number>;
    /** Multiplies the element with what is below it, as a marker pen does. */
    multiply?: boolean;
    children?: Array<DrawnElement | string>;
    /** The mark that this group draws. */
    mark?: FigureMark;
}

/** Page size in the units of the drawing, which are pixels of the captured figure. */
export function figurePageSize(figure: FigureView): { width: number; height: number } {
    return {
        width: figure.width / (figure.box.right - figure.box.left),
        height: figure.height / (figure.box.bottom - figure.box.top),
    };
}

/** Size of the figure with the margins that hold labels, in pixels of the captured figure. */
export function markedSize(figure: FigureView, marks: FigureMarks): { width: number; height: number } {
    const page = figurePageSize(figure);
    return {
        width: (marks.frame.right - marks.frame.left) * page.width,
        height: (marks.frame.bottom - marks.frame.top) * page.height,
    };
}

/** The colour that a mark is drawn in. */
function markColor(mark: FigureMark): string {
    return COLORS[mark.color] ?? COLORS.red;
}

/** An arrow head at `end`: its outline, and where the shaft meets it. */
function arrowHead(start: FigurePoint, end: FigurePoint, stroke: number): { points: string; neck: FigurePoint } {
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const size = Math.min(stroke * 5, Math.hypot(end.x - start.x, end.y - start.y) * 0.6);
    const behind = (turn: number, distance: number): FigurePoint => ({
        x: end.x - distance * Math.cos(angle + turn),
        y: end.y - distance * Math.sin(angle + turn),
    });
    const neck = behind(0, size * 0.8);
    const points = [end, behind(0.42, size), neck, behind(-0.42, size)].map(({ x, y }) => `${x},${y}`).join(" ");
    return { points, neck };
}

type PageSize = ReturnType<typeof figurePageSize>;

/** The outline, highlight, arrow or leader line of a mark. White edges keep it visible on dark figures. */
function drawShape(mark: FigureMark, page: PageSize, stroke: number): DrawnElement | null {
    const color = markColor(mark);
    const at = (point: FigurePoint): FigurePoint => ({ x: point.x * page.width, y: point.y * page.height });
    const group = (children: DrawnElement[], glow = color): DrawnElement => ({ tag: "g", attributes: { color: glow }, children, mark });
    const line = mark.start && mark.end ? { start: at(mark.start), end: at(mark.end) } : null;

    if (mark.kind === "arrow") {
        if (!line) return null;
        const { points, neck } = arrowHead(line.start, line.end, stroke);
        const shaft = { x1: line.start.x, y1: line.start.y, x2: neck.x, y2: neck.y };
        return group([
            { tag: "line", attributes: { ...shaft, stroke: "#fff", strokeWidth: stroke * 2.4 } },
            { tag: "polygon", attributes: { points, fill: "#fff", stroke: "#fff", strokeWidth: stroke * 1.4 } },
            { tag: "line", attributes: { ...shaft, stroke: color, strokeWidth: stroke } },
            { tag: "polygon", attributes: { points, fill: color } },
        ]);
    }
    if (!mark.box) return null;
    const area = {
        x: mark.box.left * page.width,
        y: mark.box.top * page.height,
        width: (mark.box.right - mark.box.left) * page.width,
        height: (mark.box.bottom - mark.box.top) * page.height,
    };
    const leader: DrawnElement[] = line
        ? [{ tag: "line", attributes: { x1: line.start.x, y1: line.start.y, x2: line.end.x, y2: line.end.y, stroke: color, strokeWidth: stroke * 0.8 } }]
        : [];
    if (mark.kind === "highlight") {
        const yellow = mark.color === "yellow";
        const tint: DrawnElement = { tag: "rect", attributes: { ...area, fill: color, fillOpacity: yellow ? 1 : 0.32 }, multiply: true };
        return group([tint, ...leader], yellow ? YELLOW_GLOW : color);
    }
    // The line runs outside the area, so that it does not cover what it encloses.
    const out = stroke * 1.1;
    const shape: Record<string, number> = mark.kind === "ellipse"
        ? { cx: area.x + area.width / 2, cy: area.y + area.height / 2, rx: area.width / 2 + out, ry: area.height / 2 + out }
        : { x: area.x - out, y: area.y - out, width: area.width + 2 * out, height: area.height + 2 * out, rx: stroke * 1.5 };
    const tag = mark.kind === "ellipse" ? "ellipse" : "rect";
    return group([
        { tag, attributes: { ...shape, fill: "none", stroke: "#fff", strokeWidth: stroke * 2.4 } },
        { tag, attributes: { ...shape, fill: "none", stroke: color, strokeWidth: stroke } },
        ...leader,
    ]);
}

function drawLabel(mark: FigureMark, page: PageSize, stroke: number, fontSize: number): DrawnElement | null {
    const lines = mark.lines ?? [];
    if (!mark.label_box || !lines.length) return null;
    const color = markColor(mark);
    const { left, top, right, bottom } = mark.label_box;
    const centre = { x: ((left + right) / 2) * page.width, y: ((top + bottom) / 2) * page.height };
    return {
        tag: "g",
        attributes: { color },
        mark,
        children: [
            {
                tag: "rect",
                attributes: {
                    x: left * page.width,
                    y: top * page.height,
                    width: (right - left) * page.width,
                    height: (bottom - top) * page.height,
                    rx: fontSize * 0.3,
                    fill: "#fff",
                    fillOpacity: 0.96,
                    stroke: color,
                    strokeWidth: stroke * 0.6,
                },
            },
            ...lines.map((text, index): DrawnElement => ({
                tag: "text",
                attributes: {
                    x: centre.x,
                    y: centre.y + (index - (lines.length - 1) / 2) * fontSize * LINE_HEIGHT,
                    dy: "0.35em",
                    textAnchor: "middle",
                    fontFamily: LABEL_FONT,
                    fontWeight: 600,
                    fontSize,
                    fill: color,
                },
                children: [text],
            })),
        ],
    };
}

/**
 * The figure with its marks as one self-contained `<svg>`.
 *
 * @param src The rendered figure without marks
 * @param items The marks to draw. The margins of all stay, so that the figure
 *     does not move when some are left out.
 */
export function drawFigure(figure: FigureView, marks: FigureMarks, src: string, items: readonly FigureMark[] = marks.items): DrawnElement {
    const page = figurePageSize(figure);
    const { width, height } = markedSize(figure, marks);
    const fontSize = marks.font_size * page.height;
    const stroke = Math.max(2, fontSize * 0.17);
    const drawn = [
        ...items.map((mark) => drawShape(mark, page, stroke)),
        ...items.map((mark) => drawLabel(mark, page, stroke, fontSize)),
    ].filter((element): element is DrawnElement => element !== null);
    return {
        tag: "svg",
        attributes: {
            xmlns: "http://www.w3.org/2000/svg",
            viewBox: `${marks.frame.left * page.width} ${marks.frame.top * page.height} ${width} ${height}`,
        },
        children: [
            {
                tag: "image",
                attributes: {
                    href: src,
                    x: figure.box.left * page.width,
                    y: figure.box.top * page.height,
                    width: figure.width,
                    height: figure.height,
                    preserveAspectRatio: "none",
                },
            },
            ...drawn,
        ],
    };
}

/** SVG attributes that are not written in kebab case. */
const CAMEL_CASE = new Set(["viewBox", "preserveAspectRatio"]);

const escapeXml = (text: string) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);

/** The markup of a drawing. */
export function svgMarkup({ tag, attributes, multiply, children = [] }: DrawnElement): string {
    const written = Object.entries(attributes).map(([name, value]) => {
        const attribute = CAMEL_CASE.has(name) ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
        return ` ${attribute}="${escapeXml(String(value))}"`;
    });
    if (multiply) written.push(' style="mix-blend-mode:multiply"');
    const content = children.map((child) => (typeof child === "string" ? escapeXml(child) : svgMarkup(child)));
    return `<${tag}${written.join("")}>${content.join("")}</${tag}>`;
}
