/**
 * Figures in a note that `create_note` writes.
 *
 * Each `<figure id="fig-…"/>` tag of the note's Markdown becomes a paragraph
 * with the image and one with the caption and a citation of the source. The
 * image is an embedded image of the note, as Zotero's own are: a child
 * attachment that the HTML names by key. A key exists only once the note does,
 * so the note is saved with a caption for every figure first, and again with
 * the images in place.
 *
 * A figure that cannot be rendered never fails the note. It keeps its caption,
 * and a sentence for the result says why the image is missing.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { drawFigure, markedSize, svgMarkup } from '@beaver/agent-core/run-state/figureDrawing';
import { figureCaptionText, figureMarks, figureSourceLabel, figuresById, replaceFigureReferences } from '@beaver/agent-core/run-state/figures';
import type { FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { getExternalRefContext } from '../agentDataProvider/actions/noteCitationRendering';
import type { OperationContext } from '../agentDataProvider/operationContext';
import {
    awaitWithRequestAbort,
    createTimeoutController,
    ExternalAbortError,
    TimeoutError,
    type TimeoutContext,
} from '../agentDataProvider/timeout';
import { EXTERNAL_LIBRARY_ID } from '../externalFiles';
import { escapeHtml } from '../../utils/html';
import { resolveItemReference } from '../../utils/libraryIdentity';
import { ensureCitedLibrariesLoaded, expandNoteCitationTags } from '../../utils/noteCitationExpand';
import { rasterize, renderFigure, type FigureUnavailable } from './figureImages';

/** CSS pixels per PDF point in a note: 1.25 of the print size, as Zotero shows its image annotations. */
const PIXELS_PER_POINT = (96 / 72) * 1.25;
/** The text width of a Letter page, which also fits a wide note pane. */
const MAX_WIDTH = 624;
const MAX_HEIGHT = 800;
/** Image pixels per CSS pixel. */
const DENSITY = 2;
/** A PNG above this is a photograph or a dense plot, which JPEG stores in less. */
const MAX_PNG_BYTES = 300_000;
const MAX_JPEG_BYTES = 500_000;

/** Rendering all figures of a note takes at most this long, and at most half of the time left. */
const MAX_RENDER_MS = 15_000;

interface NoteImage {
    blob: Blob;
    width: number;
    height: number;
}

type NoImage = FigureUnavailable | 'slow' | 'read_only';

const REASONS: Record<NoImage, string> = {
    missing: ' because its PDF is not available on this computer',
    changed: ' because its PDF has changed since the figure was captured',
    slow: ' because rendering it took too long',
    read_only: ' because files cannot be added to its library',
    failed: '',
};

/** The size a figure is shown in, from its width in points (null when unknown) and its height per width. */
export function noteImageSize(points: number | null, ratio: number): { width: number; height: number } {
    const width = Math.min(MAX_WIDTH, MAX_HEIGHT / ratio, points === null ? Infinity : points * PIXELS_PER_POINT);
    return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(width * ratio)) };
}

async function encode(canvas: OffscreenCanvas): Promise<Blob> {
    let best = await canvas.convertToBlob({ type: 'image/png' });
    if (best.size <= MAX_PNG_BYTES) return best;
    for (const quality of [0.85, 0.7]) {
        const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality });
        if (jpeg.size < best.size) best = jpeg;
        if (best.size <= MAX_JPEG_BYTES) break;
    }
    return best;
}

/** The figure with its marks, in the size a note stores it. */
async function noteImage(figure: FigureView, timeoutMs: number): Promise<NoteImage | FigureUnavailable> {
    const rendered = await renderFigure(figure, timeoutMs / 1000);
    if (typeof rendered === 'string') return rendered;
    const marks = figureMarks(figure);
    // Of the drawing: in pixels of the captured figure, and as a part of the page.
    const captured = marks ? markedSize(figure, marks) : figure;
    const area = marks ? marks.frame : figure.box;
    const ratio = captured.height / captured.width;
    const size = noteImageSize(rendered.page && (area.right - area.left) * rendered.page.width, ratio);
    const width = Math.round(Math.min(size.width * DENSITY, captured.width * (rendered.width / figure.width)));
    const height = Math.max(1, Math.round(width * ratio));
    let src = rendered.src;
    if (marks) {
        const drawing = drawFigure(figure, marks, rendered.src);
        // Without a size of its own, an SVG image has none to be drawn at.
        Object.assign(drawing.attributes, { width, height });
        src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup(drawing))}`;
    }
    return { blob: await encode(await rasterize(src, width, height)), ...size };
}

/** `work`, or `slow` once the time is up or the action is aborted. */
async function inTime<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T | 'slow'> {
    const timeout = createTimeoutController(timeoutMs / 1000, MAX_RENDER_MS / 1000, signal);
    try {
        return await awaitWithRequestAbort(work, timeout.signal, timeout.throwIfTimedOut, 'note_figures');
    } catch (error) {
        if (error instanceof TimeoutError || error instanceof ExternalAbortError) return 'slow';
        throw error;
    } finally {
        timeout.dispose();
    }
}

/**
 * Text of a PDF as plain text inside an HTML block of Markdown. Every sign that
 * HTML, Markdown, math or citation tags could give a meaning is written as an
 * entity.
 */
function plainText(text: string): string {
    return text
        .replace(/\s+/g, ' ')
        .replace(/\p{C}/gu, '')
        .replace(/[^\p{L}\p{M}\p{N} .,;:()-]/gu, (char) => `&#${char.codePointAt(0)};`);
}

/**
 * The note HTML of a citation of the figure's page, or of its source in words
 * when a note cannot hold that citation.
 *
 * The page is cited by the label the figure came with, so nothing reads the
 * PDF for it. The other citations of the note must not see that label: a map
 * with one page says that the others print no number.
 */
async function sourceHtml(figure: FigureView, context: OperationContext | undefined): Promise<string> {
    const external = figure.library_id === EXTERNAL_LIBRARY_ID;
    const id = `${external ? 'ext' : figure.library_ref ?? figure.library_id}-${figure.zotero_key}`;
    const tag = `<citation id="${id}" loc="page${figure.page_number}"/>`;
    const labels = figure.page_label ? { [figure.page_number - 1]: figure.page_label } : undefined;
    try {
        const refContext = await getExternalRefContext(tag, context);
        await ensureCitedLibrariesLoaded([tag]);
        if (external) {
            const file = refContext.externalFiles?.[figure.zotero_key];
            if (file && labels) file.printedLabels = labels;
            return expandNoteCitationTags(tag, { elements: new Map() }, 'new', refContext);
        }
        const attachment = await resolveItemReference({
            library_id: figure.library_id, zotero_key: figure.zotero_key, library_ref: figure.library_ref,
        });
        return expandNoteCitationTags(
            tag, { elements: new Map() }, 'new', refContext,
            labels && attachment.status === 'found' ? { [attachment.item.id]: labels } : undefined,
        );
    } catch (error) {
        logger(`The source of figure ${figure.figure_id} is not cited: ${error}`, 2);
        return `(${escapeHtml(figureSourceLabel(figure))})`;
    }
}

/** Stands for the source of the nth figure tag while the Markdown is rendered. */
const sourcePlaceholder = (index: number) => `\u27E6BEAVERNOTEFIGURESOURCE${index}\u27E7`;
/** Stands for the image of the nth figure tag until the image has a key. */
const placeholder = (index: number) => `\u27E6BEAVERNOTEFIGURE${index}\u27E7`;
const PLACEHOLDER_PARAGRAPH = /<p\b[^>]*>\u27E6BEAVERNOTEFIGURE\d+\u27E7<\/p>\s*/g;

export interface NoteFigures {
    /** The note's Markdown with a caption for each figure, and placeholders for its image and source. */
    markdown: string;
    /** The rendered note with the sources in place, which are HTML that no renderer may touch. */
    withSources(html: string): string;
    /** The rendered note without its images. */
    withoutImages(html: string): string;
    /**
     * Store the images in the saved note.
     *
     * @param html The rendered note with its sources, and with the placeholders of the images
     * @param wrap What the note's stored HTML adds to `html`
     * @returns A sentence for each figure without an image
     */
    save(note: Zotero.Item, html: string, wrap: (html: string) => string): Promise<string[]>;
}

/**
 * Lay out and render the figures of a note, before anything is written.
 *
 * A tag that `figures` does not know is left for the Markdown renderer, which
 * drops it. So is one in a table row, which cannot hold the paragraphs.
 */
export async function prepareNoteFigures(
    content: string,
    figures: unknown,
    libraryID: number,
    ctx: TimeoutContext,
    operationContext: OperationContext | undefined,
): Promise<NoteFigures> {
    const known = figuresById(Array.isArray(figures) ? figures : []);
    const placed: FigureView[] = [];
    let markdown = content;
    if (known.size > 0) {
        markdown = content.split('\n').map((line) => (/^\s*\|/.test(line) ? line : replaceFigureReferences(line, (id) => {
            const figure = known.get(id);
            if (!figure) return '';
            return `\n\n${placeholder(placed.push(figure) - 1)}\n\n`;
        }))).join('\n');
    }

    const sources = new Map<FigureView, string>();
    const images = new Map<FigureView, NoteImage | NoImage>();
    const deadline = Date.now() + Math.min(MAX_RENDER_MS, (ctx.startTime + ctx.timeoutSeconds * 1000 - Date.now()) / 2);
    const library = Zotero.Libraries.get(libraryID) as { filesEditable?: boolean } | false;
    const filesEditable = !library || library.filesEditable !== false;
    for (const figure of new Set(placed)) {
        sources.set(figure, await sourceHtml(figure, operationContext));
        const caption = [`<strong>${plainText(figure.label)}.</strong>`, plainText(figureCaptionText(figure))].filter(Boolean).join(' ');
        placed.forEach((other, index) => {
            if (other !== figure) return;
            markdown = markdown.replace(placeholder(index), () => (
                `<p>${placeholder(index)}</p>\n\n<p>${caption} ${sourcePlaceholder(index)}</p>`
            ));
        });
        const timeLeft = deadline - Date.now();
        if (!filesEditable) {
            images.set(figure, 'read_only');
        } else if (timeLeft <= 0 || ctx.signal.aborted) {
            images.set(figure, 'slow');
        } else {
            images.set(figure, await inTime(noteImage(figure, timeLeft).catch((error): NoImage => {
                logger(`Figure ${figure.figure_id} could not be rendered for a note: ${error}`, 2);
                return 'failed';
            }), timeLeft, ctx.signal));
        }
    }

    return {
        markdown,
        withSources: (html) => placed.reduce(
            (result, figure, index) => result.replace(sourcePlaceholder(index), () => sources.get(figure)!), html,
        ),
        withoutImages: (html) => (placed.length > 0 ? html.replace(PLACEHOLDER_PARAGRAPH, '') : html),
        async save(note, html, wrap) {
            const stored: Zotero.Item[] = [];
            let withImages = html;
            try {
                for (const [index, figure] of placed.entries()) {
                    const image = images.get(figure);
                    if (!image || typeof image === 'string') continue;
                    const attachment = await Zotero.Attachments.importEmbeddedImage({ blob: image.blob, parentItemID: note.id });
                    stored.push(attachment);
                    // Attributes in the order the note editor writes them.
                    withImages = withImages.replace(placeholder(index), () => (
                        `<img alt="${escapeHtml(figure.label)}" width="${image.width}" height="${image.height}" data-attachment-key="${attachment.key}">`
                    ));
                }
                if (stored.length > 0) {
                    note.setNote(wrap(withImages.replace(PLACEHOLDER_PARAGRAPH, '')));
                    await note.saveTx();
                }
            } catch (error) {
                logger(`The figures of note ${note.key} could not be stored: ${error}`, 1);
                for (const [figure, image] of images) if (typeof image !== 'string') images.set(figure, 'failed');
                // The saved note names none of the images.
                for (const attachment of stored) {
                    await attachment.eraseTx().catch((e: unknown) => logger(`Image ${attachment.key} could not be removed: ${e}`, 1));
                }
                // The note is saved, so that failing to recover its state in memory fails nothing.
                try {
                    await note.reload(['note'], true);
                } catch (e) {
                    logger(`Note ${note.key} could not be reloaded: ${e}`, 1);
                }
            }
            return [...images].flatMap(([figure, image]) => (
                typeof image === 'string' ? [`${figure.label} could not be saved in the note${REASONS[image]}.`] : []
            ));
        },
    };
}
