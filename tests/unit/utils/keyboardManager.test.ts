// @vitest-environment jsdom

/**
 * One keystroke reaches the manager's listeners once, however many windows
 * it propagates through.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('zotero-plugin-toolkit', () => ({
    KeyModifier: class { constructor(_event: unknown) {} },
}));

import { KeyboardManager } from '../../../src/utils/keyboardManager';

let manager: KeyboardManager | null = null;

beforeEach(() => {
    (globalThis as any).ztoolkit = { log: vi.fn() };
    (globalThis as any).Zotero = {
        getMainWindow: () => window,
        getMainWindows: () => [window],
        Reader: undefined,
    };
});

afterEach(() => {
    manager?.unregisterAll();
    manager = null;
});

function keydown(init: KeyboardEventInit): KeyboardEvent {
    return new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
}

describe('KeyboardManager', () => {
    it('dispatches a key event to its callbacks', () => {
        manager = new KeyboardManager();
        const callback = vi.fn();
        manager.register(callback);
        window.dispatchEvent(keydown({ key: 'j', code: 'KeyJ', metaKey: true }));
        expect(callback).toHaveBeenCalledTimes(1);
    });

    it('dispatches the same event only once when it arrives through two windows', () => {
        manager = new KeyboardManager();
        const callback = vi.fn();
        manager.register(callback);
        // A keystroke in a reader tab is seen by the listener on the reader's
        // window and again by the one on the main window: the same event,
        // delivered twice.
        const event = keydown({ key: 'j', code: 'KeyJ', metaKey: true, altKey: true });
        window.dispatchEvent(event);
        window.dispatchEvent(event);
        expect(callback).toHaveBeenCalledTimes(1);
    });

    it('still dispatches a repeated press of the same key', () => {
        manager = new KeyboardManager();
        const callback = vi.fn();
        manager.register(callback);
        const first = keydown({ key: 'j', code: 'KeyJ', metaKey: true });
        const second = keydown({ key: 'j', code: 'KeyJ', metaKey: true });
        // Distinct keystrokes carry distinct timestamps.
        Object.defineProperty(second, 'timeStamp', { value: first.timeStamp + 40 });
        window.dispatchEvent(first);
        window.dispatchEvent(second);
        expect(callback).toHaveBeenCalledTimes(2);
    });

    it('hears a window it is attached to that is neither a main window nor a reader', () => {
        manager = new KeyboardManager();
        const callback = vi.fn();
        manager.register(callback);
        const tableWindow = new EventTarget() as unknown as Window;
        tableWindow.dispatchEvent(keydown({ key: 'j', code: 'KeyJ', metaKey: true }));
        expect(callback).not.toHaveBeenCalled();

        manager.attachWindow(tableWindow);
        tableWindow.dispatchEvent(keydown({ key: 'j', code: 'KeyJ', metaKey: true }));
        expect(callback).toHaveBeenCalledTimes(1);

        // It stops listening when the window closes.
        tableWindow.dispatchEvent(new Event('unload'));
        const later = keydown({ key: 'k', code: 'KeyK', metaKey: true });
        tableWindow.dispatchEvent(later);
        expect(callback).toHaveBeenCalledTimes(1);
    });

    it('ignores modifier-only presses', () => {
        manager = new KeyboardManager();
        const callback = vi.fn();
        manager.register(callback);
        window.dispatchEvent(keydown({ key: 'Meta' }));
        window.dispatchEvent(keydown({ key: 'Alt' }));
        expect(callback).not.toHaveBeenCalled();
    });
});

it('deduplicates reader scans and removes unload callbacks across shortcut re-registration', () => {
    vi.useFakeTimers();
    const frame = new EventTarget();
    const add = vi.spyOn(frame, 'addEventListener');
    const remove = vi.spyOn(frame, 'removeEventListener');
    const reader = { _iframeWindow: null as EventTarget | null };
    const host = {
        _readers: [reader],
        _registeredListeners: [] as { type: string; handler: (event: { reader: typeof reader }) => void }[],
        registerEventListener(type: string, handler: (event: { reader: typeof reader }) => void) {
            this._registeredListeners.push({ type, handler });
        },
    };
    (Zotero as any).Reader = host;
    try {
        const callback = vi.fn();
        manager = new KeyboardManager().register(callback);
        reader._iframeWindow = frame;
        const toolbar = host._registeredListeners[0].handler;
        toolbar({ reader });
        toolbar({ reader });
        vi.advanceTimersByTime(5000);
        expect(add.mock.calls.map(([type]) => type)).toEqual(['keydown', 'keyup', 'unload']);
        manager.unregisterAll();
        expect(remove).toHaveBeenCalledWith('unload', add.mock.calls[2][1]);
        expect(host._registeredListeners).toHaveLength(0);
        frame.dispatchEvent(keydown({ key: 'a' }));
        expect(callback).not.toHaveBeenCalled();

        manager.register(callback);
        frame.dispatchEvent(keydown({ key: 'b' }));
        expect(callback).toHaveBeenCalledOnce();
        frame.dispatchEvent(new Event('unload'));
        frame.dispatchEvent(keydown({ key: 'c' }));
        expect(callback).toHaveBeenCalledOnce();

        reader._iframeWindow = null;
        manager.unregisterAll();
        manager.register(callback);
        manager.unregisterAll();
        reader._iframeWindow = frame;
        vi.advanceTimersByTime(6000);
        expect(add).toHaveBeenCalledTimes(6);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        manager?.unregisterAll();
        vi.useRealTimers();
    }
});
