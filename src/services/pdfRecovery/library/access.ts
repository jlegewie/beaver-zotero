/**
 * The user's library as a source of paywalled PDFs, owned by the plugin
 * realm (`addon.pdfRecovery.library`).
 *
 * Every library page loads in one cookie container of its own
 * (`LIBRARY_USER_CONTEXT_ID`), so the sign-in serves only what the user
 * asked for: Zotero's requests, its resolvers and Beaver's other downloads
 * stay in the default store and never see it.
 *
 * One queue runs one library browser at a time across Beaver: the paper
 * attempts of imports and recovery jobs, and the sign-in windows. Imports
 * fetch their PDFs in parallel; each library attempt waits its turn here.
 * A paper does not queue while the library needs a sign-in (or one is under
 * way): it ends at once as `needs_sign_in`, and an attempt that reaches the
 * sign-in ends every paper still waiting the same way. So a sign-in window,
 * which holds the queue for minutes, never has papers waiting behind it.
 *
 * A university sign-in (SAML) has a session per publisher: an unattended
 * attempt that reaches the university's sign-in leaves that publisher to the
 * library's window for the session, while papers at other publishers still
 * try their own sessions. A publisher's direct link always starts its sign-in
 * at the university, so once a publisher gave a PDF this session, unattended
 * attempts there open the article itself, in the publisher's own session, and
 * start the sign-in only when that gives no PDF. A publisher that isn't set up for the sign-in, or
 * one Beaver has no direct link for, ends its papers at once, untried.
 *
 * The library link and the institution never leave the computer and are
 * never logged.
 */

import { logger } from '@beaver/agent-core/platform/logger';
import type { LibraryWindowHandle } from './panel';
import { isCheckPage } from '../pageResponses';
import { isSignInForm } from './article';
import { hostOf, isRedirectorRefusal, libraryGateway, type LibraryGateway, type RedirectChain } from './chain';
import { libraryLinkKind, libraryPaperLink } from './link';
import type { LibraryStepDetails } from './attempt';
import {
    LIBRARY_DAILY_LIMIT,
    LIBRARY_RUN_LIMIT,
    type LibraryAccessSnapshot,
    type LibraryActivity,
    type LibraryFailure,
    type LibraryFailureDetail,
    type LibraryItemOutcome,
    type LibraryKind,
    type LibraryResult,
    type LibrarySession,
    type LibraryState,
    type LibraryStep,
    type SignInOutcome,
} from './types';

/**
 * The article a sign-in window opens on: open access at a large publisher
 * that libraries generally configure (Springer Nature).
 */
export const LIBRARY_TEST_DOI = '10.1038/s41586-020-2649-2';
/** The test article's registered address, which an EZproxy server is given instead of its DOI link. */
export const LIBRARY_TEST_URL = 'https://www.nature.com/articles/s41586-020-2649-2';

/** The library's cookie container. Zotero's own containers start at a random number between 100,000 and 200,000. */
export const LIBRARY_USER_CONTEXT_ID = 4_000_001;
/** Each publisher's library attempts are spaced at least this far apart. */
export const LIBRARY_PACE_MS = 8_000;
/** A paper's library attempt, from its turn. */
export const LIBRARY_ATTEMPT_BUDGET_MS = 30_000;
/** How long a sign-in window waits without a new page. */
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
/** How long the page after the return must stay put for the sign-in to count as complete. */
const SIGNED_IN_QUIET_MS = 1_000;
/** How long a page the link reached without the sign-in service must stay put before a sign-in counts as unconfirmed. */
const UNCONFIRMED_QUIET_MS = 3_000;
/** The same for a university sign-in, whose publisher's hand-off can take many seconds to reach the university. */
const SAML_UNCONFIRMED_QUIET_MS = 15_000;
const POLL_MS = 500;

/** What a library attempt in a browser found. */
export type LibraryAttemptResult =
    | { status: 'pdf'; bytes: Uint8Array; url: string; host: string | null }
    | { status: 'failed'; reason: Exclude<LibraryFailure, 'library_limit'>; host: string | null; detail?: LibraryFailureDetail };

/** What a paper's library fetch came to. `host` is the publisher's, never a library or sign-in host. */
export type LibraryFetchResult =
    | { status: 'pdf'; bytes: Uint8Array; url: string; host: string | null }
    | { status: 'failed'; reason: LibraryFailure; host: string | null; detail?: LibraryFailureDetail }
    | { status: 'cancelled' };

/** A window in the library's container, and the redirect chain its pages made. */
export interface LibraryWindow {
    window: LibraryWindowHandle;
    chain: RedirectChain;
}

export interface LibraryAttemptInput {
    /** The paper's link through the library. */
    url: string;
    /** Where to go once a university sign-in returned to the publisher's homepage. */
    next?: string;
    /** The link's sign-in service. */
    gateway: LibraryGateway;
    doi: string;
    /** The base domain of the DOI's registered target, for article recognition. */
    targetBase: string | null;
    signal: AbortSignal;
    /** Whether the attempt may still navigate: same link, and the paper still allowed to leave the computer. */
    mayLoad(): boolean;
    /** Report a step the attempt observes, for the library's window. */
    onStep(step: LibraryStep, details: LibraryStepDetails): void;
}

/**
 * The library as saved: its kind, and for a link kind, the link, `confirmed`
 * once a sign-in through it was. A VPN has no link (`prefix` is empty) and
 * is never confirmed: Beaver makes no attempts through it.
 */
export interface LibraryConfig {
    kind: LibraryKind;
    prefix: string;
    name: string;
    confirmed: boolean;
}

export interface LibraryAccessDeps {
    /** The saved library link, if any. */
    config(): LibraryConfig | null;
    saveConfig(config: LibraryConfig | null): void;
    /** One paper's attempt in the library's window, where it needs nothing from the user. */
    attempt(input: LibraryAttemptInput): Promise<LibraryAttemptResult>;
    /** The base domain of a DOI's registered target, from doi.org's handle API. */
    targetBase(doi: string): Promise<string | null>;
    /** The DOI's registered target, once `targetBase` has looked it up; null when not known. */
    targetUrl?(doi: string): string | null;
    /** Open the library's window for the user on `url`, reading its chain through `gateway`. */
    openWindow(url: string, gateway: LibraryGateway): LibraryWindow;
    /** Close the library's window, whoever holds it. */
    closeAllWindows(): void;
    /** Remove everything the library's container holds: its cookies, and with them the sign-in. */
    clearContainer(): void;
    /** The day's attempt count, as stored. */
    readDaily(): { date: string; count: number } | null;
    writeDaily(value: { date: string; count: number }): void;
    /** Today's local date (`YYYY-MM-DD`). */
    today(): string;
    publish(snapshot: LibraryAccessSnapshot): void;
    now(): number;
    delay(ms: number): Promise<void>;
}

/** Who a paper's fetch is for. */
export interface LibraryFetchOptions {
    doi: string;
    /** The paper's title, for the library's window. */
    title?: string | null;
    /** The run whose import asked, for its limit; none for a click on the card. */
    runId?: string;
    signal: AbortSignal;
    /**
     * Throws once the paper's DOI may no longer leave the computer: its
     * Zotero library excluded, or the account changed. Checked before the DOI
     * lookup and again when its turn comes.
     */
    assertAccess?: () => void;
}

/** A paper's link through the library (`libraryPaperLink`). */
type PaperLink = NonNullable<ReturnType<typeof libraryPaperLink>>;

/**
 * Which sign-in session a university sign-in's paper uses: its publisher's
 * site on the article's host (Springer Link and nature.com keep separate
 * sessions behind one sign-in). Pacing and "not set up" stay per publisher.
 */
const sessionKey = (link: PaperLink): string => `${link.site ?? ''}|${link.article ? hostOf(link.article) ?? '' : ''}`;

interface Waiting {
    key: string;
    done: boolean;
    resolve(result: LibraryFetchResult): void;
}

const refKey = (ref: { libraryId: number; itemKey: string }) => `${ref.libraryId}-${ref.itemKey}`;

export class LibraryAccess {
    private libraryState: LibraryState = 'unknown';
    /** A sign-in window is open: papers don't queue behind it. */
    private signingIn = false;
    /** Settles when the latest queued turn ends. */
    private turn: Promise<void> = Promise.resolve();
    private waiting: Waiting[] = [];
    private running: string | null = null;
    private outcomes = new Map<string, LibraryItemOutcome>();
    /** What ended each failed paper's last attempt, when the attempt knows. */
    private details = new Map<string, LibraryFailureDetail>();
    private runCounts = new Map<string, number>();
    /** Base domain → when its next attempt may start. */
    private nextAt = new Map<string, number>();
    /**
     * Base domains whose check (or consent page) stopped an unattended attempt this
     * session: their papers go to the library's window without another try,
     * until a PDF from one gets through the window.
     */
    private checkSites = new Set<string>();
    /**
     * University sign-in: publishers whose unattended attempt reached the
     * university's sign-in this session (their papers go to the library's
     * window, untried, until one gets a PDF there), and publishers that
     * aren't set up for the sign-in.
     */
    private signInSites = new Set<string>();
    private notSetUp = new Set<string>();
    /** University sign-in: publishers that gave a PDF this session, whose own session serves their articles. */
    private publisherSessions = new Set<string>();
    /** The library's window, while one is open. */
    private window: LibraryWindow | null = null;
    private disposed = false;
    /** Changes when the link is connected or disconnected: an attempt under the previous link ends unused. */
    private session = 0;
    /** The running attempt, aborted by a (dis)connect. */
    private active: AbortController | null = null;
    /** What the library's window does now, and the paper it does it for. */
    private activity: LibraryActivity | null = null;
    private activityKey: string | null = null;
    /** The step the window's last paper ended on: whether its time ran out during a sign-in. */
    private lastStep: LibraryStep | null = null;
    /** The window's session: how each finished paper ended. */
    private sessionResults: readonly LibraryResult[] = [];
    private sessionSignedIn = false;
    /** How the last Connect ended, when it didn't sign in. */
    private connectOutcome: Exclude<SignInOutcome, 'signed_in'> | null = null;
    /** Which window session an attempt belongs to: `resetSession` starts the next. */
    private windowSession = 0;
    /** Papers a recovery job will try in turn, announced so the window can count them. */
    private expected = new Set<string>();

    constructor(private readonly deps: LibraryAccessDeps) {}

    /** Whether a library is connected: its link saved and a sign-in through it confirmed. */
    connected(): boolean {
        return !this.disposed && !!this.deps.config()?.confirmed;
    }

    name(): string | null {
        return this.deps.config()?.name ?? null;
    }

    /** How the saved library is reached, if one is saved. */
    kind(): LibraryKind | null {
        return this.deps.config()?.kind ?? null;
    }

    /**
     * The paper's link through the connected library, from the DOI's
     * registered target (`libraryPaperLink`), looked up first if it isn't
     * known yet.
     */
    async articleLink(doi: string): Promise<string | null> {
        const config = this.deps.config();
        if (!config?.confirmed) return null;
        if (!this.deps.targetUrl?.(doi)) await this.targetBase(doi);
        const current = this.deps.config();
        const link = current?.confirmed ? this.paperLink(current.prefix, doi) : null;
        // A sign-in that returns to the publisher's homepage: the article itself.
        return link ? link.next ?? link.url : null;
    }

    /** The test article's link through the library, where a sign-in window opens. */
    signInLink(): string | null {
        const config = this.deps.config();
        return config?.confirmed ? libraryPaperLink(config.prefix, LIBRARY_TEST_DOI, LIBRARY_TEST_URL)?.url ?? null : null;
    }

    /** The paper's link through `prefix`, from its DOI's registered target once known; null when there is none. */
    private paperLink(prefix: string, doi: string): PaperLink | null {
        return libraryPaperLink(prefix, doi, this.deps.targetUrl?.(doi));
    }

    state(): LibraryState {
        return this.libraryState;
    }

    /** A paper's last library outcome this session. The daily limit lasts only the day it was reached. */
    outcome(ref: { libraryId: number; itemKey: string }): LibraryItemOutcome | undefined {
        return this.current(this.outcomes.get(refKey(ref)));
    }

    private current(outcome: LibraryItemOutcome | undefined, limitReached = this.dailyLimitReached()): LibraryItemOutcome | undefined {
        return outcome === 'daily_limit' && !limitReached ? undefined : outcome;
    }

    snapshot(): LibraryAccessSnapshot {
        // Each read parses the saved preferences: once per snapshot.
        const config = this.deps.config();
        const limitReached = this.dailyLimitReached();
        return {
            connected: !this.disposed && !!config?.confirmed,
            name: config?.name ?? null,
            kind: config?.kind ?? null,
            state: this.libraryState,
            waiting: this.waiting.map((entry) => entry.key),
            running: this.running,
            outcomes: Object.fromEntries([...this.outcomes].filter(([, outcome]) => this.current(outcome, limitReached))),
            details: Object.fromEntries([...this.details].filter(([key]) => this.current(this.outcomes.get(key), limitReached))),
            dailyLimitReached: limitReached,
            connectOutcome: this.connectOutcome,
            activity: this.activity,
            session: this.session_(),
        };
    }

    /** The window's session; its total counts every paper Beaver knows it will still try there. */
    private session_(): LibrarySession {
        const coming = new Set(this.expected);
        if (this.activityKey) coming.add(this.activityKey);
        return { total: this.sessionResults.length + coming.size, results: this.sessionResults, signedIn: this.sessionSignedIn };
    }

    /** Announce papers a recovery job will try in turn, so the window counts them; `unexpect` when the job ends. */
    expect(refs: Array<{ libraryId: number; itemKey: string }>): void {
        for (const ref of refs) this.expected.add(refKey(ref));
        this.publish();
    }

    unexpect(refs: Array<{ libraryId: number; itemKey: string }>): void {
        for (const ref of refs) this.expected.delete(refKey(ref));
        this.publish();
    }

    /** The library's window closed: its next session counts from zero, without papers still finishing in the old one. */
    resetSession(): void {
        this.windowSession += 1;
        this.sessionResults = [];
        this.sessionSignedIn = false;
        this.publish();
    }


    /** Whether today's attempts reached the daily limit. */
    dailyLimitReached(): boolean {
        return this.dailyCount() >= LIBRARY_DAILY_LIMIT;
    }

    /**
     * Get a paper's PDF through the library, in its turn, in an attempt that asks nothing of the user.
     * Ends at once, without queueing, while the library needs a sign-in, when
     * its publisher's check stopped an earlier such attempt this session
     * (`needs_check`), or when a limit is reached.
     */
    async fetch(ref: { libraryId: number; itemKey: string }, options: LibraryFetchOptions): Promise<LibraryFetchResult> {
        const key = refKey(ref);
        const refused = this.refusal(options, null, true);
        // A limit waits for the publisher: one whose check stopped an attempt goes to the window instead.
        if (refused && !(refused.status === 'failed' && refused.reason === 'library_limit')) return this.refuse(key, refused);
        if (!this.allowed(options)) return { status: 'cancelled' };
        const targetBase = await this.targetBase(options.doi);
        if (options.signal.aborted) return { status: 'cancelled' };
        const config = this.deps.config();
        const refusedLater = this.refusal(options, targetBase, true, config ? this.paperLink(config.prefix, options.doi) : undefined);
        if (refusedLater) return this.refuse(key, refusedLater);

        return new Promise<LibraryFetchResult>((resolve) => {
            const cancel = () => this.settle(entry, { status: 'cancelled' });
            const entry: Waiting = {
                key,
                done: false,
                resolve: (result) => {
                    options.signal.removeEventListener('abort', cancel);
                    resolve(result);
                },
            };
            this.waiting.push(entry);
            this.publish();
            options.signal.addEventListener('abort', cancel, { once: true });
            void this.exclusive(async () => {
                this.waiting = this.waiting.filter((other) => other !== entry);
                if (entry.done) return;
                this.running = key;
                this.publish();
                try {
                    this.settle(entry, await this.attemptAtTurn(key, options, targetBase, this.deps.attempt, true));
                } finally {
                    this.running = null;
                    this.publish();
                }
            });
        });
    }

    /**
     * A paper's attempt in the caller's turn (`exclusive`), in `browse`: the
     * library's window, where the user can pass a check, so with no budget of
     * its own. Admitted, counted and paced like a queued attempt; a click, so
     * not counted toward a run's limit.
     */
    async attemptHere(
        ref: { libraryId: number; itemKey: string },
        options: Omit<LibraryFetchOptions, 'runId'>,
        browse: (input: LibraryAttemptInput) => Promise<LibraryAttemptResult>,
    ): Promise<LibraryFetchResult> {
        const key = refKey(ref);
        if (!this.allowed(options)) return { status: 'cancelled' };
        const targetBase = await this.targetBase(options.doi);
        const result = await this.attemptAtTurn(key, options, targetBase, browse, false);
        this.record(key, result);
        this.publish();
        return result;
    }

    /** Run `task` in the queue's next turn: one library browser at a time. */
    exclusive<T>(task: () => Promise<T>): Promise<T> {
        const run = this.turn.then(task);
        this.turn = run.then(() => undefined, (error) => {
            logger(`libraryAccess: a queued task failed: ${error}`, 1);
        });
        return run;
    }

    /**
     * Stop papers from queueing: a sign-in is about to hold the queue. Papers
     * already waiting end as `needs_sign_in`. Ends when `signInHere` does.
     */
    holdForSignIn(): void {
        this.signingIn = true;
        this.endWaiting('needs_sign_in');
        this.publish();
    }

    /** Let papers queue again after `holdForSignIn`, when no sign-in followed. */
    releaseSignIn(): void {
        if (!this.signingIn) return;
        this.signingIn = false;
        this.publish();
    }

    /**
     * Sign in through the library in a window on `url`, in the caller's turn
     * (`exclusive`). Waits until the sign-in completes, the user closes the
     * window, or its time runs out. The window stays open after a sign-in,
     * for the caller to use and close; otherwise it is closed.
     */
    async signInHere(url: string): Promise<{ outcome: SignInOutcome; window: LibraryWindow | null }> {
        this.holdForSignIn();
        let opened: LibraryWindow | null = null;
        try {
            this.activity = { title: null, step: 'sign_in', since: this.deps.now(), host: null };
            // The window opens showing the sign-in, not what it last showed.
            this.publish();
            opened = this.openWindow(url);
            const outcome = await this.waitForSignIn(opened);
            if (outcome === 'signed_in') {
                this.setState('live');
                this.sessionSignedIn = true;
            }
            // The article loaded without a sign-in: the next attempt finds out.
            else if (outcome === 'unconfirmed' && this.libraryState === 'needs_sign_in') this.setState('unknown');
            if (outcome !== 'signed_in') opened.window.close();
            return { outcome, window: outcome === 'signed_in' ? opened : null };
        } catch (error) {
            opened?.window.close();
            throw error;
        } finally {
            this.signingIn = false;
            if (!this.activityKey) this.activity = null;
            this.publish();
        }
    }

    /** Sign in through the library in a window on `url`, in the queue's next turn; the window closes when it ends. */
    signIn(url: string): Promise<SignInOutcome> {
        this.holdForSignIn();
        return this.exclusive(async () => {
            const { outcome, window } = await this.signInHere(url);
            window?.window.close();
            return outcome;
        });
    }

    /**
     * Connect a library link: save it, clear the container, so a leftover
     * publisher session can't let the chain skip the sign-in service, then
     * sign in on the test article. The link counts as connected once that
     * sign-in went through the service; otherwise it stays saved, not connected.
     */
    async connect(prefix: string, name: string): Promise<SignInOutcome> {
        this.endSession();
        const session = this.session;
        this.endWaiting(null);
        this.deps.saveConfig({ kind: libraryLinkKind(prefix), prefix, name, confirmed: false });
        this.deps.clearContainer();
        this.outcomes.clear();
        this.details.clear();
        this.connectOutcome = null;
        this.setState('unknown');
        const link = libraryPaperLink(prefix, LIBRARY_TEST_DOI, LIBRARY_TEST_URL);
        if (!link) return 'unconfirmed';
        const outcome = await this.signIn(link.url);
        const saved = this.deps.config();
        // Not after a disconnect or another Connect meanwhile, which have their own result.
        if (session === this.session && saved?.prefix === prefix) {
            if (outcome === 'signed_in') this.deps.saveConfig({ ...saved, confirmed: true });
            this.connectOutcome = outcome === 'signed_in' ? null : outcome;
        }
        this.publish();
        return outcome;
    }

    /** Rename the connected library. */
    rename(name: string): void {
        const saved = this.deps.config();
        if (saved && name.trim()) this.deps.saveConfig({ ...saved, name: name.trim() });
        this.publish();
    }

    /** Open the library's window on `url`, in the caller's turn (`exclusive`). */
    openWindow(url: string): LibraryWindow {
        const prefix = this.deps.config()?.prefix;
        this.window = this.deps.openWindow(url, libraryGateway(prefix ?? url));
        return this.window;
    }

    /**
     * Whether the library's window ran out of time while its last paper was at
     * the university's sign-in: a university sign-in signs each paper in
     * through its own link, in the window.
     */
    signInTimedOut(): boolean {
        return this.lastStep === 'sign_in' && this.window?.window.endedBy() === 'timeout';
    }

    /** Close the library's window, if one is open. */
    closeWindow(): void {
        this.window?.window.close();
    }

    /** Bring the library's window to the front. */
    focusWindow(): void {
        this.window?.window.focus();
    }

    /** Disconnect: remove the saved library, close the library's window, forget the session and clear the container. */
    disconnect(): void {
        this.replaceConfig(null);
    }

    /**
     * Save that the user reaches their library through their university's
     * VPN, in place of any library link: nothing to connect, and no library
     * attempts. The card reminds the user to connect the VPN and try again.
     */
    saveVpn(name: string): void {
        const trimmed = name.trim();
        if (trimmed) this.replaceConfig({ kind: 'vpn', prefix: '', name: trimmed, confirmed: false });
    }

    /** Replace the saved library, ending everything the previous one had: its window, attempts, session and container. */
    private replaceConfig(config: LibraryConfig | null): void {
        this.endSession();
        // At once, not after the window's closing delay: its page could keep the sign-in alive.
        this.deps.closeAllWindows();
        this.window = null;
        this.endWaiting(null);
        this.deps.saveConfig(config);
        this.deps.clearContainer();
        this.outcomes.clear();
        this.details.clear();
        this.connectOutcome = null;
        this.libraryState = 'unknown';
        this.publish();
    }

    dispose(): void {
        this.disposed = true;
        this.endSession();
        this.window?.window.close();
        this.endWaiting(null);
        this.deps.closeAllWindows();
    }

    /** End the running attempt: the link it used is gone. */
    private endSession(): void {
        this.session += 1;
        this.checkSites.clear();
        this.signInSites.clear();
        this.notSetUp.clear();
        this.publisherSessions.clear();
        this.active?.abort();
    }

    private setState(state: LibraryState): void {
        this.libraryState = state;
        if (state === 'needs_sign_in') this.endWaiting('needs_sign_in');
        this.publish();
    }

    /** Whether the paper may still leave the computer: its Zotero library searchable, the account the same. */
    private allowed(options: Pick<LibraryFetchOptions, 'assertAccess'>): boolean {
        try {
            options.assertAccess?.();
            return true;
        } catch {
            return false;
        }
    }

    /**
     * Why a paper can't have an attempt now, if it can't. Unattended (`hidden`),
     * once its publisher (`targetBase`) is known: that publisher's check
     * stopped an unattended attempt this session. Once its link is known
     * (`link`; null when the library has none for it): a university sign-in
     * has no direct link for its publisher, the publisher isn't set up for it,
     * or (unattended) its attempt there reached the university's sign-in.
     */
    private refusal(
        options: LibraryFetchOptions,
        targetBase: string | null,
        hidden: boolean,
        link?: PaperLink | null,
    ): LibraryFetchResult | null {
        if (!this.connected()) return { status: 'cancelled' };
        if (link === null) return { status: 'failed', reason: 'no_pdf', host: null, detail: 'no_direct_link' };
        if (link?.site && this.notSetUp.has(link.site)) return { status: 'failed', reason: 'no_pdf', host: null, detail: 'not_set_up' };
        if (hidden && link && this.signInSites.has(sessionKey(link))) return { status: 'failed', reason: 'needs_sign_in', host: null };
        if (this.libraryState === 'needs_sign_in' || this.signingIn) return { status: 'failed', reason: 'needs_sign_in', host: null };
        if (hidden && targetBase && this.checkSites.has(targetBase)) {
            return { status: 'failed', reason: 'needs_check', host: null, detail: 'check_site' };
        }
        if (this.dailyLimitReached() || (!!options.runId && (this.runCounts.get(options.runId) ?? 0) >= LIBRARY_RUN_LIMIT)) {
            return { status: 'failed', reason: 'library_limit', host: null };
        }
        return null;
    }

    /**
     * One attempt in `browse`: unattended, in a hidden browser within
     * `LIBRARY_ATTEMPT_BUDGET_MS`, or in the library's window for the user,
     * where it is shown as the window's activity and counted in its session.
     */
    private async attemptAtTurn(
        key: string,
        options: LibraryFetchOptions,
        targetBase: string | null,
        browse: (input: LibraryAttemptInput) => Promise<LibraryAttemptResult>,
        hidden: boolean,
    ): Promise<LibraryFetchResult> {
        if (options.signal.aborted) return { status: 'cancelled' };
        // Zotero's rich-text title markup (`<i>`, `<b>`) isn't the window's to show; a paper without a title goes by its DOI.
        const title = options.title?.replace(/<[^>]+>/g, '').trim() || options.doi;
        const config = this.deps.config();
        const link = config ? this.paperLink(config.prefix, options.doi) : undefined;
        const refused = this.refusal(options, targetBase, hidden, link);
        if (refused) {
            // A paper the window counts on ends there too, saying why it wasn't tried.
            if (!hidden) {
                this.expected.delete(key);
                this.recordResult(title, refused);
                this.publish();
            }
            return refused;
        }
        if (!config?.confirmed || !link) return { status: 'cancelled' };
        const session = this.session;
        // Spaced per publisher, or it starts refusing them.
        const pace = link.site ?? targetBase ?? '';
        const wait = (this.nextAt.get(pace) ?? 0) - this.deps.now();
        if (wait > 0) await this.deps.delay(wait);
        if (options.signal.aborted || session !== this.session || !this.allowed(options)) return { status: 'cancelled' };
        if (options.runId) this.runCounts.set(options.runId, (this.runCounts.get(options.runId) ?? 0) + 1);
        this.deps.writeDaily({ date: this.deps.today(), count: this.dailyCount() + 1 });
        if (hidden) return this.attemptIn(options, targetBase, browse, hidden, config.prefix, link, session);
        this.activityKey = key;
        this.expected.delete(key);
        this.activity = { title, step: 'opening', since: this.deps.now(), host: null };
        this.publish();
        const windowSession = this.windowSession;
        const result = await this.attemptIn(options, targetBase, browse, hidden, config.prefix, link, session);
        if (this.activityKey === key) {
            this.lastStep = this.activity?.step ?? null;
            this.activity = null;
            this.activityKey = null;
        }
        // Its window closed meanwhile: no window's session counts it as done.
        if (windowSession === this.windowSession) this.recordResult(title, result);
        this.publish();
        return result;
    }

    /** Count a paper's end in the window's session; a stopped paper didn't end there. */
    private recordResult(title: string, result: LibraryFetchResult): void {
        if (result.status === 'cancelled') return;
        // A new list, so snapshots already published keep theirs.
        this.sessionResults = [...this.sessionResults, {
            title,
            outcome: result.status === 'pdf' ? 'added' : result.reason,
            ...(result.status === 'failed' && result.detail ? { detail: result.detail } : {}),
        }];
    }

    /** The admitted attempt itself: its budget, its outcome for the library's state, and the publisher's pacing. */
    private async attemptIn(
        options: LibraryFetchOptions,
        targetBase: string | null,
        browse: (input: LibraryAttemptInput) => Promise<LibraryAttemptResult>,
        hidden: boolean,
        prefix: string,
        link: PaperLink,
        session: number,
    ): Promise<LibraryFetchResult> {
        const pace = link.site ?? targetBase ?? '';
        const budget = new AbortController();
        this.active = budget;
        const stop = () => budget.abort();
        options.signal.addEventListener('abort', stop, { once: true });
        let expired = false;
        if (hidden) {
            void this.deps.delay(LIBRARY_ATTEMPT_BUDGET_MS).then(() => {
                expired = true;
                budget.abort();
            });
        }
        try {
            const mayLoad = () => !budget.signal.aborted && session === this.session && this.allowed(options);
            const onStep = (step: LibraryStep, details: LibraryStepDetails) => {
                if (!this.activity || session !== this.session) return;
                this.activity = { ...this.activity, step, since: this.deps.now(), host: details.host ?? this.activity.host, link: details.link };
                this.publish();
            };
            const attempt = (url: string, next?: string) => browse({
                url,
                ...(next ? { next } : {}),
                gateway: libraryGateway(prefix),
                doi: options.doi,
                targetBase,
                signal: budget.signal,
                mayLoad,
                onStep,
            });
            // Unattended, a publisher signed in this session serves the article in its own session.
            const session_ = sessionKey(link);
            const viaSession = hidden && !!link.article && this.publisherSessions.has(session_);
            let result = await attempt(viaSession ? link.article! : link.url, viaSession ? undefined : link.next);
            // Its session ended (or never covered the paper): no PDF, or the publisher's own sign-in going
            // round in a loop. Then the direct link, which stops at the university's sign-in. A site check
            // says nothing about the session: the window gets that paper.
            /** Whether the result came from the direct link, which alone shows whether the publisher is set up for the sign-in. */
            let direct = !viaSession;
            if (viaSession && result.status === 'failed' && result.reason !== 'needs_check') {
                this.publisherSessions.delete(session_);
                if ((result.reason === 'no_pdf' || result.reason === 'sign_in_failed') && mayLoad()) {
                    result = await attempt(link.url, link.next);
                    direct = true;
                }
            }
            // The article in the publisher's session never reached the sign-in: no verdict on the publisher.
            if (!direct && result.status === 'failed' && result.detail === 'not_set_up') result = { ...result, detail: 'timed_out' };
            if (session !== this.session) {
                // Its pages may have set cookies after the container was cleared.
                this.deps.clearContainer();
                return { status: 'cancelled' };
            }
            if (options.signal.aborted || !this.allowed(options)) return { status: 'cancelled' };
            if (result.status === 'pdf') {
                // Signed in at the publisher: its unattended attempts can use that session now.
                if (link.site) {
                    this.signInSites.delete(session_);
                    this.publisherSessions.add(session_);
                }
                this.setState('live');
                // Past the publisher's check: attempts that ask nothing of the user may get past it now too.
                if (targetBase) this.checkSites.delete(targetBase);
                return result;
            }
            // A university sign-in's session is the publisher's: only its papers need the window.
            if (result.reason === 'needs_sign_in') {
                if (link.site) {
                    this.signInSites.add(session_);
                    this.publish();
                } else this.setState('needs_sign_in');
            }
            if (result.detail === 'not_set_up' && link.site) this.notSetUp.add(link.site);
            if (result.reason === 'needs_check' && hidden && targetBase) this.checkSites.add(targetBase);
            // The window got past the publisher's check (it ended at the publisher for another reason): its
            // clearance serves unattended attempts there too. Not when it never heard from the publisher.
            if (!hidden && targetBase && result.host && result.reason !== 'needs_check') this.checkSites.delete(targetBase);
            // A check still up when time ran out is one the window can pass.
            return expired && result.reason !== 'needs_sign_in' && result.reason !== 'needs_check'
                ? { ...result, reason: 'no_pdf', detail: 'timed_out' }
                : result;
        } catch (error) {
            if (session !== this.session) this.deps.clearContainer();
            if (options.signal.aborted || session !== this.session) return { status: 'cancelled' };
            logger(`libraryAccess: attempt failed: ${error instanceof Error ? error.name : 'error'}`, 2);
            return { status: 'failed', reason: 'no_pdf', host: null };
        } finally {
            if (this.active === budget) this.active = null;
            this.nextAt.set(pace, this.deps.now() + LIBRARY_PACE_MS);
            options.signal.removeEventListener('abort', stop);
            budget.abort();
        }
    }

    /** Wait for a sign-in window to reach the publisher again through the library's sign-in service. */
    private async waitForSignIn({ window, chain }: LibraryWindow): Promise<SignInOutcome> {
        /** The session page last read for a sign-in form, so each is read once. */
        let read: object | null = null;
        for (;;) {
            if (window.signal.aborted) return window.endedBy() === 'timeout' ? 'timed_out' : 'closed';
            const quiet = window.quietFor();
            if (chain.signedIn && quiet >= SIGNED_IN_QUIET_MS) return 'signed_in';
            // The redirector's own refusal: no sign-in follows it.
            if (quiet >= SIGNED_IN_QUIET_MS && isRedirectorRefusal(window.lastResponse())
                && !isCheckPage(window.lastResponse(), window.location(), window.title())) return 'not_enabled';
            // An EZproxy session still good: the server answers with a page of its
            // own that doesn't ask for the sign-in (the test article's site, which
            // it doesn't proxy).
            // Read once the window shows that page, and only while it still does.
            const page = chain.sessionPage;
            if (page && page !== read && quiet >= SIGNED_IN_QUIET_MS && window.location() === page.url) {
                const html = await window.html();
                if (html && chain.sessionPage === page && window.location() === page.url) {
                    read = page;
                    if (!isSignInForm(html)) return 'signed_in';
                }
            }
            const host = hostOf(window.location());
            // Only a page this sign-in loaded: a reused window may still show the previous one.
            const unconfirmedAfter = chain.gateway.kind === 'saml' ? SAML_UNCONFIRMED_QUIET_MS : UNCONFIRMED_QUIET_MS;
            if (host && chain.bypassedSignIn(host) && chain.saw(window.location()) && quiet >= unconfirmedAfter
                && !isCheckPage(window.lastResponse(), window.location(), window.title())) {
                return 'unconfirmed';
            }
            await this.deps.delay(POLL_MS);
        }
    }

    /** The base domain of the DOI's registered target; null when it isn't known. */
    private async targetBase(doi: string): Promise<string | null> {
        try {
            return await this.deps.targetBase(doi);
        } catch {
            return null; // recognised by its DOI alone
        }
    }

    /** Note a paper's outcome; the caller publishes. */
    private record(key: string, result: LibraryFetchResult): LibraryFetchResult {
        if (result.status === 'pdf') this.outcomes.set(key, 'added');
        // The library gave the PDF; Zotero couldn't save it: the paper may be tried again.
        else if (result.status === 'failed' && result.detail === 'not_saved') this.outcomes.delete(key);
        else if (result.status === 'failed') {
            this.outcomes.set(key, result.reason === 'library_limit' && this.dailyLimitReached() ? 'daily_limit' : result.reason);
        }
        if (result.status === 'failed' && result.detail && result.detail !== 'not_saved') this.details.set(key, result.detail);
        else if (result.status !== 'cancelled') this.details.delete(key);
        return result;
    }

    private refuse(key: string, result: LibraryFetchResult): LibraryFetchResult {
        this.record(key, result);
        this.publish();
        return result;
    }

    private settle(entry: Waiting, result: LibraryFetchResult): void {
        if (entry.done) return;
        entry.done = true;
        this.waiting = this.waiting.filter((other) => other !== entry);
        this.record(entry.key, result);
        this.publish();
        entry.resolve(result);
    }

    /** End every paper still waiting: as `reason`, or cancelled. */
    private endWaiting(reason: 'needs_sign_in' | null): void {
        for (const entry of [...this.waiting]) {
            this.settle(entry, reason ? { status: 'failed', reason, host: null } : { status: 'cancelled' });
        }
    }

    private dailyCount(): number {
        const stored = this.deps.readDaily();
        return stored && stored.date === this.deps.today() ? stored.count : 0;
    }

    private publish(): void {
        if (this.disposed) return;
        try {
            this.deps.publish(this.snapshot());
        } catch (error) {
            logger(`libraryAccess: publish failed: ${error}`, 2);
        }
    }
}
