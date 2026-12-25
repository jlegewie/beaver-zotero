import React, { forwardRef } from 'react';
import type { FigureMark, FigureMarkColor, FigureMarks, FigureView } from '@beaver/agent-core/run-state/toolResultViews';

const COLORS: Record<FigureMarkColor, string> = {
    yellow: '#ffe85a',
    red: '#d62246',
    blue: '#0062cc',
    green: '#008552',
    orange: '#c85500',
    purple: '#7e2fb4',
};
/** The glow of a yellow mark, whose own colour does not show on white paper. */
const YELLOW_GLOW = '#b87900';
const LABEL_FONT = '-apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const LINE_HEIGHT = 1.2;
const MARK_CLASS = 'paper-figure-mark';

interface Point { x: number; y: number }

/** Page size in the units of the drawing, which are pixels of the captured figure. */
function pageSize(figure: FigureView): { width: number; height: number } {
    return {
        width: figure.width / (figure.box.right - figure.box.left),
        height: figure.height / (figure.box.bottom - figure.box.top),
    };
}

/** Size of the figure with the margins that hold labels, in pixels of the captured figure. */
export function markedSize(figure: FigureView, marks: FigureMarks): { width: number; height: number } {
    const page = pageSize(figure);
    return {
        width: (marks.frame.right - marks.frame.left) * page.width,
        height: (marks.frame.bottom - marks.frame.top) * page.height,
    };
}

/** The colour that a mark is drawn in. */
export function markColor(mark: FigureMark): string {
    return COLORS[mark.color] ?? COLORS.red;
}

function distanceToLine(point: Point, start: Point, end: Point): number {
    const [dx, dy] = [end.x - start.x, end.y - start.y];
    const along = ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy || 1);
    const at = Math.min(1, Math.max(0, along));
    return Math.hypot(point.x - start.x - at * dx, point.y - start.y - at * dy);
}

/**
 * The number of the mark at a point of the drawing, given in fractions of its
 * size, or null. Where marks overlap, an arrow or else the smallest area wins.
 */
export function markAt(figure: FigureView, marks: FigureMarks, point: Point): number | null {
    const page = pageSize(figure);
    const { frame } = marks;
    const at = {
        x: frame.left + point.x * (frame.right - frame.left),
        y: frame.top + point.y * (frame.bottom - frame.top),
    };
    const onPage = ({ x, y }: Point): Point => ({ x: x * page.width, y: y * page.height });
    let found: number | null = null;
    let smallest = Infinity;
    const reach = marks.font_size * page.height * 0.6;
    for (const { number, kind, box, label_box, start, end } of marks.items) {
        if (number == null) continue;
        // An outline is drawn around its area. A highlight ends with it, next to the row above and below.
        const edge = kind === 'rectangle' || kind === 'ellipse' ? { x: reach / page.width, y: reach / page.height } : { x: 0, y: 0 };
        for (const area of [box, label_box]) {
            if (!area || at.x < area.left - edge.x || at.x > area.right + edge.x) continue;
            if (at.y < area.top - edge.y || at.y > area.bottom + edge.y) continue;
            const size = (area.right - area.left) * (area.bottom - area.top);
            if (size < smallest) [found, smallest] = [number, size];
        }
        if (kind === 'arrow' && start && end && distanceToLine(onPage(at), onPage(start), onPage(end)) <= reach) {
            [found, smallest] = [number, 0];
        }
    }
    return found;
}

/** An arrow head at `end`: its outline, and where the shaft meets it. */
function arrowHead(start: Point, end: Point, stroke: number): { points: string; neck: Point } {
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const size = Math.min(stroke * 5, Math.hypot(end.x - start.x, end.y - start.y) * 0.6);
    const behind = (turn: number, distance: number): Point => ({
        x: end.x - distance * Math.cos(angle + turn),
        y: end.y - distance * Math.sin(angle + turn),
    });
    const neck = behind(0, size * 0.8);
    const points = [end, behind(0.42, size), neck, behind(-0.42, size)].map(({ x, y }) => `${x},${y}`).join(' ');
    return { points, neck };
}

interface MarkProps {
    mark: FigureMark;
    page: { width: number; height: number };
    stroke: number;
    className: string;
}

/** The outline, highlight, arrow or leader line of a mark. White edges keep it visible on dark figures. */
const MarkShape: React.FC<MarkProps> = ({ mark, page, stroke, className }) => {
    const color = markColor(mark);
    const at = (point: Point): Point => ({ x: point.x * page.width, y: point.y * page.height });
    const area = mark.box && {
        x: mark.box.left * page.width,
        y: mark.box.top * page.height,
        width: (mark.box.right - mark.box.left) * page.width,
        height: (mark.box.bottom - mark.box.top) * page.height,
    };
    const line = mark.start && mark.end ? { start: at(mark.start), end: at(mark.end) } : null;

    if (mark.kind === 'arrow') {
        if (!line) return null;
        const { points, neck } = arrowHead(line.start, line.end, stroke);
        const shaft = { x1: line.start.x, y1: line.start.y, x2: neck.x, y2: neck.y };
        return (
            <g className={className} color={color}>
                <line {...shaft} stroke="#fff" strokeWidth={stroke * 2.4} />
                <polygon points={points} fill="#fff" stroke="#fff" strokeWidth={stroke * 1.4} />
                <line {...shaft} stroke={color} strokeWidth={stroke} />
                <polygon points={points} fill={color} />
            </g>
        );
    }
    if (!area) return null;
    const leader = line && (
        <line x1={line.start.x} y1={line.start.y} x2={line.end.x} y2={line.end.y} stroke={color} strokeWidth={stroke * 0.8} />
    );
    if (mark.kind === 'highlight') {
        const yellow = mark.color === 'yellow';
        return (
            <g className={className} color={yellow ? YELLOW_GLOW : color}>
                <rect {...area} fill={color} fillOpacity={yellow ? 1 : 0.32} style={{ mixBlendMode: 'multiply' }} />
                {leader}
            </g>
        );
    }
    // The line runs outside the area, so that it does not cover what it encloses.
    const out = stroke * 1.1;
    const layers = [{ stroke: '#fff', strokeWidth: stroke * 2.4 }, { stroke: color, strokeWidth: stroke }];
    return (
        <g className={className} color={color}>
            {layers.map((layer) => (mark.kind === 'ellipse' ? (
                <ellipse
                    key={layer.stroke}
                    cx={area.x + area.width / 2}
                    cy={area.y + area.height / 2}
                    rx={area.width / 2 + out}
                    ry={area.height / 2 + out}
                    fill="none"
                    {...layer}
                />
            ) : (
                <rect
                    key={layer.stroke}
                    x={area.x - out}
                    y={area.y - out}
                    width={area.width + 2 * out}
                    height={area.height + 2 * out}
                    rx={stroke * 1.5}
                    fill="none"
                    {...layer}
                />
            )))}
            {leader}
        </g>
    );
};

const MarkLabel: React.FC<MarkProps & { fontSize: number }> = ({ mark, page, stroke, className, fontSize }) => {
    const lines = mark.lines ?? [];
    if (!mark.label_box || !lines.length) return null;
    const color = markColor(mark);
    const { left, top, right, bottom } = mark.label_box;
    const width = (right - left) * page.width;
    const centre = { x: ((left + right) / 2) * page.width, y: ((top + bottom) / 2) * page.height };
    return (
        <g className={className} color={color}>
            <rect
                x={left * page.width}
                y={top * page.height}
                width={width}
                height={(bottom - top) * page.height}
                rx={fontSize * 0.3}
                fill="#fff"
                fillOpacity={0.96}
                stroke={color}
                strokeWidth={stroke * 0.6}
            />
            {lines.map((text, index) => (
                <text
                    key={index}
                    x={centre.x}
                    y={centre.y + (index - (lines.length - 1) / 2) * fontSize * LINE_HEIGHT}
                    dy="0.35em"
                    textAnchor="middle"
                    fontFamily={LABEL_FONT}
                    fontWeight={600}
                    fontSize={fontSize}
                    fill={color}
                >
                    {text}
                </text>
            ))}
        </g>
    );
};

interface MarkedFigureProps {
    figure: FigureView;
    marks: FigureMarks;
    /** The rendered figure without marks. */
    src: string;
    /** False leaves out the marks but keeps their margins, so that the figure does not move. */
    showMarks: boolean;
    /** Number of the marks that stand out while the others fade. They are drawn even without `showMarks`. */
    active?: number | null;
    /** Whether the active marks flash. */
    flashing?: boolean;
    alt: string;
}

/**
 * A figure with its marks as one self-contained SVG, which also makes the copied image.
 * All positions come laid out from the backend, as fractions of the page.
 *
 * What stands out or fades is set by class only, so that a copy without the
 * classes (see {@link plainDrawing}) shows every mark alike.
 */
const MarkedFigure = forwardRef<SVGSVGElement, MarkedFigureProps>(function MarkedFigure({
    figure, marks, src, showMarks, active = null, flashing = false, alt,
}, ref) {
    const page = pageSize(figure);
    const { width, height } = markedSize(figure, marks);
    const fontSize = marks.font_size * page.height;
    const stroke = Math.max(2, fontSize * 0.17);
    const targets = marks.items.map((mark) => mark.target).filter(Boolean).join('; ');
    const items = showMarks ? marks.items : marks.items.filter((mark) => active !== null && mark.number === active);
    const className = (mark: FigureMark) => {
        if (active === null) return MARK_CLASS;
        if (mark.number !== active) return `${MARK_CLASS} is-faded`;
        return `${MARK_CLASS} is-active${flashing ? ' is-flashing' : ''}`;
    };
    return (
        <svg
            ref={ref}
            xmlns="http://www.w3.org/2000/svg"
            viewBox={`${marks.frame.left * page.width} ${marks.frame.top * page.height} ${width} ${height}`}
            role="img"
            aria-label={showMarks && targets ? `${alt} Marked: ${targets}.` : alt}
        >
            <image
                href={src}
                x={figure.box.left * page.width}
                y={figure.box.top * page.height}
                width={figure.width}
                height={figure.height}
                preserveAspectRatio="none"
            />
            {items.length > 0 && (
                <g>
                    {items.map((mark, index) => (
                        <MarkShape key={index} mark={mark} page={page} stroke={stroke} className={className(mark)} />
                    ))}
                    {items.map((mark, index) => (
                        <MarkLabel key={index} mark={mark} page={page} stroke={stroke} className={className(mark)} fontSize={fontSize} />
                    ))}
                </g>
            )}
        </svg>
    );
});

/** A copy of the drawing in which no mark stands out, fades or flashes. */
export function plainDrawing(svg: SVGSVGElement): SVGSVGElement {
    const copy = svg.cloneNode(true) as SVGSVGElement;
    copy.querySelectorAll(`.${MARK_CLASS}`).forEach((mark) => mark.removeAttribute('class'));
    return copy;
}

export default MarkedFigure;
