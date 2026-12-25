import type { FiguresHost, FigureImage, FigureUnavailable } from '@beaver/agent-ui/host/types';
import { showsSameFigure } from '@beaver/agent-core/run-state/figures';
import type { FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { logger } from '@beaver/agent-core/platform/logger';
import { handleZoteroViewImagesRequest } from '../../../src/services/agentDataProvider/handleZoteroViewImagesRequest';
import { EXTERNAL_LIBRARY_ID } from '../../../src/services/externalFiles';
import { getImageWindow, uint8ToBase64 } from '../../../src/services/images/imageProcessing';
import { resolveItemReference } from '../../../src/utils/libraryIdentity';
import { launchExternalFile } from './sourceActions';
import { navigateToAttachmentMatch } from '../../utils/attachmentMatchNavigation';

/** Sharp at twice the inline size, and when enlarged. */
const RENDER_DPI = 220;
const MAX_PAGE_PIXELS = 2600;
const MAX_CACHED = 24;

interface RenderedFigure extends FigureImage {
    /** Page size in PDF points, or null for a page rendered below RENDER_DPI because of its size. */
    page: { width: number; height: number } | null;
}

/** Response codes that mean the file itself cannot be reached. */
const MISSING_FILE = new Set(['file_missing', 'not_found', 'is_linked_url', 'download_failed', 'not_pdf', 'not_attachment']);

/** Rendered figures, least recently used first. */
const rendered = new Map<string, Promise<RenderedFigure | FigureUnavailable>>();

const figureKey = (figure: FigureView) => [
    figure.library_ref ?? figure.library_id, figure.zotero_key, figure.page_number, ...Object.values(figure.box),
].join('/');

async function cutOut(imageData: string, format: string, figure: FigureView): Promise<FigureImage | 'changed'> {
    const win = getImageWindow();
    if (!win) throw new Error('No window can decode images');
    const bytes = Uint8Array.from(atob(imageData), (char) => char.charCodeAt(0));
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
        const blob: Blob = await canvas.convertToBlob({ type: 'image/png' });
        const data = uint8ToBase64(new Uint8Array(await blob.arrayBuffer()));
        return { src: `data:image/png;base64,${data}`, width, height };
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

async function renderFigure(figure: FigureView): Promise<RenderedFigure | FigureUnavailable> {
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

function render(figure: FigureView): Promise<RenderedFigure | FigureUnavailable> {
    const key = figureKey(figure);
    const cached = rendered.get(key);
    const result = cached ?? renderFigure(figure).catch((error): FigureUnavailable => {
        logger(`Figure ${figure.figure_id} could not be rendered: ${error}`, 2);
        return 'failed';
    });
    rendered.delete(key);
    rendered.set(key, result);
    if (!cached) {
        // The file may be back, or replaced again, the next time.
        void result.then((image) => {
            if (typeof image === 'string' && rendered.get(key) === result) rendered.delete(key);
        });
        if (rendered.size > MAX_CACHED) rendered.delete(rendered.keys().next().value!);
    }
    return result;
}

declare const Components: any;

/** Draws an SVG image into a PNG data URL. The clipboard only takes pixels. */
async function rasterize({ src, width, height }: FigureImage): Promise<string> {
    const win = getImageWindow();
    if (!win) throw new Error('No window can draw images');
    const image = win.document.createElementNS('http://www.w3.org/1999/xhtml', 'img') as HTMLImageElement;
    image.src = src;
    await image.decode();
    const canvas = new win.OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);
    const blob: Blob = await canvas.convertToBlob({ type: 'image/png' });
    return `data:image/png;base64,${uint8ToBase64(new Uint8Array(await blob.arrayBuffer()))}`;
}

/** Puts a PNG data URL on the clipboard as an image, which `navigator.clipboard` cannot do in a chrome document. */
function copyImage(dataUrl: string): void {
    const bytes = atob(dataUrl.split(',')[1]);
    const buffer = Uint8Array.from(bytes, (char) => char.charCodeAt(0)).buffer;
    const { classes, interfaces } = Components;
    const image = classes['@mozilla.org/image/tools;1'].getService(interfaces.imgITools)
        .decodeImageFromArrayBuffer(buffer, 'image/png');
    const transferable = classes['@mozilla.org/widget/transferable;1'].createInstance(interfaces.nsITransferable);
    const flavor = 'application/x-moz-nativeimage';
    transferable.init(null);
    transferable.addDataFlavor(flavor);
    transferable.setTransferData(flavor, image);
    const clipboard = classes['@mozilla.org/widget/clipboard;1'].getService(interfaces.nsIClipboard);
    clipboard.setData(transferable, null, interfaces.nsIClipboard.kGlobalClipboard);
}

/** Zotero implementation of {@link FiguresHost}: figures come from the local PDF. */
export const zoteroFigures: FiguresHost = {
    render,
    async open(figure, ownerDocument, areas = [figure.box]) {
        if (figure.library_id === EXTERNAL_LIBRARY_ID) {
            await launchExternalFile(figure.zotero_key);
            return;
        }
        const image = await render(figure);
        const page = typeof image === 'object' ? image.page : null;
        await navigateToAttachmentMatch({
            library_id: figure.library_id,
            zotero_key: figure.zotero_key,
            library_ref: figure.library_ref ?? undefined,
            content_kind: 'pdf',
            page_number: figure.page_number,
            page_label: figure.page_label ?? undefined,
            target: page ? {
                part_id: figure.label,
                page_idx: figure.page_number - 1,
                boxes: areas.map(({ left, top, right, bottom }) => (
                    [left * page.width, top * page.height, right * page.width, bottom * page.height]
                )),
            } : undefined,
            snippet: figure.label,
            ownerDocument,
        });
    },
    async copy(image) {
        try {
            copyImage(image.src.startsWith('data:image/svg+xml') ? await rasterize(image) : image.src);
            return true;
        } catch (error) {
            logger(`Copying a figure failed: ${error}`, 2);
            return false;
        }
    },
};
