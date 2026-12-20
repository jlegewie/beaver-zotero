/**
 * A normal Zotero window so system dialogs can appear above the sign-in page.
 * A selection owns its window through review, retrieval and the final report.
 * Discard the embedded browser before showing results, never during sign-in.
 * Plugin realm only. Never logs a URL.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import { getPref } from '../../../utils/prefs';
import { closeSystemAlert, showSystemAlert } from '../../systemNotifications';
import { getSystemTimers } from '../../../utils/systemTimers';
import type { PageWindow } from '../checkWindow';
import { isCheckPage, watchPageResponses, type PageResponse } from '../pageResponses';
import { windowSiteBrowser } from '../siteBrowserSource';
import { isLibraryTestArticle } from './access';
import { attentionMessage, countdown, libraryPanelView, isStandaloneSignIn, type LibraryPanelView } from './panelView';
import type { LibraryAccessSnapshot } from './types';

const WINDOW_URL = 'chrome://beaver/content/libraryWindow.xhtml';
const SIZE = { width: 760, height: 720 };
// openWindow sizes the content. Leave room for the title bar and window borders.
const FRAME_HEIGHT = 48;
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
    private alert?: { name: string; text: string; active: boolean };
    private closingByBeaver = false;
    private tick: any = null;
    private closeTimer: any = null;
    /** When the window closes (ms), once it has nothing left to do. */
    private closingAt: number | null = null;
    /** Track hover even during sign-in, in case papers follow in this window. */
    private pointerOnBanner = false;
    private timerModule: ReturnType<typeof getSystemTimers> | null = null;

    private onDismiss?: () => void;
    private publisherCheck?: { since: number; response: PageResponse | null; stop(): void };

    constructor(private readonly deps: LibraryPanelDeps) {}

    /** A selection owns the window through review and results, across browser holds. */
    async present(onDismiss: () => void): Promise<Document | null> {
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
            this.activate();
        }
        this.snapshot = null;
        this.clearAlert();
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

    blocksSearch(source: 'command' | 'queue'): boolean {
        if (!this.win || this.win.closed) return false;
        // An explicit new search can dismiss a finished countdown, never an active
        // hold or the selection's persistent review and results.
        if (!this.onDismiss && !this.current && this.idle() && (this.closeTimer || this.closePaused())) {
            this.close();
            return false;
        }
        if (source === 'command') this.activate();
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
        const close = () => {
            browser.remove();
            if (this.element === browser) {
                this.stopFollowingAddress?.();
                this.stopFollowingAddress = stop;
                this.stopPublisherCheck();
                if (!this.current) this.timers.clearTimeout(this.tick);
                this.clearAlert();
                this.element = library;
                library.removeAttribute('hidden');
                this.render();
            } else stop?.();
        };
        try {
            browser.browsingContext.customUserAgent = this.deps.userAgent();
            // The publisher browser is outside the library container. A translated
            // challenge may be identifiable only by its top-level response.
            this.publisherCheck = {
                since: Date.now(), response: null,
                stop: watchPageResponses(browser, response => {
                    if (this.publisherCheck) this.publisherCheck.response = response;
                }),
            };
            this.followAddress(browser);
            this.renderAddress();
            doc.documentElement.setAttribute('data-mode', 'working');
            doc.documentElement.setAttribute('data-sign-in', 'false');
            doc.getElementById('beaver-library-deadline').textContent = '';
            doc.getElementById('beaver-library-status').textContent = 'Complete the publisher check if asked.';
            doc.getElementById('beaver-library-detail').textContent = '';
            this.startTicking();
            return { browser, win: this.win as Window, close };
        } catch (error) {
            close();
            throw error;
        }
    }

    private stopPublisherCheck(): void {
        this.publisherCheck?.stop();
        this.publisherCheck = undefined;
    }

    /** Stop the untrusted page before showing the receipt. */
    clearPage(): void {
        this.stopPublisherCheck();
        this.current?.end('beaver');
        this.clearAlert();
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
                if (this.current) return; // A new hold already owns the window.
                // The window gave up waiting: its work didn't finish, so it says no "done" either.
                if (by === 'timeout' && !this.onDismiss) {
                    this.close();
                    return;
                }
                this.render();
                this.scheduleClose();
            },
        };
        this.clearAlert();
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

    /** Refresh the banner and any background prompt without taking focus. */
    render(snapshot?: LibraryAccessSnapshot): void {
        if (snapshot) this.snapshot = snapshot;
        if (!this.win || this.win.closed) return;
        if (this.publisherCheck) {
            // Outside the library container a retry may already be downloading.
            const now = Date.now();
            const { location, title } = this.read();
            const { response } = this.publisherCheck;
            if (response?.file || !isCheckPage(response, location, title)) this.publisherCheck.since = now;
            this.attention(attentionMessage({ step: 'check', since: this.publisherCheck.since }, now, 0));
            return;
        }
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
        if (this.current) this.attention(attentionMessage(this.state().activity, now, this.changedAt));
        else if (this.element) this.clearAlert();
    }

    private attention(message: string | null): void {
        if (this.alert?.text === message) return;
        this.clearAlert();
        if (message) this.notify(this.onDismiss ? 'PDF search needs your attention' : 'Library sign-in', message);
    }

    /** Results stay in this window until it is dismissed or replaced. */
    completed(saved: number, total: number, timedOut: boolean): void {
        this.clearAlert();
        const title = timedOut && total === 1 ? 'PDF search timed out' : 'PDF search finished';
        const count = total === 1 ? (saved ? 'PDF saved.' : 'No new PDF saved.') : `Saved ${saved} of ${total} PDFs.`;
        this.notify(title, timedOut ? `${count} Open results to try again after a timeout.` : count, true);
    }

    private notify(title: string, text: string, finished = false): void {
        const win = this.win;
        if (!win || win.closed || win.document.hasFocus()) return;
        // The two windows can coexist while the user connects from a checklist.
        const name = this.onDismiss ? 'beaver-pdf-search' : 'beaver-library-connect';
        const alert = { name, text, active: false };
        this.alert = alert;
        try {
            if (finished && !getPref('enableResponseCompleteNotifications')) return;
            if (!getPref('enableSystemNotifications')) {
                if (!finished) win.getAttention?.();
                return;
            }
            alert.active = true;
            showSystemAlert(name, title, text, topic => {
                if (this.alert !== alert || !alert.active) return;
                if (topic === 'alertfinished') alert.active = false;
                if (topic === 'alertclickcallback') {
                    this.dismissAlert();
                    this.activate();
                }
            });
        } catch {
            alert.active = false;
            // Native notifications may be unavailable. Never move the user's focus.
            try { win.getAttention?.(); } catch { /* unsupported window manager */ }
        }
    }

    /** Keep the marker after a click, focus or dismissal until this wait ends. */
    private dismissAlert(): void {
        if (!this.alert?.active) return;
        this.alert.active = false;
        closeSystemAlert(this.alert.name);
    }

    private clearAlert(): void {
        this.dismissAlert();
        this.alert = undefined;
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
        win.addEventListener('focus', () => this.dismissAlert());
        // The window's own document unloading is its closing; the blank document it opens with unloads first.
        win.addEventListener('unload', (event: any) => {
            if (String(event?.target?.location?.href ?? event?.target?.URL ?? '').startsWith('about:blank')) return;
            if (this.win !== win) return;
            this.gone(this.closingByBeaver ? 'beaver' : 'user');
        });
    }

    /** Open the window, or return the open one's browser. Settles with null if the window goes first. */
    private open(): Promise<any> {
        if (this.ready && this.win && !this.win.closed) return this.ready;
        this.closingByBeaver = false;
        let win: any;
        try {
            // In the middle of the screen Zotero is on; the user may move it, and it stays where they put it.
            const screen = Zotero.getMainWindow?.()?.screen;
            const width = Math.min(SIZE.width, screen?.availWidth ?? SIZE.width);
            const availableHeight = screen ? screen.availHeight - FRAME_HEIGHT : SIZE.height;
            const height = Math.min(SIZE.height, availableHeight);
            const at = screen
                ? `,left=${(screen.availLeft ?? 0) + Math.round((screen.availWidth - width) / 2)},top=${(screen.availTop ?? 0) + Math.round((availableHeight - height) / 2)}`
                : ',centerscreen';
            win = (Services.ww as any).openWindow(null, WINDOW_URL, '_blank', `chrome,dialog=no,resizable,width=${width},height=${height}${at}`, null);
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
                    this.activate();
                    this.render();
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
        this.clearAlert();
        this.stopPublisherCheck();
        this.element = null;
        this.ready = null;
        this.abandonReady?.();
        this.abandonReady = null;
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

    private activate(): void {
        const win = this.win;
        if (!win || win.closed) return;
        try {
            if (win.windowState === win.STATE_MINIMIZED) win.restore?.();
            const activate = (Zotero as any).Utilities?.Internal?.activate;
            if (typeof activate === 'function') activate(win);
            else win.focus();
        } catch (error) {
            logger(`libraryPanel: could not bring the window forward: ${error}`, 2);
        }
    }
}
