/**
 * The library's window: Beaver's own window
 * (`chrome://beaver/content/libraryWindow.xhtml`) for what the user asked of
 * the library (a sign-in, the PDFs a card offers), its pages in the library's
 * cookie container. Publishers' checks clear in a window the system draws,
 * which a hidden browser isn't, so the window stays on top while it works.
 *
 * It opens in the middle of the screen at one size and never moves or
 * resizes itself; it comes forward when the user has something to do. Its
 * banner (`libraryPanelView`) says what it is doing, how far it has got, and
 * when it will close; a strip over the page shows the page's address, so the
 * user sees where they sign in.
 *
 * One caller holds the window at a time (`hold`), in the library's queue
 * turn; a recovery job keeps the hold a sign-in gave it. The window closes a
 * few seconds after the hold ends, once the library has nothing left to try
 * there (longer when a paper got no PDF). Hovering over the banner keeps
 * paper results open to read. The user closing the window ends the hold.
 *
 * Plugin realm only. Never logs a URL.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { getSystemTimers } from '../../../utils/systemTimers';
import type { PageWindow } from '../checkWindow';
import { watchPageResponses, type PageResponse } from '../pageResponses';
import { windowSiteBrowser } from '../siteBrowserSource';
import { isLibraryTestArticle } from './access';
import { countdown, libraryPanelView, isStandaloneSignIn, type LibraryPanelView } from './panelView';
import type { LibraryAccessSnapshot } from './types';

const WINDOW_URL = 'chrome://beaver/content/libraryWindow.xhtml';
const SIZE = { width: 760, height: 640 };
/** How long the window stays, saying how it went, once the library has nothing left to try there. */
const CLOSE_AFTER_MS = 5_000;
/** As long, when a paper got no PDF: the bar's tooltips say why. */
const CLOSE_AFTER_FAILED_MS = 15_000;
const TICK_MS = 1_000;

/** The library's window as its holder sees it: the page it shows, and how the hold ended. */
export interface LibraryWindowHandle extends PageWindow {
    /** The page the window shows now ('' between loads). */
    location(): string;
    /** The page's title now. */
    title(): string;
    /** The latest top-level response the window got. */
    lastResponse(): PageResponse | null;
    /** How long the window has shown the same page, with no new top-level response. */
    quietFor(): number;
    /** The page's HTML now; '' when it can't be read. */
    html(): Promise<string>;
    /** Why the hold ended: the user closed the window, its time ran out, or Beaver let go. Null while held. */
    endedBy(): 'user' | 'timeout' | 'beaver' | null;
}

export interface LibraryPanelDeps {
    userContextId: number;
    userAgent(): string;
    /** The library's state, when the window opens before it has been told any. */
    snapshot(): LibraryAccessSnapshot;
    /** The window closed: its next session counts from zero. */
    resetSession(): void;
    /** The host to show for a page's host: a proxied host as its publisher's. */
    displayHost(host: string): string;
}

export interface LibraryHoldOptions {
    /** A page to show once the window is ready. */
    url?: string;
    /** How long the hold lasts without `keepOpen`. */
    timeoutMs: number;
    /** Told every top-level response of the window's pages while the hold lasts. */
    onResponse?: (response: PageResponse) => void;
}

interface Hold {
    options: LibraryHoldOptions;
    endedBy: 'user' | 'timeout' | 'beaver' | null;
    /** When the hold gives up waiting (ms). */
    givesUpAt: number;
    /** Give the hold its full time again. */
    keepOpen(): void;
    end(by: 'user' | 'timeout' | 'beaver'): void;
}

export class LibraryPanel {
    private win: any = null;
    private element: any = null;
    private ready: Promise<any> | null = null;
    /** Settles `ready` with null when the window goes before it is set up. */
    private abandonReady: (() => void) | null = null;
    private current: Hold | null = null;
    private snapshot: LibraryAccessSnapshot | null = null;
    private stopWatching: (() => void) | null = null;
    /** Stops following the page's address: its navigations and security changes. */
    private stopFollowingAddress: (() => void) | null = null;
    private lastResponse: PageResponse | null = null;
    private changedAt = Date.now();
    private mode: LibraryPanelView['mode'] | null = null;
    private closingByBeaver = false;
    private tick: any = null;
    private closeTimer: any = null;
    /** When the window closes (ms), once it has nothing left to do. */
    private closingAt: number | null = null;
    /** Track hover even during sign-in, in case papers follow in this window. */
    private pointerOnBanner = false;
    private timerModule: ReturnType<typeof getSystemTimers> | null = null;

    private onDismiss?: () => void;
    private showingPublisher = false;
    private pinned = true;
    private moving?: Promise<void>;

    constructor(private readonly deps: LibraryPanelDeps) {}

    /** A selection owns the window through review and results, across browser holds. */
    async present(onDismiss: () => void): Promise<Document | null> {
        if (this.moving) await this.moving;
        if (this.onDismiss) {
            const root = this.win?.document.getElementById('pdf-selection');
            if (root?.hasAttribute('data-running')) {
                const notice = root.querySelector('.busy-notice');
                if (notice) notice.textContent = 'A PDF search is already running. Finish or stop it before starting another.';
                this.activate();
                return null;
            }
            // A fresh command replaces a review or report, including its listeners.
            this.onDismiss();
            this.win?.restore?.();
            this.activate();
        }
        this.snapshot = null;
        this.showingPublisher = false;
        this.onDismiss = onDismiss;
        if (this.win && !this.win.closed && !this.ready) {
            try {
                this.ready = Promise.resolve(this.createBrowser(this.win.document));
            } catch {
                this.close();
                return null;
            }
        }
        if (!await this.open()) {
            if (this.onDismiss !== onDismiss) return null;
            this.close();
            return null;
        }
        return this.onDismiss === onDismiss ? this.win?.document ?? null : null;
    }

    focusIfOpen(explain = false): boolean {
        if (!this.win || this.win.closed) return false;
        // An explicit new search can dismiss a finished countdown, never an active
        // hold or the selection's persistent review and results.
        if (!this.onDismiss && !this.current && this.idle() && (this.closeTimer || this.closePaused())) {
            this.close();
            return false;
        }
        if (explain) {
            const notice = this.win.document.getElementById('beaver-library-busy');
            if (notice) notice.textContent = 'Finish this step before starting another PDF search.';
        }
        this.activate();
        return true;
    }

    /** A publisher check uses Zotero's normal cookies, never the sign-in container. */
    async publisher<T>(run: (browser: any) => Promise<T>): Promise<T> {
        const page = this.openPublisher();
        try {
            return await run(page.browser);
        } finally {
            page.close();
        }
    }

    openPublisher() {
        const doc = this.win.document;
        const library = this.element;
        library.setAttribute('hidden', 'true');
        const browser = doc.createXULElement('browser');
        for (const [key, value] of [['type', 'content'], ['remote', 'true'], ['maychangeremoteness', 'true'],
            ['flex', '1'], ['disableglobalhistory', 'true']]) browser.setAttribute(key, value);
        doc.getElementById('beaver-library-page').append(browser);
        const stop = this.stopFollowingAddress;
        this.element = browser;
        this.showingPublisher = true;
        const close = () => {
            browser.remove();
            if (this.win?.document === doc) {
                this.stopFollowingAddress?.();
                this.stopFollowingAddress = stop;
                this.showingPublisher = false;
                this.element = library;
                library.removeAttribute('hidden');
                this.render();
            } else stop?.();
        };
        try {
            browser.browsingContext.customUserAgent = this.deps.userAgent();
            this.followAddress(browser);
            this.renderAddress();
            doc.documentElement.setAttribute('data-mode', 'working');
            doc.documentElement.setAttribute('data-sign-in', 'false');
            doc.getElementById('beaver-library-deadline').textContent = '';
            doc.getElementById('beaver-library-status').textContent = 'Complete the publisher check if asked.';
            doc.getElementById('beaver-library-detail').textContent = '';
            this.activate();
            return { browser, win: this.win as Window, close };
        } catch (error) {
            close();
            throw error;
        }
    }

    /** Stop the untrusted page before showing the receipt. */
    clearPage(): void {
        this.current?.end('beaver');
        this.timers.clearTimeout(this.tick);
        this.stopWatching?.();
        this.stopWatching = null;
        this.stopFollowingAddress?.();
        this.stopFollowingAddress = null;
        this.element?.remove();
        this.element = null;
        this.ready = null;
    }

    /** Loaded on first use: the window's timers outlive any one Zotero window. */
    private get timers(): ReturnType<typeof getSystemTimers> {
        this.timerModule ??= getSystemTimers();
        return this.timerModule;
    }

    /** Hold the window, opening it if needed. A new hold ends the previous one. */
    hold(options: LibraryHoldOptions): LibraryWindowHandle {
        // The previous hold ends after this one takes the window, so the window stays open between them.
        const previous = this.current;
        const gone = new AbortController();
        let deadline: any = null;
        // Defined before the hold, which a render during `previous.end` may already ask to keep open.
        const keepOpen = () => {
            if (hold.endedBy) return;
            this.timers.clearTimeout(deadline);
            hold.givesUpAt = Date.now() + options.timeoutMs;
            deadline = this.timers.setTimeout(() => hold.end('timeout'), options.timeoutMs);
        };
        const hold: Hold = {
            options,
            endedBy: null,
            givesUpAt: 0,
            keepOpen,
            end: (by) => {
                if (hold.endedBy) return;
                hold.endedBy = by;
                this.timers.clearTimeout(deadline);
                if (this.current === hold) this.current = null;
                gone.abort();
                // The window gave up waiting: its work didn't finish, so it says no "done" either.
                if (by === 'timeout' && !this.current && !this.onDismiss) {
                    this.close();
                    return;
                }
                this.render();
                this.scheduleClose();
            },
        };
        this.current = hold;
        previous?.end('beaver');
        // The page and its quiet time are this hold's from now on.
        this.lastResponse = null;
        this.changedAt = Date.now();
        this.cancelClose();
        keepOpen();
        const ready = this.open();
        if (this.onDismiss) this.startTicking();
        if (options.url) {
            void ready.then((element) => {
                if (!element || hold.endedBy) return;
                try {
                    element.loadURI(Services.io.newURI(options.url!), { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal() });
                } catch (error) {
                    logger(`libraryPanel: could not load the library page: ${error instanceof Error ? error.name : 'error'}`, 1);
                    hold.end('beaver');
                }
            });
        }
        const ended = new Promise<null>((resolve) => gone.signal.addEventListener('abort', () => resolve(null), { once: true }));
        // Null once the hold ends, even if the window never finished opening.
        const browser = async () => (hold.endedBy ? null : (await Promise.race([ready, ended])) ?? null);
        return {
            signal: gone.signal,
            location: () => this.read().location,
            title: () => this.read().title,
            lastResponse: () => this.lastResponse,
            quietFor: () => Date.now() - this.changedAt,
            endedBy: () => hold.endedBy,
            html: async () => {
                const element = await browser();
                return element ? windowSiteBrowser(element).html() : '';
            },
            browser,
            keepOpen,
            focus: () => this.activate(),
            close: () => hold.end('beaver'),
        };
    }

    /** Show the library's state `snapshot` in the banner (the latest one without it); bring the window forward when it needs the user. */
    render(snapshot?: LibraryAccessSnapshot): void {
        if (snapshot) this.snapshot = snapshot;
        if (this.showingPublisher) return;
        if (!this.win || this.win.closed) return;
        // A new paper can be announced before it takes the window.
        if (this.closingAt !== null && !this.idle()) this.cancelClose();
        const now = Date.now();
        // A publisher's consent page waits for the user to read it and confirm:
        // the hold doesn't give up meanwhile, and the banner shows no countdown.
        const confirming = this.state().activity?.step === 'consent';
        if (confirming) this.current?.keepOpen();
        let view: LibraryPanelView;
        try {
            view = libraryPanelView(this.state(), now, {
                closingIn: this.closingAt !== null ? this.closingAt - now : this.closePaused() ? 'paused' : null,
                givesUpIn: this.current && !confirming ? this.current.givesUpAt - now : null,
            });
        } catch (error) {
            logger(`libraryPanel: could not show the state: ${error}`, 2);
            return;
        }
        const doc = this.win.document;
        // Slots keep their place when empty: only their text changes.
        const text = (id: string, value: string | null) => {
            const node = doc.getElementById(id);
            if (!node || node.textContent === (value ?? '')) return;
            node.textContent = value ?? '';
            // One-line slots cut long text off: the whole of it shows on hover.
            node.setAttribute('title', value ?? '');
        };
        if (!this.current && this.idle()) text('beaver-library-busy', null);
        text('beaver-library-headline', view.headline);
        text('beaver-library-count', view.count);
        text('beaver-library-tally', view.tally);
        text('beaver-library-subject', view.subject?.text ?? null);
        doc.getElementById('beaver-library-subject')?.parentElement?.setAttribute('data-paper', String(view.subject?.paper ?? false));
        // Announce the successful sign-in without repeating the status every second.
        const detail = doc.getElementById('beaver-library-detail');
        if (view.mode === 'done' && isStandaloneSignIn(this.state().session)) {
            if (detail && detail.getAttribute('role') !== 'timer') {
                detail.setAttribute('role', 'timer');
                detail.setAttribute('aria-live', 'off');
            }
        } else if (detail?.getAttribute('role') === 'timer') {
            detail.removeAttribute('role');
            detail.removeAttribute('aria-live');
        }
        const signingIn = !!this.onDismiss && this.state().activity?.step === 'sign_in';
        doc.documentElement.setAttribute('data-sign-in', String(signingIn));
        text('pdf-sign-in', signingIn ? view.status : null);
        text('beaver-library-status', signingIn ? null : view.status);
        const left = this.current && !confirming ? this.current.givesUpAt - now : null;
        text('beaver-library-deadline', this.onDismiss && left !== null && left > 0 && left <= 60_000
            ? `Times out in ${countdown(left)} if no new page loads.` : null);
        text('beaver-library-detail', view.detail);
        if (!this.onDismiss) text('beaver-library-footer-text', view.footer);
        text('beaver-library-timer', this.onDismiss ? null : view.timer);
        this.renderAddress();
        const bar = doc.getElementById('beaver-library-bar');
        // Rebuilt only when a segment changes, so the current one's pulse runs on.
        const key = JSON.stringify(view.segments);
        if (bar && bar.getAttribute('data-key') !== key) {
            bar.setAttribute('data-key', key);
            const segments = view.segments.map((segment) => {
                const node = doc.createElementNS('http://www.w3.org/1999/xhtml', 'div');
                node.className = 'bl-segment';
                node.setAttribute('data-state', segment.state);
                node.setAttribute('title', segment.label);
                return node;
            });
            bar.replaceChildren(...segments);
        }
        doc.documentElement.setAttribute('data-mode', view.mode);
        if (!this.onDismiss) doc.title = view.mode !== 'working' && view.status ? `Beaver: ${view.status}` : `Beaver: ${view.headline}`;
        if (view.mode !== this.mode) {
            if (view.mode === 'attention') this.activate();
            this.mode = view.mode;
        }
    }

    /**
     * The page's address in the strip over it: its host (a proxied page's
     * publisher's, not the proxy's), and a lock only when Gecko reports the
     * page secure (not for a broken connection or mixed content). Shown in the
     * window only; never logged.
     */
    private renderAddress(): void {
        const doc = this.win?.document;
        const strip = doc?.getElementById('beaver-library-address');
        const node = doc?.getElementById('beaver-library-host');
        if (!strip || !node) return;
        let host = '';
        let secure = false;
        try {
            const uri = this.element?.currentURI;
            if (uri && (uri.scheme === 'https' || uri.scheme === 'http')) {
                host = String(uri.host ?? '');
                if (host) host = this.onDismiss ? uri.scheme + '://' + uri.hostPort : this.deps.displayHost(host.toLowerCase());
                const state = Number(this.element?.securityUI?.state ?? 0);
                const flags = Ci.nsIWebProgressListener;
                secure = (state & (flags.STATE_IS_SECURE ?? 0x2)) !== 0 && (state & (flags.STATE_IS_BROKEN ?? 0x1)) === 0;
            }
        } catch { /* no page yet */ }
        if (node.textContent !== host) {
            node.textContent = host;
            node.setAttribute('title', host);
        }
        strip.setAttribute('data-secure', String(secure));
    }

    /**
     * Update the address strip as soon as the top-level page changes or its
     * security does, so it never shows the previous page under a new form.
     */
    private followAddress(element: any): void {
        try {
            const listener = {
                onLocationChange: (webProgress: any) => { if (webProgress?.isTopLevel) this.renderAddress(); },
                onSecurityChange: (webProgress: any) => { if (webProgress?.isTopLevel !== false) this.renderAddress(); },
                QueryInterface: ChromeUtils.generateQI(['nsIWebProgressListener', 'nsISupportsWeakReference']),
            };
            element.webProgress.addProgressListener(listener, (Ci.nsIWebProgress.NOTIFY_LOCATION ?? 0x80) | (Ci.nsIWebProgress.NOTIFY_SECURITY ?? 0x40));
            // The listener is held weakly: this closure keeps it alive until the window goes.
            this.stopFollowingAddress = () => {
                try {
                    element.webProgress?.removeProgressListener(listener);
                } catch { /* the browser is gone */ }
            };
        } catch (error) {
            logger(`libraryPanel: could not follow the page's address: ${error instanceof Error ? error.name : 'error'}`, 2);
        }
    }

    /** Close the window, ending the hold. */
    close(): void {
        this.cancelClose();
        if (!this.win) return;
        this.closingByBeaver = true;
        try {
            if (!this.win.closed) this.win.close();
        } catch { /* already gone */ }
        this.gone('beaver');
    }

    private state(): LibraryAccessSnapshot {
        this.snapshot ??= this.deps.snapshot();
        return this.snapshot;
    }

    /** Close the window soon, saying so, if nothing holds it and the library has nothing left to do in it. */
    private scheduleClose(): void {
        this.cancelClose();
        if (!this.win || this.current || this.onDismiss) return;
        // A window that never finished opening has nothing to show: it goes with its hold.
        if (!this.element) {
            this.close();
            return;
        }
        if (!this.idle()) return;
        if (this.closePaused()) {
            this.render();
            return;
        }
        const after = this.state().session.results.some((result) => result.outcome !== 'added') ? CLOSE_AFTER_FAILED_MS : CLOSE_AFTER_MS;
        this.closingAt = Date.now() + after;
        // Count whole seconds from sign-in, not from when the window opened.
        if (isStandaloneSignIn(this.state().session)) this.startTicking();
        this.closeTimer = this.timers.setTimeout(() => {
            this.closeTimer = null;
            if (this.current || !this.idle()) {
                this.cancelClose();
                return;
            }
            this.close();
        }, after);
        this.render();
    }

    /** A standalone sign-in closes on time even if the pointer is over the banner. */
    private closePaused(): boolean {
        return this.pointerOnBanner && !this.current && !!this.element && this.idle() && !isStandaloneSignIn(this.state().session);
    }

    /** Only reset the countdown when entering or leaving a pause. */
    private pointerMoved(onBanner: boolean): void {
        const wasPaused = this.closePaused();
        this.pointerOnBanner = onBanner;
        if (this.closePaused() !== wasPaused) this.scheduleClose();
    }

    private idle(): boolean {
        const { activity, session } = this.state();
        return !activity && session.total <= session.results.length;
    }

    private cancelClose(): void {
        if (this.closeTimer) this.timers.clearTimeout(this.closeTimer);
        this.closeTimer = null;
        this.closingAt = null;
    }

    private read(): { location: string; title: string } {
        try {
            return { location: String(this.element?.currentURI?.spec ?? ''), title: String(this.element?.contentTitle ?? '') };
        } catch {
            return { location: '', title: '' };
        }
    }

    /** Each retry gets a new browser in the same isolated container. */
    private createBrowser(doc: any) {
        const element = doc.createXULElement('browser');
        for (const [name, value] of [
            ['type', 'content'], ['remote', 'true'], ['maychangeremoteness', 'true'],
            ['usercontextid', String(this.deps.userContextId)], ['flex', '1'], ['disableglobalhistory', 'true'],
        ]) element.setAttribute(name, value);
        doc.getElementById('beaver-library-page').append(element);
        element.browsingContext.customUserAgent = this.deps.userAgent();
        this.element = element;
        this.followAddress(element);
        // The page's responses, by container: the browser may change process as pages load.
        this.stopWatching = watchPageResponses({ userContextId: this.deps.userContextId }, (response, _channel, cached) => {
            // Only the destination may come from cache. The sign-in itself must be observed on the network.
            if (cached && (this.state().kind !== 'saml' || !isLibraryTestArticle(response.url))) return;
            this.lastResponse = response;
            this.changedAt = Date.now();
            this.current?.options.onResponse?.(response);
        }, { cached: true });
        return element;
    }

    private watchWindow(win: any) {
        // The window's own document unloading is its closing; the blank document it opens with unloads first.
        win.addEventListener('unload', (event: any) => {
            if (String(event?.target?.location?.href ?? event?.target?.URL ?? '').startsWith('about:blank')) return;
            if (this.win !== win) return;
            this.gone(this.closingByBeaver ? 'beaver' : 'user');
        });
    }

    /** Gecko fixes the native floating level at window creation. Move only the
     * trusted checklist/report, never an active browser or sign-in session. */
    async setPinned(pinned: boolean, signal?: AbortSignal): Promise<boolean> {
        if (this.moving) await this.moving;
        if (signal?.aborted) return false;
        const old = this.win;
        if (!old || old.closed || !this.onDismiss || this.current || this.showingPublisher) return false;
        const root = old.document.getElementById('pdf-selection');
        if (this.pinned !== pinned) {
            this.moving = this.moveSelection(old, root, pinned, signal)
                .catch(() => {
                    if (!old.closed) logger('libraryPanel: could not change the PDF window level', 2);
                })
                .finally(() => { this.moving = undefined; });
            await this.moving;
        }
        if (!this.win || this.win.closed || this.pinned !== pinned || (pinned && !this.ready)) return false;
        if (!pinned && this.win === old && !root.hasAttribute('data-running')) this.activate(Zotero.getMainWindow());
        return true;
    }

    private async moveSelection(old: any, root: HTMLElement, pinned: boolean, signal?: AbortSignal) {
        if (!pinned && root.hasAttribute('data-running')) return;
        const level = pinned ? ',alwaysontop' : '';
        const features = `chrome,dialog=no,resizable${level},width=${old.innerWidth},height=${old.innerHeight},left=${old.screenX},top=${old.screenY}`;
        const next = (Services.ww as any).openWindow(null, WINDOW_URL, '_blank', features, null);
        try {
            const loaded = await new Promise<boolean>(resolve => {
                // A window closed during about:blank may never send load or unload.
                const cancel = () => finish(false);
                const ready = () => finish(true);
                const closed = (event: any) => {
                    if ((event.target?.location?.href ?? event.target?.URL) !== 'about:blank' || next.closed) cancel();
                };
                const timeout = this.timers.setTimeout(cancel, 20_000);
                const finish = (success: boolean) => {
                    this.timers.clearTimeout(timeout);
                    old.removeEventListener('unload', closed);
                    next.removeEventListener('unload', closed);
                    next.removeEventListener('load', ready);
                    signal?.removeEventListener('abort', cancel);
                    resolve(success);
                };
                old.addEventListener('unload', closed, { once: true });
                next.addEventListener('unload', closed);
                next.addEventListener('load', ready);
                signal?.addEventListener('abort', cancel);
                if (signal?.aborted) cancel();
            });
            if (!loaded || signal?.aborted || this.win !== old || old.closed || next.closed) return;
            if (!pinned && root.hasAttribute('data-running')) return;
            const doc = next.document;
            const section = root.querySelector('section')!;
            const scroll = section.scrollTop;
            doc.documentElement.setAttribute('data-selection', 'panel');
            doc.title = old.document.title;
            this.clearPage();
            if (pinned) this.ready = Promise.resolve(this.createBrowser(doc));
            doc.getElementById('pdf-selection').replaceWith(root);
            section.scrollTop = scroll;
            this.win = next;
            this.pinned = pinned;
            this.watchWindow(next);
            old.close();
            if (pinned) {
                this.activate();
            } else {
                // On macOS the new window can take focus after its load event.
                const owner = this.onDismiss;
                next.requestAnimationFrame(() => next.requestAnimationFrame(() => {
                    if (this.win === next && this.onDismiss === owner && !root.hasAttribute('data-running')) this.activate(Zotero.getMainWindow());
                }));
            }
        } finally {
            if (this.win !== next && !next.closed) next.close();
        }
    }

    /** Open the window, or return the open one's browser. Settles with null if the window goes first. */
    private open(): Promise<any> {
        if (this.ready && this.win && !this.win.closed) return this.ready;
        this.closingByBeaver = false;
        this.mode = null;
        let win: any;
        try {
            // In the middle of the screen Zotero is on; the user may move it, and it stays where they put it.
            const screen = Zotero.getMainWindow?.()?.screen;
            const width = Math.min(SIZE.width, screen?.availWidth ?? SIZE.width);
            const height = Math.min(SIZE.height, screen?.availHeight ?? SIZE.height);
            const at = screen
                ? `,left=${(screen.availLeft ?? 0) + Math.round((screen.availWidth - width) / 2)},top=${(screen.availTop ?? 0) + Math.round((screen.availHeight - height) / 2)}`
                : ',centerscreen';
            win = (Services.ww as any).openWindow(null, WINDOW_URL, '_blank', `chrome,dialog=no,alwaysontop,resizable,width=${width},height=${height}${at}`, null);
        } catch (error) {
            logger(`libraryPanel: could not open the window: ${error}`, 1);
            return Promise.resolve(null);
        }
        this.win = win;
        this.watchWindow(win);
        this.ready = new Promise<any>((resolve) => {
            this.abandonReady = () => resolve(null);
            win.addEventListener('load', () => {
                if (this.win !== win) return;
                try {
                    const doc = win.document;
                    if (this.onDismiss) doc.documentElement.setAttribute('data-selection', 'panel');
                    const banner = doc.getElementById('beaver-library-banner');
                    banner?.addEventListener('mouseenter', () => this.pointerMoved(true));
                    banner?.addEventListener('mouseleave', () => this.pointerMoved(false));
                    const element = this.createBrowser(doc);
                    this.render();
                    this.activate();
                    if (!this.onDismiss) this.startTicking();
                    resolve(element);
                } catch (error) {
                    logger(`libraryPanel: could not set the window up: ${error}`, 1);
                    resolve(null);
                }
            }, { once: true });
        });
        return this.ready;
    }

    /** The window went: end the hold, and start the next session from zero. */
    private gone(by: 'user' | 'beaver'): void {
        if (!this.win) return;
        this.win = null;
        this.pinned = true;
        this.element = null;
        this.ready = null;
        this.abandonReady?.();
        this.abandonReady = null;
        this.mode = null;
        this.pointerOnBanner = false;
        this.stopWatching?.();
        this.stopWatching = null;
        this.stopFollowingAddress?.();
        this.stopFollowingAddress = null;
        this.timers.clearTimeout(this.tick);
        this.tick = null;
        this.cancelClose();
        this.current?.end(by);
        const dismissed = this.onDismiss;
        this.onDismiss = undefined;
        if (dismissed) dismissed();
        else this.deps.resetSession();
    }

    private startTicking(): void {
        this.timers.clearTimeout(this.tick);
        const next = () => {
            this.tick = this.timers.setTimeout(() => {
                if (!this.win) return;
                next();
                this.render();
                if (!this.onDismiss && !this.current && !this.closeTimer && this.idle()) this.scheduleClose();
            }, TICK_MS);
        };
        next();
    }

    private activate(win = this.win): void {
        if (!win || win.closed) return;
        try {
            const activate = (Zotero as any).Utilities?.Internal?.activate;
            if (typeof activate === 'function') activate(win);
            else win.focus();
        } catch (error) {
            logger(`libraryPanel: could not bring the window forward: ${error}`, 2);
        }
    }
}
