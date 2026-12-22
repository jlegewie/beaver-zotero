import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ dispatched: [] as any[] }));

vi.mock('../../../src/runtime/navigation', () => ({
    resolveChatWindow: async () => ({
        CustomEvent: class { constructor(public type: string, public init: any) {} },
        __beaverEventBus: { dispatchEvent: (event: any) => mocks.dispatched.push(event) },
    }),
}));

import { cleanupReaderIntegration, initReaderIntegration } from '../../../src/modules/readerIntegration';

/** Minimal chrome document: enough for the popup to build its buttons. */
function fakeDoc() {
    const buttons: Record<string, () => void> = {};
    const doc = {
        createElement: () => {
            const el: any = {
                style: {}, children: [] as any[],
                appendChild: (child: any) => el.children.push(child),
                addEventListener: (type: string, fn: () => void) => {
                    if (type === 'click') buttons[el.textContent] = fn;
                },
            };
            return el;
        },
    };
    return { doc, buttons };
}

function pdfReader(pageIndex: number, viewportPage: number) {
    return {
        type: 'pdf', itemID: 7, _window: {},
        _internalReader: { _primaryView: {
            _selectionRanges: [{ text: 'regularize', position: { pageIndex, rects: [] } }],
            _iframeWindow: { PDFViewerApplication: { pdfViewer: { currentPageNumber: viewportPage } } },
        } },
    };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('reader selection actions', () => {
    const handlers: Record<string, (event: any) => void> = {};

    beforeEach(() => {
        mocks.dispatched.length = 0;
        vi.stubGlobal('ztoolkit', { log: () => {} });
        vi.stubGlobal('addon', { data: { config: { addonID: 'beaver@test' } } });
        vi.stubGlobal('Zotero', {
            logError: () => {},
            Reader: {
                registerEventListener: (type: string, fn: (event: any) => void) => { handlers[type] = fn; },
                unregisterEventListener: () => {},
            },
        });
        initReaderIntegration();
    });

    afterEach(() => {
        cleanupReaderIntegration();
        vi.unstubAllGlobals();
    });

    it.each(['Ask...', 'Explain'])('sends the selection popup page for "%s" on a page other than the first', async (label) => {
        // The popup's annotation (page 6) is the source of truth, not the live
        // selection ranges (page 3) or the viewer's current page (5).
        const reader = pdfReader(2, 5);
        const { doc, buttons } = fakeDoc();
        handlers.renderTextSelectionPopup({
            reader, doc, append: () => {},
            params: { annotation: { text: 'regularize', pageLabel: '6', position: { pageIndex: 5, rects: [] } } },
        });
        buttons[label]();
        await flush();

        expect(mocks.dispatched).toHaveLength(1);
        expect(mocks.dispatched[0].init.detail).toMatchObject({
            text: 'regularize', page: 6, readerItemID: 7,
            readerLocation: { contentKind: 'pdf', currentPage: 5 },
        });
    });

    it('sends the selection page from the view context menu', async () => {
        const reader = pdfReader(5, 4);
        const items: any[] = [];
        handlers.createViewContextMenu({ reader, append: (...entries: any[]) => items.push(...entries) });
        items.find(item => item.label === 'Ask Beaver...').onCommand();
        await flush();

        expect(mocks.dispatched[0].init.detail).toMatchObject({ text: 'regularize', page: 6 });
    });
});
