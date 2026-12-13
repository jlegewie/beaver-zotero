/**
 * A notifier observer a window registers leaves with the window: unregistered
 * by its own cleanup, or, when that never runs, when the window detaches.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BeaverInstance } from '../../../src/runtime/instance';

const runtimeOf = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock('../../../react/runtime/windowRuntime', () => ({ tryGetWindowRuntime: () => runtimeOf.current }));

import { registerWindowNotifierObserver } from '../../../react/utils/windowNotifierObserver';

describe('a notifier observer registered for a window', () => {
    let instance: BeaverInstance;
    let win: Window;
    const registered = new Map<string, unknown>();

    beforeEach(() => {
        registered.clear();
        let seq = 0;
        (globalThis as any).Zotero.Notifier = {
            registerObserver: vi.fn((observer: unknown, _types: unknown, name: string) => {
                const id = `${name}_${++seq}`;
                registered.set(id, observer);
                return id;
            }),
            unregisterObserver: vi.fn((id: string) => { registered.delete(id); }),
        };
        instance = new BeaverInstance();
        (globalThis as any).Zotero.Beaver = { ...((globalThis as any).Zotero.Beaver ?? {}), runtime: instance };
        win = { EventTarget, CustomEvent, closed: false, addEventListener: vi.fn(), removeEventListener: vi.fn() } as unknown as Window;
        runtimeOf.current = instance.attachWindow(win);
    });

    it('is unregistered when its window detaches, though the code that registered it never cleaned up', () => {
        registerWindowNotifierObserver({ notify: async () => {} }, ['tab', 'item'], 'beaver-readerSidebarTabObserver');
        expect(registered.size).toBe(1);

        instance.detachWindow(win);

        expect(registered.size).toBe(0);
    });

    it('is unregistered once when its own cleanup ran before the window detached', () => {
        const unregister = registerWindowNotifierObserver({ notify: async () => {} }, ['tab'], 'beaver-tabSelectionObserver', 10);
        unregister();
        unregister();
        instance.detachWindow(win);

        expect(registered.size).toBe(0);
        expect((globalThis as any).Zotero.Notifier.unregisterObserver).toHaveBeenCalledOnce();
    });
});
