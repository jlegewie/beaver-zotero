import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import {
    activeMarksAtom,
    figureAtom,
    linkedMarks,
    markAreas,
    type ActiveMark,
    type FigureLinkTarget,
} from '@beaver/agent-core/run-state/figures';
import type { FigureMark, FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { getHost } from '../host';
import { isImeKeyEvent } from '../primitives/ime';
import { markColor } from './MarkedFigure';
import { hasAlternateModifier, useAlternateActivation } from './useAlternateActivation';

/** How long a followed link flashes its mark. The CSS animation is as long. */
const FLASH_MS = 1500;

/**
 * Bubbles from a figure that a followed link is about to show. What scrolls
 * the figure on its own, as a chat that follows a streaming answer does, has to
 * stop for it, also when the figure is in view and the link scrolls nothing.
 */
export const FIGURE_SHOWN_EVENT = 'beaver-figure-shown';

/**
 * Says which mark the user points at, or null for none. What a component
 * points at ends with it, since an unmounted element gets no leave event.
 */
export function usePointAtMark(): (mark: ActiveMark | null) => void {
    const setActive = useSetAtom(activeMarksAtom);
    const own = useRef<ActiveMark | null>(null);
    const point = useCallback((mark: ActiveMark | null) => {
        const previous = own.current;
        if (mark?.figureId === previous?.figureId && mark?.mark === previous?.mark) return;
        own.current = mark;
        setActive((active) => (mark || active.pointed === previous ? { ...active, pointed: mark } : active));
    }, [setActive]);
    useEffect(() => () => point(null), [point]);
    return point;
}

/**
 * The drawn figure that belongs with a link: in the smallest part of the
 * document around the link that shows the figure, and so in its own answer
 * before any other, the one nearest to the link. Null when none is visible.
 */
function nearestFigure(link: Element, figureId: string): Element | null {
    const top = (element: Element) => element.getBoundingClientRect().top;
    const distance = (element: Element) => Math.abs(top(element) - top(link));
    for (let scope = link.parentElement; scope; scope = scope.parentElement) {
        const drawn: Element[] = [];
        scope.querySelectorAll(`[data-figure-id="${figureId}"]`).forEach((element) => {
            if (element.getClientRects().length > 0) drawn.push(element);
        });
        if (drawn.length) return drawn.reduce((best, element) => (distance(element) < distance(best) ? element : best));
    }
    return null;
}

interface FigureAnchorProps {
    figure: FigureView;
    /** The number of the marks it links to, or null for the whole figure. */
    mark: number | null;
    linked: FigureMark[];
    title?: string;
    children?: React.ReactNode;
}

/**
 * A link that can be followed. It carries no href: the target means nothing
 * outside the chat, and dragged or copied text would take it along.
 */
const FigureAnchor: React.FC<FigureAnchorProps> = ({ figure, mark, linked, title, children }) => {
    const figureId = figure.figure_id;
    const setActive = useSetAtom(activeMarksAtom);
    const point = usePointAtMark();
    const { isAlternate, ref } = useAlternateActivation<HTMLAnchorElement>();
    const isPointed = useAtomValue(useMemo(() => atom((get) => {
        const { pointed } = get(activeMarksAtom);
        return pointed?.by === 'figure' && pointed.figureId === figureId && pointed.mark === mark;
    }), [figureId, mark]));

    const callOut = () => { if (mark !== null) point({ figureId, mark, by: 'link' }); };

    const follow = (event: React.MouseEvent<HTMLAnchorElement> | React.KeyboardEvent<HTMLAnchorElement>) => {
        event.preventDefault();
        const doc = event.currentTarget.ownerDocument;
        const win = doc.defaultView;
        const drawn = hasAlternateModifier(event, win?.navigator) ? null : nearestFigure(event.currentTarget, figureId);
        if (!drawn) {
            void getHost().figures?.open(figure, doc, linked.length ? markAreas(linked) : undefined);
            return;
        }
        if (win) drawn.dispatchEvent(new win.Event(FIGURE_SHOWN_EVENT, { bubbles: true }));
        const reducedMotion = win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
        // `nearest` leaves a figure that is fully visible where it is.
        (drawn.querySelector('.paper-figure-frame') ?? drawn)
            .scrollIntoView({ block: 'nearest', behavior: reducedMotion ? 'auto' : 'smooth' });
        const flash: ActiveMark = { figureId, mark, by: 'flash' };
        setActive((active) => ({ ...active, flashed: flash }));
        // Not tied to this component, so that the flash also ends when the link is gone by then.
        setTimeout(() => setActive((active) => (active.flashed === flash ? { ...active, flashed: null } : active)), FLASH_MS);
    };

    const action = isAlternate ? `Open ${figure.label} in the PDF` : mark === null ? `Show ${figure.label}` : `Show in ${figure.label}`;
    return (
        <a
            ref={ref}
            role="link"
            tabIndex={0}
            className={`figure-link ${isPointed ? 'is-pointed' : ''}`}
            title={title ?? action}
            onClick={follow}
            onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.repeat && !isImeKeyEvent(event.nativeEvent)) follow(event);
            }}
            onMouseEnter={callOut}
            onMouseLeave={() => point(null)}
            // A click focuses the link too, but only the keyboard points with it.
            onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) callOut(); }}
            onBlur={() => point(null)}
        >
            {linked.length > 0 && (
                <span className="figure-link-dot" style={{ color: markColor(linked[0]) }} aria-hidden="true" />
            )}
            {children}
        </a>
    );
};

interface FigureLinkProps extends FigureLinkTarget {
    title?: string;
    children?: React.ReactNode;
}

/**
 * A link of an answer to a figure or a mark on it. Pointing at it makes the
 * mark stand out; following it scrolls to the figure and flashes the mark, or
 * opens the PDF there when the figure is not drawn in this window or the
 * alternate-activation modifier is held (see `useAlternateActivation`).
 *
 * It is its text alone until the thread knows the figure and the mark.
 */
const FigureLink: React.FC<FigureLinkProps> = ({ figureId, mark, title, children }) => {
    const figure = useAtomValue(useMemo(() => figureAtom(figureId), [figureId]));
    const linked = useMemo(() => (figure && mark !== null ? linkedMarks(figure, mark) : []), [figure, mark]);
    if (!figure || !getHost().figures || (mark !== null && !linked.length)) {
        return <span className="markdown-link-text">{children}</span>;
    }
    return <FigureAnchor figure={figure} mark={mark} linked={linked} title={title}>{children}</FigureAnchor>;
};

export default FigureLink;
