import React, { forwardRef } from 'react';
import { drawFigure, figurePageSize, type DrawnElement, type FigurePoint } from '@beaver/agent-core/run-state/figureDrawing';
import type { FigureMark, FigureMarks, FigureView } from '@beaver/agent-core/run-state/toolResultViews';

const MARK_CLASS = 'paper-figure-mark';

function distanceToLine(point: FigurePoint, start: FigurePoint, end: FigurePoint): number {
    const [dx, dy] = [end.x - start.x, end.y - start.y];
    const along = ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy || 1);
    const at = Math.min(1, Math.max(0, along));
    return Math.hypot(point.x - start.x - at * dx, point.y - start.y - at * dy);
}

/**
 * The number of the mark at a point of the drawing, given in fractions of its
 * size, or null. Where marks overlap, an arrow or else the smallest area wins.
 */
export function markAt(figure: FigureView, marks: FigureMarks, point: FigurePoint): number | null {
    const page = figurePageSize(figure);
    const { frame } = marks;
    const at = {
        x: frame.left + point.x * (frame.right - frame.left),
        y: frame.top + point.y * (frame.bottom - frame.top),
    };
    const onPage = ({ x, y }: FigurePoint): FigurePoint => ({ x: x * page.width, y: y * page.height });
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
 * A figure with its marks (see `drawFigure`), which also makes the copied image.
 *
 * What stands out or fades is set by class only, so that a copy without the
 * classes (see {@link plainDrawing}) shows every mark alike.
 */
const MarkedFigure = forwardRef<SVGSVGElement, MarkedFigureProps>(function MarkedFigure({
    figure, marks, src, showMarks, active = null, flashing = false, alt,
}, ref) {
    const targets = marks.items.map((mark) => mark.target).filter(Boolean).join('; ');
    const items = showMarks ? marks.items : marks.items.filter((mark) => active !== null && mark.number === active);
    const className = (mark: FigureMark) => {
        if (active === null) return MARK_CLASS;
        if (mark.number !== active) return `${MARK_CLASS} is-faded`;
        return `${MARK_CLASS} is-active${flashing ? ' is-flashing' : ''}`;
    };
    const render = (element: DrawnElement | string, key: number): React.ReactNode => {
        if (typeof element === 'string') return element;
        const { tag, attributes, multiply, children, mark } = element;
        return React.createElement(tag, {
            key,
            ...attributes,
            ...(multiply ? { style: { mixBlendMode: 'multiply' } } : {}),
            ...(mark ? { className: className(mark) } : {}),
        }, ...(children ?? []).map(render));
    };
    const { attributes, children = [] } = drawFigure(figure, marks, src, items);
    return (
        <svg ref={ref} {...attributes} role="img" aria-label={showMarks && targets ? `${alt} Marked: ${targets}.` : alt}>
            {children.map(render)}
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
