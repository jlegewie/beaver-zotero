import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
const timeouts: Array<() => void> = [];
vi.mock('../../../src/utils/systemTimers', () => ({
    getSystemTimers: () => ({ setTimeout: (callback: () => void) => timeouts.push(callback), clearTimeout: () => {} }),
}));
vi.mock('../../../src/services/pdfRecovery/pageResponses', () => ({ watchPageResponses: () => () => {} }));

import { LibraryPanel } from '../../../src/services/pdfRecovery/library/panel';

/** A chrome window as `Services.ww.openWindow` gives it: blank at first, its own document once loaded. */
function fakeWindow() {
    const listeners: Record<string, Array<(event: any) => void>> = {};
    const nodes: Record<string, any> = {};
    const node = () => ({ hidden: false, textContent: '', style: {}, append: vi.fn(), setAttribute: vi.fn(), getAttribute: () => null, replaceChildren: vi.fn(), parentElement: null });
    const win: any = {
        closed: false,
        screen: {},
        document: {
            title: '',
            documentElement: node(),
            getElementById: (id: string) => (nodes[id] ??= node()),
            createElementNS: () => node(),
            createXULElement: () => ({ setAttribute: vi.fn(), browsingContext: {} }),
        },
        addEventListener: (type: string, listener: (event: any) => void) => (listeners[type] ??= []).push(listener),
        close: vi.fn(() => { win.closed = true; }),
        focus: vi.fn(),
        fire: (type: string, href: string) => {
            for (const listener of [...(listeners[type] ?? [])]) listener({ target: { location: { href } } });
        },
    };
    return win;
}

describe('LibraryPanel', () => {
    let win: any;
    const saved = { Services: (globalThis as any).Services, Zotero: (globalThis as any).Zotero };

    beforeEach(() => {
        timeouts.length = 0;
        win = fakeWindow();
        (globalThis as any).Services = { ww: { openWindow: vi.fn(() => win) }, io: { newURI: (url: string) => url }, scriptSecurityManager: { getSystemPrincipal: () => ({}) } };
        (globalThis as any).Zotero = { getMainWindow: () => null, Utilities: { Internal: { activate: vi.fn() } } };
    });

    afterEach(() => {
        (globalThis as any).Services = saved.Services;
        (globalThis as any).Zotero = saved.Zotero;
    });

    const panel = () => new LibraryPanel({
        userContextId: 4_000_001,
        userAgent: () => 'UA',
        snapshot: () => ({
            connected: true, name: 'Example Library', state: 'live', waiting: [], running: null, outcomes: {},
            dailyLimitReached: false, activity: null, session: { total: 1, results: [], signedIn: false },
        }),
        resetSession: vi.fn(),
    });

    it('sets the window up once its own document loads, not ending the hold when the blank one unloads', async () => {
        const hold = panel().hold({ timeoutMs: 60_000 });
        win.fire('unload', 'about:blank');
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        expect(hold.signal.aborted).toBe(false);
        expect(await hold.browser()).not.toBeNull();
    });

    it('closes the window, without a summary, when its hold gives up waiting', () => {
        const hold = panel().hold({ timeoutMs: 60_000 });
        win.fire('unload', 'about:blank');
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        // The hold's deadline is the first timer set.
        timeouts[0]();
        expect(hold.endedBy()).toBe('timeout');
        expect(win.close).toHaveBeenCalled();
    });

    it('ends the hold when the user closes the window', async () => {
        const hold = panel().hold({ timeoutMs: 60_000 });
        win.fire('unload', 'about:blank');
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        win.fire('unload', 'chrome://beaver/content/libraryWindow.xhtml');
        expect(hold.signal.aborted).toBe(true);
        expect(hold.endedBy()).toBe('user');
        expect(await hold.browser()).toBeNull();
    });
});
