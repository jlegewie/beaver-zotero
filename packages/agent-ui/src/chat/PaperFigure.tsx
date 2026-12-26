import React, { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { atom, useAtomValue, useSetAtom } from 'jotai';
import {
    activeMarksAtom,
    figureAtom,
    figureCaptionText,
    figureMarks,
    figureSourceLabel,
    hiddenMarksAtom,
    toggleMarksAtom,
} from '@beaver/agent-core/run-state/figures';
import { markedSize } from '@beaver/agent-core/run-state/figureDrawing';
import type { FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { getHost } from '../host';
import type { FigureImage, FigureUnavailable } from '../host/types';
import { AiSketchIcon, CancelIcon, CopyIcon, ExpandIcon, TickIcon } from '../icons';
import IconButton from '../primitives/IconButton';
import MarkedFigure, { markAt, plainDrawing } from './MarkedFigure';
import { usePointAtMark } from './FigureLink';

/** Tallest a figure gets in the text column, in CSS pixels. Tables get more, since shrinking makes them unreadable. */
const MAX_INLINE_HEIGHT = 340;
const MAX_INLINE_TABLE_HEIGHT = 520;
/** A tall figure may exceed the height limit up to this width, so that its panels stay recognizable. */
const MIN_INLINE_WIDTH = 320;
/** Captions longer than this start folded. */
const LONG_CAPTION = 180;

/** Width in CSS pixels: never above the captured resolution, and within the height limit. */
function inlineWidth(figure: FigureView): number {
    const height = /^table/i.test(figure.label) ? MAX_INLINE_TABLE_HEIGHT : MAX_INLINE_HEIGHT;
    return Math.round(Math.min(figure.width, Math.max(MIN_INLINE_WIDTH, height * (figure.width / figure.height))));
}

type Loaded = FigureImage | FigureUnavailable | 'loading';

const UNAVAILABLE: Record<FigureUnavailable, (label: string) => string> = {
    missing: (label) => `${label} cannot be shown because its PDF is not available on this computer.`,
    changed: (label) => `${label} cannot be shown because the PDF has changed since this answer was written.`,
    failed: (label) => `${label} could not be displayed.`,
};

function useFigureImage(figure: FigureView): [Loaded, retry: () => void] {
    const [image, setImage] = useState<Loaded>('loading');
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let current = true;
        setImage('loading');
        const render = getHost().figures?.render(figure) ?? Promise.resolve<FigureUnavailable>('failed');
        void render.then((result) => { if (current) setImage(result); });
        return () => { current = false; };
    }, [figure, attempt]);
    return [image, () => setAttempt((count) => count + 1)];
}

/** The drawn figure as an image that stands on its own, `scale` times the size it is drawn in. */
function svgImage(svg: SVGSVGElement, scale: number): FigureImage | null {
    const { width, height } = svg.viewBox.baseVal;
    const Serializer = svg.ownerDocument.defaultView?.XMLSerializer;
    if (!Serializer || !width || !height) return null;
    const size = { width: Math.round(width * scale), height: Math.round(height * scale) };
    const copy = plainDrawing(svg);
    // Without a size of its own, an SVG image has none to be drawn at.
    copy.setAttribute('width', String(size.width));
    copy.setAttribute('height', String(size.height));
    return { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new Serializer().serializeToString(copy))}`, ...size };
}

/** What a link calls out in a figure: the flash of a followed link, or else what the link under the pointer names. */
function useCalledOut(figureId: string) {
    return useAtomValue(useMemo(() => atom((get) => {
        const { flashed, pointed } = get(activeMarksAtom);
        return [flashed, pointed].find((mark) => mark?.figureId === figureId && mark.by !== 'figure') ?? null;
    }), [figureId]));
}

const MarksToggle: React.FC<{ figureId: string; shown: boolean; className?: string }> = ({ figureId, shown, className }) => {
    const toggle = useSetAtom(toggleMarksAtom);
    return (
        <IconButton
            icon={AiSketchIcon}
            variant="ghost"
            className={`paper-figure-marks-toggle ${shown ? 'is-on' : ''} ${className ?? ''}`}
            ariaLabel="Marks"
            ariaPressed={shown}
            title={shown ? 'Hide marks' : 'Show marks'}
            onClick={(event) => {
                event.stopPropagation();
                toggle(figureId);
            }}
        />
    );
};

interface ExpandedFigureProps {
    figure: FigureView;
    image: FigureImage;
    showMarks: boolean;
    onClose: () => void;
}

/** The figure over the whole window. A click anywhere or Escape closes it. */
const ExpandedFigure: React.FC<ExpandedFigureProps> = ({ figure, image, showMarks, onClose }) => {
    const ref = useRef<HTMLSpanElement | null>(null);
    useEffect(() => {
        const doc = ref.current?.ownerDocument;
        const previous = doc?.activeElement as HTMLElement | null | undefined;
        ref.current?.focus();
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
        };
        doc?.addEventListener('keydown', onKeyDown, true);
        return () => {
            doc?.removeEventListener('keydown', onKeyDown, true);
            previous?.focus?.();
        };
    }, [onClose]);
    const marks = figureMarks(figure);
    const size = marks ? markedSize(figure, marks) : image;
    // The render is sharper than the capture that the marks are measured in.
    const maxWidth = marks ? size.width * (image.width / figure.width) : image.width;
    const aspect = size.width / size.height;
    return (
        <span ref={ref} className="paper-figure-expanded" role="dialog" aria-modal="true" aria-label={figure.label} tabIndex={-1} onClick={onClose}>
            <span
                className="paper-figure-expanded-image"
                style={{ aspectRatio: `${size.width} / ${size.height}`, width: `min(92vw, ${(84 * aspect).toFixed(2)}vh, ${Math.round(maxWidth)}px)` }}
            >
                {marks
                    ? <MarkedFigure figure={figure} marks={marks} src={image.src} showMarks={showMarks} alt={`${figure.label}.`} />
                    : <img src={image.src} alt={figure.label} />}
            </span>
            <span className="paper-figure-expanded-caption">{figure.label} · {figureSourceLabel(figure)}</span>
            <span className="paper-figure-expanded-actions">
                {marks && <MarksToggle figureId={figure.figure_id} shown={showMarks} />}
                <IconButton icon={CancelIcon} variant="ghost" ariaLabel="Close" title="Close" onClick={onClose} />
            </span>
        </span>
    );
};

/**
 * A figure or table of a PDF, rendered from the user's copy: the image with
 * its label and caption, and a link to the page it is on.
 *
 * Built from phrasing elements, since Markdown may place it inside a paragraph.
 */
export const PaperFigureCard: React.FC<{ figure: FigureView }> = React.memo(function PaperFigureCard({ figure }) {
    const [image, retry] = useFigureImage(figure);
    const [expanded, setExpanded] = useState(false);
    const [copied, setCopied] = useState(false);
    const caption = useMemo(() => figureCaptionText(figure), [figure]);
    const [unfolded, setUnfolded] = useState(false);
    const close = React.useCallback(() => setExpanded(false), []);
    const host = getHost().figures;
    const loaded = typeof image === 'object' ? image : null;
    const marks = useMemo(() => figureMarks(figure), [figure]);
    const showMarks = !useAtomValue(hiddenMarksAtom).has(figure.figure_id);
    const drawing = useRef<SVGSVGElement | null>(null);
    const calledOut = useCalledOut(figure.figure_id);
    const flashing = calledOut?.by === 'flash';
    const pointAt = usePointAtMark();
    const size = marks ? markedSize(figure, marks) : figure;
    // Margins come on top of the size that the figure has without marks.
    const width = Math.round(inlineWidth(figure) * (size.width / figure.width));

    const copy = async () => {
        if (!loaded || !host?.copy) return;
        // The original when no marks are visible, else the figure as shown.
        const shown = marks && showMarks && drawing.current ? svgImage(drawing.current, loaded.width / figure.width) : loaded;
        if (!shown || !await host.copy(shown)) return;
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
    };

    // Found by position, which does not depend on a button passing the pointer on to its content.
    const pointAtMark = (event: React.MouseEvent) => {
        const area = marks && showMarks ? drawing.current?.getBoundingClientRect() : null;
        if (!marks || !area?.width || !area.height) return;
        const mark = markAt(figure, marks, {
            x: (event.clientX - area.left) / area.width,
            y: (event.clientY - area.top) / area.height,
        });
        pointAt(mark === null ? null : { figureId: figure.figure_id, mark, by: 'figure' });
    };

    return (
        <span className="paper-figure" data-figure-id={figure.figure_id} role="figure" aria-label={`${figure.label}, ${figureSourceLabel(figure)}`}>
            {typeof image === 'string' && image !== 'loading' ? (
                <span className="paper-figure-missing">
                    {UNAVAILABLE[image](figure.label)}
                    {image === 'failed' && <> <button type="button" className="text-link" onClick={retry}>Try again</button></>}
                </span>
            ) : (
                <span className="paper-figure-frame">
                    <button
                        type="button"
                        className={`paper-figure-image ${flashing && calledOut.mark === null ? 'is-flashing' : ''}`}
                        style={{ width: `${width}px`, aspectRatio: `${size.width} / ${size.height}` }}
                        aria-label={`Enlarge ${figure.label}`}
                        disabled={!loaded}
                        onClick={() => setExpanded(true)}
                        onMouseMove={pointAtMark}
                        onMouseLeave={() => pointAt(null)}
                    >
                        {loaded && (marks
                            ? (
                                <MarkedFigure
                                    ref={drawing}
                                    figure={figure}
                                    marks={marks}
                                    src={loaded.src}
                                    showMarks={showMarks}
                                    active={calledOut?.mark}
                                    flashing={flashing}
                                    alt={`${figure.label}. ${caption}`.trim()}
                                />
                            )
                            : <img src={loaded.src} alt={caption ? `${figure.label}. ${caption}` : figure.label} />)}
                    </button>
                    {loaded && (
                        <span className="paper-figure-actions">
                            {host?.copy && (
                                <IconButton icon={copied ? TickIcon : CopyIcon} variant="ghost" ariaLabel="Copy image" title="Copy image" onClick={copy} />
                            )}
                            <IconButton icon={ExpandIcon} variant="ghost" ariaLabel="Enlarge" title="Enlarge" onClick={() => setExpanded(true)} />
                            {marks && <MarksToggle figureId={figure.figure_id} shown={showMarks} />}
                        </span>
                    )}
                </span>
            )}
            <span className="paper-figure-caption">
                <span className={caption.length > LONG_CAPTION && !unfolded ? 'paper-figure-caption-text is-folded' : 'paper-figure-caption-text'}>
                    <span className="font-semibold">{figure.label}</span>
                    {caption && <> {caption}</>}
                </span>
                <span className="paper-figure-links">
                    <button
                        type="button"
                        className="text-link"
                        title="Open the page in the PDF"
                        onClick={(event) => void host?.open(figure, event.currentTarget.ownerDocument)}
                    >
                        {figureSourceLabel(figure)}
                    </button>
                    {caption.length > LONG_CAPTION && (
                        <button type="button" className="text-link" onClick={() => setUnfolded((value) => !value)}>
                            {unfolded ? 'Show less' : 'Full caption'}
                        </button>
                    )}
                </span>
            </span>
            {expanded && loaded && <ExpandedFigure figure={figure} image={loaded} showMarks={showMarks} onClose={close} />}
        </span>
    );
});

/** Figures that content brings with it, by id, for text shown without the tool results that captured them. */
export const OwnFiguresContext = createContext<ReadonlyMap<string, FigureView> | null>(null);

/** The figure a tag of the text names. An id that neither the thread nor the text knows renders nothing. */
const PaperFigure: React.FC<{ figureId: string }> = ({ figureId }) => {
    const own = useContext(OwnFiguresContext)?.get(figureId);
    const captured = useAtomValue(useMemo(() => figureAtom(figureId), [figureId]));
    const figure = captured ?? own;
    return figure ? <PaperFigureCard figure={figure} /> : null;
};

export default PaperFigure;
