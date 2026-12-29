/**
 * Images of the figures that `capture_figure` found, rendered from the user's
 * own PDF. Shared by both bundles: the chat shows them, notes store them.
 */

import { showsSameFigure } from '@beaver/agent-core/run-state/figures';
import type { FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { handleZoteroViewImagesRequest } from '../agentDataProvider/handleZoteroViewImagesRequest';
import { EXTERNAL_LIBRARY_ID } from '../externalFiles';
import { getImageWindow, uint8ToBase64 } from '../images/imageProcessing';
import { resolveItemReference } from '../../utils/libraryIdentity';

/** Sharp at twice the size it is shown in, and when enlarged. */
const RENDER_DPI = 220;
const MAX_PAGE_PIXELS = 2600;

export interface RenderedFigure {
    /** PNG data URL. */
    src: string;
    width: number;
    height: number;
    /** Page size in PDF points, or null for a page rendered below RENDER_DPI because of its size. */
    page: { width: number; height: number } | null;
}

/**
 * Why there is no image: the file cannot be reached, it changed so that the
 * figure is elsewhere, or rendering failed.
 */
export type FigureUnavailable = 'missing' | 'changed' | 'failed';

/** Response codes that mean the file itself cannot be reached. */
const MISSING_FILE = new Set(['file_missing', 'not_found', 'is_linked_url', 'download_failed', 'not_pdf', 'not_attachment']);

/** A window's canvas; `getImageWindow` types neither. */
type Canvas = OffscreenCanvas;

function imageWindow() {
    const win = getImageWindow();
    if (!win) throw new Error('No window can draw images');
    return win;
}

/** The image of a canvas as a data URL. */
export async function pngDataUrl(canvas: Canvas): Promise<string> {
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return `data:image/png;base64,${uint8ToBase64(new Uint8Array(await blob.arrayBuffer()))}`;
}

async function cutOut(imageData: string, format: string, figure: FigureView): Promise<Omit<RenderedFigure, 'page'> | 'changed'> {
    const win = imageWindow();
    const bytes = Uint8Array.from(win.atob(imageData) as string, (char) => char.charCodeAt(0));
    const bitmap = await win.createImageBitmap(new win.Blob([bytes], { type: `image/${format}` }));
    try {
        const { left, top, right, bottom } = figure.box;
        const x = Math.floor(left * bitmap.width);
        const y = Math.floor(top * bitmap.height);
        const width = Math.max(1, Math.round(right * bitmap.width) - x);
        const height = Math.max(1, Math.round(bottom * bitmap.height) - y);
        const canvas = new win.OffscreenCanvas(width, height);
        const context = canvas.getContext('2d');
        context.drawImage(bitmap, x, y, width, height, 0, 0, width, height);
        if (figure.fingerprint && !showsSameFigure(
            figure.fingerprint, context.getImageData(0, 0, width, height).data, width, height,
        )) return 'changed';
        return { src: await pngDataUrl(canvas), width, height };
    } finally {
        bitmap.close();
    }
}

/** The file as the page renderer names it, or null when it is not in a library on this computer. */
async function figureFile(figure: FigureView) {
    if (figure.library_id === EXTERNAL_LIBRARY_ID) return { external_file_key: figure.zotero_key };
    const resolved = await resolveItemReference({
        library_id: figure.library_id, zotero_key: figure.zotero_key, library_ref: figure.library_ref ?? undefined,
    });
    if (resolved.status !== 'found') return null;
    return { attachment: { library_id: resolved.item.libraryID, zotero_key: resolved.item.key } };
}

/**
 * Render a figure without its marks. Throws when the page could not be
 * rendered for a reason other than the file.
 *
 * @param timeoutSeconds Bounds the rendering of the page
 */
export async function renderFigure(figure: FigureView, timeoutSeconds?: number): Promise<RenderedFigure | FigureUnavailable> {
    const file = await figureFile(figure);
    if (!file) return 'missing';
    const response = await handleZoteroViewImagesRequest({
        event: 'zotero_view_images_request',
        request_id: figure.figure_id,
        ...file,
        start_page: figure.page_number,
        end_page: figure.page_number,
        dpi: RENDER_DPI,
        max_width: MAX_PAGE_PIXELS,
        max_height: MAX_PAGE_PIXELS,
        format: 'png',
        ...(timeoutSeconds ? { timeout_seconds: timeoutSeconds } : {}),
    });
    const page = response.images[0];
    if (!page) {
        if (response.error_code && MISSING_FILE.has(response.error_code)) return 'missing';
        // The page is gone, so the PDF is not the one the figure was captured from.
        if (response.error_code === 'page_out_of_range') return 'changed';
        throw new Error(response.error ?? 'no page image');
    }
    const image = await cutOut(page.image_data, page.format, figure);
    if (image === 'changed') return image;
    const scale = 72 / RENDER_DPI;
    const capped = Math.max(page.width, page.height) >= MAX_PAGE_PIXELS - 1;
    return { ...image, page: capped ? null : { width: page.width * scale, height: page.height * scale } };
}

/** Draws an image, which may be an SVG, on white in the given size. */
export async function rasterize(src: string, width: number, height: number): Promise<Canvas> {
    const win = imageWindow();
    const image = win.document.createElementNS('http://www.w3.org/1999/xhtml', 'img') as HTMLImageElement;
    image.src = src;
    await image.decode();
    const canvas = new win.OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    context.imageSmoothingQuality = 'high';
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    return canvas;
}
