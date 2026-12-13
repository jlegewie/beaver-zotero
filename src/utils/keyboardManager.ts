import { KeyModifier } from "zotero-plugin-toolkit";

/**
 * Custom keyboard manager that properly handles accelerator key combinations.
 * 
 * IMPORTANT: This class registers event listeners with Zotero.Reader that MUST
 * be unregistered during shutdown to prevent SIGSEGV crashes. Always call
 * unregisterAll() before Zotero shuts down.
 */
export class KeyboardManager {
    private _keyboardCallbacks = new Set<(event: KeyboardEvent, options: { keyboard?: KeyModifier; type: "keydown" | "keyup" }) => void>();
    private _activeKeyEvents = new Map<string, number>();
    private id: string;
    private _initializedWindows = new Set<Window>();
    // Deduplicate toolbar events and rescans without owning closed readers.
    private _initializedReaders = new WeakSet<object>();
    private _addonID = "beaver@jlegewie.com";
    private _intervalId: ReturnType<typeof setInterval> | null = null;
    private _readerListenerRegistered = false;
    private _readerListenerActive = false;
    private _readerEventCallback: ((event: { reader: any }) => void) | null = null;

    constructor() {
        this.id = Math.random().toString(36).substring(2, 15);
        this.initKeyboardListener();
        
        // Re-initialize on a regular basis to catch any new windows/readers
        this._intervalId = setInterval(() => {
            this.initKeyboardListener();
        }, 5000);
    }

    /**
     * Register a keyboard event listener.
     */
    register(callback: (event: KeyboardEvent, options: { keyboard?: KeyModifier; type: "keydown" | "keyup" }) => void) {
        this._keyboardCallbacks.add(callback);
        this.initKeyboardListener();
        
        // Restart the interval if it was stopped (e.g., after unregisterAll)
        if (!this._intervalId) {
            this._intervalId = setInterval(() => {
                this.initKeyboardListener();
            }, 5000);
        }
        
        return this;
    }

    /**
     * Listens in a window that is neither a main window nor a reader, such as
     * a table window, so Beaver's shortcuts work there too.
     */
    attachWindow(win: Window) {
        this._initKeyboardListener(win);
    }

    /**
     * Unregister a keyboard event listener.
     */
    unregister(callback: (event: KeyboardEvent, options: { keyboard?: KeyModifier; type: "keydown" | "keyup" }) => void) {
        this._keyboardCallbacks.delete(callback);
        return this;
    }

    /**
     * Unregister all keyboard event listeners and clean up resources.
     * 
     * CRITICAL: This must be called during shutdown to:
     * 1. Clear the interval to prevent it from firing during cleanup
     * 2. Unregister Zotero.Reader event listeners to prevent SIGSEGV
     */
    unregisterAll() {
        // Clear the interval first to prevent it from firing during cleanup
        if (this._intervalId) {
            clearInterval(this._intervalId);
            this._intervalId = null;
        }
        
        this._keyboardCallbacks.clear();
        this.unInitKeyboardListener();
        this._activeKeyEvents.clear();
    }

    private initKeyboardListener() {
        try {
            // Initialize for main window
            const mainWindows = Zotero.getMainWindows();
            mainWindows?.forEach(window => {
                if (window && !window.closed && !this._initializedWindows.has(window)) {
                    this._initKeyboardListener(window);
                }
            });

            // Initialize for reader windows
            this.initReaderKeyboardListener();
        } catch (e) {
            // Silently handle errors during initialization
        }
    }

    private initReaderKeyboardListener() {
        try {
            if (!Zotero?.Reader) {
                return;
            }
            
            // Only register once to avoid duplicate registrations
            if (!this._readerListenerRegistered) {
                // Store callback reference for later unregistration
                this._readerListenerActive = true;
                this._readerEventCallback = (event) => {
                    if (!this._readerListenerActive) {
                        return;
                    }
                    this.addReaderKeyboardCallback(event);
                };
                Zotero.Reader.registerEventListener(
                    "renderToolbar", 
                    this._readerEventCallback, 
                    this._addonID
                );
                this._readerListenerRegistered = true;
            }
            
            // Initialize for existing readers
            Zotero.Reader._readers?.forEach((reader) => {
                this.addReaderKeyboardCallback({ reader });
            });
        } catch (e) {
            // Silently handle errors
        }
    }

    private addReaderKeyboardCallback({ reader }: { reader: any }) {
        if (!reader || this._initializedReaders.has(reader)) return;
        // A scan may see the reader before its iframe exists. Leave it for
        // renderToolbar or the next scan instead of starting a per-tab timer.
        try {
            const win = reader._iframeWindow;
            if (!win || win.closed) return;
            this._initKeyboardListener(win);
            const inner = reader._internalReader?._iframe?.contentWindow;
            if (inner) this._initKeyboardListener(inner);
            this._initializedReaders.add(reader);
        } catch (e) {
            ztoolkit.log("Error initializing reader keyboard listener:", e);
        }
    }

    private onUnload = (event: Event) => {
        this._unInitKeyboardListener(event.currentTarget as Window);
    };

    private _initKeyboardListener(win: Window) {
        if (!win || win.closed || this._initializedWindows.has(win)) return;
        this._initializedWindows.add(win);
        win.addEventListener('keydown', this.triggerKeydown, true);
        win.addEventListener('keyup', this.triggerKeyup, true);
        win.addEventListener('unload', this.onUnload, { once: true });
    }

    private unInitKeyboardListener() {
        // Clean up all initialized windows
        for (const win of this._initializedWindows) {
            this._unInitKeyboardListener(win);
        }
        
        // CRITICAL: Unregister reader event listener to prevent SIGSEGV during shutdown
        if (this._readerListenerRegistered && this._readerEventCallback && Zotero?.Reader) {
            try {
                this._readerListenerActive = false;
                const removed = this.removeReaderListenerSafely(
                    "renderToolbar",
                    this._readerEventCallback
                );
                if (!removed) {
                    ztoolkit.log("KeyboardManager: Unable to remove reader listener safely; skipping unregisterEventListener.");
                }
                this._readerListenerRegistered = false;
                this._readerEventCallback = null;
            } catch (e) {
                // Ignore errors during cleanup
            }
        }
        
        this._initializedWindows.clear();
        this._initializedReaders = new WeakSet();
    }

    private _unInitKeyboardListener(win: Window) {
        if (!win || !this._initializedWindows.has(win)) {
            return;
        }
        
        try {
            win.removeEventListener('unload', this.onUnload);
            win.removeEventListener('keydown', this.triggerKeydown, true);
            win.removeEventListener('keyup', this.triggerKeyup, true);
        } catch {
            // The frame may already have been destroyed.
        }
        this._initializedWindows.delete(win);
    }

    private removeReaderListenerSafely(
        type: string,
        handler: (event: { reader: any }) => void
    ): boolean {
        const reader = Zotero?.Reader as any;
        const listeners = reader?._registeredListeners;
        if (!Array.isArray(listeners)) {
            return false;
        }
        reader._registeredListeners = listeners.filter(
            (listener: { type?: string; handler?: unknown }) =>
                !(listener?.type === type && listener?.handler === handler)
        );
        return true;
    }

    private triggerKeydown = (e: KeyboardEvent) => {
        const keyboard = new KeyModifier(e);
        
        // Special handling for modifier-only keypresses
        if (e.key === 'Control' || e.key === 'Alt' || e.key === 'Shift' || e.key === 'Meta') {
            this._activeKeyEvents.set(e.key, Date.now());
            return;
        }
        
        try {
            this.dispatchCallback(e, { keyboard, type: "keydown" });
        } catch (err) {
            ztoolkit.log('Error dispatching keyboard callback:', err);
        }
    };

    private triggerKeyup = (e: KeyboardEvent) => {
        const keyboard = new KeyModifier(e);
        
        if (e.key === 'Control' || e.key === 'Alt' || e.key === 'Shift' || e.key === 'Meta') {
            this._activeKeyEvents.delete(e.key);
            return;
        }
        
        try {
            this.dispatchCallback(e, { keyboard, type: "keyup" });
        } catch (err) {
            ztoolkit.log('Error dispatching keyboard callback:', err);
        }
    };

    /**
     * The last key event handed to the callbacks. A keystroke inside a reader
     * tab propagates through the reader's window and then the main window,
     * and listeners are installed on both, so the same event arrives here
     * twice — and, with microtasks running between the two deliveries, the
     * second one can observe state the first has already changed. One
     * physical keystroke is dispatched once.
     */
    private _lastDispatched: { type: string; timeStamp: number; key: string; code: string } | null = null;

    private dispatchCallback(...args: [KeyboardEvent, { keyboard?: KeyModifier; type: "keydown" | "keyup" }]) {
        const e = args[0];
        const last = this._lastDispatched;
        if (last && last.type === e.type && last.timeStamp === e.timeStamp && last.key === e.key && last.code === e.code) {
            return;
        }
        this._lastDispatched = { type: e.type, timeStamp: e.timeStamp, key: e.key, code: e.code };
        for (const callback of this._keyboardCallbacks) {
            try {
                callback(...args);
            } catch (e) {
                ztoolkit.log("Error in keyboard callback:", e);
            }
        }
    }
}
