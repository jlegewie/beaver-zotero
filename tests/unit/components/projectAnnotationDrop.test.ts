// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import DragDropWrapper from '../../../react/components/input/DragDropWrapper';

vi.mock('../../../react/hooks/useAttachExternalFiles', () => ({ useAttachExternalFiles: () => vi.fn() }));
vi.mock('../../../src/utils/prefs', () => ({ getPref: () => null }));
vi.mock('../../../react/atoms/profile', async () => ({
    searchableLibraryIdsAtom: (await import('jotai')).atom([1]),
}));
vi.mock('../../../react/components/icons/ZoteroIcon', () => ({
    ZoteroIcon: () => null, ZOTERO_ICONS: { ANNOTATE_AREA: 'area', ANNOTATE_HIGHLIGHT: 'highlight' },
}));

const areaAnnotationError = 'Area annotations aren’t supported in projects.';

afterEach(() => vi.unstubAllGlobals());

it('rejects area annotations in the project drop zone and keeps ordinary chat support', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.createElement('div');
    const root = createRoot(container);
    const target = {
        disabled: false, areaAnnotationError, onError: vi.fn(), addItem: vi.fn(), addCollection: vi.fn(),
        addAttachments: vi.fn(), attachFiles: vi.fn(), trackPending: (work: () => Promise<void>) => work(),
    };
    const drag = async (event: string, data: string, flavor = 'zotero/annotation') => {
        const dataTransfer = {
            types: [flavor], dropEffect: '',
            getData: () => flavor === 'zotero/item' ? data : JSON.stringify([{ id: 'ABCD2345', attachmentItemID: 1, type: data }]),
        };
        await act(async () => {
            container.firstElementChild!.dispatchEvent(Object.assign(
                new Event(event, { bubbles: true, cancelable: true }), { dataTransfer },
            ));
        });
        return dataTransfer.dropEffect;
    };
    try {
        await act(async () => root.render(React.createElement(DragDropWrapper, { target, children: null })));
        expect(await drag('dragover', 'image')).toBe('none');
        expect(container.textContent).toContain(areaAnnotationError);
        await drag('drop', 'image');
        expect(target.addItem).not.toHaveBeenCalled();
        expect(target.onError).toHaveBeenCalledWith(areaAnnotationError);
        expect(await drag('dragover', 'highlight')).toBe('copy');
        expect(container.textContent).not.toContain(areaAnnotationError);
        vi.stubGlobal('Zotero', { Items: {
            get: (id: number) => ({ isAnnotation: () => true, annotationType: id === 1 ? 'image' : 'highlight' }),
        } });
        expect(await drag('dragenter', '1', 'zotero/item')).toBe('none');
        expect(container.textContent).toContain(areaAnnotationError);
        expect(await drag('dragover', '2,1', 'zotero/item')).toBe('copy');
        expect(container.textContent).toContain('Area annotations will be skipped.');
        await drag('dragleave', '2,1', 'zotero/item');
        expect(container.textContent).not.toContain('Area annotations');
        await act(async () => root.render(React.createElement(DragDropWrapper, { children: null })));
        expect(await drag('dragover', 'image')).toBe('copy');
        expect(container.textContent).toContain('Drop here to add 1 annotation');
    } finally {
        await act(async () => root.unmount());
    }
});
