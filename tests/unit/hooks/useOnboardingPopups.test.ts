// @vitest-environment jsdom

/**
 * Onboarding tips are one-shot: each writes a preference that retires it
 * forever, so the write must not happen unless the tip is really displayed.
 */
import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { createStore, Provider } from 'jotai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Keyed by the unprefixed name `getPref`/`setPref` take. */
const { prefs } = vi.hoisted(() => ({ prefs: new Map<string, unknown>() }));

vi.mock('../../../src/utils/prefs', () => ({
    getPref: (key: string) => prefs.get(key),
    setPref: (key: string, value: unknown) => { prefs.set(key, value); },
    clearPref: (key: string) => { prefs.delete(key); },
}));
vi.mock('../../../react/utils/readerUtils', () => ({ getCurrentReader: vi.fn(() => null) }));
vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));

import { BeaverInstance } from '../../../src/runtime/instance';
import * as windowRuntime from '../../../react/runtime/windowRuntime';
import { store } from '../../../react/store';
import { isSidebarVisibleAtom, isBeaverWindowOpenAtom, isLibraryTabAtom, quickPromptStateAtom } from '../../../react/atoms/ui';
import { currentNoteItemAtom } from '../../../react/atoms/zoteroContext';
import { floatingPopupMessagesAtom } from '../../../react/atoms/floatingPopup';
import type { PopupMessage } from '../../../react/types/popupMessage';
import { getCurrentReader } from '../../../react/utils/readerUtils';
import { useOnboardingPopups } from '../../../react/hooks/useOnboardingPopups';

const NOTE_TIP_POPUP_ID = 'onboarding-note-tip';
const WELCOME_POPUP_ID = 'onboarding-welcome';
const READER_TIP_POPUP_ID = 'onboarding-reader-tip';

let root: Root | null = null;
let container: HTMLDivElement | null = null;
let instance: BeaverInstance;

const Harness: React.FC = () => {
    useOnboardingPopups();
    return null;
};

function mountInStore(target: Root, targetStore: ReturnType<typeof createStore>) {
    act(() => {
        target.render(React.createElement(Provider, { store: targetStore }, React.createElement(Harness)));
    });
}

function mount() {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mountInStore(root, store);
}

function openSeparateWindow() {
    const otherStore = createStore();
    otherStore.set(isBeaverWindowOpenAtom, true);
    const otherRoot = createRoot(document.createElement('div'));
    mountInStore(otherRoot, otherStore);
    act(() => { otherRoot.unmount(); });
}

function noteTip(): PopupMessage | undefined {
    return store.get(floatingPopupMessagesAtom).find((msg) => msg.id === NOTE_TIP_POPUP_ID);
}

/** Advances past the tip's display delay and lets React flush. */
function passTheDelay() {
    act(() => { vi.advanceTimersByTime(1000); });
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const claims = new Set<string>();
    instance = new BeaverInstance();
    vi.spyOn(windowRuntime, 'tryGetWindowRuntime').mockReturnValue(instance.attachWindow(window));
    (Zotero as any).Beaver = { ...Zotero.Beaver, runtime: instance, background: { claimNotification: (key: string) => {
        if (claims.has(key)) return false;
        claims.add(key);
        return true;
    } } };
    prefs.clear();
    // Already onboarded except for the note tip, so only that effect can fire.
    prefs.set('onboardingWelcomeShown', true);
    prefs.set('onboardingReaderTipShownV2', true);
    store.set(floatingPopupMessagesAtom, []);
    store.set(currentNoteItemAtom, { id: 1 } as any);
    store.set(isSidebarVisibleAtom, false);
    store.set(isBeaverWindowOpenAtom, false);
    store.set(isLibraryTabAtom, false);
    store.set(quickPromptStateAtom, null);
});

afterEach(() => {
    if (root) act(() => { root!.unmount(); });
    container?.remove();
    root = null;
    container = null;
    instance.disposeInstance();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

describe('the note tip', () => {
    it('shows once a note tab is open', () => {
        mount();
        passTheDelay();

        expect(noteTip()).toMatchObject({ type: 'note_tip', expire: false });
        expect(prefs.get('onboardingNoteTipShown')).toBe(true);
    });

    it('is not retired before it is displayed', () => {
        mount();

        expect(noteTip()).toBeUndefined();
        expect(prefs.get('onboardingNoteTipShown')).toBeUndefined();
    });

    it('survives a popup change that cancels its pending display', () => {
        mount();

        // Any floating-popup change re-runs the effect and clears the pending
        // timer; the tip must still be owed, not silently spent.
        act(() => { store.set(floatingPopupMessagesAtom, []); });
        passTheDelay();

        expect(noteTip()).toBeDefined();
        expect(prefs.get('onboardingNoteTipShown')).toBe(true);
    });

    it('stands down while the interrupted-chat popup is up', () => {
        store.set(floatingPopupMessagesAtom, [
            { id: 'interrupted-thread-resume', type: 'info', expire: false } as PopupMessage,
        ]);
        mount();
        passTheDelay();

        expect(noteTip()).toBeUndefined();
        expect(prefs.get('onboardingNoteTipShown')).toBeUndefined();
    });

    it('keeps the pending note tip on schedule when another window opens without a welcome popup', () => {
        mount();
        act(() => { vi.advanceTimersByTime(400); });
        openSeparateWindow();
        act(() => { vi.advanceTimersByTime(100); });

        expect(noteTip()).toBeDefined();
    });

    it('does not show while Beaver is already open', () => {
        store.set(isSidebarVisibleAtom, true);
        mount();
        passTheDelay();

        expect(noteTip()).toBeUndefined();
        expect(prefs.get('onboardingNoteTipShown')).toBeUndefined();
    });

    it('does not show twice', () => {
        prefs.set('onboardingNoteTipShown', true);
        mount();
        passTheDelay();

        expect(noteTip()).toBeUndefined();
    });
});

describe('the welcome popup', () => {
    const popupIds = () => store.get(floatingPopupMessagesAtom).map((msg) => msg.id);

    beforeEach(() => {
        prefs.delete('onboardingWelcomeShown');
        prefs.set('onboardingNoteTipShown', true);
    });

    it('stays up until Beaver is opened', () => {
        mount();
        passTheDelay();

        expect(popupIds()).toEqual([WELCOME_POPUP_ID]);
    });

    it.each([
        ['sidebar', () => store.set(isSidebarVisibleAtom, true)],
        ['quick prompt', () => store.set(quickPromptStateAtom, { mode: 'compose' })],
    ])('closes when the %s opens, and leaves other popups alone', (_name, open) => {
        mount();
        expect(popupIds()).toEqual([WELCOME_POPUP_ID]);
        act(() => {
            store.set(floatingPopupMessagesAtom, (prev) => [
                ...prev, { id: 'other', type: 'info', expire: false },
            ]);
        });

        act(open);

        expect(popupIds()).toEqual(['other']);
    });

    it('does not come back when Beaver closes again', () => {
        mount();
        act(() => { store.set(isSidebarVisibleAtom, true); });
        act(() => { store.set(isSidebarVisibleAtom, false); });
        passTheDelay();

        expect(popupIds()).toEqual([]);
    });

    it('closes when Beaver opens in the separate window, which has its own store', () => {
        mount();
        expect(popupIds()).toEqual([WELCOME_POPUP_ID]);

        openSeparateWindow();

        expect(popupIds()).toEqual([]);
    });
});

describe('the reader tip', () => {
    const popupIds = () => store.get(floatingPopupMessagesAtom).map((msg) => msg.id);
    let items: unknown;

    beforeEach(() => {
        prefs.delete('onboardingReaderTipShownV2');
        prefs.set('onboardingNoteTipShown', true);
        vi.mocked(getCurrentReader).mockReturnValue({ itemID: 1 } as any);
        vi.spyOn(windowRuntime, 'getContextWindow').mockReturnValue(window as any);
        items = (Zotero as any).Items;
        (Zotero as any).Items = { get: () => ({ isPDFAttachment: () => true }) };
        mount();
        passTheDelay();
        expect(popupIds()).toEqual([READER_TIP_POPUP_ID]);
    });

    afterEach(() => {
        (Zotero as any).Items = items;
        vi.mocked(getCurrentReader).mockReturnValue(null as any);
    });

    it('closes when the sidebar opens, leaves other popups alone and does not come back', () => {
        act(() => {
            store.set(floatingPopupMessagesAtom, (prev) => [...prev, { id: 'other', type: 'info', expire: false }]);
        });

        act(() => { store.set(isSidebarVisibleAtom, true); });
        expect(popupIds()).toEqual(['other']);

        act(() => { store.set(isSidebarVisibleAtom, false); });
        passTheDelay();
        expect(popupIds()).toEqual(['other']);
    });

    it('closes when Beaver opens in the separate window', () => {
        openSeparateWindow();

        expect(popupIds()).toEqual([]);
    });
});
