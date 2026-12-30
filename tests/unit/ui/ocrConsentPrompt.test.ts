// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider, useAtomValue } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return {
        ocrOnReadStateAtom: atom<'on' | 'needs_consent' | 'unavailable'>('needs_consent'),
        ocrConsentAtom: atom<'accepted' | 'declined' | null>(null),
        ocrMaxPagesAtom: atom<number | null>(500),
        creditPlanAtom: atom({ plan: 'plus_max_annual' }),
    };
});

import { ocrConsentAtom, ocrOnReadStateAtom } from '../../../react/atoms/profile';
import { floatingPopupMessagesAtom } from '../../../react/atoms/floatingPopup';
import {
    homePageMountedAtom, isBeaverWindowOpenAtom, isSidebarVisibleAtom,
    panelPopupMessagesAtom, popupMessagesAtom, visibleFloatingPopupMessagesAtom,
} from '../../../react/atoms/ui';
import { useOcrConsentPrompt } from '../../../react/hooks/useOcrConsentPrompt';
import { ocrConsentRequestedAtom } from '../../../react/atoms/scanOcrNotice';
import OcrConsentContent from '../../../react/components/ui/popup/OcrConsentContent';
import { ocrConsentCardTitle } from '../../../react/components/cloudFeatures/cloudFeatures';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const prior = Zotero.Beaver;
afterEach(() => {
    Zotero.Beaver = prior;
});

function Consumer() { useOcrConsentPrompt(); return null; }

const panelIds = (store: ReturnType<typeof createStore>) => store.get(popupMessagesAtom).map((message) => message.id);

async function mount(store: ReturnType<typeof createStore>, element: React.ReactElement, run: (container: HTMLElement) => Promise<void>) {
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
        await act(async () => root.render(React.createElement(Provider, { store }, element)));
        await run(container);
    } finally {
        act(() => root.unmount());
    }
}

it('asks in the open sidebar while the account may OCR and the user has not answered, and withdraws the ask once answered', async () => {
    const claimNotification = vi.fn(() => true);
    (Zotero as any).Beaver = { background: { claimNotification } };
    const store = createStore();
    await mount(store, React.createElement(Consumer), async () => {
        expect(panelIds(store)).toEqual([]);
        expect(claimNotification).not.toHaveBeenCalled();
        await act(async () => store.set(isSidebarVisibleAtom, true));
        expect(panelIds(store)).toEqual(['ocr-upload-consent']);
        expect(store.get(popupMessagesAtom)[0].title).toBe('Beaver Plus Max now includes OCR');
        expect(store.get(floatingPopupMessagesAtom)).toEqual([]);
        expect(claimNotification).toHaveBeenCalledTimes(1);
        await act(async () => store.set(ocrConsentAtom as any, 'declined'));
        expect(panelIds(store)).toEqual([]);
    });
});

it('asks again on request, after "Not now" and with the session ask used up, and closes on the answer', async () => {
    const updateOcrConsent = vi.fn(async () => undefined);
    (Zotero as any).Beaver = { background: { claimNotification: vi.fn(() => false) }, account: { updateOcrConsent } };
    const store = createStore();
    store.set(ocrConsentAtom as any, 'declined');
    store.set(isSidebarVisibleAtom, true);
    await mount(store, React.createElement(Consumer), async () => {
        expect(panelIds(store)).toEqual([]);
        await act(async () => store.set(ocrConsentRequestedAtom, true));
        expect(panelIds(store)).toEqual(['ocr-upload-consent']);

        // "Not now" again leaves the consent as it was; the card still closes.
        const content = store.get(popupMessagesAtom)[0].customContent as React.ReactElement;
        await mount(store, content, async (container) => {
            const notNow = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Not now'))!;
            await act(async () => notNow.click());
        });
        expect(updateOcrConsent).toHaveBeenCalledWith(false);
        expect(store.get(ocrConsentRequestedAtom)).toBe(false);
        expect(panelIds(store)).toEqual([]);
    });
});

it('drops a request once OCR is on', async () => {
    (Zotero as any).Beaver = { background: { claimNotification: vi.fn(() => false) } };
    const store = createStore();
    store.set(ocrConsentRequestedAtom, true);
    store.set(ocrOnReadStateAtom as any, 'on');
    await mount(store, React.createElement(Consumer), async () => {
        expect(panelIds(store)).toEqual([]);
        expect(store.get(ocrConsentRequestedAtom)).toBe(false);
    });
});

it('waits while a release note is showing, then asks', async () => {
    (Zotero as any).Beaver = { background: { claimNotification: vi.fn(() => true) } };
    const store = createStore();
    store.set(isSidebarVisibleAtom, true);
    const releaseNote = { id: 'release', type: 'version_update' as const, expire: false };
    store.set(homePageMountedAtom, true);
    store.set(floatingPopupMessagesAtom, [releaseNote]);
    await mount(store, React.createElement(Consumer), async () => {
        expect(panelIds(store)).toEqual([]);
        await act(async () => store.set(floatingPopupMessagesAtom, []));
        expect(panelIds(store)).toEqual(['ocr-upload-consent']);
    });

    const inPanel = createStore();
    inPanel.set(isSidebarVisibleAtom, true);
    inPanel.set(homePageMountedAtom, true);
    inPanel.set(popupMessagesAtom, [releaseNote]);
    await mount(inPanel, React.createElement(Consumer), async () => {
        expect(panelIds(inPanel)).toEqual(['release']);
        await act(async () => inPanel.set(homePageMountedAtom, false));
        expect(panelIds(inPanel)).toEqual(['ocr-upload-consent', 'release']);
    });
});

it.each(['panel', 'floating'])('shows the %s release note before OCR when the sidebar opens on home', async mode => {
    const claimNotification = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    (Zotero as any).Beaver = { background: { claimNotification } };
    const store = createStore();
    const queue = mode === 'panel' ? popupMessagesAtom : floatingPopupMessagesAtom;
    store.set(queue, [{ id: 'release', type: 'version_update', expire: false }]);
    const visible = () => [
        ...store.get(panelPopupMessagesAtom), ...store.get(visibleFloatingPopupMessagesAtom),
    ].map(message => message.id);

    // The global consent hook and the sidebar live in separate React roots.
    function Home() {
        React.useLayoutEffect(() => {
            store.set(homePageMountedAtom, true);
            return () => store.set(homePageMountedAtom, false);
        }, []);
        return null;
    }
    function Sidebar() {
        return useAtomValue(isSidebarVisibleAtom) ? React.createElement(Home) : null;
    }
    await mount(store, React.createElement(Consumer), async () => {
        await mount(store, React.createElement(Sidebar), async () => {
            await act(async () => store.set(isSidebarVisibleAtom, true));
            expect(visible()).toEqual(['release']);
            await act(async () => store.set(queue, messages => messages.filter(message => message.id !== 'release')));
            expect(visible()).toEqual(['ocr-upload-consent']);
            expect(claimNotification).toHaveBeenCalledTimes(1);
        });
    });
});

it('keeps the same OCR request available outside home and leaves other consent cards alone', async () => {
    const store = createStore();
    store.set(popupMessagesAtom, [
        { id: 'ocr-upload-consent', type: 'cloud_consent' },
        { id: 'other', type: 'cloud_consent' },
        { id: 'release', type: 'version_update' },
    ]);
    const visible = () => store.get(panelPopupMessagesAtom).map(message => message.id);
    expect(visible()).toEqual(['ocr-upload-consent', 'other']);
    store.set(homePageMountedAtom, true);
    expect(visible()).toEqual(['other', 'release']);
    store.set(homePageMountedAtom, false);
    expect(visible()).toEqual(['ocr-upload-consent', 'other']);
});

it('asks in the Beaver window once it shows its chat', async () => {
    (Zotero as any).Beaver = { background: { claimNotification: vi.fn(() => true) } };
    const store = createStore();
    await mount(store, React.createElement(Consumer), async () => {
        expect(panelIds(store)).toEqual([]);
        await act(async () => store.set(isBeaverWindowOpenAtom, true));
        expect(panelIds(store)).toEqual(['ocr-upload-consent']);
    });
});

it('asks only once per session across windows', async () => {
    const claimed = new Set<string>();
    (Zotero as any).Beaver = { background: { claimNotification: vi.fn((key: string) => !claimed.has(key) && !!claimed.add(key)) } };
    const first = createStore();
    const second = createStore();
    first.set(isSidebarVisibleAtom, true);
    second.set(isSidebarVisibleAtom, true);
    await mount(first, React.createElement(Consumer), async () => {
        await mount(second, React.createElement(Consumer), async () => {
            expect(panelIds(first)).toEqual(['ocr-upload-consent']);
            expect(panelIds(second)).toEqual([]);
        });
    });
});

it('does not ask without OCR access', async () => {
    (Zotero as any).Beaver = { background: { claimNotification: vi.fn(() => true) } };
    const store = createStore();
    store.set(ocrOnReadStateAtom as any, 'unavailable');
    store.set(isSidebarVisibleAtom, true);
    await mount(store, React.createElement(Consumer), async () => {
        expect(panelIds(store)).toEqual([]);
    });
});

it('names the plan that includes OCR', () => {
    expect(ocrConsentCardTitle('plus')).toBe('Beaver Plus now includes OCR');
    expect(ocrConsentCardTitle('plus_annual')).toBe('Beaver Plus now includes OCR');
    expect(ocrConsentCardTitle('plus_max')).toBe('Beaver Plus Max now includes OCR');
    expect(ocrConsentCardTitle(null)).toBe('Beaver now includes OCR');
});

it('records the answer on the backend and shows the page limit and the Datalab credit', async () => {
    const updateOcrConsent = vi.fn(async () => undefined);
    (Zotero as any).Beaver = { account: { updateOcrConsent } };
    const store = createStore();
    const content = React.createElement(OcrConsentContent, { title: 'Beaver Plus now includes OCR', maxPages: 500 });
    await mount(store, content, async (container) => {
        expect(container.textContent).toContain('Beaver Plus now includes OCR');
        expect(container.textContent).not.toContain('Beaver Pro');
        // The consent covers any scan Beaver reads; the limit is stated as what OCR can do.
        expect(container.textContent).toContain('temporarily uploads the file to its OCR service');
        expect(container.textContent).toContain('deletes the uploaded PDF after processing');
        expect(container.textContent).toContain('stores the extracted text on its servers');
        expect(container.textContent).toContain('deletes the text when you turn OCR off or after 6 months without use');
        expect(container.textContent).toContain('Your original Zotero file is unchanged.');
        expect(container.textContent).toContain('read, cite and annotate scans of up to 500 pages');
        expect(container.textContent).toContain('Powered by Datalab');
        expect(container.querySelector('a[href="https://www.datalab.to"]')).not.toBeNull();
        const accept = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Accept and turn on')!;
        await act(async () => accept.click());
        expect(updateOcrConsent).toHaveBeenCalledWith(true);
    });
});

it('keeps the popup open with the error when the answer cannot be saved', async () => {
    (Zotero as any).Beaver = { account: { updateOcrConsent: vi.fn(async () => { throw new Error('offline'); }) } };
    const store = createStore();
    const content = React.createElement(OcrConsentContent, { title: 'Beaver Plus now includes OCR', maxPages: 500 });
    await mount(store, content, async (container) => {
        const notNow = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Not now')!;
        await act(async () => notNow.click());
        expect(container.querySelector('[role="alert"]')?.textContent).toBe('offline');
    });
});
