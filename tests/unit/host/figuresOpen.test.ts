import { beforeEach, describe, expect, it, vi } from 'vitest';

const { navigate, renderPage } = vi.hoisted(() => ({ navigate: vi.fn(), renderPage: vi.fn() }));
vi.mock('../../../react/utils/attachmentMatchNavigation', () => ({ navigateToAttachmentMatch: navigate }));
vi.mock('../../../react/host/zotero/sourceActions', () => ({ launchExternalFile: vi.fn() }));
vi.mock('../../../src/services/agentDataProvider/handleZoteroViewImagesRequest', () => ({ handleZoteroViewImagesRequest: renderPage }));
vi.mock('../../../src/services/externalFiles', () => ({ EXTERNAL_LIBRARY_ID: -1 }));
vi.mock('../../../src/utils/libraryIdentity', () => ({
    resolveItemReference: vi.fn(async () => ({ status: 'found', item: { libraryID: 1, key: 'ABCD2345' } })),
}));
vi.mock('../../../src/services/images/imageProcessing', () => ({
    uint8ToBase64: () => 'AA',
    getImageWindow: () => ({
        Blob,
        atob,
        createImageBitmap: async () => ({ width: 1870, height: 2420, close: () => {} }),
        OffscreenCanvas: class {
            getContext() { return { drawImage: () => {} }; }
            async convertToBlob() { return new Blob([]); }
        },
    }),
}));

import { zoteroFigures } from '../../../react/host/zotero/figures';
import type { FigureView } from '@beaver/agent-core/run-state/toolResultViews';

const figure: FigureView = {
    view_type: 'figure', figure_id: 'fig-7K2PQ', label: 'Figure 2', library_id: 1, zotero_key: 'ABCD2345', page_number: 4,
    box: { left: 0.1, top: 0.1, right: 0.9, bottom: 0.5 }, width: 600, height: 400,
};
const doc = {} as Document;
const openedBoxes = () => navigate.mock.lastCall![0].target.boxes.map((box: number[]) => box.map(Math.round));

describe('opening the PDF at a figure', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        // A US Letter page, 612 × 792 points, at 220 dpi.
        renderPage.mockResolvedValue({ images: [{ image_data: 'AA==', format: 'png', width: 1870, height: 2420 }] });
    });

    it('flashes the whole figure, or the areas it is given', async () => {
        await zoteroFigures.open(figure, doc);
        expect(openedBoxes()).toEqual([[61, 79, 551, 396]]);
        await zoteroFigures.open(figure, doc, [
            { left: 0, top: 0, right: 0.5, bottom: 0.5 },
            { left: 0.5, top: 0.5, right: 1, bottom: 1 },
        ]);
        expect(openedBoxes()).toEqual([[0, 0, 306, 396], [306, 396, 612, 792]]);
    });
});
