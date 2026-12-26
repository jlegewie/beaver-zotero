import type { FiguresHost } from '@beaver/agent-ui/host/types';
import type { FigureView } from '@beaver/agent-core/run-state/toolResultViews';
import { logger } from '@beaver/agent-core/platform/logger';
import { EXTERNAL_LIBRARY_ID } from '../../../src/services/externalFiles';
import { pngDataUrl, rasterize, renderFigure, type FigureUnavailable, type RenderedFigure } from '../../../src/services/figures/figureImages';
import { launchExternalFile } from './sourceActions';
import { navigateToAttachmentMatch } from '../../utils/attachmentMatchNavigation';

const MAX_CACHED = 24;

/** Rendered figures, least recently used first. */
const rendered = new Map<string, Promise<RenderedFigure | FigureUnavailable>>();

const figureKey = (figure: FigureView) => [
    figure.library_ref ?? figure.library_id, figure.zotero_key, figure.page_number, ...Object.values(figure.box),
].join('/');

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
            // The clipboard only takes pixels.
            const svg = image.src.startsWith('data:image/svg+xml');
            copyImage(svg ? await pngDataUrl(await rasterize(image.src, image.width, image.height)) : image.src);
            return true;
        } catch (error) {
            logger(`Copying a figure failed: ${error}`, 2);
            return false;
        }
    },
};
