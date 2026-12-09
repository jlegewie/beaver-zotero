// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('../../../react/atoms/profile', async () => {
    const { atom } = await import('jotai');
    return {
        ocrOnReadStateAtom: atom<'on' | 'needs_consent' | 'unavailable'>('needs_consent'),
        ocrConsentAtom: atom<'accepted' | 'declined' | null>(null),
        ocrMaxPagesAtom: atom<number | null>(500),
        cloudProductNameAtom: atom('Beaver Pro'),
    };
});

import { ocrConsentAtom, ocrOnReadStateAtom } from '../../../react/atoms/profile';
import { floatingPopupMessagesAtom } from '../../../react/atoms/floatingPopup';
import { useOcrConsentPrompt } from '../../../react/hooks/useOcrConsentPrompt';
import OcrConsentContent from '../../../react/components/ui/popup/OcrConsentContent';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const prior = Zotero.Beaver;
afterEach(() => {
    Zotero.Beaver = prior;
});

function Consumer() { useOcrConsentPrompt(); return null; }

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

it('asks once while the account may OCR and the user has not answered, and withdraws the ask once answered', async () => {
    const claimNotification = vi.fn(() => true);
    (Zotero as any).Beaver = { background: { claimNotification } };
    const store = createStore();
    await mount(store, React.createElement(Consumer), async () => {
        expect(store.get(floatingPopupMessagesAtom).map((message) => message.id)).toEqual(['ocr-upload-consent']);
        expect(claimNotification).toHaveBeenCalledWith('ocr-upload-consent');
        await act(async () => store.set(ocrConsentAtom as any, 'declined'));
        expect(store.get(floatingPopupMessagesAtom)).toEqual([]);
    });
});

it('does not ask without OCR access', async () => {
    (Zotero as any).Beaver = { background: { claimNotification: vi.fn(() => true) } };
    const store = createStore();
    store.set(ocrOnReadStateAtom as any, 'unavailable');
    await mount(store, React.createElement(Consumer), async () => {
        expect(store.get(floatingPopupMessagesAtom)).toEqual([]);
    });
});

it('records the answer on the backend and shows the page limit and the Datalab credit', async () => {
    const updateOcrConsent = vi.fn(async () => undefined);
    (Zotero as any).Beaver = { account: { updateOcrConsent } };
    const store = createStore();
    const content = React.createElement(OcrConsentContent, { eyebrow: 'Beaver Pro', maxPages: 500 });
    await mount(store, content, async (container) => {
        expect(container.textContent).toContain('with up to 500 pages');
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
    const content = React.createElement(OcrConsentContent, { eyebrow: 'Beaver Pro', maxPages: 500 });
    await mount(store, content, async (container) => {
        const notNow = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'Not now')!;
        await act(async () => notNow.click());
        expect(container.querySelector('[role="alert"]')?.textContent).toBe('offline');
    });
});
