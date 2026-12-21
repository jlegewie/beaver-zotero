import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@beaver/agent-core/platform/logger', () => ({ logger: vi.fn() }));
const timeouts: Array<() => void> = [];
const delays: number[] = [];
const cleared = new Set<number>();
vi.mock('../../../src/utils/systemTimers', () => ({
    getSystemTimers: vi.fn(() => ({
        // A cleared timer's callback does nothing when a test runs it.
        setTimeout: (callback: () => void, ms: number) => {
            delays.push(ms);
            const id = timeouts.length + 1;
            timeouts.push(() => { if (!cleared.has(id)) callback(); });
            return id;
        },
        clearTimeout: (id: number) => cleared.add(id),
    })),
}));
vi.mock('../../../src/services/pdfRecovery/pageResponses', async importOriginal => ({
    ...await importOriginal<typeof import('../../../src/services/pdfRecovery/pageResponses')>(),
    watchPageResponses: vi.fn(() => () => {}),
}));

vi.mock('../../../src/utils/prefs', () => ({ getPref: vi.fn(() => true) }));
vi.mock('../../../src/services/systemNotifications', () => ({ showSystemAlert: vi.fn(), closeSystemAlert: vi.fn() }));

import { getPref } from '../../../src/utils/prefs';
import { showSystemAlert, closeSystemAlert } from '../../../src/services/systemNotifications';
import { getSystemTimers } from '../../../src/utils/systemTimers';
import { watchPageResponses } from '../../../src/services/pdfRecovery/pageResponses';
import { LIBRARY_TEST_URL } from '../../../src/services/pdfRecovery/library/access';
import { LibraryPanel } from '../../../src/services/pdfRecovery/library/panel';
import type { LibraryAccessSnapshot, LibrarySession } from '../../../src/services/pdfRecovery/library/types';

/** A chrome window as `Services.ww.openWindow` gives it: blank at first, its own document once loaded. */
function fakeWindow() {
    const listeners: Record<string, Array<(event: any) => void>> = {};
    const nodes: Record<string, any> = {};
    const node = () => {
        const own: Record<string, Array<() => void>> = {};
        const attributes = new Map<string, string>();
        return {
            hasAttribute: (key: string) => attributes.has(key),
            hidden: false, textContent: '', style: {}, append: vi.fn(), replaceChildren: vi.fn(), parentElement: null,
            setAttribute: vi.fn((key: string, value: string) => attributes.set(key, value)),
            getAttribute: (key: string) => attributes.get(key) ?? null,
            removeAttribute: (key: string) => attributes.delete(key),
            addEventListener: (type: string, listener: () => void) => (own[type] ??= []).push(listener),
            dispatch: (type: string) => (own[type] ?? []).forEach((listener) => listener()),
        };
    };
    const win: any = {
        closed: false,
        screen: {},
        document: {
            title: '', hasFocus: () => false,
            documentElement: node(),
            getElementById: (id: string) => (nodes[id] ??= { ...node(), replaceWith: (other: any) => { nodes[id] = other; } }),
            createElementNS: () => node(),
            createXULElement: () => (win.browser = {
                setAttribute: vi.fn(), removeAttribute: vi.fn(), remove: vi.fn(),
                browsingContext: {},
                currentURI: null as any,
                securityUI: { state: 0 },
                webProgress: { addProgressListener: (listener: any) => { win.progress = listener; }, removeProgressListener: vi.fn() },
            }),
        },
        addEventListener: (type: string, listener: (event: any) => void) => (listeners[type] ??= []).push(listener),
        removeEventListener: (type: string, listener: (event: any) => void) => {
            listeners[type] = listeners[type].filter(l => l !== listener);
        },
        close: vi.fn(() => { win.closed = true; }),
        focus: vi.fn(),
        requestAnimationFrame: (fn: () => void) => fn(),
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
        vi.clearAllMocks();
        timeouts.length = 0;
        delays.length = 0;
        cleared.clear();
        win = fakeWindow();
        (globalThis as any).Services = { ww: { openWindow: vi.fn(() => win) }, io: { newURI: (url: string) => url }, scriptSecurityManager: { getSystemPrincipal: () => ({}) } };
        (globalThis as any).Zotero = { getMainWindow: () => null, Utilities: { Internal: { activate: vi.fn() } } };
    });

    afterEach(() => {
        vi.useRealTimers();
        (globalThis as any).Services = saved.Services;
        (globalThis as any).Zotero = saved.Zotero;
    });

    const snapshotFor = (session: LibrarySession = { total: 1, results: [], signedIn: false }, kind: 'saml' | 'ezproxy' = 'saml'): LibraryAccessSnapshot => ({
        connected: true, name: 'Example Library', kind, state: 'live', waiting: [], running: null, outcomes: {}, details: {},
        dailyLimitReached: false, connectOutcome: null, activity: null, session,
    });
    const panel = (session: LibrarySession = { total: 1, results: [], signedIn: false }, kind: 'saml' | 'ezproxy' = 'ezproxy') => new LibraryPanel({
        userContextId: 4_000_001,
        userAgent: () => 'UA',
        snapshot: () => snapshotFor(session, kind),
        resetSession: vi.fn(),
        // A proxied page shows as its publisher's.
        displayHost: (host: string) => (host === 'www-wiley-com.ezproxy.example.edu' ? 'www.wiley.com' : host),
    });

    it('replaces reviews and reports but protects an active search and recreates the isolated browser on retry', async () => {
        const host = panel();
        const dismiss = vi.fn();
        const opened = host.present(dismiss);
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        expect(await opened).toBe(win.document);
        const original = win.browser;
        const stop = vi.fn();
        await host.present(stop);
        expect(dismiss).toHaveBeenCalledOnce();
        const main = win.document.getElementById('pdf-selection');
        const notice = { textContent: '' };
        main.querySelector = () => notice;
        main.setAttribute('data-running', 'true');
        expect(await host.present(vi.fn())).toBeNull();
        expect(stop).not.toHaveBeenCalled();
        expect(notice.textContent).toContain('already running');
        const hold = host.hold({ timeoutMs: 45_000 });
        host.render();
        expect(win.document.getElementById('beaver-library-deadline').textContent).toContain('Times out in');
        host.clearPage();
        expect(hold.signal.aborted).toBe(true);
        expect(original.remove).toHaveBeenCalledOnce();
        main.removeAttribute('data-running');
        expect(await host.present(vi.fn())).toBe(win.document);
        expect(stop).toHaveBeenCalledOnce();
        expect(win.browser).not.toBe(original);
        expect(win.browser.setAttribute).toHaveBeenCalledWith('usercontextid', '4000001');
        expect(await host.hold({ timeoutMs: 10_000 }).browser()).toBe(win.browser);
    });

    it('fits the review to a shorter screen on a second display', async () => {
        win.screen = { availWidth: 1280, availHeight: 680, availLeft: -1280, availTop: 24 };
        vi.spyOn(Zotero, 'getMainWindow').mockReturnValue(win);
        const opened = panel().present(vi.fn());
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await opened;
        expect((Services.ww.openWindow as any).mock.calls[0][3]).toContain('width=760,height=632,left=-1020,top=24');
    });

    it('uses a normal window and never refocuses it for a persistent check', async () => {
        const host = panel();
        const opened = host.present(vi.fn());
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await opened;
        const hold = host.hold({ timeoutMs: 60_000 });
        const activate = Zotero.Utilities.Internal.activate;
        const features = (Services.ww.openWindow as any).mock.calls[0][3];
        expect(features).toContain('resizable,width=760,height=720');
        expect(features).not.toContain('alwaysontop');
        const snapshot = {
            ...snapshotFor(), name: 'Private Library',
            activity: { title: 'Private paper', step: 'check' as const, since: Date.now() - 9000, host: 'site.example' },
        };
        host.render(snapshot);
        host.render(snapshot);
        expect(activate).toHaveBeenCalledOnce();
        expect(showSystemAlert).toHaveBeenCalledOnce();
        const [name, title, body, click] = vi.mocked(showSystemAlert).mock.calls[0];
        expect(title + body).not.toContain('Private');
        expect(body).toContain('browser check');
        win.fire('focus', '');
        expect(closeSystemAlert).toHaveBeenCalledWith(name);
        host.render(snapshot);
        expect(showSystemAlert).toHaveBeenCalledOnce();
        host.render({ ...snapshot, activity: { ...snapshot.activity, step: 'consent' } });
        expect(showSystemAlert).toHaveBeenCalledTimes(2);
        expect(vi.mocked(showSystemAlert).mock.calls[1][2]).toContain('Review');
        click('alertclickcallback');
        expect(activate).toHaveBeenCalledOnce();
        hold.close();
    });

    it('notifies on a translated publisher check and stops when a file replaces it', async () => {
        vi.useFakeTimers();
        const host = panel();
        const opened = host.present(vi.fn());
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await opened;
        const stop = vi.fn();
        vi.mocked(watchPageResponses).mockReturnValueOnce(stop);
        const page = host.openPublisher();
        const [browser, respond] = vi.mocked(watchPageResponses).mock.calls[1];
        expect(browser).toBe(page.browser);
        const url = 'https://publisher.example/article';
        page.browser.currentURI = { spec: url };
        page.browser.contentTitle = 'Einen Moment bitte…';
        const response = { url, status: 403, file: false, challenged: true, cookies: { sent: [], set: [] } };
        respond(response, {}, false);
        vi.advanceTimersByTime(8000);
        host.render();
        expect(showSystemAlert).toHaveBeenCalledOnce();
        page.browser.contentTitle = 'Just a moment';
        respond({ ...response, challenged: false, file: true, status: 200 }, {}, false);
        host.render();
        expect(closeSystemAlert).toHaveBeenCalledOnce();
        page.close();
        expect(stop).toHaveBeenCalledOnce();
    });

    it('restores the same minimized results window once and ignores callbacks after replacement', async () => {
        const host = panel();
        const opened = host.present(vi.fn());
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await opened;
        host.clearPage();
        win.restore = vi.fn();
        win.STATE_MINIMIZED = win.windowState = 2;
        host.completed(2, 3, true);
        const [, title, body, click] = vi.mocked(showSystemAlert).mock.calls[0];
        expect(title).toBe('PDF search finished');
        expect(body).toContain('2 of 3');
        expect(body).toContain('try again');
        click('alertclickcallback');
        click('alertclickcallback');
        expect(win.restore).toHaveBeenCalledOnce();
        expect(Services.ww.openWindow).toHaveBeenCalledOnce();
        host.completed(1, 1, false);
        const stale = vi.mocked(showSystemAlert).mock.calls[1][3];
        await host.present(vi.fn());
        vi.mocked(win.restore).mockClear();
        stale('alertclickcallback');
        expect(win.restore).not.toHaveBeenCalled();
    });

    it('respects focus, disabled notifications and disabled completion alerts', async () => {
        const host = panel();
        const opened = host.present(vi.fn());
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await opened;
        win.document.hasFocus = () => true;
        host.completed(1, 1, false);
        win.document.hasFocus = () => false;
        win.getAttention = vi.fn();
        const hold = host.hold({ timeoutMs: 60_000 });
        const snapshot = { ...snapshotFor(), activity: {
            title: 'Paper', step: 'sign_in' as const, since: Date.now() - 9000, host: 'site.example',
        } };
        vi.mocked(getPref).mockReturnValueOnce(false);
        host.render(snapshot);
        host.render(snapshot);
        expect(win.getAttention).toHaveBeenCalledOnce();
        hold.close();
        vi.mocked(getPref).mockReturnValueOnce(false);
        host.completed(1, 1, false);
        vi.mocked(getPref).mockReturnValueOnce(true).mockReturnValueOnce(false);
        host.completed(1, 1, false);
        expect(showSystemAlert).not.toHaveBeenCalled();
        expect(win.getAttention).toHaveBeenCalledOnce();
    });

    it('sets the window up once its own document loads, not ending the hold when the blank one unloads', async () => {
        const hold = panel().hold({ timeoutMs: 60_000 });
        win.fire('unload', 'about:blank');
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        expect(hold.signal.aborted).toBe(false);
        expect(await hold.browser()).not.toBeNull();
    });

    it.each(['saml', 'ezproxy'] as const)('allows only a SAML destination from cache during %s sign-in', (kind) => {
        const hold = panel(undefined, kind).hold({ timeoutMs: 60_000 });
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        const [, respond, options] = vi.mocked(watchPageResponses).mock.calls[0];
        expect(options?.cached).toBe(true);
        const page = { status: 200, file: false, challenged: false, cookies: { sent: [], set: [] } };
        respond({ ...page, url: 'https://idp.example.edu/login' }, {}, true);
        expect(hold.lastResponse()).toBeNull();
        respond({ ...page, url: LIBRARY_TEST_URL }, {}, true);
        expect(hold.lastResponse()?.url).toBe(kind === 'saml' ? LIBRARY_TEST_URL : undefined);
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

    it('does not give up while a consent page waits for the user, and shows no countdown there', async () => {
        const library = panel();
        const hold = library.hold({ timeoutMs: 60_000 });
        win.fire('unload', 'about:blank');
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await hold.browser();
        const base = {
            connected: true, name: 'Example Library', service: 'openathens' as const, state: 'live' as const, waiting: [], running: null,
            outcomes: {}, details: {}, dailyLimitReached: false, connectOutcome: null, session: { total: 1, results: [], signedIn: false },
        };
        const consent = { ...base, activity: { title: 'A paper', step: 'consent' as const, since: Date.now(), host: 'www.pnas.org' } };
        library.render(consent);
        const timer = win.document.getElementById('beaver-library-timer');
        expect(timer.textContent).toBe('');
        // The hold's deadlines (60 s): each render on the consent page renews it, so every earlier one runs out harmlessly.
        const deadlines = () => delays.flatMap((ms, index) => (ms === 60_000 ? [index] : []));
        library.render(consent);
        const renewed = deadlines();
        expect(renewed.length).toBeGreaterThan(2);
        renewed.slice(0, -1).forEach((index) => timeouts[index]());
        expect(hold.endedBy()).toBeNull();

        // Past the consent page, its deadline is no longer renewed and runs out.
        library.render({ ...base, activity: { title: 'A paper', step: 'pdf', since: Date.now(), host: 'www.pnas.org' } });
        timeouts[deadlines().at(-1)!]();
        expect(hold.endedBy()).toBe('timeout');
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

    it('protects a live hold but lets a new selection replace a completed countdown', async () => {
        const library = panel({ total: 1, results: [{ title: 'Paper', outcome: 'added' }], signedIn: true });
        const hold = library.hold({ timeoutMs: 60_000 });
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await hold.browser();
        expect(library.blocksSearch('queue')).toBe(true);
        expect(Zotero.Utilities.Internal.activate).toHaveBeenCalledOnce();
        expect(library.blocksSearch('command')).toBe(true);
        expect(Zotero.Utilities.Internal.activate).toHaveBeenCalledTimes(2);
        expect(win.close).not.toHaveBeenCalled();
        hold.close();
        expect(library.blocksSearch('queue')).toBe(false);
        expect(win.close).toHaveBeenCalledOnce();
    });

    it('counts from sign-in and closes after five seconds regardless of hover', async () => {
        vi.useFakeTimers();
        vi.mocked(getSystemTimers).mockReturnValueOnce({ setTimeout, clearTimeout });
        const hold = panel({ total: 0, results: [], signedIn: true }).hold({ timeoutMs: 60_000 });
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await hold.browser();
        // Sign-in finishes between the window's regular updates.
        vi.advanceTimersByTime(200);
        const banner = win.document.getElementById('beaver-library-banner');
        banner.dispatch('mouseenter');
        hold.close();
        const detail = win.document.getElementById('beaver-library-detail');
        expect(detail.textContent).toBe('This window will close in 5 seconds.');
        expect(detail.getAttribute('aria-live')).toBe('off');
        expect(win.document.getElementById('beaver-library-timer').textContent).toBe('');
        vi.advanceTimersByTime(1_000);
        expect(detail.textContent).toBe('This window will close in 4 seconds.');
        banner.dispatch('mouseleave');
        vi.advanceTimersByTime(3_000);
        banner.dispatch('mouseenter');
        expect(detail.textContent).toBe('This window will close in 1 second.');
        vi.advanceTimersByTime(999);
        expect(win.closed).toBe(false);
        vi.advanceTimersByTime(1);
        expect(win.close).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('stops counting down for a queued paper and restarts if it is withdrawn', async () => {
        vi.useFakeTimers();
        vi.mocked(getSystemTimers).mockReturnValueOnce({ setTimeout, clearTimeout });
        const library = panel({ total: 0, results: [], signedIn: true });
        const hold = library.hold({ timeoutMs: 60_000 });
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await hold.browser();
        hold.close();
        const queued: LibraryAccessSnapshot = {
            connected: true, name: 'Example Library', kind: 'ezproxy', state: 'live', waiting: [], running: null,
            outcomes: {}, details: {}, dailyLimitReached: false, connectOutcome: null, activity: null,
            session: { total: 1, results: [], signedIn: true },
        };
        library.render(queued);
        expect(win.document.getElementById('beaver-library-status').textContent).toBe('Waiting for the next paper…');
        expect(win.document.getElementById('beaver-library-detail').getAttribute('aria-live')).toBeNull();
        expect(win.document.getElementById('beaver-library-timer').textContent).toBe('');
        vi.advanceTimersByTime(6_000);
        expect(win.closed).toBe(false);
        library.render({ ...queued, session: { ...queued.session, total: 0 } });
        vi.advanceTimersByTime(1_000);
        expect(win.document.getElementById('beaver-library-detail').textContent).toBe('This window will close in 5 seconds.');
        vi.advanceTimersByTime(5_000);
        expect(win.close).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(0);
    });

    it('stays longer when a paper got no PDF, and not at all while the pointer is on the banner', async () => {
        const hold = panel({
            total: 2, signedIn: true, results: [{ title: 'A', outcome: 'added' }, { title: 'B', outcome: 'no_pdf' }],
        }).hold({ timeoutMs: 60_000 });
        win.fire('unload', 'about:blank');
        win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
        await hold.browser();
        hold.close();
        expect(delays.at(-1)).toBe(15_000);
        const timer = win.document.getElementById('beaver-library-timer');
        expect(timer.textContent).toBe('This window closes in 15 s.');

        win.document.getElementById('beaver-library-banner').dispatch('mouseenter');
        expect(timer.textContent).toBe('This window stays open while the pointer is on it.');
        // The countdown it had doesn't close the window under the pointer.
        timeouts.forEach((run) => run());
        expect(win.close).not.toHaveBeenCalled();

        win.document.getElementById('beaver-library-banner').dispatch('mouseleave');
        expect(timer.textContent).toBe('This window closes in 15 s.');
        timeouts.at(-1)!();
        expect(win.close).toHaveBeenCalled();
    });

    it("follows the page's address as it changes, with a lock only when Gecko reports the page secure", async () => {
        const saved = (globalThis as any).Ci;
        (globalThis as any).ChromeUtils = { generateQI: () => () => {} };
        (globalThis as any).Ci = {
            nsIWebProgress: { NOTIFY_LOCATION: 0x80, NOTIFY_SECURITY: 0x40 },
            nsIWebProgressListener: { STATE_IS_SECURE: 0x2, STATE_IS_BROKEN: 0x1 },
        };
        try {
            const hold = panel().hold({ timeoutMs: 60_000 });
            win.fire('unload', 'about:blank');
            win.fire('load', 'chrome://beaver/content/libraryWindow.xhtml');
            await hold.browser();
            const host = win.document.getElementById('beaver-library-host');
            const strip = win.document.getElementById('beaver-library-address');

            // An https page Gecko reports as broken (mixed content): its host, no lock.
            win.browser.currentURI = { scheme: 'https', host: 'login.example.edu' };
            win.browser.securityUI.state = 0x2 | 0x1;
            win.progress.onLocationChange({ isTopLevel: true });
            expect(host.textContent).toBe('login.example.edu');
            expect(strip.setAttribute).toHaveBeenLastCalledWith('data-secure', 'false');

            // Its security settles: the lock shows at once, with no render tick.
            win.browser.securityUI.state = 0x2;
            win.progress.onSecurityChange({ isTopLevel: true });
            expect(strip.setAttribute).toHaveBeenLastCalledWith('data-secure', 'true');

            // A frame's navigation leaves the strip alone.
            win.browser.currentURI = { scheme: 'https', host: 'frame.example.com' };
            win.progress.onLocationChange({ isTopLevel: false });
            expect(host.textContent).toBe('login.example.edu');

            // A page the library's proxy serves shows its publisher's host, never the proxy's.
            win.browser.currentURI = { scheme: 'https', host: 'www-wiley-com.ezproxy.example.edu' };
            win.progress.onLocationChange({ isTopLevel: true });
            expect(host.textContent).toBe('www.wiley.com');
        } finally {
            (globalThis as any).Ci = saved;
            delete (globalThis as any).ChromeUtils;
        }
    });
});
