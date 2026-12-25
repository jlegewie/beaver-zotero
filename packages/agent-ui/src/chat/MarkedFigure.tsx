import React, { forwardRef } from 'react';
import type { FigureMark, FigureMarkColor, FigureMarks, FigureView } from '@beaver/agent-core/run-state/toolResultViews';

const COLORS: Record<FigureMarkColor, string> = {
    red: '#d62246',
    blue: '#0062cc',
    green: '#008552',
    orange: '#c85500',
    purple: '#7e2fb4',
};
const MARKER_YELLOW = '#ffe85a';
const LABEL_FONT = '-apple-system, "Segoe UI", "Helvetica Neue", Arial, sans-serif';
const LINE_HEIGHT = 1.2;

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
}

/** The outline, highlight, arrow or leader line of a mark. White edges keep it visible on dark figures. */
const MarkShape: React.FC<MarkProps & { markerColor: string | null }> = ({ mark, page, stroke, markerColor }) => {
    const color = COLORS[mark.color] ?? COLORS.red;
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
            <g>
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
        const yellow = mark.color === markerColor;
        return (
            <g>
                <rect {...area} fill={yellow ? MARKER_YELLOW : color} fillOpacity={yellow ? 1 : 0.32} style={{ mixBlendMode: 'multiply' }} />
                {leader}
            </g>
        );
    }
    // The line runs outside the area, so that it does not cover what it encloses.
    const out = stroke * 1.1;
    const layers = [{ stroke: '#fff', strokeWidth: stroke * 2.4 }, { stroke: color, strokeWidth: stroke }];
    return (
        <g>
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

const MarkLabel: React.FC<MarkProps & { fontSize: number }> = ({ mark, page, stroke, fontSize }) => {
    const lines = mark.lines ?? [];
    if (!mark.label_box || !lines.length) return null;
    const color = COLORS[mark.color] ?? COLORS.red;
    const { left, top, right, bottom } = mark.label_box;
    const width = (right - left) * page.width;
    const centre = { x: ((left + right) / 2) * page.width, y: ((top + bottom) / 2) * page.height };
    return (
        <g>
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
    alt: string;
}

/**
 * A figure with its marks as one self-contained SVG, which also makes the copied image.
 * All positions come laid out from the backend, as fractions of the page.
 */
const MarkedFigure = forwardRef<SVGSVGElement, MarkedFigureProps>(function MarkedFigure({ figure, marks, src, showMarks, alt }, ref) {
    const page = pageSize(figure);
    const { width, height } = markedSize(figure, marks);
    const fontSize = marks.font_size * page.height;
    const stroke = Math.max(2, fontSize * 0.17);
    const targets = marks.items.map((mark) => mark.target).filter(Boolean).join('; ');
    // The first colour of a figure is marker yellow for highlights; more colours tell labelled marks apart.
    const markerColor = marks.items[0]?.color ?? null;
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
            {showMarks && (
                <g>
                    {marks.items.map((mark, index) => (
                        <MarkShape key={index} mark={mark} page={page} stroke={stroke} markerColor={markerColor} />
                    ))}
                    {marks.items.map((mark, index) => (
                        <MarkLabel key={index} mark={mark} page={page} stroke={stroke} fontSize={fontSize} />
                    ))}
                </g>
            )}
        </svg>
    );
});

export default MarkedFigure;
